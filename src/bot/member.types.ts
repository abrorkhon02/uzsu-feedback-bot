import type { CaseRecord } from '../domain/domain.types';
import type { BotContext, SessionData } from './context.types';
import type { InlineKeyboard } from 'grammy';
import type { DailyRateLimiter } from '../domain/rateLimiter';
import type { DailyCap } from '../domain/dailyCap';
import type { CaseService } from '../services/caseService';
import type { CaseStore } from '../store/store.types';
import type { Delivery } from '../services/delivery';
import type { PurgingMemoryStorage } from './sessionStorage';
import type { Sleep } from '../text.types';
import type { RoutingConfig } from '../config.types';
import type { Logger } from '../logger.types';

export interface MemberDeps {
  routing: RoutingConfig;
  cases: CaseService;
  store: CaseStore;
  delivery: Delivery;
  rateLimiter: DailyRateLimiter;
  caps: { cases: DailyCap; sensitive: DailyCap; additions: DailyCap };
  logger: Logger;
  sessions: PurgingMemoryStorage<SessionData>;
  now: () => number;
  sleep: Sleep;
}

export type BuilderStep =
  | 'choose_type'
  | 'choose_department'
  | 'choose_region'
  | 'choose_route'
  | 'choose_identity'
  | 'confirm_anonymous'
  | 'choose_sentiment'
  | 'enter_body'
  | 'enter_solution'
  | 'preview';

export interface Screen {
  text: string;
  keyboard: InlineKeyboard;
}

export interface ShowStepOptions {
  edit: boolean;
  intro?: boolean;
}

export interface MemberActions {
  stripButtons: (ctx: BotContext, messageId: number | null | undefined) => Promise<void>;
  reset: (ctx: BotContext) => Promise<void>;
  onBuilder: (ctx: BotContext) => boolean;
  showStep: (ctx: BotContext, step: BuilderStep, options: ShowStepOptions) => Promise<void>;
  sendMenu: (ctx: BotContext, text: string) => Promise<void>;
  startNewCase: (ctx: BotContext, intro?: boolean) => Promise<void>;
  submit: (ctx: BotContext) => Promise<void>;
  sendStatusView: (ctx: BotContext, record: CaseRecord) => Promise<void>;
  lookUp: (ctx: BotContext, key: string) => Promise<void>;
  myCasesScreen: (ctx: BotContext, page: number) => Promise<Screen>;
  showMyCases: (ctx: BotContext) => Promise<void>;
  ownCase: (ctx: BotContext, caseId: string) => Promise<CaseRecord | null>;
  askKey: (ctx: BotContext) => Promise<void>;
  statusCaseId: (ctx: BotContext) => string | null;
  stale: (ctx: BotContext) => Promise<void>;
}
