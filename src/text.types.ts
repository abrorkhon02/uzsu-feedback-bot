import type { MessagePlace } from './domain/domain.types';

export type Sleep = (ms: number) => Promise<void>;

export interface RetryOptions {
  delaysMs: number[];
  sleep: Sleep;
  onFailure: (error: unknown, attempt: number) => void;
}

/**
 * Where a message naming a case goes, which decides how the reference is
 * linked (caseRef):
 * - private: a private chat; the bot deep link (?start=case_<REF>);
 * - group: a group topic the bot works in (the team chat, or the
 *   confidential group); the case's live card message in that same chat,
 *   so a tap stays in the group, or plain text when there is none (held by
 *   a nap, pending, or a card that lives in another chat);
 * - card: the card itself; plain text.
 */
export type RefTarget =
  | { kind: 'private' }
  | { kind: 'group'; chatId: number; card: MessagePlace | null }
  | { kind: 'card' };
