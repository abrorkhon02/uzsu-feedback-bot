import { Prisma, type PrismaClient } from '@prisma/client';
import { dbToIsoDate, isoDateToDb } from '../domain/dates';
import type {
  CardCopy,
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
  type NewCaseData,
  type NewEventData,
  type WithdrawalOutcome,
} from './types';

const CLOSED: CaseStatus[] = ['IMPLEMENTED', 'DECLINED', 'WITHDRAWN'];

type CaseRow = Prisma.CaseGetPayload<{ include: { submitter: true } }>;
type EventRow = Prisma.CaseEventGetPayload<object>;
type CardRow = Prisma.CaseCardGetPayload<object>;
type NoticeRow = Prisma.CaseCardNoticeGetPayload<object>;

async function queueNoticesIn(tx: Prisma.TransactionClient, notices: NewCardNotice[], rearm: boolean): Promise<void> {
  if (notices.length === 0) return;
  await tx.caseCardNotice.createMany({
    data: notices.map((n) => ({ id: n.id, cardId: n.cardId, eventId: n.eventId, actorName: n.actorName })),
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
    actorName: row.actorName,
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
    pendingOrder: row.pendingOrder,
    kind: row.kind,
    text: row.text,
    fromStatus: row.fromStatus,
    toStatus: row.toStatus,
    actorReviewerId: row.actorReviewerId === null ? null : Number(row.actorReviewerId),
    occurredOn: dbToIsoDate(row.occurredOn),
    occurredAt: row.occurredAt,
    deliveryPending: row.deliveryPending,
    superseded: row.superseded,
    pushPending: row.pushPending,
  };
}

function eventCreateData(
  caseId: string,
  order: { seq: number } | { pendingOrder: number },
  event: NewEventData,
) {
  return {
    id: event.id,
    caseId,
    seq: 'seq' in order ? order.seq : null,
    pendingOrder: 'pendingOrder' in order ? order.pendingOrder : null,
    kind: event.kind,
    text: event.text,
    fromStatus: event.fromStatus,
    toStatus: event.toStatus,
    actorReviewerId: event.actorReviewerId === null ? null : BigInt(event.actorReviewerId),
    occurredOn: isoDateToDb(event.occurredOn),
    occurredAt: event.occurredAt,
    deliveryPending: event.deliveryPending,
    pushPending: event.pushPending,
  };
}

const OPEN: CaseStatus[] = ['RECEIVED', 'SEEN', 'IN_PROGRESS'];

type Tx = Prisma.TransactionClient;

async function lockCase(tx: Tx, caseId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM "cases" WHERE "id" = ${caseId}::uuid FOR UPDATE`;
}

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
      const row = await tx.caseEvent.create({ data: eventCreateData(caseId, { seq: eventSeq }, event) });
      return toEvent(row);
    });
  }

  async appendEvent(caseId: string, event: NewEventData): Promise<CaseEventRecord> {
    return this.prisma.$transaction(async (tx) => {
      if (!event.deferSeq) {
        // The increment takes a row lock, so concurrent events get distinct seq.
        const seq = await nextSeq(tx, caseId);
        const row = await tx.caseEvent.create({ data: eventCreateData(caseId, { seq }, event) });
        return toEvent(row);
      }
      // A deferred event gets only its place among the case's pending
      // actions. The case row lock serialises concurrent appends.
      await lockCase(tx, caseId);
      const last = await tx.caseEvent.aggregate({
        where: { caseId, pendingOrder: { not: null } },
        _max: { pendingOrder: true },
      });
      const pendingOrder = (last._max.pendingOrder ?? 0) + 1;
      const row = await tx.caseEvent.create({ data: eventCreateData(caseId, { pendingOrder }, event) });
      return toEvent(row);
    });
  }

  async listEvents(caseId: string): Promise<CaseEventRecord[]> {
    const rows = await this.prisma.caseEvent.findMany({
      where: { caseId },
      orderBy: [{ seq: { sort: 'asc', nulls: 'last' } }, { pendingOrder: 'asc' }],
    });
    return rows.map(toEvent);
  }

  async assignSeq(eventId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const { caseId } = await tx.caseEvent.findUniqueOrThrow({ where: { id: eventId }, select: { caseId: true } });
      await lockCase(tx, caseId);
      const current = await tx.caseEvent.findUniqueOrThrow({ where: { id: eventId }, select: { seq: true } });
      if (current.seq !== null) return; // Already assigned by an earlier run.
      const seq = await nextSeq(tx, caseId);
      await tx.caseEvent.update({ where: { id: eventId }, data: { seq, pendingOrder: null } });
    });
  }

  async settleWithdrawal(eventId: string, closedOn: IsoDate): Promise<WithdrawalOutcome> {
    return this.prisma.$transaction(async (tx) => {
      const { caseId, kind } = await tx.caseEvent.findUniqueOrThrow({
        where: { id: eventId },
        select: { caseId: true, kind: true },
      });
      if (kind !== 'WITHDRAWN') throw new Error('not a withdrawal');
      await lockCase(tx, caseId);
      const current = await tx.caseEvent.findUniqueOrThrow({
        where: { id: eventId },
        select: { seq: true, superseded: true },
      });
      // A seq means the withdrawal was settled before (a named withdrawal,
      // or an anonymous one whose notice failed to send).
      if (current.seq !== null) return current.superseded ? 'superseded' : 'applied';
      const seq = await nextSeq(tx, caseId);
      const updated = await tx.case.updateMany({
        where: { id: caseId, status: { in: OPEN } },
        data: { status: 'WITHDRAWN', closedOn: isoDateToDb(closedOn) },
      });
      if (updated.count === 1) {
        await tx.caseEvent.update({ where: { id: eventId }, data: { seq, pendingOrder: null } });
        return 'applied';
      }
      await tx.caseEvent.update({
        where: { id: eventId },
        data: { seq, pendingOrder: null, superseded: true, deliveryPending: false },
      });
      return 'superseded';
    });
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
      await tx.caseCard.updateMany({ where: { id: copyId }, data: { deliveryPending: false, messageId, threadId } });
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

  async listCaseIdsWithPendingDelivery(): Promise<string[]> {
    const cards = await this.prisma.caseCard.findMany({
      where: { OR: [{ deliveryPending: true }, { notices: { some: { deliveryPending: true } } }] },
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

  async listPendingCaseIds(): Promise<string[]> {
    const rows = await this.prisma.case.findMany({
      where: { deliveryPending: true },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  async markCaseDelivered(caseId: string): Promise<void> {
    await this.prisma.case.update({ where: { id: caseId }, data: { deliveryPending: false } });
  }

  async listPendingEvents(): Promise<CaseEventRecord[]> {
    const rows = await this.prisma.caseEvent.findMany({
      where: { deliveryPending: true },
      orderBy: [{ caseId: 'asc' }, { seq: { sort: 'asc', nulls: 'last' } }, { pendingOrder: 'asc' }],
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
