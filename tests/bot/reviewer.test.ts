import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CHATS,
  PEOPLE,
  SENSITIVE,
  TEAM_TOPIC,
  act,
  answerPrompt,
  cardsTo,
  createHarness,
  press,
  submitCase,
  teamMessages,
  testPrisma,
  usingPrisma,
  type Harness,
  type Submitted,
} from '../helpers/harness';
import { groupCallback, groupText, plainText, privateCallback, privateReply, privateText, user, type ApiCall } from '../helpers/telegram';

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
  await h.app.runBatch();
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
    expect(text).toContain('Status: Received');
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
    expect(lastAnswer()).toBe('Status set to Seen.');
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('SEEN');
    expect(lastCardEdit(CHATS.team)).toContain('Status: Seen');
    expect(h.tg.lastTextTo(alice.id)).toBe(
      `Update on your case ${result.reference}: the status is now Seen.\n\nUzSU Germany team`,
    );

    await press(h, manager2, 'prog', result.caseId);
    expect(lastAnswer()).toBe('Status set to In progress.');
    expect(lastCardEdit(CHATS.team)).toContain('Status: In progress');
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

  it('Implemented sends a forced-reply prompt to the manager\'s private chat, and nothing to the team chat', async () => {
    const result = await namedIdea();
    const teamBefore = teamMessages(h).length;
    await press(h, manager, 'impl', result.caseId);
    expect(lastAnswer()).toBe('Check your private chat with the bot');
    expect(teamMessages(h)).toHaveLength(teamBefore);
    const prompt = lastPrompt(manager.id);
    expect(prompt.text).toBe(`Reply to this message with the result for ${result.reference}. The submitter will see it.`);
    expect(prompt.call.payload.reply_markup).toEqual({ force_reply: true });
    expect(prompt.call.payload.disable_notification).toBe(true);
    expect(prompt.call.payload.message_thread_id).toBeUndefined();
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('RECEIVED');

    const answerId = await answerPrompt(h, manager, 'The calendar is now linked from /start.');
    const record = (await h.store.findCaseById(result.caseId))!;
    expect(record.status).toBe('IMPLEMENTED');
    expect(record.closedOn).toBe('2026-10-03');
    // No confirmation and nothing in the team chat: the card shows it, and
    // the prompt and the answer are removed from the private chat.
    expect(teamMessages(h)).toHaveLength(teamBefore);
    expect(deletedIn(manager.id)).toEqual([prompt.messageId, answerId]);
    expect(lastCardEdit(CHATS.team)).toContain('Result:\nThe calendar is now linked from /start.');
    expect(lastCardEdit(CHATS.team)).toContain('Last action: Implemented by Rita');
    expect(h.tg.lastTextTo(alice.id)).toBe(
      `Update on your case ${result.reference}: the status is now Implemented.\n\nResult:\nThe calendar is now linked from /start.\n\nUzSU Germany team`,
    );
    expect(buttonTexts(edits(CHATS.team).at(-1)!)).toEqual(['Reply', 'Note']);
  });

  it('Declined asks for a reason in the private chat and refuses an empty or non-text answer', async () => {
    const result = await namedIdea();
    await press(h, manager, 'decl', result.caseId);
    const prompt = lastPrompt(manager.id);
    expect(prompt.text).toBe(
      `Reply to this message with the reason for declining ${result.reference}. The submitter will see it.`,
    );
    const replyTo = { messageId: prompt.messageId, text: prompt.text };
    await h.send(privateReply(manager, null, replyTo));
    expect(h.tg.lastTextTo(manager.id)).toBe('Please reply with text.');
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('RECEIVED');
    // The hint removes itself after 30 seconds; the prompt stays for the real answer.
    const hint = h.tg.messagesTo(manager.id).at(-1)!;
    expect(hint.payload.disable_notification).toBe(true);
    expect(h.tg.scheduled.map((j) => j.ms)).toEqual([30_000]);
    h.tg.runScheduled();
    expect(deletedIn(manager.id)).toEqual([hint.messageId]);

    await h.send(privateReply(manager, 'Out of budget this year.', replyTo));
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('DECLINED');
    expect(h.tg.lastTextTo(alice.id)).toContain('Reason:\nOut of budget this year.');
    expect(h.tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === CHATS.team)).toHaveLength(1);
  });

  it('Reply posts a public reply signed by the team and pushes it', async () => {
    const result = await namedIdea();
    await press(h, manager, 'reply', result.caseId);
    expect(lastPrompt(manager.id).text).toBe(
      `Reply to this message with the public reply for ${result.reference}. The submitter will see it, signed "UzSU Germany team".`,
    );
    await answerPrompt(h, manager, 'We will add it next week.');
    expect(lastCardEdit(CHATS.team)).toContain('Public replies:\n3 Oct, Rita: We will add it next week.');
    expect(lastCardEdit(CHATS.team)).toContain('Last action: Public reply by Rita');
    const pushText = h.tg.lastTextTo(alice.id);
    expect(pushText).toBe(`Reply on your case ${result.reference}:\n\nWe will add it next week.\n\nUzSU Germany team`);
    expect(pushText).not.toContain('Rita');
    const [event] = await h.store.listEvents(result.caseId);
    expect(event).toMatchObject({ kind: 'PUBLIC_REPLY', text: 'We will add it next week.', actorReviewerId: manager.id });
    expect(teamMessages(h)).toHaveLength(1);
  });

  it('Note stores an internal note and never pushes it', async () => {
    const result = await namedIdea();
    const before = h.tg.messagesTo(alice.id).length;
    await press(h, manager, 'note', result.caseId);
    expect(lastPrompt(manager.id).text).toBe(
      `Reply to this message with the internal note for ${result.reference}. The submitter never sees it.`,
    );
    await answerPrompt(h, manager, 'Check with the IT lead first.');
    expect(teamMessages(h)).toHaveLength(1);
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

  it('shows an alert, and posts nothing, when the manager never started the bot', async () => {
    const result = await namedIdea();
    const teamBefore = teamMessages(h).length;
    for (const action of ['impl', 'decl', 'reply', 'note']) {
      h.tg.failNext('sendMessage', 403, "Forbidden: bot can't initiate conversation with a user", manager.id);
      await press(h, manager, action, result.caseId);
      const answer = answers().at(-1)!.payload;
      expect(answer).toMatchObject({ text: 'Open @feedback_test_bot and press Start first', show_alert: true });
    }
    expect(teamMessages(h)).toHaveLength(teamBefore);
    expect(h.tg.messagesTo(manager.id)).toEqual([]);
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('RECEIVED');
    expect(h.logs.join('')).toContain('prompt_dm_failed');
    expect(h.logs.join('')).not.toContain(String(manager.id));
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
    expect(lastAnswer()).toBe('Status set to Seen.');
    for (const reviewer of SENSITIVE) expect(lastCardEdit(reviewer.id)).toContain('Status: Seen');
    expect(h.tg.lastTextTo(secGen.id)).toBe(`Dilnoza set ${result.reference} to Seen.`);
    expect(h.tg.lastTextTo(chair.id)).toBe(`Dilnoza set ${result.reference} to Seen.`);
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
    expect(h.tg.messagesTo(chair.id)).toHaveLength(chairSent);
    expect(deletedIn(chair.id)).toEqual([prompt.messageId, chairAnswer]);
    for (const reviewer of SENSITIVE) {
      const last = edits(reviewer.id).at(-1)!;
      expect(plainText(String(last.payload.text))).toContain('Status: Declined');
      expect(buttonTexts(last)).toEqual(['Reply', 'Note']);
    }
    expect(h.tg.lastTextTo(secGen.id)).toBe(`Chingiz set ${result.reference} to Declined.`);
    expect(h.tg.lastTextTo(deputy.id)).toBe(`Chingiz set ${result.reference} to Declined.`);
    expect(h.tg.lastTextTo(alice.id)).toContain('Reason:\nHandled in a personal conversation.');

    // Replies and notes reach the other reviewers too.
    await act(h, secGen, 'note', result.caseId, 'Spoke to both sides.');
    expect(lastCardEdit(secGen.id)).toContain('3 Oct, Sara: Spoke to both sides.');
    expect(h.tg.lastTextTo(deputy.id)).toBe(`Sara added an internal note on ${result.reference}:\n\nSpoke to both sides.`);
    expect(h.tg.lastTextTo(chair.id)).toBe(`Sara added an internal note on ${result.reference}:\n\nSpoke to both sides.`);
    await act(h, deputy, 'reply', result.caseId, 'Thank you for telling us.');
    expect(h.tg.lastTextTo(secGen.id)).toBe(`Dilnoza posted a public reply on ${result.reference}:\n\nThank you for telling us.`);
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
    expect(lastAnswer()).toBe('Status set to In progress.');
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
    const result = await namedIdea();
    await press(h, manager, 'reply', result.caseId);
    const prompt = lastPrompt(manager.id);
    // The prompt lives in the manager's private chat; a reply to it from
    // anyone else cannot come from there. A manager removed from the config
    // meanwhile is refused too.
    await h.send(privateReply(outsider, 'Injected reply', { messageId: prompt.messageId, text: prompt.text }));
    expect(h.tg.textsTo(outsider.id)).toEqual(['This prompt has expired. Press the button on the case card again.']);
    h.routing.managers = [manager2.id];
    await answerPrompt(h, manager, 'Injected reply');
    expect(h.tg.lastTextTo(manager.id)).toBe('You are not authorized to act on this case.');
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

    expect((await h.store.findCaseById(result.caseId))!.status).toBe('IMPLEMENTED');
    expect(toAnon()).toBe(before);
    const sentToAnyPrivateChat = h.tg.calls
      .slice(callsBefore)
      .filter((c) => c.method === 'sendMessage' && (c.payload.chat_id as number) > 0 && c.payload.chat_id !== manager.id);
    expect(sentToAnyPrivateChat).toEqual([]);

    // The member still reads everything with /status.
    await h.send(privateText(anon, `/status ${result.key}`));
    const view = h.tg.lastTextTo(anon.id);
    expect(view).toContain('Status: Implemented');
    expect(view).toContain('Thanks, fixed most links.');
    expect(view).toContain('All links fixed.');
  });
});

describe('/case', () => {
  it('reposts a team card in the team topic from a manager\'s private chat and points the copy at it', async () => {
    const result = await namedIdea();
    await h.send(privateText(manager, `/case ${result.reference.toLowerCase()}`));
    expect(h.tg.lastTextTo(manager.id)).toBe(`Card ${result.reference} posted again in the team topic.`);
    const reposted = teamMessages(h).at(-1)!;
    expect(teamMessages(h)).toHaveLength(2);
    expect(String(reposted.payload.text)).toContain(result.reference);
    expect(reposted.payload.message_thread_id).toBe(TEAM_TOPIC);
    const [copy] = await h.store.listCards(result.caseId);
    expect(copy!.messageId).toBe(reposted.messageId);
  });

  it('reposts a DM card in the reviewer\'s own chat only', async () => {
    const result = await namedPerson();
    await h.send(privateText(deputy, `/case ${result.reference}`));
    const reposted = h.tg.messagesTo(deputy.id).at(-1)!;
    expect(String(reposted.payload.text)).toContain(result.reference);
    const copy = (await h.store.listCards(result.caseId)).find((c) => c.chatId === deputy.id)!;
    expect(copy.messageId).toBe(reposted.messageId);

    // In the team topic /case is not available: the command is only removed.
    const before = h.tg.calls.length;
    await h.send(groupText(deputy, CHATS.team, `/case ${result.reference}`, { threadId: TEAM_TOPIC }));
    expect(h.tg.calls.slice(before).map((c) => [c.method, c.payload.chat_id])).toEqual([['deleteMessage', CHATS.team]]);
    expect(teamMessages(h)).toEqual([]);
  });

  it('gives one answer to everyone who may not see the case', async () => {
    const result = await namedIdea();
    const person = await namedPerson();
    // In another group the bot answers nothing and leaves.
    const otherBefore = h.tg.calls.length;
    await h.send(groupText(manager, CHATS.other, `/case ${result.reference}`));
    expect(h.tg.calls.slice(otherBefore).map((c) => [c.method, c.payload.chat_id])).toEqual([['leaveChat', CHATS.other]]);
    await h.send(privateText(manager, `/case ${person.reference}`));
    expect(h.tg.lastTextTo(manager.id)).toBe('No case with that reference is available here.');
    await h.send(privateText(manager, '/case UZ-ZZZZ'));
    expect(h.tg.lastTextTo(manager.id)).toBe('No case with that reference is available here.');
    // In the team topic the command is removed, and a manager is pointed to the private chat.
    const teamBefore = teamMessages(h).length;
    await h.send(groupText(manager, CHATS.team, `/case ${result.reference}`, { threadId: TEAM_TOPIC }));
    expect(h.tg.lastTextTo(manager.id)).toBe('Use this in your private chat with the bot.');
    expect(teamMessages(h)).toHaveLength(teamBefore);
    expect(h.tg.callsOf('deleteMessage').at(-1)!.payload.chat_id).toBe(CHATS.team);
    // Anyone else in the team chat: the command is removed, nothing is said.
    const before = h.tg.calls.length;
    await h.send(groupText(outsider, CHATS.team, `/case ${result.reference}`, { threadId: TEAM_TOPIC }));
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
    expect(h.tg.lastTextTo(manager.id)).toBe('No case with that reference is available here.');
    expect(teamMessages(h)).toEqual([]);
    expect(await h.app.runBatch()).toMatchObject({ cards: 1 });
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
    await h.send(groupText(manager, CHATS.team, `/case ${result.reference}`, { threadId: TEAM_TOPIC }));
    const reposted = String(cardsTo(h, CHATS.team).at(-1)!.payload.text);
    expect(reposted).toContain(result.reference);
    for (const value of ['Hidden', 'hidden_member', String(anon.id)]) expect(reposted).not.toContain(value);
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
