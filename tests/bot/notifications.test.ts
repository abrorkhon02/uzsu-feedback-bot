import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CHATS,
  PEOPLE,
  SENSITIVE,
  TEAM_TOPIC,
  cardsTo,
  createHarness,
  elapse,
  press,
  setConfidentialMembers,
  submitCase,
  tap,
  teamMessages,
  testPrisma,
  usingPrisma,
  type Harness,
} from '../helpers/harness';
import { botMembership, groupText, plainText, privateText, user } from '../helpers/telegram';

// Notification rule: every message to the reviewers is silent except the
// card that delivers a new case (team card, confidential group card, DM
// card). /shutup still silences those. Messages to members notify.

const alice = user(5550001, 'Alice', 'alice_member');
const { manager, manager2, secGen } = PEOPLE;

let h: Harness;
beforeEach(async () => {
  h = await createHarness({ confidentialGroup: true });
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

const idea = (body: string) => ({ type: 'IDEA' as const, department: 'IT', body, solution: 'Fix it.', anonymous: false });
const person = (body: string) => ({ type: 'PERSON' as const, route: 'sensitive' as const, anonymous: false, body });
const inTopic = (who: typeof manager, text: string) => h.send(groupText(who, CHATS.team, text, { threadId: TEAM_TOPIC }));
const lastTeam = () => teamMessages(h).at(-1)!.payload.disable_notification;

describe('a new case card', () => {
  it('notifies in the team chat, and is silent while the team chat is quiet', async () => {
    await submitCase(h, alice, idea('Loud card.'));
    expect(cardsTo(h, CHATS.team).at(-1)!.payload.disable_notification).toBe(false);
    await inTopic(manager, '/shutup');
    await submitCase(h, alice, idea('Quiet card.'));
    expect(cardsTo(h, CHATS.team).at(-1)!.payload.disable_notification).toBe(true);
  });

  it('notifies in the confidential group', async () => {
    await submitCase(h, alice, person('A confidential case.'));
    expect(cardsTo(h, CHATS.confidential)).toHaveLength(1);
    expect(cardsTo(h, CHATS.confidential)[0]!.payload.disable_notification).toBe(false);
  });

  it('notifies in each reviewer private chat when the group is unavailable, and warns silently', async () => {
    setConfidentialMembers(h.tg, h.routing.sensitiveReviewers, 1);
    await submitCase(h, alice, person('Goes by private message.'));
    for (const r of SENSITIVE) {
      expect(cardsTo(h, r.id)).toHaveLength(1);
      expect(cardsTo(h, r.id)[0]!.payload.disable_notification).toBe(false);
      const warning = h.tg.messagesTo(r.id).find((m) => !cardsTo(h, r.id).includes(m))!;
      expect(warning.payload.disable_notification).toBe(true);
    }
  });
});

describe('everything else sent to reviewers is silent', () => {
  it('silences added-detail and withdrawn notices on the team card', async () => {
    const result = await submitCase(h, alice, idea('Notice me quietly.'));
    await h.send(privateText(alice, `/status ${result.key}`));
    await tap(h, alice, 'm:detail');
    await h.send(privateText(alice, 'More detail.'));
    expect(String(teamMessages(h).at(-1)!.payload.text)).toContain('More detail.');
    expect(lastTeam()).toBe(true);

    const before = teamMessages(h).length;
    await h.send(privateText(alice, `/status ${result.key}`));
    await tap(h, alice, 'm:withdraw');
    await tap(h, alice, 'm:withdraw:yes');
    expect(teamMessages(h).length).toBeGreaterThan(before);
    for (const m of teamMessages(h).slice(before)) expect(m.payload.disable_notification).toBe(true);
  });

  it('silences notices on a reviewer private card', async () => {
    const result = await submitCase(h, alice, person('Private notices.'));
    expect(cardsTo(h, CHATS.confidential)).toHaveLength(1);
    await h.send(privateText(alice, `/status ${result.key}`));
    await tap(h, alice, 'm:detail');
    await h.send(privateText(alice, 'Extra for the group.'));
    expect(h.tg.messagesTo(CHATS.confidential).at(-1)!.payload.disable_notification).toBe(true);
  });

  it('silences the board post, the board pointer, /case re-posts, /help and the welcome', async () => {
    const result = await submitCase(h, alice, idea('Board and friends.'));
    const before = h.tg.allCalls.length;
    await inTopic(manager, '/whatsup');
    await inTopic(manager, `/case ${result.reference}`);
    await inTopic(manager, '/help');
    const sent = h.tg.allCalls.slice(before).filter((c) => c.method === 'sendMessage' && !c.failed);
    expect(sent.length).toBeGreaterThanOrEqual(3);
    for (const call of sent) expect(call.payload.disable_notification, String(call.payload.text)).toBe(true);

    const repost = cardsTo(h, CHATS.team).at(-1)!;
    expect(String(repost.payload.text)).toContain(result.reference);
    expect(repost.payload.disable_notification).toBe(true);

    await h.send(botMembership({ id: CHATS.team, type: 'supergroup' }, 'administrator', manager));
    expect(lastTeam()).toBe(true);
  });

  it('silences the first board of a fresh chat', async () => {
    const before = h.tg.allCalls.length;
    await submitCase(h, alice, idea('First board.'));
    const boards = h.tg.allCalls.slice(before).filter((c) => c.method === 'sendMessage' && String(c.payload.text).includes('Open cases'));
    expect(boards.length).toBeGreaterThan(0);
    for (const b of boards) expect(b.payload.disable_notification).toBe(true);
  });

  it('silences a /case answer in a reviewer private chat', async () => {
    await h.send(privateText(manager, '/case UZ-ZZZZ'));
    expect(h.tg.messagesTo(manager.id).at(-1)!.payload.disable_notification).toBe(true);
  });
});

describe('messages to members', () => {
  it('notify, also for a reviewer who submitted the case', async () => {
    const result = await submitCase(h, manager, idea('A manager as member.'));
    await press(h, manager2, 'seen', result.caseId);
    await elapse(h);
    const update = h.tg.messagesTo(manager.id).at(-1)!;
    expect(plainText(String(update.payload.text))).toContain(`Update on your case ${result.reference}`);
    expect(update.payload.disable_notification).toBeUndefined();

    await submitCase(h, secGen, person('A sensitive reviewer as member.'));
    const mine = h.tg.messagesTo(secGen.id).filter((m) => String(m.payload.text).includes('was sent'));
    expect(mine.length).toBeGreaterThan(0);
    for (const m of mine) expect(m.payload.disable_notification).toBeUndefined();
  });
});

describe('/wakeup', () => {
  it('posts held cards with notifications and held notices silently', async () => {
    const early = await submitCase(h, alice, idea('Before the nap.'));
    await inTopic(manager, '/takeanap');
    const held = await submitCase(h, alice, idea('Held while napping.'));
    await h.send(privateText(alice, `/status ${early.key}`));
    await tap(h, alice, 'm:detail');
    await h.send(privateText(alice, 'Held detail.'));
    const before = teamMessages(h).length;

    await inTopic(manager2, '/wakeup');
    const posted = teamMessages(h).slice(before);
    const card = posted.find((m) => String(m.payload.text).includes(held.reference))!;
    const notice = posted.find((m) => String(m.payload.text).includes('Held detail.'))!;
    expect(cardsTo(h, CHATS.team)).toContain(card);
    expect(card.payload.disable_notification).toBe(false);
    expect(notice.payload.disable_notification).toBe(true);
  });
});
