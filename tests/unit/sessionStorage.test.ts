import { describe, expect, it } from 'vitest';
import { initialSession, scrubSession, SESSION_TTL_MS, STATUS_CONTEXT_TTL_MS } from '../../src/bot/context';
import { PurgingMemoryStorage } from '../../src/bot/sessionStorage';
import type { SessionData } from '../../src/bot/context.types';

describe('PurgingMemoryStorage', () => {
  it('drops idle entries on purge without the key being read again', () => {
    let t = 0;
    const storage = new PurgingMemoryStorage<SessionData>(SESSION_TTL_MS, () => t, scrubSession);
    storage.write('1', initialSession());
    storage.write('2', initialSession());
    t = SESSION_TTL_MS - 1;
    storage.write('2', initialSession()); // touched, so it lives longer
    t = SESSION_TTL_MS;
    expect(storage.purge()).toBe(1);
    expect(storage.size).toBe(1);
    expect(storage.read('1')).toBeUndefined();
  });

  it('scrubs an expired /status context from a live entry', () => {
    let t = 0;
    const storage = new PurgingMemoryStorage<SessionData>(SESSION_TTL_MS, () => t, scrubSession);
    storage.write('1', {
      step: 'confirm_withdraw',
      draft: {},
      status: { caseId: 'case-1', expiresAt: STATUS_CONTEXT_TTL_MS, messageId: null },
      builderId: null,
      draftToken: null,
    });
    t = STATUS_CONTEXT_TTL_MS - 1;
    storage.purge();
    expect(storage.values()[0]!.status?.caseId).toBe('case-1');
    t = STATUS_CONTEXT_TTL_MS;
    storage.purge();
    expect(storage.values()[0]).toEqual({ step: 'idle', builderId: null, draftToken: null, draft: {}, status: null });
  });

  it('expires on read as well', () => {
    let t = 0;
    const storage = new PurgingMemoryStorage<string>(100, () => t);
    storage.write('k', 'v');
    t = 100;
    expect(storage.read('k')).toBeUndefined();
    expect(storage.size).toBe(0);
  });
});
