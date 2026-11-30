import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { Api } from 'grammy';
import { ConfigError, loadRouting, parseEnv } from './config';
import { privateMenus } from './bot/profile';
import type { Command } from './bot/profile.types';
import type { AppliedMigration, CheckResult, ExpectedMenu, MigrationRow, SmokeApi, SmokeDeps } from './smoke.types';
import type { RoutingConfig } from './config.types';
import { groupAdminCommands, groupCommands, memberCommands } from './copy/commands';
import { checkGroupMembers } from './services/groupMembers';

// Read-only post-deploy check (getMe, getChatMember, getChatMemberCount, getMyCommands): it never sends, edits, pins or deletes anything, runs SELECT only,
// and never prints the bot token or the database URL, errors included.

const REDACTED = '[redacted]';
const MAX_DETAIL = 200;

/**
 * Removes the given secrets, and anything shaped like a bot API URL or a
 * database URL, from a text. Used on every error before it is printed.
 */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length > 0) out = out.split(secret).join(REDACTED);
  }
  return out
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, `bot${REDACTED}`)
    .replace(/\d{5,}:[A-Za-z0-9_-]{30,}/g, REDACTED)
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, REDACTED);
}

export function describeError(error: unknown, secrets: readonly string[]): string {
  const name = error instanceof Error ? error.name : typeof error;
  const message = error instanceof Error ? error.message : '';
  const text = redact(message ? `${name}: ${message}` : name, secrets).replace(/\s+/g, ' ').trim();
  return text.length > MAX_DETAIL ? `${text.slice(0, MAX_DETAIL)}...` : text;
}

export function secretsFrom(env: { BOT_TOKEN: string; DATABASE_URL: string }): string[] {
  const secrets = [env.BOT_TOKEN, env.DATABASE_URL];
  try {
    const url = new URL(env.DATABASE_URL);
    for (const part of new Set([url.password, safeDecode(url.password)])) {
      if (part.length > 0) secrets.push(part);
    }
  } catch {
    // An unparsable URL is still covered whole, and by the URL pattern in redact().
  }
  return secrets;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function formatResult(result: CheckResult): string {
  return `${result.ok ? 'PASS' : 'FAIL'} ${result.name}: ${result.detail}`;
}

export function commandsMatch(actual: readonly Command[], expected: readonly Command[]): boolean {
  return (
    actual.length === expected.length &&
    actual.every((c, i) => c.command === expected[i]!.command && c.description === expected[i]!.description)
  );
}

export function describeMenuDifference(actual: readonly Command[], expected: readonly Command[]): string {
  const have = new Set(actual.map((c) => c.command));
  const want = new Set(expected.map((c) => c.command));
  const missing = expected.filter((c) => !have.has(c.command)).map((c) => `/${c.command}`);
  const extra = actual.filter((c) => !want.has(c.command)).map((c) => `/${c.command}`);
  if (actual.length === 0) return 'no menu is set';
  if (missing.length === 0 && extra.length === 0) return 'descriptions or order differ';
  const parts: string[] = [];
  if (missing.length > 0) parts.push(`missing ${missing.join(' ')}`);
  if (extra.length > 0) parts.push(`unexpected ${extra.join(' ')}`);
  return parts.join(', ');
}

export function checkBotMember(
  member: {
    status: string;
    can_pin_messages?: boolean;
    can_delete_messages?: boolean;
  },
  name = 'bot rights in the team chat',
): CheckResult {
  if (member.status === 'creator') return { name, ok: true, detail: 'owner of the chat' };
  if (member.status !== 'administrator') {
    return { name, ok: false, detail: `the bot is "${member.status}", not an administrator` };
  }
  const missing: string[] = [];
  if (member.can_pin_messages !== true) missing.push('pin messages');
  if (member.can_delete_messages !== true) missing.push('delete messages');
  if (missing.length > 0) return { name, ok: false, detail: `administrator without the right to ${missing.join(' and ')}` };
  return { name, ok: true, detail: 'administrator, may pin and delete messages' };
}

export function checkTopic(routing: RoutingConfig): CheckResult {
  const name = 'team topic id';
  const id = (routing.team as { topicId?: unknown }).topicId;
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
    return { name, ok: false, detail: 'team.topicId is not set in config/routing.json' };
  }
  return { name, ok: true, detail: 'set' };
}

export function checkConfidentialTopic(routing: RoutingConfig): CheckResult {
  const name = 'confidential group topic id';
  const id = (routing.sensitive as { topicId?: unknown } | undefined)?.topicId;
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
    return { name, ok: false, detail: 'sensitive.topicId is not set in config/routing.json' };
  }
  return { name, ok: true, detail: 'set' };
}

/**
 * The confidential group holds exactly the sensitive reviewers and the bot,
 * as the bot's membership guard requires before it posts there. The detail
 * gives counts only, never ids.
 */
export async function checkConfidentialMembers(api: SmokeApi, routing: RoutingConfig): Promise<CheckResult> {
  const name = 'confidential group members';
  const result = await checkGroupMembers(api, routing.sensitive!.chatId, routing.sensitiveReviewers);
  if (result.members !== result.expected) {
    return { name, ok: false, detail: `${result.members} members, expected ${result.expected} (the sensitive reviewers and the bot)` };
  }
  if (!result.ok) return { name, ok: false, detail: `${result.missingReviewers} of the sensitive reviewers not in the group` };
  return { name, ok: true, detail: `the ${result.expected - 1} sensitive reviewers and the bot, nobody else` };
}

export function checkMigrations(applied: readonly AppliedMigration[], onDisk: readonly string[]): CheckResult {
  const name = 'database migrations';
  const finished = new Set(applied.filter((m) => m.finishedAt !== null && m.rolledBackAt === null).map((m) => m.name));
  const failed = [
    ...new Set(applied.filter((m) => m.finishedAt === null && m.rolledBackAt === null).map((m) => m.name)),
  ].filter((n) => !finished.has(n));
  const disk = new Set(onDisk);
  const pending = onDisk.filter((n) => !finished.has(n) && !failed.includes(n));
  const unknown = [...finished].filter((n) => !disk.has(n));
  const problems: string[] = [];
  if (pending.length > 0) problems.push(`pending: ${pending.join(', ')}`);
  if (failed.length > 0) problems.push(`failed: ${failed.join(', ')}`);
  if (unknown.length > 0) problems.push(`applied but not in this release: ${unknown.join(', ')}`);
  if (problems.length > 0) return { name, ok: false, detail: problems.join('; ') };
  return { name, ok: true, detail: `${onDisk.length} applied, none pending` };
}

export function listMigrationDirs(path: string): string[] {
  return readdirSync(path, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function confidentialMenus(chatId: number): ExpectedMenu[] {
  return [
    { label: 'confidential group', scope: { type: 'chat', chat_id: chatId }, commands: groupCommands },
    { label: 'confidential group administrators', scope: { type: 'chat_administrators', chat_id: chatId }, commands: groupAdminCommands },
  ];
}

export function expectedMenus(routing: RoutingConfig): ExpectedMenu[] {
  const teamChat = routing.team.chatId;
  const personal = privateMenus(routing);
  const count = (role: string) => personal.filter((m) => m.role === role).length;
  const seen = { manager: 0, reviewer: 0 };
  return [
    { label: 'private chats', scope: { type: 'all_private_chats' }, commands: memberCommands },
    { label: 'team chat', scope: { type: 'chat', chat_id: teamChat }, commands: groupCommands },
    { label: 'team chat administrators', scope: { type: 'chat_administrators', chat_id: teamChat }, commands: groupAdminCommands },
    ...(routing.sensitive ? confidentialMenus(routing.sensitive.chatId) : []),
    ...personal.map((menu): ExpectedMenu => ({
      label: `${menu.role} ${(seen[menu.role] += 1)} of ${count(menu.role)}`,
      scope: { type: 'chat', chat_id: menu.chatId },
      commands: menu.commands,
    })),
  ];
}

async function guard(
  name: string,
  secrets: readonly string[],
  run: () => Promise<CheckResult | CheckResult[]>,
): Promise<CheckResult[]> {
  try {
    const result = await run();
    return Array.isArray(result) ? result : [result];
  } catch (error) {
    return [{ name, ok: false, detail: describeError(error, secrets) }];
  }
}

export async function checkMenus(api: SmokeApi, routing: RoutingConfig, secrets: readonly string[]): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const menu of expectedMenus(routing)) {
    const name = `command menu: ${menu.label}`;
    results.push(
      ...(await guard(name, secrets, async () => {
        const actual = await api.getMyCommands({ scope: menu.scope });
        if (commandsMatch(actual, menu.commands)) return { name, ok: true, detail: `${menu.commands.length} commands` };
        return { name, ok: false, detail: describeMenuDifference(actual, menu.commands) };
      })),
    );
  }
  return results;
}

export async function runSmoke(deps: SmokeDeps): Promise<CheckResult[]> {
  const { api, routing, secrets } = deps;
  const results: CheckResult[] = [];

  let botId: number | null = null;
  results.push(
    ...(await guard('getMe', secrets, async () => {
      const me = await api.getMe();
      botId = me.id;
      return { name: 'getMe', ok: true, detail: me.username ? `@${me.username}` : 'bot answered' };
    })),
  );

  results.push(
    ...(await guard('bot rights in the team chat', secrets, async () => {
      if (botId === null) {
        return { name: 'bot rights in the team chat', ok: false, detail: 'skipped, getMe failed' };
      }
      return checkBotMember(await api.getChatMember(routing.team.chatId, botId));
    })),
  );

  results.push(checkTopic(routing));

  // The confidential group, when configured: the bot's rights, the topic
  // id, and the membership guard the bot applies before posting there.
  const confidential = routing.sensitive;
  if (confidential) {
    const rights = 'bot rights in the confidential group';
    results.push(
      ...(await guard(rights, secrets, async () => {
        if (botId === null) return { name: rights, ok: false, detail: 'skipped, getMe failed' };
        return checkBotMember(await api.getChatMember(confidential.chatId, botId), rights);
      })),
    );
    results.push(checkConfidentialTopic(routing));
    results.push(...(await guard('confidential group members', secrets, () => checkConfidentialMembers(api, routing))));
  }

  results.push(...(await checkMenus(api, routing, secrets)));

  let reachable = false;
  results.push(
    ...(await guard('database reachable', secrets, async () => {
      await deps.ping();
      reachable = true;
      return { name: 'database reachable', ok: true, detail: 'answered' };
    })),
  );
  results.push(
    ...(await guard('database migrations', secrets, async () => {
      if (!reachable) return { name: 'database migrations', ok: false, detail: 'skipped, database not reachable' };
      return checkMigrations(await deps.readApplied(), deps.migrationsOnDisk());
    })),
  );
  return results;
}

async function main(): Promise<void> {
  const env = parseEnv(process.env);
  const routing = loadRouting(resolve(process.cwd(), 'config/routing.json'));
  const secrets = secretsFrom(env);
  const prisma = new PrismaClient({ log: [], errorFormat: 'minimal' });
  let results: CheckResult[];
  try {
    results = await runSmoke({
      api: new Api(env.BOT_TOKEN),
      routing,
      ping: async () => {
        await prisma.$queryRaw`SELECT 1`;
      },
      readApplied: async () => {
        const rows = await prisma.$queryRaw<MigrationRow[]>`SELECT migration_name, finished_at, rolled_back_at FROM _prisma_migrations`;
        return rows.map((row) => ({ name: row.migration_name, finishedAt: row.finished_at, rolledBackAt: row.rolled_back_at }));
      },
      migrationsOnDisk: () => listMigrationDirs(resolve(process.cwd(), 'prisma/migrations')),
      secrets,
    });
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
  for (const result of results) process.stdout.write(`${formatResult(result)}\n`);
  const failed = results.filter((r) => !r.ok).length;
  process.stdout.write(failed === 0 ? `All ${results.length} checks passed.\n` : `${failed} of ${results.length} checks failed.\n`);
  if (failed > 0) process.exitCode = 1;
}

if (typeof module !== 'undefined' && typeof require !== 'undefined' && require.main === module) {
  main().catch((error: unknown) => {
    // Config errors name paths and rules only, never values.
    const text = error instanceof ConfigError ? error.message : `smoke check failed: ${error instanceof Error ? error.name : typeof error}`;
    process.stderr.write(`${text}\n`);
    process.exit(1);
  });
}
