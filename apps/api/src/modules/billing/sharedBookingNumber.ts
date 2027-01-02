import { BOOKING_STATUSES_NOT_BILLED } from '@lwwbr/shared';
import { ApiError } from '../../lib/apiError.js';
import { prisma } from '../../lib/prisma.js';

// Bookings under one number print on one receipt, so an exclusive booking
// can't have a second, room-billed one beside it. About the receipt only: no
// dates are looked at, since availability isn't this system's job (decision 82).
//
// A CANCELLED BOOKING OR A NO-SHOW MUST NEVER COUNT HERE. Cancelling and
// entering the same number again is how the resort corrects a booking when a
// room doesn't arrive (decision 94). If that were refused, the cashier would
// have no way forward.
export async function requireNoSharedNumber(referenceNo: string, isExclusive: boolean, bookingId?: string) {
  const sharing = await prisma.booking.findMany({
    where: { referenceNo, deletedAt: null, status: { notIn: [...BOOKING_STATUSES_NOT_BILLED] } },
    include: { ratePlan: { select: { kind: true } } },
  });
  const others = sharing.filter((b) => b.id !== bookingId);
  if (bookingId && others.length > 0) {
    throw new ApiError(409, 'BOOKING_NUMBER_IN_USE', `${referenceNo} has more than one booking under it, and they print on one receipt. They can't be part exclusive and part per room.`);
  }
  const blocking = isExclusive ? others : others.filter((b) => b.ratePlan?.kind === 'EXCLUSIVE');
  if (blocking.length === 0) return;
  const wasExclusive = blocking.some((b) => b.ratePlan?.kind === 'EXCLUSIVE');
  const code = wasExclusive ? 'EXCLUSIVE_BOOKING_EXISTS' : 'BOOKING_NUMBER_IN_USE';
  // Nothing can be added to or switched on a stay that is over.
  if (blocking.every((b) => b.status === 'CHECKED_OUT')) {
    throw new ApiError(409, code, `${referenceNo} was already used for ${wasExclusive ? 'an exclusive stay' : 'a stay billed per room'} that has checked out. One number is one bill, so ${isExclusive ? 'an exclusive booking' : 'this booking'} needs its own number.`);
  }
  throw new ApiError(
    409,
    code,
    wasExclusive
      ? `${referenceNo} is an exclusive booking, so its rooms are already included. Open it in Billing and use "Assign rooms" instead.`
      : `${referenceNo} already has a booking billed per room. Open it in Billing and switch its rate plan to the exclusive one instead.`,
  );
}
