import { Composer, type Api } from 'grammy';
import { allowedActors, SENSITIVE_ROUTE, TEAM_ROUTE, workGroupFor, workGroupOf, type RoutingConfig, type WorkGroup } from '../config';
import { MAX_REVIEWER_TEXT, PROMPT_MARKER, reviewer, team } from '../copy';
import { normalizeReference, REFERENCE_PATTERN } from '../domain/keys';
import { checkReviewerTransition, type ReviewerTargetStatus } from '../domain/status';
import type { CaseRecord } from '../domain/types';
import { logError, type Logger } from '../logger';
import type { CaseService, ReviewerFailure } from '../services/caseService';
import { REVIEWER_ACTIONS, type Delivery, type ReviewerAction } from '../services/delivery';
import type { SensitiveGroupGuard } from '../services/sensitiveGuard';
import type { Message } from 'grammy/types';
import type { BotContext } from './context';
import { reviewerName } from './names';
import { IN_PRIVATE, topicMessageLink, type RefTarget } from '../text';

export const PROMPT_TTL_MS = 24 * 60 * 60 * 1000;
/** Short hints in a reviewer chat are deleted after this long. */
export const HINT_TTL_MS = 30 * 1000;
/** The note that an answer was saved (or was a repeat) is deleted after this long. */
export const CONFIRM_TTL_MS = 10 * 1000;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const CALLBACK = new RegExp(`^r:(seen|prog|impl|decl|reply|note):(${UUID})$`);

type TextAction = 'impl' | 'decl' | 'reply' | 'note';

/** The prompt text of each text action, as copy.ts writes it. */
const PROMPT_TEXT: Record<TextAction, (reference: string, target?: RefTarget) => string> = {
  impl: reviewer.promptResult,
  decl: reviewer.promptReason,
  reply: reviewer.promptReply,
  note: reviewer.promptNote,
};

/** HTML as the reader sees it, which is the `text` Telegram hands back for a sent message. */
function htmlToPlain(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Reviewer-facing messages never notify; only a new case card does. */
const SILENT = { disable_notification: true } as const;

const REFERENCE_SLOT = 'REFERENCESLOT';
const NAME_SLOT = 'NAMESLOT';
const REFERENCE_GROUP = `(${REFERENCE_PATTERN.source.replace(/^\^|\$$/g, '')})`;

/**
 * Matchers for the prompt texts the bot writes, built from the same copy
 * functions so they follow any change of wording: the private-chat form
 * (capitalized), and the topic form (a mention of the presser, then the
 * prompt). Each captures the case reference.
 */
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

/**
 * Matchers for the reference prompt of a bare /case, built from the same
 * copy: the private-chat text, and the topic form (a mention, then the prompt).
 */
const CASE_PROMPT_MATCHERS = {
  dm: new RegExp(`^${escapeRegExp(htmlToPlain(reviewer.casePromptDm))}$`),
  topic: new RegExp(
    `^${htmlToPlain(reviewer.topicPrompt(0, NAME_SLOT, reviewer.casePromptTopic)).split(NAME_SLOT).map(escapeRegExp).join('[\\s\\S]+')}$`,
  ),
};

/**
 * The user a topic prompt addresses, from the mention at its start:
 * Telegram turns the bot's tg://user?id= link into a text_mention entity
 * carrying the user; a text_link to tg://user?id= is read too. Null when
 * neither is there.
 */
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

/**
 * A forced-reply prompt awaiting text: a text action on a case, or the
 * reference for a bare /case (no case yet).
 */
type PendingPrompt = PromptPlace & ({ action: TextAction; caseId: string } | { action: 'case'; caseId: null });
type TextPrompt = PendingPrompt & { action: TextAction; caseId: string };

interface PromptPlace {
  /** Where the prompt was sent: the reviewer's private chat, or the group of a group card. */
  chatId: number;
  messageId: number;
  /** The reviewer who pressed the button; in the team topic only they may answer. */
  actorId: number;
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
  /** /case <args> in a group topic (team.ts topicCaseLookup). */
  topicCase: (group: WorkGroup, args: string) => Promise<void>;
  /** The confidential group's membership check: no prompt is posted there while it fails. */
  guard?: SensitiveGroupGuard;
}

export interface ReviewerFlow {
  composer: Composer<BotContext>;
  /** Deletes the bot's prompts that expired unanswered. Returns how many. */
  purgePrompts: () => Promise<number>;
  /** A bare /case in a group topic, from someone who may act there: posts the reference prompt there. */
  askCaseReference: (ctx: BotContext) => Promise<void>;
}

/** A saved prompt and answer kept until the card they belong to shows the change. */
interface DeferredCleanup {
  caseId: string;
  /** The chat of the card copy that has to be brought up to date. */
  cardChatId: number;
  /** The chat holding the prompt and the answer. */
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
 * - a team-route case (IDEA, FEEDBACK): buttons only in the team topic, by
 *   a user in `managers`; /case in the topic reposts the card there
 *   (team.ts), and /case in a manager's private chat shows the card there
 *   read-only, with a link to the live card in the topic;
 * - a sensitive case with a confidential group configured: buttons in the
 *   group's topic, by a user in `sensitiveReviewers`, exactly as managers
 *   act in the team topic; on a private copy (sent while the group failed
 *   its membership check) also in that reviewer's own private chat;
 * - a sensitive or global case otherwise: buttons and /case only in the
 *   acting reviewer's own private chat with the bot, by a user in
 *   `sensitiveReviewers` or `globalReviewers`.
 * A button counts only on the card message recorded for the copy: a press
 * on an older card message (one /case replaced but could not delete) is
 * refused without acting.
 *
 * Text actions (Implemented, Declined, Reply, Note) ask for the text by
 * forced reply, where the card is:
 * - a team card: the prompt is posted in the team topic, as a reply to the
 *   card, silent, with a text mention of the manager who pressed the button
 *   and a selective force reply, so only that manager gets the reply box.
 *   The answer counts only in the team chat, in the topic, as a reply to
 *   that prompt, from the same manager while still in `managers`. Text from
 *   anyone else replying to the prompt is deleted and ignored;
 * - a sensitive or global card: the prompt goes to the reviewer's private
 *   chat, nothing reaches the team chat, and the answer counts only there,
 *   from a reviewer still allowed to act on the case. A reviewer who never
 *   started the bot gets an alert on the button.
 * Status buttons answer with a toast.
 *
 * The chats stay clean: a prompt and the answer are deleted once the answer
 * is saved and the card shows it, and a short silent note in the same chat
 * (the topic thread for a team prompt) confirms it for CONFIRM_TTL_MS. An
 * expired prompt is deleted, and short hints delete themselves after
 * HINT_TTL_MS. A hint for a manager who answered in the topic goes to their
 * private chat, or, when that fails, to the topic as a self-deleting
 * message. If Telegram refuses the card edit, the prompt and the answer
 * stay until the hourly batch brings the card up to date.
 *
 * A bare /case asks for the reference the same way (in the topic for a
 * manager, in the private chat for a reviewer); the answer runs /case.
 *
 * Prompts survive a restart without storage: an answer to a bot message
 * that is not a prompt in memory has its prompt rebuilt from that message
 * (recoverPrompt), and is then authorized exactly as before. A repeated
 * public reply or note (same text, same reviewer, within two minutes) is
 * refused by the case service and answered with "Already saved.".
 */
export function reviewerFlow(deps: ReviewerDeps): ReviewerFlow {
  const { routing, cases, delivery, logger, api } = deps;
  const now = deps.now ?? Date.now;
  const schedule = deps.schedule ?? realSchedule;
  const composer = new Composer<BotContext>();

  // Forced-reply prompts awaiting text, keyed by "<chatId>:<messageId>".
  // Held in memory; after a restart a prompt is recovered from the message
  // the answer replies to (see recoverPrompt).
  const prompts = new Map<string, PendingPrompt>();
  // Prompts already answered (or refused), with their expiry, so a second
  // answer to the same prompt message is never recovered and saved again.
  const closed = new Map<string, number>();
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

  /** A silent message that deletes itself after `ttl`. Throws when Telegram refuses it. */
  async function selfDeleting(chatId: number, text: string, ttl: number, threadId?: number): Promise<void> {
    const sent = await api.sendMessage(chatId, text, {
      disable_notification: true,
      ...(threadId ? { message_thread_id: threadId } : {}),
    });
    schedule(() => void quietDelete(sent.chat.id, sent.message_id), ttl);
  }

  /** A short silent reply in the current chat that deletes itself after HINT_TTL_MS. */
  async function hint(ctx: BotContext, text: string): Promise<void> {
    await selfDeleting(ctx.chat!.id, text, HINT_TTL_MS, ctx.msg?.is_topic_message ? ctx.msg.message_thread_id : undefined);
  }

  /**
   * A hint for a manager who wrote in the team chat: sent to their private
   * chat, or, when that fails, as a 30-second hint in the topic.
   */
  async function managerHint(ctx: BotContext, text: string): Promise<void> {
    try {
      await selfDeleting(ctx.from!.id, text, HINT_TTL_MS);
    } catch (error) {
      logError(logger, error, 'manager_dm_failed');
      await hint(ctx, text);
    }
  }

  /** The prompt no longer accepts an answer. */
  function closePrompt(key: string, prompt: PendingPrompt): void {
    prompts.delete(key);
    closed.set(key, prompt.expiresAt);
  }

  /**
   * A prompt that is not in memory (the bot restarted since it was sent),
   * rebuilt from the bot message the answer replies to: the text must be
   * one of the bot's own prompt texts for this kind of chat, naming a case
   * reference; in the topic the presser is the user mentioned at its start.
   * It expires PROMPT_TTL_MS after the message date. Null when any of this
   * does not hold, or the prompt was already answered; the caller then
   * treats the reply as to an expired prompt. Authorization is checked
   * afterwards exactly as for a prompt in memory.
   */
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

  /**
   * A short silent note in the chat of the answer (the topic thread for a
   * team prompt) that deletes itself after CONFIRM_TTL_MS. A refusal is
   * logged; the answer is saved either way.
   */
  async function confirm(ctx: BotContext, text: string, group: WorkGroup | undefined): Promise<void> {
    try {
      await selfDeleting(ctx.chat!.id, text, CONFIRM_TTL_MS, group?.topicId);
    } catch (error) {
      logError(logger, error, 'answer_confirm_failed');
    }
  }

  /** Released to reviewers: not a case whose first delivery failed and awaits the retry. */
  function visible(record: CaseRecord | null): record is CaseRecord {
    return record !== null && !record.deliveryPending;
  }

  /** Someone who may act in the group (a manager, or a sensitive reviewer), in person, in its topic. */
  function isActorInTopic(ctx: BotContext, group: WorkGroup): boolean {
    const from = ctx.from;
    if (!from || ctx.chat?.id !== group.chatId || ctx.msg?.sender_chat) return false;
    return group.actors.includes(from.id) && ctx.msg?.message_thread_id === group.topicId;
  }

  /**
   * Whether the sender may act on the case's card from where this update
   * came: in a group, only a case of that group's route, from its topic;
   * in a private chat, only a confidential or global case, in the sender's
   * own chat.
   */
  async function isAuthorized(ctx: BotContext, record: CaseRecord): Promise<boolean> {
    const chat = ctx.chat;
    const from = ctx.from;
    if (!chat || !from) return false;
    if (!allowedActors(routing, record.routeKey).includes(from.id)) return false;
    const group = workGroupOf(routing, chat.id);
    if (group) return group.routeKey === record.routeKey && ctx.msg?.message_thread_id === group.topicId;
    return record.routeKey !== TEAM_ROUTE && chat.type === 'private' && chat.id === from.id && !(await leftGroup(from.id, record));
  }

  /** A sensitive reviewer who left the confidential group may not open or act on a confidential case privately. */
  async function leftGroup(userId: number, record: CaseRecord): Promise<boolean> {
    return record.routeKey === SENSITIVE_ROUTE && (await delivery.reviewersOutsideGroup()).has(userId);
  }

  /**
   * Whether the sender may answer a prompt about the case. A prompt in a
   * group topic is answered there by the user who pressed the button, while
   * still allowed to act, and only for a case of that group's route; any
   * other prompt in the reviewer's own private chat, while still allowed to
   * act.
   */
  async function mayAnswer(ctx: BotContext, record: CaseRecord, prompt: TextPrompt): Promise<boolean> {
    const chat = ctx.chat;
    const from = ctx.from;
    if (!chat || !from) return false;
    if (!allowedActors(routing, record.routeKey).includes(from.id)) return false;
    const group = workGroupOf(routing, chat.id);
    if (group) return group.routeKey === record.routeKey && isActorInTopic(ctx, group) && from.id === prompt.actorId;
    return record.routeKey !== TEAM_ROUTE && chat.type === 'private' && chat.id === from.id && !(await leftGroup(from.id, record));
  }

  /**
   * The chat of the card copy a reviewer acts on: the group the update came
   * from, or the reviewer's own private chat. Authorization allows nothing else.
   */
  function cardChatOf(ctx: BotContext): number {
    return ctx.chat!.id;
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
    // Every copy shows the new status; other reviewers' DM copies also get
    // a short notice, since an edit alone does not notify them.
    const cardChat = cardChatOf(ctx);
    const refresh = await delivery.refreshCards(record.id);
    await delivery.postEvent(record.id, result.event.id, { excludeChatId: cardChat });
    delivery.queuePush(result.record.id);
    return { ok: true, cardCurrent: !refresh.failedChatIds.includes(cardChat) };
  }

  /** Whether the pressed message is the card message recorded for the presser's copy. */
  async function isCurrentCard(ctx: BotContext, record: CaseRecord): Promise<boolean> {
    const pressed = ctx.callbackQuery?.message?.message_id;
    const cardChat = cardChatOf(ctx);
    const copy = (await cases.store.listCards(record.id)).find((c) => c.chatId === cardChat);
    return pressed !== undefined && copy?.messageId === pressed;
  }

  composer.callbackQuery(CALLBACK, async (ctx) => {
    const action = ctx.match[1] as ReviewerAction;
    const caseId = ctx.match[2]!;
    const record = await cases.findById(caseId);
    if (!visible(record) || !(await isAuthorized(ctx, record))) {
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

    const group = workGroupOf(routing, ctx.chat?.id);
    const inTopic = group !== undefined;
    if (group?.routeKey === SENSITIVE_ROUTE && !(await deps.guard?.allows())) {
      // Nothing is posted in the confidential group while it fails its
      // membership check: the case goes to the reviewers privately instead.
      await delivery.sendPrivately(caseId);
      await ctx.answerCallbackQuery({ text: reviewer.groupUnsafe, show_alert: true });
      return;
    }
    // In the topic the reference links to the card; in a private chat, to the bot.
    const target = group ? await delivery.groupTarget(record.id, group.chatId) : IN_PRIVATE;
    const promptText = PROMPT_TEXT[action](record.reference, target);
    let sent;
    try {
      sent = group
        ? // A group card: the prompt goes under the card in the topic. The
          // text mention and the selective force reply give the reply box to
          // the presser alone.
          await api.sendMessage(group.chatId, reviewer.topicPrompt(ctx.from.id, reviewerName(ctx.from), promptText), {
            message_thread_id: group.topicId,
            ...(ctx.msg ? { reply_parameters: { message_id: ctx.msg.message_id, allow_sending_without_reply: true } } : {}),
            reply_markup: { force_reply: true, selective: true },
            disable_notification: true,
          })
        : // A private card: the prompt goes to the presser's private chat, never to a group.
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

  // The last read-only team card view sent to each manager's private chat,
  // keyed by "<chatId>:<caseId>", so a repeated /case replaces it. Memory
  // only: after a restart an older view stays.
  const caseViews = new Map<string, number>();

  // /case UZ-XXXX in a private chat, answered there (the group topics are
  // handled in team.ts; other groups are left). A sensitive or global case
  // with a private copy for the reviewer is reposted in the reviewer's own
  // chat with its buttons, and the copy's previous card message is deleted.
  // A team case is shown to a manager, and a confidential case that lives
  // in the confidential group to a sensitive reviewer, read-only (no
  // buttons), with a link to the live card in the topic, or a note that it
  // is not posted yet; nothing is sent to the group and no copy is
  // recorded. Any other request from a reviewer gets the same answer, so it
  // reveals nothing about the case. Anyone who reviews nothing gets the
  // member flow.
  // A bare /case (picked from the command menu) asks for the reference
  // with a forced reply; the answer runs /case <answer> (see below).
  const reviewsAnything = (id: number) =>
    [...routing.managers, ...routing.sensitiveReviewers, ...routing.globalReviewers].includes(id);

  // /start case_<REF> (a case link in a message) from a reviewer: the same
  // as /case <REF> in the private chat. A reviewer path wins over a member
  // who is also the case's submitter; everyone else gets the member flow.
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

  /** /case <args> in a reviewer's private chat, answered there. */
  async function caseInPrivate(ctx: BotContext, args: string): Promise<void> {
    const from = ctx.from!.id;
    const chatId = ctx.chat!.id;
    const reference = normalizeReference(args);
    if (!reference) return void (await ctx.reply(reviewer.caseUsage, SILENT));
    const record = await cases.findByReference(reference);
    if (visible(record) && record.routeKey === TEAM_ROUTE && routing.managers.includes(from)) {
      if (await showGroupCard(ctx, record, team.caseLiveLink, team.caseNotLive())) return;
    } else if (visible(record) && (await isAuthorized(ctx, record))) {
      if (await delivery.repostCard(record.id, { chatId, threadId: null })) return;
      // No private copy of their own: a case in the confidential group is shown read-only.
      if (
        record.routeKey === SENSITIVE_ROUTE &&
        workGroupFor(routing, SENSITIVE_ROUTE) &&
        (await showGroupCard(ctx, record, (url) => team.caseLiveLink(url, team.confidentialGroup), team.caseNotLive(team.confidentialGroup)))
      ) {
        return;
      }
    }
    await ctx.reply(reviewer.caseNotHere, SILENT);
  }

  /**
   * A read-only view of a case whose card lives in a group topic, in the
   * private chat, with a link to the live card or a note that it is not
   * posted yet. A repeated view of the same case replaces the previous one.
   * False when the case has no such card.
   */
  async function showGroupCard(
    ctx: BotContext,
    record: CaseRecord,
    liveLink: (url: string) => string,
    notLive: string,
  ): Promise<boolean> {
    const chatId = ctx.chat!.id;
    const view = await delivery.groupCardView(record.id);
    if (!view) return false;
    const footer = view.live ? liveLink(topicMessageLink(view.live)) : notLive;
    const sent = await ctx.reply(`${view.text}\n\n${footer}`, { link_preview_options: { is_disabled: true }, disable_notification: true });
    const key = `${chatId}:${record.id}`;
    const previous = caseViews.get(key);
    caseViews.set(key, sent.message_id);
    if (previous !== undefined) await quietDelete(chatId, previous);
    return true;
  }

  /** A bare /case in a group topic: the reference prompt there, under a mention of the sender. */
  async function askCaseReference(ctx: BotContext): Promise<void> {
    const from = ctx.from!;
    const group = workGroupOf(routing, ctx.chat?.id);
    if (!group) return;
    let sent;
    try {
      sent = await api.sendMessage(group.chatId, reviewer.topicPrompt(from.id, reviewerName(from), reviewer.casePromptTopic), {
        message_thread_id: group.topicId,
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

  /**
   * The answer to a reference prompt, from the user it asked. A reference
   * closes the prompt, deletes the prompt and the answer, and runs /case
   * with it, so a confidential reference gets the same generic reply in the
   * topic as a typed one. Anything else gets the usage, and the prompt stays
   * answerable until it expires (the answer is deleted in the topic).
   */
  async function answerCasePrompt(ctx: BotContext, key: string, prompt: PendingPrompt, group: WorkGroup | undefined): Promise<void> {
    const msg = ctx.message!;
    const text = msg.text?.trim() ?? '';
    if (!normalizeReference(text)) {
      if (group) {
        await quietDelete(ctx.chat!.id, msg.message_id);
        await deps.topicCase(group, text);
      } else {
        await ctx.reply(reviewer.caseUsage, SILENT);
      }
      return;
    }
    closePrompt(key, prompt);
    await quietDelete(prompt.chatId, prompt.messageId);
    await quietDelete(ctx.chat!.id, msg.message_id);
    if (group) await deps.topicCase(group, text);
    else await caseInPrivate(ctx, text);
  }

  /**
   * Saves the answer to a prompt and brings the card and the chats up to
   * date. `group` is set for a prompt answered in a group topic: unusable
   * answers are deleted there, and short notes go to the sender's private
   * chat, never as a lasting message in the topic.
   */
  async function completeAnswer(
    ctx: BotContext,
    key: string,
    prompt: TextPrompt,
    record: CaseRecord,
    group: WorkGroup | undefined,
  ): Promise<void> {
    const topic = group !== undefined;
    const msg = ctx.message!;
    const say = (text: string) => (topic ? managerHint(ctx, text) : hint(ctx, text));
    const text = msg.text?.trim();
    if (!text || text.length > MAX_REVIEWER_TEXT) {
      if (topic) await quietDelete(ctx.chat!.id, msg.message_id);
      await say(text ? reviewer.textTooLong : reviewer.textRequired);
      return;
    }

    const cardChat = cardChatOf(ctx);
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
        // The same text was just saved: nothing is saved or sent again.
        closePrompt(key, prompt);
        await quietDelete(prompt.chatId, prompt.messageId);
        await quietDelete(ctx.chat!.id, msg.message_id);
        await confirm(ctx, reviewer.alreadySaved, group);
        return;
      }
      if (!result.ok) {
        failure = reviewer.caseMissing;
      } else {
        // The card records the reply or note; other reviewers get a notice.
        const refresh = await delivery.refreshCards(record.id);
        cardCurrent = !refresh.failedChatIds.includes(cardChat);
        await delivery.postEvent(record.id, result.event.id, { excludeChatId: cardChat });
        if (kind === 'PUBLIC_REPLY') delivery.queuePush(result.record.id);
      }
    }
    // The answer is saved (or refused), so the prompt no longer accepts one.
    closePrompt(key, prompt);
    if (failure) {
      await quietDelete(prompt.chatId, prompt.messageId);
      if (topic) await quietDelete(ctx.chat!.id, msg.message_id);
      await say(failure);
      return;
    }
    if (!cardCurrent) {
      // The card does not show the answer yet: the prompt and the answer stay
      // as the visible record until the batch updates the card.
      deferred.push({
        caseId: record.id,
        cardChatId: cardChat,
        chatId: ctx.chat!.id,
        messageIds: [prompt.messageId, msg.message_id],
      });
      await say(reviewer.cardBehind);
      return;
    }
    // The card is the record; the prompt and the answer are done with, and
    // a short note says the answer was saved.
    await quietDelete(prompt.chatId, prompt.messageId);
    await quietDelete(ctx.chat!.id, msg.message_id);
    const target = group ? await delivery.groupTarget(record.id, group.chatId) : IN_PRIVATE;
    await confirm(ctx, reviewer.answerSaved(prompt.action, record.reference, target), group);
  }

  // In a group (the team chat, or the confidential group): replies to the
  // bot's messages in its topic. The actors are the managers in the team
  // topic and the sensitive reviewers in the confidential group.
  // - A reply to a prompt is the answer, from the actor who pressed the
  //   button; from anyone else it is deleted and ignored, silently.
  // - A reply to a prompt sent before a restart counts the same way once the
  //   prompt is recovered from the replied-to message.
  // - A reply to a prompt that expired, was answered already, or cannot be
  //   recovered is deleted; the actor gets a short note in their private chat.
  // - An actor's text reply to a card gets a hint in their private chat;
  //   everyone else is ignored.
  composer.on('message', async (ctx, next) => {
    const group = workGroupOf(routing, ctx.chat.id);
    if (!group) return next();
    const replyTo = ctx.message.reply_to_message;
    if (!replyTo || replyTo.from?.id !== ctx.me.id) return;
    const inTopic = ctx.message.message_thread_id === group.topicId;
    const key = `${ctx.chat.id}:${replyTo.message_id}`;
    await purgePrompts();
    const prompt = prompts.get(key) ?? (inTopic ? await recoverPrompt(ctx, replyTo, 'topic') : null);
    if (prompt?.action === 'case') {
      // Only the actor it asked, in the topic, while still allowed to act there.
      if (!(isActorInTopic(ctx, group) && ctx.from.id === prompt.actorId)) {
        await quietDelete(ctx.chat.id, ctx.message.message_id);
        return;
      }
      await answerCasePrompt(ctx, key, prompt, group);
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
      if (!(await mayAnswer(ctx, record, prompt))) {
        await quietDelete(ctx.chat.id, ctx.message.message_id);
        return;
      }
      await completeAnswer(ctx, key, prompt, record, group);
      return;
    }
    const expiredCase = Boolean(replyTo.text && CASE_PROMPT_MATCHERS.topic.test(replyTo.text));
    if (expiredCase || replyTo.text?.toLowerCase().includes(PROMPT_MARKER)) {
      if (!inTopic) return;
      const actor = isActorInTopic(ctx, group);
      await quietDelete(ctx.chat.id, ctx.message.message_id);
      if (actor) await managerHint(ctx, expiredCase ? reviewer.casePromptExpired : reviewer.promptExpired);
      return;
    }
    if (!isActorInTopic(ctx, group)) return;
    const copy = await cases.store.findCardByMessage(ctx.chat.id, replyTo.message_id);
    if (copy) await managerHint(ctx, reviewer.useButtons);
  });

  // Answers to forced-reply prompts, in a reviewer's private chat.
  composer.chatType('private').on('message', async (ctx, next) => {
    const replyTo = ctx.message.reply_to_message;
    if (!replyTo || replyTo.from?.id !== ctx.me.id) return next();
    const key = `${ctx.chat.id}:${replyTo.message_id}`;
    await purgePrompts();
    const prompt = prompts.get(key) ?? (await recoverPrompt(ctx, replyTo, 'dm'));
    if (prompt?.action === 'case') {
      // Asked in this private chat; the answer counts while the sender still reviews anything.
      if (ctx.from.id !== prompt.actorId || !reviewsAnything(ctx.from.id)) return next();
      await answerCasePrompt(ctx, key, prompt, undefined);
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
      // A direct text reply to a private-chat card: a short hint for someone
      // who may act on it there, and no change either way.
      const copy = await cases.store.findCardByMessage(ctx.chat.id, replyTo.message_id);
      if (!copy) return next(); // Not a reviewer message, for example a member's reply.
      const record = await cases.findById(copy.caseId);
      if (visible(record) && (await isAuthorized(ctx, record))) await hint(ctx, reviewer.useButtons);
      return;
    }
    const record = await cases.findById(prompt.caseId);
    if (!visible(record)) {
      closePrompt(key, prompt);
      await quietDelete(prompt.chatId, prompt.messageId);
      await hint(ctx, reviewer.caseMissing);
      return;
    }
    if (!(await mayAnswer(ctx, record, prompt))) {
      await hint(ctx, reviewer.notAuthorized);
      return;
    }
    await completeAnswer(ctx, key, prompt, record, undefined);
  });

  return { composer, purgePrompts, askCaseReference };
}
