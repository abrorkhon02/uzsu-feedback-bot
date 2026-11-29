import type { StorageAdapter } from 'grammy';

interface Entry<T> {
  value: T;
  expiresAt: number;
}

/**
 * In-memory session storage that, unlike grammY's MemorySessionStorage,
 * also drops idle entries without waiting for the same chat to come back:
 * purge() removes expired entries and lets `scrub` clear expired parts of
 * live ones. The bot calls purge() on a timer. Nothing is written to disk.
 */
export class PurgingMemoryStorage<T> implements StorageAdapter<T> {
  private readonly entries = new Map<string, Entry<T>>();

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number,
    private readonly scrub?: (value: T, now: number) => void,
  ) {}

  read(key: string): T | undefined {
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

  write(key: string, value: T): void {
    this.entries.set(key, { value, expiresAt: this.now() + this.ttlMs });
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  /** Removes expired entries and scrubs the rest. Returns the number removed. */
  purge(): number {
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

  /** Stored values, for tests and inspection. */
  values(): T[] {
    return [...this.entries.values()].map((e) => e.value);
  }

  get size(): number {
    return this.entries.size;
  }
}
