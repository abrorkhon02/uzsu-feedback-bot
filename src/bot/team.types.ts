import type { Api } from 'grammy';
import type { Board } from '../services/board';
import type { CaseStore } from '../store/store.types';
import type { Delivery } from '../services/delivery';
import type { Settings } from '../services/settings';
import type { BotContext } from './context.types';
import type { Schedule } from '../scheduler.types';
import type { RoutingConfig, WorkGroup } from '../config.types';
import type { Logger } from '../logger.types';

export interface TeamDeps {
  routing: RoutingConfig;
  store: CaseStore;
  delivery: Delivery;
  settings: Settings;
  /** The open-cases board of each group topic (the team topic, the confidential group). */
  boards: Board[];
  logger: Logger;
  api: Api;
  now: () => number;
  schedule: Schedule;
  topicCase: TopicCase;
  askCaseReference: (ctx: BotContext) => Promise<void>;
}

export type TopicCase = (group: WorkGroup, args: string) => Promise<void>;

export interface TopicCaseDeps {
  routing: RoutingConfig;
  store: CaseStore;
  delivery: Delivery;
  logger: Logger;
  api: Api;
  schedule: Schedule;
}
