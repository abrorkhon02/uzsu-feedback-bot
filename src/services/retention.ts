import { berlinDate, subtractMonths, systemClock, type Clock } from '../domain/dates';
import type { CaseRecord } from '../domain/types';
import type { Logger } from '../logger';
import type { CaseStore } from '../store/types';

export const RETENTION_MONTHS = 12;

/**
 * Deletes cases closed (implemented, declined or withdrawn) 12 or more
 * months ago, with their events and, for named cases, the submitter row.
 * Before that, `deleteCard` makes a best-effort attempt to remove each
 * case's stored card from the reviewer chat; it must not throw.
 */
export async function runRetention(
  store: CaseStore,
  logger: Logger,
  clock: Clock = systemClock,
  deleteCard: (record: CaseRecord) => Promise<void> = () => Promise.resolve(),
): Promise<number> {
  const cutoff = subtractMonths(berlinDate(clock()), RETENTION_MONTHS);
  for (const record of await store.listClosedOnOrBefore(cutoff)) await deleteCard(record);
  const deleted = await store.deleteClosedOnOrBefore(cutoff);
  logger.info({ deleted }, 'retention run');
  return deleted;
}
