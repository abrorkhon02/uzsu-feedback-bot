import type { Transformer } from 'grammy';
import type { BotCommand, MessageEntity, Update, User, UserFromGetMe } from 'grammy/types';
import { TELEGRAM_MAX_TEXT, visibleLength } from '../../src/text';

// Offline stand-in for the Telegram Bot API. The transformer answers every
// call itself and never calls the next transformer, so no request leaves
// the process.

export const BOT_INFO: UserFromGetMe = {
  id: 4242,
  is_bot: true,
  first_name: 'Feedback Test Bot',
  username: 'feedback_test_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  can_manage_bots: false,
} as UserFromGetMe;

export const TEST_TOKEN = '123456:TEST-TOKEN-NOT-A-REAL-TELEGRAM-TOKEN';

export interface ApiCall {
  method: string;
  payload: Record<string, unknown>;
  /** User whose update was being handled; null for batch and job calls. */
  origin: number | null;
  /** The stub answered this call with an error. */
  failed: boolean;
  /** message_id returned for a successful sendMessage. */
  messageId?: number;
  /** Unix time (seconds) returned for a successful sendMessage. */
  date?: number;
}

/** Tags the bot may use in HTML parse mode. */
const ALLOWED_TAG =
  /^<(\/?)(b|i|code|blockquote)>$|^<a href="(?:tg:\/\/user\?id=\d+|https:\/\/t\.me\/c\/\d+\/\d+\/\d+|https:\/\/t\.me\/[A-Za-z0-9_]{5,32}\?start=case_[A-Z0-9-]+)">$|^<\/a>$/;

/**
 * Checks text as Telegram's HTML parser would for the subset the bot uses:
 * only b, i, code, blockquote, tg://user links, t.me/c message links and
 * t.me case deep links, balanced, and no bare "<", ">" or "&".
 * Returns a description of the first problem, or null.
 */
export function htmlProblem(text: string): string | null {
  const stack: string[] = [];
  const tokens = text.match(/<[^>]*>|&[^;\s]*;?|[<>]/g) ?? [];
  for (const token of tokens) {
    if (token.startsWith('&')) {
      if (!/^&(amp|lt|gt|quot);$/.test(token)) return `bad entity ${token}`;
      continue;
    }
    if (token === '<' || token === '>') return 'bare angle bracket';
    const match = ALLOWED_TAG.exec(token);
    if (!match) return `tag not allowed ${token}`;
    const name = token.startsWith('<a') || token === '</a>' ? 'a' : match[2]!;
    const closing = token.startsWith('</');
    if (!closing) stack.push(name);
    else if (stack.pop() !== name) return `unbalanced ${token}`;
  }
  return stack.length > 0 ? 'unclosed tag' : null;
}

/** A case reference as the bot renders it: a deep link to the case in the test bot. */
export function caseLinkHtml(reference: string): string {
  return `<a href="https://t.me/${BOT_INFO.username}?start=case_${reference}">${reference}</a>`;
}

/** Text as the reader sees it: tags removed and entities decoded. */
export function plainText(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

/** A message as the chat shows it now: last text and current inline buttons. */
export interface ShownMessage {
  chatId: number;
  messageId: number;
  text: string;
  /** callback_data of the inline buttons currently under the message. */
  buttons: string[];
  /** Reply keyboard (menu) sent with this message, if any. */
  keyboard: string[] | null;
  deleted: boolean;
}

/** The full callback data of the button `data` on a message, token included. */
export function buttonFor(message: ShownMessage, data: string): string | undefined {
  return message.buttons.find((b) => b === data || b.startsWith(`${data}#`));
}

/** "all_private_chats", or "chat_administrators:<chat id>". */
export function scopeKey(scope: unknown): string {
  const s = scope as { type?: string; chat_id?: number } | undefined;
  return `${s?.type ?? 'default'}${s?.chat_id === undefined ? '' : `:${s.chat_id}`}`;
}

/** The callback data of a message's inline buttons; a button that only copies text (copy_text) sends none and is left out. */
function inlineData(markup: unknown): string[] {
  const rows = (markup as { inline_keyboard?: { callback_data?: string }[][] } | undefined)?.inline_keyboard;
  return rows ? rows.flat().flatMap((b) => (b.callback_data === undefined ? [] : [b.callback_data])) : [];
}

function replyKeyboard(markup: unknown): string[] | null {
  const rows = (markup as { keyboard?: ({ text: string } | string)[][] } | undefined)?.keyboard;
  return rows ? rows.flat().map((b) => (typeof b === 'string' ? b : b.text)) : null;
}

export class TelegramStub {
  /** Every call except background ones, in order. */
  public readonly calls: ApiCall[] = [];

  /** Every call, background ones included, in order. */
  public readonly allCalls: ApiCall[] = [];

  public origin: number | null = null;

  /** Messages by "<chatId>:<messageId>", as the chat currently shows them. */
  public readonly shown = new Map<string, ShownMessage>();

  /** Texts rejected by the HTML check; tests expect this to stay empty. */
  public readonly htmlErrors: string[] = [];

  /** Inline keyboards with an empty row; tests expect this to stay empty. */
  public readonly markupErrors: string[] = [];

  /** Jobs the app scheduled for later (hint deletion); run with runScheduled(). */
  public readonly scheduled: { job: () => void; ms: number }[] = [];

  /** Bot profile state behind getMy* and setMy*. */
  public readonly profile: { commands: Record<string, BotCommand[]>; shortDescription: string; description: string } = {
    commands: {},
    shortDescription: '',
    description: '',
  };

  /**
   * Group membership behind getChatMemberCount and getChatMember, by chat
   * id: the member count Telegram reports, and each user's status (a user
   * not listed is "left").
   */
  public readonly groups = new Map<number, { count: number; status: Record<number, string> }>();

  private nextMessageId = 1000;

  private readonly failures: {
    method: string;
    code: number;
    description: string;
    chatId?: number;
    textIncludes?: string;
    retryAfter?: number;
  }[] = [];

  private gate: { chatId: number; started: () => void; released: Promise<void> } | null = null;

  /**
   * Calls kept out of `calls` and its query helpers. The harness sets it to
   * the open-cases board, so card tests see cards only; board tests read
   * `allCalls`.
   */
  public background: (call: ApiCall) => boolean = () => false;

  /** The time the stub stamps on sent messages; the harness points it at the app clock. */
  public clock: () => number = () => 0;

  public readonly transformer: Transformer = async (_prev, method, payload) => {
    const plain = JSON.parse(JSON.stringify(payload ?? {})) as Record<string, unknown>;
    const gate = this.gate;
    if (gate && method === 'sendMessage' && plain.chat_id === gate.chatId) {
      this.gate = null;
      gate.started();
      await gate.released;
    }
    const call: ApiCall = { method, payload: plain, origin: this.origin, failed: false };
    this.allCalls.push(call);
    if (!this.background(call)) this.calls.push(call);
    const rows = (plain.reply_markup as { inline_keyboard?: unknown[][] } | undefined)?.inline_keyboard;
    if (rows?.some((row) => row.length === 0)) this.markupErrors.push(`${method}: empty keyboard row`);
    if ((method === 'sendMessage' || method === 'editMessageText') && typeof plain.text === 'string') {
      const text = plain.text;
      const problem = plain.parse_mode === 'HTML' ? htmlProblem(text) : null;
      if (problem) {
        this.htmlErrors.push(`${problem} in: ${text.slice(0, 200)}`);
        call.failed = true;
        return { ok: false, error_code: 400, description: `Bad Request: can't parse entities: ${problem}` } as never;
      }
      if ((plain.parse_mode === 'HTML' ? visibleLength(text) : text.length) > TELEGRAM_MAX_TEXT) {
        call.failed = true;
        return { ok: false, error_code: 400, description: 'Bad Request: message is too long' } as never;
      }
    }
    const failureIndex = this.failures.findIndex(
      (f) =>
        f.method === method &&
        (f.chatId === undefined || f.chatId === plain.chat_id) &&
        (f.textIncludes === undefined || (typeof plain.text === 'string' && plainText(plain.text).includes(f.textIncludes))),
    );
    if (failureIndex >= 0) {
      call.failed = true;
      const [failure] = this.failures.splice(failureIndex, 1);
      return {
        ok: false,
        error_code: failure!.code,
        description: failure!.description,
        ...(failure!.retryAfter === undefined ? {} : { parameters: { retry_after: failure!.retryAfter } }),
      } as never;
    }
    const result = this.result(method, plain);
    if (method === 'sendMessage') {
      call.messageId = (result as { message_id: number }).message_id;
      call.date = (result as { date: number }).date;
    }
    this.track(method, plain, call.messageId);
    return { ok: true, result } as never;
  };

  /**
   * Holds the next sendMessage to `chatId` in flight until release() is
   * called; `started` resolves once that send has begun.
   */
  public gateNextSend(chatId: number): { started: Promise<void>; release: () => void } {
    let release!: () => void;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => (started = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    this.gate = { chatId, started, released };
    return { started: startedPromise, release };
  }

  /**
   * The next call of `method` fails with a Bot API error; when given, only a
   * call to `chatId` whose text, as the reader sees it, contains `textIncludes`.
   */
  public failNext(method: string, code: number, description: string, chatId?: number, textIncludes?: string): void {
    this.failures.push({
      method,
      code,
      description,
      ...(chatId === undefined ? {} : { chatId }),
      ...(textIncludes === undefined ? {} : { textIncludes }),
    });
  }

  /**
   * The next `times` calls of `method` (to `chatId`, when given) are refused
   * by flood control: 429 with `retry_after` seconds.
   */
  public rateLimitNext(method: string, retryAfter: number, times = 1, chatId?: number): void {
    for (let i = 0; i < times; i += 1) {
      this.failures.push({
        method,
        code: 429,
        description: `Too Many Requests: retry after ${retryAfter}`,
        retryAfter,
        ...(chatId === undefined ? {} : { chatId }),
      });
    }
  }

  /** Runs and clears the scheduled jobs. */
  public runScheduled(): void {
    for (const { job } of this.scheduled.splice(0)) job();
  }

  /**
   * The newest message in a chat that currently carries the button, or
   * undefined. A button bound to a flow ("m:dept:IT#<token>") matches its
   * data without the token.
   */
  public messageWithButton(chatId: number, data: string): ShownMessage | undefined {
    let found: ShownMessage | undefined;
    for (const m of this.shown.values()) {
      if (m.chatId === chatId && !m.deleted && buttonFor(m, data) !== undefined) {
        if (!found || m.messageId > found.messageId) found = m;
      }
    }
    return found;
  }

  /** Messages in a chat that still carry inline buttons. */
  public withButtons(chatId: number): ShownMessage[] {
    return [...this.shown.values()].filter((m) => m.chatId === chatId && !m.deleted && m.buttons.length > 0);
  }

  /** Text of the last message sent or edited in a chat (by call order), as the reader sees it. */
  public lastShownTo(chatId: number): string {
    for (let i = this.calls.length - 1; i >= 0; i -= 1) {
      const c = this.calls[i]!;
      if (c.failed || c.payload.chat_id !== chatId) continue;
      if (c.method === 'sendMessage' || c.method === 'editMessageText') return plainText(String(c.payload.text));
    }
    return '';
  }

  /** Messages delivered to a chat (failed attempts excluded). */
  public messagesTo(chatId: number): ApiCall[] {
    return this.calls.filter((c) => c.method === 'sendMessage' && !c.failed && c.payload.chat_id === chatId);
  }

  /** Texts sent to a chat as the reader sees them (HTML removed). */
  public textsTo(chatId: number): string[] {
    return this.messagesTo(chatId).map((c) => plainText(String(c.payload.text)));
  }

  /** Texts sent to a chat as sent, with their HTML. */
  public rawTextsTo(chatId: number): string[] {
    return this.messagesTo(chatId).map((c) => String(c.payload.text));
  }

  public lastTextTo(chatId: number): string {
    const texts = this.textsTo(chatId);
    return texts[texts.length - 1] ?? '';
  }

  /** The newest "case sent" confirmation in a chat; a short menu message follows it. */
  public confirmationTo(chatId: number): string {
    return this.textsTo(chatId).filter((t) => / was sent\.\n/.test(t)).at(-1) ?? '';
  }

  public reset(): void {
    this.calls.length = 0;
    this.allCalls.length = 0;
  }

  /** Calls of one method, failed attempts excluded. */
  public callsOf(method: string): ApiCall[] {
    return this.calls.filter((c) => c.method === method && !c.failed);
  }

  private track(method: string, payload: Record<string, unknown>, sentId?: number): void {
    const chatId = payload.chat_id as number;
    const messageId = (sentId ?? payload.message_id) as number;
    const key = `${chatId}:${messageId}`;
    const existing = this.shown.get(key);
    switch (method) {
      case 'sendMessage':
        this.shown.set(key, {
          chatId,
          messageId,
          text: String(payload.text),
          buttons: inlineData(payload.reply_markup),
          keyboard: replyKeyboard(payload.reply_markup),
          deleted: false,
        });
        return;
      case 'editMessageText':
        this.shown.set(key, {
          chatId,
          messageId,
          text: String(payload.text),
          buttons: inlineData(payload.reply_markup),
          keyboard: existing?.keyboard ?? null,
          deleted: false,
        });
        return;
      case 'editMessageReplyMarkup':
        if (existing) existing.buttons = inlineData(payload.reply_markup);
        return;
      case 'deleteMessage':
        if (existing) existing.deleted = true;
        return;
    }
  }

  private result(method: string, payload: Record<string, unknown>): unknown {
    const chatId = payload.chat_id as number;
    const chat = { id: chatId, type: chatId < 0 ? 'supergroup' : 'private' };
    switch (method) {
      case 'sendMessage':
        this.nextMessageId += 1;
        return {
          message_id: this.nextMessageId,
          date: Math.floor(this.clock() / 1000),
          chat,
          from: BOT_INFO,
          text: payload.text,
          ...(payload.message_thread_id
            ? { message_thread_id: payload.message_thread_id, is_topic_message: true }
            : {}),
        };
      case 'editMessageText':
        return { message_id: payload.message_id, date: 0, chat, from: BOT_INFO, text: payload.text };
      case 'getChatMemberCount':
        return this.groups.get(chatId)?.count ?? 0;
      case 'getChatMember': {
        const userId = payload.user_id as number;
        const status = this.groups.get(chatId)?.status[userId] ?? 'left';
        return { status, user: { id: userId, is_bot: false, first_name: 'Member' } };
      }
      case 'getMyCommands':
        return this.profile.commands[scopeKey(payload.scope)] ?? [];
      case 'setMyCommands':
        this.profile.commands[scopeKey(payload.scope)] = payload.commands as BotCommand[];
        return true;
      case 'deleteMyCommands':
        delete this.profile.commands[scopeKey(payload.scope)];
        return true;
      case 'getMyShortDescription':
        return { short_description: this.profile.shortDescription };
      case 'setMyShortDescription':
        this.profile.shortDescription = typeof payload.short_description === 'string' ? payload.short_description : '';
        return true;
      case 'getMyDescription':
        return { description: this.profile.description };
      case 'setMyDescription':
        this.profile.description = typeof payload.description === 'string' ? payload.description : '';
        return true;
      default:
        return true;
    }
  }
}

let updateId = 1;
let messageId = 1;

export function user(id: number, firstName: string, username?: string, lastName?: string): User {
  return {
    id,
    is_bot: false,
    first_name: firstName,
    ...(lastName ? { last_name: lastName } : {}),
    ...(username ? { username } : {}),
  };
}

function commandEntities(text: string) {
  if (!text.startsWith('/')) return {};
  const length = text.split(/\s/)[0]!.length;
  return { entities: [{ type: 'bot_command' as const, offset: 0, length }] };
}

export function privateText(from: User, text: string): Update {
  return {
    update_id: updateId++,
    message: {
      message_id: messageId++,
      date: 0,
      chat: { id: from.id, type: 'private', first_name: from.first_name },
      from,
      text,
      ...commandEntities(text),
    },
  };
}

/** A private-chat message that replies to a bot message (a forced-reply answer). */
/** The bot message a reply answers, as Telegram hands it back: plain text, its date and entities. */
export interface RepliedTo {
  messageId: number;
  text: string;
  date?: number;
  entities?: MessageEntity[];
  /** Another sender than the bot. */
  from?: User;
}

export function privateReply(from: User, text: string | null, replyTo: RepliedTo): Update {
  return {
    update_id: updateId++,
    message: {
      message_id: messageId++,
      date: 0,
      chat: { id: from.id, type: 'private', first_name: from.first_name },
      from,
      ...(text === null
        ? { sticker: { file_id: 'f', file_unique_id: 'u', type: 'regular', width: 1, height: 1, is_animated: false, is_video: false } }
        : { text }),
      reply_to_message: {
        message_id: replyTo.messageId,
        date: replyTo.date ?? 0,
        chat: { id: from.id, type: 'private', first_name: from.first_name },
        from: replyTo.from ?? BOT_INFO,
        text: replyTo.text,
        ...(replyTo.entities ? { entities: replyTo.entities } : {}),
      },
    },
  } as unknown as Update;
}

export function privateMedia(from: User, kind: 'photo' | 'sticker' | 'voice' | 'document'): Update {
  const media = {
    photo: { photo: [{ file_id: 'f', file_unique_id: 'u', width: 1, height: 1 }] },
    sticker: {
      sticker: { file_id: 'f', file_unique_id: 'u', type: 'regular', width: 1, height: 1, is_animated: false, is_video: false },
    },
    voice: { voice: { file_id: 'f', file_unique_id: 'u', duration: 1 } },
    document: { document: { file_id: 'f', file_unique_id: 'u' } },
  }[kind];
  return {
    update_id: updateId++,
    message: {
      message_id: messageId++,
      date: 0,
      chat: { id: from.id, type: 'private', first_name: from.first_name },
      from,
      ...media,
    },
  } as Update;
}

/** A button press in a private chat; without `onMessage` it comes from a message the bot never sent. */
export function privateCallback(from: User, data: string, onMessage?: number): Update {
  return {
    update_id: updateId++,
    callback_query: {
      id: `cb${updateId}`,
      from,
      chat_instance: 'private',
      data,
      message: {
        message_id: onMessage ?? 900000 + messageId++,
        date: 0,
        chat: { id: from.id, type: 'private', first_name: from.first_name },
        from: BOT_INFO,
        text: 'menu',
      },
    },
  };
}

export function groupCallback(from: User, chatId: number, data: string, threadId?: number, onMessage?: number): Update {
  return {
    update_id: updateId++,
    callback_query: {
      id: `cb${updateId}`,
      from,
      chat_instance: `group${chatId}`,
      data,
      message: {
        message_id: onMessage ?? messageId++,
        date: 0,
        chat: { id: chatId, type: 'supergroup', title: 'Reviewers' },
        from: BOT_INFO,
        text: 'card',
        ...(threadId ? { message_thread_id: threadId, is_topic_message: true } : {}),
      },
    },
  };
}

/** The bot's own membership changed in a chat, for example it was added to a group. */
export function botMembership(
  chat: { id: number; type: 'group' | 'supergroup' | 'channel' },
  status: 'member' | 'administrator' | 'left' | 'kicked',
  by: User,
): Update {
  const title = chat.type === 'channel' ? 'Some channel' : 'Some group';
  return {
    update_id: updateId++,
    my_chat_member: {
      chat: { ...chat, title },
      from: by,
      date: 0,
      old_chat_member: { user: BOT_INFO, status: 'left' },
      new_chat_member:
        status === 'administrator'
          ? { user: BOT_INFO, status, can_be_edited: false, can_manage_chat: true, can_change_info: false, can_delete_messages: true, can_invite_users: false, can_restrict_members: false, can_pin_messages: false, can_promote_members: false, can_manage_video_chats: false, can_post_stories: false, can_edit_stories: false, can_delete_stories: false, is_anonymous: false }
          : status === 'kicked'
            ? { user: BOT_INFO, status, until_date: 0 }
            : { user: BOT_INFO, status },
    },
  } as unknown as Update;
}

/** Another person's membership changed in a group, for example an account was added. */
export function memberChange(chatId: number, who: User, status: 'member' | 'left', by: User): Update {
  return {
    update_id: updateId++,
    chat_member: {
      chat: { id: chatId, type: 'supergroup', title: 'Some group' },
      from: by,
      date: 0,
      old_chat_member: { user: who, status: status === 'member' ? 'left' : 'member' },
      new_chat_member: { user: who, status },
    },
  } as unknown as Update;
}

export function groupText(
  from: User,
  chatId: number,
  text: string | null,
  options: { replyTo?: RepliedTo; threadId?: number; senderChat?: boolean } = {},
): Update {
  return {
    update_id: updateId++,
    message: {
      message_id: messageId++,
      date: 0,
      chat: { id: chatId, type: 'supergroup', title: 'Reviewers' },
      from,
      ...(text === null ? { sticker: { file_id: 'f', file_unique_id: 'u', type: 'regular', width: 1, height: 1, is_animated: false, is_video: false } } : { text, ...commandEntities(text) }),
      ...(options.threadId ? { message_thread_id: options.threadId, is_topic_message: true } : {}),
      ...(options.senderChat ? { sender_chat: { id: chatId, type: 'supergroup', title: 'Reviewers' } } : {}),
      ...(options.replyTo
        ? {
            reply_to_message: {
              message_id: options.replyTo.messageId,
              date: options.replyTo.date ?? 0,
              chat: { id: chatId, type: 'supergroup', title: 'Reviewers' },
              from: options.replyTo.from ?? BOT_INFO,
              text: options.replyTo.text,
              ...(options.replyTo.entities ? { entities: options.replyTo.entities } : {}),
              ...(options.threadId ? { message_thread_id: options.threadId, is_topic_message: true } : {}),
            },
          }
        : {}),
    },
  } as Update;
}

/**
 * The entities Telegram returns for the bot's HTML: each tg://user?id= link
 * becomes a text_mention entity carrying the user, at its offset in the
 * plain text.
 */
export function mentionEntities(html: string): MessageEntity[] {
  const entities: MessageEntity[] = [];
  const pattern = /<a href="tg:\/\/user\?id=(\d+)">([\s\S]*?)<\/a>/g;
  for (let match = pattern.exec(html); match; match = pattern.exec(html)) {
    const name = plainText(match[2]!);
    entities.push({
      type: 'text_mention',
      offset: plainText(html.slice(0, match.index)).length,
      length: name.length,
      user: { id: Number(match[1]), is_bot: false, first_name: name },
    });
  }
  return entities;
}
