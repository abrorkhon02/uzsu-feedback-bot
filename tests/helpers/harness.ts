import { Writable } from 'node:stream';
import { PrismaClient } from '@prisma/client';
import { BotError } from 'grammy';
import type { Update, User } from 'grammy/types';
import { expect } from 'vitest';
import { createApp, type App } from '../../src/app';
import type { BotContext } from '../../src/bot/context';
import { parseRouting, type RoutingConfig } from '../../src/config';
import type { CaseServiceOptions } from '../../src/services/caseService';
import { createLogger, type Logger } from '../../src/logger';
import { PrismaCaseStore } from '../../src/store/prismaStore';
import type { CaseStore } from '../../src/store/types';
import type { CaseType, Sentiment } from '../../src/domain/types';
import { MemoryCaseStore } from './memoryStore';
import { BOT_INFO, TelegramStub, TEST_TOKEN, privateCallback, privateText } from './telegram';

export const CHATS = {
  operations: -1001000000001,
  infocom: -1001000000002,
  shared: -1001000000003, // FINANCE, IT and GENERAL share one forum group.
  sensitive: -1001000000009,
  global: -1001000000010,
};

export const ROUTING: RoutingConfig = parseRouting({
  departments: [
    {
      key: 'OPERATIONS',
      label: 'Operations and Events',
      chatId: CHATS.operations,
      regions: ['Bayern', 'Hamburg-SH', 'Hessen', 'Berlin', 'Other'],
    },
    { key: 'INFOCOM', label: 'InfoCom (content and social media)', chatId: CHATS.infocom },
    { key: 'FINANCE', label: 'Finance and Cooperation', chatId: CHATS.shared, topicId: 11 },
    { key: 'IT', label: 'IT (website, apps, Verify)', chatId: CHATS.shared, topicId: 12 },
    { key: 'GENERAL', label: 'Office and leadership', chatId: CHATS.shared, topicId: 13 },
  ],
  sensitive: { chatId: CHATS.sensitive },
  global: { chatId: CHATS.global },
  privacyContact: 'privacy@example.org',
});

let sharedPrisma: PrismaClient | null = null;

export function usingPrisma(): boolean {
  return process.env.TEST_STORE === 'prisma';
}

export function testPrisma(): PrismaClient {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL is required for database tests');
  sharedPrisma ??= new PrismaClient({ datasourceUrl: url, log: [] });
  return sharedPrisma;
}

/** Empties every table. Only ever pointed at the throwaway test database. */
export async function truncateAll(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "case_events", "cases", "submitters" CASCADE');
}

async function makeStore(): Promise<CaseStore> {
  if (!usingPrisma()) return new MemoryCaseStore();
  const prisma = testPrisma();
  await truncateAll(prisma);
  return new PrismaCaseStore(prisma);
}

export interface Harness {
  app: App;
  tg: TelegramStub;
  store: CaseStore;
  logs: string[];
  logger: Logger;
  /** This harness's own copy of the routing config, safe to change. */
  routing: RoutingConfig;
  now: { value: Date };
  send(update: Update): Promise<void>;
}

export async function createHarness(options: { caseOptions?: CaseServiceOptions } = {}): Promise<Harness> {
  const logs: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      logs.push(chunk.toString());
      callback();
    },
  });
  const logger = createLogger('trace', sink);
  const store = await makeStore();
  const now = { value: new Date('2026-10-03T12:34:56.000Z') };
  const routing = structuredClone(ROUTING);
  const app = createApp({
    token: TEST_TOKEN,
    routing,
    store,
    logger,
    clock: () => now.value,
    botInfo: BOT_INFO,
    sleep: () => Promise.resolve(),
    ...(options.caseOptions ? { caseOptions: options.caseOptions } : {}),
  });
  const tg = new TelegramStub();
  app.bot.api.config.use(tg.transformer);
  // bot.handleUpdate rethrows middleware errors; the polling loop of
  // bot.start() hands them to the installed error handler instead. The
  // harness does the same, so tests exercise the production handler.
  // Each API call is tagged with the user whose update caused it, so tests
  // can tell direct responses from messages the bot sent on its own.
  const send = async (update: Update): Promise<void> => {
    tg.origin = update.message?.from?.id ?? update.callback_query?.from.id ?? null;
    try {
      await app.bot.handleUpdate(update);
    } catch (error) {
      if (error instanceof BotError) await app.bot.errorHandler(error as BotError<BotContext>);
      else throw error;
    } finally {
      tg.origin = null;
    }
  };
  return { app, tg, store, logs, logger, routing, now, send };
}

export interface CaseSpec {
  type: CaseType;
  anonymous: boolean;
  department?: string;
  region?: string;
  route?: 'sensitive' | 'global';
  sentiment?: Sentiment;
  body: string;
  solution?: string;
}

export interface Submitted {
  reference: string;
  key: string;
  caseId: string;
}

/** Drives the member flow through the bot, from /start to Send. */
export async function submitCase(
  h: Harness,
  member: User,
  spec: CaseSpec,
  options: { beforeSend?: () => void } = {},
): Promise<Submitted> {
  await h.send(privateText(member, '/start'));
  await h.send(privateCallback(member, 'm:new'));
  await h.send(privateCallback(member, `m:type:${spec.type}`));
  if (spec.type === 'IDEA' || spec.type === 'FEEDBACK') {
    await h.send(privateCallback(member, `m:dept:${spec.department ?? 'IT'}`));
    if (spec.region) {
      const dept = ROUTING.departments.find((d) => d.key === spec.department);
      const index = dept?.regions?.indexOf(spec.region) ?? -1;
      await h.send(privateCallback(member, `m:region:${index}`));
    }
  } else {
    await h.send(privateCallback(member, `m:route:${spec.route ?? 'sensitive'}`));
  }
  if (spec.anonymous) {
    await h.send(privateCallback(member, 'm:id:anon'));
    expect(h.tg.lastTextTo(member.id)).toContain('Anonymous case: what this means');
    await h.send(privateCallback(member, 'm:anonok'));
  } else {
    await h.send(privateCallback(member, 'm:id:named'));
  }
  if (spec.type === 'FEEDBACK') {
    await h.send(privateCallback(member, `m:sent:${spec.sentiment ?? 'POSITIVE'}`));
  }
  await h.send(privateText(member, spec.body));
  if (spec.type === 'IDEA') await h.send(privateText(member, spec.solution ?? 'A solution.'));
  expect(h.tg.lastTextTo(member.id)).toContain('Please check your case before sending');
  options.beforeSend?.();
  await h.send(privateCallback(member, 'm:send'));

  const confirmation = h.tg.lastTextTo(member.id);
  const reference = /UZ-[0-9A-Z]{4}/.exec(confirmation)?.[0];
  const key = /[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}/.exec(confirmation)?.[0];
  if (!reference || !key) throw new Error(`no reference or key in: ${confirmation}`);
  const record = await h.store.findCaseByReference(reference);
  if (!record) throw new Error('case not stored');
  return { reference, key, caseId: record.id };
}
