import { berlinDate, subtractMonths, systemClock, type Clock } from '../domain/dates';
import type { Logger } from '../logger';
import type { CaseStore } from '../store/types';

export const RETENTION_MONTHS = 12;

/**
 * Deletes cases closed (implemented, declined or withdrawn) 12 or more
 * months ago, with their events and, for named cases, the submitter row.
 */
export async function runRetention(store: CaseStore, logger: Logger, clock: Clock = systemClock): Promise<number> {
  const cutoff = subtractMonths(berlinDate(clock()), RETENTION_MONTHS);
  const deleted = await store.deleteClosedOnOrBefore(cutoff);
  logger.info({ deleted }, 'retention run');
  return deleted;
}
