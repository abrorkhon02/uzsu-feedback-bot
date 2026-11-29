import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { visibleLength } from '../../src/text';
import {
  CHATS,
  PEOPLE,
  TEAM_TOPIC,
  act,
  elapse,
  answerPrompt,
  createHarness,
  lastPromptFor,
  press,
  submitCase,
  tap,
  teamMessages,
  testPrisma,
  usingPrisma,
  type Harness,
} from '../helpers/harness';
import { groupText, plainText, privateCallback, privateText, user } from '../helpers/telegram';
import { memberCommands, profile } from '../../src/copy/commands';

const alice = user(5550001, 'Alice', 'alice_member');
const { manager, outsider } = PEOPLE;
const MENU = ['📝 New case', '🔍 Check a case', '📂 My cases', '🔒 Privacy'];
const TEAM_HINT = 'Seen by the UzSU Executives & Leadership Team. About a specific person? Go Back and choose Working with someone.';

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

function lastToast(): unknown {
  return h.tg.callsOf('answerCallbackQuery').at(-1)?.payload.text;
}

/** Messages in the member's chat that still carry inline buttons. */
function buttonMessages(): number[] {
  return h.tg.withButtons(alice.id).map((m) => m.messageId);
}

describe('round 7: the builder edits one message', () => {
  it('walks every choice step on the /start message, with Step N of M', async () => {
    await h.send(privateText(alice, '/start'));
    const builder = h.tg.messagesTo(alice.id)[0]!.messageId!;
    await tap(h, alice, 'm:type:IDEA');
    expect(h.tg.lastShownTo(alice.id)).toContain('Step 2 of 6\nWhich part of UzSU Germany is it about?');
    await tap(h, alice, 'm:dept:IT');
    expect(h.tg.lastShownTo(alice.id)).toContain('Step 3 of 6');
    await tap(h, alice, 'm:id:named');
    expect(h.tg.lastShownTo(alice.id)).toContain('Step 4 of 6\nWhat problem did you notice?');

    // No new message so far: every step edited the /start message.
    expect(h.tg.messagesTo(alice.id)).toHaveLength(1);
    const edits = h.tg.callsOf('editMessageText').filter((c) => c.payload.chat_id === alice.id);
    expect(edits).toHaveLength(3);
    expect(edits.every((c) => c.payload.message_id === builder)).toBe(true);
    expect(buttonMessages()).toEqual([builder]);

    // After typed text the next step is a new message, and the old one loses its buttons.
    await h.send(privateText(alice, 'Problem.'));
    expect(h.tg.lastShownTo(alice.id)).toContain('Step 5 of 6');
    await h.send(privateText(alice, 'Solution.'));
    expect(h.tg.lastShownTo(alice.id)).toContain('Step 6 of 6');
    expect(buttonMessages()).toHaveLength(1);
    expect(buttonMessages()[0]).not.toBe(builder);
  });

  it('counts five steps for a confidential case', async () => {
    await h.send(privateText(alice, '/start'));
    await tap(h, alice, 'm:type:PERSON');
    expect(h.tg.lastShownTo(alice.id)).toContain('Step 2 of 5');
    await tap(h, alice, 'm:route:sensitive');
    await tap(h, alice, 'm:id:anon');
    expect(h.tg.lastShownTo(alice.id)).toContain('Step 3 of 5');
    await tap(h, alice, 'm:anonok');
    expect(h.tg.lastShownTo(alice.id)).toContain('Step 4 of 5');
  });

  it('goes back one step at a time, on the same message', async () => {
    await h.send(privateText(alice, '/start'));
    const builder = h.tg.messagesTo(alice.id)[0]!.messageId!;
    await tap(h, alice, 'm:type:FEEDBACK');
    await tap(h, alice, 'm:dept:OPERATIONS');
    await tap(h, alice, 'm:region:3');
    expect(h.tg.lastShownTo(alice.id)).toContain('How do you want to send it?');
    await tap(h, alice, 'm:back');
    expect(h.tg.lastShownTo(alice.id)).toContain('Which region? Choose Other if it is about all of Germany or online.');
    await tap(h, alice, 'm:back');
    expect(h.tg.lastShownTo(alice.id)).toContain('Which part of UzSU Germany is it about?');
    await tap(h, alice, 'm:back');
    expect(h.tg.lastShownTo(alice.id)).toContain('What would you like to send?');
    // The first step has neither Back nor Cancel.
    expect(h.tg.messageWithButton(alice.id, 'm:back')).toBeUndefined();
    expect(h.tg.messageWithButton(alice.id, 'm:cancel')).toBeUndefined();
    expect(h.tg.messagesTo(alice.id)).toHaveLength(1);
    expect(buttonMessages()).toEqual([builder]);
  });

  it('goes back from the preview to the text, and the new text replaces the old', async () => {
    await h.send(privateText(alice, '/start'));
    await tap(h, alice, 'm:type:FEEDBACK');
    await tap(h, alice, 'm:dept:IT');
    await tap(h, alice, 'm:id:named');
    await tap(h, alice, 'm:sent:POSITIVE');
    await h.send(privateText(alice, 'First version.'));
    expect(h.tg.lastShownTo(alice.id)).toContain('Please check your case before sending');
    await tap(h, alice, 'm:back');
    expect(h.tg.lastShownTo(alice.id)).toContain('Tell us what happened and what you think.');
    await h.send(privateText(alice, 'Second version.'));
    const preview = h.tg.lastShownTo(alice.id);
    expect(preview).toContain('Second version.');
    expect(preview).not.toContain('First version.');
    await tap(h, alice, 'm:send');
    const [card] = teamMessages(h);
    expect(plainText(String(card!.payload.text))).toContain('Second version.');
  });

  it('removes the buttons when the flow ends and leaves the menu under the chat', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    expect(buttonMessages()).toEqual([]);
    // The confirmation carries only the copy-key button; a message holds either inline
    // buttons or a reply keyboard, so a silent message right after it restores the menu.
    const [confirmation, menuNote] = h.tg.messagesTo(alice.id).slice(-2);
    expect(plainText(String(confirmation!.payload.text))).toContain(`Your case ${result.reference} was sent.`);
    expect(confirmation!.payload.reply_markup).toEqual({
      inline_keyboard: [[{ text: '📋 Copy key', copy_text: { text: result.key } }]],
    });
    expect(menuNote!.payload.text).toBe('Use the menu below for a new case or to check one.');
    expect(menuNote!.payload.disable_notification).toBe(true);
    const menu = menuNote!.payload.reply_markup as { keyboard: { text: string }[][] };
    expect(menu).toMatchObject({ is_persistent: true, resize_keyboard: true });
    expect(menu.keyboard.flat().map((b) => b.text)).toEqual(MENU);

    // Cancel strips the builder too.
    await h.send(privateText(alice, '/new'));
    await tap(h, alice, 'm:type:IDEA');
    await tap(h, alice, 'm:cancel');
    expect(buttonMessages()).toEqual([]);
    // So does /cancel, from any step.
    await h.send(privateText(alice, '/new'));
    await tap(h, alice, 'm:type:IDEA');
    await h.send(privateText(alice, '/cancel'));
    expect(buttonMessages()).toEqual([]);
    expect(h.tg.lastTextTo(alice.id)).toBe('Cancelled. Nothing was sent.');
  });
});

describe('round 7: the menu and the hint', () => {
  it('answers the three menu buttons', async () => {
    await h.send(privateText(alice, '📝 New case'));
    expect(h.tg.lastShownTo(alice.id)).toContain('What would you like to send?');
    await h.send(privateText(alice, '🔍 Check a case'));
    expect(h.tg.lastTextTo(alice.id)).toContain('Send your private access key');
    expect(buttonMessages()).toEqual([]);
    await h.send(privateText(alice, '🔒 Privacy'));
    expect(h.tg.lastTextTo(alice.id)).toContain('Privacy notice');
    expect(h.tg.messagesTo(alice.id).at(-1)!.payload.reply_markup).toMatchObject({ is_persistent: true });
  });

  it('answers any other text with the menu', async () => {
    await h.send(privateText(alice, 'hello'));
    expect(h.tg.lastTextTo(alice.id)).toBe(
      'Use the menu below to send a new case or check one. You can also paste your access key here.',
    );
    expect(h.tg.shown.get(`${alice.id}:${h.tg.messagesTo(alice.id).at(-1)!.messageId}`)!.keyboard).toEqual(MENU);
  });

  it('shows the leadership hint for Idea and Feedback only', async () => {
    for (const type of ['IDEA', 'FEEDBACK'] as const) {
      await h.send(privateText(alice, '/new'));
      await tap(h, alice, `m:type:${type}`);
      expect(h.tg.lastShownTo(alice.id)).toContain(TEAM_HINT);
    }
    for (const type of ['PERSON', 'COMPLIANCE'] as const) {
      await h.send(privateText(alice, '/new'));
      await tap(h, alice, `m:type:${type}`);
      const shown = h.tg.lastShownTo(alice.id);
      expect(shown).toContain('Who should receive it?');
      expect(shown).not.toContain(TEAM_HINT);
    }
  });

  it('sets the command menu and profile texts at startup, and skips them when unchanged', async () => {
    expect(await h.app.syncProfile()).toEqual({
      commands: true,
      groupCommands: true,
      adminCommands: true,
      confidentialGroupCommands: false,
      confidentialAdminCommands: false,
      managerMenus: 2,
      reviewerMenus: 3,
      shortDescription: true,
      description: true,
    });
    const [commands] = h.tg.callsOf('setMyCommands');
    expect(commands!.payload).toEqual({ commands: memberCommands, scope: { type: 'all_private_chats' } });
    expect(memberCommands.map((c) => c.command)).toEqual(['new', 'status', 'mycases', 'privacy', 'myid', 'cancel']);
    expect(h.tg.callsOf('setMyShortDescription')[0]!.payload).toEqual({
      short_description: 'Ideas, praise, complaints, hot takes: this toaster takes them all 🍞 Named or anonymous.',
    });
    expect(h.tg.callsOf('setMyDescription')[0]!.payload).toEqual({ description: profile.description });
    expect(profile.description.split('\n')).toHaveLength(3);

    const before = h.tg.calls.length;
    expect(await h.app.syncProfile()).toEqual({
      commands: false,
      groupCommands: false,
      adminCommands: false,
      confidentialGroupCommands: false,
      confidentialAdminCommands: false,
      managerMenus: 0,
      reviewerMenus: 0,
      shortDescription: false,
      description: false,
    });
    // Eight menus are read (private, team chat, team admins, two managers, three reviewers); none is written.
    expect(h.tg.calls.slice(before).map((c) => c.method).sort()).toEqual([
      'getMyCommands',
      'getMyCommands',
      'getMyCommands',
      'getMyCommands',
      'getMyCommands',
      'getMyCommands',
      'getMyCommands',
      'getMyCommands',
      'getMyDescription',
      'getMyShortDescription',
    ]);

    // A changed description alone is written again.
    h.tg.profile.description = 'Old text';
    expect(await h.app.syncProfile()).toEqual({
      commands: false,
      groupCommands: false,
      adminCommands: false,
      confidentialGroupCommands: false,
      confidentialAdminCommands: false,
      managerMenus: 0,
      reviewerMenus: 0,
      shortDescription: false,
      description: true,
    });
  });

  it('keeps the bot running when the profile cannot be set, logging name and code only', async () => {
    h.tg.failNext('getMyCommands', 500, 'Internal Server Error');
    const result = await h.app.syncProfile();
    expect(result.commands).toBe(false);
    expect(h.logs.join('')).toContain('commands_sync_failed');
    expect(h.logs.join('')).toContain('"code":500');
  });
});

describe('round 7: no dead ends from old buttons', () => {
  it('answers a button from an earlier step with a toast, strips it and resumes the current step', async () => {
    await h.send(privateText(alice, '/start'));
    const first = h.tg.messagesTo(alice.id)[0]!.messageId!;
    await tap(h, alice, 'm:type:IDEA');
    await tap(h, alice, 'm:dept:IT');
    await tap(h, alice, 'm:id:named');
    await h.send(privateText(alice, 'Problem.'));
    // The first message lost its buttons; pressing one of its old buttons anyway:
    await h.send(privateCallback(alice, 'm:dept:FINANCE', first));
    expect(lastToast()).toBe('That step expired, starting fresh');
    expect(h.tg.shown.get(`${alice.id}:${first}`)!.buttons).toEqual([]);
    // The draft is untouched and the current step is shown again, as the only one with buttons.
    expect(h.tg.lastShownTo(alice.id)).toContain('How would you fix it?');
    expect(buttonMessages()).toHaveLength(1);
    await h.send(privateText(alice, 'Solution.'));
    await tap(h, alice, 'm:send');
    const [card] = teamMessages(h);
    expect(plainText(String(card!.payload.text))).toContain('Department: IT (website, apps, Verify)');
  });

  it('treats unknown button data the same way', async () => {
    await h.send(privateText(alice, '/start'));
    const builder = await tap(h, alice, 'm:type:IDEA');
    await h.send(privateCallback(alice, 'm:something-else', builder));
    expect(lastToast()).toBe('That step expired, starting fresh');
    expect(h.tg.lastShownTo(alice.id)).toContain('Which part of UzSU Germany is it about?');
    expect(buttonMessages()).toHaveLength(1);
  });

  it('after a restart, shows the menu for a step button and starts a draft for a type button', async () => {
    // A fresh process has no sessions; the old messages are still on the phone.
    await h.send(privateCallback(alice, 'm:id:named', 4242));
    expect(lastToast()).toBe('That step expired, starting fresh');
    expect(h.tg.callsOf('editMessageReplyMarkup').at(-1)!.payload).toEqual({ chat_id: alice.id, message_id: 4242 });
    expect(h.tg.lastTextTo(alice.id)).toBe('What would you like to do? Use the menu below.');
    expect(h.tg.messagesTo(alice.id).at(-1)!.payload.reply_markup).toMatchObject({ is_persistent: true });

    await h.send(privateCallback(alice, 'm:type:IDEA', 4343));
    expect(lastToast()).toBe('That step expired, starting fresh');
    const edit = h.tg.callsOf('editMessageText').at(-1)!;
    expect(edit.payload.message_id).toBe(4343);
    expect(plainText(String(edit.payload.text))).toContain('Which part of UzSU Germany is it about?');
    await tap(h, alice, 'm:dept:IT');
    await tap(h, alice, 'm:id:named');
    await h.send(privateText(alice, 'Problem after restart.'));
    await h.send(privateText(alice, 'Solution.'));
    await tap(h, alice, 'm:send');
    expect(h.tg.confirmationTo(alice.id)).toContain('was sent');
  });

  it('answers Cancel on an old message without cancelling the current draft', async () => {
    await h.send(privateText(alice, '/start'));
    await tap(h, alice, 'm:type:PERSON');
    await h.send(privateCallback(alice, 'm:cancel', 4444));
    expect(lastToast()).toBe('Nothing to cancel');
    expect(h.tg.lastShownTo(alice.id)).toContain('Who should receive it?');
    await tap(h, alice, 'm:route:sensitive');
    expect(h.tg.lastShownTo(alice.id)).toContain('How do you want to send it?');
  });

  it('asks for the key again when the status view expired before Yes, withdraw', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await h.send(privateText(alice, `/status ${result.key}`));
    await tap(h, alice, 'm:withdraw');
    advance(11 * 60 * 1000);
    const question = await tap(h, alice, 'm:withdraw:yes');
    expect(lastToast()).toBe('That view expired. Please send your key again');
    expect(h.tg.shown.get(`${alice.id}:${question}`)!.buttons).toEqual([]);
    expect(h.tg.lastTextTo(alice.id)).toContain('Send your private access key');
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('RECEIVED');
    await h.send(privateText(alice, result.key));
    expect(h.tg.lastTextTo(alice.id)).toContain(`Case ${result.reference}`);
  });

  it('answers a status button tapped on an older view by asking for the key', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await h.send(privateText(alice, `/status ${result.key}`));
    const older = h.tg.messagesTo(alice.id).at(-1)!.messageId!;
    await h.send(privateText(alice, `/status ${result.key}`));
    // A newer view takes the buttons; the older one keeps its text only.
    expect(h.tg.shown.get(`${alice.id}:${older}`)!.buttons).toEqual([]);
    expect(buttonMessages()).toEqual([h.tg.messagesTo(alice.id).at(-1)!.messageId]);
    // A press that reaches the bot anyway, for example from a second device:
    await h.send(privateCallback(alice, 'm:detail', older));
    expect(lastToast()).toBe('That view expired. Please send your key again');
    expect(h.tg.lastTextTo(alice.id)).toContain('Send your private access key');
  });
});

describe('addendum: access keys', () => {
  it('recognises a pasted key when no step expects text, with dashes or spaces', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await h.send(privateText(alice, result.key.toLowerCase()));
    expect(h.tg.lastTextTo(alice.id)).toContain(`Case ${result.reference}`);
    await h.send(privateText(alice, result.key.replace(/-/g, ' ')));
    expect(h.tg.lastTextTo(alice.id)).toContain(`Case ${result.reference}`);
  });

  it('does not treat a key-shaped text as a lookup while a step expects text', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await h.send(privateText(alice, '/new'));
    await tap(h, alice, 'm:type:IDEA');
    await tap(h, alice, 'm:dept:IT');
    await tap(h, alice, 'm:id:named');
    await h.send(privateText(alice, result.key));
    expect(h.tg.lastShownTo(alice.id)).toContain('How would you fix it?');
    expect(h.tg.textsTo(alice.id).filter((t) => t.startsWith(`Case ${result.reference}`))).toEqual([]);
  });

  it('/status KEY shows the case directly', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await h.send(privateText(alice, `/status ${result.key}`));
    expect(h.tg.lastTextTo(alice.id)).toContain(`Case ${result.reference}`);
  });
});

describe('addendum: HTML is escaped everywhere', () => {
  const hostile = '<b>bold</b> & <a href="https://evil.example">link</a> 1 < 2';
  const escaped = '&lt;b&gt;bold&lt;/b&gt; &amp; &lt;a href=&quot;https://evil.example&quot;&gt;link&lt;/a&gt; 1 &lt; 2';

  it('in the preview, the card, the status view and the push', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false, body: hostile, solution: hostile });
    const preview = h.tg.calls.find(
      (c) => c.method === 'sendMessage' && String(c.payload.text).includes('Please check your case'),
    )!;
    expect(String(preview.payload.text)).toContain(escaped);
    expect(preview.payload.parse_mode).toBe('HTML');

    const card = String(teamMessages(h)[0]!.payload.text);
    expect(card).toContain(escaped);
    expect(plainText(card)).toContain(hostile);

    await act(h, manager, 'reply', result.caseId, hostile);
    await elapse(h);
    expect(h.tg.rawTextsTo(alice.id).at(-1)).toContain(escaped);
    expect(h.tg.lastTextTo(alice.id)).toContain(hostile);

    await h.send(privateText(alice, `/status ${result.key}`));
    expect(h.tg.rawTextsTo(alice.id).at(-1)).toContain(escaped);
    // Every sendMessage and edit went out in HTML mode and parsed (the harness checks each update).
    const texts = h.tg.calls.filter((c) => c.method === 'sendMessage' || c.method === 'editMessageText');
    expect(texts.every((c) => c.payload.parse_mode === 'HTML')).toBe(true);
    expect(h.tg.htmlErrors).toEqual([]);
  });

  it('in reviewer names on the card', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    const rita = { ...manager, first_name: '<i>Rita', last_name: '& Co' };
    await act(h, rita, 'note', result.caseId, 'A note.');
    const card = String(h.tg.callsOf('editMessageText').filter((c) => c.payload.chat_id === CHATS.team).at(-1)!.payload.text);
    expect(card).toContain('&lt;i&gt;Rita &amp; Co:');
    expect(plainText(card)).toContain('Last action: Internal note by <i>Rita & Co');
  });
});

describe('addendum: the reviewer card', () => {
  async function cardText(caseId: string): Promise<string> {
    await h.app.delivery.refreshCards(caseId);
    return plainText(String(h.tg.callsOf('editMessageText').filter((c) => c.payload.chat_id === CHATS.team).at(-1)!.payload.text));
  }

  function cardButtons(): string[] {
    const last = h.tg.callsOf('editMessageText').filter((c) => c.payload.chat_id === CHATS.team).at(-1)!;
    const rows = (last.payload.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard;
    return rows.flat().map((b) => b.callback_data.split(':')[1]!);
  }

  it('shows only forward moves, and Reply and Note on a closed case', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    const first = teamMessages(h)[0]!;
    const rows = (first.payload.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard;
    expect(rows.flat().map((b) => b.callback_data.split(':')[1])).toEqual(['seen', 'prog', 'impl', 'decl', 'reply', 'note']);
    await press(h, manager, 'seen', result.caseId);
    expect(cardButtons()).toEqual(['prog', 'impl', 'decl', 'reply', 'note']);
    await press(h, manager, 'prog', result.caseId);
    expect(cardButtons()).toEqual(['impl', 'decl', 'reply', 'note']);
    await act(h, manager, 'decl', result.caseId, 'No budget.');
    expect(cardButtons()).toEqual(['reply', 'note']);
  });

  it('lists department and region, status, replies and notes with names, and the last action', async () => {
    const result = await submitCase(h, alice, {
      type: 'FEEDBACK',
      department: 'OPERATIONS',
      region: 'Hessen',
      sentiment: 'NEGATIVE',
      anonymous: false,
      body: 'Late start.',
    });
    await act(h, manager, 'reply', result.caseId, 'Sorry about that.');
    await act(h, PEOPLE.manager2, 'note', result.caseId, 'Talk to the venue.');
    await act(h, PEOPLE.manager2, 'decl', result.caseId, 'Venue issue, outside our control.');
    const card = await cardText(result.caseId);
    expect(card).toContain('Department: Operations and Events\nRegion: Hessen\nStatus: ❌ Declined');
    expect(card).toContain('Reason:\nVenue issue, outside our control.');
    expect(card).toContain('Public replies:\n3 Oct, Rita: Sorry about that.');
    expect(card).toContain('Internal notes:\n3 Oct, Max: Talk to the venue.');
    expect(card.split('\n').at(-1)).toBe('Last action: ❌ Declined by Max');
    expect(card).not.toContain('Route');
  });

  it('stays under 4096 characters by dropping the oldest notes first', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    for (let i = 0; i < 10; i += 1) {
      await h.app.cases.reviewerReply(result.caseId, { id: manager.id, name: 'Rita' }, `N${i} ${'x'.repeat(790)}`, 'INTERNAL_NOTE');
    }
    await h.app.delivery.refreshCards(result.caseId);
    const edit = h.tg.calls.filter((c) => c.method === 'editMessageText' && c.payload.chat_id === CHATS.team).at(-1)!;
    expect(edit.failed).toBe(false);
    const html = String(edit.payload.text);
    expect(visibleLength(html)).toBeLessThanOrEqual(4096);
    const card = plainText(html);
    expect(card).toMatch(/\((\d+) earlier notes\)/);
    expect(card).toContain('N9 ');
    expect(card).not.toContain('N0 ');
    expect(card).toContain('Problem text.');
  });

  it('names reviewers by first and last name, or by username when the first name is too short', async () => {
    h.routing.managers = [...h.routing.managers, 6660009, 6660010];
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await act(h, user(6660009, 'Anna', undefined, 'Berg'), 'note', result.caseId, 'First.');
    await act(h, user(6660010, 'J', 'jdoe'), 'note', result.caseId, 'Second.');
    const card = await cardText(result.caseId);
    expect(card).toContain('3 Oct, Anna Berg: First.');
    expect(card).toContain('3 Oct, @jdoe: Second.');
  });
});

describe('addendum: reviewer chats stay clean', () => {
  it('deletes the prompt and the answer once captured, and leaves only a 10-second note', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await press(h, manager, 'note', result.caseId);
    const prompt = lastPromptFor(h, manager).messageId!;
    const before = teamMessages(h).length;
    const answer = await answerPrompt(h, manager, 'Internal.');
    expect(teamMessages(h)).toHaveLength(before + 1);
    const note = teamMessages(h).at(-1)!;
    expect(note.payload).toMatchObject({ message_thread_id: TEAM_TOPIC, disable_notification: true });
    h.tg.runScheduled();
    expect(h.tg.callsOf('deleteMessage').map((c) => c.payload)).toEqual([
      { chat_id: CHATS.team, message_id: prompt },
      { chat_id: CHATS.team, message_id: answer },
      { chat_id: CHATS.team, message_id: note.messageId },
    ]);
  });

  it('keeps working when the bot may not delete messages', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await press(h, manager, 'note', result.caseId);
    h.tg.failNext('deleteMessage', 400, "Bad Request: message can't be deleted");
    h.tg.failNext('deleteMessage', 400, "Bad Request: message can't be deleted");
    await answerPrompt(h, manager, 'Saved anyway.');
    expect((await h.store.listEvents(result.caseId)).map((e) => e.text)).toEqual(['Saved anyway.']);
    expect(h.logs.join('')).not.toContain('update_failed');
  });

  it('deletes a prompt that expired unanswered on the next purge', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await press(h, manager, 'reply', result.caseId);
    const prompt = lastPromptFor(h, manager).messageId!;
    advance(23 * 60 * 60 * 1000);
    await h.app.purgeSessions();
    expect(h.tg.callsOf('deleteMessage')).toEqual([]);
    advance(2 * 60 * 60 * 1000);
    await h.app.purgeSessions();
    expect(h.tg.callsOf('deleteMessage').map((c) => c.payload)).toEqual([{ chat_id: CHATS.team, message_id: prompt }]);
  });

  it('answers a manager who replies to the card itself with a private hint that removes itself', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    const card = teamMessages(h)[0]!;
    const replyTo = { messageId: card.messageId!, text: plainText(String(card.payload.text)) };
    await h.send(groupText(manager, CHATS.team, 'Looks good', { replyTo, threadId: TEAM_TOPIC }));
    expect(teamMessages(h)).toHaveLength(1);
    expect(h.tg.lastTextTo(manager.id)).toBe('Use the buttons under the case to reply or add a note.');
    const hint = h.tg.messagesTo(manager.id).at(-1)!.messageId!;
    expect(h.tg.scheduled.map((j) => j.ms)).toEqual([30_000]);
    h.tg.runScheduled();
    expect(h.tg.callsOf('deleteMessage').map((c) => c.payload)).toEqual([{ chat_id: manager.id, message_id: hint }]);
    expect(await h.store.listEvents(result.caseId)).toEqual([]);
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('RECEIVED');

    // When the private chat is closed, the hint falls back to the topic for 30 seconds.
    h.tg.failNext('sendMessage', 403, 'Forbidden: bot was blocked by the user', manager.id);
    await h.send(groupText(manager, CHATS.team, 'Again', { replyTo, threadId: TEAM_TOPIC }));
    const fallback = teamMessages(h).at(-1)!;
    expect(plainText(String(fallback.payload.text))).toBe('Use the buttons under the case to reply or add a note.');
    expect(fallback.payload).toMatchObject({ message_thread_id: TEAM_TOPIC, disable_notification: true });
    expect(h.tg.scheduled.map((j) => j.ms)).toEqual([30_000]);

    // Anyone else gets no answer at all.
    const before = h.tg.calls.length;
    await h.send(groupText(outsider, CHATS.team, 'Me too', { replyTo, threadId: TEAM_TOPIC }));
    expect(h.tg.calls.length).toBe(before);
  });
});

describe('round 8: choice copy', () => {
  function rows(): string[][] {
    const shown = h.tg.lastShownTo(alice.id);
    expect(shown).not.toBe('');
    const last = [...h.tg.calls]
      .reverse()
      .find((c) => (c.method === 'sendMessage' || c.method === 'editMessageText') && c.payload.chat_id === alice.id)!;
    const markup = last.payload.reply_markup as { inline_keyboard: { text: string }[][] };
    return markup.inline_keyboard.map((row) => row.map((b) => b.text));
  }

  it('describes each department, one button per row, with the hint', async () => {
    await h.send(privateText(alice, '/start'));
    await tap(h, alice, 'm:type:IDEA');
    const shown = h.tg.lastShownTo(alice.id);
    expect(shown).toContain(
      'Which part of UzSU Germany is it about?\n\n' +
        '🎉 Events and regions: events, meetups and the regional teams.\n\n' +
        '📣 Content and social media: posts, videos, announcements, our channels.\n\n' +
        '💶 Finance and partners: membership fees, sponsors, partner discounts.\n\n' +
        '💻 IT and apps: website, Verify, the member card, this bot.\n\n' +
        '🏛 Leadership and general: organisation, decisions, anything else, or if you are not sure.\n\n' +
        TEAM_HINT,
    );
    expect(rows()).toEqual([
      ['🎉 Events and regions'],
      ['📣 Content and social media'],
      ['💶 Finance and partners'],
      ['💻 IT and apps'],
      ['🏛 Leadership and general'],
      ['« Back', 'Cancel'],
    ]);
  });

  it('shows the route, identity and sentiment choices with their buttons', async () => {
    await h.send(privateText(alice, '/start'));
    await tap(h, alice, 'm:type:PERSON');
    expect(h.tg.lastShownTo(alice.id)).toContain(
      'Who should receive it?\n\n' +
        '🔒 Confidential team: the Secretary-General, the Deputy Secretary-General and the UzSU Global Chairperson.\n\n' +
        '🌐 UzSU Global only: only the UzSU Global Chairperson. Choose this if it involves the Secretary-General or the Deputy Secretary-General.',
    );
    expect(rows().slice(0, 2)).toEqual([['🔒 Confidential team'], ['🌐 UzSU Global only']]);
    await tap(h, alice, 'm:route:global');
    expect(h.tg.lastShownTo(alice.id)).toContain(
      'How do you want to send it?\n\n' +
        '👤 With your name: the team sees who you are and your updates arrive here automatically.\n\n' +
        '🕶 Anonymously: the team never learns who you are. You check updates yourself with your private key.',
    );
    expect(rows()[0]).toEqual(['👤 With my name', '🕶 Anonymously']);
    await tap(h, alice, 'm:id:named');
    expect(h.tg.lastShownTo(alice.id)).toContain(
      'Describe the situation: what happened, when, and how it affects you or the team. Stick to facts.',
    );

    await h.send(privateText(alice, '/new'));
    await tap(h, alice, 'm:type:FEEDBACK');
    await tap(h, alice, 'm:dept:OPERATIONS');
    expect(h.tg.lastShownTo(alice.id)).toContain('Which region? Choose Other if it is about all of Germany or online.');
    await tap(h, alice, 'm:region:2');
    await tap(h, alice, 'm:id:named');
    expect(h.tg.lastShownTo(alice.id)).toContain('Is it mostly positive or negative?');
    expect(rows()[0]).toEqual(['👍 Positive', '👎 Negative']);
    await tap(h, alice, 'm:sent:NEGATIVE');
    expect(h.tg.lastShownTo(alice.id)).toContain('Tell us what happened and what you think.');
  });

  it('asks the two Idea questions', async () => {
    await h.send(privateText(alice, '/start'));
    await tap(h, alice, 'm:type:IDEA');
    await tap(h, alice, 'm:dept:IT');
    await tap(h, alice, 'm:id:named');
    expect(h.tg.lastShownTo(alice.id)).toContain('What problem did you notice?');
    await h.send(privateText(alice, 'Problem.'));
    expect(h.tg.lastShownTo(alice.id)).toContain('How would you fix it?');
  });

  it('uses the member department names in the preview and /status, and the config labels on the card', async () => {
    const result = await submitCase(h, alice, {
      type: 'FEEDBACK',
      department: 'OPERATIONS',
      region: 'Hessen',
      sentiment: 'POSITIVE',
      anonymous: false,
      body: 'Great meetup.',
    });
    const preview = h.tg.textsTo(alice.id).find((t) => t.includes('Please check your case'))!;
    expect(preview).toContain('To: Events and regions, Hessen');
    await h.send(privateText(alice, `/status ${result.key}`));
    expect(h.tg.lastTextTo(alice.id)).toContain('To: Events and regions, Hessen');
    const card = plainText(String(teamMessages(h)[0]!.payload.text));
    expect(card).toContain('Department: Operations and Events\nRegion: Hessen');
  });
});

describe('round 8: a refused card edit is retried and keeps the prompt', () => {
  function teamCard(): string {
    const last = h.tg.callsOf('editMessageText').filter((c) => c.payload.chat_id === CHATS.team).at(-1)!;
    return plainText(String(last.payload.text));
  }

  it('keeps the prompt and the answer, marks the copy, and the batch updates the card and cleans up', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await press(h, manager, 'note', result.caseId);
    const prompt = lastPromptFor(h, manager).messageId!;
    h.tg.failNext('editMessageText', 502, 'Bad Gateway', CHATS.team);
    const answer = await answerPrompt(h, manager, 'Saved while Telegram was down.');

    // Saved, but the card does not show it: nothing is deleted and the copy is marked.
    expect((await h.store.listEvents(result.caseId)).map((e) => e.text)).toEqual(['Saved while Telegram was down.']);
    expect(h.tg.lastTextTo(manager.id)).toBe('Saved. The card will update shortly.');
    // The card and the prompt are the only messages the bot sent to the topic; the answer is the manager's.
    expect(teamMessages(h)).toHaveLength(2);
    const hint = h.tg.messagesTo(manager.id).at(-1)!.messageId!;
    expect(h.tg.callsOf('deleteMessage')).toEqual([]);
    expect((await h.store.listCards(result.caseId)).map((c) => c.refreshPending)).toEqual([true]);
    expect(h.logs.join('')).toContain('card_edit_failed');

    const batch = await h.app.delivery.runBatch();
    expect(batch).toMatchObject({ refreshes: 1, failures: 0 });
    expect(teamCard()).toContain('3 Oct, Rita: Saved while Telegram was down.');
    expect((await h.store.listCards(result.caseId)).map((c) => c.refreshPending)).toEqual([false]);
    // The card shows the note now, so the prompt and the answer go.
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.tg.callsOf('deleteMessage').map((c) => c.payload.message_id)).toEqual([prompt, answer]);
    h.tg.runScheduled();
    expect(h.tg.callsOf('deleteMessage').map((c) => c.payload.message_id)).toEqual([prompt, answer, hint]);
    expect(await h.app.delivery.runBatch()).toMatchObject({ refreshes: 0 });
  });

  it('answers a status button with a short toast when the card edit is refused', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    h.tg.failNext('editMessageText', 429, 'Too Many Requests: retry after 5', CHATS.team);
    await press(h, manager, 'seen', result.caseId);
    expect(h.tg.callsOf('answerCallbackQuery').at(-1)!.payload.text).toBe('Saved. The card will update shortly.');
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('SEEN');
    expect(await h.app.delivery.runBatch()).toMatchObject({ refreshes: 1 });
    expect(teamCard()).toContain('Status: 👀 Seen');
  });

  it('retries each DM copy on its own and keeps the acting reviewer\'s prompt only if their copy failed', async () => {
    const result = await submitCase(h, alice, { type: 'PERSON', route: 'sensitive', anonymous: false, body: 'Text.' });
    h.tg.failNext('editMessageText', 502, 'Bad Gateway', PEOPLE.chair.id);
    await act(h, PEOPLE.secGen, 'note', result.caseId, 'Note by Sara.');
    // Sara's own copy was updated, so her prompt and answer are gone.
    expect(h.tg.callsOf('deleteMessage').map((c) => c.payload.chat_id)).toEqual([PEOPLE.secGen.id, PEOPLE.secGen.id]);
    const copies = await h.store.listCards(result.caseId);
    expect(copies.filter((c) => c.refreshPending).map((c) => c.chatId)).toEqual([PEOPLE.chair.id]);
    expect(await h.app.delivery.runBatch()).toMatchObject({ refreshes: 1 });
    expect((await h.store.listCards(result.caseId)).every((c) => !c.refreshPending)).toBe(true);
  });

  it('gives up on a card message that no longer exists, and cleans up as usual', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await press(h, manager, 'note', result.caseId);
    h.tg.failNext('editMessageText', 400, 'Bad Request: message to edit not found', CHATS.team);
    await answerPrompt(h, manager, 'Note.');
    expect(h.logs.join('')).toContain('card_edit_gave_up');
    expect((await h.store.listCards(result.caseId))[0]!.refreshPending).toBe(false);
    expect(h.tg.callsOf('deleteMessage')).toHaveLength(2);
  });
});

describe('round 8: a builder button from an earlier flow never acts on a later one', () => {
  it('ignores a delayed Cancel from the previous draft on a reused builder message', async () => {
    await h.send(privateText(alice, '/start'));
    const first = h.tg.messagesTo(alice.id)[0]!.messageId!;
    const oldType = h.tg.messageWithButton(alice.id, 'm:type:IDEA')!.buttons.find((b) => b.startsWith('m:type:FEEDBACK'))!;
    await tap(h, alice, 'm:type:IDEA');
    const oldCancel = h.tg.messageWithButton(alice.id, 'm:cancel')!.buttons.find((b) => b.startsWith('m:cancel'))!;
    await h.send(privateText(alice, '/new'));

    // A delayed type press from the first message starts a new draft on it.
    await h.send(privateCallback(alice, oldType, first));
    expect(h.tg.lastShownTo(alice.id)).toContain('Which part of UzSU Germany is it about?');
    expect(h.tg.messageWithButton(alice.id, 'm:dept:IT')!.messageId).toBe(first);

    // The first draft's Cancel arrives late, on the same message: it must not cancel this draft.
    await h.send(privateCallback(alice, oldCancel, first));
    expect(h.tg.callsOf('answerCallbackQuery').at(-1)!.payload.text).toBe('That step expired, starting fresh');
    expect(h.tg.shown.get(`${alice.id}:${first}`)!.buttons.length).toBeGreaterThan(0);
    expect(h.app.sessions.values()[0]!.draft).toEqual({ type: 'FEEDBACK' });

    // The current draft goes on to the end.
    await tap(h, alice, 'm:dept:IT');
    await tap(h, alice, 'm:id:named');
    await tap(h, alice, 'm:sent:POSITIVE');
    await h.send(privateText(alice, 'Still here.'));
    await tap(h, alice, 'm:send');
    expect(h.tg.confirmationTo(alice.id)).toContain('was sent');
  });

  it('ignores a delayed step button from the previous draft too', async () => {
    await h.send(privateText(alice, '/start'));
    const first = h.tg.messagesTo(alice.id)[0]!.messageId!;
    const oldType = h.tg.messageWithButton(alice.id, 'm:type:IDEA')!.buttons[0]!;
    await tap(h, alice, 'm:type:IDEA');
    const oldDept = h.tg.messageWithButton(alice.id, 'm:dept:FINANCE')!.buttons.find((b) => b.startsWith('m:dept:FINANCE'))!;
    await h.send(privateText(alice, '/new'));
    await h.send(privateCallback(alice, oldType, first));
    await h.send(privateCallback(alice, oldDept, first));
    expect(h.tg.callsOf('answerCallbackQuery').at(-1)!.payload.text).toBe('That step expired, starting fresh');
    expect(h.app.sessions.values()[0]!.draft).toEqual({ type: 'IDEA' });
  });
});

describe('round 8: an added detail updates the card', () => {
  it('shows the detail as the last action, and retries a refused edit in the batch', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await act(h, manager, 'note', result.caseId, 'A note.');
    const teamEdits = () => h.tg.callsOf('editMessageText').filter((c) => c.payload.chat_id === CHATS.team);
    expect(plainText(String(teamEdits().at(-1)!.payload.text))).toContain('Last action: Internal note by Rita');

    await h.send(privateText(alice, `/status ${result.key}`));
    await tap(h, alice, 'm:detail');
    await h.send(privateText(alice, 'First detail.'));
    expect(plainText(String(teamEdits().at(-1)!.payload.text))).toContain('Last action: Detail added by the submitter');

    await h.send(privateText(alice, `/status ${result.key}`));
    await tap(h, alice, 'm:detail');
    h.tg.failNext('editMessageText', 502, 'Bad Gateway', CHATS.team);
    const before = teamEdits().length;
    await h.send(privateText(alice, 'Second detail.'));
    expect(teamEdits()).toHaveLength(before);
    expect((await h.store.listCards(result.caseId))[0]!.refreshPending).toBe(true);
    // The detail itself still reached the topic.
    expect(h.tg.textsTo(CHATS.team).some((t) => t.includes('Second detail.'))).toBe(true);
    expect(await h.app.delivery.runBatch()).toMatchObject({ refreshes: 1 });
    expect((await h.store.listCards(result.caseId))[0]!.refreshPending).toBe(false);
  });

  it('updates the card for an anonymous detail too', async () => {
    const anonMember = user(5550002, 'Hidden', 'hidden_member');
    const result = await submitCase(h, anonMember, { ...idea, anonymous: true });
    await h.send(privateText(anonMember, `/status ${result.key}`));
    await tap(h, anonMember, 'm:detail');
    await h.send(privateText(anonMember, 'Anonymous detail.'));
    const edit = h.tg.callsOf('editMessageText').filter((c) => c.payload.chat_id === CHATS.team).at(-1)!;
    const card = plainText(String(edit.payload.text));
    expect(card).toContain('Last action: Detail added by the submitter');
    for (const value of ['Hidden', 'hidden_member', String(anonMember.id)]) expect(card).not.toContain(value);
  });
});
