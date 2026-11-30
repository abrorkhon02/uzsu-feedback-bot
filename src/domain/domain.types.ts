
export type CaseType = 'IDEA' | 'FEEDBACK' | 'PERSON' | 'COMPLIANCE';

export type CaseStatus = 'RECEIVED' | 'SEEN' | 'IN_PROGRESS' | 'IMPLEMENTED' | 'DECLINED' | 'WITHDRAWN';

export type Sentiment = 'POSITIVE' | 'NEGATIVE';

export type CaseEventKind =
  | 'STATUS_CHANGE'
  | 'PUBLIC_REPLY'
  | 'INTERNAL_NOTE'
  | 'SUBMITTER_ADDITION'
  | 'WITHDRAWN';

export type IsoDate = string;

export interface SubmitterIdentity {
  telegramUserId: number;
  chatId: number;
  username: string | null;
  displayName: string;
}

/**
 * TEAM_CARD: the card in the team topic. SENSITIVE_CARD: the card of a
 * confidential case in the confidential group's topic. DM_CARD: one
 * reviewer's copy in their private chat.
 */
export type CardKind = 'TEAM_CARD' | 'SENSITIVE_CARD' | 'DM_CARD';

/** A copy in a group topic (the team topic or the confidential group), not a private chat. */
export const isGroupCard = (kind: CardKind): boolean => kind === 'TEAM_CARD' || kind === 'SENSITIVE_CARD';

export interface CardCopy {
  id: string;
  caseId: string;
  kind: CardKind;
  chatId: number;
  threadId: number | null;
  messageId: number | null;
  deliveryPending: boolean;
  refreshPending: boolean;
}

export interface NewCardCopy {
  id: string;
  kind: CardKind;
  chatId: number;
  threadId: number | null;
}

export interface CardNotice {
  id: string;
  cardId: string;
  eventId: string;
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
  /** Always null for anonymous cases. */
  submittedAt: Date | null;
  closedOn: IsoDate | null;
  deliveryPending: boolean;
  /** Always null for anonymous cases. */
  submitter: SubmitterIdentity | null;
}

export interface CaseEventRecord {
  id: string;
  caseId: string;
  seq: number;
  kind: CaseEventKind;
  text: string | null;
  fromStatus: CaseStatus | null;
  toStatus: CaseStatus | null;
  actorReviewerId: number | null;
  actorName: string | null;
  occurredOn: IsoDate;
  /** Null for submitter actions on anonymous cases. */
  occurredAt: Date | null;
  deliveryPending: boolean;
  pushPending: boolean;
}

export interface CaseDraftInput {
  type: CaseType;
  department: string | null;
  region: string | null;
  sentiment: Sentiment | null;
  body: string;
  solution: string | null;
  routeKey: string;
}

export type ReviewerTargetStatus = 'SEEN' | 'IN_PROGRESS' | 'IMPLEMENTED' | 'DECLINED';

export type TransitionCheck =
  | { ok: true }
  | { ok: false; reason: 'closed' | 'not_forward' | 'text_required' };

export type Clock = () => Date;

export interface CardPlace {
  chatId: number;
  threadId: number | null;
}

export interface MessagePlace extends CardPlace {
  messageId: number;
}
