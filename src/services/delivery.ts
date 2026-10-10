import type { Api } from 'grammy';
import { dmRecipients, TEAM_ROUTE } from '../config';
import type { RoutingConfig } from '../config.types';
import { berlinDate } from '../domain/dates';
import type {
  CardCopy,
  CardPlace,
  CaseEventRecord,
  CaseRecord,
  Clock,
  MessagePlace,
  NewCardCopy,
  NewCardNotice,
} from '../domain/domain.types';
import { newId } from '../domain/keys';
import { deleteQuietly } from '../bot/chatMessages';
import { KeyedLock } from '../keyedLock';
import { logError } from '../logger';
import type { Logger } from '../logger.types';
import { TELEGRAM_MAX_TEXT, visibleLength } from '../text';
import type { Board } from './board';
import { cardKeyboard, noticeText, renderCard } from './card';
import type { CaseService } from './caseService';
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
import type { Settings } from './settings';
import { isGoneForGood, isNotModified } from './telegramErrors';

// Card work for a case runs under a per-case lock, so concurrent senders never deliver the same copy twice.
export class Delivery {
  private readonly lock = new KeyedLock();
  private readonly refreshedListeners: CardRefreshedListener[] = [];
  private readonly heldOrder: HeldOrder;

  public constructor(
    private readonly api: Api,
    private readonly routing: RoutingConfig,
    private readonly cases: CaseService,
    private readonly logger: Logger,
    private readonly clock: Clock,
    private readonly settings: Settings,
    private readonly board: Board,
    private readonly pushes: SubmitterPushes,
  ) {
    this.heldOrder = new HeldOrder(routing, cases);
  }

  private static copyKey(copy: Pick<CardCopy, 'kind' | 'chatId' | 'threadId'>): string {
    return `${copy.kind}:${copy.chatId}:${copy.threadId ?? ''}`;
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
        const events = await this.cases.store.listEvents(caseId);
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

  public postEvent(caseId: string, eventId: string, options: PostEventOptions = {}): Promise<void> {
    return this.withCards(
      caseId,
      async (record) => {
        const events = await this.cases.store.listEvents(caseId);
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
  public repostCard(caseId: string, place: CardPlace): Promise<boolean> {
    return this.withCards(
      caseId,
      async (record) => {
        const events = await this.cases.store.listEvents(caseId);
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
          await deleteQuietly(this.api, copy.chatId, copy.messageId);
        }
        await this.drainNotices(record, live, events);
        return true;
      },
      false,
    );
  }

  /** The card text is shortened so that it and the footer fit in one Telegram message. */
  public async teamCardView(caseId: string, footerFor: (live: MessagePlace | null) => string): Promise<string | null> {
    const record = await this.cases.store.findCaseById(caseId);
    if (!record || record.deliveryPending || record.routeKey !== TEAM_ROUTE) return null;
    const events = await this.cases.store.listEvents(caseId);
    const copy = (await this.cases.store.listCards(caseId)).find(
      (c) => c.kind === 'TEAM_CARD' && c.chatId === this.routing.team.chatId,
    );
    const live =
      copy && copy.messageId !== null && !copy.deliveryPending
        ? { chatId: copy.chatId, threadId: copy.threadId, messageId: copy.messageId }
        : null;
    const footer = `\n\n${footerFor(live)}`;
    return `${this.renderCardText(record, events, TELEGRAM_MAX_TEXT - visibleLength(footer))}${footer}`;
  }

  public async deleteCards(record: CaseRecord): Promise<void> {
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
  public async reportPendingDms(): Promise<void> {
    const { cards, notices, reviewers } = await this.cases.store.countPendingDms();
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
      const fresh = await this.cases.store.findCaseById(record.id);
      if (!fresh || fresh.deliveryPending) return;
      await this.deliverEvent(fresh, event);
      await this.cases.store.markEventDelivered(event.id);
    } catch (error) {
      logError(this.logger, error, 'event_delivery_failed');
    }
  }

  public async postHeld(chatId: number): Promise<PostedCounts> {
    const result = { cards: 0, notices: 0 };
    const ids = await this.heldOrder.order(await this.cases.store.listCaseIdsWithPendingDelivery(), {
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
    if (chatId === this.routing.team.chatId && this.board.isPending) await this.board.update();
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
        let record = await this.cases.store.findCaseById(caseId);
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

    for (const caseId of await this.heldOrder.order(await this.cases.store.listCaseIdsWithPendingDelivery())) {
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
    await this.board.update({ existingOnly: !this.board.isPending });

    const pushed = await this.pushes.dispatchDue();
    result.pushes += pushed.pushes;
    result.failures += pushed.failures;

    if (caseIds.length > 0 || result.pushes > 0 || result.copies > 0 || result.notices > 0 || result.refreshes > 0) {
      this.logger.info({ ...result }, 'batch retried');
    }
    return result;
  }

  private async boardChanged(routeKey: string | null): Promise<void> {
    if (routeKey === TEAM_ROUTE) await this.board.update();
  }

  private renderCardText(record: CaseRecord, events: CaseEventRecord[], maxLength?: number): string {
    return renderCard(record, events, this.routing, Number(berlinDate(this.clock()).slice(0, 4)), maxLength);
  }

  private desiredCopies(record: CaseRecord): Omit<NewCardCopy, 'id'>[] {
    if (record.routeKey === TEAM_ROUTE) {
      return [{ kind: 'TEAM_CARD', chatId: this.routing.team.chatId, threadId: this.routing.team.topicId }];
    }
    return dmRecipients(this.routing, record.routeKey).map((chatId) => ({ kind: 'DM_CARD', chatId, threadId: null }));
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
      reply_markup: cardKeyboard(record),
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
  ): Promise<DrainResult> {
    let sent = 0;
    for (const notice of await this.cases.store.listPendingNotices(copy.id)) {
      const event = events.find((e) => e.id === notice.eventId);
      const text = event ? noticeText(record, event) : null;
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
  ): Promise<SettleResult> {
    const result = { cards: 0, notices: 0, failed: false };
    for (const original of copies) {
      let copy = original;
      if (await this.isNapping(copy.chatId)) {
        if (copy.deliveryPending || (await this.cases.store.listPendingNotices(copy.id)).length > 0) {
          this.heldOrder.hold(copy.chatId, record.id);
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
    return this.settings.isPaused(chatId);
  }

  private withCards<T>(caseId: string, work: (record: CaseRecord) => Promise<T>, idle: T): Promise<T> {
    return this.lock.run(`cards:${caseId}`, async () => {
      const record = await this.cases.store.findCaseById(caseId);
      if (!record || record.deliveryPending) return idle;
      return work(record);
    });
  }

  private async release(record: CaseRecord): Promise<boolean> {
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
  ): Promise<EditResult> {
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
      await this.cases.store.clearRefreshPending(copy.id);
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
        const events = await this.cases.store.listEvents(caseId);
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
