import { describe, expect, it } from 'vitest';
import { KeyedLock } from '../../src/keyedLock';

describe('KeyedLock', () => {
  it('runs work for one key strictly in order and other keys freely', async () => {
    const lock = new KeyedLock();
    const log: string[] = [];
    const step = (name: string, ms: number) => () =>
      new Promise<string>((resolve) =>
        setTimeout(() => {
          log.push(name);
          resolve(name);
        }, ms),
      );
    const results = await Promise.all([
      lock.run('a', step('a1', 30)),
      lock.run('a', step('a2', 1)),
      lock.run('b', step('b1', 5)),
    ]);
    expect(results).toEqual(['a1', 'a2', 'b1']);
    expect(log).toEqual(['b1', 'a1', 'a2']);
  });

  it('keeps going after a failure and forgets idle keys', async () => {
    const lock = new KeyedLock();
    await expect(lock.run('a', () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(lock.run('a', () => Promise.resolve(2))).resolves.toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(lock.size).toBe(0);
  });
});
