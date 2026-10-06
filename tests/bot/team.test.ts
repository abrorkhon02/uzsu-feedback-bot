import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { teamCommandAliases, teamCommands } from '../../src/copy';
import { PrismaCaseStore } from '../../src/store/prismaStore';
import {
  CHATS,
  PEOPLE,
  SENSITIVE,
  TEAM_TOPIC,
  act,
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
import { botMembership, groupText, plainText, privateText, scopeKey, user } from '../helpers/telegram';

const alice = user(5550001, 'Alice', 'alice_member');
const anon = user(5550002, 'Hidden', 'hidden_member');
const { manager, manager2, secGen, outsider } = PEOPLE;
const MENU = ['takeanap', 'wakeup', 'shutup', 'speak', 'whatsup', 'vibecheck', 'help'];

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

const idea = (body: string) => ({ type: 'IDEA' as const, department: 'IT', body, solution: 'Fix it.', anonymous: false });

/** A message in the team topic, or with `threadId` elsewhere in the team chat (null: outside any topic). */
function command(who = manager, text: string, threadId: number | null = TEAM_TOPIC) {
  return h.send(groupText(who, CHATS.team, text, threadId === null ? {} : { threadId }));
}

/** Everything the bot sent to the team chat, as the reader sees it. */
function teamTexts(): string[] {
  return h.tg.textsTo(CHATS.team);
}

describe('round 9: /takeanap and /wakeup', () => {
  it('holds new team cards and notices, and posts them in order on /wakeup', async () => {
    const early = await submitCase(h, alice, idea('Before the nap.'));
    const teamBefore = teamMessages(h).length;
    await command(manager, '/takeanap');
    // The command is removed from the topic and confirmed privately.
    expect(h.tg.callsOf('deleteMessage').at(-1)!.payload.chat_id).toBe(CHATS.team);
    expect(h.tg.lastTextTo(manager.id)).toBe('Taking a nap. New cases wait until /wakeup. Private-chat cases are not affected.');
    expect(teamMessages(h)).toHaveLength(teamBefore);

    const first = await submitCase(h, alice, idea('First while napping.'));
    const second = await submitCase(h, anon, { ...idea('Second while napping.'), anonymous: true });
    const third = await submitCase(h, alice, idea('Third while napping.'));
    // Members are unaffected: each got a key.
    for (const r of [first, second, third]) expect(r.key).toMatch(/^[0-9A-Z]{4}-/);
    // A detail on the card posted before the nap is held too.
    await h.send(privateText(alice, `/status ${early.key}`));
    await tap(h, alice, 'm:detail');
    await h.send(privateText(alice, 'Detail while napping.'));
    expect(teamMessages(h)).toHaveLength(teamBefore);
    expect(await h.app.runBatch()).toMatchObject({ copies: 0, notices: 0 });
    expect(teamMessages(h)).toHaveLength(teamBefore);

    await command(manager2, '/wakeup');
    // In the order they were held: the three cards, then the detail.
    const posted = teamTexts().slice(teamBefore);
    expect(posted.map((t) => /UZ-[0-9A-Z]{4}/.exec(t)?.[0])).toEqual([
      first.reference,
      second.reference,
      third.reference,
      early.reference,
    ]);
    expect(posted[0]).toContain('First while napping.');
    expect(posted[3]).toContain('Detail while napping.');
    expect(h.tg.lastTextTo(manager2.id)).toBe('Awake. 3 held cases and 1 held update posted.');
    expect(await h.app.runBatch()).toMatchObject({ copies: 0, notices: 0 });
    expect(teamMessages(h)).toHaveLength(teamBefore + 4);
  });

  it('leaves a card that fails on /wakeup to the next batch', async () => {
    await command(manager, '/takeanap');
    const held = await submitCase(h, alice, idea('Held.'));
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', CHATS.team);
    await command(manager, '/wakeup');
    expect(cardsTo(h, CHATS.team)).toEqual([]);
    expect(await h.app.runBatch()).toMatchObject({ copies: 1 });
    expect(plainText(String(cardsTo(h, CHATS.team)[0]!.payload.text))).toContain(held.reference);
  });

  it('never holds confidential cases in private chats', async () => {
    await command(manager, '/takeanap');
    const result = await submitCase(h, alice, { type: 'PERSON', route: 'sensitive', anonymous: false, body: 'Private.' });
    for (const r of SENSITIVE) expect(cardsTo(h, r.id)).toHaveLength(1);
    await act(h, secGen, 'note', result.caseId, 'Note while the team naps.');
    expect(h.tg.lastTextTo(PEOPLE.deputy.id)).toContain('Note while the team naps.');
    expect(teamMessages(h)).toEqual([]);
  });

  it('answers a repeated command plainly, and works through every alias', async () => {
    await command(manager, '/takeanap');
    await command(manager, '/pause');
    expect(h.tg.lastTextTo(manager.id)).toBe('Already napping. Send /wakeup to post what is waiting.');
    await command(manager, '/gmvietnam');
    expect(h.tg.lastTextTo(manager.id)).toBe('Awake. Nothing was waiting.');
    await command(manager, '/resume');
    expect(h.tg.lastTextTo(manager.id)).toBe('Already awake. Nothing is waiting.');
    for (const [alias, name] of Object.entries(teamCommandAliases)) {
      const before = h.tg.messagesTo(manager.id).length;
      await command(manager, `/${alias}`);
      expect(h.tg.messagesTo(manager.id).length, `/${alias} answers like /${name}`).toBe(before + 1);
    }
    expect(teamMessages(h)).toEqual([]);
  });
});

describe('round 9: /shutup and /speak', () => {
  it('sends every team chat message without a notification while silent', async () => {
    const loud = await submitCase(h, alice, idea('Loud card.'));
    expect(cardsTo(h, CHATS.team)[0]!.payload.disable_notification).toBeUndefined();

    await command(manager, '/shutup');
    expect(h.tg.lastTextTo(manager.id)).toBe('Silent mode on: no notification sounds in the team chat.');
    await submitCase(h, alice, idea('Quiet card.'));
    expect(cardsTo(h, CHATS.team).at(-1)!.payload.disable_notification).toBe(true);
    await h.send(privateText(alice, `/status ${loud.key}`));
    await tap(h, alice, 'm:detail');
    await h.send(privateText(alice, 'Quiet detail.'));
    expect(teamMessages(h).at(-1)!.payload.disable_notification).toBe(true);

    await command(manager, '/speak');
    await submitCase(h, alice, idea('Loud again.'));
    expect(cardsTo(h, CHATS.team).at(-1)!.payload.disable_notification).toBeUndefined();
    // Edits never notify, and prompts and hints are always silent.
    await act(h, manager, 'note', loud.caseId, 'Silent prompt.');
    expect(h.tg.callsOf('editMessageText').every((c) => c.payload.disable_notification === undefined)).toBe(true);
    expect(h.tg.messagesTo(manager.id).every((c) => c.payload.disable_notification === true)).toBe(true);
  });
});

describe('round 9: who may use the commands', () => {
  it('ignores everyone but managers in the topic, without a word', async () => {
    for (const [who, threadId] of [
      [outsider, TEAM_TOPIC],
      [secGen, TEAM_TOPIC],
      [manager, null],
      [manager, TEAM_TOPIC + 1],
    ] as const) {
      for (const name of [...MENU, 'pause']) {
        const before = h.tg.calls.length;
        await command(who, `/${name}`, threadId);
        expect(h.tg.calls.slice(before).map((c) => [c.method, c.payload.chat_id]), `/${name} by ${who.first_name} in ${threadId}`).toEqual([]);
      }
    }
    expect(await h.app.settings.isPaused()).toBe(false);
    // Plain chatter in the team chat gets no answer either.
    const before = h.tg.calls.length;
    await command(outsider, 'hello everyone');
    await command(manager, 'just chatting');
    expect(h.tg.calls.length).toBe(before);
  });

  it('answers in the manager\'s private chat, and leaves a 15-second note in the topic when that fails', async () => {
    for (const name of ['whatsup', 'vibecheck', 'help']) {
      h.tg.failNext('sendMessage', 403, "Forbidden: bot can't initiate conversation with a user", manager.id);
      const before = teamMessages(h).length;
      await command(manager, `/${name}`);
      const note = teamMessages(h).slice(before);
      expect(note).toHaveLength(1);
      expect(plainText(String(note[0]!.payload.text))).toBe(
        'The bot could not answer in your private chat. Open @feedback_test_bot and press Start, then send the command again.',
      );
      expect(note[0]!.payload).toMatchObject({ message_thread_id: TEAM_TOPIC, disable_notification: true });
      expect(h.tg.scheduled.at(-1)!.ms).toBe(15_000);
    }
    // The state commands still apply, but post nothing in the group.
    h.tg.failNext('sendMessage', 403, 'Forbidden: bot was blocked by the user', manager.id);
    const before = teamMessages(h).length;
    await command(manager, '/takeanap');
    expect(teamMessages(h)).toHaveLength(before);
    expect(await h.app.settings.isPaused()).toBe(true);
    expect(h.logs.join('')).not.toContain(String(manager.id));
  });
});

describe('round 9: /whatsup, /vibecheck and /help', () => {
  it('lists open team cases only, without identity, privately, for two minutes', async () => {
    const named = await submitCase(h, alice, idea('Named idea.'));
    const anonymous = await submitCase(h, anon, { ...idea('Anonymous idea.'), anonymous: true });
    const confidential = await submitCase(h, alice, { type: 'PERSON', route: 'sensitive', anonymous: false, body: 'X.' });
    const closed = await submitCase(h, alice, idea('Closed idea.'));
    await h.app.cases.reviewerSetStatus(closed.caseId, 'DECLINED', { id: manager.id, name: 'Rita' }, 'No.');
    await h.app.cases.reviewerSetStatus(named.caseId, 'SEEN', { id: manager.id, name: 'Rita' }, null);
    h.now.value = new Date('2026-10-05T09:00:00.000Z');
    const teamBefore = teamMessages(h).length;

    await command(manager, '/whatsup');
    expect(teamMessages(h)).toHaveLength(teamBefore);
    const list = h.tg.lastTextTo(manager.id);
    expect(list.split('\n')).toEqual([
      'Open cases (2)',
      expect.stringContaining(' | Idea | IT (website, apps, Verify) | '),
      expect.stringContaining(' | Idea | IT (website, apps, Verify) | '),
    ]);
    expect(list).toContain(`${named.reference} | Idea | IT (website, apps, Verify) | Seen | 2 days`);
    expect(list).toContain(`${anonymous.reference} | Idea | IT (website, apps, Verify) | Received | 2 days`);
    for (const absent of [confidential.reference, closed.reference, 'Alice', 'alice_member', 'Hidden', 'hidden_member']) {
      expect(list).not.toContain(absent);
    }
    expect(h.tg.scheduled.at(-1)!.ms).toBe(120_000);
    h.tg.runScheduled();
    expect(h.tg.callsOf('deleteMessage').at(-1)!.payload).toEqual({
      chat_id: manager.id,
      message_id: h.tg.messagesTo(manager.id).at(-1)!.messageId,
    });
  });

  it('caps the list at 30 lines with "and N more"', async () => {
    for (let i = 0; i < 32; i += 1) {
      const { record } = await h.app.cases.createCase(
        { type: 'IDEA', department: 'IT', region: null, sentiment: null, body: `Case ${i}.`, solution: 'Fix.', routeKey: 'team' },
        null,
      );
      await h.app.delivery.deliverCase(record);
    }
    await command(manager, '/cases');
    const lines = h.tg.lastTextTo(manager.id).split('\n');
    expect(lines[0]).toBe('Open cases (32)');
    expect(lines.filter((l) => /^UZ-/.test(l))).toHaveLength(30);
    expect(lines.at(-1)).toBe('and 2 more');
  });

  it('shows the settings and lists the commands', async () => {
    await submitCase(h, alice, idea('Open.'));
    await command(manager, '/vibecheck');
    expect(h.tg.lastTextTo(manager.id)).toBe(
      'Vibe check\nNapping (new cases held): no\nSilent mode (no sounds): no\nOpen cases: 1',
    );
    expect(h.tg.scheduled.at(-1)!.ms).toBe(30_000);
    await command(manager, '/takeanap');
    await command(manager, '/shutup');
    await command(manager, '/settings');
    expect(h.tg.lastTextTo(manager.id)).toContain('Napping (new cases held): yes\nSilent mode (no sounds): yes');

    await command(manager, '/help');
    const help = h.tg.lastTextTo(manager.id);
    for (const c of teamCommands) expect(help).toContain(`/${c.command}: ${c.description}`);
    expect(help).toContain('/case UZ-XXXX');
    expect(teamMessages(h).filter((m) => !String(m.payload.text).includes('UZ-'))).toEqual([]);
  });
});

describe('round 9: team cards never get a prompt in the group', () => {
  it('asks for every text action in the private chat and posts nothing in the team chat', async () => {
    const result = await submitCase(h, alice, idea('Prompts go private.'));
    const teamSends = () => h.tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === CHATS.team);
    const before = teamSends().length;
    await act(h, manager, 'note', result.caseId, 'A note.');
    await act(h, manager, 'reply', result.caseId, 'A reply.');
    await act(h, manager2, 'decl', result.caseId, 'A reason.');
    const second = await submitCase(h, alice, idea('Second.'));
    const beforeSecond = teamSends().length;
    await act(h, manager, 'impl', second.caseId, 'A result.');
    expect(teamSends()).toHaveLength(beforeSecond);
    expect(beforeSecond).toBe(before + 1); // Only the second card itself.
    const card = plainText(String(h.tg.callsOf('editMessageText').filter((c) => c.payload.chat_id === CHATS.team).at(-2)!.payload.text));
    expect(card).toContain('3 Oct, Rita: A note.');
    expect((await h.store.findCaseById(second.caseId))!.status).toBe('IMPLEMENTED');
  });

  it('keeps Seen and In progress as a toast and a card edit', async () => {
    const result = await submitCase(h, alice, idea('Status.'));
    const before = h.tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id !== alice.id).length;
    await press(h, manager, 'seen', result.caseId);
    await press(h, manager, 'prog', result.caseId);
    expect(h.tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id !== alice.id)).toHaveLength(before);
  });
});

describe('round 9: unknown groups and channels', () => {
  it('leaves at once without posting, and logs only the event', async () => {
    await h.send(botMembership({ id: CHATS.other, type: 'supergroup' }, 'member', outsider));
    await h.send(botMembership({ id: -1009999999999, type: 'channel' }, 'administrator', outsider));
    await h.send(botMembership({ id: -4242, type: 'group' }, 'member', outsider));
    expect(h.tg.callsOf('leaveChat').map((c) => c.payload.chat_id)).toEqual([CHATS.other, -1009999999999, -4242]);
    expect(h.tg.calls.filter((c) => c.method !== 'leaveChat')).toEqual([]);
    const logs = h.logs.join('');
    expect(logs).toContain('left unknown chat');
    for (const id of [CHATS.other, -1009999999999, -4242, outsider.id]) expect(logs).not.toContain(String(id));
  });

  it('stays in the team chat, and ignores being removed elsewhere', async () => {
    await h.send(botMembership({ id: CHATS.team, type: 'supergroup' }, 'administrator', manager));
    await h.send(botMembership({ id: CHATS.other, type: 'supergroup' }, 'left', outsider));
    await h.send(botMembership({ id: CHATS.other, type: 'supergroup' }, 'kicked', outsider));
    expect(h.tg.calls).toEqual([]);
  });
});

describe('round 9: settings survive a restart', () => {
  it('reads the pause and silent settings back from the database', async () => {
    await command(manager, '/takeanap');
    await command(manager, '/shutup');
    // A new process: a new app and, for PostgreSQL, a new store instance on the same database.
    const restarted = await createHarness({ store: usingPrisma() ? new PrismaCaseStore(testPrisma()) : h.store });
    h = restarted;
    expect(await h.app.settings.isPaused()).toBe(true);
    expect(await h.app.settings.isQuiet()).toBe(true);
    await submitCase(h, alice, idea('After the restart.'));
    expect(teamMessages(h)).toEqual([]);
    await command(manager, '/vibecheck');
    expect(h.tg.lastTextTo(manager.id)).toContain('Napping (new cases held): yes\nSilent mode (no sounds): yes');
    await command(manager, '/wakeup');
    expect(cardsTo(h, CHATS.team)[0]!.payload.disable_notification).toBe(true);
  });
});

describe('round 9: command menus', () => {
  it('shows the manager commands to the team chat admins and the member commands in private chats', async () => {
    await h.app.syncProfile();
    const scopes = h.tg.callsOf('setMyCommands').map((c) => scopeKey(c.payload.scope));
    expect(scopes).toEqual(['all_private_chats', `chat_administrators:${CHATS.team}`]);
    const managerMenu = h.tg.profile.commands[`chat_administrators:${CHATS.team}`]!;
    expect(managerMenu.map((c) => c.command)).toEqual(MENU);
    expect(managerMenu.find((c) => c.command === 'takeanap')!.description).toBe('pause posting new cases to the team topic');
    for (const alias of Object.keys(teamCommandAliases)) expect(managerMenu.map((c) => c.command)).not.toContain(alias);
    expect(h.tg.profile.commands.all_private_chats!.map((c) => c.command)).toEqual(['new', 'status', 'privacy', 'myid', 'cancel']);
  });
});

/** The text of the bot's last answer to a button press. */
function lastToast(): string {
  return String(h.tg.callsOf('answerCallbackQuery').at(-1)!.payload.text);
}

const BLOCKED = 'Forbidden: bot was blocked by the user';

describe('round 10: /wakeup handles team items only', () => {
  it('neither sends nor counts a pending confidential delivery', async () => {
    const { secGen: blocked } = PEOPLE;
    h.tg.failNext('sendMessage', 403, BLOCKED, blocked.id);
    const result = await submitCase(h, alice, { type: 'PERSON', route: 'sensitive', anonymous: false, body: 'Confidential.' });
    expect(cardsTo(h, blocked.id)).toEqual([]);
    expect((await h.store.listCards(result.caseId)).filter((c) => c.deliveryPending)).toHaveLength(1);

    await command(manager, '/takeanap');
    const before = h.tg.calls.length;
    await command(manager, '/wakeup');
    expect(h.tg.lastTextTo(manager.id)).toBe('Awake. Nothing was waiting.');
    // /wakeup sent nothing to the reviewer and left the copy to the batch.
    expect(h.tg.calls.slice(before).filter((c) => c.payload.chat_id === blocked.id)).toEqual([]);
    expect((await h.store.listCards(result.caseId)).filter((c) => c.deliveryPending)).toHaveLength(1);
    expect(await h.app.runBatch()).toMatchObject({ copies: 1 });
    expect(cardsTo(h, blocked.id)).toHaveLength(1);
  });
});

describe('round 10: team card edits wait while napping', () => {
  it('leaves the team card behind until /wakeup, and keeps editing private-chat cards', async () => {
    const result = await submitCase(h, alice, idea('Edit later.'));
    const confidential = await submitCase(h, alice, { type: 'PERSON', route: 'sensitive', anonymous: false, body: 'Edit now.' });
    await command(manager, '/takeanap');
    const teamEdits = () => h.tg.callsOf('editMessageText').filter((c) => c.payload.chat_id === CHATS.team);

    await press(h, manager, 'seen', result.caseId);
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('SEEN');
    expect(lastToast()).toBe('Saved. The card will update shortly.');
    expect(teamEdits()).toEqual([]);
    expect((await h.store.listCards(result.caseId))[0]!.refreshPending).toBe(true);
    // The batch does not edit it either while napping.
    expect(await h.app.runBatch()).toMatchObject({ refreshes: 0 });
    expect(teamEdits()).toEqual([]);

    // Private-chat cards are not affected.
    await press(h, secGen, 'seen', confidential.caseId);
    expect(lastToast()).toBe('Status set to Seen.');
    expect(h.tg.callsOf('editMessageText').filter((c) => c.payload.chat_id === secGen.id)).toHaveLength(1);

    await command(manager, '/wakeup');
    expect(teamEdits()).toHaveLength(1);
    expect(plainText(String(teamEdits()[0]!.payload.text))).toContain('Status: Seen');
    expect((await h.store.listCards(result.caseId))[0]!.refreshPending).toBe(false);
    expect(h.tg.lastTextTo(manager.id)).toBe('Awake. Nothing was waiting.');
  });
});

describe('round 10: /case never answers in the topic', () => {
  it('falls back to the start-bot note only when the private chat fails', async () => {
    h.tg.failNext('sendMessage', 403, BLOCKED, manager.id);
    await command(manager, '/case UZ-ZZZZ');
    expect(teamTexts()).toEqual([
      'The bot could not answer in your private chat. Open @feedback_test_bot and press Start, then send the command again.',
    ]);
    expect(h.tg.scheduled.at(-1)!.ms).toBe(15000);
    expect(teamTexts().join('\n')).not.toContain('No case with that reference');
  });
});

describe('round 10: flood control', () => {
  it('waits as Telegram asks and posts the card on the retry', async () => {
    h.tg.rateLimitNext('sendMessage', 2, 1, CHATS.team);
    const result = await submitCase(h, alice, idea('Rate limited.'));
    expect(h.sleeps).toContain(2000);
    const sends = h.tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === CHATS.team);
    expect(sends.map((c) => c.failed)).toEqual([true, false]);
    expect(plainText(String(cardsTo(h, CHATS.team)[0]!.payload.text))).toContain(result.reference);
  });

  it('passes the error on when the wait is too long or the retries run out', async () => {
    h.tg.rateLimitNext('sendMessage', 31, 1, CHATS.team);
    await submitCase(h, alice, idea('Too long a wait.'));
    expect(h.sleeps).not.toContain(31000);
    h.tg.rateLimitNext('sendMessage', 1, 4, CHATS.team);
    await submitCase(h, alice, idea('Too many refusals.'));
    expect(h.sleeps.filter((ms) => ms === 1000)).toHaveLength(3);
    expect(cardsTo(h, CHATS.team).filter((c) => !c.failed)).toEqual([]);
    expect(await h.app.runBatch()).toMatchObject({ copies: 2 });
  });

  it('stops /wakeup at the first failure, so a later case never overtakes an earlier one', async () => {
    await command(manager, '/takeanap');
    const first = await submitCase(h, alice, idea('First held.'));
    const second = await submitCase(h, alice, idea('Second held.'));
    const third = await submitCase(h, alice, idea('Third held.'));
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', CHATS.team, 'Second held.');
    await command(manager, '/wakeup');
    const posted = () =>
      cardsTo(h, CHATS.team)
        .filter((c) => !c.failed)
        .map((c) => /UZ-[0-9A-Z]{4}/.exec(plainText(String(c.payload.text)))?.[0]);
    expect(posted()).toEqual([first.reference]);
    expect(h.tg.lastTextTo(manager.id)).toBe('Awake. 1 held case posted.');
    expect(await h.app.runBatch()).toMatchObject({ copies: 2 });
    expect(posted()).toEqual([first.reference, second.reference, third.reference]);
  });
});

describe('round 10: a blocked reviewer', () => {
  it('gives up the card edit on 403 instead of retrying it every hour', async () => {
    const result = await submitCase(h, alice, { type: 'PERSON', route: 'sensitive', anonymous: false, body: 'Blocked edit.' });
    h.tg.failNext('editMessageText', 403, BLOCKED, PEOPLE.deputy.id);
    await press(h, secGen, 'seen', result.caseId);
    const deputyCopy = (await h.store.listCards(result.caseId)).find((c) => c.chatId === PEOPLE.deputy.id)!;
    expect(deputyCopy.refreshPending).toBe(false);
    expect(h.logs.join('')).toContain('card_edit_gave_up');
    const edits = h.tg.callsOf('editMessageText').length;
    expect(await h.app.runBatch()).toMatchObject({ refreshes: 0 });
    expect(h.tg.callsOf('editMessageText')).toHaveLength(edits);
  });
});

describe('round 10: old groups', () => {
  it('leaves on any update from a group that is not the team chat, and handles nothing from it', async () => {
    const result = await submitCase(h, alice, idea('Old group.'));
    const before = h.tg.calls.length;
    await h.send(groupText(manager, CHATS.other, '/takeanap', { threadId: TEAM_TOPIC }));
    await h.send(groupText(manager, CHATS.other, `/case ${result.reference}`));
    await h.send(groupText(outsider, CHATS.other, 'Just chatting.'));
    const calls = h.tg.calls.slice(before);
    expect(calls.map((c) => [c.method, c.payload.chat_id])).toEqual([
      ['leaveChat', CHATS.other],
      ['leaveChat', CHATS.other],
      ['leaveChat', CHATS.other],
    ]);
    expect(await h.app.settings.isPaused()).toBe(false);
    const logs = h.logs.join('');
    expect(logs).toContain('left unknown chat');
    for (const id of [CHATS.other, manager.id, outsider.id]) expect(logs).not.toContain(String(id));
  });
});

describe('round 10: held order survives a prune that overlaps a new hold', () => {
  it('keeps a case held while the prune looks up pending deliveries', async () => {
    await command(manager, '/takeanap');
    const first = await submitCase(h, alice, idea('Held before the batch.'));
    let second: Awaited<ReturnType<typeof submitCase>> | undefined;
    const store = h.store;
    const lookup = store.listCaseIdsWithPendingDelivery.bind(store);
    let calls = 0;
    store.listCaseIdsWithPendingDelivery = async () => {
      calls += 1;
      const ids = await lookup();
      // The batch's second lookup is the prune: a new case is held meanwhile.
      if (calls === 2) second = await submitCase(h, alice, idea('Held during the prune.'));
      return ids;
    };
    await h.app.runBatch();
    store.listCaseIdsWithPendingDelivery = lookup;
    expect(calls).toBe(2);
    const third = await submitCase(h, alice, idea('Held after the batch.'));

    await command(manager, '/wakeup');
    const posted = teamTexts().map((t) => /UZ-[0-9A-Z]{4}/.exec(t)?.[0]);
    expect(posted).toEqual([first.reference, second!.reference, third.reference]);
  });
});
