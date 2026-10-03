/** Upper bound for one outgoing message, below Telegram's 4096 limit. */
export const MESSAGE_CHUNK = 4000;

/**
 * Splits text into messages of at most `max` characters, breaking at line
 * ends where possible and inside a line only when the line itself is longer.
 */
export function splitMessage(text: string, max = MESSAGE_CHUNK): string[] {
  const parts: string[] = [];
  let current = '';
  const flush = () => {
    if (current.length > 0) parts.push(current);
    current = '';
  };
  for (const line of text.split('\n')) {
    const candidate = current.length === 0 ? line : `${current}\n${line}`;
    if (candidate.length <= max) {
      current = candidate;
      continue;
    }
    flush();
    let rest = line;
    while (rest.length > max) {
      parts.push(rest.slice(0, max));
      rest = rest.slice(max);
    }
    current = rest;
  }
  flush();
  return parts.length > 0 ? parts : [''];
}

export type Sleep = (ms: number) => Promise<void>;
export const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `fn` up to `delaysMs.length + 1` times, waiting the given delay
 * before each retry. `onFailure` sees every failed attempt; the last error
 * is rethrown.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  options: { delaysMs: number[]; sleep: Sleep; onFailure: (error: unknown, attempt: number) => void },
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      options.onFailure(error, attempt);
      const delay = options.delaysMs[attempt - 1];
      if (delay === undefined) throw error;
      await options.sleep(delay);
    }
  }
}
