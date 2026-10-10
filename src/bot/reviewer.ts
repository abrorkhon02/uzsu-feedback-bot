import { Composer, type Api } from 'grammy';
import { allowedActors, TEAM_ROUTE, type RoutingConfig } from '../config';
import { MAX_REVIEWER_TEXT, PROMPT_MARKER, reviewer, team } from '../copy';
import { normalizeReference, REFERENCE_PATTERN } from '../domain/keys';
import { checkReviewerTransition, type ReviewerTargetStatus } from '../domain/status';
import type { CaseRecord } from '../domain/types';
import { logError, type Logger } from '../logger';
import type { CaseService, ReviewerFailure } from '../services/caseService';
import { REVIEWER_ACTIONS, type Delivery, type ReviewerAction } from '../services/delivery';
import type { Message } from 'grammy/types';
import type { BotContext } from './context';
import { reviewerName } from './names';

const PROMPT_TTL_MS = 24 * 60 * 60 * 1000;
const HINT_TTL_MS = 30 * 1000;
const CONFIRM_TTL_MS = 10 * 1000;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const CALLBACK = new RegExp(`^r:(seen|prog|impl|decl|reply|note):(${UUID})$`);

type TextAction = 'impl' | 'decl' | 'reply' | 'note';

const PROMPT_TEXT: Record<TextAction, (reference: string) => string> = {
  impl: reviewer.promptResult,
  decl: reviewer.promptReason,
  reply: reviewer.promptReply,
  note: reviewer.promptNote,
};

function htmlToPlain(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const REFERENCE_SLOT = 'REFERENCESLOT';
const NAME_SLOT = 'NAMESLOT';
const REFERENCE_GROUP = `(${REFERENCE_PATTERN.source.replace(/^\^|\$$/g, '')})`;

const PROMPT_MATCHERS: { action: TextAction; dm: RegExp; topic: RegExp }[] = (
  Object.keys(PROMPT_TEXT) as TextAction[]
).map((action) => {
  const body = (plain: string) => plain.split(REFERENCE_SLOT).map(escapeRegExp).join(REFERENCE_GROUP);
  const prompt = PROMPT_TEXT[action](REFERENCE_SLOT);
  const dm = body(htmlToPlain(reviewer.capitalized(prompt)));
  const topic = htmlToPlain(reviewer.topicPrompt(0, NAME_SLOT, prompt))
    .split(NAME_SLOT)
    .map(body)
    .join('[\\s\\S]+');
  return { action, dm: new RegExp(`^${dm}$`), topic: new RegExp(`^${topic}$`) };
});

const CASE_PROMPT_MATCHERS = {
  dm: new RegExp(`^${escapeRegExp(htmlToPlain(reviewer.casePromptDm))}$`),
  topic: new RegExp(
    `^${htmlToPlain(reviewer.topicPrompt(0, NAME_SLOT, reviewer.casePromptTopic)).split(NAME_SLOT).map(escapeRegExp).join('[\\s\\S]+')}$`,
  ),
};

// Telegram turns the bot's tg://user?id= link into a text_mention entity; a text_link is read too.
function mentionedUser(message: Message): number | null {
  for (const entity of message.entities ?? []) {
    if (entity.offset !== 0) continue;
    if (entity.type === 'text_mention') return entity.user.id;
    if (entity.type === 'text_link') {
      const match = /^tg:\/\/user\?id=(\d+)$/.exec(entity.url);
      if (match) return Number(match[1]);
    }
  }
  return null;
}

type PendingPrompt = PromptPlace & ({ action: TextAction; caseId: string } | { action: 'case'; caseId: null });
type TextPrompt = PendingPrompt & { action: TextAction; caseId: string };

interface PromptPlace {
  chatId: number;
  messageId: number;
  actorId: number;
  expiresAt: number;
}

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
  topicCase: (args: string) => Promise<void>;
}

export interface ReviewerFlow {
  composer: Composer<BotContext>;
  purgePrompts: () => Promise<number>;
  askCaseReference: (ctx: BotContext) => Promise<void>;
}

interface DeferredCleanup {
  caseId: string;
  cardChatId: number;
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

// Authorization is by allowlist and by place: a team case is acted on only in the team topic by
// a user in `managers`; a sensitive or global case only in the acting reviewer's own private chat
// by a user allowed on its route. A button counts only on the card message recorded for the copy,
// and a team prompt is answered only by the manager who pressed the button.
function topicMessageLink(place: { chatId: number; threadId: number | null; messageId: number }): string {
  const internal = String(place.chatId).replace(/^-100/, '');
  return `https://t.me/c/${internal}/${place.threadId ? `${place.threadId}/` : ''}${place.messageId}`;
}

export function reviewerFlow(deps: ReviewerDeps): ReviewerFlow {
  const { routing, cases, delivery, logger, api } = deps;
  const now = deps.now ?? Date.now;
  const schedule = deps.schedule ?? realSchedule;
  const composer = new Composer<BotContext>();

  const prompts = new Map<string, PendingPrompt>();
  // Prompts already answered, so a second answer to the same prompt message is never recovered and saved again.
  const closed = new Map<string, number>();
  const deferred: DeferredCleanup[] = [];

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
      if (item.caseId !== caseId || item.cardChatId !== chatId) continue;
      deferred.splice(i, 1);
      for (const messageId of item.messageIds) void quietDelete(item.chatId, messageId);
    }
  });

  async function purgePrompts(): Promise<number> {
    const t = now();
    let removed = 0;
    for (const [key, expiresAt] of closed) if (expiresAt <= t) closed.delete(key);
    for (const [key, prompt] of prompts) {
      if (prompt.expiresAt > t) continue;
      prompts.delete(key);
      removed += 1;
      await quietDelete(prompt.chatId, prompt.messageId);
    }
    return removed;
  }

  async function selfDeleting(chatId: number, text: string, ttl: number, threadId?: number): Promise<void> {
    const sent = await api.sendMessage(chatId, text, {
      disable_notification: true,
      ...(threadId ? { message_thread_id: threadId } : {}),
    });
    schedule(() => void quietDelete(sent.chat.id, sent.message_id), ttl);
  }

  async function hint(ctx: BotContext, text: string): Promise<void> {
    await selfDeleting(ctx.chat!.id, text, HINT_TTL_MS, ctx.msg?.is_topic_message ? ctx.msg.message_thread_id : undefined);
  }

  async function managerHint(ctx: BotContext, text: string): Promise<void> {
    try {
      await selfDeleting(ctx.from!.id, text, HINT_TTL_MS);
    } catch (error) {
      logError(logger, error, 'manager_dm_failed');
      await hint(ctx, text);
    }
  }

  function closePrompt(key: string, prompt: PendingPrompt): void {
    prompts.delete(key);
    closed.set(key, prompt.expiresAt);
  }

  /** Rebuilt from the bot's own message after a restart. It grants nothing: authorization is checked afterwards. */
  async function recoverPrompt(ctx: BotContext, replyTo: Message, form: 'dm' | 'topic'): Promise<PendingPrompt | null> {
    const key = `${ctx.chat!.id}:${replyTo.message_id}`;
    if (closed.has(key) || replyTo.from?.id !== ctx.me.id || !replyTo.text) return null;
    const expiresAt = replyTo.date * 1000 + PROMPT_TTL_MS;
    if (expiresAt <= now()) return null;
    if (CASE_PROMPT_MATCHERS[form].test(replyTo.text)) {
      const actorId = form === 'dm' ? ctx.chat!.id : mentionedUser(replyTo);
      if (actorId === null) return null;
      return { caseId: null, action: 'case', chatId: ctx.chat!.id, messageId: replyTo.message_id, actorId, expiresAt };
    }
    for (const matcher of PROMPT_MATCHERS) {
      const match = matcher[form].exec(replyTo.text);
      if (!match) continue;
      const actorId = form === 'dm' ? ctx.chat!.id : mentionedUser(replyTo);
      if (actorId === null) return null;
      const record = await cases.findByReference(match[1]!);
      if (!record) return null;
      return { caseId: record.id, action: matcher.action, chatId: ctx.chat!.id, messageId: replyTo.message_id, actorId, expiresAt };
    }
    return null;
  }

  async function confirm(ctx: BotContext, text: string, topic: boolean): Promise<void> {
    try {
      await selfDeleting(ctx.chat!.id, text, CONFIRM_TTL_MS, topic ? routing.team.topicId : undefined);
    } catch (error) {
      logError(logger, error, 'answer_confirm_failed');
    }
  }

  function visible(record: CaseRecord | null): record is CaseRecord {
    return record !== null && !record.deliveryPending;
  }

  function isManagerInTopic(ctx: BotContext): boolean {
    const from = ctx.from;
    if (!from || ctx.chat?.id !== routing.team.chatId || ctx.msg?.sender_chat) return false;
    return routing.managers.includes(from.id) && ctx.msg?.message_thread_id === routing.team.topicId;
  }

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

  function mayAnswer(ctx: BotContext, record: CaseRecord, prompt: TextPrompt): boolean {
    const chat = ctx.chat;
    const from = ctx.from;
    if (!chat || !from) return false;
    if (!allowedActors(routing, record.routeKey).includes(from.id)) return false;
    if (record.routeKey === TEAM_ROUTE) return isManagerInTopic(ctx) && from.id === prompt.actorId;
    return chat.type === 'private' && chat.id === from.id;
  }

  function cardChatOf(record: CaseRecord, from: number): number {
    return record.routeKey === TEAM_ROUTE ? routing.team.chatId : from;
  }

  function actor(ctx: BotContext) {
    return { id: ctx.from!.id, name: reviewerName(ctx.from) };
  }

  async function applyStatus(
    ctx: BotContext,
    record: CaseRecord,
    target: ReviewerTargetStatus,
    text: string | null,
  ): Promise<{ ok: true; cardCurrent: boolean } | { ok: false; message: string }> {
    const result = await cases.reviewerSetStatus(record.id, target, actor(ctx), text);
    if (!result.ok) return { ok: false, message: failureText(result.reason) };
    // An edit does not notify, so other reviewers' copies also get a notice.
    const cardChat = cardChatOf(record, ctx.from!.id);
    const refresh = await delivery.refreshCards(record.id);
    await delivery.postEvent(record.id, result.event.id, { excludeChatId: cardChat });
    delivery.queuePush(result.record.id);
    return { ok: true, cardCurrent: !refresh.failedChatIds.includes(cardChat) };
  }

  async function isCurrentCard(ctx: BotContext, record: CaseRecord): Promise<boolean> {
    const pressed = ctx.callbackQuery?.message?.message_id;
    const cardChat = cardChatOf(record, ctx.from!.id);
    const copy = (await cases.store.listCards(record.id)).find((c) => c.chatId === cardChat);
    return pressed !== undefined && copy?.messageId === pressed;
  }

  composer.callbackQuery(CALLBACK, async (ctx) => {
    const action = ctx.match[1] as ReviewerAction;
    const caseId = ctx.match[2]!;
    const record = await cases.findById(caseId);
    if (!visible(record) || !isAuthorized(ctx, record)) {
      await ctx.answerCallbackQuery({ text: reviewer.notAuthorized });
      return;
    }
    if (!(await isCurrentCard(ctx, record))) {
      await ctx.answerCallbackQuery({ text: reviewer.staleCard });
      return;
    }

    if (action === 'seen' || action === 'prog') {
      const outcome = await applyStatus(ctx, record, REVIEWER_ACTIONS[action], null);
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
    const inTopic = record.routeKey === TEAM_ROUTE;
    let sent;
    try {
      sent = inTopic
        ? // The text mention and the selective force reply give the reply box to the presser alone.
          await api.sendMessage(routing.team.chatId, reviewer.topicPrompt(ctx.from.id, reviewerName(ctx.from), promptText), {
            message_thread_id: routing.team.topicId,
            ...(ctx.msg ? { reply_parameters: { message_id: ctx.msg.message_id, allow_sending_without_reply: true } } : {}),
            reply_markup: { force_reply: true, selective: true },
            disable_notification: true,
          })
        : // A confidential card: the prompt goes to the presser's private chat, never to the team chat.
          await api.sendMessage(ctx.from.id, reviewer.capitalized(promptText), {
            reply_markup: { force_reply: true },
            disable_notification: true,
          });
    } catch (error) {
      logError(logger, error, inTopic ? 'prompt_topic_failed' : 'prompt_dm_failed');
      await ctx.answerCallbackQuery(
        inTopic
          ? { text: reviewer.promptFailed }
          : { text: reviewer.startBotFirst(ctx.me.username), show_alert: true },
      );
      return;
    }
    await purgePrompts();
    prompts.set(`${sent.chat.id}:${sent.message_id}`, {
      caseId,
      action,
      chatId: sent.chat.id,
      messageId: sent.message_id,
      actorId: ctx.from.id,
      expiresAt: now() + PROMPT_TTL_MS,
    });
    await ctx.answerCallbackQuery({ text: inTopic ? reviewer.promptInTopic : reviewer.promptSent });
  });

  const caseViews = new Map<string, number>();

  // Any reference a reviewer may not see gets the same answer as an unknown one, so it reveals nothing.
  const reviewsAnything = (id: number) =>
    [...routing.managers, ...routing.sensitiveReviewers, ...routing.globalReviewers].includes(id);

  composer.chatType('private').command('start', async (ctx, next) => {
    const link = /^case_(\S*)$/.exec(ctx.match.trim());
    if (!link || !reviewsAnything(ctx.from.id)) return next();
    await caseInPrivate(ctx, link[1]!);
  });

  composer.chatType('private').command('case', async (ctx, next) => {
    if (!reviewsAnything(ctx.from.id)) return next();
    if (ctx.match.trim() === '') {
      const sent = await ctx.reply(reviewer.casePromptDm, { reply_markup: { force_reply: true }, disable_notification: true });
      await purgePrompts();
      prompts.set(`${sent.chat.id}:${sent.message_id}`, {
        caseId: null,
        action: 'case',
        chatId: sent.chat.id,
        messageId: sent.message_id,
        actorId: ctx.from.id,
        expiresAt: now() + PROMPT_TTL_MS,
      });
      return;
    }
    await caseInPrivate(ctx, ctx.match);
  });

  async function caseInPrivate(ctx: BotContext, args: string): Promise<void> {
    const from = ctx.from!.id;
    const chatId = ctx.chat!.id;
    const reference = normalizeReference(args);
    if (!reference) return void (await ctx.reply(reviewer.caseUsage));
    const record = await cases.findByReference(reference);
    if (visible(record) && record.routeKey === TEAM_ROUTE && routing.managers.includes(from)) {
      const view = await delivery.teamCardView(record.id);
      if (view) {
        const footer = view.live ? team.caseLiveLink(topicMessageLink(view.live)) : team.caseNotLive;
        const sent = await ctx.reply(`${view.text}\n\n${footer}`, { link_preview_options: { is_disabled: true } });
        const key = `${chatId}:${record.id}`;
        const previous = caseViews.get(key);
        caseViews.set(key, sent.message_id);
        if (previous !== undefined) await quietDelete(chatId, previous);
        return;
      }
    } else if (visible(record) && isAuthorized(ctx, record)) {
      if (await delivery.repostCard(record.id, { chatId, threadId: null })) return;
    }
    await ctx.reply(reviewer.caseNotHere);
  }

  async function askCaseReference(ctx: BotContext): Promise<void> {
    const from = ctx.from!;
    let sent;
    try {
      sent = await api.sendMessage(routing.team.chatId, reviewer.topicPrompt(from.id, reviewerName(from), reviewer.casePromptTopic), {
        message_thread_id: routing.team.topicId,
        reply_markup: { force_reply: true, selective: true },
        disable_notification: true,
      });
    } catch (error) {
      logError(logger, error, 'prompt_topic_failed');
      return;
    }
    await purgePrompts();
    prompts.set(`${sent.chat.id}:${sent.message_id}`, {
      caseId: null,
      action: 'case',
      chatId: sent.chat.id,
      messageId: sent.message_id,
      actorId: from.id,
      expiresAt: now() + PROMPT_TTL_MS,
    });
  }

  /** Runs /case with the answer, so a confidential reference gets the same generic reply as a typed one. */
  async function answerCasePrompt(ctx: BotContext, key: string, prompt: PendingPrompt, topic: boolean): Promise<void> {
    const msg = ctx.message!;
    const text = msg.text?.trim() ?? '';
    if (!normalizeReference(text)) {
      if (topic) {
        await quietDelete(ctx.chat!.id, msg.message_id);
        await deps.topicCase(text);
      } else {
        await ctx.reply(reviewer.caseUsage);
      }
      return;
    }
    closePrompt(key, prompt);
    await quietDelete(prompt.chatId, prompt.messageId);
    await quietDelete(ctx.chat!.id, msg.message_id);
    if (topic) await deps.topicCase(text);
    else await caseInPrivate(ctx, text);
  }

  async function completeAnswer(
    ctx: BotContext,
    key: string,
    prompt: TextPrompt,
    record: CaseRecord,
    topic: boolean,
  ): Promise<void> {
    const msg = ctx.message!;
    const say = (text: string) => (topic ? managerHint(ctx, text) : hint(ctx, text));
    const text = msg.text?.trim();
    if (!text || text.length > MAX_REVIEWER_TEXT) {
      if (topic) await quietDelete(ctx.chat!.id, msg.message_id);
      await say(text ? reviewer.textTooLong : reviewer.textRequired);
      return;
    }

    const cardChat = cardChatOf(record, ctx.from!.id);
    let failure: string | null = null;
    let cardCurrent = true;
    if (prompt.action === 'impl' || prompt.action === 'decl') {
      const outcome = await applyStatus(ctx, record, REVIEWER_ACTIONS[prompt.action], text);
      if (!outcome.ok) failure = outcome.message;
      else cardCurrent = outcome.cardCurrent;
    } else {
      const kind = prompt.action === 'reply' ? 'PUBLIC_REPLY' : 'INTERNAL_NOTE';
      const result = await cases.reviewerReply(record.id, actor(ctx), text, kind);
      if (!result.ok && result.reason === 'duplicate') {
        closePrompt(key, prompt);
        await quietDelete(prompt.chatId, prompt.messageId);
        await quietDelete(ctx.chat!.id, msg.message_id);
        await confirm(ctx, reviewer.alreadySaved, topic);
        return;
      }
      if (!result.ok) {
        failure = reviewer.caseMissing;
      } else {
        const refresh = await delivery.refreshCards(record.id);
        cardCurrent = !refresh.failedChatIds.includes(cardChat);
        await delivery.postEvent(record.id, result.event.id, { excludeChatId: cardChat });
        if (kind === 'PUBLIC_REPLY') delivery.queuePush(result.record.id);
      }
    }
    closePrompt(key, prompt);
    if (failure) {
      await quietDelete(prompt.chatId, prompt.messageId);
      if (topic) await quietDelete(ctx.chat!.id, msg.message_id);
      await say(failure);
      return;
    }
    if (!cardCurrent) {
      deferred.push({
        caseId: record.id,
        cardChatId: cardChat,
        chatId: ctx.chat!.id,
        messageIds: [prompt.messageId, msg.message_id],
      });
      await say(reviewer.cardBehind);
      return;
    }
    await quietDelete(prompt.chatId, prompt.messageId);
    await quietDelete(ctx.chat!.id, msg.message_id);
    await confirm(ctx, reviewer.answerSaved(prompt.action, record.reference), topic);
  }

  composer.on('message', async (ctx, next) => {
    if (ctx.chat.id !== routing.team.chatId) return next();
    const replyTo = ctx.message.reply_to_message;
    if (!replyTo || replyTo.from?.id !== ctx.me.id) return;
    const inTopic = ctx.message.message_thread_id === routing.team.topicId;
    const key = `${ctx.chat.id}:${replyTo.message_id}`;
    await purgePrompts();
    const prompt = prompts.get(key) ?? (inTopic ? await recoverPrompt(ctx, replyTo, 'topic') : null);
    if (prompt?.action === 'case') {
      if (!(isManagerInTopic(ctx) && ctx.from.id === prompt.actorId)) {
        await quietDelete(ctx.chat.id, ctx.message.message_id);
        return;
      }
      await answerCasePrompt(ctx, key, prompt, true);
      return;
    }
    if (prompt) {
      const record = await cases.findById(prompt.caseId);
      if (!visible(record)) {
        // Only the manager who pressed the button learns of it.
        const owner = ctx.from.id === prompt.actorId && inTopic;
        closePrompt(key, prompt);
        await quietDelete(prompt.chatId, prompt.messageId);
        await quietDelete(ctx.chat.id, ctx.message.message_id);
        if (owner) await managerHint(ctx, reviewer.caseMissing);
        return;
      }
      if (!mayAnswer(ctx, record, prompt)) {
        await quietDelete(ctx.chat.id, ctx.message.message_id);
        return;
      }
      await completeAnswer(ctx, key, prompt, record, true);
      return;
    }
    const expiredCase = Boolean(replyTo.text && CASE_PROMPT_MATCHERS.topic.test(replyTo.text));
    if (expiredCase || replyTo.text?.toLowerCase().includes(PROMPT_MARKER)) {
      if (!inTopic) return;
      const manager = isManagerInTopic(ctx);
      await quietDelete(ctx.chat.id, ctx.message.message_id);
      if (manager) await managerHint(ctx, expiredCase ? reviewer.casePromptExpired : reviewer.promptExpired);
      return;
    }
    if (!isManagerInTopic(ctx)) return;
    const copy = await cases.store.findCardByMessage(ctx.chat.id, replyTo.message_id);
    if (copy) await managerHint(ctx, reviewer.useButtons);
  });

  composer.chatType('private').on('message', async (ctx, next) => {
    const replyTo = ctx.message.reply_to_message;
    if (!replyTo || replyTo.from?.id !== ctx.me.id) return next();
    const key = `${ctx.chat.id}:${replyTo.message_id}`;
    await purgePrompts();
    const prompt = prompts.get(key) ?? (await recoverPrompt(ctx, replyTo, 'dm'));
    if (prompt?.action === 'case') {
      if (ctx.from.id !== prompt.actorId || !reviewsAnything(ctx.from.id)) return next();
      await answerCasePrompt(ctx, key, prompt, false);
      return;
    }
    if (!prompt) {
      if (replyTo.text && CASE_PROMPT_MATCHERS.dm.test(replyTo.text)) {
        await hint(ctx, reviewer.casePromptExpired);
        return;
      }
      if (replyTo.text?.toLowerCase().includes(PROMPT_MARKER)) {
        await hint(ctx, reviewer.promptExpired);
        return;
      }
      const copy = await cases.store.findCardByMessage(ctx.chat.id, replyTo.message_id);
      if (!copy) return next();
      const record = await cases.findById(copy.caseId);
      if (visible(record) && isAuthorized(ctx, record)) await hint(ctx, reviewer.useButtons);
      return;
    }
    const record = await cases.findById(prompt.caseId);
    if (!visible(record)) {
      closePrompt(key, prompt);
      await quietDelete(prompt.chatId, prompt.messageId);
      await hint(ctx, reviewer.caseMissing);
      return;
    }
    if (!mayAnswer(ctx, record, prompt)) {
      await hint(ctx, reviewer.notAuthorized);
      return;
    }
    await completeAnswer(ctx, key, prompt, record, false);
  });

  return { composer, purgePrompts, askCaseReference };
}
