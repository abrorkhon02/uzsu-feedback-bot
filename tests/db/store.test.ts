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
  routeKey: 'team',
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
        `INSERT INTO cases (id, reference, access_key_hash, anonymous, type, department, body, route_key, submitted_on, submitted_at)
         VALUES ($1::uuid, 'UZ-TEST', repeat('a', 64), true, 'IDEA', 'IT', 'x', 'team', '2026-10-03', $2::timestamptz)`,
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
        Math.floor(Math.random() * 1e6) + 1,
        occurredAt,
        actor,
      );
    await expect(insert('2026-10-03T12:00:00Z', null)).rejects.toThrow(/time of day/);
    await expect(insert(null, 777)).rejects.toThrow(/case_events_actor_matches_kind/);
    await expect(insert(null, null)).resolves.toBe(1);
  });
});

describe('routing and card copy constraints', () => {
  const insertCase = (type: string, route: string, department: string | null, region: string | null = null) =>
    prisma.$executeRawUnsafe(
      `INSERT INTO cases (id, reference, access_key_hash, anonymous, type, department, region, body, route_key, submitted_on)
       VALUES ($1::uuid, 'UZ-' || substr(md5(random()::text), 1, 4), md5(random()::text) || md5(random()::text), true,
               $2::"CaseType", $3, $4, 'x', $5, '2026-10-03')`,
      newId(),
      type,
      department,
      region,
      route,
    );

  it('ties the route to the case type', async () => {
    await expect(insertCase('IDEA', 'team', 'IT')).resolves.toBe(1);
    await expect(insertCase('FEEDBACK', 'team', 'OPERATIONS', 'Bayern')).resolves.toBe(1);
    await expect(insertCase('PERSON', 'sensitive', null)).resolves.toBe(1);
    await expect(insertCase('COMPLIANCE', 'global', null)).resolves.toBe(1);
    await expect(insertCase('IDEA', 'team', null)).rejects.toThrow(/cases_route_matches_type/);
    await expect(insertCase('PERSON', 'team', 'IT')).rejects.toThrow(/cases_route_matches_type/);
    await expect(insertCase('COMPLIANCE', 'team', 'GENERAL')).rejects.toThrow(/cases_route_matches_type/);
    await expect(insertCase('IDEA', 'sensitive', null)).rejects.toThrow(/cases_route_matches_type/);
    await expect(insertCase('PERSON', 'sensitive', 'IT')).rejects.toThrow(/cases_route_matches_type/);
    await expect(insertCase('PERSON', 'global', null, 'Bayern')).rejects.toThrow(/cases_route_matches_type/);
  });

  const sensitiveDraft: CaseDraftInput = { ...draft, type: 'PERSON', department: null, sentiment: null, routeKey: 'sensitive' };
  const globalDraft: CaseDraftInput = { ...draft, type: 'COMPLIANCE', department: null, sentiment: null, routeKey: 'global' };

  /** A named case released to reviewers without copies yet. */
  async function released(input: CaseDraftInput) {
    const { record } = await service().createCase(input, named);
    expect(await store.releaseCase(record.id, [])).toBe(true);
    return record;
  }

  const insertCard = (
    caseId: string,
    kind: 'TEAM_CARD' | 'DM_CARD',
    chatId: number,
    fields: { threadId?: number | null; messageId?: number | null; pending?: boolean } = {},
  ) =>
    prisma.$executeRawUnsafe(
      `INSERT INTO case_cards (id, case_id, kind, chat_id, thread_id, message_id, delivery_pending)
       VALUES ($1::uuid, $2::uuid, $3::"CardKind", $4, $5, $6, $7)`,
      newId(),
      caseId,
      kind,
      chatId,
      fields.threadId ?? null,
      fields.messageId ?? null,
      fields.pending ?? true,
    );

  it('allows only the copies the route calls for: no team copy for a person or compliance case', async () => {
    const team = await released(draft);
    const sensitive = await released(sensitiveDraft);
    const global = await released(globalDraft);
    await expect(insertCard(team.id, 'TEAM_CARD', -1001, { threadId: 7 })).resolves.toBe(1);
    await expect(insertCard(team.id, 'DM_CARD', 7770001)).rejects.toThrow(/card copy kind not allowed for this route/);
    for (const record of [sensitive, global]) {
      await expect(insertCard(record.id, 'DM_CARD', 7770003)).resolves.toBe(1);
      await expect(insertCard(record.id, 'TEAM_CARD', -1001, { threadId: 7 })).rejects.toThrow(
        /card copy kind not allowed for this route/,
      );
    }
    // Moving an existing copy to the other kind is refused too.
    await expect(
      prisma.$executeRawUnsafe(
        `UPDATE case_cards SET kind = 'TEAM_CARD', chat_id = -1001 WHERE case_id = $1::uuid`,
        sensitive.id,
      ),
    ).rejects.toThrow(/card copy kind not allowed for this route/);
  });

  it('gives an anonymous case no copies before its release', async () => {
    const pending = (await service().createCase(draft, null)).record;
    await expect(insertCard(pending.id, 'TEAM_CARD', -1001)).rejects.toThrow(/only once released/);
    await expect(store.releaseCase(pending.id, [{ id: newId(), kind: 'TEAM_CARD', chatId: -1001, threadId: 7 }])).resolves.toBe(true);
    await expect(store.releaseCase(pending.id, [{ id: newId(), kind: 'TEAM_CARD', chatId: -1001, threadId: 7 }])).resolves.toBe(false);
    expect(await store.listCards(pending.id)).toHaveLength(1);
  });

  it('checks the chat type and the pending state of a copy', async () => {
    const sensitive = await released(sensitiveDraft);
    const team = await released(draft);
    await expect(insertCard(sensitive.id, 'DM_CARD', -1001)).rejects.toThrow(/case_cards_chat_matches_kind/);
    await expect(insertCard(sensitive.id, 'DM_CARD', 7770001, { threadId: 3 })).rejects.toThrow(/case_cards_chat_matches_kind/);
    await expect(insertCard(team.id, 'TEAM_CARD', 6660001)).rejects.toThrow(/case_cards_chat_matches_kind/);
    await expect(insertCard(sensitive.id, 'DM_CARD', 7770001, { pending: false })).rejects.toThrow(
      /case_cards_pending_matches_message/,
    );
    await expect(insertCard(sensitive.id, 'DM_CARD', 7770001, { messageId: 5 })).rejects.toThrow(
      /case_cards_pending_matches_message/,
    );
    await expect(insertCard(sensitive.id, 'DM_CARD', 7770001)).resolves.toBe(1);
    await expect(insertCard(sensitive.id, 'DM_CARD', 7770001)).rejects.toThrow(/case_cards_case_id_kind_chat_id_key|23505/);
  });

  it('marks a copy delivered only once and counts failing DMs without ids', async () => {
    const sensitive = await released(sensitiveDraft);
    await store.addCards(sensitive.id, [
      { id: newId(), kind: 'DM_CARD', chatId: 7770001, threadId: null },
      { id: newId(), kind: 'DM_CARD', chatId: 7770002, threadId: null },
    ]);
    expect(await store.countPendingDmCards()).toEqual({ cards: 2, reviewers: 2 });
    expect(await store.listCaseIdsWithPendingCards()).toEqual([sensitive.id]);
    const [first] = await store.listCards(sensitive.id);
    expect(await store.markCardDelivered(first!.id, 41)).toBe(true);
    expect(await store.markCardDelivered(first!.id, 42)).toBe(false);
    expect((await store.listCards(sensitive.id)).find((c) => c.id === first!.id)).toMatchObject({
      messageId: 41,
      deliveryPending: false,
    });
    expect(await store.countPendingDmCards()).toEqual({ cards: 1, reviewers: 1 });
  });
});

describe('ordering and push constraints', () => {
  async function insertEvent(
    caseId: string,
    fields: { seq: number | null; pendingOrder: number | null; kind?: string; occurredAt?: string | null; pending?: boolean; push?: boolean; superseded?: boolean; actor?: number | null },
  ) {
    return prisma.$executeRawUnsafe(
      `INSERT INTO case_events (id, case_id, seq, pending_order, kind, occurred_on, occurred_at, delivery_pending, push_pending, superseded, actor_reviewer_id)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5::"CaseEventKind", '2026-10-03', $6::timestamptz, $7, $8, $9, $10)`,
      newId(),
      caseId,
      fields.seq,
      fields.pendingOrder,
      fields.kind ?? 'SUBMITTER_ADDITION',
      fields.occurredAt ?? null,
      fields.pending ?? true,
      fields.push ?? false,
      fields.superseded ?? false,
      fields.actor ?? null,
    );
  }

  it('allows a missing seq only for a pending, time-free anonymous submitter action', async () => {
    const anonymousCase = (await service().createCase(draft, null)).record;
    const namedCase = (await service().createCase(draft, named)).record;
    await expect(insertEvent(anonymousCase.id, { seq: null, pendingOrder: 1 })).resolves.toBe(1);
    await expect(insertEvent(anonymousCase.id, { seq: null, pendingOrder: 1 })).rejects.toThrow(/pending_order/);
    await expect(insertEvent(anonymousCase.id, { seq: null, pendingOrder: null })).rejects.toThrow(/case_events_seq_or_pending_order/);
    await expect(insertEvent(anonymousCase.id, { seq: null, pendingOrder: 2, pending: false })).rejects.toThrow(/case_events_seq_or_pending_order/);
    await expect(insertEvent(anonymousCase.id, { seq: 5, pendingOrder: 3 })).rejects.toThrow(/case_events_seq_or_pending_order/);
    await expect(
      insertEvent(anonymousCase.id, { seq: null, pendingOrder: 4, kind: 'PUBLIC_REPLY', actor: 777, occurredAt: '2026-10-03T12:00:00Z' }),
    ).rejects.toThrow(/case_events_seq_or_pending_order/);
    // A named submitter action always carries a time, so it always has a seq.
    await expect(insertEvent(namedCase.id, { seq: null, pendingOrder: 1 })).rejects.toThrow(/named submitter events must store a time/);
  });

  it('refuses a push flag on an anonymous case and on non-pushable kinds', async () => {
    const anonymousCase = (await service().createCase(draft, null)).record;
    const namedCase = (await service().createCase(draft, named)).record;
    const reviewerEvent = { kind: 'PUBLIC_REPLY', actor: 777, occurredAt: '2026-10-03T12:00:00Z', pending: false, push: true };
    await expect(insertEvent(anonymousCase.id, { seq: 1, pendingOrder: null, ...reviewerEvent })).rejects.toThrow(/never pushed/);
    await expect(insertEvent(namedCase.id, { seq: 1, pendingOrder: null, ...reviewerEvent })).resolves.toBe(1);
    await expect(
      insertEvent(namedCase.id, { seq: 2, pendingOrder: null, ...reviewerEvent, kind: 'INTERNAL_NOTE' }),
    ).rejects.toThrow(/case_events_push_kind/);
  });

  it('allows superseded only on a settled withdrawal', async () => {
    const anonymousCase = (await service().createCase(draft, null)).record;
    await expect(
      insertEvent(anonymousCase.id, { seq: 1, pendingOrder: null, kind: 'WITHDRAWN', pending: false, superseded: true }),
    ).resolves.toBe(1);
    await expect(
      insertEvent(anonymousCase.id, { seq: 2, pendingOrder: null, kind: 'WITHDRAWN', pending: true, superseded: true }),
    ).rejects.toThrow(/case_events_superseded_withdrawal/);
    await expect(
      insertEvent(anonymousCase.id, { seq: 3, pendingOrder: null, superseded: true }),
    ).rejects.toThrow(/case_events_superseded_withdrawal/);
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
