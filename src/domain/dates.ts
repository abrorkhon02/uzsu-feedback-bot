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

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** A calendar date for people: "5 Oct 2026". */
export function readableDate(date: IsoDate): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

/** A short date for history lines: "5 Oct", with the year when it is not `currentYear`. */
export function shortDate(date: IsoDate, currentYear: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return y === currentYear ? `${d} ${MONTHS[m - 1]}` : `${d} ${MONTHS[m - 1]} ${y}`;
}

/** Berlin date and time of an instant for people: "5 Oct 2026, 14:34". */
export function readableDateTime(instant: Date): string {
  return `${readableDate(berlinDate(instant))}, ${timeFormatter.format(instant)}`;
}

/** Whole calendar days from `from` to `to` (both YYYY-MM-DD). */
export function daysBetween(from: IsoDate, to: IsoDate): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** The calendar date `days` days after `date` (before it when negative). */
export function addDays(date: IsoDate, days: number): IsoDate {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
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
