import { describe, expect, it } from 'vitest';
import { createLogger } from '../../src/logger';
import { CaseService, ReferenceExhaustedError } from '../../src/services/caseService';
import { DAILY_ADDITION_LIMIT } from '../../src/domain/limits';
import { runRetention } from '../../src/services/retention';
import type { CaseDraftInput } from '../../src/domain/domain.types';
import { MemoryCaseStore } from '../helpers/memoryStore';

const draft: CaseDraftInput = {
  type: 'IDEA',
  department: 'IT',
  region: null,
  sentiment: null,
  body: 'Problem',
  solution: 'Solution',
  routeKey: 'team',
};

describe('CaseService', () => {
  it('retries the public reference on collision', async () => {
    const store = new MemoryCaseStore();
    const refs = ['UZ-AAAA', 'UZ-AAAA', 'UZ-CCCC'];
    const svc = new CaseService(store, { generateReference: () => refs.shift()! });
    expect((await svc.createCase(draft, null)).record.reference).toBe('UZ-AAAA');
    expect((await svc.createCase(draft, null)).record.reference).toBe('UZ-CCCC');
    const stuck = new CaseService(store, { generateReference: () => 'UZ-AAAA' });
    await expect(stuck.createCase(draft, null)).rejects.toBeInstanceOf(ReferenceExhaustedError);
  });

  it('creates an anonymous case without identity or time of day', async () => {
    const store = new MemoryCaseStore();
    const svc = new CaseService(store, { clock: () => new Date('2026-10-03T12:00:00Z') });
    const { record, accessKey } = await svc.createCase(draft, null);
    expect(record).toMatchObject({ anonymous: true, submitter: null, submittedAt: null, submittedOn: '2026-10-03' });
    expect((await svc.findByAccessKey(accessKey))?.id).toBe(record.id);
    expect(await svc.findByAccessKey('AAAA-AAAA-AAAA-AAAA')).toBeNull();
  });

  it('enforces the reviewer rules through the service', async () => {
    const store = new MemoryCaseStore();
    const svc = new CaseService(store);
    const { record } = await svc.createCase(draft, null);
    expect(await svc.reviewerSetStatus(record.id, 'IMPLEMENTED', { id: 1, name: 'Rita' }, null)).toEqual({ ok: false, reason: 'text_required' });
    expect((await svc.reviewerSetStatus(record.id, 'IMPLEMENTED', { id: 1, name: 'Rita' }, 'Done')).ok).toBe(true);
    expect(await svc.reviewerSetStatus(record.id, 'DECLINED', { id: 1, name: 'Rita' }, 'No')).toEqual({ ok: false, reason: 'closed' });
    expect(await svc.requestWithdraw(record.id)).toEqual({ ok: false, reason: 'closed' });
    expect(await svc.reviewerSetStatus('00000000-0000-4000-8000-000000000000', 'SEEN', { id: 1, name: 'Rita' }, null)).toEqual({ ok: false, reason: 'missing' });
  });

  it('caps the details added to one case per Berlin day', async () => {
    const store = new MemoryCaseStore();
    const now = { value: new Date('2026-10-03T10:00:00Z') };
    const svc = new CaseService(store, { clock: () => now.value });
    const { record } = await svc.createCase(draft, null);
    for (let i = 0; i < DAILY_ADDITION_LIMIT; i += 1) expect((await svc.addDetail(record.id, `Detail ${i}`)).ok).toBe(true);
    expect(await svc.addDetail(record.id, 'One too many')).toEqual({ ok: false, reason: 'limit' });
    now.value = new Date('2026-10-04T10:00:00Z');
    expect((await svc.addDetail(record.id, 'Next day')).ok).toBe(true);
  });

  it('deletes closed cases 12 months after closing', async () => {
    const store = new MemoryCaseStore();
    const now = { value: new Date('2025-10-03T10:00:00Z') };
    const svc = new CaseService(store, { clock: () => now.value });
    const { record } = await svc.createCase(draft, null);
    await svc.reviewerSetStatus(record.id, 'DECLINED', { id: 1, name: 'Rita' }, 'No');
    now.value = new Date('2026-10-02T10:00:00Z');
    expect(await runRetention(store, createLogger('silent'), () => now.value)).toBe(0);
    now.value = new Date('2026-10-03T10:00:00Z');
    expect(await runRetention(store, createLogger('silent'), () => now.value)).toBe(1);
    expect(await store.findCaseById(record.id)).toBeNull();
  });
});
