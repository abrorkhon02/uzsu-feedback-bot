import type { Transformer } from 'grammy';
import type { Sleep } from '../text';

/** Retries of one call refused with 429 before the error is passed on. */
export const MAX_RETRY_ATTEMPTS = 3;
/** A 429 asking to wait longer than this is passed on at once. */
export const MAX_RETRY_DELAY_SECONDS = 30;

interface RateLimitOptions {
  maxRetryAttempts: number;
  maxDelaySeconds: number;
  sleep: Sleep;
}

/**
 * Waits out Telegram's flood control (429 with `retry_after`) and repeats the
 * call, the same contract as grammY's auto-retry plugin: at most
 * `maxRetryAttempts` repeats, and none when the requested wait exceeds
 * `maxDelaySeconds`. Every other result is passed on unchanged, so a long
 * /wakeup posts in order instead of skipping a refused message.
 */
export function rateLimitRetry(options: RateLimitOptions): Transformer {
  return async (prev, method, payload, signal) => {
    let result = await prev(method, payload, signal);
    for (let attempt = 0; attempt < options.maxRetryAttempts; attempt += 1) {
      if (result.ok || result.error_code !== 429) return result;
      const wait = result.parameters?.retry_after;
      if (wait === undefined || wait > options.maxDelaySeconds) return result;
      await options.sleep(wait * 1000);
      result = await prev(method, payload, signal);
    }
    return result;
  };
}
