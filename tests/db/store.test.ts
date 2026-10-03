import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { newId } from '../../src/domain/keys';
import { CaseService, ReferenceExhaustedError } from '../../src/services/caseService';
import { runRetention } from '../../src/services/retention';
import { createLogger } from '../../src/logger';
import { PrismaCaseStore } from '../../src/store/prismaStore';
import type { CaseDraftInput } from '../../src/domain/types';
import { testPrisma, truncateAll } from '../helpers/harness';

const draft: CaseDraftInput = {
  type: 'FEEDBACK',
  department: 'IT',
  region: null,
  sentiment: 'POSITIVE',
  body: 'Nice website.',
  solution: null,
  routeKey: 'dept:IT',
};

const named = { telegramUserId: 5550001, chatId: 5550001, username: 'alice', displayName: 'Alice' };

let prisma: PrismaClient;
let store: PrismaCaseStore;
const now = { value: new Date('2026-10-03T12:00:00.000Z') };
const silent = createLogger('silent');

beforeEach(async () => {
  prisma = testPrisma();
  await truncateAll(prisma);
  store = new PrismaCaseStore(prisma);
  now.value = new Date('2026-10-03T12:00:00.000Z');
});

afterAll(async () => {
  await testPrisma().$disconnect();
});

function service(generateReference?: () => string) {
  return new CaseService(store, { clock: () => now.value, ...(generateReference ? { generateReference } : {}) });
}

describe('database constraints', () => {
  it('rejects an anonymous case with a submission time or a submitter', async () => {
    const insert = (submittedAt: string | null) =>
      prisma.$executeRawUnsafe(
        `INSERT INTO cases (id, reference, access_key_hash, anonymous, type, body, route_key, submitted_on, submitted_at)
         VALUES ($1::uuid, 'UZ-TEST', repeat('a', 64), true, 'IDEA', 'x', 'dept:IT', '2026-10-03', $2::timestamptz)`,
        newId(),
        submittedAt,
      );
    await expect(insert('2026-10-03T12:00:00Z')).rejects.toThrow(/cases_identity_matches_anonymity/);
    await expect(insert(null)).resolves.toBe(1);
  });

  it('rejects a time of day on a submitter event of an anonymous case', async () => {
    const { record } = await service().createCase(draft, null);
    const insert = (occurredAt: string | null, actor: number | null) =>
      prisma.$executeRawUnsafe(
        `INSERT INTO case_events (id, case_id, seq, kind, occurred_on, occurred_at, actor_reviewer_id)
         VALUES ($1::uuid, $2::uuid, $3, 'SUBMITTER_ADDITION', '2026-10-03', $4::timestamptz, $5)`,
        newId(),
        record.id,
        Math.floor(Math.random() * 1e6),
        occurredAt,
        actor,
      );
    await expect(insert('2026-10-03T12:00:00Z', null)).rejects.toThrow(/time of day/);
    await expect(insert(null, 777)).rejects.toThrow(/case_events_actor_matches_kind/);
    await expect(insert(null, null)).resolves.toBe(1);
  });
});

describe('PrismaCaseStore', () => {
  it('retries a taken reference and gives up after repeated collisions', async () => {
    const refs = ['UZ-AAAA', 'UZ-AAAA', 'UZ-AAAA', 'UZ-BBBB'];
    const first = await service(() => refs.shift()!).createCase(draft, null);
    expect(first.record.reference).toBe('UZ-AAAA');
    const second = await service(() => refs.shift()!).createCase(draft, named);
    expect(second.record.reference).toBe('UZ-BBBB');
    await expect(service(() => 'UZ-AAAA').createCase(draft, null)).rejects.toBeInstanceOf(ReferenceExhaustedError);
    // The failed named attempts left no orphaned submitter rows behind.
    expect(await prisma.submitter.count()).toBe(1);
  });

  it('stores only the SHA-256 hash of the access key', async () => {
    const { record, accessKey } = await service().createCase(draft, null);
    const rows = await prisma.$queryRaw<{ access_key_hash: string }[]>`
      SELECT access_key_hash FROM cases WHERE id = ${record.id}::uuid`;
    expect(rows[0]!.access_key_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0]!.access_key_hash).not.toContain(accessKey.replace(/-/g, ''));
    expect((await service().findByAccessKey(accessKey))?.id).toBe(record.id);
  });

  it('gives concurrent events distinct, ordered sequence numbers', async () => {
    const { record } = await service().createCase(draft, named);
    const svc = service();
    await Promise.all(Array.from({ length: 10 }, (_, i) => svc.reviewerReply(record.id, 777, `note ${i}`, 'INTERNAL_NOTE')));
    const events = await store.listEvents(record.id);
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('applies only one of two concurrent status changes from the same status', async () => {
    const { record } = await service().createCase(draft, named);
    const svc = service();
    const results = await Promise.all([
      svc.reviewerSetStatus(record.id, 'IN_PROGRESS', 1, null),
      svc.reviewerSetStatus(record.id, 'DECLINED', 2, 'No'),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await store.listEvents(record.id)).toHaveLength(1);
  });
});

describe('retention', () => {
  it('deletes cases closed 12 months ago with their events and submitter rows', async () => {
    const svc = service();
    now.value = new Date('2025-10-03T10:00:00.000Z');
    const oldNamed = await svc.createCase(draft, named);
    await svc.reviewerReply(oldNamed.record.id, 777, 'note', 'INTERNAL_NOTE');
    await svc.reviewerSetStatus(oldNamed.record.id, 'DECLINED', 777, 'No');
    const oldOpen = await svc.createCase(draft, null);

    now.value = new Date('2025-10-04T10:00:00.000Z');
    const recent = await svc.createCase(draft, null);
    await svc.reviewerSetStatus(recent.record.id, 'IMPLEMENTED', 777, 'Done');

    now.value = new Date('2026-10-03T10:00:00.000Z');
    expect(await runRetention(store, silent, () => now.value)).toBe(1);

    expect(await store.findCaseById(oldNamed.record.id)).toBeNull();
    expect(await prisma.caseEvent.count({ where: { caseId: oldNamed.record.id } })).toBe(0);
    expect(await prisma.submitter.count()).toBe(0);
    expect(await store.findCaseById(oldOpen.record.id)).not.toBeNull();
    expect(await store.findCaseById(recent.record.id)).not.toBeNull();

    now.value = new Date('2026-10-04T10:00:00.000Z');
    expect(await runRetention(store, silent, () => now.value)).toBe(1);
    expect(await store.findCaseById(recent.record.id)).toBeNull();
  });
});
