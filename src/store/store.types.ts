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
} from '../domain/domain.types';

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

export interface CaseStore {
  insertCase(data: NewCaseData): Promise<CaseRecord>;
  findCaseById(id: string): Promise<CaseRecord | null>;
  findCaseByAccessKeyHash(hash: string): Promise<CaseRecord | null>;
  findCaseByReference(reference: string): Promise<CaseRecord | null>;

  /** Applies only while the case is still in `from`; null when the status had already changed. */
  transitionWithEvent(
    caseId: string,
    from: CaseStatus,
    to: CaseStatus,
    closedOn: IsoDate | null,
    event: NewEventData,
  ): Promise<CaseEventRecord | null>;

  appendEvent(caseId: string, event: NewEventData): Promise<CaseEventRecord>;
  listEvents(caseId: string): Promise<CaseEventRecord[]>;

  releaseCase(caseId: string, copies: NewCardCopy[]): Promise<boolean>;
  listCards(caseId: string): Promise<CardCopy[]>;
  /** The copies of one kind (a group card kind) of several cases, in one query. */
  listGroupCards(kind: CardKind, caseIds: string[]): Promise<CardCopy[]>;
  addCards(caseId: string, copies: NewCardCopy[]): Promise<void>;
  removeCard(copyId: string): Promise<void>;
  markCardDelivered(copyId: string, messageId: number, notices?: NewCardNotice[]): Promise<boolean>;
  setCardMessage(copyId: string, messageId: number, threadId: number | null, notices?: NewCardNotice[]): Promise<void>;
  queueNotices(notices: NewCardNotice[]): Promise<void>;
  listPendingNotices(cardId: string): Promise<CardNotice[]>;
  markNoticeDelivered(noticeId: string): Promise<boolean>;
  findCardByMessage(chatId: number, messageId: number): Promise<CardCopy | null>;
  markRefreshPending(caseId: string): Promise<void>;
  clearRefreshPending(copyId: string): Promise<void>;
  listCaseIdsWithPendingDelivery(): Promise<string[]>;
  countPendingDms(): Promise<PendingDmCounts>;

  listOpenCases(routeKey: string): Promise<CaseRecord[]>;

  listClosedSince(routeKey: string, since: IsoDate): Promise<CaseRecord[]>;
  countClosed(routeKey: string): Promise<ClosedCounts>;

  /** Anonymous cases have no submitter row, so they can never match. */
  listNamedCasesOf(telegramUserId: number, offset: number, limit: number): Promise<NamedCasesPage>;

  getSetting(key: string): Promise<string | null>;
  setSetting(key: string, value: string): Promise<void>;

  listPendingCaseIds(): Promise<string[]>;
  listPendingEvents(): Promise<CaseEventRecord[]>;
  markEventDelivered(eventId: string): Promise<void>;

  listPushPending(caseId?: string): Promise<CaseEventRecord[]>;
  clearPushPending(eventId: string): Promise<boolean>;

  listClosedOnOrBefore(cutoff: IsoDate): Promise<CaseRecord[]>;
  deleteClosedOnOrBefore(cutoff: IsoDate): Promise<number>;
}

export interface PendingDmCounts {
  cards: number;
  notices: number;
  reviewers: number;
}

export interface NamedCasesPage {
  total: number;
  records: CaseRecord[];
}
