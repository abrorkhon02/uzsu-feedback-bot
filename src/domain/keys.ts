import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';

// Crockford base32 alphabet: 32 symbols, so each character carries exactly
// 5 bits. I, L, O and U are left out to avoid misreading.
export const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export const REFERENCE_PATTERN = /^UZ-[0-9A-HJKMNP-TV-Z]{4}$/;
export const ACCESS_KEY_LENGTH = 16; // 16 x 5 bits = 80 bits of entropy.
export const ACCESS_KEY_ENTROPY_BITS = ACCESS_KEY_LENGTH * 5;

/** Random public case reference, for example UZ-7KQ2. Not secret. */
export function generateReference(): string {
  let out = '';
  for (let i = 0; i < 4; i += 1) out += ALPHABET[randomInt(ALPHABET.length)];
  return `UZ-${out}`;
}

/**
 * Private access key, for example K7QF-2M9X-H4TR-8WPD. Built from 10 random
 * bytes (80 bits), read 5 bits at a time.
 */
export function generateAccessKey(): string {
  const bytes = randomBytes(10);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  return formatAccessKey(out);
}

function formatAccessKey(raw: string): string {
  return raw.match(/.{1,4}/g)!.join('-');
}

/**
 * Canonical form of a key typed by a member: upper case, separators
 * removed, and the Crockford look-alikes O, I and L folded to 0 and 1.
 * Returns null when the input cannot be a key.
 */
export function normalizeAccessKey(input: string): string | null {
  const compact = input
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  if (compact.length !== ACCESS_KEY_LENGTH) return null;
  for (const ch of compact) if (!ALPHABET.includes(ch)) return null;
  return compact;
}

/** SHA-256 hex digest of the normalized key. Only this digest is stored. */
export function hashAccessKey(key: string): string | null {
  const normalized = normalizeAccessKey(key);
  if (!normalized) return null;
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/** UUID v4 primary key. */
export function newId(): string {
  return randomUUID();
}

/** Upper-cases a reference typed by a reviewer; null when malformed. */
export function normalizeReference(input: string): string | null {
  const ref = input.trim().toUpperCase();
  return REFERENCE_PATTERN.test(ref) ? ref : null;
}
