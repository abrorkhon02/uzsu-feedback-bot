import { describe, expect, it } from 'vitest';
import {
  availableReviewerTargets,
  canWithdraw,
  checkReviewerTransition,
  requiresText,
} from '../../src/domain/status';
import type { CaseStatus } from '../../src/domain/domain.types';

const EVERY_STATUS: Record<CaseStatus, true> = {
  RECEIVED: true,
  SEEN: true,
  IN_PROGRESS: true,
  IMPLEMENTED: true,
  DECLINED: true,
  WITHDRAWN: true,
};
const CASE_STATUSES = Object.keys(EVERY_STATUS) as CaseStatus[];

describe('status transitions', () => {
  it('follows RECEIVED -> SEEN -> IN_PROGRESS -> IMPLEMENTED | DECLINED', () => {
    expect(checkReviewerTransition('RECEIVED', 'SEEN')).toEqual({ ok: true });
    expect(checkReviewerTransition('SEEN', 'IN_PROGRESS')).toEqual({ ok: true });
    expect(checkReviewerTransition('IN_PROGRESS', 'IMPLEMENTED', 'Done')).toEqual({ ok: true });
    expect(checkReviewerTransition('IN_PROGRESS', 'DECLINED', 'Out of scope')).toEqual({ ok: true });
  });

  it('allows skipping forward but never moving back or sideways', () => {
    expect(checkReviewerTransition('RECEIVED', 'IN_PROGRESS')).toEqual({ ok: true });
    expect(checkReviewerTransition('RECEIVED', 'DECLINED', 'Spam')).toEqual({ ok: true });
    expect(checkReviewerTransition('IN_PROGRESS', 'SEEN')).toEqual({ ok: false, reason: 'not_forward' });
    expect(checkReviewerTransition('SEEN', 'SEEN')).toEqual({ ok: false, reason: 'not_forward' });
  });

  it('requires a result for IMPLEMENTED and a reason for DECLINED', () => {
    expect(requiresText('IMPLEMENTED')).toBe(true);
    expect(requiresText('DECLINED')).toBe(true);
    expect(requiresText('SEEN')).toBe(false);
    expect(checkReviewerTransition('SEEN', 'IMPLEMENTED')).toEqual({ ok: false, reason: 'text_required' });
    expect(checkReviewerTransition('SEEN', 'DECLINED', '   ')).toEqual({ ok: false, reason: 'text_required' });
    expect(checkReviewerTransition('SEEN', 'DECLINED', null)).toEqual({ ok: false, reason: 'text_required' });
  });

  it('treats closed statuses as terminal', () => {
    for (const from of ['IMPLEMENTED', 'DECLINED', 'WITHDRAWN'] as const) {
      expect(checkReviewerTransition(from, 'SEEN')).toEqual({ ok: false, reason: 'closed' });
      expect(checkReviewerTransition(from, 'DECLINED', 'x')).toEqual({ ok: false, reason: 'closed' });
      expect(availableReviewerTargets(from)).toEqual([]);
    }
  });

  it('allows WITHDRAWN only from open statuses', () => {
    const allowed = CASE_STATUSES.filter(canWithdraw);
    expect(allowed).toEqual(['RECEIVED', 'SEEN', 'IN_PROGRESS']);
  });

  it('lists the reachable reviewer targets for card buttons', () => {
    expect(availableReviewerTargets('RECEIVED')).toEqual(['SEEN', 'IN_PROGRESS', 'IMPLEMENTED', 'DECLINED']);
    expect(availableReviewerTargets('SEEN')).toEqual(['IN_PROGRESS', 'IMPLEMENTED', 'DECLINED']);
    expect(availableReviewerTargets('IN_PROGRESS')).toEqual(['IMPLEMENTED', 'DECLINED']);
  });
});
