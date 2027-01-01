import { BOOKING_STATUSES_NOT_BILLED } from '@lwwbr/shared';
import { getRealtimeAdapter } from '../../adapters/realtime/index.js';
import { ApiError } from '../../lib/apiError.js';
import { prisma } from '../../lib/prisma.js';
import { currentRooms } from './currentRooms.js';
import { fingerprint, lockBooking, logBooking, LOGGED, readBookingForLog, type BookingForLog, type LogClient } from '../billing/deletionLog.js';
import { announceUnitStatusChange, writeAutomaticUnitStatus, type UnitStatusChange } from '../units/service.js';
import type { DeleteBookingInput } from './schema.js';

type Actor = Parameters<typeof announceUnitStatusChange>[1];

const isClosed = (status: string) => (BOOKING_STATUSES_NOT_BILLED as readonly string[]).includes(status);

// A stay that happened can't be deleted, by the client's decision: the guest
// stayed and money changed hands (decision 96).
function whyCompleted({ snapshot, checkedOutRooms }: BookingForLog): string | null {
  if (isClosed(snapshot.bookingStatus)) return null;
  const fix = 'To correct its bill, void the receipt and issue it again.';
  if (snapshot.bookingStatus === 'CHECKED_OUT') return `This stay is completed, so it can't be deleted. ${fix}`;
  if (checkedOutRooms.length > 0) return `${checkedOutRooms.join(', ')} already stayed and checked out, so this booking can't be deleted. ${fix}`;
  return null;
}

function requireOpen(read: BookingForLog) {
  const completed = whyCompleted(read);
  if (completed) throw new ApiError(409, 'STAY_COMPLETED', completed);
  if (isClosed(read.snapshot.bookingStatus)) {
    throw new ApiError(409, 'BOOKING_CLOSED', 'This booking is already closed. Its rooms are free and its number can be entered again.');
  }
}

const asksAboutCleaning = ({ snapshot, held }: BookingForLog) => snapshot.bookingStatus === 'CHECKED_IN' && held.length > 0;

// What deleting it would remove, or why it can't be. Writes nothing.
export async function previewBookingDeletion(id: string) {
  const booking = await prisma.booking.findFirst({ where: { id, deletedAt: null }, select: { referenceNo: true } });
  if (!booking) throw new ApiError(404, 'NOT_FOUND', 'Booking not found');
  const read = await readBookingForLog(prisma, id);
  const others = await prisma.booking.findMany({
    where: { referenceNo: booking.referenceNo, id: { not: id }, deletedAt: null, status: { notIn: [...BOOKING_STATUSES_NOT_BILLED] } },
    select: { guestName: true, units: { where: { deletedAt: null, releasedAt: null }, select: { unit: { select: { code: true } } } } },
  });
  return {
    ...read.snapshot,
    seen: fingerprint(read.snapshot),
    completed: whyCompleted(read),
    standingReceipts: read.standingReceipts,
    asksAboutCleaning: asksAboutCleaning(read),
    others: others.map((o) => ({ guestName: o.guestName, rooms: o.units.map((u) => u.unit.code) })),
  };
}

// Releases the rooms a booking holds. A room since marked out of order or
// blocked is let go of but keeps that status.
export async function releaseRooms(tx: LogClient, held: BookingForLog['held'], toStatus: 'READY' | 'VACANT_DIRTY', actor: Actor) {
  const now = new Date();
  const changes: UnitStatusChange[] = [];
  const current = await currentRooms(held.map((room) => room.unit.id), tx as unknown as typeof prisma);
  // In id order, as every other path locks rooms.
  for (const room of [...held].sort((a, b) => (a.unit.id < b.unit.id ? -1 : 1))) {
    await tx.bookingUnit.update({ where: { id: room.id }, data: { releasedAt: now, occupiedTo: now } });
    // Someone else may be in it by now.
    const isTheirs = (current.get(room.unit.id)?.id ?? room.id) === room.id;
    if (isTheirs && room.unit.status === 'OCCUPIED') changes.push(await writeAutomaticUnitStatus(tx, room.unit.id, toStatus, actor));
  }
  return changes;
}

// Takes a booking off every screen, in one step with its log row (decision
// 96). Its charges and payments stay in the database as they were.
export async function deleteBooking(id: string, input: DeleteBookingInput, actor: Actor) {
  const { read, changes } = await prisma.$transaction(async (transaction) => {
    const tx = transaction as unknown as LogClient;
    await lockBooking(tx, id);
    const read = await readBookingForLog(tx, id);
    requireOpen(read);
    if (read.standingReceipts.length > 0) {
      const numbers = read.standingReceipts.map((r) => r.number).join(', ');
      throw new ApiError(409, 'RECEIPT_STANDING', `Receipt ${numbers} must be voided first. The guest may be holding it.`);
    }
    if (fingerprint(read.snapshot) !== input.seen) {
      throw new ApiError(409, 'BOOKING_CHANGED', 'Something on this booking changed since you opened this, so nothing was deleted. Check the new figures and try again.');
    }
    if (asksAboutCleaning(read) && input.roomsNeedCleaning === undefined) throw new ApiError(422, 'VALIDATION_ERROR', 'Say whether the rooms need cleaning.');

    await logBooking(tx, read, { kind: 'BOOKING', reason: input.reason, note: input.note }, actor);
    await tx.booking.update({ where: { id }, data: { deletedAt: new Date() } });
    const changes = await releaseRooms(tx, read.held, asksAboutCleaning(read) && input.roomsNeedCleaning ? 'VACANT_DIRTY' : 'READY', actor);
    return { read, changes };
  }, LOGGED);

  for (const change of changes) await announceUnitStatusChange(change, actor, 'Cleaning after a deleted booking');
  try {
    await getRealtimeAdapter().emit('property', 'booking.status.changed', {
      entityId: id,
      actorId: actor.id,
      at: new Date().toISOString(),
      summary: `${read.snapshot.bookingNumber} deleted — ${read.snapshot.guestName}`,
      fromStatus: read.snapshot.bookingStatus,
      toStatus: 'DELETED',
    });
  } catch (error) {
    console.error('Realtime broadcast for booking.status.changed (deleted) failed:', error);
  }
  return { bookingNumber: read.snapshot.bookingNumber, guestName: read.snapshot.guestName };
}
