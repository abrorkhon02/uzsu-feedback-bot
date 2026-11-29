// The membership check of the confidential group, as reads only. Shared by
// the bot's guard (src/services/sensitiveGuard.ts) and the read-only smoke
// check (src/smoke.ts), so this module makes no call that writes.

/** Member states that count as being in the group. */
const PRESENT = new Set(['member', 'administrator', 'creator']);

/** The two reads behind the membership check. */
export interface MemberReads {
  getChatMemberCount(chatId: number): Promise<number>;
  getChatMember(chatId: number, userId: number): Promise<{ status: string }>;
}

/** What a membership check found. Only the counts may be logged. */
export interface MembershipResult {
  ok: boolean;
  /** Members Telegram counts in the group, the bot included. */
  members: number;
  /** The reviewers plus the bot. */
  expected: number;
  /** Reviewers not found as member, administrator or creator. */
  missingReviewers: number;
  /** The ids of those reviewers, for the guard's private fallback; never logged. */
  absentReviewers: readonly number[];
}

/**
 * Whether the group holds exactly `reviewers` plus the bot: the member
 * count equals the number of reviewers plus one, and each reviewer is a
 * member, administrator or creator. Throws when Telegram refuses a read.
 * Shared by the guard and the smoke check.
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
