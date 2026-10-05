import type {
  CardCopy,
  CardNotice,
  NewCardCopy,
  NewCardNotice,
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
  type WithdrawalOutcome,
} from '../../src/store/types';

const CLOSED: CaseStatus[] = ['IMPLEMENTED', 'DECLINED', 'WITHDRAWN'];
const OPEN: CaseStatus[] = ['RECEIVED', 'SEEN', 'IN_PROGRESS'];

type Row = CaseRecord & { eventSeq: number; accessKeyHash: string };

/** In-memory CaseStore for bot tests. Mirrors the database constraints. */
export class MemoryCaseStore implements CaseStore {
  readonly cases = new Map<string, Row>();
  readonly events = new Map<string, CaseEventRecord>();
  readonly cards = new Map<string, CardCopy>();
  readonly notices = new Map<string, CardNotice>();
  /** Makes the next insertCase fail, to exercise error paths. */
  failNextInsert = false;

  private snapshot(id: string): CaseRecord | null {
    const row = this.cases.get(id);
    if (!row) return null;
    const { eventSeq: _seq, accessKeyHash: _hash, ...record } = row;
    return structuredClone(record);
  }

  insertCase(data: NewCaseData): Promise<CaseRecord> {
    if (this.failNextInsert) {
      this.failNextInsert = false;
      return Promise.reject(new Error('simulated database failure'));
    }
    if (data.anonymous !== (data.submitter === null) || data.anonymous !== (data.submittedAt === null)) {
      return Promise.reject(new Error('cases_identity_matches_anonymity'));
    }
    for (const row of this.cases.values()) {
      if (row.reference === data.reference) return Promise.reject(new ReferenceTakenError('taken'));
      if (row.accessKeyHash === data.accessKeyHash) return Promise.reject(new Error('unique access key'));
    }
    const { submitter, accessKeyHash, ...rest } = data;
    const teamRoute = data.routeKey === 'team';
    if (
      teamRoute !== (data.type === 'IDEA' || data.type === 'FEEDBACK') ||
      teamRoute !== (data.department !== null) ||
      (!teamRoute && (!['sensitive', 'global'].includes(data.routeKey) || data.region !== null))
    ) {
      return Promise.reject(new Error('cases_route_matches_type'));
    }
    const record: Row = {
      ...rest,
      accessKeyHash,
      status: 'RECEIVED',
      closedOn: null,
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
      if (row.accessKeyHash === hash) return Promise.resolve(this.snapshot(row.id));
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
    if (submitterKind && row.anonymous !== (event.occurredAt === null)) {
      throw new Error('case_events_anonymous_date_only');
    }
    if (event.pushPending && (row.anonymous || !['STATUS_CHANGE', 'PUBLIC_REPLY'].includes(event.kind))) {
      throw new Error('case_events_push_kind');
    }
    let seq: number | null = null;
    let pendingOrder: number | null = null;
    if (event.deferSeq) {
      if (!submitterKind || !event.deliveryPending || event.occurredAt !== null) {
        throw new Error('case_events_seq_or_pending_order');
      }
      const orders = [...this.events.values()]
        .filter((e) => e.caseId === caseId && e.pendingOrder !== null)
        .map((e) => e.pendingOrder!);
      pendingOrder = Math.max(0, ...orders) + 1;
    } else {
      row.eventSeq += 1;
      seq = row.eventSeq;
    }
    const { deferSeq: _defer, ...rest } = event;
    const stored: CaseEventRecord = { ...rest, caseId, seq, pendingOrder, superseded: false };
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
        .sort(byHistory)
        .map((e) => structuredClone(e)),
    );
  }

  private takeSeq(event: CaseEventRecord): void {
    const row = this.cases.get(event.caseId)!;
    row.eventSeq += 1;
    event.seq = row.eventSeq;
    event.pendingOrder = null;
  }

  assignSeq(eventId: string): Promise<void> {
    const event = this.events.get(eventId);
    if (event && event.seq === null) this.takeSeq(event);
    return Promise.resolve();
  }

  settleWithdrawal(eventId: string, closedOn: IsoDate): Promise<WithdrawalOutcome> {
    const event = this.events.get(eventId);
    if (!event || event.kind !== 'WITHDRAWN') return Promise.reject(new Error('not a withdrawal'));
    if (event.seq !== null) return Promise.resolve(event.superseded ? 'superseded' : 'applied');
    const row = this.cases.get(event.caseId)!;
    this.takeSeq(event);
    if (OPEN.includes(row.status)) {
      row.status = 'WITHDRAWN';
      row.closedOn = closedOn;
      return Promise.resolve('applied');
    }
    event.superseded = true;
    event.deliveryPending = false;
    return Promise.resolve('superseded');
  }

  private checkCard(caseId: string, copy: { kind: string; chatId: number; threadId: number | null }): void {
    const row = this.cases.get(caseId);
    if (!row) throw new Error('case not found');
    if (row.deliveryPending) throw new Error('a case gets copies only once released to reviewers');
    const allowed =
      (copy.kind === 'TEAM_CARD' && row.routeKey === 'team' && copy.chatId < 0) ||
      (copy.kind === 'DM_CARD' && ['sensitive', 'global'].includes(row.routeKey) && copy.chatId > 0 && copy.threadId === null);
    if (!allowed) throw new Error('card copy kind not allowed for this route');
  }

  private insertCards(caseId: string, copies: NewCardCopy[]): void {
    for (const copy of copies) {
      this.checkCard(caseId, copy);
      const duplicate = [...this.cards.values()].some(
        (c) => c.caseId === caseId && c.kind === copy.kind && c.chatId === copy.chatId,
      );
      if (duplicate) continue;
      this.cards.set(copy.id, { ...copy, caseId, messageId: null, deliveryPending: true });
    }
  }

  releaseCase(caseId: string, copies: NewCardCopy[]): Promise<boolean> {
    const row = this.cases.get(caseId);
    if (!row?.deliveryPending) return Promise.resolve(false);
    row.deliveryPending = false;
    try {
      this.insertCards(caseId, copies);
    } catch (error) {
      row.deliveryPending = true;
      return Promise.reject(error instanceof Error ? error : new Error('release failed'));
    }
    return Promise.resolve(true);
  }

  listCards(caseId: string): Promise<CardCopy[]> {
    return Promise.resolve(
      [...this.cards.values()]
        .filter((c) => c.caseId === caseId)
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .map((c) => ({ ...c })),
    );
  }

  addCards(caseId: string, copies: NewCardCopy[]): Promise<void> {
    try {
      this.insertCards(caseId, copies);
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error('add failed'));
    }
  }

  removeCard(copyId: string): Promise<void> {
    this.cards.delete(copyId);
    for (const notice of [...this.notices.values()]) if (notice.cardId === copyId) this.notices.delete(notice.id);
    return Promise.resolve();
  }

  markCardDelivered(copyId: string, messageId: number, notices: NewCardNotice[] = []): Promise<boolean> {
    const copy = this.cards.get(copyId);
    if (!copy?.deliveryPending) return Promise.resolve(false);
    copy.deliveryPending = false;
    copy.messageId = messageId;
    return this.queueNotices(notices).then(
      () => true,
      (error: unknown) => {
        copy.deliveryPending = true;
        copy.messageId = null;
        throw error;
      },
    );
  }

  setCardMessage(copyId: string, messageId: number, threadId: number | null, notices: NewCardNotice[] = []): Promise<void> {
    const copy = this.cards.get(copyId);
    if (copy) Object.assign(copy, { messageId, threadId, deliveryPending: false });
    return this.queueNotices(notices, { rearm: true });
  }

  /** Mirrors the case_card_notices_match trigger. */
  private checkNotice(notice: NewCardNotice): void {
    const card = this.cards.get(notice.cardId);
    const event = this.events.get(notice.eventId);
    if (!card || !event) throw new Error('notice references a missing row');
    if (card.caseId !== event.caseId) throw new Error("a notice event belongs to the copy's case");
    if (card.messageId === null) throw new Error('a notice needs a delivered card copy');
    if (event.seq === null) throw new Error('a notice needs an event released to reviewers');
    const reviewerKind = ['STATUS_CHANGE', 'PUBLIC_REPLY', 'INTERNAL_NOTE'].includes(event.kind);
    if (reviewerKind !== (notice.actorName !== null)) throw new Error('a notice names the actor only for reviewer actions');
  }

  queueNotices(notices: NewCardNotice[], options: { rearm?: boolean } = {}): Promise<void> {
    try {
      for (const notice of notices) this.checkNotice(notice);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error('queue failed'));
    }
    for (const notice of notices) {
      const existing = [...this.notices.values()].find((n) => n.cardId === notice.cardId && n.eventId === notice.eventId);
      if (existing) {
        if (options.rearm) existing.deliveryPending = true;
        continue;
      }
      this.notices.set(notice.id, { ...notice, deliveryPending: true });
    }
    return Promise.resolve();
  }

  listPendingNotices(cardId: string): Promise<CardNotice[]> {
    const seq = (n: CardNotice) => this.events.get(n.eventId)?.seq ?? 0;
    return Promise.resolve(
      [...this.notices.values()]
        .filter((n) => n.cardId === cardId && n.deliveryPending)
        .sort((a, b) => seq(a) - seq(b))
        .map((n) => ({ ...n })),
    );
  }

  markNoticeDelivered(noticeId: string): Promise<boolean> {
    const notice = this.notices.get(noticeId);
    if (!notice?.deliveryPending) return Promise.resolve(false);
    notice.deliveryPending = false;
    return Promise.resolve(true);
  }

  listCaseIdsWithPendingDelivery(): Promise<string[]> {
    const pendingCards = [...this.cards.values()].filter(
      (c) => c.deliveryPending || [...this.notices.values()].some((n) => n.cardId === c.id && n.deliveryPending),
    );
    return Promise.resolve([...new Set(pendingCards.map((c) => c.caseId))]);
  }

  countPendingDms(): Promise<{ cards: number; notices: number; reviewers: number }> {
    const dm = [...this.cards.values()].filter((c) => c.kind === 'DM_CARD');
    const cards = dm.filter((c) => c.deliveryPending);
    const notices = [...this.notices.values()].filter(
      (n) => n.deliveryPending && dm.some((c) => c.id === n.cardId),
    );
    const reviewers = new Set([
      ...cards.map((c) => c.chatId),
      ...notices.map((n) => this.cards.get(n.cardId)!.chatId),
    ]);
    return Promise.resolve({ cards: cards.length, notices: notices.length, reviewers: reviewers.size });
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
      [...this.events.values()]
        .filter((e) => e.deliveryPending)
        .sort(byHistory)
        .map((e) => structuredClone(e)),
    );
  }

  markEventDelivered(eventId: string): Promise<void> {
    const row = this.events.get(eventId);
    if (row) {
      if (row.seq === null) throw new Error('case_events_seq_or_pending_order');
      row.deliveryPending = false;
    }
    return Promise.resolve();
  }

  listPushPending(caseId?: string): Promise<CaseEventRecord[]> {
    return Promise.resolve(
      [...this.events.values()]
        .filter((e) => e.pushPending && (caseId === undefined || e.caseId === caseId))
        .sort(byHistory)
        .map((e) => structuredClone(e)),
    );
  }

  clearPushPending(eventId: string): Promise<boolean> {
    const row = this.events.get(eventId);
    if (!row?.pushPending) return Promise.resolve(false);
    row.pushPending = false;
    return Promise.resolve(true);
  }

  private closedRows(cutoff: IsoDate): Row[] {
    return [...this.cases.values()].filter(
      (row) => CLOSED.includes(row.status) && row.closedOn !== null && row.closedOn <= cutoff,
    );
  }

  listClosedOnOrBefore(cutoff: IsoDate): Promise<CaseRecord[]> {
    return Promise.resolve(this.closedRows(cutoff).map((row) => this.snapshot(row.id)!));
  }

  deleteClosedOnOrBefore(cutoff: IsoDate): Promise<number> {
    const doomed = this.closedRows(cutoff);
    for (const row of doomed) {
      this.cases.delete(row.id);
      for (const event of [...this.events.values()]) {
        if (event.caseId === row.id) this.events.delete(event.id);
      }
      for (const card of [...this.cards.values()]) {
        if (card.caseId === row.id) void this.removeCard(card.id);
      }
    }
    return Promise.resolve(doomed.length);
  }
}

/** Case, then seq (nulls last), then pending order. */
function byHistory(a: CaseEventRecord, b: CaseEventRecord): number {
  if (a.caseId !== b.caseId) return a.caseId < b.caseId ? -1 : 1;
  if (a.seq !== null && b.seq !== null) return a.seq - b.seq;
  if (a.seq !== null) return -1;
  if (b.seq !== null) return 1;
  return (a.pendingOrder ?? 0) - (b.pendingOrder ?? 0);
}
