import { GrammyError, InlineKeyboard, type Api } from 'grammy';
import {
  dmRecipients,
  findDepartment,
  GLOBAL_ROUTE,
  SENSITIVE_ROUTE,
  TEAM_ROUTE,
  workGroupFor,
  workGroupOf,
  type RoutingConfig,
} from '../config';
import { buttons, push, reviewer, routeLabel } from '../copy';
import { berlinDate, readableDate, readableDateTime, systemClock, type Clock } from '../domain/dates';
import { availableReviewerTargets, type ReviewerTargetStatus } from '../domain/status';
import { newId } from '../domain/keys';
import { isGroupCard, type CardCopy, type CardKind, type CaseEventRecord, type CaseRecord, type NewCardCopy, type NewCardNotice } from '../domain/types';
import { KeyedLock } from '../keyedLock';
import { logError, type Logger } from '../logger';
import { IN_PRIVATE, inGroup, MESSAGE_CHUNK, ON_CARD, visibleLength, type MessagePlace, type RefTarget } from '../text';
import type { CaseService } from './caseService';
import type { Board } from './board';
import type { Settings } from './settings';
import type { SensitiveGroupGuard } from './sensitiveGuard';
import { renderCard } from './card';

/** A case's updates are pushed to its named submitter once it had no new one for this long. */
export const PUSH_DELAY_MS = 60 * 1000;

/** When pushes go out: the debounce delay, and how a timer is set (tests capture the jobs). */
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
  /** Notices to card copies delivered on retry. */
  notices: number;
  additions: number;
  withdrawals: number;
  /** Status changes and public replies pushed to named submitters (several may share one message). */
  pushes: number;
  /** Card copies brought up to date on retry, after a refused edit. */
  refreshes: number;
  failures: number;
}

function isNotModified(error: unknown): boolean {
  return error instanceof GrammyError && /not modified/i.test(error.description);
}

/**
 * The card message is gone or can never be edited again, or the bot may no
 * longer write to the chat (403: blocked by the reviewer, or removed from the
 * group); retrying cannot help.
 */
function isGone(error: unknown): boolean {
  if (!(error instanceof GrammyError)) return false;
  if (error.error_code === 403) return true;
  return error.error_code === 400 && /message to edit not found|message can't be edited/i.test(error.description);
}

/** Chats whose copy of a case does not show the current state yet. */
export interface RefreshResult {
  failedChatIds: number[];
}

/** Told when a copy in `chatId` shows the current state of a case again. */
export type CardRefreshedListener = (caseId: string, chatId: number) => void;

/** Where a delivered copy's card message is, or null while it has none. */
function livePlace(copy: CardCopy): MessagePlace | null {
  return copy.messageId !== null && !copy.deliveryPending ? { chatId: copy.chatId, threadId: copy.threadId, messageId: copy.messageId } : null;
}

/** Log event names for a failed card or notice, by copy kind. */
const FAILURE_EVENT: Record<CardKind, { card: string; notice: string }> = {
  TEAM_CARD: { card: 'team_card_failed', notice: 'team_notice_failed' },
  SENSITIVE_CARD: { card: 'sensitive_card_failed', notice: 'sensitive_notice_failed' },
  DM_CARD: { card: 'dm_card_failed', notice: 'dm_notice_failed' },
};

/**
 * Everything the bot sends about a case: the card copies (the team card,
 * the card in the confidential group, or one DM card per reviewer), notices
 * replying to them, pushes to named submitters, and the hourly batch that
 * retries whatever failed.
 *
 * Card work for a case runs under one per-case lock and push dispatch under
 * another, so concurrent senders never deliver the same copy or push twice.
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
  /**
   * Per chat (the team chat, or a reviewer's private chat), the cases with
   * card copies or notices held by /takeanap there, in the order the first
   * item of each was held, so /wakeup posts them in that order. The order is
   * kept in memory only: after a restart the held items post by submission
   * date. The held items themselves are pending copies and notices in the
   * database, so they survive a restart.
   */
  private held = new Map<number, string[]>();

  constructor(
    private readonly api: Api,
    private readonly routing: RoutingConfig,
    private readonly cases: CaseService,
    private readonly logger: Logger,
    private readonly clock: Clock = systemClock,
    private readonly settings?: Settings,
    /** The open-cases boards: the team topic's, and the confidential group's when configured. */
    private readonly boards: Board[] = [],
    private readonly pushTiming: PushTiming = defaultPushTiming,
    /** The confidential group's membership check; without it nothing is posted in that group. */
    private readonly guard?: SensitiveGroupGuard,
  ) {}

  /** Per case, the due time of the armed push timer. */
  private readonly pushArmed = new Map<string, number>();
  /** Push dispatches started by a timer and not yet finished. */
  private readonly pushRuns = new Set<Promise<void>>();

  /** Each group's open-cases board follows every change to a case of its route. */
  private async boardChanged(routeKey: string | null): Promise<void> {
    for (const board of this.boards) if (board.routeKey === routeKey) await board.update();
  }

  /** The board of a group chat, if it has one. */
  private boardOf(chatId: number): Board | undefined {
    return this.boards.find((b) => b.chatId === chatId);
  }

  /** Whether the bot may post or edit in the confidential group now. */
  private async groupAllowed(): Promise<boolean> {
    return (await this.guard?.allows()) ?? false;
  }

  /**
   * Sensitive reviewers a fresh membership check finds outside the
   * confidential group: they get no confidential case by private message
   * and may not open or act on one there. Empty without a confidential
   * group; a check Telegram refused keeps the previous answer.
   */
  async reviewersOutsideGroup(): Promise<ReadonlySet<number>> {
    if (!this.guard || !this.routing.sensitive) return new Set();
    await this.guard.allows();
    return this.guard.absentReviewers();
  }

  /** Registers a listener for copies brought up to date (used to clean up reviewer prompts). */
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

  /**
   * How a case reference links in a message that goes where `copy` is: in
   * a group (the team chat or the confidential group), to the live card in
   * that same group (plain text without one); in a private chat, the bot
   * deep link.
   */
  refTargetFor(copy: CardCopy): RefTarget {
    return isGroupCard(copy.kind) ? inGroup(copy.chatId, livePlace(copy)) : IN_PRIVATE;
  }

  /** The target for a message about a case posted in the group `chatId`: its live card there, or none. */
  async groupTarget(caseId: string, chatId: number): Promise<RefTarget> {
    const copy = (await this.cases.store.listCards(caseId)).find((c) => isGroupCard(c.kind) && c.chatId === chatId);
    return inGroup(chatId, copy ? livePlace(copy) : null);
  }

  renderCardText(record: CaseRecord, events: CaseEventRecord[], target: RefTarget = ON_CARD): string {
    return renderCard(record, events, this.routing, Number(berlinDate(this.clock()).slice(0, 4)), target);
  }

  /**
   * Only the actions valid for the current status: forward moves while the
   * case is open, and on a closed case Reply and Note only.
   */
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
    const outside = await this.outsideFor(record, existing);
    const desired = this.desiredCopies(record, existing, outside);
    const wanted = new Set(desired.map((c) => Delivery.copyKey(c)));
    const have = new Set(existing.map((c) => Delivery.copyKey(c)));
    for (const copy of existing) {
      if (!wanted.has(Delivery.copyKey(copy))) await this.cases.store.removeCard(copy.id);
    }
    const missing = desired.filter((c) => !have.has(Delivery.copyKey(c))).map((c) => ({ ...c, id: newId() }));
    await this.cases.store.addCards(record.id, missing);
    return this.cases.store.listCards(record.id);
  }

  /**
   * Posts a card. Only the first delivery of a new case notifies
   * (`announce`); a re-post of an existing card is silent. /shutup still
   * silences an announcing card in a quiet chat.
   */
  private sendCard(record: CaseRecord, events: CaseEventRecord[], chatId: number, threadId: number | null, announce: boolean) {
    return this.api.sendMessage(chatId, this.renderCardText(record, events), {
      reply_markup: this.cardKeyboard(record),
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

  private additionText(record: CaseRecord, event: CaseEventRecord, target: RefTarget): string {
    return record.anonymous
      ? reviewer.additionAnonymous(record.reference, readableDate(event.occurredOn), event.text ?? '', target)
      : reviewer.additionNamed(
          record.reference,
          event.occurredAt ? readableDateTime(event.occurredAt) : readableDate(event.occurredOn),
          event.text ?? '',
          target,
        );
  }

  /** The text of a notice about `event`, sent as a reply to the card copy `copy`. */
  private noticeText(record: CaseRecord, event: CaseEventRecord, copy: CardCopy): string | null {
    const name = event.actorName ?? reviewer.fallbackName;
    const target = this.refTargetFor(copy);
    switch (event.kind) {
      case 'SUBMITTER_ADDITION':
        return event.text ? this.additionText(record, event, target) : null;
      case 'WITHDRAWN':
        return reviewer.withdrawnNotice(record.reference, target);
      case 'STATUS_CHANGE':
        return event.toStatus ? reviewer.relayStatus(name, record.reference, event.toStatus, target) : null;
      case 'PUBLIC_REPLY':
        return reviewer.relayReply(name, record.reference, event.text ?? '', target);
      case 'INTERNAL_NOTE':
        return reviewer.relayNote(name, record.reference, event.text ?? '', target);
    }
  }

  /**
   * Notices for every detail the submitter added. A copy delivered late or
   * reposted receives these, so every copy is complete.
   */
  private additionNotices(copy: CardCopy, events: CaseEventRecord[]): NewCardNotice[] {
    return events
      .filter((e) => e.kind === 'SUBMITTER_ADDITION' && e.text)
      .map((e) => ({ id: newId(), cardId: copy.id, eventId: e.id }));
  }

  /**
   * Sends a pending copy's card. Delivery and the notices for the details
   * added before are recorded in one transaction. Throws when Telegram
   * refuses; returns null when the copy was delivered meanwhile.
   */
  private async sendPendingCopy(record: CaseRecord, copy: CardCopy, events: CaseEventRecord[]): Promise<CardCopy | null> {
    const sent = await this.sendCard(record, events, copy.chatId, copy.threadId, true);
    const live: CardCopy = { ...copy, messageId: sent.message_id, deliveryPending: false };
    const delivered = await this.cases.store.markCardDelivered(copy.id, sent.message_id, this.additionNotices(live, events));
    return delivered ? live : null;
  }

  /**
   * Sends a delivered copy's pending notices in event order. Each is cleared
   * only after Telegram accepted it; on a failure the rest wait for the
   * hourly batch, which keeps them in order. Returns the number sent.
   */
  private async drainNotices(
    record: CaseRecord,
    copy: CardCopy,
    events: CaseEventRecord[],
  ): Promise<{ sent: number; failed: boolean }> {
    let sent = 0;
    for (const notice of await this.cases.store.listPendingNotices(copy.id)) {
      const event = events.find((e) => e.id === notice.eventId);
      const text = event ? this.noticeText(record, event, copy) : null;
      if (text !== null) {
        try {
          await this.replyTo(copy, text);
        } catch (error) {
          logError(this.logger, error, FAILURE_EVENT[copy.kind].notice);
          return { sent, failed: true };
        }
      }
      if ((await this.cases.store.markNoticeDelivered(notice.id)) && text !== null) sent += 1;
    }
    return { sent, failed: false };
  }

  /**
   * Sends every pending copy and every pending notice of the given copies.
   * Failures stay pending for the hourly batch, and `failed` reports that
   * one happened. Must run under the case's card lock.
   */
  private async settleCopies(
    record: CaseRecord,
    given: CardCopy[],
    events: CaseEventRecord[],
  ): Promise<{ cards: number; notices: number; failed: boolean }> {
    const result = { cards: 0, notices: 0, failed: false };
    const copies = await this.guardGroupCopy(record, given);
    const outside = await this.outsideFor(record, copies);
    for (const original of copies) {
      let copy = original;
      // A reviewer who left the confidential group gets nothing more about the case.
      if (copy.kind === 'DM_CARD' && outside.has(copy.chatId)) continue;
      if (await this.isNapping(copy.chatId)) {
        // /takeanap holds this chat's copy and its notices where they are;
        // copies in other chats go on.
        if (copy.deliveryPending || (await this.cases.store.listPendingNotices(copy.id)).length > 0) {
          this.hold(copy.chatId, record.id);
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
   * reviewers the check found outside the group, and the
   * group copy keeps what it owes until the group passes again. Returns
   * `copies` with the case's private copies added when that happened. With
   * `force` the check runs even when the group copy owes nothing (/case in
   * the group, or a text action whose prompt cannot be posted there). A
   * napping group holds its items and needs no check.
   */
  private async guardGroupCopy(record: CaseRecord, copies: CardCopy[], force = false): Promise<CardCopy[]> {
    const listed = copies.find((c) => c.kind === 'SENSITIVE_CARD');
    if (!listed) return copies;
    // The flags as stored now: a refresh may have been marked since `copies` was read.
    const all = await this.cases.store.listCards(record.id);
    const group = all.find((c) => c.id === listed.id);
    if (!group) return copies;
    if (!force) {
      if (await this.isNapping(group.chatId)) return copies;
      const owes =
        group.deliveryPending || group.refreshPending || (await this.cases.store.listPendingNotices(group.id)).length > 0;
      if (!owes) return copies;
    }
    if (await this.groupAllowed()) return copies;
    const have = new Set(all.filter((c) => c.kind === 'DM_CARD').map((c) => c.chatId));
    const absent = await this.reviewersOutsideGroup();
    const missing = dmRecipients(this.routing, SENSITIVE_ROUTE)
      .filter((chatId) => !have.has(chatId) && !absent.has(chatId))
      .map((chatId): NewCardCopy => ({ id: newId(), kind: 'DM_CARD', chatId, threadId: null }));
    if (missing.length > 0) {
      await this.cases.store.addCards(record.id, missing);
      this.logger.info({ event: 'sensitive_case_sent_privately', copies: missing.length }, 'sensitive case sent privately');
    }
    const included = new Set(copies.map((c) => c.id));
    const privateCopies = (await this.cases.store.listCards(record.id)).filter((c) => c.kind === 'DM_CARD' && !included.has(c.id));
    return [...copies, ...privateCopies];
  }

  /**
   * Sends a confidential case to each sensitive reviewer by private message
   * when the confidential group fails its membership check (for a text
   * action pressed in the group, whose prompt cannot be posted there).
   * Returns true when the group failed the check.
   */
  sendPrivately(caseId: string): Promise<boolean> {
    return this.withCards(
      caseId,
      async (record) => {
        if (record.routeKey !== SENSITIVE_ROUTE || (await this.groupAllowed())) return false;
        const events = await this.cases.listEvents(caseId);
        const copies = await this.guardGroupCopy(record, await this.reconcile(record), true);
        await this.settleCopies(record, copies, events);
        return true;
      },
      false,
    );
  }

  /** Whether /takeanap holds new copies and notices in this chat. */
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
      // A case reaches reviewers only once released (normally at creation).
      if (!record || record.deliveryPending) return idle;
      return work(record);
    });
  }

  /**
   * Releases a pending case to its reviewers and sends its copies. Returns
   * true when this call released it.
   */
  async release(record: CaseRecord): Promise<boolean> {
    const copies = this.desiredCopies(record, []).map((c) => ({ ...c, id: newId() }));
    const released = await this.cases.store.releaseCase(record.id, copies);
    await this.syncCards(record.id);
    await this.boardChanged(record.routeKey);
    return released;
  }

  /**
   * Edits the given delivered copies to the current state. A copy's
   * refresh flag is cleared once Telegram accepts the edit (or the card is
   * already current, or its message is gone for good); otherwise it stays
   * set for the hourly batch. While a group (the team chat or the
   * confidential group) naps, its card edits wait too: the flag stays set
   * and /wakeup or the batch applies them. The confidential group's card
   * also waits while the group fails its membership check. Private-chat
   * card edits never wait: they make no sound. Must run under the case's
   * card lock. Returns the chats whose copy is still behind, and how many
   * copies were edited.
   */
  private async editCopies(
    record: CaseRecord,
    copies: CardCopy[],
    events: CaseEventRecord[],
  ): Promise<{ failedChatIds: number[]; edited: number }> {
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

  /**
   * Sends the pending copies and pending notices of a released case, and
   * retries the edit of copies whose refresh was refused. With `chatId`,
   * only the copy in that chat is touched. Returns how many of each were
   * sent, and whether a send failed.
   */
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

  /**
   * Shows the current state on every copy, sending anything pending too.
   * Every delivered copy is first marked as behind, so a refused edit is
   * retried by the hourly batch. For a team case the open-cases board
   * follows. Returns the chats whose copy is still behind.
   */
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

  /**
   * Queues a notice about a released event for every delivered copy, except
   * copies in `excludeChatId` (the chat the acting reviewer already sees),
   * then sends what is pending. A copy still pending receives the details
   * added before once its card is delivered.
   */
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
   * Reposts the card for /case at the given place, which must hold one of
   * the case's copies, followed by every released detail the submitter
   * added, through the same pending-notice path as a late delivery. Once
   * the new message is recorded on the copy, the copy's previous card
   * message is deleted (best effort), so the chat keeps one card per case.
   * If that delete fails, the old message stays; its buttons are refused,
   * since a press counts only on the recorded message.
   */
  repostCard(caseId: string, place: { chatId: number; threadId: number | null }): Promise<boolean> {
    return this.withCards(
      caseId,
      async (record) => {
        const events = await this.cases.listEvents(caseId);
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

  /** Deletes a message; a refusal (no right, or past 48 hours) leaves it. */
  private async deleteQuietly(chatId: number, messageId: number): Promise<void> {
    try {
      await this.api.deleteMessage(chatId, messageId);
    } catch {
      // The old message stays; nothing else changes.
    }
  }

  /**
   * A read-only view, for a private chat, of a released case whose card
   * lives in a group topic: a team case (for a manager), or a confidential
   * case with a copy in the confidential group (for a sensitive reviewer).
   * It holds the card text as it reads now, and where its live card is in
   * the topic (null when it has no live message yet, for example while the
   * group naps or the delivery waits for a retry). Null for any other case.
   * Writes nothing.
   */
  async groupCardView(caseId: string): Promise<{ text: string; live: MessagePlace | null } | null> {
    const record = await this.cases.findById(caseId);
    if (!record || record.deliveryPending) return null;
    const group = workGroupFor(this.routing, record.routeKey);
    if (!group) return null;
    const events = await this.cases.listEvents(caseId);
    const copy = (await this.cases.store.listCards(caseId)).find((c) => isGroupCard(c.kind) && c.chatId === group.chatId);
    // A confidential case without a group copy is shown from the reviewer's own private copy instead.
    if (!copy && record.routeKey !== TEAM_ROUTE) return null;
    const live =
      copy && copy.messageId !== null && !copy.deliveryPending
        ? { chatId: copy.chatId, threadId: copy.threadId, messageId: copy.messageId }
        : null;
    // Shown in a private chat: the reference is the bot deep link there.
    return { text: this.renderCardText(record, events, IN_PRIVATE), live };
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

  /** Logs how many reviewer DM copies and notices are failing; counts only, never ids. */
  async reportPendingDms(): Promise<void> {
    const { cards, notices, reviewers } = await this.cases.store.countPendingDms();
    this.logger.info(
      { pendingDmCards: cards, pendingDmNotices: notices, reviewersWithPendingDms: reviewers },
      'pending reviewer DMs',
    );
  }

  /**
   * Arms the debounce for a case after a pushable event was saved (a status
   * change or a public reply): the pushes are sent together once the case
   * has had no new pushable event for the push delay. The timer is only an
   * optimisation; pending pushes are rows, and startup and the hourly batch
   * send whatever is due.
   */
  queuePush(caseId: string): void {
    this.armPush(caseId, this.clock().getTime() + this.pushTiming.delayMs);
  }

  /** Runs the push dispatch of `caseId` at `dueAt`, unless a timer for that time or later is already armed. */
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

  /** Resolves once every push dispatch started by a debounce timer has finished. */
  async pushesSettled(): Promise<void> {
    while (this.pushRuns.size > 0) await Promise.all([...this.pushRuns]);
  }

  /**
   * Sends the pending pushes of a case to its named submitter, once they
   * are due: when the newest pending pushable event is at least the push
   * delay old. Until then nothing is sent and a timer is armed for the due
   * time. Anonymous submitters are never pushed to.
   *
   * One pending event is sent in its own wording (push.statusChanged,
   * push.publicReply). Two or more are combined into one message listing
   * each in history order, split into several messages, in order, only
   * when Telegram's length limit requires it; no event is dropped. A
   * pending status is left out (cleared, not sent) only when a later status
   * change or the withdrawal outside this batch already superseded it, so
   * the member never receives an outdated status on its own.
   *
   * All dispatch for one case runs under a per-case lock and re-reads the
   * pending pushes inside it, so a timer and a batch never send the same
   * event twice. Each message's events are cleared once Telegram accepts
   * it; on a failure the rest wait for the next batch, which keeps them in
   * order; a 403 (the bot was blocked) clears them instead.
   * Returns the number of events pushed.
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

  /**
   * Sends the pushes of every case that has pending ones and is due (used
   * at startup and by the hourly batch); arms a timer for the rest.
   * Returns the number of events pushed.
   */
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

  /** A pushable event in its own wording, or null for an event that is never pushed. */
  private pushText(record: CaseRecord, event: CaseEventRecord): string | null {
    if (event.kind === 'STATUS_CHANGE' && event.toStatus) {
      return push.statusChanged(record.reference, event.toStatus, event.text);
    }
    if (event.kind === 'PUBLIC_REPLY' && event.text) return push.publicReply(record.reference, event.text);
    return null;
  }

  /** The messages for a case's due pushes: one event in its own wording, several combined. */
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

  /**
   * Immediate release of a new case, named or anonymous. Failed copies are
   * retried by the hourly batch.
   */
  async deliverCase(record: CaseRecord): Promise<void> {
    try {
      await this.release(record);
    } catch (error) {
      logError(this.logger, error, 'case_delivery_failed');
    }
  }

  /**
   * Immediate delivery of a submitter action (an added detail or the
   * withdrawal), named or anonymous. Failures are retried by the batch.
   */
  async deliverSubmitterEvent(record: CaseRecord, event: CaseEventRecord): Promise<void> {
    try {
      const fresh = await this.cases.findById(record.id);
      if (!fresh || fresh.deliveryPending) return; // The batch releases the case first.
      await this.deliverEvent(fresh, event);
      await this.cases.store.markEventDelivered(event.id);
    } catch (error) {
      logError(this.logger, error, 'event_delivery_failed');
    }
  }

  /**
   * Fans a submitter event out to the card copies as pending notices. Once
   * this returns, every copy's notice is durable, so the event itself can be
   * marked delivered; sending is retried per copy.
   */
  private async deliverEvent(record: CaseRecord, event: CaseEventRecord): Promise<void> {
    if (event.kind === 'SUBMITTER_ADDITION' && event.text) {
      // The card's last action changes too.
      await this.refreshCards(record.id);
      await this.postEvent(record.id, event.id);
    } else if (event.kind === 'WITHDRAWN') {
      await this.refreshCards(record.id);
      await this.postEvent(record.id, event.id);
    }
  }

  /**
   * Cases in the order their held or failed items should post: first the
   * order in which /takeanap held them in `chatId` (the team chat when
   * omitted), then by submission date and reference. With `onlyChat`, only
   * the cases whose route has a copy in `chatId`: team-route cases for the
   * team chat, confidential cases sent to that reviewer otherwise.
   */
  private async postingOrder(
    caseIds: string[],
    options: { chatId?: number; onlyChat?: boolean } = {},
  ): Promise<string[]> {
    const chatId = options.chatId ?? this.routing.team.chatId;
    const group = workGroupOf(this.routing, chatId);
    const order = this.held.get(chatId) ?? [];
    const rank = (id: string) => {
      const index = order.indexOf(id);
      return index === -1 ? Number.POSITIVE_INFINITY : index;
    };
    const keyed = await Promise.all(
      caseIds.map(async (id) => ({ id, record: await this.cases.findById(id) })),
    );
    const inChat = (routeKey: string | undefined) =>
      routeKey !== undefined && (group ? routeKey === group.routeKey : dmRecipients(this.routing, routeKey).includes(chatId));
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

  /**
   * Forgets held cases whose items have all been posted. Only ids held
   * before the lookup are candidates: a case held while it runs stays.
   */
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

  /**
   * Posts what /takeanap held in one chat, in order, after /wakeup there:
   * the copies in that chat only (the team card for the team chat, the
   * reviewer's own copy for a private chat). Copies in other chats are
   * neither sent nor counted here. Stops at the first failure, so a later
   * case never overtakes an earlier one; the rest wait for the batch.
   * Returns how many cards and notices went out.
   */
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
    const board = this.boardOf(chatId);
    if (board?.isPending) await board.update();
    return result;
  }

  /**
   * Hourly retry of deliveries that failed when they were first attempted:
   * cases not yet released, submitter actions not yet fanned out, card
   * copies and notices not yet accepted by Telegram, and pushes to named
   * submitters. Everything is delivered immediately in the normal flow; the
   * batch never holds anything back.
   */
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
        // In seq order, as listPendingEvents returns them.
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

    // Copies, notices and card edits that failed earlier, such as DMs to a
    // reviewer who had not yet started the bot.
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
    // A board update that was refused, or held while napping. Otherwise the
    // stored board is edited when its text changed since it was last shown
    // (a closed case left the 30-day window, an age moved on); nothing is posted.
    for (const board of this.boards) await board.update({ existingOnly: !board.isPending });

    // Pushes that are due: the debounce passed, or an earlier send failed.
    const pushed = await this.dispatchDuePushes();
    result.pushes += pushed.pushes;
    result.failures += pushed.failures;

    if (caseIds.length > 0 || result.pushes > 0 || result.copies > 0 || result.notices > 0 || result.refreshes > 0) {
      this.logger.info({ ...result }, 'batch retried');
    }
    return result;
  }
}
