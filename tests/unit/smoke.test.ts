import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Api } from 'grammy';
import { describe, expect, it } from 'vitest';
import { syncProfile } from '../../src/bot/profile';
import { createLogger } from '../../src/logger';
import {
  checkBotMember,
  checkConfidentialMembers,
  checkConfidentialTopic,
  checkMenus,
  checkMigrations,
  checkTopic,
  commandsMatch,
  describeError,
  describeMenuDifference,
  expectedMenus,
  formatResult,
  listMigrationDirs,
  redact,
  secretsFrom,
  runSmoke,
} from '../../src/smoke';
import { ROUTING } from '../helpers/harness';
import { TEST_TOKEN, TelegramStub, scopeKey } from '../helpers/telegram';
import type { AppliedMigration, SmokeApi, SmokeDeps } from '../../src/smoke.types';
import { memberCommands } from '../../src/copy/commands';

const TOKEN = '123456:SECRET-TOKEN-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345';
const DB_URL = 'postgresql://botuser:s3cretpass@db.internal:5432/feedback';
const DISK = ['20261003211657_init', '20261005120000_card_refresh_pending', '20261005200000_bot_settings'];
const done = (name: string): AppliedMigration => ({ name, finishedAt: new Date('2026-10-05T00:00:00Z'), rolledBackAt: null });

describe('redact and describeError', () => {
  it('removes the token, the database URL and anything shaped like either', () => {
    const text = `fetch https://api.telegram.org/bot${TOKEN}/getMe failed; ${DB_URL} refused; user s3cretpass`;
    const out = redact(text, [TOKEN, DB_URL, 's3cretpass']);
    for (const secret of [TOKEN, DB_URL, 's3cretpass', 'SECRET-TOKEN']) expect(out).not.toContain(secret);
  });

  it('removes token-shaped and URL-shaped text even when the value was not passed in', () => {
    const out = redact(`bot999999:${'A'.repeat(35)} and postgres://u:p@h/db?sslmode=require`, []);
    expect(out).not.toContain('AAAA');
    expect(out).not.toContain('u:p@h');
  });

  it('describes an error by name and redacted message, on one short line', () => {
    const error = new Error(`Network request for 'getMe' failed!\nhttps://api.telegram.org/bot${TOKEN}/getMe`);
    error.name = 'HttpError';
    const line = describeError(error, [TOKEN]);
    expect(line).toMatch(/^HttpError: Network request for 'getMe' failed!/);
    expect(line).not.toContain('\n');
    expect(line).not.toContain(TOKEN);
    expect(describeError(new Error('x'.repeat(500)), []).length).toBeLessThanOrEqual(204);
    expect(describeError('plain string', [])).toBe('string');
  });
});

describe('secretsFrom', () => {
  it('adds the password of the database URL, raw and decoded', () => {
    expect(secretsFrom({ BOT_TOKEN: TOKEN, DATABASE_URL: DB_URL })).toEqual([TOKEN, DB_URL, 's3cretpass']);
    const encoded = 'postgresql://u:p%40ss%2Fword@h:5432/db';
    expect(secretsFrom({ BOT_TOKEN: TOKEN, DATABASE_URL: encoded })).toEqual([TOKEN, encoded, 'p%40ss%2Fword', 'p@ss/word']);
    expect(secretsFrom({ BOT_TOKEN: TOKEN, DATABASE_URL: 'not a url' })).toEqual([TOKEN, 'not a url']);
  });
});

describe('command menus', () => {
  const menu = [
    { command: 'new', description: 'Send a new case' },
    { command: 'cancel', description: 'Cancel' },
  ];

  it('matches only the same commands, descriptions and order', () => {
    expect(commandsMatch(menu, menu.map((c) => ({ ...c })))).toBe(true);
    expect(commandsMatch([menu[1]!, menu[0]!], menu)).toBe(false);
    expect(commandsMatch(menu.slice(0, 1), menu)).toBe(false);
    expect(commandsMatch([menu[0]!, { ...menu[1]!, description: 'Stop' }], menu)).toBe(false);
  });

  it('says in a few words how a menu differs', () => {
    expect(describeMenuDifference([], menu)).toBe('no menu is set');
    expect(describeMenuDifference(menu.slice(0, 1), menu)).toBe('missing /cancel');
    expect(describeMenuDifference([...menu, { command: 'old', description: 'Old' }], menu)).toBe('unexpected /old');
    expect(describeMenuDifference([menu[1]!, menu[0]!], menu)).toBe('descriptions or order differ');
  });

  it('expects the menus syncProfile writes, one per scope, with labels that name no id', () => {
    const menus = expectedMenus(ROUTING);
    expect(menus.map((m) => m.label)).toEqual([
      'private chats',
      'team chat',
      'team chat administrators',
      'manager 1 of 2',
      'manager 2 of 2',
      'reviewer 1 of 3',
      'reviewer 2 of 3',
      'reviewer 3 of 3',
    ]);
    for (const m of menus) expect(m.label).not.toMatch(/\d{5,}/);
    // Sensitive and global reviewers who are not managers: the switches, then the member commands, once each.
    const reviewerIds = [...new Set([...ROUTING.sensitiveReviewers, ...ROUTING.globalReviewers])];
    expect(menus.slice(5).map((m) => m.scope)).toEqual(reviewerIds.map((id) => ({ type: 'chat', chat_id: id })));
    for (const m of menus.slice(5)) {
      expect(m.commands.map((c) => c.command)).toEqual([
        'takeanap', 'wakeup', 'shutup', 'speak', 'vibecheck', 'case', 'new', 'status', 'mycases', 'privacy', 'myid', 'cancel',
      ]);
    }
  });

  it('passes right after syncProfile, and fails for a changed, missing or unreadable menu', async () => {
    const tg = new TelegramStub();
    const api = new Api(TEST_TOKEN);
    api.config.use(tg.transformer);
    await syncProfile(api, createLogger('silent'), ROUTING);

    const results = await checkMenus(api, ROUTING, []);
    expect(results.map((r) => r.ok)).toEqual([true, true, true, true, true, true, true, true]);
    expect(results[0]!.detail).toBe(`${memberCommands.length} commands`);

    tg.profile.commands[`chat:${ROUTING.managers[0]}`] = tg.profile.commands[`chat:${ROUTING.managers[0]}`]!.slice(1);
    tg.profile.commands[`chat:${ROUTING.team.chatId}`] = [];
    tg.profile.commands[`chat:${ROUTING.sensitiveReviewers[1]}`] = tg.profile.commands[`chat:${ROUTING.sensitiveReviewers[1]}`]!.slice(0, -1);
    tg.profile.commands[scopeKey({ type: 'all_private_chats' })]![0]!.description = 'Something else';
    const broken = await checkMenus(api, ROUTING, []);
    expect(broken.map((r) => [r.name, r.ok])).toEqual([
      ['command menu: private chats', false],
      ['command menu: team chat', false],
      ['command menu: team chat administrators', true],
      ['command menu: manager 1 of 2', false],
      ['command menu: manager 2 of 2', true],
      ['command menu: reviewer 1 of 3', true],
      ['command menu: reviewer 2 of 3', false],
      ['command menu: reviewer 3 of 3', true],
    ]);
    expect(broken[6]!.detail).toBe('missing /cancel');
    expect(broken[1]!.detail).toBe('no menu is set');
    expect(broken[3]!.detail).toBe('missing /whatsup');

    tg.failNext('getMyCommands', 400, 'Bad Request: chat not found');
    const unreadable = await checkMenus(api, ROUTING, []);
    expect(unreadable[0]).toMatchObject({ ok: false });
    expect(unreadable[0]!.detail).toContain('chat not found');
  });
});

describe('checkBotMember', () => {
  it('passes for an administrator who may pin and delete, and for the owner', () => {
    expect(checkBotMember({ status: 'administrator', can_pin_messages: true, can_delete_messages: true }).ok).toBe(true);
    expect(checkBotMember({ status: 'creator' }).ok).toBe(true);
  });

  it('fails for a plain member, a removed bot and an administrator without the rights', () => {
    expect(checkBotMember({ status: 'member' })).toMatchObject({ ok: false, detail: 'the bot is "member", not an administrator' });
    expect(checkBotMember({ status: 'left' }).ok).toBe(false);
    expect(checkBotMember({ status: 'kicked' }).ok).toBe(false);
    expect(checkBotMember({ status: 'administrator', can_pin_messages: false, can_delete_messages: true }).detail).toBe(
      'administrator without the right to pin messages',
    );
    expect(checkBotMember({ status: 'administrator', can_delete_messages: false }).detail).toBe(
      'administrator without the right to pin messages and delete messages',
    );
  });
});

describe('checkTopic', () => {
  it('passes with a topic id and fails without one', () => {
    expect(checkTopic(ROUTING).ok).toBe(true);
    const missing = { ...ROUTING, team: { chatId: ROUTING.team.chatId } } as unknown as typeof ROUTING;
    expect(checkTopic(missing)).toMatchObject({ ok: false });
    expect(checkTopic({ ...ROUTING, team: { ...ROUTING.team, topicId: 0 } }).ok).toBe(false);
  });
});

describe('checkMigrations', () => {
  it('passes when every migration of the release is finished', () => {
    expect(checkMigrations(DISK.map(done), DISK)).toEqual({
      name: 'database migrations',
      ok: true,
      detail: '3 applied, none pending',
    });
  });

  it('lists a migration that is only on disk as pending', () => {
    const result = checkMigrations(DISK.slice(0, 2).map(done), DISK);
    expect(result).toMatchObject({ ok: false, detail: 'pending: 20261005200000_bot_settings' });
  });

  it('fails a migration that stopped midway, but not one that was rolled back and run again', () => {
    const half: AppliedMigration = { name: DISK[2]!, finishedAt: null, rolledBackAt: null };
    expect(checkMigrations([...DISK.slice(0, 2).map(done), half], DISK).detail).toBe('failed: 20261005200000_bot_settings');
    const rolledBack: AppliedMigration = { name: DISK[2]!, finishedAt: null, rolledBackAt: new Date() };
    expect(checkMigrations([...DISK.map(done), rolledBack], DISK).ok).toBe(true);
    expect(checkMigrations([...DISK.slice(0, 2).map(done), rolledBack], DISK).detail).toBe('pending: 20261005200000_bot_settings');
  });

  it('fails when the database has a migration this release does not contain', () => {
    const result = checkMigrations([...DISK.map(done), done('20271231000000_future')], DISK);
    expect(result).toMatchObject({ ok: false, detail: 'applied but not in this release: 20271231000000_future' });
  });

  it('reads the real migration directories, without the lock file', () => {
    const dirs = listMigrationDirs(resolve(__dirname, '../../prisma/migrations'));
    expect(dirs.length).toBeGreaterThan(0);
    expect(dirs).toEqual([...dirs].sort());
    expect(dirs).not.toContain('migration_lock.toml');
    expect(dirs.every((d) => /^\d{14}_/.test(d))).toBe(true);
  });
});

describe('runSmoke', () => {
  const botId = 4242;
  function deps(overrides: Partial<SmokeDeps> = {}, api: Partial<SmokeApi> = {}): SmokeDeps {
    const menus = new Map(expectedMenus(ROUTING).map((m) => [scopeKey(m.scope), m.commands]));
    return {
      api: {
        getMe: () => Promise.resolve({ id: botId, username: 'feedback_test_bot' }),
        getChatMember: () => Promise.resolve({ status: 'administrator', can_pin_messages: true, can_delete_messages: true }),
        getChatMemberCount: () => Promise.resolve(4),
        getMyCommands: ({ scope }) => Promise.resolve(menus.get(scopeKey(scope)) ?? []),
        ...api,
      },
      routing: ROUTING,
      ping: () => Promise.resolve(),
      readApplied: () => Promise.resolve(DISK.map(done)),
      migrationsOnDisk: () => DISK,
      secrets: secretsFrom({ BOT_TOKEN: TOKEN, DATABASE_URL: DB_URL }),
      ...overrides,
    };
  }

  it('prints one PASS line per check when everything is in order', async () => {
    const results = await runSmoke(deps());
    expect(results.every((r) => r.ok)).toBe(true);
    expect(results.map(formatResult)).toEqual([
      'PASS getMe: @feedback_test_bot',
      'PASS bot rights in the team chat: administrator, may pin and delete messages',
      'PASS team topic id: set',
      'PASS command menu: private chats: 6 commands',
      'PASS command menu: team chat: 2 commands',
      'PASS command menu: team chat administrators: 8 commands',
      'PASS command menu: manager 1 of 2: 14 commands',
      'PASS command menu: manager 2 of 2: 14 commands',
      'PASS command menu: reviewer 1 of 3: 12 commands',
      'PASS command menu: reviewer 2 of 3: 12 commands',
      'PASS command menu: reviewer 3 of 3: 12 commands',
      'PASS database reachable: answered',
      'PASS database migrations: 3 applied, none pending',
    ]);
  });

  it('asks Telegram for the bot in the team chat, and for the menu of each scope', async () => {
    const seen: string[] = [];
    await runSmoke(
      deps(
        {},
        {
          getChatMember: (chatId, userId) => {
            seen.push(`member ${chatId} ${userId}`);
            return Promise.resolve({ status: 'creator' });
          },
          getMyCommands: ({ scope }) => {
            seen.push(`menu ${scopeKey(scope)}`);
            return Promise.resolve([]);
          },
        },
      ),
    );
    expect(seen).toEqual([
      `member ${ROUTING.team.chatId} ${botId}`,
      'menu all_private_chats',
      `menu chat:${ROUTING.team.chatId}`,
      `menu chat_administrators:${ROUTING.team.chatId}`,
      ...ROUTING.managers.map((id) => `menu chat:${id}`),
      ...[...new Set([...ROUTING.sensitiveReviewers, ...ROUTING.globalReviewers])].map((id) => `menu chat:${id}`),
    ]);
  });

  it('keeps checking after a failure, and never prints the token or the database URL', async () => {
    const results = await runSmoke(
      deps({
        ping: () => Promise.reject(new Error(`Can't reach database server at ${DB_URL} (user botuser, password s3cretpass)`)),
      }, {
        getMe: () => Promise.reject(new Error(`Network request failed: https://api.telegram.org/bot${TOKEN}/getMe`)),
      }),
    );
    const lines = results.map(formatResult);
    expect(lines[0]).toMatch(/^FAIL getMe: Error: Network request failed/);
    expect(lines[1]).toBe('FAIL bot rights in the team chat: skipped, getMe failed');
    expect(lines[2]).toBe('PASS team topic id: set');
    expect(lines.filter((l) => l.startsWith('PASS command menu'))).toHaveLength(8);
    expect(lines.at(-2)).toMatch(/^FAIL database reachable: Error: Can't reach database server/);
    expect(lines.at(-1)).toBe('FAIL database migrations: skipped, database not reachable');
    const output = lines.join('\n');
    for (const secret of [TOKEN, DB_URL, 's3cretpass', 'SECRET-TOKEN']) expect(output).not.toContain(secret);
  });

  it('reports a missing migrations table as a migrations failure, not an unreachable database', async () => {
    const results = await runSmoke(
      deps({ readApplied: () => Promise.reject(new Error('relation "_prisma_migrations" does not exist')) }),
    );
    expect(results.slice(-2).map(formatResult)).toEqual([
      'PASS database reachable: answered',
      'FAIL database migrations: Error: relation "_prisma_migrations" does not exist',
    ]);
  });

  it('fails on pending migrations and on a bot that cannot pin', async () => {
    const results = await runSmoke(
      deps(
        { readApplied: () => Promise.resolve(DISK.slice(0, 1).map(done)) },
        { getChatMember: () => Promise.resolve({ status: 'administrator', can_pin_messages: false, can_delete_messages: true }) },
      ),
    );
    const failed = results.filter((r) => !r.ok).map((r) => r.name);
    expect(failed).toEqual(['bot rights in the team chat', 'database migrations']);
    expect(results.at(-1)!.detail).toBe('pending: 20261005120000_card_refresh_pending, 20261005200000_bot_settings');
  });

  describe('with a confidential group', () => {
    const GROUP = -1001000000077;
    const routing = { ...ROUTING, sensitive: { chatId: GROUP, topicId: 11 } };
    const reviewers = new Set(ROUTING.sensitiveReviewers);
    /** The group as Telegram reports it: the reviewers and the bot, plus `extra` others; `absent` reviewers have left. */
    function groupApi(extra = 0, absent: number[] = []): Partial<SmokeApi> {
      return {
        getChatMember: (chatId, userId) => {
          if (chatId === GROUP && reviewers.has(userId)) return Promise.resolve({ status: absent.includes(userId) ? 'left' : 'member' });
          return Promise.resolve({ status: 'administrator', can_pin_messages: true, can_delete_messages: true });
        },
        getChatMemberCount: (chatId) => Promise.resolve(chatId === GROUP ? ROUTING.sensitiveReviewers.length + 1 + extra : 30),
      };
    }

    it('checks the bot rights, the topic id, the members and both menus of the group', async () => {
      const menus = new Map(expectedMenus(routing).map((m) => [scopeKey(m.scope), m.commands]));
      const results = await runSmoke(
        deps({ routing }, { ...groupApi(), getMyCommands: ({ scope }) => Promise.resolve(menus.get(scopeKey(scope)) ?? []) }),
      );
      expect(results.every((r) => r.ok)).toBe(true);
      const lines = results.map(formatResult);
      expect(lines.slice(0, 6)).toEqual([
        'PASS getMe: @feedback_test_bot',
        'PASS bot rights in the team chat: administrator, may pin and delete messages',
        'PASS team topic id: set',
        'PASS bot rights in the confidential group: administrator, may pin and delete messages',
        'PASS confidential group topic id: set',
        'PASS confidential group members: the 3 sensitive reviewers and the bot, nobody else',
      ]);
      expect(lines).toContain('PASS command menu: confidential group: 2 commands');
      expect(lines).toContain('PASS command menu: confidential group administrators: 8 commands');
      for (const id of [GROUP, ...ROUTING.sensitiveReviewers]) expect(lines.join('\n')).not.toContain(String(id));
    });

    it('fails for an extra member, a missing reviewer, an unreadable group and missing rights', async () => {
      const name = (results: { name: string; ok: boolean }[]) => results.filter((r) => !r.ok).map((r) => r.name);
      const extra = await runSmoke(deps({ routing }, groupApi(1)));
      expect(extra.find((r) => r.name === 'confidential group members')!.detail).toBe(
        '5 members, expected 4 (the sensitive reviewers and the bot)',
      );
      const missing = await checkConfidentialMembers({ ...deps().api, ...groupApi(0, [ROUTING.sensitiveReviewers[1]!]) }, routing);
      expect(missing).toEqual({ name: 'confidential group members', ok: false, detail: '1 of the sensitive reviewers not in the group' });
      const unreadable = await runSmoke(
        deps({ routing }, { ...groupApi(), getChatMemberCount: () => Promise.reject(new Error('Bad Request: chat not found')) }),
      );
      expect(unreadable.find((r) => r.name === 'confidential group members')).toMatchObject({ ok: false, detail: 'Error: Bad Request: chat not found' });
      const noRights = await runSmoke(
        deps(
          { routing },
          {
            ...groupApi(),
            getChatMember: (chatId, userId) =>
              chatId === GROUP && !reviewers.has(userId)
                ? Promise.resolve({ status: 'member' })
                : groupApi().getChatMember!(chatId, userId),
          },
        ),
      );
      expect(name(noRights)).toContain('bot rights in the confidential group');
      expect(checkConfidentialTopic({ ...routing, sensitive: { chatId: GROUP, topicId: 0 } }).ok).toBe(false);
      expect(checkConfidentialTopic(routing)).toEqual({ name: 'confidential group topic id', ok: true, detail: 'set' });
    });

    it('adds no confidential checks without a confidential group', async () => {
      const results = await runSmoke(deps());
      expect(results.some((r) => r.name.includes('confidential'))).toBe(false);
    });
  });

  it('only reads: the source names no Telegram call that sends, edits, pins, deletes or sets anything', () => {
    const source = readFileSync(resolve(__dirname, '../../src/smoke.ts'), 'utf8');
    for (const method of [
      'sendMessage',
      'editMessage',
      'pinChatMessage',
      'unpinChatMessage',
      'deleteMessage',
      'setMyCommands',
      'setMyDescription',
      'setMyShortDescription',
      'answerCallbackQuery',
      'leaveChat',
      'deleteMyCommands',
    ]) {
      expect(source, method).not.toContain(method);
    }
    // The membership check it shares with the bot is reads only too.
    const members = readFileSync(resolve(__dirname, '../../src/services/groupMembers.ts'), 'utf8');
    for (const method of ['sendMessage', 'editMessage', 'pinChatMessage', 'deleteMessage', 'leaveChat']) {
      expect(members, method).not.toContain(method);
    }
    expect(source).not.toContain('sensitiveGuard');
    // The only SQL is a SELECT.
    const sql = source.match(/\$queryRaw<[^`]*`([^`]*)`/);
    expect(sql?.[1]).toMatch(/^SELECT /);
    expect(source).not.toMatch(/\$executeRaw|\$queryRawUnsafe|\.(create|update|delete|upsert)\(/);
  });
});
