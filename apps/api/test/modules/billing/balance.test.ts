import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { checkDiscountReachesBalance } from '../../helpers/discountScenario.js';
import { createFakeBillingDb } from '../../helpers/fakeBillingDb.js';
import { checkPaymentVerification } from '../../helpers/paymentVerificationScenario.js';
import { checkGroupReceipt, checkReissue } from '../../helpers/reissueScenario.js';
import { checkVoidReleasesPayment } from '../../helpers/voidedReceiptScenario.js';

const db = createFakeBillingDb();
vi.mock('../../../src/lib/prisma.js', () => ({ prisma: db.client }));
const { createApp } = await import('../../../src/app.js');
const { signAccessToken } = await import('../../../src/modules/auth/tokens.js');

beforeEach(() => {
  db.reset();
  db.insert('user', { id: 'user_1', employeeCode: 'L', fullName: 'C', email: null, department: 'FRONT_OFFICE', isActive: true, mustChangePassword: false, roles: [{ role: { key: 'CASHIER' } }] });
  db.insert('booking', { id: 'b1', referenceNo: 'E1', guestName: 'G', guestAddress: null, guestPhone: null, guestEmail: null, status: 'CONFIRMED', arrivalDate: new Date() });
});
const call = (path: string, body: object) => request(createApp()).post(`/api/v1/bookings/b1${path}`).set('Cookie', [`lwwbr_access=${signAccessToken('user_1')}`]).send(body);

const pay = (amount: number, method = 'CASH') => call('/payments', { amount, method, kind: 'DOWNPAYMENT' });
const charge = (id: string, unitPrice: number) =>
  db.insert('folioCharge', { id, bookingId: 'b1', source: 'MISC', description: 'Room', qty: 1, unitPrice, status: 'POSTED', createdAt: new Date() });
const discount = (amount: number) => [{ type: 'DISCOUNT_PROMO', label: 'Promo', amount }];

describe('Account balance (decision 59)', () => {
  it('goes negative for a deposit taken before any charge, and draws nothing from it', async () => {
    expect((await pay(2000)).status).toBe(201);

    const { status, body } = await call('/receipts/preview', {});
    expect(status).toBe(200);
    expect(body).toMatchObject({ chargesTotal: 0, paymentsTotal: 2000, outstandingBalance: -2000, amountDue: -2000, deductions: [] });
    expect(body.issueBlocker).toEqual({ code: 'NO_CHARGES', message: "Nothing is charged yet, so there is nothing to put on a receipt." });
  });

  it('uses the deposit up as charges are posted', async () => {
    await pay(2000);
    charge('c1', 1500);
    expect((await call('/receipts/preview', {})).body).toMatchObject({ outstandingBalance: -500, totalAmountDue: 0, issueBlocker: null });
    charge('c2', 1500);
    expect((await call('/receipts/preview', {})).body).toMatchObject({ outstandingBalance: 1000, totalAmountDue: 1000, issueBlocker: null });
  });

  it('reports a non-cash payment as pending until it is verified', async () => {
    await pay(2000, 'GCASH');
    expect((await call('/receipts/preview', {})).body).toMatchObject({ paymentsTotal: 0, pendingPaymentsTotal: 2000, outstandingBalance: 0 });

    db.rows('payment')[0]!.status = 'VERIFIED';
    expect((await call('/receipts/preview', {})).body).toMatchObject({ paymentsTotal: 2000, pendingPaymentsTotal: 0, outstandingBalance: -2000 });
  });

  it('still answers when a discount is typed before any charge, without counting it as money owed to the guest', async () => {
    await pay(2000);
    const { status, body } = await call('/receipts/preview', { deductions: discount(100) });
    expect(status).toBe(200);
    expect(body).toMatchObject({ outstandingBalance: -2000, amountDue: -2000, discountsTotal: 0, unappliedDiscounts: 100 });
    expect(body.issueBlocker.code).toBe('NO_CHARGES');
  });

  it('still answers when a discount is bigger than the charges', async () => {
    charge('c1', 1000);
    const { status, body } = await call('/receipts/preview', { deductions: discount(1500) });
    expect(status).toBe(200);
    expect(body).toMatchObject({ outstandingBalance: 1000, amountDue: 1000, unappliedDiscounts: 1500 });
    expect(body.issueBlocker.message).toContain('₱500.00 more than the ₱1,000.00 of charges');
  });

  // Failed on a real database from decision 26 until decision 61.
  it('issues a receipt that carries a payment and a discount', async () => {
    await pay(500);
    charge('c1', 1500);
    const res = await call('/receipts', { preparedByName: 'yssa', deductions: discount(200) });
    expect(res.status).toBe(201);
    expect(res.body.receipt).toMatchObject({ grandTotal: 1500, totalAmountDue: 800 });
    expect(db.rows('receiptDeduction').map((d) => [d.type, Number(d.amount)])).toEqual([['DISCOUNT_PROMO', 200], ['DOWNPAYMENT', 500]]);
  });

  it.each([
    ['no charges', [], 'NO_CHARGES'],
    ['a discount and no charges', discount(100), 'NO_CHARGES'],
  ])('refuses to issue with %s, and records no receipt', async (_name, deductions, code) => {
    await pay(2000);
    const res = await call('/receipts', { preparedByName: 'yssa', deductions });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe(code);
    expect(res.body.error.message).toContain('Nothing is charged yet');
    expect(db.rows('receipt')).toHaveLength(0);
  });
});

describe('Refunds (decision 60)', () => {
  const refund = (amount: number, method = 'CASH', confirmRefundOverCredit = false) =>
    call('/payments', { amount, method, kind: 'REFUND', confirmRefundOverCredit });
  const preview = async (body: object = {}) => (await call('/receipts/preview', body)).body;

  it('takes a refund off the credit instead of adding to it', async () => {
    await pay(2500);
    expect((await refund(1000)).status).toBe(201);
    expect(await preview()).toMatchObject({ paymentsTotal: 2500, refundsTotal: 1000, outstandingBalance: -1500, amountDue: -1500 });
    expect((await refund(1500)).status).toBe(201);
    expect(await preview()).toMatchObject({ outstandingBalance: 0, availableCredit: [] });
  });

  it('never pays a receipt with a refund, or with money already refunded', async () => {
    await pay(2000);
    await pay(1000);
    await refund(1500);
    charge('c1', 5000);
    const body = await preview();
    expect(body.availableCredit.map((c: { amount: number }) => c.amount)).toEqual([1500]);
    expect(body).toMatchObject({ outstandingBalance: 3500, totalAmountDue: 3500 });
  });

  // Decision 61: the opposite of a payment, on purpose.
  it('counts a non-cash refund as soon as it is recorded, and verifying it changes nothing but the label', async () => {
    await pay(2500);
    await refund(1000, 'BANK');
    expect(await preview()).toMatchObject({ refundsTotal: 0, pendingRefundsTotal: 1000, pendingPaymentsTotal: 0, outstandingBalance: -1500 });

    db.rows('payment')[1]!.status = 'VERIFIED';
    expect(await preview()).toMatchObject({ refundsTotal: 1000, pendingRefundsTotal: 0, outstandingBalance: -1500 });
  });

  it('never lets an issued receipt use money in a refund still awaiting verification', async () => {
    await pay(2500);
    await refund(1000, 'BANK');
    charge('c1', 2500);
    expect(await preview()).toMatchObject({ totalAmountDue: 1000, outstandingBalance: 1000, availableCredit: [{ amount: 1500 }] });

    expect((await call('/receipts', { preparedByName: 'yssa' })).status).toBe(201);
    expect(db.rows('folioSettlement').map((s) => Number(s.amount))).toEqual([1500]);
  });

  it('counts an unverified refund once, not twice, when warning about another', async () => {
    await pay(2000);
    await refund(1500, 'GCASH');
    const again = await refund(800);
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe(
      'The guest has ₱500.00 in credit (after ₱1,500.00 of refunds awaiting verification). Refunding ₱800.00 would leave them owing ₱300.00.',
    );
  });

  it('asks before refunding more than the credit, with the numbers, and records it only once confirmed', async () => {
    await pay(2000);
    charge('c1', 1500);
    const res = await refund(800);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'REFUND_EXCEEDS_CREDIT',
      message: 'The guest has ₱500.00 in credit. Refunding ₱800.00 would leave them owing ₱300.00.',
    });
    expect(db.rows('payment')).toHaveLength(1);

    expect((await refund(800, 'CASH', true)).status).toBe(201);
    expect(await preview()).toMatchObject({ outstandingBalance: 300 });
  });

  it('gives the credit back when a refund is rejected, for the balance and for receipts', async () => {
    await pay(2000);
    await refund(500, 'GCASH');
    db.rows('payment')[1]!.status = 'REJECTED';
    expect(await preview()).toMatchObject({ refundsTotal: 0, pendingRefundsTotal: 0, outstandingBalance: -2000, availableCredit: [{ amount: 2000 }] });
  });
});

describe('The stay and guest details on a receipt (decision 63)', () => {
  const room = (id: string, from: string, to: string | null, more: object = {}) =>
    db.insert('bookingUnit', {
      id, bookingId: 'b1', unitId: id, releasedAt: null,
      occupiedFrom: new Date(`${from}T00:00:00+08:00`), occupiedTo: to && new Date(`${to}T00:00:00+08:00`), ...more,
    });
  const stay = async () => (await call('/receipts/preview', {})).body.stay;
  const issue = async (body: object = {}) => (await call('/receipts', { preparedByName: 'yssa', ...body })).body.receipt;

  const issueAgainTyped = async () => {
    charge('c2', 500);
    await issue({ nightsOfStay: 5 });
  };

  it('covers every room, first check-in to last check-out, on Manila dates', async () => {
    room('r1', '2026-12-30', '2027-01-02');
    room('r2', '2026-12-29', '2026-12-31');
    expect(await stay()).toEqual({ checkInDate: '2026-12-29', checkOutDate: '2027-01-02', nightsOfStay: 4, nightsNotHeld: [] });
  });

  // The nights describe the stay; the lines bill the rooms (decision 67).
  it.each([
    ['two rooms, same dates', [['2026-12-29', '2027-01-01'], ['2026-12-29', '2027-01-01']], 3, []],
    ['overlapping rooms', [['2026-12-29', '2026-12-31'], ['2026-12-30', '2027-01-02']], 4, []],
    ['a room that joins late', [['2026-12-29', '2027-01-02'], ['2026-12-31', '2027-01-02']], 4, []],
    ['back to back', [['2026-12-29', '2026-12-31'], ['2026-12-31', '2027-01-02']], 4, []],
    ['a gap', [['2026-12-28', '2026-12-29'], ['2026-12-31', '2027-01-02']], 3, ['2026-12-29', '2026-12-30']],
  ])('counts nights when a room was held: %s', async (_name, rooms, nightsOfStay, nightsNotHeld) => {
    rooms.forEach(([from, to], i) => room(`r${i}`, from!, to!));
    expect(await stay()).toMatchObject({ nightsOfStay, nightsNotHeld });
    charge('c1', 1500);
    await issue();
    expect(db.rows('receipt')[0]).toMatchObject({ nightsOfStay, nightsNotHeld });
    await issueAgainTyped();
    expect(db.rows('receipt')[1]).toMatchObject({ nightsOfStay: 5, nightsNotHeld: [] });
  });

  it('is zero nights for a day tour, and has no check-out while a room has none', async () => {
    room('r1', '2026-12-30', '2026-12-30');
    expect(await stay()).toEqual({ checkInDate: '2026-12-30', checkOutDate: '2026-12-30', nightsOfStay: 0, nightsNotHeld: [] });
    room('r2', '2026-12-30', null);
    expect(await stay()).toEqual({ checkInDate: '2026-12-30', checkOutDate: null, nightsOfStay: null, nightsNotHeld: [] });
  });

  it('keeps charged nights after an early departure, and ignores a room given up before arrival', async () => {
    room('r1', '2026-12-28', '2026-12-29', { releasedAt: new Date() });
    for (const date of ['2026-12-28', '2026-12-29', '2026-12-30']) db.insert('roomNight', { id: date, bookingUnitId: 'r1', date, folioChargeId: 'c1' });
    room('r2', '2026-12-27', '2026-12-20', { releasedAt: new Date() });
    expect(await stay()).toEqual({ checkInDate: '2026-12-28', checkOutDate: '2026-12-31', nightsOfStay: 3, nightsNotHeld: [] });
  });

  it('is saved on the receipt without being typed, and does not move afterwards', async () => {
    room('r1', '2026-12-30', '2027-01-01');
    charge('c1', 1500);
    const receipt = await issue({ guestContact: { address: 'Lian, Batangas' } });
    db.rows('bookingUnit')[0]!.occupiedTo = new Date('2027-01-05T00:00:00+08:00');

    expect(db.rows('receipt')[0]).toMatchObject({
      guestAddress: 'Lian, Batangas',
      checkInDate: new Date('2026-12-30T00:00:00+08:00'),
      checkOutDate: new Date('2027-01-01T00:00:00+08:00'),
      nightsOfStay: 2,
    });
    expect(receipt.guest.address).toBe('Lian, Batangas');
  });

  it("takes the cashier's own values, and leaves blank what they cleared", async () => {
    room('r1', '2026-12-30', '2027-01-01');
    charge('c1', 1500);
    await issue({ checkInDate: '2026-12-31T00:00:00.000Z', checkOutDate: null, nightsOfStay: null });
    expect(db.rows('receipt')[0]).toMatchObject({ checkInDate: new Date('2026-12-31T00:00:00Z'), checkOutDate: null, nightsOfStay: null });
  });

  it("uses the booking's address when none is typed", async () => {
    db.rows('booking')[0]!.guestAddress = 'Nasugbu';
    charge('c1', 1500);
    expect((await issue()).guest.address).toBe('Nasugbu');
  });

  it("saves the resort's standard times on the receipt, where a later change can't reach them", async () => {
    const identity = { name: 'R', address: 'A', cellNo: null, contactNo: null, website: null, facebookUrl: null, logoFileId: null };
    const setting = db.insert('setting', { key: 'resort.identity', value: { ...identity, checkInTime: '14:00', checkOutTime: '12:00' } }) as { value?: object };
    room('r1', '2026-12-30', '2027-01-01');
    charge('c1', 1500);
    const before = await stay();
    const receipt = await issue();
    expect(receipt.resort).toMatchObject({ checkInTime: '14:00', checkOutTime: '12:00' });

    setting.value = { ...identity, checkInTime: '23:00', checkOutTime: '01:00' };
    expect(db.rows('receipt')[0]).toMatchObject({ resortCheckInTime: '14:00', resortCheckOutTime: '12:00' });
    // The times never reach the stay: same dates, same nights.
    expect(await stay()).toEqual(before);
    expect(db.rows('receipt')[0]!.checkInDate).toEqual(new Date('2026-12-30T00:00:00+08:00'));
  });

  it('issues without times when the setting was saved before they existed', async () => {
    db.insert('setting', { key: 'resort.identity', value: { name: 'R', address: 'A' } });
    charge('c1', 1500);
    expect((await issue()).resort).toMatchObject({ checkInTime: null, checkOutTime: null });
  });
});

describe('Voiding a receipt (decision 66)', () => {
  it('gives the payment back: to the next receipt, and to be deleted', async () => {
    charge('c1', 26000);
    await checkVoidReleasesPayment(
      (method, path, body) => request(createApp())[method](`/api/v1${path}`).set('Cookie', [`lwwbr_access=${signAccessToken('user_1')}`]).send(body),
      'b1',
    );
  });
});

describe('Reissuing a receipt (decision 90)', () => {
  const call: Parameters<typeof checkReissue>[0] = (method, path, body) =>
    request(createApp())[method](`/api/v1${path}`).set('Cookie', [`lwwbr_access=${signAccessToken('user_1')}`]).send(body);
  const outOfDate = async () => (await call('get', '/bookings/b1/receipts')).body.receipts.map((r: { outOfDate: unknown }) => r.outOfDate);
  const cash = (amount: number) => call('post', '/bookings/b1/payments', { amount, method: 'CASH', kind: 'BALANCE' });

  it('voids the old one, takes the next number and keeps its discount', async () => {
    charge('c1', 26000);
    await checkReissue(call, 'b1');
  });

  it('says nothing when the money is for a charge the next receipt will carry', async () => {
    charge('c1', 26000);
    await call('post', '/bookings/b1/receipts', { preparedByName: 'y' });
    charge('c2', 2000);
    await cash(2000);
    expect(await outOfDate()).toEqual([null]);
    await cash(26000);
    expect(await outOfDate()).toEqual([{ notShown: 26000, refunded: 0 }]);
    const { body } = await call('post', `/receipts/${db.rows('receipt')[0]!.id}/reissue`, { preparedByName: 'y' });
    expect(body.error.details).toMatchObject({ charges: 28000, paid: 28000, balance: 0 });
    expect(body.error.details.notes[0]).toContain('not on a receipt yet');
  });

  it.each(['CHECKED_OUT', 'CANCELLED'] as const)('brings along a room since %s, and never calls its payment refunded', async (status) => {
    db.insert('booking', { ...db.rows('booking')[0], id: 'b2', status: 'CHECKED_IN' });
    db.insert('unit', { id: 'u2', code: 'R2', name: 'R2', type: 'ROOM', status: 'OCCUPIED' });
    db.insert('bookingUnit', { id: 'bu2', bookingId: 'b2', unitId: 'u2', releasedAt: null, occupiedTo: null, pax: null });
    charge('c1', 1000);
    db.insert('folioCharge', { ...db.rows('folioCharge')[0], id: 'c2', bookingId: 'b2', source: 'ROOM', sourceId: 'bu2', description: 'R2', unitPrice: 2000, amount: 2000 });
    await checkGroupReceipt(call, 'b1', 'b2', 'R2', status, async () => {
      db.rows('booking').find((b) => b.id === 'b2')!.status = status;
    });
  });

  it('refuses, changing nothing, when a charge would be missing from the new one', async () => {
    charge('c1', 1000);
    charge('c2', 1000);
    await call('post', '/bookings/b1/receipts', { preparedByName: 'y' });
    await cash(2000);
    db.rows('folioCharge').find((c) => c.id === 'c2')!.deletedAt = new Date();
    const { status, body } = await call('post', `/receipts/${db.rows('receipt')[0]!.id}/reissue`, { preparedByName: 'y', confirm: true });
    expect([status, body.error.code]).toEqual([409, 'REISSUE_WOULD_DROP_CHARGES']);
    expect(db.rows('receipt').map((r) => r.status === 'VOIDED')).toEqual([false]);
  });

  it('keeps the old receipt when the new one cannot be written', async () => {
    charge('c1', 1000);
    await call('post', '/bookings/b1/receipts', { preparedByName: 'y' });
    await cash(1000);
    const create = db.client.receiptBooking.create;
    db.client.receiptBooking.create = async () => { throw new Error('disk'); };
    const { status } = await call('post', `/receipts/${db.rows('receipt')[0]!.id}/reissue`, { preparedByName: 'y', confirm: true });
    db.client.receiptBooking.create = create;
    expect(status).toBe(500);
    expect(db.rows('receipt')).toHaveLength(1);
    expect(db.rows('receipt')[0]!.status).not.toBe('VOIDED');
  });
});

describe("The guest's contact details (decision 70)", () => {
  const save = (body: object, user = 'user_1') =>
    request(createApp()).patch('/api/v1/bookings/b1/guest-contact').set('Cookie', [`lwwbr_access=${signAccessToken(user)}`]).send(body);
  const known = async () => (await call('/receipts/preview', {})).body.guest;
  const issue = async (body: object = {}) => (await call('/receipts', { preparedByName: 'yssa', ...body })).body.receipt;

  it('saves only what was typed, and shows it on the next visit', async () => {
    expect((await save({ contactNo: ' 0917 ' })).body.guestContact).toEqual({ address: null, contactNo: '0917', email: null });
    await save({ email: 'a@example.com' });
    expect(db.rows('booking')[0]).toMatchObject({ guestPhone: '0917', guestEmail: 'a@example.com' });
    expect(await known()).toMatchObject({ address: null, contactNo: '0917', email: 'a@example.com' });
  });

  it('never changes a receipt already issued', async () => {
    await save({ contactNo: '0917' });
    charge('c1', 1500);
    await issue();
    await save({ contactNo: '0999' });
    expect(db.rows('receipt')[0]!.guestContactNo).toBe('0917');
    expect((await known()).contactNo).toBe('0999');
  });

  it('falls back to an earlier receipt only for what the booking never had', async () => {
    charge('c1', 1500);
    await issue({ guestContact: { address: 'Lian', contactNo: '0917' } });
    expect(await known()).toMatchObject({ address: 'Lian', contactNo: '0917' });

    await save({ contactNo: '0999' });
    expect(await known()).toMatchObject({ address: 'Lian', contactNo: '0999' });

    // Cleared on purpose: the old receipt must not bring it back.
    await save({ contactNo: '' });
    expect(await known()).toMatchObject({ address: 'Lian', contactNo: null });
    charge('c2', 500);
    await issue();
    expect(db.rows('receipt')[1]).toMatchObject({ guestAddress: 'Lian', guestContactNo: null });
  });

  it('prints a field the cashier blanked as blank, even before it is saved', async () => {
    await save({ contactNo: '0917' });
    charge('c1', 1500);
    await issue({ guestContact: { address: '', contactNo: '', email: '' } });
    expect(db.rows('receipt')[0]).toMatchObject({ guestAddress: null, guestContactNo: null, guestEmail: null });
  });

  it('refuses unknown fields, long values, a missing booking, and someone who cannot bill', async () => {
    expect((await save({ guestPhone: '0917' })).status).toBe(422);
    expect((await save({ contactNo: '9'.repeat(51) })).status).toBe(422);
    db.insert('user', { id: 'user_2', employeeCode: 'H', fullName: 'H', email: null, department: 'HOUSEKEEPING', isActive: true, mustChangePassword: false, roles: [{ role: { key: 'HOUSEKEEPING_STAFF' } }] });
    expect((await save({ contactNo: '0917' }, 'user_2')).status).toBe(403);
    db.rows('booking')[0]!.deletedAt = new Date();
    expect((await save({ contactNo: '0917' })).status).toBe(404);
  });
});

describe('Verifying a non-cash payment (decision 74)', () => {
  it('counts for nothing until a manager verifies it, then pays like cash', async () => {
    db.insert('user', { id: 'user_2', employeeCode: 'M', fullName: 'M', email: null, department: 'MANAGEMENT', isActive: true, mustChangePassword: false, roles: [{ role: { key: 'RESORT_MANAGER' } }] });
    charge('c1', 5000);
    const as = (userId: string) => (method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object) =>
      request(createApp())[method](`/api/v1${path}`).set('Cookie', [`lwwbr_access=${signAccessToken(userId)}`]).send(body);
    await checkPaymentVerification(as('user_1'), as('user_2'), 'b1');
  });
});

describe('Discounts (decision 76)', () => {
  it('reduce what the guest owes while typed, once issued, and after paying; and come back on a void', async () => {
    charge('c1', 20000);
    await checkDiscountReachesBalance(
      (method, path, body) => request(createApp())[method](`/api/v1${path}`).set('Cookie', [`lwwbr_access=${signAccessToken('user_1')}`]).send(body),
      'b1',
    );
  });
});
