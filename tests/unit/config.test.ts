import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  chatOwnsRoute,
  loadRouting,
  parseEnv,
  parseRouting,
  resolveRoute,
} from '../../src/config';

const examplePath = resolve(__dirname, '../../config/routing.example.json');

function example(): Record<string, unknown> {
  return JSON.parse(readFileSync(examplePath, 'utf8')) as Record<string, unknown>;
}

describe('routing config', () => {
  it('accepts the shipped example', () => {
    const routing = loadRouting(examplePath);
    expect(routing.departments.map((d) => d.key)).toEqual(['OPERATIONS', 'INFOCOM', 'FINANCE', 'IT', 'GENERAL']);
    expect(routing.departments[0]!.regions).toEqual(['Bayern', 'Hamburg-SH', 'Hessen', 'Berlin', 'Other']);
  });

  it('resolves route keys to the current chat and topic', () => {
    const routing = loadRouting(examplePath);
    const it = routing.departments.find((d) => d.key === 'IT')!;
    expect(resolveRoute(routing, 'dept:IT')).toEqual({ chatId: it.chatId, topicId: it.topicId });
    expect(resolveRoute(routing, 'sensitive')).toEqual(routing.sensitive);
    expect(resolveRoute(routing, 'global')).toEqual(routing.global);
    expect(resolveRoute(routing, 'dept:UNKNOWN')).toBeUndefined();
    expect(chatOwnsRoute(routing, 'sensitive', routing.sensitive.chatId)).toBe(true);
    expect(chatOwnsRoute(routing, 'sensitive', it.chatId)).toBe(false);
  });

  it('rejects a missing or malformed file without echoing content', () => {
    expect(() => loadRouting('/nonexistent/routing.json')).toThrow(ConfigError);
  });

  it.each([
    ['unknown top-level field', (c: Record<string, unknown>) => ({ ...c, extra: true })],
    ['positive chat id', (c: Record<string, unknown>) => ({ ...c, global: { chatId: 12345 } })],
    ['missing sensitive route', (c: Record<string, unknown>) => ({ ...c, sensitive: undefined })],
    ['missing privacy contact', (c: Record<string, unknown>) => ({ ...c, privacyContact: '' })],
    ['no departments', (c: Record<string, unknown>) => ({ ...c, departments: [] })],
    [
      'duplicate department key',
      (c: Record<string, unknown>) => {
        const departments = c.departments as Record<string, unknown>[];
        return { ...c, departments: [...departments, { ...departments[1] }] };
      },
    ],
    [
      'lower-case department key',
      (c: Record<string, unknown>) => {
        const departments = c.departments as Record<string, unknown>[];
        return { ...c, departments: [{ ...departments[0], key: 'ops' }, ...departments.slice(1)] };
      },
    ],
    [
      'sensitive chat shared with a department',
      (c: Record<string, unknown>) => {
        const departments = c.departments as { chatId: number }[];
        return { ...c, sensitive: { chatId: departments[0]!.chatId } };
      },
    ],
    [
      'global chat equal to sensitive chat',
      (c: Record<string, unknown>) => ({ ...c, global: c.sensitive }),
    ],
    ['non-integer topic id', (c: Record<string, unknown>) => ({ ...c, global: { chatId: -100999, topicId: 1.5 } })],
  ])('rejects %s', (_label, mutate) => {
    expect(() => parseRouting(mutate(example()))).toThrow(ConfigError);
  });
});

describe('environment', () => {
  const valid = {
    BOT_TOKEN: '123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    DATABASE_URL: 'postgresql://user@127.0.0.1:5432/db',
  };

  it('accepts a valid environment and defaults LOG_LEVEL to info', () => {
    expect(parseEnv(valid)).toEqual({ ...valid, LOG_LEVEL: 'info' });
    expect(parseEnv({ ...valid, LOG_LEVEL: 'warn' }).LOG_LEVEL).toBe('warn');
  });

  it('rejects a missing or malformed value without echoing the secret', () => {
    expect(() => parseEnv({ ...valid, BOT_TOKEN: undefined })).toThrow(ConfigError);
    expect(() => parseEnv({ ...valid, DATABASE_URL: 'mysql://x' })).toThrow(ConfigError);
    expect(() => parseEnv({ ...valid, LOG_LEVEL: 'verbose' })).toThrow(ConfigError);
    try {
      parseEnv({ ...valid, BOT_TOKEN: 'secret-but-malformed' });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).toContain('BOT_TOKEN');
      expect((error as Error).message).not.toContain('secret-but-malformed');
    }
  });
});
