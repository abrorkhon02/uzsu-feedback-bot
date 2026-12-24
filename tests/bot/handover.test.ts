import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CHATS,
  PEOPLE,
  TEAM_TOPIC,
  act,
  createHarness,
  press,
  pressInGroup,
  setConfidentialMembers,
  submitCase,
  testPrisma,
  usingPrisma,
  type Harness,
} from '../helpers/harness';
import { groupText, privateCallback, privateMedia, privateText, user } from '../helpers/telegram';

// HANDOVER_BOT is set on a bot that already has cases, cards and boards:
// `before` is the bot as it was, `h` the same bot started again as a signpost.

const nora = user(5550077, 'Nora', 'nora_member');
const { manager, chair, secGen } = PEOPLE;
const { team, confidential } = CHATS;
const TOAST = 'This case is in Rais now.';

const idea = (body: string) => ({ type: 'IDEA' as const, department: 'IT', body, solution: 'Fix it.', anonymous: false });
const person = (route: 'sensitive' | 'global') => ({ type: 'PERSON' as const, route, body: 'A conflict.', anonymous: true });

let before: Harness;
let h: Harness;
beforeEach(async () => {
  before = await createHarness({ confidentialGroup: true });
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

async function handOver(): Promise<void> {
  h = await createHarness({ confidentialGroup: true, store: before.store, tg: before.tg, handoverBot: 'rais_test_bot' });
  h.now.value = before.now.value;
  h.tg.reset();
}

const sent = () => h.tg.allCalls.filter((c) => c.method === 'sendMessage').map((c) => c.payload);
const toasts = () => h.tg.allCalls.filter((c) => c.method === 'answerCallbackQuery').map((c) => c.payload.text);
const shownIn = (chatId: number) =>
  [...before.tg.shown.values()].filter((m) => m.chatId === chatId && !m.deleted).map((m) => ({ text: m.text, buttons: [...m.buttons] }));

async function boardIds(): Promise<{ chat_id: number; message_id: number }[]> {
  const boards = [await before.app.settings.board(team), await before.app.settings.board(confidential)];
  return boards.map((b) => ({ chat_id: b!.chatId, message_id: b!.messageId }));
}

describe('the bot after its handover', () => {
  it('answers every private message with the way to Rais, logs nothing, and says nothing in a group', async () => {
    await handOver();
    const updates = [
      privateText(nora, 'The heating is broken.'),
      privateMedia(nora, 'photo'),
      privateText(nora, '/mycases'),
      privateText(nora, '/start case_UZ-7KQ2'),
    ];
    for (const update of updates) await h.send(update);
    await h.send(groupText(manager, team, '/whatsup', { threadId: TEAM_TOPIC }));

    const answer = {
      chat_id: nora.id,
      text: 'Feedback has moved to Rais. Your cases are there too. If you sent one anonymously, your access key works there.',
      reply_markup: { inline_keyboard: [[{ text: 'Open Rais', url: 'https://t.me/rais_test_bot?start=feedback' }]] },
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    };
    expect(h.tg.allCalls.map((c) => [c.method, c.payload])).toEqual(updates.map(() => ['sendMessage', answer]));
    expect(h.logs).toEqual([]);
  });

  it('answers an old button with the toast and takes the buttons off that message, in private and in a group', async () => {
    const { caseId } = await submitCase(before, nora, idea('Longer opening hours.'));
    await before.send(privateText(nora, '/start'));
    const menu = before.tg.withButtons(nora.id).at(-1)!;
    const card = before.tg.withButtons(team)[0]!;
    await handOver();

    h.tg.failNext('answerCallbackQuery', 400, 'Bad Request: query is too old and response timeout expired or query ID is invalid');
    await press(h, manager, 'seen', caseId);
    await h.send(privateCallback(nora, 'm:send', menu.messageId));

    expect(toasts()).toEqual([TOAST, 'Nothing was sent or changed here. Feedback has moved to Rais.']);
    expect(menu.buttons).toEqual([]);
    expect(card.buttons).toEqual([]);
    expect(sent()).toEqual([]);
    expect((await h.store.findCaseById(caseId))!.status).toBe('RECEIVED');
  });

  it('at each start retires the cards, the boards and the menus without sending a message', async () => {
    await before.app.syncProfile();
    await submitCase(before, nora, idea('Longer opening hours.'));
    const closed = await submitCase(before, nora, idea('A second printer.'));
    await act(before, manager, 'decl', closed.caseId, 'Not now.');
    await submitCase(before, nora, person('sensitive'));
    await submitCase(before, nora, person('global'));
    const cards = [team, confidential, chair.id].flatMap((chatId) => before.tg.withButtons(chatId));
    const texts = cards.map((c) => c.text);
    expect(cards).toHaveLength(4);
    const boards = await boardIds();

    const refused = { level: 50, time: expect.any(Number) as number, err: { name: 'GrammyError', code: 400 }, msg: 'handover_card_failed' };
    for (const logged of [[refused], []]) {
      await handOver();
      if (logged.length > 0) h.tg.failNext('editMessageReplyMarkup', 400, `Bad Request: message to edit not found in ${team}`, team);
      else h.tg.failNext('editMessageReplyMarkup', 400, 'Bad Request: message is not modified', chair.id);
      await h.app.startUp();

      expect(sent()).toEqual([]);
      const edited = h.tg.allCalls.filter((c) => c.method === 'editMessageText');
      expect(edited.map((c) => [c.payload.chat_id, c.payload.message_id, c.payload.text])).toEqual(
        boards.map((b) => [b.chat_id, b.message_id, 'Feedback is in Rais now.']),
      );
      expect(h.tg.callsOf('unpinChatMessage').map((c) => c.payload)).toEqual(boards);
      expect(h.logs.map((line) => JSON.parse(line) as object)).toEqual(logged);
    }

    expect(cards.map((c) => c.buttons)).toEqual([[], [], [], []]);
    expect(cards.map((c) => c.text)).toEqual(texts);
    expect(h.tg.profile.commands).toEqual({ all_private_chats: [{ command: 'start', description: 'Open Rais' }] });
    expect(h.tg.callsOf('setMyShortDescription').at(-1)?.payload).toEqual({ short_description: 'Feedback is in Rais now.' });
    expect(h.tg.callsOf('setMyDescription').at(-1)?.payload).toEqual({
      description:
        'Feedback has moved to Rais. Your cases are there too. If you sent one anonymously, your access key works there.',
    });
  });

  it('retires the confidential group while a second bot is in it, and warns nobody', async () => {
    const { caseId } = await submitCase(before, nora, person('sensitive'));
    const [card] = shownIn(confidential);
    await handOver();
    setConfidentialMembers(h.tg, h.routing.sensitiveReviewers, 1);

    await h.app.startUp();
    await pressInGroup(h, secGen, 'seen', caseId);

    expect(toasts()).toEqual([TOAST]);
    expect(shownIn(confidential)).toEqual([
      { text: card!.text, buttons: [] },
      { text: 'Feedback is in Rais now.', buttons: [] },
    ]);
    expect(h.tg.callsOf('unpinChatMessage').map((c) => c.payload.chat_id)).toEqual([confidential]);
    expect(sent()).toEqual([]);
  });

  it('sends no waiting card, update or hourly retry, and still deletes a case 12 months after closing', async () => {
    const closed = await submitCase(before, nora, idea('A second printer.'));
    await act(before, manager, 'decl', closed.caseId, 'Not now.');
    before.tg.failNext('sendMessage', 500, 'Internal Server Error', team, 'Longer opening hours.');
    const waiting = await submitCase(before, nora, idea('Longer opening hours.'));
    expect((await before.store.listCards(waiting.caseId))[0]!.deliveryPending).toBe(true);
    expect(await before.store.listPushPending(closed.caseId)).toHaveLength(1);
    before.now.value = new Date('2027-10-03T12:00:00.000Z');
    await handOver();

    await h.app.startUp();
    await h.app.runBatch();
    expect(await h.app.runRetention()).toBe(1);

    expect(sent()).toEqual([]);
    expect(await h.store.findCaseById(closed.caseId)).toBeNull();
    expect((await h.store.findCaseById(waiting.caseId))!.status).toBe('RECEIVED');
  });
});
