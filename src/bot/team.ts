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

const TEAM_REPLY_TTL_MS = 30 * 1000;
const CASES_TTL_MS = 2 * 60 * 1000;
const CASES_MAX_LINES = 30;
const GROUP_CONFIRM_TTL_MS = 15 * 1000;
const GROUP_HELP_TTL_MS = 30 * 1000;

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
  topicCase: (args: string) => Promise<void>;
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

/** Any reference other than a released team case gets the same reply as an unknown one, so it reveals nothing. */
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

const MANAGER_COMMANDS = managerCommands.map((c) => c.command).filter((c) => c !== 'case');

export function teamComposer(deps: TeamDeps): Composer<BotContext> {
  const { routing, cases, delivery, settings, board, logger, api } = deps;
  const now = deps.now ?? Date.now;
  const schedule = deps.schedule ?? realSchedule;
  const composer = new Composer<BotContext>();

  // The bot acts only in the configured team chat: it leaves every other group or channel at once,
  // except the standbyChats, which it ignores.
  composer.use(async (ctx, next) => {
    const chat = ctx.chat;
    if (!chat || chat.type === 'private' || chat.id === routing.team.chatId) return next();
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

  async function answer(ctx: BotContext, text: string, ttl = TEAM_REPLY_TTL_MS): Promise<void> {
    try {
      await selfDeleting(ctx.from!.id, text, ttl);
    } catch (error) {
      logError(logger, error, 'manager_dm_failed');
    }
  }

  async function inTopic(text: string, ttl: number): Promise<void> {
    try {
      await selfDeleting(routing.team.chatId, text, ttl, routing.team.topicId);
    } catch (error) {
      logError(logger, error, 'team_message_failed');
    }
  }

  /** In person, not as an anonymous admin. */
  function isManager(ctx: BotContext): boolean {
    return Boolean(ctx.from && !ctx.msg?.sender_chat && routing.managers.includes(ctx.from.id));
  }

  function commandName(ctx: BotContext): string {
    const typed = (ctx.msg?.text ?? '').slice(1).split(/[\s@]/)[0]!.toLowerCase();
    return teamCommandAliases[typed] ?? typed;
  }

  async function openCases() {
    return cases.store.listOpenCases(TEAM_ROUTE);
  }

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
      await runSwitch(name, ctx.chat.id, ctx, (text) => answer(ctx, text));
      return;
    }
    if (!routing.managers.includes(from)) return next();
    await handlers[name]?.(ctx);
  });

  const inTeam = composer.filter((ctx) => ctx.chat?.id === routing.team.chatId);
  inTeam.command([...commandNames, 'case'], async (ctx) => {
    const msg = ctx.msg;
    if (msg.is_topic_message !== true || msg.message_thread_id !== routing.team.topicId) return;
    const name = commandName(ctx);

    if (!groupCommandNames.includes(name)) return;
    await quietDelete(ctx.chat.id, msg.message_id);
    if (name === 'case') {
      if (!isManager(ctx)) return;
      if (ctx.match.trim() === '') return deps.askCaseReference(ctx);
      await deps.topicCase(ctx.match);
      return;
    }
    if (switchCommandNames.includes(name)) {
      if (!isManager(ctx)) return;
      await runSwitch(name, routing.team.chatId, ctx, (text) => inTopic(text, GROUP_CONFIRM_TTL_MS));
      return;
    }
    if (name === 'help') {
      await inTopic(team.groupHelp(), GROUP_HELP_TTL_MS);
      return;
    }
    const outcome = await board.update({ force: true });
    if (outcome === 'held') return;
    if (!(await board.pin())) await inTopic(await board.text(), CASES_TTL_MS);
  });

  return composer;
}
