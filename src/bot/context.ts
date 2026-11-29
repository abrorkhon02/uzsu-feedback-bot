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

/**
 * The case opened with /status in this chat, for "Add detail" and
 * "Withdraw". It links the chat to a case in memory, so it is kept as
 * briefly as possible: cleared when the action finishes, on /cancel and
 * /start, and after STATUS_CONTEXT_TTL_MS.
 */
export interface StatusContext {
  caseId: string;
  expiresAt: number;
  /** The status view message whose buttons act on this case. */
  messageId: number | null;
}

export interface SessionData {
  step: Step;
  draft: Draft;
  status: StatusContext | null;
  /**
   * The one bot message that carries the current flow's buttons (the case
   * builder, a text prompt, or the withdrawal question). A button counts
   * only on this message; any other is stale.
   */
  builderId: number | null;
  /**
   * Token of the current flow, carried by every builder button after a "#".
   * A button with another token belongs to an earlier flow and is stale,
   * even when the flow reused the same message.
   */
  draftToken: string | null;
}

export type BotContext = Context & SessionFlavor<SessionData>;

/** Idle sessions (drafts in progress) are dropped after this long. */
export const SESSION_TTL_MS = 6 * 60 * 60 * 1000;
/** The /status context expires after this long. */
export const STATUS_CONTEXT_TTL_MS = 10 * 60 * 1000;
/** How often the session storage purges expired data. */
export const SESSION_PURGE_INTERVAL_MS = 60 * 1000;

export function initialSession(): SessionData {
  return { step: 'idle', draft: {}, status: null, builderId: null, draftToken: null };
}

/** Clears an expired status context, and its step, in place. */
export function scrubSession(session: SessionData, now: number): void {
  if (session.status && session.status.expiresAt <= now) {
    session.status = null;
    if (session.step === 'enter_addition' || session.step === 'confirm_withdraw') session.step = 'idle';
  }
}
