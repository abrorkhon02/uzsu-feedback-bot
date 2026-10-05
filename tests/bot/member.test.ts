import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { CaseType } from '../../src/domain/types';
import {
  CHATS,
  PEOPLE,
  SENSITIVE,
  TEAM_TOPIC,
  cardsTo,
  createHarness,
  submitCase,
  teamMessages,
  testPrisma,
  usingPrisma,
  type CaseSpec,
  type Harness,
} from '../helpers/harness';
import { groupText, privateCallback, privateMedia, privateText, user } from '../helpers/telegram';

const alice = user(5550001, 'Alice', 'alice_member');

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

/** Where each type's card goes in these fixtures: the team topic, or reviewer DMs. */
const SPECS: Record<CaseType, Omit<CaseSpec, 'anonymous'> & { team: boolean; dms: number[]; label: string }> = {
  IDEA: {
    type: 'IDEA',
    department: 'IT',
    body: 'The member portal is slow on phones.',
    solution: 'Cache the member list.',
    team: true,
    dms: [],
    label: 'Problem:',
  },
  FEEDBACK: {
    type: 'FEEDBACK',
    department: 'OPERATIONS',
    region: 'Hessen',
    sentiment: 'NEGATIVE',
    body: 'The last event started an hour late.',
    team: true,
    dms: [],
    label: 'Feedback (negative)',
  },
  PERSON: {
    type: 'PERSON',
    route: 'sensitive',
    body: 'At the last meeting a discussion became hostile.',
    team: false,
    dms: SENSITIVE.map((u) => u.id),
    label: 'Situation:',
  },
  COMPLIANCE: {
    type: 'COMPLIANCE',
    route: 'global',
    body: 'Event fees were collected without a receipt.',
    team: false,
    dms: [PEOPLE.chair.id],
    label: 'Concern:',
  },
};

const REVIEWER_IDS = [...SENSITIVE.map((u) => u.id), PEOPLE.manager.id, PEOPLE.manager2.id];

/** Every card delivered anywhere, by chat. */
function cardChats(): number[] {
  return [CHATS.team, ...REVIEWER_IDS].filter((chat) => cardsTo(h, chat).length > 0);
}

function expectRouted(spec: (typeof SPECS)[CaseType], reference: string): string {
  const expected = spec.team ? [CHATS.team] : spec.dms;
  expect(cardChats().sort()).toEqual([...expected].sort());
  if (spec.team) {
    expect(teamMessages(h)).toHaveLength(1);
    expect(teamMessages(h)[0]!.payload.message_thread_id).toBe(TEAM_TOPIC);
  } else {
    expect(teamMessages(h)).toEqual([]);
  }
  const card = String(cardsTo(h, expected[0]!)[0]!.payload.text);
  expect(card).toContain(reference);
  return card;
}

describe('member flow', () => {
  it('/start explains the bot in two lines and offers the three actions', async () => {
    await h.send(privateText(alice, '/start'));
    const call = h.tg.messagesTo(alice.id)[0]!;
    expect(String(call.payload.text).split('\n')).toHaveLength(2);
    const markup = call.payload.reply_markup as { inline_keyboard: { text: string }[][] };
    expect(markup.inline_keyboard.flat().map((b) => b.text)).toEqual(['New case', 'Check a case', 'Privacy']);
  });

  for (const type of ['IDEA', 'FEEDBACK', 'PERSON', 'COMPLIANCE'] as const) {
    it(`submits a named ${type} case and delivers it to its reviewers immediately`, async () => {
      const spec = SPECS[type];
      const result = await submitCase(h, alice, { ...spec, anonymous: false });

      const confirmation = h.tg.lastTextTo(alice.id);
      expect(confirmation).toContain(`Your case ${result.reference} was sent.`);
      expect(confirmation).toContain(result.key);
      expect(confirmation).toContain('You will receive updates here');

      const record = (await h.store.findCaseById(result.caseId))!;
      expect(record).toMatchObject({
        anonymous: false,
        type,
        status: 'RECEIVED',
        body: spec.body,
        submittedOn: '2026-10-03',
        deliveryPending: false,
        routeKey: spec.team ? 'team' : spec.route,
        submitter: { telegramUserId: alice.id, chatId: alice.id, username: 'alice_member', displayName: 'Alice' },
      });
      expect(record.submittedAt?.toISOString()).toBe('2026-10-03T12:34:56.000Z');
      expect(record.solution).toBe(type === 'IDEA' ? spec.solution : null);
      expect(record.sentiment).toBe(type === 'FEEDBACK' ? 'NEGATIVE' : null);
      expect(record.region).toBe(type === 'FEEDBACK' ? 'Hessen' : null);
      expect(record.department).toBe(spec.team ? spec.department : null);

      const card = expectRouted(spec, result.reference);
      expect(card).toContain(spec.label);
      expect(card).toContain('From: Alice (@alice_member), submitted 2026-10-03 14:34 (Berlin time)');
      const copies = await h.store.listCards(result.caseId);
      expect(copies.every((c) => !c.deliveryPending && c.messageId !== null)).toBe(true);
      expect(copies).toHaveLength(spec.team ? 1 : spec.dms.length);
    });

    it(`submits an anonymous ${type} case and holds it for the hourly batch`, async () => {
      const spec = SPECS[type];
      const result = await submitCase(h, alice, { ...spec, anonymous: true });

      const confirmation = h.tg.lastTextTo(alice.id);
      expect(confirmation).toContain(`Your anonymous case ${result.reference} was sent.`);
      expect(confirmation).toContain(result.key);
      expect(confirmation).toContain('You will not receive updates for an anonymous case');

      const record = (await h.store.findCaseById(result.caseId))!;
      expect(record).toMatchObject({
        anonymous: true,
        type,
        submittedOn: '2026-10-03',
        submittedAt: null,
        submitter: null,
        deliveryPending: true,
      });
      expect(await h.store.listCards(result.caseId)).toEqual([]);
      expect(cardChats()).toEqual([]);
      expect(teamMessages(h)).toEqual([]);

      const batch = await h.app.runBatch();
      expect(batch.cards).toBe(1);
      const card = expectRouted(spec, result.reference);
      expect(card).toContain('Anonymous, submitted on 2026-10-03');
      expect(card).not.toContain('Alice');
      expect(card).not.toContain('alice_member');
      expect((await h.store.findCaseById(result.caseId))!.deliveryPending).toBe(false);

      // A second batch delivers nothing new.
      expect((await h.app.runBatch()).cards).toBe(0);
      expect(cardChats().flatMap((chat) => cardsTo(h, chat))).toHaveLength(spec.team ? 1 : spec.dms.length);
    });
  }

  it('sends nothing to the team chat for any PERSON or COMPLIANCE route', async () => {
    const combos = [
      { type: 'PERSON' as const, route: 'sensitive' as const, dms: SENSITIVE.map((u) => u.id) },
      { type: 'COMPLIANCE' as const, route: 'sensitive' as const, dms: SENSITIVE.map((u) => u.id) },
      { type: 'PERSON' as const, route: 'global' as const, dms: [PEOPLE.chair.id] },
      { type: 'COMPLIANCE' as const, route: 'global' as const, dms: [PEOPLE.chair.id] },
    ];
    for (const combo of combos) {
      for (const anonymous of [false, true]) {
        h = await createHarness();
        const result = await submitCase(h, alice, { type: combo.type, route: combo.route, anonymous, body: 'Confidential.' });
        await h.app.runBatch();
        expect(teamMessages(h)).toEqual([]);
        expect(h.tg.calls.filter((c) => c.payload.chat_id === CHATS.team)).toEqual([]);
        expect(cardChats().sort()).toEqual([...combo.dms].sort());
        for (const chat of combo.dms) expect(String(cardsTo(h, chat)[0]!.payload.text)).toContain(result.reference);
      }
    }
  });

  it('states in the preview who will see the case', async () => {
    const seenBy = async (spec: CaseSpec) => {
      h = await createHarness();
      await submitCase(h, alice, spec, {
        beforeSend: () => undefined,
      });
      return h.tg.textsTo(alice.id).find((t) => t.startsWith('Please check your case'))!;
    };
    expect(await seenBy({ ...SPECS.IDEA, anonymous: false })).toContain('Seen by: the UzSU Germany leadership team');
    expect(await seenBy({ ...SPECS.PERSON, anonymous: false })).toContain(
      'Seen by: only the Secretary-General, the Deputy Secretary-General and the UzSU Global Chairperson',
    );
    expect(await seenBy({ ...SPECS.COMPLIANCE, anonymous: false })).toContain('Seen by: only the UzSU Global Chairperson');
  });

  it('/myid answers with the sender\'s own id, in private chats only', async () => {
    await h.send(privateText(alice, '/myid'));
    expect(h.tg.lastTextTo(alice.id)).toBe(
      `Your Telegram id is ${alice.id}.\nIf you are to review cases, send it to the bot administrator. The bot does not store it.`,
    );
    const before = h.tg.calls.length;
    await h.send(groupText(alice, CHATS.team, '/myid', { threadId: TEAM_TOPIC }));
    expect(h.tg.calls.slice(before).filter((c) => c.method === 'sendMessage')).toEqual([]);
    expect(h.logs.join('')).not.toContain(String(alice.id));
  });

  it('offers the region choice for Operations and stores it', async () => {
    const result = await submitCase(h, alice, { ...SPECS.FEEDBACK, region: 'Bayern', anonymous: false });
    expect((await h.store.findCaseById(result.caseId))!.region).toBe('Bayern');
    expect(String(teamMessages(h)[0]!.payload.text)).toContain('Operations and Events, Bayern');
  });


  it('shows the privacy notice with the deletion contact', async () => {
    await h.send(privateText(alice, '/privacy'));
    const text = h.tg.lastTextTo(alice.id);
    expect(text).toContain('Anonymous cases: the bot stores only the case itself and the date.');
    expect(text).toContain('deleted 12 months after closing');
    expect(text).toContain('privacy@example.org');
  });

  it('cancels a draft without saving anything', async () => {
    await h.send(privateText(alice, '/start'));
    await h.send(privateCallback(alice, 'm:new'));
    await h.send(privateCallback(alice, 'm:type:IDEA'));
    await h.send(privateCallback(alice, 'm:cancel'));
    expect(h.tg.lastTextTo(alice.id)).toBe('Cancelled. Nothing was sent.');
    expect(await h.store.listPendingCaseIds()).toEqual([]);
  });

  it('refuses a stale button from an earlier step', async () => {
    await h.send(privateText(alice, '/start'));
    await h.send(privateCallback(alice, 'm:send'));
    expect(h.tg.lastTextTo(alice.id)).toContain('This button has expired');
  });

  it('refuses text over the length limit and keeps the draft', async () => {
    await h.send(privateText(alice, '/start'));
    await h.send(privateCallback(alice, 'm:new'));
    await h.send(privateCallback(alice, 'm:type:PERSON'));
    await h.send(privateCallback(alice, 'm:route:sensitive'));
    await h.send(privateCallback(alice, 'm:id:named'));
    await h.send(privateText(alice, 'x'.repeat(1201)));
    expect(h.tg.lastTextTo(alice.id)).toContain('under 1200 characters');
    await h.send(privateText(alice, 'Short enough.'));
    expect(h.tg.lastTextTo(alice.id)).toContain('Please check your case before sending');
  });

  it('limits a member to five new cases per day', async () => {
    for (let i = 0; i < 5; i += 1) {
      await submitCase(h, alice, { ...SPECS.PERSON, anonymous: true, body: `Situation ${i}` });
    }
    await h.send(privateText(alice, '/start'));
    await h.send(privateCallback(alice, 'm:new'));
    expect(h.tg.lastTextTo(alice.id)).toContain('limit of 5 new cases per day');

    h.now.value = new Date('2026-10-04T08:00:00.000Z');
    await submitCase(h, alice, { ...SPECS.PERSON, anonymous: true, body: 'Next day' });
  });
});

describe('non-text content', () => {
  for (const kind of ['photo', 'sticker', 'voice', 'document'] as const) {
    it(`refuses a ${kind} with a short explanation and keeps the draft`, async () => {
      await h.send(privateText(alice, '/start'));
      await h.send(privateCallback(alice, 'm:new'));
      await h.send(privateCallback(alice, 'm:type:COMPLIANCE'));
      await h.send(privateCallback(alice, 'm:route:sensitive'));
      await h.send(privateCallback(alice, 'm:id:named'));
      await h.send(privateMedia(alice, kind));
      expect(h.tg.lastTextTo(alice.id)).toContain('Only text messages are accepted');
      await h.send(privateText(alice, 'Text instead.'));
      expect(h.tg.lastTextTo(alice.id)).toContain('Please check your case before sending');
    });
  }
});

describe('/status, add detail and withdraw', () => {
  it('shows the case, its status and public history, never internal notes', async () => {
    const result = await submitCase(h, alice, { ...SPECS.IDEA, anonymous: false });
    await h.app.cases.reviewerSetStatus(result.caseId, 'SEEN', 777, null);
    await h.app.cases.reviewerReply(result.caseId, 777, 'Thanks, we are looking at it.', 'PUBLIC_REPLY');
    await h.app.cases.reviewerReply(result.caseId, 777, 'INTERNAL: ask the IT lead', 'INTERNAL_NOTE');

    await h.send(privateText(alice, `/status ${result.key.toLowerCase()}`));
    const view = h.tg.lastTextTo(alice.id);
    expect(view).toContain(`Case ${result.reference}`);
    expect(view).toContain('Status: Seen');
    expect(view).toContain('status changed to Seen');
    expect(view).toContain('reply from the UzSU Germany team:\nThanks, we are looking at it.');
    expect(view).toContain(SPECS.IDEA.body);
    expect(view).not.toContain('INTERNAL');
    const markup = h.tg.messagesTo(alice.id).at(-1)!.payload.reply_markup as { inline_keyboard: { text: string }[][] };
    expect(markup.inline_keyboard.flat().map((b) => b.text)).toEqual(['Add detail', 'Withdraw case']);
  });

  it('asks for the key after "Check a case" and rejects an unknown key', async () => {
    await h.send(privateText(alice, '/start'));
    await h.send(privateCallback(alice, 'm:check'));
    expect(h.tg.lastTextTo(alice.id)).toContain('Send your private access key');
    await h.send(privateText(alice, 'AAAA-BBBB-CCCC-DDDD'));
    expect(h.tg.lastTextTo(alice.id)).toBe('No case matches this key. Check the key and try again.');
  });

  it('adds detail to a named case and posts it to the reviewers at once', async () => {
    const result = await submitCase(h, alice, { ...SPECS.IDEA, anonymous: false });
    await h.send(privateText(alice, `/status ${result.key}`));
    await h.send(privateCallback(alice, 'm:detail'));
    await h.send(privateText(alice, 'It is worst in the evening.'));
    expect(h.tg.lastTextTo(alice.id)).toBe('Your detail was added to the case.');
    const notice = h.tg.lastTextTo(CHATS.team);
    expect(notice).toBe(`Added detail on ${result.reference} (2026-10-03 14:34):\n\nIt is worst in the evening.`);
    const events = await h.store.listEvents(result.caseId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'SUBMITTER_ADDITION', deliveryPending: false, actorReviewerId: null });
    expect(events[0]!.occurredAt).not.toBeNull();
  });

  it('adds detail to an anonymous case with date only, delivered by the batch', async () => {
    const result = await submitCase(h, alice, { ...SPECS.PERSON, anonymous: true });
    await h.app.runBatch();
    const before = h.tg.messagesTo(PEOPLE.secGen.id).length;

    await h.send(privateText(alice, `/status ${result.key}`));
    await h.send(privateCallback(alice, 'm:detail'));
    await h.send(privateText(alice, 'It happened twice.'));
    expect(h.tg.lastTextTo(alice.id)).toContain('next hourly batch');
    expect(h.tg.messagesTo(PEOPLE.secGen.id)).toHaveLength(before);

    const [event] = await h.store.listEvents(result.caseId);
    expect(event).toMatchObject({ kind: 'SUBMITTER_ADDITION', occurredOn: '2026-10-03', occurredAt: null, deliveryPending: true });

    const batch = await h.app.runBatch();
    expect(batch.additions).toBe(1);
    expect(h.tg.lastTextTo(PEOPLE.secGen.id)).toBe(
      `Added detail on ${result.reference} (anonymous, 2026-10-03):\n\nIt happened twice.`,
    );
  });

  it('withdraws a named case at once and updates the card', async () => {
    const result = await submitCase(h, alice, { ...SPECS.IDEA, anonymous: false });
    await h.send(privateText(alice, `/status ${result.key}`));
    await h.send(privateCallback(alice, 'm:withdraw'));
    expect(h.tg.lastTextTo(alice.id)).toContain('Withdraw this case?');
    await h.send(privateCallback(alice, 'm:withdraw:yes'));
    expect(h.tg.lastTextTo(alice.id)).toBe('The case was withdrawn.');

    const record = (await h.store.findCaseById(result.caseId))!;
    expect(record.status).toBe('WITHDRAWN');
    expect(record.closedOn).toBe('2026-10-03');
    const edit = h.tg.calls.filter((c) => c.method === 'editMessageText').at(-1)!;
    expect(String(edit.payload.text)).toContain('Status: Withdrawn');
    expect(h.tg.lastTextTo(CHATS.team)).toBe(`${result.reference} was withdrawn by the submitter.`);

    await h.send(privateText(alice, `/status ${result.key}`));
    expect(h.tg.lastTextTo(alice.id)).toContain('Status: Withdrawn');
    expect(h.tg.messagesTo(alice.id).at(-1)!.payload.reply_markup).toBeUndefined();
  });

  it('records an anonymous withdrawal and applies it in the batch', async () => {
    const result = await submitCase(h, alice, { ...SPECS.COMPLIANCE, anonymous: true });
    await h.app.runBatch();

    await h.send(privateText(alice, `/status ${result.key}`));
    await h.send(privateCallback(alice, 'm:withdraw'));
    await h.send(privateCallback(alice, 'm:withdraw:yes'));
    expect(h.tg.lastTextTo(alice.id)).toContain('reaches the team in the next hourly batch');
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('RECEIVED');

    await h.send(privateText(alice, `/status ${result.key}`));
    expect(h.tg.lastTextTo(alice.id)).toContain('Withdrawal requested');
    await h.send(privateCallback(alice, 'm:detail'));
    await h.send(privateText(alice, 'One more thing.'));
    expect(h.tg.lastTextTo(alice.id)).toContain('Withdrawal requested');

    const batch = await h.app.runBatch();
    expect(batch.withdrawals).toBe(1);
    const record = (await h.store.findCaseById(result.caseId))!;
    expect(record.status).toBe('WITHDRAWN');
    expect(h.tg.lastTextTo(PEOPLE.chair.id)).toBe(`${result.reference} was withdrawn by the submitter.`);
    const [event] = (await h.store.listEvents(result.caseId)).filter((e) => e.kind === 'WITHDRAWN');
    expect(event).toMatchObject({ occurredAt: null, actorReviewerId: null, deliveryPending: false });
  });

  it('never posts an anonymous case withdrawn before its batch', async () => {
    const result = await submitCase(h, alice, { ...SPECS.PERSON, anonymous: true });
    await h.send(privateText(alice, `/status ${result.key}`));
    await h.send(privateCallback(alice, 'm:withdraw'));
    await h.send(privateCallback(alice, 'm:withdraw:yes'));
    await h.app.runBatch();
    expect(h.tg.messagesTo(PEOPLE.secGen.id)).toHaveLength(0);
    expect((await h.store.findCaseById(result.caseId))!).toMatchObject({ status: 'WITHDRAWN', deliveryPending: false });
  });

  it('refuses add detail and withdraw on a closed case', async () => {
    const result = await submitCase(h, alice, { ...SPECS.IDEA, anonymous: false });
    await h.app.cases.reviewerSetStatus(result.caseId, 'DECLINED', 777, 'Not feasible');
    await h.send(privateText(alice, `/status ${result.key}`));
    expect(h.tg.messagesTo(alice.id).at(-1)!.payload.reply_markup).toBeUndefined();
    await h.send(privateCallback(alice, 'm:withdraw'));
    await h.send(privateCallback(alice, 'm:withdraw:yes'));
    expect(h.tg.lastTextTo(alice.id)).toContain('This case is closed');
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('DECLINED');
  });
});
