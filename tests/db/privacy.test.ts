import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CHATS,
  CONFIDENTIAL_TOPIC,
  PEOPLE,
  SENSITIVE,
  TEAM_TOPIC,
  act,
  answerPrompt,
  boardCalls,
  cardsTo,
  createHarness,
  elapse,
  press,
  pressInGroup,
  setConfidentialMembers,
  submitCase,
  tap,
  teamMessages,
  testPrisma,
  type Harness,
} from '../helpers/harness';
import { groupText, plainText, privateCallback, privateMedia, privateText, user } from '../helpers/telegram';

// The anonymity guarantee, tested end to end against PostgreSQL: after
// anonymous submissions and every submitter action on them, no column of
// any table and no log line holds the sender's Telegram id, username, first
// name or last name, and no time of day is stored for the cases or the
// submitter's events. The bot never sends anything to the sender's chat
// except direct answers to the sender's own messages and button presses.
// An anonymous case about a person reaches only the sensitive reviewers'
// private chats, and nothing of it reaches the team chat.

const PROBE_ID = 987654321987;
const PROBE_USERNAME = 'zq_probe_anon_user';
const PROBE_FIRST_NAME = 'Zebulonquist';
const PROBE_LAST_NAME = 'Quaxwellington';
const probe = user(PROBE_ID, PROBE_FIRST_NAME, PROBE_USERNAME, PROBE_LAST_NAME);
const NEEDLES = [String(PROBE_ID), PROBE_USERNAME, PROBE_FIRST_NAME, PROBE_LAST_NAME];

const reviewer = PEOPLE.manager;
const { deputy, chair } = PEOPLE;
const nora = user(5550077, 'Nora', 'nora_named');

interface Column {
  table_name: string;
  column_name: string;
  data_type: string;
}

interface Hit {
  table: string;
  column: string;
  needle: string;
}

async function publicColumns(prisma: PrismaClient): Promise<Column[]> {
  return prisma.$queryRaw<Column[]>`
    SELECT table_name::text, column_name::text, data_type::text
    FROM information_schema.columns
    WHERE table_schema = 'public'
    ORDER BY table_name, ordinal_position`;
}

const quote = (identifier: string) => `"${identifier.replace(/"/g, '""')}"`;

/**
 * Searches every column of every table in the public schema, cast to text,
 * for each needle. This covers text, varchar, char, bigint, numeric and
 * integer columns and every other type as well.
 */
async function scanDatabase(prisma: PrismaClient, needles: readonly string[] = NEEDLES): Promise<{ hits: Hit[]; columns: Column[] }> {
  const columns = await publicColumns(prisma);
  const hits: Hit[] = [];
  for (const column of columns) {
    for (const needle of needles) {
      const rows = await prisma.$queryRawUnsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM ${quote(column.table_name)} WHERE ${quote(column.column_name)}::text ILIKE '%' || $1 || '%'`,
        needle,
      );
      if ((rows[0]?.n ?? 0) > 0) hits.push({ table: column.table_name, column: column.column_name, needle });
    }
  }
  return { hits, columns };
}

function scanLogs(logs: string[], needles: readonly string[] = NEEDLES): string[] {
  const all = logs.join('').toLowerCase();
  return needles.filter((needle) => all.includes(needle.toLowerCase()));
}

let h: Harness;
let prisma: PrismaClient;

beforeEach(async () => {
  h = await createHarness();
  prisma = testPrisma();
});

afterAll(async () => {
  await testPrisma().$disconnect();
});

/** Every API call aimed at the probe's chat that the probe did not cause. */
function unpromptedCallsToProbe() {
  return h.tg.allCalls.filter((c) => c.payload.chat_id === PROBE_ID && c.origin !== PROBE_ID);
}

/** Every API call aimed at the team chat that mentions a case reference (the board included). */
function teamCallsMentioning(reference: string) {
  return h.tg.allCalls.filter((c) => c.payload.chat_id === CHATS.team && JSON.stringify(c.payload).includes(reference));
}

async function withdraw(key: string): Promise<void> {
  await h.send(privateText(probe, `/status ${key}`));
  await tap(h, probe, 'm:withdraw');
  await tap(h, probe, 'm:withdraw:yes');
}

async function assertNoTimeOfDay(caseId: string, columns: Column[]): Promise<void> {
  const caseRow = await prisma.$queryRaw<{ submitted_at: Date | null; submitter_id: string | null }[]>`
    SELECT submitted_at, submitter_id FROM cases WHERE id = ${caseId}::uuid`;
  expect(caseRow).toEqual([{ submitted_at: null, submitter_id: null }]);
  const caseTimeColumns = columns.filter((c) => c.table_name === 'cases' && /^time/.test(c.data_type));
  for (const column of caseTimeColumns) {
    const rows = await prisma.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM cases WHERE id = $1::uuid AND ${quote(column.column_name)} IS NOT NULL`,
      caseId,
    );
    expect(rows[0]!.n).toBe(0);
  }
  const submitterEvents = await prisma.$queryRaw<{ occurred_at: Date | null; actor_reviewer_id: bigint | null; push_pending: boolean }[]>`
    SELECT occurred_at, actor_reviewer_id, push_pending FROM case_events
    WHERE case_id = ${caseId}::uuid AND kind IN ('SUBMITTER_ADDITION', 'WITHDRAWN')`;
  expect(submitterEvents.length).toBeGreaterThan(0);
  for (const event of submitterEvents) {
    expect(event).toEqual({ occurred_at: null, actor_reviewer_id: null, push_pending: false });
  }
  const pushes = await prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM case_events WHERE case_id = ${caseId}::uuid AND push_pending`;
  expect(pushes[0]!.n).toBe(0);
}

describe('anonymity guarantee', () => {
  it('stores, logs and pushes nothing that identifies an anonymous submitter', async () => {
    // Case A: an anonymous idea with a solution, in a department with a region.
    const caseA = await submitCase(h, probe, {
      type: 'IDEA',
      department: 'OPERATIONS',
      region: 'Bayern',
      anonymous: true,
      body: 'Event registration closes too early.',
      solution: 'Keep it open until the day before.',
    });
    // Case B: withdrawn right after sending.
    const caseB = await submitCase(h, probe, {
      type: 'PERSON',
      route: 'sensitive',
      anonymous: true,
      body: 'A discussion at the last meeting became hostile.',
    });
    await withdraw(caseB.key);
    // Case C: closed by a reviewer, later removed by retention.
    const caseC = await submitCase(h, probe, {
      type: 'FEEDBACK',
      department: 'INFOCOM',
      sentiment: 'NEGATIVE',
      anonymous: true,
      body: 'The newsletter arrived twice.',
    });
    // Case D: an anonymous case about a person, for the sensitive reviewers only.
    const caseD = await submitCase(h, probe, {
      type: 'PERSON',
      route: 'sensitive',
      anonymous: true,
      body: 'A volunteer was treated unfairly at the last event.',
    });
    // A named control case from another member.
    const caseN = await submitCase(h, nora, {
      type: 'COMPLIANCE',
      route: 'global',
      anonymous: false,
      body: 'A named concern for the push retry.',
    });

    // Add detail and check status on case A.
    await h.send(privateText(probe, `/status ${caseA.key}`));
    await tap(h, probe, 'm:detail');
    await h.send(privateText(probe, 'It happened at the Munich event.'));
    await h.send(privateText(probe, `/status ${caseA.key}`));
    expect(h.tg.lastTextTo(PROBE_ID)).toContain(`Case ${caseA.reference}`);

    // A failing Telegram call whose error text quotes the sender reaches the
    // error handler and is logged by name and code only.
    h.tg.failNext('sendMessage', 400, `Bad Request: chat ${PROBE_ID} (${PROBE_USERNAME} ${PROBE_LAST_NAME}) not found`);
    await h.send(privateMedia(probe, 'photo'));

    // /myid answers the probe but is neither stored nor logged.
    await h.send(privateText(probe, '/myid'));
    expect(h.tg.lastTextTo(PROBE_ID)).toContain(`Your Telegram id is ${PROBE_ID}.`);

    // Delivered immediately, and only to the correct destinations, with no
    // batch run: A and C (and A's detail) in the team topic; B, D in the
    // private chats of the three sensitive reviewers only.
    expect(teamMessages(h).every((c) => c.payload.message_thread_id === TEAM_TOPIC)).toBe(true);
    expect(cardsTo(h, CHATS.team).map((c) => plainText(String(c.payload.text)).split(' | ')[0])).toEqual([
      caseA.reference,
      caseC.reference,
    ]);
    expect(h.tg.textsTo(CHATS.team).filter((t) => t.includes('It happened at the Munich event.'))).toHaveLength(1);
    for (const r of SENSITIVE) {
      const dms = cardsTo(h, r.id).map((c) => plainText(String(c.payload.text)));
      // The chair also holds the named control case N (global route).
      const expected = r.id === chair.id ? [caseB.reference, caseD.reference, caseN.reference] : [caseB.reference, caseD.reference];
      expect(dms.map((t) => t.split(' | ')[0])).toEqual(expected);
      for (const text of h.tg.textsTo(r.id)) for (const needle of NEEDLES) expect(text).not.toContain(needle);
      expect(h.tg.textsTo(r.id)).toContain(`${caseB.reference} was withdrawn by the submitter.`);
    }
    for (const r of [reviewer, PEOPLE.manager2]) expect(h.tg.messagesTo(r.id)).toEqual([]);
    for (const ref of [caseB.reference, caseD.reference]) expect(teamCallsMentioning(ref)).toEqual([]);
    expect((await h.store.findCaseById(caseB.caseId))!.status).toBe('WITHDRAWN');
    for (const id of [caseA.caseId, caseB.caseId, caseC.caseId, caseD.caseId]) {
      expect((await h.store.findCaseById(id))!.deliveryPending).toBe(false);
    }

    // Reviewer actions: Seen, a public reply and an internal note on A;
    // closure of C with a result.
    await press(h, reviewer, 'seen', caseA.caseId);
    await act(h, reviewer, 'reply', caseA.caseId, 'Thanks, we will look at the deadline.');
    await act(h, reviewer, 'note', caseA.caseId, 'Ask the Bayern lead.');
    await act(h, reviewer, 'impl', caseC.caseId, 'Duplicate sending fixed.');
    expect((await h.store.findCaseById(caseC.caseId))!.status).toBe('IMPLEMENTED');

    // Case D: a sensitive reviewer acts in her private chat; the probe adds
    // detail, delivered to the reviewers' private chats at once. The chair's
    // copy fails twice (immediate send and first retry) and stays pending
    // for that copy only.
    await press(h, deputy, 'seen', caseD.caseId);
    await act(h, deputy, 'note', caseD.caseId, 'Talk to the event lead.');
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', chair.id, 'It was the second evening.');
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', chair.id, 'It was the second evening.');
    await h.send(privateText(probe, `/status ${caseD.key}`));
    await tap(h, probe, 'm:detail');
    await h.send(privateText(probe, 'It was the second evening.'));

    // A failed push to the named control member (sent after the push delay), retried by the batch.
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', nora.id);
    await press(h, chair, 'seen', caseN.caseId);
    await elapse(h);
    expect(await h.store.listPushPending()).toHaveLength(1);

    for (const r of [PEOPLE.secGen, deputy]) {
      expect(h.tg.lastTextTo(r.id)).toBe(`Added detail on ${caseD.reference} (anonymous, 3 Oct 2026):\n\nIt was the second evening.`);
    }
    expect(teamCallsMentioning('It was the second evening.')).toEqual([]);

    // Case A is withdrawn after delivery; it applies at once.
    await withdraw(caseA.key);
    expect((await h.store.findCaseById(caseA.caseId))!.status).toBe('WITHDRAWN');
    expect(h.tg.lastTextTo(CHATS.team)).toBe(`${caseA.reference} was withdrawn by the submitter.`);

    // The hourly job only retries: the push to the named member, and the
    // chair's notice (which fails once more here).
    const second = await h.app.delivery.runBatch();
    expect(second).toMatchObject({ cards: 0, withdrawals: 0, additions: 0, pushes: 1, notices: 0 });
    expect(h.tg.textsTo(chair.id).join('\n')).not.toContain('It was the second evening.');
    const pendingNotices = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM case_card_notices WHERE delivery_pending`;
    expect(pendingNotices[0]!.n).toBe(1);
    expect((await scanDatabase(prisma)).hits).toEqual([]);
    // The access keys, sent once with a copy button, are stored only as hashes.
    const keys = [caseA, caseB, caseC, caseD, caseN].flatMap((c) => [c.key, c.key.replace(/-/g, '')]);
    expect((await scanDatabase(prisma, keys)).hits).toEqual([]);

    // My cases: a member with only anonymous cases sees the empty state.
    // No query links the cases to the sender: the lookup by Telegram id
    // matches submitter rows, and anonymous cases have none.
    expect(await h.store.listNamedCasesOf(PROBE_ID, 0, 100)).toEqual({ total: 0, records: [] });
    const submitterRows = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM cases c JOIN submitters s ON s.id = c.submitter_id
      WHERE c.id IN (${caseA.caseId}::uuid, ${caseB.caseId}::uuid, ${caseC.caseId}::uuid, ${caseD.caseId}::uuid)`;
    expect(submitterRows[0]!.n).toBe(0);
    await h.send(privateText(probe, '/mycases'));
    expect(h.tg.lastTextTo(PROBE_ID)).toBe(
      'You have no cases sent with your name. Anonymous cases are never listed here: check them with their access key.',
    );
    // A case link to their own anonymous case opens only the key prompt.
    await h.send(privateText(probe, `/start case_${caseA.reference}`));
    expect(h.tg.lastTextTo(PROBE_ID)).toBe('Send your private access key, for example K7QF-2M9X-H4TR-8WPD.');
    // Opening an anonymous case by its id is refused like an unknown case.
    const sentToProbe = h.tg.messagesTo(PROBE_ID).length;
    await h.send(privateCallback(probe, `m:mine:c:${caseA.caseId}`));
    expect(h.tg.calls.filter((c) => c.method === 'answerCallbackQuery').at(-1)!.payload.text).toBe('Case not found');
    expect(h.tg.messagesTo(PROBE_ID)).toHaveLength(sentToProbe);
    expect(await h.app.delivery.runBatch()).toMatchObject({ notices: 1, additions: 0 });
    for (const r of SENSITIVE) {
      expect(h.tg.textsTo(r.id).filter((t) => t.includes('It was the second evening.'))).toHaveLength(1);
    }
    await act(h, deputy, 'decl', caseD.caseId, 'Resolved in a conversation.');
    expect((await h.store.findCaseById(caseA.caseId))!.status).toBe('WITHDRAWN');
    expect(h.tg.textsTo(nora.id).some((t) => t.startsWith('Update on your case'))).toBe(true);

    // Nothing reached the probe's chat except answers to its own updates.
    expect(unpromptedCallsToProbe()).toEqual([]);
    expect(h.tg.calls.some((c) => c.payload.chat_id === PROBE_ID && c.origin === PROBE_ID)).toBe(true);

    // Every event has its place in the history and nothing is left pending.
    for (const id of [caseA.caseId, caseB.caseId, caseD.caseId]) {
      const events = await h.store.listEvents(id);
      expect(events.map((e) => e.seq)).toEqual(events.map((_e, i) => i + 1));
      expect(events.every((e) => !e.deliveryPending)).toBe(true);
    }

    // Settings rows exist for the team chat and a reviewer's private chat, so the scan covers bot_settings too.
    await h.app.settings.setQuiet(CHATS.team, true);
    await h.app.settings.setQuiet(CHATS.team, false);
    await h.send(privateText(reviewer, '/shutup'));
    await h.send(privateText(reviewer, '/takeanap'));
    await h.send(privateText(reviewer, '/wakeup'));
    // The switches are not the probe's: they store nothing keyed to a member's chat.
    for (const text of ['/shutup', '/takeanap', '/shh', '/vibecheck']) await h.send(privateText(probe, text));
    expect(await h.app.settings.isQuiet(PROBE_ID)).toBe(false);

    // Database scan: every column of every table.
    const { hits, columns } = await scanDatabase(prisma);
    const types = new Set(columns.map((c) => c.data_type));
    for (const t of ['text', 'character varying', 'bigint']) expect(types.has(t)).toBe(true);
    expect(new Set(columns.map((c) => c.table_name))).toEqual(
      new Set([
        '_prisma_migrations',
        'bot_settings',
        'case_card_notices',
        'case_cards',
        'case_events',
        'cases',
        'submitters',
      ]),
    );
    expect(hits).toEqual([]);
    const settingRows = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM bot_settings`;
    expect(settingRows[0]!.n).toBeGreaterThan(0);
    // The scan covered real notice rows: details and relays owed to copies.
    const noticeRows = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM case_card_notices`;
    expect(noticeRows[0]!.n).toBeGreaterThan(0);

    // The team chat never received anything of the person cases.
    // No confidential reference in any team chat message, the board and its links included.
    for (const ref of [caseB.reference, caseD.reference, caseN.reference]) expect(teamCallsMentioning(ref)).toEqual([]);
    expect(teamCallsMentioning('A volunteer was treated unfairly')).toEqual([]);
    expect(teamCallsMentioning('It was the second evening.')).toEqual([]);
    const dCopies = await h.store.listCards(caseD.caseId);
    expect(dCopies.map((c) => [c.kind, c.chatId]).sort()).toEqual(SENSITIVE.map((r) => ['DM_CARD', r.id]).sort());

    // No time of day for the anonymous cases or the submitter's events.
    for (const id of [caseA.caseId, caseB.caseId, caseD.caseId]) await assertNoTimeOfDay(id, columns);
    const caseCRow = await prisma.$queryRaw<{ submitted_at: Date | null; submitter_id: string | null }[]>`
      SELECT submitted_at, submitter_id FROM cases WHERE id = ${caseC.caseId}::uuid`;
    expect(caseCRow).toEqual([{ submitted_at: null, submitter_id: null }]);
    const timeColumns = columns.filter(
      (c) => (c.table_name === 'cases' || c.table_name === 'case_events') && /^time/.test(c.data_type),
    );
    expect(timeColumns.map((c) => `${c.table_name}.${c.column_name}`).sort()).toEqual([
      'case_events.occurred_at',
      'cases.submitted_at',
    ]);
    expect(columns.filter((c) => /_on$/.test(c.column_name)).every((c) => c.data_type === 'date')).toBe(true);

    // Reviewer actions keep a full timestamp and the reviewer's id.
    const reviewerEvents = await prisma.$queryRaw<{ occurred_at: Date | null; actor_reviewer_id: bigint }[]>`
      SELECT occurred_at, actor_reviewer_id FROM case_events
      WHERE case_id = ${caseA.caseId}::uuid AND kind IN ('STATUS_CHANGE', 'PUBLIC_REPLY', 'INTERNAL_NOTE')`;
    expect(reviewerEvents).toHaveLength(3);
    for (const event of reviewerEvents) {
      expect(event.occurred_at).not.toBeNull();
      expect(Number(event.actor_reviewer_id)).toBe(reviewer.id);
    }

    // Retention a year later removes the closed anonymous cases and every
    // card copy: two in the team topic (A, C), three private-chat copies
    // each for B and D.
    h.now.value = new Date('2027-10-03T12:00:00.000Z');
    const beforeRetention = h.tg.calls.length;
    expect(await h.app.runRetention()).toBe(4);
    expect(h.tg.calls.slice(beforeRetention).filter((c) => c.method === 'deleteMessage')).toHaveLength(8);
    for (const id of [caseA.caseId, caseB.caseId, caseC.caseId, caseD.caseId]) expect(await h.store.findCaseById(id)).toBeNull();
    expect(await h.store.findCaseById(caseN.caseId)).not.toBeNull();
    expect((await scanDatabase(prisma)).hits).toEqual([]);
    expect(unpromptedCallsToProbe()).toEqual([]);

    // The open-cases board: posted, pinned and edited, it lists the
    // anonymous team case and never the submitter or a confidential case.
    const board = boardCalls(h).filter((c) => !c.failed && typeof c.payload.text === 'string');
    expect(board.length).toBeGreaterThan(1);
    expect(boardCalls(h).some((c) => c.method === 'pinChatMessage')).toBe(true);
    expect(board.some((c) => String(c.payload.text).includes(caseA.reference))).toBe(true);
    for (const call of board) {
      const text = JSON.stringify(call.payload);
      for (const needle of NEEDLES) expect(text).not.toContain(needle);
      for (const ref of [caseB.reference, caseD.reference]) expect(text).not.toContain(ref);
    }

    // Log scan: everything the logger emitted during the test.
    const logs = h.logs.join('');
    for (const marker of ['batch retried', '"name":"GrammyError","code":400', 'push_failed', 'retention run']) {
      expect(logs).toContain(marker);
    }
    expect(scanLogs(h.logs)).toEqual([]);
    expect(scanLogs(h.logs, keys)).toEqual([]);
  });

  it('control: the same scans find the sender after a NAMED submission', async () => {
    await submitCase(h, probe, {
      type: 'PERSON',
      route: 'sensitive',
      anonymous: false,
      body: 'A named description of a situation.',
    });

    const { hits } = await scanDatabase(prisma);
    const found = hits.map((hit) => `${hit.table}.${hit.column}:${hit.needle}`).sort();
    expect(found).toEqual(
      [
        `submitters.chat_id:${PROBE_ID}`,
        `submitters.display_name:${PROBE_FIRST_NAME}`,
        `submitters.display_name:${PROBE_LAST_NAME}`,
        `submitters.telegram_user_id:${PROBE_ID}`,
        `submitters.username:${PROBE_USERNAME}`,
      ].sort(),
    );

    // A named case is pushed to: the unprompted-message check sees it.
    const result = await h.store.listPendingCaseIds();
    expect(result).toEqual([]);
    const caseId = (await prisma.case.findFirstOrThrow()).id;
    await press(h, deputy, 'seen', caseId);
    await elapse(h);
    expect(unpromptedCallsToProbe()).toHaveLength(1);

    // The bot still never logs identities for named cases.
    expect(scanLogs(h.logs)).toEqual([]);
    // The log scan itself detects a value once one is written.
    h.logger.info({ planted: NEEDLES.join(' ') }, 'control');
    expect(scanLogs(h.logs)).toEqual(NEEDLES);
  });

  it('with a confidential group: no team-chat payload holds a confidential case, and the group holds no team case', async () => {
    h = await createHarness({ confidentialGroup: true });
    // An anonymous team idea, an anonymous confidential case in the group,
    // a named global case, and a confidential case sent privately while the
    // group fails its membership check.
    const team = await submitCase(h, probe, {
      type: 'IDEA',
      department: 'IT',
      anonymous: true,
      body: 'Team body ZQTEAM.',
      solution: 'Team solution ZQTEAM.',
    });
    const inGroup = await submitCase(h, probe, { type: 'PERSON', route: 'sensitive', anonymous: true, body: 'Group body ZQCONF.' });
    const global = await submitCase(h, nora, { type: 'COMPLIANCE', route: 'global', anonymous: false, body: 'Global body ZQGLOB.' });

    await act(h, reviewer, 'note', team.caseId, 'Team note ZQTEAM.');
    await pressInGroup(h, deputy, 'reply', inGroup.caseId);
    await answerPrompt(h, deputy, 'Group reply ZQCONF.');
    await h.send(groupText(reviewer, CHATS.team, '/whatsup', { threadId: TEAM_TOPIC }));
    await h.send(groupText(deputy, CHATS.confidential, '/whatsup', { threadId: CONFIDENTIAL_TOPIC }));
    await h.send(groupText(reviewer, CHATS.team, `/case ${inGroup.reference}`, { threadId: TEAM_TOPIC }));
    await h.send(groupText(deputy, CHATS.confidential, `/case ${team.reference}`, { threadId: CONFIDENTIAL_TOPIC }));

    setConfidentialMembers(h.tg, h.routing.sensitiveReviewers, 1);
    h.now.value = new Date(h.now.value.getTime() + 61_000);
    const privately = await submitCase(h, probe, { type: 'COMPLIANCE', route: 'sensitive', anonymous: true, body: 'Private body ZQCONF.' });
    await h.send(privateText(probe, `/status ${inGroup.key}`));
    await tap(h, probe, 'm:detail');
    await h.send(privateText(probe, 'Detail ZQCONF.'));
    await h.app.delivery.runBatch();
    setConfidentialMembers(h.tg, h.routing.sensitiveReviewers);
    h.now.value = new Date(h.now.value.getTime() + 61_000);
    await h.app.delivery.runBatch();
    expect(cardsTo(h, CHATS.confidential).length).toBeGreaterThan(1);

    // Every payload ever aimed at the team chat, failed attempts and the board included.
    const teamPayloads = h.tg.allCalls.filter((c) => c.payload.chat_id === CHATS.team).map((c) => JSON.stringify(c.payload));
    expect(teamPayloads.length).toBeGreaterThan(3);
    for (const payload of teamPayloads) {
      for (const needle of [inGroup.reference, privately.reference, global.reference, 'ZQCONF', 'ZQGLOB', ...NEEDLES]) {
        expect(payload).not.toContain(needle);
      }
    }
    // Every payload aimed at the confidential group: no team case, no global case, no identity.
    const groupPayloads = h.tg.allCalls.filter((c) => c.payload.chat_id === CHATS.confidential).map((c) => JSON.stringify(c.payload));
    expect(groupPayloads.some((p) => p.includes(inGroup.reference))).toBe(true);
    for (const payload of groupPayloads) {
      for (const needle of [team.reference, global.reference, 'ZQTEAM', 'ZQGLOB', ...NEEDLES]) expect(payload).not.toContain(needle);
    }
    // The managers' private chats see nothing confidential either.
    for (const r of [reviewer, PEOPLE.manager2]) {
      for (const text of h.tg.rawTextsTo(r.id)) for (const needle of [inGroup.reference, privately.reference, 'ZQCONF']) expect(text).not.toContain(needle);
    }
    // The anonymous submitter stays unidentifiable in the database and the logs.
    expect((await scanDatabase(prisma)).hits).toEqual([]);
    expect(scanLogs(h.logs)).toEqual([]);
    expect(unpromptedCallsToProbe()).toEqual([]);
  });

  it('reviewers never see the identity of an anonymous case in the chat', async () => {
    const result = await submitCase(h, probe, {
      type: 'COMPLIANCE',
      route: 'sensitive',
      anonymous: true,
      body: 'Receipts are missing for the last event.',
    });
    await h.send(privateText(deputy, `/case ${result.reference}`));
    await h.send(groupText(reviewer, CHATS.team, `/case ${result.reference}`, { threadId: TEAM_TOPIC }));
    for (const r of SENSITIVE) {
      const texts = h.tg.textsTo(r.id).join('\n');
      expect(texts).toContain(result.reference);
      for (const needle of NEEDLES) expect(texts).not.toContain(needle);
    }
    // In the team topic a confidential case gets the uniform answer there, as in the private chat.
    expect(h.tg.textsTo(CHATS.team)).toEqual(['No case with that reference is available here.']);
    expect(h.tg.messagesTo(reviewer.id)).toEqual([]);
    await h.send(privateText(reviewer, `/case ${result.reference}`));
    expect(h.tg.lastTextTo(reviewer.id)).toBe('No case with that reference is available here.');
    for (const needle of NEEDLES) expect(h.tg.textsTo(reviewer.id).join('\n')).not.toContain(needle);
    expect(teamCallsMentioning(result.reference)).toEqual([]);
    expect(teamCallsMentioning('Receipts are missing')).toEqual([]);
  });
});
