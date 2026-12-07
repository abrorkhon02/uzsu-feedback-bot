import { berlinDate, systemClock } from './dates';
import type { Clock } from './domain.types';

/** A total allowance per Berlin day that no single account can exceed or reset. */
export class DailyCap {
  private day: string | null = null;
  private used = 0;

  public constructor(
    private readonly limit: number,
    private readonly clock: Clock = systemClock,
  ) {}

  public remaining(): number {
    this.rotateIfNeeded();
    return Math.max(0, this.limit - this.used);
  }

  public tryConsume(): boolean {
    this.rotateIfNeeded();
    if (this.used >= this.limit) return false;
    this.used += 1;
    return true;
  }

  public refund(): void {
    this.rotateIfNeeded();
    this.used = Math.max(0, this.used - 1);
  }

  private rotateIfNeeded(): void {
    const today = berlinDate(this.clock());
    if (today === this.day) return;
    this.day = today;
    this.used = 0;
  }
}
