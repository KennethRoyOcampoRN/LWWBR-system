import type { BookingStatusKey, BookingTypeKey } from '@lwwbr/shared';

// Same one-mapping-used-everywhere convention as unitStatusStyle.ts /
// workOrderStyle.ts. BOOKING_SOURCE_LABELS removed 2026-08-24 — its only
// consumer was the old "New booking" source dropdown, gone along with
// the rest of the reservation-creation flow (redesign, client decision).
export const BOOKING_TYPE_LABELS: Record<BookingTypeKey, string> = {
  OVERNIGHT: 'Overnight',
  DAY_TOUR: 'Day tour',
};

export { BOOKING_STATUS_LABELS } from '@lwwbr/shared';

export const BOOKING_STATUS_BADGE_VARIANT: Record<BookingStatusKey, 'success' | 'warning' | 'danger' | 'info' | 'accent' | 'neutral'> = {
  PENDING: 'neutral',
  CONFIRMED: 'warning',
  CHECKED_IN: 'success',
  CHECKED_OUT: 'neutral',
  CANCELLED: 'danger',
  NO_SHOW: 'danger',
};
