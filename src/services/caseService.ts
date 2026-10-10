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
import { ReferenceTakenError, type CaseStore, type NewEventData } from '../store/types';

const MAX_REFERENCE_ATTEMPTS = 20;

export class ReferenceExhaustedError extends Error {
  override readonly name = 'ReferenceExhaustedError';
}

export interface CaseServiceOptions {
  clock?: Clock;
  generateReference?: () => string;
  generateAccessKey?: () => string;
}

const DUPLICATE_WINDOW_MS = 2 * 60 * 1000;

/**
 * Details a submitter may add to one case per Berlin calendar day. Every
 * detail is posted to the reviewers at once, so without a cap the daily case
 * limit could be bypassed by flooding an open case. Counted from the stored
 * event dates, so no identity is involved.
 */
export const DAILY_ADDITION_LIMIT = 10;

export type ReviewerFailure = 'missing' | 'closed' | 'not_forward' | 'text_required' | 'conflict';
export type SubmitterFailure = 'closed' | 'limit';

export interface ReviewerActor {
  id: number;
  name: string;
}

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

  /** `submitter` is null for an anonymous case: then no identity and no time of day reach the store. */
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

  /** Anonymous cases get a date only, never a time of day. */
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
      actorName: null,
      occurredOn: berlinDate(now),
      occurredAt: record.anonymous ? null : now,
      deliveryPending: true,
      pushPending: false,
      ...extra,
    };
  }

  private reviewerEvent(
    record: CaseRecord,
    kind: CaseEventKind,
    actor: ReviewerActor,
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
      actorReviewerId: actor.id,
      actorName: actor.name.slice(0, 64),
      occurredOn: berlinDate(now),
      occurredAt: now,
      deliveryPending: false,
      pushPending: !record.anonymous && (kind === 'STATUS_CHANGE' || kind === 'PUBLIC_REPLY'),
      ...extra,
    };
  }

  async addDetail(
    caseId: string,
    text: string,
  ): Promise<{ ok: true; record: CaseRecord; event: CaseEventRecord } | { ok: false; reason: SubmitterFailure }> {
    const record = await this.store.findCaseById(caseId);
    if (!record || !isOpen(record.status)) return { ok: false, reason: 'closed' };
    const today = berlinDate(this.clock());
    const addedToday = (await this.store.listEvents(caseId)).filter(
      (e) => e.kind === 'SUBMITTER_ADDITION' && e.occurredOn === today,
    ).length;
    if (addedToday >= DAILY_ADDITION_LIMIT) return { ok: false, reason: 'limit' };
    const event = await this.store.appendEvent(
      caseId,
      this.submitterEvent(record, 'SUBMITTER_ADDITION', text),
    );
    return { ok: true, record, event };
  }

  /** Applies only if the status is still the one read, so a concurrent reviewer action wins cleanly. */
  async requestWithdraw(
    caseId: string,
  ): Promise<{ ok: true; record: CaseRecord; event: CaseEventRecord } | { ok: false; reason: SubmitterFailure }> {
    const record = await this.store.findCaseById(caseId);
    if (!record || !canWithdraw(record.status)) return { ok: false, reason: 'closed' };
    const event = await this.store.transitionWithEvent(
      caseId,
      record.status,
      'WITHDRAWN',
      berlinDate(this.clock()),
      this.submitterEvent(record, 'WITHDRAWN', null, { fromStatus: record.status, toStatus: 'WITHDRAWN' }),
    );
    if (!event) return { ok: false, reason: 'closed' };
    return { ok: true, record: { ...record, status: 'WITHDRAWN' }, event };
  }

  async reviewerSetStatus(
    caseId: string,
    to: ReviewerTargetStatus,
    actor: ReviewerActor,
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
      this.reviewerEvent(record, 'STATUS_CHANGE', actor, closing ? text : null, {
        fromStatus: record.status,
        toStatus: to,
      }),
    );
    if (!event) return { ok: false, reason: 'conflict' };
    return { ok: true, record: { ...record, status: to }, event };
  }

  async reviewerReply(
    caseId: string,
    actor: ReviewerActor,
    text: string,
    kind: 'PUBLIC_REPLY' | 'INTERNAL_NOTE',
  ): Promise<{ ok: true; record: CaseRecord; event: CaseEventRecord } | { ok: false; reason: 'missing' | 'duplicate' }> {
    const record = await this.store.findCaseById(caseId);
    if (!record) return { ok: false, reason: 'missing' };
    const previous = (await this.store.listEvents(caseId))
      .filter((e) => e.kind === kind && e.actorReviewerId === actor.id)
      .at(-1);
    if (
      previous &&
      previous.text === text &&
      previous.occurredAt !== null &&
      this.clock().getTime() - previous.occurredAt.getTime() < DUPLICATE_WINDOW_MS
    ) {
      return { ok: false, reason: 'duplicate' };
    }
    const event = await this.store.appendEvent(caseId, this.reviewerEvent(record, kind, actor, text));
    return { ok: true, record, event };
  }
}
