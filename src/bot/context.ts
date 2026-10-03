import type { Context, SessionFlavor } from 'grammy';
import type { CaseType, Sentiment } from '../domain/types';

export type Step =
  | 'idle'
  | 'choose_type'
  | 'choose_department'
  | 'choose_region'
  | 'choose_route'
  | 'choose_identity'
  | 'confirm_anonymous'
  | 'choose_sentiment'
  | 'enter_body'
  | 'enter_solution'
  | 'preview'
  | 'awaiting_key'
  | 'enter_addition'
  | 'confirm_withdraw';

/** A case being composed. Lives only in in-memory session storage. */
export interface Draft {
  type?: CaseType;
  department?: string;
  region?: string;
  routeKey?: string;
  anonymous?: boolean;
  sentiment?: Sentiment;
  body?: string;
  solution?: string;
}

export interface SessionData {
  step: Step;
  draft: Draft;
  /** Case opened with /status in this chat, for "Add detail" and "Withdraw". */
  statusCaseId: string | null;
}

export type BotContext = Context & SessionFlavor<SessionData>;

export function initialSession(): SessionData {
  return { step: 'idle', draft: {}, statusCaseId: null };
}
