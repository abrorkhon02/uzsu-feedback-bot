import { allowedActors, SENSITIVE_ROUTE, TEAM_ROUTE, workGroupOf } from '../config';
import type { RoutingConfig, WorkGroup } from '../config.types';
import type { CaseRecord } from '../domain/domain.types';
import type { Delivery } from '../services/delivery';
import type { BotContext } from './context.types';
import type { TextPrompt } from './reviewer.types';

// Authorization is by allowlist and by place: a case of a group's route (a team case in the team
// topic by a user in `managers`, a confidential case in the confidential group's topic by a user in
// `sensitiveReviewers`) is acted on only in that topic; a confidential case without the group, or
// on a private copy, and a global case only in the acting reviewer's own private chat by a user
// allowed on its route. A sensitive reviewer found outside the confidential group may not open or
// act on a confidential case privately. A button counts only on the card message recorded for the
// copy, and a topic prompt is answered only by the user who pressed the button.

type OutsideCheck = Pick<Delivery, 'reviewersOutsideGroup'>;

export function visible(record: CaseRecord | null): record is CaseRecord {
  return record !== null && !record.deliveryPending;
}

/** In person, not as an anonymous admin, in the group's topic. */
export function isActorInTopic(ctx: BotContext, group: WorkGroup): boolean {
  const from = ctx.from;
  if (!from || ctx.chat?.id !== group.chatId || ctx.msg?.sender_chat) return false;
  return group.actors.includes(from.id) && ctx.msg?.message_thread_id === group.topicId;
}

export async function isAuthorized(
  routing: RoutingConfig,
  delivery: OutsideCheck,
  ctx: BotContext,
  record: CaseRecord,
): Promise<boolean> {
  const chat = ctx.chat;
  const from = ctx.from;
  if (!chat || !from) return false;
  if (!allowedActors(routing, record.routeKey).includes(from.id)) return false;
  const group = workGroupOf(routing, chat.id);
  if (group) return group.routeKey === record.routeKey && ctx.msg?.message_thread_id === group.topicId;
  return (
    record.routeKey !== TEAM_ROUTE && chat.type === 'private' && chat.id === from.id && !(await leftGroup(delivery, from.id, record))
  );
}

export async function mayAnswer(
  routing: RoutingConfig,
  delivery: OutsideCheck,
  ctx: BotContext,
  record: CaseRecord,
  prompt: TextPrompt,
): Promise<boolean> {
  const chat = ctx.chat;
  const from = ctx.from;
  if (!chat || !from) return false;
  if (!allowedActors(routing, record.routeKey).includes(from.id)) return false;
  const group = workGroupOf(routing, chat.id);
  if (group) return group.routeKey === record.routeKey && isActorInTopic(ctx, group) && from.id === prompt.actorId;
  return (
    record.routeKey !== TEAM_ROUTE && chat.type === 'private' && chat.id === from.id && !(await leftGroup(delivery, from.id, record))
  );
}

/** The group the update came from, or the reviewer's own private chat: authorization allows nothing else. */
export function cardChatOf(ctx: BotContext): number {
  return ctx.chat!.id;
}

async function leftGroup(delivery: OutsideCheck, userId: number, record: CaseRecord): Promise<boolean> {
  return record.routeKey === SENSITIVE_ROUTE && (await delivery.reviewersOutsideGroup()).has(userId);
}
