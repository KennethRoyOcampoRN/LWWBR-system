import { expect } from 'vitest';
import type { Call } from './voidedReceiptScenario.js';

// The resort checks GCash and bank transfers in the provider's own app
// before entering them, so every method counts at once (spec.md §13
// decision 99). Run against the in-memory database and a real one. The
// booking must exist with ₱5,000 of posted charges and nothing else.
export async function checkEveryMethodCounts(cashier: Call, bookingId: string) {
  const booking = `/bookings/${bookingId}`;
  const draft = async () => (await cashier('post', `${booking}/receipts/preview`, {})).body;
  const pay = async (method: string, amount = 1000) => {
    const res = await cashier('post', `${booking}/payments`, { amount, method, kind: 'BALANCE', referenceNo: `ref-${method}` });
    expect(res.status).toBe(201);
    return res.body.payment.id as string;
  };
  const remove = (id: string) => cashier('post', `/payments/${id}/delete`, { reason: 'WRONG_PAYMENT' });

  const methods = ['GCASH', 'BANK', 'CARD', 'OTHER'];
  for (const [done, method] of methods.entries()) {
    const id = await pay(method);
    expect(await draft()).toMatchObject({ paymentsTotal: (done + 1) * 1000, outstandingBalance: 4000 - done * 1000 });
    expect((await draft()).availableCredit.at(-1)).toMatchObject({ paymentId: id, method, amount: 1000 });
  }
  // The method and reference are what the resort matches against GCash or the bank.
  const listed = (await cashier('get', `${booking}/payments`)).body.payments;
  expect(listed.map((p: { method: string; referenceNo: string }) => [p.method, p.referenceNo])).toEqual(methods.map((m) => [m, `ref-${m}`]));

  // Entered by mistake: deleting it takes it back.
  const last = (await draft()).availableCredit.at(-1).paymentId;
  const mistake = await pay('GCASH', 500);
  expect(await draft()).toMatchObject({ paymentsTotal: 4500, outstandingBalance: 500 });
  expect((await remove(mistake)).status).toBe(204);
  expect(await draft()).toMatchObject({ paymentsTotal: 4000, outstandingBalance: 1000 });

  // Alongside cash, a receipt draws on each payment the same way.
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
  const refused = await remove(last);
  expect(refused.status).toBe(409);
  expect(refused.body.error.message).toBe(`This payment is on receipt ${receipt.billingNumberFull}. Void that receipt first, then delete the payment.`);
  expect((await draft()).outstandingBalance).toBe(0);
  await cashier('post', `/receipts/${receipt.id}/void`, { reason: 'WRONG_DISCOUNT' });
  expect((await remove(last)).status).toBe(204);
  expect((await draft()).outstandingBalance).toBe(1000);
}
