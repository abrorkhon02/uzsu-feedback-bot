import { GrammyError, InlineKeyboard, type Api } from 'grammy';
import { dmRecipients, findDepartment, GLOBAL_ROUTE, SENSITIVE_ROUTE, TEAM_ROUTE, type RoutingConfig } from '../config';
import { buttons, push, reviewer, routeLabel } from '../copy';
import { berlinDate, readableDate, readableDateTime, systemClock, type Clock } from '../domain/dates';
import { availableReviewerTargets, type ReviewerTargetStatus } from '../domain/status';
import { newId } from '../domain/keys';
import type { CardCopy, CardKind, CaseEventRecord, CaseRecord, NewCardCopy, NewCardNotice } from '../domain/types';
import { KeyedLock } from '../keyedLock';
import { logError, type Logger } from '../logger';
import { MESSAGE_CHUNK, visibleLength } from '../text';
import type { CaseService } from './caseService';
import type { Board } from './board';
import type { Settings } from './settings';
import { renderCard } from './card';

export const PUSH_DELAY_MS = 60 * 1000;

export interface PushTiming {
  delayMs: number;
  schedule: (job: () => void, ms: number) => void;
}

const defaultPushTiming: PushTiming = {
  delayMs: PUSH_DELAY_MS,
  schedule: (job, ms) => {
    setTimeout(job, ms).unref();
  },
};

export const REVIEWER_ACTIONS = {
  seen: 'SEEN',
  prog: 'IN_PROGRESS',
  impl: 'IMPLEMENTED',
  decl: 'DECLINED',
  reply: 'REPLY',
  note: 'NOTE',
} as const;
export type ReviewerAction = keyof typeof REVIEWER_ACTIONS;

const ACTION_FOR_TARGET: Record<ReviewerTargetStatus, ReviewerAction> = {
  SEEN: 'seen',
  IN_PROGRESS: 'prog',
  IMPLEMENTED: 'impl',
  DECLINED: 'decl',
};

const BUTTON_FOR_TARGET: Record<ReviewerTargetStatus, string> = {
  SEEN: buttons.seen,
  IN_PROGRESS: buttons.inProgress,
  IMPLEMENTED: buttons.implemented,
  DECLINED: buttons.declined,
};

export interface BatchResult {
  cards: number;
  copies: number;
  notices: number;
  additions: number;
  withdrawals: number;
  pushes: number;
  refreshes: number;
  failures: number;
}

function isNotModified(error: unknown): boolean {
  return error instanceof GrammyError && /not modified/i.test(error.description);
}

/** Retrying cannot help: the message is gone or frozen, or the bot may no longer write to the chat (403). */
function isGone(error: unknown): boolean {
  if (!(error instanceof GrammyError)) return false;
  if (error.error_code === 403) return true;
  return error.error_code === 400 && /message to edit not found|message can't be edited/i.test(error.description);
}

export interface RefreshResult {
  failedChatIds: number[];
}

export type CardRefreshedListener = (caseId: string, chatId: number) => void;

// Card work and push dispatch each run under a per-case lock, so concurrent senders never deliver
// the same copy or push twice.
export class Delivery {
  private readonly lock = new KeyedLock();
  private readonly refreshedListeners: CardRefreshedListener[] = [];
  private held = new Map<number, string[]>();

  constructor(
    private readonly api: Api,
    private readonly routing: RoutingConfig,
    private readonly cases: CaseService,
    private readonly logger: Logger,
    private readonly clock: Clock = systemClock,
    private readonly settings?: Settings,
    private readonly board?: Board,
    private readonly pushTiming: PushTiming = defaultPushTiming,
  ) {}

  private readonly pushArmed = new Map<string, number>();
  private readonly pushRuns = new Set<Promise<void>>();

  private async boardChanged(routeKey: string | null): Promise<void> {
    if (routeKey === TEAM_ROUTE) await this.board?.update();
  }

  onCardRefreshed(listener: CardRefreshedListener): void {
    this.refreshedListeners.push(listener);
  }

  routeDescription(record: Pick<CaseRecord, 'routeKey' | 'department' | 'region'>): string {
    if (record.routeKey === SENSITIVE_ROUTE) return routeLabel.sensitive;
    if (record.routeKey === GLOBAL_ROUTE) return routeLabel.global;
    if (record.routeKey !== TEAM_ROUTE) return record.routeKey;
    const dept = record.department ? findDepartment(this.routing, record.department) : undefined;
    const label = dept?.label ?? record.department ?? record.routeKey;
    return record.region ? `${label}, ${record.region}` : label;
  }

  renderCardText(record: CaseRecord, events: CaseEventRecord[]): string {
    return renderCard(record, events, this.routing, Number(berlinDate(this.clock()).slice(0, 4)));
  }

  cardKeyboard(record: CaseRecord): InlineKeyboard {
    const keyboard = new InlineKeyboard();
    const targets = availableReviewerTargets(record.status);
    targets.forEach((target, index) => {
      keyboard.text(BUTTON_FOR_TARGET[target], `r:${ACTION_FOR_TARGET[target]}:${record.id}`);
      if (index % 2 === 1) keyboard.row();
    });
    if (targets.length % 2 === 1) keyboard.row();
    keyboard.text(buttons.reply, `r:reply:${record.id}`).text(buttons.note, `r:note:${record.id}`);
    return keyboard;
  }

  private desiredCopies(record: CaseRecord): Omit<NewCardCopy, 'id'>[] {
    if (record.routeKey === TEAM_ROUTE) {
      return [{ kind: 'TEAM_CARD', chatId: this.routing.team.chatId, threadId: this.routing.team.topicId }];
    }
    return dmRecipients(this.routing, record.routeKey).map((chatId) => ({ kind: 'DM_CARD', chatId, threadId: null }));
  }

  private static copyKey(copy: { kind: CardKind; chatId: number; threadId: number | null }): string {
    return `${copy.kind}:${copy.chatId}:${copy.threadId ?? ''}`;
  }

  private async reconcile(record: CaseRecord): Promise<CardCopy[]> {
    const existing = await this.cases.store.listCards(record.id);
    const desired = this.desiredCopies(record);
    const wanted = new Set(desired.map((c) => Delivery.copyKey(c)));
    const have = new Set(existing.map((c) => Delivery.copyKey(c)));
    for (const copy of existing) {
      if (!wanted.has(Delivery.copyKey(copy))) await this.cases.store.removeCard(copy.id);
    }
    const missing = desired.filter((c) => !have.has(Delivery.copyKey(c))).map((c) => ({ ...c, id: newId() }));
    await this.cases.store.addCards(record.id, missing);
    return this.cases.store.listCards(record.id);
  }

  private sendCard(record: CaseRecord, events: CaseEventRecord[], chatId: number, threadId: number | null) {
    return this.api.sendMessage(chatId, this.renderCardText(record, events), {
      reply_markup: this.cardKeyboard(record),
      ...(threadId ? { message_thread_id: threadId } : {}),
    });
  }

  private replyTo(copy: CardCopy, text: string) {
    if (copy.messageId === null) return Promise.resolve(null);
    return this.api.sendMessage(copy.chatId, text, {
      ...(copy.threadId ? { message_thread_id: copy.threadId } : {}),
      reply_parameters: { message_id: copy.messageId, allow_sending_without_reply: true },
    });
  }

  private additionText(record: CaseRecord, event: CaseEventRecord): string {
    return record.anonymous
      ? reviewer.additionAnonymous(record.reference, readableDate(event.occurredOn), event.text ?? '')
      : reviewer.additionNamed(
          record.reference,
          event.occurredAt ? readableDateTime(event.occurredAt) : readableDate(event.occurredOn),
          event.text ?? '',
        );
  }

  private noticeText(record: CaseRecord, event: CaseEventRecord): string | null {
    const name = event.actorName ?? reviewer.fallbackName;
    switch (event.kind) {
      case 'SUBMITTER_ADDITION':
        return event.text ? this.additionText(record, event) : null;
      case 'WITHDRAWN':
        return reviewer.withdrawnNotice(record.reference);
      case 'STATUS_CHANGE':
        return event.toStatus ? reviewer.relayStatus(name, record.reference, event.toStatus) : null;
      case 'PUBLIC_REPLY':
        return reviewer.relayReply(name, record.reference, event.text ?? '');
      case 'INTERNAL_NOTE':
        return reviewer.relayNote(name, record.reference, event.text ?? '');
    }
  }

  private additionNotices(copy: CardCopy, events: CaseEventRecord[]): NewCardNotice[] {
    return events
      .filter((e) => e.kind === 'SUBMITTER_ADDITION' && e.text)
      .map((e) => ({ id: newId(), cardId: copy.id, eventId: e.id }));
  }

  private async sendPendingCopy(record: CaseRecord, copy: CardCopy, events: CaseEventRecord[]): Promise<CardCopy | null> {
    const sent = await this.sendCard(record, events, copy.chatId, copy.threadId);
    const live: CardCopy = { ...copy, messageId: sent.message_id, deliveryPending: false };
    const delivered = await this.cases.store.markCardDelivered(copy.id, sent.message_id, this.additionNotices(live, events));
    return delivered ? live : null;
  }

  private async drainNotices(
    record: CaseRecord,
    copy: CardCopy,
    events: CaseEventRecord[],
  ): Promise<{ sent: number; failed: boolean }> {
    let sent = 0;
    for (const notice of await this.cases.store.listPendingNotices(copy.id)) {
      const event = events.find((e) => e.id === notice.eventId);
      const text = event ? this.noticeText(record, event) : null;
      if (text !== null) {
        try {
          await this.replyTo(copy, text);
        } catch (error) {
          logError(this.logger, error, copy.kind === 'DM_CARD' ? 'dm_notice_failed' : 'team_notice_failed');
          return { sent, failed: true };
        }
      }
      if ((await this.cases.store.markNoticeDelivered(notice.id)) && text !== null) sent += 1;
    }
    return { sent, failed: false };
  }

  private async settleCopies(
    record: CaseRecord,
    copies: CardCopy[],
    events: CaseEventRecord[],
  ): Promise<{ cards: number; notices: number; failed: boolean }> {
    const result = { cards: 0, notices: 0, failed: false };
    for (const original of copies) {
      let copy = original;
      if (await this.isNapping(copy.chatId)) {
        if (copy.deliveryPending || (await this.cases.store.listPendingNotices(copy.id)).length > 0) {
          this.hold(copy.chatId, record.id);
        }
        continue;
      }
      if (copy.deliveryPending) {
        try {
          const live = await this.sendPendingCopy(record, copy, events);
          if (!live) continue;
          copy = live;
          result.cards += 1;
        } catch (error) {
          logError(this.logger, error, copy.kind === 'DM_CARD' ? 'dm_card_failed' : 'team_card_failed');
          result.failed = true;
          continue;
        }
      }
      const drained = await this.drainNotices(record, copy, events);
      result.notices += drained.sent;
      if (drained.failed) result.failed = true;
    }
    return result;
  }

  private async isNapping(chatId: number): Promise<boolean> {
    return (await this.settings?.isPaused(chatId)) ?? false;
  }

  private hold(chatId: number, caseId: string): void {
    const list = this.held.get(chatId) ?? [];
    if (!list.includes(caseId)) list.push(caseId);
    this.held.set(chatId, list);
  }

  private withCards<T>(caseId: string, work: (record: CaseRecord) => Promise<T>, idle: T): Promise<T> {
    return this.lock.run(`cards:${caseId}`, async () => {
      const record = await this.cases.findById(caseId);
      if (!record || record.deliveryPending) return idle;
      return work(record);
    });
  }

  async release(record: CaseRecord): Promise<boolean> {
    const copies = this.desiredCopies(record).map((c) => ({ ...c, id: newId() }));
    const released = await this.cases.store.releaseCase(record.id, copies);
    await this.syncCards(record.id);
    await this.boardChanged(record.routeKey);
    return released;
  }

  /** Team card edits wait while the team chat naps; private-chat edits never wait, since they make no sound. */
  private async editCopies(
    record: CaseRecord,
    copies: CardCopy[],
    events: CaseEventRecord[],
  ): Promise<{ failedChatIds: number[]; edited: number }> {
    const failedChatIds: number[] = [];
    let edited = 0;
    const teamNapping = await this.isNapping(this.routing.team.chatId);
    for (const copy of copies) {
      if (copy.messageId === null) continue;
      if (teamNapping && copy.kind === 'TEAM_CARD') {
        failedChatIds.push(copy.chatId);
        continue;
      }
      try {
        await this.api.editMessageText(copy.chatId, copy.messageId, this.renderCardText(record, events), {
          reply_markup: this.cardKeyboard(record),
        });
        edited += 1;
      } catch (error) {
        if (isGone(error)) {
          logError(this.logger, error, 'card_edit_gave_up');
        } else if (!isNotModified(error)) {
          logError(this.logger, error, 'card_edit_failed');
          failedChatIds.push(copy.chatId);
          continue;
        }
      }
      await this.cases.store.clearRefreshPending(copy.id);
      for (const listener of this.refreshedListeners) listener(record.id, copy.chatId);
    }
    return { failedChatIds, edited };
  }

  syncCards(
    caseId: string,
    options: { chatId?: number } = {},
  ): Promise<{ cards: number; notices: number; refreshes: number; failed: boolean }> {
    return this.withCards(
      caseId,
      async (record) => {
        const events = await this.cases.listEvents(caseId);
        const all = await this.reconcile(record);
        const copies = options.chatId === undefined ? all : all.filter((c) => c.chatId === options.chatId);
        const behind = copies.filter((c) => c.refreshPending && !c.deliveryPending);
        const { edited } = await this.editCopies(record, behind, events);
        return { ...(await this.settleCopies(record, copies, events)), refreshes: edited };
      },
      { cards: 0, notices: 0, refreshes: 0, failed: false },
    );
  }

  async refreshCards(caseId: string): Promise<RefreshResult> {
    let routeKey: string | null = null;
    const result = await this.withCards(
      caseId,
      async (record) => {
        routeKey = record.routeKey;
        const events = await this.cases.listEvents(caseId);
        const copies = await this.reconcile(record);
        await this.cases.store.markRefreshPending(caseId);
        const { failedChatIds } = await this.editCopies(record, copies, events);
        await this.settleCopies(record, copies, events);
        return { failedChatIds };
      },
      { failedChatIds: [] },
    );
    await this.boardChanged(routeKey);
    return result;
  }

  postEvent(caseId: string, eventId: string, options: { excludeChatId?: number } = {}): Promise<void> {
    return this.withCards(
      caseId,
      async (record) => {
        const events = await this.cases.listEvents(caseId);
        const event = events.find((e) => e.id === eventId);
        const copies = await this.reconcile(record);
        if (event) {
          await this.cases.store.queueNotices(
            copies
              .filter((c) => c.messageId !== null && c.chatId !== options.excludeChatId)
              .map((c) => ({ id: newId(), cardId: c.id, eventId })),
          );
        }
        await this.settleCopies(record, copies, events);
      },
      undefined,
    );
  }

  /**
   * When the old card message cannot be deleted it stays, and its buttons are
   * refused: a press counts only on the recorded message.
   */
  repostCard(caseId: string, place: { chatId: number; threadId: number | null }): Promise<boolean> {
    return this.withCards(
      caseId,
      async (record) => {
        const events = await this.cases.listEvents(caseId);
        const copy = (await this.reconcile(record)).find((c) => c.chatId === place.chatId);
        if (!copy) return false;
        if (copy.deliveryPending) {
          const live = await this.sendPendingCopy(record, copy, events);
          if (live) await this.drainNotices(record, live, events);
          return true;
        }
        const sent = await this.sendCard(record, events, place.chatId, place.threadId);
        const live: CardCopy = {
          ...copy,
          messageId: sent.message_id,
          threadId: copy.kind === 'DM_CARD' ? null : place.threadId,
        };
        await this.cases.store.setCardMessage(copy.id, sent.message_id, live.threadId, this.additionNotices(live, events));
        if (copy.messageId !== null && copy.messageId !== sent.message_id) {
          await this.deleteQuietly(copy.chatId, copy.messageId);
        }
        await this.drainNotices(record, live, events);
        return true;
      },
      false,
    );
  }

  private async deleteQuietly(chatId: number, messageId: number): Promise<void> {
    try {
      await this.api.deleteMessage(chatId, messageId);
    } catch {
      // The old message stays; nothing else changes.
    }
  }

  async teamCardView(caseId: string): Promise<{ text: string; live: { chatId: number; threadId: number | null; messageId: number } | null } | null> {
    const record = await this.cases.findById(caseId);
    if (!record || record.deliveryPending || record.routeKey !== TEAM_ROUTE) return null;
    const events = await this.cases.listEvents(caseId);
    const copy = (await this.cases.store.listCards(caseId)).find(
      (c) => c.kind === 'TEAM_CARD' && c.chatId === this.routing.team.chatId,
    );
    const live =
      copy && copy.messageId !== null && !copy.deliveryPending
        ? { chatId: copy.chatId, threadId: copy.threadId, messageId: copy.messageId }
        : null;
    return { text: this.renderCardText(record, events), live };
  }

  async deleteCards(record: CaseRecord): Promise<void> {
    for (const copy of await this.cases.store.listCards(record.id)) {
      if (copy.messageId === null) continue;
      try {
        await this.api.deleteMessage(copy.chatId, copy.messageId);
      } catch (error) {
        logError(this.logger, error, 'card_delete_failed');
      }
    }
  }

  /** Counts only, never ids. */
  async reportPendingDms(): Promise<void> {
    const { cards, notices, reviewers } = await this.cases.store.countPendingDms();
    this.logger.info(
      { pendingDmCards: cards, pendingDmNotices: notices, reviewersWithPendingDms: reviewers },
      'pending reviewer DMs',
    );
  }

  queuePush(caseId: string): void {
    this.armPush(caseId, this.clock().getTime() + this.pushTiming.delayMs);
  }

  private armPush(caseId: string, dueAt: number): void {
    if ((this.pushArmed.get(caseId) ?? 0) >= dueAt) return;
    this.pushArmed.set(caseId, dueAt);
    const delay = Math.max(0, dueAt - this.clock().getTime());
    this.pushTiming.schedule(() => {
      if (this.pushArmed.get(caseId) === dueAt) this.pushArmed.delete(caseId);
      const run = this.dispatchPushes(caseId)
        .then(() => undefined)
        .catch((error: unknown) => logError(this.logger, error, 'push_dispatch_failed'));
      this.pushRuns.add(run);
      void run.finally(() => this.pushRuns.delete(run));
    }, delay);
  }

  async pushesSettled(): Promise<void> {
    while (this.pushRuns.size > 0) await Promise.all([...this.pushRuns]);
  }

  /**
   * Anonymous submitters are never pushed to. The pending pushes are re-read
   * under the lock, so a timer and a batch never send one twice.
   */
  dispatchPushes(caseId: string): Promise<number> {
    return this.lock.run(`push:${caseId}`, async () => {
      const record = await this.cases.findById(caseId);
      const pending = await this.cases.store.listPushPending(caseId);
      if (pending.length === 0) return 0;
      if (!record || record.anonymous || !record.submitter) {
        for (const event of pending) await this.cases.store.clearPushPending(event.id);
        return 0;
      }
      const newest = Math.max(...pending.map((e) => e.occurredAt?.getTime() ?? 0));
      const dueAt = newest + this.pushTiming.delayMs;
      if (this.clock().getTime() < dueAt) {
        this.armPush(caseId, dueAt);
        return 0;
      }

      const events = await this.cases.listEvents(caseId);
      const batch = new Set(pending.map((e) => e.id));
      const lastOutside = Math.max(
        0,
        ...events
          .filter((e) => !batch.has(e.id) && (e.kind === 'STATUS_CHANGE' || e.kind === 'WITHDRAWN'))
          .map((e) => e.seq),
      );
      const items: CaseEventRecord[] = [];
      for (const event of pending) {
        const stale = event.kind === 'STATUS_CHANGE' && event.seq < lastOutside;
        if (stale || this.pushText(record, event) === null) {
          await this.cases.store.clearPushPending(event.id);
          continue;
        }
        items.push(event);
      }
      if (items.length === 0) return 0;

      let sent = 0;
      const messages = this.pushMessages(record, items);
      for (let i = 0; i < messages.length; i += 1) {
        const message = messages[i]!;
        try {
          await this.api.sendMessage(record.submitter.chatId, message.text);
        } catch (error) {
          logError(this.logger, error, 'push_failed');
          if (error instanceof GrammyError && error.error_code === 403) {
            for (const rest of messages.slice(i)) {
              for (const event of rest.events) await this.cases.store.clearPushPending(event.id);
            }
          }
          break;
        }
        for (const event of message.events) {
          if (await this.cases.store.clearPushPending(event.id)) sent += 1;
        }
      }
      return sent;
    });
  }

  async dispatchDuePushes(): Promise<{ pushes: number; failures: number }> {
    const result = { pushes: 0, failures: 0 };
    const caseIds = new Set((await this.cases.store.listPushPending()).map((e) => e.caseId));
    for (const caseId of caseIds) {
      try {
        result.pushes += await this.dispatchPushes(caseId);
      } catch (error) {
        result.failures += 1;
        logError(this.logger, error, 'batch_push_failed');
      }
    }
    return result;
  }

  private pushText(record: CaseRecord, event: CaseEventRecord): string | null {
    if (event.kind === 'STATUS_CHANGE' && event.toStatus) {
      return push.statusChanged(record.reference, event.toStatus, event.text);
    }
    if (event.kind === 'PUBLIC_REPLY' && event.text) return push.publicReply(record.reference, event.text);
    return null;
  }

  private pushMessages(record: CaseRecord, items: CaseEventRecord[]): { text: string; events: CaseEventRecord[] }[] {
    if (items.length === 1) return [{ text: this.pushText(record, items[0]!)!, events: items }];
    const messages: { text: string; events: CaseEventRecord[] }[] = [];
    let blocks: string[] = [];
    let events: CaseEventRecord[] = [];
    const flush = () => {
      if (events.length === 0) return;
      messages.push({ text: push.updates(record.reference, blocks), events });
      blocks = [];
      events = [];
    };
    for (const event of items) {
      const block =
        event.kind === 'STATUS_CHANGE' ? push.statusBlock(event.toStatus!, event.text) : push.replyBlock(event.text ?? '');
      if (events.length > 0 && visibleLength(push.updates(record.reference, [...blocks, block])) > MESSAGE_CHUNK) flush();
      blocks.push(block);
      events.push(event);
    }
    flush();
    return messages;
  }

  async deliverCase(record: CaseRecord): Promise<void> {
    try {
      await this.release(record);
    } catch (error) {
      logError(this.logger, error, 'case_delivery_failed');
    }
  }

  async deliverSubmitterEvent(record: CaseRecord, event: CaseEventRecord): Promise<void> {
    try {
      const fresh = await this.cases.findById(record.id);
      if (!fresh || fresh.deliveryPending) return;
      await this.deliverEvent(fresh, event);
      await this.cases.store.markEventDelivered(event.id);
    } catch (error) {
      logError(this.logger, error, 'event_delivery_failed');
    }
  }

  private async deliverEvent(record: CaseRecord, event: CaseEventRecord): Promise<void> {
    if (event.kind === 'SUBMITTER_ADDITION' && event.text) {
      await this.refreshCards(record.id);
      await this.postEvent(record.id, event.id);
    } else if (event.kind === 'WITHDRAWN') {
      await this.refreshCards(record.id);
      await this.postEvent(record.id, event.id);
    }
  }

  private async postingOrder(
    caseIds: string[],
    options: { chatId?: number; onlyChat?: boolean } = {},
  ): Promise<string[]> {
    const chatId = options.chatId ?? this.routing.team.chatId;
    const order = this.held.get(chatId) ?? [];
    const rank = (id: string) => {
      const index = order.indexOf(id);
      return index === -1 ? Number.POSITIVE_INFINITY : index;
    };
    const keyed = await Promise.all(
      caseIds.map(async (id) => ({ id, record: await this.cases.findById(id) })),
    );
    const inChat = (routeKey: string | undefined) =>
      chatId === this.routing.team.chatId
        ? routeKey === TEAM_ROUTE
        : routeKey !== undefined && dmRecipients(this.routing, routeKey).includes(chatId);
    return keyed
      .filter((k) => !options.onlyChat || inChat(k.record?.routeKey))
      .sort(
        (a, b) =>
          rank(a.id) - rank(b.id) ||
          (a.record?.submittedOn ?? '').localeCompare(b.record?.submittedOn ?? '') ||
          (a.record?.reference ?? '').localeCompare(b.record?.reference ?? ''),
      )
      .map((k) => k.id);
  }

  private async pruneHeld(): Promise<void> {
    if (this.held.size === 0) return;
    const checked = new Map([...this.held].map(([chatId, ids]) => [chatId, new Set(ids)]));
    const pending = new Set(await this.cases.store.listCaseIdsWithPendingDelivery());
    for (const [chatId, ids] of this.held) {
      const before = checked.get(chatId) ?? new Set<string>();
      const kept = ids.filter((id) => !before.has(id) || pending.has(id));
      if (kept.length > 0) this.held.set(chatId, kept);
      else this.held.delete(chatId);
    }
  }

  async postHeld(chatId: number): Promise<{ cards: number; notices: number }> {
    const result = { cards: 0, notices: 0 };
    const ids = await this.postingOrder(await this.cases.store.listCaseIdsWithPendingDelivery(), {
      chatId,
      onlyChat: true,
    });
    for (const caseId of ids) {
      try {
        const sent = await this.syncCards(caseId, { chatId });
        result.cards += sent.cards;
        result.notices += sent.notices;
        if (sent.failed) break;
      } catch (error) {
        logError(this.logger, error, 'resume_item_failed');
        break;
      }
    }
    await this.pruneHeld();
    if (chatId === this.routing.team.chatId && this.board?.isPending) await this.board.update();
    return result;
  }

  async runBatch(): Promise<BatchResult> {
    const result: BatchResult = {
      cards: 0,
      copies: 0,
      notices: 0,
      additions: 0,
      withdrawals: 0,
      pushes: 0,
      refreshes: 0,
      failures: 0,
    };
    const pendingCaseIds = await this.cases.store.listPendingCaseIds();
    const pendingEvents = await this.cases.store.listPendingEvents();
    const eventsByCase = new Map<string, CaseEventRecord[]>();
    for (const event of pendingEvents) {
      const list = eventsByCase.get(event.caseId) ?? [];
      list.push(event);
      eventsByCase.set(event.caseId, list);
    }
    const caseIds = [...new Set([...pendingCaseIds, ...eventsByCase.keys()])];

    for (const caseId of caseIds) {
      try {
        let record = await this.cases.findById(caseId);
        if (!record) continue;
        if (record.deliveryPending) {
          if (await this.release(record)) result.cards += 1;
          record = { ...record, deliveryPending: false };
        }
        for (const event of eventsByCase.get(caseId) ?? []) {
          await this.deliverEvent(record, event);
          await this.cases.store.markEventDelivered(event.id);
          if (event.kind === 'SUBMITTER_ADDITION') result.additions += 1;
          else if (event.kind === 'WITHDRAWN') result.withdrawals += 1;
        }
      } catch (error) {
        result.failures += 1;
        logError(this.logger, error, 'batch_item_failed');
      }
    }

    for (const caseId of await this.postingOrder(await this.cases.store.listCaseIdsWithPendingDelivery())) {
      try {
        const sent = await this.syncCards(caseId);
        result.copies += sent.cards;
        result.notices += sent.notices;
        result.refreshes += sent.refreshes;
      } catch (error) {
        result.failures += 1;
        logError(this.logger, error, 'batch_copy_failed');
      }
    }

    await this.pruneHeld();
    if (this.board) await this.board.update({ existingOnly: !this.board.isPending });

    const pushed = await this.dispatchDuePushes();
    result.pushes += pushed.pushes;
    result.failures += pushed.failures;

    if (caseIds.length > 0 || result.pushes > 0 || result.copies > 0 || result.notices > 0 || result.refreshes > 0) {
      this.logger.info({ ...result }, 'batch retried');
    }
    return result;
  }
}
