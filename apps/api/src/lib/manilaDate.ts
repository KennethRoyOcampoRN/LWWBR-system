import { TZDate } from '@date-fns/tz';

export const RESORT_TIMEZONE = 'Asia/Manila';

// Midnight in Manila at the start of whichever Manila day `date` falls in.
export function startOfManilaDay(date: Date): Date {
  const local = new TZDate(date.getTime(), RESORT_TIMEZONE);
  return new TZDate(local.getFullYear(), local.getMonth(), local.getDate(), 0, 0, RESORT_TIMEZONE);
}
