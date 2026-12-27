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

const step = { bands: [{ fromGuests: 1, toGuests: 10, price: 5000, isManual: false }, { fromGuests: 11, toGuests: 20, price: 9000, isManual: false }, { fromGuests: 21, toGuests: null, price: null, isManual: true }], isBandManual: false };
const exclusiveView = {
  guests: 22, plans: [{ name: 'Whole resort', includedGuests: 60 }], checkInDate: '2026-12-25', checkOutDate: '2026-12-27', nights: [{ ...night, ratePlanName: 'Whole resort', unitPrice: 80000, planUnitPrice: 80000, extraGuests: 4, ...step }],
  unpriced: [], chargedNights: 1, totalNights: 2, chargedAmount: 85000, isReceipted: false, warnings: ['4 extra guests not charged for Sat, Dec 26.'],
};
const PLANS = [{ id: 'p1', name: 'Standard', kind: 'ROOM', uncoveredUnits: [] }, { id: 'p2', name: 'Weekend', kind: 'ROOM', uncoveredUnits: [] }, { id: 'x1', name: 'Whole resort', kind: 'EXCLUSIVE', uncoveredUnits: [] }];

// The plans the exclusive stay uses, when a test needs others.
let stayPlans: { name: string; includedGuests: number | null }[] | null = null;
let refused = false;
// Asked before a change goes through, once per reply queued here.
let questions: object[] = [];
let sent: { method: string; url: string; body: Record<string, unknown> }[] = [];
async function open(isCharged = true, isExclusive = false) {
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input).replace(/^.*\/api\/v1/, '');
    if (url.endsWith('/receipts/preview')) return reply(200, preview);
    if ((init?.method ?? 'GET') !== 'GET') {
      sent.push({ method: init!.method!, url, body: init?.body ? JSON.parse(String(init.body)) : {} });
      const asked = questions.shift();
      if (asked) return reply(409, { error: asked });
    }
    if ((init?.method ?? 'GET') !== 'GET') return refused ? reply(409, { error: { code: 'NO', message: 'Refused because.' } }) : reply(200, { roomChargeNotices: [], ...(url.endsWith('/rate-plan') && { ratePlanName: 'Whole resort', changes: [], notices: [], oldTotal: 0, newTotal: 0 }) });
    if (url === '/auth/me') return reply(200, { user });
    if (url === '/units') return reply(200, { units: [{ id: 'r2', code: 'R02', name: 'Two', type: 'ROOM', status: 'READY' }] });
    if (url === '/bookings/b1') return reply(200, { booking: { id: 'b1', referenceNo: 'X', guestName: 'Ana', status: 'CONFIRMED', ratePlanId: 'p1', units: isExclusive ? [room('r1', 'R01')] : [room('r1', 'R01'), room('r3', 'R03')] } });
    if (url.endsWith('/room-nights')) return reply(200, isExclusive ? { rooms: [{ ...charged, nights: [], chargedNights: 0, chargedAmount: 0, isExclusive: true }], exclusive: { ...exclusiveView, ...(stayPlans && { plans: stayPlans }) } } : { exclusive: null, rooms: [{ ...charged, bookingUnitId: 'bu_r3' }, isCharged ? charged : { ...charged, nights: [], chargedNights: 0, chargedAmount: 0 }] });
    if (url.endsWith('/folio-charges')) return reply(200, { folioCharges: [{ id: 'c1', bookingId: 'b1', source: 'ROOM', sourceId: 'bu_r1', ratePlanId: 'p1', ...line, status: 'POSTED', overrides: [{ id: 'o', previousAmount: 1, newAmount: 2, reason: 'r', releasedToPlan: false }], hasBeenReceipted: false }] });
    if (url.endsWith('/unsettled-fnb-charges')) return reply(200, { charges: [{ fnbOrderId: 'f1', referenceNo: 'F-1', subtotal: 300, unit: { code: 'R01' } }] });
    if (url.endsWith('/payments')) return reply(200, { payments: [{ id: 'pay', amount: 500, method: 'CASH', kind: 'BALANCE', status: 'PENDING', referenceNo: null, submittedAt: '2026-12-25T01:00:00Z', submittedBy: { fullName: 'C' } }] });
    if (url.endsWith('/receipts')) return reply(200, { receipts: [{ ...totals, id: 'rec', billingNumberFull: 'X-00', status: 'ISSUED', issuedAt: '2026-12-25T01:00:00Z', lines: [line], deductions: [{ type: 'DOWNPAYMENT', label: 'Payment', amount: 100 }] }] });
    if (url.includes('/rate-plans/price')) return reply(200, { lines: [], total: 0, warning: null });
    if (url.endsWith('/rate-plans')) return reply(200, { ratePlans: PLANS, suggestedRatePlanId: null });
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
  questions = [];
  sent = [];
  vi.stubGlobal('confirm', () => true);
});

const ACTIONS: [name: string, run: (ui: Ui) => Promise<void>, success: string, section: RegExp, isCharged?: boolean, isExclusive?: boolean][] = [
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
  ['take all room charges off', async (ui) => { await click(ui, 'Manage rooms'); await click(ui, 'Take all room charges off'); }, 'Room charges are off the folio.', /^Manage rooms/],
  ['exclusive: charge the rest', async (ui) => { await click(ui, 'Manage rooms'); await click(ui, 'Charge remaining nights'); }, 'The stay is charged to the folio.', /^Manage rooms/, true, true],
  ['exclusive: revert', async (ui) => { await click(ui, 'Manage rooms'); await click(ui, 'Revert'); }, 'The exclusive charges are off the folio.', /^Manage rooms/, true, true],
  ['exclusive: change the guests', async (ui) => { await click(ui, 'Manage rooms'); fill('Guests in total, children included', '30'); await click(ui, 'Save guests'); }, '30 guests saved.', /^Manage rooms/, true, true],
  ['exclusive: assign rooms', async (ui) => { await click(ui, 'Manage rooms'); await click(ui, 'Select all 1 Ready rooms'); await click(ui, 'Assign rooms'); }, 'R02 assigned.', /^Manage rooms/, true, true],
  ['exclusive: move a guest', async (ui) => { await click(ui, 'Manage rooms'); await click(ui, 'Move'); await ui.selectOptions(await screen.findByLabelText('Move to (Ready only)'), 'r2'); await click(ui, 'Move guest'); }, 'Moved from R01 to R02.', /^Manage rooms/, true, true],
  ['void a receipt', async (ui) => { await click(ui, 'Void'); fill('Reason', 'r'); await click(ui, 'Confirm void'); }, 'Voided. Its charges are back in Current charges, and its payments can be used again.', /^X-00/],
  ['check the guest in', (ui) => click(ui, 'Guest checked in'), 'The guest is checked in.', /^(Ana|Resolve)/],
];

describe('every action on the Billing page says what happened', () => {
  it.each(ACTIONS.filter(([, , success]) => success))('%s: done', async (_name, run, success, section, isCharged, isExclusive) => {
    const ui = await open(isCharged, isExclusive);
    await run(ui);
    const said = await screen.findByText(success);
    expect(said).toHaveAttribute('role', 'status');
    expect(sectionOf(said).textContent).toMatch(section);
  });

  it.each(ACTIONS)('%s: refused', async (_name, run, _success, section, isCharged, isExclusive) => {
    refused = true;
    const ui = await open(isCharged, isExclusive);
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

describe('a booking with the whole resort', () => {
  const lines = (from: string, amount: number) => [{ description: `Extra guests, ${from}`, qty: 1, amount }];
  const change = { code: 'EXCLUSIVE_CHANGE', message: 'Guests: 22 → 25.', details: { guests: 25, needsPrice: false, canKeep: true, before: lines('1–10', 5000), after: [], notes: [], conflicts: [] } };

  it('shows the booking, its nights and what is missing; rooms carry no charge controls', async () => {
    const ui = await open(true, true);
    expect(await screen.findByText(/Whole resort, 22 guests/)).toBeInTheDocument();
    expect(screen.getByText('Not final — 1 of 2 exclusive nights not charged')).toBeInTheDocument();
    expect(screen.getByText('4 extra guests not charged for Sat, Dec 26.')).toBeInTheDocument();
    await click(ui, 'Manage rooms');
    expect(screen.getByText(/Extra guests, 1–10: ₱5,000.00/)).toBeInTheDocument();
    expect(screen.getByText('Included in the exclusive rate')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Charge room to folio' })).toBeNull();
    await click(ui, 'Change rate for Fri, Dec 25');
    expect([...(screen.getByLabelText('Rate plan for this night') as HTMLSelectElement).options].map((o) => o.text)).toEqual(['Choose…', 'Whole resort']);
  });

  it.each([
    ['its own figure', [{ name: 'A', includedGuests: 60 }], ['This rate includes 60 guests. Guests above that are extra.']],
    ['one per plan', [{ name: 'A', includedGuests: 100 }, { name: 'B', includedGuests: 60 }], ['"A" includes 100 guests. "B" includes 60 guests. Guests above that are extra.']],
    ['what is missing', [{ name: 'A', includedGuests: null }], ['"A" doesn\'t say how many guests its price includes, so nothing new can be charged on it. It has to be entered in Units → Rate Plans first.']],
    ['both', [{ name: 'A', includedGuests: 100 }, { name: 'B', includedGuests: null }], ['"A" includes 100 guests. Guests above that are extra.', /^"B" doesn't say/]],
  ])('says how many guests the rate includes: %s', async (_name, plans, texts) => {
    stayPlans = plans;
    const ui = await open(true, true);
    stayPlans = null;
    await click(ui, 'Manage rooms');
    for (const text of texts) expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryAllByText(/Guests above that are extra/)).toHaveLength(plans.some((p) => p.includedGuests) ? 1 : 0);
  });

  it('assigns rooms without asking about guests or money', async () => {
    const ui = await open(true, true);
    await click(ui, 'Manage rooms');
    await click(ui, 'Select all 1 Ready rooms');
    await click(ui, 'Assign rooms');
    expect(await screen.findByText('R02 assigned.')).toHaveAttribute('role', 'status');
    expect(sent.at(-1)).toMatchObject({ url: '/bookings/b1/exclusive/rooms', body: { unitIds: ['r2'] } });
  });

  it('asks before the extra guests change, and works a new count out again before confirming it', async () => {
    const ui = await open(true, true);
    questions = [change, { ...change, message: 'Now 30.', details: { ...change.details, guests: 30 } }];
    await click(ui, 'Manage rooms');
    fill('Guests in total, children included', '25');
    await click(ui, 'Save guests');
    expect(await screen.findByText(change.message)).toHaveAttribute('role', 'alert');
    expect(screen.getByText('Extra guests, 1–10, 1 night: ₱5,000.00')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Confirm guests' })).toBeEnabled();
    // Only offered for guests above the last step: any other step has its own line.
    expect(screen.queryByLabelText(/^Type a price/)).toBeNull();
    expect(screen.getByText(/Extra guests, 1–10: ₱5,000\.00 · Extra guests, 11–20: ₱9,000\.00$/)).toBeInTheDocument();
    fireEvent.change(screen.getAllByLabelText('Guests in total, children included').at(-1)!, { target: { value: '30' } });
    await click(ui, 'Work it out');
    await screen.findByText('Now 30.');
    await click(ui, 'Confirm guests');
    expect(await screen.findByText('30 guests saved.')).toHaveAttribute('role', 'status');
    expect(sent.filter((r) => r.url.endsWith('/exclusive/guests')).map((r) => r.body)).toEqual([
      { guests: 25, bracket: { kind: 'AUTO' }, confirm: false },
      { guests: 30, bracket: { kind: 'AUTO' }, confirm: false },
      { guests: 30, bracket: { kind: 'AUTO' }, confirm: true },
    ]);
  });

  it('offers the automatic rate on a night whose step was deleted, though its price is the plan\'s own', async () => {
    const ui = await open(true, true);
    exclusiveView.nights[0]!.isPicked = false;
    await click(ui, 'Manage rooms');
    await click(ui, 'Change rate for Fri, Dec 25');
    expect(screen.getByRole('button', { name: 'Use automatic rate' })).toBeEnabled();
    exclusiveView.nights[0]!.isPicked = true;
  });

  it('needs a price and a reason above the highest step', async () => {
    const ui = await open(true, true);
    questions = [{ ...change, details: { ...change.details, guests: 90, needsPrice: true } }];
    await click(ui, 'Manage rooms');
    fill('Guests in total, children included', '90');
    await click(ui, 'Save guests');
    await click(ui, 'Work it out');
    expect(await screen.findByText('Enter a price per night for the guests above the last step.')).toBeInTheDocument();
    fill('Price per night (₱)', '20000');
    await click(ui, 'Work it out');
    expect(await screen.findByText('Enter a reason for the typed price.')).toBeInTheDocument();
    fill('Reason for this price', 'Agreed');
    await click(ui, 'Work it out');
    await screen.findByText('90 guests saved.');
    expect(sent.at(-1)!.body).toEqual({ guests: 90, bracket: { kind: 'PRICE', unitPrice: 20000, reason: 'Agreed' }, confirm: false });
  });

  it('asks for the guests when switching from room rates', async () => {
    const ui = await open(false);
    questions = [{ code: 'EXCLUSIVE_CONFIRM', message: 'How many guests are there in total, children included?', details: { guests: null, needsPrice: false, notes: [] } }];
    await ui.selectOptions(screen.getByLabelText('Rate plan'), 'x1');
    await screen.findByText('How many guests are there in total, children included?');
    await click(ui, 'Work it out');
    expect(await screen.findByText('Enter how many guests there are in total, children included.')).toBeInTheDocument();
    fill('Guests in total, children included', '22');
    await click(ui, 'Work it out');
    await waitFor(() => expect(sent.filter((r) => r.url.endsWith('/rate-plan')).at(-1)!.body).toMatchObject({ ratePlanId: 'x1', exclusiveGuests: 22, confirm: false }));
  });
});
