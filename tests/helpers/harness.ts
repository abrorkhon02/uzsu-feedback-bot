import { Writable } from 'node:stream';
import { PrismaClient } from '@prisma/client';
import { BotError } from 'grammy';
import type { Update, User } from 'grammy/types';
import { expect } from 'vitest';
import { createApp } from '../../src/app';
import { PUSH_DELAY_MS } from '../../src/services/pushes';
import { parseRouting } from '../../src/config';
import { createLogger } from '../../src/logger';
import { PrismaCaseStore } from '../../src/store/prismaStore';
import type { CaseStore } from '../../src/store/store.types';
import type { CaseType, Sentiment } from '../../src/domain/domain.types';
import { MemoryCaseStore } from './memoryStore';
import {
  BOT_INFO,
  TelegramStub,
  buttonFor,
  plainText,
  type ApiCall,
  type RepliedTo,
  TEST_TOKEN,
  groupCallback,
  groupText,
  mentionEntities,
  privateCallback,
  privateReply,
  privateText,
  user,
} from './telegram';
import type { App, AppOptions } from '../../src/app.types';
import type { BotContext } from '../../src/bot/context.types';
import type { CaseServiceOptions } from '../../src/services/caseService.types';
import type { RoutingConfig } from '../../src/config.types';
import type { Logger } from '../../src/logger.types';

export const CHATS = {
  /** The leadership group holding the "Internal Feedback" topic. */
  team: -1001000000001,
  /** The confidential group of the sensitive reviewers (routing.sensitive), when a harness configures it. */
  confidential: -1001000000077,
  /** Some other group the bot is in. */
  other: -1001000000099,
};
export const TEAM_TOPIC = 7;
export const CONFIDENTIAL_TOPIC = 11;

/** The topic of a group chat the bot works in. */
export function topicOf(chatId: number): number | undefined {
  if (chatId === CHATS.team) return TEAM_TOPIC;
  if (chatId === CHATS.confidential) return CONFIDENTIAL_TOPIC;
  return undefined;
}

export const PEOPLE = {
  manager: user(6660001, 'Rita', 'rita_manager'),
  manager2: user(6660003, 'Max', 'max_manager'),
  secGen: user(7770001, 'Sara', 'sara_secgen'),
  deputy: user(7770002, 'Dilnoza', 'dilnoza_deputy'),
  chair: user(7770003, 'Chingiz', 'chingiz_chair'),
  outsider: user(6660002, 'Otto', 'otto_outsider'),
};
export const SENSITIVE = [PEOPLE.secGen, PEOPLE.deputy, PEOPLE.chair];

export const ROUTING: RoutingConfig = parseRouting({
  team: { chatId: CHATS.team, topicId: TEAM_TOPIC },
  departments: [
    {
      key: 'OPERATIONS',
      label: 'Operations and Events',
      regions: ['Bayern', 'Hamburg-SH', 'Hessen', 'Berlin', 'Other'],
    },
    { key: 'INFOCOM', label: 'InfoCom (content and social media)' },
    { key: 'FINANCE', label: 'Finance and Cooperation' },
    { key: 'IT', label: 'IT (website, apps, Verify)' },
    { key: 'GENERAL', label: 'Office and leadership' },
  ],
  managers: [PEOPLE.manager.id, PEOPLE.manager2.id],
  sensitiveReviewers: SENSITIVE.map((u) => u.id),
  globalReviewers: [PEOPLE.chair.id],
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
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "case_cards", "case_events", "cases", "submitters", "bot_settings" CASCADE');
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
  /** Every wait the app asked for, in ms (tests never actually wait). */
  sleeps: number[];
  /** Push debounce timers the app armed and that have not run yet. */
  pushTimers: { job: () => void; ms: number }[];
  send(update: Update): Promise<void>;
}

/**
 * A bot on the offline Telegram stub. With `store`, the bot reuses that
 * store as it is (a restart); otherwise it gets a fresh, empty one.
 */
export async function createHarness(
  options: {
    caseOptions?: CaseServiceOptions;
    limits?: AppOptions['limits'];
    store?: CaseStore;
    /**
     * Configures the confidential group (routing.sensitive) at
     * CHATS.confidential, holding exactly the sensitive reviewers and the
     * bot, so it passes the membership check.
     */
    confidentialGroup?: boolean;
    /** Sets HANDOVER_BOT: the bot only points to this one. */
    handoverBot?: string;
    /** The Telegram of an earlier harness, with the messages it shows (a restart). */
    tg?: TelegramStub;
  } = {},
): Promise<Harness> {
  const logs: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      logs.push(chunk.toString());
      callback();
    },
  });
  const logger = createLogger('trace', sink);
  const store = options.store ?? (await makeStore());
  const now = { value: new Date('2026-10-03T12:34:56.000Z') };
  const routing = structuredClone(ROUTING);
  const tg = options.tg ?? new TelegramStub();
  if (options.confidentialGroup) {
    routing.sensitive = { chatId: CHATS.confidential, topicId: CONFIDENTIAL_TOPIC };
    setConfidentialMembers(tg, routing.sensitiveReviewers);
  }
  tg.background = isBoardCall;
  tg.clock = () => now.value.getTime();
  const sleeps: number[] = [];
  const pushTimers: { job: () => void; ms: number }[] = [];
  const app = createApp({
    token: TEST_TOKEN,
    routing,
    store,
    logger,
    clock: () => now.value,
    botInfo: BOT_INFO,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    transport: tg.transformer,
    schedule: (job, ms) => tg.scheduled.push({ job, ms }),
    pushSchedule: (job, ms) => pushTimers.push({ job, ms }),
    ...(options.caseOptions ? { caseOptions: options.caseOptions } : {}),
    ...(options.handoverBot ? { handoverBot: options.handoverBot } : {}),
    ...(options.limits ? { limits: options.limits } : {}),
  });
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
    // Every message the bot sent must parse as Telegram HTML.
    expect(tg.htmlErrors).toEqual([]);
    // And no inline keyboard may carry an empty row.
    expect(tg.markupErrors).toEqual([]);
  };
  return { app, tg, store, logs, logger, routing, now, sleeps, pushTimers, send };
}

/**
 * The confidential group's members as Telegram reports them: `reviewers`
 * as members, plus the bot and `extra` other people in the count.
 */
export function setConfidentialMembers(tg: TelegramStub, reviewers: readonly number[], extra = 0): void {
  const status: Record<number, string> = { [BOT_INFO.id]: 'administrator' };
  for (const id of reviewers) status[id] = 'member';
  tg.groups.set(CHATS.confidential, { count: reviewers.length + 1 + extra, status });
}

/**
 * Lets `ms` pass (the push delay by default): the clock moves on, every
 * armed push timer runs, and the pushes they start are awaited. A timer
 * that is not due yet arms itself again.
 */
export async function elapse(h: Harness, ms: number = PUSH_DELAY_MS): Promise<void> {
  h.now.value = new Date(h.now.value.getTime() + ms);
  for (const { job } of h.pushTimers.splice(0)) job();
  await h.app.pushes.settled();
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

/**
 * Presses the button with `data` on the newest message in the member's
 * chat that still shows it. Fails when no such button is on screen, so a
 * flow driven by tap() uses only buttons a member could actually press.
 */
export async function tap(h: Harness, who: User, data: string): Promise<number> {
  const message = h.tg.messageWithButton(who.id, data);
  if (!message) throw new Error(`no button ${data} on screen`);
  await h.send(privateCallback(who, buttonFor(message, data)!, message.messageId));
  return message.messageId;
}

/** Drives the member flow through the bot, from /start to Send. */
export async function submitCase(
  h: Harness,
  member: User,
  spec: CaseSpec,
  options: { beforeSend?: () => void } = {},
): Promise<Submitted> {
  await h.send(privateText(member, '/start'));
  await tap(h, member, `m:type:${spec.type}`);
  if (spec.type === 'IDEA' || spec.type === 'FEEDBACK') {
    await tap(h, member, `m:dept:${spec.department ?? 'IT'}`);
    if (spec.region) {
      const dept = ROUTING.departments.find((d) => d.key === spec.department);
      const index = dept?.regions?.indexOf(spec.region) ?? -1;
      await tap(h, member, `m:region:${index}`);
    }
  } else {
    await tap(h, member, `m:route:${spec.route ?? 'sensitive'}`);
  }
  if (spec.anonymous) {
    await tap(h, member, 'm:id:anon');
    expect(h.tg.lastShownTo(member.id)).toContain('Anonymous case: what this means');
    await tap(h, member, 'm:anonok');
  } else {
    await tap(h, member, 'm:id:named');
  }
  if (spec.type === 'FEEDBACK') {
    await tap(h, member, `m:sent:${spec.sentiment ?? 'POSITIVE'}`);
  }
  await h.send(privateText(member, spec.body));
  if (spec.type === 'IDEA') await h.send(privateText(member, spec.solution ?? 'A solution.'));
  expect(h.tg.lastShownTo(member.id)).toContain('Please check your case before sending');
  options.beforeSend?.();
  const before = h.tg.textsTo(member.id).length;
  await tap(h, member, 'm:send');

  // Only messages sent for this submission; a short menu message follows the confirmation.
  const confirmation = h.tg.textsTo(member.id).slice(before).find((t) => / was sent\.\n/.test(t)) ?? '';
  const reference = /UZ-[0-9A-Z]{4}/.exec(confirmation)?.[0];
  const key = /[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}/.exec(confirmation)?.[0];
  if (!reference || !key) throw new Error(`no reference or key in: ${confirmation}`);
  const record = await h.store.findCaseByReference(reference);
  if (!record) throw new Error('case not stored');
  return { reference, key, caseId: record.id };
}

/**
 * A reviewer action button pressed on the card message recorded for the
 * presser's copy: the team card, the presser's own private copy, or else
 * the card in the confidential group.
 */
export async function press(h: Harness, who: User, action: string, caseId: string): Promise<void> {
  const record = await h.store.findCaseById(caseId);
  const cards = await h.store.listCards(caseId);
  const groupCard = cards.find((c) => c.kind === 'SENSITIVE_CARD');
  if (record?.routeKey === 'team') {
    // The button is on the card's own message, so a prompt can reply to it.
    const card = cards.find((c) => c.chatId === CHATS.team);
    await h.send(groupCallback(who, CHATS.team, `r:${action}:${caseId}`, TEAM_TOPIC, card?.messageId ?? undefined));
  } else if (groupCard && !cards.some((c) => c.chatId === who.id)) {
    await pressInGroup(h, who, action, caseId);
  } else {
    // The button is on the presser's own card message (a made-up id when they have none).
    const card = (await h.store.listCards(caseId)).find((c) => c.chatId === who.id);
    await h.send(privateCallback(who, `r:${action}:${caseId}`, card?.messageId ?? undefined));
  }
}

/** A reviewer action button pressed on the card in the confidential group. */
export async function pressInGroup(h: Harness, who: User, action: string, caseId: string): Promise<void> {
  const card = (await h.store.listCards(caseId)).find((c) => c.kind === 'SENSITIVE_CARD');
  await h.send(groupCallback(who, CHATS.confidential, `r:${action}:${caseId}`, CONFIDENTIAL_TOPIC, card?.messageId ?? undefined));
}

/**
 * The newest forced-reply prompt the bot sent to `who`: in their private
 * chat (sensitive and global cases), or in a group topic (the team topic,
 * or the confidential group) with a text mention of them.
 */
export function lastPromptFor(h: Harness, who: User): ApiCall {
  const marker = 'reply to this message with';
  const mention = `tg://user?id=${who.id}`;
  const prompt = h.tg.calls
    .filter((c) => c.method === 'sendMessage' && !c.failed)
    .filter((c) => {
      const text = String(c.payload.text);
      if (!text.toLowerCase().includes(marker)) return false;
      if (c.payload.chat_id === who.id) return true;
      return topicOf(c.payload.chat_id as number) !== undefined && text.includes(mention);
    })
    .at(-1);
  if (!prompt) throw new Error('no prompt was sent to this reviewer');
  return prompt;
}

/**
 * Answers the last forced-reply prompt the bot sent to `who`. Returns the
 * message id of the answer.
 */
export async function answerPrompt(h: Harness, who: User, text: string | null, prompt = lastPromptFor(h, who)): Promise<number> {
  const replyTo = repliedTo(prompt);
  const chatId = prompt.payload.chat_id as number;
  const topic = topicOf(chatId);
  const update = topic !== undefined ? groupText(who, chatId, text, { replyTo, threadId: topic }) : privateReply(who, text, replyTo);
  await h.send(update);
  return update.message!.message_id;
}

/** A sent bot message as a reply sees it: plain text, date and mention entities, as Telegram returns them. */
export function repliedTo(call: ApiCall): RepliedTo {
  const html = String(call.payload.text);
  return { messageId: call.messageId!, text: plainText(html), date: call.date ?? 0, entities: mentionEntities(html) };
}

/** Presses a text action (impl, decl, reply, note) and answers its prompt. */
export async function act(h: Harness, who: User, action: string, caseId: string, text: string): Promise<void> {
  await press(h, who, action, caseId);
  await answerPrompt(h, who, text);
}

/**
 * A call that posts, edits or pins the open-cases board. The stub keeps
 * these out of `calls`, so card tests see cards only; board tests read them
 * with boardCalls().
 */
export function isBoardCall(call: ApiCall): boolean {
  if (call.method === 'pinChatMessage') return true;
  if (call.method !== 'sendMessage' && call.method !== 'editMessageText') return false;
  const text = call.payload.text;
  return typeof text === 'string' && plainText(text).startsWith('📋 Open cases');
}

/** Board calls, failed attempts included (each has `failed`). */
export function boardCalls(h: Harness): ApiCall[] {
  return h.tg.allCalls.filter(isBoardCall);
}

/** Messages the bot sent to the team chat (delivered, any topic; the board excluded). */
export function teamMessages(h: Harness) {
  return h.tg.messagesTo(CHATS.team);
}

/** Card messages (with action buttons) delivered to a chat. */
export function cardsTo(h: Harness, chatId: number) {
  return h.tg.messagesTo(chatId).filter((c) => {
    const markup = c.payload.reply_markup as { inline_keyboard?: { callback_data?: string }[][] } | undefined;
    return markup?.inline_keyboard?.flat().some((b) => b.callback_data?.startsWith('r:')) ?? false;
  });
}

/**
 * A case reference as rendered in the team chat: a link to the case's live
 * team card message (https://t.me/c/<chat id without -100>/<topic>/<message>).
 */
export async function teamCardLinkHtml(h: Harness, caseId: string, reference: string): Promise<string> {
  return groupCardLinkHtml(h, caseId, reference, CHATS.team);
}

/** A case reference as rendered in a group: a link to the case's live card message in that group. */
export async function groupCardLinkHtml(h: Harness, caseId: string, reference: string, chatId: number): Promise<string> {
  const card = (await h.store.listCards(caseId)).find((c) => c.kind !== 'DM_CARD' && c.chatId === chatId);
  if (!card?.messageId) throw new Error('no live group card');
  const internal = String(chatId).replace(/^-100/, '');
  return `<a href="https://t.me/c/${internal}/${card.threadId}/${card.messageId}">${reference}</a>`;
}
