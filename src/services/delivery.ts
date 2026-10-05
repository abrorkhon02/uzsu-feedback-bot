import { randomInt } from 'node:crypto';
import { GrammyError, InlineKeyboard, type Api } from 'grammy';
import { dmRecipients, findDepartment, GLOBAL_ROUTE, SENSITIVE_ROUTE, TEAM_ROUTE, type RoutingConfig } from '../config';
import { buttons, caseKindLabel, push, reviewer, routeLabel, statusLabel } from '../copy';
import { berlinDateTime } from '../domain/dates';
import { availableReviewerTargets, type ReviewerTargetStatus } from '../domain/status';
import { newId } from '../domain/keys';
import type { CardCopy, CardKind, CaseEventRecord, CaseRecord, NewCardCopy } from '../domain/types';
import { KeyedLock } from '../keyedLock';
import { logError, type Logger } from '../logger';
import type { CaseService } from './caseService';

const TELEGRAM_MAX_TEXT = 4096;

/** Callback data actions on a reviewer card: r:<action>:<caseId>. */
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
  /** Cases released to their reviewers. */
  cards: number;
  /** Card copies delivered on retry (for example a reviewer's DM). */
  copies: number;
  additions: number;
  withdrawals: number;
  superseded: number;
  pushes: number;
  failures: number;
}

function truncate(text: string): string {
  if (text.length <= TELEGRAM_MAX_TEXT) return text;
  return `${text.slice(0, TELEGRAM_MAX_TEXT - 2)} …`;
}

function shuffle<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function isNotModified(error: unknown): boolean {
  return error instanceof GrammyError && /not modified/i.test(error.description);
}

/**
 * Everything the bot sends about a case: the card copies (the team card, or
 * one DM card per reviewer), notices replying to them, pushes to named
 * submitters, and the hourly batch that releases anonymous cases and
 * delivers anonymous submitter actions.
 *
 * Card work for a case runs under one per-case lock and push dispatch under
 * another, so concurrent senders never deliver the same copy or push twice.
 */
export class Delivery {
  private readonly lock = new KeyedLock();

  constructor(
    private readonly api: Api,
    private readonly routing: RoutingConfig,
    private readonly cases: CaseService,
    private readonly logger: Logger,
  ) {}

  routeDescription(record: CaseRecord): string {
    if (record.routeKey === SENSITIVE_ROUTE) return routeLabel.sensitive;
    if (record.routeKey === GLOBAL_ROUTE) return routeLabel.global;
    if (record.routeKey !== TEAM_ROUTE) return record.routeKey;
    const dept = record.department ? findDepartment(this.routing, record.department) : undefined;
    const label = dept?.label ?? record.department ?? record.routeKey;
    return record.region ? `${label}, ${record.region}` : label;
  }

  renderCardText(record: CaseRecord, events: CaseEventRecord[]): string {
    const c = reviewer.card;
    const lines: string[] = [];
    lines.push(c.header(record.reference, caseKindLabel(record.type, record.sentiment)));
    lines.push(`${c.route}: ${this.routeDescription(record)}`);
    lines.push(`${c.status}: ${statusLabel[record.status]}`);
    if (record.anonymous || !record.submitter || !record.submittedAt) {
      lines.push(c.anonymous(record.submittedOn));
    } else {
      lines.push(
        c.named(
          record.submitter.displayName,
          record.submitter.username,
          berlinDateTime(record.submittedAt),
        ),
      );
    }
    lines.push('');
    const bodyLabel =
      record.type === 'IDEA'
        ? c.problem
        : record.type === 'FEEDBACK'
          ? c.message
          : record.type === 'PERSON'
            ? c.situation
            : c.concern;
    lines.push(`${bodyLabel}:`, record.body);
    if (record.solution) lines.push('', `${c.solution}:`, record.solution);
    const closing = [...events]
      .reverse()
      .find((e) => e.kind === 'STATUS_CHANGE' && (e.toStatus === 'IMPLEMENTED' || e.toStatus === 'DECLINED'));
    if (closing?.text && closing.toStatus === record.status) {
      lines.push('', `${record.status === 'IMPLEMENTED' ? c.result : c.reason}:`, closing.text);
    }
    return truncate(lines.join('\n'));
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

  /** Where copies of a released case belong under the current config. */
  private desiredCopies(record: CaseRecord): Omit<NewCardCopy, 'id'>[] {
    if (record.routeKey === TEAM_ROUTE) {
      return [{ kind: 'TEAM_CARD', chatId: this.routing.team.chatId, threadId: this.routing.team.topicId ?? null }];
    }
    return dmRecipients(this.routing, record.routeKey).map((chatId) => ({ kind: 'DM_CARD', chatId, threadId: null }));
  }

  private static copyKey(copy: { kind: CardKind; chatId: number; threadId: number | null }): string {
    return `${copy.kind}:${copy.chatId}:${copy.threadId ?? ''}`;
  }

  /**
   * Brings a released case's copies in line with the config: a copy whose
   * chat, topic or reviewer is no longer configured gets no further updates
   * (its row is removed), and a newly configured place gets a pending copy.
   */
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
    return this.api.sendMessage(copy.chatId, truncate(text), {
      ...(copy.threadId ? { message_thread_id: copy.threadId } : {}),
      reply_parameters: { message_id: copy.messageId, allow_sending_without_reply: true },
    });
  }

  private additionText(record: CaseRecord, event: CaseEventRecord): string {
    return record.anonymous
      ? reviewer.additionAnonymous(record.reference, event.occurredOn, event.text ?? '')
      : reviewer.additionNamed(
          record.reference,
          event.occurredAt ? berlinDateTime(event.occurredAt) : event.occurredOn,
          event.text ?? '',
        );
  }

  /**
   * Sends every pending copy. A copy delivered late (a reviewer who had not
   * started the bot yet) also receives the details the submitter added
   * before, so every copy ends up complete. Failures stay pending for the
   * hourly batch. Must run under the case's card lock.
   */
  private async deliverPending(record: CaseRecord, copies: CardCopy[], events: CaseEventRecord[]): Promise<number> {
    let delivered = 0;
    for (const copy of copies) {
      if (!copy.deliveryPending) continue;
      try {
        const sent = await this.sendCard(record, events, copy.chatId, copy.threadId);
        if (!(await this.cases.store.markCardDelivered(copy.id, sent.message_id))) continue;
        delivered += 1;
        const live: CardCopy = { ...copy, messageId: sent.message_id, deliveryPending: false };
        for (const event of events) {
          if (event.kind === 'SUBMITTER_ADDITION' && !event.deliveryPending && event.text) {
            await this.replyTo(live, this.additionText(record, event));
          }
        }
      } catch (error) {
        logError(this.logger, error, copy.kind === 'DM_CARD' ? 'dm_card_failed' : 'team_card_failed');
      }
    }
    return delivered;
  }

  private withCards<T>(caseId: string, work: (record: CaseRecord) => Promise<T>, idle: T): Promise<T> {
    return this.lock.run(`cards:${caseId}`, async () => {
      const record = await this.cases.findById(caseId);
      // A case reaches reviewers only once released (anonymous: at the batch).
      if (!record || record.deliveryPending) return idle;
      return work(record);
    });
  }

  /**
   * Releases a pending case to its reviewers and sends its copies. Returns
   * true when this call released it.
   */
  async release(record: CaseRecord): Promise<boolean> {
    const copies = this.desiredCopies(record).map((c) => ({ ...c, id: newId() }));
    const released = await this.cases.store.releaseCase(record.id, copies);
    await this.syncCards(record.id);
    return released;
  }

  /** Sends the pending copies of a released case. Returns how many were sent. */
  syncCards(caseId: string): Promise<number> {
    return this.withCards(
      caseId,
      async (record) => {
        const events = await this.cases.listEvents(caseId);
        return this.deliverPending(record, await this.reconcile(record), events);
      },
      0,
    );
  }

  /** Shows the current status on every copy, sending any pending copy too. */
  refreshCards(caseId: string): Promise<void> {
    return this.withCards(
      caseId,
      async (record) => {
        const events = await this.cases.listEvents(caseId);
        const copies = await this.reconcile(record);
        for (const copy of copies) {
          if (copy.messageId === null) continue;
          try {
            await this.api.editMessageText(copy.chatId, copy.messageId, this.renderCardText(record, events), {
              reply_markup: this.cardKeyboard(record),
            });
          } catch (error) {
            if (!isNotModified(error)) logError(this.logger, error, 'card_edit_failed');
          }
        }
        await this.deliverPending(record, copies, events);
      },
      undefined,
    );
  }

  /**
   * Sends a notice as a reply to every delivered copy, except copies in
   * `excludeChatId` (the chat the acting reviewer already sees). Returns the
   * number of copies reached.
   */
  postToCards(caseId: string, text: string, excludeChatId?: number): Promise<number> {
    return this.withCards(
      caseId,
      async (record) => {
        const events = await this.cases.listEvents(caseId);
        const copies = await this.reconcile(record);
        await this.deliverPending(record, copies, events);
        let reached = 0;
        for (const copy of await this.cases.store.listCards(caseId)) {
          if (copy.messageId === null || copy.chatId === excludeChatId) continue;
          try {
            if (await this.replyTo(copy, text)) reached += 1;
          } catch (error) {
            logError(this.logger, error, copy.kind === 'DM_CARD' ? 'dm_notice_failed' : 'team_notice_failed');
          }
        }
        return reached;
      },
      0,
    );
  }

  /**
   * Reposts the card for /case at the given place, which must hold one of
   * the case's copies, and points that copy at the new message.
   */
  repostCard(caseId: string, place: { chatId: number; threadId: number | null }): Promise<boolean> {
    return this.withCards(
      caseId,
      async (record) => {
        const events = await this.cases.listEvents(caseId);
        const copy = (await this.reconcile(record)).find((c) => c.chatId === place.chatId);
        if (!copy) return false;
        const sent = await this.sendCard(record, events, place.chatId, place.threadId);
        if (copy.deliveryPending) await this.cases.store.markCardDelivered(copy.id, sent.message_id);
        else await this.cases.store.setCardMessage(copy.id, sent.message_id, copy.kind === 'DM_CARD' ? null : place.threadId);
        return true;
      },
      false,
    );
  }

  /** Best-effort removal of every copy, used by the retention job. */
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

  /** Logs how many reviewer DM copies are failing; counts only, never ids. */
  async reportPendingDms(): Promise<void> {
    const { cards, reviewers } = await this.cases.store.countPendingDmCards();
    this.logger.info({ pendingDmCards: cards, reviewersWithPendingDms: reviewers }, 'pending reviewer DMs');
  }

  /**
   * Sends every pending push of a case to its named submitter, in seq order.
   * Anonymous submitters are never pushed to.
   *
   * All dispatch for one case runs under a per-case lock and re-reads the
   * pending pushes inside it, so an immediate send and a batch retry never
   * send the same event twice. A status push is dropped (cleared, not sent)
   * when the case has a later status event, so the member never receives an
   * outdated status. Public replies are always sent. On a failure the
   * remaining pushes wait for the next batch, which keeps them in order;
   * a 403 (the bot was blocked) clears the failed push instead.
   * Returns the number of pushes sent.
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
      const events = await this.cases.listEvents(caseId);
      const lastStatusSeq = Math.max(
        0,
        ...events
          .filter((e) => e.seq !== null && (e.kind === 'STATUS_CHANGE' || (e.kind === 'WITHDRAWN' && !e.superseded)))
          .map((e) => e.seq!),
      );
      let sent = 0;
      for (const event of pending) {
        const text = this.pushText(record, event);
        const stale = event.kind === 'STATUS_CHANGE' && event.seq !== null && event.seq < lastStatusSeq;
        if (text === null || stale) {
          await this.cases.store.clearPushPending(event.id);
          continue;
        }
        try {
          await this.api.sendMessage(record.submitter.chatId, truncate(text));
        } catch (error) {
          logError(this.logger, error, 'push_failed');
          if (error instanceof GrammyError && error.error_code === 403) {
            await this.cases.store.clearPushPending(event.id);
            continue;
          }
          break;
        }
        if (await this.cases.store.clearPushPending(event.id)) sent += 1;
      }
      return sent;
    });
  }

  private pushText(record: CaseRecord, event: CaseEventRecord): string | null {
    if (event.kind === 'STATUS_CHANGE' && event.toStatus) {
      return push.statusChanged(record.reference, event.toStatus, event.text);
    }
    if (event.kind === 'PUBLIC_REPLY' && event.text) return push.publicReply(record.reference, event.text);
    return null;
  }

  /** Immediate release of a new named case. Failed copies are retried by the batch. */
  async deliverNamedCase(record: CaseRecord): Promise<void> {
    if (record.anonymous) return;
    try {
      await this.release(record);
    } catch (error) {
      logError(this.logger, error, 'named_delivery_failed');
    }
  }

  /** Immediate delivery of a named submitter event. Failures are retried by the batch. */
  async deliverNamedEvent(record: CaseRecord, event: CaseEventRecord): Promise<void> {
    if (record.anonymous) return;
    try {
      const fresh = await this.cases.findById(record.id);
      if (!fresh || fresh.deliveryPending) return; // The batch releases the case first.
      await this.deliverEvent(fresh, event);
      await this.cases.store.markEventDelivered(event.id);
    } catch (error) {
      logError(this.logger, error, 'named_delivery_failed');
    }
  }

  private async deliverEvent(record: CaseRecord, event: CaseEventRecord): Promise<void> {
    if (event.kind === 'SUBMITTER_ADDITION' && event.text) {
      await this.postToCards(record.id, this.additionText(record, event));
    } else if (event.kind === 'WITHDRAWN') {
      await this.refreshCards(record.id);
      await this.postToCards(record.id, reviewer.withdrawnNotice(record.reference));
    }
  }

  /**
   * Settles a pending event of a case that was never posted (withdrawn
   * before its first batch): nothing is sent, the event is recorded.
   */
  private async settleUnposted(event: CaseEventRecord): Promise<void> {
    if (event.kind === 'WITHDRAWN') {
      const outcome = await this.cases.settleWithdrawal(event.id);
      if (outcome === 'superseded') return; // Already recorded as delivered.
    } else {
      await this.cases.store.assignSeq(event.id);
    }
    await this.cases.store.markEventDelivered(event.id);
  }

  /**
   * Hourly batch. Delivers pending cards and pending submitter actions in a
   * random order across cases, so delivery order says nothing about when
   * each item was submitted. A pending anonymous action gets its seq here,
   * after every reviewer event recorded before the batch. The batch also
   * retries named deliveries and pushes whose immediate attempt failed.
   */
  async runBatch(): Promise<BatchResult> {
    const result: BatchResult = {
      cards: 0,
      copies: 0,
      additions: 0,
      withdrawals: 0,
      superseded: 0,
      pushes: 0,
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
    const caseIds = shuffle([...new Set([...pendingCaseIds, ...eventsByCase.keys()])]);

    for (const caseId of caseIds) {
      try {
        let record = await this.cases.findById(caseId);
        if (!record) continue;
        // listPendingEvents returns each case's events in order: those with
        // a seq first, then the deferred ones in the member's own order.
        const events = eventsByCase.get(caseId) ?? [];

        if (record.deliveryPending) {
          if (record.anonymous && events.some((e) => e.kind === 'WITHDRAWN')) {
            // Withdrawn before the team ever saw it: record it, post nothing.
            for (const event of events) await this.settleUnposted(event);
            await this.cases.store.markCaseDelivered(caseId);
            continue;
          }
          if (await this.release(record)) result.cards += 1;
          record = { ...record, deliveryPending: false };
        }

        for (const event of events) {
          if (event.kind === 'SUBMITTER_ADDITION') {
            await this.cases.store.assignSeq(event.id);
            await this.deliverEvent(record, event);
            result.additions += 1;
          } else if (event.kind === 'WITHDRAWN') {
            // Applies from any open status. A case that closed meanwhile
            // keeps its status, and the withdrawal is recorded as superseded.
            const outcome = await this.cases.settleWithdrawal(event.id);
            if (outcome === 'superseded') {
              result.superseded += 1;
              continue;
            }
            await this.deliverEvent(record, event);
            result.withdrawals += 1;
          }
          await this.cases.store.markEventDelivered(event.id);
        }
      } catch (error) {
        result.failures += 1;
        logError(this.logger, error, 'batch_item_failed');
      }
    }

    // Copies that failed earlier, such as DMs to a reviewer who had not yet
    // started the bot.
    for (const caseId of await this.cases.store.listCaseIdsWithPendingCards()) {
      try {
        result.copies += await this.syncCards(caseId);
      } catch (error) {
        result.failures += 1;
        logError(this.logger, error, 'batch_copy_failed');
      }
    }

    const pushCaseIds = new Set((await this.cases.store.listPushPending()).map((e) => e.caseId));
    for (const caseId of pushCaseIds) {
      try {
        result.pushes += await this.dispatchPushes(caseId);
      } catch (error) {
        result.failures += 1;
        logError(this.logger, error, 'batch_push_failed');
      }
    }

    if (caseIds.length > 0 || result.pushes > 0 || result.copies > 0) this.logger.info({ ...result }, 'batch delivered');
    return result;
  }
}
