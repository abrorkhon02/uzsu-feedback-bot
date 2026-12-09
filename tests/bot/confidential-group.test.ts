import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { groupAdminCommands, groupCommands } from '../../src/copy/commands';
import { reviewer as copy } from '../../src/copy/reviewer';
import { GUARD_CACHE_MS, GUARD_FAILURE_CACHE_MS } from '../../src/services/sensitiveGuard';
import { ALLOWED_UPDATES } from '../../src/updates';
import { PrismaCaseStore } from '../../src/store/prismaStore';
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
  groupCardLinkHtml,
  lastPromptFor,
  press,
  pressInGroup,
  repliedTo,
  setConfidentialMembers,
  submitCase,
  tap,
  testPrisma,
  usingPrisma,
  type Harness,
} from '../helpers/harness';
import { caseLinkHtml, botMembership, groupText, memberChange, plainText, privateText, scopeKey, user, type ApiCall } from '../helpers/telegram';

// Confidential cases (PERSON and COMPLIANCE on the sensitive route) go to
// one card in the forum topic of a private group holding only the
// sensitive reviewers (routing.sensitive), guarded by a membership check
// before anything is posted there. The team chat never sees them, and the
// confidential group never sees team cases.

const nora = user(5550077, 'Nora', 'nora_member');
const anon = user(5550078, 'Hidden', 'hidden_member');
const { manager, secGen, deputy, chair, outsider } = PEOPLE;

const WARNING =
  'The confidential group has members other than the three reviewers; confidential cases go by private message until this is fixed.';
const NOT_HERE = 'No case with that reference is available here.';

/** Methods that put something into a chat; reads (the membership check) and deletes are not among them. */
const POSTING = new Set(['sendMessage', 'editMessageText', 'editMessageReplyMarkup', 'pinChatMessage']);

let h: Harness;
beforeEach(async () => {
  h = await createHarness({ confidentialGroup: true });
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

/** A new process on the same data. */
async function restart(): Promise<void> {
  const at = h.now.value;
  h = await createHarness({ store: usingPrisma() ? new PrismaCaseStore(testPrisma()) : h.store, confidentialGroup: true });
  h.now.value = at;
}

const person = (body: string, anonymous = false) => ({ type: 'PERSON' as const, route: 'sensitive' as const, anonymous, body });
const compliance = (body: string, anonymous = false) => ({ type: 'COMPLIANCE' as const, route: 'sensitive' as const, anonymous, body });
const idea = (body: string) => ({ type: 'IDEA' as const, department: 'IT', body, solution: 'Fix it.', anonymous: false });

/** Every call, board and failed attempts included, that posts or edits in a chat. */
function postsTo(chatId: number): ApiCall[] {
  return h.tg.allCalls.filter((c) => c.payload.chat_id === chatId && POSTING.has(c.method));
}

/** Every call aimed at a chat whose payload mentions `needle`. */
function callsMentioning(chatId: number, needle: string): ApiCall[] {
  return h.tg.allCalls.filter((c) => c.payload.chat_id === chatId && JSON.stringify(c.payload).includes(needle));
}

/** A message in the confidential group's topic (or another thread of it). */
function inGroup(who: typeof secGen, text: string, threadId: number = CONFIDENTIAL_TOPIC) {
  return h.send(groupText(who, CHATS.confidential, text, { threadId }));
}

const groupCards = () => cardsTo(h, CHATS.confidential).map((c) => plainText(String(c.payload.text)));
const lastToast = () => h.tg.callsOf('answerCallbackQuery').at(-1)!.payload;
const membershipChecks = () => h.tg.allCalls.filter((c) => c.method === 'getChatMemberCount').length;
const passGuardCache = () => {
  h.now.value = new Date(h.now.value.getTime() + GUARD_CACHE_MS + 1000);
};

/** The newest message sent to a chat whose text, as read, is `text`. */
function sentWithText(chatId: number, text: string): ApiCall {
  const call = h.tg.calls
    .filter((c) => c.method === 'sendMessage' && !c.failed && c.payload.chat_id === chatId && plainText(String(c.payload.text)) === text)
    .at(-1);
  if (!call) throw new Error(`nothing sent: ${text}`);
  return call;
}

describe('routing with a confidential group', () => {
  it('posts one card per confidential case in the group topic, and nothing to the team chat or by private message', async () => {
    const p = await submitCase(h, nora, person('A volunteer was treated unfairly.'));
    const c = await submitCase(h, anon, compliance('Receipts are missing.', true));

    const cards = cardsTo(h, CHATS.confidential);
    expect(cards.map((m) => plainText(String(m.payload.text)).split(' | ')[0])).toEqual([p.reference, c.reference]);
    for (const card of cards) {
      expect(card.payload.message_thread_id).toBe(CONFIDENTIAL_TOPIC);
      expect(plainText(String(card.payload.text))).toContain(
        'Sent to: UzSU Germany’s Leadership Team + UzSU Global Chairperson',
      );
    }
    // Zero calls to the team chat and zero private messages to the sensitive reviewers.
    expect(h.tg.allCalls.filter((call) => call.payload.chat_id === CHATS.team)).toEqual([]);
    for (const r of SENSITIVE) expect(h.tg.allCalls.filter((call) => call.payload.chat_id === r.id)).toEqual([]);
    for (const id of [p.caseId, c.caseId]) {
      expect((await h.store.listCards(id)).map((copy) => [copy.kind, copy.chatId, copy.threadId])).toEqual([
        ['SENSITIVE_CARD', CHATS.confidential, CONFIDENTIAL_TOPIC],
      ]);
    }
  });

  it('names the route "Confidential team" on the member screens, and the people on the card only', async () => {
    const p = await submitCase(h, nora, person('A volunteer was treated unfairly.'));
    const shown = h.tg.allCalls.filter((call) => call.payload.chat_id === nora.id).map((call) => plainText(typeof call.payload.text === 'string' ? call.payload.text : ''));
    expect(shown.filter((t) => t.includes('To: Confidential team'))).not.toEqual([]);
    expect(shown.filter((t) => t.includes('Leadership Team +'))).toEqual([]);
    await h.send(privateText(nora, `/status ${p.key}`));
    expect(plainText(h.tg.lastShownTo(nora.id))).toContain('To: Confidential team');
  });

  it('keeps ideas and feedback in the team topic only', async () => {
    const i = await submitCase(h, nora, idea('Longer registration.'));
    const f = await submitCase(h, nora, { type: 'FEEDBACK', department: 'INFOCOM', sentiment: 'NEGATIVE', anonymous: false, body: 'Late posts.' });
    expect(cardsTo(h, CHATS.team).map((m) => plainText(String(m.payload.text)).split(' | ')[0])).toEqual([i.reference, f.reference]);
    expect(h.tg.allCalls.filter((call) => call.payload.chat_id === CHATS.confidential)).toEqual([]);
    // No membership check is needed for a team case.
    expect(membershipChecks()).toBe(0);
  });

  it('sends "UzSU Global only" to the chair by private message only, never to the group', async () => {
    const g = await submitCase(h, nora, { type: 'COMPLIANCE', route: 'global', anonymous: false, body: 'About the leadership.' });
    expect(cardsTo(h, chair.id).map((m) => plainText(String(m.payload.text)).split(' | ')[0])).toEqual([g.reference]);
    for (const r of [secGen, deputy]) expect(h.tg.allCalls.filter((call) => call.payload.chat_id === r.id)).toEqual([]);
    expect(h.tg.allCalls.filter((call) => call.payload.chat_id === CHATS.confidential)).toEqual([]);
    expect(h.tg.allCalls.filter((call) => call.payload.chat_id === CHATS.team)).toEqual([]);
    expect((await h.store.listCards(g.caseId)).map((copy) => copy.kind)).toEqual(['DM_CARD']);
  });

  it('without routing.sensitive sends confidential cases by private message, as before', async () => {
    h = await createHarness();
    const p = await submitCase(h, nora, person('Without a group.'));
    for (const r of SENSITIVE) expect(cardsTo(h, r.id)).toHaveLength(1);
    expect(h.tg.allCalls.filter((call) => call.payload.chat_id === CHATS.confidential)).toEqual([]);
    expect(membershipChecks()).toBe(0);
    expect((await h.store.listCards(p.caseId)).map((copy) => copy.kind)).toEqual(['DM_CARD', 'DM_CARD', 'DM_CARD']);
    // A message from the confidential chat id is then an unknown group: the bot leaves it.
    await h.send(groupText(secGen, CHATS.confidential, 'hello'));
    expect(h.tg.callsOf('leaveChat').map((call) => call.payload.chat_id)).toEqual([CHATS.confidential]);
  });

  it('stays in the configured confidential group', async () => {
    await inGroup(secGen, 'hello');
    await h.send(groupText(outsider, CHATS.confidential, 'a message outside the topic'));
    expect(h.tg.callsOf('leaveChat')).toEqual([]);
  });
});

describe('actions on the card in the confidential group', () => {
  it('lets a sensitive reviewer act from the topic and refuses everyone else', async () => {
    const p = await submitCase(h, nora, person('Please look into this.'));
    await pressInGroup(h, deputy, 'seen', p.caseId);
    expect(lastToast()).toMatchObject({ text: 'Status set to 👀 Seen.' });
    expect((await h.store.findCaseById(p.caseId))!.status).toBe('SEEN');
    const card = (await h.store.listCards(p.caseId))[0]!;
    const edit = h.tg.callsOf('editMessageText').filter((call) => call.payload.chat_id === CHATS.confidential && call.payload.message_id === card.messageId).at(-1)!;
    expect(plainText(String(edit.payload.text))).toContain('Last action: 👀 Seen by Dilnoza');

    // A manager, an outsider, or a reviewer outside the topic: refused, nothing changes.
    for (const who of [manager, outsider]) {
      await pressInGroup(h, who, 'prog', p.caseId);
      expect(lastToast()).toMatchObject({ text: copy.notAuthorized });
    }
    const groupCard = (await h.store.listCards(p.caseId))[0]!;
    await h.send(groupCallbackIn(secGen, 'prog', p.caseId, 999, groupCard.messageId!));
    expect(lastToast()).toMatchObject({ text: copy.notAuthorized });
    // The same card button pressed in the team topic is refused too.
    await h.send(groupCallbackTeam(secGen, 'prog', p.caseId));
    expect(lastToast()).toMatchObject({ text: copy.notAuthorized });
    expect((await h.store.findCaseById(p.caseId))!.status).toBe('SEEN');
  });

  it('asks for the text under the card in the topic, from the presser only, and cleans up', async () => {
    const p = await submitCase(h, nora, person('Tell me what happens next.'));
    const card = (await h.store.listCards(p.caseId))[0]!;
    await pressInGroup(h, secGen, 'reply', p.caseId);
    expect(lastToast()).toMatchObject({ text: copy.promptInTopic });
    const prompt = lastPromptFor(h, secGen);
    expect(prompt.payload).toMatchObject({
      chat_id: CHATS.confidential,
      message_thread_id: CONFIDENTIAL_TOPIC,
      reply_parameters: { message_id: card.messageId },
      reply_markup: { force_reply: true, selective: true },
      disable_notification: true,
    });
    const link = await groupCardLinkHtml(h, p.caseId, p.reference, CHATS.confidential);
    expect(String(prompt.payload.text)).toBe(
      `<a href="tg://user?id=${secGen.id}">Sara</a>, reply to this message with the public reply for ${link}. The submitter will see it, signed "UzSU Germany team".`,
    );

    // Another reviewer's answer to it is deleted and ignored.
    const intruder = await answerPrompt(h, deputy, 'Not my prompt.', prompt);
    expect(h.tg.callsOf('deleteMessage').at(-1)!.payload).toEqual({ chat_id: CHATS.confidential, message_id: intruder });
    expect(await h.store.listEvents(p.caseId)).toEqual([]);

    const answer = await answerPrompt(h, secGen, 'We are on it.', prompt);
    expect((await h.store.listEvents(p.caseId)).map((e) => [e.kind, e.text, e.actorReviewerId])).toEqual([
      ['PUBLIC_REPLY', 'We are on it.', secGen.id],
    ]);
    const deleted = h.tg.callsOf('deleteMessage').map((call) => call.payload);
    expect(deleted).toContainEqual({ chat_id: CHATS.confidential, message_id: prompt.messageId });
    expect(deleted).toContainEqual({ chat_id: CHATS.confidential, message_id: answer });
    expect(h.tg.messagesTo(CHATS.confidential).at(-1)!.payload).toMatchObject({
      text: `Public reply saved on ${link}.`,
      message_thread_id: CONFIDENTIAL_TOPIC,
      disable_notification: true,
    });
    // Nothing reached the team chat or the reviewers' private chats.
    expect(h.tg.allCalls.filter((call) => call.payload.chat_id === CHATS.team)).toEqual([]);
    for (const r of SENSITIVE) expect(h.tg.messagesTo(r.id)).toEqual([]);
  });

  it('closes a case with a reason through the topic prompt', async () => {
    const p = await submitCase(h, nora, person('Closing this one.'));
    await pressInGroup(h, chair, 'decl', p.caseId);
    await answerPrompt(h, chair, 'Not something we can act on.');
    expect((await h.store.findCaseById(p.caseId))!.status).toBe('DECLINED');
    expect(h.tg.textsTo(CHATS.confidential).at(-1)).toBe(`Marked ❌ Declined on ${p.reference}.`);
  });

  it('recovers a topic prompt after a restart, from its presser only', async () => {
    const p = await submitCase(h, nora, person('Across a restart.'));
    await pressInGroup(h, deputy, 'note', p.caseId);
    const prompt = lastPromptFor(h, deputy);
    await restart();

    const intruder = await answerPrompt(h, secGen, 'Not mine.', prompt);
    expect(h.tg.callsOf('deleteMessage').at(-1)!.payload).toEqual({ chat_id: CHATS.confidential, message_id: intruder });
    expect(await h.store.listEvents(p.caseId)).toEqual([]);
    await answerPrompt(h, deputy, 'Noted after the restart.', prompt);
    expect((await h.store.listEvents(p.caseId)).map((e) => [e.kind, e.text, e.actorReviewerId])).toEqual([
      ['INTERNAL_NOTE', 'Noted after the restart.', deputy.id],
    ]);
    expect(h.tg.textsTo(CHATS.confidential).at(-1)).toBe(`Internal note saved on ${p.reference}.`);
  });

  it('never recovers a team prompt text in the confidential group, or a confidential one in the team topic', async () => {
    const p = await submitCase(h, nora, person('A confidential case.'));
    const t = await submitCase(h, nora, idea('A team case.'));
    // A bot message in the team topic that reads like a prompt for the confidential case.
    const forged = { messageId: 777001, text: `Sara, reply to this message with the internal note for ${p.reference}. The submitter never sees it.`, date: Math.floor(h.now.value.getTime() / 1000), entities: [{ type: 'text_mention' as const, offset: 0, length: 4, user: { id: secGen.id, is_bot: false, first_name: 'Sara' } }] };
    h.routing.managers = [...h.routing.managers, secGen.id];
    await h.send(groupText(secGen, CHATS.team, 'Leak attempt.', { replyTo: forged, threadId: TEAM_TOPIC }));
    // And the reverse in the confidential group, for the team case.
    const reverse = { ...forged, messageId: 777002, text: `Sara, reply to this message with the internal note for ${t.reference}. The submitter never sees it.` };
    await h.send(groupText(secGen, CHATS.confidential, 'Wrong group.', { replyTo: reverse, threadId: CONFIDENTIAL_TOPIC }));
    expect(await h.store.listEvents(p.caseId)).toEqual([]);
    expect(await h.store.listEvents(t.caseId)).toEqual([]);
  });

  it('shows a confidential case read-only in a reviewer’s private chat, with a link to the group card', async () => {
    const p = await submitCase(h, nora, person('Read it privately.'));
    await h.send(privateText(chair, `/case ${p.reference}`));
    const view = h.tg.rawTextsTo(chair.id).at(-1)!;
    expect(plainText(view)).toContain(`${p.reference} | A situation involving someone`);
    const card = (await h.store.listCards(p.caseId))[0]!;
    expect(view).toContain(`<a href="https://t.me/c/1000000077/${CONFIDENTIAL_TOPIC}/${card.messageId}">Open the live card in the confidential group</a>`);
    expect(h.tg.messagesTo(chair.id).at(-1)!.payload.reply_markup).toBeUndefined();
    // A manager gets the uniform answer for it.
    await h.send(privateText(manager, `/case ${p.reference}`));
    expect(h.tg.lastTextTo(manager.id)).toBe(NOT_HERE);
  });
});

/** A button press in the confidential group, in a given thread. */
function groupCallbackIn(who: typeof secGen, action: string, caseId: string, threadId: number, messageId: number) {
  return {
    update_id: Math.floor(Math.random() * 1e9),
    callback_query: {
      id: `cb${Math.random()}`,
      from: who,
      chat_instance: 'confidential',
      data: `r:${action}:${caseId}`,
      message: {
        message_id: messageId,
        date: 0,
        chat: { id: CHATS.confidential, type: 'supergroup' as const, title: 'Confidential' },
        from: { id: 4242, is_bot: true, first_name: 'Feedback Test Bot' },
        text: 'card',
        message_thread_id: threadId,
        is_topic_message: true,
      },
    },
  };
}

/** The same button pressed in the team topic. */
function groupCallbackTeam(who: typeof secGen, action: string, caseId: string) {
  const update = groupCallbackIn(who, action, caseId, TEAM_TOPIC, 1);
  update.callback_query.message.chat = { id: CHATS.team, type: 'supergroup', title: 'Team' };
  return update;
}

describe('/case in the confidential group', () => {
  it('posts the card again in the topic and deletes the previous card message', async () => {
    const p = await submitCase(h, nora, person('Call it up again.'));
    const old = (await h.store.listCards(p.caseId))[0]!;
    await inGroup(secGen, `/case ${p.reference}`);
    const now = (await h.store.listCards(p.caseId))[0]!;
    expect(now.messageId).not.toBe(old.messageId);
    expect(cardsTo(h, CHATS.confidential)).toHaveLength(2);
    expect(cardsTo(h, CHATS.confidential).at(-1)!.payload.message_thread_id).toBe(CONFIDENTIAL_TOPIC);
    expect(h.tg.callsOf('deleteMessage').map((c) => c.payload)).toContainEqual({ chat_id: CHATS.confidential, message_id: old.messageId });
    // The old card's buttons no longer act.
    await h.send(groupCallbackIn(secGen, 'seen', p.caseId, CONFIDENTIAL_TOPIC, old.messageId!));
    expect(lastToast()).toMatchObject({ text: copy.staleCard });
  });

  it('answers a team, global or unknown reference with the generic reply, and the team topic does the same for a confidential one', async () => {
    const p = await submitCase(h, nora, person('Confidential.'));
    const t = await submitCase(h, nora, idea('A team case.'));
    const g = await submitCase(h, nora, { type: 'PERSON', route: 'global', anonymous: false, body: 'Global.' });
    for (const ref of [t.reference, g.reference, 'UZ-ZZZZ']) {
      await inGroup(secGen, `/case ${ref}`);
      expect(h.tg.textsTo(CHATS.confidential).at(-1)).toBe(NOT_HERE);
    }
    await h.send(groupText(manager, CHATS.team, `/case ${p.reference}`, { threadId: TEAM_TOPIC }));
    expect(h.tg.textsTo(CHATS.team).at(-1)).toBe(NOT_HERE);
    expect(cardsTo(h, CHATS.confidential)).toHaveLength(1);
    expect(cardsTo(h, CHATS.team)).toHaveLength(1);
    // From someone who is not a sensitive reviewer: deleted without a word.
    const before = h.tg.messagesTo(CHATS.confidential).length;
    await inGroup(manager, `/case ${p.reference}`);
    expect(h.tg.messagesTo(CHATS.confidential)).toHaveLength(before);
  });

  it('asks for the reference on a bare /case and runs it with the answer', async () => {
    const p = await submitCase(h, nora, person('Bare case.'));
    await inGroup(secGen, '/case');
    const prompt = sentWithText(CHATS.confidential, 'Sara, reply with the case reference, for example UZ-XXXX.');
    expect(prompt.payload).toMatchObject({ message_thread_id: CONFIDENTIAL_TOPIC, reply_markup: { force_reply: true, selective: true } });
    // Another reviewer's reply is deleted without an answer.
    await h.send(groupText(deputy, CHATS.confidential, p.reference, { replyTo: repliedTo(prompt), threadId: CONFIDENTIAL_TOPIC }));
    expect(cardsTo(h, CHATS.confidential)).toHaveLength(1);
    await h.send(groupText(secGen, CHATS.confidential, p.reference, { replyTo: repliedTo(prompt), threadId: CONFIDENTIAL_TOPIC }));
    expect(cardsTo(h, CHATS.confidential)).toHaveLength(2);
    expect(h.tg.callsOf('deleteMessage').map((c) => c.payload)).toContainEqual({ chat_id: CHATS.confidential, message_id: prompt.messageId });
  });
});

describe('switches and the board in the confidential group', () => {
  it('naps, wakes up, goes silent and reports its settings, for sensitive reviewers only', async () => {
    await inGroup(outsider, '/takeanap');
    expect(await h.app.settings.isPaused(CHATS.confidential)).toBe(false);
    expect(h.tg.messagesTo(CHATS.confidential)).toEqual([]);

    await inGroup(deputy, '/takeanap');
    expect(h.tg.messagesTo(CHATS.confidential).at(-1)!.payload).toMatchObject({
      text: 'Taking a nap. New cases in this topic wait until /wakeup. Private-chat cases are not affected.',
      message_thread_id: CONFIDENTIAL_TOPIC,
      disable_notification: true,
    });
    const held = await submitCase(h, nora, person('Held by the nap.'));
    expect(cardsTo(h, CHATS.confidential)).toEqual([]);
    for (const r of SENSITIVE) expect(h.tg.messagesTo(r.id)).toEqual([]);
    // The team chat's nap is its own.
    expect(await h.app.settings.isPaused(CHATS.team)).toBe(false);

    await inGroup(secGen, '/wakeup');
    expect(groupCards().map((t) => t.split(' | ')[0])).toEqual([held.reference]);
    expect(h.tg.textsTo(CHATS.confidential).at(-1)).toBe('Awake. 1 held case posted.');

    await inGroup(chair, '/shutup');
    expect(h.tg.textsTo(CHATS.confidential).at(-1)).toBe('Silent mode on: no notification sounds in this chat.');
    await submitCase(h, nora, person('Arrives silently.'));
    expect(cardsTo(h, CHATS.confidential).at(-1)!.payload.disable_notification).toBe(true);
    expect(await h.app.settings.isQuiet(CHATS.team)).toBe(false);

    await inGroup(chair, '/vibecheck');
    expect(h.tg.textsTo(CHATS.confidential).at(-1)).toBe('Vibe check\nNapping (new cases held): no\nSilent mode (no sounds): yes\nOpen cases: 2');
    await inGroup(chair, '/speak');
    expect(await h.app.settings.isQuiet(CHATS.confidential)).toBe(false);
    await inGroup(chair, '/help');
    expect(h.tg.textsTo(CHATS.confidential).at(-1)).toContain('/case UZ-XXXX: post a card here again (reviewers)');
    expect(h.tg.allCalls.filter((c) => c.payload.chat_id === CHATS.team)).toEqual([]);
  });

  it('keeps a pinned board of confidential cases only, linked to their cards in the group', async () => {
    const p = await submitCase(h, nora, person('On the board.'));
    const t = await submitCase(h, nora, idea('Team only.'));
    const confidentialBoard = boardCalls(h).filter((c) => c.payload.chat_id === CHATS.confidential && !c.failed);
    expect(confidentialBoard.map((c) => c.method)).toEqual(['sendMessage', 'pinChatMessage']);
    const link = await groupCardLinkHtml(h, p.caseId, p.reference, CHATS.confidential);
    const text = String(confidentialBoard[0]!.payload.text);
    expect(text).toContain(`${link} | A situation involving someone | 📥 Received | today | Nora`);
    expect(confidentialBoard[0]!.payload.message_thread_id).toBe(CONFIDENTIAL_TOPIC);
    expect(text).not.toContain(t.reference);
    expect(await h.app.settings.board(CHATS.confidential)).toEqual({ chatId: CHATS.confidential, messageId: confidentialBoard[0]!.messageId });
    // The team board never names the confidential case.
    for (const call of boardCalls(h).filter((c) => c.payload.chat_id === CHATS.team)) expect(JSON.stringify(call.payload)).not.toContain(p.reference);

    // Closed in the last 30 days and the totals, after an Implemented.
    await pressInGroup(h, secGen, 'impl', p.caseId);
    await answerPrompt(h, secGen, 'Talked it through.');
    const edited = boardCalls(h).filter((c) => c.payload.chat_id === CHATS.confidential && c.method === 'editMessageText').at(-1)!;
    expect(plainText(String(edited.payload.text))).toContain(
      `📋 Open cases (0)\nNo open cases.\n\nClosed in the last 30 days\n${p.reference} | A situation involving someone | ✅ Implemented | Nora\n\nLast 12 months: ✅ 1 implemented · ❌ 0 declined · ↩️ 0 withdrawn`,
    );

    // /whatsup in the topic refreshes and pins it, with a pointer.
    await inGroup(deputy, '/whatsup');
    expect(h.tg.textsTo(CHATS.confidential).at(-1)).toBe('📋 The pinned board is updated. Tap here to see it.');
  });

  it('sets the team chat menus for the confidential group too', async () => {
    await h.app.syncProfile();
    expect(h.tg.profile.commands[scopeKey({ type: 'chat', chat_id: CHATS.confidential })]).toEqual(groupCommands);
    expect(h.tg.profile.commands[scopeKey({ type: 'chat_administrators', chat_id: CHATS.confidential })]).toEqual(groupAdminCommands);
  });
});

describe('the membership guard of the confidential group', () => {
  /** Breaks the group: one person too many. */
  const addStranger = () => setConfidentialMembers(h.tg, h.routing.sensitiveReviewers, 1);
  const fixGroup = () => setConfidentialMembers(h.tg, h.routing.sensitiveReviewers);

  it('falls back to private messages when someone else is in the group, and warns once per episode', async () => {
    addStranger();
    const first = await submitCase(h, nora, person('While a stranger is in the group.'));
    const second = await submitCase(h, anon, compliance('A second one.', true));

    expect(postsTo(CHATS.confidential)).toEqual([]);
    for (const r of SENSITIVE) {
      expect(cardsTo(h, r.id).map((m) => plainText(String(m.payload.text)).split(' | ')[0])).toEqual([first.reference, second.reference]);
      // One warning, before the first card.
      expect(h.tg.textsTo(r.id).filter((t) => t === WARNING)).toHaveLength(1);
      expect(h.tg.textsTo(r.id)[0]).toBe(WARNING);
    }
    expect(h.tg.allCalls.filter((c) => c.payload.chat_id === CHATS.team)).toEqual([]);
    // Logged with counts only.
    const logs = h.logs.join('');
    expect(logs).toContain('"event":"sensitive_group_guard_failed","members":5,"expected":4,"missingReviewers":0');
    for (const r of SENSITIVE) expect(logs).not.toContain(String(r.id));
    expect(logs).not.toContain(String(CHATS.confidential));

    // A reviewer acts on the private copy; the other private copies get a notice.
    await act(h, deputy, 'note', first.caseId, 'Handled privately.');
    expect(h.tg.lastTextTo(secGen.id)).toContain('Dilnoza added an internal note on');
    expect(postsTo(CHATS.confidential)).toEqual([]);

    // Fixed: after the cache window the batch posts the held group cards, with no new warning.
    fixGroup();
    passGuardCache();
    await h.app.delivery.runBatch();
    // The batch posts cases of the same day by reference.
    expect(groupCards().map((t) => t.split(' | ')[0])).toEqual([first.reference, second.reference].sort());
    for (const r of SENSITIVE) expect(h.tg.textsTo(r.id).filter((t) => t === WARNING)).toHaveLength(1);
    expect(h.logs.join('')).toContain('sensitive_group_guard_recovered');
    const third = await submitCase(h, nora, person('After the fix.'));
    expect(groupCards().at(-1)!.split(' | ')[0]).toBe(third.reference);
    for (const r of SENSITIVE) expect(cardsTo(h, r.id).map((m) => plainText(String(m.payload.text)).split(' | ')[0])).not.toContain(third.reference);

    // A new episode warns again, once.
    addStranger();
    passGuardCache();
    await submitCase(h, nora, person('Second episode.'));
    for (const r of SENSITIVE) expect(h.tg.textsTo(r.id).filter((t) => t === WARNING)).toHaveLength(2);
  });

  it('falls back when a reviewer is missing, and when Telegram refuses the check', async () => {
    // Deputy left; someone else took the place, so the count still matches.
    setConfidentialMembers(h.tg, [secGen.id, chair.id], 1);
    const missing = await submitCase(h, nora, person('A reviewer is missing.'));
    expect(postsTo(CHATS.confidential)).toEqual([]);
    // The reviewer who left gets no case; the two still in the group get it privately.
    expect(cardsTo(h, deputy.id)).toEqual([]);
    expect(callsMentioning(deputy.id, missing.reference)).toEqual([]);
    for (const r of [secGen, chair]) expect(cardsTo(h, r.id)).toHaveLength(1);
    expect(h.logs.join('')).toContain('"members":4,"expected":4,"missingReviewers":1');
    expect(h.logs.join('')).not.toContain(String(deputy.id));

    fixGroup();
    passGuardCache();
    // A lasting outage: a failed check is never reused, so each use asks again.
    for (let i = 0; i < 20; i += 1) h.tg.failNext('getChatMemberCount', 400, 'Bad Request: chat not found');
    const refused = await submitCase(h, nora, person('The check errors.'));
    expect(postsTo(CHATS.confidential).filter((c) => !c.failed && JSON.stringify(c.payload).includes(refused.reference))).toEqual([]);
    // A refused check keeps the last answer: the deputy is still outside and gets nothing.
    for (const r of SENSITIVE) {
      const expected = r.id === deputy.id ? [] : [missing.reference, refused.reference];
      expect(cardsTo(h, r.id).map((m) => plainText(String(m.payload.text)).split(' | ')[0])).toEqual(expected);
      // Still the same episode: one warning.
      expect(h.tg.textsTo(r.id).filter((t) => t === WARNING)).toHaveLength(1);
    }
    expect(h.logs.join('')).toContain('sensitive_group_guard_failed');
    expect(missing.caseId).not.toBe(refused.caseId);
  });

  it('sends nothing more to a reviewer who left the group, by any path', async () => {
    // A stranger breaks the group while every reviewer is in it; the deputy's private card fails to send.
    addStranger();
    h.tg.failNext('sendMessage', 403, 'Forbidden: bot was blocked by the user', deputy.id, 'Before the deputy left.');
    const before = await submitCase(h, nora, person('Before the deputy left.'));
    expect(cardsTo(h, deputy.id)).toEqual([]);

    // The deputy leaves; a failed check is reused for a few seconds only.
    setConfidentialMembers(h.tg, [secGen.id, chair.id], 2);
    h.now.value = new Date(h.now.value.getTime() + GUARD_FAILURE_CACHE_MS + 1000);
    const after = await submitCase(h, nora, person('After the deputy left.'));
    await h.app.delivery.runBatch();
    passGuardCache();
    await h.app.delivery.runBatch();
    await act(h, secGen, 'note', before.caseId, 'A note on the earlier case.');

    // Neither case, nor anything about them, reached the deputy; the others have both.
    for (const ref of [before.reference, after.reference]) expect(callsMentioning(deputy.id, ref).filter((c) => !c.failed)).toEqual([]);
    for (const r of [secGen, chair]) {
      expect(cardsTo(h, r.id).map((m) => plainText(String(m.payload.text)).split(' | ')[0])).toEqual([before.reference, after.reference]);
    }
    // /case in the deputy's private chat opens neither.
    for (const ref of [before.reference, after.reference]) {
      await h.send(privateText(deputy, `/case ${ref}`));
      expect(h.tg.lastTextTo(deputy.id)).toBe(copy.caseNotHere);
    }
  });

  it('reuses a failed check for a few seconds only', async () => {
    addStranger();
    await submitCase(h, nora, person('First.'));
    const afterFirst = membershipChecks();
    await submitCase(h, nora, person('Within the same seconds.'));
    expect(membershipChecks()).toBe(afterFirst);
    h.now.value = new Date(h.now.value.getTime() + GUARD_FAILURE_CACHE_MS + 1000);
    await submitCase(h, nora, person('A little later.'));
    expect(membershipChecks()).toBe(afterFirst + 1);
  });

  describe('a membership change is noticed at once', () => {
    const stranger = user(9990001, 'Stranger', 'stranger');

    it('subscribes to chat_member and my_chat_member updates', () => {
      expect(ALLOWED_UPDATES).toEqual(expect.arrayContaining(['chat_member', 'my_chat_member']));
    });

    it('keeps a pass for no more than a few seconds', () => {
      expect(GUARD_CACHE_MS).toBeLessThanOrEqual(10 * 1000);
    });

    it('drops a cached pass on a chat_member update, so the next case is not posted into the changed group', async () => {
      await submitCase(h, nora, person('Posted while the group was fine.'));
      const checks = membershipChecks();
      addStranger();
      await h.send(memberChange(CHATS.confidential, stranger, 'member', secGen));
      const groupPosts = postsTo(CHATS.confidential).length;
      await submitCase(h, nora, person('Right after the stranger joined.'));
      expect(membershipChecks()).toBeGreaterThan(checks);
      expect(postsTo(CHATS.confidential)).toHaveLength(groupPosts);
      for (const r of SENSITIVE) expect(h.tg.textsTo(r.id).some((t) => t.includes('Right after the stranger joined.'))).toBe(true);
    });

    it('drops a cached pass on a my_chat_member update for the group', async () => {
      await submitCase(h, nora, person('Posted while the group was fine.'));
      const checks = membershipChecks();
      await h.send(botMembership({ id: CHATS.confidential, type: 'supergroup' }, 'administrator', secGen));
      await submitCase(h, nora, person('After the bot was changed.'));
      expect(membershipChecks()).toBeGreaterThan(checks);
    });

    it('ignores membership changes in other chats', async () => {
      await submitCase(h, nora, person('Posted while the group was fine.'));
      const checks = membershipChecks();
      await h.send(memberChange(CHATS.team, stranger, 'member', secGen));
      await submitCase(h, nora, person('Within the window.'));
      expect(membershipChecks()).toBe(checks);
    });
  });

  it('reuses a passing check for at most the cache window', async () => {
    await submitCase(h, nora, person('First.'));
    expect(membershipChecks()).toBe(1);
    await submitCase(h, nora, person('Within the minute.'));
    expect(membershipChecks()).toBe(1);
    passGuardCache();
    await submitCase(h, nora, person('After the minute.'));
    expect(membershipChecks()).toBe(2);
  });

  it('holds notices and edits of a card already in the group, and sends the case privately meanwhile', async () => {
    const p = await submitCase(h, nora, person('Posted while the group was fine.'));
    const groupMessages = postsTo(CHATS.confidential).length;
    addStranger();
    passGuardCache();
    // The submitter adds a detail: nothing goes to the group, each reviewer gets the case privately.
    await h.send(privateText(nora, `/status ${p.key}`));
    await tap(h, nora, 'm:detail');
    await h.send(privateText(nora, 'A new detail.'));
    expect(postsTo(CHATS.confidential)).toHaveLength(groupMessages);
    for (const r of SENSITIVE) {
      expect(cardsTo(h, r.id)).toHaveLength(1);
      expect(h.tg.textsTo(r.id).filter((t) => t.includes('A new detail.'))).toHaveLength(1);
    }
    // A text action pressed in the group cannot post its prompt there.
    await pressInGroup(h, secGen, 'reply', p.caseId);
    expect(lastToast()).toMatchObject({ text: copy.groupUnsafe, show_alert: true });
    expect(postsTo(CHATS.confidential)).toHaveLength(groupMessages);
    // /case and /whatsup in the group post nothing either.
    await inGroup(secGen, `/case ${p.reference}`);
    await inGroup(secGen, '/whatsup');
    expect(postsTo(CHATS.confidential)).toHaveLength(groupMessages);

    // Fixed: the batch edits the card and posts the held detail in the group.
    fixGroup();
    passGuardCache();
    await h.app.delivery.runBatch();
    expect(h.tg.textsTo(CHATS.confidential).filter((t) => t.includes('A new detail.'))).toHaveLength(1);
    const card = (await h.store.listCards(p.caseId)).find((c) => c.kind === 'SENSITIVE_CARD')!;
    expect(card.refreshPending).toBe(false);
  });

  it('refuses any other post in the group while the check fails', async () => {
    addStranger();
    await inGroup(secGen, '/vibecheck');
    await inGroup(secGen, '/help');
    expect(postsTo(CHATS.confidential)).toEqual([]);
    expect(h.logs.join('')).toContain('SensitiveGroupBlockedError');
  });
});

describe('member copy with a confidential group', () => {
  it('names the private group in the type step, the reviewer choice, the preview and /privacy', async () => {
    await h.send(privateText(nora, '/start'));
    expect(h.tg.lastShownTo(nora.id)).toContain(
      'Working with someone and Compliance concerns are confidential: they go only to a private group of the Secretary-General, the Deputy Secretary-General and the UzSU Global Chairperson (by private message if that group is not available).',
    );
    await tap(h, nora, 'm:type:PERSON');
    expect(h.tg.lastShownTo(nora.id)).toContain(
      'Confidential team: a private group of the Secretary-General, the Deputy Secretary-General and the UzSU Global Chairperson (by private message if that group is not available).',
    );
    expect(h.tg.lastShownTo(nora.id)).toContain('UzSU Global only: only the UzSU Global Chairperson, by private message.');
    await tap(h, nora, 'm:route:sensitive');
    await tap(h, nora, 'm:id:named');
    await h.send(privateText(nora, 'Preview me.'));
    expect(h.tg.lastShownTo(nora.id)).toContain(
      'Seen by: only a private group of the Secretary-General, the Deputy Secretary-General and the UzSU Global Chairperson (by private message if that group is not available)',
    );
    await tap(h, nora, 'm:back');
    await tap(h, nora, 'm:back');
    await tap(h, nora, 'm:back');
    await tap(h, nora, 'm:route:global');
    await tap(h, nora, 'm:id:named');
    await h.send(privateText(nora, 'Preview me too.'));
    expect(h.tg.lastShownTo(nora.id)).toContain('Seen by: only the UzSU Global Chairperson, by private message');

    await h.send(privateText(nora, '/privacy'));
    const privacy = h.tg.lastTextTo(nora.id);
    expect(privacy).toContain(
      'Cases about working with someone and compliance concerns go only to a private group of the Secretary-General, the Deputy Secretary-General and the UzSU Global Chairperson, or to each of them by private message if that group is not available; nothing of them appears in the team chat. If you choose "UzSU Global only", the case goes only to the UzSU Global Chairperson, by private message.',
    );
    expect(privacy).toContain('in the team chat, in the confidential group and in the reviewers’ private chats');
  });

  it('keeps the private-message wording without a confidential group', async () => {
    h = await createHarness();
    await h.send(privateText(nora, '/privacy'));
    expect(h.tg.lastTextTo(nora.id)).toContain(
      'go only to the Secretary-General, the Deputy Secretary-General and the UzSU Global Chairperson, each by private message',
    );
    expect(h.tg.lastTextTo(nora.id)).not.toContain('private group');
  });
});

describe('links stay in their own chat', () => {
  it('links references in the group to the card in the group, and never into another chat', async () => {
    const p = await submitCase(h, nora, person('Linked.'));
    await press(h, chair, 'seen', p.caseId);
    const groupHtml = [...h.tg.rawTextsTo(CHATS.confidential), ...boardCalls(h).filter((c) => c.payload.chat_id === CHATS.confidential).map((c) => (typeof c.payload.text === 'string' ? c.payload.text : ''))].join('\n');
    const links = [...groupHtml.matchAll(/href="([^"]+)"/g)].map((m) => m[1]!);
    expect(links.length).toBeGreaterThan(0);
    for (const url of links) {
      if (url.startsWith('tg://user')) continue;
      expect(url.startsWith('https://t.me/c/1000000077/')).toBe(true);
    }
    expect(groupHtml).not.toContain(caseLinkHtml(p.reference));
  });
});

describe('the team chat never sees a confidential case, and the group never sees a team case', () => {
  it('keeps every payload of each chat free of the other’s references and texts', async () => {
    const t = await submitCase(h, nora, idea('A team idea body.'));
    const p = await submitCase(h, nora, person('A confidential body.'));
    await act(h, manager, 'reply', t.caseId, 'Team reply text.');
    await pressInGroup(h, secGen, 'note', p.caseId);
    await answerPrompt(h, secGen, 'Confidential note text.');
    await h.send(groupText(manager, CHATS.team, '/whatsup', { threadId: TEAM_TOPIC }));
    await inGroup(secGen, '/whatsup');
    // A case sent privately while the group fails its check.
    setConfidentialMembers(h.tg, h.routing.sensitiveReviewers, 1);
    passGuardCache();
    await submitCase(h, nora, person('Sent privately body.'));
    await h.app.delivery.runBatch();

    for (const needle of [p.reference, 'A confidential body.', 'Confidential note text.', 'Sent privately body.']) {
      expect(callsMentioning(CHATS.team, needle)).toEqual([]);
    }
    for (const needle of [t.reference, 'A team idea body.', 'Team reply text.']) {
      expect(callsMentioning(CHATS.confidential, needle)).toEqual([]);
    }
  });
});
