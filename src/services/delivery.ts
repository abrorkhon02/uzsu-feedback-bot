import type { Api } from 'grammy';
import { dmRecipients, SENSITIVE_ROUTE, TEAM_ROUTE, workGroupFor } from '../config';
import type { RoutingConfig } from '../config.types';
import { berlinDate } from '../domain/dates';
import { isGroupCard } from '../domain/domain.types';
import type {
  CardCopy,
  CardKind,
  CardPlace,
  CaseEventRecord,
  CaseRecord,
  Clock,
  MessagePlace,
  NewCardCopy,
  NewCardNotice,
} from '../domain/domain.types';
import { newId } from '../domain/keys';
import { deleteQuietly } from './chatMessages';
import { KeyedLock } from '../keyedLock';
import { logError } from '../logger';
import type { Logger } from '../logger.types';
import { IN_PRIVATE, inGroup, ON_CARD, TELEGRAM_MAX_TEXT, visibleLength } from '../text';
import type { RefTarget } from '../text.types';
import type { Board } from './board';
import { cardKeyboard, noticeText, renderCard } from './card';
import type { CaseStore } from '../store/store.types';
import type {
  BatchResult,
  CardRefreshedListener,
  DrainResult,
  EditResult,
  PostedCounts,
  PostEventOptions,
  RefreshResult,
  SettleResult,
  SyncOptions,
  SyncResult,
} from './delivery.types';
import { HeldOrder } from './heldOrder';
import type { SubmitterPushes } from './pushes';
import type { SensitiveGroupGuard } from './sensitiveGuard';
import type { Settings } from './settings';
import { isGoneForGood, isNotModified } from './telegramErrors';

/** Where a delivered copy's card message is, or null while it has none. */
function livePlace(copy: CardCopy): MessagePlace | null {
  return copy.messageId !== null && !copy.deliveryPending
    ? { chatId: copy.chatId, threadId: copy.threadId, messageId: copy.messageId }
    : null;
}

const FAILURE_EVENT: Record<CardKind, { card: string; notice: string }> = {
  TEAM_CARD: { card: 'team_card_failed', notice: 'team_notice_failed' },
  SENSITIVE_CARD: { card: 'sensitive_card_failed', notice: 'sensitive_notice_failed' },
  DM_CARD: { card: 'dm_card_failed', notice: 'dm_notice_failed' },
};

/**
 * Card work for a case runs under a per-case lock, so concurrent senders never deliver the same copy twice.
 *
 * Nothing about a confidential case is sent to or edited in the
 * confidential group unless the group passes its membership check (the
 * guard). While it fails, the case goes by private message to each
 * sensitive reviewer the check found in the group, and the group copy keeps
 * what it owes until the group passes again.
 */
export class Delivery {
  private readonly lock = new KeyedLock();
  private readonly refreshedListeners: CardRefreshedListener[] = [];
  private readonly heldOrder: HeldOrder;

  public constructor(
    private readonly api: Api,
    private readonly routing: RoutingConfig,
    private readonly store: CaseStore,
    private readonly logger: Logger,
    private readonly clock: Clock,
    private readonly settings: Settings,
    /** The open-cases boards: the team topic's, and the confidential group's when configured. */
    private readonly boards: Board[],
    private readonly pushes: SubmitterPushes,
    private readonly guard: SensitiveGroupGuard,
  ) {
    this.heldOrder = new HeldOrder(routing, store);
  }

  private static copyKey(copy: Pick<CardCopy, 'kind' | 'chatId' | 'threadId'>): string {
    return `${copy.kind}:${copy.chatId}:${copy.threadId ?? ''}`;
  }

  /**
   * Sensitive reviewers a fresh membership check finds outside the
   * confidential group: they get no confidential case by private message
   * and may not open or act on one there. Empty without a confidential
   * group; a check Telegram refused keeps the previous answer.
   */
  public async reviewersOutsideGroup(): Promise<ReadonlySet<number>> {
    if (!this.routing.sensitive) return new Set();
    await this.guard.allows();
    return this.guard.absentReviewers();
  }

  /**
   * How a case reference links in a message that goes where `copy` is: in
   * a group, to the live card in that same group (plain text without one);
   * in a private chat, the bot deep link.
   */
  public refTargetFor(copy: CardCopy): RefTarget {
    return isGroupCard(copy.kind) ? inGroup(copy.chatId, livePlace(copy)) : IN_PRIVATE;
  }

  /** The target for a message about a case posted in the group `chatId`: its live card there, or none. */
  public async groupTarget(caseId: string, chatId: number): Promise<RefTarget> {
    const copy = (await this.store.listCards(caseId)).find((c) => isGroupCard(c.kind) && c.chatId === chatId);
    return inGroup(chatId, copy ? livePlace(copy) : null);
  }

  public onCardRefreshed(listener: CardRefreshedListener): void {
    this.refreshedListeners.push(listener);
  }

  public async refreshCards(caseId: string): Promise<RefreshResult> {
    let routeKey: string | null = null;
    const result = await this.withCards(
      caseId,
      async (record) => {
        routeKey = record.routeKey;
        const events = await this.store.listEvents(caseId);
        const copies = await this.reconcile(record);
        await this.store.markRefreshPending(caseId);
        const { failedChatIds } = await this.editCopies(record, copies, events);
        await this.settleCopies(record, copies, events);
        return { failedChatIds };
      },
      { failedChatIds: [] },
    );
    await this.boardChanged(routeKey);
    return result;
  }

  public postEvent(caseId: string, eventId: string, options: PostEventOptions = {}): Promise<void> {
    return this.withCards(
      caseId,
      async (record) => {
        const events = await this.store.listEvents(caseId);
        const event = events.find((e) => e.id === eventId);
        const copies = await this.reconcile(record);
        if (event) {
          await this.store.queueNotices(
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
  public repostCard(caseId: string, place: CardPlace): Promise<boolean> {
    return this.withCards(
      caseId,
      async (record) => {
        const events = await this.store.listEvents(caseId);
        const copies = await this.reconcile(record);
        const copy = copies.find((c) => c.chatId === place.chatId);
        if (!copy) return false;
        if (copy.kind === 'SENSITIVE_CARD' && !(await this.groupAllowed())) {
          // Nothing is posted in the group while it fails its membership
          // check: the case goes to each sensitive reviewer privately instead.
          await this.settleCopies(record, await this.guardGroupCopy(record, copies, true), events);
          return true;
        }
        if (copy.deliveryPending) {
          const live = await this.sendPendingCopy(record, copy, events);
          if (live) await this.drainNotices(record, live, events);
          return true;
        }
        const sent = await this.sendCard(record, events, place.chatId, place.threadId, false);
        const live: CardCopy = {
          ...copy,
          messageId: sent.message_id,
          threadId: copy.kind === 'DM_CARD' ? null : place.threadId,
        };
        await this.store.setCardMessage(copy.id, sent.message_id, live.threadId, this.additionNotices(live, events));
        if (copy.messageId !== null && copy.messageId !== sent.message_id) {
          await deleteQuietly(this.api, copy.chatId, copy.messageId);
        }
        await this.drainNotices(record, live, events);
        return true;
      },
      false,
    );
  }

  /**
   * A read-only view, for a private chat, of a released case whose card
   * lives in a group topic: a team case, or a confidential case with a copy
   * in the confidential group. The footer gets the live card's place (null
   * while it has no live message, for example during a nap or a retry), and
   * the card text is shortened so that it and the footer fit in one
   * Telegram message. Null for any other case. Writes nothing.
   */
  public async groupCardView(caseId: string, footerFor: (live: MessagePlace | null) => string): Promise<string | null> {
    const record = await this.store.findCaseById(caseId);
    if (!record || record.deliveryPending) return null;
    const group = workGroupFor(this.routing, record.routeKey);
    if (!group) return null;
    const events = await this.store.listEvents(caseId);
    const copy = (await this.store.listCards(caseId)).find((c) => isGroupCard(c.kind) && c.chatId === group.chatId);
    // A confidential case without a group copy is shown from the reviewer's own private copy instead.
    if (!copy && record.routeKey !== TEAM_ROUTE) return null;
    const footer = `\n\n${footerFor(copy ? livePlace(copy) : null)}`;
    // Shown in a private chat: the reference is the bot deep link there.
    return `${this.renderCardText(record, events, IN_PRIVATE, TELEGRAM_MAX_TEXT - visibleLength(footer))}${footer}`;
  }

  /**
   * Sends a confidential case to each sensitive reviewer by private message
   * when the confidential group fails its membership check (for a text
   * action pressed in the group, whose prompt cannot be posted there).
   * Returns true when the group failed the check.
   */
  public sendPrivately(caseId: string): Promise<boolean> {
    return this.withCards(
      caseId,
      async (record) => {
        if (record.routeKey !== SENSITIVE_ROUTE || (await this.groupAllowed())) return false;
        const events = await this.store.listEvents(caseId);
        const copies = await this.guardGroupCopy(record, await this.reconcile(record), true);
        await this.settleCopies(record, copies, events);
        return true;
      },
      false,
    );
  }

  public async deleteCards(record: CaseRecord): Promise<void> {
    for (const copy of await this.store.listCards(record.id)) {
      if (copy.messageId === null) continue;
      try {
        await this.api.deleteMessage(copy.chatId, copy.messageId);
      } catch (error) {
        logError(this.logger, error, 'card_delete_failed');
      }
    }
  }

  /** Counts only, never ids. */
  public async reportPendingDms(): Promise<void> {
    const { cards, notices, reviewers } = await this.store.countPendingDms();
    this.logger.info(
      { pendingDmCards: cards, pendingDmNotices: notices, reviewersWithPendingDms: reviewers },
      'pending reviewer DMs',
    );
  }

  public async deliverCase(record: CaseRecord): Promise<void> {
    try {
      await this.release(record);
    } catch (error) {
      logError(this.logger, error, 'case_delivery_failed');
    }
  }

  public async deliverSubmitterEvent(record: CaseRecord, event: CaseEventRecord): Promise<void> {
    try {
      const fresh = await this.store.findCaseById(record.id);
      if (!fresh || fresh.deliveryPending) return;
      await this.deliverEvent(fresh, event);
      await this.store.markEventDelivered(event.id);
    } catch (error) {
      logError(this.logger, error, 'event_delivery_failed');
    }
  }

  public async postHeld(chatId: number): Promise<PostedCounts> {
    const result = { cards: 0, notices: 0 };
    const ids = await this.heldOrder.order(await this.store.listCaseIdsWithPendingDelivery(), {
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
    await this.heldOrder.prune();
    const board = this.boards.find((b) => b.chatId === chatId);
    if (board?.isPending) await board.update();
    return result;
  }

  public async runBatch(): Promise<BatchResult> {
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
    const pendingCaseIds = await this.store.listPendingCaseIds();
    const pendingEvents = await this.store.listPendingEvents();
    const eventsByCase = new Map<string, CaseEventRecord[]>();
    for (const event of pendingEvents) {
      const list = eventsByCase.get(event.caseId) ?? [];
      list.push(event);
      eventsByCase.set(event.caseId, list);
    }
    const caseIds = [...new Set([...pendingCaseIds, ...eventsByCase.keys()])];

    for (const caseId of caseIds) {
      try {
        let record = await this.store.findCaseById(caseId);
        if (!record) continue;
        if (record.deliveryPending) {
          if (await this.release(record)) result.cards += 1;
          record = { ...record, deliveryPending: false };
        }
        for (const event of eventsByCase.get(caseId) ?? []) {
          await this.deliverEvent(record, event);
          await this.store.markEventDelivered(event.id);
          if (event.kind === 'SUBMITTER_ADDITION') result.additions += 1;
          else if (event.kind === 'WITHDRAWN') result.withdrawals += 1;
        }
      } catch (error) {
        result.failures += 1;
        logError(this.logger, error, 'batch_item_failed');
      }
    }

    for (const caseId of await this.heldOrder.order(await this.store.listCaseIdsWithPendingDelivery())) {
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

    await this.heldOrder.prune();
    for (const board of this.boards) await board.update({ existingOnly: !board.isPending });

    const pushed = await this.pushes.dispatchDue();
    result.pushes += pushed.pushes;
    result.failures += pushed.failures;

    if (caseIds.length > 0 || result.pushes > 0 || result.copies > 0 || result.notices > 0 || result.refreshes > 0) {
      this.logger.info({ ...result }, 'batch retried');
    }
    return result;
  }

  private async boardChanged(routeKey: string | null): Promise<void> {
    for (const board of this.boards) if (board.routeKey === routeKey) await board.update();
  }

  private async groupAllowed(): Promise<boolean> {
    return this.guard.allows();
  }

  private renderCardText(
    record: CaseRecord,
    events: CaseEventRecord[],
    target: RefTarget = ON_CARD,
    maxLength = TELEGRAM_MAX_TEXT,
  ): string {
    return renderCard(record, events, this.routing, Number(berlinDate(this.clock()).slice(0, 4)), target, maxLength);
  }

  /**
   * Where copies of a released case belong under the current config, given
   * the copies it has (`existing`):
   * - a team case: the team topic;
   * - a confidential case with a confidential group configured: that
   *   group's topic, plus a private copy for each sensitive reviewer once
   *   the case was sent privately (the group failed its membership check),
   *   except reviewers found outside the group (`outside`);
   * - otherwise one private copy per reviewer of the route.
   */
  private desiredCopies(
    record: CaseRecord,
    existing: readonly CardCopy[],
    outside: ReadonlySet<number> = new Set(),
  ): Omit<NewCardCopy, 'id'>[] {
    const dms = () =>
      dmRecipients(this.routing, record.routeKey).map((chatId): Omit<NewCardCopy, 'id'> => ({ kind: 'DM_CARD', chatId, threadId: null }));
    if (record.routeKey === TEAM_ROUTE) {
      return [{ kind: 'TEAM_CARD', chatId: this.routing.team.chatId, threadId: this.routing.team.topicId }];
    }
    const group = record.routeKey === SENSITIVE_ROUTE ? this.routing.sensitive : undefined;
    if (group) {
      const sentPrivately = existing.some((c) => c.kind === 'DM_CARD');
      const privateCopies = sentPrivately ? dms().filter((c) => !outside.has(c.chatId)) : [];
      return [{ kind: 'SENSITIVE_CARD', chatId: group.chatId, threadId: group.topicId }, ...privateCopies];
    }
    return dms();
  }

  /** Reviewers outside the confidential group, checked only for a confidential case with private copies. */
  private outsideFor(record: CaseRecord, copies: readonly CardCopy[]): Promise<ReadonlySet<number>> {
    if (record.routeKey !== SENSITIVE_ROUTE || !copies.some((c) => c.kind === 'DM_CARD')) return Promise.resolve(new Set());
    return this.reviewersOutsideGroup();
  }

  private async reconcile(record: CaseRecord): Promise<CardCopy[]> {
    const existing = await this.store.listCards(record.id);
    const outside = await this.outsideFor(record, existing);
    const desired = this.desiredCopies(record, existing, outside);
    const wanted = new Set(desired.map((c) => Delivery.copyKey(c)));
    const have = new Set(existing.map((c) => Delivery.copyKey(c)));
    for (const copy of existing) {
      if (!wanted.has(Delivery.copyKey(copy))) await this.store.removeCard(copy.id);
    }
    const missing = desired.filter((c) => !have.has(Delivery.copyKey(c))).map((c) => ({ ...c, id: newId() }));
    await this.store.addCards(record.id, missing);
    return this.store.listCards(record.id);
  }

  /** Only the first delivery of a new case notifies (`announce`); /shutup still silences it in a quiet chat. */
  private sendCard(record: CaseRecord, events: CaseEventRecord[], chatId: number, threadId: number | null, announce: boolean) {
    return this.api.sendMessage(chatId, this.renderCardText(record, events), {
      reply_markup: cardKeyboard(record),
      disable_notification: !announce,
      ...(threadId ? { message_thread_id: threadId } : {}),
    });
  }

  private replyTo(copy: CardCopy, text: string) {
    if (copy.messageId === null) return Promise.resolve(null);
    return this.api.sendMessage(copy.chatId, text, {
      disable_notification: true,
      ...(copy.threadId ? { message_thread_id: copy.threadId } : {}),
      reply_parameters: { message_id: copy.messageId, allow_sending_without_reply: true },
    });
  }

  private additionNotices(copy: CardCopy, events: CaseEventRecord[]): NewCardNotice[] {
    return events
      .filter((e) => e.kind === 'SUBMITTER_ADDITION' && e.text)
      .map((e) => ({ id: newId(), cardId: copy.id, eventId: e.id }));
  }

  private async sendPendingCopy(record: CaseRecord, copy: CardCopy, events: CaseEventRecord[]): Promise<CardCopy | null> {
    const sent = await this.sendCard(record, events, copy.chatId, copy.threadId, true);
    const live: CardCopy = { ...copy, messageId: sent.message_id, deliveryPending: false };
    const delivered = await this.store.markCardDelivered(copy.id, sent.message_id, this.additionNotices(live, events));
    return delivered ? live : null;
  }

  private async drainNotices(
    record: CaseRecord,
    copy: CardCopy,
    events: CaseEventRecord[],
  ): Promise<DrainResult> {
    let sent = 0;
    for (const notice of await this.store.listPendingNotices(copy.id)) {
      const event = events.find((e) => e.id === notice.eventId);
      const text = event ? noticeText(record, event, this.refTargetFor(copy)) : null;
      if (text !== null) {
        try {
          await this.replyTo(copy, text);
        } catch (error) {
          logError(this.logger, error, FAILURE_EVENT[copy.kind].notice);
          return { sent, failed: true };
        }
      }
      if ((await this.store.markNoticeDelivered(notice.id)) && text !== null) sent += 1;
    }
    return { sent, failed: false };
  }

  private async settleCopies(
    record: CaseRecord,
    given: CardCopy[],
    events: CaseEventRecord[],
  ): Promise<SettleResult> {
    const result = { cards: 0, notices: 0, failed: false };
    const copies = await this.guardGroupCopy(record, given);
    const outside = await this.outsideFor(record, copies);
    for (const original of copies) {
      let copy = original;
      // A reviewer who left the confidential group gets nothing more about the case.
      if (copy.kind === 'DM_CARD' && outside.has(copy.chatId)) continue;
      if (await this.isNapping(copy.chatId)) {
        if (copy.deliveryPending || (await this.store.listPendingNotices(copy.id)).length > 0) {
          this.heldOrder.hold(copy.chatId, record.id);
        }
        continue;
      }
      // The confidential group gets nothing while it fails its membership
      // check: the copy keeps what it owes, and the private copies added by
      // guardGroupCopy carry the case meanwhile.
      if (copy.kind === 'SENSITIVE_CARD' && !(await this.groupAllowed())) continue;
      if (copy.deliveryPending) {
        try {
          const live = await this.sendPendingCopy(record, copy, events);
          if (!live) continue;
          copy = live;
          result.cards += 1;
        } catch (error) {
          logError(this.logger, error, FAILURE_EVENT[copy.kind].card);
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

  /**
   * The confidential group's membership check, before anything about a
   * confidential case is sent or edited there. When the case's group copy
   * owes something (its card, a notice or an edit) and the group fails the
   * check, the case is sent to each sensitive reviewer by private message:
   * a pending private copy is added for every reviewer without one, except
   * reviewers the check found outside the group, and the group copy keeps
   * what it owes until the group passes again. Returns `copies` with the
   * case's private copies added when that happened. With `force` the check
   * runs even when the group copy owes nothing (/case in the group, or a
   * text action whose prompt cannot be posted there). A napping group holds
   * its items and needs no check.
   */
  private async guardGroupCopy(record: CaseRecord, copies: CardCopy[], force = false): Promise<CardCopy[]> {
    const listed = copies.find((c) => c.kind === 'SENSITIVE_CARD');
    if (!listed) return copies;
    // The flags as stored now: a refresh may have been marked since `copies` was read.
    const all = await this.store.listCards(record.id);
    const group = all.find((c) => c.id === listed.id);
    if (!group) return copies;
    if (!force) {
      if (await this.isNapping(group.chatId)) return copies;
      const owes =
        group.deliveryPending || group.refreshPending || (await this.store.listPendingNotices(group.id)).length > 0;
      if (!owes) return copies;
    }
    if (await this.groupAllowed()) return copies;
    const have = new Set(all.filter((c) => c.kind === 'DM_CARD').map((c) => c.chatId));
    const absent = await this.reviewersOutsideGroup();
    const missing = dmRecipients(this.routing, SENSITIVE_ROUTE)
      .filter((chatId) => !have.has(chatId) && !absent.has(chatId))
      .map((chatId): NewCardCopy => ({ id: newId(), kind: 'DM_CARD', chatId, threadId: null }));
    if (missing.length > 0) {
      await this.store.addCards(record.id, missing);
      this.logger.info({ event: 'sensitive_case_sent_privately', copies: missing.length }, 'sensitive case sent privately');
    }
    const included = new Set(copies.map((c) => c.id));
    const privateCopies = (await this.store.listCards(record.id)).filter((c) => c.kind === 'DM_CARD' && !included.has(c.id));
    return [...copies, ...privateCopies];
  }

  private async isNapping(chatId: number): Promise<boolean> {
    return this.settings.isPaused(chatId);
  }

  private withCards<T>(caseId: string, work: (record: CaseRecord) => Promise<T>, idle: T): Promise<T> {
    return this.lock.run(`cards:${caseId}`, async () => {
      const record = await this.store.findCaseById(caseId);
      if (!record || record.deliveryPending) return idle;
      return work(record);
    });
  }

  private async release(record: CaseRecord): Promise<boolean> {
    const copies = this.desiredCopies(record, []).map((c) => ({ ...c, id: newId() }));
    const released = await this.store.releaseCase(record.id, copies);
    await this.syncCards(record.id);
    await this.boardChanged(record.routeKey);
    return released;
  }

  /**
   * Group card edits wait while that group naps, and the confidential group's card also waits while the group
   * fails its membership check; private-chat edits never wait, since they make no sound.
   */
  private async editCopies(
    record: CaseRecord,
    copies: CardCopy[],
    events: CaseEventRecord[],
  ): Promise<EditResult> {
    const failedChatIds: number[] = [];
    let edited = 0;
    for (const copy of copies) {
      if (copy.messageId === null) continue;
      const waits =
        isGroupCard(copy.kind) &&
        ((await this.isNapping(copy.chatId)) || (copy.kind === 'SENSITIVE_CARD' && !(await this.groupAllowed())));
      if (waits) {
        failedChatIds.push(copy.chatId);
        continue;
      }
      try {
        await this.api.editMessageText(copy.chatId, copy.messageId, this.renderCardText(record, events), {
          reply_markup: cardKeyboard(record),
        });
        edited += 1;
      } catch (error) {
        if (isGoneForGood(error)) {
          logError(this.logger, error, 'card_edit_gave_up');
        } else if (!isNotModified(error)) {
          logError(this.logger, error, 'card_edit_failed');
          failedChatIds.push(copy.chatId);
          continue;
        }
      }
      await this.store.clearRefreshPending(copy.id);
      for (const listener of this.refreshedListeners) listener(record.id, copy.chatId);
    }
    return { failedChatIds, edited };
  }

  private syncCards(
    caseId: string,
    options: SyncOptions = {},
  ): Promise<SyncResult> {
    return this.withCards(
      caseId,
      async (record) => {
        const events = await this.store.listEvents(caseId);
        const all = await this.reconcile(record);
        const copies = options.chatId === undefined ? all : all.filter((c) => c.chatId === options.chatId);
        const behind = copies.filter((c) => c.refreshPending && !c.deliveryPending);
        const { edited } = await this.editCopies(record, behind, events);
        return { ...(await this.settleCopies(record, copies, events)), refreshes: edited };
      },
      { cards: 0, notices: 0, refreshes: 0, failed: false },
    );
  }

  private async deliverEvent(record: CaseRecord, event: CaseEventRecord): Promise<void> {
    if ((event.kind === 'SUBMITTER_ADDITION' && event.text) || event.kind === 'WITHDRAWN') {
      await this.refreshCards(record.id);
      await this.postEvent(record.id, event.id);
    }
  }
}
