import type { CaseEventRecord } from '../domain/domain.types';
import type { REVIEWER_ACTIONS } from './delivery';
import type { Schedule } from '../scheduler.types';
export interface PushTiming {
  delayMs: number;
  schedule: Schedule;
}

export type ReviewerAction = keyof typeof REVIEWER_ACTIONS;

export interface BatchResult {
  cards: number;
  copies: number;
  notices: number;
  additions: number;
  withdrawals: number;
  pushes: number;
  refreshes: number;
  failures: number;
}

export interface RefreshResult {
  failedChatIds: number[];
}

export type CardRefreshedListener = (caseId: string, chatId: number) => void;

export interface CardPlace {
  chatId: number;
  threadId: number | null;
}

export interface MessagePlace extends CardPlace {
  messageId: number;
}

export interface TeamCardView {
  text: string;
  live: MessagePlace | null;
}

export interface PostEventOptions {
  excludeChatId?: number;
}

export interface SyncOptions {
  chatId?: number;
}

export interface PostingOrderOptions {
  chatId?: number;
  onlyChat?: boolean;
}

export interface PostedCounts {
  cards: number;
  notices: number;
}

export interface SettleResult extends PostedCounts {
  failed: boolean;
}

export interface SyncResult extends SettleResult {
  refreshes: number;
}

export interface DrainResult {
  sent: number;
  failed: boolean;
}

export interface EditResult {
  failedChatIds: number[];
  edited: number;
}

export interface PushDispatchResult {
  pushes: number;
  failures: number;
}

export interface PushMessage {
  text: string;
  events: CaseEventRecord[];
}
