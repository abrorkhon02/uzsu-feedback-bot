import { Composer } from 'grammy';
import type { Message } from 'grammy/types';
import { isStaff, TEAM_ROUTE } from '../config';
import { normalizeReference, UUID_SOURCE } from '../domain/keys';
import { checkReviewerTransition } from '../domain/status';
import type { CaseRecord, ReviewerTargetStatus } from '../domain/domain.types';
import { logError } from '../logger';
import { REVIEWER_ACTIONS } from '../services/card';
import type { ReviewerAction } from '../services/card.types';
import { topicMessageLink } from '../text';
import { deleteQuietly, sendSelfDeleting } from '../services/chatMessages';
import type { BotContext } from './context.types';
import { reviewerName } from './names';
import { cardChatOf, isAuthorized, isManagerInTopic, mayAnswer, visible } from './reviewerAccess';
import { CASE_PROMPT_MATCHERS, failureText, PROMPT_TEXT, PromptBook } from './reviewerPrompts';
import type {
  DeferredCleanup,
  PendingPrompt,
  PromptForm,
  ReviewerDeps,
  ReviewerFlow,
  StatusOutcome,
  TextPrompt,
} from './reviewer.types';
import { PROMPT_MARKER } from '../copy/common';
import { MAX_REVIEWER_TEXT } from '../domain/limits';
import { reviewer } from '../copy/reviewer';
import { team } from '../copy/team';

const HINT_TTL_MS = 30 * 1000;
const CONFIRM_TTL_MS = 10 * 1000;
const CALLBACK = new RegExp(`^r:(seen|prog|impl|decl|reply|note):(${UUID_SOURCE})$`);

export function reviewerFlow(deps: ReviewerDeps): ReviewerFlow {
  const { routing, cases, delivery, pushes, logger, api, now, schedule } = deps;
  const composer = new Composer<BotContext>();
  const quietDelete = (chatId: number, messageId: number) => deleteQuietly(api, chatId, messageId);
  const prompts = new PromptBook(now, quietDelete);
  const deferred: DeferredCleanup[] = [];

  delivery.onCardRefreshed((caseId, chatId) => {
    for (let i = deferred.length - 1; i >= 0; i -= 1) {
      const item = deferred[i]!;
      if (item.caseId !== caseId || item.cardChatId !== chatId) continue;
      deferred.splice(i, 1);
      for (const messageId of item.messageIds) void quietDelete(item.chatId, messageId);
    }
  });

  const selfDeleting = (chatId: number, text: string, ttl: number, threadId?: number) =>
    sendSelfDeleting(api, schedule, chatId, text, ttl, threadId);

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

  function recoverPrompt(ctx: BotContext, replyTo: Message, form: PromptForm): Promise<PendingPrompt | null> {
    return prompts.recover(ctx.chat!.id, ctx.me.id, replyTo, form, async (reference) => {
      const record = await cases.store.findCaseByReference(reference);
      return record?.id ?? null;
    });
  }

  async function confirm(ctx: BotContext, text: string, topic: boolean): Promise<void> {
    try {
      await selfDeleting(ctx.chat!.id, text, CONFIRM_TTL_MS, topic ? routing.team.topicId : undefined);
    } catch (error) {
      logError(logger, error, 'answer_confirm_failed');
    }
  }

  function actor(ctx: BotContext) {
    return { id: ctx.from!.id, name: reviewerName(ctx.from) };
  }

  /** Brings every copy up to date after a reviewer event. Returns whether the actor's own copy shows it. */
  async function publish(ctx: BotContext, record: CaseRecord, eventId: string, pushToSubmitter: boolean): Promise<boolean> {
    const cardChat = cardChatOf(routing, record, ctx.from!.id);
    const refresh = await delivery.refreshCards(record.id);
    // An edit does not notify, so other reviewers' copies also get a notice.
    await delivery.postEvent(record.id, eventId, { excludeChatId: cardChat });
    if (pushToSubmitter) pushes.queue(record.id);
    return !refresh.failedChatIds.includes(cardChat);
  }

  async function applyStatus(
    ctx: BotContext,
    record: CaseRecord,
    target: ReviewerTargetStatus,
    text: string | null,
  ): Promise<StatusOutcome> {
    const result = await cases.reviewerSetStatus(record.id, target, actor(ctx), text);
    if (!result.ok) return { ok: false, message: failureText(result.reason) };
    return { ok: true, cardCurrent: await publish(ctx, record, result.event.id, true) };
  }

  async function isCurrentCard(ctx: BotContext, record: CaseRecord): Promise<boolean> {
    const pressed = ctx.callbackQuery?.message?.message_id;
    const cardChat = cardChatOf(routing, record, ctx.from!.id);
    const copy = (await cases.store.listCards(record.id)).find((c) => c.chatId === cardChat);
    return pressed !== undefined && copy?.messageId === pressed;
  }

  composer.callbackQuery(CALLBACK, async (ctx) => {
    const action = ctx.match[1] as ReviewerAction;
    const caseId = ctx.match[2]!;
    const record = await cases.store.findCaseById(caseId);
    if (!visible(record) || !isAuthorized(routing, ctx, record)) {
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

    const promptText = PROMPT_TEXT[action](record.reference);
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
    await prompts.add(sent, ctx.from.id, { action, caseId });
    await ctx.answerCallbackQuery({ text: inTopic ? reviewer.promptInTopic : reviewer.promptSent });
  });

  const caseViews = new Map<string, number>();

  composer.chatType('private').command('start', async (ctx, next) => {
    const link = /^case_(\S*)$/.exec(ctx.match.trim());
    if (!link || !isStaff(routing, ctx.from.id)) return next();
    await caseInPrivate(ctx, link[1]!);
  });

  composer.chatType('private').command('case', async (ctx, next) => {
    if (!isStaff(routing, ctx.from.id)) return next();
    if (ctx.match.trim() === '') {
      const sent = await ctx.reply(reviewer.casePromptDm, { reply_markup: { force_reply: true }, disable_notification: true });
      await prompts.add(sent, ctx.from.id, { action: 'case', caseId: null });
      return;
    }
    await caseInPrivate(ctx, ctx.match);
  });

  // Any reference a reviewer may not see gets the same answer as an unknown one, so it reveals nothing.
  async function caseInPrivate(ctx: BotContext, args: string): Promise<void> {
    const from = ctx.from!.id;
    const chatId = ctx.chat!.id;
    const reference = normalizeReference(args);
    if (!reference) return void (await ctx.reply(reviewer.caseUsage));
    const record = await cases.store.findCaseByReference(reference);
    if (visible(record) && record.routeKey === TEAM_ROUTE && routing.managers.includes(from)) {
      const view = await delivery.teamCardView(record.id, (live) =>
        live ? team.caseLiveLink(topicMessageLink(live)) : team.caseNotLive,
      );
      if (view) {
        const sent = await ctx.reply(view, { link_preview_options: { is_disabled: true } });
        const key = `${chatId}:${record.id}`;
        const previous = caseViews.get(key);
        caseViews.set(key, sent.message_id);
        if (previous !== undefined) await quietDelete(chatId, previous);
        return;
      }
    } else if (visible(record) && isAuthorized(routing, ctx, record)) {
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
    await prompts.add(sent, from.id, { action: 'case', caseId: null });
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
    prompts.close(key, prompt);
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

    const cardChat = cardChatOf(routing, record, ctx.from!.id);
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
        prompts.close(key, prompt);
        await quietDelete(prompt.chatId, prompt.messageId);
        await quietDelete(ctx.chat!.id, msg.message_id);
        await confirm(ctx, reviewer.alreadySaved, topic);
        return;
      }
      if (!result.ok) failure = reviewer.caseMissing;
      else cardCurrent = await publish(ctx, record, result.event.id, kind === 'PUBLIC_REPLY');
    }
    prompts.close(key, prompt);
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
    const key = PromptBook.key(ctx.chat.id, replyTo.message_id);
    await prompts.purge();
    const prompt = prompts.get(key) ?? (inTopic ? await recoverPrompt(ctx, replyTo, 'topic') : null);
    if (prompt?.action === 'case') {
      if (!(isManagerInTopic(routing, ctx) && ctx.from.id === prompt.actorId)) {
        await quietDelete(ctx.chat.id, ctx.message.message_id);
        return;
      }
      await answerCasePrompt(ctx, key, prompt, true);
      return;
    }
    if (prompt) {
      const record = await cases.store.findCaseById(prompt.caseId);
      if (!visible(record)) {
        // Only the manager who pressed the button learns of it.
        const owner = ctx.from.id === prompt.actorId && inTopic;
        prompts.close(key, prompt);
        await quietDelete(prompt.chatId, prompt.messageId);
        await quietDelete(ctx.chat.id, ctx.message.message_id);
        if (owner) await managerHint(ctx, reviewer.caseMissing);
        return;
      }
      if (!mayAnswer(routing, ctx, record, prompt)) {
        await quietDelete(ctx.chat.id, ctx.message.message_id);
        return;
      }
      await completeAnswer(ctx, key, prompt, record, true);
      return;
    }
    const expiredCase = Boolean(replyTo.text && CASE_PROMPT_MATCHERS.topic.test(replyTo.text));
    if (expiredCase || replyTo.text?.toLowerCase().includes(PROMPT_MARKER)) {
      if (!inTopic) return;
      const manager = isManagerInTopic(routing, ctx);
      await quietDelete(ctx.chat.id, ctx.message.message_id);
      if (manager) await managerHint(ctx, expiredCase ? reviewer.casePromptExpired : reviewer.promptExpired);
      return;
    }
    if (!isManagerInTopic(routing, ctx)) return;
    const copy = await cases.store.findCardByMessage(ctx.chat.id, replyTo.message_id);
    if (copy) await managerHint(ctx, reviewer.useButtons);
  });

  composer.chatType('private').on('message', async (ctx, next) => {
    const replyTo = ctx.message.reply_to_message;
    if (!replyTo || replyTo.from?.id !== ctx.me.id) return next();
    const key = PromptBook.key(ctx.chat.id, replyTo.message_id);
    await prompts.purge();
    const prompt = prompts.get(key) ?? (await recoverPrompt(ctx, replyTo, 'dm'));
    if (prompt?.action === 'case') {
      if (ctx.from.id !== prompt.actorId || !isStaff(routing, ctx.from.id)) return next();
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
      const record = await cases.store.findCaseById(copy.caseId);
      if (visible(record) && isAuthorized(routing, ctx, record)) await hint(ctx, reviewer.useButtons);
      return;
    }
    const record = await cases.store.findCaseById(prompt.caseId);
    if (!visible(record)) {
      prompts.close(key, prompt);
      await quietDelete(prompt.chatId, prompt.messageId);
      await hint(ctx, reviewer.caseMissing);
      return;
    }
    if (!mayAnswer(routing, ctx, record, prompt)) {
      await hint(ctx, reviewer.notAuthorized);
      return;
    }
    await completeAnswer(ctx, key, prompt, record, false);
  });

  return { composer, purgePrompts: () => prompts.purge(), askCaseReference };
}
