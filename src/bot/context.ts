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

// Links the chat to a case in memory, so it is kept as briefly as possible.
export interface StatusContext {
  caseId: string;
  expiresAt: number;
  messageId: number | null;
}

export interface SessionData {
  step: Step;
  draft: Draft;
  status: StatusContext | null;
  builderId: number | null;
  /** A button carrying another token belongs to an earlier flow and is stale, even on the same message. */
  draftToken: string | null;
}

export type BotContext = Context & SessionFlavor<SessionData>;

export const SESSION_TTL_MS = 6 * 60 * 60 * 1000;
export const STATUS_CONTEXT_TTL_MS = 10 * 60 * 1000;
export const SESSION_PURGE_INTERVAL_MS = 60 * 1000;

export function initialSession(): SessionData {
  return { step: 'idle', draft: {}, status: null, builderId: null, draftToken: null };
}

export function scrubSession(session: SessionData, now: number): void {
  if (session.status && session.status.expiresAt <= now) {
    session.status = null;
    if (session.step === 'enter_addition' || session.step === 'confirm_withdraw') session.step = 'idle';
  }
}
