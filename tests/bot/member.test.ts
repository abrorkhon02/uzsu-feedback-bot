import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { CaseType } from '../../src/domain/domain.types';
import {
  CHATS,
  PEOPLE,
  SENSITIVE,
  TEAM_TOPIC,
  cardsTo,
  createHarness,
  submitCase,
  tap,
  teamMessages,
  testPrisma,
  usingPrisma,
  type CaseSpec,
  type Harness,
} from '../helpers/harness';
import { groupText, plainText, privateMedia, privateText, user, caseLinkHtml } from '../helpers/telegram';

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
  const card = plainText(String(cardsTo(h, expected[0]!)[0]!.payload.text));
  expect(card).toContain(reference);
  return card;
}

describe('member flow', () => {
  it('/start sends one message: a two-line intro and the type buttons', async () => {
    await h.send(privateText(alice, '/start'));
    expect(h.tg.messagesTo(alice.id)).toHaveLength(1);
    const call = h.tg.messagesTo(alice.id)[0]!;
    const text = plainText(String(call.payload.text));
    const [intro, rest] = text.split('\n\n');
    expect(intro!.split('\n')).toHaveLength(2);
    expect(text.split('\n\n').slice(1).join('\n\n')).toBe(
      'Step 1 of 6\nWhat would you like to send?\n\n' +
        '💡 Idea: a problem you noticed and how you would fix it.\n\n' +
        '💬 Feedback: what went well or badly, for example an event, a process or a team.\n\n' +
        '🤝 Working with someone: a conflict or concern involving a specific person. Confidential.\n\n' +
        '🛡 Compliance concern: money, data protection, safety, unfair advantages, rules or elections. Confidential.\n\n' +
        'Ideas and feedback are read by the UzSU Executives & Leadership Team. Working with someone and Compliance concerns are confidential: they go only to the Secretary-General, the Deputy Secretary-General and the UzSU Global Chairperson.',
    );
    expect(rest).toContain('Step 1 of 6');
    expect(String(call.payload.text)).toContain('💡 <b>Idea</b>: a problem');
    // One type button per row.
    const markup = call.payload.reply_markup as { inline_keyboard: { text: string }[][] };
    expect(markup.inline_keyboard.map((row) => row.map((b) => b.text))).toEqual([
      ['💡 Idea'],
      ['💬 Feedback'],
      ['🤝 Working with someone'],
      ['🛡 Compliance concern'],
    ]);
  });

  for (const type of ['IDEA', 'FEEDBACK', 'PERSON', 'COMPLIANCE'] as const) {
    it(`submits a named ${type} case and delivers it to its reviewers immediately`, async () => {
      const spec = SPECS[type];
      const result = await submitCase(h, alice, { ...spec, anonymous: false });

      const confirmation = h.tg.confirmationTo(alice.id);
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
      expect(card).toContain('From: Alice (@alice_member), submitted 3 Oct 2026, 14:34 (Berlin time)');
      const copies = await h.store.listCards(result.caseId);
      expect(copies.every((c) => !c.deliveryPending && c.messageId !== null)).toBe(true);
      expect(copies).toHaveLength(spec.team ? 1 : spec.dms.length);
    });

    it(`delivers an anonymous ${type} case immediately, only to its destination and without identity`, async () => {
      const spec = SPECS[type];
      const result = await submitCase(h, alice, { ...spec, anonymous: true });

      const confirmation = h.tg.confirmationTo(alice.id);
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
        deliveryPending: false,
      });

      // Delivered with the submission itself, before any batch runs.
      const card = expectRouted(spec, result.reference);
      expect(card).toContain('From: Anonymous, submitted on 3 Oct 2026');
      for (const value of ['Alice', 'alice_member', String(alice.id), '14:34']) expect(card).not.toContain(value);
      const copies = await h.store.listCards(result.caseId);
      expect(copies).toHaveLength(spec.team ? 1 : spec.dms.length);
      expect(copies.every((c) => !c.deliveryPending)).toBe(true);

      // The hourly batch has nothing to add.
      expect(await h.app.delivery.runBatch()).toMatchObject({ cards: 0, copies: 0, notices: 0 });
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
      return h.tg.textsTo(alice.id).find((t) => t.includes('Please check your case'))!;
    };
    expect(await seenBy({ ...SPECS.IDEA, anonymous: false })).toContain('Seen by: the UzSU Executives & Leadership Team');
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
    expect(h.tg.rawTextsTo(alice.id).at(-1)).toContain(`<code>${alice.id}</code>`);
    const before = h.tg.calls.length;
    await h.send(groupText(alice, CHATS.team, '/myid', { threadId: TEAM_TOPIC }));
    expect(h.tg.calls.slice(before).filter((c) => c.method === 'sendMessage')).toEqual([]);
    expect(h.logs.join('')).not.toContain(String(alice.id));
  });

  it('offers the region choice for Operations and stores it', async () => {
    const result = await submitCase(h, alice, { ...SPECS.FEEDBACK, region: 'Bayern', anonymous: false });
    expect((await h.store.findCaseById(result.caseId))!.region).toBe('Bayern');
    const card = plainText(String(teamMessages(h)[0]!.payload.text));
    expect(card).toContain('Department: Operations and Events\nRegion: Bayern');
    expect(card).not.toContain('Route');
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
    await tap(h, alice, 'm:type:IDEA');
    const builder = await tap(h, alice, 'm:cancel');
    expect(h.tg.lastShownTo(alice.id)).toBe('Cancelled. Nothing was sent.');
    expect(h.tg.shown.get(`${alice.id}:${builder}`)!.buttons).toEqual([]);
    expect(await h.store.listPendingCaseIds()).toEqual([]);
  });

  it('refuses text over the length limit and keeps the draft', async () => {
    await h.send(privateText(alice, '/start'));
    await tap(h, alice, 'm:type:PERSON');
    await tap(h, alice, 'm:route:sensitive');
    await tap(h, alice, 'm:id:named');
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
    expect(h.tg.lastTextTo(alice.id)).toContain('limit of 5 new cases per day');
    // The menu stays under the message, so the member is never stuck.
    expect(h.tg.messagesTo(alice.id).at(-1)!.payload.reply_markup).toMatchObject({ is_persistent: true });

    h.now.value = new Date('2026-10-04T08:00:00.000Z');
    await submitCase(h, alice, { ...SPECS.PERSON, anonymous: true, body: 'Next day' });
  });
});

describe('non-text content', () => {
  for (const kind of ['photo', 'sticker', 'voice', 'document'] as const) {
    it(`refuses a ${kind} with a short explanation and keeps the draft`, async () => {
      await h.send(privateText(alice, '/start'));
      await tap(h, alice, 'm:type:COMPLIANCE');
      await tap(h, alice, 'm:route:sensitive');
      await tap(h, alice, 'm:id:named');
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
    await h.app.cases.reviewerSetStatus(result.caseId, 'SEEN', { id: 777, name: 'Rita' }, null);
    await h.app.cases.reviewerReply(result.caseId, { id: 777, name: 'Rita' }, 'Thanks, we are looking at it.', 'PUBLIC_REPLY');
    await h.app.cases.reviewerReply(result.caseId, { id: 777, name: 'Rita' }, 'INTERNAL: ask the IT lead', 'INTERNAL_NOTE');

    await h.app.cases.reviewerSetStatus(result.caseId, 'DECLINED', { id: 777, name: 'Rita' }, 'Out of budget\nthis year.');

    await h.send(privateText(alice, `/status ${result.key.toLowerCase()}`));
    const view = h.tg.lastTextTo(alice.id);
    expect(view).toContain(`Case ${result.reference}`);
    expect(view).toContain('Status: ❌ Declined');
    expect(view).toContain('Sent: 3 Oct 2026');
    // History: status changes (a reason on its own line, then quoted), no replies.
    // The replies follow in their own section, each quoted under its date.
    expect(view).toContain(
      'History:\n3 Oct: 👀 Seen\n3 Oct: ❌ Declined\n\nReason:\nOut of budget\nthis year.\n\n💬 Replies from the UzSU Germany team\nThanks, we are looking at it.\n3 Oct',
    );
    expect(view).toContain(SPECS.IDEA.body);
    expect(view).not.toContain('INTERNAL');
    expect(view).not.toContain('Rita');
    const raw = h.tg.rawTextsTo(alice.id).at(-1)!;
    expect(raw).toContain(`${caseLinkHtml(result.reference)}`);
    expect(raw).toContain('<b>Status:</b> <b>❌ Declined</b>');
    expect(raw).toContain('3 Oct: ❌ Declined\n\nReason:\n<blockquote>Out of budget\nthis year.</blockquote>');
    expect(raw).toContain(
      '<b>💬 Replies from the UzSU Germany team</b>\n<blockquote>Thanks, we are looking at it.\n<i>3 Oct</i></blockquote>',
    );
    const markup = h.tg.messagesTo(alice.id).at(-1)!.payload.reply_markup as { inline_keyboard: { text: string }[][] };
    expect(markup.inline_keyboard.flat().map((b) => b.text)).toEqual(['Check another case', 'Main menu']);
  });

  it('offers Add detail, Withdraw, Check another case and Main menu on an open case', async () => {
    const result = await submitCase(h, alice, { ...SPECS.IDEA, anonymous: false });
    await h.send(privateText(alice, `/status ${result.key}`));
    const markup = h.tg.messagesTo(alice.id).at(-1)!.payload.reply_markup as { inline_keyboard: { text: string }[][] };
    expect(markup.inline_keyboard.flat().map((b) => b.text)).toEqual([
      'Add detail',
      'Withdraw case',
      'Check another case',
      'Main menu',
    ]);
    // "Check another case" shows My cases, with the key entry as the last row.
    await tap(h, alice, 'm:check');
    expect(h.tg.lastTextTo(alice.id)).toContain('Your named cases (1)');
    await tap(h, alice, 'm:key');
    expect(h.tg.lastTextTo(alice.id)).toContain('Send your private access key');
    await h.send(privateText(alice, result.key));
    expect(h.tg.lastTextTo(alice.id)).toContain(`Case ${result.reference}`);
    await tap(h, alice, 'm:menu');
    expect(h.tg.lastTextTo(alice.id)).toBe('What would you like to do? Use the menu below.');
    expect(h.tg.withButtons(alice.id)).toEqual([]);
  });

  it('asks for the key after "Check a case", rejects an unknown key and keeps waiting for one', async () => {
    const result = await submitCase(h, alice, { ...SPECS.IDEA, anonymous: false });
    await h.send(privateText(alice, '🔍 Check a case'));
    expect(h.tg.lastTextTo(alice.id)).toContain('Send your private access key');
    await h.send(privateText(alice, 'AAAA-BBBB-CCCC-DDDD'));
    expect(h.tg.lastTextTo(alice.id)).toBe('No case matches this key. Check it and send it again.');
    // A second try works without pressing anything first.
    await h.send(privateText(alice, 'not even a key'));
    expect(h.tg.lastTextTo(alice.id)).toBe('No case matches this key. Check it and send it again.');
    await h.send(privateText(alice, result.key));
    expect(h.tg.lastTextTo(alice.id)).toContain(`Case ${result.reference}`);
  });

  it('adds detail to a named case and posts it to the reviewers at once', async () => {
    const result = await submitCase(h, alice, { ...SPECS.IDEA, anonymous: false });
    await h.send(privateText(alice, `/status ${result.key}`));
    await tap(h, alice, 'm:detail');
    await h.send(privateText(alice, 'It is worst in the evening.'));
    // The confirmation, then the updated status view.
    expect(h.tg.textsTo(alice.id).at(-2)).toBe('Your detail was added to the case.');
    expect(h.tg.lastTextTo(alice.id)).toContain('3 Oct: You added: It is worst in the evening.');
    expect(h.tg.messageWithButton(alice.id, 'm:detail')).toBeDefined();
    const notice = h.tg.lastTextTo(CHATS.team);
    expect(notice).toBe(`Added detail on ${result.reference} (3 Oct 2026, 14:34):\n\nIt is worst in the evening.`);
    const events = await h.store.listEvents(result.caseId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'SUBMITTER_ADDITION', deliveryPending: false, actorReviewerId: null });
    expect(events[0]!.occurredAt).not.toBeNull();
  });

  it('adds detail to an anonymous case with date only and delivers it at once', async () => {
    const result = await submitCase(h, alice, { ...SPECS.PERSON, anonymous: true });

    await h.send(privateText(alice, `/status ${result.key}`));
    await tap(h, alice, 'm:detail');
    await h.send(privateText(alice, 'It happened twice.'));
    expect(h.tg.textsTo(alice.id).at(-2)).toBe('Your detail was added to the case.');

    const [event] = await h.store.listEvents(result.caseId);
    expect(event).toMatchObject({ kind: 'SUBMITTER_ADDITION', occurredOn: '2026-10-03', occurredAt: null, deliveryPending: false });
    expect(event!.seq).toBe(1);
    for (const r of SENSITIVE) {
      expect(h.tg.lastTextTo(r.id)).toBe(`Added detail on ${result.reference} (anonymous, 3 Oct 2026):\n\nIt happened twice.`);
    }
    expect(teamMessages(h)).toEqual([]);
    expect((await h.app.delivery.runBatch()).additions).toBe(0);
  });

  it('withdraws a named case at once and updates the card', async () => {
    const result = await submitCase(h, alice, { ...SPECS.IDEA, anonymous: false });
    await h.send(privateText(alice, `/status ${result.key}`));
    await tap(h, alice, 'm:withdraw');
    expect(h.tg.lastTextTo(alice.id)).toContain('Withdraw this case?');
    const question = await tap(h, alice, 'm:withdraw:yes');
    expect(plainText(h.tg.shown.get(`${alice.id}:${question}`)!.text)).toBe('The case was withdrawn.');
    // The updated status view follows, with only the closed-case buttons.
    expect(h.tg.lastTextTo(alice.id)).toContain('Status: ↩️ Withdrawn');
    expect(h.tg.withButtons(alice.id).flatMap((m) => m.buttons)).toEqual(['m:check', 'm:menu']);

    const record = (await h.store.findCaseById(result.caseId))!;
    expect(record.status).toBe('WITHDRAWN');
    expect(record.closedOn).toBe('2026-10-03');
    const edit = h.tg.calls.filter((c) => c.method === 'editMessageText' && c.payload.chat_id === CHATS.team).at(-1)!;
    expect(plainText(String(edit.payload.text))).toContain('Status: ↩️ Withdrawn');
    expect(h.tg.lastTextTo(CHATS.team)).toBe(`${result.reference} was withdrawn by the submitter.`);
  });

  it('withdraws an anonymous case at once and tells only its reviewers', async () => {
    const result = await submitCase(h, alice, { ...SPECS.COMPLIANCE, anonymous: true });

    await h.send(privateText(alice, `/status ${result.key}`));
    await tap(h, alice, 'm:withdraw');
    await tap(h, alice, 'm:withdraw:yes');
    expect(h.tg.textsTo(alice.id).join('\n')).not.toContain('Withdraw this case?\n');

    const record = (await h.store.findCaseById(result.caseId))!;
    expect(record).toMatchObject({ status: 'WITHDRAWN', closedOn: '2026-10-03' });
    expect(h.tg.lastTextTo(PEOPLE.chair.id)).toBe(`${result.reference} was withdrawn by the submitter.`);
    const cardEdit = h.tg.calls.filter((c) => c.method === 'editMessageText' && c.payload.chat_id === PEOPLE.chair.id).at(-1)!;
    expect(plainText(String(cardEdit.payload.text))).toContain('Status: ↩️ Withdrawn');
    for (const r of [PEOPLE.secGen, PEOPLE.deputy]) expect(h.tg.messagesTo(r.id)).toEqual([]);
    expect(teamMessages(h)).toEqual([]);
    const [event] = (await h.store.listEvents(result.caseId)).filter((e) => e.kind === 'WITHDRAWN');
    expect(event).toMatchObject({ occurredAt: null, actorReviewerId: null, deliveryPending: false });

    await h.send(privateText(alice, `/status ${result.key}`));
    expect(h.tg.lastTextTo(alice.id)).toContain('Status: ↩️ Withdrawn');
    expect(h.tg.lastTextTo(alice.id)).toContain('3 Oct: You withdrew the case');
  });

  it('refuses an anonymous withdrawal once a reviewer closed the case', async () => {
    const result = await submitCase(h, alice, { ...SPECS.PERSON, anonymous: true });
    await h.send(privateText(alice, `/status ${result.key}`));
    await tap(h, alice, 'm:withdraw');
    await h.app.cases.reviewerSetStatus(result.caseId, 'DECLINED', { id: PEOPLE.deputy.id, name: 'Dilnoza' }, 'Handled.');
    const question = await tap(h, alice, 'm:withdraw:yes');
    expect(plainText(h.tg.shown.get(`${alice.id}:${question}`)!.text)).toBe(
      'This case is closed, so it can no longer be changed.',
    );
    expect(h.tg.lastTextTo(alice.id)).toContain('Status: ❌ Declined');
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('DECLINED');
    expect((await h.store.listEvents(result.caseId)).some((e) => e.kind === 'WITHDRAWN')).toBe(false);
  });

  it('refuses add detail and withdraw on a closed case', async () => {
    const result = await submitCase(h, alice, { ...SPECS.IDEA, anonymous: false });
    await h.app.cases.reviewerSetStatus(result.caseId, 'DECLINED', { id: 777, name: 'Rita' }, 'Not feasible');
    await h.send(privateText(alice, `/status ${result.key}`));
    expect(h.tg.messageWithButton(alice.id, 'm:withdraw')).toBeUndefined();
    expect(h.tg.messageWithButton(alice.id, 'm:detail')).toBeUndefined();

    // Closed while the member was writing the detail.
    const open = await submitCase(h, alice, { ...SPECS.IDEA, anonymous: false, body: 'Second case.' });
    await h.send(privateText(alice, `/status ${open.key}`));
    await tap(h, alice, 'm:detail');
    await h.app.cases.reviewerSetStatus(open.caseId, 'DECLINED', { id: 777, name: 'Rita' }, 'Not feasible');
    await h.send(privateText(alice, 'Late detail.'));
    expect(h.tg.textsTo(alice.id).at(-2)).toBe('This case is closed, so it can no longer be changed.');
    expect((await h.store.listEvents(open.caseId)).some((e) => e.kind === 'SUBMITTER_ADDITION')).toBe(false);
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('DECLINED');
  });
});
