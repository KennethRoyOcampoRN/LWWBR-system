import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBillingDb } from '../../helpers/fakeBillingDb.js';

const db = createFakeBillingDb();
vi.mock('../../../src/lib/prisma.js', () => ({ prisma: db.client }));
const { createApp } = await import('../../../src/app.js');
const { signAccessToken } = await import('../../../src/modules/auth/tokens.js');

beforeEach(() => {
  db.reset();
  db.insert('user', { id: 'user_1', employeeCode: 'L', fullName: 'C', email: null, department: 'FRONT_OFFICE', isActive: true, mustChangePassword: false, roles: [{ role: { key: 'CASHIER' } }] });
  db.insert('booking', { id: 'b1', referenceNo: 'E1', guestName: 'G', status: 'CONFIRMED', arrivalDate: new Date() });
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
    expect(body.issueBlocker).toEqual({ code: 'NO_CHARGES', message: "A receipt can't be issued yet: no charges have been posted." });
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

  it.each([
    ['no charges', [], 'NO_CHARGES'],
    ['a discount and no charges', discount(100), 'NO_CHARGES'],
  ])('refuses to issue with %s, and records no receipt', async (_name, deductions, code) => {
    await pay(2000);
    const res = await call('/receipts', { preparedByName: 'yssa', deductions });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe(code);
    expect(res.body.error.message).toContain('no charges have been posted');
    expect(db.rows('receipt')).toHaveLength(0);
  });
});
