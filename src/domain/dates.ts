import type { IsoDate } from './types';

// All calendar dates are Europe/Berlin dates, the organisation's local time.
export const TIME_ZONE = 'Europe/Berlin';

const dateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const timeFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** Berlin calendar date of an instant, YYYY-MM-DD. */
export function berlinDate(instant: Date): IsoDate {
  return dateFormatter.format(instant);
}

/** Berlin date and time of an instant, YYYY-MM-DD HH:mm. */
export function berlinDateTime(instant: Date): string {
  return `${berlinDate(instant)} ${timeFormatter.format(instant)}`;
}

/** Date value for a Postgres DATE column. */
export function isoDateToDb(date: IsoDate): Date {
  return new Date(`${date}T00:00:00.000Z`);
}

/** Reads a Postgres DATE column value. */
export function dbToIsoDate(value: Date): IsoDate {
  return value.toISOString().slice(0, 10);
}

/**
 * The date `months` calendar months before `date`. A day that does not
 * exist in the target month is clamped to that month's last day.
 */
export function subtractMonths(date: IsoDate, months: number): IsoDate {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const monthIndex = y * 12 + (m - 1) - months;
  const year = Math.floor(monthIndex / 12);
  const month = (monthIndex % 12) + 1;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const day = Math.min(d, lastDay);
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export type Clock = () => Date;
export const systemClock: Clock = () => new Date();
