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
