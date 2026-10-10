import { berlinDate, systemClock } from '../domain/dates';
import {
  generateAccessKey as defaultAccessKey,
  generateReference as defaultReference,
  hashAccessKey,
  newId,
} from '../domain/keys';
import { canWithdraw, checkReviewerTransition, isOpen } from '../domain/status';
import type {
  CaseDraftInput,
  CaseEventKind,
  CaseEventRecord,
  CaseRecord,
  Clock,
  ReviewerTargetStatus,
  SubmitterIdentity,
} from '../domain/domain.types';
import type { CaseStore, NewEventData } from '../store/store.types';
import { ReferenceTakenError } from '../store/errors';
import type {
  CaseOutcome,
  CaseServiceOptions,
  CreatedCase,
  ReplyFailure,
  ReplyKind,
  ReviewerActor,
  ReviewerFailure,
  SubmitterFailure,
} from './caseService.types';

const MAX_REFERENCE_ATTEMPTS = 20;

export class ReferenceExhaustedError extends Error {
  public override readonly name = 'ReferenceExhaustedError';
}

const DUPLICATE_WINDOW_MS = 2 * 60 * 1000;

/**
 * Details a submitter may add to one case per Berlin calendar day. Every
 * detail is posted to the reviewers at once, so without a cap the daily case
 * limit could be bypassed by flooding an open case. Counted from the stored
 * event dates, so no identity is involved.
 */
export const DAILY_ADDITION_LIMIT = 10;

export class CaseService {
  private readonly clock: Clock;
  private readonly makeReference: () => string;
  private readonly makeAccessKey: () => string;

  public constructor(
    public readonly store: CaseStore,
    options: CaseServiceOptions = {},
  ) {
    this.clock = options.clock ?? systemClock;
    this.makeReference = options.generateReference ?? defaultReference;
    this.makeAccessKey = options.generateAccessKey ?? defaultAccessKey;
  }

  /** `submitter` is null for an anonymous case: then no identity and no time of day reach the store. */
  public async createCase(
    draft: CaseDraftInput,
    submitter: SubmitterIdentity | null,
  ): Promise<CreatedCase> {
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

  public async findByAccessKey(key: string): Promise<CaseRecord | null> {
    const hash = hashAccessKey(key);
    return hash ? this.store.findCaseByAccessKeyHash(hash) : null;
  }

  public findById(id: string): Promise<CaseRecord | null> {
    return this.store.findCaseById(id);
  }

  public findByReference(reference: string): Promise<CaseRecord | null> {
    return this.store.findCaseByReference(reference);
  }

  public listEvents(caseId: string): Promise<CaseEventRecord[]> {
    return this.store.listEvents(caseId);
  }

  public async addDetail(
    caseId: string,
    text: string,
  ): Promise<CaseOutcome<SubmitterFailure>> {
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
  public async requestWithdraw(
    caseId: string,
  ): Promise<CaseOutcome<SubmitterFailure>> {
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

  public async reviewerSetStatus(
    caseId: string,
    to: ReviewerTargetStatus,
    actor: ReviewerActor,
    text: string | null,
  ): Promise<CaseOutcome<ReviewerFailure>> {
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

  public async reviewerReply(
    caseId: string,
    actor: ReviewerActor,
    text: string,
    kind: ReplyKind,
  ): Promise<CaseOutcome<ReplyFailure>> {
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
}
