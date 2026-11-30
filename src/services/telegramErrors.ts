import { GrammyError } from 'grammy';

export function isNotModified(error: unknown): boolean {
  return error instanceof GrammyError && /not modified/i.test(error.description);
}

/** The message was deleted, or Telegram no longer lets the bot edit it. */
export function isMessageGone(error: unknown): boolean {
  return (
    error instanceof GrammyError &&
    error.error_code === 400 &&
    /message to edit not found|message can't be edited/i.test(error.description)
  );
}

/** Retrying cannot help: the message is gone, or the bot may no longer write to the chat (403). */
export function isGoneForGood(error: unknown): boolean {
  return isMessageGone(error) || (error instanceof GrammyError && error.error_code === 403);
}
