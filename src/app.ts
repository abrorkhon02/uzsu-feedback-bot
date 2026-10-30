import { Bot, type BotConfig, type Transformer } from 'grammy';
import type { UserFromGetMe } from 'grammy/types';
import { isSwitchUser, SENSITIVE_ROUTE, TEAM_ROUTE, workGroupOf, type RoutingConfig } from './config';
import { DAILY_CASE_LIMIT, toast } from './copy';
import { systemClock, type Clock } from './domain/dates';
import { DailyRateLimiter } from './domain/rateLimiter';
import { logError, type Logger } from './logger';
import { memberComposer } from './bot/member';
import { realSchedule, reviewerFlow, type Schedule } from './bot/reviewer';
import { syncProfile, type ProfileSyncResult } from './bot/profile';
import { teamComposer, topicCaseLookup } from './bot/team';
import { Settings } from './services/settings';
import { Board } from './services/board';
import { SensitiveGroupBlockedError, SensitiveGroupGuard } from './services/sensitiveGuard';
import { scrubSession, SESSION_TTL_MS, type BotContext, type SessionData } from './bot/context';
import { PurgingMemoryStorage } from './bot/sessionStorage';
import { realSleep, setBotUsername, type Sleep } from './text';
import { MAX_RETRY_ATTEMPTS, MAX_RETRY_DELAY_SECONDS, rateLimitRetry } from './bot/rateLimitRetry';
import { CaseService, type CaseServiceOptions } from './services/caseService';
import { Delivery, PUSH_DELAY_MS } from './services/delivery';
import { runRetention } from './services/retention';
import type { CaseStore } from './store/types';

export interface AppOptions {
  token: string;
  routing: RoutingConfig;
  store: CaseStore;
  logger: Logger;
  clock?: Clock;
  rateLimiter?: DailyRateLimiter;
  /** Set in tests so the bot never calls getMe. */
  botInfo?: UserFromGetMe;
  caseOptions?: CaseServiceOptions;
  /** Delay function for retries (and 429 waits); tests pass one that does not wait. */
  sleep?: Sleep;
  /** Runs a job later (hint deletion); tests capture the jobs instead. */
  schedule?: Schedule;
  /** Runs a push debounce timer; tests capture these jobs separately. Defaults to `schedule`. */
  pushSchedule?: Schedule;
  /** How long a case waits without a new update before its pushes go out; PUSH_DELAY_MS by default. */
  pushDelayMs?: number;
  /**
   * Innermost API transformer, installed before the HTML parse mode so it
   * sees the final payload. Tests pass the offline Telegram stub here.
   */
  transport?: Transformer;
}

export interface App {
  bot: Bot<BotContext>;
  cases: CaseService;
  delivery: Delivery;
  rateLimiter: DailyRateLimiter;
  sessions: PurgingMemoryStorage<SessionData>;
  runBatch: () => ReturnType<Delivery['runBatch']>;
  /** Sends the pushes that are due (run at startup; the batch does the same). */
  dispatchDuePushes: () => ReturnType<Delivery['dispatchDuePushes']>;
  /** Logs the number of failing reviewer DMs (counts only). */
  reportPendingDms: () => Promise<void>;
  runRetention: () => Promise<number>;
  /** Drops expired sessions and expired /status contexts, and deletes expired reviewer prompts. */
  purgeSessions: () => Promise<number>;
  /** Sets the command menus and profile texts where they differ. */
  syncProfile: () => Promise<ProfileSyncResult>;
  settings: Settings;
  /** The pinned open-cases board in the team topic. */
  board: Board;
  /** The pinned open-cases board in the confidential group's topic (idle without routing.sensitive). */
  sensitiveBoard: Board;
  /** The confidential group's membership check. */
  guard: SensitiveGroupGuard;
}

/** Methods whose text is sent in HTML parse mode. */
const HTML_METHODS = new Set(['sendMessage', 'editMessageText']);

/**
 * Every message and edit is sent in HTML parse mode. copy.ts escapes all
 * member and reviewer text, so input is never read as markup.
 */
export const htmlParseMode: Transformer = (prev, method, payload, signal) => {
  if (HTML_METHODS.has(method) && payload) {
    // Case references are t.me links; a preview card under every message
    // would bury the text, so previews are off unless a call chose.
    const options = {
      ...('parse_mode' in payload ? {} : { parse_mode: 'HTML' }),
      ...('link_preview_options' in payload ? {} : { link_preview_options: { is_disabled: true } }),
    };
    return prev(method, { ...payload, ...options } as typeof payload, signal);
  }
  return prev(method, payload, signal);
};

/** The chats whose switches can be set: the team chat, the confidential group and every reviewer's private chat. */
function mayBeQuiet(routing: RoutingConfig, chatId: number): boolean {
  return workGroupOf(routing, chatId) !== undefined || isSwitchUser(routing, chatId);
}

/** Methods that put something into a chat. Reading and deleting are not among them. */
const POSTING_METHODS = new Set([
  'sendMessage',
  'editMessageText',
  'editMessageReplyMarkup',
  'pinChatMessage',
  'copyMessage',
  'copyMessages',
  'forwardMessage',
  'forwardMessages',
  'sendPhoto',
  'sendDocument',
]);

/**
 * The last line of the confidential group's membership guard: any call that
 * would post or edit in the confidential group while it fails its check is
 * refused before it reaches Telegram. Delivery checks the guard itself and
 * sends the case privately instead; this keeps every other path from
 * reaching the group.
 */
function guardTransformer(routing: RoutingConfig, guard: SensitiveGroupGuard): Transformer {
  return async (prev, method, payload, signal) => {
    const chatId = payload ? (payload as { chat_id?: unknown }).chat_id : undefined;
    if (
      routing.sensitive &&
      chatId === routing.sensitive.chatId &&
      POSTING_METHODS.has(method) &&
      !(await guard.allows())
    ) {
      throw new SensitiveGroupBlockedError('the confidential group failed its membership check');
    }
    return prev(method, payload, signal);
  };
}

export function createApp(options: AppOptions): App {
  const clock = options.clock ?? systemClock;
  const config: BotConfig<BotContext> = options.botInfo ? { botInfo: options.botInfo } : {};
  const bot = new Bot<BotContext>(options.token, config);
  // Case references link to the bot (https://t.me/<username>?start=case_<REF>);
  // the username is the bot's own, known once botInfo is set (bot.init()).
  setBotUsername(() => (bot.isInited() ? bot.botInfo.username : undefined));
  const cases = new CaseService(options.store, { clock, ...options.caseOptions });
  const settings = new Settings(options.store, options.routing.team.chatId);
  if (options.transport) bot.api.config.use(options.transport);
  // Flood control (429): wait as Telegram asks and repeat the call, so
  // messages keep their order instead of one being skipped.
  bot.api.config.use(
    rateLimitRetry({
      maxRetryAttempts: MAX_RETRY_ATTEMPTS,
      maxDelaySeconds: MAX_RETRY_DELAY_SECONDS,
      sleep: options.sleep ?? realSleep,
    }),
  );
  bot.api.config.use(htmlParseMode);
  // Notifications: every message to a reviewer destination is silent except
  // the card that delivers a new case, which the call site marks with
  // `disable_notification: false`. In the team chat and the confidential
  // group a call that does not choose is silent. In a private chat the call
  // site decides, because a reviewer may also be a member, and member
  // messages notify. /shutup is kept per chat: an announcing card to a quiet
  // chat (the team chat, or a reviewer's private chat) is silenced here.
  bot.api.config.use(async (prev, method, payload, signal) => {
    const chatId = payload ? (payload as { chat_id?: unknown }).chat_id : undefined;
    if (method === 'sendMessage' && payload && typeof chatId === 'number') {
      const chosen = (payload as { disable_notification?: unknown }).disable_notification;
      if (chosen === undefined && workGroupOf(options.routing, chatId) !== undefined) {
        return prev(method, { ...payload, disable_notification: true } as typeof payload, signal);
      }
      if (
        (chosen === undefined || chosen === false) &&
        mayBeQuiet(options.routing, chatId) &&
        (await settings.isQuiet(chatId))
      ) {
        return prev(method, { ...payload, disable_notification: true } as typeof payload, signal);
      }
    }
    return prev(method, payload, signal);
  });
  const guard = new SensitiveGroupGuard(bot.api, options.routing, options.logger, clock);
  bot.api.config.use(guardTransformer(options.routing, guard));
  const board = new Board(bot.api, TEAM_ROUTE, options.routing, options.store, settings, options.logger, clock);
  const sensitiveBoard = new Board(bot.api, SENSITIVE_ROUTE, options.routing, options.store, settings, options.logger, clock, () =>
    guard.allows(),
  );
  const delivery = new Delivery(
    bot.api,
    options.routing,
    cases,
    options.logger,
    clock,
    settings,
    [board, sensitiveBoard],
    {
      delayMs: options.pushDelayMs ?? PUSH_DELAY_MS,
      schedule: options.pushSchedule ?? options.schedule ?? realSchedule,
    },
    guard,
  );
  const rateLimiter = options.rateLimiter ?? new DailyRateLimiter(DAILY_CASE_LIMIT, clock);
  const now = () => clock().getTime();
  const sessions = new PurgingMemoryStorage<SessionData>(SESSION_TTL_MS, now, scrubSession);

  // Errors are logged by name and code only; the update is never logged.
  bot.catch((error) => logError(options.logger, error.error, 'update_failed'));

  // /case in the team topic, shared by the typed command and the answer to its reference prompt.
  const topicCase = topicCaseLookup({
    routing: options.routing,
    cases,
    delivery,
    logger: options.logger,
    api: bot.api,
    schedule: options.schedule ?? realSchedule,
  });
  // Reviewer handlers run after the team commands: a reviewer's answer to a forced-reply prompt
  // in a private chat must not reach the member flow.
  const reviewers = reviewerFlow({
    routing: options.routing,
    cases,
    delivery,
    logger: options.logger,
    api: bot.api,
    now,
    schedule: options.schedule ?? realSchedule,
    topicCase,
    guard,
  });
  // Manager commands in the team topic, and leaving unknown groups.
  bot.use(
    teamComposer({
      routing: options.routing,
      cases,
      delivery,
      settings,
      boards: [board, sensitiveBoard],
      logger: options.logger,
      api: bot.api,
      now,
      schedule: options.schedule ?? realSchedule,
      topicCase,
      askCaseReference: reviewers.askCaseReference,
    }),
  );
  bot.use(reviewers.composer);
  bot.use(
    memberComposer({
      routing: options.routing,
      cases,
      delivery,
      rateLimiter,
      logger: options.logger,
      sessions,
      now,
      sleep: options.sleep ?? realSleep,
    }),
  );
  // Any other button press, for example an old card button in a wrong chat.
  bot.on('callback_query', async (ctx) => {
    await ctx.answerCallbackQuery({ text: toast.staleStep });
  });

  return {
    bot,
    cases,
    delivery,
    rateLimiter,
    sessions,
    runBatch: () => delivery.runBatch(),
    dispatchDuePushes: () => delivery.dispatchDuePushes(),
    reportPendingDms: () => delivery.reportPendingDms(),
    runRetention: () => runRetention(options.store, options.logger, clock, (record) => delivery.deleteCards(record)),
    purgeSessions: async () => sessions.purge() + (await reviewers.purgePrompts()),
    syncProfile: () => syncProfile(bot.api, options.logger, options.routing),
    settings,
    board,
    sensitiveBoard,
    guard,
  };
}
