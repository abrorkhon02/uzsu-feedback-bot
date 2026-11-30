// The membership check of the confidential group, as reads only. Shared by
// the bot's guard (src/services/sensitiveGuard.ts) and the read-only smoke
// check (src/smoke.ts), so this module makes no call that writes.

import type { MemberReads, MembershipResult } from './groupMembers.types';

const PRESENT = new Set(['member', 'administrator', 'creator']);

/**
 * Whether the group holds exactly `reviewers` plus the bot: the member
 * count equals the number of reviewers plus one, and each reviewer is a
 * member, administrator or creator. Throws when Telegram refuses a read.
 */
export async function checkGroupMembers(api: MemberReads, chatId: number, reviewers: readonly number[]): Promise<MembershipResult> {
  const expected = reviewers.length + 1;
  const members = await api.getChatMemberCount(chatId);
  const absentReviewers: number[] = [];
  for (const id of reviewers) {
    const member = await api.getChatMember(chatId, id);
    if (!PRESENT.has(member.status)) absentReviewers.push(id);
  }
  const missingReviewers = absentReviewers.length;
  return { ok: members === expected && missingReviewers === 0, members, expected, missingReviewers, absentReviewers };
}
