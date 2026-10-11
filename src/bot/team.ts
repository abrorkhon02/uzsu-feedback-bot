import { Composer, type Api } from 'grammy';
import { findDepartment, isSwitchUser, TEAM_ROUTE, type RoutingConfig } from '../config';
import { caseKindLabel, groupCommandNames, managerCommands, reviewer, switchCommandNames, team, teamCommandAliases } from '../copy';
import { berlinDate, daysBetween } from '../domain/dates';
import { normalizeReference } from '../domain/keys';
import { logError, type Logger } from '../logger';
import type { Board } from '../services/board';
import type { CaseService } from '../services/caseService';
import type { Delivery } from '../services/delivery';
import type { Settings } from '../services/settings';
import type { BotContext } from './context';
import { realSchedule, type Schedule } from './reviewer';

/** Answers in a manager's private chat delete themselves after this long. */
export const TEAM_REPLY_TTL_MS = 30 * 1000;
/** The /whatsup list deletes itself after this long (private chat, or the topic when the board cannot be pinned). */
export const CASES_TTL_MS = 2 * 60 * 1000;
/** At most this many lines in the private-chat /whatsup list. */
export const CASES_MAX_LINES = 30;
/**
 * Switch confirmations in the topic (/takeanap, /wakeup, /shutup, /speak,
 * /vibecheck), and the /case refusal there, delete themselves after this long.
 */
export const GROUP_CONFIRM_TTL_MS = 15 * 1000;
/** /help in the topic deletes itself after this long. */
export const GROUP_HELP_TTL_MS = 30 * 1000;
/** The pointer to the board after /whatsup in the topic deletes itself after this long. */
export const BOARD_POINTER_TTL_MS = 30 * 1000;

export interface TeamDeps {
  routing: RoutingConfig;
  cases: CaseService;
  delivery: Delivery;
  settings: Settings;
  board: Board;
  logger: Logger;
  api: Api;
  now?: () => number;
  schedule?: Schedule;
  /** /case <args> in the topic, from a manager (topicCaseLookup). */
  topicCase: (args: string) => Promise<void>;
  /** A bare /case in the topic: asks the manager for the reference (the reviewer flow's prompt). */
  askCaseReference: (ctx: BotContext) => Promise<void>;
}

export interface TopicCaseDeps {
  routing: RoutingConfig;
  cases: CaseService;
  delivery: Delivery;
  logger: Logger;
  api: Api;
  schedule?: Schedule;
}

/**
 * /case in the topic, from a manager: reposts a released team case's card
 * there. Every other reference gets the same short reply as an unknown
 * one, and nothing about it is looked up beyond its route; text that is no
 * reference gets the usage. Both replies delete themselves. Shared by the
 * typed command and the answer to the reference prompt.
 */
export function topicCaseLookup(deps: TopicCaseDeps): (args: string) => Promise<void> {
  const { routing, cases, delivery, logger, api } = deps;
  const schedule = deps.schedule ?? realSchedule;

  async function inTopic(text: string): Promise<void> {
    try {
      const sent = await api.sendMessage(routing.team.chatId, text, {
        disable_notification: true,
        message_thread_id: routing.team.topicId,
      });
      schedule(() => {
        api.deleteMessage(sent.chat.id, sent.message_id).catch(() => {
          // Without delete rights the message stays.
        });
      }, GROUP_CONFIRM_TTL_MS);
    } catch (error) {
      logError(logger, error, 'team_message_failed');
    }
  }

  return async (args: string) => {
    const reference = normalizeReference(args);
    if (!reference) return inTopic(reviewer.caseUsage);
    const record = await cases.findByReference(reference);
    if (record && !record.deliveryPending && record.routeKey === TEAM_ROUTE) {
      const place = { chatId: routing.team.chatId, threadId: routing.team.topicId };
      try {
        if (await delivery.repostCard(record.id, place)) return;
      } catch (error) {
        logError(logger, error, 'case_repost_failed');
      }
    }
    await inTopic(reviewer.caseNotHere);
  };
}

/** Manager commands handled here; /case lives in the reviewer flow. */
const MANAGER_COMMANDS = managerCommands.map((c) => c.command).filter((c) => c !== 'case');

/**
 * Commands in the team topic and in managers' private chats, and keeping
 * the bot out of every other group.
 *
 * The switches (/takeanap, /wakeup, /shutup, /speak, /vibecheck) act on the
 * chat they are sent in: the team chat when sent in the team topic, or the
 * private chat they are sent in.
 *
 * In the team topic (anywhere else in the team chat, commands are ignored):
 * - /whatsup, from anyone: the command is deleted and the pinned open-cases
 *   board is refreshed and pinned again; nothing new is posted. When the
 *   board cannot be pinned, the list is posted once and deletes itself
 *   after 2 minutes.
 * - the switches, from managers only: the command is deleted and the
 *   answer is a short message that deletes itself after 15 seconds. From
 *   anyone else the command is deleted without a word.
 * - /help: the commands usable there, deleted after 30 seconds.
 * - /case UZ-XXXX, from managers only: the command is deleted and a team
 *   case's card is posted again in the topic as a lasting message, with
 *   its buttons and the details added before; the previous card message is
 *   deleted, so the topic keeps one card per case. Nothing else is said.
 *   For any other reference (confidential, global, unknown, not released)
 *   a manager gets the same 15-second "no case" reply as for an unknown
 *   one, so it reveals nothing. From anyone else the command is deleted
 *   without a word. A bare /case (picked from the command menu) asks the
 *   manager for the reference with a forced-reply prompt in the topic; the
 *   answer runs /case <answer> (see the reviewer flow).
 *
 * In a manager's private chat every manager command works; a sensitive or
 * global reviewer's private chat takes the switches. The answers stay
 * there, silent and self-deleting. Anyone else gets the member flow's usual
 * answer.
 *
 * On any update from a group or channel other than the team chat (being
 * added, a command, a button press on an old card), the bot leaves it at
 * once without posting or handling it, and logs only that it did.
 */
export function teamComposer(deps: TeamDeps): Composer<BotContext> {
  const { routing, cases, delivery, settings, board, logger, api } = deps;
  const now = deps.now ?? Date.now;
  const schedule = deps.schedule ?? realSchedule;
  const composer = new Composer<BotContext>();

  // Any update from a group or channel other than the configured team chat
  // (an old team chat, or one the bot was added to by mistake): the bot
  // leaves it at once, answers nothing there, and handles no command from it.
  // A chat in `standbyChats` is ignored the same way, but the bot stays in it.
  composer.use(async (ctx, next) => {
    const chat = ctx.chat;
    if (!chat || chat.type === 'private' || chat.id === routing.team.chatId) return next();
    if (routing.standbyChats?.includes(chat.id)) return;
    const status = ctx.myChatMember?.new_chat_member.status;
    if (status === 'left' || status === 'kicked') return; // Already out.
    // Just added to a group: say why it leaves. Channels get no message, it
    // would reach every subscriber; other updates leave without a word.
    if ((status === 'member' || status === 'administrator') && chat.type !== 'channel') {
      try {
        await api.sendMessage(chat.id, team.notAuthorizedGroup, { disable_notification: true });
      } catch (error) {
        logError(logger, error, 'farewell_failed');
      }
    }
    try {
      await api.leaveChat(chat.id);
      logger.info({ event: 'left_unknown_chat' }, 'left unknown chat');
    } catch (error) {
      logError(logger, error, 'leave_unknown_chat_failed');
    }
  });

  async function quietDelete(chatId: number, messageId: number): Promise<void> {
    try {
      await api.deleteMessage(chatId, messageId);
    } catch {
      // Without delete rights the message stays.
    }
  }

  async function selfDeleting(chatId: number, text: string, ttl: number, threadId?: number): Promise<void> {
    const sent = await api.sendMessage(chatId, text, {
      disable_notification: true,
      ...(threadId ? { message_thread_id: threadId } : {}),
    });
    schedule(() => void quietDelete(sent.chat.id, sent.message_id), ttl);
  }

  /** A silent answer in the manager's private chat that deletes itself after `ttl`. */
  async function answer(ctx: BotContext, text: string, ttl = TEAM_REPLY_TTL_MS): Promise<void> {
    try {
      await selfDeleting(ctx.from!.id, text, ttl);
    } catch (error) {
      logError(logger, error, 'manager_dm_failed');
    }
  }

  /** A message in the topic that deletes itself after `ttl`. */
  async function inTopic(text: string, ttl: number): Promise<void> {
    try {
      await selfDeleting(routing.team.chatId, text, ttl, routing.team.topicId);
    } catch (error) {
      logError(logger, error, 'team_message_failed');
    }
  }

  /** A manager, in person (not as an anonymous admin). */
  function isManager(ctx: BotContext): boolean {
    return Boolean(ctx.from && !ctx.msg?.sender_chat && routing.managers.includes(ctx.from.id));
  }

  /** The command name as typed, mapped from a hidden alias to its menu name. */
  function commandName(ctx: BotContext): string {
    const typed = (ctx.msg?.text ?? '').slice(1).split(/[\s@]/)[0]!.toLowerCase();
    return teamCommandAliases[typed] ?? typed;
  }


  async function openCases() {
    return cases.store.listOpenCases(TEAM_ROUTE);
  }

  /**
   * The switches, acting on `chatId` (the team chat, or the private chat
   * they were sent in). `say` delivers the answer where it belongs.
   */
  async function runSwitch(name: string, chatId: number, ctx: BotContext, say: (text: string) => Promise<void>): Promise<void> {
    const isTeam = chatId === routing.team.chatId;
    switch (name) {
      case 'takeanap':
        if (await settings.isPaused(chatId)) return say(team.alreadyPaused);
        await settings.setPaused(chatId, true);
        return say(isTeam ? team.paused : team.pausedHere);
      case 'wakeup': {
        if (!(await settings.isPaused(chatId))) return say(team.notPaused);
        await settings.setPaused(chatId, false);
        const posted = await delivery.postHeld(chatId);
        return say(team.resumed(posted.cards, posted.notices));
      }
      case 'shutup':
        await settings.setQuiet(chatId, true);
        return say(isTeam ? team.quiet : team.quietHere);
      case 'speak':
        await settings.setQuiet(chatId, false);
        return say(team.loud);
      case 'vibecheck': {
        const teamChat = routing.team.chatId;
        const teamState = async () => ({
          paused: await settings.isPaused(teamChat),
          quiet: await settings.isQuiet(teamChat),
          open: (await openCases()).length,
        });
        if (isTeam) {
          const state = await teamState();
          return say(team.settings(state.paused, state.quiet, state.open));
        }
        const here = { paused: await settings.isPaused(chatId), quiet: await settings.isQuiet(chatId) };
        const manager = ctx.from !== undefined && routing.managers.includes(ctx.from.id);
        return say(team.chatSettings(here, manager ? await teamState() : undefined));
      }
    }
  }

  // Private chat, managers only: keyed by the menu names; the hidden aliases
  // map onto them. The switches are handled by runSwitch.
  const handlers: Record<string, (ctx: BotContext) => Promise<void>> = {
    whatsup: async (ctx) => {
      const open = await openCases();
      const today = berlinDate(new Date(now()));
      const lines = open.slice(0, CASES_MAX_LINES).map((record) => {
        const dept = record.department ? findDepartment(routing, record.department) : undefined;
        return team.caseLine(
          record.reference,
          caseKindLabel(record.type, record.sentiment),
          dept?.label ?? record.department ?? '',
          record.status,
          team.age(daysBetween(record.submittedOn, today)),
        );
      });
      if (open.length > CASES_MAX_LINES) lines.push(team.more(open.length - CASES_MAX_LINES));
      const text = open.length === 0 ? team.noCases : [team.casesTitle(open.length), ...lines].join('\n');
      await answer(ctx, text, CASES_TTL_MS);
    },
    help: async (ctx) => {
      await answer(ctx, team.help());
    },
  };
  const commandNames = [...MANAGER_COMMANDS, ...Object.keys(teamCommandAliases)];

  composer.chatType('private').command(commandNames, async (ctx, next) => {
    const name = commandName(ctx);
    const from = ctx.from.id;
    if (switchCommandNames.includes(name) && isSwitchUser(routing, from)) {
      // A private chat's id is its user's id.
      await runSwitch(name, ctx.chat.id, ctx, (text) => answer(ctx, text));
      return;
    }
    // Not a manager: the member flow answers as it does for any other text.
    if (!routing.managers.includes(from)) return next();
    await handlers[name]?.(ctx);
  });

  // The team chat: only the topic counts.
  const inTeam = composer.filter((ctx) => ctx.chat?.id === routing.team.chatId);
  inTeam.command([...commandNames, 'case'], async (ctx) => {
    const msg = ctx.msg;
    if (msg.is_topic_message !== true || msg.message_thread_id !== routing.team.topicId) return;
    const name = commandName(ctx);

    if (!groupCommandNames.includes(name)) return;
    await quietDelete(ctx.chat.id, msg.message_id);
    if (name === 'case') {
      if (!isManager(ctx)) return; // Deleted without a word for everyone else.
      // Picked from the command menu, /case arrives without a reference:
      // the manager is asked for it, and the answer runs /case <answer>.
      if (ctx.match.trim() === '') return deps.askCaseReference(ctx);
      await deps.topicCase(ctx.match);
      return;
    }
    if (switchCommandNames.includes(name)) {
      if (!isManager(ctx)) return; // Deleted without a word for everyone else.
      await runSwitch(name, routing.team.chatId, ctx, (text) => inTopic(text, GROUP_CONFIRM_TTL_MS));
      return;
    }
    if (name === 'help') {
      await inTopic(team.groupHelp(), GROUP_HELP_TTL_MS);
      return;
    }
    // /whatsup, from anyone in the topic: refresh and pin the board again.
    // While the team chat naps the board waits for /wakeup, like the cards.
    const outcome = await board.update({ force: true });
    if (outcome === 'held') return;
    if (!(await board.pin())) {
      // The board cannot be pinned: the list itself, and no pointer.
      await inTopic(await board.text(), CASES_TTL_MS);
      return;
    }
    if (outcome !== 'failed') await pointToBoard();
  });

  /**
   * A short silent reply to the board message, so tapping its quote jumps to
   * the board; it deletes itself like the other topic answers.
   */
  async function pointToBoard(): Promise<void> {
    const stored = await settings.board();
    if (!stored || stored.chatId !== routing.team.chatId) return;
    try {
      const sent = await api.sendMessage(routing.team.chatId, team.boardPointer, {
        message_thread_id: routing.team.topicId,
        reply_parameters: { message_id: stored.messageId, allow_sending_without_reply: true },
        disable_notification: true,
      });
      schedule(() => void quietDelete(sent.chat.id, sent.message_id), BOARD_POINTER_TTL_MS);
    } catch (error) {
      logError(logger, error, 'team_message_failed');
    }
  }

  return composer;
}
