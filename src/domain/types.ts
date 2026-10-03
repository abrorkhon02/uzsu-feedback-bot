// Domain types shared by the store, the services and the bot. They mirror
// prisma/schema.prisma but stay independent of the generated client so the
// bot can be tested against an in-memory store.

export const CASE_TYPES = ['IDEA', 'FEEDBACK', 'PERSON', 'COMPLIANCE'] as const;
export type CaseType = (typeof CASE_TYPES)[number];

export const CASE_STATUSES = [
  'RECEIVED',
  'SEEN',
  'IN_PROGRESS',
  'IMPLEMENTED',
  'DECLINED',
  'WITHDRAWN',
] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];

export type Sentiment = 'POSITIVE' | 'NEGATIVE';

export type CaseEventKind =
  | 'STATUS_CHANGE'
  | 'PUBLIC_REPLY'
  | 'INTERNAL_NOTE'
  | 'SUBMITTER_ADDITION'
  | 'WITHDRAWN';

/** Calendar date in Europe/Berlin, formatted YYYY-MM-DD. */
export type IsoDate = string;

export interface SubmitterIdentity {
  telegramUserId: number;
  chatId: number;
  username: string | null;
  displayName: string;
}

export interface CardLocation {
  chatId: number;
  threadId: number | null;
  messageId: number;
}

export interface CaseRecord {
  id: string;
  reference: string;
  anonymous: boolean;
  type: CaseType;
  department: string | null;
  region: string | null;
  sentiment: Sentiment | null;
  status: CaseStatus;
  body: string;
  solution: string | null;
  routeKey: string;
  submittedOn: IsoDate;
  /** Full submission time. Always null for anonymous cases. */
  submittedAt: Date | null;
  closedOn: IsoDate | null;
  deliveryPending: boolean;
  card: CardLocation | null;
  /** Always null for anonymous cases. */
  submitter: SubmitterIdentity | null;
}

export interface CaseEventRecord {
  id: string;
  caseId: string;
  /**
   * Position in the case history. Null while a pending anonymous submitter
   * action waits for the hourly batch, which assigns it.
   */
  seq: number | null;
  /** Order among the case's pending anonymous actions; null otherwise. */
  pendingOrder: number | null;
  kind: CaseEventKind;
  text: string | null;
  fromStatus: CaseStatus | null;
  toStatus: CaseStatus | null;
  actorReviewerId: number | null;
  occurredOn: IsoDate;
  /** Null for submitter actions on anonymous cases. */
  occurredAt: Date | null;
  deliveryPending: boolean;
  /** A withdrawal that arrived after the case had already closed. */
  superseded: boolean;
  /** A status change or public reply not yet pushed to a named submitter. */
  pushPending: boolean;
}

/** Data the member flow collects before a case is created. */
export interface CaseDraftInput {
  type: CaseType;
  department: string | null;
  region: string | null;
  sentiment: Sentiment | null;
  body: string;
  solution: string | null;
  routeKey: string;
}
