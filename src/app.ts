import { Bot, type BotConfig, type Transformer } from 'grammy';
import { isStaff, SENSITIVE_ROUTE, TEAM_ROUTE, workGroupOf } from './config';
import { systemClock } from './domain/dates';
import { DailyRateLimiter } from './domain/rateLimiter';
import { logError } from './logger';
import { memberComposer } from './bot/member';
import { reviewerFlow } from './bot/reviewer';
import { syncProfile } from './bot/profile';
import { retireOldMessages, signpostComposer } from './bot/signpost';
import { teamComposer, topicCaseLookup } from './bot/team';
import { Settings } from './services/settings';
import { Board } from './services/board';
import { SensitiveGroupBlockedError, SensitiveGroupGuard } from './services/sensitiveGuard';
import { scrubSession, SESSION_TTL_MS } from './bot/context';
import { PurgingMemoryStorage } from './bot/sessionStorage';
import { realSleep, setBotUsername } from './text';
import { MAX_RETRY_ATTEMPTS, MAX_RETRY_DELAY_SECONDS, rateLimitRetry } from './bot/rateLimitRetry';
import { CaseService } from './services/caseService';
import { Delivery } from './services/delivery';
import { PUSH_DELAY_MS, SubmitterPushes } from './services/pushes';
import { runRetention } from './services/retention';
import type { AppOptions, App } from './app.types';
import type { BotContext, SessionData } from './bot/context.types';
import type { RoutingConfig } from './config.types';
import { realSchedule } from './scheduler';
import { DailyCap } from './domain/dailyCap';
import {
  DAILY_CASE_LIMIT,
  GLOBAL_DAILY_ADDITION_LIMIT,
  GLOBAL_DAILY_CASE_LIMIT,
  SENSITIVE_DAILY_CASE_LIMIT,
} from './domain/limits';
import { toast } from './copy/member';

const HTML_METHODS = new Set(['sendMessage', 'editMessageText']);

/**
 * Every message and edit is sent in HTML parse mode. The copy modules
 * (src/copy/*) escape all member and reviewer text, so input is never read
 * as markup.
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
  return workGroupOf(routing, chatId) !== undefined || isStaff(routing, chatId);
}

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
  // Every message to a reviewer destination is silent except the card that
  // delivers a new case, which the call site marks with
  // `disable_notification: false`. In the team chat and the confidential
  // group a call that does not choose is silent. In a private chat the call
  // site decides, because a reviewer may also be a member, and member
  // messages notify. /shutup is kept per chat: an announcing card to a quiet
  // chat (a work group, or a reviewer's private chat) is silenced here.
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
  // After a handover nothing the bot writes carries a case, and the other bot in the confidential group fails the check.
  if (!options.handoverBot) bot.api.config.use(guardTransformer(options.routing, guard));
  const board = new Board(bot.api, TEAM_ROUTE, options.routing, options.store, settings, options.logger, clock);
  const sensitiveBoard = new Board(bot.api, SENSITIVE_ROUTE, options.routing, options.store, settings, options.logger, clock, () =>
    guard.allows(),
  );
  const schedule = options.schedule ?? realSchedule;
  const pushes = new SubmitterPushes(bot.api, options.store, options.logger, clock, {
    delayMs: PUSH_DELAY_MS,
    schedule: options.pushSchedule ?? schedule,
  });
  const delivery = new Delivery(
    bot.api,
    options.routing,
    options.store,
    options.logger,
    clock,
    settings,
    [board, sensitiveBoard],
    pushes,
    guard,
  );
  const rateLimiter = new DailyRateLimiter(DAILY_CASE_LIMIT, clock);
  // The log line carries the cap name and the Berlin day only.
  const capReached = (cap: string) => (day: string) => options.logger.warn({ event: 'daily_cap_reached', cap, day }, 'daily_cap_reached');
  const caps = {
    cases: new DailyCap(options.limits?.casesPerDay ?? GLOBAL_DAILY_CASE_LIMIT, clock, capReached('cases')),
    sensitive: new DailyCap(options.limits?.sensitiveCasesPerDay ?? SENSITIVE_DAILY_CASE_LIMIT, clock, capReached('sensitive')),
    additions: new DailyCap(options.limits?.additionsPerDay ?? GLOBAL_DAILY_ADDITION_LIMIT, clock, capReached('additions')),
  };
  const now = () => clock().getTime();
  const sessions = new PurgingMemoryStorage<SessionData>(SESSION_TTL_MS, now, scrubSession);

  // Errors are logged by name and code only; the update is never logged.
  bot.catch((error) => logError(options.logger, error.error, 'update_failed'));

  const topicCase = topicCaseLookup({
    routing: options.routing,
    store: options.store,
    delivery,
    logger: options.logger,
    api: bot.api,
    schedule,
  });
  // Reviewer handlers run after the team commands: a reviewer's answer to a forced-reply prompt
  // in a private chat must not reach the member flow.
  const reviewers = reviewerFlow({
    routing: options.routing,
    cases,
    store: options.store,
    delivery,
    pushes,
    logger: options.logger,
    api: bot.api,
    now,
    schedule,
    topicCase,
    guard,
  });
  bot.on(['chat_member', 'my_chat_member'], async (ctx, next) => {
    if (ctx.chat.id === guard.chatId) guard.invalidate();
    return next();
  });
  if (options.handoverBot) {
    bot.use(signpostComposer(options.handoverBot, options.logger));
  } else {
    bot.use(
      teamComposer({
        routing: options.routing,
        store: options.store,
        delivery,
        settings,
        boards: [board, sensitiveBoard],
        logger: options.logger,
        api: bot.api,
        now,
        schedule,
        topicCase,
        askCaseReference: reviewers.askCaseReference,
      }),
    );
    bot.use(reviewers.composer);
    bot.use(
      memberComposer({
        routing: options.routing,
        cases,
        store: options.store,
        delivery,
        rateLimiter,
        caps,
        logger: options.logger,
        sessions,
        now,
        sleep: options.sleep ?? realSleep,
      }),
    );
    bot.on('callback_query', async (ctx) => {
      await ctx.answerCallbackQuery({ text: toast.staleStep });
    });
  }

  const startUp = async () => {
    await delivery.reportPendingDms();
    await pushes.dispatchDue().catch((error: unknown) => logError(options.logger, error, 'startup_push_failed'));
    await syncProfile(bot.api, options.logger, options.routing);
  };
  const retire = () =>
    retireOldMessages({ api: bot.api, routing: options.routing, store: options.store, settings, logger: options.logger, clock });

  return {
    bot,
    cases,
    delivery,
    sessions,
    pushes,
    startUp: options.handoverBot ? retire : startUp,
    runBatch: async () => {
      if (!options.handoverBot) await delivery.runBatch();
    },
    runRetention: () => runRetention(options.store, options.logger, clock, (record) => delivery.deleteCards(record)),
    purgeSessions: async () => sessions.purge() + (await reviewers.purgePrompts()),
    syncProfile: () => syncProfile(bot.api, options.logger, options.routing),
    settings,
    board,
    sensitiveBoard,
    guard,
  };
}
