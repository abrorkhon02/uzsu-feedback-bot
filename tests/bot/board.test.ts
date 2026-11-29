import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { CaseRecord, SubmitterIdentity } from '../../src/domain/domain.types';
import { TELEGRAM_MAX_TEXT, visibleLength } from '../../src/text';
import { CHATS, PEOPLE, TEAM_TOPIC, boardCalls, createHarness, testPrisma, usingPrisma, type Harness } from '../helpers/harness';
import { groupText, plainText, user } from '../helpers/telegram';

// The pinned board: the open team cases with their author, the team cases
// closed in the last 30 days, and the all-time totals. The hourly batch
// keeps the closed window current by editing the stored board in place.

const DAY = 86_400_000;
const alice = user(5550001, 'Alice', 'alice_member');
const IT = 'IT (website, apps, Verify)';
const reviewerActor = { id: 1, name: 'Rita' };

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

const live = (method: string) => boardCalls(h).filter((c) => c.method === method && !c.failed);

async function boardLines(): Promise<string[]> {
  const stored = (await h.app.settings.board())!;
  return plainText(h.tg.shown.get(`${stored.chatId}:${stored.messageId}`)!.text).split('\n');
}

/** The lines of one board section: from its title to the next blank line. */
function section(lines: string[], title: string): string[] {
  const start = lines.findIndex((l) => l.startsWith(title));
  const end = lines.indexOf('', start);
  return lines.slice(start + 1, end === -1 ? undefined : end);
}

const identity = (displayName: string): SubmitterIdentity => ({
  telegramUserId: alice.id,
  chatId: alice.id,
  username: 'alice_member',
  displayName,
});

/** A team case created and delivered (card posted), named unless `name` is null. */
async function teamCase(name: string | null = 'Alice'): Promise<CaseRecord> {
  const { record } = await h.app.cases.createCase(
    { type: 'IDEA', department: 'IT', region: null, sentiment: null, body: 'A case.', solution: 'Fix.', routeKey: 'team' },
    name === null ? null : identity(name),
  );
  await h.app.delivery.deliverCase(record);
  return record;
}

const decline = (record: CaseRecord) => h.app.cases.reviewerSetStatus(record.id, 'DECLINED', reviewerActor, 'No.');
const implement = (record: CaseRecord) => h.app.cases.reviewerSetStatus(record.id, 'IMPLEMENTED', reviewerActor, 'Done.');
const advance = (ms: number) => {
  h.now.value = new Date(h.now.value.getTime() + ms);
};

describe('the pinned board', () => {
  it('shows the author of each open case: the display name, or "anonymous"', async () => {
    const named = await teamCase('Alice Example');
    const anonymous = await teamCase(null);
    expect(section(await boardLines(), '📋 Open cases (2)').sort()).toEqual(
      [
        `${named.reference} | Idea | ${IT} | 📥 Received | today | Alice Example`,
        `${anonymous.reference} | Idea | ${IT} | 📥 Received | today | anonymous`,
      ].sort(),
    );
  });

  it('lists at most 10 closed cases, newest close first, then "+N more", with all-time totals', async () => {
    const records: CaseRecord[] = [];
    for (let i = 0; i < 13; i += 1) records.push(await teamCase(i % 2 === 0 ? 'Alice' : null));
    // Closed on 13 different days, the first one 12 days ago.
    for (const [i, record] of records.entries()) {
      if (i === 12) await h.app.cases.requestWithdraw(record.id);
      else if (i % 3 === 0) await implement(record);
      else await decline(record);
      advance(DAY);
    }
    advance(-DAY);
    await h.app.board.update();

    const lines = await boardLines();
    expect(lines[0]).toBe('📋 Open cases (0)');
    const closed = section(lines, 'Closed in the last 30 days');
    const expected = [...records].reverse().slice(0, 10).map((r, j) => {
      const i = 12 - j;
      const status = i === 12 ? '↩️ Withdrawn' : i % 3 === 0 ? '✅ Implemented' : '❌ Declined';
      return `${r.reference} | Idea | ${IT} | ${status} | ${i % 2 === 0 ? 'Alice' : 'anonymous'}`;
    });
    expect(closed).toEqual([...expected, '+3 more closed in the last 30 days']);
    expect(lines.at(-3)).toBe('Last 12 months: ✅ 4 implemented · ❌ 8 declined · ↩️ 1 withdrawn');
  });

  it('drops a case from the closed section once its close date is 30 days ago, in the hourly batch, by an edit', async () => {
    const old = await teamCase();
    await implement(old);
    advance(DAY);
    const recent = await teamCase(null);
    await decline(recent);
    await h.app.board.update();
    expect(section(await boardLines(), 'Closed in the last 30 days')).toEqual([
      `${recent.reference} | Idea | ${IT} | ❌ Declined | anonymous`,
      `${old.reference} | Idea | ${IT} | ✅ Implemented | Alice`,
    ]);

    const stored = (await h.app.settings.board())!;
    const sendsBefore = live('sendMessage').length;
    const pinsBefore = live('pinChatMessage').length;
    // Day 29 after the first close: still listed, nothing to edit.
    advance(28 * DAY);
    const editsBefore = live('editMessageText').length;
    await h.app.delivery.runBatch();
    expect(section(await boardLines(), 'Closed in the last 30 days')).toHaveLength(2);
    // Day 30: the first close leaves the window on the next batch.
    advance(DAY);
    await h.app.delivery.runBatch();
    const edits = live('editMessageText').slice(editsBefore);
    expect(edits.length).toBeGreaterThan(0);
    expect(edits.every((c) => c.payload.chat_id === CHATS.team && c.payload.message_id === stored.messageId)).toBe(true);
    expect(live('sendMessage')).toHaveLength(sendsBefore);
    expect(live('pinChatMessage')).toHaveLength(pinsBefore);
    const lines = await boardLines();
    expect(section(lines, 'Closed in the last 30 days')).toEqual([`${recent.reference} | Idea | ${IT} | ❌ Declined | anonymous`]);
    // The totals keep it.
    expect(lines.at(-3)).toBe('Last 12 months: ✅ 1 implemented · ❌ 1 declined · ↩️ 0 withdrawn');

    // A batch with nothing changed edits nothing.
    const editsAfter = live('editMessageText').length;
    await h.app.delivery.runBatch();
    expect(live('editMessageText')).toHaveLength(editsAfter);
  });

  it('never posts or pins a board from the hourly batch, and leaves a napping team chat alone', async () => {
    // No board stored: the batch posts nothing.
    await h.app.delivery.runBatch();
    expect(boardCalls(h)).toEqual([]);

    await teamCase();
    const closing = await teamCase();
    await decline(closing);
    await h.app.board.update();
    await h.send(groupText(PEOPLE.manager, CHATS.team, '/takeanap', { threadId: TEAM_TOPIC }));
    expect(await h.app.settings.isPaused(CHATS.team)).toBe(true);
    const callsBefore = boardCalls(h).length;
    advance(31 * DAY);
    await h.app.delivery.runBatch();
    expect(boardCalls(h)).toHaveLength(callsBefore);
    expect(h.app.board.isPending).toBe(false);
  });

  it('does not post a new board from the hourly batch when the stored one is gone', async () => {
    await teamCase();
    const sendsBefore = live('sendMessage').length;
    advance(DAY); // The age moves on, so the batch edits.
    h.tg.failNext('editMessageText', 400, 'Bad Request: message to edit not found', CHATS.team, '📋 Open cases');
    await h.app.delivery.runBatch();
    expect(live('sendMessage')).toHaveLength(sendsBefore);
    expect(live('pinChatMessage')).toHaveLength(1);
    // Nothing is owed: the next change to a team case handles the gone board as before.
    expect(h.app.board.isPending).toBe(false);
  });

  it('stays within the Telegram limit by cutting the open list with "and N more"', async () => {
    // The longest department label the config allows, and long display names.
    h.routing.departments.find((d) => d.key === 'IT')!.label = 'D'.repeat(64);
    for (let i = 0; i < 32; i += 1) await teamCase(`${'N'.repeat(200)}${i}`);
    for (let i = 0; i < 12; i += 1) await decline(await teamCase('M'.repeat(200)));
    await h.app.board.update({ force: true });

    const stored = (await h.app.settings.board())!;
    const html = h.tg.shown.get(`${stored.chatId}:${stored.messageId}`)!.text;
    expect(visibleLength(html)).toBeLessThanOrEqual(TELEGRAM_MAX_TEXT);
    const lines = plainText(html).split('\n');
    expect(lines[0]).toBe('📋 Open cases (32)');
    const open = section(lines, '📋 Open cases (32)');
    expect(open.length).toBeLessThan(30);
    expect(open.at(-1)).toBe(`and ${32 - (open.length - 1)} more`);
    // Display names are cut to 32 characters.
    expect(open[0]).toContain(`| ${'N'.repeat(32)}…`);
    expect(section(lines, 'Closed in the last 30 days').at(-1)).toBe('+2 more closed in the last 30 days');
  });
});
