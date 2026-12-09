import { describe, expect, it } from 'vitest';
import { DailyCap } from '../../src/domain/dailyCap';

function clockAt(iso: string) {
  const state = { now: new Date(iso) };
  return { state, clock: () => state.now };
}

describe('DailyCap', () => {
  it('allows its limit in total, whoever asks, then refuses', () => {
    const { clock } = clockAt('2026-10-03T10:00:00Z');
    const cap = new DailyCap(3, clock);
    expect([cap.tryConsume(), cap.tryConsume(), cap.tryConsume(), cap.tryConsume()]).toEqual([true, true, true, false]);
    expect(cap.remaining()).toBe(0);
  });

  it('gives a consumed slot back on refund and never goes above the limit', () => {
    const { clock } = clockAt('2026-10-03T10:00:00Z');
    const cap = new DailyCap(1, clock);
    cap.tryConsume();
    cap.refund();
    cap.refund();
    expect(cap.remaining()).toBe(1);
  });

  it('starts again when the Berlin day changes', () => {
    const { state, clock } = clockAt('2026-10-03T21:30:00Z');
    const cap = new DailyCap(1, clock);
    cap.tryConsume();
    state.now = new Date('2026-10-03T21:59:00Z');
    expect(cap.tryConsume()).toBe(false);
    state.now = new Date('2026-10-03T22:01:00Z');
    expect(cap.tryConsume()).toBe(true);
  });

  it('reports exhaustion once per Berlin day and again after the day changes', () => {
    const { state, clock } = clockAt('2026-10-03T10:00:00Z');
    const days: string[] = [];
    const cap = new DailyCap(1, clock, (day) => days.push(day));
    cap.tryConsume();
    expect(days).toEqual([]);
    cap.tryConsume();
    cap.tryConsume();
    cap.remaining();
    expect(days).toEqual(['2026-10-03']);
    state.now = new Date('2026-10-04T10:00:00Z');
    cap.tryConsume();
    cap.tryConsume();
    cap.tryConsume();
    expect(days).toEqual(['2026-10-03', '2026-10-04']);
  });
});
