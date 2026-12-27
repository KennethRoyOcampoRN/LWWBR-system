import { BOOKING_STATUSES_EXCLUDED_FROM_AVAILABILITY } from '@lwwbr/shared';
import { ApiError } from '../../lib/apiError.js';
import { prisma } from '../../lib/prisma.js';

const LIVE_BOOKING = { deletedAt: null, status: { notIn: [...BOOKING_STATUSES_EXCLUDED_FROM_AVAILABILITY] } };

// Bookings under one number print on one receipt, so an exclusive booking
// can't have a second, room-billed one beside it. About the receipt only: no
// dates are looked at, since availability isn't this system's job (decision 82).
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
