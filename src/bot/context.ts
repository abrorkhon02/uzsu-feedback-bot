import type { SessionData } from './context.types';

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
