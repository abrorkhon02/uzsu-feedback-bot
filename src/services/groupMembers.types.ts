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
