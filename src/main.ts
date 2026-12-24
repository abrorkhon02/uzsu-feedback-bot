import { resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { createApp } from './app';
import { ConfigError, loadRouting, parseEnv } from './config';
import { SESSION_PURGE_INTERVAL_MS } from './bot/context';
import { createLogger, logError } from './logger';
import { ALLOWED_UPDATES } from './updates';
import { scheduleDaily, scheduleHourly } from './scheduler';
import { PrismaCaseStore } from './store/prismaStore';

async function main(): Promise<void> {
  const env = parseEnv(process.env);
  const routing = loadRouting(resolve(process.cwd(), 'config/routing.json'));
  const logger = createLogger(env.LOG_LEVEL);

  // No query or parameter logging. Errors surface as exceptions and are
  // logged by name and code.
  const prisma = new PrismaClient({ log: [], errorFormat: 'minimal' });
  const store = new PrismaCaseStore(prisma);
  const app = createApp({ token: env.BOT_TOKEN, routing, store, logger, handoverBot: env.HANDOVER_BOT });

  process.on('unhandledRejection', (error) => logError(logger, error, 'unhandled_rejection'));
  process.on('uncaughtException', (error) => {
    logError(logger, error, 'uncaught_exception');
    process.exit(1);
  });

  const stopBatch = scheduleHourly(logger, 'batch', () => app.runBatch());
  const stopRetention = scheduleDaily(logger, 'retention', () => app.runRetention());
  const purgeTimer = setInterval(() => {
    app.purgeSessions().catch((error: unknown) => logError(logger, error, 'purge_failed'));
  }, SESSION_PURGE_INTERVAL_MS);

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down');
    stopBatch();
    stopRetention();
    clearInterval(purgeTimer);
    void app.bot
      .stop()
      .catch((error: unknown) => logError(logger, error, 'bot_stop_failed'))
      .finally(() => {
        void prisma.$disconnect().finally(() => process.exit(0));
      });
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  await prisma.$connect();
  // getMe first: every case link, in the pushes below too, needs the bot's username.
  await app.bot.init();
  const startUp = app.startUp();
  // After a handover the bot answers while its old messages are still being edited.
  if (!env.HANDOVER_BOT) await startUp;
  await app.bot.start({
    allowed_updates: [...ALLOWED_UPDATES],
    onStart: () => logger.info('bot started'),
  });
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    // Config errors name paths and rules only, never values.
    process.stderr.write(`${error.message}\n`);
  } else {
    const name = error instanceof Error ? error.name : typeof error;
    process.stderr.write(`startup failed: ${name}\n`);
  }
  process.exit(1);
});
