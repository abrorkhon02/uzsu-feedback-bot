import type { Schedule } from '../scheduler.types';
import type { Composer, Api } from 'grammy';
import type { CaseService } from '../services/caseService';
import type { CaseStore } from '../store/store.types';
import type { Delivery } from '../services/delivery';
import type { SensitiveGroupGuard } from '../services/sensitiveGuard';
import type { TopicCase } from './team.types';
import type { SubmitterPushes } from '../services/pushes';
import type { BotContext } from './context.types';
import type { RoutingConfig } from '../config.types';
import type { Logger } from '../logger.types';

export type TextAction = 'impl' | 'decl' | 'reply' | 'note';

export type PromptTarget = { action: TextAction; caseId: string } | { action: 'case'; caseId: null };

export type PendingPrompt = PromptPlace & PromptTarget;

export type PromptForm = 'dm' | 'topic';

export interface SentMessage {
  chat: { id: number };
  message_id: number;
}

export type TextPrompt = PendingPrompt & { action: TextAction; caseId: string };

export interface PromptPlace {
  chatId: number;
  messageId: number;
  actorId: number;
  expiresAt: number;
}

export interface ReviewerDeps {
  routing: RoutingConfig;
  cases: CaseService;
  store: CaseStore;
  delivery: Delivery;
  pushes: SubmitterPushes;
  logger: Logger;
  api: Api;
  now: () => number;
  schedule: Schedule;
  topicCase: TopicCase;
  /** No prompt is posted in the confidential group while it fails its membership check. */
  guard: SensitiveGroupGuard;
}

export interface ReviewerFlow {
  composer: Composer<BotContext>;
  purgePrompts: () => Promise<number>;
  askCaseReference: (ctx: BotContext) => Promise<void>;
}

export interface DeferredCleanup {
  caseId: string;
  cardChatId: number;
  chatId: number;
  messageIds: number[];
}

export interface PromptMatcher {
  action: TextAction;
  dm: RegExp;
  topic: RegExp;
}

export type StatusOutcome = { ok: true; cardCurrent: boolean } | { ok: false; message: string };
