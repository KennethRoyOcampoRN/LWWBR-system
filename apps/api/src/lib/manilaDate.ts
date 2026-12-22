import { TZDate } from '@date-fns/tz';

export const RESORT_TIMEZONE = 'Asia/Manila';
const DAY_MS = 24 * 60 * 60 * 1000;

// Midnight in Manila on a typed calendar date ("2026-12-31").
export function resolveManilaDate(dateStr: string): Date {
  const [year, month, day] = dateStr.split('-').map(Number) as [number, number, number];
  return new TZDate(year, month - 1, day, 0, 0, RESORT_TIMEZONE);
}

// The calendar date it is in Manila at this moment, as "YYYY-MM-DD".
// Never toISOString(): Manila midnight is 16:00 UTC the day before, so a
// UTC date is wrong for a third of every day.
export function manilaDateKey(date: Date): string {
  const local = new TZDate(date.getTime(), RESORT_TIMEZONE);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())}`;
}

export function startOfManilaDay(date: Date): Date {
  return resolveManilaDate(manilaDateKey(date));
}

// Below, a date key is a plain calendar date with no timezone left in
// it, so UTC arithmetic on it is exact.
function keyToUtc(key: string): number {
  return Date.parse(`${key}T00:00:00Z`);
}

export function addDays(key: string, days: number): string {
  return new Date(keyToUtc(key) + days * DAY_MS).toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((keyToUtc(to) - keyToUtc(from)) / DAY_MS);
}

// Every night of a stay. A night belongs to the date it starts, so the
// checkout date is not one of them.
export function nightsOfStay(from: string, to: string): string[] {
  return Array.from({ length: Math.max(0, daysBetween(from, to)) }, (_, i) => addDays(from, i));
}

export function weekdayOf(key: string): number {
  return new Date(keyToUtc(key)).getUTCDay();
}

export function formatNight(key: string): string {
  return new Date(keyToUtc(key)).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
}
