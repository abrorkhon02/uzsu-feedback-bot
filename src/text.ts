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

/** A quoted block; escapes its argument. */
export const quote = (text: string) => `<blockquote>${escapeHtml(text)}</blockquote>`;

/**
 * Where the bot's username comes from, for the case deep links. Set once by
 * createApp from the bot's own getMe answer (botInfo); before that, or
 * without it, references are shown as plain text.
 */
let botUsername: () => string | undefined = () => undefined;

export function setBotUsername(source: () => string | undefined): void {
  botUsername = source;
}

/** The deep link that opens a case in the bot: https://t.me/<bot>?start=case_<REF>. */
export function caseDeepLink(reference: string): string | null {
  let username: string | undefined;
  try {
    username = botUsername();
  } catch {
    username = undefined;
  }
  return username ? `https://t.me/${username}?start=case_${encodeURIComponent(reference)}` : null;
}

/**
 * A case reference as shown in every message: a link to the case in the
 * bot. Telegram cannot combine code with a link, so the text is plain.
 */
export function caseLink(reference: string): string {
  const url = caseDeepLink(reference);
  return url ? `<a href="${escapeHtml(url)}">${escapeHtml(reference)}</a>` : escapeHtml(reference);
}

/**
 * Packs whole blocks into messages of at most `max` characters as Telegram
 * counts them (tags not counted), joined by
 * `separator`, so a block (a blockquote with its heading) is never cut
 * across two messages. A single block longer than `max` is split by lines.
 */
export function packBlocks(blocks: string[], max = MESSAGE_CHUNK, separator = '\n'): string[] {
  const parts: string[] = [];
  let current: string | null = null;
  for (const block of blocks) {
    const candidate: string = current === null ? block : `${current}${separator}${block}`;
    if (visibleLength(candidate) <= max) {
      current = candidate;
      continue;
    }
    if (current !== null) parts.push(current);
    current = null;
    if (visibleLength(block) <= max) {
      current = block;
    } else {
      parts.push(...splitMessage(block, max));
    }
  }
  if (current !== null) parts.push(current);
  return parts.length > 0 ? parts : [''];
}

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
