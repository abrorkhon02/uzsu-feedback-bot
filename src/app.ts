import { Bot, type BotConfig } from 'grammy';
import type { UserFromGetMe } from 'grammy/types';
import type { RoutingConfig } from './config';
import { DAILY_CASE_LIMIT, member } from './copy';
import { systemClock, type Clock } from './domain/dates';
import { DailyRateLimiter } from './domain/rateLimiter';
import { logError, type Logger } from './logger';
import { memberComposer } from './bot/member';
import { reviewerComposer } from './bot/reviewer';
import type { BotContext } from './bot/context';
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
}

export interface App {
  bot: Bot<BotContext>;
  cases: CaseService;
  delivery: Delivery;
  rateLimiter: DailyRateLimiter;
  runBatch: () => ReturnType<Delivery['runBatch']>;
  runRetention: () => Promise<number>;
}

export function createApp(options: AppOptions): App {
  const clock = options.clock ?? systemClock;
  const config: BotConfig<BotContext> = options.botInfo ? { botInfo: options.botInfo } : {};
  const bot = new Bot<BotContext>(options.token, config);
  const cases = new CaseService(options.store, { clock, ...options.caseOptions });
  const delivery = new Delivery(bot.api, options.routing, cases, options.logger);
  const rateLimiter = options.rateLimiter ?? new DailyRateLimiter(DAILY_CASE_LIMIT, clock);

  // Errors are logged by name and code only; the update is never logged.
  bot.catch((error) => logError(options.logger, error.error, 'update_failed'));

  bot.use(
    memberComposer({
      routing: options.routing,
      cases,
      delivery,
      rateLimiter,
      logger: options.logger,
    }),
  );
  bot.use(
    reviewerComposer({
      routing: options.routing,
      cases,
      delivery,
      logger: options.logger,
      now: () => clock().getTime(),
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
    runBatch: () => delivery.runBatch(),
    runRetention: () => runRetention(options.store, options.logger, clock),
  };
}
