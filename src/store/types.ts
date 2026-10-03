import type {
  CardLocation,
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
  occurredOn: IsoDate;
  occurredAt: Date | null;
  deliveryPending: boolean;
  /**
   * Leave seq unassigned until the batch delivers the event. Set for
   * submitter actions on anonymous cases only.
   */
  deferSeq: boolean;
  pushPending: boolean;
}

export type WithdrawalOutcome = 'applied' | 'superseded';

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
  /** History in order: events with seq first, then pending ones. */
  listEvents(caseId: string): Promise<CaseEventRecord[]>;

  /** Gives a pending event its seq, if it has none yet. */
  assignSeq(eventId: string): Promise<void>;

  /**
   * Settles a pending withdrawal at batch time, atomically: from any open
   * status the case becomes WITHDRAWN ('applied'); a case that already
   * closed keeps its status and the event is recorded as superseded and
   * delivered. An event that already has a seq was applied earlier and is
   * reported as 'applied' without further change.
   */
  settleWithdrawal(eventId: string, closedOn: IsoDate): Promise<WithdrawalOutcome>;

  setCard(caseId: string, card: CardLocation): Promise<void>;

  listPendingCaseIds(): Promise<string[]>;
  markCaseDelivered(caseId: string): Promise<void>;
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
