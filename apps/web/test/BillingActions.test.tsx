import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';

// No click on the Billing page may end in silence (spec.md §13 decision
// 73). Each action is run once accepted and once refused, and must say so
// in the section its own button is in, exactly once.

const reply = (status: number, body: unknown) => Promise.resolve({ status, ok: status < 300, json: () => Promise.resolve(body) } as Response);
const user = { id: 'u', employeeCode: 'L', fullName: 'Cashier', email: null, department: 'FRONT_OFFICE', mustChangePassword: false, roles: ['CASHIER'], permissions: { 'receipt:issue': 'ALL', 'payment:submit': 'ALL' } };
const room = (id: string, code: string) => ({ id: `bu_${id}`, unitId: id, releasedAt: null, occupiedTo: '2026-12-26T16:00:00.000Z', pax: 2, unit: { id, code, name: code, status: 'OCCUPIED', unitTypeName: 'Family' } });
const line = { description: 'Towel', qty: 2, unitPrice: 100, amount: 200 };
const guest = { name: 'Ana', address: null, contactNo: null, email: null };
const totals = { grandTotal: 200, totalDeductions: 0, totalAmountDue: 200, outstandingBalance: 200 };
const preview = {
  ...totals, resort: { name: '', address: '', logo: null }, guest, lines: [line], deductions: [], stay: { checkInDate: null, checkOutDate: null, nightsOfStay: null, nightsNotHeld: [] },
  chargesTotal: 200, paymentsTotal: 0, discountsTotal: 0, unappliedDiscounts: 0, pendingPaymentsTotal: 0, refundsTotal: 0, pendingRefundsTotal: 0, amountDue: 200, issueBlocker: null, billingNumberPreview: 'X-01', availableCredit: [],
};
const night = { date: '2026-12-25', ratePlanId: 'p1', ratePlanName: 'Standard', isPicked: true, unitPrice: 1500, planUnitPrice: 1500, isManual: false, extraGuests: 0, extraPersonRate: null, status: 'charged', tiedWith: [] };
const charged = { bookingUnitId: 'bu_r1', isDayTour: false, isReceipted: false, nights: [night], unpriced: [], chargedNights: 1, totalNights: 1, chargedAmount: 1500 };

let refused = false;
async function open(isCharged = true) {
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input).replace(/^.*\/api\/v1/, '');
    if (url.endsWith('/receipts/preview')) return reply(200, preview);
    if ((init?.method ?? 'GET') !== 'GET') return refused ? reply(409, { error: { code: 'NO', message: 'Refused because.' } }) : reply(200, { roomChargeNotices: [] });
    if (url === '/auth/me') return reply(200, { user });
    if (url === '/units') return reply(200, { units: [{ id: 'r2', code: 'R02', name: 'Two', type: 'ROOM', status: 'READY' }] });
    if (url === '/bookings/b1') return reply(200, { booking: { id: 'b1', referenceNo: 'X', guestName: 'Ana', status: 'CONFIRMED', ratePlanId: 'p1', units: [room('r1', 'R01')] } });
    if (url.endsWith('/room-nights')) return reply(200, { rooms: [isCharged ? charged : { ...charged, nights: [], chargedNights: 0, chargedAmount: 0 }] });
    if (url.endsWith('/folio-charges')) return reply(200, { folioCharges: [{ id: 'c1', bookingId: 'b1', source: 'ROOM', sourceId: 'bu_r1', ratePlanId: 'p1', ...line, status: 'POSTED', overrides: [{ id: 'o', previousAmount: 1, newAmount: 2, reason: 'r', releasedToPlan: false }], hasBeenReceipted: false }] });
    if (url.endsWith('/unsettled-fnb-charges')) return reply(200, { charges: [{ fnbOrderId: 'f1', referenceNo: 'F-1', subtotal: 300, unit: { code: 'R01' } }] });
    if (url.endsWith('/payments')) return reply(200, { payments: [{ id: 'pay', amount: 500, method: 'CASH', kind: 'BALANCE', status: 'PENDING', referenceNo: null, submittedAt: '2026-12-25T01:00:00Z', submittedBy: { fullName: 'C' } }] });
    if (url.endsWith('/receipts')) return reply(200, { receipts: [{ ...totals, id: 'rec', billingNumberFull: 'X-00', status: 'ISSUED', issuedAt: '2026-12-25T01:00:00Z', lines: [line], deductions: [{ type: 'DOWNPAYMENT', label: 'Payment', amount: 100 }] }] });
    if (url.includes('/rate-plans/price')) return reply(200, { lines: [], total: 0, warning: null });
    if (url.endsWith('/rate-plans')) return reply(200, { ratePlans: [{ id: 'p1', name: 'Standard', uncoveredUnits: [] }, { id: 'p2', name: 'Weekend', uncoveredUnits: [] }], suggestedRatePlanId: null });
    return reply(404, { error: { code: 'NOT_FOUND', message: 'nf' } });
  }));
  window.history.pushState({}, '', '/billing/b1');
  render(<App />);
  await screen.findByRole('button', { name: 'Record payment' });
  await screen.findAllByText('Towel');
  return userEvent.setup();
}
type Ui = Awaited<ReturnType<typeof open>>;
const click = async (ui: Ui, name: string | RegExp) => ui.click((await screen.findAllByRole('button', { name }))[0]!);
const fill = (label: string, value: string) => fireEvent.change(screen.getAllByLabelText(label).at(-1)!, { target: { value } });
const sectionOf = (el: HTMLElement) => (el.closest('section') ?? el.closest('.rounded-xl'))!;

beforeEach(() => {
  refused = false;
  vi.stubGlobal('confirm', () => true);
});

const ACTIONS: [name: string, run: (ui: Ui) => Promise<void>, success: string, section: RegExp, isCharged?: boolean][] = [
  ['delete a payment', async (ui) => { await click(ui, 'Payment history'); await click(ui, 'Delete'); }, '₱500.00 Cash payment deleted.', /^Payment history/],
  ['add a charge', async (ui) => { await click(ui, 'Add charge'); fill('Description', 'Towel'); fill('Quantity/Days', '2'); fill('Price', '100'); await click(ui, 'Post charge'); }, 'Towel added: 2 × ₱100.00 = ₱200.00.', /^Add charge/],
  ['add a restaurant order', async (ui) => { await click(ui, 'Add charge'); await click(ui, 'Add to folio'); }, 'Order F-1 added to the folio: ₱300.00.', /^Add charge/],
  ['override a price', async (ui) => { await click(ui, 'Override amount'); fill('New price', '80'); fill('Reason', 'r'); await click(ui, 'Confirm override'); }, 'Towel: ₱100.00 → ₱80.00 each.', /^Current charges/],
  ['use the plan price', (ui) => click(ui, 'Use plan price'), 'Towel is back to its rate plan price.', /^Current charges/],
  ['delete a charge', (ui) => click(ui, 'Delete'), 'Towel (₱200.00) deleted.', /^Current charges/],
  ['revert a room charge', async (ui) => { await click(ui, 'Manage rooms'); await click(ui, 'Revert'); }, "R01's charges are off the folio.", /^Manage rooms/],
  ['charge a room', async (ui) => { await click(ui, 'Manage rooms'); await waitFor(() => expect(screen.getByRole('button', { name: 'Charge room to folio' })).toBeEnabled()); await click(ui, 'Charge room to folio'); }, 'R01 is charged to the folio.', /^Manage rooms/, false],
  ['change the guest count', async (ui) => { await click(ui, 'Manage rooms'); const box = screen.getByLabelText('Guests (for extra-person billing)'); await ui.clear(box); await ui.type(box, '4'); await ui.tab(); }, 'R01: 4 guests saved.', /^Manage rooms/, false],
  ['move a guest', async (ui) => { await click(ui, 'Manage rooms'); await click(ui, 'Move'); await ui.selectOptions(await screen.findByLabelText('Move to (Ready only)'), 'r2'); await click(ui, 'Move guest'); }, '', /^Manage rooms/],
  ['assign another room', async (ui) => { await click(ui, 'Manage rooms'); await ui.selectOptions(await screen.findByLabelText('Assign another room to this booking (Ready only)'), 'r2'); await click(ui, 'Assign room'); }, 'R02 is now on this booking.', /^Manage rooms/],
  ['void a receipt', async (ui) => { await click(ui, 'Void'); fill('Reason', 'r'); await click(ui, 'Confirm void'); }, 'Voided. Its charges are back in Current charges, and its payments can be used again.', /^X-00/],
  ['check the guest in', (ui) => click(ui, 'Guest checked in'), 'The guest is checked in.', /^(Ana|Resolve)/],
];

describe('every action on the Billing page says what happened', () => {
  it.each(ACTIONS.filter(([, , success]) => success))('%s: done', async (_name, run, success, section, isCharged) => {
    const ui = await open(isCharged);
    await run(ui);
    const said = await screen.findByText(success);
    expect(said).toHaveAttribute('role', 'status');
    expect(sectionOf(said).textContent).toMatch(section);
  });

  it.each(ACTIONS)('%s: refused', async (_name, run, _success, section, isCharged) => {
    refused = true;
    const ui = await open(isCharged);
    await run(ui);
    // findByText fails on more than one: a refusal shows once.
    const said = await screen.findByText('Refused because.');
    expect(said).toHaveAttribute('role', 'alert');
    expect(sectionOf(said).textContent).toMatch(section);
  });

  it('changes a night, and says which', async () => {
    const ui = await open();
    await click(ui, 'Manage rooms');
    await click(ui, 'Change rate for Fri, Dec 25');
    await click(ui, 'Use automatic rate');
    expect(await screen.findByText('R01, Fri, Dec 25: back to its automatic rate.')).toHaveAttribute('role', 'status');
  });

  it.each<[string, (ui: Ui) => Promise<void>, string]>([
    ['a payment with no amount', (ui) => click(ui, 'Record payment'), 'Enter an amount greater than zero.'],
    ['a charge with no description', async (ui) => { await click(ui, 'Add charge'); await click(ui, 'Post charge'); }, 'Enter a description.'],
    ['a charge with no price', async (ui) => { await click(ui, 'Add charge'); fill('Description', 'x'); await click(ui, 'Post charge'); }, 'Enter a price.'],
    ['an override with no reason', async (ui) => { await click(ui, 'Override amount'); await click(ui, 'Confirm override'); }, 'Enter a reason. The audit trail records it.'],
    ['a discount with no label', async (ui) => { await click(ui, 'Add discount'); await click(ui, 'Add deduction'); }, 'Enter a label.'],
    ['a discount with no amount', async (ui) => { await click(ui, 'Add discount'); fill('Label', 'x'); await click(ui, 'Add deduction'); }, 'Enter an amount greater than zero.'],
  ])('says what is missing: %s', async (_name, run, message) => {
    await run(await open());
    expect(await screen.findByText(message)).toHaveAttribute('role', 'alert');
  });

  it('adds, edits and removes a discount out loud', async () => {
    const ui = await open();
    await click(ui, 'Add discount');
    fill('Label', 'Promo');
    fill('Amount', '50');
    await click(ui, 'Add deduction');
    expect(await screen.findByText('Promo: ₱50.00 off this receipt. It is saved when the receipt is issued.')).toBeInTheDocument();
    await click(ui, 'Edit');
    await click(ui, 'Save');
    expect(await screen.findByText('Enter a reason.')).toBeInTheDocument();
    await click(ui, 'Remove');
    expect(await screen.findByText('Promo removed from this receipt.')).toBeInTheDocument();
  });

  it('does not save a guest count that was not changed', async () => {
    const ui = await open(false);
    await click(ui, 'Manage rooms');
    await ui.click(screen.getByLabelText('Guests (for extra-person billing)'));
    await ui.tab();
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/pax'))).toHaveLength(0);
  });
});
