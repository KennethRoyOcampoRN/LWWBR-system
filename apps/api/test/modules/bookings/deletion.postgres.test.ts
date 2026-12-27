import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Call } from '../../helpers/voidedReceiptScenario.js';

// Deleting a booking or a payment, and the log of it (decision 96), on a real
// Postgres: what is being promised is about transactions and locks. Skipped
// unless TEST_DATABASE_URL names a throwaway database; see
// billing/money.postgres.test.ts.
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('Deleting bookings and payments, on Postgres', () => {
  let prisma: Awaited<typeof import('../../../src/lib/prisma.js')>['prisma'];
  let as: (userId: string) => Call;
  let call: Call;
  let manager: Call;
  let cashierId: string;
  let planId: string;
  let rooms: { id: string; code: string }[];
  let number: string;
  let today: string;
  let nextDay: string;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    process.env.DIRECT_URL = url;
    ({ prisma } = await import('../../../src/lib/prisma.js'));
    const { createApp } = await import('../../../src/app.js');
    const { signAccessToken } = await import('../../../src/modules/auth/tokens.js');
    const { manilaDateKey, addDays } = await import('../../../src/lib/manilaDate.js');
    today = manilaDateKey(new Date());
    nextDay = addDays(today, 1);
    const app = createApp();
    as = (userId) => (method, path, body) => request(app)[method](`/api/v1${path}`).set('Cookie', `lwwbr_access=${signAccessToken(userId)}`).send(body);
    const person = async (key: string, department: 'FRONT_OFFICE' | 'MANAGEMENT') => {
      // Not upsert: another test file may be adding the same role right now.
      await prisma.role.createMany({ data: [{ key, label: key }], skipDuplicates: true });
      const role = await prisma.role.findUniqueOrThrow({ where: { key } });
      const user = await prisma.user.create({
        data: { employeeCode: randomUUID().slice(0, 8), fullName: `Test ${key}`, passwordHash: 'x', mustChangePassword: false, department, roles: { create: { roleId: role.id } } },
      });
      return user.id;
    };
    cashierId = await person('CASHIER', 'FRONT_OFFICE');
    call = as(cashierId);
    manager = as(await person('RESORT_MANAGER', 'MANAGEMENT'));
  });
  afterAll(() => prisma?.$disconnect());

  beforeEach(async () => {
    const type = await prisma.unitType.create({ data: { name: `Std ${randomUUID().slice(0, 6)}`, defaultCapacity: 2 } });
    rooms = [];
    for (let i = 0; i < 3; i++) rooms.push(await prisma.unit.create({ data: { code: randomUUID().slice(0, 6), name: 'Room', type: 'ROOM', status: 'READY', capacity: 2, unitTypeId: type.id } }));
    planId = (await prisma.ratePlan.create({ data: { name: 'Nightly', createdById: cashierId, rates: { create: [{ unitTypeId: type.id, rate: 2000 }] } } })).id;
    number = randomUUID().slice(0, 8);
  });

  async function enter(count = 2, guestName = 'Group') {
    const made = await call('post', '/bookings/pre-arrival', {
      guestName, externalBookingId: number, checkInDate: today, checkOutDate: nextDay, ratePlanId: planId, units: rooms.slice(0, count).map((r) => ({ unitId: r.id, pax: 2 })),
    });
    expect([made.status, made.body.error?.message]).toEqual([201, undefined]);
    return made.body.booking.id as string;
  }
  const pay = async (id: string, amount: number, more = {}) => (await call('post', `/bookings/${id}/payments`, { amount, method: 'CASH', kind: 'DOWNPAYMENT', ...more })).body.payment.id as string;
  const preview = async (id: string) => (await call('get', `/bookings/${id}/deletion`)).body.deletion;
  const remove = async (id: string, more = {}) => call('post', `/bookings/${id}/delete`, { reason: 'ROOMS_CHANGED', seen: (await preview(id)).seen, ...more });
  const logs = (bookingId: string) => prisma.deletionLog.findMany({ where: { bookingId }, orderBy: { deletedAt: 'asc' } });
  const statuses = async () => (await prisma.unit.findMany({ where: { id: { in: rooms.map((r) => r.id) } }, orderBy: { createdAt: 'asc' } })).map((u) => u.status);
  const reportRow = async (bookingNumber: string, kind: string) =>
    (await manager('get', `/reports/deletions?from=${today}&to=${today}`)).body.report.rows.find((r: { bookingNumber: string; kind: string }) => r.bookingNumber === bookingNumber && r.kind === kind);

  it('takes the booking away, frees its rooms, and logs what was on it', async () => {
    const id = await enter();
    await pay(id, 5000);
    await pay(id, 1000, { method: 'GCASH', referenceNo: 'G-1' });
    await pay(id, 500, { kind: 'REFUND', confirmRefundOverCredit: true });
    expect(await preview(id)).toMatchObject({ rooms: [rooms[0]!.code, rooms[1]!.code], totalCharged: 4000, totalPaid: 5500, cashPaid: 4500, completed: null, asksAboutCleaning: false });
    expect((await remove(id, { note: 'One room did not come' })).body).toEqual({ deleted: { bookingNumber: number, guestName: 'Group' } });

    expect(await statuses()).toEqual(['READY', 'READY', 'READY']);
    expect((await call('get', `/bookings/${id}`)).status).toBe(404);
    expect((await call('get', `/bookings/search?q=${number}`)).body.bookings).toEqual([]);
    // Nothing on it was altered.
    expect(await prisma.folioCharge.count({ where: { bookingId: id, deletedAt: null, status: 'POSTED' } })).toBe(2);
    expect(await prisma.payment.count({ where: { bookingId: id, deletedAt: null } })).toBe(3);

    // The log is a copy: later changes don't reach it.
    await prisma.booking.update({ where: { id }, data: { guestName: 'Changed' } });
    await prisma.unit.update({ where: { id: rooms[0]!.id }, data: { code: randomUUID().slice(0, 6) } });
    await prisma.payment.updateMany({ where: { bookingId: id }, data: { amount: 1 } });
    const [log, ...others] = await logs(id);
    expect(others).toEqual([]);
    expect(log).toMatchObject({ kind: 'BOOKING', bookingNumber: number, guestName: 'Group', bookingStatus: 'CONFIRMED', rooms: [rooms[0]!.code, rooms[1]!.code], reason: 'ROOMS_CHANGED', note: 'One room did not come', deletedByName: 'Test CASHIER', enteredByName: 'Test CASHIER' });
    expect([log!.totalCharged, log!.totalPaid, log!.cashPaid].map(Number)).toEqual([4000, 5500, 4500]);
    expect(log!.charges).toHaveLength(2);
    expect(log!.payments).toMatchObject([{ amount: 5000, method: 'CASH' }, { amount: 1000, method: 'GCASH', referenceNo: 'G-1' }, { amount: 500, kind: 'REFUND' }]);
  });

  it('the same number and rooms can be entered again, and the report shows it', async () => {
    const id = await enter();
    await pay(id, 5000);
    await remove(id);
    expect(await reportRow(number, 'Booking deleted')).toMatchObject({ totalPaid: 5000, cashPaid: 5000, hasPayments: true, isUnaccounted: true, enteredAgain: 'No, nothing paid on it since' });
    const next = await enter(1);
    expect((await call('post', `/bookings/${next}/receipts/preview`, {})).body).toMatchObject({ chargesTotal: 2000, paymentsTotal: 0 });
    await pay(next, 5000);
    expect(await reportRow(number, 'Booking deleted')).toMatchObject({ isUnaccounted: false, enteredAgain: 'Yes, ₱5,000.00 paid on it since' });
  });

  it('refuses while a receipt stands, and logs the voided one', async () => {
    const id = await enter();
    const { receipt } = (await call('post', `/bookings/${id}/receipts`, { preparedByName: 'y' })).body;
    const refused = await remove(id);
    expect(refused.body.error).toMatchObject({ code: 'RECEIPT_STANDING', message: `Receipt ${receipt.billingNumberFull} must be voided first. The guest may be holding it.` });
    expect(await logs(id)).toEqual([]);
    await call('post', `/receipts/${receipt.id}/void`, { reason: 'ROOMS_CHANGED' });
    expect((await remove(id)).status).toBe(200);
    expect((await logs(id))[0]!.receipts).toEqual([{ number: receipt.billingNumberFull, amount: 4000, status: 'VOIDED' }]);
  });

  it('refuses while a receipt issued from another booking of the group covers it', async () => {
    const first = await enter(1);
    const made = await call('post', '/bookings/pre-arrival', { guestName: 'Group', externalBookingId: number, checkInDate: today, checkOutDate: nextDay, ratePlanId: planId, units: [{ unitId: rooms[1]!.id, pax: 2 }] });
    const second = made.body.booking.id as string;
    const issued = await call('post', `/bookings/${first}/receipts`, { preparedByName: 'y' });
    expect([issued.status, issued.body.receipt?.grandTotal, issued.body.error?.message]).toEqual([201, 4000, undefined]);
    expect(await preview(second)).toMatchObject({ others: [{ guestName: 'Group', rooms: [rooms[0]!.code] }] });
    expect((await remove(second)).body.error.code).toBe('RECEIPT_STANDING');
  });

  it('refuses a completed stay, and one with a room already checked out, pointing at Void', async () => {
    const id = await enter();
    await call('post', `/bookings/${id}/resolve`, { toStatus: 'CHECKED_IN' });
    await manager('post', '/bookings/checkout', { unitIds: [rooms[0]!.id], confirmOutstandingBalance: true });
    const partly = await remove(id, { roomsNeedCleaning: true });
    expect(partly.body.error).toMatchObject({ code: 'STAY_COMPLETED', message: `${rooms[0]!.code} already stayed and checked out, so this booking can't be deleted. To correct its bill, void the receipt and issue it again.` });
    await manager('post', '/bookings/checkout', { unitIds: [rooms[1]!.id], confirmOutstandingBalance: true });
    expect((await preview(id)).completed).toContain('This stay is completed');
    expect((await remove(id)).body.error.message).toBe("This stay is completed, so it can't be deleted. To correct its bill, void the receipt and issue it again.");
    expect(await logs(id)).toEqual([]);
  });

  it('a checked-in booking asks about cleaning; a room only moved out of does not block it', async () => {
    const id = await enter();
    await call('post', `/bookings/${id}/resolve`, { toStatus: 'CHECKED_IN' });
    const moved = await call('post', `/bookings/${id}/move-unit`, { fromUnitId: rooms[0]!.id, toUnitId: rooms[2]!.id, confirmSplit: true });
    expect([moved.status, moved.body.error?.message]).toEqual([200, undefined]);
    expect((await remove(id)).status).toBe(422);
    expect((await remove(id, { roomsNeedCleaning: true })).status).toBe(200);
    expect(await statuses()).toEqual(['VACANT_DIRTY', 'VACANT_DIRTY', 'VACANT_DIRTY']);
    expect((await logs(id))[0]!.rooms).toEqual([rooms[1]!.code, rooms[2]!.code]);
  });

  it('stops when a payment was added after the screen was opened', async () => {
    const id = await enter();
    const { seen } = await preview(id);
    await pay(id, 3000);
    const refused = await call('post', `/bookings/${id}/delete`, { reason: 'ROOMS_CHANGED', seen });
    expect([refused.status, refused.body.error.code]).toEqual([409, 'BOOKING_CHANGED']);
    expect((await call('get', `/bookings/${id}`)).status).toBe(200);
    expect(await logs(id)).toEqual([]);
  });

  it('a payment racing a deletion is either in the log or refused, never lost', async () => {
    for (let i = 0; i < 5; i++) {
      number = randomUUID().slice(0, 8);
      const id = await enter(1);
      const { seen } = await preview(id);
      const [paid, removed] = await Promise.all([
        call('post', `/bookings/${id}/payments`, { amount: 700, method: 'CASH', kind: 'BALANCE' }),
        call('post', `/bookings/${id}/delete`, { reason: 'ROOMS_CHANGED', seen }),
      ]);
      expect([[201, 409], [404, 200]]).toContainEqual([paid.status, removed.status]);
      expect(await prisma.payment.count({ where: { bookingId: id } })).toBe(paid.status === 201 ? 1 : 0);
      if (removed.status === 409) expect((await remove(id)).status).toBe(200);
    }
  });

  it('two people deleting the same booking log it once', async () => {
    const id = await enter();
    const { seen } = await preview(id);
    const replies = await Promise.all([1, 2].map(() => call('post', `/bookings/${id}/delete`, { reason: 'ROOMS_CHANGED', seen })));
    expect(replies.filter((r) => r.status === 200)).toHaveLength(1);
    expect(await logs(id)).toHaveLength(1);
  });

  it('leaves everything as it was when any part fails', async () => {
    const id = await enter();
    // The log's own write fails: a note Postgres can't store.
    expect((await remove(id, { note: 'bad \u0000 byte' })).status).toBeGreaterThanOrEqual(400);
    expect(await prisma.booking.findUniqueOrThrow({ where: { id } })).toMatchObject({ deletedAt: null });
    expect(await statuses()).toEqual(['OCCUPIED', 'OCCUPIED', 'READY']);
    expect(await logs(id)).toEqual([]);
  });

  it('a single payment is deleted with a reason, and logged once', async () => {
    const id = await enter();
    const payment = await pay(id, 5000);
    expect((await call('post', `/payments/${payment}/delete`, {})).status).toBe(422);
    expect((await call('post', `/payments/${payment}/delete`, { reason: 'OTHER' })).status).toBe(422);
    const replies = await Promise.all([1, 2].map(() => call('post', `/payments/${payment}/delete`, { reason: 'WRONG_PAYMENT', note: 'Typed twice' })));
    expect(replies.map((r) => r.status).sort()).toEqual([204, 404]);
    const rows = await logs(id);
    expect(rows).toMatchObject([{ kind: 'PAYMENT', paymentId: payment, bookingNumber: number, reason: 'WRONG_PAYMENT', note: 'Typed twice', totalCharged: null, payments: [{ amount: 5000, method: 'CASH', recordedBy: 'Test CASHIER' }] }]);
    expect(await reportRow(number, 'Payment deleted')).toMatchObject({ totalPaid: 5000, cashPaid: 5000, enteredAgain: 'Nothing paid on it since' });
    // Removing the payment first and the booking after hides nothing.
    await remove(id);
    expect((await logs(id))[1]).toMatchObject({ kind: 'BOOKING', payments: [], removedPayments: [{ amount: 5000, method: 'CASH' }] });
  });

  it('a no-show keeps its status and is logged with its deposit', async () => {
    const id = await enter();
    await pay(id, 2000);
    expect((await call('post', `/bookings/${id}/resolve`, { toStatus: 'NO_SHOW', reason: 'Did not answer calls' })).status).toBe(200);
    expect(await prisma.booking.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'NO_SHOW', deletedAt: null });
    expect(await statuses()).toEqual(['READY', 'READY', 'READY']);
    expect(await logs(id)).toMatchObject([{ kind: 'NO_SHOW', reason: null, note: 'Did not answer calls', bookingStatus: 'CONFIRMED', payments: [{ amount: 2000 }] }]);
    expect(await reportRow(number, 'Marked no-show')).toMatchObject({ totalPaid: 2000, hasPayments: true, reason: 'Marked no-show' });
    // Already logged: deleting it as well would only repeat it.
    expect((await remove(id)).body.error.code).toBe('BOOKING_CLOSED');
  });

  it('cancelling, which was not logged, is gone, and a deleted booking leaves the payments to verify', async () => {
    const id = await enter();
    expect((await call('post', `/bookings/${id}/resolve`, { toStatus: 'CANCELLED' })).status).toBe(422);
    const payment = await pay(id, 900, { method: 'GCASH', referenceNo: 'G-2' });
    const pending = async () => (await manager('get', '/payments?status=PENDING')).body.payments.some((p: { id: string }) => p.id === payment);
    expect(await pending()).toBe(true);
    await remove(id);
    expect(await pending()).toBe(false);
    expect((await call('post', `/payments/${payment}/delete`, { reason: 'WRONG_PAYMENT' })).status).toBe(404);
  });
});
