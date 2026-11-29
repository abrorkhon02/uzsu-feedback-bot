import type { Sleep } from '../text.types';

export interface RateLimitOptions {
  maxRetryAttempts: number;
  maxDelaySeconds: number;
  sleep: Sleep;
}
