import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { groupAdminCommands, groupCommands, managerCommands, memberCommands, teamCommandAliases } from '../../src/copy';
import { PrismaCaseStore } from '../../src/store/prismaStore';
import {
  CHATS,
  PEOPLE,
  SENSITIVE,
  TEAM_TOPIC,
  act,
  boardCalls,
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
const MANAGER_MENU = ['whatsup', 'takeanap', 'wakeup', 'shutup', 'speak', 'vibecheck', 'case', 'help'];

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

/** A command in a private chat with the bot. */
function dm(who: typeof manager, text: string) {
  return h.send(privateText(who, text));
}

/** Everything the bot sent to the team chat, as the reader sees it (the board excluded). */
function teamTexts(): string[] {
  return h.tg.textsTo(CHATS.team);
}

describe('round 9: /takeanap and /wakeup', () => {
  it('holds new team cards and notices, and posts them in order on /wakeup', async () => {
    const early = await submitCase(h, alice, idea('Before the nap.'));
    const teamBefore = teamMessages(h).length;
    await dm(manager, '/takeanap');
    // Confirmed in the private chat; nothing in the topic.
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

    await dm(manager2, '/wakeup');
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
    await dm(manager, '/takeanap');
    const held = await submitCase(h, alice, idea('Held.'));
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', CHATS.team);
    await dm(manager, '/wakeup');
    expect(cardsTo(h, CHATS.team)).toEqual([]);
    expect(await h.app.runBatch()).toMatchObject({ copies: 1 });
    expect(plainText(String(cardsTo(h, CHATS.team)[0]!.payload.text))).toContain(held.reference);
  });

  it('never holds confidential cases in private chats', async () => {
    await dm(manager, '/takeanap');
    const result = await submitCase(h, alice, { type: 'PERSON', route: 'sensitive', anonymous: false, body: 'Private.' });
    for (const r of SENSITIVE) expect(cardsTo(h, r.id)).toHaveLength(1);
    await act(h, secGen, 'note', result.caseId, 'Note while the team naps.');
    expect(h.tg.lastTextTo(PEOPLE.deputy.id)).toContain('Note while the team naps.');
    expect(teamMessages(h)).toEqual([]);
  });

  it('answers a repeated command plainly, and works through every alias', async () => {
    await dm(manager, '/takeanap');
    await dm(manager, '/pause');
    expect(h.tg.lastTextTo(manager.id)).toBe('Already napping. Send /wakeup to post what is waiting.');
    await dm(manager, '/gmvietnam');
    expect(h.tg.lastTextTo(manager.id)).toBe('Awake. Nothing was waiting.');
    await dm(manager, '/resume');
    expect(h.tg.lastTextTo(manager.id)).toBe('Already awake. Nothing is waiting.');
    for (const [alias, name] of Object.entries(teamCommandAliases)) {
      const before = h.tg.messagesTo(manager.id).length;
      await dm(manager, `/${alias}`);
      expect(h.tg.messagesTo(manager.id).length, `/${alias} answers like /${name}`).toBe(before + 1);
    }
    expect(teamMessages(h)).toEqual([]);
  });
});

describe('round 9: /shutup and /speak', () => {
  it('sends every team chat message without a notification while silent', async () => {
    const loud = await submitCase(h, alice, idea('Loud card.'));
    expect(cardsTo(h, CHATS.team)[0]!.payload.disable_notification).toBeUndefined();

    // In the topic: the command is removed and a 15-second confirmation is posted, silently.
    await command(manager, '/shutup');
    expect(h.tg.callsOf('deleteMessage').at(-1)!.payload.chat_id).toBe(CHATS.team);
    expect(teamMessages(h).at(-1)!.payload).toMatchObject({
      text: 'Silent mode on: no notification sounds in the team chat.',
      message_thread_id: TEAM_TOPIC,
      disable_notification: true,
    });
    expect(h.tg.scheduled.at(-1)!.ms).toBe(15_000);
    await submitCase(h, alice, idea('Quiet card.'));
    expect(cardsTo(h, CHATS.team).at(-1)!.payload.disable_notification).toBe(true);
    await h.send(privateText(alice, `/status ${loud.key}`));
    await tap(h, alice, 'm:detail');
    await h.send(privateText(alice, 'Quiet detail.'));
    expect(teamMessages(h).at(-1)!.payload.disable_notification).toBe(true);

    // From the private chat it works the same, answered there.
    await dm(manager, '/speak');
    expect(h.tg.lastTextTo(manager.id)).toBe(
      'Speaking again: new cases and updates notify. Edits, prompts and hints stay silent.',
    );
    await submitCase(h, alice, idea('Loud again.'));
    expect(cardsTo(h, CHATS.team).at(-1)!.payload.disable_notification).toBeUndefined();
    // Edits never notify, and prompts and hints are always silent.
    await act(h, manager, 'note', loud.caseId, 'Silent prompt.');
    expect(h.tg.callsOf('editMessageText').every((c) => c.payload.disable_notification === undefined)).toBe(true);
    expect(h.tg.messagesTo(manager.id).every((c) => c.payload.disable_notification === true)).toBe(true);
  });
});

describe('round 11: who may use which command where', () => {
  it('ignores commands outside the topic, and /shutup or /speak from non-managers, without a word', async () => {
    for (const [who, threadId] of [
      [manager, null],
      [manager, TEAM_TOPIC + 1],
    ] as const) {
      for (const name of [...MANAGER_MENU, 'pause']) {
        const before = h.tg.allCalls.length;
        await command(who, `/${name}`, threadId);
        expect(h.tg.allCalls.slice(before), `/${name} in ${threadId}`).toEqual([]);
      }
    }
    for (const who of [outsider, secGen]) {
      for (const name of ['shutup', 'speak', 'shh', 'megaphone']) {
        const before = h.tg.allCalls.length;
        await command(who, `/${name}`);
        expect(h.tg.allCalls.slice(before), `/${name} by ${who.first_name}`).toEqual([]);
      }
    }
    expect(await h.app.settings.isQuiet()).toBe(false);
    // Plain chatter in the team chat gets no answer either.
    const before = h.tg.allCalls.length;
    await command(outsider, 'hello everyone');
    await command(manager, 'just chatting');
    expect(h.tg.allCalls.length).toBe(before);
  });

  it('removes private-chat commands from the topic, and points managers to the private chat', async () => {
    for (const name of ['takeanap', 'wakeup', 'vibecheck', 'case UZ-ZZZZ', 'pause', 'nap', 'gmvietnam', 'settings']) {
      const before = h.tg.calls.length;
      await command(manager, `/${name}`);
      expect(h.tg.calls.slice(before).map((c) => [c.method, c.payload.chat_id]), `/${name}`).toEqual([
        ['deleteMessage', CHATS.team],
        ['sendMessage', manager.id],
      ]);
      expect(h.tg.lastTextTo(manager.id)).toBe('Use this in your private chat with the bot.');
      // Anyone else: the command is removed, nothing is said.
      const otherBefore = h.tg.calls.length;
      await command(outsider, `/${name}`);
      expect(h.tg.calls.slice(otherBefore).map((c) => c.method), `/${name} by a member`).toEqual(['deleteMessage']);
    }
    expect(await h.app.settings.isPaused()).toBe(false);
    expect(teamMessages(h)).toEqual([]);
  });

  it('gives a non-manager the usual member answer for manager commands in a private chat', async () => {
    for (const name of ['takeanap', 'wakeup', 'shutup', 'speak', 'whatsup', 'vibecheck', 'help', 'pause']) {
      await dm(outsider, `/${name}`);
      expect(h.tg.lastTextTo(outsider.id), `/${name}`).toBe(
        'Use the menu below to send a new case or check one. You can also paste your access key here.',
      );
    }
    expect(await h.app.settings.isPaused()).toBe(false);
    expect(await h.app.settings.isQuiet()).toBe(false);
  });

  it('shows the commands usable in the topic with /help there, for 30 seconds', async () => {
    await command(outsider, '/help');
    expect(h.tg.callsOf('deleteMessage').at(-1)!.payload.chat_id).toBe(CHATS.team);
    const help = teamTexts().at(-1)!;
    expect(help.split('\n')).toEqual([
      'Commands here',
      '/whatsup: refresh the pinned open-cases board',
      '/shutup: silent mode (managers)',
      '/speak: notifications back on (managers)',
      '/help: this list',
      '',
      'Managers use the other commands in their private chat with the bot.',
    ]);
    expect(h.tg.scheduled.at(-1)!.ms).toBe(30_000);
  });
});

describe('round 9: /whatsup, /vibecheck and /help in a manager\'s private chat', () => {
  it('lists open team cases only, without identity, privately, for two minutes', async () => {
    const named = await submitCase(h, alice, idea('Named idea.'));
    const anonymous = await submitCase(h, anon, { ...idea('Anonymous idea.'), anonymous: true });
    const confidential = await submitCase(h, alice, { type: 'PERSON', route: 'sensitive', anonymous: false, body: 'X.' });
    const closed = await submitCase(h, alice, idea('Closed idea.'));
    await h.app.cases.reviewerSetStatus(closed.caseId, 'DECLINED', { id: manager.id, name: 'Rita' }, 'No.');
    await h.app.cases.reviewerSetStatus(named.caseId, 'SEEN', { id: manager.id, name: 'Rita' }, null);
    h.now.value = new Date('2026-10-05T09:00:00.000Z');
    const teamBefore = teamMessages(h).length;

    await dm(manager, '/whatsup');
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
    await dm(manager, '/cases');
    const lines = h.tg.lastTextTo(manager.id).split('\n');
    expect(lines[0]).toBe('Open cases (32)');
    expect(lines.filter((l) => /^UZ-/.test(l))).toHaveLength(30);
    expect(lines.at(-1)).toBe('and 2 more');
  });

  it('shows the settings and lists the commands', async () => {
    await submitCase(h, alice, idea('Open.'));
    await dm(manager, '/vibecheck');
    expect(h.tg.lastTextTo(manager.id)).toBe(
      'Vibe check\nNapping (new cases held): no\nSilent mode (no sounds): no\nOpen cases: 1',
    );
    expect(h.tg.scheduled.at(-1)!.ms).toBe(30_000);
    await dm(manager, '/takeanap');
    await dm(manager, '/shutup');
    await dm(manager, '/settings');
    expect(h.tg.lastTextTo(manager.id)).toContain('Napping (new cases held): yes\nSilent mode (no sounds): yes');

    await dm(manager, '/help');
    const help = h.tg.lastTextTo(manager.id);
    for (const c of managerCommands) expect(help).toContain(`/${c.command}: ${c.description}`);
    expect(help).toContain('/case: post a case card again: /case UZ-XXXX');
    expect(teamMessages(h).filter((m) => !String(m.payload.text).includes('UZ-'))).toEqual([]);
  });
});

describe('round 9: team text actions are asked for in the topic and leave nothing behind', () => {
  it('asks for every text action under the card, and removes each prompt and answer', async () => {
    const result = await submitCase(h, alice, idea('Prompts stay in the topic.'));
    const teamSends = () => h.tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === CHATS.team);
    const before = teamSends().length;
    await act(h, manager, 'note', result.caseId, 'A note.');
    await act(h, manager, 'reply', result.caseId, 'A reply.');
    await act(h, manager2, 'decl', result.caseId, 'A reason.');
    const second = await submitCase(h, alice, idea('Second.'));
    const beforeSecond = teamSends().length;
    await act(h, manager, 'impl', second.caseId, 'A result.');
    // Three prompts for the first case, the second card, one prompt for the second case.
    expect(beforeSecond).toBe(before + 3 + 1);
    expect(teamSends()).toHaveLength(beforeSecond + 1);
    // Every prompt is deleted again, with every answer; nothing but the cards and the board stays.
    const board = (await h.app.settings.board())!;
    const lingering = [...h.tg.shown.values()].filter((m) => m.chatId === CHATS.team && !m.deleted);
    expect(lingering.map((m) => m.messageId).sort()).toEqual(
      [
        board.messageId,
        ...(await Promise.all([result, second].map((r) => h.store.listCards(r.caseId)))).map((copies) => copies[0]!.messageId),
      ].sort(),
    );
    expect(h.tg.callsOf('deleteMessage')).toHaveLength(2 * 4);
    const card = plainText(String(h.tg.callsOf('editMessageText').filter((c) => c.payload.chat_id === CHATS.team).at(-2)!.payload.text));
    expect(card).toContain('3 Oct, Rita: A reply.');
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
    await dm(manager, '/takeanap');
    await command(manager, '/shutup');
    // A new process: a new app and, for PostgreSQL, a new store instance on the same database.
    const restarted = await createHarness({ store: usingPrisma() ? new PrismaCaseStore(testPrisma()) : h.store });
    h = restarted;
    expect(await h.app.settings.isPaused()).toBe(true);
    expect(await h.app.settings.isQuiet()).toBe(true);
    await submitCase(h, alice, idea('After the restart.'));
    expect(teamMessages(h)).toEqual([]);
    await dm(manager, '/vibecheck');
    expect(h.tg.lastTextTo(manager.id)).toContain('Napping (new cases held): yes\nSilent mode (no sounds): yes');
    await dm(manager, '/wakeup');
    expect(cardsTo(h, CHATS.team)[0]!.payload.disable_notification).toBe(true);
  });
});

describe('round 11: command menus', () => {
  it('sets the team chat, team admin, per-manager and private menus', async () => {
    await h.app.syncProfile();
    const scopes = h.tg.callsOf('setMyCommands').map((c) => scopeKey(c.payload.scope));
    expect(scopes).toEqual([
      'all_private_chats',
      `chat:${CHATS.team}`,
      `chat_administrators:${CHATS.team}`,
      `chat:${manager.id}`,
      `chat:${manager2.id}`,
    ]);
    const menu = (key: string) => h.tg.profile.commands[key]!.map((c) => c.command);
    expect(menu('all_private_chats')).toEqual(['new', 'status', 'privacy', 'myid', 'cancel']);
    expect(menu(`chat:${CHATS.team}`)).toEqual(['whatsup', 'help']);
    expect(menu(`chat_administrators:${CHATS.team}`)).toEqual(['whatsup', 'shutup', 'speak', 'help']);
    for (const id of [manager.id, manager2.id]) {
      expect(menu(`chat:${id}`)).toEqual([...MANAGER_MENU, 'new', 'status', 'privacy', 'myid', 'cancel']);
    }
    expect(h.tg.profile.commands[`chat:${manager.id}`]).toEqual([...managerCommands, ...memberCommands]);
    expect(h.tg.profile.commands[`chat:${CHATS.team}`]).toEqual(groupCommands);
    expect(h.tg.profile.commands[`chat_administrators:${CHATS.team}`]).toEqual(groupAdminCommands);
    // No hidden alias appears in any menu.
    for (const commands of Object.values(h.tg.profile.commands)) {
      for (const alias of Object.keys(teamCommandAliases)) expect(commands.map((c) => c.command)).not.toContain(alias);
    }
  });

  it('logs a failing manager menu by name only and syncs the rest', async () => {
    h.tg.failNext('setMyCommands', 400, 'Bad Request: chat not found', undefined);
    h.tg.profile.commands = {};
    const result = await h.app.syncProfile();
    expect(result.commands).toBe(false);
    expect(result).toMatchObject({ groupCommands: true, adminCommands: true, managerMenus: 2 });
    const logs = h.logs.join('');
    expect(logs).toContain('commands_sync_failed');
    for (const id of [manager.id, manager2.id, CHATS.team]) expect(logs).not.toContain(String(id));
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

    await dm(manager, '/takeanap');
    const before = h.tg.calls.length;
    await dm(manager, '/wakeup');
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
    await dm(manager, '/takeanap');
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

    await dm(manager, '/wakeup');
    expect(teamEdits()).toHaveLength(1);
    expect(plainText(String(teamEdits()[0]!.payload.text))).toContain('Status: Seen');
    expect((await h.store.listCards(result.caseId))[0]!.refreshPending).toBe(false);
    expect(h.tg.lastTextTo(manager.id)).toBe('Awake. Nothing was waiting.');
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
    await dm(manager, '/takeanap');
    const first = await submitCase(h, alice, idea('First held.'));
    const second = await submitCase(h, alice, idea('Second held.'));
    const third = await submitCase(h, alice, idea('Third held.'));
    h.tg.failNext('sendMessage', 502, 'Bad Gateway', CHATS.team, 'Second held.');
    await dm(manager, '/wakeup');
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
    await dm(manager, '/takeanap');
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

    await dm(manager, '/wakeup');
    const posted = teamTexts().map((t) => /UZ-[0-9A-Z]{4}/.exec(t)?.[0]);
    expect(posted).toEqual([first.reference, second!.reference, third.reference]);
  });
});

describe('round 11: the open-cases board', () => {
  const live = (method: string) => boardCalls(h).filter((c) => c.method === method && !c.failed);
  const boardTexts = () =>
    boardCalls(h)
      .filter((c) => (c.method === 'sendMessage' || c.method === 'editMessageText') && !c.failed)
      .map((c) => plainText(String(c.payload.text)));
  const lastBoard = () => boardTexts().at(-1)!;
  const IT = 'IT (website, apps, Verify)';

  it('posts and pins one board silently, then edits that message on every change', async () => {
    const first = await submitCase(h, alice, idea('First on the board.'));
    expect(live('sendMessage')).toHaveLength(1);
    const posted = live('sendMessage')[0]!;
    expect(posted.payload).toMatchObject({ chat_id: CHATS.team, message_thread_id: TEAM_TOPIC, disable_notification: true });
    expect(live('pinChatMessage').map((c) => c.payload)).toEqual([
      { chat_id: CHATS.team, message_id: posted.messageId, disable_notification: true },
    ]);
    expect(await h.app.settings.board()).toEqual({ chatId: CHATS.team, messageId: posted.messageId });
    expect(lastBoard().split('\n')).toEqual([
      '📋 Open cases (1)',
      `${first.reference} | Idea | ${IT} | Received | today`,
      '',
      'Updated 3 Oct 2026, 14:34',
    ]);

    const second = await submitCase(h, anon, { ...idea('Second on the board.'), anonymous: true });
    await press(h, manager, 'seen', first.caseId);
    await act(h, manager2, 'decl', second.caseId, 'Not now.');
    const edits = live('editMessageText');
    expect(edits).toHaveLength(3);
    expect(edits.every((c) => c.payload.message_id === posted.messageId && c.payload.chat_id === CHATS.team)).toBe(true);
    expect(lastBoard().split('\n').slice(0, 2)).toEqual([
      '📋 Open cases (1)',
      `${first.reference} | Idea | ${IT} | Seen | today`,
    ]);
    // A note changes nothing on the board, so the board is not edited.
    await act(h, manager, 'note', first.caseId, 'Internal.');
    expect(live('editMessageText')).toHaveLength(3);
    // Never a second board while the stored one exists.
    expect(live('sendMessage')).toHaveLength(1);
    expect(teamMessages(h).map((m) => String(m.payload.text))).not.toContain(expect.stringContaining('Open cases'));
  });

  it('posts and pins a new board when the stored message is gone', async () => {
    await submitCase(h, alice, idea('One.'));
    const old = (await h.app.settings.board())!;
    h.tg.failNext('editMessageText', 400, 'Bad Request: message to edit not found', CHATS.team, '📋 Open cases');
    await submitCase(h, alice, idea('Two.'));
    const sends = live('sendMessage');
    expect(sends).toHaveLength(2);
    const fresh = (await h.app.settings.board())!;
    expect(fresh.messageId).toBe(sends[1]!.messageId);
    expect(fresh.messageId).not.toBe(old.messageId);
    expect(live('pinChatMessage').at(-1)!.payload).toEqual({
      chat_id: CHATS.team,
      message_id: fresh.messageId,
      disable_notification: true,
    });
    expect(lastBoard()).toContain('📋 Open cases (2)');
  });

  it('retries a refused board edit in the hourly batch', async () => {
    await submitCase(h, alice, idea('One.'));
    h.tg.failNext('editMessageText', 502, 'Bad Gateway', CHATS.team, '📋 Open cases');
    await submitCase(h, alice, idea('Two.'));
    expect(lastBoard()).toContain('📋 Open cases (1)');
    expect(h.logs.join('')).toContain('board_update_failed');
    await h.app.runBatch();
    expect(lastBoard()).toContain('📋 Open cases (2)');
    expect(live('sendMessage')).toHaveLength(1);
  });

  it('refreshes and pins the board again on /whatsup from anyone in the topic, posting nothing new', async () => {
    const result = await submitCase(h, alice, idea('Refresh me.'));
    h.now.value = new Date('2026-10-05T16:04:00.000Z');
    const before = h.tg.allCalls.length;
    await command(outsider, '/whatsup');
    const calls = h.tg.allCalls.slice(before);
    expect(calls.map((c) => [c.method, c.payload.chat_id])).toEqual([
      ['deleteMessage', CHATS.team],
      ['editMessageText', CHATS.team],
      ['pinChatMessage', CHATS.team],
    ]);
    expect(calls.filter((c) => c.method === 'sendMessage')).toEqual([]);
    expect(lastBoard().split('\n')).toEqual([
      '📋 Open cases (1)',
      `${result.reference} | Idea | ${IT} | Received | 2 days`,
      '',
      'Updated 5 Oct 2026, 18:04',
    ]);
    // The alias works the same.
    const aliasBefore = h.tg.allCalls.length;
    await command(manager, '/cases');
    expect(h.tg.allCalls.slice(aliasBefore).map((c) => c.method)).toEqual(['deleteMessage', 'editMessageText', 'pinChatMessage']);
  });

  it('posts the list once for 2 minutes when the board cannot be pinned', async () => {
    await submitCase(h, alice, idea('Unpinned.'));
    h.tg.failNext('pinChatMessage', 400, 'Bad Request: not enough rights to manage pinned messages in the chat');
    const stored = await h.app.settings.board();
    await command(outsider, '/whatsup');
    const sends = live('sendMessage');
    expect(sends).toHaveLength(2);
    expect(sends[1]!.payload).toMatchObject({ chat_id: CHATS.team, message_thread_id: TEAM_TOPIC, disable_notification: true });
    expect(plainText(String(sends[1]!.payload.text))).toContain('📋 Open cases (1)');
    expect(h.tg.scheduled.at(-1)!.ms).toBe(120_000);
    // The list is not the board: the stored board stays.
    expect(await h.app.settings.board()).toEqual(stored);
    expect(h.logs.join('')).toContain('board_pin_failed');
  });

  it('lists open team cases only: never a confidential case, never a submitter', async () => {
    const named = await submitCase(h, alice, idea('Named.'));
    const anonymous = await submitCase(h, anon, { ...idea('Anonymous.'), anonymous: true });
    const confidential = await submitCase(h, alice, { type: 'PERSON', route: 'sensitive', anonymous: true, body: 'Secret.' });
    const global = await submitCase(h, anon, { type: 'COMPLIANCE', route: 'global', anonymous: false, body: 'Global.' });
    // Rendered again after the confidential cases exist.
    await command(outsider, '/whatsup');
    expect(live('editMessageText').length).toBeGreaterThan(0);
    const all = boardTexts().join('\n');
    expect(lastBoard()).toContain('📋 Open cases (2)');
    expect(lastBoard()).toContain(named.reference);
    expect(lastBoard()).toContain(anonymous.reference);
    for (const absent of [
      confidential.reference,
      global.reference,
      'Secret.',
      'Global.',
      'Alice',
      'alice_member',
      'Hidden',
      'hidden_member',
      String(alice.id),
      String(anon.id),
    ]) {
      expect(all).not.toContain(absent);
    }
  });

  it('holds board updates while napping and applies them on /wakeup', async () => {
    const first = await submitCase(h, alice, idea('Before the nap.'));
    await dm(manager, '/takeanap');
    const editsBefore = live('editMessageText').length;
    const held = await submitCase(h, anon, { ...idea('During the nap.'), anonymous: true });
    await press(h, manager, 'seen', first.caseId);
    expect(live('editMessageText')).toHaveLength(editsBefore);
    // /whatsup in the topic does not show it either.
    const before = h.tg.allCalls.length;
    await command(outsider, '/whatsup');
    expect(h.tg.allCalls.slice(before).map((c) => c.method)).toEqual(['deleteMessage']);
    await h.app.runBatch();
    expect(live('editMessageText')).toHaveLength(editsBefore);
    expect(lastBoard()).not.toContain(held.reference);

    await dm(manager, '/wakeup');
    // Same day: ordered by reference, never by submission time.
    const lines = lastBoard().split('\n');
    expect(lines[0]).toBe('📋 Open cases (2)');
    expect(lines.slice(1, 3).sort()).toEqual(
      [`${first.reference} | Idea | ${IT} | Seen | today`, `${held.reference} | Idea | ${IT} | Received | today`].sort(),
    );
    // The board follows the held card, never the other way round.
    const order = h.tg.allCalls.filter((c) => !c.failed);
    const heldCard = order.findIndex(
      (c) => c.method === 'sendMessage' && c.payload.chat_id === CHATS.team && plainText(String(c.payload.text)).includes('During the nap.'),
    );
    const boardEdit = order.findIndex((c, i) => i > heldCard && c.method === 'editMessageText' && plainText(String(c.payload.text)).startsWith('📋'));
    expect(heldCard).toBeGreaterThan(-1);
    expect(boardEdit).toBeGreaterThan(heldCard);
    expect(live('sendMessage')).toHaveLength(1);
  });

  it('keeps editing the same board after a restart', async () => {
    await submitCase(h, alice, idea('Before the restart.'));
    const stored = (await h.app.settings.board())!;
    h = await createHarness({ store: usingPrisma() ? new PrismaCaseStore(testPrisma()) : h.store });
    await submitCase(h, alice, idea('After the restart.'));
    expect(live('sendMessage')).toEqual([]);
    expect(live('editMessageText').map((c) => c.payload.message_id)).toEqual([stored.messageId]);
    expect(lastBoard()).toContain('📋 Open cases (2)');
  });
});
