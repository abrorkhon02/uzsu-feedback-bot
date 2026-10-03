import { randomInt } from 'node:crypto';
import { GrammyError, InlineKeyboard, type Api } from 'grammy';
import {
  findDepartment,
  GLOBAL_ROUTE,
  resolveRoute,
  SENSITIVE_ROUTE,
  type RoutingConfig,
} from '../config';
import { buttons, push, reviewer, routeLabel, sentimentLabel, statusLabel, typeLabel } from '../copy';
import { berlinDateTime } from '../domain/dates';
import { availableReviewerTargets, type ReviewerTargetStatus } from '../domain/status';
import type { CardLocation, CaseEventRecord, CaseRecord } from '../domain/types';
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
    const kind =
      record.type === 'FEEDBACK' && record.sentiment
        ? `${typeLabel.FEEDBACK} (${sentimentLabel[record.sentiment].toLowerCase()})`
        : typeLabel[record.type];
    lines.push(`${record.reference} | ${kind}`);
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

  /** Edits the card to show the current status. */
  async refreshCard(caseId: string): Promise<void> {
    const record = await this.cases.findById(caseId);
    if (!record?.card) return;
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
  async postToCard(record: CaseRecord, text: string): Promise<void> {
    if (!record.card) return;
    await this.api.sendMessage(record.card.chatId, truncate(text), {
      ...(record.card.threadId ? { message_thread_id: record.card.threadId } : {}),
      reply_parameters: { message_id: record.card.messageId, allow_sending_without_reply: true },
    });
  }

  /** Pushes a message to a named submitter. Anonymous submitters never get one. */
  async pushToSubmitter(record: CaseRecord, text: string): Promise<boolean> {
    if (record.anonymous || !record.submitter) return false;
    try {
      await this.api.sendMessage(record.submitter.chatId, truncate(text));
      return true;
    } catch (error) {
      logError(this.logger, error, 'push_failed');
      return false;
    }
  }

  async pushStatus(record: CaseRecord, event: CaseEventRecord): Promise<void> {
    if (!event.toStatus) return;
    await this.pushToSubmitter(record, push.statusChanged(record.reference, event.toStatus, event.text));
  }

  async pushPublicReply(record: CaseRecord, text: string): Promise<void> {
    await this.pushToSubmitter(record, push.publicReply(record.reference, text));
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
      const fresh = (await this.cases.findById(record.id)) ?? record;
      if (!fresh.card) return; // The batch posts the card first, then the event.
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
      await this.postToCard(record, text);
    } else if (event.kind === 'WITHDRAWN') {
      await this.refreshCard(record.id);
      await this.postToCard(record, reviewer.withdrawnNotice(record.reference));
    }
  }

  /**
   * Hourly batch. Delivers pending cards and pending submitter events, in a
   * random order across cases so delivery order says nothing about when
   * each item was submitted. It also retries named items whose immediate
   * delivery failed.
   */
  async runBatch(): Promise<BatchResult> {
    const result: BatchResult = { cards: 0, additions: 0, withdrawals: 0, failures: 0 };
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
        const events = (eventsByCase.get(caseId) ?? []).sort((a, b) => a.seq - b.seq);
        const withdrawal = events.find((e) => e.kind === 'WITHDRAWN');

        if (record.deliveryPending) {
          if (withdrawal && record.anonymous) {
            // Withdrawn before the team ever saw it: apply it and post nothing.
            await this.cases.applyWithdrawal(record);
            await this.cases.store.markCaseDelivered(caseId);
            for (const event of events) await this.cases.store.markEventDelivered(event.id);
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
            // The case was never posted (withdrawn before delivery).
            await this.cases.store.markEventDelivered(event.id);
            continue;
          }
          if (event.kind === 'WITHDRAWN') {
            // A named withdrawal is already applied. An anonymous one is
            // applied now, unless a reviewer closed the case meanwhile.
            const applied = record.anonymous ? await this.cases.applyWithdrawal(record) : true;
            if (applied) {
              await this.deliverEvent(record, event);
              result.withdrawals += 1;
            }
          } else if (event.kind === 'SUBMITTER_ADDITION') {
            await this.deliverEvent(record, event);
            result.additions += 1;
          }
          await this.cases.store.markEventDelivered(event.id);
        }
      } catch (error) {
        result.failures += 1;
        logError(this.logger, error, 'batch_item_failed');
      }
    }
    if (caseIds.length > 0) this.logger.info({ ...result }, 'batch delivered');
    return result;
  }
}
