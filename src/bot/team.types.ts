import type { Api } from 'grammy';
import type { Board } from '../services/board';
import type { CaseService } from '../services/caseService';
import type { Delivery } from '../services/delivery';
import type { Settings } from '../services/settings';
import type { BotContext } from './context.types';
import type { Schedule } from '../scheduler.types';
import type { RoutingConfig } from '../config.types';
import type { Logger } from '../logger.types';

export interface TeamDeps {
  routing: RoutingConfig;
  cases: CaseService;
  delivery: Delivery;
  settings: Settings;
  board: Board;
  logger: Logger;
  api: Api;
  now?: () => number;
  schedule?: Schedule;
  topicCase: (args: string) => Promise<void>;
  askCaseReference: (ctx: BotContext) => Promise<void>;
}

export interface TopicCaseDeps {
  routing: RoutingConfig;
  cases: CaseService;
  delivery: Delivery;
  logger: Logger;
  api: Api;
  schedule?: Schedule;
}
