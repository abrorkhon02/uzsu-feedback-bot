import { describe, expect, it } from 'vitest';
import {
  berlinDate,
  berlinDateTime,
  dbToIsoDate,
  isoDateToDb,
  readableDate,
  readableDateTime,
  shortDate,
  subtractMonths,
} from '../../src/domain/dates';
import { msUntilNextHour } from '../../src/scheduler';
import { escapeHtml, splitMessage, visibleLength } from '../../src/text';
import { reviewerName } from '../../src/bot/names';

describe('dates', () => {
  it('uses the Berlin calendar day', () => {
    expect(berlinDate(new Date('2026-10-03T21:59:00Z'))).toBe('2026-10-03');
    expect(berlinDate(new Date('2026-10-03T22:00:00Z'))).toBe('2026-10-04');
    expect(berlinDateTime(new Date('2026-10-03T12:34:56Z'))).toBe('2026-10-03 14:34');
  });

  it('writes dates for people', () => {
    expect(readableDate('2026-10-05')).toBe('5 Oct 2026');
    expect(shortDate('2026-10-05', 2026)).toBe('5 Oct');
    expect(shortDate('2025-12-31', 2026)).toBe('31 Dec 2025');
    expect(readableDateTime(new Date('2026-10-03T12:34:56Z'))).toBe('3 Oct 2026, 14:34');
  });

  it('round-trips a DATE column value', () => {
    expect(dbToIsoDate(isoDateToDb('2026-10-03'))).toBe('2026-10-03');
  });

  it('subtracts calendar months with clamping', () => {
    expect(subtractMonths('2026-10-03', 12)).toBe('2025-10-03');
    expect(subtractMonths('2028-02-29', 12)).toBe('2027-02-28');
    expect(subtractMonths('2026-03-31', 1)).toBe('2026-02-28');
    expect(subtractMonths('2026-01-15', 1)).toBe('2025-12-15');
  });

  it('aligns the hourly batch to the full hour', () => {
    expect(msUntilNextHour(Date.UTC(2026, 9, 3, 12, 0, 0))).toBe(3_600_000);
    expect(msUntilNextHour(Date.UTC(2026, 9, 3, 12, 59, 0))).toBe(60_000);
  });
});

describe('splitMessage', () => {
  it('keeps each part within the limit and breaks at line ends', () => {
    const text = ['a'.repeat(30), 'b'.repeat(30), 'c'.repeat(30)].join('\n');
    expect(splitMessage(text, 64)).toEqual(['a'.repeat(30) + '\n' + 'b'.repeat(30), 'c'.repeat(30)]);
    expect(splitMessage('x'.repeat(130), 64)).toEqual(['x'.repeat(64), 'x'.repeat(64), 'xx']);
    expect(splitMessage('short')).toEqual(['short']);
  });
});

describe('HTML text helpers', () => {
  it('escapes markup and counts what Telegram shows', () => {
    expect(escapeHtml('<b>"x" & y</b>')).toBe('&lt;b&gt;&quot;x&quot; &amp; y&lt;/b&gt;');
    expect(visibleLength('<b>a&amp;b</b> <code>c</code>')).toBe(5);
  });

  it('never splits an HTML entity', () => {
    const parts = splitMessage(`${'x'.repeat(60)}&amp;${'y'.repeat(10)}`, 64);
    expect(parts[0]).toBe('x'.repeat(60));
    expect(parts[1]!.startsWith('&amp;')).toBe(true);
  });
});

describe('reviewerName', () => {
  it('uses first and last name, or the username when the first name is under two characters', () => {
    const base = { id: 1, is_bot: false as const };
    expect(reviewerName({ ...base, first_name: 'Rita', last_name: 'Berg', username: 'rb' })).toBe('Rita Berg');
    expect(reviewerName({ ...base, first_name: 'Rita' })).toBe('Rita');
    expect(reviewerName({ ...base, first_name: 'R', username: 'rita_b' })).toBe('@rita_b');
    expect(reviewerName({ ...base, first_name: 'R' })).toBe('R');
    expect(reviewerName({ ...base, first_name: 'x'.repeat(80) })).toHaveLength(64);
    expect(reviewerName(undefined)).toBe('Reviewer');
  });
});
