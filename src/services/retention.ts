import { berlinDate, subtractMonths, systemClock, type Clock } from '../domain/dates';
import type { CaseRecord } from '../domain/types';
import type { Logger } from '../logger';
import type { CaseStore } from '../store/types';

const RETENTION_MONTHS = 12;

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
