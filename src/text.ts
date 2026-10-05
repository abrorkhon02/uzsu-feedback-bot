/** Upper bound for one outgoing message, below Telegram's 4096 limit. */
export const MESSAGE_CHUNK = 4000;

/** Telegram's limit for one message, counted after HTML parsing. */
export const TELEGRAM_MAX_TEXT = 4096;

/** Escapes text for Telegram's HTML parse mode. Every user-supplied value goes through this. */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Bold, already-safe HTML. */
export const bold = (html: string) => `<b>${html}</b>`;
/** Monospace, tap-to-copy; escapes its argument. */
export const code = (text: string) => `<code>${escapeHtml(text)}</code>`;

/** Length of HTML as Telegram counts it: tags removed, entities as one character. */
export function visibleLength(html: string): number {
  return html.replace(/<[^>]*>/g, '').replace(/&(?:amp|lt|gt|quot|#\d+);/g, '_').length;
}

/** Cuts escaped HTML text to at most `max` characters without splitting an entity. */
function safeCut(text: string, max: number): number {
  const amp = text.lastIndexOf('&', max - 1);
  if (amp >= 0 && amp > max - 8) {
    const semi = text.indexOf(';', amp);
    if (semi >= max) return amp > 0 ? amp : max;
  }
  return max;
}

/**
 * Splits text into messages of at most `max` characters, breaking at line
 * ends where possible and inside a line only when the line itself is longer.
 * A break inside a line never splits an HTML entity; tags never span lines.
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
      const cut = safeCut(rest, max);
      parts.push(rest.slice(0, cut));
      rest = rest.slice(cut);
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
