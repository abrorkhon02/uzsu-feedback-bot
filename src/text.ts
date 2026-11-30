import type { RefTarget, RetryOptions, Sleep } from './text.types';
import type { MessagePlace } from './domain/domain.types';
export const MESSAGE_CHUNK = 4000;

/** Telegram counts this limit after HTML parsing. */
export const TELEGRAM_MAX_TEXT = 4096;

/** Escapes text for Telegram's HTML parse mode. Every user-supplied value goes through this. */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export const bold = (html: string) => `<b>${html}</b>`;
export const code = (text: string) => `<code>${escapeHtml(text)}</code>`;

export const quote = (text: string) => `<blockquote>${escapeHtml(text)}</blockquote>`;

let botUsername: () => string | undefined = () => undefined;

export function setBotUsername(source: () => string | undefined): void {
  botUsername = source;
}

function caseDeepLink(reference: string): string | null {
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

export const IN_PRIVATE: RefTarget = { kind: 'private' };
export const ON_CARD: RefTarget = { kind: 'card' };
export const inGroup = (chatId: number, card: MessagePlace | null): RefTarget => ({ kind: 'group', chatId, card });

/** A case reference as HTML for the given destination. The one place the link is chosen. */
export function caseRef(reference: string, target: RefTarget = IN_PRIVATE): string {
  switch (target.kind) {
    case 'private':
      return caseLink(reference);
    case 'group':
      // A link only to a card in the same chat: a message never points into another group.
      return target.card && target.card.chatId === target.chatId
        ? `<a href="${escapeHtml(topicMessageLink(target.card))}">${escapeHtml(reference)}</a>`
        : escapeHtml(reference);
    case 'card':
      return escapeHtml(reference);
  }
}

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

/** Telegram counts text with tags removed and each entity as one character. */
export function visibleLength(html: string): number {
  return html.replace(/<[^>]*>/g, '').replace(/&(?:amp|lt|gt|quot|#\d+);/g, '_').length;
}

function safeCut(text: string, max: number): number {
  const amp = text.lastIndexOf('&', max - 1);
  if (amp >= 0 && amp > max - 8) {
    const semi = text.indexOf(';', amp);
    if (semi >= max) return amp > 0 ? amp : max;
  }
  return max;
}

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

export const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function withRetry<T>(
  fn: () => Promise<T>,
  options: RetryOptions,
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

/** A link to a message in a supergroup, inside its forum topic when it has one. */
export function topicMessageLink(place: MessagePlace): string {
  const internal = String(place.chatId).replace(/^-100/, '');
  return `https://t.me/c/${internal}/${place.threadId ? `${place.threadId}/` : ''}${place.messageId}`;
}
