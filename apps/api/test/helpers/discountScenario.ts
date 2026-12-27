import { expect } from 'vitest';
import type { Call } from './voidedReceiptScenario.js';

// A discount has to reach what the guest owes, at every stage (spec.md §13
// decision 76). The booking must exist with ₱20,000 of posted charges and
// nothing else.
export async function checkDiscountReachesBalance(call: Call, bookingId: string) {
  const booking = `/bookings/${bookingId}`;
  const deductions = [{ type: 'DISCOUNT_PROMO', label: 'One room unavailable', amount: 5000 }];
  const draft = async (body: object = {}) => (await call('post', `${booking}/receipts/preview`, body)).body;

  // Typed, not issued.
  expect(await draft({ deductions })).toMatchObject({ discountsTotal: 5000, amountDue: 15000, totalAmountDue: 15000, unappliedDiscounts: 0 });

  const { receipt } = (await call('post', `${booking}/receipts`, { preparedByName: 'yssa', deductions })).body;
  expect(receipt).toMatchObject({ grandTotal: 20000, totalAmountDue: 15000, outstandingBalance: 15000 });
  expect(await draft()).toMatchObject({ chargesTotal: 20000, discountsTotal: 5000, amountDue: 15000, outstandingBalance: 15000 });

  await call('post', `${booking}/payments`, { amount: 15000, method: 'CASH', kind: 'FULL' });
  expect(await draft()).toMatchObject({ amountDue: 0, outstandingBalance: 0 });

  // Voiding takes the discount back with everything else.
  await call('post', `/receipts/${receipt.id}/void`, { reason: 'WRONG_DISCOUNT' });
  expect(await draft()).toMatchObject({ discountsTotal: 0, amountDue: 5000 });
}
