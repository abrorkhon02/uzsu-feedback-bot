import { describe, expect, it } from 'vitest';
import { SensitiveGroupGuard } from '../../src/services/sensitiveGuard';
import type { RoutingConfig } from '../../src/config.types';
import { createLogger } from '../../src/logger';

describe('SensitiveGroupGuard.invalidate', () => {
  it('does not cache a check that started before the invalidation', async () => {
    let members = 2;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const api = {
      getChatMemberCount: async () => {
        calls += 1;
        const seen = members;
        if (calls === 1) await gate;
        return seen;
      },
      getChatMember: () => Promise.resolve({ status: 'member' }),
      sendMessage: () => Promise.resolve({}),
    };
    const routing = { sensitive: { chatId: -1, topicId: 1 }, sensitiveReviewers: [10] } as unknown as RoutingConfig;
    const guard = new SensitiveGroupGuard(api as never, routing, createLogger('silent'));

    const first = guard.allows();
    members = 3;
    guard.invalidate();
    release();
    expect(await first).toBe(true);
    expect(await guard.allows()).toBe(false);
  });
});
