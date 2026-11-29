import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DailyRateLimiter } from '../../src/domain/rateLimiter';

function clockAt(iso: string) {
  const state = { now: new Date(iso) };
  return { state, clock: () => state.now };
}

describe('DailyRateLimiter', () => {
  it('allows five cases per member per day', () => {
    const { clock } = clockAt('2026-10-03T10:00:00Z');
    const limiter = new DailyRateLimiter(5, clock);
    for (let i = 0; i < 5; i += 1) expect(limiter.tryConsume(111)).toBe(true);
    expect(limiter.tryConsume(111)).toBe(false);
    expect(limiter.remaining(111)).toBe(0);
    expect(limiter.remaining(222)).toBe(5);
    expect(limiter.tryConsume(222)).toBe(true);
  });

  it('keys buckets by an HMAC, never by the raw Telegram id', () => {
    const { clock } = clockAt('2026-10-03T10:00:00Z');
    const key = Buffer.alloc(32, 7);
    const limiter = new DailyRateLimiter(5, clock, () => key);
    const bucket = limiter.bucketFor(987654321);
    expect(bucket).toBe(createHmac('sha256', key).update('987654321').digest('hex'));
    expect(bucket).not.toContain('987654321');
  });

  it('regenerates the key and drops all counters when the Berlin day changes', () => {
    const { state, clock } = clockAt('2026-10-03T21:30:00Z'); // 23:30 in Berlin
    let generated = 0;
    const limiter = new DailyRateLimiter(5, clock, () => {
      generated += 1;
      return Buffer.alloc(32, generated);
    });
    for (let i = 0; i < 5; i += 1) limiter.tryConsume(111);
    const before = limiter.bucketFor(111);
    expect(limiter.tryConsume(111)).toBe(false);
    expect(generated).toBe(1);

    state.now = new Date('2026-10-03T21:59:00Z'); // still the same Berlin day
    expect(limiter.tryConsume(111)).toBe(false);
    expect(generated).toBe(1);

    state.now = new Date('2026-10-03T22:01:00Z'); // 00:01 on 4 October in Berlin
    expect(limiter.size).toBe(0);
    expect(generated).toBe(2);
    expect(limiter.bucketFor(111)).not.toBe(before);
    expect(limiter.tryConsume(111)).toBe(true);
    expect(limiter.remaining(111)).toBe(4);
  });

  it('uses a fresh random key by default', () => {
    const { clock } = clockAt('2026-10-03T10:00:00Z');
    const a = new DailyRateLimiter(5, clock);
    const b = new DailyRateLimiter(5, clock);
    expect(a.bucketFor(1)).not.toBe(b.bucketFor(1));
  });
});

describe('DailyRateLimiter.refund', () => {
  it('gives back a slot that was counted but not used', () => {
    const limiter = new DailyRateLimiter(5, () => new Date('2026-10-03T10:00:00Z'));
    for (let i = 0; i < 5; i += 1) limiter.tryConsume(111);
    limiter.refund(111);
    expect(limiter.remaining(111)).toBe(1);
    limiter.refund(111);
    limiter.refund(111);
    limiter.refund(111);
    limiter.refund(111);
    limiter.refund(111);
    expect(limiter.remaining(111)).toBe(5);
    expect(limiter.size).toBe(0);
  });
});
