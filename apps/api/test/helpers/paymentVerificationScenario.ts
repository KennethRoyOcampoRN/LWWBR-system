import { expect } from 'vitest';
import type { Call } from './voidedReceiptScenario.js';

// Verification is a manager opening GCash or online banking, seeing the
// money, then marking it here (spec.md §13 decision 74). Run against the
// in-memory database and a real one. The booking must exist with ₱5,000
// of posted charges and nothing else.
export async function checkPaymentVerification(cashier: Call, manager: Call, bookingId: string) {
  const booking = `/bookings/${bookingId}`;
  const draft = async () => (await cashier('post', `${booking}/receipts/preview`, {})).body;
  const queue = async () =>
    (await manager('get', '/payments?status=PENDING')).body.payments.filter((p: { bookingId: string }) => p.bookingId === bookingId);
  const pay = async (method: string, amount = 1000) => {
    const res = await cashier('post', `${booking}/payments`, { amount, method, kind: 'BALANCE', referenceNo: `ref-${method}` });
    expect(res.status).toBe(201);
    return res.body.payment.id as string;
  };

  expect((await cashier('get', '/payments?status=PENDING')).status).toBe(403);

  const methods = ['GCASH', 'BANK', 'CARD', 'OTHER'];
  for (const [done, method] of methods.entries()) {
    const id = await pay(method);
    // Recorded, but it must not pay for anything yet.
    expect(await draft()).toMatchObject({ paymentsTotal: done * 1000, pendingPaymentsTotal: 1000, outstandingBalance: 5000 - done * 1000 });
    expect((await draft()).availableCredit).toHaveLength(done);
    expect(await queue()).toMatchObject([{ id, method, kind: 'BALANCE', amount: 1000, status: 'PENDING', referenceNo: `ref-${method}` }]);
    // Whoever took the payment can't vouch for it.
    expect((await cashier('post', `/payments/${id}/status`, { toStatus: 'VERIFIED' })).status).toBe(403);

    expect((await manager('post', `/payments/${id}/status`, { toStatus: 'VERIFIED' })).status).toBe(200);
    expect(await queue()).toEqual([]);
    expect(await draft()).toMatchObject({ paymentsTotal: (done + 1) * 1000, pendingPaymentsTotal: 0, outstandingBalance: 4000 - done * 1000 });
    expect((await draft()).availableCredit.at(-1)).toMatchObject({ paymentId: id, method, amount: 1000 });
  }

  // Marked by mistake: it goes back in the queue and stops counting.
  const last = (await draft()).availableCredit.at(-1).paymentId;
  await manager('post', `/payments/${last}/status`, { toStatus: 'PENDING' });
  expect(await draft()).toMatchObject({ paymentsTotal: 3000, pendingPaymentsTotal: 1000 });
  expect(await queue()).toHaveLength(1);
  await manager('post', `/payments/${last}/status`, { toStatus: 'VERIFIED' });

  // The money never arrived.
  const missing = await pay('GCASH', 500);
  expect((await manager('post', `/payments/${missing}/status`, { toStatus: 'REJECTED' })).status).toBe(422);
  expect((await manager('post', `/payments/${missing}/status`, { toStatus: 'REJECTED', rejectionReason: 'Not in GCash' })).status).toBe(200);
  expect(await queue()).toEqual([]);
  expect(await draft()).toMatchObject({ paymentsTotal: 4000, pendingPaymentsTotal: 0, outstandingBalance: 1000 });

  // Alongside cash, a receipt draws on each verified payment the same way.
  await pay('CASH');
  const issued = await cashier('post', `${booking}/receipts`, { preparedByName: 'yssa' });
  expect(issued.status).toBe(201);
  expect(issued.body.receipt).toMatchObject({ grandTotal: 5000, totalAmountDue: 0, outstandingBalance: 0 });
  expect(issued.body.receipt.deductions.map((d: { label: string; amount: number }) => [d.label.replace(/\) .*/, ')'), d.amount])).toEqual([
    ['Payment received (GCash)', 1000],
    ['Payment received (Bank transfer)', 1000],
    ['Payment received (Card)', 1000],
    ['Payment received (Other)', 1000],
    ['Payment received (Cash)', 1000],
  ]);

  // Once it is on a receipt it can't be taken back underneath it.
  const receipt = issued.body.receipt;
  for (const toStatus of ['REJECTED', 'PENDING']) {
    const refused = await manager('post', `/payments/${last}/status`, { toStatus, rejectionReason: 'x' });
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toContain(`This payment is on receipt ${receipt.billingNumberFull}. Void that receipt first`);
  }
  expect((await draft()).outstandingBalance).toBe(0);
  await cashier('post', `/receipts/${receipt.id}/void`, { reason: 'WRONG_DISCOUNT' });
  expect((await manager('post', `/payments/${last}/status`, { toStatus: 'REJECTED', rejectionReason: 'x' })).status).toBe(200);
  expect((await draft()).outstandingBalance).toBe(1000);
}
