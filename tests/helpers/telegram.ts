import type { Transformer } from 'grammy';
import type { Update, User, UserFromGetMe } from 'grammy/types';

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
}

export class TelegramStub {
  readonly calls: ApiCall[] = [];
  origin: number | null = null;
  private nextMessageId = 1000;
  private readonly failures: {
    method: string;
    code: number;
    description: string;
    chatId?: number;
    textIncludes?: string;
  }[] = [];

  private gate: { chatId: number; started: () => void; released: Promise<void> } | null = null;

  /**
   * Holds the next sendMessage to `chatId` in flight until release() is
   * called; `started` resolves once that send has begun.
   */
  gateNextSend(chatId: number): { started: Promise<void>; release: () => void } {
    let release!: () => void;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => (started = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    this.gate = { chatId, started, released };
    return { started: startedPromise, release };
  }

  /**
   * The next call of `method` fails with a Bot API error; when given, only a
   * call to `chatId` whose text contains `textIncludes`.
   */
  failNext(method: string, code: number, description: string, chatId?: number, textIncludes?: string): void {
    this.failures.push({
      method,
      code,
      description,
      ...(chatId === undefined ? {} : { chatId }),
      ...(textIncludes === undefined ? {} : { textIncludes }),
    });
  }

  readonly transformer: Transformer = async (_prev, method, payload) => {
    const plain = JSON.parse(JSON.stringify(payload ?? {})) as Record<string, unknown>;
    const gate = this.gate;
    if (gate && method === 'sendMessage' && plain.chat_id === gate.chatId) {
      this.gate = null;
      gate.started();
      await gate.released;
    }
    const call: ApiCall = { method, payload: plain, origin: this.origin, failed: false };
    this.calls.push(call);
    const failureIndex = this.failures.findIndex(
      (f) =>
        f.method === method &&
        (f.chatId === undefined || f.chatId === plain.chat_id) &&
        (f.textIncludes === undefined || (typeof plain.text === 'string' && plain.text.includes(f.textIncludes))),
    );
    if (failureIndex >= 0) {
      call.failed = true;
      const [failure] = this.failures.splice(failureIndex, 1);
      return { ok: false, error_code: failure!.code, description: failure!.description } as never;
    }
    const result = this.result(method, plain);
    if (method === 'sendMessage') call.messageId = (result as { message_id: number }).message_id;
    return { ok: true, result } as never;
  };

  private result(method: string, payload: Record<string, unknown>): unknown {
    const chatId = payload.chat_id as number;
    const chat = { id: chatId, type: chatId < 0 ? 'supergroup' : 'private' };
    switch (method) {
      case 'sendMessage':
        this.nextMessageId += 1;
        return {
          message_id: this.nextMessageId,
          date: 0,
          chat,
          from: BOT_INFO,
          text: payload.text,
          ...(payload.message_thread_id
            ? { message_thread_id: payload.message_thread_id, is_topic_message: true }
            : {}),
        };
      case 'editMessageText':
        return { message_id: payload.message_id, date: 0, chat, from: BOT_INFO, text: payload.text };
      default:
        return true;
    }
  }

  /** Messages delivered to a chat (failed attempts excluded). */
  messagesTo(chatId: number): ApiCall[] {
    return this.calls.filter((c) => c.method === 'sendMessage' && !c.failed && c.payload.chat_id === chatId);
  }

  textsTo(chatId: number): string[] {
    return this.messagesTo(chatId).map((c) => String(c.payload.text));
  }

  lastTextTo(chatId: number): string {
    const texts = this.textsTo(chatId);
    return texts[texts.length - 1] ?? '';
  }

  reset(): void {
    this.calls.length = 0;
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
export function privateReply(from: User, text: string | null, replyTo: { messageId: number; text: string }): Update {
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
        date: 0,
        chat: { id: from.id, type: 'private', first_name: from.first_name },
        from: BOT_INFO,
        text: replyTo.text,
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

export function privateCallback(from: User, data: string): Update {
  return {
    update_id: updateId++,
    callback_query: {
      id: `cb${updateId}`,
      from,
      chat_instance: 'private',
      data,
      message: {
        message_id: messageId++,
        date: 0,
        chat: { id: from.id, type: 'private', first_name: from.first_name },
        from: BOT_INFO,
        text: 'menu',
      },
    },
  };
}

export function groupCallback(from: User, chatId: number, data: string, threadId?: number): Update {
  return {
    update_id: updateId++,
    callback_query: {
      id: `cb${updateId}`,
      from,
      chat_instance: `group${chatId}`,
      data,
      message: {
        message_id: messageId++,
        date: 0,
        chat: { id: chatId, type: 'supergroup', title: 'Reviewers' },
        from: BOT_INFO,
        text: 'card',
        ...(threadId ? { message_thread_id: threadId, is_topic_message: true } : {}),
      },
    },
  };
}

export function groupText(
  from: User,
  chatId: number,
  text: string | null,
  options: { replyTo?: { messageId: number; text: string }; threadId?: number; senderChat?: boolean } = {},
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
              date: 0,
              chat: { id: chatId, type: 'supergroup', title: 'Reviewers' },
              from: BOT_INFO,
              text: options.replyTo.text,
            },
          }
        : {}),
    },
  } as Update;
}
