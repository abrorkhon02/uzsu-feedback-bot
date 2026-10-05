import { Bot, type BotConfig } from 'grammy';
import type { UserFromGetMe } from 'grammy/types';
import type { RoutingConfig } from './config';
import { DAILY_CASE_LIMIT, member } from './copy';
import { systemClock, type Clock } from './domain/dates';
import { DailyRateLimiter } from './domain/rateLimiter';
import { logError, type Logger } from './logger';
import { memberComposer } from './bot/member';
import { reviewerComposer } from './bot/reviewer';
import { scrubSession, SESSION_TTL_MS, type BotContext, type SessionData } from './bot/context';
import { PurgingMemoryStorage } from './bot/sessionStorage';
import { realSleep, type Sleep } from './text';
import { CaseService, type CaseServiceOptions } from './services/caseService';
import { Delivery } from './services/delivery';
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
  /** Delay function for retries; tests pass one that does not wait. */
  sleep?: Sleep;
}

export interface App {
  bot: Bot<BotContext>;
  cases: CaseService;
  delivery: Delivery;
  rateLimiter: DailyRateLimiter;
  sessions: PurgingMemoryStorage<SessionData>;
  runBatch: () => ReturnType<Delivery['runBatch']>;
  /** Logs the number of failing reviewer DMs (counts only). */
  reportPendingDms: () => Promise<void>;
  runRetention: () => Promise<number>;
  /** Drops expired sessions and expired /status contexts. */
  purgeSessions: () => number;
}

export function createApp(options: AppOptions): App {
  const clock = options.clock ?? systemClock;
  const config: BotConfig<BotContext> = options.botInfo ? { botInfo: options.botInfo } : {};
  const bot = new Bot<BotContext>(options.token, config);
  const cases = new CaseService(options.store, { clock, ...options.caseOptions });
  const delivery = new Delivery(bot.api, options.routing, cases, options.logger);
  const rateLimiter = options.rateLimiter ?? new DailyRateLimiter(DAILY_CASE_LIMIT, clock);
  const now = () => clock().getTime();
  const sessions = new PurgingMemoryStorage<SessionData>(SESSION_TTL_MS, now, scrubSession);

  // Errors are logged by name and code only; the update is never logged.
  bot.catch((error) => logError(options.logger, error.error, 'update_failed'));

  // Reviewer handlers run first: a reviewer's answer to a forced-reply prompt
  // in a private chat must not reach the member flow.
  bot.use(
    reviewerComposer({
      routing: options.routing,
      cases,
      delivery,
      logger: options.logger,
      now,
    }),
  );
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
    await ctx.answerCallbackQuery({ text: member.expiredButton });
  });

  return {
    bot,
    cases,
    delivery,
    rateLimiter,
    sessions,
    runBatch: () => delivery.runBatch(),
    reportPendingDms: () => delivery.reportPendingDms(),
    runRetention: () => runRetention(options.store, options.logger, clock, (record) => delivery.deleteCards(record)),
    purgeSessions: () => sessions.purge(),
  };
}
