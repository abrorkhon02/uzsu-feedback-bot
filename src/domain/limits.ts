export const MAX_MEMBER_TEXT = 1200;
export const MAX_REVIEWER_TEXT = 800;
export const DAILY_CASE_LIMIT = 5;

/**
 * Details a submitter may add to one case per Berlin calendar day. Every
 * detail is posted to the reviewers at once, so without a cap the daily case
 * limit could be bypassed by flooding an open case. Counted from the stored
 * event dates, so no identity is involved.
 */
export const DAILY_ADDITION_LIMIT = 10;
