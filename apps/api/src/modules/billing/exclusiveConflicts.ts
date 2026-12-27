import { BOOKING_STATUSES_EXCLUDED_FROM_AVAILABILITY } from '@lwwbr/shared';
import { ApiError } from '../../lib/apiError.js';
import { addDays, formatNight, manilaDateKey } from '../../lib/manilaDate.js';
import { prisma } from '../../lib/prisma.js';

// Who else is in the resort on the nights of an exclusive stay (spec.md §13
// decision 78). Two different answers on purpose:
//
// A room held by another booking is shown and must be confirmed, not
// refused. A walk-up guest has no checkout date, so refusing would let one
// guest in-house block every future exclusive booking.
//
// Another exclusive booking is refused. Two parties can't both have the
// whole resort, and an exclusive booking always has dates.

const LIVE_BOOKING = { deletedAt: null, status: { notIn: [...BOOKING_STATUSES_EXCLUDED_FROM_AVAILABILITY] } };

export interface RoomConflict {
  unitCode: string;
  guestName: string;
  referenceNo: string;
  from: string;
  // Null when that guest has no checkout date on file.
  to: string | null;
}

// Somebody still in the room, or a no-show nobody has resolved, holds it
// tonight whatever the planned date was. A day tour (same date twice) holds
// its own day.
function heldUntil(from: string, to: string, today: string): string {
  const planned = to <= from ? addDays(from, 1) : to;
  return planned <= today ? addDays(today, 1) : planned;
}

export async function findRoomConflicts(stay: { bookingId?: string; from: string; to: string }): Promise<RoomConflict[]> {
  const today = manilaDateKey(new Date());
  // Nights already over can't clash with anything.
  const start = stay.from < today ? today : stay.from;
  if (stay.to <= start) return [];
  const others = await prisma.booking.findMany({
    where: { ...LIVE_BOOKING, ratePlan: { kind: 'EXCLUSIVE' } },
    orderBy: { arrivalDate: 'asc' },
  });
  const clash = others.find((b) => {
    if (b.id === stay.bookingId || !b.departureDate) return false;
    const from = manilaDateKey(b.arrivalDate);
    return from < stay.to && heldUntil(from, manilaDateKey(b.departureDate), today) > start;
  });
  if (clash) {
    throw new ApiError(
      409,
      'EXCLUSIVE_ALREADY_BOOKED',
      `${clash.guestName} (${clash.referenceNo}) already has the whole resort, ${formatNight(manilaDateKey(clash.arrivalDate))} to ${formatNight(manilaDateKey(clash.departureDate!))}. Two exclusive bookings can't share a night. Change or cancel that one first.`,
    );
  }

  const held = await prisma.bookingUnit.findMany({
    where: { deletedAt: null, releasedAt: null, booking: LIVE_BOOKING },
    include: { unit: { select: { code: true } }, booking: { select: { id: true, guestName: true, referenceNo: true, arrivalDate: true } } },
  });
  return held
    .filter((r) => r.bookingId !== stay.bookingId)
    .map((r) => ({
      unitCode: r.unit.code,
      guestName: r.booking.guestName,
      referenceNo: r.booking.referenceNo,
      from: manilaDateKey(r.occupiedFrom ?? r.booking.arrivalDate),
      to: r.occupiedTo ? manilaDateKey(r.occupiedTo) : null,
    }))
    .filter((c) => c.from < stay.to && (c.to === null || heldUntil(c.from, c.to, today) > start))
    .sort((a, b) => (a.unitCode < b.unitCode ? -1 : 1));
}

export function describeConflicts(conflicts: RoomConflict[]): string {
  const rooms = conflicts.map(
    (c) => `${c.unitCode} (${c.guestName}, ${formatNight(c.from)} to ${c.to === null ? 'no checkout date yet' : c.to === c.from ? 'the same day' : formatNight(c.to)})`,
  );
  return `Not empty for the whole stay: ${rooms.join('; ')}.`;
}

// Bookings under one number print on one receipt, so an exclusive booking
// can't have a second, room-billed one beside it.
export async function requireNoSharedNumber(referenceNo: string, isExclusive: boolean, bookingId?: string) {
  const sharing = await prisma.booking.findMany({ where: { ...LIVE_BOOKING, referenceNo }, include: { ratePlan: { select: { kind: true } } } });
  const others = sharing.filter((b) => b.id !== bookingId);
  if (bookingId && others.length > 0) {
    throw new ApiError(409, 'BOOKING_NUMBER_IN_USE', `${referenceNo} has more than one booking under it, and they print on one receipt. They can't be part exclusive and part per room.`);
  }
  if (others.some((b) => b.ratePlan?.kind === 'EXCLUSIVE')) {
    throw new ApiError(409, 'EXCLUSIVE_BOOKING_EXISTS', `${referenceNo} is an exclusive booking, so its rooms are already included. Open it in Billing and use "Assign rooms" instead.`);
  }
  if (isExclusive && others.length > 0) {
    throw new ApiError(409, 'BOOKING_NUMBER_IN_USE', `${referenceNo} already has a booking billed per room. Open it in Billing and switch its rate plan to the exclusive one instead.`);
  }
}
