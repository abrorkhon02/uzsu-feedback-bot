import { createHmac, randomBytes } from 'node:crypto';
import { berlinDate, systemClock } from './dates';
import type { Clock } from './domain.types';

// Counters are keyed by an HMAC of the Telegram id under a random key held only in memory and
// replaced each Berlin day, so no bucket links to the previous day and nothing reaches disk.
export class DailyRateLimiter {
  private day: string | null = null;
  private key: Buffer = Buffer.alloc(0);
  private readonly counts = new Map<string, number>();

  public constructor(
    private readonly limit: number,
    private readonly clock: Clock = systemClock,
    private readonly keyFactory: () => Buffer = () => randomBytes(32),
  ) {}

  public remaining(telegramUserId: number): number {
    this.rotateIfNeeded();
    return Math.max(0, this.limit - (this.counts.get(this.bucket(telegramUserId)) ?? 0));
  }

  public tryConsume(telegramUserId: number): boolean {
    this.rotateIfNeeded();
    const bucket = this.bucket(telegramUserId);
    const used = this.counts.get(bucket) ?? 0;
    if (used >= this.limit) return false;
    this.counts.set(bucket, used + 1);
    return true;
  }

  public refund(telegramUserId: number): void {
    this.rotateIfNeeded();
    const bucket = this.bucket(telegramUserId);
    const used = this.counts.get(bucket) ?? 0;
    if (used <= 1) this.counts.delete(bucket);
    else this.counts.set(bucket, used - 1);
  }

  public bucketFor(telegramUserId: number): string {
    this.rotateIfNeeded();
    return this.bucket(telegramUserId);
  }

  public get size(): number {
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
