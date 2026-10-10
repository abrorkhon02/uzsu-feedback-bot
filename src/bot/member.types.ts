import type { InlineKeyboard } from 'grammy';
import type { DailyRateLimiter } from '../domain/rateLimiter';
import type { CaseService } from '../services/caseService';
import type { Delivery } from '../services/delivery';
import type { PurgingMemoryStorage } from './sessionStorage';
import type { Sleep } from '../text.types';
import type { SessionData } from './context.types';
import type { RoutingConfig } from '../config.types';
import type { Logger } from '../logger.types';

export interface MemberDeps {
  routing: RoutingConfig;
  cases: CaseService;
  delivery: Delivery;
  rateLimiter: DailyRateLimiter;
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
