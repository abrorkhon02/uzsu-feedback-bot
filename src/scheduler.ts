import { logError } from './logger';
import type { Schedule, Stop } from './scheduler.types';
import type { Logger } from './logger.types';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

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

export function msUntilNextHour(now: number): number {
  return HOUR_MS - (now % HOUR_MS);
}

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

export function scheduleDaily(logger: Logger, name: string, job: () => Promise<unknown>): Stop {
  const run = guarded(logger, name, job);
  const first = setTimeout(run, 60 * 1000);
  const interval = setInterval(run, DAY_MS);
  return () => {
    clearTimeout(first);
    clearInterval(interval);
  };
}

/** Runs `job` once after `ms` without keeping the process alive. */
export const realSchedule: Schedule = (job, ms) => {
  setTimeout(job, ms).unref();
};
