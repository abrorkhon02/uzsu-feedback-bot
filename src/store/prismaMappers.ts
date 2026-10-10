import { dbToIsoDate, isoDateToDb } from '../domain/dates';
import type { CardCopy, CardNotice, NewCardCopy, CaseEventRecord, CaseRecord } from '../domain/domain.types';
import type { NewEventData } from './store.types';
import type { CaseRow, EventRow, CardRow, NoticeRow } from './prismaStore.types';

export function toNotice(row: NoticeRow): CardNotice {
  return {
    id: row.id,
    cardId: row.cardId,
    eventId: row.eventId,
    deliveryPending: row.deliveryPending,
  };
}

export function toCard(row: CardRow): CardCopy {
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

export function cardCreateData(caseId: string, copy: NewCardCopy) {
  return {
    id: copy.id,
    caseId,
    kind: copy.kind,
    chatId: BigInt(copy.chatId),
    threadId: copy.threadId,
  };
}

export function toCase(row: CaseRow): CaseRecord {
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

export function toEvent(row: EventRow): CaseEventRecord {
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

export function eventCreateData(caseId: string, seq: number, event: NewEventData) {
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

// The increment holds the case row lock, so concurrent events get distinct seq values.
