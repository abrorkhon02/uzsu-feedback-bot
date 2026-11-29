import { Composer, type Api } from 'grammy';
import { findDepartment, isSwitchUser, TEAM_ROUTE, workGroupOf, type RoutingConfig, type WorkGroup } from '../config';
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
  /** The open-cases board of each group topic (the team topic, the confidential group). */
  boards: Board[];
  logger: Logger;
  api: Api;
  now?: () => number;
  schedule?: Schedule;
  /** /case <args> in a group topic, from someone who may act there (topicCaseLookup). */
  topicCase: TopicCase;
  /** A bare /case in a group topic: asks for the reference (the reviewer flow's prompt). */
  askCaseReference: (ctx: BotContext) => Promise<void>;
}

/** /case <args> in the topic of `group`. */
export type TopicCase = (group: WorkGroup, args: string) => Promise<void>;

export interface TopicCaseDeps {
  routing: RoutingConfig;
  cases: CaseService;
  delivery: Delivery;
  logger: Logger;
  api: Api;
  schedule?: Schedule;
}

/**
 * /case in a group topic, from someone who may act there (a manager in the
 * team topic, a sensitive reviewer in the confidential group): reposts a
 * released case of that group's route there. Every other reference gets
 * the same short reply as an unknown one, and nothing about it is looked
 * up beyond its route; text that is no reference gets the usage. Both
 * replies delete themselves. Shared by the typed command and the answer to
 * the reference prompt.
 */
export function topicCaseLookup(deps: TopicCaseDeps): TopicCase {
  const { cases, delivery, logger, api } = deps;
  const schedule = deps.schedule ?? realSchedule;

  async function inTopic(group: WorkGroup, text: string): Promise<void> {
    try {
      const sent = await api.sendMessage(group.chatId, text, {
        disable_notification: true,
        message_thread_id: group.topicId,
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

  return async (group: WorkGroup, args: string) => {
    const reference = normalizeReference(args);
    if (!reference) return inTopic(group, reviewer.caseUsage);
    const record = await cases.findByReference(reference);
    if (record && !record.deliveryPending && record.routeKey === group.routeKey) {
      const place = { chatId: group.chatId, threadId: group.topicId };
      try {
        if (await delivery.repostCard(record.id, place)) return;
      } catch (error) {
        logError(logger, error, 'case_repost_failed');
      }
    }
    await inTopic(group, reviewer.caseNotHere);
  };
}

/** Manager commands handled here; /case lives in the reviewer flow. */
const MANAGER_COMMANDS = managerCommands.map((c) => c.command).filter((c) => c !== 'case');

/**
 * Commands in the group topics (the team topic, and the confidential
 * group's topic when configured) and in managers' private chats, and
 * keeping the bot out of every other group.
 *
 * The confidential group works like the team topic, for confidential cases
 * and with `sensitiveReviewers` in place of `managers`; nothing of one
 * group is ever shown in the other.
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
  const { routing, cases, delivery, settings, boards, logger, api } = deps;
  const now = deps.now ?? Date.now;
  const schedule = deps.schedule ?? realSchedule;
  const composer = new Composer<BotContext>();

  // The bot was just added to a group it belongs in: one silent hello there,
  // in the topic for a work group, and the only message a standby group ever
  // gets. Other handlers still see the update.
  composer.use(async (ctx, next) => {
    const update = ctx.myChatMember;
    const chat = ctx.chat;
    const joined =
      update &&
      chat &&
      chat.type !== 'private' &&
      chat.type !== 'channel' &&
      (update.old_chat_member.status === 'left' || update.old_chat_member.status === 'kicked') &&
      (update.new_chat_member.status === 'member' || update.new_chat_member.status === 'administrator');
    if (joined) {
      const group = workGroupOf(routing, chat.id);
      const standby = routing.standbyChats?.includes(chat.id) ?? false;
      if (group || standby) {
        const text = group
          ? group.routeKey === TEAM_ROUTE
            ? team.welcomeTeam
            : team.welcomeSensitive
          : team.welcomeStandby(ctx.me.username);
        try {
          await api.sendMessage(chat.id, text, {
            ...(group ? { message_thread_id: group.topicId } : {}),
            disable_notification: true,
          });
        } catch (error) {
          logError(logger, error, 'welcome_failed');
        }
      }
    }
    return next();
  });

  // Any update from a group or channel other than the configured team chat
  // and confidential group (an old team chat, or one the bot was added to
  // by mistake): the bot leaves it at once, answers nothing there, and
  // handles no command from it. A chat in `standbyChats` is ignored the
  // same way, but the bot stays in it.
  composer.use(async (ctx, next) => {
    const chat = ctx.chat;
    if (!chat || chat.type === 'private' || workGroupOf(routing, chat.id)) return next();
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

  /** A message in a group's topic that deletes itself after `ttl`. */
  async function inTopic(group: WorkGroup, text: string, ttl: number): Promise<void> {
    try {
      await selfDeleting(group.chatId, text, ttl, group.topicId);
    } catch (error) {
      logError(logger, error, 'team_message_failed');
    }
  }

  /** Someone who may act in the group (a manager, or a sensitive reviewer), in person (not as an anonymous admin). */
  function isActor(ctx: BotContext, group: WorkGroup): boolean {
    return Boolean(ctx.from && !ctx.msg?.sender_chat && group.actors.includes(ctx.from.id));
  }

  /** The board of a group topic. */
  function boardOf(group: WorkGroup): Board | undefined {
    return boards.find((b) => b.routeKey === group.routeKey);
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
   * The switches, acting on `chatId` (a group, or the private chat they
   * were sent in). `say` delivers the answer where it belongs.
   */
  async function runSwitch(name: string, chatId: number, ctx: BotContext, say: (text: string) => Promise<void>): Promise<void> {
    const group = workGroupOf(routing, chatId);
    const isTeam = group?.routeKey === TEAM_ROUTE;
    switch (name) {
      case 'takeanap':
        if (await settings.isPaused(chatId)) return say(team.alreadyPaused);
        await settings.setPaused(chatId, true);
        return say(isTeam ? team.paused : group ? team.pausedConfidential : team.pausedHere);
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
        if (group) {
          // The confidential group: its own switches and its route's open cases.
          const open = (await cases.store.listOpenCases(group.routeKey)).length;
          return say(team.settings(await settings.isPaused(chatId), await settings.isQuiet(chatId), open));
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

  // The group topics: in each group only its topic counts.
  const inGroups = composer.filter((ctx) => workGroupOf(routing, ctx.chat?.id) !== undefined);
  inGroups.command([...commandNames, 'case'], async (ctx) => {
    const group = workGroupOf(routing, ctx.chat.id)!;
    const msg = ctx.msg;
    if (msg.is_topic_message !== true || msg.message_thread_id !== group.topicId) return;
    const name = commandName(ctx);

    if (!groupCommandNames.includes(name)) return;
    await quietDelete(ctx.chat.id, msg.message_id);
    if (name === 'case') {
      if (!isActor(ctx, group)) return; // Deleted without a word for everyone else.
      // Picked from the command menu, /case arrives without a reference:
      // the sender is asked for it, and the answer runs /case <answer>.
      if (ctx.match.trim() === '') return deps.askCaseReference(ctx);
      await deps.topicCase(group, ctx.match);
      return;
    }
    if (switchCommandNames.includes(name)) {
      if (!isActor(ctx, group)) return; // Deleted without a word for everyone else.
      await runSwitch(name, group.chatId, ctx, (text) => inTopic(group, text, GROUP_CONFIRM_TTL_MS));
      return;
    }
    if (name === 'help') {
      const help = group.routeKey === TEAM_ROUTE ? team.groupHelp() : team.groupHelp('reviewers', 'a card');
      await inTopic(group, help, GROUP_HELP_TTL_MS);
      return;
    }
    // /whatsup, from anyone in the topic: refresh and pin the board again.
    // While the group naps the board waits for /wakeup, like the cards.
    const board = boardOf(group);
    if (!board) return;
    const outcome = await board.update({ force: true });
    if (outcome === 'held') return;
    if (!(await board.pin())) {
      // The board cannot be pinned: the list itself, and no pointer.
      await inTopic(group, await board.text(), CASES_TTL_MS);
      return;
    }
    if (outcome !== 'failed') await pointToBoard(group);
  });

  /**
   * A short silent reply to the board message, so tapping its quote jumps to
   * the board; it deletes itself like the other topic answers.
   */
  async function pointToBoard(group: WorkGroup): Promise<void> {
    const stored = await settings.board(group.chatId);
    if (!stored || stored.chatId !== group.chatId) return;
    try {
      const sent = await api.sendMessage(group.chatId, team.boardPointer, {
        message_thread_id: group.topicId,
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
