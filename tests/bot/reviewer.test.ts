import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaCaseStore } from '../../src/store/prismaStore';
import { renderCard } from '../../src/services/card';
import { visibleLength } from '../../src/text';
import {
  CHATS,
  PEOPLE,
  SENSITIVE,
  TEAM_TOPIC,
  act,
  elapse,
  answerPrompt,
  cardsTo,
  repliedTo,
  createHarness,
  lastPromptFor,
  press,
  submitCase,
  teamMessages,
  testPrisma,
  usingPrisma,
  type Harness,
  type Submitted,
  teamCardLinkHtml,
} from '../helpers/harness';
import { groupCallback, groupText, plainText, privateCallback, privateReply, privateText, user, type ApiCall, caseLinkHtml } from '../helpers/telegram';

const alice = user(5550001, 'Alice', 'alice_member');
const anon = user(5550002, 'Hidden', 'hidden_member');
const { manager, manager2, secGen, deputy, chair, outsider } = PEOPLE;

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

async function namedIdea(): Promise<Submitted> {
  return submitCase(h, alice, {
    type: 'IDEA',
    department: 'IT',
    anonymous: false,
    body: 'Members cannot find the event calendar.',
    solution: 'Link it from the bot.',
  });
}

async function anonymousIdea(): Promise<Submitted> {
  const result = await submitCase(h, anon, {
    type: 'IDEA',
    department: 'IT',
    anonymous: true,
    body: 'The website has broken links.',
    solution: 'Run a link checker.',
  });
  await h.app.delivery.runBatch();
  return result;
}

async function namedPerson(route: 'sensitive' | 'global' = 'sensitive'): Promise<Submitted> {
  return submitCase(h, alice, {
    type: 'PERSON',
    route,
    anonymous: false,
    body: 'A board member shouted at volunteers.',
  });
}

function answers(): ApiCall[] {
  return h.tg.calls.filter((c) => c.method === 'answerCallbackQuery');
}

function lastAnswer(): string | undefined {
  return answers().at(-1)?.payload.text as string | undefined;
}

function edits(chatId?: number): ApiCall[] {
  return h.tg.calls.filter((c) => c.method === 'editMessageText' && (chatId === undefined || c.payload.chat_id === chatId));
}

function lastCardEdit(chatId?: number): string {
  const text = edits(chatId).at(-1)?.payload.text;
  return typeof text === 'string' ? plainText(text) : '';
}

function lastPrompt(chatId: number): { messageId: number; text: string; call: ApiCall } {
  const call = h.tg.messagesTo(chatId).at(-1)!;
  return { messageId: call.messageId!, text: plainText(String(call.payload.text)), call };
}

/** The newest prompt sent to `who`, wherever it went: the team topic for a team card, else their private chat. */
function promptFor(who: typeof manager): { messageId: number; text: string; call: ApiCall } {
  const call = lastPromptFor(h, who);
  return { messageId: call.messageId!, text: plainText(String(call.payload.text)), call };
}

/** A reply to a prompt in the team topic. */
function replyInTopic(who: typeof manager, prompt: { messageId: number; text: string }, text: string | null) {
  return h.send(groupText(who, CHATS.team, text, { replyTo: { messageId: prompt.messageId, text: prompt.text }, threadId: TEAM_TOPIC }));
}

/** Message ids the bot deleted in a chat. */
function deletedIn(chatId: number): number[] {
  return h.tg.callsOf('deleteMessage').filter((c) => c.payload.chat_id === chatId).map((c) => c.payload.message_id as number);
}

function buttonTexts(call: ApiCall): string[] {
  return (call.payload.reply_markup as { inline_keyboard: { text: string }[][] }).inline_keyboard.flat().map((b) => b.text);
}

describe('team card', () => {
  it('posts one card in the team topic with the status buttons, Reply and Note', async () => {
    const result = await namedIdea();
    expect(teamMessages(h)).toHaveLength(1);
    const card = teamMessages(h)[0]!;
    expect(card.payload.message_thread_id).toBe(TEAM_TOPIC);
    const buttons = (card.payload.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard.flat();
    expect(buttons.map((b) => b.text)).toEqual(['Seen', 'In progress', 'Implemented', 'Declined', 'Reply', 'Note']);
    for (const b of buttons) expect(b.callback_data).toContain(result.caseId);
    const text = plainText(String(card.payload.text));
    expect(text).toContain('Status: 📥 Received');
    expect(text).toContain('IT (website, apps, Verify)');
    // Team cases never reach reviewer DMs.
    for (const reviewer of [...SENSITIVE, manager, manager2]) expect(cardsTo(h, reviewer.id)).toEqual([]);
  });
});

describe('team buttons', () => {
  it('Seen and In progress update the status, edit the card and push to the named submitter', async () => {
    const result = await namedIdea();
    const before = h.tg.messagesTo(alice.id).length;

    await press(h, manager, 'seen', result.caseId);
    expect(lastAnswer()).toBe('Status set to 👀 Seen.');
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('SEEN');
    expect(lastCardEdit(CHATS.team)).toContain('Status: 👀 Seen');
    // The push waits until the case had no new update for 60 seconds.
    expect(h.tg.messagesTo(alice.id)).toHaveLength(before);
    await elapse(h);
    expect(h.tg.lastTextTo(alice.id)).toBe(
      `Update on your case ${result.reference}: the status is now 👀 Seen.\n\nUzSU Germany team`,
    );

    await press(h, manager2, 'prog', result.caseId);
    expect(lastAnswer()).toBe('Status set to 🛠 In progress.');
    expect(lastCardEdit(CHATS.team)).toContain('Status: 🛠 In progress');
    await elapse(h);
    expect(h.tg.messagesTo(alice.id).length).toBe(before + 2);
    // The team topic already shows the edit: no relay message is posted there.
    expect(teamMessages(h)).toHaveLength(1);

    const events = await h.store.listEvents(result.caseId);
    expect(events.map((e) => [e.kind, e.fromStatus, e.toStatus, e.actorReviewerId])).toEqual([
      ['STATUS_CHANGE', 'RECEIVED', 'SEEN', manager.id],
      ['STATUS_CHANGE', 'SEEN', 'IN_PROGRESS', manager2.id],
    ]);
    expect(events.every((e) => e.occurredAt !== null)).toBe(true);
  });

  it('refuses a backward move', async () => {
    const result = await namedIdea();
    await press(h, manager, 'prog', result.caseId);
    await press(h, manager, 'seen', result.caseId);
    expect(lastAnswer()).toBe('The case is already at or past that status.');
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('IN_PROGRESS');
  });

  it('Implemented posts a selective forced-reply prompt under the card in the topic, and saves the answer', async () => {
    const result = await namedIdea();
    const card = teamMessages(h)[0]!;
    await press(h, manager, 'impl', result.caseId);
    expect(lastAnswer()).toBe('Reply to the bot’s message in the topic.');
    // One new message in the team chat (the prompt), none in the manager's private chat.
    expect(teamMessages(h)).toHaveLength(2);
    expect(h.tg.messagesTo(manager.id)).toEqual([]);
    const prompt = promptFor(manager);
    expect(prompt.call.payload).toMatchObject({
      chat_id: CHATS.team,
      message_thread_id: TEAM_TOPIC,
      reply_parameters: { message_id: card.messageId, allow_sending_without_reply: true },
      reply_markup: { force_reply: true, selective: true },
      disable_notification: true,
    });
    // A text mention of the presser, so only they get the reply box.
    expect(String(prompt.call.payload.text)).toBe(
      `<a href="tg://user?id=${manager.id}">Rita</a>, reply to this message with the result for ${await teamCardLinkHtml(h, result.caseId, result.reference)}. The submitter will see it.`,
    );
    expect(prompt.text).toBe(`Rita, reply to this message with the result for ${result.reference}. The submitter will see it.`);
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('RECEIVED');

    const answerId = await answerPrompt(h, manager, 'The calendar is now linked from /start.');
    const record = (await h.store.findCaseById(result.caseId))!;
    expect(record.status).toBe('IMPLEMENTED');
    expect(record.closedOn).toBe('2026-10-03');
    // The prompt and the answer are removed from the topic, and a short silent note confirms it there for 10 seconds.
    expect(teamMessages(h)).toHaveLength(3);
    expect(teamMessages(h).at(-1)!.payload).toMatchObject({
      text: `Marked ✅ Implemented on ${await teamCardLinkHtml(h, result.caseId, result.reference)}.`,
      message_thread_id: TEAM_TOPIC,
      disable_notification: true,
    });
    expect(h.tg.scheduled.at(-1)!.ms).toBe(10_000);
    expect(deletedIn(CHATS.team)).toEqual([prompt.messageId, answerId]);
    h.tg.runScheduled();
    expect(deletedIn(CHATS.team)).toEqual([prompt.messageId, answerId, teamMessages(h).at(-1)!.messageId]);
    expect(h.tg.messagesTo(manager.id)).toEqual([]);
    expect(lastCardEdit(CHATS.team)).toContain('Result:\nThe calendar is now linked from /start.');
    expect(lastCardEdit(CHATS.team)).toContain('Last action: ✅ Implemented by Rita');
    await elapse(h);
    expect(h.tg.lastTextTo(alice.id)).toBe(
      `Update on your case ${result.reference}: the status is now ✅ Implemented.\n\nResult:\nThe calendar is now linked from /start.\n\nUzSU Germany team`,
    );
    expect(buttonTexts(edits(CHATS.team).at(-1)!)).toEqual(['Reply', 'Note']);
  });

  it('Declined asks for a reason in the topic and refuses an empty or non-text answer', async () => {
    const result = await namedIdea();
    await press(h, manager, 'decl', result.caseId);
    const prompt = promptFor(manager);
    expect(prompt.text).toBe(
      `Rita, reply to this message with the reason for declining ${result.reference}. The submitter will see it.`,
    );
    const stickerId = h.tg.allCalls.length;
    await replyInTopic(manager, prompt, null);
    // The unusable answer is removed from the topic; the manager is told privately.
    expect(deletedIn(CHATS.team)).toHaveLength(1);
    expect(h.tg.lastTextTo(manager.id)).toBe('Please reply with text.');
    expect(h.tg.allCalls.slice(stickerId).some((c) => c.method === 'sendMessage' && c.payload.chat_id === CHATS.team)).toBe(false);
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('RECEIVED');
    // The hint removes itself after 30 seconds; the prompt stays for the real answer.
    const hint = h.tg.messagesTo(manager.id).at(-1)!;
    expect(hint.payload.disable_notification).toBe(true);
    expect(h.tg.scheduled.map((j) => j.ms)).toEqual([30_000]);
    h.tg.runScheduled();
    expect(deletedIn(manager.id)).toEqual([hint.messageId]);

    await replyInTopic(manager, prompt, 'Out of budget this year.');
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('DECLINED');
    await elapse(h);
    expect(h.tg.lastTextTo(alice.id)).toContain('Reason:\nOut of budget this year.');
    expect(lastCardEdit(CHATS.team)).toContain('Reason:\nOut of budget this year.');
    expect(deletedIn(CHATS.team)).toContain(prompt.messageId);
  });

  it('Reply posts a public reply signed by the team and pushes it', async () => {
    const result = await namedIdea();
    await press(h, manager, 'reply', result.caseId);
    expect(promptFor(manager).text).toBe(
      `Rita, reply to this message with the public reply for ${result.reference}. The submitter will see it, signed "UzSU Germany team".`,
    );
    await answerPrompt(h, manager, 'We will add it next week.');
    expect(lastCardEdit(CHATS.team)).toContain('Public replies:\n3 Oct, Rita: We will add it next week.');
    expect(lastCardEdit(CHATS.team)).toContain('Last action: Public reply by Rita');
    await elapse(h);
    const pushText = h.tg.lastTextTo(alice.id);
    expect(pushText).toBe(`Reply on your case ${result.reference}:\n\nWe will add it next week.\n\nUzSU Germany team`);
    expect(pushText).not.toContain('Rita');
    const [event] = await h.store.listEvents(result.caseId);
    expect(event).toMatchObject({ kind: 'PUBLIC_REPLY', text: 'We will add it next week.', actorReviewerId: manager.id });
  });

  it('Note stores an internal note and never pushes it', async () => {
    const result = await namedIdea();
    const before = h.tg.messagesTo(alice.id).length;
    await press(h, manager, 'note', result.caseId);
    expect(promptFor(manager).text).toBe(
      `Rita, reply to this message with the internal note for ${result.reference}. The submitter never sees it.`,
    );
    await answerPrompt(h, manager, 'Check with the IT lead first.');
    expect(lastCardEdit(CHATS.team)).toContain('Internal notes:\n3 Oct, Rita: Check with the IT lead first.');
    expect(lastCardEdit(CHATS.team)).toContain('Last action: Internal note by Rita');
    expect(h.tg.messagesTo(alice.id)).toHaveLength(before);
    const [event] = await h.store.listEvents(result.caseId);
    expect(event).toMatchObject({ kind: 'INTERNAL_NOTE', actorReviewerId: manager.id });
  });

  it('allows a reply and a note on a closed case', async () => {
    const result = await namedIdea();
    await h.app.cases.reviewerSetStatus(result.caseId, 'DECLINED', { id: manager.id, name: 'Rita' }, 'No');
    await act(h, manager, 'reply', result.caseId, 'Feel free to submit it again next year.');
    await elapse(h);
    expect(h.tg.lastTextTo(alice.id)).toContain('Feel free to submit it again next year.');
  });

  it('refuses a prompt that is no longer known after a restart', async () => {
    await namedIdea();
    await h.send(
      privateReply(manager, 'Late answer', {
        messageId: 99999,
        text: 'Reply to this message with the result for UZ-AAAA.',
      }),
    );
    expect(h.tg.lastTextTo(manager.id)).toBe('This prompt has expired. Press the button on the case card again.');
  });

  it('does not need the private chat: a manager who never started the bot still gets the prompt in the topic', async () => {
    const result = await namedIdea();
    for (const action of ['impl', 'decl', 'reply', 'note']) {
      h.tg.failNext('sendMessage', 403, "Forbidden: bot can't initiate conversation with a user", manager.id);
      await press(h, manager, action, result.caseId);
      expect(lastAnswer()).toBe('Reply to the bot’s message in the topic.');
    }
    expect(answers().every((c) => c.payload.show_alert === undefined)).toBe(true);
    expect(teamMessages(h)).toHaveLength(1 + 4);
    expect(h.tg.messagesTo(manager.id)).toEqual([]);
    expect(h.logs.join('')).not.toContain('prompt_dm_failed');
  });

  it('answers the button with a toast when the prompt cannot be posted in the topic', async () => {
    const result = await namedIdea();
    h.tg.failNext('sendMessage', 400, 'Bad Request: message thread not found', CHATS.team, 'reply to this message');
    await press(h, manager, 'note', result.caseId);
    expect(lastAnswer()).toBe('The prompt could not be posted. Press the button again.');
    expect(teamMessages(h)).toHaveLength(1);
    expect(h.logs.join('')).toContain('prompt_topic_failed');
  });

  it('shows an alert, and posts nothing in the team chat, when a confidential reviewer never started the bot', async () => {
    const result = await namedPerson();
    const teamBefore = teamMessages(h).length;
    for (const action of ['impl', 'decl', 'reply', 'note']) {
      h.tg.failNext('sendMessage', 403, "Forbidden: bot can't initiate conversation with a user", secGen.id);
      await press(h, secGen, action, result.caseId);
      expect(answers().at(-1)!.payload).toMatchObject({ text: 'Open @feedback_test_bot and press Start first', show_alert: true });
    }
    expect(teamMessages(h)).toHaveLength(teamBefore);
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('RECEIVED');
    expect(h.logs.join('')).toContain('prompt_dm_failed');
    expect(h.logs.join('')).not.toContain(String(secGen.id));
  });
});

describe('sensitive DM cards', () => {
  it('sends one DM copy to each of the three sensitive reviewers and nothing to the team chat', async () => {
    const result = await namedPerson();
    expect(teamMessages(h)).toEqual([]);
    for (const reviewer of SENSITIVE) {
      const cards = cardsTo(h, reviewer.id);
      expect(cards).toHaveLength(1);
      expect(String(cards[0]!.payload.text)).toContain(result.reference);
      expect(cards[0]!.payload.message_thread_id).toBeUndefined();
    }
    for (const reviewer of [manager, manager2]) expect(cardsTo(h, reviewer.id)).toEqual([]);
    const copies = await h.store.listCards(result.caseId);
    expect(copies.map((c) => [c.kind, c.chatId]).sort()).toEqual(SENSITIVE.map((r) => ['DM_CARD', r.id]).sort());
  });

  it('keeps every copy in sync when one reviewer acts, and tells the others', async () => {
    const result = await namedPerson();

    await press(h, deputy, 'seen', result.caseId);
    expect(lastAnswer()).toBe('Status set to 👀 Seen.');
    for (const reviewer of SENSITIVE) expect(lastCardEdit(reviewer.id)).toContain('Status: 👀 Seen');
    expect(h.tg.lastTextTo(secGen.id)).toBe(`Dilnoza set ${result.reference} to 👀 Seen.`);
    expect(h.tg.lastTextTo(chair.id)).toBe(`Dilnoza set ${result.reference} to 👀 Seen.`);
    // The actor sees the edit on their own copy; no relay to them.
    expect(h.tg.textsTo(deputy.id).some((t) => t.startsWith('Dilnoza set'))).toBe(false);

    // A plain forced reply in the reviewer's own DM.
    await press(h, chair, 'decl', result.caseId);
    const prompt = lastPrompt(chair.id);
    expect(prompt.text).toBe(`Reply to this message with the reason for declining ${result.reference}. The submitter will see it.`);
    expect(prompt.call.payload.reply_markup).toEqual({ force_reply: true });
    expect(prompt.call.payload.entities).toBeUndefined();
    const chairSent = h.tg.messagesTo(chair.id).length;
    const chairAnswer = await answerPrompt(h, chair, 'Handled in a personal conversation.');
    // One short silent note in the chair's own chat, and nothing in the team chat.
    expect(h.tg.messagesTo(chair.id)).toHaveLength(chairSent + 1);
    expect(h.tg.messagesTo(chair.id).at(-1)!.payload).toEqual({
      chat_id: chair.id,
      text: `Marked ❌ Declined on ${caseLinkHtml(result.reference)}.`,
      disable_notification: true,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });
    expect(h.tg.scheduled.at(-1)!.ms).toBe(10_000);
    expect(deletedIn(chair.id)).toEqual([prompt.messageId, chairAnswer]);
    for (const reviewer of SENSITIVE) {
      const last = edits(reviewer.id).at(-1)!;
      expect(plainText(String(last.payload.text))).toContain('Status: ❌ Declined');
      expect(buttonTexts(last)).toEqual(['Reply', 'Note']);
    }
    expect(h.tg.lastTextTo(secGen.id)).toBe(`Chingiz set ${result.reference} to ❌ Declined.`);
    expect(h.tg.lastTextTo(deputy.id)).toBe(`Chingiz set ${result.reference} to ❌ Declined.`);
    await elapse(h);
    expect(h.tg.lastTextTo(alice.id)).toContain('Reason:\nHandled in a personal conversation.');

    // Replies and notes reach the other reviewers too.
    await act(h, secGen, 'note', result.caseId, 'Spoke to both sides.');
    expect(lastCardEdit(secGen.id)).toContain('3 Oct, Sara: Spoke to both sides.');
    expect(h.tg.lastTextTo(deputy.id)).toBe(`Sara added an internal note on ${result.reference}:\n\nSpoke to both sides.`);
    expect(h.tg.lastTextTo(chair.id)).toBe(`Sara added an internal note on ${result.reference}:\n\nSpoke to both sides.`);
    await act(h, deputy, 'reply', result.caseId, 'Thank you for telling us.');
    expect(h.tg.lastTextTo(secGen.id)).toBe(`Dilnoza posted a public reply on ${result.reference}:\n\nThank you for telling us.`);
    await elapse(h);
    expect(h.tg.lastTextTo(alice.id)).toBe(
      `Reply on your case ${result.reference}:\n\nThank you for telling us.\n\nUzSU Germany team`,
    );

    // Relays answer the copy they belong to.
    const relay = h.tg.messagesTo(chair.id).at(-1)!;
    const chairCopy = (await h.store.listCards(result.caseId)).find((c) => c.chatId === chair.id)!;
    expect(relay.payload.reply_parameters).toMatchObject({ message_id: chairCopy.messageId });
    expect(teamMessages(h)).toEqual([]);
  });

  it('sends a global case only to the global reviewers', async () => {
    const result = await namedPerson('global');
    expect(teamMessages(h)).toEqual([]);
    expect(cardsTo(h, chair.id)).toHaveLength(1);
    expect(cardsTo(h, secGen.id)).toEqual([]);
    expect(cardsTo(h, deputy.id)).toEqual([]);

    await press(h, chair, 'prog', result.caseId);
    expect(lastAnswer()).toBe('Status set to 🛠 In progress.');
    // The Secretary-General is not a global reviewer.
    await press(h, secGen, 'impl', result.caseId);
    expect(lastAnswer()).toBe('You are not authorized to act on this case.');
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('IN_PROGRESS');
  });
});

describe('reviewer authorization', () => {
  it('refuses a non-manager in the team topic and changes nothing', async () => {
    const result = await namedIdea();
    for (const who of [outsider, secGen, chair]) {
      const callsBefore = h.tg.calls.length;
      await press(h, who, 'seen', result.caseId);
      expect(lastAnswer()).toBe('You are not authorized to act on this case.');
      expect(h.tg.calls.slice(callsBefore).map((c) => c.method)).toEqual(['answerCallbackQuery']);
    }
    await press(h, outsider, 'impl', result.caseId);
    expect(lastAnswer()).toBe('You are not authorized to act on this case.');
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('RECEIVED');
    expect(await h.store.listEvents(result.caseId)).toEqual([]);
    expect(h.tg.calls.some((c) => c.method === 'getChatMember')).toBe(false);
  });

  it('refuses a manager outside the team topic', async () => {
    const result = await namedIdea();
    // Another group: the bot leaves it and answers nothing there.
    const before = h.tg.calls.length;
    await h.send(groupCallback(manager, CHATS.other, `r:seen:${result.caseId}`));
    expect(h.tg.calls.slice(before).map((c) => [c.method, c.payload.chat_id])).toEqual([['leaveChat', CHATS.other]]);
    // The team chat without the topic, another topic, and a DM.
    await h.send(groupCallback(manager, CHATS.team, `r:seen:${result.caseId}`));
    expect(lastAnswer()).toBe('You are not authorized to act on this case.');
    await h.send(groupCallback(manager, CHATS.team, `r:seen:${result.caseId}`, TEAM_TOPIC + 1));
    expect(lastAnswer()).toBe('You are not authorized to act on this case.');
    await h.send(privateCallback(manager, `r:seen:${result.caseId}`));
    expect(lastAnswer()).toBe('You are not authorized to act on this case.');
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('RECEIVED');
  });

  it('refuses a manager pressing a DM card, from the team topic or from their own chat', async () => {
    const result = await namedPerson();
    await h.send(groupCallback(manager, CHATS.team, `r:seen:${result.caseId}`, TEAM_TOPIC));
    expect(lastAnswer()).toBe('You are not authorized to act on this case.');
    await h.send(privateCallback(manager, `r:seen:${result.caseId}`));
    expect(lastAnswer()).toBe('You are not authorized to act on this case.');
    // A sensitive reviewer pressing the same case from the team topic is refused too.
    await h.send(groupCallback(secGen, CHATS.team, `r:seen:${result.caseId}`, TEAM_TOPIC));
    expect(lastAnswer()).toBe('You are not authorized to act on this case.');
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('RECEIVED');
    expect(teamMessages(h)).toEqual([]);
  });

  it('refuses a forced reply from someone who is not allowed to act', async () => {
    const result = await namedPerson();
    await press(h, secGen, 'reply', result.caseId);
    const prompt = lastPrompt(secGen.id);
    // The prompt lives in the reviewer's private chat; a reply to it from
    // anyone else cannot come from there. A reviewer removed from the config
    // meanwhile is refused too.
    await h.send(privateReply(outsider, 'Injected reply', { messageId: prompt.messageId, text: prompt.text }));
    expect(h.tg.textsTo(outsider.id)).toEqual(['This prompt has expired. Press the button on the case card again.']);
    h.routing.sensitiveReviewers = [deputy.id, chair.id];
    await answerPrompt(h, secGen, 'Injected reply');
    expect(h.tg.lastTextTo(secGen.id)).toBe('You are not authorized to act on this case.');
    expect(await h.store.listEvents(result.caseId)).toEqual([]);
    expect(h.tg.textsTo(alice.id).join('\n')).not.toContain('Injected reply');
  });

  it('ignores an anonymous admin in the team chat', async () => {
    const result = await namedIdea();
    const card = teamMessages(h)[0]!;
    const before = h.tg.calls.length;
    await h.send(
      groupText(user(1087968824, 'Group'), CHATS.team, 'Anonymous note', {
        replyTo: { messageId: card.messageId!, text: 'card' },
        threadId: TEAM_TOPIC,
        senderChat: true,
      }),
    );
    // A private-chat command is only removed from the topic.
    await h.send(groupText(user(1087968824, 'Group'), CHATS.team, '/nap', { threadId: TEAM_TOPIC, senderChat: true }));
    expect(h.tg.calls.slice(before).map((c) => [c.method, c.payload.chat_id])).toEqual([['deleteMessage', CHATS.team]]);
    expect(await h.store.listEvents(result.caseId)).toEqual([]);
  });

  it('ignores replies to other bot messages and does not answer them', async () => {
    await namedIdea();
    const callsBefore = h.tg.calls.length;
    await h.send(groupText(manager, CHATS.team, 'chatting', { replyTo: { messageId: 1, text: 'UZ-AAAA | Idea' }, threadId: TEAM_TOPIC }));
    expect(h.tg.calls.length).toBe(callsBefore);
  });

  it('refuses a reviewer once removed from the config', async () => {
    const result = await namedPerson();
    h.routing.sensitiveReviewers = [secGen.id, chair.id];
    await press(h, deputy, 'seen', result.caseId);
    expect(lastAnswer()).toBe('You are not authorized to act on this case.');
  });
});

describe('push to named submitters only', () => {
  it('never pushes status changes or public replies for an anonymous case', async () => {
    const result = await anonymousIdea();
    const toAnon = () => h.tg.messagesTo(anon.id).length;
    const before = toAnon();
    const callsBefore = h.tg.calls.length;

    await press(h, manager, 'seen', result.caseId);
    await press(h, manager, 'prog', result.caseId);
    await act(h, manager, 'reply', result.caseId, 'Thanks, fixed most links.');
    await act(h, manager, 'impl', result.caseId, 'All links fixed.');
    // Past the push delay, through the timers and the batch too.
    await elapse(h);
    await h.app.delivery.runBatch();
    await h.app.pushes.dispatchDue();

    expect((await h.store.findCaseById(result.caseId))!.status).toBe('IMPLEMENTED');
    expect(toAnon()).toBe(before);
    const sentToAnyPrivateChat = h.tg.calls
      .slice(callsBefore)
      .filter((c) => c.method === 'sendMessage' && (c.payload.chat_id as number) > 0 && c.payload.chat_id !== manager.id);
    expect(sentToAnyPrivateChat).toEqual([]);

    // The member still reads everything with /status.
    await h.send(privateText(anon, `/status ${result.key}`));
    const view = h.tg.lastTextTo(anon.id);
    expect(view).toContain('Status: ✅ Implemented');
    expect(view).toContain('Thanks, fixed most links.');
    expect(view).toContain('All links fixed.');
  });
});

describe('/case', () => {
  const NOT_HERE = 'No case with that reference is available here.';
  /** A command in the team topic. */
  const inTopic = (who: typeof manager, text: string) => h.send(groupText(who, CHATS.team, text, { threadId: TEAM_TOPIC }));
  /** Card messages still shown in a chat. */
  const shownCards = (chatId: number) =>
    [...h.tg.shown.values()].filter((m) => m.chatId === chatId && !m.deleted && m.buttons.some((b) => b.startsWith('r:')));
  /** Every call that touched the team chat, the board included. */
  const teamCalls = () => h.tg.allCalls.filter((c) => c.payload.chat_id === CHATS.team);
  /** The team card link for a message in the test topic. */
  const link = (messageId: number) => `https://t.me/c/${String(CHATS.team).slice(4)}/${TEAM_TOPIC}/${messageId}`;

  it('reposts a team card in the topic from the topic, keeping one card per case and saying nothing else', async () => {
    const result = await namedIdea();
    const original = (await h.store.listCards(result.caseId))[0]!.messageId!;
    const before = h.tg.calls.length;
    await inTopic(manager, `/case ${result.reference.toLowerCase()}`);
    const calls = h.tg.calls.slice(before);
    const reposted = cardsTo(h, CHATS.team).at(-1)!;
    // The command is deleted, the card is posted again, and then the old card is deleted.
    expect(calls.map((c) => [c.method, c.payload.chat_id, c.payload.message_id ?? null])).toEqual([
      ['deleteMessage', CHATS.team, expect.any(Number)],
      ['sendMessage', CHATS.team, null],
      ['deleteMessage', CHATS.team, original],
    ]);
    expect(reposted.payload).toMatchObject({ message_thread_id: TEAM_TOPIC });
    expect(String(reposted.payload.text)).toContain(result.reference);
    expect(reposted.payload.disable_notification).toBe(true);
    const [copy] = await h.store.listCards(result.caseId);
    expect(copy!.messageId).toBe(reposted.messageId);

    // Twice: still exactly one card for the case in the topic.
    await inTopic(manager2, `/case ${result.reference}`);
    expect(shownCards(CHATS.team).map((m) => m.messageId)).toEqual([(await h.store.listCards(result.caseId))[0]!.messageId]);
    expect(cardsTo(h, CHATS.team)).toHaveLength(3);
    // No confirmation anywhere, and nothing in the managers' private chats.
    expect(teamMessages(h).filter((m) => !String(m.payload.text).includes(result.reference))).toEqual([]);
    expect(h.tg.messagesTo(manager.id)).toEqual([]);
    expect(h.tg.messagesTo(manager2.id)).toEqual([]);
  });

  it('refuses the buttons of an old card whose delete failed, without acting on the case', async () => {
    const result = await namedIdea();
    const old = (await h.store.listCards(result.caseId))[0]!.messageId!;
    // The first refusal hits the command message, the second the old card.
    h.tg.failNext('deleteMessage', 400, 'Bad Request: message can\'t be deleted', CHATS.team);
    h.tg.failNext('deleteMessage', 400, 'Bad Request: message can\'t be deleted', CHATS.team);
    await inTopic(manager, `/case ${result.reference}`);
    expect(shownCards(CHATS.team).map((m) => m.messageId)).toContain(old);
    const fresh = (await h.store.listCards(result.caseId))[0]!.messageId!;
    expect(fresh).not.toBe(old);

    const sendsBefore = h.tg.callsOf('sendMessage').length;
    for (const action of ['seen', 'prog', 'decl', 'note']) {
      await h.send(groupCallback(manager, CHATS.team, `r:${action}:${result.caseId}`, TEAM_TOPIC, old));
      expect(lastAnswer(), action).toBe('This card was posted again. Use the newest card.');
    }
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('RECEIVED');
    expect(await h.store.listEvents(result.caseId)).toEqual([]);
    expect(h.tg.callsOf('sendMessage')).toHaveLength(sendsBefore);
    // The new card works.
    await h.send(groupCallback(manager, CHATS.team, `r:seen:${result.caseId}`, TEAM_TOPIC, fresh));
    expect(lastAnswer()).toBe('Status set to 👀 Seen.');
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('SEEN');
  });

  it('gives a confidential reference in the topic the same reply as an unknown one, and nothing else', async () => {
    const person = await namedPerson();
    const global = await namedPerson('global');
    const replies: string[] = [];
    for (const reference of [person.reference, global.reference, 'UZ-ZZZZ']) {
      const before = h.tg.allCalls.length;
      await inTopic(manager, `/case ${reference}`);
      const calls = h.tg.allCalls.slice(before);
      expect(calls.map((c) => [c.method, c.payload.chat_id]), reference).toEqual([
        ['deleteMessage', CHATS.team],
        ['sendMessage', CHATS.team],
      ]);
      expect(calls[1]!.payload).toMatchObject({ message_thread_id: TEAM_TOPIC, disable_notification: true });
      replies.push(String(calls[1]!.payload.text));
      expect(h.tg.scheduled.at(-1)!.ms).toBe(15_000);
    }
    expect(replies).toEqual([NOT_HERE, NOT_HERE, NOT_HERE]);
    // Nothing of the confidential cases reached the team chat.
    for (const t of teamCalls().map((c) => (typeof c.payload.text === 'string' ? c.payload.text : ''))) {
      for (const absent of [person.reference, global.reference, 'shouted at volunteers', 'situation involving']) {
        expect(t).not.toContain(absent);
      }
    }
    // Their copies are untouched.
    for (const r of SENSITIVE) expect(cardsTo(h, r.id)).toHaveLength(r.id === chair.id ? 2 : 1);
  });

  it('keeps the read-only view within Telegram\'s length limit when the card is close to it', async () => {
    const result = await submitCase(h, alice, {
      type: 'IDEA',
      department: 'IT',
      body: 'b'.repeat(1200),
      solution: 's'.repeat(1200),
      anonymous: false,
    });
    const cardLength = async () => {
      const record = (await h.store.findCaseById(result.caseId))!;
      return visibleLength(renderCard(record, await h.store.listEvents(result.caseId), h.routing, 2026));
    };
    await act(h, manager, 'note', result.caseId, 'n'.repeat(800));
    const withOne = await cardLength();
    await act(h, manager, 'note', result.caseId, 'm'.repeat(100));
    const entry = (await cardLength()) - withOne - 100;
    const fill = 4090 - (await cardLength()) - entry;
    expect(fill).toBeGreaterThan(0);
    expect(fill).toBeLessThanOrEqual(800);
    await act(h, manager, 'note', result.caseId, 'x'.repeat(fill));
    expect(await cardLength()).toBe(4090);

    const before = h.tg.calls.length;
    await h.send(privateText(manager, `/case ${result.reference}`));
    expect(h.tg.calls.slice(before).filter((c) => c.failed)).toEqual([]);
    const view = String(h.tg.messagesTo(manager.id).at(-1)!.payload.text);
    expect(visibleLength(view)).toBeLessThanOrEqual(4096);
    expect(plainText(view)).toContain(result.reference);
    expect(plainText(view).endsWith('Open the live card in the team topic')).toBe(true);
  });

  it('shows a team case read-only in a manager\'s private chat, with a link to the live card, and sends nothing to the team chat', async () => {
    const result = await namedIdea();
    const [copy] = await h.store.listCards(result.caseId);
    const teamBefore = teamCalls().length;
    await h.send(privateText(manager, `/case ${result.reference}`));
    const view = h.tg.messagesTo(manager.id).at(-1)!;
    const text = plainText(String(view.payload.text));
    expect(text).toContain(result.reference);
    expect(text).toContain('Members cannot find the event calendar.');
    expect(text.endsWith('Open the live card in the team topic')).toBe(true);
    expect(String(view.payload.text)).toContain(`<a href="${link(copy!.messageId!)}">`);
    expect(view.payload.reply_markup).toBeUndefined();
    expect(teamCalls()).toHaveLength(teamBefore);
    // No copy is recorded for the view.
    expect(await h.store.listCards(result.caseId)).toEqual([copy]);

    // Again: the previous view is replaced.
    await h.send(privateText(manager, `/case ${result.reference}`));
    expect(h.tg.callsOf('deleteMessage').at(-1)!.payload).toEqual({ chat_id: manager.id, message_id: view.messageId });
    expect([...h.tg.shown.values()].filter((m) => m.chatId === manager.id && !m.deleted)).toHaveLength(1);
    expect(teamCalls()).toHaveLength(teamBefore);
    // A manager acting meanwhile is linked to the same live card.
    await press(h, manager, 'seen', result.caseId);
    await h.send(privateText(manager2, `/case ${result.reference}`));
    expect(plainText(String(h.tg.messagesTo(manager2.id).at(-1)!.payload.text))).toContain('Status: 👀 Seen');
  });

  it('says in the private chat when a team card is not posted yet, instead of linking', async () => {
    await h.send(groupText(manager, CHATS.team, '/takeanap', { threadId: TEAM_TOPIC }));
    const held = await namedIdea();
    await h.send(privateText(manager, `/case ${held.reference}`));
    const view = String(h.tg.messagesTo(manager.id).at(-1)!.payload.text);
    expect(plainText(view)).toContain(held.reference);
    expect(plainText(view).endsWith(
      'This card is not posted in the team topic yet: it waits for /wakeup there or for a delivery retry.',
    )).toBe(true);
    expect(view).not.toContain('<a href="https://t.me/c/');
    expect(cardsTo(h, CHATS.team)).toEqual([]);
  });

  it('reposts a DM card in the reviewer\'s own chat only, and deletes the previous one', async () => {
    const result = await namedPerson();
    const old = (await h.store.listCards(result.caseId)).find((c) => c.chatId === deputy.id)!.messageId!;
    await h.send(privateText(deputy, `/case ${result.reference}`));
    const reposted = h.tg.messagesTo(deputy.id).at(-1)!;
    expect(String(reposted.payload.text)).toContain(result.reference);
    const copy = (await h.store.listCards(result.caseId)).find((c) => c.chatId === deputy.id)!;
    expect(copy.messageId).toBe(reposted.messageId);
    expect(h.tg.callsOf('deleteMessage').at(-1)!.payload).toEqual({ chat_id: deputy.id, message_id: old });
    expect(shownCards(deputy.id).map((m) => m.messageId)).toEqual([reposted.messageId]);
    // The other reviewers' copies are untouched.
    for (const r of [secGen, chair]) expect(cardsTo(h, r.id)).toHaveLength(1);

    // In the team topic: removed, and a reviewer who is not a manager gets nothing.
    const before = h.tg.calls.length;
    await inTopic(deputy, `/case ${result.reference}`);
    expect(h.tg.calls.slice(before).map((c) => [c.method, c.payload.chat_id])).toEqual([['deleteMessage', CHATS.team]]);
    expect(teamMessages(h)).toEqual([]);
  });

  it('refuses the buttons of an old DM card whose delete failed', async () => {
    const result = await namedPerson();
    const old = (await h.store.listCards(result.caseId)).find((c) => c.chatId === deputy.id)!.messageId!;
    h.tg.failNext('deleteMessage', 400, 'Bad Request: message can\'t be deleted', deputy.id);
    await h.send(privateText(deputy, `/case ${result.reference}`));
    await h.send(privateCallback(deputy, `r:seen:${result.caseId}`, old));
    expect(lastAnswer()).toBe('This card was posted again. Use the newest card.');
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('RECEIVED');
    await press(h, deputy, 'seen', result.caseId);
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('SEEN');
  });

  it('gives one answer to everyone who may not see the case', async () => {
    const result = await namedIdea();
    const person = await namedPerson();
    // In another group the bot answers nothing and leaves.
    const otherBefore = h.tg.calls.length;
    await h.send(groupText(manager, CHATS.other, `/case ${result.reference}`));
    expect(h.tg.calls.slice(otherBefore).map((c) => [c.method, c.payload.chat_id])).toEqual([['leaveChat', CHATS.other]]);
    await h.send(privateText(manager, `/case ${person.reference}`));
    expect(h.tg.lastTextTo(manager.id)).toBe(NOT_HERE);
    await h.send(privateText(manager, '/case UZ-ZZZZ'));
    expect(h.tg.lastTextTo(manager.id)).toBe(NOT_HERE);
    // A reviewer who is not a manager may not see a team case.
    await h.send(privateText(secGen, `/case ${result.reference}`));
    expect(h.tg.lastTextTo(secGen.id)).toBe(NOT_HERE);
    // Anyone else in the team topic: the command is removed, nothing is said.
    const before = h.tg.calls.length;
    await inTopic(outsider, `/case ${result.reference}`);
    expect(h.tg.calls.slice(before).map((c) => c.method)).toEqual(['deleteMessage']);
    // Someone who reviews nothing gets the member flow's usual answer in a private chat.
    await h.send(privateText(outsider, `/case ${result.reference}`));
    expect(h.tg.lastTextTo(outsider.id)).toBe(
      'Use the menu below to send a new case or check one. You can also paste your access key here.',
    );
  });

  it('does not reveal a case whose first delivery failed until the retry releases it', async () => {
    // A case stored but never released, as after a failed first delivery.
    const { record } = await h.app.cases.createCase(
      { type: 'IDEA', department: 'IT', region: null, sentiment: null, body: 'Pending case.', solution: 'Wait.', routeKey: 'team' },
      null,
    );
    await h.send(privateText(manager, `/case ${record.reference}`));
    expect(h.tg.lastTextTo(manager.id)).toBe(NOT_HERE);
    await inTopic(manager, `/case ${record.reference}`);
    expect(h.tg.textsTo(CHATS.team)).toEqual([NOT_HERE]);
    expect(cardsTo(h, CHATS.team)).toEqual([]);
    expect(await h.app.delivery.runBatch()).toMatchObject({ cards: 1 });
    expect(String(cardsTo(h, CHATS.team).at(-1)!.payload.text)).toContain(record.reference);
  });

  it('shows an anonymous case at once, without identity', async () => {
    const result = await submitCase(h, anon, {
      type: 'IDEA',
      department: 'IT',
      anonymous: true,
      body: 'Visible at once.',
      solution: 'Nothing to wait for.',
    });
    await inTopic(manager, `/case ${result.reference}`);
    expect(cardsTo(h, CHATS.team)).toHaveLength(2);
    const reposted = String(cardsTo(h, CHATS.team).at(-1)!.payload.text);
    expect(reposted).toContain(result.reference);
    await h.send(privateText(manager, `/case ${result.reference}`));
    const view = String(h.tg.messagesTo(manager.id).at(-1)!.payload.text);
    for (const text of [reposted, view]) {
      for (const value of ['Hidden', 'hidden_member', String(anon.id)]) expect(text).not.toContain(value);
    }
  });
});

describe('team text actions in the topic', () => {
  /** Every message the bot sent to the team chat that is still shown, as ids. */
  function shownInTeam(): number[] {
    return [...h.tg.shown.values()].filter((m) => m.chatId === CHATS.team && !m.deleted).map((m) => m.messageId);
  }

  it('mentions only the presser, and escapes the name', async () => {
    const odd = user(6660009, 'Tom <b> & Co', undefined, 'Ng');
    h.routing.managers = [...h.routing.managers, odd.id];
    const result = await namedIdea();
    await press(h, odd, 'note', result.caseId);
    expect(String(lastPromptFor(h, odd).payload.text)).toBe(
      `<a href="tg://user?id=${odd.id}">Tom &lt;b&gt; &amp; Co Ng</a>, reply to this message with the internal note for ${await teamCardLinkHtml(h, result.caseId, result.reference)}. The submitter never sees it.`,
    );
    await answerPrompt(h, odd, 'Fine.');
    expect((await h.store.listEvents(result.caseId)).map((e) => e.actorName)).toEqual(['Tom <b> & Co Ng']);
  });

  it('deletes and ignores an answer from another manager, a non-manager or an anonymous admin, without a word', async () => {
    const result = await namedIdea();
    await press(h, manager, 'reply', result.caseId);
    const prompt = promptFor(manager);
    const sendsBefore = h.tg.calls.filter((c) => c.method === 'sendMessage').length;

    const intruders = [
      groupText(manager2, CHATS.team, 'From another manager', { replyTo: prompt, threadId: TEAM_TOPIC }),
      groupText(outsider, CHATS.team, 'From a member of the group', { replyTo: prompt, threadId: TEAM_TOPIC }),
      groupText(secGen, CHATS.team, 'From a confidential reviewer', { replyTo: prompt, threadId: TEAM_TOPIC }),
      groupText(user(1087968824, 'Group'), CHATS.team, 'From an anonymous admin', { replyTo: prompt, threadId: TEAM_TOPIC, senderChat: true }),
    ];
    for (const update of intruders) {
      const before = h.tg.callsOf('deleteMessage').length;
      await h.send(update);
      expect(h.tg.callsOf('deleteMessage').slice(before).map((c) => c.payload)).toEqual([
        { chat_id: CHATS.team, message_id: update.message!.message_id },
      ]);
    }
    // Nothing saved, nothing said anywhere, the prompt is still there.
    expect(await h.store.listEvents(result.caseId)).toEqual([]);
    expect(h.tg.calls.filter((c) => c.method === 'sendMessage')).toHaveLength(sendsBefore);
    expect(h.tg.textsTo(alice.id).join('\n')).not.toContain('From ');
    expect(shownInTeam()).toContain(prompt.messageId);

    // The presser can still answer it.
    await answerPrompt(h, manager, 'The real reply.');
    expect((await h.store.listEvents(result.caseId)).map((e) => [e.text, e.actorReviewerId])).toEqual([['The real reply.', manager.id]]);
    expect(shownInTeam()).not.toContain(prompt.messageId);
  });

  it('deletes the answer of a presser who is no longer a manager, and saves nothing', async () => {
    const result = await namedIdea();
    await press(h, manager, 'note', result.caseId);
    const prompt = promptFor(manager);
    h.routing.managers = [manager2.id];
    const answerId = await answerPrompt(h, manager, 'Too late.');
    expect(h.tg.callsOf('deleteMessage').map((c) => c.payload.message_id)).toEqual([answerId]);
    expect(await h.store.listEvents(result.caseId)).toEqual([]);
    expect(shownInTeam()).toContain(prompt.messageId);
  });

  it('takes an answer in the topic only: the same reply outside it is deleted and saves nothing', async () => {
    const result = await namedIdea();
    await press(h, manager, 'note', result.caseId);
    const prompt = promptFor(manager);
    const update = groupText(manager, CHATS.team, 'Wrong place.', { replyTo: prompt });
    await h.send(update);
    expect(h.tg.callsOf('deleteMessage').map((c) => c.payload)).toEqual([{ chat_id: CHATS.team, message_id: update.message!.message_id }]);
    expect(await h.store.listEvents(result.caseId)).toEqual([]);
  });

  it('deletes the prompt of the topic when it expires, and an answer to it afterwards', async () => {
    const result = await namedIdea();
    await press(h, manager, 'note', result.caseId);
    const prompt = promptFor(manager);
    h.now.value = new Date(h.now.value.getTime() + 23 * 60 * 60 * 1000);
    await h.app.purgeSessions();
    expect(h.tg.callsOf('deleteMessage')).toEqual([]);
    h.now.value = new Date(h.now.value.getTime() + 2 * 60 * 60 * 1000);
    await h.app.purgeSessions();
    expect(h.tg.callsOf('deleteMessage').map((c) => c.payload)).toEqual([{ chat_id: CHATS.team, message_id: prompt.messageId }]);

    // A late answer (the prompt may still be on screen on another client) is deleted, and only the manager hears of it, privately.
    const teamSends = teamMessages(h).length;
    const answerId = await answerPrompt(h, manager, 'Late.');
    expect(h.tg.callsOf('deleteMessage').at(-1)!.payload).toEqual({ chat_id: CHATS.team, message_id: answerId });
    expect(teamMessages(h)).toHaveLength(teamSends);
    expect(h.tg.lastTextTo(manager.id)).toBe('This prompt has expired. Press the button on the case card again.');
    expect(await h.store.listEvents(result.caseId)).toEqual([]);
  });

  it('deletes an answer to an unknown prompt in the topic, as after a restart', async () => {
    await namedIdea();
    const stale = { messageId: 99999, text: 'Rita, reply to this message with the result for UZ-AAAA.' };
    const mine = groupText(manager, CHATS.team, 'Late answer', { replyTo: stale, threadId: TEAM_TOPIC });
    await h.send(mine);
    expect(h.tg.callsOf('deleteMessage').map((c) => c.payload)).toEqual([{ chat_id: CHATS.team, message_id: mine.message!.message_id }]);
    expect(h.tg.lastTextTo(manager.id)).toBe('This prompt has expired. Press the button on the case card again.');
    // Someone else: deleted, nothing said.
    const theirs = groupText(outsider, CHATS.team, 'Me too', { replyTo: stale, threadId: TEAM_TOPIC });
    const sends = h.tg.calls.filter((c) => c.method === 'sendMessage').length;
    await h.send(theirs);
    expect(h.tg.callsOf('deleteMessage').at(-1)!.payload).toEqual({ chat_id: CHATS.team, message_id: theirs.message!.message_id });
    expect(h.tg.calls.filter((c) => c.method === 'sendMessage')).toHaveLength(sends);
  });

  it('refuses a status that is no longer possible, and removes both messages', async () => {
    const result = await namedIdea();
    await press(h, manager, 'impl', result.caseId);
    const prompt = promptFor(manager);
    await h.app.cases.reviewerSetStatus(result.caseId, 'DECLINED', { id: manager2.id, name: 'Max' }, 'No.');
    const answerId = await answerPrompt(h, manager, 'Done.');
    expect(h.tg.lastTextTo(manager.id)).toBe('This case is closed.');
    expect(h.tg.callsOf('deleteMessage').map((c) => c.payload.message_id)).toEqual([prompt.messageId, answerId]);
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('DECLINED');
  });

  it('works the same on a card reposted with /case', async () => {
    const result = await namedIdea();
    await h.send(groupText(manager, CHATS.team, `/case ${result.reference}`, { threadId: TEAM_TOPIC }));
    const reposted = cardsTo(h, CHATS.team).at(-1)!;
    expect(reposted.messageId).not.toBe(cardsTo(h, CHATS.team)[0]!.messageId);
    await h.send(groupCallback(manager2, CHATS.team, `r:note:${result.caseId}`, TEAM_TOPIC, reposted.messageId));
    const prompt = promptFor(manager2);
    expect(prompt.call.payload).toMatchObject({
      chat_id: CHATS.team,
      message_thread_id: TEAM_TOPIC,
      reply_parameters: { message_id: reposted.messageId },
      reply_markup: { force_reply: true, selective: true },
    });
    await answerPrompt(h, manager2, 'From the reposted card.');
    expect((await h.store.listEvents(result.caseId)).map((e) => e.text)).toEqual(['From the reposted card.']);
    expect(shownInTeam()).not.toContain(prompt.messageId);
  });

  it('keeps sensitive and global prompts in the reviewer\'s private chat, plain and out of the team chat', async () => {
    const sensitive = await namedPerson();
    const global = await namedPerson('global');
    const teamBefore = h.tg.allCalls.filter((c) => c.payload.chat_id === CHATS.team).length;
    for (const [who, result] of [
      [deputy, sensitive],
      [chair, global],
    ] as const) {
      await press(h, who, 'note', result.caseId);
      expect(lastAnswer()).toBe('Reply to the bot’s message to continue.');
      const prompt = promptFor(who);
      expect(prompt.call.payload.chat_id).toBe(who.id);
      expect(prompt.call.payload.reply_markup).toEqual({ force_reply: true });
      expect(prompt.call.payload.message_thread_id).toBeUndefined();
      expect(prompt.call.payload.reply_parameters).toBeUndefined();
      expect(String(prompt.call.payload.text)).not.toContain('tg://user');
      const answerId = await answerPrompt(h, who, 'Private note.');
      expect(deletedIn(who.id)).toEqual([prompt.messageId, answerId]);
      expect((await h.store.listEvents(result.caseId)).map((e) => e.text)).toEqual(['Private note.']);
    }
    expect(h.tg.allCalls.filter((c) => c.payload.chat_id === CHATS.team)).toHaveLength(teamBefore);
  });
});

describe('prompts in private chats', () => {
  it('does not treat a member\'s reply to another bot message as a reviewer answer', async () => {
    await namedPerson();
    const before = h.tg.calls.length;
    await h.send(privateReply(alice, 'thanks', { messageId: 1, text: 'Your case UZ-AAAA was sent.' }));
    const calls = h.tg.calls.slice(before);
    expect(calls.every((c) => c.payload.chat_id !== CHATS.team)).toBe(true);
    expect(calls.some((c) => typeof c.payload.text === 'string' && c.payload.text.includes('not authorized'))).toBe(false);
  });
});

describe('prompts across a restart, confirmations and repeats', () => {
  const EXPIRED = 'This prompt has expired. Press the button on the case card again.';
  /** A new process on the same data: a new app, a new store instance for PostgreSQL, a fresh Telegram stub. */
  async function restart(): Promise<void> {
    const at = h.now.value;
    h = await createHarness({ store: usingPrisma() ? new PrismaCaseStore(testPrisma()) : h.store });
    h.now.value = at;
  }
  const replies = (id: string) => h.store.listEvents(id).then((events) => events.filter((e) => e.kind === 'PUBLIC_REPLY'));
  const pushesTo = (who: typeof alice, reference: string) =>
    h.tg.textsTo(who.id).filter((t) => t.startsWith(`Reply on your case ${reference}`));

  it('saves an answer to a private-chat prompt sent before a restart, once, and confirms it', async () => {
    const result = await namedPerson();
    await press(h, deputy, 'reply', result.caseId);
    const prompt = lastPromptFor(h, deputy);
    h.now.value = new Date(h.now.value.getTime() + 60_000);
    await restart();

    const answer = await answerPrompt(h, deputy, 'Answered after the restart.', prompt);
    expect((await replies(result.caseId)).map((e) => [e.text, e.actorReviewerId])).toEqual([
      ['Answered after the restart.', deputy.id],
    ]);
    await elapse(h);
    expect(pushesTo(alice, result.reference)).toHaveLength(1);
    expect(h.tg.textsTo(deputy.id)).not.toContain(EXPIRED);
    // The prompt and the answer are removed, and a 10-second note confirms it in the same chat.
    expect(h.tg.callsOf('deleteMessage').map((c) => c.payload)).toEqual([
      { chat_id: deputy.id, message_id: prompt.messageId },
      { chat_id: deputy.id, message_id: answer },
    ]);
    expect(h.tg.messagesTo(deputy.id).at(-1)!.payload).toMatchObject({
      text: `Public reply saved on ${caseLinkHtml(result.reference)}.`,
      disable_notification: true,
    });
    expect(h.tg.scheduled.at(-1)!.ms).toBe(10_000);

    // A second answer to the same prompt message is not recovered again.
    await answerPrompt(h, deputy, 'A second answer.', prompt);
    expect(h.tg.lastTextTo(deputy.id)).toBe(EXPIRED);
    expect(await replies(result.caseId)).toHaveLength(1);
  });

  it('saves an answer to a topic prompt sent before a restart from its presser only', async () => {
    const result = await namedIdea();
    await press(h, manager, 'note', result.caseId);
    const prompt = lastPromptFor(h, manager);
    await restart();

    // Another manager replying to the recovered prompt: deleted and ignored, silently.
    const before = h.tg.calls.length;
    const intruder = await answerPrompt(h, manager2, 'Not mine to answer.', prompt);
    expect(h.tg.calls.slice(before).map((c) => c.payload)).toEqual([{ chat_id: CHATS.team, message_id: intruder }]);
    expect(await h.store.listEvents(result.caseId)).toEqual([]);

    await answerPrompt(h, manager, 'Noted after the restart.', prompt);
    expect((await h.store.listEvents(result.caseId)).map((e) => [e.kind, e.text, e.actorReviewerId])).toEqual([
      ['INTERNAL_NOTE', 'Noted after the restart.', manager.id],
    ]);
    expect(teamMessages(h).at(-1)!.payload).toMatchObject({
      text: `Internal note saved on ${await teamCardLinkHtml(h, result.caseId, result.reference)}.`,
      message_thread_id: TEAM_TOPIC,
      disable_notification: true,
    });
    expect(h.tg.messagesTo(manager.id)).toEqual([]);
  });

  it('still treats a prompt past its 24 hours as expired after a restart', async () => {
    const person = await namedPerson();
    const idea = await namedIdea();
    await press(h, deputy, 'reply', person.caseId);
    const dmPrompt = lastPromptFor(h, deputy);
    await press(h, manager, 'reply', idea.caseId);
    const topicPrompt = lastPromptFor(h, manager);
    h.now.value = new Date(h.now.value.getTime() + 24 * 60 * 60 * 1000 + 1000);
    await restart();

    await answerPrompt(h, deputy, 'Too late.', dmPrompt);
    expect(h.tg.lastTextTo(deputy.id)).toBe(EXPIRED);
    const answer = await answerPrompt(h, manager, 'Too late too.', topicPrompt);
    expect(h.tg.callsOf('deleteMessage').at(-1)!.payload).toEqual({ chat_id: CHATS.team, message_id: answer });
    expect(h.tg.lastTextTo(manager.id)).toBe(EXPIRED);
    expect(await replies(person.caseId)).toEqual([]);
    expect(await replies(idea.caseId)).toEqual([]);
    expect(h.tg.textsTo(alice.id).filter((t) => t.startsWith('Reply on your case'))).toEqual([]);
  });

  it('never treats another message as a prompt', async () => {
    const result = await namedPerson();
    const idea = await namedIdea();
    await press(h, secGen, 'seen', result.caseId);
    const relay = h.tg.messagesTo(deputy.id).at(-1)!;
    expect(plainText(String(relay.payload.text))).toBe(`Sara set ${result.reference} to 👀 Seen.`);
    await press(h, deputy, 'reply', result.caseId);
    const dmPrompt = lastPromptFor(h, deputy);
    await press(h, manager, 'reply', idea.caseId);
    const topicPrompt = lastPromptFor(h, manager);
    await restart();

    // A reply to the bot's relay: not a prompt, nothing saved.
    await h.send(privateReply(deputy, 'A reply to a relay.', repliedTo(relay)));
    // The prompt text sent by someone other than the bot.
    await h.send(privateReply(deputy, 'Forged.', { ...repliedTo(dmPrompt), from: deputy }));
    // A topic prompt without the presser's mention entity cannot name its presser.
    const bare = await answerPrompt(h, manager, 'No mention.', { ...topicPrompt, payload: { ...topicPrompt.payload, text: plainText(String(topicPrompt.payload.text)) } });
    expect(h.tg.callsOf('deleteMessage').at(-1)!.payload).toEqual({ chat_id: CHATS.team, message_id: bare });
    // A prompt naming a reference of another wording (a status prompt does not exist).
    await h.send(privateReply(deputy, 'Odd.', { ...repliedTo(dmPrompt), text: `Reply to this message with the status for ${result.reference}.` }));
    expect(h.tg.lastTextTo(deputy.id)).toBe(EXPIRED);
    expect(await replies(result.caseId)).toEqual([]);
    expect(await replies(idea.caseId)).toEqual([]);
  });

  it('drops the same reply or note sent again within 2 minutes, and saves it after that', async () => {
    const result = await namedPerson();
    await act(h, deputy, 'reply', result.caseId, 'Thank you, we are on it.');
    await elapse(h, 30_000);
    expect(pushesTo(alice, result.reference)).toHaveLength(0);
    await elapse(h, 30_000);
    expect(pushesTo(alice, result.reference)).toHaveLength(1);

    await press(h, deputy, 'reply', result.caseId);
    const prompt = lastPromptFor(h, deputy);
    const answer = await answerPrompt(h, deputy, 'Thank you, we are on it.');
    expect(await replies(result.caseId)).toHaveLength(1);
    expect(pushesTo(alice, result.reference)).toHaveLength(1);
    // The prompt and the repeat are removed; a 10-second note says so.
    expect(h.tg.callsOf('deleteMessage').slice(-2).map((c) => c.payload)).toEqual([
      { chat_id: deputy.id, message_id: prompt.messageId },
      { chat_id: deputy.id, message_id: answer },
    ]);
    expect(h.tg.messagesTo(deputy.id).at(-1)!.payload).toMatchObject({ text: 'Already saved.', disable_notification: true });
    expect(h.tg.scheduled.at(-1)!.ms).toBe(10_000);
    // Other reviewers got no second relay.
    expect(h.tg.textsTo(secGen.id).filter((t) => t.includes('Thank you, we are on it.'))).toHaveLength(1);

    // Another reviewer with the same words is not a repeat.
    await act(h, secGen, 'reply', result.caseId, 'Thank you, we are on it.');
    expect(await replies(result.caseId)).toHaveLength(2);
    await elapse(h);
    expect(pushesTo(alice, result.reference)).toHaveLength(2);

    // After 2 minutes the same text is saved again.
    h.now.value = new Date(h.now.value.getTime() + 2 * 60_000);
    await act(h, deputy, 'reply', result.caseId, 'Thank you, we are on it.');
    expect(await replies(result.caseId)).toHaveLength(3);
    await elapse(h);
    expect(pushesTo(alice, result.reference)).toHaveLength(3);
  });

  it('drops a repeated internal note in the topic with a short note there', async () => {
    const result = await namedIdea();
    await act(h, manager, 'note', result.caseId, 'Same note.');
    await press(h, manager, 'note', result.caseId);
    await answerPrompt(h, manager, 'Same note.');
    expect((await h.store.listEvents(result.caseId)).filter((e) => e.kind === 'INTERNAL_NOTE')).toHaveLength(1);
    expect(teamMessages(h).at(-1)!.payload).toMatchObject({
      text: 'Already saved.',
      message_thread_id: TEAM_TOPIC,
      disable_notification: true,
    });
    // A different note is saved.
    await act(h, manager, 'note', result.caseId, 'Another note.');
    expect((await h.store.listEvents(result.caseId)).filter((e) => e.kind === 'INTERNAL_NOTE')).toHaveLength(2);
  });
});
