import { berlinDate, systemClock, type Clock } from '../domain/dates';
import {
  generateAccessKey as defaultAccessKey,
  generateReference as defaultReference,
  hashAccessKey,
  newId,
} from '../domain/keys';
import {
  canWithdraw,
  checkReviewerTransition,
  isOpen,
  type ReviewerTargetStatus,
} from '../domain/status';
import type {
  CaseDraftInput,
  CaseEventKind,
  CaseEventRecord,
  CaseRecord,
  SubmitterIdentity,
} from '../domain/types';
import {
  ReferenceTakenError,
  type CaseStore,
  type NewEventData,
  type WithdrawalOutcome,
} from '../store/types';

const MAX_REFERENCE_ATTEMPTS = 20;

export class ReferenceExhaustedError extends Error {
  override readonly name = 'ReferenceExhaustedError';
}

export interface CaseServiceOptions {
  clock?: Clock;
  generateReference?: () => string;
  generateAccessKey?: () => string;
}

export type ReviewerFailure = 'missing' | 'closed' | 'not_forward' | 'text_required' | 'conflict';
export type SubmitterFailure = 'closed' | 'withdrawal_pending';

/**
 * Case operations without any Telegram concerns. Every submitter action on
 * an anonymous case is stored with a date only and marked for the hourly
 * batch; nothing about the sender is ever passed in.
 */
export class CaseService {
  private readonly clock: Clock;
  private readonly makeReference: () => string;
  private readonly makeAccessKey: () => string;

  constructor(
    readonly store: CaseStore,
    options: CaseServiceOptions = {},
  ) {
    this.clock = options.clock ?? systemClock;
    this.makeReference = options.generateReference ?? defaultReference;
    this.makeAccessKey = options.generateAccessKey ?? defaultAccessKey;
  }

  /**
   * Creates a case. `submitter` is null for an anonymous case, and then no
   * identity and no time of day reach the store.
   */
  async createCase(
    draft: CaseDraftInput,
    submitter: SubmitterIdentity | null,
  ): Promise<{ record: CaseRecord; accessKey: string }> {
    const now = this.clock();
    const anonymous = submitter === null;
    const accessKey = this.makeAccessKey();
    const accessKeyHash = hashAccessKey(accessKey);
    if (!accessKeyHash) throw new Error('generated access key is malformed');

    for (let attempt = 0; attempt < MAX_REFERENCE_ATTEMPTS; attempt += 1) {
      try {
        const record = await this.store.insertCase({
          ...draft,
          id: newId(),
          reference: this.makeReference(),
          accessKeyHash,
          anonymous,
          submittedOn: berlinDate(now),
          submittedAt: anonymous ? null : now,
          // Named cases are posted right away and marked delivered on
          // success; the flag lets the batch retry a failed post.
          deliveryPending: true,
          submitter: submitter ? { ...submitter, id: newId() } : null,
        });
        return { record, accessKey };
      } catch (error) {
        if (error instanceof ReferenceTakenError) continue;
        throw error;
      }
    }
    throw new ReferenceExhaustedError('no free reference found');
  }

  async findByAccessKey(key: string): Promise<CaseRecord | null> {
    const hash = hashAccessKey(key);
    return hash ? this.store.findCaseByAccessKeyHash(hash) : null;
  }

  findById(id: string): Promise<CaseRecord | null> {
    return this.store.findCaseById(id);
  }

  findByReference(reference: string): Promise<CaseRecord | null> {
    return this.store.findCaseByReference(reference);
  }

  listEvents(caseId: string): Promise<CaseEventRecord[]> {
    return this.store.listEvents(caseId);
  }

  /** Submitter event: date only for anonymous cases, full time otherwise. */
  private submitterEvent(
    record: CaseRecord,
    kind: CaseEventKind,
    text: string | null,
    extra: Partial<NewEventData> = {},
  ): NewEventData {
    const now = this.clock();
    return {
      id: newId(),
      kind,
      text,
      fromStatus: null,
      toStatus: null,
      actorReviewerId: null,
      occurredOn: berlinDate(now),
      occurredAt: record.anonymous ? null : now,
      deliveryPending: true,
      // An anonymous action gets its place in the history only when the
      // batch delivers it.
      deferSeq: record.anonymous,
      pushPending: false,
      ...extra,
    };
  }

  /**
   * Reviewer event: full time and the reviewer's id. Status changes and
   * public replies on a named case are flagged for the push to the
   * submitter, which the batch retries until it succeeds.
   */
  private reviewerEvent(
    record: CaseRecord,
    kind: CaseEventKind,
    actorReviewerId: number,
    text: string | null,
    extra: Partial<NewEventData> = {},
  ): NewEventData {
    const now = this.clock();
    return {
      id: newId(),
      kind,
      text,
      fromStatus: null,
      toStatus: null,
      actorReviewerId,
      occurredOn: berlinDate(now),
      occurredAt: now,
      deliveryPending: false,
      deferSeq: false,
      pushPending: !record.anonymous && (kind === 'STATUS_CHANGE' || kind === 'PUBLIC_REPLY'),
      ...extra,
    };
  }

  async hasPendingWithdrawal(caseId: string): Promise<boolean> {
    const events = await this.store.listEvents(caseId);
    return events.some((e) => e.kind === 'WITHDRAWN' && e.deliveryPending);
  }

  async addDetail(
    caseId: string,
    text: string,
  ): Promise<{ ok: true; record: CaseRecord; event: CaseEventRecord } | { ok: false; reason: SubmitterFailure }> {
    const record = await this.store.findCaseById(caseId);
    if (!record || !isOpen(record.status)) return { ok: false, reason: 'closed' };
    if (await this.hasPendingWithdrawal(caseId)) return { ok: false, reason: 'withdrawal_pending' };
    const event = await this.store.appendEvent(
      caseId,
      this.submitterEvent(record, 'SUBMITTER_ADDITION', text),
    );
    return { ok: true, record, event };
  }

  /**
   * Withdraws a case. A named case changes status immediately. An anonymous
   * case only records the request; the hourly batch applies it, so reviewers
   * never learn the time of the submitter's action.
   */
  async requestWithdraw(
    caseId: string,
  ): Promise<
    | { ok: true; applied: boolean; record: CaseRecord; event: CaseEventRecord }
    | { ok: false; reason: SubmitterFailure }
  > {
    const record = await this.store.findCaseById(caseId);
    if (!record || !canWithdraw(record.status)) return { ok: false, reason: 'closed' };
    if (await this.hasPendingWithdrawal(caseId)) return { ok: false, reason: 'withdrawal_pending' };

    if (record.anonymous) {
      const event = await this.store.appendEvent(caseId, this.submitterEvent(record, 'WITHDRAWN', null));
      return { ok: true, applied: false, record, event };
    }
    const event = await this.store.transitionWithEvent(
      caseId,
      record.status,
      'WITHDRAWN',
      berlinDate(this.clock()),
      this.submitterEvent(record, 'WITHDRAWN', null, {
        fromStatus: record.status,
        toStatus: 'WITHDRAWN',
        deferSeq: false,
      }),
    );
    if (!event) return { ok: false, reason: 'closed' };
    return { ok: true, applied: true, record: { ...record, status: 'WITHDRAWN' }, event };
  }

  /**
   * Settles a pending withdrawal at batch time: applied from any open
   * status, or recorded as superseded when the case already closed.
   */
  settleWithdrawal(eventId: string): Promise<WithdrawalOutcome> {
    return this.store.settleWithdrawal(eventId, berlinDate(this.clock()));
  }

  async reviewerSetStatus(
    caseId: string,
    to: ReviewerTargetStatus,
    actorReviewerId: number,
    text: string | null,
  ): Promise<
    { ok: true; record: CaseRecord; event: CaseEventRecord } | { ok: false; reason: ReviewerFailure }
  > {
    const record = await this.store.findCaseById(caseId);
    if (!record) return { ok: false, reason: 'missing' };
    const check = checkReviewerTransition(record.status, to, text);
    if (!check.ok) return { ok: false, reason: check.reason };
    const closing = to === 'IMPLEMENTED' || to === 'DECLINED';
    const event = await this.store.transitionWithEvent(
      caseId,
      record.status,
      to,
      closing ? berlinDate(this.clock()) : null,
      this.reviewerEvent(record, 'STATUS_CHANGE', actorReviewerId, closing ? text : null, {
        fromStatus: record.status,
        toStatus: to,
      }),
    );
    if (!event) return { ok: false, reason: 'conflict' };
    return { ok: true, record: { ...record, status: to }, event };
  }

  async reviewerReply(
    caseId: string,
    actorReviewerId: number,
    text: string,
    kind: 'PUBLIC_REPLY' | 'INTERNAL_NOTE',
  ): Promise<{ ok: true; record: CaseRecord; event: CaseEventRecord } | { ok: false; reason: 'missing' }> {
    const record = await this.store.findCaseById(caseId);
    if (!record) return { ok: false, reason: 'missing' };
    const event = await this.store.appendEvent(caseId, this.reviewerEvent(record, kind, actorReviewerId, text));
    return { ok: true, record, event };
  }
}
