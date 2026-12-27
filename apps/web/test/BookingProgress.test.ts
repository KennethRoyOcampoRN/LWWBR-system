import { describe, expect, it } from 'vitest';
import { bookingProgress, type ProgressInput } from '../src/components/BookingProgress.js';

const base: ProgressInput = {
  rooms: { held: ['R01'], uncharged: [], amount: 26000 },
  money: { charges: 26000, paid: 0, due: 26000, pending: 0, notOnReceipt: 26000 },
  receipts: [],
  isClosed: false,
};
const money = (over: Partial<NonNullable<ProgressInput['money']>>) => ({ ...base.money!, ...over });
const read = (over: Partial<ProgressInput>) => {
  const { parts, next } = bookingProgress({ ...base, ...over });
  return [next, ...parts.map((p) => `${p.state}: ${p.text}`)];
};
const full = { paid: 26000, due: 0 };
const receipt = { number: 'X-01', isOutOfDate: false };
const charged = 'done: R01 charged, ₱26,000.00';

describe('where a booking stands (decision 89)', () => {
  it.each<[string, Partial<ProgressInput>, (string | null)[]]>([
    ['a room not charged', { rooms: { held: ['R01'], uncharged: ['R01 not charged yet'], amount: 0 }, money: money({ charges: 0, due: 0, notOnReceipt: 0 }) }, ['room', 'open: R01 not charged yet', 'open: Nothing charged yet', 'open: Nothing to put on one yet']],
    ['charged, unpaid', {}, ['payment', charged, 'open: ₱26,000.00 still due', 'open: ₱26,000.00 not on a receipt yet']],
    ['part paid', { money: money({ paid: 12000, due: 14000 }) }, ['payment', charged, 'open: ₱12,000.00 paid, ₱14,000.00 still due', 'open: ₱26,000.00 not on a receipt yet']],
    // Next would have the cashier collect the same money twice.
    ['the rest is waiting for a manager', { money: money({ pending: 26000 }) }, [null, charged, 'waiting: ₱26,000.00 waiting for a manager to verify', 'open: ₱26,000.00 not on a receipt yet']],
    ['only part of the rest is waiting', { money: money({ pending: 6000 }) }, ['payment', charged, 'open: ₱26,000.00 still due, ₱6,000.00 waiting for a manager to verify', 'open: ₱26,000.00 not on a receipt yet']],
    ['paid', { money: money(full) }, ['receipt', charged, 'done: Fully paid', 'open: ₱26,000.00 not on a receipt yet']],
    ['paid and issued', { money: money({ ...full, notOnReceipt: 0 }), receipts: [receipt] }, [null, charged, 'done: Fully paid', 'done: Everything is on X-01']],
    ['paid after it was issued', { money: money({ ...full, notOnReceipt: 0 }), receipts: [{ ...receipt, isOutOfDate: true }] }, ['receipt', charged, 'done: Fully paid', 'open: X-01 is out of date']],
    ['an extra after everything was done', { money: money({ charges: 28000, paid: 26000, due: 2000, notOnReceipt: 2000 }), receipts: [receipt] }, ['payment', charged, 'open: ₱26,000.00 paid, ₱2,000.00 still due', 'open: ₱2,000.00 not on a receipt yet']],
    ['a deposit before any charge', { rooms: { held: [], uncharged: [], amount: 0 }, money: money({ charges: 0, paid: 5000, due: -5000, notOnReceipt: 0 }) }, [null, 'open: No room on this booking', 'done: ₱5,000.00 paid ahead', 'open: Nothing to put on one yet']],
    ['a cancelled booking that still owes', { isClosed: true }, [null, charged, 'open: ₱26,000.00 still due', 'open: ₱26,000.00 not on a receipt yet']],
    ['totals that could not be refreshed', { money: null }, [null, charged, 'open: Refresh the totals first', 'open: Refresh the totals first']],
    ['nights still loading', { rooms: null }, [null, 'open: Checking…', 'open: ₱26,000.00 still due', 'open: ₱26,000.00 not on a receipt yet']],
  ])('%s', (_name, over, expected) => expect(read(over)).toEqual(expected));
});
