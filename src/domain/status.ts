import type { CaseStatus } from './types';

export const OPEN_STATUSES: readonly CaseStatus[] = ['RECEIVED', 'SEEN', 'IN_PROGRESS'];
export const CLOSED_STATUSES: readonly CaseStatus[] = ['IMPLEMENTED', 'DECLINED', 'WITHDRAWN'];

export type ReviewerTargetStatus = 'SEEN' | 'IN_PROGRESS' | 'IMPLEMENTED' | 'DECLINED';
const REVIEWER_TARGETS: readonly ReviewerTargetStatus[] = [
  'SEEN',
  'IN_PROGRESS',
  'IMPLEMENTED',
  'DECLINED',
];

const ORDER: Record<CaseStatus, number> = {
  RECEIVED: 0,
  SEEN: 1,
  IN_PROGRESS: 2,
  IMPLEMENTED: 3,
  DECLINED: 3,
  WITHDRAWN: 3,
};

export function isOpen(status: CaseStatus): boolean {
  return OPEN_STATUSES.includes(status);
}

export function requiresText(target: CaseStatus): boolean {
  return target === 'IMPLEMENTED' || target === 'DECLINED';
}

export type TransitionCheck =
  | { ok: true }
  | { ok: false; reason: 'closed' | 'not_forward' | 'text_required' };

export function checkReviewerTransition(
  from: CaseStatus,
  to: ReviewerTargetStatus,
  text?: string | null,
): TransitionCheck {
  if (!isOpen(from)) return { ok: false, reason: 'closed' };
  if (ORDER[to] <= ORDER[from]) return { ok: false, reason: 'not_forward' };
  if (requiresText(to) && !(text && text.trim().length > 0)) {
    return { ok: false, reason: 'text_required' };
  }
  return { ok: true };
}

export function availableReviewerTargets(from: CaseStatus): ReviewerTargetStatus[] {
  return REVIEWER_TARGETS.filter((to) => {
    const check = checkReviewerTransition(from, to, 'x');
    return check.ok;
  });
}

export function canWithdraw(from: CaseStatus): boolean {
  return isOpen(from);
}
