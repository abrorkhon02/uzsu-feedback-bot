import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CHATS,
  PEOPLE,
  act,
  createHarness,
  elapse,
  press,
  submitCase,
  tap,
  testPrisma,
  usingPrisma,
  type Harness,
} from '../helpers/harness';
import { plainText, privateText, user } from '../helpers/telegram';

// Every status the bot shows carries its emoji before the label: in the
// member's push, the member's status view and history, the reviewer card
// (Status line and Last action), the pinned board, /whatsup and the toasts.
// The "case sent" message carries a copy button holding the exact access key.

const alice = user(5550001, 'Alice', 'alice_member');
const { manager } = PEOPLE;
const IT = 'IT (website, apps, Verify)';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

const idea = { type: 'IDEA' as const, department: 'IT', body: 'The calendar is hard to find.', solution: 'Link it.' };

async function teamCard(caseId: string): Promise<string> {
  const copy = (await h.store.listCards(caseId)).find((c) => c.chatId === CHATS.team)!;
  return plainText(h.tg.shown.get(`${CHATS.team}:${copy.messageId}`)!.text);
}

async function boardLines(): Promise<string[]> {
  const stored = (await h.app.settings.board())!;
  return plainText(h.tg.shown.get(`${stored.chatId}:${stored.messageId}`)!.text).split('\n');
}

const answers = () => h.tg.calls.filter((c) => c.method === 'answerCallbackQuery').map((c) => c.payload.text);

async function statusView(key: string): Promise<string> {
  await h.send(privateText(alice, `/status ${key}`));
  return h.tg.lastTextTo(alice.id);
}

describe('status emojis', () => {
  it('shows 📥 Received on the card, the board, /whatsup and the status view', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    expect(await teamCard(result.caseId)).toContain('Status: 📥 Received');
    expect(await boardLines()).toContain(`${result.reference} | Idea | ${IT} | 📥 Received | today | Alice`);
    await h.send(privateText(manager, '/whatsup'));
    expect(h.tg.lastTextTo(manager.id)).toContain(`${result.reference} | Idea | ${IT} | 📥 Received | today`);
    expect(await statusView(result.key)).toContain('Status: 📥 Received');
  });

  const REVIEWER_STATUSES = [
    { action: 'seen', text: null, shown: '👀 Seen', open: true },
    { action: 'prog', text: null, shown: '🛠 In progress', open: true },
    { action: 'impl', text: 'Linked from the menu.', shown: '✅ Implemented', open: false },
    { action: 'decl', text: 'Out of scope.', shown: '❌ Declined', open: false },
  ] as const;

  for (const { action, text, shown, open } of REVIEWER_STATUSES) {
    it(`shows ${shown} in the toast, push, card, board and status view`, async () => {
      const result = await submitCase(h, alice, { ...idea, anonymous: false });
      if (text) await act(h, manager, action, result.caseId, text);
      else await press(h, manager, action, result.caseId);
      if (!text) expect(answers().at(-1)).toBe(`Status set to ${shown}.`);

      const card = await teamCard(result.caseId);
      expect(card).toContain(`Status: ${shown}`);
      if (text) expect(card).toContain(`Last action: ${shown} by Rita`);

      const board = await boardLines();
      // Open: in the open list. Closed: in the closed section, without an age.
      if (open) expect(board).toContain(`${result.reference} | Idea | ${IT} | ${shown} | today | Alice`);
      else expect(board).toContain(`${result.reference} | Idea | ${IT} | ${shown} | Alice`);

      await elapse(h);
      expect(h.tg.lastTextTo(alice.id)).toContain(`Update on your case ${result.reference}: the status is now ${shown}.`);

      const view = await statusView(result.key);
      expect(view).toContain(`Status: ${shown}`);
      expect(view).toContain(`3 Oct: ${shown}`);
    });
  }

  it('shows two statuses in one combined push', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await press(h, manager, 'seen', result.caseId);
    await act(h, manager, 'decl', result.caseId, 'Out of scope.');
    await elapse(h);
    expect(h.tg.lastTextTo(alice.id)).toBe(
      `Updates on your case ${result.reference}:\n\n• Status: 👀 Seen\n\n• Status: ❌ Declined\n\nReason:\nOut of scope.\n\nUzSU Germany team`,
    );
  });

  it('shows ↩️ Withdrawn on the card and in the status view', async () => {
    const result = await submitCase(h, alice, { ...idea, anonymous: false });
    await h.send(privateText(alice, `/status ${result.key}`));
    await tap(h, alice, 'm:withdraw');
    await tap(h, alice, 'm:withdraw:yes');
    const card = await teamCard(result.caseId);
    expect(card).toContain('Status: ↩️ Withdrawn');
    expect(card).toContain('Last action: ↩️ Withdrawn');
    expect(await statusView(result.key)).toContain('Status: ↩️ Withdrawn');
  });
});

describe('copy key button', () => {
  for (const anonymous of [false, true]) {
    it(`carries the exact access key on the ${anonymous ? 'anonymous' : 'named'} confirmation`, async () => {
      const result = await submitCase(h, alice, { ...idea, anonymous });
      const confirmation = h.tg
        .messagesTo(alice.id)
        .filter((m) => plainText(String(m.payload.text)).includes(`case ${result.reference} was sent.`));
      expect(confirmation).toHaveLength(1);
      expect(String(confirmation[0]!.payload.text)).toContain(`<code>${result.key}</code>`);
      expect(confirmation[0]!.payload.reply_markup).toEqual({
        inline_keyboard: [[{ text: '📋 Copy key', copy_text: { text: result.key } }]],
      });
      // The key never reaches the logs.
      expect(h.logs.join('')).not.toContain(result.key);
    });
  }
});
