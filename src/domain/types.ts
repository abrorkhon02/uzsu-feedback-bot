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

/** TEAM_CARD: the card in the team topic. DM_CARD: one reviewer's copy. */
export type CardKind = 'TEAM_CARD' | 'DM_CARD';

/** One Telegram copy of a case card. */
export interface CardCopy {
  id: string;
  caseId: string;
  kind: CardKind;
  /** Team chat id, or for DM_CARD the reviewer's private chat id. */
  chatId: number;
  threadId: number | null;
  /** Null while delivery is pending. */
  messageId: number | null;
  deliveryPending: boolean;
}

export interface NewCardCopy {
  id: string;
  kind: CardKind;
  chatId: number;
  threadId: number | null;
}

/**
 * A notice owed to one card copy about one released event: a detail the
 * submitter added, the withdrawal, or another reviewer's action.
 */
export interface CardNotice {
  id: string;
  cardId: string;
  eventId: string;
  /** First name of the acting reviewer; null for submitter events. */
  actorName: string | null;
  deliveryPending: boolean;
}

export type NewCardNotice = Omit<CardNotice, 'deliveryPending'>;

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
  /** Not yet released to reviewers (an anonymous case until its batch). */
  deliveryPending: boolean;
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
