import { Composer } from 'grammy';
import type { MessageEntity } from 'grammy/types';
import { allowedActors, TEAM_ROUTE, type RoutingConfig } from '../config';
import { MAX_REVIEWER_TEXT, PROMPT_MARKER, reviewer } from '../copy';
import { normalizeReference } from '../domain/keys';
import { checkReviewerTransition, type ReviewerTargetStatus } from '../domain/status';
import type { CaseRecord } from '../domain/types';
import type { Logger } from '../logger';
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
 * Reviewer flow. Authorization is by allowlist and by place:
 * - a team-route case (IDEA, FEEDBACK) only from the team topic, by a user
 *   in `managers`;
 * - a sensitive or global case only from the acting reviewer's own private
 *   chat with the bot, by a user in `sensitiveReviewers` or
 *   `globalReviewers`.
 * The same rule covers button presses, forced-reply answers and /case.
 */
export function reviewerComposer(deps: ReviewerDeps): Composer<BotContext> {
  const { routing, cases, delivery } = deps;
  const now = deps.now ?? Date.now;
  const composer = new Composer<BotContext>();

  // Forced-reply prompts awaiting text, keyed by "<chatId>:<messageId>".
  // Held in memory only; after a restart the button is pressed again.
  const prompts = new Map<string, PendingPrompt>();

  function prune(): void {
    const t = now();
    for (const [key, prompt] of prompts) if (prompt.expiresAt <= t) prompts.delete(key);
  }

  /** Released to reviewers: not a pending anonymous case awaiting its batch. */
  function visible(record: CaseRecord | null): record is CaseRecord {
    return record !== null && !record.deliveryPending;
  }

  /** Whether the sender may act on the case from where this update came. */
  function isAuthorized(ctx: BotContext, record: CaseRecord): boolean {
    const chat = ctx.chat;
    const from = ctx.from;
    if (!chat || !from) return false;
    if (!allowedActors(routing, record.routeKey).includes(from.id)) return false;
    if (record.routeKey === TEAM_ROUTE) {
      if (chat.id !== routing.team.chatId) return false;
      const topic = routing.team.topicId;
      return topic === undefined || ctx.msg?.message_thread_id === topic;
    }
    return chat.type === 'private' && chat.id === from.id;
  }

  function actorName(ctx: BotContext): string {
    return (ctx.from?.first_name || reviewer.fallbackName).slice(0, 64);
  }

  async function applyStatus(
    ctx: BotContext,
    caseId: string,
    target: ReviewerTargetStatus,
    text: string | null,
  ): Promise<{ ok: true; reference: string } | { ok: false; message: string }> {
    const result = await cases.reviewerSetStatus(caseId, target, ctx.from!.id, text);
    if (!result.ok) return { ok: false, message: failureText(result.reason) };
    // Every copy shows the new status; other reviewers' DM copies also get
    // a short notice, since an edit alone does not notify them.
    await delivery.refreshCards(caseId);
    await delivery.postToCards(
      caseId,
      reviewer.relayStatus(actorName(ctx), result.record.reference, target),
      ctx.chat!.id,
    );
    await delivery.dispatchPushes(result.record.id);
    return { ok: true, reference: result.record.reference };
  }

  composer.callbackQuery(CALLBACK, async (ctx) => {
    const action = ctx.match[1] as ReviewerAction;
    const caseId = ctx.match[2]!;
    const record = await cases.findById(caseId);
    if (!visible(record) || !isAuthorized(ctx, record)) {
      await ctx.answerCallbackQuery({ text: reviewer.notAuthorized });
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
    let sent;
    if (ctx.chat?.type === 'private') {
      sent = await ctx.reply(reviewer.capitalized(promptText), { reply_markup: { force_reply: true } });
    } else {
      // In the team topic the presser is mentioned, so that the selective
      // forced reply opens the reply field for that person only.
      const name = actorName(ctx);
      const entities: MessageEntity[] = [{ type: 'text_mention', offset: 0, length: name.length, user: ctx.from }];
      sent = await ctx.reply(reviewer.addressed(name, promptText), {
        entities,
        reply_markup: { force_reply: true, selective: true },
      });
    }
    prune();
    prompts.set(`${sent.chat.id}:${sent.message_id}`, { caseId, action, expiresAt: now() + PROMPT_TTL_MS });
    await ctx.answerCallbackQuery({ text: reviewer.promptSent });
  });

  // /case UZ-XXXX reposts a card where the sender may act on it. Any other
  // request gets the same answer, so it reveals nothing about the case.
  composer.command('case', async (ctx) => {
    const reference = normalizeReference(ctx.match);
    if (!reference) {
      await ctx.reply(reviewer.caseUsage);
      return;
    }
    const record = await cases.findByReference(reference);
    if (!visible(record) || ctx.msg.sender_chat || !isAuthorized(ctx, record)) {
      await ctx.reply(reviewer.caseNotHere);
      return;
    }
    const threadId = ctx.msg.is_topic_message ? (ctx.msg.message_thread_id ?? null) : null;
    if (!(await delivery.repostCard(record.id, { chatId: ctx.chat.id, threadId }))) {
      await ctx.reply(reviewer.caseNotHere);
    }
  });

  // Answers to forced-reply prompts, in the team topic or a reviewer's DM.
  composer.on('message', async (ctx, next) => {
    const replyTo = ctx.message.reply_to_message;
    if (!replyTo || replyTo.from?.id !== ctx.me.id) return next();
    const key = `${ctx.chat.id}:${replyTo.message_id}`;
    prune();
    const prompt = prompts.get(key);
    if (!prompt) {
      if (replyTo.text?.toLowerCase().includes(PROMPT_MARKER)) {
        await ctx.reply(reviewer.promptExpired);
        return;
      }
      return next(); // Not a reviewer prompt, for example a member's reply.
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
    if (!isAuthorized(ctx, record)) {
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
    const relay =
      kind === 'PUBLIC_REPLY'
        ? reviewer.relayReply(actorName(ctx), record.reference, text)
        : reviewer.relayNote(actorName(ctx), record.reference, text);
    await delivery.postToCards(record.id, relay, ctx.chat.id);
    if (kind === 'PUBLIC_REPLY') {
      await delivery.dispatchPushes(result.record.id);
      await ctx.reply(reviewer.replySent(record.reference));
    } else {
      await ctx.reply(reviewer.noteSaved(record.reference));
    }
  });

  return composer;
}
