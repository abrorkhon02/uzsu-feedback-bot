import type { Api } from 'grammy';
import type { RoutingConfig } from '../config.types';
import type { Clock } from '../domain/domain.types';
import type { Logger } from '../logger.types';
import type { Settings } from '../services/settings';
import type { CaseStore } from '../store/store.types';

export interface RetireDeps {
  api: Api;
  routing: RoutingConfig;
  store: CaseStore;
  settings: Settings;
  logger: Logger;
  clock: Clock;
}
