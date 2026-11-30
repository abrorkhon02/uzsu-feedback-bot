import { Composer } from 'grammy';
import { findDepartment, isStaff, TEAM_ROUTE, workGroupOf } from '../config';
import { berlinDate, daysBetween } from '../domain/dates';
import { normalizeReference } from '../domain/keys';
import { logError } from '../logger';
import { deleteQuietly, sendSelfDeleting } from '../services/chatMessages';
import type { TeamDeps, TopicCase, TopicCaseDeps } from './team.types';
import type { WorkGroup } from '../config.types';
import type { BotContext } from './context.types';
import { caseKindLabel } from '../copy/common';
import { groupCommandNames, managerCommands, switchCommandNames, teamCommandAliases } from '../copy/commands';
import { reviewer } from '../copy/reviewer';
import { team } from '../copy/team';

const TEAM_REPLY_TTL_MS = 30 * 1000;
const CASES_TTL_MS = 2 * 60 * 1000;
const CASES_MAX_LINES = 30;
const GROUP_CONFIRM_TTL_MS = 15 * 1000;
const GROUP_HELP_TTL_MS = 30 * 1000;
const BOARD_POINTER_TTL_MS = 30 * 1000;

async function postInTopic(deps: TopicCaseDeps, group: WorkGroup, text: string, ttl: number): Promise<void> {
  const { logger, api, schedule } = deps;
  try {
    await sendSelfDeleting(api, schedule, group.chatId, text, ttl, group.topicId);
  } catch (error) {
    logError(logger, error, 'team_message_failed');
  }
}

/**
 * Any reference other than a released case of the group's route gets the same reply as an unknown one,
 * so it reveals nothing.
 */
export function topicCaseLookup(deps: TopicCaseDeps): TopicCase {
  const { store, delivery, logger } = deps;
  const inTopic = (group: WorkGroup, text: string) => postInTopic(deps, group, text, GROUP_CONFIRM_TTL_MS);

  return async (group: WorkGroup, args: string) => {
    const reference = normalizeReference(args);
    if (!reference) return inTopic(group, reviewer.caseUsage);
    const record = await store.findCaseByReference(reference);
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

const MANAGER_COMMANDS = managerCommands.map((c) => c.command).filter((c) => c !== 'case');

export function teamComposer(deps: TeamDeps): Composer<BotContext> {
  const { routing, store, delivery, settings, boards, logger, api, now, schedule } = deps;
  const composer = new Composer<BotContext>();

  // Added to a group it belongs in: one silent hello there (in the topic of a work group), the only
  // message a standby group ever gets. Other handlers still see the update.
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

  // The bot acts only in the team chat and the confidential group: it leaves every other group or
  // channel at once, except the standbyChats, which it ignores.
  composer.use(async (ctx, next) => {
    const chat = ctx.chat;
    if (!chat || chat.type === 'private' || workGroupOf(routing, chat.id)) return next();
    if (routing.standbyChats?.includes(chat.id)) return;
    const status = ctx.myChatMember?.new_chat_member.status;
    if (status === 'left' || status === 'kicked') return;
    // A channel gets no farewell: it would reach every subscriber.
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

  async function answer(ctx: BotContext, text: string, ttl = TEAM_REPLY_TTL_MS): Promise<void> {
    try {
      await sendSelfDeleting(api, schedule, ctx.from!.id, text, ttl);
    } catch (error) {
      logError(logger, error, 'manager_dm_failed');
    }
  }

  const inTopic = (group: WorkGroup, text: string, ttl: number) => postInTopic(deps, group, text, ttl);

  /** One who may act in the group (a manager, or a sensitive reviewer), in person, not as an anonymous admin. */
  function isActor(ctx: BotContext, group: WorkGroup): boolean {
    return Boolean(ctx.from && !ctx.msg?.sender_chat && group.actors.includes(ctx.from.id));
  }

  /** A short silent reply to the board message, so tapping its quote jumps to the board. */
  async function pointToBoard(group: WorkGroup): Promise<void> {
    const stored = await settings.board(group.chatId);
    if (!stored || stored.chatId !== group.chatId) return;
    try {
      const sent = await api.sendMessage(group.chatId, team.boardPointer, {
        message_thread_id: group.topicId,
        reply_parameters: { message_id: stored.messageId, allow_sending_without_reply: true },
        disable_notification: true,
      });
      schedule(() => void deleteQuietly(api, sent.chat.id, sent.message_id), BOARD_POINTER_TTL_MS);
    } catch (error) {
      logError(logger, error, 'team_message_failed');
    }
  }

  function commandName(ctx: BotContext): string {
    const typed = (ctx.msg?.text ?? '').slice(1).split(/[\s@]/)[0]!.toLowerCase();
    return teamCommandAliases[typed] ?? typed;
  }

  async function openCases() {
    return store.listOpenCases(TEAM_ROUTE);
  }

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
          const open = (await store.listOpenCases(group.routeKey)).length;
          return say(team.settings(await settings.isPaused(chatId), await settings.isQuiet(chatId), open));
        }
        const here = { paused: await settings.isPaused(chatId), quiet: await settings.isQuiet(chatId) };
        const manager = ctx.from !== undefined && routing.managers.includes(ctx.from.id);
        return say(team.chatSettings(here, manager ? await teamState() : undefined));
      }
    }
  }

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
    if (switchCommandNames.includes(name) && isStaff(routing, from)) {
      await runSwitch(name, ctx.chat.id, ctx, (text) => answer(ctx, text));
      return;
    }
    if (!routing.managers.includes(from)) return next();
    await handlers[name]?.(ctx);
  });

  // In each group only its topic counts; nothing of one group is ever shown in the other.
  const inGroups = composer.filter((ctx) => workGroupOf(routing, ctx.chat?.id) !== undefined);
  inGroups.command([...commandNames, 'case'], async (ctx) => {
    const group = workGroupOf(routing, ctx.chat.id)!;
    const msg = ctx.msg;
    if (msg.is_topic_message !== true || msg.message_thread_id !== group.topicId) return;
    const name = commandName(ctx);

    if (!groupCommandNames.includes(name)) return;
    await deleteQuietly(api, ctx.chat.id, msg.message_id);
    if (name === 'case') {
      if (!isActor(ctx, group)) return;
      if (ctx.match.trim() === '') return deps.askCaseReference(ctx);
      await deps.topicCase(group, ctx.match);
      return;
    }
    if (switchCommandNames.includes(name)) {
      if (!isActor(ctx, group)) return;
      await runSwitch(name, group.chatId, ctx, (text) => inTopic(group, text, GROUP_CONFIRM_TTL_MS));
      return;
    }
    if (name === 'help') {
      const help = group.routeKey === TEAM_ROUTE ? team.groupHelp() : team.groupHelp('reviewers', 'a card');
      await inTopic(group, help, GROUP_HELP_TTL_MS);
      return;
    }
    const board = boards.find((b) => b.routeKey === group.routeKey);
    if (!board) return;
    const outcome = await board.update({ force: true });
    if (outcome === 'held') return;
    // An unpinnable board is shown as the list itself, without a pointer.
    if (!(await board.pin())) return inTopic(group, await board.text(), CASES_TTL_MS);
    if (outcome !== 'failed') await pointToBoard(group);
  });

  return composer;
}
