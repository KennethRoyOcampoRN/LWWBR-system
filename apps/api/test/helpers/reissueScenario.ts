import { expect } from 'vitest';
import type { Call } from './voidedReceiptScenario.js';

// Decision 90: the guest pays the balance after the receipt was issued. Run
// against both the in-memory database and a real one. The booking must exist,
// with ₱26,000 of posted charges and nothing else.
export async function checkReissue(call: Call, bookingId: string) {
  const booking = `/bookings/${bookingId}`;
  const receipts = async () => (await call('get', `${booking}/receipts`)).body.receipts as Record<string, unknown>[];
  const find = async (id: string) => (await receipts()).find((r) => r.id === id)!;
  const pay = async (amount: number, kind = 'BALANCE') =>
    expect((await call('post', `${booking}/payments`, { amount, method: 'CASH', kind, confirmRefundOverCredit: true })).status).toBe(201);
  const by = { preparedByName: 'yssa' };

  await pay(12000, 'DOWNPAYMENT');
  const issued = await call('post', `${booking}/receipts`, { ...by, deductions: [{ type: 'DISCOUNT_SENIOR', label: 'Senior', amount: 1000 }] });
  const old = issued.body.receipt;
  expect(old).toMatchObject({ totalAmountDue: 13000, outstandingBalance: 13000, billingSeq: 1 });
  expect((await find(old.id)).outOfDate).toBeNull();
  const upToDate = await call('post', `/receipts/${old.id}/reissue`, { ...by, confirm: true });
  expect([upToDate.status, upToDate.body.error.code]).toEqual([409, 'RECEIPT_UP_TO_DATE']);

  await pay(13000);
  expect((await find(old.id)).outOfDate).toEqual({ notShown: 13000, refunded: 0 });

  // Asking changes nothing.
  const asked = await call('post', `/receipts/${old.id}/reissue`, by);
  expect(asked.status).toBe(409);
  expect(asked.body.error).toMatchObject({
    code: 'RECEIPT_REISSUE',
    details: { oldNumber: old.billingNumberFull, charges: 26000, discount: 1000, paid: 25000, balance: 0, notes: [] },
  });
  expect(await receipts()).toHaveLength(1);
  expect((await find(old.id)).status).not.toBe('VOIDED');

  const done = await call('post', `/receipts/${old.id}/reissue`, { ...by, confirm: true });
  expect(done.status).toBe(201);
  const next = done.body.receipt;
  // The next number, the discount it was issued with, and everything paid.
  expect(next).toMatchObject({ billingSeq: 2, billingNumberFull: asked.body.error.details.newNumber, grandTotal: 26000, totalAmountDue: 0, outstandingBalance: 0 });
  expect(next.deductions.map((d: { type: string; amount: number }) => [d.type, d.amount])).toEqual([['DISCOUNT_SENIOR', 1000], ['DOWNPAYMENT', 12000], ['DOWNPAYMENT', 13000]]);
  // The old one stays, void, with its own number and what it printed.
  expect(await find(old.id)).toMatchObject({
    status: 'VOIDED', billingNumberFull: old.billingNumberFull, billingSeq: 1, totalAmountDue: 13000, outOfDate: null,
    voidReason: `Reissued as ${next.billingNumberFull} to show what the guest has paid`,
  });
  expect((await find(next.id)).outOfDate).toBeNull();
  const again = await call('post', `/receipts/${old.id}/reissue`, { ...by, confirm: true });
  expect([again.status, again.body.error.code]).toEqual([409, 'ALREADY_VOIDED']);

  // Money given back afterwards makes the replacement wrong in turn.
  await pay(5000, 'REFUND');
  expect((await find(next.id)).outOfDate).toEqual({ notShown: 0, refunded: 5000 });
  const third = await call('post', `/receipts/${next.id}/reissue`, { ...by, confirm: true });
  expect(third.body.receipt).toMatchObject({ billingSeq: 3, totalAmountDue: 5000, outstandingBalance: 5000 });
  expect((await call('post', `${booking}/receipts/preview`, {})).body).toMatchObject({ amountDue: 5000, lines: [], availableCredit: [] });
}
