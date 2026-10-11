import type {
  CardCopy,
  CardKind,
  CardNotice,
  NewCardCopy,
  NewCardNotice,
  CaseEventKind,
  CaseEventRecord,
  CaseRecord,
  CaseStatus,
  CaseDraftInput,
  IsoDate,
  SubmitterIdentity,
} from '../domain/types';

export interface NewCaseData extends CaseDraftInput {
  id: string;
  reference: string;
  accessKeyHash: string;
  anonymous: boolean;
  submittedOn: IsoDate;
  /** Must be null when anonymous. */
  submittedAt: Date | null;
  deliveryPending: boolean;
  /** Must be null when anonymous. */
  submitter: (SubmitterIdentity & { id: string }) | null;
}

export interface NewEventData {
  id: string;
  kind: CaseEventKind;
  text: string | null;
  fromStatus: CaseStatus | null;
  toStatus: CaseStatus | null;
  actorReviewerId: number | null;
  actorName: string | null;
  occurredOn: IsoDate;
  occurredAt: Date | null;
  deliveryPending: boolean;
  pushPending: boolean;
}

export type ClosedCounts = Record<'IMPLEMENTED' | 'DECLINED' | 'WITHDRAWN', number>;

/** Thrown by insertCase when the public reference is already taken. */
export class ReferenceTakenError extends Error {
  override readonly name = 'ReferenceTakenError';
}

/**
 * Persistence boundary. Implemented by PrismaCaseStore in production and by
 * an in-memory store in the bot tests. Each method is atomic.
 */
export interface CaseStore {
  insertCase(data: NewCaseData): Promise<CaseRecord>;
  findCaseById(id: string): Promise<CaseRecord | null>;
  findCaseByAccessKeyHash(hash: string): Promise<CaseRecord | null>;
  findCaseByReference(reference: string): Promise<CaseRecord | null>;

  /**
   * Moves a case from `from` to `to` and appends `event`, only if the case
   * is still in `from`. Returns the stored event, or null when the status
   * had already changed.
   */
  transitionWithEvent(
    caseId: string,
    from: CaseStatus,
    to: CaseStatus,
    closedOn: IsoDate | null,
    event: NewEventData,
  ): Promise<CaseEventRecord | null>;

  appendEvent(caseId: string, event: NewEventData): Promise<CaseEventRecord>;
  /** History in seq order. */
  listEvents(caseId: string): Promise<CaseEventRecord[]>;

  /**
   * Releases a pending case to reviewers and creates its card copies, in
   * one transaction. False (and nothing created) when it was released already.
   */
  releaseCase(caseId: string, copies: NewCardCopy[]): Promise<boolean>;
  listCards(caseId: string): Promise<CardCopy[]>;
  /** The copies of one kind (a group card kind) of several cases, in one query. */
  listGroupCards(kind: CardKind, caseIds: string[]): Promise<CardCopy[]>;
  /** Adds copies to a released case (for example a reviewer added to config). */
  addCards(caseId: string, copies: NewCardCopy[]): Promise<void>;
  removeCard(copyId: string): Promise<void>;
  /**
   * Records delivery only if the copy is still pending, and queues `notices`
   * for it in the same transaction (the details added before a late
   * delivery). True when this call delivered it.
   */
  markCardDelivered(copyId: string, messageId: number, notices?: NewCardNotice[]): Promise<boolean>;
  /**
   * Points a delivered copy at a reposted message and, in the same
   * transaction, queues `notices` again as pending (sent before as replies
   * to the old message).
   */
  setCardMessage(copyId: string, messageId: number, threadId: number | null, notices?: NewCardNotice[]): Promise<void>;
  /**
   * Queues notices for delivered copies. A notice that exists already is
   * left as it is, or with `rearm` set to pending again (a reposted card).
   */
  queueNotices(notices: NewCardNotice[], options?: { rearm?: boolean }): Promise<void>;
  /** A copy's pending notices, in the order of their events. */
  listPendingNotices(cardId: string): Promise<CardNotice[]>;
  /** Records delivery only if the notice is still pending; true when it was. */
  markNoticeDelivered(noticeId: string): Promise<boolean>;
  /** The copy shown by a Telegram message, if any. */
  findCardByMessage(chatId: number, messageId: number): Promise<CardCopy | null>;
  /**
   * Marks every delivered copy of a case as not yet showing the current
   * state. Cleared per copy once Telegram accepts the edit.
   */
  markRefreshPending(caseId: string): Promise<void>;
  clearRefreshPending(copyId: string): Promise<void>;
  /** Released cases with a pending copy, a pending notice or a pending card refresh. */
  listCaseIdsWithPendingDelivery(): Promise<string[]>;
  /**
   * Pending reviewer DM copies and notices, and the number of reviewers
   * they belong to. Counts only.
   */
  countPendingDms(): Promise<{ cards: number; notices: number; reviewers: number }>;

  /**
   * Released open cases on one route, oldest first (by submission date,
   * then reference).
   */
  listOpenCases(routeKey: string): Promise<CaseRecord[]>;

  /**
   * Released cases on one route closed on or after `since`, newest close
   * first (by close date, then reference).
   */
  listClosedSince(routeKey: string, since: IsoDate): Promise<CaseRecord[]>;
  /** Released closed cases on one route, counted per closed status. */
  countClosed(routeKey: string): Promise<ClosedCounts>;

  /**
   * One page of the NAMED cases whose submitter has this Telegram user id,
   * newest first (by submission time, then reference), and their total.
   * Anonymous cases have no submitter row, so they can never match.
   */
  listNamedCasesOf(telegramUserId: number, offset: number, limit: number): Promise<{ total: number; records: CaseRecord[] }>;

  /** A bot-wide setting, or null when it was never set. */
  getSetting(key: string): Promise<string | null>;
  setSetting(key: string, value: string): Promise<void>;

  /** Cases not yet released to reviewers because their delivery failed. */
  listPendingCaseIds(): Promise<string[]>;
  /** Submitter events whose fan-out to the card copies failed, in seq order per case. */
  listPendingEvents(): Promise<CaseEventRecord[]>;
  markEventDelivered(eventId: string): Promise<void>;

  /** Events awaiting a push, all or for one case, in seq order per case. */
  listPushPending(caseId?: string): Promise<CaseEventRecord[]>;
  /** Clears the push flag only if it is still set; true when it was. */
  clearPushPending(eventId: string): Promise<boolean>;

  /** Closed cases with closedOn on or before the cutoff. */
  listClosedOnOrBefore(cutoff: IsoDate): Promise<CaseRecord[]>;
  /** Deletes closed cases with closedOn on or before the cutoff. */
  deleteClosedOnOrBefore(cutoff: IsoDate): Promise<number>;
}
