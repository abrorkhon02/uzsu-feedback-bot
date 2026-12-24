import type { SubmitterPushes } from './services/pushes';
import type { Bot, Transformer } from 'grammy';
import type { UserFromGetMe } from 'grammy/types';
import type { Settings } from './services/settings';
import type { Board } from './services/board';
import type { SensitiveGroupGuard } from './services/sensitiveGuard';
import type { PurgingMemoryStorage } from './bot/sessionStorage';
import type { CaseService } from './services/caseService';
import type { Delivery } from './services/delivery';
import type { CaseStore } from './store/store.types';
import type { Clock } from './domain/domain.types';
import type { Schedule } from './scheduler.types';
import type { ProfileSyncResult } from './bot/profile.types';
import type { BotContext, SessionData } from './bot/context.types';
import type { Sleep } from './text.types';
import type { CaseServiceOptions } from './services/caseService.types';
import type { RoutingConfig } from './config.types';
import type { Logger } from './logger.types';

export interface AppOptions {
  token: string;
  routing: RoutingConfig;
  /** The bot feedback moved to (HANDOVER_BOT). With it set, this bot only points there. */
  handoverBot?: string | undefined;
  store: CaseStore;
  logger: Logger;
  clock?: Clock;
  botInfo?: UserFromGetMe;
  caseOptions?: CaseServiceOptions;
  /** Overrides the totals per day across all accounts; for tests. */
  limits?: { casesPerDay?: number; sensitiveCasesPerDay?: number; additionsPerDay?: number };
  sleep?: Sleep;
  schedule?: Schedule;
  pushSchedule?: Schedule;
  /** Installed before the HTML parse mode so it sees the final payload. */
  transport?: Transformer;
}

export interface App {
  bot: Bot<BotContext>;
  cases: CaseService;
  delivery: Delivery;
  sessions: PurgingMemoryStorage<SessionData>;
  pushes: SubmitterPushes;
  /** The work done once at each start, after the bot knows its username. */
  startUp: () => Promise<void>;
  /** The hourly retry of failed deliveries; does nothing after a handover. */
  runBatch: () => Promise<void>;
  runRetention: () => Promise<number>;
  purgeSessions: () => Promise<number>;
  syncProfile: () => Promise<ProfileSyncResult>;
  settings: Settings;
  board: Board;
  /** Idle without routing.sensitive. */
  sensitiveBoard: Board;
  guard: SensitiveGroupGuard;
}
