import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CHATS,
  createHarness,
  submitCase,
  testPrisma,
  usingPrisma,
  type Harness,
  type Submitted,
} from '../helpers/harness';
import { groupCallback, groupText, privateText, user, type ApiCall } from '../helpers/telegram';

const alice = user(5550001, 'Alice', 'alice_member');
const anon = user(5550002, 'Hidden', 'hidden_member');
const reviewer = user(6660001, 'Rita', 'rita_reviewer');
const outsider = user(6660002, 'Otto', 'otto_outsider');

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
  h.tg.setMember(CHATS.shared, reviewer.id, 'member');
  h.tg.setMember(CHATS.sensitive, reviewer.id, 'administrator');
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

function answers(): ApiCall[] {
  return h.tg.calls.filter((c) => c.method === 'answerCallbackQuery');
}

function lastAnswer(): string | undefined {
  return answers().at(-1)?.payload.text as string | undefined;
}

function lastCardEdit(): string {
  const text = h.tg.calls.filter((c) => c.method === 'editMessageText').at(-1)?.payload.text;
  return typeof text === 'string' ? text : '';
}

function lastPrompt(): { messageId: number; text: string; call: ApiCall } {
  // The stub numbers sent messages; the prompt is the last group message.
  const index = h.tg.calls.findLastIndex(
    (c) => c.method === 'sendMessage' && c.payload.chat_id === CHATS.shared,
  );
  const call = h.tg.calls[index]!;
  const messageId = 1000 + h.tg.calls.slice(0, index + 1).filter((c) => c.method === 'sendMessage').length;
  return { messageId, text: String(call.payload.text), call };
}

async function press(action: string, caseId: string, from = reviewer, chat = CHATS.shared) {
  await h.send(groupCallback(from, chat, `r:${action}:${caseId}`, 12));
}

async function answerPrompt(text: string | null, from = reviewer) {
  const prompt = lastPrompt();
  await h.send(groupText(from, CHATS.shared, text, { replyTo: { messageId: prompt.messageId, text: prompt.text }, threadId: 12 }));
}

describe('reviewer card', () => {
  it('posts a card with the status buttons, Reply and Note', async () => {
    const result = await namedIdea();
    const card = h.tg.messagesTo(CHATS.shared)[0]!;
    const buttons = (card.payload.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard.flat();
    expect(buttons.map((b) => b.text)).toEqual(['Seen', 'In progress', 'Implemented', 'Declined', 'Reply', 'Note']);
    for (const b of buttons) expect(b.callback_data).toContain(result.caseId);
    expect(String(card.payload.text)).toContain('Status: Received');
  });
});

describe('reviewer buttons', () => {
  it('Seen and In progress update the status, edit the card and push to the named submitter', async () => {
    const result = await namedIdea();
    const before = h.tg.messagesTo(alice.id).length;

    await press('seen', result.caseId);
    expect(lastAnswer()).toBe('Status set to Seen.');
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('SEEN');
    expect(lastCardEdit()).toContain('Status: Seen');
    expect(h.tg.lastTextTo(alice.id)).toBe(
      `Update on your case ${result.reference}: the status is now Seen.\n\nUzSU Germany team`,
    );

    await press('prog', result.caseId);
    expect(lastAnswer()).toBe('Status set to In progress.');
    expect(lastCardEdit()).toContain('Status: In progress');
    expect(h.tg.messagesTo(alice.id).length).toBe(before + 2);

    const events = await h.store.listEvents(result.caseId);
    expect(events.map((e) => [e.kind, e.fromStatus, e.toStatus, e.actorReviewerId])).toEqual([
      ['STATUS_CHANGE', 'RECEIVED', 'SEEN', reviewer.id],
      ['STATUS_CHANGE', 'SEEN', 'IN_PROGRESS', reviewer.id],
    ]);
    expect(events.every((e) => e.occurredAt !== null)).toBe(true);
  });

  it('refuses a backward move', async () => {
    const result = await namedIdea();
    await press('prog', result.caseId);
    await press('seen', result.caseId);
    expect(lastAnswer()).toBe('The case is already at or past that status.');
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('IN_PROGRESS');
  });

  it('Implemented asks for a result by forced reply, then closes the case', async () => {
    const result = await namedIdea();
    await press('impl', result.caseId);
    expect(lastAnswer()).toBe('Reply to the bot message in the chat.');
    const prompt = lastPrompt();
    expect(prompt.text).toBe(
      `Rita, reply to this message with the result for ${result.reference}. The submitter will see it.`,
    );
    expect(prompt.call.payload.reply_markup).toEqual({ force_reply: true, selective: true });
    expect(prompt.call.payload.message_thread_id).toBe(12);
    expect(prompt.call.payload.entities).toEqual([
      { type: 'text_mention', offset: 0, length: 4, user: reviewer },
    ]);
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('RECEIVED');

    await answerPrompt('The calendar is now linked from /start.');
    const record = (await h.store.findCaseById(result.caseId))!;
    expect(record.status).toBe('IMPLEMENTED');
    expect(record.closedOn).toBe('2026-10-03');
    expect(h.tg.lastTextTo(CHATS.shared)).toBe(`${result.reference} is now Implemented.`);
    expect(lastCardEdit()).toContain('Result:\nThe calendar is now linked from /start.');
    expect(h.tg.lastTextTo(alice.id)).toBe(
      `Update on your case ${result.reference}: the status is now Implemented.\n\nResult:\nThe calendar is now linked from /start.\n\nUzSU Germany team`,
    );
    const closedCard = h.tg.calls.filter((c) => c.method === 'editMessageText').at(-1)!;
    const buttons = (closedCard.payload.reply_markup as { inline_keyboard: { text: string }[][] }).inline_keyboard.flat();
    expect(buttons.map((b) => b.text)).toEqual(['Reply', 'Note']);
  });

  it('Declined asks for a reason and refuses an empty or non-text answer', async () => {
    const result = await namedIdea();
    await press('decl', result.caseId);
    expect(lastPrompt().text).toBe(
      `Rita, reply to this message with the reason for declining ${result.reference}. The submitter will see it.`,
    );
    const prompt = lastPrompt();
    await h.send(groupText(reviewer, CHATS.shared, null, { replyTo: { messageId: prompt.messageId, text: prompt.text } }));
    expect(h.tg.lastTextTo(CHATS.shared)).toBe('Please reply with text.');
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('RECEIVED');

    await h.send(groupText(reviewer, CHATS.shared, 'Out of budget this year.', { replyTo: { messageId: prompt.messageId, text: prompt.text } }));
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('DECLINED');
    expect(h.tg.lastTextTo(alice.id)).toContain('Reason:\nOut of budget this year.');
  });

  it('Reply posts a public reply signed by the team and pushes it', async () => {
    const result = await namedIdea();
    await press('reply', result.caseId);
    expect(lastPrompt().text).toBe(
      `Rita, reply to this message with the public reply for ${result.reference}. The submitter will see it, signed "UzSU Germany team".`,
    );
    await answerPrompt('We will add it next week.');
    expect(h.tg.lastTextTo(CHATS.shared)).toBe(`Public reply saved for ${result.reference}.`);
    const pushText = h.tg.lastTextTo(alice.id);
    expect(pushText).toBe(`Reply on your case ${result.reference}:\n\nWe will add it next week.\n\nUzSU Germany team`);
    expect(pushText).not.toContain('Rita');
    const [event] = await h.store.listEvents(result.caseId);
    expect(event).toMatchObject({ kind: 'PUBLIC_REPLY', text: 'We will add it next week.', actorReviewerId: reviewer.id });
  });

  it('Note stores an internal note and never pushes it', async () => {
    const result = await namedIdea();
    const before = h.tg.messagesTo(alice.id).length;
    await press('note', result.caseId);
    expect(lastPrompt().text).toBe(
      `Rita, reply to this message with the internal note for ${result.reference}. The submitter never sees it.`,
    );
    await answerPrompt('Check with the IT lead first.');
    expect(h.tg.lastTextTo(CHATS.shared)).toBe(`Internal note saved for ${result.reference}.`);
    expect(h.tg.messagesTo(alice.id)).toHaveLength(before);
    const [event] = await h.store.listEvents(result.caseId);
    expect(event).toMatchObject({ kind: 'INTERNAL_NOTE', actorReviewerId: reviewer.id });
  });

  it('allows a reply and a note on a closed case', async () => {
    const result = await namedIdea();
    await h.app.cases.reviewerSetStatus(result.caseId, 'DECLINED', reviewer.id, 'No');
    await press('reply', result.caseId);
    await answerPrompt('Feel free to submit it again next year.');
    expect(h.tg.lastTextTo(alice.id)).toContain('Feel free to submit it again next year.');
  });

  it('refuses a prompt that is no longer known after a restart', async () => {
    await namedIdea();
    await h.send(
      groupText(reviewer, CHATS.shared, 'Late answer', {
        replyTo: { messageId: 99999, text: 'Rita, reply to this message with the result for UZ-AAAA.' },
      }),
    );
    expect(h.tg.lastTextTo(CHATS.shared)).toBe('This prompt has expired. Press the button on the case card again.');
  });
});

describe('reviewer authorization', () => {
  it('refuses a presser who is not a member of the chat and changes nothing', async () => {
    const result = await namedIdea();
    for (const status of ['left', 'kicked'] as const) {
      h.tg.setMember(CHATS.shared, outsider.id, status);
      const callsBefore = h.tg.calls.length;
      await press('seen', result.caseId, outsider);
      expect(lastAnswer()).toBe('You are not authorized to act on this case.');
      const newCalls = h.tg.calls.slice(callsBefore).map((c) => c.method);
      expect(newCalls).toEqual(['getChatMember', 'answerCallbackQuery']);
    }
    h.tg.setMember(CHATS.shared, outsider.id, 'restricted', false);
    await press('impl', result.caseId, outsider);
    expect(lastAnswer()).toBe('You are not authorized to act on this case.');
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('RECEIVED');
    expect(await h.store.listEvents(result.caseId)).toEqual([]);
  });

  it('refuses a press from a chat that does not own the route, even by a member there', async () => {
    const result = await namedIdea();
    h.tg.setMember(CHATS.sensitive, reviewer.id, 'creator');
    await press('seen', result.caseId, reviewer, CHATS.sensitive);
    expect(lastAnswer()).toBe('You are not authorized to act on this case.');
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('RECEIVED');
  });

  it('refuses a forced reply from a non-member', async () => {
    const result = await namedIdea();
    await press('reply', result.caseId);
    h.tg.setMember(CHATS.shared, outsider.id, 'left');
    await answerPrompt('Injected reply', outsider);
    expect(h.tg.lastTextTo(CHATS.shared)).toBe('You are not authorized to act on this case.');
    expect(await h.store.listEvents(result.caseId)).toEqual([]);
    expect(h.tg.textsTo(alice.id).join('\n')).not.toContain('Injected reply');
  });

  it('refuses a forced reply sent as an anonymous admin', async () => {
    const result = await namedIdea();
    await press('note', result.caseId);
    const prompt = lastPrompt();
    await h.send(
      groupText(user(1087968824, 'Group'), CHATS.shared, 'Anonymous note', {
        replyTo: { messageId: prompt.messageId, text: prompt.text },
        senderChat: true,
      }),
    );
    expect(h.tg.lastTextTo(CHATS.shared)).toBe('Please act from your own account, not as an anonymous admin.');
    expect(await h.store.listEvents(result.caseId)).toEqual([]);
  });

  it('ignores replies to other bot messages and does not answer them', async () => {
    await namedIdea();
    const callsBefore = h.tg.calls.length;
    await h.send(groupText(reviewer, CHATS.shared, 'chatting', { replyTo: { messageId: 1, text: 'UZ-AAAA | Idea' } }));
    expect(h.tg.calls.length).toBe(callsBefore);
  });
});

describe('push to named submitters only', () => {
  it('never pushes status changes or public replies for an anonymous case', async () => {
    const result = await anonymousIdea();
    const toAnon = () => h.tg.messagesTo(anon.id).length;
    const before = toAnon();

    await press('seen', result.caseId);
    await press('prog', result.caseId);
    await press('reply', result.caseId);
    await answerPrompt('Thanks, fixed most links.');
    await press('impl', result.caseId);
    await answerPrompt('All links fixed.');

    expect((await h.store.findCaseById(result.caseId))!.status).toBe('IMPLEMENTED');
    expect(toAnon()).toBe(before);
    const sentToAnyPrivateChat = h.tg.calls
      .slice(-12)
      .filter((c) => c.method === 'sendMessage' && (c.payload.chat_id as number) > 0);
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
  it('reposts the card for a case routed to this chat', async () => {
    const result = await namedIdea();
    await h.send(groupText(reviewer, CHATS.shared, `/case ${result.reference.toLowerCase()}`, { threadId: 12 }));
    const reposted = h.tg.messagesTo(CHATS.shared).at(-1)!;
    expect(String(reposted.payload.text)).toContain(result.reference);
    expect(reposted.payload.message_thread_id).toBe(12);
    const record = (await h.store.findCaseById(result.caseId))!;
    expect(record.card?.messageId).toBeGreaterThan(1000);
  });

  it('refuses a case routed to another chat', async () => {
    const result = await namedIdea();
    await h.send(groupText(reviewer, CHATS.sensitive, `/case ${result.reference}`));
    expect(h.tg.lastTextTo(CHATS.sensitive)).toBe('No case with that reference is routed to this chat.');
  });

  it('does not reveal an anonymous case before its batch', async () => {
    const result = await submitCase(h, anon, {
      type: 'IDEA',
      department: 'IT',
      anonymous: true,
      body: 'Pending case.',
      solution: 'Wait.',
    });
    await h.send(groupText(reviewer, CHATS.shared, `/case ${result.reference}`));
    expect(h.tg.lastTextTo(CHATS.shared)).toBe('No case with that reference is routed to this chat.');
  });

  it('refuses a non-member', async () => {
    const result = await namedIdea();
    await h.send(groupText(outsider, CHATS.shared, `/case ${result.reference}`));
    expect(h.tg.lastTextTo(CHATS.shared)).toBe('You are not authorized to act on this case.');
  });
});
