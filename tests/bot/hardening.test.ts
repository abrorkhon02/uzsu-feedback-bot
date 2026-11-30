import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { STATUS_CONTEXT_TTL_MS, SESSION_TTL_MS } from '../../src/bot/context';
import { generateReference } from '../../src/domain/keys';
import { DAILY_ADDITION_LIMIT, MAX_REVIEWER_TEXT } from '../../src/domain/limits';
import { PUSH_DELAY_MS } from '../../src/services/pushes';
import { PrismaCaseStore } from '../../src/store/prismaStore';
import { visibleLength } from '../../src/text';
import {
  CHATS,
  PEOPLE,
  TEAM_TOPIC,
  act,
  elapse,
  cardsTo,
  createHarness,
  press,
  submitCase,
  tap,
  teamMessages,
  testPrisma,
  usingPrisma,
  type Harness,
} from '../helpers/harness';
import { groupCallback, groupText, plainText, privateText, user } from '../helpers/telegram';
import { member } from '../../src/copy/member';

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
    await h.app.purgeSessions();
    expect(caseIdsInSessions()).toEqual([result.caseId]);
    advance(2000);
    await h.app.purgeSessions();
    expect(caseIdsInSessions()).toEqual([]);
    expect(JSON.stringify(h.app.sessions.values())).not.toContain(result.caseId);

    // The old view's button explains itself, loses its buttons and asks for the key again.
    const view = await tap(h, alice, 'm:withdraw');
    expect(h.tg.callsOf('answerCallbackQuery').at(-1)!.payload.text).toBe('That view expired. Please send your key again');
    expect(h.tg.shown.get(`${alice.id}:${view}`)!.buttons).toEqual([]);
    expect(h.tg.lastTextTo(alice.id)).toContain('Send your private access key');
    await h.send(privateText(alice, result.key));
    expect(h.tg.lastTextTo(alice.id)).toContain(`Case ${result.reference}`);
  });

  it('after Add detail or Withdraw, links only the freshly shown view, with a fresh expiry', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    const viewContext = () => h.app.sessions.values()[0]!.status;
    const lastView = () => h.tg.messagesTo(alice.id).at(-1)!.messageId;

    await h.send(privateText(alice, `/status ${result.key}`));
    await tap(h, alice, 'm:detail');
    advance(60_000);
    await h.send(privateText(alice, 'More detail.'));
    expect(viewContext()).toEqual({
      caseId: result.caseId,
      messageId: lastView(),
      expiresAt: h.now.value.getTime() + STATUS_CONTEXT_TTL_MS,
    });

    await tap(h, alice, 'm:withdraw');
    await tap(h, alice, 'm:withdraw:no');
    expect(viewContext()!.messageId).toBe(lastView());

    await tap(h, alice, 'm:withdraw');
    await tap(h, alice, 'm:withdraw:yes');
    expect(viewContext()!.messageId).toBe(lastView());
    // Only the newest view carries buttons; the older ones were stripped.
    expect(h.tg.withButtons(alice.id).map((m) => m.messageId)).toEqual([lastView()]);

    advance(STATUS_CONTEXT_TTL_MS);
    await h.app.purgeSessions();
    expect(caseIdsInSessions()).toEqual([]);
  });

  it('drops idle sessions, drafts included, on the purge timer', async () => {
    await h.send(privateText(alice, '/start'));
    await tap(h, alice, 'm:type:IDEA');
    expect(h.app.sessions.size).toBe(1);
    advance(SESSION_TTL_MS);
    expect(await h.app.purgeSessions()).toBe(1);
    expect(h.app.sessions.size).toBe(0);
  });
});

describe('round 6: anonymous actions are written and delivered at once', () => {
  it('gives every event its seq at insert, in the order things happened', async () => {
    const result = await submitCase(h, anon, { ...idea, anonymous: true });
    await h.app.cases.reviewerReply(result.caseId, { id: reviewer.id, name: 'Rita' }, 'Reviewer reply.', 'PUBLIC_REPLY');
    await h.send(privateText(anon, `/status ${result.key}`));
    await tap(h, anon, 'm:detail');
    await h.send(privateText(anon, 'Added after the reply.'));
    await h.app.cases.reviewerSetStatus(result.caseId, 'SEEN', { id: reviewer.id, name: 'Rita' }, null);
    await h.send(privateText(anon, `/status ${result.key}`));
    await tap(h, anon, 'm:withdraw');
    await tap(h, anon, 'm:withdraw:yes');

    const events = await h.store.listEvents(result.caseId);
    expect(events.map((e) => [e.kind, e.seq, e.deliveryPending])).toEqual([
      ['PUBLIC_REPLY', 1, false],
      ['SUBMITTER_ADDITION', 2, false],
      ['STATUS_CHANGE', 3, false],
      ['WITHDRAWN', 4, false],
    ]);
    const submitterEvents = events.filter((e) => e.kind === 'SUBMITTER_ADDITION' || e.kind === 'WITHDRAWN');
    expect(submitterEvents.every((e) => e.occurredAt === null && e.occurredOn === '2026-10-03')).toBe(true);
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('WITHDRAWN');
    // Reached the team topic at once, and the batch has nothing left to do.
    expect(h.tg.textsTo(CHATS.team).some((t) => t.includes('Added after the reply.'))).toBe(true);
    expect(h.tg.lastTextTo(CHATS.team)).toBe(`${result.reference} was withdrawn by the submitter.`);
    expect(await h.app.delivery.runBatch()).toMatchObject({ cards: 0, copies: 0, notices: 0, additions: 0, withdrawals: 0 });
  });

  it('retries an anonymous detail whose fan-out failed, through the batch', async () => {
    const result = await submitCase(h, anon, { ...idea, anonymous: true });
    const original = h.store.queueNotices.bind(h.store);
    let failOnce = true;
    h.store.queueNotices = (notices) => {
      if (failOnce) {
        failOnce = false;
        return Promise.reject(new Error('simulated database failure'));
      }
      return original(notices);
    };
    await h.send(privateText(anon, `/status ${result.key}`));
    await tap(h, anon, 'm:detail');
    await h.send(privateText(anon, 'Detail after a failure.'));
    expect(h.logs.join('')).toContain('event_delivery_failed');
    const [pending] = await h.store.listEvents(result.caseId);
    expect(pending).toMatchObject({ kind: 'SUBMITTER_ADDITION', deliveryPending: true, occurredAt: null });
    expect(h.tg.textsTo(CHATS.team).some((t) => t.includes('Detail after a failure.'))).toBe(false);

    expect(await h.app.delivery.runBatch()).toMatchObject({ additions: 1 });
    expect(h.tg.textsTo(CHATS.team).filter((t) => t.includes('Detail after a failure.'))).toHaveLength(1);
    expect((await h.store.listEvents(result.caseId))[0]!.deliveryPending).toBe(false);
    expect(await h.app.delivery.runBatch()).toMatchObject({ additions: 0 });
  });
});

describe('item 4: long /status views', () => {
  it('splits into parts of at most 4000 characters with the buttons on the last', async () => {
    const body = `B${'b'.repeat(1199)}`;
    const solution = `S${'s'.repeat(1199)}`;
    const result = await submitCase(h, alice, { ...idea, anonymous: false, body, solution });
    const replies = ['X', 'Y', 'Z'].map((c) => c + c.toLowerCase().repeat(799));
    for (const text of replies) await h.app.cases.reviewerReply(result.caseId, { id: reviewer.id, name: 'Rita' }, text, 'PUBLIC_REPLY');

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
    expect(h.tg.lastTextTo(alice.id)).toContain('limit of 5 new cases per day');
  });
});

describe('item 6: durable pushes to named submitters', () => {
  it('keeps a failed status push pending and the batch retries it', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await press(h, reviewer, 'seen', result.caseId);
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', alice.id);
    await elapse(h);
    const pushTexts = () => h.tg.textsTo(alice.id).filter((t) => t.startsWith('Update on your case'));
    expect(pushTexts()).toEqual([]);
    const [event] = await h.store.listEvents(result.caseId);
    expect(event).toMatchObject({ kind: 'STATUS_CHANGE', pushPending: true });

    const batch = await h.app.delivery.runBatch();
    expect(batch.pushes).toBe(1);
    expect(pushTexts()).toEqual([`Update on your case ${result.reference}: the status is now 👀 Seen.\n\nUzSU Germany team`]);
    expect((await h.store.listEvents(result.caseId))[0]!.pushPending).toBe(false);
    expect((await h.app.delivery.runBatch()).pushes).toBe(0);
  });

  it('retries a failed public reply push, and gives up when the bot is blocked', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    const r = await h.app.cases.reviewerReply(result.caseId, { id: reviewer.id, name: 'Rita' }, 'Thanks.', 'PUBLIC_REPLY');
    if (r.ok) h.app.pushes.queue(r.record.id);
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', alice.id);
    await elapse(h);
    expect(await h.store.listPushPending()).toHaveLength(1);
    h.tg.failNext('sendMessage', 403, 'Forbidden: bot was blocked by the user', alice.id);
    expect((await h.app.delivery.runBatch()).pushes).toBe(0);
    expect(await h.store.listPushPending()).toEqual([]);
  });

  it('never flags a push for an anonymous case', async () => {
    const result = await submitCase(h, anon, { ...idea, anonymous: true });
    await h.app.delivery.runBatch();
    await h.app.cases.reviewerSetStatus(result.caseId, 'SEEN', { id: reviewer.id, name: 'Rita' }, null);
    await h.app.cases.reviewerReply(result.caseId, { id: reviewer.id, name: 'Rita' }, 'Reply.', 'PUBLIC_REPLY');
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
    await tap(h, alice, 'm:detail');
    await h.send(privateText(alice, 'Detail after the move.'));

    expect(teamMessages(h)).toHaveLength(oldCount);
    const posted = h.tg.messagesTo(NEW_TEAM_CHAT);
    expect(plainText(String(posted[0]!.payload.text))).toContain(`${result.reference} | Idea`);
    expect(posted[0]!.payload.message_thread_id).toBe(NEW_TEAM_TOPIC);
    expect(String(posted[1]!.payload.text)).toContain('Detail after the move.');
    const copies = await h.store.listCards(result.caseId);
    expect(copies.map((c) => [c.chatId, c.threadId, c.messageId])).toEqual([
      [NEW_TEAM_CHAT, NEW_TEAM_TOPIC, posted[0]!.messageId],
    ]);

    // The old card no longer accepts actions: the bot leaves the old chat.
    // The new topic does accept them.
    const before = h.tg.calls.length;
    await h.send(groupCallback(reviewer, CHATS.team, `r:seen:${result.caseId}`, TEAM_TOPIC));
    expect(h.tg.calls.slice(before).map((c) => [c.method, c.payload.chat_id])).toEqual([['leaveChat', CHATS.team]]);
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('RECEIVED');
    await h.send(groupCallback(reviewer, NEW_TEAM_CHAT, `r:seen:${result.caseId}`, NEW_TEAM_TOPIC, posted[0]!.messageId));
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('SEEN');
    const edits = h.tg.calls.filter((c) => c.method === 'editMessageText');
    expect(edits.at(-1)!.payload.chat_id).toBe(NEW_TEAM_CHAT);

    // On standby, the old chat is ignored but not left.
    h.routing.standbyChats = [CHATS.team];
    const quiet = h.tg.calls.length;
    await h.send(groupCallback(reviewer, CHATS.team, `r:impl:${result.caseId}`, TEAM_TOPIC));
    expect(h.tg.calls.slice(quiet)).toEqual([]);
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('SEEN');
  });

  it('delivers an anonymous addition from the batch to the new topic', async () => {
    const result = await submitCase(h, anon, { ...idea, anonymous: true });
    await h.app.delivery.runBatch();
    moveTeamTopic();
    await h.send(privateText(anon, `/status ${result.key}`));
    await tap(h, anon, 'm:detail');
    await h.send(privateText(anon, 'Anonymous detail after the move.'));
    const oldCount = teamMessages(h).length;
    await h.app.delivery.runBatch();
    expect(teamMessages(h)).toHaveLength(oldCount);
    expect(h.tg.lastTextTo(NEW_TEAM_CHAT)).toContain('Anonymous detail after the move.');
  });

  it('reposts instead of editing when a status change follows the move', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    moveTeamTopic();
    await h.app.cases.reviewerSetStatus(result.caseId, 'SEEN', { id: reviewer.id, name: 'Rita' }, null);
    await h.app.delivery.refreshCards(result.caseId);
    expect(h.tg.calls.filter((c) => c.method === 'editMessageText' && (c.payload.chat_id as number) < 0)).toEqual([]);
    expect(h.tg.lastTextTo(NEW_TEAM_CHAT)).toContain('Status: 👀 Seen');
  });

  it('gives a newly added sensitive reviewer a complete copy, and stops updating a removed one', async () => {
    const result = await submitCase(h, alice, { ...person, anonymous: false });
    await h.send(privateText(alice, `/status ${result.key}`));
    await tap(h, alice, 'm:detail');
    await h.send(privateText(alice, 'Detail before the change.'));
    const newcomer = user(7770009, 'Nodira', 'nodira_new');
    h.routing.sensitiveReviewers = [secGen.id, chair.id, newcomer.id];

    await press(h, secGen, 'seen', result.caseId);
    const toNewcomer = h.tg.textsTo(newcomer.id);
    expect(toNewcomer[0]).toContain(`${result.reference} | A situation involving someone`);
    expect(toNewcomer[0]).toContain('Status: 👀 Seen');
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
    const before = h.tg.calls.length;
    expect(await h.app.runRetention()).toBe(1);
    const deletes = h.tg.calls.slice(before).filter((c) => c.method === 'deleteMessage');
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
    const before = h.tg.calls.length;
    expect(await h.app.runRetention()).toBe(1);
    const deletes = h.tg.calls.slice(before).filter((c) => c.method === 'deleteMessage').map((c) => c.payload);
    expect(deletes.sort((a, b) => Number(a.chat_id) - Number(b.chat_id))).toEqual(
      copies
        .map((c) => ({ chat_id: c.chatId, message_id: c.messageId }))
        .sort((a, b) => a.chat_id - b.chat_id),
    );
  });

  it('still deletes the case when the card cannot be removed, logging name and code only', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await h.app.cases.reviewerSetStatus(result.caseId, 'DECLINED', { id: reviewer.id, name: 'Rita' }, 'No');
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
    expect(await h.app.delivery.runBatch()).toMatchObject({ copies: 0 });
    expect(cardsTo(h, deputy.id)).toEqual([]);

    // The deputy starts the bot; the next batch delivers the copy.
    expect(await h.app.delivery.runBatch()).toMatchObject({ copies: 1 });
    expect(cardsTo(h, deputy.id)).toHaveLength(1);
    expect(String(cardsTo(h, deputy.id)[0]!.payload.text)).toContain(result.reference);
    expect(await h.store.countPendingDms()).toEqual({ cards: 0, notices: 0, reviewers: 0 });
    expect(await h.app.delivery.runBatch()).toMatchObject({ copies: 0 });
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
    const batch = h.app.delivery.runBatch();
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
    await h.app.delivery.reportPendingDms();
    const line = h.logs.slice(before).join('');
    expect(line).toContain('"pendingDmCards":3');
    expect(line).toContain('"reviewersWithPendingDms":2');
    for (const id of [secGen.id, deputy.id, chair.id, alice.id]) expect(line).not.toContain(String(id));
  });
});

describe('round 3: push order and single dispatch', () => {
  const pushesTo = (chatId: number) =>
    h.tg.textsTo(chatId).filter((t) => t.startsWith('Update on your case') || t.startsWith('Reply on your case'));

  it('drops a pending status once the member withdrew the case, so no outdated status arrives', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await press(h, reviewer, 'seen', result.caseId);
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', alice.id);
    await elapse(h);
    expect(pushesTo(alice.id)).toEqual([]);
    await h.send(privateText(alice, `/status ${result.key}`));
    await tap(h, alice, 'm:withdraw');
    await tap(h, alice, 'm:withdraw:yes');
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('WITHDRAWN');
    // The batch has nothing left to send: "Seen" was overtaken by the withdrawal.
    expect((await h.app.delivery.runBatch()).pushes).toBe(0);
    expect(pushesTo(alice.id)).toEqual([]);
    expect(await h.store.listPushPending()).toEqual([]);
  });

  it('sends a failed reply together with the later updates, in seq order', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    const first = await h.app.cases.reviewerReply(result.caseId, { id: reviewer.id, name: 'Rita' }, 'First reply.', 'PUBLIC_REPLY');
    if (first.ok) h.app.pushes.queue(result.caseId);
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', alice.id);
    await elapse(h);
    expect(pushesTo(alice.id)).toEqual([]);
    await h.app.cases.reviewerSetStatus(result.caseId, 'SEEN', { id: reviewer.id, name: 'Rita' }, null);
    await h.app.cases.reviewerReply(result.caseId, { id: reviewer.id, name: 'Rita' }, 'Second reply.', 'PUBLIC_REPLY');
    h.app.pushes.queue(result.caseId);
    await elapse(h);
    expect(h.tg.textsTo(alice.id).filter((t) => t.startsWith('Updates on your case'))).toEqual([
      `Updates on your case ${result.reference}:\n\n• Reply:\nFirst reply.\n\n• Status: 👀 Seen\n\n• Reply:\nSecond reply.\n\nUzSU Germany team`,
    ]);
    expect(await h.store.listPushPending()).toEqual([]);
  });

  it('sends exactly once when a debounce timer overlaps a batch retry', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await act(h, reviewer, 'reply', result.caseId, 'One reply only.');

    // The timer's push is held in flight, with its pending flag still set,
    // while the hourly batch runs.
    const gate = h.tg.gateNextSend(alice.id);
    const timer = elapse(h);
    await gate.started;
    expect(await h.store.listPushPending(result.caseId)).toHaveLength(1);
    const batch = h.app.delivery.runBatch();
    await new Promise((resolve) => setTimeout(resolve, 50));
    gate.release();
    await Promise.all([timer, batch]);

    expect(pushesTo(alice.id)).toEqual([`Reply on your case ${result.reference}:\n\nOne reply only.\n\nUzSU Germany team`]);
    expect(await h.store.listPushPending()).toEqual([]);
  });
});

describe('round 5: notices to card copies are durable per copy', () => {
  const countIn = (chatId: number, text: string) => h.tg.textsTo(chatId).filter((t) => t.includes(text)).length;

  async function addDetail(key: string, text: string, member = alice): Promise<void> {
    await h.send(privateText(member, `/status ${key}`));
    await tap(h, member, 'm:detail');
    await h.send(privateText(member, text));
  }

  it('retries a failed detail replay to one reviewer in the batch and delivers it exactly once', async () => {
    h.tg.failNext('sendMessage', 403, 'Forbidden', deputy.id);
    const result = await submitCase(h, alice, { ...person, anonymous: false });
    // The deputy's card fails again, on both attempts the detail makes (the
    // card refresh and the notice), while the detail goes out to the others.
    h.tg.failNext('sendMessage', 403, 'Forbidden', deputy.id);
    h.tg.failNext('sendMessage', 403, 'Forbidden', deputy.id);
    await addDetail(result.key, 'Detail for every reviewer.');
    expect(countIn(secGen.id, 'Detail for every reviewer.')).toBe(1);
    expect(countIn(chair.id, 'Detail for every reviewer.')).toBe(1);
    expect(countIn(deputy.id, 'Detail for every reviewer.')).toBe(0);

    // The batch delivers the deputy's card, but the replay of the detail fails.
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', deputy.id, 'Detail for every reviewer.');
    expect(await h.app.delivery.runBatch()).toMatchObject({ copies: 1, notices: 0 });
    expect(cardsTo(h, deputy.id)).toHaveLength(1);
    expect(countIn(deputy.id, 'Detail for every reviewer.')).toBe(0);
    expect(await h.store.countPendingDms()).toEqual({ cards: 0, notices: 1, reviewers: 1 });
    // The submitter event itself is settled; the pending item is the deputy's notice.
    expect((await h.store.listEvents(result.caseId)).every((e) => !e.deliveryPending)).toBe(true);

    expect(await h.app.delivery.runBatch()).toMatchObject({ copies: 0, notices: 1 });
    expect(countIn(deputy.id, 'Detail for every reviewer.')).toBe(1);
    const reply = h.tg.messagesTo(deputy.id).at(-1)!;
    expect(reply.payload.reply_parameters).toMatchObject({ message_id: cardsTo(h, deputy.id)[0]!.messageId });
    expect(await h.app.delivery.runBatch()).toMatchObject({ copies: 0, notices: 0 });
    for (const r of [secGen, deputy, chair]) expect(countIn(r.id, 'Detail for every reviewer.')).toBe(1);
    expect(await h.store.countPendingDms()).toEqual({ cards: 0, notices: 0, reviewers: 0 });
    expect(teamMessages(h)).toEqual([]);
  });

  it('keeps an anonymous detail pending per copy when one reviewer fails', async () => {
    const result = await submitCase(h, anon, { ...person, anonymous: true });
    // The detail goes out at once; the chair's copy fails twice (immediate
    // send and the first retry) and stays pending for that copy only.
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', chair.id, 'Anonymous detail.');
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', chair.id, 'Anonymous detail.');
    await addDetail(result.key, 'Anonymous detail.', anon);
    expect(countIn(secGen.id, 'Anonymous detail.')).toBe(1);
    expect(countIn(deputy.id, 'Anonymous detail.')).toBe(1);
    expect(countIn(chair.id, 'Anonymous detail.')).toBe(0);
    expect(await h.app.delivery.runBatch()).toMatchObject({ additions: 0, notices: 0 });
    expect(countIn(chair.id, 'Anonymous detail.')).toBe(0);
    expect(await h.app.delivery.runBatch()).toMatchObject({ additions: 0, notices: 1 });
    expect(countIn(chair.id, 'Anonymous detail.')).toBe(1);
    expect(countIn(deputy.id, 'Anonymous detail.')).toBe(1);
  });

  it('retries a failed "who did what" notice in the batch', async () => {
    const result = await submitCase(h, alice, { ...person, anonymous: false });
    const relay = `Sara set ${result.reference} to 👀 Seen.`;
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', chair.id, relay);
    await press(h, secGen, 'seen', result.caseId);
    expect(h.tg.lastTextTo(deputy.id)).toBe(relay);
    expect(countIn(chair.id, relay)).toBe(0);
    expect(await h.store.countPendingDms()).toEqual({ cards: 0, notices: 1, reviewers: 1 });

    expect(await h.app.delivery.runBatch()).toMatchObject({ notices: 1 });
    expect(countIn(chair.id, relay)).toBe(1);
    const chairCopy = (await h.store.listCards(result.caseId)).find((c) => c.chatId === chair.id)!;
    expect(h.tg.messagesTo(chair.id).at(-1)!.payload.reply_parameters).toMatchObject({ message_id: chairCopy.messageId });
    expect(await h.app.delivery.runBatch()).toMatchObject({ notices: 0 });
    expect(countIn(chair.id, relay)).toBe(1);
    expect(countIn(secGen.id, relay)).toBe(0);
  });

  it('keeps later notices behind a failed one, so each copy reads in order', async () => {
    const result = await submitCase(h, alice, { ...person, anonymous: false });
    // The relay fails, and fails again on both retries the detail triggers
    // (the card refresh and the notice).
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', chair.id, 'set');
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', chair.id, 'set');
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', chair.id, 'set');
    await press(h, secGen, 'seen', result.caseId);
    await addDetail(result.key, 'Second item.');
    expect(countIn(deputy.id, 'Second item.')).toBe(1);
    expect(countIn(chair.id, 'Second item.')).toBe(0);
    await h.app.delivery.runBatch();
    const texts = h.tg.textsTo(chair.id);
    const seenAt = texts.findIndex((t) => t === `Sara set ${result.reference} to 👀 Seen.`);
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
    expect(await h.app.delivery.runBatch()).toMatchObject({ copies: 0, notices: 0 });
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
    expect(await h.app.delivery.runBatch()).toMatchObject({ notices: 1 });
    expect(countIn(deputy.id, 'Only detail.')).toBe(2);
    expect(h.tg.messagesTo(deputy.id).at(-1)!.payload.reply_parameters).toMatchObject({ message_id: reposted.messageId });
  });

  it('reposts a team card in the topic with its details', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await addDetail(result.key, 'Team detail.');
    // From the team topic; the card and its detail are posted there again.
    await h.send(groupText(reviewer, CHATS.team, `/case ${result.reference}`, { threadId: TEAM_TOPIC }));
    const texts = h.tg.textsTo(CHATS.team);
    expect(texts.filter((t) => t.includes('Team detail.'))).toHaveLength(2);
    const last = teamMessages(h).at(-1)!;
    expect(last.payload.message_thread_id).toBe(TEAM_TOPIC);
    // The detail replies to the new card, never to the deleted one.
    const [copy] = await h.store.listCards(result.caseId);
    expect(last.payload.reply_parameters).toMatchObject({ message_id: copy!.messageId });
  });

  it('logs failing notice counts at startup without ids', async () => {
    const result = await submitCase(h, alice, { ...person, anonymous: false });
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', chair.id, 'set');
    await press(h, secGen, 'seen', result.caseId);
    const before = h.logs.length;
    await h.app.delivery.reportPendingDms();
    const line = h.logs.slice(before).join('');
    expect(line).toContain('"pendingDmCards":0');
    expect(line).toContain('"pendingDmNotices":1');
    expect(line).toContain('"reviewersWithPendingDms":1');
    for (const id of [secGen.id, deputy.id, chair.id, alice.id]) expect(line).not.toContain(String(id));
  });
});

describe('round 12: one push per burst of updates', () => {
  const pushes = () =>
    h.tg.messagesTo(alice.id).filter((m) => /^(Update|Updates|Reply) on your case/.test(plainText(String(m.payload.text))));
  const texts = () => pushes().map((m) => plainText(String(m.payload.text)));
  const named = () => submitCase(h, alice, { ...idea, anonymous: false });

  it('pushes a single update 60 seconds after it, in its own wording', async () => {
    const result = await named();
    await press(h, reviewer, 'seen', result.caseId);
    expect(h.pushTimers.map((t) => t.ms)).toEqual([PUSH_DELAY_MS]);
    await elapse(h, PUSH_DELAY_MS - 1000);
    expect(pushes()).toEqual([]);
    await elapse(h, 1000);
    expect(texts()).toEqual([`Update on your case ${result.reference}: the status is now 👀 Seen.\n\nUzSU Germany team`]);
    expect(await h.store.listPushPending()).toEqual([]);
  });

  it('combines updates that come within 60 seconds of each other into one message', async () => {
    const result = await named();
    await press(h, reviewer, 'seen', result.caseId);
    await elapse(h, 30_000);
    await press(h, reviewer, 'prog', result.caseId);
    await elapse(h, 30_000);
    // The second update moved the push on: nothing yet, 60 seconds after the first.
    expect(pushes()).toEqual([]);
    await act(h, reviewer, 'impl', result.caseId, 'Done <now> & live.');
    await elapse(h, 59_000);
    expect(pushes()).toEqual([]);
    await elapse(h, 1000);
    expect(pushes()).toHaveLength(1);
    expect(texts()).toEqual([
      `Updates on your case ${result.reference}:\n\n• Status: 👀 Seen\n\n• Status: 🛠 In progress\n\n• Status: ✅ Implemented\n\nResult:\nDone <now> & live.\n\nUzSU Germany team`,
    ]);
    // Reviewer text is escaped and quoted, the label on its own line.
    expect(String(pushes()[0]!.payload.text)).toContain('• Status: ✅ Implemented\n\nResult:\n<blockquote>Done &lt;now&gt; &amp; live.</blockquote>');
    expect(await h.store.listPushPending()).toEqual([]);
    expect((await h.app.delivery.runBatch()).pushes).toBe(0);
    expect(pushes()).toHaveLength(1);
  });

  it('starts a new message for an update that comes after the last push', async () => {
    const result = await named();
    await press(h, reviewer, 'seen', result.caseId);
    await elapse(h);
    await elapse(h, 1000);
    await act(h, reviewer, 'reply', result.caseId, 'Later reply.');
    await elapse(h);
    expect(texts()).toEqual([
      `Update on your case ${result.reference}: the status is now 👀 Seen.\n\nUzSU Germany team`,
      `Reply on your case ${result.reference}:\n\nLater reply.\n\nUzSU Germany team`,
    ]);
  });

  it('keeps a combined push pending when it fails, and the batch sends it once', async () => {
    const result = await named();
    await press(h, reviewer, 'seen', result.caseId);
    await act(h, reviewer, 'reply', result.caseId, 'A <reply> & more.');
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', alice.id);
    await elapse(h);
    expect(pushes()).toEqual([]);
    expect(await h.store.listPushPending()).toHaveLength(2);
    expect((await h.app.delivery.runBatch()).pushes).toBe(2);
    expect(texts()).toEqual([
      `Updates on your case ${result.reference}:\n\n• Status: 👀 Seen\n\n• Reply:\nA <reply> & more.\n\nUzSU Germany team`,
    ]);
    // Reviewer text is escaped in the combined message too.
    expect(String(pushes()[0]!.payload.text)).toContain('• Reply:\n<blockquote>A &lt;reply&gt; &amp; more.</blockquote>');
    expect((await h.app.delivery.runBatch()).pushes).toBe(0);
    expect(pushes()).toHaveLength(1);
  });

  it('leaves updates younger than 60 seconds to their timer, in the batch too', async () => {
    const result = await named();
    await press(h, reviewer, 'seen', result.caseId);
    h.now.value = new Date(h.now.value.getTime() + 30_000);
    expect((await h.app.delivery.runBatch()).pushes).toBe(0);
    expect(pushes()).toEqual([]);
    await elapse(h, 30_000);
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toContain(result.reference);
  });

  it('sends pushes left from before a restart once, at startup or on their timer', async () => {
    const due = await named();
    await press(h, reviewer, 'seen', due.caseId);
    h.now.value = new Date(h.now.value.getTime() + 61_000);
    const fresh = await named();
    await press(h, reviewer, 'seen', fresh.caseId);
    // A new process on the same data, with no timers.
    const at = h.now.value;
    h = await createHarness({ store: usingPrisma() ? new PrismaCaseStore(testPrisma()) : h.store });
    h.now.value = at;

    // Startup: the due case goes out at once; the other gets a timer for its remaining time.
    expect(await h.app.pushes.dispatchDue()).toEqual({ pushes: 1, failures: 0 });
    expect(texts()).toEqual([`Update on your case ${due.reference}: the status is now 👀 Seen.\n\nUzSU Germany team`]);
    expect(h.pushTimers.map((t) => t.ms)).toEqual([PUSH_DELAY_MS]);
    expect(await h.app.pushes.dispatchDue()).toEqual({ pushes: 0, failures: 0 });
    await elapse(h);
    expect(texts()).toEqual([
      `Update on your case ${due.reference}: the status is now 👀 Seen.\n\nUzSU Germany team`,
      `Update on your case ${fresh.reference}: the status is now 👀 Seen.\n\nUzSU Germany team`,
    ]);
    expect(await h.store.listPushPending()).toEqual([]);
  });

  it('splits a long burst into several messages in order, without losing an update', async () => {
    const result = await named();
    const bodies = Array.from({ length: 7 }, (_, i) => `${i + 1}: ${'x'.repeat(MAX_REVIEWER_TEXT - 10)}`);
    for (const body of bodies) {
      const r = await h.app.cases.reviewerReply(result.caseId, { id: reviewer.id, name: 'Rita' }, body, 'PUBLIC_REPLY');
      expect(r.ok).toBe(true);
    }
    h.app.pushes.queue(result.caseId);
    await elapse(h);
    const sent = pushes().map((m) => String(m.payload.text));
    expect(sent.length).toBeGreaterThan(1);
    for (const text of sent) {
      expect(visibleLength(text)).toBeLessThanOrEqual(4096);
      expect(plainText(text).startsWith(`Updates on your case ${result.reference}:`)).toBe(true);
    }
    const all = sent.map(plainText).join('\n');
    const positions = bodies.map((b) => all.indexOf(b));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(await h.store.listPushPending()).toEqual([]);
  });
});

describe('security: the details added to one case are capped per day', () => {
  async function addDetail(key: string, text: string): Promise<void> {
    await h.send(privateText(anon, `/status ${key}`));
    await tap(h, anon, 'm:detail');
    await h.send(privateText(anon, text));
  }
  const additions = async (caseId: string) =>
    (await h.store.listEvents(caseId)).filter((e) => e.kind === 'SUBMITTER_ADDITION').length;

  it('refuses a detail over the cap without posting it, and accepts details again the next day', async () => {
    const result = await submitCase(h, anon, { ...idea, anonymous: true });
    for (let i = 1; i <= DAILY_ADDITION_LIMIT; i += 1) await addDetail(result.key, `Detail number ${i}.`);
    expect(await additions(result.caseId)).toBe(DAILY_ADDITION_LIMIT);

    await addDetail(result.key, 'One detail too many.');
    expect(h.tg.textsTo(anon.id)).toContain(member.additionLimited(DAILY_ADDITION_LIMIT));
    expect(await additions(result.caseId)).toBe(DAILY_ADDITION_LIMIT);
    expect(h.tg.textsTo(CHATS.team).some((t) => t.includes('One detail too many.'))).toBe(false);

    advance(24 * 60 * 60 * 1000);
    await addDetail(result.key, 'A detail on the next day.');
    expect(await additions(result.caseId)).toBe(DAILY_ADDITION_LIMIT + 1);
    expect(h.tg.textsTo(CHATS.team).some((t) => t.includes('A detail on the next day.'))).toBe(true);
  });
});
