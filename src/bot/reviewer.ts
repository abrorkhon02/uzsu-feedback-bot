import { Composer, type Api } from 'grammy';
import { allowedActors, TEAM_ROUTE, type RoutingConfig } from '../config';
import { MAX_REVIEWER_TEXT, mention, PROMPT_MARKER, reviewer } from '../copy';
import { normalizeReference } from '../domain/keys';
import { checkReviewerTransition, type ReviewerTargetStatus } from '../domain/status';
import type { CaseRecord } from '../domain/types';
import type { Logger } from '../logger';
import type { CaseService, ReviewerFailure } from '../services/caseService';
import { REVIEWER_ACTIONS, type Delivery, type ReviewerAction } from '../services/delivery';
import type { BotContext } from './context';
import { reviewerName } from './names';

const PROMPT_TTL_MS = 24 * 60 * 60 * 1000;
/** Short hints in a reviewer chat are deleted after this long. */
export const HINT_TTL_MS = 30 * 1000;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const CALLBACK = new RegExp(`^r:(seen|prog|impl|decl|reply|note):(${UUID})$`);

type TextAction = 'impl' | 'decl' | 'reply' | 'note';

interface PendingPrompt {
  caseId: string;
  action: TextAction;
  chatId: number;
  messageId: number;
  expiresAt: number;
}

/** Runs `job` once after `ms`; the default does not keep the process alive. */
export type Schedule = (job: () => void, ms: number) => void;
export const realSchedule: Schedule = (job, ms) => {
  setTimeout(job, ms).unref();
};

export interface ReviewerDeps {
  routing: RoutingConfig;
  cases: CaseService;
  delivery: Delivery;
  logger: Logger;
  api: Api;
  now?: () => number;
  schedule?: Schedule;
}

export interface ReviewerFlow {
  composer: Composer<BotContext>;
  /** Deletes the bot's prompts that expired unanswered. Returns how many. */
  purgePrompts: () => Promise<number>;
}

/** A saved prompt and answer kept until the card in their chat shows the change. */
interface DeferredCleanup {
  caseId: string;
  chatId: number;
  messageIds: number[];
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
 *
 * The chats stay clean: a prompt and the reviewer's answer are deleted once
 * the answer is saved and the card in that chat shows it (when the bot may
 * delete them), an expired prompt is deleted, and the card itself confirms
 * what happened. If Telegram refuses the card edit, the prompt and the
 * answer stay until the hourly batch brings the card up to date. Short hints
 * delete themselves after HINT_TTL_MS.
 */
export function reviewerFlow(deps: ReviewerDeps): ReviewerFlow {
  const { routing, cases, delivery, api } = deps;
  const now = deps.now ?? Date.now;
  const schedule = deps.schedule ?? realSchedule;
  const composer = new Composer<BotContext>();

  // Forced-reply prompts awaiting text, keyed by "<chatId>:<messageId>".
  // Held in memory only; after a restart the button is pressed again.
  const prompts = new Map<string, PendingPrompt>();
  // Prompts and answers whose card edit Telegram refused. They stay in the
  // chat until the batch brings that card up to date (memory only).
  const deferred: DeferredCleanup[] = [];

  /** Deletes a message, silently: the bot may lack the right or the 48-hour window. */
  async function quietDelete(chatId: number, messageId: number): Promise<void> {
    try {
      await api.deleteMessage(chatId, messageId);
    } catch {
      // Without delete rights the message stays; nothing else changes.
    }
  }

  delivery.onCardRefreshed((caseId, chatId) => {
    for (let i = deferred.length - 1; i >= 0; i -= 1) {
      const item = deferred[i]!;
      if (item.caseId !== caseId || item.chatId !== chatId) continue;
      deferred.splice(i, 1);
      for (const messageId of item.messageIds) void quietDelete(item.chatId, messageId);
    }
  });

  async function purgePrompts(): Promise<number> {
    const t = now();
    let removed = 0;
    for (const [key, prompt] of prompts) {
      if (prompt.expiresAt > t) continue;
      prompts.delete(key);
      removed += 1;
      await quietDelete(prompt.chatId, prompt.messageId);
    }
    return removed;
  }

  /** A short reply that deletes itself after HINT_TTL_MS. */
  async function hint(ctx: BotContext, text: string): Promise<void> {
    const sent = await ctx.reply(text);
    schedule(() => void quietDelete(sent.chat.id, sent.message_id), HINT_TTL_MS);
  }

  /** Released to reviewers: not a case whose first delivery failed and awaits the retry. */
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
      return ctx.msg?.message_thread_id === routing.team.topicId;
    }
    return chat.type === 'private' && chat.id === from.id;
  }

  function actor(ctx: BotContext) {
    return { id: ctx.from!.id, name: reviewerName(ctx.from) };
  }

  async function applyStatus(
    ctx: BotContext,
    caseId: string,
    target: ReviewerTargetStatus,
    text: string | null,
  ): Promise<{ ok: true; cardCurrent: boolean } | { ok: false; message: string }> {
    const result = await cases.reviewerSetStatus(caseId, target, actor(ctx), text);
    if (!result.ok) return { ok: false, message: failureText(result.reason) };
    // Every copy shows the new status; other reviewers' DM copies also get
    // a short notice, since an edit alone does not notify them.
    const refresh = await delivery.refreshCards(caseId);
    await delivery.postEvent(caseId, result.event.id, { excludeChatId: ctx.chat!.id });
    await delivery.dispatchPushes(result.record.id);
    return { ok: true, cardCurrent: !refresh.failedChatIds.includes(ctx.chat!.id) };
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
        text: !outcome.ok
          ? outcome.message
          : outcome.cardCurrent
            ? reviewer.statusSet(REVIEWER_ACTIONS[action])
            : reviewer.cardBehind,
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
      sent = await ctx.reply(reviewer.addressed(mention(ctx.from.id, reviewerName(ctx.from)), promptText), {
        reply_markup: { force_reply: true, selective: true },
      });
    }
    await purgePrompts();
    prompts.set(`${sent.chat.id}:${sent.message_id}`, {
      caseId,
      action,
      chatId: sent.chat.id,
      messageId: sent.message_id,
      expiresAt: now() + PROMPT_TTL_MS,
    });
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

  // Answers to forced-reply prompts, in the team topic or a reviewer's DM,
  // and direct replies to a card.
  composer.on('message', async (ctx, next) => {
    const replyTo = ctx.message.reply_to_message;
    if (!replyTo || replyTo.from?.id !== ctx.me.id) return next();
    const key = `${ctx.chat.id}:${replyTo.message_id}`;
    await purgePrompts();
    const prompt = prompts.get(key);
    if (!prompt) {
      if (replyTo.text?.toLowerCase().includes(PROMPT_MARKER)) {
        await hint(ctx, reviewer.promptExpired);
        return;
      }
      // A direct text reply to a card: a short hint for someone who may act
      // on it there, silence for everyone else, and no change either way.
      const copy = await cases.store.findCardByMessage(ctx.chat.id, replyTo.message_id);
      if (!copy) return next(); // Not a reviewer message, for example a member's reply.
      const record = await cases.findById(copy.caseId);
      if (visible(record) && !ctx.message.sender_chat && isAuthorized(ctx, record)) {
        await hint(ctx, reviewer.useButtons);
      }
      return;
    }
    if (ctx.message.sender_chat) {
      await hint(ctx, reviewer.anonymousSender);
      return;
    }
    const record = await cases.findById(prompt.caseId);
    if (!visible(record)) {
      prompts.delete(key);
      await quietDelete(prompt.chatId, prompt.messageId);
      await hint(ctx, reviewer.caseMissing);
      return;
    }
    if (!isAuthorized(ctx, record)) {
      await hint(ctx, reviewer.notAuthorized);
      return;
    }
    const text = ctx.message.text?.trim();
    if (!text) {
      await hint(ctx, reviewer.textRequired);
      return;
    }
    if (text.length > MAX_REVIEWER_TEXT) {
      await hint(ctx, reviewer.textTooLong);
      return;
    }

    let failure: string | null = null;
    let cardCurrent = true;
    if (prompt.action === 'impl' || prompt.action === 'decl') {
      const outcome = await applyStatus(ctx, record.id, REVIEWER_ACTIONS[prompt.action], text);
      if (!outcome.ok) failure = outcome.message;
      else cardCurrent = outcome.cardCurrent;
    } else {
      const kind = prompt.action === 'reply' ? 'PUBLIC_REPLY' : 'INTERNAL_NOTE';
      const result = await cases.reviewerReply(record.id, actor(ctx), text, kind);
      if (!result.ok) {
        failure = reviewer.caseMissing;
      } else {
        // The card records the reply or note; other reviewers get a notice.
        const refresh = await delivery.refreshCards(record.id);
        cardCurrent = !refresh.failedChatIds.includes(ctx.chat.id);
        await delivery.postEvent(record.id, result.event.id, { excludeChatId: ctx.chat.id });
        if (kind === 'PUBLIC_REPLY') await delivery.dispatchPushes(result.record.id);
      }
    }
    // The answer is saved (or refused), so the prompt no longer accepts one.
    prompts.delete(key);
    if (failure) {
      await quietDelete(prompt.chatId, prompt.messageId);
      await hint(ctx, failure);
      return;
    }
    if (!cardCurrent) {
      // The card does not show the answer yet: the prompt and the answer stay
      // as the visible record until the batch updates the card.
      deferred.push({ caseId: record.id, chatId: ctx.chat.id, messageIds: [prompt.messageId, ctx.message.message_id] });
      await hint(ctx, reviewer.cardBehind);
      return;
    }
    // The card is the record; the prompt and the answer are done with.
    await quietDelete(prompt.chatId, prompt.messageId);
    await quietDelete(ctx.chat.id, ctx.message.message_id);
  });

  return { composer, purgePrompts };
}
