import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { CHATS, createHarness, submitCase, testPrisma, type Harness } from '../helpers/harness';
import { groupCallback, groupText, privateCallback, privateMedia, privateText, user } from '../helpers/telegram';

// The anonymity guarantee, tested end to end against PostgreSQL: after an
// anonymous submission and every submitter action on it, no column of any
// table and no log line holds the sender's Telegram id, username or name,
// and no time of day is stored for the case or the submitter's events.

const PROBE_ID = 987654321987;
const PROBE_USERNAME = 'zq_probe_anon_user';
const PROBE_FIRST_NAME = 'Zebulonquist';
const probe = user(PROBE_ID, PROBE_FIRST_NAME, PROBE_USERNAME);
const NEEDLES = [String(PROBE_ID), PROBE_USERNAME, PROBE_FIRST_NAME];

const reviewer = user(6660001, 'Rita', 'rita_reviewer');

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
  const all = logs.join('');
  return NEEDLES.filter((needle) => all.toLowerCase().includes(needle.toLowerCase()));
}

let h: Harness;
let prisma: PrismaClient;

beforeEach(async () => {
  h = await createHarness();
  prisma = testPrisma();
  h.tg.setMember(CHATS.sensitive, reviewer.id, 'member');
});

afterAll(async () => {
  await testPrisma().$disconnect();
});

describe('anonymity guarantee', () => {
  it('stores and logs nothing that identifies an anonymous submitter', async () => {
    // 1. Anonymous submission through the bot.
    const result = await submitCase(h, probe, {
      type: 'PERSON',
      route: 'sensitive',
      anonymous: true,
      body: 'During the last general meeting a vote was handled unfairly.',
    });

    // 2. Add detail.
    await h.send(privateText(probe, `/status ${result.key}`));
    await h.send(privateCallback(probe, 'm:detail'));
    await h.send(privateText(probe, 'It concerned the budget item.'));

    // 3. Check status.
    await h.send(privateText(probe, `/status ${result.key}`));
    expect(h.tg.lastTextTo(PROBE_ID)).toContain(`Case ${result.reference}`);

    // A failing Telegram call whose error text quotes the sender's id must
    // reach the error handler and be logged by name and code only.
    h.tg.failNext('sendMessage', 400, `Bad Request: chat ${PROBE_ID} (${PROBE_USERNAME}) not found`);
    await h.send(privateMedia(probe, 'photo'));

    // 4. Hourly batch delivers the card and the detail.
    const first = await h.app.runBatch();
    expect(first).toMatchObject({ cards: 1, additions: 1 });

    // Reviewer actions on the case, then an anonymous withdrawal and a batch.
    await h.send(groupCallback(reviewer, CHATS.sensitive, `r:seen:${result.caseId}`));
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('SEEN');
    await h.send(privateText(probe, `/status ${result.key}`));
    await h.send(privateCallback(probe, 'm:withdraw'));
    await h.send(privateCallback(probe, 'm:withdraw:yes'));
    const second = await h.app.runBatch();
    expect(second.withdrawals).toBe(1);
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('WITHDRAWN');

    // Nothing was pushed to the anonymous member after the case was created.
    const confirmationIndex = h.tg.calls.findIndex(
      (c) => c.method === 'sendMessage' && String(c.payload.text).includes('was sent.'),
    );
    const pushes = h.tg.calls
      .slice(confirmationIndex + 1)
      .filter((c) => c.method === 'sendMessage' && c.payload.chat_id === PROBE_ID)
      .map((c) => String(c.payload.text));
    expect(pushes.some((t) => t.startsWith('Update on your case'))).toBe(false);

    // Database scan: every column of every table.
    const { hits, columns } = await scanDatabase(prisma);
    const types = new Set(columns.map((c) => c.data_type));
    for (const t of ['text', 'character varying', 'bigint']) expect(types.has(t)).toBe(true);
    expect(new Set(columns.map((c) => c.table_name))).toEqual(
      new Set(['_prisma_migrations', 'case_events', 'cases', 'submitters']),
    );
    expect(hits).toEqual([]);

    // Log scan: everything the logger emitted during the test.
    expect(h.logs.join('')).toContain('batch delivered');
    expect(h.logs.join('')).toContain('"name":"GrammyError","code":400');
    expect(scanLogs(h.logs)).toEqual([]);

    // No time of day for the case or the submitter's events.
    const caseRow = await prisma.$queryRaw<{ submitted_at: Date | null; submitter_id: string | null; closed_on: Date | null }[]>`
      SELECT submitted_at, submitter_id, closed_on FROM cases WHERE id = ${result.caseId}::uuid`;
    expect(caseRow).toEqual([{ submitted_at: null, submitter_id: null, closed_on: new Date('2026-10-03T00:00:00.000Z') }]);

    const timeColumns = columns.filter(
      (c) => (c.table_name === 'cases' || c.table_name === 'case_events') && /^time/.test(c.data_type),
    );
    expect(timeColumns.map((c) => `${c.table_name}.${c.column_name}`).sort()).toEqual([
      'case_events.occurred_at',
      'cases.submitted_at',
    ]);
    for (const column of timeColumns.filter((c) => c.table_name === 'cases')) {
      const rows = await prisma.$queryRawUnsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM cases WHERE id = $1::uuid AND ${quote(column.column_name)} IS NOT NULL`,
        result.caseId,
      );
      expect(rows[0]!.n).toBe(0);
    }
    const submitterEvents = await prisma.$queryRaw<{ kind: string; occurred_on: Date; occurred_at: Date | null; actor_reviewer_id: bigint | null }[]>`
      SELECT kind::text, occurred_on, occurred_at, actor_reviewer_id FROM case_events
      WHERE case_id = ${result.caseId}::uuid AND kind IN ('SUBMITTER_ADDITION', 'WITHDRAWN')
      ORDER BY seq`;
    expect(submitterEvents.map((e) => e.kind)).toEqual(['SUBMITTER_ADDITION', 'WITHDRAWN']);
    for (const event of submitterEvents) {
      expect(event.occurred_at).toBeNull();
      expect(event.actor_reviewer_id).toBeNull();
    }
    const dateColumns = columns.filter((c) => /_on$/.test(c.column_name));
    expect(dateColumns.every((c) => c.data_type === 'date')).toBe(true);

    // Reviewer actions keep a full timestamp and the reviewer's id.
    const reviewerEvents = await prisma.$queryRaw<{ occurred_at: Date | null; actor_reviewer_id: bigint }[]>`
      SELECT occurred_at, actor_reviewer_id FROM case_events
      WHERE case_id = ${result.caseId}::uuid AND kind = 'STATUS_CHANGE'`;
    expect(reviewerEvents).toHaveLength(1);
    expect(reviewerEvents[0]!.occurred_at).not.toBeNull();
    expect(Number(reviewerEvents[0]!.actor_reviewer_id)).toBe(reviewer.id);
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
        `submitters.telegram_user_id:${PROBE_ID}`,
        `submitters.username:${PROBE_USERNAME}`,
      ].sort(),
    );

    // The bot still never logs identities for named cases.
    expect(scanLogs(h.logs)).toEqual([]);
    // The log scan itself detects a value once one is written.
    h.logger.info({ planted: `${PROBE_ID} ${PROBE_USERNAME} ${PROBE_FIRST_NAME}` }, 'control');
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
    await h.send(groupText(reviewer, CHATS.sensitive, `/case ${result.reference}`));
    const groupTexts = h.tg.textsTo(CHATS.sensitive).join('\n');
    for (const needle of NEEDLES) expect(groupTexts).not.toContain(needle);
  });
});
