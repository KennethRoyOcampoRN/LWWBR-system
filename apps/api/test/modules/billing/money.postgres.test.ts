import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkDiscountReachesBalance } from '../../helpers/discountScenario.js';
import { checkPaymentVerification } from '../../helpers/paymentVerificationScenario.js';
import { checkGroupReceipt, checkGroupStaysOneBill, checkReissue } from '../../helpers/reissueScenario.js';
import { checkVoidReleasesPayment, type Call } from '../../helpers/voidedReceiptScenario.js';

// Money paths against a real Postgres, because twice now one was broken
// from the day it was built and no mocked test noticed (decisions 62, 66).
// Skipped unless TEST_DATABASE_URL names a throwaway database that has had
// `prisma db push`. Never DATABASE_URL: these tests leave rows behind.
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('Money paths, on Postgres', () => {
  let prisma: Awaited<typeof import('../../../src/lib/prisma.js')>['prisma'];
  let as: (userId: string) => Call;
  let cashierId: string;
  let managerId: string;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    process.env.DIRECT_URL = url;
    ({ prisma } = await import('../../../src/lib/prisma.js'));
    const { createApp } = await import('../../../src/app.js');
    const { signAccessToken } = await import('../../../src/modules/auth/tokens.js');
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
    managerId = await person('RESORT_MANAGER', 'MANAGEMENT');
  });
  afterAll(() => prisma?.$disconnect());

  async function bookingCharged(amount: number) {
    const booking = await prisma.booking.create({
      data: {
        referenceNo: randomUUID().slice(0, 8), guestName: 'Test Guest', source: 'WALK_IN', type: 'OVERNIGHT', status: 'CONFIRMED',
        arrivalDate: new Date(), startAt: new Date(), createdById: cashierId,
      },
    });
    await prisma.folioCharge.create({
      data: { bookingId: booking.id, source: 'MISC', description: 'Room', qty: 1, unitPrice: amount, amount, status: 'POSTED', postedById: cashierId, postedAt: new Date() },
    });
    return booking.id;
  }

  it('voiding a receipt gives its payment back', async () => {
    await checkVoidReleasesPayment(as(cashierId), await bookingCharged(26000));
  });

  it('records one reason and one name when two people void at once, and reports it', async () => {
    const bookingId = await bookingCharged(9000);
    const { body } = await as(cashierId)('post', `/bookings/${bookingId}/receipts`, { preparedByName: 'y' });
    const { id, billingNumberFull } = body.receipt;
    const voids = await Promise.all([
      as(cashierId)('post', `/receipts/${id}/void`, { reason: 'GUEST_CANCELLED', note: 'Called at noon' }),
      as(managerId)('post', `/receipts/${id}/void`, { reason: 'WRONG_CHARGE' }),
    ]);
    expect(voids.map((v) => v.status).sort()).toEqual([200, 409]);
    const cashierWon = voids[0].status === 200;

    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date());
    const report = await as(cashierId)('get', `/reports/receipts-voids?from=${today}&to=${today}`);
    expect(report.body.report.rows.filter((r: { billingNumberFull: string }) => r.billingNumberFull === billingNumberFull)).toMatchObject([
      { amount: 9000, voidedByName: cashierWon ? 'Test CASHIER' : 'Test RESORT_MANAGER', reason: cashierWon ? 'Guest cancelled' : 'Wrong price or charge', note: cashierWon ? 'Called at noon' : '' },
    ]);
  });

  it('reissuing voids the old receipt, takes the next number, and is audited', async () => {
    const bookingId = await bookingCharged(26000);
    await checkReissue(as(cashierId), bookingId);
    const first = await prisma.receipt.findFirstOrThrow({ where: { bookingId, billingSeq: 1 } });
    const voided = await prisma.auditLog.findFirst({ where: { entity: 'Receipt', entityId: first.id, action: 'UPDATE' } });
    expect(voided?.after).toMatchObject({ status: 'VOIDED' });
  });

  it('two people reissuing the same receipt at once make one replacement', async () => {
    const bookingId = await bookingCharged(1000);
    const call = as(cashierId);
    const { body } = await call('post', `/bookings/${bookingId}/receipts`, { preparedByName: 'y' });
    await call('post', `/bookings/${bookingId}/payments`, { amount: 1000, method: 'CASH', kind: 'BALANCE' });
    const replies = await Promise.all([1, 2].map(() => call('post', `/receipts/${body.receipt.id}/reissue`, { preparedByName: 'y', confirm: true })));
    expect(replies.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await prisma.receipt.count({ where: { bookingId } })).toBe(2);
  });

  // Two bookings under one number, each holding a room: ₱1,000 and ₱2,000.
  async function group() {
    const [first, second] = [await bookingCharged(1000), await bookingCharged(2000)];
    const { referenceNo } = await prisma.booking.findUniqueOrThrow({ where: { id: first } });
    await prisma.booking.updateMany({ where: { id: { in: [first, second] } }, data: { referenceNo, status: 'CHECKED_IN' } });
    const unitType = await prisma.unitType.create({ data: { name: randomUUID().slice(0, 8), defaultCapacity: 2 } });
    const hold = async (bookingId: string) => {
      const unit = await prisma.unit.create({ data: { code: randomUUID().slice(0, 6), name: 'Room', type: 'ROOM', status: 'OCCUPIED', capacity: 2, unitTypeId: unitType.id } });
      await prisma.bookingUnit.create({ data: { bookingId, unitId: unit.id } });
      return unit;
    };
    const [firstRoom, secondRoom] = [await hold(first), await hold(second)];
    const checkOut = async (...unitIds: string[]) => (await as(managerId)('post', '/bookings/checkout', { unitIds })).body;
    return { first, second, firstRoom, secondRoom, checkOut };
  }

  it.each(['CHECKED_OUT', 'CANCELLED'] as const)('a group receipt outlives one booking becoming %s', async (status) => {
    const { first, second, secondRoom } = await group();
    await checkGroupReceipt(as(cashierId), first, second, secondRoom.code, status, () => prisma.booking.update({ where: { id: second }, data: { status } }));
  });

  it('a paid-up group stays paid up when one room checks out', async () => {
    const { first, second, secondRoom, checkOut } = await group();
    await checkGroupStaysOneBill(as(cashierId), first, second, async () => {
      expect((await checkOut(secondRoom.id)).finalizedBookingIds).toEqual([second]);
    });
  });

  it('the last room out is warned about what an earlier one left owing', async () => {
    const { firstRoom, second, secondRoom, checkOut } = await group();
    await as(managerId)('post', '/bookings/checkout', { unitIds: [secondRoom.id], confirmOutstandingBalance: true });
    await as(cashierId)('post', `/bookings/${second}/payments`, { amount: 1000, method: 'CASH', kind: 'BALANCE' });
    expect((await checkOut(firstRoom.id)).error).toMatchObject({ code: 'OUTSTANDING_BALANCE', message: expect.stringContaining('₱2000.00') });
  });

  it('a cancelled room and a no-show stay off the bill', async () => {
    for (const status of ['CANCELLED', 'NO_SHOW'] as const) {
      const { first, second } = await group();
      await prisma.booking.update({ where: { id: second }, data: { status } });
      expect((await as(cashierId)('post', `/bookings/${first}/receipts/preview`, {})).body).toMatchObject({ chargesTotal: 1000, amountDue: 1000 });
    }
  });

  it('a non-cash payment pays like cash once a manager verifies it', async () => {
    await checkPaymentVerification(as(cashierId), as(managerId), await bookingCharged(5000));
  });
  it('a discount reduces what the guest owes', async () => {
    await checkDiscountReachesBalance(as(cashierId), await bookingCharged(20000));
  });

  // Decisions 77 to 80. The fake database can't show a broken relation, a
  // missing column or a unique index.
  it('an exclusive booking is charged by its headcount, given rooms, receipted and changed', async () => {
    const { manilaDateKey, addDays } = await import('../../../src/lib/manilaDate.js');
    const call = as(cashierId);
    const today = manilaDateKey(new Date());
    const type = await prisma.unitType.create({ data: { name: `Family ${randomUUID().slice(0, 6)}`, defaultCapacity: 6 } });
    const room = () => prisma.unit.create({ data: { code: randomUUID().slice(0, 6), name: 'Room', type: 'ROOM', status: 'READY', capacity: 6, unitTypeId: type.id } });
    const [a, b] = [await room(), await room()];
    const plan = await prisma.ratePlan.create({
      data: { name: 'Whole resort', kind: 'EXCLUSIVE', exclusiveRate: 80000, includedGuests: 12, createdById: managerId, brackets: { create: [{ fromGuests: 1, toGuests: 10, price: 5000 }, { fromGuests: 11, toGuests: null, price: 9000 }] } },
    });
    const made = await call('post', '/bookings/pre-arrival', {
      guestName: 'Group', externalBookingId: randomUUID().slice(0, 8), checkInDate: today, checkOutDate: addDays(today, 3), units: [], ratePlanId: plan.id, exclusiveGuests: 20,
    });
    expect(made.status).toBe(201);
    const url = `/bookings/${made.body.booking.id}`;
    const lines = async () => (await call('get', `${url}/folio-charges`)).body.folioCharges.map((c: { description: string; qty: number; amount: number }) => [c.description, c.qty, c.amount]).sort();
    const nightly = ['Exclusive use — Whole resort', 3, 240000];
    expect(await lines()).toEqual([nightly, ['Extra guests, 1–10', 3, 15000]]);

    // Rooms change nothing; the guest count does, once confirmed.
    expect((await call('post', `${url}/exclusive/rooms`, { unitIds: [a.id, b.id] })).status).toBe(200);
    expect(await lines()).toEqual([nightly, ['Extra guests, 1–10', 3, 15000]]);
    expect((await call('patch', `${url}/exclusive/guests`, { guests: 30 })).status).toBe(409);
    expect((await call('patch', `${url}/exclusive/guests`, { guests: 30, confirm: true })).status).toBe(200);
    expect(await lines()).toEqual([nightly, ['Extra guests, 11 and above', 3, 27000], ['Extra guests, 1–10', 3, 15000]]);
    expect((await call('post', `${url}/resolve`, { toStatus: 'CHECKED_IN' })).status).toBe(200);

    expect((await as(managerId)('post', '/bookings/checkout', { unitIds: [b.id] })).status).toBe(200);
    const receipt = await call('post', `${url}/receipts`, { preparedByName: 'T', deductions: [] });
    expect(receipt.body.receipt ?? receipt.body).toMatchObject({ grandTotal: 282000 });
    expect(receipt.body.receipt?.lines ?? receipt.body.lines).toMatchObject([{ qty: 3, unitPrice: 80000 }, { description: 'Extra guests, 1–10', qty: 3, unitPrice: 5000 }, { description: 'Extra guests, 11 and above', qty: 3, unitPrice: 9000 }]);
    // Receipted nights stay as they are.
    expect((await call('patch', `${url}/exclusive/guests`, { guests: 12 })).status).toBe(200);
    expect(await lines()).toEqual([nightly, ['Extra guests, 11 and above', 3, 27000], ['Extra guests, 1–10', 3, 15000]]);
  });

  // Decision 94, the client's own way to correct a booking when a room
  // doesn't arrive. It was cancelled then, and is deleted since decision 96.
  describe('deleting and entering the same number again', () => {
    async function setup() {
      const { manilaDateKey, addDays } = await import('../../../src/lib/manilaDate.js');
      const today = manilaDateKey(new Date());
      const call = as(cashierId);
      const type = await prisma.unitType.create({ data: { name: `Std ${randomUUID().slice(0, 6)}`, defaultCapacity: 2 } });
      const rooms: string[] = [];
      for (let i = 0; i < 3; i++) rooms.push((await prisma.unit.create({ data: { code: randomUUID().slice(0, 6), name: 'Room', type: 'ROOM', status: 'READY', capacity: 2, unitTypeId: type.id } })).id);
      const perRoom = await prisma.ratePlan.create({ data: { name: 'Nightly', createdById: managerId, rates: { create: [{ unitTypeId: type.id, rate: 2000 }] } } });
      const exclusive = await prisma.ratePlan.create({ data: { name: 'Whole resort', kind: 'EXCLUSIVE', exclusiveRate: 80000, includedGuests: 12, createdById: managerId } });
      const number = randomUUID().slice(0, 8);
      const enter = (unitIds: string[], isExclusive = false) =>
        call('post', '/bookings/pre-arrival', {
          guestName: 'Group', externalBookingId: number, checkInDate: today, checkOutDate: addDays(today, 2), units: isExclusive ? unitIds.map((unitId) => ({ unitId })) : unitIds.map((unitId) => ({ unitId, pax: 2 })),
          ...(isExclusive ? { ratePlanId: exclusive.id, exclusiveGuests: 10 } : { ratePlanId: perRoom.id }),
        });
      const made = async (reply: ReturnType<Call>) => {
        const { status, body } = await reply;
        expect([status, body.error?.message, body.roomChargeNotices]).toEqual([201, undefined, []]);
        return body.booking.id as string;
      };
      const close = async (id: string, how: string) => {
        const { deletion } = (await call('get', `/bookings/${id}/deletion`)).body;
        const closed = how === 'DELETED' ? await call('post', `/bookings/${id}/delete`, { reason: 'ROOMS_CHANGED', seen: deletion.seen }) : await call('post', `/bookings/${id}/resolve`, { toStatus: how });
        expect([closed.status, closed.body.error?.message]).toEqual([200, undefined]);
      };
      const bill = async (id: string) => (await call('post', `/bookings/${id}/receipts/preview`, {})).body;
      const statuses = async () => (await prisma.unit.findMany({ where: { id: { in: rooms } } })).map((u) => u.status);
      return { call, rooms, exclusive, enter, made, close, bill, statuses };
    }

    it.each(['DELETED', 'NO_SHOW'])('three rooms entered, then %s, then the two that arrived', async (closedAs) => {
      const { call, rooms, enter, made, close, bill, statuses } = await setup();
      const old = await made(enter(rooms));
      expect(await bill(old)).toMatchObject({ chargesTotal: 12000 });
      await call('post', `/bookings/${old}/payments`, { amount: 5000, method: 'CASH', kind: 'DOWNPAYMENT' });
      const oldReceipt = (await call('post', `/bookings/${old}/receipts`, { preparedByName: 'y', applyAvailableCredit: true })).body.receipt;
      expect(oldReceipt).toMatchObject({ grandTotal: 12000, totalAmountDue: 7000, billingSeq: 1 });

      // Every room is Ready again, charged or not, and nothing holds it.
      if (closedAs === 'DELETED') await call('post', `/receipts/${oldReceipt.id}/void`, { reason: 'ROOMS_CHANGED' });
      await close(old, closedAs);
      expect(await statuses()).toEqual(['READY', 'READY', 'READY']);
      expect(await prisma.bookingUnit.count({ where: { bookingId: old, releasedAt: null } })).toBe(0);

      // The same number and the same rooms, starting clean.
      const next = await made(enter(rooms.slice(0, 2)));
      expect(await bill(next)).toMatchObject({ chargesTotal: 8000, paymentsTotal: 0, discountsTotal: 0, amountDue: 8000, availableCredit: [] });
      // What a no-show forfeited stays where it was, on its own.
      if (closedAs === 'NO_SHOW') expect(await bill(old)).toMatchObject({ chargesTotal: 12000, paymentsTotal: 5000, amountDue: 7000, lines: [] });
      expect((await call('get', `/bookings/${next}/payments`)).body.payments).toEqual([]);

      await close(next, 'CHECKED_IN');
      const early = await as(managerId)('post', '/bookings/checkout', { unitIds: rooms.slice(0, 2) });
      expect(early.body.error).toMatchObject({ code: 'OUTSTANDING_BALANCE', message: expect.stringContaining('₱8000.00') });
      await call('post', `/bookings/${next}/payments`, { amount: 8000, method: 'CASH', kind: 'FULL' });
      const { receipt } = (await call('post', `/bookings/${next}/receipts`, { preparedByName: 'y', applyAvailableCredit: true })).body;
      expect(receipt).toMatchObject({ grandTotal: 8000, totalAmountDue: 0, outstandingBalance: 0, billingSeq: 2 });
      expect(receipt.lines).toHaveLength(2);
      expect((await as(managerId)('post', '/bookings/checkout', { unitIds: rooms.slice(0, 2) })).status).toBe(200);
    });

    it('works again after a second mistake', async () => {
      const { rooms, enter, made, close, bill } = await setup();
      await close(await made(enter(rooms)), 'DELETED');
      await close(await made(enter(rooms.slice(0, 2))), 'DELETED');
      expect(await bill(await made(enter(rooms.slice(0, 1))))).toMatchObject({ chargesTotal: 4000, amountDue: 4000 });
    });

    // The rule about sharing a number only ever refuses when one side is
    // exclusive, so these are where an old booking could block.
    it.each(['DELETED', 'NO_SHOW'])('is not refused when the %s booking or the new one is exclusive', async (closedAs) => {
      const { call, rooms, exclusive, enter, made, close, bill } = await setup();
      await close(await made(enter(rooms.slice(0, 1), true)), closedAs);
      const perRoom = await made(enter(rooms.slice(0, 2)));
      expect(await bill(perRoom)).toMatchObject({ chargesTotal: 8000 });
      await close(perRoom, closedAs);
      const again = await made(enter([], true));
      expect(await bill(again)).toMatchObject({ chargesTotal: 160000 });
      await close(again, closedAs);
      // Switching a live booking's plan asks the same question.
      const last = await made(enter(rooms.slice(0, 1)));
      expect((await call('delete', `/bookings/${last}/room-charges`)).status).toBe(200);
      const switched = await call('patch', `/bookings/${last}/rate-plan`, { ratePlanId: exclusive.id, exclusiveGuests: 10, confirm: true });
      expect([switched.status, switched.body.error?.message]).toEqual([200, undefined]);
    });

    it('is refused, with a way forward, when an exclusive stay under the number has checked out', async () => {
      const { rooms, enter, made, close } = await setup();
      const stay = await made(enter(rooms.slice(0, 1), true));
      await close(stay, 'CHECKED_IN');
      expect((await as(managerId)('post', '/bookings/checkout', { unitIds: [rooms[0]], confirmOutstandingBalance: true })).status).toBe(200);
      const refused = await enter(rooms.slice(1, 2));
      expect([refused.status, refused.body.error.code]).toEqual([409, 'EXCLUSIVE_BOOKING_EXISTS']);
      expect(refused.body.error.message).toContain('needs its own number');
    });
  });
});
