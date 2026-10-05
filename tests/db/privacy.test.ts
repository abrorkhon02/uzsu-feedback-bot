import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CHATS,
  PEOPLE,
  SENSITIVE,
  TEAM_TOPIC,
  act,
  cardsTo,
  createHarness,
  press,
  submitCase,
  teamMessages,
  testPrisma,
  type Harness,
} from '../helpers/harness';
import { groupText, privateCallback, privateMedia, privateText, user } from '../helpers/telegram';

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
async function scanDatabase(prisma: PrismaClient): Promise<{ hits: Hit[]; columns: Column[] }> {
  const columns = await publicColumns(prisma);
  const hits: Hit[] = [];
  for (const column of columns) {
    for (const needle of NEEDLES) {
      const rows = await prisma.$queryRawUnsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM ${quote(column.table_name)} WHERE ${quote(column.column_name)}::text ILIKE '%' || $1 || '%'`,
        needle,
      );
      if ((rows[0]?.n ?? 0) > 0) hits.push({ table: column.table_name, column: column.column_name, needle });
    }
  }
  return { hits, columns };
}

function scanLogs(logs: string[]): string[] {
  const all = logs.join('').toLowerCase();
  return NEEDLES.filter((needle) => all.includes(needle.toLowerCase()));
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
  return h.tg.calls.filter((c) => c.payload.chat_id === PROBE_ID && c.origin !== PROBE_ID);
}

/** Every API call aimed at the team chat that mentions a case reference. */
function teamCallsMentioning(reference: string) {
  return h.tg.calls.filter((c) => c.payload.chat_id === CHATS.team && JSON.stringify(c.payload).includes(reference));
}

async function withdraw(key: string): Promise<void> {
  await h.send(privateText(probe, `/status ${key}`));
  await h.send(privateCallback(probe, 'm:withdraw'));
  await h.send(privateCallback(probe, 'm:withdraw:yes'));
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
    // Case B: withdrawn before its first delivery.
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
    await h.send(privateCallback(probe, 'm:detail'));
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

    // Nothing anonymous reaches anyone before the batch.
    expect(teamMessages(h)).toEqual([]);
    for (const r of SENSITIVE) expect(cardsTo(h, r.id).filter((c) => String(c.payload.text).includes(caseD.reference))).toEqual([]);

    // First batch: A and C go to the team topic, D to the three sensitive
    // reviewers' private chats, B is never posted.
    const first = await h.app.runBatch();
    expect(first).toMatchObject({ cards: 3, additions: 1 });
    expect(teamMessages(h).every((c) => c.payload.message_thread_id === TEAM_TOPIC)).toBe(true);
    expect(cardsTo(h, CHATS.team)).toHaveLength(2);
    for (const r of SENSITIVE) {
      const dm = cardsTo(h, r.id).filter((c) => String(c.payload.text).includes(caseD.reference));
      expect(dm).toHaveLength(1);
      for (const needle of NEEDLES) expect(String(dm[0]!.payload.text)).not.toContain(needle);
    }
    expect((await h.store.findCaseById(caseB.caseId))!.status).toBe('WITHDRAWN');

    // Reviewer actions: Seen, a public reply and an internal note on A;
    // closure of C with a result.
    await press(h, reviewer, 'seen', caseA.caseId);
    await act(h, reviewer, 'reply', caseA.caseId, 'Thanks, we will look at the deadline.');
    await act(h, reviewer, 'note', caseA.caseId, 'Ask the Bayern lead.');
    await act(h, reviewer, 'impl', caseC.caseId, 'Duplicate sending fixed.');
    expect((await h.store.findCaseById(caseC.caseId))!.status).toBe('IMPLEMENTED');

    // Case D: a sensitive reviewer acts in her private chat; the probe adds
    // detail, delivered to the reviewers' private chats at the next batch.
    await press(h, deputy, 'seen', caseD.caseId);
    await act(h, deputy, 'note', caseD.caseId, 'Talk to the event lead.');
    await h.send(privateText(probe, `/status ${caseD.key}`));
    await h.send(privateCallback(probe, 'm:detail'));
    await h.send(privateText(probe, 'It was the second evening.'));

    // A failed push to the named control member, retried by the batch.
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', nora.id);
    await press(h, chair, 'seen', caseN.caseId);
    expect(await h.store.listPushPending()).toHaveLength(1);

    // Case A is withdrawn after delivery; the second batch applies it.
    await withdraw(caseA.key);
    // The detail fails twice for the chair in this batch (delivery and
    // retry pass) and stays pending for that copy only.
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', chair.id, 'It was the second evening.');
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', chair.id, 'It was the second evening.');
    const second = await h.app.runBatch();
    expect(second).toMatchObject({ withdrawals: 1, pushes: 1, additions: 1 });
    expect(h.tg.textsTo(chair.id).join('\n')).not.toContain('It was the second evening.');
    const pendingNotices = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM case_card_notices WHERE delivery_pending`;
    expect(pendingNotices[0]!.n).toBe(1);
    expect((await scanDatabase(prisma)).hits).toEqual([]);
    expect(await h.app.runBatch()).toMatchObject({ notices: 1, additions: 0 });
    for (const r of SENSITIVE) {
      expect(h.tg.textsTo(r.id).filter((t) => t.includes('It was the second evening.'))).toHaveLength(1);
    }
    await act(h, deputy, 'decl', caseD.caseId, 'Resolved in a conversation.');
    expect((await h.store.findCaseById(caseA.caseId))!.status).toBe('WITHDRAWN');
    expect(h.tg.textsTo(nora.id).some((t) => t.startsWith('Update on your case'))).toBe(true);

    // Nothing reached the probe's chat except answers to its own updates.
    expect(unpromptedCallsToProbe()).toEqual([]);
    expect(h.tg.calls.some((c) => c.payload.chat_id === PROBE_ID && c.origin === PROBE_ID)).toBe(true);

    // Every pending action received its seq at a batch.
    for (const event of [...(await h.store.listEvents(caseA.caseId)), ...(await h.store.listEvents(caseB.caseId))]) {
      expect(event.seq).not.toBeNull();
      expect(event.deliveryPending).toBe(false);
    }

    // Database scan: every column of every table.
    const { hits, columns } = await scanDatabase(prisma);
    const types = new Set(columns.map((c) => c.data_type));
    for (const t of ['text', 'character varying', 'bigint']) expect(types.has(t)).toBe(true);
    expect(new Set(columns.map((c) => c.table_name))).toEqual(
      new Set(['_prisma_migrations', 'case_card_notices', 'case_cards', 'case_events', 'cases', 'submitters']),
    );
    expect(hits).toEqual([]);
    // The scan covered real notice rows: details and relays owed to copies.
    const noticeRows = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM case_card_notices`;
    expect(noticeRows[0]!.n).toBeGreaterThan(0);

    // The team chat never received anything of the person cases.
    for (const ref of [caseB.reference, caseD.reference]) expect(teamCallsMentioning(ref)).toEqual([]);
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
    // card copy: two in the team topic, three in reviewers' private chats.
    h.now.value = new Date('2027-10-03T12:00:00.000Z');
    expect(await h.app.runRetention()).toBe(4);
    expect(h.tg.calls.filter((c) => c.method === 'deleteMessage')).toHaveLength(5);
    for (const id of [caseA.caseId, caseB.caseId, caseC.caseId, caseD.caseId]) expect(await h.store.findCaseById(id)).toBeNull();
    expect(await h.store.findCaseById(caseN.caseId)).not.toBeNull();
    expect((await scanDatabase(prisma)).hits).toEqual([]);
    expect(unpromptedCallsToProbe()).toEqual([]);

    // Log scan: everything the logger emitted during the test.
    const logs = h.logs.join('');
    for (const marker of ['batch delivered', '"name":"GrammyError","code":400', 'push_failed', 'retention run']) {
      expect(logs).toContain(marker);
    }
    expect(scanLogs(h.logs)).toEqual([]);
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
    expect(unpromptedCallsToProbe()).toHaveLength(1);

    // The bot still never logs identities for named cases.
    expect(scanLogs(h.logs)).toEqual([]);
    // The log scan itself detects a value once one is written.
    h.logger.info({ planted: NEEDLES.join(' ') }, 'control');
    expect(scanLogs(h.logs)).toEqual(NEEDLES);
  });

  it('reviewers never see the identity of an anonymous case in the chat', async () => {
    const result = await submitCase(h, probe, {
      type: 'COMPLIANCE',
      route: 'sensitive',
      anonymous: true,
      body: 'Receipts are missing for the last event.',
    });
    await h.app.runBatch();
    await h.send(privateText(deputy, `/case ${result.reference}`));
    await h.send(groupText(reviewer, CHATS.team, `/case ${result.reference}`, { threadId: TEAM_TOPIC }));
    for (const r of SENSITIVE) {
      const texts = h.tg.textsTo(r.id).join('\n');
      expect(texts).toContain(result.reference);
      for (const needle of NEEDLES) expect(texts).not.toContain(needle);
    }
    expect(h.tg.lastTextTo(CHATS.team)).toBe('No case with that reference is available here.');
    expect(teamCallsMentioning('Receipts are missing')).toEqual([]);
  });
});
