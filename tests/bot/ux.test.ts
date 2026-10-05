import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { memberCommands, profile } from '../../src/copy';
import { visibleLength } from '../../src/text';
import {
  CHATS,
  PEOPLE,
  TEAM_TOPIC,
  act,
  answerPrompt,
  createHarness,
  press,
  submitCase,
  tap,
  teamMessages,
  testPrisma,
  usingPrisma,
  type Harness,
} from '../helpers/harness';
import { groupText, plainText, privateCallback, privateText, user } from '../helpers/telegram';

const alice = user(5550001, 'Alice', 'alice_member');
const { manager, outsider } = PEOPLE;
const MENU = ['📝 New case', '🔍 Check a case', '🔒 Privacy'];
const TEAM_HINT =
  'Visible to the UzSU Germany leadership team. For something about a specific person, choose Working with someone instead.';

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
    expect(h.tg.lastShownTo(alice.id)).toContain('Step 2 of 6\nWhich department is it about?');
    await tap(h, alice, 'm:dept:IT');
    expect(h.tg.lastShownTo(alice.id)).toContain('Step 3 of 6');
    await tap(h, alice, 'm:id:named');
    expect(h.tg.lastShownTo(alice.id)).toContain('Step 4 of 6\nDescribe the problem your idea solves.');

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
    expect(h.tg.lastShownTo(alice.id)).toContain('Send it with your name, or anonymously?');
    await tap(h, alice, 'm:back');
    expect(h.tg.lastShownTo(alice.id)).toContain('Which region?');
    await tap(h, alice, 'm:back');
    expect(h.tg.lastShownTo(alice.id)).toContain('Which department is it about?');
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
    expect(h.tg.lastShownTo(alice.id)).toContain('Write your feedback.');
    await h.send(privateText(alice, 'Second version.'));
    const preview = h.tg.lastShownTo(alice.id);
    expect(preview).toContain('Second version.');
    expect(preview).not.toContain('First version.');
    await tap(h, alice, 'm:send');
    const [card] = teamMessages(h);
    expect(plainText(String(card!.payload.text))).toContain('Second version.');
  });

  it('removes the buttons when the flow ends and leaves the menu under the chat', async () => {
    await submitCase(h, alice, { ...idea, anonymous: false });
    expect(buttonMessages()).toEqual([]);
    const confirmation = h.tg.messagesTo(alice.id).at(-1)!;
    expect(confirmation.payload.reply_markup).toMatchObject({ is_persistent: true, resize_keyboard: true });
    expect(h.tg.shown.get(`${alice.id}:${confirmation.messageId}`)!.keyboard).toEqual(MENU);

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
      expect(shown).toContain('Cases like this go only to');
      expect(shown).not.toContain(TEAM_HINT);
    }
  });

  it('sets the command menu and profile texts at startup, and skips them when unchanged', async () => {
    expect(await h.app.syncProfile()).toEqual({ commands: true, shortDescription: true, description: true });
    const [commands] = h.tg.callsOf('setMyCommands');
    expect(commands!.payload).toEqual({ commands: memberCommands, scope: { type: 'all_private_chats' } });
    expect(memberCommands.map((c) => c.command)).toEqual(['new', 'status', 'privacy', 'myid', 'cancel']);
    expect(h.tg.callsOf('setMyShortDescription')[0]!.payload).toEqual({
      short_description: 'Send ideas, feedback and concerns to UzSU Germany, named or anonymous.',
    });
    expect(h.tg.callsOf('setMyDescription')[0]!.payload).toEqual({ description: profile.description });
    expect(profile.description.split('\n')).toHaveLength(3);

    const before = h.tg.calls.length;
    expect(await h.app.syncProfile()).toEqual({ commands: false, shortDescription: false, description: false });
    expect(h.tg.calls.slice(before).map((c) => c.method).sort()).toEqual([
      'getMyCommands',
      'getMyDescription',
      'getMyShortDescription',
    ]);

    // A changed description alone is written again.
    h.tg.profile.description = 'Old text';
    expect(await h.app.syncProfile()).toEqual({ commands: false, shortDescription: false, description: true });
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
    expect(h.tg.lastShownTo(alice.id)).toContain('Now describe your proposed solution.');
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
    expect(h.tg.lastShownTo(alice.id)).toContain('Which department is it about?');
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
    expect(plainText(String(edit.payload.text))).toContain('Which department is it about?');
    await tap(h, alice, 'm:dept:IT');
    await tap(h, alice, 'm:id:named');
    await h.send(privateText(alice, 'Problem after restart.'));
    await h.send(privateText(alice, 'Solution.'));
    await tap(h, alice, 'm:send');
    expect(h.tg.lastTextTo(alice.id)).toContain('was sent');
  });

  it('answers Cancel on an old message without cancelling the current draft', async () => {
    await h.send(privateText(alice, '/start'));
    await tap(h, alice, 'm:type:PERSON');
    await h.send(privateCallback(alice, 'm:cancel', 4444));
    expect(lastToast()).toBe('Nothing to cancel');
    expect(h.tg.lastShownTo(alice.id)).toContain('Cases like this go only to');
    await tap(h, alice, 'm:route:sensitive');
    expect(h.tg.lastShownTo(alice.id)).toContain('Send it with your name, or anonymously?');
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
    expect(h.tg.lastShownTo(alice.id)).toContain('Now describe your proposed solution.');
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
    expect(h.tg.rawTextsTo(alice.id).at(-1)).toContain(escaped);
    expect(h.tg.lastTextTo(alice.id)).toContain(hostile);

    await h.send(privateText(alice, `/status ${result.key}`));
    expect(h.tg.rawTextsTo(alice.id).at(-1)).toContain(escaped);
    // Every sendMessage and edit went out in HTML mode and parsed (the harness checks each update).
    const texts = h.tg.calls.filter((c) => c.method === 'sendMessage' || c.method === 'editMessageText');
    expect(texts.every((c) => c.payload.parse_mode === 'HTML')).toBe(true);
    expect(h.tg.htmlErrors).toEqual([]);
  });

  it('in reviewer names on the card and in the prompt mention', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    const rita = { ...manager, first_name: '<i>Rita', last_name: '& Co' };
    await act(h, rita, 'note', result.caseId, 'A note.');
    const prompt = String(teamMessages(h).at(-1)!.payload.text);
    expect(prompt).toContain('>&lt;i&gt;Rita &amp; Co</a>');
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
    expect(card).toContain('Department: Operations and Events\nRegion: Hessen\nStatus: Declined');
    expect(card).toContain('Reason:\nVenue issue, outside our control.');
    expect(card).toContain('Public replies:\n3 Oct, Rita: Sorry about that.');
    expect(card).toContain('Internal notes:\n3 Oct, Max: Talk to the venue.');
    expect(card.split('\n').at(-1)).toBe('Last action: Declined by Max');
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
  it('sends no confirmation and deletes the prompt and the answer once captured', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await press(h, manager, 'note', result.caseId);
    const prompt = teamMessages(h).at(-1)!.messageId!;
    const before = teamMessages(h).length;
    const answer = await answerPrompt(h, manager, 'Internal.', true);
    expect(teamMessages(h)).toHaveLength(before);
    expect(h.tg.callsOf('deleteMessage').map((c) => c.payload)).toEqual([
      { chat_id: CHATS.team, message_id: prompt },
      { chat_id: CHATS.team, message_id: answer },
    ]);
  });

  it('keeps working when the bot may not delete messages', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await press(h, manager, 'note', result.caseId);
    h.tg.failNext('deleteMessage', 400, "Bad Request: message can't be deleted");
    h.tg.failNext('deleteMessage', 400, "Bad Request: message can't be deleted");
    await answerPrompt(h, manager, 'Saved anyway.', true);
    expect((await h.store.listEvents(result.caseId)).map((e) => e.text)).toEqual(['Saved anyway.']);
    expect(h.logs.join('')).not.toContain('update_failed');
  });

  it('deletes a prompt that expired unanswered on the next purge', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await press(h, manager, 'reply', result.caseId);
    const prompt = teamMessages(h).at(-1)!.messageId!;
    advance(23 * 60 * 60 * 1000);
    await h.app.purgeSessions();
    expect(h.tg.callsOf('deleteMessage')).toEqual([]);
    advance(2 * 60 * 60 * 1000);
    await h.app.purgeSessions();
    expect(h.tg.callsOf('deleteMessage').map((c) => c.payload)).toEqual([{ chat_id: CHATS.team, message_id: prompt }]);
  });

  it('answers a manager who replies to the card itself with a hint that removes itself', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    const card = teamMessages(h)[0]!;
    const replyTo = { messageId: card.messageId!, text: plainText(String(card.payload.text)) };
    await h.send(groupText(manager, CHATS.team, 'Looks good', { replyTo, threadId: TEAM_TOPIC }));
    expect(h.tg.lastTextTo(CHATS.team)).toBe('Use the buttons under the case to reply or add a note.');
    const hint = teamMessages(h).at(-1)!.messageId!;
    expect(h.tg.scheduled.map((j) => j.ms)).toEqual([30_000]);
    h.tg.runScheduled();
    expect(h.tg.callsOf('deleteMessage').map((c) => c.payload)).toEqual([{ chat_id: CHATS.team, message_id: hint }]);
    expect(await h.store.listEvents(result.caseId)).toEqual([]);
    expect((await h.store.findCaseById(result.caseId))!.status).toBe('RECEIVED');

    // Anyone else gets no answer at all.
    const before = h.tg.calls.length;
    await h.send(groupText(outsider, CHATS.team, 'Me too', { replyTo, threadId: TEAM_TOPIC }));
    expect(h.tg.calls.length).toBe(before);
  });
});
