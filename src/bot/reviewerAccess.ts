import { allowedActors, TEAM_ROUTE } from '../config';
import type { RoutingConfig } from '../config.types';
import type { CaseRecord } from '../domain/domain.types';
import type { BotContext } from './context.types';
import type { TextPrompt } from './reviewer.types';

// Authorization is by allowlist and by place: a team case is acted on only in the team topic by
// a user in `managers`; a sensitive or global case only in the acting reviewer's own private chat
// by a user allowed on its route. A button counts only on the card message recorded for the copy,
// and a team prompt is answered only by the manager who pressed the button.

export function visible(record: CaseRecord | null): record is CaseRecord {
  return record !== null && !record.deliveryPending;
}

export function isManagerInTopic(routing: RoutingConfig, ctx: BotContext): boolean {
  const from = ctx.from;
  if (!from || ctx.chat?.id !== routing.team.chatId || ctx.msg?.sender_chat) return false;
  return routing.managers.includes(from.id) && ctx.msg?.message_thread_id === routing.team.topicId;
}

export function isAuthorized(routing: RoutingConfig, ctx: BotContext, record: CaseRecord): boolean {
  const chat = ctx.chat;
  const from = ctx.from;
  if (!chat || !from) return false;
  if (!allowedActors(routing, record.routeKey).includes(from.id)) return false;
  if (record.routeKey === TEAM_ROUTE) {
    if (chat.id !== routing.team.chatId) return false;
    return ctx.msg?.message_thread_id === routing.team.topicId;
  }
  return chat.type === 'private' && chat.id === from.id;
}

export function mayAnswer(routing: RoutingConfig, ctx: BotContext, record: CaseRecord, prompt: TextPrompt): boolean {
  const chat = ctx.chat;
  const from = ctx.from;
  if (!chat || !from) return false;
  if (!allowedActors(routing, record.routeKey).includes(from.id)) return false;
  if (record.routeKey === TEAM_ROUTE) return isManagerInTopic(routing, ctx) && from.id === prompt.actorId;
  return chat.type === 'private' && chat.id === from.id;
}

export function cardChatOf(routing: RoutingConfig, record: CaseRecord, from: number): number {
  return record.routeKey === TEAM_ROUTE ? routing.team.chatId : from;
}
