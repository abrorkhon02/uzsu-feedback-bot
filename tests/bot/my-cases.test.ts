import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { SubmitterIdentity } from '../../src/domain/domain.types';
import { createHarness, submitCase, tap, testPrisma, usingPrisma, type Harness } from '../helpers/harness';
import { plainText, privateCallback, privateText, user, type ApiCall } from '../helpers/telegram';

// "My cases": a member lists their own NAMED cases and opens one without
// the key. Anonymous cases never appear and can never be opened this way,
// and every tap on a case checks that the presser submitted it.

const alice = user(5550001, 'Alice', 'alice_member');
const bob = user(5550003, 'Bob', 'bob_member');

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

const idea = (body: string, anonymous = false) => ({ type: 'IDEA' as const, department: 'IT', body, solution: 'Fix it.', anonymous });

/** The newest My cases list sent or edited in a chat. */
function lastList(chatId: number): ApiCall {
  const calls = h.tg.calls.filter(
    (c) =>
      !c.failed &&
      c.payload.chat_id === chatId &&
      (c.method === 'sendMessage' || c.method === 'editMessageText') &&
      /Your named cases|You have no cases sent with your name/.test(plainText(String(c.payload.text))),
  );
  const last = calls.at(-1);
  if (!last) throw new Error('no My cases list');
  return last;
}

/** The references on the case buttons of a list, in order. */
const listedRefs = (call: ApiCall) => buttonsOf(call).filter((b) => b.data.startsWith('m:mine:c:')).map((b) => b.text.split(' ')[1]);

/** The inline buttons of a call: label and callback data. */
function buttonsOf(call: ApiCall): { text: string; data: string }[] {
  const rows = (call.payload.reply_markup as { inline_keyboard?: { text: string; callback_data: string }[][] } | undefined)
    ?.inline_keyboard;
  return (rows ?? []).flat().map((b) => ({ text: b.text, data: b.callback_data }));
}

const answers = () => h.tg.calls.filter((c) => c.method === 'answerCallbackQuery').map((c) => c.payload.text);

function identity(who: typeof alice): SubmitterIdentity {
  return { telegramUserId: who.id, chatId: who.id, username: who.username ?? null, displayName: who.first_name };
}

describe('My cases', () => {
  it('lists only the sender’s own named cases, newest first, from the menu button and /mycases', async () => {
    const older = await submitCase(h, alice, idea('Older named.'));
    h.now.value = new Date(h.now.value.getTime() + 60_000);
    await submitCase(h, alice, idea('Anonymous one.', true));
    h.now.value = new Date(h.now.value.getTime() + 60_000);
    const newer = await submitCase(h, alice, { type: 'FEEDBACK', department: 'IT', sentiment: 'NEGATIVE', body: 'Newer named.', anonymous: false });
    await submitCase(h, bob, idea('Bob’s case.'));
    await h.app.cases.reviewerSetStatus(older.caseId, 'SEEN', { id: 1, name: 'Rita' }, null);

    await h.send(privateText(alice, '📂 My cases'));
    const list = lastList(alice.id);
    expect(plainText(String(list.payload.text))).toBe('Your named cases (2)\n\nTap a case to see its status and history.');
    expect(buttonsOf(list)).toEqual([
      { text: `📥 ${newer.reference} · Feedback (negative) · Received`, data: `m:mine:c:${newer.caseId}` },
      { text: `👀 ${older.reference} · Idea · Seen`, data: `m:mine:c:${older.caseId}` },
      { text: '🔑 Use an access key', data: 'm:key' },
    ]);
    // Callback data carries the case id only, never the key.
    for (const b of buttonsOf(list)) {
      expect(b.data).not.toContain(older.key);
      expect(b.data).not.toContain(newer.key);
    }

    await h.send(privateText(alice, '/mycases'));
    expect(buttonsOf(lastList(alice.id))).toEqual(buttonsOf(list));
  });

  it('opens exactly the key-based status view, without the key, with its buttons working', async () => {
    const result = await submitCase(h, alice, idea('Open me without a key.'));
    await h.send(privateText(alice, `/status ${result.key}`));
    const byKey = h.tg.lastTextTo(alice.id);

    await h.send(privateText(alice, '/mycases'));
    await tap(h, alice, `m:mine:c:${result.caseId}`);
    const view = h.tg.lastTextTo(alice.id);
    expect(view).toBe(byKey);
    expect(view).not.toContain(result.key);
    const last = h.tg.messagesTo(alice.id).at(-1)!;
    expect(h.tg.shown.get(`${alice.id}:${last.messageId}`)!.buttons).toEqual(['m:detail', 'm:withdraw', 'm:check', 'm:menu']);

    // Add detail from this view works as from the key-based one.
    await tap(h, alice, 'm:detail');
    await h.send(privateText(alice, 'A detail added from My cases.'));
    expect(h.tg.textsTo(alice.id)).toContain('Your detail was added to the case.');
    const events = await h.store.listEvents(result.caseId);
    expect(events.map((e) => [e.kind, e.text])).toContainEqual(['SUBMITTER_ADDITION', 'A detail added from My cases.']);
  });

  it('answers a case of someone else, an anonymous case or an unknown id the same way, and shows nothing', async () => {
    const bobs = await submitCase(h, bob, idea('Bob’s named case.'));
    const anon = await submitCase(h, alice, idea('Alice’s anonymous case.', true));
    const unknown = '00000000-0000-4000-8000-000000000000';
    for (const caseId of [bobs.caseId, anon.caseId, unknown]) {
      const sentBefore = h.tg.messagesTo(alice.id).length;
      await h.send(privateCallback(alice, `m:mine:c:${caseId}`));
      expect(answers().at(-1)).toBe('Case not found');
      expect(h.tg.messagesTo(alice.id)).toHaveLength(sentBefore);
    }
    // Bob still opens his own.
    await h.send(privateCallback(bob, `m:mine:c:${bobs.caseId}`));
    expect(h.tg.lastTextTo(bob.id)).toContain(`Case ${bobs.reference}`);
  });

  it('pages ten cases at a time, editing the list in place', async () => {
    const refs: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      h.now.value = new Date(h.now.value.getTime() + 60_000);
      const { record } = await h.app.cases.createCase(
        { type: 'IDEA', department: 'IT', region: null, sentiment: null, body: `Case ${i}.`, solution: 'Fix.', routeKey: 'team' },
        identity(alice),
      );
      refs.unshift(record.reference);
    }
    await h.send(privateText(alice, '/mycases'));
    const first = lastList(alice.id);
    expect(plainText(String(first.payload.text))).toBe('Your named cases (12) · page 1 of 2\n\nTap a case to see its status and history.');
    expect(listedRefs(first)).toEqual(refs.slice(0, 10));
    expect(buttonsOf(first).slice(-2)).toEqual([
      { text: 'Next ▶', data: 'm:mine:p:1' },
      { text: '🔑 Use an access key', data: 'm:key' },
    ]);

    const sentBefore = h.tg.messagesTo(alice.id).length;
    await tap(h, alice, 'm:mine:p:1');
    const second = lastList(alice.id);
    expect(second.method).toBe('editMessageText');
    expect(second.payload.message_id).toBe(first.messageId);
    expect(h.tg.messagesTo(alice.id)).toHaveLength(sentBefore);
    expect(plainText(String(second.payload.text))).toContain('page 2 of 2');
    expect(listedRefs(second)).toEqual(refs.slice(10));
    expect(buttonsOf(second).slice(-2)).toEqual([
      { text: '◀ Prev', data: 'm:mine:p:0' },
      { text: '🔑 Use an access key', data: 'm:key' },
    ]);

    await tap(h, alice, 'm:mine:p:0');
    expect(listedRefs(lastList(alice.id))).toEqual(refs.slice(0, 10));
  });

  it('shows the empty state with the key button when the member has only anonymous cases', async () => {
    await submitCase(h, alice, idea('Only anonymous.', true));
    await h.send(privateText(alice, '/mycases'));
    const list = lastList(alice.id);
    expect(plainText(String(list.payload.text))).toBe(
      'You have no cases sent with your name. Anonymous cases are never listed here: check them with their access key.',
    );
    expect(buttonsOf(list)).toEqual([{ text: '🔑 Use an access key', data: 'm:key' }]);
    // The key button starts today's key entry.
    await tap(h, alice, 'm:key');
    expect(h.tg.lastTextTo(alice.id)).toContain('Send your private access key');
  });
});
