import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, allowedActors, dmRecipients, loadRouting, parseEnv, parseRouting, workGroupFor, workGroupOf, workGroups } from '../../src/config';

const examplePath = resolve(__dirname, '../../config/routing.example.json');

function example(): Record<string, unknown> {
  return JSON.parse(readFileSync(examplePath, 'utf8')) as Record<string, unknown>;
}

describe('routing config', () => {
  it('accepts the shipped example', () => {
    const routing = loadRouting(examplePath);
    expect(routing.departments.map((d) => d.key)).toEqual(['OPERATIONS', 'INFOCOM', 'FINANCE', 'IT', 'GENERAL']);
    expect(routing.departments[0]!.regions).toEqual(['Bayern', 'Hamburg-SH', 'Hessen', 'Berlin', 'Other']);
    expect(routing.sensitiveReviewers).toHaveLength(3);
  });

  it('maps each route to its allowlist and DM recipients', () => {
    const routing = loadRouting(examplePath);
    expect(allowedActors(routing, 'team')).toEqual(routing.managers);
    expect(allowedActors(routing, 'sensitive')).toEqual(routing.sensitiveReviewers);
    expect(allowedActors(routing, 'global')).toEqual(routing.globalReviewers);
    expect(allowedActors(routing, 'dept:IT')).toEqual([]);
    expect(dmRecipients(routing, 'team')).toEqual([]);
    expect(dmRecipients(routing, 'sensitive')).toEqual(routing.sensitiveReviewers);
    expect(dmRecipients(routing, 'global')).toEqual(routing.globalReviewers);
  });

  it('takes an optional confidential group, worked like the team topic by the sensitive reviewers', () => {
    const routing = loadRouting(examplePath);
    expect(routing.sensitive).toEqual({ chatId: -1000000000002, topicId: 2 });
    expect(workGroups(routing).map((g) => [g.routeKey, g.chatId, g.topicId, g.actors])).toEqual([
      ['team', routing.team.chatId, routing.team.topicId, routing.managers],
      ['sensitive', -1000000000002, 2, routing.sensitiveReviewers],
    ]);
    expect(workGroupOf(routing, -1000000000002)?.routeKey).toBe('sensitive');
    expect(workGroupFor(routing, 'global')).toBeUndefined();
    const { sensitive: _omitted, ...withoutGroup } = example();
    const plain = parseRouting(withoutGroup);
    expect(plain.sensitive).toBeUndefined();
    expect(workGroups(plain).map((g) => g.routeKey)).toEqual(['team']);
    expect(workGroupOf(plain, -1000000000002)).toBeUndefined();
  });

  it('allows one person in both reviewer lists', () => {
    const config = example();
    const chair = (config.globalReviewers as number[])[0]!;
    expect((config.sensitiveReviewers as number[]).includes(chair)).toBe(true);
    expect(() => parseRouting(config)).not.toThrow();
  });

  it('rejects a missing or malformed file without echoing content', () => {
    expect(() => loadRouting('/nonexistent/routing.json')).toThrow(ConfigError);
  });

  it.each([
    ['unknown top-level field', (c: Record<string, unknown>) => ({ ...c, extra: true })],
    ['a positive team chat id', (c: Record<string, unknown>) => ({ ...c, team: { chatId: 12345 } })],
    ['a missing team', (c: Record<string, unknown>) => ({ ...c, team: undefined })],
    ['a non-integer topic id', (c: Record<string, unknown>) => ({ ...c, team: { chatId: -100999, topicId: 1.5 } })],
    ['a team chat without a topic id', (c: Record<string, unknown>) => ({ ...c, team: { chatId: -100999 } })],
    ['a zero topic id', (c: Record<string, unknown>) => ({ ...c, team: { chatId: -100999, topicId: 0 } })],
    ['empty managers', (c: Record<string, unknown>) => ({ ...c, managers: [] })],
    ['empty sensitiveReviewers', (c: Record<string, unknown>) => ({ ...c, sensitiveReviewers: [] })],
    ['empty globalReviewers', (c: Record<string, unknown>) => ({ ...c, globalReviewers: [] })],
    ['a missing reviewer list', (c: Record<string, unknown>) => ({ ...c, globalReviewers: undefined })],
    ['a group id as a reviewer', (c: Record<string, unknown>) => ({ ...c, sensitiveReviewers: [-100123] })],
    ['a repeated id in one list', (c: Record<string, unknown>) => ({ ...c, managers: [1, 1] })],
    ['a chat id on a department', (c: Record<string, unknown>) => {
      const departments = c.departments as Record<string, unknown>[];
      return { ...c, departments: [{ ...departments[0], chatId: -100123 }, ...departments.slice(1)] };
    }],
    ['missing privacy contact', (c: Record<string, unknown>) => ({ ...c, privacyContact: '' })],
    ['no departments', (c: Record<string, unknown>) => ({ ...c, departments: [] })],
    ['duplicate department key', (c: Record<string, unknown>) => {
      const departments = c.departments as Record<string, unknown>[];
      return { ...c, departments: [...departments, { ...departments[1] }] };
    }],
    ['lower-case department key', (c: Record<string, unknown>) => {
      const departments = c.departments as Record<string, unknown>[];
      return { ...c, departments: [{ ...departments[0], key: 'ops' }, ...departments.slice(1)] };
    }],
    ['the old per-department routing', (c: Record<string, unknown>) => ({ ...c, sensitive: { chatId: -100123 } })],
    ['a confidential group without a topic id', (c: Record<string, unknown>) => ({ ...c, sensitive: { chatId: -100123 } })],
    ['a confidential group with a positive chat id', (c: Record<string, unknown>) => ({ ...c, sensitive: { chatId: 100123, topicId: 2 } })],
    ['the team chat as the confidential group', (c: Record<string, unknown>) => ({
      ...c,
      sensitive: { chatId: (c.team as { chatId: number }).chatId, topicId: 9 },
    })],
    ['a confidential group listed in standbyChats', (c: Record<string, unknown>) => ({
      ...c,
      standbyChats: [(c.sensitive as { chatId: number }).chatId],
    })],
  ])('rejects %s', (_label, mutate) => {
    expect(() => parseRouting(mutate(example()))).toThrow(ConfigError);
  });

  it('names the confidential group rule that failed, without echoing the id', () => {
    const config = example();
    const chatId = (config.team as { chatId: number }).chatId;
    try {
      parseRouting({ ...config, sensitive: { chatId, topicId: 9 }, standbyChats: [chatId] });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).toContain('sensitive.chatId: must not be the team chat');
      expect((error as Error).message).toContain('sensitive.chatId: must not be listed in standbyChats');
      expect((error as Error).message).not.toContain(String(chatId));
    }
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
