import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CHATS,
  PEOPLE,
  act,
  boardCalls,
  cardsTo,
  createHarness,
  elapse,
  press,
  submitCase,
  tap,
  teamMessages,
  testPrisma,
  usingPrisma,
  type Harness,
  TEAM_TOPIC,
  teamCardLinkHtml,
} from '../helpers/harness';
import { caseLinkHtml, htmlProblem, plainText, privateText, user } from '../helpers/telegram';

// Case references are deep links into the bot everywhere; /start case_<REF>
// opens the case for a reviewer or for its own named submitter, and the key
// prompt for anyone else. Public replies have their own quoted section in
// the member's view and are quoted in pushes.

const alice = user(5550001, 'Alice', 'alice_member');
const bob = user(5550003, 'Bob', 'bob_member');
const { manager, deputy } = PEOPLE;
const KEY_PROMPT = 'Send your private access key, for example K7QF-2M9X-H4TR-8WPD.';
const URL = (reference: string) => `https://t.me/feedback_test_bot?start=case_${reference}`;

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

const idea = (body: string, anonymous = false) => ({ type: 'IDEA' as const, department: 'IT', body, solution: 'Fix it.', anonymous });
const person = (body: string, anonymous = false) => ({ type: 'PERSON' as const, route: 'sensitive' as const, body, anonymous });
const rawTo = (chatId: number) => h.tg.rawTextsTo(chatId);

describe('case references are deep links', () => {
  it('links the reference in the confirmation, pushes, status view, card, notices, board and /whatsup', async () => {
    const result = await submitCase(h, alice, idea('Linked everywhere.'));
    const link = caseLinkHtml(result.reference);
    expect(link).toBe(`<a href="${URL(result.reference)}">${result.reference}</a>`);

    // The confirmation: the reference linked, the key still code with its copy button.
    const confirmation = rawTo(alice.id).find((t) => t.includes(' was sent.'))!;
    expect(confirmation).toContain(`Your case ${link} was sent.`);
    expect(confirmation).toContain(`<code>${result.key}</code>`);

    // The team card names itself in plain text; the board links to the card message, in the group.
    const card = cardsTo(h, CHATS.team).at(-1)!;
    expect(String(card.payload.text).startsWith(`${result.reference} | `)).toBe(true);
    const cardLink = await teamCardLinkHtml(h, result.caseId, result.reference);
    expect(cardLink).toBe(`<a href="https://t.me/c/1000000001/${TEAM_TOPIC}/${card.messageId}">${result.reference}</a>`);
    const board = boardCalls(h).filter((c) => !c.failed && typeof c.payload.text === 'string').at(-1)!;
    expect(String(board.payload.text)).toContain(`${cardLink} | Idea`);
    expect(String(board.payload.text)).not.toContain('?start=case_');

    // Single pushes: status and reply.
    await press(h, manager, 'seen', result.caseId);
    await elapse(h);
    expect(rawTo(alice.id).at(-1)).toContain(`Update on your case ${link}:`);
    await act(h, manager, 'reply', result.caseId, 'A reply.');
    await elapse(h);
    expect(rawTo(alice.id).at(-1)).toContain(`Reply on your case ${link}:`);
    // Combined.
    await press(h, manager, 'prog', result.caseId);
    await act(h, manager, 'reply', result.caseId, 'Another reply.');
    await elapse(h);
    expect(rawTo(alice.id).at(-1)).toContain(`Updates on your case ${link}:`);

    // The status view header.
    await h.send(privateText(alice, `/status ${result.key}`));
    expect(rawTo(alice.id).at(-1)!.startsWith(`<b>Case</b> ${link}`)).toBe(true);

    // A notice to the team chat links to the card there.
    await tap(h, alice, 'm:withdraw');
    await tap(h, alice, 'm:withdraw:yes');
    expect(String(teamMessages(h).at(-1)!.payload.text)).toBe(`${cardLink} was withdrawn by the submitter.`);
    // No message in the team chat carries a bot deep link.
    for (const call of h.tg.allCalls.filter((c) => c.payload.chat_id === CHATS.team)) {
      expect(JSON.stringify(call.payload)).not.toContain('?start=case_');
    }

    // /whatsup in a manager's private chat lists open cases with links.
    const open = await submitCase(h, bob, idea('Still open.'));
    await h.send(privateText(manager, '/whatsup'));
    expect(rawTo(manager.id).at(-1)).toContain(`${caseLinkHtml(open.reference)} | Idea`);

    // Every message passed the HTML check, with previews off.
    expect(h.tg.htmlErrors).toEqual([]);
    expect(h.tg.calls.filter((c) => c.method === 'sendMessage').every((c) => (c.payload.link_preview_options as { is_disabled?: boolean } | undefined)?.is_disabled === true)).toBe(true);
  });

  it('opens the member’s own named case from /start case_<REF>', async () => {
    const result = await submitCase(h, alice, idea('Mine.'));
    await h.send(privateText(alice, `/status ${result.key}`));
    const byKey = h.tg.lastTextTo(alice.id);
    await h.send(privateText(alice, `/start case_${result.reference}`));
    expect(h.tg.lastTextTo(alice.id)).toBe(byKey);
    expect(h.tg.lastTextTo(alice.id)).not.toContain(result.key);
  });

  it('answers every other /start case_ payload with the same key prompt, revealing nothing', async () => {
    const anonymous = await submitCase(h, alice, idea('My anonymous case.', true));
    const bobs = await submitCase(h, bob, idea('Bob’s case.'));
    for (const payload of [`case_${anonymous.reference}`, `case_${bobs.reference}`, 'case_UZ-ZZZZ', 'case_nonsense', 'case_']) {
      const before = h.tg.messagesTo(alice.id).length;
      await h.send(privateText(alice, `/start ${payload}`));
      const sent = h.tg.messagesTo(alice.id).slice(before);
      expect(sent.map((c) => plainText(String(c.payload.text))), payload).toEqual([KEY_PROMPT]);
    }
    // The prompt works as usual.
    await h.send(privateText(alice, anonymous.key));
    expect(h.tg.lastTextTo(alice.id)).toContain(`Case ${anonymous.reference}`);
    // /start without a payload is unchanged.
    await h.send(privateText(alice, '/start'));
    expect(h.tg.lastShownTo(alice.id)).toContain('Step 1 of');
  });

  it('runs /case for a reviewer, also one who submitted the case with their name', async () => {
    const confidential = await submitCase(h, alice, person('Confidential.'));
    const oldCopy = cardsTo(h, deputy.id).at(-1)!;
    await h.send(privateText(deputy, `/start case_${confidential.reference}`));
    const reposted = cardsTo(h, deputy.id).at(-1)!;
    expect(reposted.messageId).not.toBe(oldCopy.messageId);
    expect(plainText(String(reposted.payload.text))).toContain(confidential.reference);

    // A manager who is the named submitter of a team case gets the read-only team card, not the member view.
    const own = await submitCase(h, manager, idea('A manager’s own idea.'));
    await h.send(privateText(manager, `/start case_${own.reference}`));
    const view = h.tg.lastTextTo(manager.id);
    expect(view).toContain(own.reference);
    expect(view).toContain('Open the live card in the team topic');
    // The read-only team view in a private chat links the reference to the bot, not to the group.
    expect(rawTo(manager.id).at(-1)!.startsWith(`${caseLinkHtml(own.reference)} | `)).toBe(true);
    // Not the member's status view: none of its buttons.
    expect(h.tg.withButtons(manager.id).flatMap((m) => m.buttons)).not.toContain('m:detail');
    // A reference the reviewer may not see gets the uniform answer.
    await h.send(privateText(manager, `/start case_${confidential.reference}`));
    expect(h.tg.lastTextTo(manager.id)).toBe('No case with that reference is available here.');
  });
});

describe('replies in the member view and in pushes', () => {
  it('quotes a single reply push and a single closing push, escaping reviewer text', async () => {
    const result = await submitCase(h, alice, idea('Quote me.'));
    await act(h, manager, 'reply', result.caseId, 'Use <b>this</b> & that.');
    await elapse(h);
    expect(rawTo(alice.id).at(-1)).toBe(
      `Reply on your case ${caseLinkHtml(result.reference)}:\n\n<blockquote>Use &lt;b&gt;this&lt;/b&gt; &amp; that.</blockquote>\n\nUzSU Germany team`,
    );
    await act(h, manager, 'decl', result.caseId, 'Not this year.');
    await elapse(h);
    expect(rawTo(alice.id).at(-1)).toBe(
      `Update on your case ${caseLinkHtml(result.reference)}: the status is now <b>❌ Declined</b>.\n\n<b>Reason:</b>\n<blockquote>Not this year.</blockquote>\n\nUzSU Germany team`,
    );
  });

  it('shows each reply as one quote with its date inside, a blank line between replies', async () => {
    const result = await submitCase(h, alice, idea('Two replies.'));
    await h.app.cases.reviewerReply(result.caseId, { id: manager.id, name: 'Rita' }, 'First <reply>.', 'PUBLIC_REPLY');
    h.now.value = new Date('2026-10-08T10:00:00.000Z');
    await h.app.cases.reviewerReply(result.caseId, { id: manager.id, name: 'Rita' }, 'Second reply.', 'PUBLIC_REPLY');
    await h.send(privateText(alice, `/status ${result.key}`));
    expect(rawTo(alice.id).at(-1)!.endsWith(
      '<b>💬 Replies from the UzSU Germany team</b>\n' +
        '<blockquote>First &lt;reply&gt;.\n<i>3 Oct</i></blockquote>\n\n' +
        '<blockquote>Second reply.\n<i>8 Oct</i></blockquote>',
    )).toBe(true);
  });

  it('keeps each quoted reply whole when a long view is split', async () => {
    const result = await submitCase(h, alice, idea('Many replies.'));
    // Multi-line replies: a split by lines alone could cut a blockquote in two.
    const replies = Array.from({ length: 8 }, (_, i) => `${String(i).repeat(3)}\n${'x'.repeat(380)}\n${'y'.repeat(380)}`);
    for (const text of replies) await h.app.cases.reviewerReply(result.caseId, { id: manager.id, name: 'Rita' }, text, 'PUBLIC_REPLY');
    await h.send(privateText(alice, `/status ${result.key}`));
    const parts = rawTo(alice.id).slice(-2);
    expect(parts[0]).toContain('<b>Case</b>');
    for (const part of parts) expect(htmlProblem(part)).toBeNull();
    for (const text of replies) {
      const holding = parts.filter((p) => p.includes(`<blockquote>${text}\n<i>3 Oct</i></blockquote>`));
      expect(holding).toHaveLength(1);
    }
    expect(h.tg.htmlErrors).toEqual([]);
  });
});

describe('"Check another case" lists My cases', () => {
  it('shows only the member’s named cases after viewing an anonymous case by key, with the key button last', async () => {
    const anonymous = await submitCase(h, alice, idea('Anonymous one.', true));
    const named = await submitCase(h, alice, idea('Named one.'));
    await h.send(privateText(alice, `/status ${anonymous.key}`));
    await tap(h, alice, 'm:check');
    const list = h.tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === alice.id).at(-1)!;
    expect(plainText(String(list.payload.text))).toContain('Your named cases (1)');
    const markup = list.payload.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] };
    expect(markup.inline_keyboard.map((row) => row.map((b) => b.callback_data))).toEqual([[`m:mine:c:${named.caseId}`], ['m:key']]);
    expect(JSON.stringify(list.payload)).not.toContain(anonymous.reference);
    expect(JSON.stringify(list.payload)).not.toContain(anonymous.caseId);
  });

  it('shows the empty state with the key button to a member without named cases', async () => {
    const anonymous = await submitCase(h, alice, idea('Anonymous only.', true));
    await h.send(privateText(alice, `/status ${anonymous.key}`));
    await tap(h, alice, 'm:check');
    expect(h.tg.lastTextTo(alice.id)).toContain('You have no cases sent with your name.');
    await tap(h, alice, 'm:key');
    expect(h.tg.lastTextTo(alice.id)).toBe(KEY_PROMPT);
    // The menu button "Check a case" is still the key entry.
    await h.send(privateText(alice, '🔍 Check a case'));
    expect(h.tg.lastTextTo(alice.id)).toBe(KEY_PROMPT);
  });
});
