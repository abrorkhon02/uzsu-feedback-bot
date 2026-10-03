import { logError, type Logger } from './logger';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export type Stop = () => void;

function guarded(logger: Logger, name: string, job: () => Promise<unknown>): () => void {
  let running = false;
  return () => {
    if (running) return;
    running = true;
    job()
      .catch((error: unknown) => logError(logger, error, `${name}_failed`))
      .finally(() => {
        running = false;
      });
  };
}

/** Milliseconds until the next full hour. */
export function msUntilNextHour(now: number): number {
  return HOUR_MS - (now % HOUR_MS);
}

/**
 * Runs a job at the start of every hour. It does not run at startup, so a
 * restart never delivers anonymous items outside the hourly rhythm.
 */
export function scheduleHourly(logger: Logger, name: string, job: () => Promise<unknown>): Stop {
  const run = guarded(logger, name, job);
  let interval: NodeJS.Timeout | undefined;
  const timeout = setTimeout(() => {
    run();
    interval = setInterval(run, HOUR_MS);
  }, msUntilNextHour(Date.now()));
  return () => {
    clearTimeout(timeout);
    if (interval) clearInterval(interval);
  };
}

/** Runs a job once shortly after startup and then every 24 hours. */
export function scheduleDaily(logger: Logger, name: string, job: () => Promise<unknown>): Stop {
  const run = guarded(logger, name, job);
  const first = setTimeout(run, 60 * 1000);
  const interval = setInterval(run, DAY_MS);
  return () => {
    clearTimeout(first);
    clearInterval(interval);
  };
}
