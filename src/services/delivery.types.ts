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

export interface PostEventOptions {
  excludeChatId?: number;
}

export interface SyncOptions {
  chatId?: number;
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
