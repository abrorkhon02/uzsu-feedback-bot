import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaCaseStore } from '../../src/store/prismaStore';
import {
  CHATS,
  PEOPLE,
  SENSITIVE,
  TEAM_TOPIC,
  act,
  elapse,
  answerPrompt,
  boardCalls,
  cardsTo,
  createHarness,
  press,
  submitCase,
  teamMessages,
  testPrisma,
  usingPrisma,
  type Harness,
} from '../helpers/harness';
import { groupText, plainText, privateText, user, type ApiCall } from '../helpers/telegram';

// Whole-lifecycle journeys. Each test walks one path from the member's first
// message to the end state and asserts what every party saw at every step.
// They run against the in-memory store (npm test) and PostgreSQL (npm run
// test:db).

const alice = user(5550001, 'Alice', 'alice_member');
const anon = user(5550002, 'Hidden', 'hidden_member');
const { manager, manager2, secGen, deputy, chair, outsider } = PEOPLE;
const IT = 'IT (website, apps, Verify)';
const OPERATIONS = 'Operations and Events';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

const idea = (body: string, extra: { anonymous?: boolean; department?: string; region?: string } = {}) => ({
  type: 'IDEA' as const,
  department: 'IT',
  body,
  solution: 'Fix it.',
  anonymous: false,
  ...extra,
});

/** A command in a private chat with the bot. */
function dm(who: typeof manager, text: string) {
  return h.send(privateText(who, text));
}

/** A command in the team topic. */
function inTopic(who: typeof manager, text: string) {
  return h.send(groupText(who, CHATS.team, text, { threadId: TEAM_TOPIC }));
}

/** The card as the chat shows it now, for the copy held in `chatId`. */
async function shownCard(caseId: string, chatId: number) {
  const copy = (await h.store.listCards(caseId)).find((c) => c.chatId === chatId);
  if (!copy) throw new Error(`no card copy in chat ${chatId}`);
  const shown = h.tg.shown.get(`${chatId}:${copy.messageId}`);
  if (!shown) throw new Error('card not shown');
  return { text: plainText(shown.text), buttons: shown.buttons.map((b) => b.split(':')[1]), messageId: copy.messageId };
}

/** The pinned board as the chat shows it now. */
async function shownBoard(): Promise<string> {
  const stored = await h.app.settings.board();
  if (!stored) throw new Error('no board stored');
  return plainText(h.tg.shown.get(`${stored.chatId}:${stored.messageId}`)!.text);
}

const live = (method: string): ApiCall[] => boardCalls(h).filter((c) => c.method === method && !c.failed);
const answers = () => h.tg.calls.filter((c) => c.method === 'answerCallbackQuery');
const lastAnswer = () => answers().at(-1)?.payload.text as string | undefined;
/** Every call that wrote to the team chat, board included. */
const teamCalls = () => h.tg.allCalls.filter((c) => c.payload.chat_id === CHATS.team);
const toTeamChat = () => teamCalls().filter((c) => c.method === 'sendMessage' || c.method === 'editMessageText');

describe('journey: a named idea from submission to closing', () => {
  it('walks Operations in Hessen through every manager action', async () => {
    // 1. The member submits.
    const result = await submitCase(
      h,
      alice,
      idea('Members cannot find the event calendar.', { department: 'OPERATIONS', region: 'Hessen' }),
    );
    expect(h.tg.confirmationTo(alice.id)).toContain(`Your case ${result.reference} was sent.`);
    expect(h.tg.confirmationTo(alice.id)).toContain(result.key);
    const record = (await h.store.findCaseById(result.caseId))!;
    expect(record).toMatchObject({ type: 'IDEA', department: 'OPERATIONS', region: 'Hessen', routeKey: 'team', status: 'RECEIVED' });

    // 2. Exactly one card, in the team topic, with the status buttons.
    expect(teamMessages(h)).toHaveLength(1);
    const posted = teamMessages(h)[0]!;
    expect(posted.payload).toMatchObject({ chat_id: CHATS.team, message_thread_id: TEAM_TOPIC });
    const card = await shownCard(result.caseId, CHATS.team);
    expect(card.messageId).toBe(posted.messageId);
    expect(card.buttons).toEqual(['seen', 'prog', 'impl', 'decl', 'reply', 'note']);
    expect(card.text).toContain(result.reference);
    expect(card.text).toContain(OPERATIONS);
    expect(card.text).toContain('Hessen');
    expect(card.text).toContain('Status: 📥 Received');
    expect(card.text).toContain('Alice');
    expect(card.text).toContain('@alice_member');
    expect(card.text).toContain('Members cannot find the event calendar.');
    for (const reviewer of [...SENSITIVE, manager, manager2]) expect(cardsTo(h, reviewer.id)).toEqual([]);

    // 3. The board gained the line: posted once, pinned silently.
    expect(live('sendMessage')).toHaveLength(1);
    expect(live('pinChatMessage')).toHaveLength(1);
    expect((await shownBoard()).split('\n')).toEqual([
      '📋 Open cases (1)',
      `${result.reference} | Idea | ${OPERATIONS} | 📥 Received | today | Alice`,
      '',
      'Closed in the last 30 days',
      'No cases closed in the last 30 days.',
      '',
      'Last 12 months: ✅ 0 implemented · ❌ 0 declined · ↩️ 0 withdrawn',
      '',
      'Updated 3 Oct 2026, 14:34',
    ]);

    // 4. A non-manager is refused and nothing changes.
    const callsBefore = h.tg.allCalls.length;
    const pushesBefore = h.tg.messagesTo(alice.id).length;
    for (const who of [outsider, secGen, chair]) {
      await press(h, who, 'seen', result.caseId);
      expect(lastAnswer()).toBe('You are not authorized to act on this case.');
    }
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('RECEIVED');
    expect(await h.store.listEvents(result.caseId)).toEqual([]);
    expect(h.tg.allCalls.slice(callsBefore).map((c) => c.method)).toEqual(Array(3).fill('answerCallbackQuery'));
    expect(h.tg.messagesTo(alice.id)).toHaveLength(pushesBefore);

    // 5. Seen: toast, card edit, board edit, push to the named member.
    await press(h, manager, 'seen', result.caseId);
    expect(lastAnswer()).toBe('Status set to 👀 Seen.');
    expect((await shownCard(result.caseId, CHATS.team)).text).toContain('Status: 👀 Seen');
    expect((await shownBoard()).split('\n')[1]).toBe(`${result.reference} | Idea | ${OPERATIONS} | 👀 Seen | today | Alice`);
    // The member hears of it once the case had no new update for 60 seconds.
    expect(h.tg.messagesTo(alice.id)).toHaveLength(pushesBefore);
    await elapse(h);
    expect(h.tg.lastTextTo(alice.id)).toBe(
      `Update on your case ${result.reference}: the status is now 👀 Seen.\n\nUzSU Germany team`,
    );

    // 6. In progress, by the second manager.
    await press(h, manager2, 'prog', result.caseId);
    expect(lastAnswer()).toBe('Status set to 🛠 In progress.');
    const progressCard = await shownCard(result.caseId, CHATS.team);
    expect(progressCard.text).toContain('Status: 🛠 In progress');
    expect(progressCard.buttons).toEqual(['impl', 'decl', 'reply', 'note']);
    expect((await shownBoard()).split('\n')[1]).toBe(`${result.reference} | Idea | ${OPERATIONS} | 🛠 In progress | today | Alice`);

    // 7. Reply: the prompt appears under the card in the topic, for the presser only.
    const teamTextBefore = teamMessages(h).length;
    await press(h, manager, 'reply', result.caseId);
    expect(lastAnswer()).toBe('Reply to the bot’s message in the topic.');
    expect(teamMessages(h)).toHaveLength(teamTextBefore + 1);
    const replyPrompt = teamMessages(h).at(-1)!;
    expect(replyPrompt.payload).toMatchObject({
      message_thread_id: TEAM_TOPIC,
      reply_parameters: { message_id: card.messageId },
      reply_markup: { force_reply: true, selective: true },
      disable_notification: true,
    });
    expect(String(replyPrompt.payload.text)).toContain(`<a href="tg://user?id=${manager.id}">Rita</a>`);
    expect(plainText(String(replyPrompt.payload.text))).toBe(
      `Rita, reply to this message with the public reply for ${result.reference}. The submitter will see it, signed "UzSU Germany team".`,
    );
    expect(h.tg.messagesTo(manager.id)).toEqual([]);
    const replyAnswer = await answerPrompt(h, manager, 'We will link it from the menu.');
    // In progress and the reply came within 60 seconds: one message carries both.
    const pushesBeforeCombined = h.tg.messagesTo(alice.id).length;
    await elapse(h, 59_000);
    expect(h.tg.messagesTo(alice.id)).toHaveLength(pushesBeforeCombined);
    await elapse(h, 1_000);
    expect(h.tg.messagesTo(alice.id)).toHaveLength(pushesBeforeCombined + 1);
    expect(h.tg.lastTextTo(alice.id)).toBe(
      `Updates on your case ${result.reference}:\n\n• Status: 🛠 In progress\n\n• Reply:\nWe will link it from the menu.\n\nUzSU Germany team`,
    );
    const repliedCard = await shownCard(result.caseId, CHATS.team);
    expect(repliedCard.text).toContain('Public replies:\n3 Oct, Rita: We will link it from the menu.');
    expect(repliedCard.text).toContain('Last action: Public reply by Rita');
    // The prompt and the answer are gone from the topic once the card shows the reply.
    expect(h.tg.callsOf('deleteMessage').map((c) => c.payload)).toEqual([
      { chat_id: CHATS.team, message_id: replyPrompt.messageId },
      { chat_id: CHATS.team, message_id: replyAnswer },
    ]);

    // 8. Implemented with a result: the member receives it, the card closes.
    const boardEditsBefore = live('editMessageText').length;
    await press(h, manager2, 'impl', result.caseId);
    expect(plainText(String(teamMessages(h).at(-1)!.payload.text))).toBe(
      `Max, reply to this message with the result for ${result.reference}. The submitter will see it.`,
    );
    await answerPrompt(h, manager2, 'The calendar is linked from /start.');
    await elapse(h);
    expect(h.tg.lastTextTo(alice.id)).toBe(
      `Update on your case ${result.reference}: the status is now ✅ Implemented.\n\nResult:\nThe calendar is linked from /start.\n\nUzSU Germany team`,
    );
    const closedCard = await shownCard(result.caseId, CHATS.team);
    expect(closedCard.text).toContain('Status: ✅ Implemented');
    expect(closedCard.text).toContain('Result:\nThe calendar is linked from /start.');
    expect(closedCard.text).toContain('Public replies:\n3 Oct, Rita: We will link it from the menu.');
    expect(closedCard.text).toContain('Last action: ✅ Implemented by Max');
    expect(closedCard.buttons).toEqual(['reply', 'note']);

    // 9. The case moves from the open list to the closed section, by editing the same message.
    expect(live('editMessageText')).toHaveLength(boardEditsBefore + 1);
    expect((await shownBoard()).split('\n')).toEqual([
      '📋 Open cases (0)',
      'No open cases.',
      '',
      'Closed in the last 30 days',
      `${result.reference} | Idea | ${OPERATIONS} | ✅ Implemented | Alice`,
      '',
      'Last 12 months: ✅ 1 implemented · ❌ 0 declined · ↩️ 0 withdrawn',
      '',
      'Updated 3 Oct 2026, 14:36',
    ]);
    expect(live('sendMessage')).toHaveLength(1);

    // 10. The member's own view agrees; only the card and the board remain in the topic, and nothing was sent to a manager's private chat.
    await h.send(privateText(alice, `/status ${result.key}`));
    const view = h.tg.lastTextTo(alice.id);
    expect(view).toContain('Status: ✅ Implemented');
    expect(view).toContain('3 Oct: ✅ Implemented\nResult:\nThe calendar is linked from /start.');
    expect(view).toContain('💬 Replies from the UzSU Germany team\n3 Oct\nWe will link it from the menu.');
    // Each saved answer was confirmed by a short note in the topic, deleted after 10 seconds.
    expect(h.tg.scheduled.filter((j) => j.ms === 10_000).length).toBeGreaterThan(0);
    h.tg.runScheduled();
    const board = (await h.app.settings.board())!;
    const lingering = [...h.tg.shown.values()].filter((m) => m.chatId === CHATS.team && !m.deleted).map((m) => m.messageId);
    expect(lingering.sort()).toEqual([card.messageId, board.messageId].sort());
    expect(teamMessages(h).filter((m) => !h.tg.callsOf('deleteMessage').some((d) => d.payload.message_id === m.messageId))).toHaveLength(1);
    expect(h.tg.messagesTo(manager.id)).toEqual([]);
    expect(h.tg.messagesTo(manager2.id)).toEqual([]);
    const events = await h.store.listEvents(result.caseId);
    expect(events.map((e) => [e.kind, e.toStatus ?? null, e.actorReviewerId])).toEqual([
      ['STATUS_CHANGE', 'SEEN', manager.id],
      ['STATUS_CHANGE', 'IN_PROGRESS', manager2.id],
      ['PUBLIC_REPLY', null, manager.id],
      ['STATUS_CHANGE', 'IMPLEMENTED', manager2.id],
    ]);
  });
});

describe('journey: an anonymous idea', () => {
  it('shows date only, stores no identity, pushes nothing and answers /status', async () => {
    const result = await submitCase(h, anon, idea('The website has broken links.', { anonymous: true }));

    // The member gets the key once, with the no-updates notice.
    const confirmation = h.tg.confirmationTo(anon.id);
    expect(confirmation).toContain(`Your anonymous case ${result.reference} was sent.`);
    expect(confirmation).toContain(result.key);
    expect(confirmation).toContain('You will not receive updates for an anonymous case');

    // The card says anonymous with the date only.
    expect(teamMessages(h)).toHaveLength(1);
    const card = await shownCard(result.caseId, CHATS.team);
    expect(card.text).toContain('From: Anonymous, submitted on 3 Oct 2026');
    expect(card.text).not.toContain('14:34');
    expect(card.buttons).toEqual(['seen', 'prog', 'impl', 'decl', 'reply', 'note']);
    const record = (await h.store.findCaseById(result.caseId))!;
    expect(record).toMatchObject({ anonymous: true, submitter: null, submittedAt: null, submittedOn: '2026-10-03' });

    // Reviewers act; the member is never pushed to.
    const toMember = h.tg.messagesTo(anon.id).length;
    const callsToMember = () => h.tg.allCalls.filter((c) => c.payload.chat_id === anon.id).length;
    const callsToMemberBefore = callsToMember();
    await press(h, manager, 'seen', result.caseId);
    await press(h, manager2, 'prog', result.caseId);
    await act(h, manager, 'reply', result.caseId, 'Thanks, we are fixing the links.');
    await act(h, manager2, 'impl', result.caseId, 'All links fixed.');
    expect(h.tg.messagesTo(anon.id)).toHaveLength(toMember);
    expect(callsToMember()).toBe(callsToMemberBefore);
    const closed = await shownCard(result.caseId, CHATS.team);
    expect(closed.text).toContain('Status: ✅ Implemented');
    expect(closed.text).toContain('Result:\nAll links fixed.');
    expect(closed.text).toContain('From: Anonymous, submitted on 3 Oct 2026');

    // No call or log line carries the member's name, username or id.
    for (const call of h.tg.allCalls) {
      const json = JSON.stringify(call.payload);
      expect(json, call.method).not.toContain('Hidden');
      expect(json, call.method).not.toContain('hidden_member');
      if (call.payload.chat_id !== anon.id) expect(json, call.method).not.toContain(String(anon.id));
    }
    expect(h.logs.join('')).not.toContain(String(anon.id));
    expect(h.logs.join('')).not.toContain('hidden_member');

    // /status with the key shows the current status and the reply.
    await h.send(privateText(anon, `/status ${result.key}`));
    const view = h.tg.lastTextTo(anon.id);
    expect(view).toContain('Status: ✅ Implemented');
    expect(view).toContain('3 Oct: ✅ Implemented\nResult:\nAll links fixed.');
    expect(view).toContain('💬 Replies from the UzSU Germany team\n3 Oct\nThanks, we are fixing the links.');
    expect(view).toContain('Sent: 3 Oct 2026');
  });
});

describe('journey: confidential cases', () => {
  it('delivers Working with someone and Compliance by DM to each sensitive reviewer only', async () => {
    // A team case first, so the board exists and "unchanged" is measurable.
    await submitCase(h, alice, idea('Open team case.'));
    const boardBefore = await shownBoard();
    const boardCallsBefore = boardCalls(h).length;
    const teamCallsBefore = teamCalls().length;

    const person = await submitCase(h, alice, { type: 'PERSON', route: 'sensitive', anonymous: false, body: 'A board member shouted.' });
    const compliance = await submitCase(h, anon, { type: 'COMPLIANCE', route: 'sensitive', anonymous: true, body: 'Funds look misused.' });

    for (const [result, anonymous] of [
      [person, false],
      [compliance, true],
    ] as const) {
      for (const reviewer of SENSITIVE) {
        const copy = (await h.store.listCards(result.caseId)).find((c) => c.chatId === reviewer.id)!;
        expect(copy.kind).toBe('DM_CARD');
        const card = await shownCard(result.caseId, reviewer.id);
        expect(card.text).toContain(result.reference);
        expect(card.text).toContain('Status: 📥 Received');
        expect(card.buttons).toEqual(['seen', 'prog', 'impl', 'decl', 'reply', 'note']);
        expect(card.text.includes('Alice')).toBe(!anonymous);
      }
      for (const nobody of [manager, manager2, outsider]) {
        expect(cardsTo(h, nobody.id).filter((c) => String(c.payload.text).includes(result.reference))).toEqual([]);
      }
      expect((await h.store.listCards(result.caseId)).map((c) => c.chatId).sort()).toEqual(SENSITIVE.map((r) => r.id).sort());
    }

    // A reviewer acts on one: the other copies follow; still nothing for the team chat.
    await press(h, deputy, 'seen', person.caseId);
    for (const reviewer of SENSITIVE) expect((await shownCard(person.caseId, reviewer.id)).text).toContain('Status: 👀 Seen');
    await elapse(h);
    expect(h.tg.lastTextTo(alice.id)).toContain('the status is now 👀 Seen');

    // Zero calls to the team chat, and the board and its calls are unchanged.
    expect(teamCalls()).toHaveLength(teamCallsBefore);
    expect(boardCalls(h)).toHaveLength(boardCallsBefore);
    expect(await shownBoard()).toBe(boardBefore);
    expect(boardBefore).toContain('Open cases (1)');
    expect(boardBefore).not.toContain(person.reference);
    expect(boardBefore).not.toContain(compliance.reference);
  });

  it('delivers an UzSU Global only case to the global reviewer alone', async () => {
    await submitCase(h, alice, idea('Open team case.'));
    const boardBefore = await shownBoard();
    const teamCallsBefore = teamCalls().length;

    const result = await submitCase(h, alice, { type: 'COMPLIANCE', route: 'global', anonymous: false, body: 'About the Secretary-General.' });
    expect((await h.store.findCaseById(result.caseId))!.routeKey).toBe('global');
    expect(cardsTo(h, chair.id)).toHaveLength(1);
    expect((await shownCard(result.caseId, chair.id)).text).toContain(result.reference);
    for (const nobody of [secGen, deputy, manager, manager2, outsider]) expect(cardsTo(h, nobody.id)).toEqual([]);
    expect((await h.store.listCards(result.caseId)).map((c) => c.chatId)).toEqual([chair.id]);

    // The Secretary-General may not act on it; the Chairperson may.
    await press(h, secGen, 'seen', result.caseId);
    expect(lastAnswer()).toBe('You are not authorized to act on this case.');
    await press(h, chair, 'seen', result.caseId);
    expect(lastAnswer()).toBe('Status set to 👀 Seen.');
    expect((await shownCard(result.caseId, chair.id)).text).toContain('Status: 👀 Seen');
    expect(cardsTo(h, secGen.id)).toEqual([]);
    expect(h.tg.messagesTo(secGen.id)).toEqual([]);
    expect(h.tg.messagesTo(deputy.id)).toEqual([]);

    expect(teamCalls()).toHaveLength(teamCallsBefore);
    expect(await shownBoard()).toBe(boardBefore);
  });
});

describe('journey: nap and wake up', () => {
  it('holds a new team case and the board edit until /wakeup', async () => {
    const first = await submitCase(h, alice, idea('Posted before the nap.'));
    const boardEdits = live('editMessageText').length;

    // In the topic: the command is deleted and the confirmation removes itself after 15 seconds.
    await inTopic(manager, '/takeanap');
    expect(h.tg.callsOf('deleteMessage').at(-1)!.payload.chat_id).toBe(CHATS.team);
    expect(h.tg.textsTo(CHATS.team).at(-1)).toBe(
      'Taking a nap. New cases in the team topic wait until /wakeup. Private-chat cases are not affected.',
    );
    expect(h.tg.scheduled.at(-1)!.ms).toBe(15_000);
    expect(h.tg.messagesTo(manager.id)).toEqual([]);
    const teamCardsBefore = teamMessages(h).length;

    // The member is unaffected; the team chat and the board are not touched.
    const held = await submitCase(h, anon, idea('Arrives during the nap.', { anonymous: true }));
    expect(h.tg.confirmationTo(anon.id)).toContain(held.key);
    expect(teamMessages(h)).toHaveLength(teamCardsBefore);
    expect(cardsTo(h, CHATS.team)).toHaveLength(1);
    expect(live('editMessageText')).toHaveLength(boardEdits);
    expect(await shownBoard()).not.toContain(held.reference);
    expect((await h.store.listCards(held.caseId)).every((c) => c.deliveryPending)).toBe(true);
    expect(await h.app.delivery.runBatch()).toMatchObject({ copies: 0, notices: 0 });
    expect(teamMessages(h)).toHaveLength(teamCardsBefore);

    // /wakeup posts the held card, then catches the board up.
    await inTopic(manager2, '/wakeup');
    expect(h.tg.textsTo(CHATS.team).at(-1)).toBe('Awake. 1 held case posted.');
    expect(teamMessages(h)).toHaveLength(teamCardsBefore + 2);
    const card = await shownCard(held.caseId, CHATS.team);
    expect(plainText(String(teamMessages(h).at(-2)!.payload.text))).toContain('Arrives during the nap.');
    expect(card.buttons).toEqual(['seen', 'prog', 'impl', 'decl', 'reply', 'note']);
    expect(live('editMessageText')).toHaveLength(boardEdits + 1);
    const lines = (await shownBoard()).split('\n');
    expect(lines[0]).toBe('📋 Open cases (2)');
    expect(lines.slice(1, 3).sort()).toEqual(
      [`${first.reference} | Idea | ${IT} | 📥 Received | today | Alice`, `${held.reference} | Idea | ${IT} | 📥 Received | today | anonymous`].sort(),
    );
    expect(live('sendMessage')).toHaveLength(1);
    expect(await h.app.delivery.runBatch()).toMatchObject({ copies: 0, notices: 0 });
  });
});

describe('journey: silent mode', () => {
  it('sends the next team card silently after /shutup, and notifies again after /speak', async () => {
    await submitCase(h, alice, idea('Default is loud.'));
    expect(cardsTo(h, CHATS.team).at(-1)!.payload.disable_notification).toBeUndefined();

    await inTopic(manager, '/shutup');
    expect(h.tg.textsTo(CHATS.team).at(-1)).toBe('Silent mode on: no notification sounds in the team chat.');
    const quiet = await submitCase(h, alice, idea('Quiet card.'));
    expect(cardsTo(h, CHATS.team)).toHaveLength(2);
    expect(cardsTo(h, CHATS.team).at(-1)!.payload).toMatchObject({
      message_thread_id: TEAM_TOPIC,
      disable_notification: true,
    });
    expect(plainText(String(cardsTo(h, CHATS.team).at(-1)!.payload.text))).toContain(quiet.reference);

    // A confidential case reaches the reviewers' private chats with sound: the topic's switch is the topic's alone.
    await submitCase(h, alice, { type: 'COMPLIANCE', route: 'sensitive', anonymous: true, body: 'Loud in private.' });
    for (const r of SENSITIVE) expect(cardsTo(h, r.id).at(-1)!.payload.disable_notification).toBeUndefined();

    await inTopic(manager2, '/speak');
    expect(h.tg.textsTo(CHATS.team).at(-1)).toBe(
      'Speaking again: new cases and updates notify. Edits, prompts and hints stay silent.',
    );
    await submitCase(h, alice, idea('Loud again.'));
    expect(cardsTo(h, CHATS.team)).toHaveLength(3);
    expect(cardsTo(h, CHATS.team).at(-1)!.payload.disable_notification).toBeUndefined();
    // Every card was delivered to the topic, and the setting is stored.
    expect(cardsTo(h, CHATS.team).every((c) => c.payload.message_thread_id === TEAM_TOPIC)).toBe(true);
    expect(await h.app.settings.isQuiet(CHATS.team)).toBe(false);
  });

  it('silences a reviewer\'s private chat on /shutup there, and no other chat', async () => {
    await dm(deputy, '/shutup');
    expect(h.tg.lastTextTo(deputy.id)).toBe('Silent mode on: no notification sounds in this chat.');
    const result = await submitCase(h, alice, { type: 'PERSON', route: 'sensitive', anonymous: false, body: 'Quiet for one.' });
    expect(cardsTo(h, deputy.id)[0]!.payload.disable_notification).toBe(true);
    for (const r of [secGen, chair]) expect(cardsTo(h, r.id)[0]!.payload.disable_notification).toBeUndefined();
    // Relays to the quiet chat are silent too; the acting reviewer's prompt was always silent.
    await act(h, secGen, 'note', result.caseId, 'A quiet relay.');
    const relay = h.tg.messagesTo(deputy.id).at(-1)!;
    expect(plainText(String(relay.payload.text))).toContain('A quiet relay.');
    expect(relay.payload.disable_notification).toBe(true);
    expect(h.tg.messagesTo(chair.id).at(-1)!.payload.disable_notification).toBeUndefined();
    await submitCase(h, alice, idea('A loud team card.'));
    expect(cardsTo(h, CHATS.team).at(-1)!.payload.disable_notification).toBeUndefined();
  });
});

describe('journey: a reviewer naps in their private chat', () => {
  it('holds their compliance copy only, delivers it on /wakeup, and never touches the team chat', async () => {
    const teamBefore = teamCalls().length;
    await dm(secGen, '/takeanap');
    expect(h.tg.lastTextTo(secGen.id)).toBe(
      'Taking a nap. New cases and updates in this chat wait until /wakeup. Other reviewers still receive theirs.',
    );

    const result = await submitCase(h, anon, { type: 'COMPLIANCE', route: 'sensitive', anonymous: true, body: 'Held for one.' });
    // The member is unaffected.
    expect(h.tg.confirmationTo(anon.id)).toContain(result.key);
    // The other two reviewers receive it at once; the Secretary-General's copy waits.
    for (const r of [deputy, chair]) {
      expect(cardsTo(h, r.id)).toHaveLength(1);
      expect((await shownCard(result.caseId, r.id)).text).toContain('Held for one.');
    }
    expect(cardsTo(h, secGen.id)).toEqual([]);
    const copies = await h.store.listCards(result.caseId);
    expect(copies.map((c) => [c.chatId, c.deliveryPending]).sort()).toEqual(
      [[secGen.id, true], [deputy.id, false], [chair.id, false]].sort(),
    );
    expect(await h.app.delivery.runBatch()).toMatchObject({ copies: 0, notices: 0 });
    expect(cardsTo(h, secGen.id)).toEqual([]);

    // The others act meanwhile; the Secretary-General's card will show it.
    await press(h, deputy, 'seen', result.caseId);
    expect(lastAnswer()).toBe('Status set to 👀 Seen.');

    await dm(secGen, '/vibecheck');
    expect(h.tg.lastTextTo(secGen.id).split('\n')).toEqual([
      'Vibe check',
      'This chat',
      'Napping (new cases held): yes',
      'Silent mode (no sounds): no',
    ]);

    await dm(secGen, '/wakeup');
    expect(h.tg.lastTextTo(secGen.id)).toBe('Awake. 1 held case posted.');
    const card = await shownCard(result.caseId, secGen.id);
    expect(card.text).toContain('Held for one.');
    expect(card.text).toContain('Status: 👀 Seen');
    expect(card.buttons).toEqual(['prog', 'impl', 'decl', 'reply', 'note']);
    expect((await h.store.listCards(result.caseId)).every((c) => !c.deliveryPending)).toBe(true);
    expect(await h.app.delivery.runBatch()).toMatchObject({ copies: 0, notices: 0 });

    // Nothing reached the team chat at any point.
    expect(teamCalls()).toHaveLength(teamBefore);
  });

  it.skipIf(!usingPrisma())('keeps the copy held across a restart and delivers it on /wakeup', async () => {
    await dm(chair, '/takeanap');
    const result = await submitCase(h, alice, { type: 'COMPLIANCE', route: 'global', anonymous: false, body: 'Global, held.' });
    expect(cardsTo(h, chair.id)).toEqual([]);

    // A new process on the same database: a new app, a new store instance and a fresh Telegram stub.
    h = await createHarness({ store: new PrismaCaseStore(testPrisma()) });
    expect(await h.app.settings.isPaused(chair.id)).toBe(true);
    expect((await h.store.listCards(result.caseId)).map((c) => [c.chatId, c.deliveryPending])).toEqual([[chair.id, true]]);
    expect(await h.app.delivery.runBatch()).toMatchObject({ cards: 0, copies: 0, notices: 0 });
    expect(h.tg.calls.filter((c) => c.method === 'sendMessage')).toEqual([]);

    await dm(chair, '/wakeup');
    expect((await shownCard(result.caseId, chair.id)).text).toContain('Global, held.');
    expect(h.tg.lastTextTo(chair.id)).toBe('Awake. 1 held case posted.');
    // Only the chair's chat received anything: never the team chat, never another reviewer.
    expect(new Set(h.tg.calls.filter((c) => c.method === 'sendMessage').map((c) => c.payload.chat_id))).toEqual(new Set([chair.id]));
    expect(teamCalls()).toEqual([]);
  });
});

describe('journey: restart', () => {
  it.skipIf(!usingPrisma())('keeps working on the original card and board after a restart', async () => {
    const result = await submitCase(h, alice, idea('Posted before the restart.'));
    const card = await shownCard(result.caseId, CHATS.team);
    const board = (await h.app.settings.board())!;
    expect(board.chatId).toBe(CHATS.team);

    // A new process on the same database: a new app, a new store instance and a fresh Telegram stub.
    const second = await createHarness({ store: new PrismaCaseStore(testPrisma()) });
    h = second;
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('RECEIVED');

    await press(h, manager, 'seen', result.caseId);
    expect(lastAnswer()).toBe('Status set to 👀 Seen.');
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('SEEN');
    // The original card is edited in place, never posted again.
    expect(teamMessages(h)).toEqual([]);
    const cardEdits = h.tg.callsOf('editMessageText').filter((c) => c.payload.chat_id === CHATS.team && c.payload.message_id === card.messageId);
    expect(cardEdits).toHaveLength(1);
    expect(plainText(String(cardEdits[0]!.payload.text))).toContain('Status: 👀 Seen');
    // The board is edited in place as well, with no second board posted or pinned.
    expect(live('sendMessage')).toEqual([]);
    expect(live('pinChatMessage')).toEqual([]);
    expect(live('editMessageText').map((c) => c.payload.message_id)).toEqual([board.messageId]);
    expect(plainText(String(live('editMessageText')[0]!.payload.text))).toContain(`${result.reference} | Idea | ${IT} | 👀 Seen | today | Alice`);
    expect(await h.app.settings.board()).toEqual(board);
    await elapse(h);
    expect(h.tg.lastTextTo(alice.id)).toContain('the status is now 👀 Seen');
    expect(toTeamChat().filter((c) => c.method === 'sendMessage')).toEqual([]);
  });
});
