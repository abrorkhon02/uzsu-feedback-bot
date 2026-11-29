/**
 * Serialises async work per key inside this process: work for one key runs
 * strictly one after another, work for different keys runs freely. The bot
 * runs as a single instance, so an in-process lock is enough.
 */
export class KeyedLock {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(work, work);
    const tail = result.catch(() => undefined);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }

  /** Keys with work queued or running. Exposed for tests. */
  get size(): number {
    return this.tails.size;
  }
}
