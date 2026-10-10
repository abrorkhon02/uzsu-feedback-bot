import { Bot, type BotConfig, type Transformer } from 'grammy';
import type { UserFromGetMe } from 'grammy/types';
import { isSwitchUser, type RoutingConfig } from './config';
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
  botInfo?: UserFromGetMe;
  caseOptions?: CaseServiceOptions;
  sleep?: Sleep;
  schedule?: Schedule;
  pushSchedule?: Schedule;
  /** Installed before the HTML parse mode so it sees the final payload. */
  transport?: Transformer;
}

export interface App {
  bot: Bot<BotContext>;
  cases: CaseService;
  delivery: Delivery;
  sessions: PurgingMemoryStorage<SessionData>;
  runBatch: () => ReturnType<Delivery['runBatch']>;
  dispatchDuePushes: () => ReturnType<Delivery['dispatchDuePushes']>;
  reportPendingDms: () => Promise<void>;
  runRetention: () => Promise<number>;
  purgeSessions: () => Promise<number>;
  syncProfile: () => Promise<ProfileSyncResult>;
  settings: Settings;
  board: Board;
}

const HTML_METHODS = new Set(['sendMessage', 'editMessageText']);

/**
 * Every message and edit is sent in HTML parse mode. copy.ts escapes all
 * member and reviewer text, so input is never read as markup.
 */
const htmlParseMode: Transformer = (prev, method, payload, signal) => {
  if (HTML_METHODS.has(method) && payload) {
    // Every case reference is a t.me link: a preview card under each message would bury the text.
    const options = {
      ...('parse_mode' in payload ? {} : { parse_mode: 'HTML' }),
      ...('link_preview_options' in payload ? {} : { link_preview_options: { is_disabled: true } }),
    };
    return prev(method, { ...payload, ...options } as typeof payload, signal);
  }
  return prev(method, payload, signal);
};

function mayBeQuiet(routing: RoutingConfig, chatId: number): boolean {
  return chatId === routing.team.chatId || isSwitchUser(routing, chatId);
}

export function createApp(options: AppOptions): App {
  const clock = options.clock ?? systemClock;
  const config: BotConfig<BotContext> = options.botInfo ? { botInfo: options.botInfo } : {};
  const bot = new Bot<BotContext>(options.token, config);
  setBotUsername(() => (bot.isInited() ? bot.botInfo.username : undefined));
  const cases = new CaseService(options.store, { clock, ...options.caseOptions });
  const settings = new Settings(options.store, options.routing.team.chatId);
  if (options.transport) bot.api.config.use(options.transport);
  bot.api.config.use(
    rateLimitRetry({
      maxRetryAttempts: MAX_RETRY_ATTEMPTS,
      maxDelaySeconds: MAX_RETRY_DELAY_SECONDS,
      sleep: options.sleep ?? realSleep,
    }),
  );
  bot.api.config.use(htmlParseMode);
  bot.api.config.use(async (prev, method, payload, signal) => {
    const chatId = payload ? (payload as { chat_id?: unknown }).chat_id : undefined;
    if (
      method === 'sendMessage' &&
      payload &&
      typeof chatId === 'number' &&
      !('disable_notification' in payload) &&
      mayBeQuiet(options.routing, chatId) &&
      (await settings.isQuiet(chatId))
    ) {
      return prev(method, { ...payload, disable_notification: true } as typeof payload, signal);
    }
    return prev(method, payload, signal);
  });
  const board = new Board(bot.api, options.routing, options.store, settings, options.logger, clock);
  const delivery = new Delivery(bot.api, options.routing, cases, options.logger, clock, settings, board, {
    delayMs: PUSH_DELAY_MS,
    schedule: options.pushSchedule ?? options.schedule ?? realSchedule,
  });
  const rateLimiter = new DailyRateLimiter(DAILY_CASE_LIMIT, clock);
  const now = () => clock().getTime();
  const sessions = new PurgingMemoryStorage<SessionData>(SESSION_TTL_MS, now, scrubSession);

  // Errors are logged by name and code only; the update is never logged.
  bot.catch((error) => logError(options.logger, error.error, 'update_failed'));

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
  });
  bot.use(
    teamComposer({
      routing: options.routing,
      cases,
      delivery,
      settings,
      board,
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
  bot.on('callback_query', async (ctx) => {
    await ctx.answerCallbackQuery({ text: toast.staleStep });
  });

  return {
    bot,
    cases,
    delivery,
    sessions,
    runBatch: () => delivery.runBatch(),
    dispatchDuePushes: () => delivery.dispatchDuePushes(),
    reportPendingDms: () => delivery.reportPendingDms(),
    runRetention: () => runRetention(options.store, options.logger, clock, (record) => delivery.deleteCards(record)),
    purgeSessions: async () => sessions.purge() + (await reviewers.purgePrompts()),
    syncProfile: () => syncProfile(bot.api, options.logger, options.routing),
    settings,
    board,
  };
}
