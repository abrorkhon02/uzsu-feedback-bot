import type { Transformer } from 'grammy';
import type { Sleep } from '../text';

export const MAX_RETRY_ATTEMPTS = 3;
export const MAX_RETRY_DELAY_SECONDS = 30;

interface RateLimitOptions {
  maxRetryAttempts: number;
  maxDelaySeconds: number;
  sleep: Sleep;
}

// The contract of grammY's auto-retry plugin, so a long /wakeup keeps its order instead of skipping a refused message.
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
