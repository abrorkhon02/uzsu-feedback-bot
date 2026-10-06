import { Composer, type Api } from 'grammy';
import { findDepartment, TEAM_ROUTE, type RoutingConfig } from '../config';
import { caseKindLabel, reviewer, team, teamCommandAliases } from '../copy';
import { berlinDate, daysBetween } from '../domain/dates';
import { logError, type Logger } from '../logger';
import type { CaseService } from '../services/caseService';
import type { Delivery } from '../services/delivery';
import type { Settings } from '../services/settings';
import type { BotContext } from './context';
import { realSchedule, START_NOTE_TTL_MS, type Schedule } from './reviewer';

/** Confirmations, /settings and /help delete themselves from the manager's private chat after this long. */
export const TEAM_REPLY_TTL_MS = 30 * 1000;
/** The /cases list deletes itself from the manager's private chat after this long. */
export const CASES_TTL_MS = 2 * 60 * 1000;
/** At most this many lines in /cases. */
export const CASES_MAX_LINES = 30;

export interface TeamDeps {
  routing: RoutingConfig;
  cases: CaseService;
  delivery: Delivery;
  settings: Settings;
  logger: Logger;
  api: Api;
  now?: () => number;
  schedule?: Schedule;
}

/**
 * Managing the bot from the team topic, and keeping the bot out of every
 * other group.
 *
 * - Manager commands (/takeanap, /wakeup, /shutup, /speak, /whatsup,
 *   /vibecheck, /help, and the hidden aliases in teamCommandAliases)
 *   work only in the team topic and only for ids in `managers`.
 *   Anyone else, or anywhere else, is ignored without an answer. The
 *   command message is deleted (when the bot may), and the answer goes to
 *   the manager's private chat, silent and self-deleting, so nothing said
 *   to one manager is shown to the whole team chat. When that private chat
 *   is not open, /whatsup, /vibecheck and /help leave a 15-second note in the
 *   topic asking the manager to start the bot; the state commands post
 *   nothing in the group.
 * - On any update from a group or channel other than the team chat (being
 *   added, a command, a button press on an old card), the bot leaves it at
 *   once without posting or handling it, and logs only that it did.
 */
export function teamComposer(deps: TeamDeps): Composer<BotContext> {
  const { routing, cases, delivery, settings, logger, api } = deps;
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

  /**
   * A silent answer in the manager's private chat that deletes itself after
   * `ttl`. When the bot cannot write there, a note in the topic (only when
   * `noteInGroup`) asks the manager to start the bot.
   */
  async function answer(ctx: BotContext, text: string, options: { ttl?: number; noteInGroup: boolean }): Promise<void> {
    try {
      await selfDeleting(ctx.from!.id, text, options.ttl ?? TEAM_REPLY_TTL_MS);
    } catch (error) {
      logError(logger, error, 'manager_dm_failed');
      if (options.noteInGroup) {
        await selfDeleting(routing.team.chatId, reviewer.startBotNote(ctx.me.username), START_NOTE_TTL_MS, routing.team.topicId);
      }
    }
  }
  const confirm = (ctx: BotContext, text: string) => answer(ctx, text, { noteInGroup: false });
  const reply = (ctx: BotContext, text: string, ttl?: number) =>
    answer(ctx, text, { noteInGroup: true, ...(ttl ? { ttl } : {}) });

  /** A manager, in person, in the team topic. */
  function isManagerInTopic(ctx: BotContext): boolean {
    const msg = ctx.msg;
    if (!msg || !ctx.from || msg.sender_chat) return false;
    if (!routing.managers.includes(ctx.from.id)) return false;
    return msg.is_topic_message === true && msg.message_thread_id === routing.team.topicId;
  }

  async function openCases() {
    return cases.store.listOpenCases(TEAM_ROUTE);
  }

  const inTeam = composer.filter((ctx) => ctx.chat?.id === routing.team.chatId);

  // Keyed by the menu names; the plain aliases map onto them.
  const handlers: Record<string, (ctx: BotContext) => Promise<void>> = {
    takeanap: async (ctx) => {
      if (await settings.isPaused()) return confirm(ctx, team.alreadyPaused);
      await settings.setPaused(true);
      await confirm(ctx, team.paused);
    },
    wakeup: async (ctx) => {
      if (!(await settings.isPaused())) return confirm(ctx, team.notPaused);
      await settings.setPaused(false);
      const posted = await delivery.postHeld();
      await confirm(ctx, team.resumed(posted.cards, posted.notices));
    },
    shutup: async (ctx) => {
      await settings.setQuiet(true);
      await confirm(ctx, team.quiet);
    },
    speak: async (ctx) => {
      await settings.setQuiet(false);
      await confirm(ctx, team.loud);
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
      await reply(ctx, text, CASES_TTL_MS);
    },
    vibecheck: async (ctx) => {
      await reply(ctx, team.settings(await settings.isPaused(), await settings.isQuiet(), (await openCases()).length));
    },
    help: async (ctx) => {
      await reply(ctx, team.help());
    },
  };

  inTeam.command([...Object.keys(handlers), ...Object.keys(teamCommandAliases)], async (ctx) => {
    if (!isManagerInTopic(ctx)) return; // Silence for everyone else.
    const typed = (ctx.msg.text ?? '').slice(1).split(/[\s@]/)[0]!.toLowerCase();
    await quietDelete(ctx.chat.id, ctx.msg.message_id);
    await handlers[teamCommandAliases[typed] ?? typed]?.(ctx);
  });

  return composer;
}
