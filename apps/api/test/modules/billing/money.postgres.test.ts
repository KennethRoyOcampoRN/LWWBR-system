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
      const role = await prisma.role.upsert({ where: { key }, update: {}, create: { key, label: key } });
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
});
