import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { DeletionKindKey, VoidReasonKey } from '@lwwbr/shared';
import { ApiError } from '../../lib/apiError.js';
import { sumMoney } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import { requireTransaction } from '../../lib/transaction.js';
import { listUnsettledChargeToRoomOrders } from '../fnb/service.js';
import { peso } from './roomPricing.js';

// The deletion log (decision 96): what a booking or payment held at the
// moment it was taken off the cashier's screens. It is the only control on
// recording cash and then removing the record, so it copies everything and
// is only ever added to. See DeletionLog in schema.prisma.

export type LogClient = Pick<
  typeof prisma,
  'booking' | 'bookingUnit' | 'checkOutRecord' | 'payment' | 'receipt' | 'amenityRequest' | 'user' | 'deletionLog' | 'unit' | 'unitStatusEvent' | 'folioSettlement' | '$queryRaw'
>;

// Enough for every room of an exclusive booking on a slow connection; the
// default of five seconds isn't.
export const LOGGED = { timeout: 20_000, maxWait: 5_000 };

const goneError = () => new ApiError(404, 'NOT_FOUND', 'This booking was deleted. Go back to Cashier.');

// Holds the booking so nothing can be added to it between reading what it
// holds and deleting it.
export async function lockBooking(client: Pick<LogClient, '$queryRaw'>, id: string) {
  requireTransaction('Locking a booking');
  const rows = await client.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Booking" WHERE "id" = ${id} AND "deletedAt" IS NULL FOR UPDATE`;
  if (rows.length === 0) throw goneError();
}

// The other side of that lock, for taking a payment or issuing a receipt. It
// waits for a deletion in progress, then finds the booking gone. Without it a
// payment could land on a deleted booking, in no list and in no log.
export async function requireBookingsNotDeleted(client: Pick<LogClient, '$queryRaw'>, ids: string[]) {
  requireTransaction('Locking a booking');
  for (const id of [...new Set(ids)].sort()) {
    const rows = await client.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Booking" WHERE "id" = ${id} AND "deletedAt" IS NULL FOR KEY SHARE`;
    if (rows.length === 0) throw goneError();
  }
}

export interface LoggedPayment {
  amount: number;
  method: string;
  kind: string;
  // Only in entries written before decision 99, where REJECTED meant the
  // payment never counted. The log is never rewritten, so it is still read.
  status?: string;
  referenceNo: string | null;
  recordedBy: string;
  recordedAt: string;
}

type PaymentRow = { amount: unknown; method: string; kind: string; referenceNo: string | null; submittedAt: Date; submittedBy: { fullName: string } };
const toLogged = (p: PaymentRow): LoggedPayment => ({
  amount: Number(p.amount),
  method: p.method,
  kind: p.kind,
  referenceNo: p.referenceNo,
  recordedBy: p.submittedBy.fullName,
  recordedAt: p.submittedAt.toISOString(),
});
const paidIn = (payments: LoggedPayment[]) => sumMoney(payments.map((p) => (p.kind === 'REFUND' ? -p.amount : p.amount)));
const RECORDED_BY = { submittedBy: { select: { fullName: true } } } as const;

// Everything on a booking, as it stands now.
export async function readBookingForLog(client: LogClient, id: string) {
  const booking = await client.booking.findUniqueOrThrow({
    where: { id },
    include: {
      createdBy: { select: { fullName: true } },
      checkIn: { select: { keyDepositAmount: true, keyDepositReturned: true } },
      units: { where: { deletedAt: null }, include: { unit: true }, orderBy: { createdAt: 'asc' } },
      folioCharges: { where: { deletedAt: null, status: 'POSTED' }, orderBy: { createdAt: 'asc' } },
      payments: { include: RECORDED_BY, orderBy: { createdAt: 'asc' } },
    },
  });
  // A group's receipt is saved under the booking it was issued from, so look
  // for this one's charges and payments on it too.
  const receipts = await client.receipt.findMany({
    where: {
      OR: [
        { bookingId: id },
        { lines: { some: { sourceCharge: { bookingId: id } } } },
        { settlements: { some: { deletedAt: null, payment: { bookingId: id } } } },
      ],
    },
    select: { id: true, bookingId: true, billingNumberFull: true, grandTotal: true, status: true },
    orderBy: { issuedAt: 'asc' },
  });
  const onLoan = await client.amenityRequest.findMany({
    where: { bookingId: id, deletedAt: null, status: { in: ['ISSUED', 'OVERDUE'] } },
    select: { qty: true, amenityItemName: true, amenityItem: { select: { name: true } } },
    orderBy: { createdAt: 'asc' },
  });
  const meals = await listUnsettledChargeToRoomOrders([id]);

  const held = booking.units.filter((u) => u.releasedAt === null);
  const payments = booking.payments.filter((p) => p.deletedAt === null).map(toLogged);
  const charges = booking.folioCharges.map((c) => ({ description: c.description, qty: c.qty, unitPrice: Number(c.unitPrice), amount: Number(c.amount) }));
  const keyDeposit = booking.checkIn && !booking.checkIn.keyDepositReturned ? Number(booking.checkIn.keyDepositAmount) : 0;
  const snapshot = {
    bookingId: booking.id,
    bookingNumber: booking.referenceNo,
    guestName: booking.guestName,
    bookingStatus: booking.status as string,
    arrivalDate: booking.arrivalDate,
    departureDate: booking.departureDate,
    rooms: held.map((u) => u.unit.code),
    enteredByName: booking.createdBy.fullName,
    enteredAt: booking.createdAt,
    charges,
    totalCharged: sumMoney(charges.map((c) => c.amount)),
    payments,
    totalPaid: paidIn(payments),
    cashPaid: paidIn(payments.filter((p) => p.method === 'CASH')),
    removedPayments: booking.payments.filter((p) => p.deletedAt !== null).map(toLogged),
    receipts: receipts.map((r) => ({ number: r.billingNumberFull, amount: Number(r.grandTotal), status: r.status as string })),
    alsoOpen: [
      ...meals.map((m) => `Restaurant order ${m.referenceNo}, ${peso(m.subtotal)}, not billed`),
      ...onLoan.map((l) => `${l.qty} ${l.amenityItemName ?? l.amenityItem?.name ?? 'item'}, not returned`),
      ...(keyDeposit > 0 ? [`Key deposit of ${peso(keyDeposit)}, not returned`] : []),
    ],
  };
  return {
    snapshot,
    held,
    standingReceipts: receipts.filter((r) => r.status !== 'VOIDED').map((r) => ({ id: r.id, bookingId: r.bookingId, number: r.billingNumberFull, amount: Number(r.grandTotal) })),
    checkedOutRooms: roomsCheckedOut(booking.units),
  };
}
export type BookingForLog = Awaited<ReturnType<typeof readBookingForLog>>;

// Rooms this booking stayed in and left. Released, but neither before the
// stay began nor by a move, whose new room starts at that exact moment.
function roomsCheckedOut(units: { releasedAt: Date | null; occupiedFrom: Date | null; unit: { code: string } }[]) {
  return units
    .filter(({ releasedAt, occupiedFrom }) => releasedAt && !(occupiedFrom && occupiedFrom > releasedAt) && !units.some((other) => other.occupiedFrom?.getTime() === releasedAt.getTime()))
    .map((u) => u.unit.code);
}

// Changes when anything on the booking does, so a deletion can be tied to
// what the cashier was shown.
export function fingerprint(snapshot: BookingForLog['snapshot']) {
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex').slice(0, 24);
}

interface LogEntry {
  kind: DeletionKindKey;
  reason: VoidReasonKey | null;
  note: string | undefined;
}

async function write(client: LogClient, entry: LogEntry, actor: { id: string }, data: Omit<Prisma.DeletionLogUncheckedCreateInput, 'kind' | 'reason' | 'note' | 'deletedById' | 'deletedByName'>) {
  const { fullName } = await client.user.findUniqueOrThrow({ where: { id: actor.id }, select: { fullName: true } });
  await client.deletionLog.create({
    data: { ...data, kind: entry.kind, reason: entry.reason, note: entry.note || null, deletedById: actor.id, deletedByName: fullName, deletedAt: new Date() },
  });
}

const json = (value: unknown) => value as Prisma.InputJsonValue;

export async function logBooking(client: LogClient, { snapshot }: BookingForLog, entry: LogEntry, actor: { id: string }) {
  await write(client, entry, actor, {
    ...snapshot,
    charges: json(snapshot.charges),
    payments: json(snapshot.payments),
    removedPayments: json(snapshot.removedPayments),
    receipts: json(snapshot.receipts),
  });
}

// One payment, deleted by itself. The easiest way to remove the record of
// cash, so it is logged like a whole booking.
export async function logPayment(client: LogClient, paymentId: string, entry: Omit<LogEntry, 'kind'>, actor: { id: string }) {
  const { booking, ...row } = await client.payment.findUniqueOrThrow({
    where: { id: paymentId },
    include: { ...RECORDED_BY, booking: { include: { createdBy: { select: { fullName: true } }, units: { where: { deletedAt: null, releasedAt: null }, include: { unit: true } } } } },
  });
  const payment = toLogged(row);
  await write(client, { ...entry, kind: 'PAYMENT' }, actor, {
    paymentId,
    bookingId: booking?.id ?? null,
    bookingNumber: booking?.referenceNo ?? '',
    guestName: booking?.guestName ?? '',
    bookingStatus: booking?.status ?? null,
    arrivalDate: booking?.arrivalDate ?? null,
    departureDate: booking?.departureDate ?? null,
    rooms: booking?.units.map((u) => u.unit.code) ?? [],
    enteredByName: booking?.createdBy.fullName ?? null,
    enteredAt: booking?.createdAt ?? null,
    payments: json([payment]),
    totalPaid: paidIn([payment]),
    cashPaid: paidIn([payment].filter((p) => p.method === 'CASH')),
    removedPayments: json([]),
    receipts: json([]),
  });
}
