import { Composer } from 'grammy';
import type { MessageEntity } from 'grammy/types';
import { chatOwnsRoute, type RoutingConfig } from '../config';
import { MAX_REVIEWER_TEXT, PROMPT_MARKER, reviewer } from '../copy';
import { normalizeReference } from '../domain/keys';
import { checkReviewerTransition, type ReviewerTargetStatus } from '../domain/status';
import type { CaseRecord } from '../domain/types';
import { logError, type Logger } from '../logger';
import type { CaseService, ReviewerFailure } from '../services/caseService';
import { REVIEWER_ACTIONS, type Delivery, type ReviewerAction } from '../services/delivery';
import type { BotContext } from './context';

const PROMPT_TTL_MS = 24 * 60 * 60 * 1000;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const CALLBACK = new RegExp(`^r:(seen|prog|impl|decl|reply|note):(${UUID})$`);

type TextAction = 'impl' | 'decl' | 'reply' | 'note';

interface PendingPrompt {
  caseId: string;
  action: TextAction;
  expiresAt: number;
}

export interface ReviewerDeps {
  routing: RoutingConfig;
  cases: CaseService;
  delivery: Delivery;
  logger: Logger;
  now?: () => number;
}

function failureText(reason: ReviewerFailure): string {
  switch (reason) {
    case 'missing':
      return reviewer.caseMissing;
    case 'closed':
    case 'conflict':
      return reviewer.caseClosed;
    case 'not_forward':
      return reviewer.notForward;
    case 'text_required':
      return reviewer.textRequired;
  }
}

/**
 * Reviewer flow in the route chats. An action counts only when it comes
 * from the chat that owns the case's route and the sender is a current
 * member of that chat according to getChatMember.
 */
export function reviewerComposer(deps: ReviewerDeps): Composer<BotContext> {
  const { routing, cases, delivery, logger } = deps;
  const now = deps.now ?? Date.now;
  const composer = new Composer<BotContext>();
  const groups = composer.chatType(['group', 'supergroup']);

  // Forced-reply prompts awaiting text, keyed by "<chatId>:<messageId>".
  // Held in memory only; after a restart the button is pressed again.
  const prompts = new Map<string, PendingPrompt>();

  function prune(): void {
    const t = now();
    for (const [key, prompt] of prompts) if (prompt.expiresAt <= t) prompts.delete(key);
  }

  /** Visible to reviewers: not a pending anonymous case awaiting its batch. */
  function visible(record: CaseRecord | null): record is CaseRecord {
    return record !== null && !(record.deliveryPending && record.card === null);
  }

  async function isAuthorized(ctx: BotContext, record: CaseRecord): Promise<boolean> {
    const chatId = ctx.chat?.id;
    const userId = ctx.from?.id;
    if (chatId === undefined || userId === undefined) return false;
    if (!chatOwnsRoute(routing, record.routeKey, chatId)) return false;
    try {
      const member = await ctx.api.getChatMember(chatId, userId);
      if (member.status === 'left' || member.status === 'kicked') return false;
      if (member.status === 'restricted' && !member.is_member) return false;
      return true;
    } catch (error) {
      logError(logger, error, 'membership_check_failed');
      return false;
    }
  }

  async function applyStatus(
    ctx: BotContext,
    caseId: string,
    target: ReviewerTargetStatus,
    text: string | null,
  ): Promise<{ ok: true; reference: string } | { ok: false; message: string }> {
    const result = await cases.reviewerSetStatus(caseId, target, ctx.from!.id, text);
    if (!result.ok) return { ok: false, message: failureText(result.reason) };
    await delivery.refreshCard(caseId);
    await delivery.pushEvent(result.record, result.event);
    return { ok: true, reference: result.record.reference };
  }

  groups.callbackQuery(CALLBACK, async (ctx) => {
    const action = ctx.match[1] as ReviewerAction;
    const caseId = ctx.match[2]!;
    const record = await cases.findById(caseId);
    if (!visible(record)) {
      await ctx.answerCallbackQuery({ text: reviewer.caseMissing });
      return;
    }
    if (!(await isAuthorized(ctx, record))) {
      await ctx.answerCallbackQuery({ text: reviewer.notAuthorized, show_alert: true });
      return;
    }

    if (action === 'seen' || action === 'prog') {
      const outcome = await applyStatus(ctx, caseId, REVIEWER_ACTIONS[action], null);
      await ctx.answerCallbackQuery({
        text: outcome.ok ? reviewer.statusSet(REVIEWER_ACTIONS[action]) : outcome.message,
      });
      return;
    }

    if (action === 'impl' || action === 'decl') {
      const check = checkReviewerTransition(record.status, REVIEWER_ACTIONS[action], 'pending');
      if (!check.ok) {
        await ctx.answerCallbackQuery({ text: failureText(check.reason) });
        return;
      }
    }

    const promptText =
      action === 'impl'
        ? reviewer.promptResult(record.reference)
        : action === 'decl'
          ? reviewer.promptReason(record.reference)
          : action === 'reply'
            ? reviewer.promptReply(record.reference)
            : reviewer.promptNote(record.reference);
    // The presser is mentioned so that the selective forced reply opens the
    // reply field for that person only.
    const name = (ctx.from.first_name || reviewer.fallbackName).slice(0, 64);
    const entities: MessageEntity[] = [
      { type: 'text_mention', offset: 0, length: name.length, user: ctx.from },
    ];
    const sent = await ctx.reply(reviewer.addressed(name, promptText), {
      entities,
      reply_markup: { force_reply: true, selective: true },
    });
    prune();
    prompts.set(`${sent.chat.id}:${sent.message_id}`, {
      caseId,
      action,
      expiresAt: now() + PROMPT_TTL_MS,
    });
    await ctx.answerCallbackQuery({ text: reviewer.promptSent });
  });

  groups.command('case', async (ctx) => {
    const reference = normalizeReference(ctx.match);
    if (!reference) {
      await ctx.reply(reviewer.caseUsage);
      return;
    }
    const record = await cases.findByReference(reference);
    if (!visible(record) || !chatOwnsRoute(routing, record.routeKey, ctx.chat.id)) {
      await ctx.reply(reviewer.caseNotHere);
      return;
    }
    if (ctx.message.sender_chat) {
      await ctx.reply(reviewer.anonymousSender);
      return;
    }
    if (!(await isAuthorized(ctx, record))) {
      await ctx.reply(reviewer.notAuthorized);
      return;
    }
    const threadId = ctx.message.is_topic_message ? (ctx.message.message_thread_id ?? null) : null;
    await delivery.postCard(record, { chatId: ctx.chat.id, threadId });
  });

  // Replies to forced-reply prompts.
  groups.on('message', async (ctx, next) => {
    const replyTo = ctx.message.reply_to_message;
    if (!replyTo || replyTo.from?.id !== ctx.me.id) return next();
    const key = `${ctx.chat.id}:${replyTo.message_id}`;
    prune();
    const prompt = prompts.get(key);
    if (!prompt) {
      if (replyTo.text?.includes(PROMPT_MARKER)) {
        await ctx.reply(reviewer.promptExpired);
      }
      return;
    }
    if (ctx.message.sender_chat) {
      await ctx.reply(reviewer.anonymousSender);
      return;
    }
    const record = await cases.findById(prompt.caseId);
    if (!visible(record)) {
      prompts.delete(key);
      await ctx.reply(reviewer.caseMissing);
      return;
    }
    if (!(await isAuthorized(ctx, record))) {
      await ctx.reply(reviewer.notAuthorized);
      return;
    }
    const text = ctx.message.text?.trim();
    if (!text) {
      await ctx.reply(reviewer.textRequired);
      return;
    }
    if (text.length > MAX_REVIEWER_TEXT) {
      await ctx.reply(reviewer.textTooLong);
      return;
    }

    if (prompt.action === 'impl' || prompt.action === 'decl') {
      const target = REVIEWER_ACTIONS[prompt.action];
      const outcome = await applyStatus(ctx, record.id, target, text);
      prompts.delete(key);
      await ctx.reply(outcome.ok ? reviewer.statusDone(outcome.reference, target) : outcome.message);
      return;
    }

    const kind = prompt.action === 'reply' ? 'PUBLIC_REPLY' : 'INTERNAL_NOTE';
    const result = await cases.reviewerReply(record.id, ctx.from.id, text, kind);
    prompts.delete(key);
    if (!result.ok) {
      await ctx.reply(reviewer.caseMissing);
      return;
    }
    if (kind === 'PUBLIC_REPLY') {
      await delivery.pushEvent(result.record, result.event);
      await ctx.reply(reviewer.replySent(record.reference));
    } else {
      await ctx.reply(reviewer.noteSaved(record.reference));
    }
  });

  return composer;
}
