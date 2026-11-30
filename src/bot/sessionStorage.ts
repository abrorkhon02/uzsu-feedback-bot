import type { StorageAdapter } from 'grammy';
import type { Entry } from './sessionStorage.types';

// Unlike grammY's MemorySessionStorage, purge() drops idle entries without waiting for the
// same chat to return, so drafts and status contexts never linger in memory. Nothing is written to disk.
export class PurgingMemoryStorage<T> implements StorageAdapter<T> {
  private readonly entries = new Map<string, Entry<T>>();

  public constructor(
    private readonly ttlMs: number,
    private readonly now: () => number,
    private readonly scrub?: (value: T, now: number) => void,
  ) {}

  public read(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    const t = this.now();
    if (entry.expiresAt <= t) {
      this.entries.delete(key);
      return undefined;
    }
    this.scrub?.(entry.value, t);
    return entry.value;
  }

  public write(key: string, value: T): void {
    this.entries.set(key, { value, expiresAt: this.now() + this.ttlMs });
  }

  public delete(key: string): void {
    this.entries.delete(key);
  }

  public purge(): number {
    const t = this.now();
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= t) {
        this.entries.delete(key);
        removed += 1;
      } else {
        this.scrub?.(entry.value, t);
      }
    }
    return removed;
  }

  public values(): T[] {
    return [...this.entries.values()].map((e) => e.value);
  }

  public get size(): number {
    return this.entries.size;
  }
}
