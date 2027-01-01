import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';

// No click on the Billing page may end in silence (spec.md §13 decision
// 73). Each action is run once accepted and once refused, and must say so
// in the section its own button is in, exactly once.

const reply = (status: number, body: unknown) => Promise.resolve({ status, ok: status < 300, json: () => Promise.resolve(body) } as Response);
const user = { id: 'u', employeeCode: 'L', fullName: 'Cashier', email: null, department: 'FRONT_OFFICE', mustChangePassword: false, roles: ['CASHIER'], permissions: { 'receipt:issue': 'ALL', 'payment:submit': 'ALL', 'booking:checkin': 'ALL', 'folio:void': 'ALL' } as Record<string, string> };
const room = (id: string, code: string) => ({ id: `bu_${id}`, unitId: id, releasedAt: null, occupiedTo: '2026-12-26T16:00:00.000Z', pax: 2, unit: { id, code, name: code, status: 'OCCUPIED', unitTypeName: 'Family' } });
const line = { description: 'Towel', qty: 2, unitPrice: 100, amount: 200 };
const guest = { name: 'Ana', address: null, contactNo: null, email: null };
const totals = { grandTotal: 200, totalDeductions: 0, totalAmountDue: 200, outstandingBalance: 200 };
const preview = {
  ...totals, resort: { name: '', address: '', logo: null }, guest, lines: [line], deductions: [], stay: { checkInDate: null, checkOutDate: null, nightsOfStay: null, nightsNotHeld: [] },
  chargesTotal: 200, paymentsTotal: 0, discountsTotal: 0, unappliedDiscounts: 0, refundsTotal: 0, amountDue: 200, issueBlocker: null, billingNumberPreview: 'X-01', availableCredit: [],
};
const ISSUED = { ...preview, nightsNotHeld: [], id: 'rec2', billingNumberFull: 'X-01', status: 'ISSUED', issuedAt: '2026-12-25T01:00:00Z', lines: [line], deductions: [], resort: { name: '', address: '', logo: null }, guest, preparedByName: 'yssa' };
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
let outOfDate: { notShown: number; refunded: number } | null = null;
let voidCost: object | null = null;
// Asked before a change goes through, once per reply queued here.
let questions: object[] = [];
let deletion: object | null = null;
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
    if ((init?.method ?? 'GET') !== 'GET') return refused ? reply(409, { error: { code: 'NO', message: 'Refused because.' } }) : reply(200, { roomChargeNotices: [], ...(url.endsWith('b1/delete') && { deleted: { bookingNumber: '11111', guestName: 'Ana' } }), ...(url.endsWith('/reissue') && { receipt: ISSUED }), ...(url.endsWith('/rate-plan') && { ratePlanName: 'Whole resort', changes: [], notices: [], oldTotal: 0, newTotal: 0 }) });
    if (url === '/auth/me') return reply(200, { user });
    if (url === '/units') return reply(200, { units: [{ id: 'r2', code: 'R02', name: 'Two', type: 'ROOM', status: 'READY' }] });
    if (url.endsWith('/deletion')) return reply(200, { deletion });
    if (url.startsWith('/bookings/search')) return reply(200, { bookings: [] });
    if (url === '/bookings/b1') return reply(200, { booking: { id: 'b1', referenceNo: 'X', guestName: 'Ana', status: 'CONFIRMED', ratePlanId: 'p1', units: isExclusive ? [room('r1', 'R01')] : [room('r1', 'R01'), room('r3', 'R03')] } });
    if (url.endsWith('/room-nights')) return reply(200, isExclusive ? { rooms: [{ ...charged, nights: [], chargedNights: 0, chargedAmount: 0, isExclusive: true }], exclusive: { ...exclusiveView, ...(stayPlans && { plans: stayPlans }) } } : { exclusive: null, rooms: [{ ...charged, bookingUnitId: 'bu_r3' }, isCharged ? charged : { ...charged, nights: [], chargedNights: 0, chargedAmount: 0 }] });
    if (url.endsWith('/folio-charges')) return reply(200, { folioCharges: [{ id: 'c1', bookingId: 'b1', source: 'ROOM', sourceId: 'bu_r1', ratePlanId: 'p1', ...line, status: 'POSTED', overrides: [{ id: 'o', previousAmount: 1, newAmount: 2, reason: 'r', releasedToPlan: false }], hasBeenReceipted: false }] });
    if (url.endsWith('/unsettled-fnb-charges')) return reply(200, { charges: [{ fnbOrderId: 'f1', referenceNo: 'F-1', subtotal: 300, unit: { code: 'R01' } }] });
    if (url.endsWith('/payments')) return reply(200, { payments: [{ id: 'pay', amount: 500, method: 'CASH', kind: 'BALANCE', referenceNo: null, submittedAt: '2026-12-25T01:00:00Z', submittedBy: { fullName: 'C' } }] });
    if (url.endsWith('/receipts')) return reply(200, { receipts: [{ ...totals, id: 'rec', billingNumberFull: 'X-00', status: 'ISSUED', outOfDate, voidCost, issuedAt: '2026-12-25T01:00:00Z', lines: [line], deductions: [{ type: 'DOWNPAYMENT', label: 'Payment', amount: 100 }] }] });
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
// The panel's own button has the same name and comes first.
const submitDiscount = async (ui: Ui) => ui.click(screen.getAllByRole('button', { name: 'Add discount' }).at(-1)!);
const sectionOf = (el: HTMLElement) => (el.closest('section') ?? el.closest('.rounded-xl'))!;

beforeEach(() => {
  refused = false;
  outOfDate = null;
  voidCost = null;
  deletion = null;
  questions = [];
  sent = [];
  vi.stubGlobal('confirm', () => true);
});

const ACTIONS: [name: string, run: (ui: Ui) => Promise<void>, success: string, section: RegExp, isCharged?: boolean, isExclusive?: boolean][] = [
  ['delete a payment', async (ui) => { await click(ui, 'Payment history'); await click(ui, 'Delete'); await ui.click(screen.getByRole('radio', { name: 'Wrong payment' })); await click(ui, 'Delete this payment'); }, '₱500.00 Cash payment deleted, and recorded for the manager.', /^Payment history/],
  ['add a charge', async (ui) => { await click(ui, 'Add charge'); fill('Description', 'Towel'); fill('Quantity/Days', '2'); fill('Price', '100'); await click(ui, 'Add to bill'); }, 'Towel added: 2 × ₱100.00 = ₱200.00.', /^Add charge/],
  ['add a restaurant order', async (ui) => { await click(ui, 'Add charge'); await ui.click((await screen.findAllByRole('button', { name: 'Add to bill' })).at(-1)!); }, 'Order F-1 added to the bill: ₱300.00.', /^Add charge/],
  ['override a price', async (ui) => { await click(ui, 'Change price'); fill('New price', '80'); fill('Reason', 'r'); await click(ui, 'Save price'); }, 'Towel: ₱100.00 → ₱80.00 each.', /^Next receipt/],
  ['use the plan price', (ui) => click(ui, "Use the plan's price"), 'Towel is back to its rate plan price.', /^Next receipt/],
  ['delete a charge', (ui) => click(ui, 'Delete'), 'Towel (₱200.00) deleted.', /^Next receipt/],
  ['revert a room charge', async (ui) => { await click(ui, 'Manage rooms'); await click(ui, 'Remove charge'); }, "R01's charge is removed. The room is still on this booking.", /^Manage rooms/],
  ['charge a room', async (ui) => { await click(ui, 'Manage rooms'); await waitFor(() => expect(screen.getByRole('button', { name: 'Charge this room' })).toBeEnabled()); await click(ui, 'Charge this room'); }, 'R01 is charged.', /^Manage rooms/, false],
  ['change the guest count', async (ui) => { await click(ui, 'Manage rooms'); const box = screen.getAllByLabelText('Guests in this room')[0]!; await ui.clear(box); await ui.type(box, '4'); await ui.tab(); }, 'R01: 4 guests saved.', /^Manage rooms/, false],
  ['move a guest', async (ui) => { await click(ui, 'Manage rooms'); await click(ui, 'Move'); await ui.selectOptions(await screen.findByLabelText('Move to (Ready only)'), 'r2'); await click(ui, 'Move guest'); }, '', /^Manage rooms/],
  ['assign another room', async (ui) => { await click(ui, 'Manage rooms'); await ui.selectOptions(await screen.findByLabelText('Assign another room to this booking (Ready only)'), 'r2'); await click(ui, 'Assign room'); }, 'R02 is now on this booking.', /^Manage rooms/],
  ['take all room charges off', async (ui) => { await click(ui, 'Manage rooms'); await click(ui, 'Remove all room charges'); }, 'Room charges removed.', /^Manage rooms/],
  ['exclusive: charge the rest', async (ui) => { await click(ui, 'Manage rooms'); await click(ui, 'Charge remaining nights'); }, 'The stay is charged.', /^Manage rooms/, true, true],
  ['exclusive: revert', async (ui) => { await click(ui, 'Manage rooms'); await click(ui, 'Remove charge'); }, 'The exclusive charges are removed.', /^Manage rooms/, true, true],
  ['exclusive: change the guests', async (ui) => { await click(ui, 'Manage rooms'); fill('Guests in total, children included', '30'); await click(ui, 'Save guests'); }, '30 guests saved.', /^Manage rooms/, true, true],
  ['exclusive: assign rooms', async (ui) => { await click(ui, 'Manage rooms'); await click(ui, 'Select all 1 Ready rooms'); await click(ui, 'Assign rooms'); }, 'R02 assigned. The guest is checked in.', /^Manage rooms/, true, true],
  ['exclusive: move a guest', async (ui) => { await click(ui, 'Manage rooms'); await click(ui, 'Move'); await ui.selectOptions(await screen.findByLabelText('Move to (Ready only)'), 'r2'); await click(ui, 'Move guest'); }, 'Moved from R01 to R02.', /^Manage rooms/, true, true],
  ['void a receipt', async (ui) => { await click(ui, 'Void'); await ui.click(screen.getByRole('radio', { name: 'Wrong price or charge' })); await click(ui, 'Confirm void'); }, 'Voided. Its charges are back under Next receipt, and its payments can be used again.', /^X-00/],
  ['check the guest in', (ui) => click(ui, 'Check in guest'), 'The guest is checked in.', /^(Ana|Has this)/],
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
    await click(ui, "Use the plan's price");
    expect(await screen.findByText('R01, Fri, Dec 25: back to the plan\'s price.')).toHaveAttribute('role', 'status');
  });

  it.each<[string, (ui: Ui) => Promise<void>, string]>([
    ['a payment with no amount', (ui) => click(ui, 'Record payment'), 'Enter an amount greater than zero.'],
    ['a charge with no description', async (ui) => { await click(ui, 'Add charge'); await click(ui, 'Add to bill'); }, 'Enter a description.'],
    ['a charge with no price', async (ui) => { await click(ui, 'Add charge'); fill('Description', 'x'); await click(ui, 'Add to bill'); }, 'Enter a price.'],
    ['an override with no reason', async (ui) => { await click(ui, 'Change price'); await click(ui, 'Save price'); }, 'Enter a reason. It is saved with your name.'],
    ['a discount with no label', async (ui) => { await click(ui, 'Add discount'); await submitDiscount(ui); }, 'Enter what the receipt will say.'],
    ['a discount with no amount', async (ui) => { await click(ui, 'Add discount'); fill('What the receipt will say', 'x'); await submitDiscount(ui); }, 'Enter an amount greater than zero.'],
  ])('says what is missing: %s', async (_name, run, message) => {
    await run(await open());
    expect(await screen.findByText(message)).toHaveAttribute('role', 'alert');
  });

  it('adds, edits and removes a discount out loud', async () => {
    const ui = await open();
    await click(ui, 'Add discount');
    fill('What the receipt will say', 'Promo');
    // The panel's own, above Take Payment's.
    fireEvent.change(screen.getAllByLabelText('Amount')[0]!, { target: { value: '50' } });
    await submitDiscount(ui);
    expect(await screen.findByText('Promo: ₱50.00 off this receipt. It is saved when the receipt is issued.')).toBeInTheDocument();
    await click(ui, 'Edit');
    fireEvent.change(screen.getAllByLabelText('What the receipt will say')[0]!, { target: { value: '' } });
    await click(ui, 'Save');
    expect(await screen.findByText('Enter what the receipt will say.')).toBeInTheDocument();
    await click(ui, 'Remove');
    expect(await screen.findByText('Promo removed from this receipt.')).toBeInTheDocument();
  });

  it('does not save a guest count that was not changed', async () => {
    const ui = await open(false);
    await click(ui, 'Manage rooms');
    await ui.click(screen.getAllByLabelText('Guests in this room')[0]!);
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
    expect(screen.queryByRole('button', { name: 'Charge this room' })).toBeNull();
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
    expect(await screen.findByText('R02 assigned. The guest is checked in.')).toHaveAttribute('role', 'status');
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
    expect(screen.getAllByRole('button', { name: "Use the plan's price" })[0]).toBeEnabled();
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

describe('panels, the strip and reissuing (decisions 87 to 90)', () => {
  it('has the panel buttons right under the strip, above the bill, and scrolls only when they are low or out of sight', async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const ui = await open();
    const strip = screen.getByRole('navigation', { name: 'Where this booking stands' });
    const button = screen.getByRole('button', { name: 'Payment history' });
    expect(strip.nextElementSibling).toContainElement(button);
    expect(button.compareDocumentPosition(screen.getByRole('button', { name: 'Record payment' }))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    for (const [top, times] of [[300, 0], [700, 1], [-50, 2]] as const) {
      vi.spyOn(strip.nextElementSibling!, 'getBoundingClientRect').mockReturnValue({ top } as DOMRect);
      await ui.click(button);
      expect(scroll).toHaveBeenCalledTimes(times);
      await ui.click(screen.getByRole('button', { name: 'Close' }));
    }
  });

  it('marks the open panel button, ties it to its panel, and scrolls to it', async () => {
    // Chrome's returns a promise.
    const scroll = vi.fn(() => Promise.resolve());
    Element.prototype.scrollIntoView = scroll;
    const ui = await open();
    const button = screen.getByRole('button', { name: 'Payment history' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(scroll).not.toHaveBeenCalled();
    await ui.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(document.getElementById(button.getAttribute('aria-controls')!)).toContainElement(screen.getByRole('heading', { name: 'Payment history' }));
    // Near the top already, so nothing moves (decision 105).
    expect(scroll).not.toHaveBeenCalled();
    await ui.click(screen.getByRole('button', { name: 'Close' }));
    expect(button).toHaveAttribute('aria-expanded', 'false');
    await click(ui, 'Manage rooms');
    await click(ui, 'Move');
    expect(screen.getAllByRole('button', { name: 'Move' })[0]).toHaveAttribute('aria-expanded', 'true');
    await click(ui, 'Move');
    expect(screen.getAllByRole('button', { name: 'Move' })[0]).toHaveAttribute('aria-expanded', 'false');
  });

  it('shows one Next step, and going there sends nothing', async () => {
    const ui = await open();
    const strip = within(screen.getByRole('navigation', { name: 'Where this booking stands' }));
    const next = strip.getAllByRole('button').filter((b) => b.getAttribute('aria-current') === 'step');
    expect(next).toHaveLength(1);
    expect(next[0]).toHaveTextContent('Payment');
    await ui.click(next[0]!);
    expect(screen.getAllByLabelText('Amount')[0]).toHaveFocus();
    await ui.click(strip.getByRole('button', { name: /^Room/ }));
    expect(screen.getByRole('heading', { name: 'Manage rooms' })).toBeInTheDocument();
    expect(sent).toEqual([]);
  });

  it('says what removing a charge does and does not do', async () => {
    const asked = vi.fn((_message: string) => false);
    vi.stubGlobal('confirm', asked);
    const ui = await open();
    await click(ui, 'Manage rooms');
    expect(screen.getAllByText('Charged — ₱1,500.00').length).toBeGreaterThan(0);
    await click(ui, 'Remove charge');
    expect(asked.mock.calls[0]![0]).toBe("Remove R01's charges that are not on a receipt yet? The room stays on this booking.");

    night.isManual = true;
    cleanup();
    const again = await open();
    await click(again, 'Manage rooms');
    await click(again, 'Remove charge');
    night.isManual = false;
    expect(asked.mock.calls[1]![0]).toContain('A price typed by hand stays typed');
    expect(sent).toEqual([]);
  });

  it('notices at once that a payment has put a receipt out of date', async () => {
    const ui = await open();
    expect(screen.queryByText('This receipt is out of date')).not.toBeInTheDocument();
    outOfDate = { notShown: 100, refunded: 0 };
    fill('Amount', '100');
    await click(ui, 'Record payment');
    expect(await screen.findByText('This receipt is out of date')).toBeInTheDocument();
  });

  it('offers to void and reissue an out-of-date receipt, and asks for the old copy back', async () => {
    outOfDate = { notShown: 14000, refunded: 0 };
    const ui = await open();
    expect(await screen.findByText("The guest has paid ₱14,000.00 that it doesn't show.")).toBeInTheDocument();
    fill('Prepared by', '');
    await click(ui, 'Void and reissue');
    expect(await screen.findByText('Enter who prepared it, under Next receipt.')).toBeInTheDocument();
    expect(sent).toEqual([]);

    fill('Prepared by', 'yssa');
    questions = [{ code: 'RECEIPT_REISSUE', message: 'm', details: { oldNumber: 'X-00', newNumber: 'X-01', charges: 26000, discount: 0, paid: 26000, balance: 0, notes: ['A note.'] } }];
    await click(ui, 'Void and reissue');
    const box = await screen.findByText("Take back the guest's copy of X-00 first");
    expect(box.parentElement).toHaveTextContent('X-01 replaces it');
    expect(box.parentElement).toHaveTextContent('Balance left₱0.00');
    expect(box.parentElement).toHaveTextContent('A note.');
    await ui.click(screen.getByRole('button', { name: 'I have the old copy, reissue' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent.map((s) => [s.url, s.body.confirm])).toEqual([['/receipts/rec/reissue', undefined], ['/receipts/rec/reissue', true]]);
    expect(await screen.findByText(/This replaces X-00, which is now void/)).toHaveClass('print:hidden');
  });

  it('names what a plain void loses, without blocking it', async () => {
    voidCost = { discounts: [{ label: 'Senior', amount: 1000 }], leftBehind: [{ bookingId: 'b2', rooms: ['R05'], status: 'CANCELLED', charges: 2000, payments: 500 }] };
    const ui = await open();
    await click(ui, 'Void');
    expect(screen.getByText('Type again: Senior, ₱1,000.00. Otherwise the guest is billed that much more.')).toBeInTheDocument();
    expect(screen.getByText("R05 (cancelled): ₱2,000.00 of charges and ₱500.00 of payments won't be on a new receipt from this page.")).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open the bill for R05' })).toHaveAttribute('href', '/billing/b2');
    // Up to date, so there is nothing to reissue.
    expect(screen.queryByRole('button', { name: 'Void and reissue' })).not.toBeInTheDocument();
    await ui.click(screen.getByRole('radio', { name: 'Guest cancelled' }));
    await click(ui, 'Confirm void');
    // Still there after the form has closed, when it has to be typed.
    expect(await screen.findByText(/^Voided\..*Type again: Senior, ₱1,000\.00.*R05 \(cancelled\)/)).toHaveAttribute('role', 'status');
    expect(sent.map((s) => s.url)).toEqual(['/receipts/rec/void']);
  });

  it('offers to reissue from the Void form when the receipt is out of date', async () => {
    outOfDate = { notShown: 100, refunded: 0 };
    voidCost = { discounts: [{ label: 'Senior', amount: 1000 }], leftBehind: [] };
    const ui = await open();
    await click(ui, 'Void');
    // Once, not again in the notice above.
    expect(screen.getAllByRole('button', { name: 'Void and reissue' })).toHaveLength(1);
    expect(screen.getByText(/replaces it in one step and keeps all of this/)).toBeInTheDocument();
    await click(ui, 'Void and reissue');
    await waitFor(() => expect(sent.map((s) => s.url)).toEqual(['/receipts/rec/reissue']));
  });

  it('never says "folio", "posted" or "receipted" on the page', async () => {
    const banned = /folio|posted|receipted|override|re-price|automatic rate|audit trail|deduction/i;
    for (const isExclusive of [false, true]) {
      const ui = await open(false, isExclusive);
      for (const name of ['Add charge', 'Add discount', 'Manage rooms', 'Dates on receipt', 'Payment history']) {
        await click(ui, name);
        expect(document.body.textContent).not.toMatch(banned);
      }
      cleanup();
    }
  });
});

describe('deleting a booking (decision 96)', () => {
  const DELETION = {
    bookingNumber: '11111', guestName: 'Ana', rooms: ['R01', 'R03'], totalCharged: 9000, totalPaid: 5000, payments: [{ amount: 5000, method: 'CASH', kind: 'DOWNPAYMENT' }],
    alsoOpen: ['Restaurant order F-1, ₱300.00, not billed'], seen: 'abc', completed: null, standingReceipts: [], asksAboutCleaning: false, others: [{ guestName: 'Ben', rooms: ['R05'] }],
  };
  const panel = () => screen.findByRole('group', { name: 'Delete booking' });

  it('says what goes and what stays, needs a reason, then offers the number again', async () => {
    deletion = DELETION;
    const ui = await open();
    expect(screen.queryByRole('button', { name: 'Cancel booking' })).not.toBeInTheDocument();
    await click(ui, 'Delete booking');
    await screen.findByText('R01 and R03 will be released.');
    expect(await panel()).toHaveTextContent('₱5,000.00 Cash recorded on it will not move to another booking.');
    expect(await panel()).toHaveTextContent('Restaurant order F-1, ₱300.00, not billed. Nothing will remind you of it afterwards.');
    expect(await panel()).toHaveTextContent('Ben (R05) is also under 11111 and stays. Payments deleted here stop counting on that bill.');
    const go = () => screen.getByRole('button', { name: 'Delete this booking' });
    expect(go()).toBeDisabled();
    await ui.click(screen.getByRole('radio', { name: 'Room cancelled or changed' }));
    await ui.click(go());
    expect(await screen.findByText(/Booking 11111, Ana, is deleted and its rooms are free/)).toHaveAttribute('role', 'status');
    expect(sent.at(-1)).toMatchObject({ url: '/bookings/b1/delete', body: { reason: 'ROOMS_CHANGED', seen: 'abc' } });
    await click(ui, 'Enter 11111 again');
    expect(screen.getByDisplayValue('11111')).toBeInTheDocument();
  });

  it('a completed stay is refused, pointing at Void, with nothing to press', async () => {
    deletion = { ...DELETION, completed: "This stay is completed, so it can't be deleted. To correct its bill, void the receipt and issue it again." };
    const ui = await open();
    await click(ui, 'Delete booking');
    await screen.findByText(/This stay is completed/);
    expect(screen.queryByRole('button', { name: 'Delete this booking' })).not.toBeInTheDocument();
  });

  it('a standing receipt is voided first, by someone who can', async () => {
    deletion = { ...DELETION, standingReceipts: [{ id: 'rec', bookingId: 'b1', number: 'X-00', amount: 9000 }, { id: 'r9', bookingId: 'b9', number: 'X-09', amount: 10 }] };
    const ui = await open();
    await click(ui, 'Delete booking');
    expect(await screen.findByText('Receipt X-00 (₱9,000.00) and X-09 (₱10.00) must be voided first. The guest may be holding it.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open the bill X-09 was issued from' })).toHaveAttribute('href', '/billing/b9');
    await click(ui, 'Void X-00…');
    expect(screen.getByText('Why is it being voided?')).toBeInTheDocument();
    cleanup();

    delete user.permissions['folio:void'];
    try {
      await click(await open(), 'Delete booking');
      expect(await screen.findByText('Ask a cashier or manager to void it.')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Void X-00…' })).not.toBeInTheDocument();
    } finally {
      user.permissions['folio:void'] = 'ALL';
    }
  });

  it('keeps the form and says why when the server refuses, and asks about cleaning after check-in', async () => {
    deletion = { ...DELETION, asksAboutCleaning: true };
    const ui = await open();
    await click(ui, 'Delete booking');
    await ui.click(await screen.findByRole('radio', { name: 'Room cancelled or changed' }));
    expect(screen.getByRole('button', { name: 'Delete this booking' })).toBeDisabled();
    await ui.click(screen.getByRole('radio', { name: 'Yes, send housekeeping' }));
    refused = true;
    await click(ui, 'Delete this booking');
    expect(await screen.findByText('Refused because.')).toHaveAttribute('role', 'alert');
    expect(sent.at(-1)!.body).toMatchObject({ roomsNeedCleaning: true });
    expect(screen.getByRole('radio', { name: 'Room cancelled or changed' })).toBeChecked();
  });

  it('marks a no-show after saying it is recorded', async () => {
    const ui = await open();
    await click(ui, 'Mark no-show');
    expect(sent).toEqual([]);
    expect(screen.getByText(/recorded with your name for the manager/)).toBeInTheDocument();
    await click(ui, 'Confirm no-show');
    expect(sent).toMatchObject([{ url: '/bookings/b1/resolve', body: { toStatus: 'NO_SHOW' } }]);
  });
});
