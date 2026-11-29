import { Prisma, type PrismaClient } from '@prisma/client';
import { dbToIsoDate, isoDateToDb } from '../domain/dates';
import { OPEN_STATUSES } from '../domain/status';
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
} from '../domain/types';
import {
  ReferenceTakenError,
  type CaseStore,
  type ClosedCounts,
  type NewCaseData,
  type NewEventData,
} from './types';

const CLOSED: CaseStatus[] = ['IMPLEMENTED', 'DECLINED', 'WITHDRAWN'];

type CaseRow = Prisma.CaseGetPayload<{ include: { submitter: true } }>;
type EventRow = Prisma.CaseEventGetPayload<object>;
type CardRow = Prisma.CaseCardGetPayload<object>;
type NoticeRow = Prisma.CaseCardNoticeGetPayload<object>;

async function queueNoticesIn(tx: Prisma.TransactionClient, notices: NewCardNotice[], rearm: boolean): Promise<void> {
  if (notices.length === 0) return;
  await tx.caseCardNotice.createMany({
    data: notices.map((n) => ({ id: n.id, cardId: n.cardId, eventId: n.eventId })),
    skipDuplicates: true,
  });
  if (!rearm) return;
  for (const n of notices) {
    await tx.caseCardNotice.updateMany({
      where: { cardId: n.cardId, eventId: n.eventId, deliveryPending: false },
      data: { deliveryPending: true },
    });
  }
}

function toNotice(row: NoticeRow): CardNotice {
  return {
    id: row.id,
    cardId: row.cardId,
    eventId: row.eventId,
    deliveryPending: row.deliveryPending,
  };
}

function toCard(row: CardRow): CardCopy {
  return {
    id: row.id,
    caseId: row.caseId,
    kind: row.kind,
    chatId: Number(row.chatId),
    threadId: row.threadId,
    messageId: row.messageId,
    deliveryPending: row.deliveryPending,
    refreshPending: row.refreshPending,
  };
}

function cardCreateData(caseId: string, copy: NewCardCopy) {
  return {
    id: copy.id,
    caseId,
    kind: copy.kind,
    chatId: BigInt(copy.chatId),
    threadId: copy.threadId,
  };
}

function toCase(row: CaseRow): CaseRecord {
  return {
    id: row.id,
    reference: row.reference,
    anonymous: row.anonymous,
    type: row.type,
    department: row.department,
    region: row.region,
    sentiment: row.sentiment,
    status: row.status,
    body: row.body,
    solution: row.solution,
    routeKey: row.routeKey,
    submittedOn: dbToIsoDate(row.submittedOn),
    submittedAt: row.submittedAt,
    closedOn: row.closedOn ? dbToIsoDate(row.closedOn) : null,
    deliveryPending: row.deliveryPending,
    submitter: row.submitter
      ? {
          telegramUserId: Number(row.submitter.telegramUserId),
          chatId: Number(row.submitter.chatId),
          username: row.submitter.username,
          displayName: row.submitter.displayName,
        }
      : null,
  };
}

function toEvent(row: EventRow): CaseEventRecord {
  return {
    id: row.id,
    caseId: row.caseId,
    seq: row.seq,
    kind: row.kind,
    text: row.text,
    fromStatus: row.fromStatus,
    toStatus: row.toStatus,
    actorReviewerId: row.actorReviewerId === null ? null : Number(row.actorReviewerId),
    actorName: row.actorName,
    occurredOn: dbToIsoDate(row.occurredOn),
    occurredAt: row.occurredAt,
    deliveryPending: row.deliveryPending,
    pushPending: row.pushPending,
  };
}

function eventCreateData(caseId: string, seq: number, event: NewEventData) {
  return {
    id: event.id,
    caseId,
    seq,
    kind: event.kind,
    text: event.text,
    fromStatus: event.fromStatus,
    toStatus: event.toStatus,
    actorReviewerId: event.actorReviewerId === null ? null : BigInt(event.actorReviewerId),
    actorName: event.actorName,
    occurredOn: isoDateToDb(event.occurredOn),
    occurredAt: event.occurredAt,
    deliveryPending: event.deliveryPending,
    pushPending: event.pushPending,
  };
}

type Tx = Prisma.TransactionClient;

/** Takes the next seq of a case; the increment holds the case row lock. */
async function nextSeq(tx: Tx, caseId: string): Promise<number> {
  const { eventSeq } = await tx.case.update({
    where: { id: caseId },
    data: { eventSeq: { increment: 1 } },
    select: { eventSeq: true },
  });
  return eventSeq;
}

function isReferenceConflict(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
    return false;
  }
  const target = (error.meta as { target?: unknown } | undefined)?.target;
  const fields = Array.isArray(target) ? target.map(String) : [String(target)];
  return fields.some((f) => f.includes('reference'));
}

export class PrismaCaseStore implements CaseStore {
  constructor(private readonly prisma: PrismaClient) {}

  async insertCase(data: NewCaseData): Promise<CaseRecord> {
    if (data.anonymous && (data.submitter !== null || data.submittedAt !== null)) {
      throw new Error('anonymous case must not carry identity or time');
    }
    try {
      const row = await this.prisma.$transaction(async (tx) => {
        if (data.submitter) {
          await tx.submitter.create({
            data: {
              id: data.submitter.id,
              telegramUserId: BigInt(data.submitter.telegramUserId),
              chatId: BigInt(data.submitter.chatId),
              username: data.submitter.username,
              displayName: data.submitter.displayName,
            },
          });
        }
        return tx.case.create({
          data: {
            id: data.id,
            reference: data.reference,
            accessKeyHash: data.accessKeyHash,
            anonymous: data.anonymous,
            type: data.type,
            department: data.department,
            region: data.region,
            sentiment: data.sentiment,
            body: data.body,
            solution: data.solution,
            routeKey: data.routeKey,
            submittedOn: isoDateToDb(data.submittedOn),
            submittedAt: data.submittedAt,
            deliveryPending: data.deliveryPending,
            submitterId: data.submitter?.id ?? null,
          },
          include: { submitter: true },
        });
      });
      return toCase(row);
    } catch (error) {
      if (isReferenceConflict(error)) throw new ReferenceTakenError('reference taken');
      throw error;
    }
  }

  async findCaseById(id: string): Promise<CaseRecord | null> {
    const row = await this.prisma.case.findUnique({ where: { id }, include: { submitter: true } });
    return row ? toCase(row) : null;
  }

  async findCaseByAccessKeyHash(hash: string): Promise<CaseRecord | null> {
    const row = await this.prisma.case.findUnique({
      where: { accessKeyHash: hash },
      include: { submitter: true },
    });
    return row ? toCase(row) : null;
  }

  async findCaseByReference(reference: string): Promise<CaseRecord | null> {
    const row = await this.prisma.case.findUnique({
      where: { reference },
      include: { submitter: true },
    });
    return row ? toCase(row) : null;
  }

  async transitionWithEvent(
    caseId: string,
    from: CaseStatus,
    to: CaseStatus,
    closedOn: IsoDate | null,
    event: NewEventData,
  ): Promise<CaseEventRecord | null> {
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.case.updateMany({
        where: { id: caseId, status: from },
        data: {
          status: to,
          closedOn: closedOn ? isoDateToDb(closedOn) : null,
          eventSeq: { increment: 1 },
        },
      });
      if (updated.count !== 1) return null;
      const { eventSeq } = await tx.case.findUniqueOrThrow({
        where: { id: caseId },
        select: { eventSeq: true },
      });
      const row = await tx.caseEvent.create({ data: eventCreateData(caseId, eventSeq, event) });
      return toEvent(row);
    });
  }

  async appendEvent(caseId: string, event: NewEventData): Promise<CaseEventRecord> {
    return this.prisma.$transaction(async (tx) => {
      // The increment takes a row lock, so concurrent events get distinct seq.
      const seq = await nextSeq(tx, caseId);
      const row = await tx.caseEvent.create({ data: eventCreateData(caseId, seq, event) });
      return toEvent(row);
    });
  }

  async listEvents(caseId: string): Promise<CaseEventRecord[]> {
    const rows = await this.prisma.caseEvent.findMany({ where: { caseId }, orderBy: { seq: 'asc' } });
    return rows.map(toEvent);
  }

  async releaseCase(caseId: string, copies: NewCardCopy[]): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const released = await tx.case.updateMany({
        where: { id: caseId, deliveryPending: true },
        data: { deliveryPending: false },
      });
      if (released.count !== 1) return false;
      await tx.caseCard.createMany({ data: copies.map((c) => cardCreateData(caseId, c)) });
      return true;
    });
  }

  async listCards(caseId: string): Promise<CardCopy[]> {
    const rows = await this.prisma.caseCard.findMany({ where: { caseId }, orderBy: { id: 'asc' } });
    return rows.map(toCard);
  }

  async listGroupCards(kind: CardKind, caseIds: string[]): Promise<CardCopy[]> {
    if (caseIds.length === 0) return [];
    const rows = await this.prisma.caseCard.findMany({ where: { caseId: { in: caseIds }, kind } });
    return rows.map(toCard);
  }

  async addCards(caseId: string, copies: NewCardCopy[]): Promise<void> {
    if (copies.length === 0) return;
    await this.prisma.caseCard.createMany({
      data: copies.map((c) => cardCreateData(caseId, c)),
      skipDuplicates: true,
    });
  }

  async removeCard(copyId: string): Promise<void> {
    await this.prisma.caseCard.deleteMany({ where: { id: copyId } });
  }

  async markCardDelivered(copyId: string, messageId: number, notices: NewCardNotice[] = []): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.caseCard.updateMany({
        where: { id: copyId, deliveryPending: true },
        data: { deliveryPending: false, messageId },
      });
      if (updated.count !== 1) return false;
      await queueNoticesIn(tx, notices, false);
      return true;
    });
  }

  async setCardMessage(
    copyId: string,
    messageId: number,
    threadId: number | null,
    notices: NewCardNotice[] = [],
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      // A reposted card shows the current state.
      await tx.caseCard.updateMany({
        where: { id: copyId },
        data: { deliveryPending: false, refreshPending: false, messageId, threadId },
      });
      await queueNoticesIn(tx, notices, true);
    });
  }

  async queueNotices(notices: NewCardNotice[], options: { rearm?: boolean } = {}): Promise<void> {
    if (notices.length === 0) return;
    await this.prisma.$transaction((tx) => queueNoticesIn(tx, notices, options.rearm ?? false));
  }

  async listPendingNotices(cardId: string): Promise<CardNotice[]> {
    const rows = await this.prisma.caseCardNotice.findMany({
      where: { cardId, deliveryPending: true },
      orderBy: { event: { seq: 'asc' } },
    });
    return rows.map(toNotice);
  }

  async markNoticeDelivered(noticeId: string): Promise<boolean> {
    const updated = await this.prisma.caseCardNotice.updateMany({
      where: { id: noticeId, deliveryPending: true },
      data: { deliveryPending: false },
    });
    return updated.count === 1;
  }

  async findCardByMessage(chatId: number, messageId: number): Promise<CardCopy | null> {
    const row = await this.prisma.caseCard.findFirst({ where: { chatId: BigInt(chatId), messageId } });
    return row ? toCard(row) : null;
  }

  async markRefreshPending(caseId: string): Promise<void> {
    await this.prisma.caseCard.updateMany({
      where: { caseId, deliveryPending: false, messageId: { not: null } },
      data: { refreshPending: true },
    });
  }

  async clearRefreshPending(copyId: string): Promise<void> {
    await this.prisma.caseCard.updateMany({ where: { id: copyId }, data: { refreshPending: false } });
  }

  async listCaseIdsWithPendingDelivery(): Promise<string[]> {
    const cards = await this.prisma.caseCard.findMany({
      where: {
        OR: [{ deliveryPending: true }, { refreshPending: true }, { notices: { some: { deliveryPending: true } } }],
      },
      distinct: ['caseId'],
      select: { caseId: true },
    });
    return cards.map((r) => r.caseId);
  }

  async countPendingDms(): Promise<{ cards: number; notices: number; reviewers: number }> {
    const cards = await this.prisma.caseCard.findMany({
      where: { kind: 'DM_CARD', deliveryPending: true },
      select: { chatId: true },
    });
    const notices = await this.prisma.caseCardNotice.findMany({
      where: { deliveryPending: true, card: { kind: 'DM_CARD' } },
      select: { card: { select: { chatId: true } } },
    });
    const reviewers = new Set([...cards.map((r) => r.chatId), ...notices.map((n) => n.card.chatId)]);
    return { cards: cards.length, notices: notices.length, reviewers: reviewers.size };
  }

  async listOpenCases(routeKey: string): Promise<CaseRecord[]> {
    const rows = await this.prisma.case.findMany({
      where: { routeKey, deliveryPending: false, status: { in: [...OPEN_STATUSES] } },
      orderBy: [{ submittedOn: 'asc' }, { reference: 'asc' }],
      include: { submitter: true },
    });
    return rows.map(toCase);
  }

  async listClosedSince(routeKey: string, since: IsoDate): Promise<CaseRecord[]> {
    const rows = await this.prisma.case.findMany({
      where: { routeKey, deliveryPending: false, status: { in: CLOSED }, closedOn: { gte: isoDateToDb(since) } },
      orderBy: [{ closedOn: 'desc' }, { reference: 'asc' }],
      include: { submitter: true },
    });
    return rows.map(toCase);
  }

  async countClosed(routeKey: string): Promise<ClosedCounts> {
    const groups = await this.prisma.case.groupBy({
      by: ['status'],
      where: { routeKey, deliveryPending: false, status: { in: CLOSED } },
      _count: { _all: true },
    });
    const counts: ClosedCounts = { IMPLEMENTED: 0, DECLINED: 0, WITHDRAWN: 0 };
    for (const group of groups) {
      if (group.status === 'IMPLEMENTED' || group.status === 'DECLINED' || group.status === 'WITHDRAWN') {
        counts[group.status] = group._count._all;
      }
    }
    return counts;
  }

  async listNamedCasesOf(telegramUserId: number, offset: number, limit: number): Promise<{ total: number; records: CaseRecord[] }> {
    // Only named cases have a submitter row; the anonymous flag is checked as well.
    const where: Prisma.CaseWhereInput = { anonymous: false, submitter: { is: { telegramUserId: BigInt(telegramUserId) } } };
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.case.count({ where }),
      this.prisma.case.findMany({
        where,
        orderBy: [{ submittedAt: 'desc' }, { reference: 'asc' }],
        skip: offset,
        take: limit,
        include: { submitter: true },
      }),
    ]);
    return { total, records: rows.map(toCase) };
  }

  async getSetting(key: string): Promise<string | null> {
    const row = await this.prisma.botSetting.findUnique({ where: { key } });
    return row?.value ?? null;
  }

  async setSetting(key: string, value: string): Promise<void> {
    await this.prisma.botSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
  }

  async listPendingCaseIds(): Promise<string[]> {
    const rows = await this.prisma.case.findMany({
      where: { deliveryPending: true },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  async listPendingEvents(): Promise<CaseEventRecord[]> {
    const rows = await this.prisma.caseEvent.findMany({
      where: { deliveryPending: true },
      orderBy: [{ caseId: 'asc' }, { seq: 'asc' }],
    });
    return rows.map(toEvent);
  }

  async markEventDelivered(eventId: string): Promise<void> {
    await this.prisma.caseEvent.update({ where: { id: eventId }, data: { deliveryPending: false } });
  }

  async listPushPending(caseId?: string): Promise<CaseEventRecord[]> {
    const rows = await this.prisma.caseEvent.findMany({
      where: { pushPending: true, ...(caseId ? { caseId } : {}) },
      orderBy: [{ caseId: 'asc' }, { seq: 'asc' }],
    });
    return rows.map(toEvent);
  }

  async clearPushPending(eventId: string): Promise<boolean> {
    const updated = await this.prisma.caseEvent.updateMany({
      where: { id: eventId, pushPending: true },
      data: { pushPending: false },
    });
    return updated.count === 1;
  }

  async listClosedOnOrBefore(cutoff: IsoDate): Promise<CaseRecord[]> {
    const rows = await this.prisma.case.findMany({
      where: { status: { in: CLOSED }, closedOn: { lte: isoDateToDb(cutoff) } },
      include: { submitter: true },
    });
    return rows.map(toCase);
  }

  async deleteClosedOnOrBefore(cutoff: IsoDate): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      const doomed = await tx.case.findMany({
        where: { status: { in: CLOSED }, closedOn: { lte: isoDateToDb(cutoff) } },
        select: { id: true, submitterId: true },
      });
      if (doomed.length === 0) return 0;
      const ids = doomed.map((c) => c.id);
      const submitterIds = doomed
        .map((c) => c.submitterId)
        .filter((id): id is string => id !== null);
      // Events go with their case through ON DELETE CASCADE.
      await tx.case.deleteMany({ where: { id: { in: ids } } });
      if (submitterIds.length > 0) {
        await tx.submitter.deleteMany({ where: { id: { in: submitterIds } } });
      }
      return ids.length;
    });
  }
}
