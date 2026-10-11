import type { Api } from 'grammy';
import type { Schedule } from '../scheduler.types';

export async function deleteQuietly(api: Api, chatId: number, messageId: number): Promise<void> {
  try {
    await api.deleteMessage(chatId, messageId);
  } catch {
    // Without delete rights, or after Telegram's 48-hour window, the message stays.
  }
}

/** A silent message that deletes itself after `ttl`. Throws when Telegram refuses it. */
export async function sendSelfDeleting(
  api: Api,
  schedule: Schedule,
  chatId: number,
  text: string,
  ttl: number,
  threadId?: number,
): Promise<void> {
  const sent = await api.sendMessage(chatId, text, {
    disable_notification: true,
    ...(threadId ? { message_thread_id: threadId } : {}),
  });
  schedule(() => void deleteQuietly(api, sent.chat.id, sent.message_id), ttl);
}
