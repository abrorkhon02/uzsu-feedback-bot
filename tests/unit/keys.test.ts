import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ACCESS_KEY_ENTROPY_BITS,
  ALPHABET,
  REFERENCE_PATTERN,
  generateAccessKey,
  generateReference,
  hashAccessKey,
  newId,
  normalizeAccessKey,
  normalizeReference,
} from '../../src/domain/keys';

describe('case reference', () => {
  it('has the UZ-XXXX form with a 32-symbol alphabet', () => {
    expect(ALPHABET).toHaveLength(32);
    for (let i = 0; i < 500; i += 1) expect(generateReference()).toMatch(REFERENCE_PATTERN);
  });

  it('is random rather than sequential', () => {
    const refs = new Set(Array.from({ length: 200 }, generateReference));
    expect(refs.size).toBeGreaterThan(190);
  });

  it('normalizes reviewer input', () => {
    expect(normalizeReference(' uz-7kq2 ')).toBe('UZ-7KQ2');
    expect(normalizeReference('UZ-7KQ')).toBeNull();
    expect(normalizeReference('UZ-7KQI')).toBeNull();
  });
});

describe('access key', () => {
  it('carries at least 80 bits of entropy', () => {
    expect(ACCESS_KEY_ENTROPY_BITS).toBeGreaterThanOrEqual(80);
    const key = generateAccessKey();
    expect(key).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
    // 16 symbols from a 32-symbol alphabet: 16 * log2(32) = 80 bits.
    expect(key.replace(/-/g, '')).toHaveLength(16);
  });

  it('uses every symbol of the alphabet (no bias toward a subset)', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 400; i += 1) for (const ch of generateAccessKey().replace(/-/g, '')) seen.add(ch);
    expect(seen.size).toBe(32);
  });

  it('does not repeat', () => {
    const keys = new Set(Array.from({ length: 2000 }, generateAccessKey));
    expect(keys.size).toBe(2000);
  });

  it('is hashed with SHA-256 over its normalized form', () => {
    const key = 'K7QF-2M9X-H4TR-8WPD';
    const expected = createHash('sha256').update('K7QF2M9XH4TR8WPD').digest('hex');
    expect(hashAccessKey(key)).toBe(expected);
    expect(hashAccessKey('k7qf 2m9x h4tr 8wpd')).toBe(expected);
    expect(hashAccessKey(key)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashAccessKey(key)).not.toContain('K7QF');
  });

  it('folds look-alike characters and rejects malformed input', () => {
    expect(normalizeAccessKey('O0IL-0000-0000-0000')).toBe('0011000000000000');
    expect(normalizeAccessKey('K7QF-2M9X-H4TR')).toBeNull();
    expect(normalizeAccessKey('K7QF-2M9X-H4TR-8WPU')).toBeNull();
    expect(hashAccessKey('not a key')).toBeNull();
  });
});

describe('ids', () => {
  it('are UUID v4', () => {
    expect(newId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
