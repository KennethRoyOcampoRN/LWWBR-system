import type { LogClient } from '../billing/deletionLog.js';

// The last room is out, so the booking is checked out (decision 107). Always
// inside the transaction that released the room. Lets go of anything the
// booking still holds: a room forced out of Occupied during the stay isn't on
// the check-out list, and its leftover hold once blocked the next guest in it.
export async function endStay(
  tx: LogClient,
  bookingId: string,
  actor: { id: string },
  now: Date,
  details: { damagesNoted?: string; depositRefunded?: boolean } = {},
) {
  const leftovers = await tx.bookingUnit.findMany({ where: { bookingId, deletedAt: null, releasedAt: null }, select: { id: true } });
  for (const { id } of leftovers) await tx.bookingUnit.update({ where: { id }, data: { releasedAt: now, occupiedTo: now } });
  // A check-out that failed partway before decision 107 could leave its record
  // behind on a booking still checked in, which then could never be ended.
  const record = { checkedOutAt: now, checkedOutById: actor.id, damagesNoted: details.damagesNoted, depositRefunded: details.depositRefunded };
  await tx.checkOutRecord.upsert({ where: { bookingId }, create: { bookingId, ...record }, update: record });
  // endAt is the actual departure, not the planned one.
  await tx.booking.update({ where: { id: bookingId }, data: { status: 'CHECKED_OUT', endAt: now } });
}
