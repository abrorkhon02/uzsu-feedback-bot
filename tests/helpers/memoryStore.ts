import type {
  CardLocation,
  CaseEventRecord,
  CaseRecord,
  CaseStatus,
  IsoDate,
} from '../../src/domain/types';
import {
  ReferenceTakenError,
  type CaseStore,
  type NewCaseData,
  type NewEventData,
} from '../../src/store/types';

const CLOSED: CaseStatus[] = ['IMPLEMENTED', 'DECLINED', 'WITHDRAWN'];

type Row = CaseRecord & { eventSeq: number; accessKeyHash: string };

/** In-memory CaseStore for bot tests. Mirrors the database constraints. */
export class MemoryCaseStore implements CaseStore {
  readonly cases = new Map<string, Row>();
  readonly events = new Map<string, CaseEventRecord>();

  private snapshot(id: string): CaseRecord | null {
    const row = this.cases.get(id);
    if (!row) return null;
    const { eventSeq: _seq, accessKeyHash: _hash, ...record } = row;
    return structuredClone(record);
  }

  insertCase(data: NewCaseData): Promise<CaseRecord> {
    if (data.anonymous !== (data.submitter === null) || data.anonymous !== (data.submittedAt === null)) {
      return Promise.reject(new Error('cases_identity_matches_anonymity'));
    }
    for (const row of this.cases.values()) {
      if (row.reference === data.reference) return Promise.reject(new ReferenceTakenError('taken'));
      if (row.accessKeyHash === data.accessKeyHash) return Promise.reject(new Error('unique access key'));
    }
    const { submitter, accessKeyHash, ...rest } = data;
    const record: Row = {
      ...rest,
      accessKeyHash,
      status: 'RECEIVED',
      closedOn: null,
      card: null,
      submitter: submitter
        ? {
            telegramUserId: submitter.telegramUserId,
            chatId: submitter.chatId,
            username: submitter.username,
            displayName: submitter.displayName,
          }
        : null,
      eventSeq: 0,
    };
    this.cases.set(data.id, record);
    return Promise.resolve(this.snapshot(data.id)!);
  }

  findCaseById(id: string): Promise<CaseRecord | null> {
    return Promise.resolve(this.snapshot(id));
  }

  findCaseByAccessKeyHash(hash: string): Promise<CaseRecord | null> {
    for (const row of this.cases.values()) {
      if (row.accessKeyHash === hash) {
        return Promise.resolve(this.snapshot(row.id));
      }
    }
    return Promise.resolve(null);
  }

  findCaseByReference(reference: string): Promise<CaseRecord | null> {
    for (const row of this.cases.values()) {
      if (row.reference === reference) return Promise.resolve(this.snapshot(row.id));
    }
    return Promise.resolve(null);
  }

  private addEvent(caseId: string, event: NewEventData): CaseEventRecord {
    const row = this.cases.get(caseId);
    if (!row) throw new Error('case not found');
    const submitterKind = event.kind === 'SUBMITTER_ADDITION' || event.kind === 'WITHDRAWN';
    if (submitterKind !== (event.actorReviewerId === null)) throw new Error('case_events_actor_matches_kind');
    if (!submitterKind && event.occurredAt === null) throw new Error('case_events_actor_matches_kind');
    if (submitterKind && row.anonymous && event.occurredAt !== null) {
      throw new Error('case_events_anonymous_date_only');
    }
    row.eventSeq += 1;
    const stored: CaseEventRecord = { ...event, caseId, seq: row.eventSeq };
    this.events.set(event.id, stored);
    return structuredClone(stored);
  }

  transitionWithEvent(
    caseId: string,
    from: CaseStatus,
    to: CaseStatus,
    closedOn: IsoDate | null,
    event: NewEventData,
  ): Promise<CaseEventRecord | null> {
    const row = this.cases.get(caseId);
    if (!row || row.status !== from) return Promise.resolve(null);
    row.status = to;
    row.closedOn = closedOn;
    return Promise.resolve(this.addEvent(caseId, event));
  }

  setStatus(caseId: string, from: CaseStatus, to: CaseStatus, closedOn: IsoDate | null): Promise<boolean> {
    const row = this.cases.get(caseId);
    if (!row || row.status !== from) return Promise.resolve(false);
    row.status = to;
    row.closedOn = closedOn;
    return Promise.resolve(true);
  }

  appendEvent(caseId: string, event: NewEventData): Promise<CaseEventRecord> {
    try {
      return Promise.resolve(this.addEvent(caseId, event));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error('append failed'));
    }
  }

  listEvents(caseId: string): Promise<CaseEventRecord[]> {
    return Promise.resolve(
      [...this.events.values()]
        .filter((e) => e.caseId === caseId)
        .sort((a, b) => a.seq - b.seq)
        .map((e) => structuredClone(e)),
    );
  }

  setCard(caseId: string, card: CardLocation): Promise<void> {
    const row = this.cases.get(caseId);
    if (row) row.card = { ...card };
    return Promise.resolve();
  }

  listPendingCaseIds(): Promise<string[]> {
    return Promise.resolve([...this.cases.values()].filter((c) => c.deliveryPending).map((c) => c.id));
  }

  markCaseDelivered(caseId: string): Promise<void> {
    const row = this.cases.get(caseId);
    if (row) row.deliveryPending = false;
    return Promise.resolve();
  }

  listPendingEvents(): Promise<CaseEventRecord[]> {
    return Promise.resolve(
      [...this.events.values()].filter((e) => e.deliveryPending).map((e) => structuredClone(e)),
    );
  }

  markEventDelivered(eventId: string): Promise<void> {
    const row = this.events.get(eventId);
    if (row) row.deliveryPending = false;
    return Promise.resolve();
  }

  deleteClosedOnOrBefore(cutoff: IsoDate): Promise<number> {
    let deleted = 0;
    for (const row of [...this.cases.values()]) {
      if (CLOSED.includes(row.status) && row.closedOn !== null && row.closedOn <= cutoff) {
        this.cases.delete(row.id);
        for (const event of [...this.events.values()]) {
          if (event.caseId === row.id) this.events.delete(event.id);
        }
        deleted += 1;
      }
    }
    return Promise.resolve(deleted);
  }
}
