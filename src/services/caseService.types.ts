import type { CaseEventRecord, CaseRecord, Clock } from '../domain/domain.types';

export interface CaseServiceOptions {
  clock?: Clock;
  generateReference?: () => string;
  generateAccessKey?: () => string;
}

export type ReviewerFailure = 'missing' | 'closed' | 'not_forward' | 'text_required' | 'conflict';

export type SubmitterFailure = 'closed' | 'limit';

export interface ReviewerActor {
  id: number;
  name: string;
}

export type ReplyFailure = 'missing' | 'duplicate';

export type ReplyKind = 'PUBLIC_REPLY' | 'INTERNAL_NOTE';

export interface CreatedCase {
  record: CaseRecord;
  accessKey: string;
}

export interface CaseChange {
  ok: true;
  record: CaseRecord;
  event: CaseEventRecord;
}

export interface CaseRefusal<Reason> {
  ok: false;
  reason: Reason;
}

export type CaseOutcome<Reason> = CaseChange | CaseRefusal<Reason>;
