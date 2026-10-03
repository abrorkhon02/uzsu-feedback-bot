import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { STATUS_CONTEXT_TTL_MS, SESSION_TTL_MS } from '../../src/bot/context';
import { generateReference } from '../../src/domain/keys';
import {
  CHATS,
  createHarness,
  submitCase,
  testPrisma,
  usingPrisma,
  type Harness,
  type Submitted,
} from '../helpers/harness';
import { groupCallback, groupText, privateCallback, privateText, user } from '../helpers/telegram';

const alice = user(5550001, 'Alice', 'alice_member');
const anon = user(5550002, 'Hidden', 'hidden_member');
const reviewer = user(6660001, 'Rita', 'rita_reviewer');
const NEW_IT_CHAT = -1001000000020;

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
  for (const chat of [CHATS.shared, CHATS.sensitive, CHATS.operations, NEW_IT_CHAT]) {
    h.tg.setMember(chat, reviewer.id, 'member');
  }
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

const idea = { type: 'IDEA' as const, department: 'IT', body: 'Problem text.', solution: 'Solution text.' };

function advance(ms: number): void {
  h.now.value = new Date(h.now.value.getTime() + ms);
}

/** Every case id held anywhere in session memory. */
function caseIdsInSessions(): string[] {
  return h.app.sessions
    .values()
    .map((s) => s.status?.caseId)
    .filter((id): id is string => typeof id === 'string');
}

function lastPromptTo(chatId: number): { messageId: number; text: string } {
  const call = h.tg.messagesTo(chatId).at(-1)!;
  return { messageId: call.messageId!, text: String(call.payload.text) };
}

async function pressAndAnswer(chatId: number, action: string, caseId: string, text: string): Promise<void> {
  await h.send(groupCallback(reviewer, chatId, `r:${action}:${caseId}`));
  const prompt = lastPromptTo(chatId);
  await h.send(groupText(reviewer, chatId, text, { replyTo: prompt }));
}

describe('item 1: the /status context does not linger in memory', () => {
  it('is cleared by /cancel', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: true });
    await h.send(privateText(alice, `/status ${result.key}`));
    expect(caseIdsInSessions()).toEqual([result.caseId]);
    await h.send(privateText(alice, '/cancel'));
    expect(caseIdsInSessions()).toEqual([]);
  });

  it('expires after 10 minutes and a purge tick removes it without the chat returning', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: true });
    await h.send(privateText(alice, `/status ${result.key}`));
    advance(STATUS_CONTEXT_TTL_MS - 1000);
    h.app.purgeSessions();
    expect(caseIdsInSessions()).toEqual([result.caseId]);
    advance(2000);
    h.app.purgeSessions();
    expect(caseIdsInSessions()).toEqual([]);
    expect(JSON.stringify(h.app.sessions.values())).not.toContain(result.caseId);

    await h.send(privateCallback(alice, 'm:withdraw'));
    expect(h.tg.lastTextTo(alice.id)).toBe('This status view has expired. Send /status followed by your key again.');
  });

  it('is cleared when Add detail or Withdraw finishes', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await h.send(privateText(alice, `/status ${result.key}`));
    await h.send(privateCallback(alice, 'm:detail'));
    expect(caseIdsInSessions()).toEqual([result.caseId]);
    await h.send(privateText(alice, 'More detail.'));
    expect(caseIdsInSessions()).toEqual([]);

    await h.send(privateText(alice, `/status ${result.key}`));
    await h.send(privateCallback(alice, 'm:withdraw'));
    await h.send(privateCallback(alice, 'm:withdraw:no'));
    expect(caseIdsInSessions()).toEqual([]);

    await h.send(privateText(alice, `/status ${result.key}`));
    await h.send(privateCallback(alice, 'm:withdraw'));
    await h.send(privateCallback(alice, 'm:withdraw:yes'));
    expect(caseIdsInSessions()).toEqual([]);
  });

  it('drops idle sessions, drafts included, on the purge timer', async () => {
    await h.send(privateText(alice, '/start'));
    await h.send(privateCallback(alice, 'm:new'));
    expect(h.app.sessions.size).toBe(1);
    advance(SESSION_TTL_MS);
    expect(h.app.purgeSessions()).toBe(1);
    expect(h.app.sessions.size).toBe(0);
  });
});

describe('item 2: pending anonymous actions get their place in the history at the batch', () => {
  it('orders an anonymous addition after a reviewer event recorded before the batch', async () => {
    const result = await submitCase(h, anon, { ...idea, anonymous: true });
    await h.app.runBatch();

    await h.send(privateText(anon, `/status ${result.key}`));
    await h.send(privateCallback(anon, 'm:detail'));
    await h.send(privateText(anon, 'Added before the reviewer acted.'));
    const pending = (await h.store.listEvents(result.caseId)).find((e) => e.kind === 'SUBMITTER_ADDITION')!;
    expect(pending).toMatchObject({ seq: null, pendingOrder: 1, deliveryPending: true, occurredAt: null });

    // The reviewer acts after the member, but before the batch.
    await h.app.cases.reviewerReply(result.caseId, reviewer.id, 'Reviewer reply.', 'PUBLIC_REPLY');
    await h.app.runBatch();

    const events = await h.store.listEvents(result.caseId);
    const reply = events.find((e) => e.kind === 'PUBLIC_REPLY')!;
    const addition = events.find((e) => e.kind === 'SUBMITTER_ADDITION')!;
    expect(reply.seq).toBe(1);
    expect(addition.seq).toBe(2);
    expect(addition.pendingOrder).toBeNull();
    expect(addition.deliveryPending).toBe(false);
  });

  it('keeps the member\'s own order among several pending actions', async () => {
    const result = await submitCase(h, anon, { ...idea, anonymous: true });
    await h.app.runBatch();
    for (const text of ['first', 'second']) {
      await h.send(privateText(anon, `/status ${result.key}`));
      await h.send(privateCallback(anon, 'm:detail'));
      await h.send(privateText(anon, text));
    }
    await h.send(privateText(anon, `/status ${result.key}`));
    await h.send(privateCallback(anon, 'm:withdraw'));
    await h.send(privateCallback(anon, 'm:withdraw:yes'));
    await h.app.runBatch();
    const events = await h.store.listEvents(result.caseId);
    expect(events.map((e) => [e.kind, e.text, e.seq])).toEqual([
      ['SUBMITTER_ADDITION', 'first', 1],
      ['SUBMITTER_ADDITION', 'second', 2],
      ['WITHDRAWN', null, 3],
    ]);
  });
});

describe('item 3: withdrawal at batch time', () => {
  async function pendingWithdrawal(): Promise<Submitted> {
    const result = await submitCase(h, anon, { ...idea, anonymous: true });
    await h.app.runBatch();
    await h.send(privateText(anon, `/status ${result.key}`));
    await h.send(privateCallback(anon, 'm:withdraw'));
    await h.send(privateCallback(anon, 'm:withdraw:yes'));
    return result;
  }

  it('applies from any open status, even one a reviewer set while the batch ran', async () => {
    const result = await pendingWithdrawal();
    // The reviewer moves the case after the batch read it and before the
    // batch settles the withdrawal.
    const original = h.store.settleWithdrawal.bind(h.store);
    h.store.settleWithdrawal = async (eventId, closedOn) => {
      await h.app.cases.reviewerSetStatus(result.caseId, 'IN_PROGRESS', reviewer.id, null);
      return original(eventId, closedOn);
    };
    const batch = await h.app.runBatch();
    expect(batch.withdrawals).toBe(1);
    const record = (await h.store.findCaseById(result.caseId))!;
    expect(record.status).toBe('WITHDRAWN');
    const withdrawal = (await h.store.listEvents(result.caseId)).find((e) => e.kind === 'WITHDRAWN')!;
    expect(withdrawal).toMatchObject({ superseded: false, deliveryPending: false });
    expect(withdrawal.seq).toBe(2);
  });

  it('records the withdrawal as superseded when the case closed first, without changing status', async () => {
    const result = await pendingWithdrawal();
    const original = h.store.settleWithdrawal.bind(h.store);
    h.store.settleWithdrawal = async (eventId, closedOn) => {
      await h.app.cases.reviewerSetStatus(result.caseId, 'DECLINED', reviewer.id, 'Out of scope');
      return original(eventId, closedOn);
    };
    const groupBefore = h.tg.messagesTo(CHATS.shared).length;
    const batch = await h.app.runBatch();
    expect(batch).toMatchObject({ withdrawals: 0, superseded: 1 });
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('DECLINED');
    const withdrawal = (await h.store.listEvents(result.caseId)).find((e) => e.kind === 'WITHDRAWN')!;
    expect(withdrawal).toMatchObject({ superseded: true, deliveryPending: false });
    expect(withdrawal.seq).not.toBeNull();
    expect(h.tg.messagesTo(CHATS.shared)).toHaveLength(groupBefore);
    // The member sees what happened.
    await h.send(privateText(anon, `/status ${result.key}`));
    expect(h.tg.lastTextTo(anon.id)).toContain('you asked to withdraw the case, but it had already been closed.');
  });
});

describe('item 4: long /status views', () => {
  it('splits into parts of at most 4000 characters with the buttons on the last', async () => {
    const body = `B${'b'.repeat(1199)}`;
    const solution = `S${'s'.repeat(1199)}`;
    const result = await submitCase(h, alice, { ...idea, anonymous: false, body, solution });
    const replies = ['X', 'Y', 'Z'].map((c) => c + c.toLowerCase().repeat(799));
    for (const text of replies) await h.app.cases.reviewerReply(result.caseId, reviewer.id, text, 'PUBLIC_REPLY');

    const before = h.tg.messagesTo(alice.id).length;
    await h.send(privateText(alice, `/status ${result.key}`));
    const parts = h.tg.messagesTo(alice.id).slice(before);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) expect(String(part.payload.text).length).toBeLessThanOrEqual(4000);
    expect(parts.slice(0, -1).every((p) => p.payload.reply_markup === undefined)).toBe(true);
    expect(parts.at(-1)!.payload.reply_markup).toBeDefined();
    const joined = parts.map((p) => String(p.payload.text)).join('\n');
    for (const text of [body, solution, ...replies]) expect(joined).toContain(text);
  });
});

describe('item 5: the access key is not lost', () => {
  it('retries the confirmation once it fails and logs name and code only', async () => {
    const result = await submitCase(h, anon, { ...idea, anonymous: true }, {
      beforeSend: () => h.tg.failNext('sendMessage', 500, `Internal error for chat ${anon.id}`),
    });
    const confirmations = h.tg.calls.filter(
      (c) => c.method === 'sendMessage' && String(c.payload.text).includes(result.key),
    );
    expect(confirmations).toHaveLength(2); // one failed, one delivered
    const logs = h.logs.join('');
    expect(logs).toContain('confirmation_send_failed');
    expect(logs).toContain('"name":"GrammyError","code":500');
    expect(logs).not.toContain(String(anon.id));
  });

  it('refunds the daily slot when the case cannot be saved', async () => {
    let fail = false;
    h = await createHarness({
      caseOptions: {
        generateReference: () => {
          if (fail) throw new Error('simulated failure');
          return generateReference();
        },
      },
    });
    for (let i = 0; i < 4; i += 1) await submitCase(h, alice, { ...idea, anonymous: true });
    fail = true;
    await expect(submitCase(h, alice, { ...idea, anonymous: true })).rejects.toThrow(/no reference or key/);
    expect(h.tg.lastTextTo(alice.id)).toBe('Sorry, the case could not be saved. Please try again in a few minutes.');
    expect(h.logs.join('')).toContain('case_create_failed');
    fail = false;
    await submitCase(h, alice, { ...idea, anonymous: true }); // the refunded fifth slot
    await h.send(privateText(alice, '/start'));
    await h.send(privateCallback(alice, 'm:new'));
    expect(h.tg.lastTextTo(alice.id)).toContain('limit of 5 new cases per day');
  });
});

describe('item 6: durable pushes to named submitters', () => {
  it('keeps a failed status push pending and the batch retries it', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    h.tg.failNext('sendMessage', 502, 'Bad Gateway');
    await h.send(groupCallback(reviewer, CHATS.shared, `r:seen:${result.caseId}`));
    const pushTexts = () => h.tg.textsTo(alice.id).filter((t) => t.startsWith('Update on your case'));
    expect(pushTexts()).toEqual([]);
    const [event] = await h.store.listEvents(result.caseId);
    expect(event).toMatchObject({ kind: 'STATUS_CHANGE', pushPending: true });

    const batch = await h.app.runBatch();
    expect(batch.pushes).toBe(1);
    expect(pushTexts()).toEqual([`Update on your case ${result.reference}: the status is now Seen.\n\nUzSU Germany team`]);
    expect((await h.store.listEvents(result.caseId))[0]!.pushPending).toBe(false);
    expect((await h.app.runBatch()).pushes).toBe(0);
  });

  it('retries a failed public reply push, and gives up when the bot is blocked', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    h.tg.failNext('sendMessage', 502, 'Bad Gateway');
    await h.app.cases.reviewerReply(result.caseId, reviewer.id, 'Thanks.', 'PUBLIC_REPLY').then(async (r) => {
      if (r.ok) await h.app.delivery.dispatchPushes(r.record.id);
    });
    h.tg.failNext('sendMessage', 403, 'Forbidden: bot was blocked by the user');
    expect((await h.app.runBatch()).pushes).toBe(0);
    expect(await h.store.listPushPending()).toEqual([]);
  });

  it('never flags a push for an anonymous case', async () => {
    const result = await submitCase(h, anon, { ...idea, anonymous: true });
    await h.app.runBatch();
    await h.app.cases.reviewerSetStatus(result.caseId, 'SEEN', reviewer.id, null);
    await h.app.cases.reviewerReply(result.caseId, reviewer.id, 'Reply.', 'PUBLIC_REPLY');
    expect((await h.store.listEvents(result.caseId)).every((e) => !e.pushPending)).toBe(true);
  });
});

describe('item 7: a department moved to another chat', () => {
  function moveItDepartment(): void {
    const it = h.routing.departments.find((d) => d.key === 'IT')!;
    it.chatId = NEW_IT_CHAT;
    delete it.topicId;
  }

  it('posts a fresh card in the new chat for a named addition and stops using the old one', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    const oldCount = h.tg.messagesTo(CHATS.shared).length;
    moveItDepartment();

    await h.send(privateText(alice, `/status ${result.key}`));
    await h.send(privateCallback(alice, 'm:detail'));
    await h.send(privateText(alice, 'Detail after the move.'));

    expect(h.tg.messagesTo(CHATS.shared)).toHaveLength(oldCount);
    const posted = h.tg.textsTo(NEW_IT_CHAT);
    expect(posted[0]).toContain(`${result.reference} | Idea`);
    expect(posted[1]).toContain('Detail after the move.');
    expect((await h.store.findCaseById(result.caseId))!.card?.chatId).toBe(NEW_IT_CHAT);

    // The old card no longer accepts actions; the new chat does.
    await h.send(groupCallback(reviewer, CHATS.shared, `r:seen:${result.caseId}`));
    expect(h.tg.calls.at(-1)!.payload.text).toBe('You are not authorized to act on this case.');
    await h.send(groupCallback(reviewer, NEW_IT_CHAT, `r:seen:${result.caseId}`));
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('SEEN');
    const edits = h.tg.calls.filter((c) => c.method === 'editMessageText');
    expect(edits.at(-1)!.payload.chat_id).toBe(NEW_IT_CHAT);
  });

  it('delivers an anonymous addition from the batch to the new chat', async () => {
    const result = await submitCase(h, anon, { ...idea, anonymous: true });
    await h.app.runBatch();
    moveItDepartment();
    await h.send(privateText(anon, `/status ${result.key}`));
    await h.send(privateCallback(anon, 'm:detail'));
    await h.send(privateText(anon, 'Anonymous detail after the move.'));
    const oldCount = h.tg.messagesTo(CHATS.shared).length;
    await h.app.runBatch();
    expect(h.tg.messagesTo(CHATS.shared)).toHaveLength(oldCount);
    expect(h.tg.lastTextTo(NEW_IT_CHAT)).toContain('Anonymous detail after the move.');
  });

  it('reposts instead of editing when a status change follows the move', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    moveItDepartment();
    await h.app.cases.reviewerSetStatus(result.caseId, 'SEEN', reviewer.id, null);
    await h.app.delivery.refreshCard(result.caseId);
    expect(h.tg.calls.filter((c) => c.method === 'editMessageText')).toEqual([]);
    expect(h.tg.lastTextTo(NEW_IT_CHAT)).toContain('Status: Seen');
  });
});

describe('item 8: retention removes the card', () => {
  it('deletes the stored card message before deleting the case', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    const card = (await h.store.findCaseById(result.caseId))!.card!;
    await pressAndAnswer(CHATS.shared, 'decl', result.caseId, 'Not now.');
    h.now.value = new Date('2027-10-03T12:00:00.000Z');
    expect(await h.app.runRetention()).toBe(1);
    const deletes = h.tg.calls.filter((c) => c.method === 'deleteMessage');
    expect(deletes.map((c) => c.payload)).toEqual([{ chat_id: card.chatId, message_id: card.messageId }]);
    expect(await h.store.findCaseById(result.caseId)).toBeNull();
  });

  it('still deletes the case when the card cannot be removed, logging name and code only', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await h.app.cases.reviewerSetStatus(result.caseId, 'DECLINED', reviewer.id, 'No');
    h.tg.failNext('deleteMessage', 400, `Bad Request: message can't be deleted in chat ${alice.id}`);
    h.now.value = new Date('2027-10-03T12:00:00.000Z');
    expect(await h.app.runRetention()).toBe(1);
    expect(h.logs.join('')).toContain('card_delete_failed');
    expect(h.logs.join('')).not.toContain(String(alice.id));
  });

  it('states in /privacy that other copies are cleared by the chat admins', async () => {
    await h.send(privateText(alice, '/privacy'));
    expect(h.tg.lastTextTo(alice.id)).toContain('are generally not removed by the bot; the chat admins clear them');
  });
});

describe('round 3: push order and single dispatch', () => {
  const pushesTo = (chatId: number) =>
    h.tg.textsTo(chatId).filter((t) => t.startsWith('Update on your case') || t.startsWith('Reply on your case'));

  it('drops a failed "Seen" push once "In progress" exists, so only the current status arrives', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    h.tg.failNext('sendMessage', 502, 'Bad Gateway');
    await h.send(groupCallback(reviewer, CHATS.shared, `r:seen:${result.caseId}`));
    expect(pushesTo(alice.id)).toEqual([]);

    await h.send(groupCallback(reviewer, CHATS.shared, `r:prog:${result.caseId}`));
    expect(pushesTo(alice.id)).toEqual([
      `Update on your case ${result.reference}: the status is now In progress.\n\nUzSU Germany team`,
    ]);
    const events = await h.store.listEvents(result.caseId);
    expect(events.map((e) => [e.toStatus, e.pushPending])).toEqual([
      ['SEEN', false],
      ['IN_PROGRESS', false],
    ]);
    // The batch has nothing left to retry, so "Seen" is never sent.
    expect((await h.app.runBatch()).pushes).toBe(0);
    expect(pushesTo(alice.id)).toHaveLength(1);
    expect(pushesTo(alice.id).join('\n')).not.toContain('Seen');
  });

  it('still sends public replies, in seq order, after an earlier failure', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    h.tg.failNext('sendMessage', 502, 'Bad Gateway');
    const first = await h.app.cases.reviewerReply(result.caseId, reviewer.id, 'First reply.', 'PUBLIC_REPLY');
    if (first.ok) await h.app.delivery.dispatchPushes(result.caseId);
    expect(pushesTo(alice.id)).toEqual([]);
    await h.app.cases.reviewerSetStatus(result.caseId, 'SEEN', reviewer.id, null);
    await h.app.cases.reviewerReply(result.caseId, reviewer.id, 'Second reply.', 'PUBLIC_REPLY');
    await h.app.delivery.dispatchPushes(result.caseId);
    expect(pushesTo(alice.id)).toEqual([
      `Reply on your case ${result.reference}:\n\nFirst reply.\n\nUzSU Germany team`,
      `Update on your case ${result.reference}: the status is now Seen.\n\nUzSU Germany team`,
      `Reply on your case ${result.reference}:\n\nSecond reply.\n\nUzSU Germany team`,
    ]);
  });

  it('sends exactly once when an immediate send overlaps a batch retry', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await h.send(groupCallback(reviewer, CHATS.shared, `r:reply:${result.caseId}`));
    const prompt = h.tg.messagesTo(CHATS.shared).at(-1)!;

    // The immediate push of the reply is held in flight, with its pending
    // flag still set, while the hourly batch runs.
    const gate = h.tg.gateNextSend(alice.id);
    const immediate = h.send(
      groupText(reviewer, CHATS.shared, 'One reply only.', {
        replyTo: { messageId: prompt.messageId!, text: String(prompt.payload.text) },
      }),
    );
    await gate.started;
    expect(await h.store.listPushPending(result.caseId)).toHaveLength(1);
    const batch = h.app.runBatch();
    await new Promise((resolve) => setTimeout(resolve, 50));
    gate.release();
    await Promise.all([immediate, batch]);

    expect(pushesTo(alice.id)).toEqual([`Reply on your case ${result.reference}:\n\nOne reply only.\n\nUzSU Germany team`]);
    expect(await h.store.listPushPending()).toEqual([]);
  });
});
