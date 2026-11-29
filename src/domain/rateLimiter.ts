import { createHmac, randomBytes } from 'node:crypto';
import { berlinDate, systemClock, type Clock } from './dates';

/**
 * In-memory daily limit on new cases per member.
 *
 * Counters are keyed by HMAC-SHA256 of the Telegram user id under a key that
 * is generated at random each Berlin calendar day and held only in memory.
 * When the day changes the key and every counter are discarded, so nothing
 * links yesterday's bucket to today's, and nothing is ever written to disk.
 */
export class DailyRateLimiter {
  private day: string | null = null;
  private key: Buffer = Buffer.alloc(0);
  private readonly counts = new Map<string, number>();

  constructor(
    private readonly limit: number,
    private readonly clock: Clock = systemClock,
    private readonly keyFactory: () => Buffer = () => randomBytes(32),
  ) {}

  /** Cases the member may still submit today. */
  remaining(telegramUserId: number): number {
    this.rotateIfNeeded();
    return Math.max(0, this.limit - (this.counts.get(this.bucket(telegramUserId)) ?? 0));
  }

  /** Records one submission; false when today's limit is already reached. */
  tryConsume(telegramUserId: number): boolean {
    this.rotateIfNeeded();
    const bucket = this.bucket(telegramUserId);
    const used = this.counts.get(bucket) ?? 0;
    if (used >= this.limit) return false;
    this.counts.set(bucket, used + 1);
    return true;
  }

  /**
   * Gives back one slot, for a submission that was counted but not saved.
   * After a day change there is nothing to give back.
   */
  refund(telegramUserId: number): void {
    this.rotateIfNeeded();
    const bucket = this.bucket(telegramUserId);
    const used = this.counts.get(bucket) ?? 0;
    if (used <= 1) this.counts.delete(bucket);
    else this.counts.set(bucket, used - 1);
  }

  /** Bucket name for a member under today's key. Exposed for tests. */
  bucketFor(telegramUserId: number): string {
    this.rotateIfNeeded();
    return this.bucket(telegramUserId);
  }

  /** Number of buckets held in memory. Exposed for tests. */
  get size(): number {
    this.rotateIfNeeded();
    return this.counts.size;
  }

  private bucket(telegramUserId: number): string {
    return createHmac('sha256', this.key).update(String(telegramUserId)).digest('hex');
  }

  private rotateIfNeeded(): void {
    const today = berlinDate(this.clock());
    if (today === this.day) return;
    this.day = today;
    this.key = this.keyFactory();
    this.counts.clear();
  }
}
