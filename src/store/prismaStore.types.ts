import type { Prisma } from '@prisma/client';

export type CaseRow = Prisma.CaseGetPayload<{ include: { submitter: true } }>;

export type EventRow = Prisma.CaseEventGetPayload<object>;

export type CardRow = Prisma.CaseCardGetPayload<object>;

export type NoticeRow = Prisma.CaseCardNoticeGetPayload<object>;

export type Tx = Prisma.TransactionClient;
