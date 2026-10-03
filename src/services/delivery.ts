import { randomInt } from 'node:crypto';
import { GrammyError, InlineKeyboard, type Api } from 'grammy';
import {
  chatOwnsRoute,
  findDepartment,
  GLOBAL_ROUTE,
  resolveRoute,
  SENSITIVE_ROUTE,
  type RoutingConfig,
} from '../config';
import { buttons, caseKindLabel, push, reviewer, routeLabel, statusLabel } from '../copy';
import { berlinDateTime } from '../domain/dates';
import { availableReviewerTargets, type ReviewerTargetStatus } from '../domain/status';
import type { CardLocation, CaseEventRecord, CaseRecord } from '../domain/types';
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
  cards: number;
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
 * Everything the bot sends about a case: reviewer cards, notices in the
 * reviewer chat, pushes to named submitters, and the hourly batch that
 * delivers anonymous cases and anonymous submitter actions.
 */
export class Delivery {
  /** Serialises push dispatch per case. */
  private readonly pushLock = new KeyedLock();

  constructor(
    private readonly api: Api,
    private readonly routing: RoutingConfig,
    private readonly cases: CaseService,
    private readonly logger: Logger,
  ) {}

  routeDescription(record: CaseRecord): string {
    if (record.routeKey === SENSITIVE_ROUTE) return routeLabel.sensitive;
    if (record.routeKey === GLOBAL_ROUTE) return routeLabel.global;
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

  /** Posts a case card to the route's chat and records its location. */
  async postCard(record: CaseRecord, target?: { chatId: number; threadId: number | null }): Promise<CardLocation | null> {
    const route = resolveRoute(this.routing, record.routeKey);
    if (!route) {
      this.logger.error({ event: 'route_missing' }, 'case route is not configured');
      return null;
    }
    const chatId = target?.chatId ?? route.chatId;
    const threadId = target ? target.threadId : (route.topicId ?? null);
    const events = await this.cases.listEvents(record.id);
    const sent = await this.api.sendMessage(chatId, this.renderCardText(record, events), {
      reply_markup: this.cardKeyboard(record),
      ...(threadId ? { message_thread_id: threadId } : {}),
    });
    const card: CardLocation = { chatId, threadId, messageId: sent.message_id };
    await this.cases.store.setCard(record.id, card);
    return card;
  }

  /** Whether a stored card still sits in the chat that owns the case's route. */
  private cardIsCurrent(record: CaseRecord): boolean {
    return record.card !== null && chatOwnsRoute(this.routing, record.routeKey, record.card.chatId);
  }

  /**
   * The card to send to. When the route moved to another chat since the
   * card was posted, a fresh card goes to the current route chat and its
   * location replaces the old one; nothing more is sent to the old chat.
   * Null when the case was never posted or its route is not configured.
   */
  async ensureCard(record: CaseRecord): Promise<CardLocation | null> {
    if (!record.card) return null;
    if (this.cardIsCurrent(record)) return record.card;
    return this.postCard(record);
  }

  /** Shows the current status on the card, reposting it if the route moved. */
  async refreshCard(caseId: string): Promise<void> {
    const record = await this.cases.findById(caseId);
    if (!record?.card) return;
    if (!this.cardIsCurrent(record)) {
      await this.postCard(record);
      return;
    }
    const events = await this.cases.listEvents(caseId);
    try {
      await this.api.editMessageText(
        record.card.chatId,
        record.card.messageId,
        this.renderCardText(record, events),
        { reply_markup: this.cardKeyboard(record) },
      );
    } catch (error) {
      if (!isNotModified(error)) logError(this.logger, error, 'card_edit_failed');
    }
  }

  /** Sends a notice to the reviewer chat as a reply to the case card. */
  async postToCard(caseId: string, text: string): Promise<boolean> {
    const record = await this.cases.findById(caseId);
    const card = record ? await this.ensureCard(record) : null;
    if (!card) return false;
    await this.api.sendMessage(card.chatId, truncate(text), {
      ...(card.threadId ? { message_thread_id: card.threadId } : {}),
      reply_parameters: { message_id: card.messageId, allow_sending_without_reply: true },
    });
    return true;
  }

  /** Best-effort removal of the stored card, used by the retention job. */
  async deleteCard(record: CaseRecord): Promise<void> {
    if (!record.card) return;
    try {
      await this.api.deleteMessage(record.card.chatId, record.card.messageId);
    } catch (error) {
      logError(this.logger, error, 'card_delete_failed');
    }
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
    return this.pushLock.run(caseId, async () => {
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

  /** Immediate delivery of a new named case. Failures are retried by the batch. */
  async deliverNamedCase(record: CaseRecord): Promise<void> {
    if (record.anonymous) return;
    try {
      const card = await this.postCard(record);
      if (card) await this.cases.store.markCaseDelivered(record.id);
    } catch (error) {
      logError(this.logger, error, 'named_delivery_failed');
    }
  }

  /** Immediate delivery of a named submitter event. Failures are retried by the batch. */
  async deliverNamedEvent(record: CaseRecord, event: CaseEventRecord): Promise<void> {
    if (record.anonymous) return;
    try {
      const fresh = await this.cases.findById(record.id);
      if (!fresh?.card) return; // The batch posts the card first, then the event.
      await this.deliverEvent(fresh, event);
      await this.cases.store.markEventDelivered(event.id);
    } catch (error) {
      logError(this.logger, error, 'named_delivery_failed');
    }
  }

  private async deliverEvent(record: CaseRecord, event: CaseEventRecord): Promise<void> {
    if (event.kind === 'SUBMITTER_ADDITION' && event.text) {
      const text = record.anonymous
        ? reviewer.additionAnonymous(record.reference, event.occurredOn, event.text)
        : reviewer.additionNamed(
            record.reference,
            event.occurredAt ? berlinDateTime(event.occurredAt) : event.occurredOn,
            event.text,
          );
      await this.postToCard(record.id, text);
    } else if (event.kind === 'WITHDRAWN') {
      await this.refreshCard(record.id);
      await this.postToCard(record.id, reviewer.withdrawnNotice(record.reference));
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
          const card = await this.postCard(record);
          if (!card) {
            result.failures += 1;
            continue;
          }
          await this.cases.store.markCaseDelivered(caseId);
          result.cards += 1;
          record = { ...record, card, deliveryPending: false };
        }

        for (const event of events) {
          if (!record.card) {
            await this.settleUnposted(event);
            continue;
          }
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

    const pushCaseIds = new Set((await this.cases.store.listPushPending()).map((e) => e.caseId));
    for (const caseId of pushCaseIds) {
      try {
        result.pushes += await this.dispatchPushes(caseId);
      } catch (error) {
        result.failures += 1;
        logError(this.logger, error, 'batch_push_failed');
      }
    }

    if (caseIds.length > 0 || result.pushes > 0) this.logger.info({ ...result }, 'batch delivered');
    return result;
  }
}
