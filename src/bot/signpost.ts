import { Composer, InlineKeyboard } from 'grammy';
import type { CommandScope } from './profile.types';
import type { BotContext } from './context.types';
import type { RetireDeps } from './signpost.types';
import { privateMenus } from './profile';
import { GLOBAL_ROUTE, SENSITIVE_ROUTE, TEAM_ROUTE, workGroups } from '../config';
import { handover } from '../copy/handover';
import { berlinDate } from '../domain/dates';
import { logError } from '../logger';
import type { Logger } from '../logger.types';
import { isNotModified } from '../services/telegramErrors';

/** Runs one step. A failure is logged by name and code and never stops the next step. */
async function attempt(logger: Logger, event: string, step: () => Promise<unknown>): Promise<boolean> {
  try {
    await step();
    return true;
  } catch (error) {
    if (isNotModified(error)) return true;
    logError(logger, error, event);
    return false;
  }
}

/** All the bot answers once feedback has moved to the bot `username`. */
export function signpostComposer(username: string, logger: Logger): Composer<BotContext> {
  const composer = new Composer<BotContext>();
  const open = new InlineKeyboard().url(handover.open, `https://t.me/${username}?start=feedback`);

  composer.chatType('private').on('message', (ctx) => ctx.reply(handover.moved, { reply_markup: open }));

  composer.on('callback_query', async (ctx) => {
    await attempt(logger, 'handover_toast_failed', () => ctx.answerCallbackQuery({ text: handover.caseMoved }));
    await attempt(logger, 'handover_buttons_failed', async () => ctx.editMessageReplyMarkup());
  });

  return composer;
}

/**
 * Takes the buttons off every stored card, turns each board into a notice
 * and leaves only /start in the command menus and the way to Rais in the bot's
 * profile. It sends no message, so a
 * restart may repeat it. It never throws.
 */
export async function retireOldMessages({ api, routing, store, settings, logger, clock }: RetireDeps): Promise<void> {
  for (const { chatId } of workGroups(routing)) {
    await attempt(logger, 'handover_board_failed', async () => {
      const board = await settings.board(chatId);
      if (!board) return;
      // The edit passes the confidential group's guard, unpinning alone would not.
      const edited = await attempt(logger, 'handover_board_failed', () =>
        api.editMessageText(chatId, board.messageId, handover.board),
      );
      if (edited) await api.unpinChatMessage(chatId, board.messageId);
    });
  }

  await attempt(logger, 'handover_cards_failed', async () => {
    const cases = await store.listClosedOnOrBefore(berlinDate(clock()));
    for (const route of [TEAM_ROUTE, SENSITIVE_ROUTE, GLOBAL_ROUTE]) cases.push(...(await store.listOpenCases(route)));
    for (const { id } of cases) {
      for (const { chatId, messageId } of await store.listCards(id)) {
        if (messageId === null) continue;
        await attempt(logger, 'handover_card_failed', () => api.editMessageReplyMarkup(chatId, messageId));
      }
    }
  });

  const oldMenus: CommandScope[] = [
    ...workGroups(routing).flatMap(({ chatId }): CommandScope[] => [
      { type: 'chat', chat_id: chatId },
      { type: 'chat_administrators', chat_id: chatId },
    ]),
    ...privateMenus(routing).map(({ chatId }): CommandScope => ({ type: 'chat', chat_id: chatId })),
  ];
  for (const scope of oldMenus) {
    await attempt(logger, 'handover_commands_failed', () => api.deleteMyCommands({ scope }));
  }
  await attempt(logger, 'handover_commands_failed', () =>
    api.setMyCommands([handover.startCommand], { scope: { type: 'all_private_chats' } }),
  );
  await attempt(logger, 'handover_profile_failed', () => api.setMyShortDescription(handover.board));
  await attempt(logger, 'handover_profile_failed', () => api.setMyDescription(handover.moved));
}
