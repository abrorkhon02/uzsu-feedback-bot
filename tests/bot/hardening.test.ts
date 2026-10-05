import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { STATUS_CONTEXT_TTL_MS, SESSION_TTL_MS } from '../../src/bot/context';
import { generateReference } from '../../src/domain/keys';
import {
  CHATS,
  PEOPLE,
  TEAM_TOPIC,
  act,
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
import { groupCallback, groupText, privateCallback, privateText, user } from '../helpers/telegram';

const alice = user(5550001, 'Alice', 'alice_member');
const anon = user(5550002, 'Hidden', 'hidden_member');
const reviewer = PEOPLE.manager;
const { secGen, deputy, chair } = PEOPLE;
const NEW_TEAM_CHAT = -1001000000020;
const NEW_TEAM_TOPIC = 9;

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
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

const person = { type: 'PERSON' as const, route: 'sensitive' as const, body: 'Sensitive text.' };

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
    const groupBefore = teamMessages(h).length;
    const batch = await h.app.runBatch();
    expect(batch).toMatchObject({ withdrawals: 0, superseded: 1 });
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('DECLINED');
    const withdrawal = (await h.store.listEvents(result.caseId)).find((e) => e.kind === 'WITHDRAWN')!;
    expect(withdrawal).toMatchObject({ superseded: true, deliveryPending: false });
    expect(withdrawal.seq).not.toBeNull();
    expect(teamMessages(h)).toHaveLength(groupBefore);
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
    await press(h, reviewer, 'seen', result.caseId);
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

describe('item 7: the team topic moved, reviewers changed', () => {
  function moveTeamTopic(): void {
    h.routing.team = { chatId: NEW_TEAM_CHAT, topicId: NEW_TEAM_TOPIC };
  }

  it('posts a fresh card in the new topic for a named addition and stops using the old one', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    const oldCount = teamMessages(h).length;
    moveTeamTopic();

    await h.send(privateText(alice, `/status ${result.key}`));
    await h.send(privateCallback(alice, 'm:detail'));
    await h.send(privateText(alice, 'Detail after the move.'));

    expect(teamMessages(h)).toHaveLength(oldCount);
    const posted = h.tg.messagesTo(NEW_TEAM_CHAT);
    expect(String(posted[0]!.payload.text)).toContain(`${result.reference} | Idea`);
    expect(posted[0]!.payload.message_thread_id).toBe(NEW_TEAM_TOPIC);
    expect(String(posted[1]!.payload.text)).toContain('Detail after the move.');
    const copies = await h.store.listCards(result.caseId);
    expect(copies.map((c) => [c.chatId, c.threadId, c.messageId])).toEqual([
      [NEW_TEAM_CHAT, NEW_TEAM_TOPIC, posted[0]!.messageId],
    ]);

    // The old card no longer accepts actions; the new topic does.
    await h.send(groupCallback(reviewer, CHATS.team, `r:seen:${result.caseId}`, TEAM_TOPIC));
    expect(h.tg.calls.at(-1)!.payload.text).toBe('You are not authorized to act on this case.');
    await h.send(groupCallback(reviewer, NEW_TEAM_CHAT, `r:seen:${result.caseId}`, NEW_TEAM_TOPIC));
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('SEEN');
    const edits = h.tg.calls.filter((c) => c.method === 'editMessageText');
    expect(edits.at(-1)!.payload.chat_id).toBe(NEW_TEAM_CHAT);
  });

  it('delivers an anonymous addition from the batch to the new topic', async () => {
    const result = await submitCase(h, anon, { ...idea, anonymous: true });
    await h.app.runBatch();
    moveTeamTopic();
    await h.send(privateText(anon, `/status ${result.key}`));
    await h.send(privateCallback(anon, 'm:detail'));
    await h.send(privateText(anon, 'Anonymous detail after the move.'));
    const oldCount = teamMessages(h).length;
    await h.app.runBatch();
    expect(teamMessages(h)).toHaveLength(oldCount);
    expect(h.tg.lastTextTo(NEW_TEAM_CHAT)).toContain('Anonymous detail after the move.');
  });

  it('reposts instead of editing when a status change follows the move', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    moveTeamTopic();
    await h.app.cases.reviewerSetStatus(result.caseId, 'SEEN', reviewer.id, null);
    await h.app.delivery.refreshCards(result.caseId);
    expect(h.tg.calls.filter((c) => c.method === 'editMessageText')).toEqual([]);
    expect(h.tg.lastTextTo(NEW_TEAM_CHAT)).toContain('Status: Seen');
  });

  it('gives a newly added sensitive reviewer a complete copy, and stops updating a removed one', async () => {
    const result = await submitCase(h, alice, { ...person, anonymous: false });
    await h.send(privateText(alice, `/status ${result.key}`));
    await h.send(privateCallback(alice, 'm:detail'));
    await h.send(privateText(alice, 'Detail before the change.'));
    const newcomer = user(7770009, 'Nodira', 'nodira_new');
    h.routing.sensitiveReviewers = [secGen.id, chair.id, newcomer.id];

    await press(h, secGen, 'seen', result.caseId);
    const toNewcomer = h.tg.textsTo(newcomer.id);
    expect(toNewcomer[0]).toContain(`${result.reference} | A situation involving someone`);
    expect(toNewcomer[0]).toContain('Status: Seen');
    expect(toNewcomer[1]).toContain('Detail before the change.');
    const deputyCalls = h.tg.calls.filter((c) => c.payload.chat_id === deputy.id).length;
    await press(h, chair, 'prog', result.caseId);
    expect(h.tg.calls.filter((c) => c.payload.chat_id === deputy.id)).toHaveLength(deputyCalls);
    const copies = await h.store.listCards(result.caseId);
    expect(copies.map((c) => c.chatId).sort()).toEqual([secGen.id, chair.id, newcomer.id].sort());
    expect(teamMessages(h)).toEqual([]);
  });
});

describe('item 8: retention removes every card copy', () => {
  it('deletes the stored card message before deleting the case', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    const [card] = await h.store.listCards(result.caseId);
    await act(h, reviewer, 'decl', result.caseId, 'Not now.');
    h.now.value = new Date('2027-10-03T12:00:00.000Z');
    expect(await h.app.runRetention()).toBe(1);
    const deletes = h.tg.calls.filter((c) => c.method === 'deleteMessage');
    expect(deletes.map((c) => c.payload)).toEqual([{ chat_id: card!.chatId, message_id: card!.messageId }]);
    expect(await h.store.findCaseById(result.caseId)).toBeNull();
    expect(await h.store.listCards(result.caseId)).toEqual([]);
  });

  it('deletes each reviewer\'s DM copy of a sensitive case', async () => {
    const result = await submitCase(h, alice, { ...person, anonymous: false });
    const copies = await h.store.listCards(result.caseId);
    expect(copies).toHaveLength(3);
    await act(h, deputy, 'decl', result.caseId, 'Resolved.');
    h.now.value = new Date('2027-10-03T12:00:00.000Z');
    expect(await h.app.runRetention()).toBe(1);
    const deletes = h.tg.calls.filter((c) => c.method === 'deleteMessage').map((c) => c.payload);
    expect(deletes.sort((a, b) => Number(a.chat_id) - Number(b.chat_id))).toEqual(
      copies
        .map((c) => ({ chat_id: c.chatId, message_id: c.messageId }))
        .sort((a, b) => a.chat_id - b.chat_id),
    );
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

  it('states in /privacy that other messages are cleared by the chat admins and reviewers', async () => {
    await h.send(privateText(alice, '/privacy'));
    expect(h.tg.lastTextTo(alice.id)).toContain('are generally not removed by the bot; the team chat admins and the reviewers clear them');
  });
});

describe('round 4: reviewer DM delivery failures', () => {
  it('keeps a failed DM copy pending, retries it in the hourly batch, and sends it once', async () => {
    h.tg.failNext('sendMessage', 403, `Forbidden: bot can't initiate conversation with a user ${deputy.id}`, deputy.id);
    const result = await submitCase(h, alice, { ...person, anonymous: false });
    expect(cardsTo(h, secGen.id)).toHaveLength(1);
    expect(cardsTo(h, chair.id)).toHaveLength(1);
    expect(cardsTo(h, deputy.id)).toEqual([]);
    const pending = (await h.store.listCards(result.caseId)).filter((c) => c.deliveryPending);
    expect(pending.map((c) => [c.chatId, c.messageId])).toEqual([[deputy.id, null]]);
    expect(await h.store.countPendingDms()).toEqual({ cards: 1, notices: 0, reviewers: 1 });
    const logs = h.logs.join('');
    expect(logs).toContain('dm_card_failed');
    expect(logs).not.toContain(String(deputy.id));

    // A failing retry stays pending.
    h.tg.failNext('sendMessage', 403, 'Forbidden: bot was blocked by the user', deputy.id);
    expect(await h.app.runBatch()).toMatchObject({ copies: 0 });
    expect(cardsTo(h, deputy.id)).toEqual([]);

    // The deputy starts the bot; the next batch delivers the copy.
    expect(await h.app.runBatch()).toMatchObject({ copies: 1 });
    expect(cardsTo(h, deputy.id)).toHaveLength(1);
    expect(String(cardsTo(h, deputy.id)[0]!.payload.text)).toContain(result.reference);
    expect(await h.store.countPendingDms()).toEqual({ cards: 0, notices: 0, reviewers: 0 });
    expect(await h.app.runBatch()).toMatchObject({ copies: 0 });
    expect(cardsTo(h, deputy.id)).toHaveLength(1);
    expect(teamMessages(h)).toEqual([]);
  });

  it('sends a copy once when the batch retry overlaps an immediate refresh', async () => {
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', chair.id);
    const result = await submitCase(h, alice, { ...person, anonymous: false });
    expect(cardsTo(h, chair.id)).toEqual([]);
    const gate = h.tg.gateNextSend(chair.id);
    const refresh = press(h, secGen, 'seen', result.caseId);
    await gate.started;
    const batch = h.app.runBatch();
    await new Promise((resolve) => setTimeout(resolve, 50));
    gate.release();
    await Promise.all([refresh, batch]);
    expect(cardsTo(h, chair.id)).toHaveLength(1);
  });

  it('logs only the count of failing reviewer DMs at startup', async () => {
    // Deputy and chair fail on the sensitive case; the chair fails again on the global one.
    h.tg.failNext('sendMessage', 403, 'Forbidden', deputy.id);
    h.tg.failNext('sendMessage', 403, 'Forbidden', chair.id);
    h.tg.failNext('sendMessage', 403, 'Forbidden', chair.id);
    await submitCase(h, alice, { ...person, anonymous: false });
    await submitCase(h, alice, { ...person, route: 'global', anonymous: false });
    expect(await h.store.countPendingDms()).toEqual({ cards: 3, notices: 0, reviewers: 2 });

    const before = h.logs.length;
    await h.app.reportPendingDms();
    const line = h.logs.slice(before).join('');
    expect(line).toContain('"pendingDmCards":3');
    expect(line).toContain('"reviewersWithPendingDms":2');
    for (const id of [secGen.id, deputy.id, chair.id, alice.id]) expect(line).not.toContain(String(id));
  });
});

describe('round 3: push order and single dispatch', () => {
  const pushesTo = (chatId: number) =>
    h.tg.textsTo(chatId).filter((t) => t.startsWith('Update on your case') || t.startsWith('Reply on your case'));

  it('drops a failed "Seen" push once "In progress" exists, so only the current status arrives', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    h.tg.failNext('sendMessage', 502, 'Bad Gateway');
    await press(h, reviewer, 'seen', result.caseId);
    expect(pushesTo(alice.id)).toEqual([]);

    await press(h, reviewer, 'prog', result.caseId);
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
    await press(h, reviewer, 'reply', result.caseId);
    const prompt = teamMessages(h).at(-1)!;

    // The immediate push of the reply is held in flight, with its pending
    // flag still set, while the hourly batch runs.
    const gate = h.tg.gateNextSend(alice.id);
    const immediate = h.send(
      groupText(reviewer, CHATS.team, 'One reply only.', {
        replyTo: { messageId: prompt.messageId!, text: String(prompt.payload.text) },
        threadId: TEAM_TOPIC,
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

describe('round 5: notices to card copies are durable per copy', () => {
  const countIn = (chatId: number, text: string) => h.tg.textsTo(chatId).filter((t) => t.includes(text)).length;

  async function addDetail(key: string, text: string, member = alice): Promise<void> {
    await h.send(privateText(member, `/status ${key}`));
    await h.send(privateCallback(member, 'm:detail'));
    await h.send(privateText(member, text));
  }

  it('retries a failed detail replay to one reviewer in the batch and delivers it exactly once', async () => {
    h.tg.failNext('sendMessage', 403, 'Forbidden', deputy.id);
    const result = await submitCase(h, alice, { ...person, anonymous: false });
    // The deputy's card fails again while the detail goes out to the others.
    h.tg.failNext('sendMessage', 403, 'Forbidden', deputy.id);
    await addDetail(result.key, 'Detail for every reviewer.');
    expect(countIn(secGen.id, 'Detail for every reviewer.')).toBe(1);
    expect(countIn(chair.id, 'Detail for every reviewer.')).toBe(1);
    expect(countIn(deputy.id, 'Detail for every reviewer.')).toBe(0);

    // The batch delivers the deputy's card, but the replay of the detail fails.
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', deputy.id, 'Detail for every reviewer.');
    expect(await h.app.runBatch()).toMatchObject({ copies: 1, notices: 0 });
    expect(cardsTo(h, deputy.id)).toHaveLength(1);
    expect(countIn(deputy.id, 'Detail for every reviewer.')).toBe(0);
    expect(await h.store.countPendingDms()).toEqual({ cards: 0, notices: 1, reviewers: 1 });
    // The submitter event itself is settled; the pending item is the deputy's notice.
    expect((await h.store.listEvents(result.caseId)).every((e) => !e.deliveryPending)).toBe(true);

    expect(await h.app.runBatch()).toMatchObject({ copies: 0, notices: 1 });
    expect(countIn(deputy.id, 'Detail for every reviewer.')).toBe(1);
    const reply = h.tg.messagesTo(deputy.id).at(-1)!;
    expect(reply.payload.reply_parameters).toMatchObject({ message_id: cardsTo(h, deputy.id)[0]!.messageId });
    expect(await h.app.runBatch()).toMatchObject({ copies: 0, notices: 0 });
    for (const r of [secGen, deputy, chair]) expect(countIn(r.id, 'Detail for every reviewer.')).toBe(1);
    expect(await h.store.countPendingDms()).toEqual({ cards: 0, notices: 0, reviewers: 0 });
    expect(teamMessages(h)).toEqual([]);
  });

  it('keeps an anonymous detail pending per copy when one reviewer fails at the batch', async () => {
    const result = await submitCase(h, anon, { ...person, anonymous: true });
    await h.app.runBatch();
    await addDetail(result.key, 'Anonymous detail.', anon);
    // Fails on delivery and again on the retry pass of the same batch.
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', chair.id, 'Anonymous detail.');
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', chair.id, 'Anonymous detail.');
    expect(await h.app.runBatch()).toMatchObject({ additions: 1, notices: 0 });
    expect(countIn(secGen.id, 'Anonymous detail.')).toBe(1);
    expect(countIn(chair.id, 'Anonymous detail.')).toBe(0);
    expect(await h.app.runBatch()).toMatchObject({ additions: 0, notices: 1 });
    expect(countIn(chair.id, 'Anonymous detail.')).toBe(1);
    expect(countIn(deputy.id, 'Anonymous detail.')).toBe(1);
  });

  it('retries a failed "who did what" notice in the batch', async () => {
    const result = await submitCase(h, alice, { ...person, anonymous: false });
    const relay = `Sara set ${result.reference} to Seen.`;
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', chair.id, relay);
    await press(h, secGen, 'seen', result.caseId);
    expect(h.tg.lastTextTo(deputy.id)).toBe(relay);
    expect(countIn(chair.id, relay)).toBe(0);
    expect(await h.store.countPendingDms()).toEqual({ cards: 0, notices: 1, reviewers: 1 });

    expect(await h.app.runBatch()).toMatchObject({ notices: 1 });
    expect(countIn(chair.id, relay)).toBe(1);
    const chairCopy = (await h.store.listCards(result.caseId)).find((c) => c.chatId === chair.id)!;
    expect(h.tg.messagesTo(chair.id).at(-1)!.payload.reply_parameters).toMatchObject({ message_id: chairCopy.messageId });
    expect(await h.app.runBatch()).toMatchObject({ notices: 0 });
    expect(countIn(chair.id, relay)).toBe(1);
    expect(countIn(secGen.id, relay)).toBe(0);
  });

  it('keeps later notices behind a failed one, so each copy reads in order', async () => {
    const result = await submitCase(h, alice, { ...person, anonymous: false });
    // The relay fails, and fails again when the detail triggers a retry.
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', chair.id, 'set');
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', chair.id, 'set');
    await press(h, secGen, 'seen', result.caseId);
    await addDetail(result.key, 'Second item.');
    expect(countIn(deputy.id, 'Second item.')).toBe(1);
    expect(countIn(chair.id, 'Second item.')).toBe(0);
    await h.app.runBatch();
    const texts = h.tg.textsTo(chair.id);
    const seenAt = texts.findIndex((t) => t === `Sara set ${result.reference} to Seen.`);
    const detailAt = texts.findIndex((t) => t.includes('Second item.'));
    expect(seenAt).toBeGreaterThan(-1);
    expect(detailAt).toBeGreaterThan(seenAt);
  });

  it('/case for a newly added reviewer sends the card and every detail added before', async () => {
    const result = await submitCase(h, alice, { ...person, anonymous: false });
    await addDetail(result.key, 'First detail.');
    await addDetail(result.key, 'Second detail.');
    const newcomer = user(7770009, 'Nodira', 'nodira_new');
    h.routing.sensitiveReviewers = [...h.routing.sensitiveReviewers, newcomer.id];

    await h.send(privateText(newcomer, `/case ${result.reference}`));
    const texts = h.tg.textsTo(newcomer.id);
    expect(texts[0]).toContain(`${result.reference} | A situation involving someone`);
    expect(texts[1]).toContain('First detail.');
    expect(texts[2]).toContain('Second detail.');
    expect(texts).toHaveLength(3);
    const copy = (await h.store.listCards(result.caseId)).find((c) => c.chatId === newcomer.id)!;
    expect(copy).toMatchObject({ deliveryPending: false, messageId: cardsTo(h, newcomer.id)[0]!.messageId });
    expect(await h.app.runBatch()).toMatchObject({ copies: 0, notices: 0 });
    expect(h.tg.textsTo(newcomer.id)).toHaveLength(3);
  });

  it('/case on a delivered copy reposts the card with the details, retrying a failed one', async () => {
    const result = await submitCase(h, alice, { ...person, anonymous: false });
    await addDetail(result.key, 'Only detail.');
    expect(countIn(deputy.id, 'Only detail.')).toBe(1);
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', deputy.id, 'Only detail.');
    await h.send(privateText(deputy, `/case ${result.reference}`));
    const reposted = cardsTo(h, deputy.id).at(-1)!;
    expect(cardsTo(h, deputy.id)).toHaveLength(2);
    expect(countIn(deputy.id, 'Only detail.')).toBe(1);
    expect(await h.app.runBatch()).toMatchObject({ notices: 1 });
    expect(countIn(deputy.id, 'Only detail.')).toBe(2);
    expect(h.tg.messagesTo(deputy.id).at(-1)!.payload.reply_parameters).toMatchObject({ message_id: reposted.messageId });
  });

  it('reposts a team card in the topic with its details', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await addDetail(result.key, 'Team detail.');
    await h.send(groupText(reviewer, CHATS.team, `/case ${result.reference}`, { threadId: TEAM_TOPIC }));
    const texts = h.tg.textsTo(CHATS.team);
    expect(texts.filter((t) => t.includes('Team detail.'))).toHaveLength(2);
    const last = teamMessages(h).at(-1)!;
    expect(last.payload.message_thread_id).toBe(TEAM_TOPIC);
  });

  it('logs failing notice counts at startup without ids', async () => {
    const result = await submitCase(h, alice, { ...person, anonymous: false });
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', chair.id, 'set');
    await press(h, secGen, 'seen', result.caseId);
    const before = h.logs.length;
    await h.app.reportPendingDms();
    const line = h.logs.slice(before).join('');
    expect(line).toContain('"pendingDmCards":0');
    expect(line).toContain('"pendingDmNotices":1');
    expect(line).toContain('"reviewersWithPendingDms":1');
    for (const id of [secGen.id, deputy.id, chair.id, alice.id]) expect(line).not.toContain(String(id));
  });
});
