import type {
  CardCopy,
  CardKind,
  CardNotice,
  NewCardCopy,
  NewCardNotice,
  CaseEventRecord,
  CaseRecord,
  CaseStatus,
  IsoDate,
} from '../../src/domain/domain.types';
import { CLOSED_STATUSES, isOpen } from '../../src/domain/status';
import type {
  CaseStore,
  ClosedCounts,
  NamedCasesPage,
  NewCaseData,
  NewEventData,
  PendingDmCounts,
} from '../../src/store/store.types';
import { ReferenceTakenError } from '../../src/store/errors';


type Row = CaseRecord & { eventSeq: number; accessKeyHash: string };

/** In-memory CaseStore for bot tests. Mirrors the database constraints. */
export class MemoryCaseStore implements CaseStore {
  public readonly cases = new Map<string, Row>();
  public readonly events = new Map<string, CaseEventRecord>();
  public readonly cards = new Map<string, CardCopy>();
  public readonly notices = new Map<string, CardNotice>();

  /** Makes the next insertCase fail, to exercise error paths. */
  public failNextInsert = false;

  public readonly settings = new Map<string, string>();

  public insertCase(data: NewCaseData): Promise<CaseRecord> {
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

  public findCaseById(id: string): Promise<CaseRecord | null> {
    return Promise.resolve(this.snapshot(id));
  }

  public findCaseByAccessKeyHash(hash: string): Promise<CaseRecord | null> {
    for (const row of this.cases.values()) {
      if (row.accessKeyHash === hash) return Promise.resolve(this.snapshot(row.id));
    }
    return Promise.resolve(null);
  }

  public findCaseByReference(reference: string): Promise<CaseRecord | null> {
    for (const row of this.cases.values()) {
      if (row.reference === reference) return Promise.resolve(this.snapshot(row.id));
    }
    return Promise.resolve(null);
  }

  public transitionWithEvent(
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

  public appendEvent(caseId: string, event: NewEventData): Promise<CaseEventRecord> {
    try {
      return Promise.resolve(this.addEvent(caseId, event));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error('append failed'));
    }
  }

  public listEvents(caseId: string): Promise<CaseEventRecord[]> {
    return Promise.resolve(
      [...this.events.values()]
        .filter((e) => e.caseId === caseId)
        .sort(byHistory)
        .map((e) => structuredClone(e)),
    );
  }

  public releaseCase(caseId: string, copies: NewCardCopy[]): Promise<boolean> {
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

  public listGroupCards(kind: CardKind, caseIds: string[]): Promise<CardCopy[]> {
    return Promise.resolve(
      [...this.cards.values()].filter((c) => c.kind === kind && caseIds.includes(c.caseId)).map((c) => ({ ...c })),
    );
  }

  public listCards(caseId: string): Promise<CardCopy[]> {
    return Promise.resolve(
      [...this.cards.values()]
        .filter((c) => c.caseId === caseId)
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .map((c) => ({ ...c })),
    );
  }

  public addCards(caseId: string, copies: NewCardCopy[]): Promise<void> {
    try {
      this.insertCards(caseId, copies);
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error('add failed'));
    }
  }

  public removeCard(copyId: string): Promise<void> {
    this.cards.delete(copyId);
    for (const notice of [...this.notices.values()]) if (notice.cardId === copyId) this.notices.delete(notice.id);
    return Promise.resolve();
  }

  public markCardDelivered(copyId: string, messageId: number, notices: NewCardNotice[] = []): Promise<boolean> {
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

  public setCardMessage(copyId: string, messageId: number, threadId: number | null, notices: NewCardNotice[] = []): Promise<void> {
    const copy = this.cards.get(copyId);
    if (copy) Object.assign(copy, { messageId, threadId, deliveryPending: false, refreshPending: false });
    return this.addNotices(notices, true);
  }

  public queueNotices(notices: NewCardNotice[]): Promise<void> {
    return this.addNotices(notices, false);
  }

  public listPendingNotices(cardId: string): Promise<CardNotice[]> {
    const seq = (n: CardNotice) => this.events.get(n.eventId)?.seq ?? 0;
    return Promise.resolve(
      [...this.notices.values()]
        .filter((n) => n.cardId === cardId && n.deliveryPending)
        .sort((a, b) => seq(a) - seq(b))
        .map((n) => ({ ...n })),
    );
  }

  public markNoticeDelivered(noticeId: string): Promise<boolean> {
    const notice = this.notices.get(noticeId);
    if (!notice?.deliveryPending) return Promise.resolve(false);
    notice.deliveryPending = false;
    return Promise.resolve(true);
  }

  public findCardByMessage(chatId: number, messageId: number): Promise<CardCopy | null> {
    const copy = [...this.cards.values()].find((c) => c.chatId === chatId && c.messageId === messageId);
    return Promise.resolve(copy ? { ...copy } : null);
  }

  public markRefreshPending(caseId: string): Promise<void> {
    for (const copy of this.cards.values()) {
      if (copy.caseId === caseId && !copy.deliveryPending && copy.messageId !== null) copy.refreshPending = true;
    }
    return Promise.resolve();
  }

  public clearRefreshPending(copyId: string): Promise<void> {
    const copy = this.cards.get(copyId);
    if (copy) copy.refreshPending = false;
    return Promise.resolve();
  }

  public listCaseIdsWithPendingDelivery(): Promise<string[]> {
    const pendingCards = [...this.cards.values()].filter(
      (c) =>
        c.deliveryPending ||
        c.refreshPending ||
        [...this.notices.values()].some((n) => n.cardId === c.id && n.deliveryPending),
    );
    return Promise.resolve([...new Set(pendingCards.map((c) => c.caseId))]);
  }

  public countPendingDms(): Promise<PendingDmCounts> {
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

  public listOpenCases(routeKey: string): Promise<CaseRecord[]> {
    const rows = [...this.cases.values()]
      .filter((c) => c.routeKey === routeKey && !c.deliveryPending && isOpen(c.status))
      .sort((a, b) => a.submittedOn.localeCompare(b.submittedOn) || a.reference.localeCompare(b.reference));
    return Promise.resolve(rows.map((c) => this.snapshot(c.id)!));
  }

  public listClosedSince(routeKey: string, since: IsoDate): Promise<CaseRecord[]> {
    const rows = this.closedOn(routeKey)
      .filter((c) => c.closedOn !== null && c.closedOn >= since)
      .sort((a, b) => b.closedOn!.localeCompare(a.closedOn!) || a.reference.localeCompare(b.reference));
    return Promise.resolve(rows.map((c) => this.snapshot(c.id)!));
  }

  public countClosed(routeKey: string): Promise<ClosedCounts> {
    const counts: ClosedCounts = { IMPLEMENTED: 0, DECLINED: 0, WITHDRAWN: 0 };
    for (const row of this.closedOn(routeKey)) counts[row.status as keyof ClosedCounts] += 1;
    return Promise.resolve(counts);
  }

  public listNamedCasesOf(telegramUserId: number, offset: number, limit: number): Promise<NamedCasesPage> {
    const rows = [...this.cases.values()]
      .filter((c) => !c.anonymous && c.submitter?.telegramUserId === telegramUserId)
      .sort((a, b) => b.submittedAt!.getTime() - a.submittedAt!.getTime() || a.reference.localeCompare(b.reference));
    return Promise.resolve({ total: rows.length, records: rows.slice(offset, offset + limit).map((c) => this.snapshot(c.id)!) });
  }

  public getSetting(key: string): Promise<string | null> {
    return Promise.resolve(this.settings.get(key) ?? null);
  }

  public setSetting(key: string, value: string): Promise<void> {
    this.settings.set(key, value);
    return Promise.resolve();
  }

  public listPendingCaseIds(): Promise<string[]> {
    return Promise.resolve([...this.cases.values()].filter((c) => c.deliveryPending).map((c) => c.id));
  }

  public listPendingEvents(): Promise<CaseEventRecord[]> {
    return Promise.resolve(
      [...this.events.values()]
        .filter((e) => e.deliveryPending)
        .sort(byHistory)
        .map((e) => structuredClone(e)),
    );
  }

  public markEventDelivered(eventId: string): Promise<void> {
    const row = this.events.get(eventId);
    if (row) row.deliveryPending = false;
    return Promise.resolve();
  }

  public listPushPending(caseId?: string): Promise<CaseEventRecord[]> {
    return Promise.resolve(
      [...this.events.values()]
        .filter((e) => e.pushPending && (caseId === undefined || e.caseId === caseId))
        .sort(byHistory)
        .map((e) => structuredClone(e)),
    );
  }

  public clearPushPending(eventId: string): Promise<boolean> {
    const row = this.events.get(eventId);
    if (!row?.pushPending) return Promise.resolve(false);
    row.pushPending = false;
    return Promise.resolve(true);
  }

  public listClosedOnOrBefore(cutoff: IsoDate): Promise<CaseRecord[]> {
    return Promise.resolve(this.closedRows(cutoff).map((row) => this.snapshot(row.id)!));
  }

  public deleteClosedOnOrBefore(cutoff: IsoDate): Promise<number> {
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

  private snapshot(id: string): CaseRecord | null {
    const row = this.cases.get(id);
    if (!row) return null;
    const { eventSeq: _seq, accessKeyHash: _hash, ...record } = row;
    return structuredClone(record);
  }

  private addEvent(caseId: string, event: NewEventData): CaseEventRecord {
    const row = this.cases.get(caseId);
    if (!row) throw new Error('case not found');
    const submitterKind = event.kind === 'SUBMITTER_ADDITION' || event.kind === 'WITHDRAWN';
    if (submitterKind !== (event.actorReviewerId === null)) throw new Error('case_events_actor_matches_kind');
    if (submitterKind !== (event.actorName === null)) throw new Error('case_events_actor_matches_kind');
    if (!submitterKind && event.occurredAt === null) throw new Error('case_events_actor_matches_kind');
    if (submitterKind && row.anonymous !== (event.occurredAt === null)) {
      throw new Error('case_events_anonymous_date_only');
    }
    if (event.pushPending && (row.anonymous || !['STATUS_CHANGE', 'PUBLIC_REPLY'].includes(event.kind))) {
      throw new Error('case_events_push_kind');
    }
    row.eventSeq += 1;
    const stored: CaseEventRecord = { ...event, caseId, seq: row.eventSeq };
    this.events.set(event.id, stored);
    return structuredClone(stored);
  }

  private checkCard(caseId: string, copy: { kind: string; chatId: number; threadId: number | null }): void {
    const row = this.cases.get(caseId);
    if (!row) throw new Error('case not found');
    if (row.deliveryPending) throw new Error('a case gets copies only once released to reviewers');
    const allowed =
      (copy.kind === 'TEAM_CARD' && row.routeKey === 'team' && copy.chatId < 0) ||
      (copy.kind === 'SENSITIVE_CARD' && row.routeKey === 'sensitive' && copy.chatId < 0) ||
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
      this.cards.set(copy.id, { ...copy, caseId, messageId: null, deliveryPending: true, refreshPending: false });
    }
  }

  /** Mirrors the case_card_notices_match trigger. */
  private checkNotice(notice: NewCardNotice): void {
    const card = this.cards.get(notice.cardId);
    const event = this.events.get(notice.eventId);
    if (!card || !event) throw new Error('notice references a missing row');
    if (card.caseId !== event.caseId) throw new Error("a notice event belongs to the copy's case");
    if (card.messageId === null) throw new Error('a notice needs a delivered card copy');
  }

  private closedOn(routeKey: string): Row[] {
    return [...this.cases.values()].filter((c) => c.routeKey === routeKey && !c.deliveryPending && CLOSED_STATUSES.includes(c.status));
  }

  private closedRows(cutoff: IsoDate): Row[] {
    return [...this.cases.values()].filter(
      (row) => CLOSED_STATUSES.includes(row.status) && row.closedOn !== null && row.closedOn <= cutoff,
    );
  }

  private addNotices(notices: NewCardNotice[], rearm: boolean): Promise<void> {
    try {
      for (const notice of notices) this.checkNotice(notice);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error('queue failed'));
    }
    for (const notice of notices) {
      const existing = [...this.notices.values()].find((n) => n.cardId === notice.cardId && n.eventId === notice.eventId);
      if (existing) {
        if (rearm) existing.deliveryPending = true;
        continue;
      }
      this.notices.set(notice.id, { ...notice, deliveryPending: true });
    }
    return Promise.resolve();
  }
}

/** Case, then seq. */
function byHistory(a: CaseEventRecord, b: CaseEventRecord): number {
  if (a.caseId !== b.caseId) return a.caseId < b.caseId ? -1 : 1;
  return a.seq - b.seq;
}
