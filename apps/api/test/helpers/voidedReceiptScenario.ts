import { expect } from 'vitest';

interface Reply {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- response bodies differ per route
  body: any;
}
export type Call = (method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object) => Promise<Reply>;

// The client's own case (decision 66), run against both the in-memory
// database and a real one. The booking must exist, with ₱26,000 of posted
// charges and nothing else.
export async function checkVoidReleasesPayment(call: Call, bookingId: string) {
  const booking = `/bookings/${bookingId}`;
  const draft = async () => {
    const { status, body } = await call('post', `${booking}/receipts/preview`, {});
    expect(status).toBe(200);
    // Two paths to one figure: the summary reads payments, the draft reads
    // what no standing receipt has used. With no receipt standing they
    // must agree, or the screen and the printed receipt disagree.
    expect(body.totalDeductions).toBe(body.paymentsTotal);
    expect(body.totalAmountDue).toBe(body.amountDue);
    return body;
  };

  const paid = await call('post', `${booking}/payments`, { amount: 12000, method: 'CASH', kind: 'DOWNPAYMENT' });
  expect(paid.status).toBe(201);
  const payment = `/payments/${paid.body.payment.id}`;
  expect(await draft()).toMatchObject({ totalDeductions: 12000, totalAmountDue: 14000 });

  const first = await call('post', `${booking}/receipts`, { preparedByName: 'yssa' });
  expect(first.status).toBe(201);
  const refused = await call('post', `${payment}/delete`, { reason: 'WRONG_PAYMENT' });
  expect(refused.status).toBe(409);
  expect(refused.body.error.message).toBe(`This payment is on receipt ${first.body.receipt.billingNumberFull}. Void that receipt first, then delete the payment.`);

  expect((await call('post', `/receipts/${first.body.receipt.id}/void`, { reason: 'ROOMS_CHANGED' })).status).toBe(200);
  expect(await draft()).toMatchObject({ grandTotal: 26000, totalDeductions: 12000, totalAmountDue: 14000 });

  const second = await call('post', `${booking}/receipts`, { preparedByName: 'yssa' });
  expect(second.status).toBe(201);
  expect(second.body.receipt).toMatchObject({ totalAmountDue: 14000, outstandingBalance: 14000 });
  // The standing receipt still holds the payment.
  expect((await call('post', `${payment}/delete`, { reason: 'WRONG_PAYMENT' })).status).toBe(409);

  await call('post', `/receipts/${second.body.receipt.id}/void`, { reason: 'WRONG_PAYMENT' });
  expect((await call('post', `${payment}/delete`, { reason: 'WRONG_PAYMENT' })).status).toBe(204);
  expect(await draft()).toMatchObject({ totalDeductions: 0, totalAmountDue: 26000 });
}
