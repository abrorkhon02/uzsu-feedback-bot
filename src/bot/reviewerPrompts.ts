import type { Message } from 'grammy/types';
import { REFERENCE_PATTERN } from '../domain/keys';
import type { ReviewerFailure } from '../services/caseService.types';
import type {
  PendingPrompt,
  PromptForm,
  PromptMatcher,
  PromptTarget,
  SentMessage,
  TextAction,
} from './reviewer.types';
import { reviewer } from '../copy/reviewer';
import type { RefTarget } from '../text.types';

const PROMPT_TTL_MS = 24 * 60 * 60 * 1000;

export const PROMPT_TEXT: Record<TextAction, (reference: string, target?: RefTarget) => string> = {
  impl: reviewer.promptResult,
  decl: reviewer.promptReason,
  reply: reviewer.promptReply,
  note: reviewer.promptNote,
};

function htmlToPlain(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const REFERENCE_SLOT = 'REFERENCESLOT';
const NAME_SLOT = 'NAMESLOT';
const REFERENCE_GROUP = `(${REFERENCE_PATTERN.source.replace(/^\^|\$$/g, '')})`;

const PROMPT_MATCHERS: PromptMatcher[] = (Object.keys(PROMPT_TEXT) as TextAction[]).map((action) => {
  const body = (plain: string) => plain.split(REFERENCE_SLOT).map(escapeRegExp).join(REFERENCE_GROUP);
  const prompt = PROMPT_TEXT[action](REFERENCE_SLOT);
  const dm = body(htmlToPlain(reviewer.capitalized(prompt)));
  const topic = htmlToPlain(reviewer.topicPrompt(0, NAME_SLOT, prompt))
    .split(NAME_SLOT)
    .map(body)
    .join('[\\s\\S]+');
  return { action, dm: new RegExp(`^${dm}$`), topic: new RegExp(`^${topic}$`) };
});

export const CASE_PROMPT_MATCHERS: Record<PromptForm, RegExp> = {
  dm: new RegExp(`^${escapeRegExp(htmlToPlain(reviewer.casePromptDm))}$`),
  topic: new RegExp(
    `^${htmlToPlain(reviewer.topicPrompt(0, NAME_SLOT, reviewer.casePromptTopic)).split(NAME_SLOT).map(escapeRegExp).join('[\\s\\S]+')}$`,
  ),
};

// Telegram turns the bot's tg://user?id= link into a text_mention entity; a text_link is read too.
function mentionedUser(message: Message): number | null {
  for (const entity of message.entities ?? []) {
    if (entity.offset !== 0) continue;
    if (entity.type === 'text_mention') return entity.user.id;
    if (entity.type === 'text_link') {
      const match = /^tg:\/\/user\?id=(\d+)$/.exec(entity.url);
      if (match) return Number(match[1]);
    }
  }
  return null;
}

export function failureText(reason: ReviewerFailure): string {
  switch (reason) {
    case 'missing':
      return reviewer.caseMissing;
    case 'closed':
    case 'conflict':
      return reviewer.caseClosed;
    case 'not_forward':
      return reviewer.notForward;
    case 'text_required':
      return reviewer.textRequired;
  }
}

/** The forced-reply prompts awaiting an answer, held in memory and keyed by "<chatId>:<messageId>". */
export class PromptBook {
  private readonly open = new Map<string, PendingPrompt>();
  // Prompts already answered, so a second answer to the same prompt message is never recovered and saved again.
  private readonly closed = new Map<string, number>();

  public constructor(
    private readonly now: () => number,
    private readonly deleteMessage: (chatId: number, messageId: number) => Promise<void>,
  ) {}

  public static key(chatId: number, messageId: number): string {
    return `${chatId}:${messageId}`;
  }

  public async add(sent: SentMessage, actorId: number, target: PromptTarget): Promise<void> {
    await this.purge();
    this.open.set(PromptBook.key(sent.chat.id, sent.message_id), {
      ...target,
      chatId: sent.chat.id,
      messageId: sent.message_id,
      actorId,
      expiresAt: this.now() + PROMPT_TTL_MS,
    });
  }

  public get(key: string): PendingPrompt | undefined {
    return this.open.get(key);
  }

  public close(key: string, prompt: PendingPrompt): void {
    this.open.delete(key);
    this.closed.set(key, prompt.expiresAt);
  }

  /** Deletes the prompts that expired unanswered. Returns how many. */
  public async purge(): Promise<number> {
    const t = this.now();
    let removed = 0;
    for (const [key, expiresAt] of this.closed) if (expiresAt <= t) this.closed.delete(key);
    for (const [key, prompt] of this.open) {
      if (prompt.expiresAt > t) continue;
      this.open.delete(key);
      removed += 1;
      await this.deleteMessage(prompt.chatId, prompt.messageId);
    }
    return removed;
  }

  /** Rebuilt from the bot's own message after a restart. It grants nothing: authorization is checked afterwards. */
  public async recover(
    chatId: number,
    botId: number,
    replyTo: Message,
    form: PromptForm,
    findCaseId: (reference: string) => Promise<string | null>,
  ): Promise<PendingPrompt | null> {
    const key = PromptBook.key(chatId, replyTo.message_id);
    if (this.closed.has(key) || replyTo.from?.id !== botId || !replyTo.text) return null;
    const expiresAt = replyTo.date * 1000 + PROMPT_TTL_MS;
    if (expiresAt <= this.now()) return null;
    const place = { chatId, messageId: replyTo.message_id, expiresAt };
    const actorOf = () => (form === 'dm' ? chatId : mentionedUser(replyTo));
    if (CASE_PROMPT_MATCHERS[form].test(replyTo.text)) {
      const actorId = actorOf();
      return actorId === null ? null : { ...place, actorId, action: 'case', caseId: null };
    }
    for (const matcher of PROMPT_MATCHERS) {
      const match = matcher[form].exec(replyTo.text);
      if (!match) continue;
      const actorId = actorOf();
      if (actorId === null) return null;
      const caseId = await findCaseId(match[1]!);
      return caseId === null ? null : { ...place, actorId, action: matcher.action, caseId };
    }
    return null;
  }
}
