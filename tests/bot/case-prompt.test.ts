import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaCaseStore } from '../../src/store/prismaStore';
import {
  CHATS,
  PEOPLE,
  TEAM_TOPIC,
  answerPrompt,
  cardsTo,
  createHarness,
  submitCase,
  teamMessages,
  testPrisma,
  usingPrisma,
  type Harness,
} from '../helpers/harness';
import { groupText, plainText, privateText, user, type ApiCall } from '../helpers/telegram';

// A bare /case (Telegram clients send a command the moment it is picked
// from the menu) asks for the reference with a forced reply; the answer
// runs /case <answer> exactly as if typed.

const alice = user(5550001, 'Alice', 'alice_member');
const { manager, manager2, deputy, outsider } = PEOPLE;
const TOPIC_PROMPT = 'Rita, reply with the case reference, for example UZ-XXXX.';
const DM_PROMPT = 'Send the case reference, for example UZ-XXXX.';
const USAGE = 'Usage: /case UZ-XXXX';
const NOT_HERE = 'No case with that reference is available here.';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

/** A new process on the same data. */
async function restart(): Promise<void> {
  const at = h.now.value;
  h = await createHarness({ store: usingPrisma() ? new PrismaCaseStore(testPrisma()) : h.store });
  h.now.value = at;
}

const inTopic = (who: typeof manager, text: string) => h.send(groupText(who, CHATS.team, text, { threadId: TEAM_TOPIC }));

/** The newest reference prompt sent to a chat. */
function casePrompt(chatId: number, text: string): ApiCall {
  const call = h.tg.calls.filter((c) => c.method === 'sendMessage' && !c.failed && c.payload.chat_id === chatId && plainText(String(c.payload.text)) === text).at(-1);
  if (!call) throw new Error('no reference prompt');
  return call;
}

const deletes = () => h.tg.callsOf('deleteMessage').map((c) => c.payload);

const teamIdea = () => submitCase(h, alice, { type: 'IDEA', department: 'IT', body: 'A team idea.', solution: 'Fix.', anonymous: false });

describe('a bare /case in the team topic', () => {
  it('asks the manager for the reference, then reposts the card and cleans up both messages', async () => {
    const result = await teamIdea();
    const before = h.tg.calls.length;
    await inTopic(manager, '/case');
    const calls = h.tg.calls.slice(before);
    expect(calls.map((c) => c.method)).toEqual(['deleteMessage', 'sendMessage']);
    const prompt = calls[1]!;
    expect(plainText(String(prompt.payload.text))).toBe(TOPIC_PROMPT);
    expect(String(prompt.payload.text)).toContain(`<a href="tg://user?id=${manager.id}">Rita</a>`);
    expect(prompt.payload).toMatchObject({
      chat_id: CHATS.team,
      message_thread_id: TEAM_TOPIC,
      reply_markup: { force_reply: true, selective: true },
      disable_notification: true,
    });
    expect(prompt.payload.reply_parameters).toBeUndefined();
    expect(h.tg.messagesTo(manager.id)).toEqual([]);

    const oldCard = cardsTo(h, CHATS.team).at(-1)!;
    const deletesBefore = deletes().length;
    const answer = await answerPrompt(h, manager, result.reference.toLowerCase(), prompt);
    // The prompt and the answer go first, then /case runs: the old card goes and the card is posted again.
    expect(deletes().slice(deletesBefore)).toEqual([
      { chat_id: CHATS.team, message_id: prompt.messageId },
      { chat_id: CHATS.team, message_id: answer },
      { chat_id: CHATS.team, message_id: oldCard.messageId },
    ]);
    const reposted = cardsTo(h, CHATS.team).at(-1)!;
    expect(reposted.messageId).not.toBe(oldCard.messageId);
    expect(plainText(String(reposted.payload.text))).toContain(result.reference);
    expect((await h.store.listCards(result.caseId)).find((c) => c.chatId === CHATS.team)!.messageId).toBe(reposted.messageId);

    // The prompt is closed: a second answer counts no more.
    const after = h.tg.calls.length;
    await answerPrompt(h, manager, result.reference, prompt);
    expect(cardsTo(h, CHATS.team).at(-1)!.messageId).toBe(reposted.messageId);
    expect(h.tg.calls.slice(after).some((c) => c.method === 'sendMessage' && c.payload.chat_id === CHATS.team)).toBe(false);
  });

  it('deletes and ignores an answer from anyone but the manager it asked', async () => {
    const result = await teamIdea();
    await inTopic(manager, '/case');
    const prompt = casePrompt(CHATS.team, TOPIC_PROMPT);
    for (const who of [manager2, outsider]) {
      const before = h.tg.calls.length;
      const answer = await answerPrompt(h, who, result.reference, prompt);
      expect(h.tg.calls.slice(before).map((c) => [c.method, c.payload])).toEqual([
        ['deleteMessage', { chat_id: CHATS.team, message_id: answer }],
      ]);
    }
    // The manager it asked still can.
    const cardsBefore = cardsTo(h, CHATS.team).length;
    await answerPrompt(h, manager, result.reference, prompt);
    expect(cardsTo(h, CHATS.team)).toHaveLength(cardsBefore + 1);
  });

  it('gives a malformed answer the usage for 15 seconds and keeps the prompt answerable', async () => {
    const result = await teamIdea();
    await inTopic(manager, '/case');
    const prompt = casePrompt(CHATS.team, TOPIC_PROMPT);
    const before = h.tg.calls.length;
    const answer = await answerPrompt(h, manager, 'the calendar one', prompt);
    const calls = h.tg.calls.slice(before);
    expect(calls.map((c) => c.method)).toEqual(['deleteMessage', 'sendMessage']);
    expect(calls[0]!.payload).toEqual({ chat_id: CHATS.team, message_id: answer });
    expect(calls[1]!.payload).toMatchObject({ text: USAGE, message_thread_id: TEAM_TOPIC, disable_notification: true });
    expect(h.tg.scheduled.at(-1)!.ms).toBe(15_000);
    expect(deletes()).not.toContainEqual({ chat_id: CHATS.team, message_id: prompt.messageId });

    const cardsBefore = cardsTo(h, CHATS.team).length;
    await answerPrompt(h, manager, result.reference, prompt);
    expect(cardsTo(h, CHATS.team)).toHaveLength(cardsBefore + 1);
  });

  it('answers a confidential reference with the generic reply only', async () => {
    const confidential = await submitCase(h, alice, { type: 'PERSON', route: 'sensitive', anonymous: false, body: 'Confidential.' });
    await inTopic(manager, '/case');
    const prompt = casePrompt(CHATS.team, TOPIC_PROMPT);
    const before = h.tg.calls.length;
    const answer = await answerPrompt(h, manager, confidential.reference, prompt);
    const calls = h.tg.calls.slice(before);
    expect(calls.map((c) => [c.method, c.payload.chat_id])).toEqual([
      ['deleteMessage', CHATS.team],
      ['deleteMessage', CHATS.team],
      ['sendMessage', CHATS.team],
    ]);
    expect(calls.slice(0, 2).map((c) => c.payload.message_id)).toEqual([prompt.messageId, answer]);
    expect(calls[2]!.payload).toMatchObject({ text: NOT_HERE, message_thread_id: TEAM_TOPIC });
    expect(JSON.stringify(calls.map((c) => c.payload))).not.toContain('Confidential.');
    // Same as for a reference that does not exist.
    await inTopic(manager, '/case');
    const second = casePrompt(CHATS.team, TOPIC_PROMPT);
    await answerPrompt(h, manager, 'UZ-ZZZZ', second);
    expect(teamMessages(h).at(-1)!.payload).toMatchObject({ text: NOT_HERE });
  });

  it('accepts the answer after a restart, from the manager the prompt mentions only', async () => {
    const result = await teamIdea();
    await inTopic(manager, '/case');
    const prompt = casePrompt(CHATS.team, TOPIC_PROMPT);
    h.now.value = new Date(h.now.value.getTime() + 60_000);
    await restart();

    const before = h.tg.calls.length;
    const intruder = await answerPrompt(h, manager2, result.reference, prompt);
    expect(h.tg.calls.slice(before).map((c) => c.payload)).toEqual([{ chat_id: CHATS.team, message_id: intruder }]);

    const answer = await answerPrompt(h, manager, result.reference, prompt);
    expect(deletes().slice(0, 4)).toEqual([
      { chat_id: CHATS.team, message_id: intruder },
      { chat_id: CHATS.team, message_id: prompt.messageId },
      { chat_id: CHATS.team, message_id: answer },
      expect.objectContaining({ chat_id: CHATS.team }),
    ]);
    expect(plainText(String(cardsTo(h, CHATS.team).at(-1)!.payload.text))).toContain(result.reference);

    // Once answered it is not recovered again: the answer is deleted and the manager told so privately.
    const after = h.tg.calls.length;
    await answerPrompt(h, manager, result.reference, prompt);
    expect(h.tg.calls.slice(after).filter((c) => c.method === 'sendMessage').map((c) => [c.payload.chat_id, plainText(String(c.payload.text))])).toEqual([
      [manager.id, 'This prompt has expired. Send /case again.'],
    ]);
  });

  it('expires after 24 hours like the other prompts: deleted unanswered, a later answer refused', async () => {
    const result = await teamIdea();
    await inTopic(manager, '/case');
    const prompt = casePrompt(CHATS.team, TOPIC_PROMPT);
    h.now.value = new Date(h.now.value.getTime() + 24 * 60 * 60 * 1000 + 1);
    await h.app.purgeSessions();
    expect(deletes()).toContainEqual({ chat_id: CHATS.team, message_id: prompt.messageId });
    const cardsBefore = cardsTo(h, CHATS.team).length;
    const answer = await answerPrompt(h, manager, result.reference, prompt);
    expect(cardsTo(h, CHATS.team)).toHaveLength(cardsBefore);
    expect(deletes().at(-1)).toEqual({ chat_id: CHATS.team, message_id: answer });
    expect(h.tg.lastTextTo(manager.id)).toBe('This prompt has expired. Send /case again.');
  });

  it('leaves a bare /case from anyone else deleted without a word', async () => {
    const before = h.tg.calls.length;
    await inTopic(outsider, '/case');
    expect(h.tg.calls.slice(before).map((c) => c.method)).toEqual(['deleteMessage']);
  });
});

describe('a bare /case in a reviewer’s private chat', () => {
  it('asks for the reference, runs /case with the answer and removes the prompt and the answer', async () => {
    const result = await submitCase(h, alice, { type: 'PERSON', route: 'sensitive', anonymous: false, body: 'Private.' });
    await h.send(privateText(deputy, '/case'));
    const prompt = casePrompt(deputy.id, DM_PROMPT);
    expect(prompt.payload).toMatchObject({ reply_markup: { force_reply: true }, disable_notification: true });

    const oldCard = cardsTo(h, deputy.id).at(-1)!;
    const answer = await answerPrompt(h, deputy, ` ${result.reference} `, prompt);
    expect(deletes().slice(0, 3)).toEqual([
      { chat_id: deputy.id, message_id: prompt.messageId },
      { chat_id: deputy.id, message_id: answer },
      { chat_id: deputy.id, message_id: oldCard.messageId },
    ]);
    expect(plainText(String(cardsTo(h, deputy.id).at(-1)!.payload.text))).toContain(result.reference);
    expect(teamMessages(h)).toEqual([]);
  });

  it('answers a malformed reference with the usage, keeps the prompt, and survives a restart', async () => {
    const result = await submitCase(h, alice, { type: 'PERSON', route: 'sensitive', anonymous: false, body: 'Private.' });
    await h.send(privateText(deputy, '/case'));
    const prompt = casePrompt(deputy.id, DM_PROMPT);
    await answerPrompt(h, deputy, 'which one?', prompt);
    expect(h.tg.lastTextTo(deputy.id)).toBe(USAGE);
    expect(deletes()).toEqual([]);

    await restart();
    const cardsBefore = cardsTo(h, deputy.id).length;
    await answerPrompt(h, deputy, result.reference, prompt);
    expect(cardsTo(h, deputy.id)).toHaveLength(cardsBefore + 1);
    expect(deletes().slice(0, 2)).toEqual([
      { chat_id: deputy.id, message_id: prompt.messageId },
      expect.objectContaining({ chat_id: deputy.id }),
    ]);
  });

  it('leaves a member’s bare /case to the member flow', async () => {
    await h.send(privateText(alice, '/case'));
    expect(h.tg.textsTo(alice.id)).not.toContain(DM_PROMPT);
  });
});
