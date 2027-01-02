import { BOOKING_STATUSES_EXCLUDED_FROM_AVAILABILITY } from '@lwwbr/shared';
import { prisma } from '../../lib/prisma.js';

// Which booking has each room now (spec.md §13 decision 104). Usually only
// one holds it. But a room forced back to Ready, without a check-out, leaves
// its old booking still holding it, and the next guest's booking is a second.
// The newest is the one in the room. Everything that asks who is in a room
// asks here: the unit card and the check-out once answered it differently.
export async function currentRooms(unitIds: string[], client: Pick<typeof prisma, 'bookingUnit'> = prisma) {
  const rows =
    unitIds.length === 0
      ? []
      : await client.bookingUnit.findMany({
          where: {
            unitId: { in: unitIds },
            deletedAt: null,
            releasedAt: null,
            booking: { deletedAt: null, status: { notIn: [...BOOKING_STATUSES_EXCLUDED_FROM_AVAILABILITY] } },
          },
          orderBy: { createdAt: 'desc' },
          select: { id: true, unitId: true, booking: { select: { id: true, referenceNo: true, guestName: true, status: true } } },
        });
  const current = new Map<string, (typeof rows)[number]>();
  for (const row of rows) if (!current.has(row.unitId)) current.set(row.unitId, row);
  return current;
}
