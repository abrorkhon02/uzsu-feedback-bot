import { Composer, type Api } from 'grammy';
import { findDepartment, TEAM_ROUTE, type RoutingConfig } from '../config';
import { caseKindLabel, groupCommandNames, managerCommands, team, teamCommandAliases } from '../copy';
import { berlinDate, daysBetween } from '../domain/dates';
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
/** /shutup and /speak confirmations in the topic delete themselves after this long. */
export const GROUP_CONFIRM_TTL_MS = 15 * 1000;
/** /help in the topic deletes itself after this long. */
export const GROUP_HELP_TTL_MS = 30 * 1000;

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
}

/** Manager commands handled here; /case lives in the reviewer flow. */
const MANAGER_COMMANDS = managerCommands.map((c) => c.command).filter((c) => c !== 'case');

/**
 * Commands in the team topic and in managers' private chats, and keeping
 * the bot out of every other group.
 *
 * In the team topic (anywhere else in the team chat, commands are ignored):
 * - /whatsup, from anyone: the command is deleted and the pinned open-cases
 *   board is refreshed and pinned again; nothing new is posted. When the
 *   board cannot be pinned, the list is posted once and deletes itself
 *   after 2 minutes.
 * - /shutup and /speak, from managers only: group-wide silent mode, confirmed
 *   by a short message that deletes itself after 15 seconds.
 * - /help: the commands usable there, deleted after 30 seconds.
 * - /takeanap, /wakeup, /vibecheck and /case belong in the private chat: the
 *   command is deleted and a manager is pointed to the private chat.
 *
 * In a manager's private chat every manager command works, and the answers
 * stay there, silent and self-deleting. Anyone else gets the member flow's
 * usual answer.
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
  composer.use(async (ctx, next) => {
    const chat = ctx.chat;
    if (!chat || chat.type === 'private' || chat.id === routing.team.chatId) return next();
    const status = ctx.myChatMember?.new_chat_member.status;
    if (status === 'left' || status === 'kicked') return; // Already out.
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

  // Private chat: keyed by the menu names; the hidden aliases map onto them.
  const handlers: Record<string, (ctx: BotContext) => Promise<void>> = {
    takeanap: async (ctx) => {
      if (await settings.isPaused()) return answer(ctx, team.alreadyPaused);
      await settings.setPaused(true);
      await answer(ctx, team.paused);
    },
    wakeup: async (ctx) => {
      if (!(await settings.isPaused())) return answer(ctx, team.notPaused);
      await settings.setPaused(false);
      const posted = await delivery.postHeld();
      await answer(ctx, team.resumed(posted.cards, posted.notices));
    },
    shutup: async (ctx) => {
      await settings.setQuiet(true);
      await answer(ctx, team.quiet);
    },
    speak: async (ctx) => {
      await settings.setQuiet(false);
      await answer(ctx, team.loud);
    },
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
    vibecheck: async (ctx) => {
      await answer(ctx, team.settings(await settings.isPaused(), await settings.isQuiet(), (await openCases()).length));
    },
    help: async (ctx) => {
      await answer(ctx, team.help());
    },
  };
  const commandNames = [...MANAGER_COMMANDS, ...Object.keys(teamCommandAliases)];

  composer.chatType('private').command(commandNames, async (ctx, next) => {
    // Not a manager: the member flow answers as it does for any other text.
    if (!routing.managers.includes(ctx.from.id)) return next();
    await handlers[commandName(ctx)]?.(ctx);
  });

  // The team chat: only the topic counts.
  const inTeam = composer.filter((ctx) => ctx.chat?.id === routing.team.chatId);
  inTeam.command([...commandNames, 'case'], async (ctx) => {
    const msg = ctx.msg;
    if (msg.is_topic_message !== true || msg.message_thread_id !== routing.team.topicId) return;
    const name = commandName(ctx);

    if (!groupCommandNames.includes(name)) {
      // /takeanap, /wakeup, /vibecheck and /case belong in the private chat.
      await quietDelete(ctx.chat.id, msg.message_id);
      if (isManager(ctx)) await answer(ctx, team.usePrivateChat);
      return;
    }
    if (name === 'shutup' || name === 'speak') {
      if (!isManager(ctx)) return; // Silence for everyone else.
      await quietDelete(ctx.chat.id, msg.message_id);
      await settings.setQuiet(name === 'shutup');
      await inTopic(name === 'shutup' ? team.quiet : team.loud, GROUP_CONFIRM_TTL_MS);
      return;
    }
    await quietDelete(ctx.chat.id, msg.message_id);
    if (name === 'help') {
      await inTopic(team.groupHelp(), GROUP_HELP_TTL_MS);
      return;
    }
    // /whatsup, from anyone in the topic: refresh and pin the board again.
    // While napping the board waits for /wakeup, like the cards.
    const outcome = await board.update({ force: true });
    if (outcome === 'held') return;
    if (!(await board.pin())) await inTopic(await board.text(), CASES_TTL_MS);
  });

  return composer;
}
