import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';

function jsonResponse(status: number, body: unknown) {
  return Promise.resolve({
    status,
    ok: status >= 200 && status < 300,
    json: () => Promise.resolve(body),
  } as Response);
}

const cashierUser = {
  id: 'user_1',
  employeeCode: 'LWW-030',
  fullName: 'Cashier (Demo)',
  email: null,
  department: 'FRONT_OFFICE',
  mustChangePassword: false,
  roles: ['CASHIER'],
  permissions: { 'receipt:issue': 'ALL' },
};

const checkedInBooking = {
  id: 'booking_1',
  referenceNo: '83887',
  guestName: 'Roel Villagomez',
  status: 'CHECKED_IN',
  // Spec.md §13 decision 53 (2026-12-21): a real booking always carries
  // this from creation now — selectedRatePlanId derives from it rather
  // than from a local pick, so tests that expect pricing/posting to
  // work immediately need it present on the fixture, same as a real
  // booking created through CashierPage.tsx's own picker.
  ratePlanId: 'plan_1',
  units: [
    {
      id: 'bu_1',
      unitId: 'unit_1',
      releasedAt: null,
      occupiedTo: '2026-11-12T00:00:00.000Z',
      unit: { id: 'unit_1', code: 'R01', name: 'Room 1', status: 'OCCUPIED', unitTypeName: 'Couple B' },
    },
  ],
};

const confirmedBooking = {
  ...checkedInBooking,
  status: 'CONFIRMED',
};

const unchargedRoom = { bookingUnitId: 'bu_1', isDayTour: false, isReceipted: false, nights: [], unpriced: [], chargedNights: 0, totalNights: 2, chargedAmount: 0 };

// What GET …/rate-plans/price returns: the lines a real charge would post.
function priced(lines: [description: string, qty: number, unitPrice: number][], warning: string | null = null) {
  const full = lines.map(([description, qty, unitPrice]) => ({ description, qty, unitPrice, amount: Math.round(qty * unitPrice * 100) / 100 }));
  return { lines: full, total: full.reduce((sum, l) => sum + l.amount, 0), nights: [], warning };
}

const emptyPreview = {
  resort: {
    name: 'Lucky Waku Waku Beach Resort',
    address: '225 Caisip Blvd, Phase 3, San Diego, Lian, Batangas',
    cellNo: '09668294198',
    contactNo: '043-726-7198',
    website: 'www.luckywakuwakubeachresort.com',
    facebookUrl: 'Lucky Waku Waku Beach Resort',
    logo: null,
  },
  guest: { name: 'Roel Villagomez', address: null, contactNo: null, email: null },
  stay: { checkInDate: null, checkOutDate: null, nightsOfStay: null, nightsNotHeld: [] },
  lines: [] as { description: string; qty: number; unitPrice: number; amount: number }[],
  deductions: [] as { type: string; label: string; amount: number; sourcePaymentId?: string }[],
  grandTotal: 0,
  totalDeductions: 0,
  totalAmountDue: 0,
  outstandingBalance: 0,
  // Spec.md §13 decision 23 (2026-11-14): the cashier screen's hero
  // and totals bridge now read these straight from the server
  // (previewReceipt) rather than re-deriving them client-side —
  // every fixture below needs them, not just outstandingBalance.
  chargesTotal: 0,
  paymentsTotal: 0,
  discountsTotal: 0,
  amountDue: 0,
  billingNumberPreview: '83887-11142026-01',
  // Spec.md §13 decision 26 (2026-11-15): BillingPage.tsx reads
  // `.length` off this unconditionally — every fixture needs it, even
  // when there's no credit to show.
  availableCredit: [] as { paymentId: string; method: string; amount: number; submittedAt: string }[],
};

const previewWithRoomCharge = {
  ...emptyPreview,
  lines: [{ description: 'R01 room charge', qty: 2, unitPrice: 1100, amount: 2200 }],
  grandTotal: 2200,
  totalAmountDue: 2200,
  outstandingBalance: 2200,
  chargesTotal: 2200,
  amountDue: 2200,
};

const issuedReceipt = {
  id: 'receipt_1',
  nightsNotHeld: [],
  billingNumberFull: '83887-11042026-01',
  status: 'ISSUED',
  issuedAt: '2026-11-04T06:00:00.000Z',
  preparedByName: 'yssa',
  resort: emptyPreview.resort,
  guest: emptyPreview.guest,
  lines: [{ description: 'R01 room charge', qty: 2, unitPrice: 1100, amount: 2200 }],
  deductions: [],
  grandTotal: 2200,
  totalDeductions: 0,
  totalAmountDue: 2200,
  outstandingBalance: 2200,
};

describe('BillingPage', () => {
  // Re-plan, spec.md §13 decision 16: the folio is read-only here —
  // previewReceipt/issueReceipt build their lines from posted
  // FolioCharge rows, not a client-submitted array. Posting a room
  // charge (via the Rooms section's own button) is what makes the
  // preview non-empty, not typing a line directly.
  it('posts a room charge from the Rooms section, previews it, and issues a receipt — no client-typed lines anywhere', async () => {
    const user = userEvent.setup();
    let previewCallCount = 0;
    let postedRoomCharge = false;

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, { folioCharges: postedRoomCharge ? [{ id: 'charge_1', bookingId: 'booking_1', source: 'ROOM', description: 'R01 room charge', qty: 2, unitPrice: 1100, amount: 2200, status: 'POSTED' }] : [] });
      }
      if (url.endsWith('/bookings/booking_1/folio-charges') && init?.method === 'POST') {
        const body = JSON.parse(init.body as string);
        expect(body.source).toBe('ROOM');
        expect(body).not.toHaveProperty('unitPrice');
        expect(body).not.toHaveProperty('qty');
        expect(body).not.toHaveProperty('description');
        // Spec.md §13 decision 29: the cashier's rate-plan selection,
        // sent explicitly rather than inferred.
        expect(body.ratePlanId).toBe('plan_1');
        postedRoomCharge = true;
        return jsonResponse(201, { folioCharge: { id: 'charge_1', ...body, description: 'Couple B (R01)' } });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.includes('/bookings/booking_1/rate-plans/price')) {
        return jsonResponse(200, priced([['Couple B (R01)', 2, 1100]]));
      }
      if (url.includes('/bookings/booking_1/rate-plans')) {
        return jsonResponse(200, { ratePlans: [{ id: 'plan_1', name: 'Standard', uncoveredUnits: [] }], suggestedRatePlanId: 'plan_1' });
      }
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') {
        previewCallCount += 1;
        return jsonResponse(200, postedRoomCharge ? previewWithRoomCharge : emptyPreview);
      }
      if (url.endsWith('/bookings/booking_1/receipts') && init?.method === 'POST') {
        return jsonResponse(201, { receipt: issuedReceipt });
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Bill guest' })).toBeInTheDocument());
    await waitFor(() => expect(screen.getAllByText('Roel Villagomez').length).toBeGreaterThan(0));
    expect(previewCallCount).toBe(1);

    // Spec.md §13 decision 22: room actions live behind "Manage rooms"
    // now, not always on screen.
    await user.click(screen.getByRole('button', { name: 'Manage rooms' }));

    // Spec.md §13 decision 29: disabled until the rate-plan suggestion
    // (fetched async, the suggested plan pre-selected) resolves.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Charge room to folio' })).toBeEnabled());

    // Post the room charge — no unitPrice/qty field exists for this
    // action at all, since the server prices it automatically. Posting
    // auto-recomputes the preview (no separate "Update preview" click
    // needed).
    await user.click(screen.getByRole('button', { name: 'Charge room to folio' }));
    await waitFor(() => expect(postedRoomCharge).toBe(true));
    await waitFor(() => expect(previewCallCount).toBe(2));

    // Spec.md §13 decision 25: issuing now lives directly in "Current
    // charges" — no "Print Receipt" toggle, and no Billing No. field
    // to type (display-only, computed server-side).
    await waitFor(() => expect(screen.getAllByText('₱2,200.00').length).toBeGreaterThan(0));

    await user.clear(screen.getByLabelText('Prepared by'));
    await user.type(screen.getByLabelText('Prepared by'), 'yssa');
    await user.click(screen.getByRole('button', { name: 'Issue receipt' }));

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Receipt issued' })).toBeInTheDocument());
    expect(screen.getByText('83887-11042026-01')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'ACKNOWLEDGEMENT RECEIPT' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Print' })).toBeInTheDocument();
    expect(screen.getByText('Running Balance')).toBeInTheDocument();
  });

  // Spec.md §13 decision 52 (2026-12-21), client testing: the client
  // read "Amount due ₱0.00" with nothing posted as a settled bill, not
  // as "not charged yet" — the room charge is posted by hand from
  // Manage rooms, and the summary said nothing about the gap.
  it('says plainly on the summary that a room has not been charged, qualifies Amount due, and jumps to that room in Manage rooms', async () => {
    const user = userEvent.setup();
    // jsdom has no real layout engine, so scrollIntoView is unimplemented
    // — stub it so the click handler's own call doesn't throw.
    Element.prototype.scrollIntoView = vi.fn();

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: checkedInBooking });
      // No posted room charge at all — exactly the client's screenshot:
      // guest and room assigned, rate plan selected, nothing charged.
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, { folioCharges: [] });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.includes('/bookings/booking_1/rate-plans/price')) {
        return jsonResponse(200, priced([['Couple B (R01)', 2, 1100]]));
      }
      if (url.includes('/bookings/booking_1/rate-plans')) {
        return jsonResponse(200, { ratePlans: [{ id: 'plan_1', name: 'WEEKDAYS', uncoveredUnits: [] }], suggestedRatePlanId: 'plan_1' });
      }
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') {
        return jsonResponse(200, emptyPreview);
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Bill guest' })).toBeInTheDocument());

    // The summary's own notice, next to Amount due — names the count
    // and the room, not just "not charged."
    const notice = await screen.findByRole('button', { name: /1 room not yet charged — R01/ });
    expect(within(notice).getByText('Go to Manage rooms')).toBeInTheDocument();

    // The Amount due figure itself carries the same qualifier, so the
    // ₱0.00 right above it is never read alone as "settled."
    expect(screen.getByText('Not final — 1 room not yet charged')).toBeInTheDocument();

    // Information, not an error — warning colour, nothing disabled.
    expect(notice.className).toContain('border-warning-300');
    expect(notice.className).not.toContain('danger');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Clicking it is the actual jump: opens Manage rooms (closed by
    // default) with no extra step to find which of the five buttons
    // leads there.
    expect(screen.queryByRole('button', { name: 'Charge room to folio' })).not.toBeInTheDocument();
    await user.click(notice);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Charge room to folio' })).toBeInTheDocument());
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  });

  // Spec.md §13 decision 38 (2026-11-19, built 2026-11-26): day-tour
  // pricing and the extra-person line, both wired end to end through
  // the Manage Rooms screen.
  it('charges a day tour when selected, and shows the extra-person line and warning from the price preview before posting', async () => {
    const user = userEvent.setup();
    let lastFolioChargeBody: Record<string, unknown> | null = null;
    let lastPaxPatchBody: Record<string, unknown> | null = null;

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, { folioCharges: [] });
      }
      if (url.endsWith('/bookings/booking_1/folio-charges') && init?.method === 'POST') {
        lastFolioChargeBody = JSON.parse(init.body as string);
        return jsonResponse(201, { folioCharge: { id: 'charge_1', ...lastFolioChargeBody, description: 'Couple B (R01) — Day tour' } });
      }
      if (url.endsWith('/bookings/booking_1/units/bu_1/pax') && init?.method === 'PATCH') {
        lastPaxPatchBody = JSON.parse(init.body as string);
        return jsonResponse(200, { bookingUnit: { id: 'bu_1', ...lastPaxPatchBody } });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.includes('/bookings/booking_1/rate-plans/price')) {
        const params = new URL(url, 'http://localhost').searchParams;
        if (params.get('chargeType') === 'DAY_TOUR') {
          return jsonResponse(200, priced([['Couple B (R01) — Day tour', 1, 1200], ['Extra person × 2 guests — Couple B (R01)', 2, 299.99]]));
        }
        return jsonResponse(200, priced([['Couple B (R01)', 2, 1100], ['Extra person × 2 guests × 2 nights — Couple B (R01)', 4, 299.99]]));
      }
      if (url.includes('/bookings/booking_1/rate-plans')) {
        return jsonResponse(200, { ratePlans: [{ id: 'plan_1', name: 'Standard', uncoveredUnits: [] }], suggestedRatePlanId: 'plan_1' });
      }
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') {
        return jsonResponse(200, emptyPreview);
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Bill guest' })).toBeInTheDocument());
    await waitFor(() => expect(screen.getAllByText('Roel Villagomez').length).toBeGreaterThan(0));
    await user.click(screen.getByRole('button', { name: 'Manage rooms' }));

    // Default is Overnight — the extra-person preview from the mock
    // above renders once the plan/preview resolve.
    await waitFor(() => expect(screen.getByText(/Extra person × 2/)).toBeInTheDocument());

    // Set the guest count — saved on blur, via the pax PATCH endpoint.
    const guestsInput = screen.getByLabelText('Guests (for extra-person billing)');
    await user.clear(guestsInput);
    await user.type(guestsInput, '4');
    await user.tab();
    await waitFor(() => expect(lastPaxPatchBody).toEqual({ pax: 4 }));

    // Switch to Day tour — extra-person billing applies there too now
    // (client decision, 2026-11-26), charged once rather than per
    // night; the guest-count field stays visible, and the preview
    // updates to the day-tour mock's own extra-person line.
    await user.selectOptions(screen.getByLabelText('Overnight / Day tour'), 'DAY_TOUR');
    await waitFor(() => expect(screen.getByText(/Extra person × 2 guests — Couple B/)).toBeInTheDocument());
    expect(screen.getByLabelText('Guests (for extra-person billing)')).toBeInTheDocument();

    await waitFor(() => expect(screen.getByRole('button', { name: 'Charge room to folio' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Charge room to folio' }));

    await waitFor(() => expect(lastFolioChargeBody).toMatchObject({ source: 'ROOM', chargeType: 'DAY_TOUR' }));
  });

  // Spec.md §13 decision 38: "never block, never silent" — the warning
  // renders as a plain note beside the room's own price preview, and
  // never disables Charge room to folio.
  it('shows the non-blocking over-capacity warning without disabling the charge button', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, { folioCharges: [] });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.includes('/bookings/booking_1/rate-plans/price')) {
        return jsonResponse(200, priced([['Couple B (R01)', 2, 1100]], "2 guests over capacity weren't billed — no extra-person rate set for Couple B under Standard"));
      }
      if (url.includes('/bookings/booking_1/rate-plans')) {
        return jsonResponse(200, { ratePlans: [{ id: 'plan_1', name: 'Standard', uncoveredUnits: [] }], suggestedRatePlanId: 'plan_1' });
      }
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') {
        return jsonResponse(200, emptyPreview);
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Bill guest' })).toBeInTheDocument());
    await waitFor(() => expect(screen.getAllByText('Roel Villagomez').length).toBeGreaterThan(0));
    await user.click(screen.getByRole('button', { name: 'Manage rooms' }));

    await waitFor(() => expect(screen.getByText(/2 guests over capacity weren't billed/)).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Charge room to folio' })).toBeEnabled();
  });

  // Flagged in decision 44 as a shared bug with CashierPage's own
  // "no rooms Ready" picker, fixed here (2026-11-26): both the Move-to
  // and Assign-another-room pickers used to render an unexplained empty
  // "Select…" with every room Dirty, read as broken rather than correct.
  it("explains plainly when no rooms are Ready, in both Move-to and Assign-another-room pickers", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, { folioCharges: [] });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.includes('/bookings/booking_1/rate-plans/price')) {
        return jsonResponse(200, priced([['Couple B (R01)', 2, 1100]]));
      }
      if (url.includes('/bookings/booking_1/rate-plans')) {
        return jsonResponse(200, { ratePlans: [{ id: 'plan_1', name: 'Standard', uncoveredUnits: [] }], suggestedRatePlanId: 'plan_1' });
      }
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') {
        return jsonResponse(200, emptyPreview);
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Bill guest' })).toBeInTheDocument());
    await waitFor(() => expect(screen.getAllByText('Roel Villagomez').length).toBeGreaterThan(0));
    await user.click(screen.getByRole('button', { name: 'Manage rooms' }));

    // Assign-another-room's own empty state, always visible on this panel.
    expect(screen.getAllByText(/No rooms are currently Ready/).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('link', { name: 'Units' })[0]).toHaveAttribute('href', '/units');

    // Move-to's own, only once "Move" is opened for a room.
    await user.click(screen.getByRole('button', { name: 'Move' }));
    expect(screen.getAllByText(/No rooms are currently Ready/).length).toBe(2);
  });

  // Bug caught in review, 2026-11-06 (spec.md §13 decision 16): a 422
  // from this action used to set chargeError, rendered in the Folio
  // section — but the trigger button lives in the Rooms section, which
  // renders roomActionError. The error was invisible where the cashier
  // was actually looking, so the button looked dead.
  it('shows a failed room-charge error in the Rooms section, not the Folio section', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, { folioCharges: [] });
      }
      if (url.endsWith('/bookings/booking_1/folio-charges') && init?.method === 'POST') {
        return jsonResponse(422, { error: { code: 'ROOM_CHECKOUT_DATE_REQUIRED', message: 'Supply a checkout date to price this room.' } });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.includes('/bookings/booking_1/rate-plans/price')) {
        return jsonResponse(200, priced([['Couple B (R01)', 2, 1100]]));
      }
      if (url.includes('/bookings/booking_1/rate-plans')) {
        return jsonResponse(200, { ratePlans: [{ id: 'plan_1', name: 'Standard', uncoveredUnits: [] }], suggestedRatePlanId: 'plan_1' });
      }
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') {
        return jsonResponse(200, emptyPreview);
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Manage rooms' })).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Manage rooms' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Charge room to folio' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Charge room to folio' }));

    const errorText = await screen.findByText('Supply a checkout date to price this room.');
    // The error renders inside the Manage rooms section (where "Move"
    // lives), not the Charges section (where "Post charge" lives).
    const roomsSection = screen.getByText('Move').closest('section');
    expect(roomsSection).toContainElement(errorText);
  });

  // Item 2's frontend coverage: a walk-up room (occupiedTo still null —
  // never priced) must show the checkout-date field, disable the
  // charge button until it's filled, and send it in the request body.
  it('shows a checkout-date field for a walk-up room (occupiedTo still null) and sends it when charging', async () => {
    const user = userEvent.setup();
    let postedBody: Record<string, unknown> | null = null;
    const walkUpBooking = {
      ...checkedInBooking,
      units: [
        {
          id: 'bu_1',
          unitId: 'unit_1',
          releasedAt: null,
          occupiedTo: null,
          unit: { id: 'unit_1', code: 'R01', name: 'Room 1', status: 'OCCUPIED', unitTypeName: 'Couple B' },
        },
      ],
    };
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: walkUpBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, { folioCharges: [] });
      }
      if (url.endsWith('/bookings/booking_1/folio-charges') && init?.method === 'POST') {
        postedBody = JSON.parse(init.body as string);
        return jsonResponse(201, { folioCharge: { id: 'charge_1', ...postedBody, description: 'Couple B (R01)' } });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.includes('/bookings/booking_1/rate-plans/price')) {
        return jsonResponse(200, priced([['Couple B (R01)', 2, 1100]]));
      }
      if (url.includes('/bookings/booking_1/rate-plans')) {
        return jsonResponse(200, { ratePlans: [{ id: 'plan_1', name: 'Standard', uncoveredUnits: [] }], suggestedRatePlanId: 'plan_1' });
      }
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') {
        return jsonResponse(200, emptyPreview);
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Manage rooms' })).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Manage rooms' }));
    await waitFor(() => expect(screen.getByLabelText('Checkout date (walk-up — not on file)')).toBeInTheDocument());
    // Spec.md §13 decision 29: disabled for two independent reasons now
    // — the missing checkout date (still true here) and no rate plan
    // selected yet. Wait for the plan to resolve before asserting the
    // date is still the blocker this test is actually about.
    await waitFor(() => expect(screen.getAllByText('Standard').length).toBeGreaterThan(0));
    expect(screen.getByRole('button', { name: 'Charge room to folio' })).toBeDisabled();

    await user.type(screen.getByLabelText('Checkout date (walk-up — not on file)'), '2026-11-12');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Charge room to folio' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Charge room to folio' }));

    await waitFor(() => expect(postedBody).toMatchObject({ checkOutDate: '2026-11-12', ratePlanId: 'plan_1' }));
  });

  // Spec.md §13 decision 53 (2026-12-21): the picker itself — prominent,
  // near the header's own "Amount due," reflecting the booking's own
  // stored plan (not a local pick), with the suggestion shown as a hint
  // only while nothing is stored yet, and changing it going through the
  // real switch endpoint, atomically re-pricing the booking.
  it('shows the rate plan picker reflecting the booking\'s own stored plan, and switches it through the real endpoint', async () => {
    let switchBody: Record<string, unknown> | null = null;
    let getBookingCallCount = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) {
        getBookingCallCount += 1;
        return jsonResponse(200, { booking: getBookingCallCount === 1 ? checkedInBooking : { ...checkedInBooking, ratePlanId: 'plan_xmas' } });
      }
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, { folioCharges: [] });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.includes('/bookings/booking_1/rate-plans/price')) return jsonResponse(200, priced([['Couple B (R01)', 2, 2500]]));
      if (url.endsWith('/bookings/booking_1/rate-plan') && init?.method === 'PATCH') {
        switchBody = JSON.parse(init.body as string);
        return jsonResponse(200, {
          ratePlanId: 'plan_xmas',
          ratePlanName: 'December Xmas',
          oldTotal: 2200,
          newTotal: 5000,
          changes: [{ bookingUnitId: 'bu_1', unitCode: 'R01', oldAmount: 2200, newAmount: 5000, newlyCharged: false }],
          notices: [],
        });
      }
      if (url.includes('/bookings/booking_1/rate-plans')) {
        return jsonResponse(200, {
          ratePlans: [
            { id: 'plan_1', name: 'Standard', uncoveredUnits: [] },
            { id: 'plan_xmas', name: 'December Xmas', uncoveredUnits: [] },
          ],
          suggestedRatePlanId: 'plan_xmas',
        });
      }
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') return jsonResponse(200, emptyPreview);
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    // Renders beside "Amount due," inside the same hero card — not
    // behind "Manage rooms". checkedInBooking's own ratePlanId
    // ('plan_1') is reflected, not the suggestion ('plan_xmas') —
    // nothing here silently overrides a real stored value.
    await waitFor(() => expect(screen.getByText('Rate plan')).toBeInTheDocument());
    const select = screen.getByLabelText('Rate plan') as HTMLSelectElement;
    expect(select.value).toBe('plan_1');
    expect(screen.queryByText(/Suggested:/)).not.toBeInTheDocument();

    await userEvent.setup().selectOptions(select, 'plan_xmas');

    // The real switch call, not a local setState.
    await waitFor(() => expect(switchBody).toEqual({ ratePlanId: 'plan_xmas', chargeTypes: {}, allNights: false }));
    // Client's own instruction: show what changed, old total -> new
    // total, rather than silently swapping the numbers under them.
    await waitFor(() => expect(screen.getByText('Re-priced under December Xmas')).toBeInTheDocument());
    expect(screen.getAllByText(/₱2,200.00/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/₱5,000.00/).length).toBeGreaterThan(0);
    // Refetches the booking, so the picker now reflects the switch.
    await waitFor(() => expect(select.value).toBe('plan_xmas'));
  });

  // Decision 54.
  function mockSwitchPage(opts: { switchResult?: Record<string, unknown>; addResult?: Record<string, unknown>; resortSold?: string; onAdd?: (body: unknown) => void }) {
    let posted = false;
    const roomCharge = { id: 'c1', bookingId: 'booking_1', source: 'ROOM', sourceId: 'bu_1', chargeType: 'DAY_TOUR', parentChargeId: null, description: 'R01', qty: 2, unitPrice: 2500, amount: 5000, status: 'POSTED', overrides: [], hasBeenReceipted: false };
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units')) return jsonResponse(200, { units: [{ id: 'unit_2', code: 'R02', name: 'Room 2', type: 'ROOM', status: 'READY' }] });
      if (url.endsWith('/add-unit')) {
        posted = true;
        opts.onAdd?.(JSON.parse(init!.body as string));
        if (opts.resortSold && !(init!.body as string).includes('confirmResortSold')) {
          return jsonResponse(409, { error: { code: 'RESORT_SOLD', message: opts.resortSold } });
        }
        return jsonResponse(200, opts.addResult);
      }
      if (url.endsWith('/rate-plan')) {
        posted = true;
        return jsonResponse(200, { ratePlanId: 'plan_xmas', ratePlanName: 'December Xmas', ...opts.switchResult });
      }
      if (url.endsWith('/bookings/booking_1')) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [posted || opts.addResult ? { ...unchargedRoom, isDayTour: true, chargedAmount: 5000 } : unchargedRoom] });
      if (url.endsWith('/folio-charges')) return jsonResponse(200, { folioCharges: posted || opts.addResult ? [roomCharge] : [] });
      if (url.endsWith('/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.includes('/rate-plans/price')) return jsonResponse(200, priced([['Couple B (R01)', 2, 2500]]));
      if (url.endsWith('/rate-plans')) {
        return jsonResponse(200, { ratePlans: [{ id: 'plan_1', name: 'Standard', uncoveredUnits: [] }, { id: 'plan_xmas', name: 'December Xmas', uncoveredUnits: [] }], suggestedRatePlanId: null });
      }
      if (url.endsWith('/receipts/preview')) return jsonResponse(200, emptyPreview);
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    }));
    window.history.pushState({}, '', '/billing/booking_1');
    render(<App />);
  }

  it('says no charges changed, without a ₱0.00 → ₱0.00 line, when a switch touched nothing', async () => {
    mockSwitchPage({ switchResult: { oldTotal: 0, newTotal: 0, changes: [], notices: [{ unitCode: 'R01', message: 'Not charged yet — enter its checkout date in Manage rooms.' }] } });
    await userEvent.setup().selectOptions(await screen.findByLabelText('Rate plan'), 'plan_xmas');
    expect(await screen.findByText('Rate plan set to December Xmas. No room charges changed.')).toBeInTheDocument();
    expect(screen.queryByText(/→/)).not.toBeInTheDocument();
    expect(screen.getByText(/enter its checkout date in Manage rooms/)).toBeInTheDocument();
  });

  it('shows a room the switch charged, and stops calling it uncharged', async () => {
    mockSwitchPage({ switchResult: { oldTotal: 0, newTotal: 5000, changes: [{ bookingUnitId: 'bu_1', unitCode: 'R01', oldAmount: 0, newAmount: 5000, newlyCharged: true }], notices: [] } });
    const select = await screen.findByLabelText('Rate plan');
    expect(screen.getByText(/room not yet charged — R01/)).toBeInTheDocument();
    await userEvent.setup().selectOptions(select, 'plan_xmas');
    expect(await screen.findByText('Charged under December Xmas')).toBeInTheDocument();
    expect(screen.getByText('R01: charged ₱5,000.00')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(/not yet charged — R01/)).not.toBeInTheDocument());
  });

  it('adds a room with its guest count, following how the booking is already charged, and shows any notice', async () => {
    const user = userEvent.setup();
    let body: unknown = null;
    mockSwitchPage({ addResult: { booking: {}, roomChargeNotices: [{ unitCode: 'R02', message: 'Not charged yet — why.' }] }, onAdd: (b) => (body = b) });
    await user.click(await screen.findByRole('button', { name: 'Manage rooms' }));
    await waitFor(() => expect(screen.getByLabelText('Charge added room as')).toHaveValue('DAY_TOUR'));
    await user.selectOptions(screen.getByLabelText('Assign another room to this booking (Ready only)'), 'unit_2');
    await user.type(screen.getByLabelText('Guests in this room'), '4');
    await user.click(screen.getByRole('button', { name: 'Assign room' }));
    await waitFor(() => expect(body).toEqual({ unitId: 'unit_2', pax: 4, chargeType: 'DAY_TOUR' }));
    expect(await screen.findByText(/is now on this booking\. Not charged yet — why\./)).toBeInTheDocument();
  });

  it('asks before adding a room while somebody has the whole resort, and drops the question when the room changes', async () => {
    const user = userEvent.setup();
    const bodies: unknown[] = [];
    mockSwitchPage({ resortSold: 'Santos (X-1) has the whole resort.', addResult: { booking: {}, roomChargeNotices: [] }, onAdd: (b) => bodies.push(b) });
    await user.click(await screen.findByRole('button', { name: 'Manage rooms' }));
    const room = screen.getByLabelText('Assign another room to this booking (Ready only)');
    await user.selectOptions(room, 'unit_2');
    await user.click(screen.getByRole('button', { name: 'Assign room' }));
    expect(await screen.findByText('Santos (X-1) has the whole resort.')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Guests in this room'), '3');
    expect(screen.queryByText('Santos (X-1) has the whole resort.')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Assign room' }));
    await user.click(await screen.findByRole('button', { name: 'Assign room anyway' }));
    expect(await screen.findByText(/is now on this booking/)).toBeInTheDocument();
    expect(bodies).toHaveLength(3);
    expect(bodies[2]).toMatchObject({ unitId: 'unit_2', pax: 3, confirmResortSold: true });
  });

  // Decision 55.
  function mockMovePage(respond: (body: Record<string, unknown>) => Promise<Response>, charge: Record<string, unknown> = {}) {
    const released: string[] = [];
    vi.stubGlobal('confirm', () => true);
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units')) return jsonResponse(200, { units: [{ id: 'unit_2', code: 'R02', name: 'Room 2', type: 'ROOM', status: 'READY' }] });
      if (url.endsWith('/move-unit')) return respond(JSON.parse(init!.body as string));
      if (url.endsWith('/use-plan-price')) {
        released.push(url);
        return jsonResponse(200, { folioCharge: {} });
      }
      if (url.endsWith('/bookings/booking_1')) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [{ ...unchargedRoom, chargedNights: 3, totalNights: 3, chargedAmount: 3000 }] });
      if (url.endsWith('/folio-charges')) {
        const overrides = [
          { id: 'o1', previousUnitPrice: 1500, previousAmount: 4500, newUnitPrice: 1000, newAmount: 3000, reason: 'x', releasedToPlan: false, overriddenAt: '2026-12-22' },
          ...(released.length > 0 ? [{ id: 'o2', previousUnitPrice: 1000, previousAmount: 3000, newUnitPrice: 1500, newAmount: 4500, reason: 'y', releasedToPlan: true, overriddenAt: '2026-12-22' }] : []),
        ];
        return jsonResponse(200, { folioCharges: [{ id: 'c1', bookingId: 'booking_1', source: 'ROOM', sourceId: 'bu_1', chargeType: 'OVERNIGHT', parentChargeId: null, description: 'Standard Room (R01)', qty: 3, unitPrice: 1000, amount: 3000, status: 'POSTED', overrides, hasBeenReceipted: false, ...charge }] });
      }
      if (url.endsWith('/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.endsWith('/rate-plans')) return jsonResponse(200, { ratePlans: [{ id: 'plan_1', name: 'Standard', uncoveredUnits: [] }], suggestedRatePlanId: null });
      if (url.endsWith('/receipts/preview')) return jsonResponse(200, emptyPreview);
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    }));
    window.history.pushState({}, '', '/billing/booking_1');
    render(<App />);
    return released;
  }

  async function startMove(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('button', { name: 'Manage rooms' }));
    await user.click(await screen.findByRole('button', { name: 'Move' }));
    await user.selectOptions(screen.getByLabelText('Move to (Ready only)'), 'unit_2');
    await user.click(screen.getByRole('button', { name: 'Move guest' }));
  }

  it('shows the split before moving a guest, and only sends confirmSplit after the cashier confirms', async () => {
    const user = userEvent.setup();
    const bodies: Record<string, unknown>[] = [];
    mockMovePage((body) => {
      bodies.push(body);
      if (body.confirmSplit) return jsonResponse(200, { roomChargeNotices: [] });
      return jsonResponse(409, { error: { code: 'ROOM_MOVE_SPLIT', message: 'm', details: {
        from: { unitCode: 'R01', oldNights: 3, newNights: 1, oldAmount: 6300, newAmount: 2100 },
        to: { unitCode: 'R02', nights: 2, amount: 4200 }, isDayTour: false, oldTotal: 6300, newTotal: 6300, notes: [],
      } } });
    });
    await startMove(user);
    const box = await screen.findByText('This move changes the bill');
    expect(box.parentElement).toHaveTextContent('R01: 3 nights → 1 night, ₱6,300.00 → ₱2,100.00');
    expect(box.parentElement).toHaveTextContent('R02: 2 nights, ₱4,200.00');
    expect(bodies[0]).not.toHaveProperty('confirmSplit');
    await user.click(screen.getByRole('button', { name: 'Confirm move' }));
    await waitFor(() => expect(bodies[1]).toMatchObject({ toUnitId: 'unit_2', confirmSplit: true }));
    await waitFor(() => expect(screen.queryByText('This move changes the bill')).not.toBeInTheDocument());
  });

  it('stops on a receipted room and moves without correcting only when the cashier says so', async () => {
    const user = userEvent.setup();
    const bodies: Record<string, unknown>[] = [];
    mockMovePage((body) => {
      bodies.push(body);
      if (body.moveWithoutSplit) return jsonResponse(200, { roomChargeNotices: [{ unitCode: 'R02', message: 'Not charged — add a discount.' }] });
      return jsonResponse(409, { error: { code: 'ROOM_MOVE_RECEIPTED', message: 'R01 is already receipted for 3 nights.' } });
    });
    await startMove(user);
    expect(await screen.findByText('R01 is already receipted for 3 nights.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm move' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Move without correcting the charge' }));
    expect(await screen.findByText(/add a discount/)).toBeInTheDocument();
    expect(bodies[1]).not.toHaveProperty('confirmSplit');
  });

  it('offers "Use plan price" only while a manual price is in force', async () => {
    const user = userEvent.setup();
    const released = mockMovePage(() => jsonResponse(500, {}));
    await user.click((await screen.findAllByRole('button', { name: 'Use plan price' }))[0]!);
    await waitFor(() => expect(released).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Use plan price' })).not.toBeInTheDocument());
    expect(screen.queryByText(/Overridden/)).not.toBeInTheDocument();
  });

  // Decision 58: every night at its own rate.
  describe('nights', () => {
    const night = (date: string, ratePlanName: string, unitPrice: number, extra: Record<string, unknown> = {}) => ({
      date, ratePlanId: ratePlanName === 'Standard' ? 'plan_1' : 'plan_we', ratePlanName, isPicked: false, unitPrice, planUnitPrice: unitPrice, isManual: false,
      extraGuests: 0, extraPersonRate: null, status: 'charged', tiedWith: [], ...extra,
    });
    const threeNights = {
      ...unchargedRoom, chargedNights: 2, totalNights: 3, chargedAmount: 3500,
      nights: [
        night('2026-12-24', 'Standard', 1500),
        night('2026-12-25', 'Weekend', 2000, { tiedWith: ['Old weekend'], extraGuests: 2, extraPersonRate: 300 }),
      ],
      unpriced: [{ date: '2026-12-26', reason: '"Christmas" has no rate set for R01.' }],
    };

    function openRooms(room: Record<string, unknown>, handle: (url: string, method: string, body: Record<string, unknown>) => Promise<Response> | undefined = () => undefined) {
      const calls: { url: string; method: string; body: Record<string, unknown> }[] = [];
      vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = (typeof input === 'string' ? input : input.toString()).replace(/^.*\/api\/v1/, '');
        const method = init?.method ?? 'GET';
        if (method !== 'GET' && !url.endsWith('/receipts/preview')) {
          const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
          calls.push({ url, method, body });
          return handle(url, method, body) ?? jsonResponse(200, {});
        }
        if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
        if (url.endsWith('/units')) return jsonResponse(200, { units: [] });
        if (url.endsWith('/bookings/booking_1')) return jsonResponse(200, { booking: checkedInBooking });
        if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [room] });
        if (url.endsWith('/folio-charges')) return jsonResponse(200, { folioCharges: [] });
        if (url.endsWith('/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
        if (url.endsWith('/rate-plans')) {
          return jsonResponse(200, { ratePlans: [{ id: 'plan_1', name: 'Standard', uncoveredUnits: [] }, { id: 'plan_we', name: 'Weekend', uncoveredUnits: [] }], suggestedRatePlanId: null });
        }
        if (url.endsWith('/receipts/preview')) return jsonResponse(200, emptyPreview);
        return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
      }));
      window.history.pushState({}, '', '/billing/booking_1');
      render(<App />);
      return calls;
    }
    const manageRooms = async (user: ReturnType<typeof userEvent.setup>) => user.click(await screen.findByRole('button', { name: 'Manage rooms' }));

    it('shows each night with its plan, price, extra guests, any tie, and why one is not charged', async () => {
      const user = userEvent.setup();
      const calls = openRooms(threeNights);
      expect(await screen.findByRole('button', { name: /1 room not fully charged — R01 \(2 of 3 nights charged\)/ })).toBeInTheDocument();
      await manageRooms(user);
      const rows = within(await screen.findByRole('list', { name: 'Nights' })).getAllByRole('listitem');
      expect(rows[0]).toHaveTextContent('Thu, Dec 24Standard₱1,500.00Charged');
      expect(rows[1]).toHaveTextContent('Fri, Dec 25Weekend · 2 extra × ₱300.00');
      expect(rows[1]).toHaveTextContent('Old weekend also covers this night. Weekend was used because it is newer.');
      expect(rows[2]).toHaveTextContent('"Christmas" has no rate set for R01.Not charged');
      await user.click(screen.getByRole('button', { name: 'Charge remaining nights' }));
      await waitFor(() => expect(calls).toHaveLength(1));
      expect(calls[0]).toMatchObject({ method: 'POST', url: '/bookings/booking_1/folio-charges', body: { sourceId: 'bu_1', ratePlanId: 'plan_1' } });
    });

    it('changes one night to another plan, a typed price with a reason, or back to automatic', async () => {
      const user = userEvent.setup();
      const calls = openRooms({ ...threeNights, nights: [night('2026-12-24', 'Standard', 900, { isManual: true, planUnitPrice: 1500 }), night('2026-12-26', 'Weekend', 2000, { status: 'receipted' })], unpriced: [] });
      await manageRooms(user);
      expect(await screen.findByText(/plan price ₱1,500\.00/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Change rate for Sat, Dec 26' })).not.toBeInTheDocument();

      const change = () => user.click(screen.getByRole('button', { name: 'Change rate for Thu, Dec 24' }));
      await change();
      await user.selectOptions(screen.getByLabelText('Rate plan for this night'), 'plan_we');
      await user.click(screen.getByRole('button', { name: 'Use this plan' }));
      await waitFor(() => expect(calls).toHaveLength(1));

      await change();
      await user.type(screen.getByLabelText('Or type a price (₱)'), '800');
      expect(screen.getByRole('button', { name: 'Set price' })).toBeDisabled();
      await user.type(screen.getByLabelText('Reason'), 'Regular');
      await user.click(screen.getByRole('button', { name: 'Set price' }));
      await waitFor(() => expect(calls).toHaveLength(2));

      await change();
      await user.click(screen.getByRole('button', { name: 'Use automatic rate' }));
      await waitFor(() => expect(calls).toHaveLength(3));
      expect(calls.map((c) => c.body)).toEqual([{ kind: 'PLAN', ratePlanId: 'plan_we' }, { kind: 'PRICE', unitPrice: 800, reason: 'Regular' }, { kind: 'AUTO' }]);
      expect(calls[0]!.url).toBe('/bookings/booking_1/units/bu_1/nights/2026-12-24');
    });

    it('says how many nights the booking\'s plan prices, and can use it for all of them', async () => {
      const user = userEvent.setup();
      const calls = openRooms(threeNights, () => jsonResponse(200, { ratePlanId: 'plan_1', ratePlanName: 'Standard', oldTotal: 0, newTotal: 0, changes: [], notices: [], planNights: 2, totalNights: 2 }));
      expect(await screen.findByText(/Prices 1 of 2 nights/)).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Use this plan for all nights' }));
      await waitFor(() => expect(calls[0]?.body).toEqual({ ratePlanId: 'plan_1', chargeTypes: {}, allNights: true }));
    });

    it('shows what a new checkout date does to the bill before saving it', async () => {
      const user = userEvent.setup();
      const calls = openRooms(threeNights, (_url, _method, body) =>
        body.confirm
          ? jsonResponse(200, { roomChargeNotices: [{ unitCode: 'R01', message: '1 night not charged yet — why.' }], outcome: { unitCode: 'R01', oldCheckOut: '2026-12-26', newCheckOut: '2026-12-28', isCharged: true, billing: { oldNights: 2, newNights: 4, oldAmount: 3000, newAmount: 7000 } } })
          : jsonResponse(409, { error: { code: 'STAY_CHANGE', message: 'm', details: {
              unitCode: 'R01', oldNights: 2, newNights: 4, oldAmount: 3000, newAmount: 7000,
              added: [{ description: 'Couple B (R01) — Weekend', qty: 2, unitPrice: 2000, amount: 4000 }], notes: ['A note.'],
            } } }),
      );
      await manageRooms(user);
      await user.click(await screen.findByRole('button', { name: 'Change checkout date' }));
      fireEvent.change(screen.getByLabelText('New checkout date'), { target: { value: '2026-12-28' } });
      await user.click(screen.getByRole('button', { name: 'Change date' }));
      const box = await screen.findByRole('alert');
      expect(box).toHaveTextContent('R01: 2 nights → 4 nights, ₱3,000.00 → ₱7,000.00');
      expect(box).toHaveTextContent('+ Couple B (R01) — Weekend: 2 × ₱2,000.00 = ₱4,000.00');
      expect(box).toHaveTextContent('A note.');
      await user.click(screen.getByRole('button', { name: 'Confirm new date' }));
      expect(await screen.findByText('R01 now checks out Mon, Dec 28 (last night Sun, Dec 27). 2 nights → 4 nights, ₱3,000.00 → ₱7,000.00. 1 night not charged yet — why.')).toBeInTheDocument();
      expect(calls.map((c) => c.body)).toEqual([{ checkOutDate: '2026-12-28', confirm: false }, { checkOutDate: '2026-12-28', confirm: true }]);
    });

    // Decision 81.
    it('asks before a new checkout date reaches nights somebody has the whole resort', async () => {
      const user = userEvent.setup();
      const calls = openRooms(threeNights, (_url, _method, body) =>
        body.confirm
          ? jsonResponse(200, { roomChargeNotices: [], outcome: { unitCode: 'R01', oldCheckOut: '2026-12-25', newCheckOut: '2026-12-26', isCharged: false, billing: null } })
          : jsonResponse(409, { error: { code: 'RESORT_SOLD', message: 'Santos (X-1) has the whole resort.' } }),
      );
      await manageRooms(user);
      await user.click(await screen.findByRole('button', { name: 'Change checkout date' }));
      fireEvent.change(screen.getByLabelText('New checkout date'), { target: { value: '2026-12-26' } });
      await user.click(screen.getByRole('button', { name: 'Change date' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('Santos (X-1) has the whole resort.');
      await user.click(screen.getByRole('button', { name: 'Change date anyway' }));
      expect(await screen.findByText(/R01 now checks out Sat, Dec 26/)).toBeInTheDocument();
      expect(screen.queryByText('Santos (X-1) has the whole resort.')).toBeNull();
      expect(calls.map((c) => (c.body as { confirm: boolean }).confirm)).toEqual([false, true]);
    });

    // A click on this button used to be able to end in nothing at all
    // (decision 72). Each way it can end must say something, right here.
    describe('changing a checkout date always says what happened', () => {
      const base = { unitCode: 'R01', oldCheckOut: '2026-11-12', newCheckOut: '2026-11-14', isCharged: true, billing: null };
      const answer = (outcome: object) => () => jsonResponse(200, { roomChargeNotices: [], outcome: { ...base, ...outcome } });
      it.each<[string, () => Promise<Response>, string]>([
        ['the date it already has', answer({ newCheckOut: '2026-11-12' }), 'R01 already checks out Thu, Nov 12 (last night Wed, Nov 11), so the date was not changed.'],
        ['a room not charged yet', answer({ isCharged: false }), 'R01 now checks out Sat, Nov 14 (last night Fri, Nov 13). Nothing is charged yet, so there was nothing to re-price.'],
        ['a charged room whose total stays', answer({}), 'R01 now checks out Sat, Nov 14 (last night Fri, Nov 13). The total did not change.'],
        ['a refusal', () => jsonResponse(409, { error: { code: 'ALREADY_RECEIPTED', message: 'Void that receipt first.' } }), 'Void that receipt first.'],
        ['a confirmation with no numbers', () => jsonResponse(409, { error: { code: 'STAY_CHANGE', message: 'Confirm to change it.' } }), 'Confirm to change it.'],
        ['no connection', () => Promise.reject(new TypeError('offline')), 'The server could not be reached, so the checkout date may not have changed. Check it above before trying again.'],
      ])('%s', async (_name, reply, message) => {
        const user = userEvent.setup();
        openRooms(threeNights, reply);
        await manageRooms(user);
        expect(await screen.findByText('Checks out Thu, Nov 12 (last night Wed, Nov 11)')).toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: 'Change checkout date' }));
        expect(screen.getByLabelText('New checkout date')).toHaveValue('2026-11-12');
        await user.click(screen.getByRole('button', { name: 'Change date' }));
        expect(await screen.findByText(message)).toBeInTheDocument();
        // Still there, not flashed: it goes only when closed or changed.
        expect(screen.getByLabelText('New checkout date')).toBeInTheDocument();
      });

      it('an empty or half-typed date', async () => {
        const user = userEvent.setup();
        const calls = openRooms(threeNights);
        await manageRooms(user);
        await user.click(await screen.findByRole('button', { name: 'Change checkout date' }));
        fireEvent.change(screen.getByLabelText('New checkout date'), { target: { value: '' } });
        await user.click(screen.getByRole('button', { name: 'Change date' }));
        expect(screen.getByRole('alert')).toHaveTextContent('Enter the full checkout date: month, day and year.');
        expect(calls).toHaveLength(0);
      });
    });
  });

  // Spec.md §13 decision 53: a legacy booking with no stored plan yet
  // shows the suggestion as a hint only — never silently applied.
  it('shows the suggestion as a hint, never auto-applied, when the booking has no stored plan yet', async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: { ...checkedInBooking, ratePlanId: null } });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, { folioCharges: [] });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.includes('/bookings/booking_1/rate-plans')) {
        return jsonResponse(200, {
          ratePlans: [
            { id: 'plan_1', name: 'Standard', uncoveredUnits: [] },
            { id: 'plan_xmas', name: 'December Xmas', uncoveredUnits: [] },
          ],
          suggestedRatePlanId: 'plan_xmas',
        });
      }
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') return jsonResponse(200, emptyPreview);
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    await waitFor(() => expect(screen.getByText('Rate plan')).toBeInTheDocument());
    const select = screen.getByLabelText('Rate plan') as HTMLSelectElement;
    expect(select.value).toBe('');
    expect(screen.getByText('Suggested: December Xmas')).toBeInTheDocument();
  });

  // Spec.md §13 decision 31 (2026-11-16): the Rooms-section rate-
  // visibility fix — rate, nights, and amount before the charge is
  // posted, from the same pricing function the real charge uses.
  it('shows rate × nights = amount in Manage rooms before charging, for the currently selected plan', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, { folioCharges: [] });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.includes('/bookings/booking_1/rate-plans/price')) return jsonResponse(200, priced([['Couple B (R01)', 2, 1500]]));
      if (url.includes('/bookings/booking_1/rate-plans')) {
        return jsonResponse(200, { ratePlans: [{ id: 'plan_1', name: 'Standard', uncoveredUnits: [] }], suggestedRatePlanId: 'plan_1' });
      }
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') return jsonResponse(200, emptyPreview);
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Manage rooms' })).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Manage rooms' }));

    await waitFor(() => expect(screen.getAllByText(/₱1,500\.00 × 2 = ₱3,000\.00/).length).toBeGreaterThan(0));
    expect(screen.getByText('Total ₱3,000.00')).toBeInTheDocument();
  });

  // Spec.md §13 decision 30/31: the client's own "fail loudly" failure
  // modes, surfaced where the cashier is already looking — inside
  // Manage rooms, next to the room being priced — not only after a
  // failed POST.
  it('surfaces RATE_PLAN_RATE_MISSING inline in Manage rooms when previewing the price', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, { folioCharges: [] });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.includes('/bookings/booking_1/rate-plans/price')) {
        return jsonResponse(422, {
          error: { code: 'RATE_PLAN_RATE_MISSING', message: '"Standard" has no rate set for this room type yet — set one in Rate Plans before charging a room under it.' },
        });
      }
      if (url.includes('/bookings/booking_1/rate-plans')) {
        return jsonResponse(200, { ratePlans: [{ id: 'plan_1', name: 'Standard', uncoveredUnits: [] }], suggestedRatePlanId: 'plan_1' });
      }
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') return jsonResponse(200, emptyPreview);
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Manage rooms' })).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Manage rooms' }));

    const errorText = await screen.findByText(/has no rate set for this room type yet/);
    const roomsSection = screen.getByText('Move').closest('section');
    expect(roomsSection).toContainElement(errorText);
    expect(screen.getByRole('button', { name: 'Charge room to folio' })).toBeDisabled();
  });

  // Spec.md §13 decision 29: the client's own concern — a three-room
  // booking drifting across plans unnoticed. Same confirm-and-bypass
  // shape as issueReceipt's duplicate-billing-number warning.
  it('on a RATE_PLAN_MISMATCH 409, confirming reposts with confirmRatePlanMismatch: true', async () => {
    const user = userEvent.setup();
    let postCount = 0;
    let lastBody: Record<string, unknown> | null = null;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, { folioCharges: [] });
      }
      if (url.endsWith('/bookings/booking_1/folio-charges') && init?.method === 'POST') {
        postCount += 1;
        const body = JSON.parse(init.body as string) as Record<string, unknown>;
        lastBody = body;
        if (!body.confirmRatePlanMismatch) {
          return jsonResponse(409, {
            error: {
              code: 'RATE_PLAN_MISMATCH',
              message: 'This booking\'s other rooms were last charged under "December Xmas" — this charge would use "Standard" instead. Confirm to proceed anyway.',
            },
          });
        }
        return jsonResponse(201, { folioCharge: { id: 'charge_1', ...body, description: 'Couple B (R01)' } });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.includes('/bookings/booking_1/rate-plans/price')) return jsonResponse(200, priced([['Couple B (R01)', 2, 1500]]));
      if (url.includes('/bookings/booking_1/rate-plans')) {
        return jsonResponse(200, { ratePlans: [{ id: 'plan_1', name: 'Standard', uncoveredUnits: [] }], suggestedRatePlanId: 'plan_1' });
      }
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') return jsonResponse(200, emptyPreview);
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Manage rooms' })).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Manage rooms' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Charge room to folio' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Charge room to folio' }));

    const warning = await screen.findByText(/Confirm to proceed anyway/);
    expect(warning).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Confirm anyway' }));

    await waitFor(() => expect(postCount).toBe(2));
    expect(lastBody).toMatchObject({ confirmRatePlanMismatch: true });
  });

  it('on a duplicate-billing-number warning, confirming reissues with confirmDuplicateBillingNumber: true', async () => {
    const user = userEvent.setup();
    let issueCallCount = 0;
    vi.spyOn(window, 'confirm').mockReturnValue(true);

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, { folioCharges: [{ id: 'charge_1', bookingId: 'booking_1', source: 'ROOM', description: 'R01 room charge', qty: 2, unitPrice: 1100, amount: 2200, status: 'POSTED' }] });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') {
        return jsonResponse(200, previewWithRoomCharge);
      }
      if (url.endsWith('/bookings/booking_1/receipts') && init?.method === 'POST') {
        issueCallCount += 1;
        const body = JSON.parse(init.body as string);
        if (!body.confirmDuplicateBillingNumber) {
          return jsonResponse(409, {
            error: {
              code: 'DUPLICATE_BILLING_NUMBER',
              message: 'This billing number was already used today for a different booking. Confirm to issue it anyway.',
            },
          });
        }
        return jsonResponse(201, { receipt: issuedReceipt });
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    await waitFor(() => expect(screen.getAllByText('Roel Villagomez').length).toBeGreaterThan(0));
    await user.clear(screen.getByLabelText('Prepared by'));
    await user.type(screen.getByLabelText('Prepared by'), 'yssa');
    await user.click(screen.getByRole('button', { name: 'Issue receipt' }));

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Receipt issued' })).toBeInTheDocument());
    expect(issueCallCount).toBe(2);
    expect(window.confirm).toHaveBeenCalled();
  });

  // Re-plan, spec.md §13 decision 16: a CONFIRMED (pre-arrival) booking
  // can be resolved — the guest checks in, cancels, or never shows.
  it('shows resolve actions for a CONFIRMED booking, and calls /resolve with the chosen status', async () => {
    const user = userEvent.setup();
    let resolveBody: Record<string, unknown> | null = null;

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: confirmedBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, { folioCharges: [] });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') {
        return jsonResponse(200, emptyPreview);
      }
      if (url.endsWith('/bookings/booking_1/resolve') && init?.method === 'POST') {
        resolveBody = JSON.parse(init.body as string);
        return jsonResponse(200, { booking: { ...confirmedBooking, status: 'CHECKED_IN' } });
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    await waitFor(() => expect(screen.getByText('Booked (not arrived)')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Guest checked in' }));

    await waitFor(() => expect(resolveBody).toEqual({ toStatus: 'CHECKED_IN' }));
  });

  // Spec.md §13 decision 17 (2026-11-06): cashier-editable amounts with
  // a required-reason confirm dialog, surfaced as an "Overridden" badge.
  it('overrides a folio charge amount via the confirm dialog, and shows the overridden badge', async () => {
    const user = userEvent.setup();
    let overridden = false;
    let overrideBody: Record<string, unknown> | null = null;

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, {
          folioCharges: [
            {
              id: 'charge_1',
              bookingId: 'booking_1',
              source: 'ROOM',
              description: 'R01 room charge',
              qty: 2,
              unitPrice: 1100,
              amount: 2200,
              status: 'POSTED',
              overrides: overridden
                ? [{ id: 'override_1', previousUnitPrice: 1100, previousAmount: 2200, newUnitPrice: 1000, newAmount: 2000, reason: 'Loyalty discount', overriddenAt: '2026-11-06T01:00:00.000Z' }]
                : [],
            },
          ],
        });
      }
      if (url.endsWith('/folio-charges/charge_1/override') && init?.method === 'POST') {
        overrideBody = JSON.parse(init.body as string);
        overridden = true;
        return jsonResponse(200, { folioCharge: { id: 'charge_1', unitPrice: 1000, amount: 2000 } });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') {
        return jsonResponse(200, previewWithRoomCharge);
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    // Spec.md §13 decision 23: back to plain visible buttons, so the
    // desktop table and mobile card (DataTable renders both in jsdom)
    // each have their own "Override amount" — pick the first.
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Override amount' }).length).toBeGreaterThan(0));
    await user.click(screen.getAllByRole('button', { name: 'Override amount' })[0]!);

    const reasonField = await screen.findByLabelText('Reason');
    await user.type(reasonField, 'Loyalty discount');
    const newPriceField = screen.getByLabelText('New price');
    await user.clear(newPriceField);
    await user.type(newPriceField, '1000');
    await user.click(screen.getByRole('button', { name: 'Confirm override' }));

    await waitFor(() => expect(overrideBody).toMatchObject({ newUnitPrice: 1000, reason: 'Loyalty discount' }));
    // Desktop table and mobile card both render (only CSS toggles which
    // is visible in a real browser — see DataTable.tsx's own comment).
    await waitFor(() => expect(screen.getAllByText(/Overridden \(was ₱2,200\.00\)/).length).toBeGreaterThan(0));
  });

  // Spec.md §13 decision 17: a draft deduction is edited in place behind
  // a confirm-dialog-with-required-reason UX, no persisted audit table.
  it('edits a draft deduction in place, requiring a reason', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, { folioCharges: [] });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') {
        return jsonResponse(200, emptyPreview);
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    // Spec.md §13 decision 22: the Deductions form folds into "Add
    // discount" now, rather than always rendering.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add discount' })).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Add discount' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add deduction' })).toBeInTheDocument());
    // Add a deduction through the ordinary form first — there is no
    // server-side draft-deduction entity, only this page's own local
    // state, so the edit flow under test needs a row to act on.
    // "Amount" is ambiguous with the always-visible Take Payment panel's
    // own field (decision 23 made it unconditional) — Take Payment
    // renders first in DOM order, so the Add-discount form's is index 1.
    await user.type(screen.getByLabelText('Label'), 'Downpayment');
    await user.type(screen.getAllByLabelText('Amount')[1]!, '500');
    await user.click(screen.getByRole('button', { name: 'Add deduction' }));

    await waitFor(() => expect(screen.getAllByText(/-₱500\.00/).length).toBeGreaterThan(0));
    await user.click(screen.getAllByRole('button', { name: 'Edit' })[0]!);

    // Now [Take Payment, edit dialog, Add-deduction form] — the edit
    // dialog's own field is still index 1, same slot as before.
    const amountField = (await screen.findAllByLabelText('Amount'))[1]!;
    await user.clear(amountField);
    await user.type(amountField, '600');
    // Save is a no-op without a reason — the confirm-dialog-with-
    // required-reason UX decision 17 asked for.
    await user.click(screen.getAllByRole('button', { name: 'Save' })[0]!);
    expect((await screen.findAllByLabelText('Amount'))[0]).toBeInTheDocument(); // dialog still open, nothing committed

    await user.type(screen.getByLabelText('Reason'), 'Guest requested a larger downpayment');
    await user.click(screen.getAllByRole('button', { name: 'Save' })[0]!);

    await waitFor(() => expect(screen.getAllByText(/-₱600\.00/).length).toBeGreaterThan(0));
  });

  // Spec.md §13 decision 19 (2026-11-06): the client went looking for
  // where to enter cash and found nothing — decision 18's entire
  // backend (CASH-immediate, the derived DOWNPAYMENT deduction,
  // outstandingBalance) was unreachable without this section. Full
  // path: record cash, confirm the balance drops immediately and the
  // deduction appears unrequested; record GCash, confirm it does
  // neither until verified.
  it('records a cash payment (effective immediately, derived deduction, balance drops) vs. a GCash payment (awaits verification, no effect)', async () => {
    const user = userEvent.setup();
    let payments: Record<string, unknown>[] = [];
    let preview = previewWithRoomCharge;
    let postedPaymentBody: Record<string, unknown> | null = null;

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, {
          folioCharges: [
            { id: 'charge_1', bookingId: 'booking_1', source: 'ROOM', sourceId: 'bu_1', description: 'R01 room charge', qty: 2, unitPrice: 1100, amount: 2200, status: 'POSTED', overrides: [] },
          ],
        });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.endsWith('/bookings/booking_1/payments') && (!init || init.method === undefined)) {
        return jsonResponse(200, { payments });
      }
      if (url.endsWith('/bookings/booking_1/payments') && init?.method === 'POST') {
        const body = JSON.parse(init.body as string) as Record<string, unknown>;
        postedPaymentBody = body;
        const method = body.method as string;
        payments = [
          ...payments,
          {
            id: `payment_${payments.length + 1}`,
            amount: body.amount,
            method,
            kind: body.kind,
            referenceNo: body.referenceNo ?? null,
            status: 'PENDING',
            submittedAt: '2026-11-06T01:00:00.000Z',
            submittedBy: { fullName: 'Cashier (Demo)' },
          },
        ];
        // Only a CASH payment moves the balance/derives a deduction —
        // a GCash one stays PENDING with no effect until verified.
        if (method === 'CASH') {
          preview = {
            ...previewWithRoomCharge,
            deductions: [{ type: 'DOWNPAYMENT', label: 'Payment received (Cash)', amount: 500, sourcePaymentId: 'payment_1' }],
            totalDeductions: 500,
            totalAmountDue: 1700,
            outstandingBalance: 1700,
            paymentsTotal: 500,
            amountDue: 1700,
          };
        }
        return jsonResponse(201, { payment: payments[payments.length - 1] });
      }
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') {
        return jsonResponse(200, preview);
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    // Spec.md §13 decision 23: Take Payment is unconditional now, not a
    // toggle — it's the main job, always at the top of the right column.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Record payment' })).toBeInTheDocument());
    // Amount due (the bridge's own computation: charges less effective
    // payments less drafted discounts — ₱2,200 less nothing yet) shows
    // in both the hero and the bridge under the Charges list.
    await waitFor(() => expect(screen.getAllByText('₱2,200.00').length).toBeGreaterThan(1));

    // Record cash. "Amount" is unambiguous — Take Payment is the only
    // form on screen until a right-column panel is opened.
    await user.type(screen.getByLabelText('Amount'), '500');
    await user.click(screen.getByRole('button', { name: 'Record payment' }));

    await waitFor(() => expect(postedPaymentBody).toMatchObject({ amount: 500, method: 'CASH' }));
    // Amount due drops to ₱1,700 — a cash payment is effective
    // immediately regardless of its own verification status.
    await waitFor(() => expect(screen.getAllByText('₱1,700.00').length).toBeGreaterThan(1));
    // The derived deduction appears without being typed, marked
    // automatic — surfaced behind "Add discount" (spec.md §13 decision 22).
    await user.click(screen.getByRole('button', { name: 'Add discount' }));
    await waitFor(() => expect(screen.getByText('Payment received (Cash)')).toBeInTheDocument());
    expect(screen.getByText('Automatic — from a recorded payment, not editable')).toBeInTheDocument();

    // Record GCash — shows up, but neither moves the balance nor
    // derives a deduction, since it isn't CASH and isn't VERIFIED.
    // "Amount" is ambiguous again now that "Add discount" is also open
    // — the Take Payment panel's own field is first in DOM order.
    postedPaymentBody = null;
    await user.selectOptions(screen.getByLabelText('Method'), 'GCASH');
    await user.clear(screen.getAllByLabelText('Amount')[0]!);
    await user.type(screen.getAllByLabelText('Amount')[0]!, '1000');
    await user.click(screen.getByRole('button', { name: 'Record payment' }));

    await waitFor(() => expect(postedPaymentBody).toMatchObject({ amount: 1000, method: 'GCASH' }));
    // Amount due is unchanged from the cash-only state above.
    expect(screen.getAllByText('₱1,700.00').length).toBeGreaterThan(1);

    // Payment history (reference material, behind its own link) shows
    // both: cash effective immediately, GCash awaiting verification.
    await user.click(screen.getByRole('button', { name: 'Payment history' }));
    await waitFor(() => expect(screen.getAllByText('Effective immediately (cash)').length).toBeGreaterThan(0));
    await waitFor(() => expect(screen.getAllByText('Awaiting verification — not yet applied').length).toBeGreaterThan(0));
  });

  // Spec.md §13 decision 19 (2026-11-06): the client's actual scenario
  // — a double-posted room charge, undone by the cashier who made the
  // mistake, seconds later, with no manager needed.
  // Spec.md §13 decision 21 (2026-11-06): client's own words — "the
  // purpose of delete is for errors, don't make it hard to delete
  // errors." A never-receipted charge shows Delete, not Void, and
  // deleting it needs no reason.
  it('shows Delete (not Void) for a never-receipted charge, and deletes it with a plain confirm', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    let charges = [
      { id: 'charge_1', bookingId: 'booking_1', source: 'MISC', sourceId: null, description: 'Lost key fob', qty: 1, unitPrice: 500, amount: 500, status: 'POSTED', overrides: [], hasBeenReceipted: false },
    ];
    let deleted = false;

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, { folioCharges: deleted ? [] : charges });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.endsWith('/bookings/booking_1/payments') && (!init || init.method === undefined)) return jsonResponse(200, { payments: [] });
      if (url.endsWith('/bookings/booking_1/receipts') && (!init || init.method === undefined)) return jsonResponse(200, { receipts: [] });
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') return jsonResponse(200, emptyPreview);
      if (url.endsWith('/folio-charges/charge_1') && init?.method === 'DELETE') {
        deleted = true;
        return jsonResponse(204, {});
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Delete' }).length).toBeGreaterThan(0));
    expect(screen.queryByRole('button', { name: 'Void' })).not.toBeInTheDocument();

    await user.click(screen.getAllByRole('button', { name: 'Delete' })[0]!);

    expect(window.confirm).toHaveBeenCalled();
    await waitFor(() => expect(deleted).toBe(true));
    await waitFor(() => expect(screen.getByText('No charges posted yet.')).toBeInTheDocument());
  });

  // Spec.md §13 decision 27 (2026-11-15): per-charge void removed —
  // reverting a never-receipted room charge now deletes it outright
  // (no trace, no reason), the same as the Charges list's own Delete.
  it('shows an already-charged room as a toggle, and reverting it deletes the charge with a plain confirm', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    let charges: Record<string, unknown>[] = [
      { id: 'charge_1', bookingId: 'booking_1', source: 'ROOM', sourceId: 'bu_1', description: 'R01 room charge', qty: 2, unitPrice: 1100, amount: 2200, status: 'POSTED', overrides: [], hasBeenReceipted: false },
    ];
    let deleted = false;

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [deleted ? unchargedRoom : { ...unchargedRoom, chargedNights: 2, chargedAmount: 2200 }] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, { folioCharges: deleted ? [] : charges });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.endsWith('/bookings/booking_1/payments') && (!init || init.method === undefined)) return jsonResponse(200, { payments: [] });
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') {
        return jsonResponse(200, deleted ? emptyPreview : previewWithRoomCharge);
      }
      if (url.endsWith('/bookings/booking_1/units/bu_1/room-charges') && init?.method === 'DELETE') {
        deleted = true;
        return jsonResponse(204, {});
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Manage rooms' })).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Manage rooms' }));
    await waitFor(() => expect(screen.getByText(/Charged to folio/)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Charge room to folio' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Revert' }));

    expect(window.confirm).toHaveBeenCalled();
    await waitFor(() => expect(deleted).toBe(true));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Charge room to folio' })).toBeInTheDocument());
  });

  // Spec.md §13 decision 27 (2026-11-15): once that same room charge
  // is on an issued receipt, it is no longer individually touchable —
  // no Revert button at all, only a note pointing at voiding the
  // receipt instead.
  it('refuses to revert an already-receipted room charge, pointing at voiding the receipt', async () => {
    const charges: Record<string, unknown>[] = [
      { id: 'charge_1', bookingId: 'booking_1', source: 'ROOM', sourceId: 'bu_1', description: 'R01 room charge', qty: 2, unitPrice: 1100, amount: 2200, status: 'POSTED', overrides: [], hasBeenReceipted: true },
    ];

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [{ ...unchargedRoom, chargedNights: 2, chargedAmount: 2200, isReceipted: true }] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, { folioCharges: charges });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.endsWith('/bookings/booking_1/payments') && (!init || init.method === undefined)) return jsonResponse(200, { payments: [] });
      if (url.endsWith('/bookings/booking_1/receipts') && (!init || init.method === undefined)) return jsonResponse(200, { receipts: [] });
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') return jsonResponse(200, previewWithRoomCharge);
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Manage rooms' })).toBeInTheDocument());
    await userEvent.setup().click(screen.getByRole('button', { name: 'Manage rooms' }));
    await waitFor(() => expect(screen.getByText(/Charged to folio/)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Revert' })).not.toBeInTheDocument();
    expect(screen.getByText(/void that receipt to correct it/)).toBeInTheDocument();
  });

  // Spec.md §13 decision 20 (2026-11-06): POST /receipts/:id/void had no
  // caller anywhere in the frontend — a receipt issued in error was
  // permanent, and under decision 18's incremental model, voiding is
  // what releases its charges back for re-billing.
  it('lists past receipts and voids one, requiring a reason', async () => {
    const user = userEvent.setup();
    let receiptStatus = 'ISSUED';
    let voidedBody: Record<string, unknown> | null = null;
    const pastReceipt = { ...issuedReceipt };

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, { folioCharges: [] });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.endsWith('/bookings/booking_1/payments') && (!init || init.method === undefined)) return jsonResponse(200, { payments: [] });
      if (url.endsWith('/bookings/booking_1/receipts') && (!init || init.method === undefined)) {
        return jsonResponse(200, { receipts: [{ ...pastReceipt, status: receiptStatus }] });
      }
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') return jsonResponse(200, emptyPreview);
      if (url.endsWith('/receipts/receipt_1/void') && init?.method === 'POST') {
        voidedBody = JSON.parse(init.body as string);
        receiptStatus = 'VOIDED';
        return jsonResponse(200, { receipt: { ...pastReceipt, status: 'VOIDED' } });
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    // Spec.md §13 decision 25: the receipts stack is always on screen
    // now — no "Past receipts" button to click first.
    await waitFor(() => expect(screen.getAllByText('83887-11042026-01').length).toBeGreaterThan(0));
    await user.click(screen.getAllByRole('button', { name: 'Void' })[0]!);
    await user.type(screen.getByLabelText('Reason'), 'Issued with the wrong billing number');
    await user.click(screen.getByRole('button', { name: 'Confirm void' }));

    await waitFor(() => expect(voidedBody).toEqual({ voidReason: 'Issued with the wrong billing number' }));
    await waitFor(() => expect(screen.getAllByText('Voided').length).toBeGreaterThan(0));
    expect(screen.queryByRole('button', { name: 'Void' })).not.toBeInTheDocument();
  });

  // Spec.md §13 decision 20 (2026-11-06): GET /receipts/:id had no
  // caller either — the Past Receipts table only ever showed summary
  // columns, with no way to see or reprint the full issued document.
  it('views a past receipt via the Past Receipts table, labelled "Receipt" not "Receipt issued"', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, { folioCharges: [] });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.endsWith('/bookings/booking_1/payments') && (!init || init.method === undefined)) return jsonResponse(200, { payments: [] });
      if (url.endsWith('/bookings/booking_1/receipts') && (!init || init.method === undefined)) {
        return jsonResponse(200, { receipts: [issuedReceipt] });
      }
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') return jsonResponse(200, emptyPreview);
      if (url.endsWith('/receipts/receipt_1') && (!init || init.method === undefined)) {
        return jsonResponse(200, { receipt: issuedReceipt });
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    // Spec.md §13 decision 25: the receipts stack is always on screen
    // now — no "Past receipts" button to click first.
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'View' }).length).toBeGreaterThan(0));
    await user.click(screen.getAllByRole('button', { name: 'View' })[0]!);

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Receipt' })).toBeInTheDocument());
    expect(screen.queryByRole('heading', { name: 'Receipt issued' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back to billing' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Back to billing' }));
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'View' }).length).toBeGreaterThan(0));
  });

  // Spec.md §13 decision 23 (2026-11-14): the client's first live-test
  // finding — a ₱12,000 Charges list sitting next to a ₱2,000 Amount
  // Due with nothing on screen bridging them, and a receipted charge
  // (Family Room) looking identical to an unpaid one (Day Tour Cottage).
  // Spec.md §13 decision 25 (2026-11-14): the fix moved from a
  // "Receipted" badge to structural removal — a receipted charge no
  // longer renders in "Current charges" at all. This is a rendering
  // test only: chargesTotal/paymentsTotal/discountsTotal/amountDue
  // are supplied by the mocked /receipts/preview response below
  // exactly as `previewReceipt` would compute them — BillingPage.tsx
  // reads them straight off `preview`, it no longer re-derives them
  // from folioCharges/payments/deductions itself. The server-side
  // reconciliation of those four fields against `outstandingBalance`
  // (and against what actually gets persisted on an issued receipt)
  // is covered by apps/api's own billing/router.test.ts, not here.
  it('shows the whole-account totals bridge in the header, and excludes an already-receipted charge from Current charges', async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, {
          folioCharges: [
            {
              id: 'charge_1',
              bookingId: 'booking_1',
              source: 'ROOM',
              sourceId: 'bu_1',
              description: 'Family Room (R12)',
              qty: 1,
              unitPrice: 8000,
              amount: 8000,
              status: 'POSTED',
              overrides: [],
              hasBeenReceipted: true,
            },
            {
              id: 'charge_2',
              bookingId: 'booking_1',
              source: 'OTHER',
              sourceId: null,
              description: 'Day Tour Cottage (C03)',
              qty: 1,
              unitPrice: 4000,
              amount: 4000,
              status: 'POSTED',
              overrides: [],
              hasBeenReceipted: false,
            },
          ],
        });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.endsWith('/bookings/booking_1/payments') && (!init || init.method === undefined)) {
        return jsonResponse(200, {
          payments: [
            {
              id: 'payment_1',
              amount: 10000,
              method: 'CASH',
              kind: 'DOWNPAYMENT',
              referenceNo: null,
              status: 'PENDING',
              submittedAt: '2026-11-14T01:00:00.000Z',
              submittedBy: { fullName: 'Cashier (Demo)' },
            },
          ],
        });
      }
      if (url.endsWith('/bookings/booking_1/receipts') && (!init || init.method === undefined)) return jsonResponse(200, { receipts: [] });
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') {
        return jsonResponse(200, {
          ...emptyPreview,
          // Only the unreceipted charge (Day Tour Cottage) belongs in
          // this draft receipt's own lines/grandTotal.
          lines: [{ description: 'Day Tour Cottage (C03)', qty: 1, unitPrice: 4000, amount: 4000 }],
          grandTotal: 4000,
          totalAmountDue: 4000,
          outstandingBalance: 2000,
          chargesTotal: 12000,
          paymentsTotal: 10000,
          discountsTotal: 0,
          amountDue: 2000,
          billingNumberPreview: '83887-11142026-01',
        });
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    // The hero's "Amount due" and the bridge's own "Amount due" row
    // read the same figure — ₱12,000 charges, less ₱10,000 effective
    // cash (PENDING doesn't matter — cash is effective on record), less
    // ₱0 drafted discounts.
    await waitFor(() => expect(screen.getAllByText('₱2,000.00').length).toBeGreaterThan(1));
    expect(screen.getByText('₱12,000.00')).toBeInTheDocument();
    expect(screen.getByText('-₱10,000.00')).toBeInTheDocument();
    // "-₱0.00" appears twice — the header bridge's own "Less discounts"
    // and "Current charges"' own, differently-scoped "Deductions" line
    // (both legitimately zero here; see the two totals blocks' own
    // comments in BillingPage.tsx for why they're allowed to differ).
    expect(screen.getAllByText('-₱0.00').length).toBeGreaterThan(0);

    // The receipted charge (Family Room) is gone from "Current
    // charges" entirely — not badged, just absent; the unreceipted
    // one (Day Tour Cottage) is the only row.
    await waitFor(() => expect(screen.getAllByText('Day Tour Cottage (C03)').length).toBeGreaterThan(0));
    expect(screen.queryByText('Family Room (R12)')).not.toBeInTheDocument();

    // The billing number is displayed, never typed.
    expect(screen.getByText('Billing No. 83887-11142026-01')).toBeInTheDocument();
    expect(screen.queryByLabelText('Billing No.')).not.toBeInTheDocument();
  });

  // Spec.md §13 decision 25 (2026-11-14): cashier-level payment
  // deletion — gated the same way submitting one is (payment:submit),
  // with a plain confirm, no reason, same shape as handleDeleteCharge.
  it('deletes a payment from Payment history, with a plain confirm', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const cashierWithSubmit = { ...cashierUser, permissions: { 'receipt:issue': 'ALL', 'payment:submit': 'ALL' } };
    let payments = [
      {
        id: 'payment_1',
        amount: 500,
        method: 'CASH',
        kind: 'DOWNPAYMENT',
        referenceNo: null,
        status: 'PENDING',
        submittedAt: '2026-11-14T01:00:00.000Z',
        submittedBy: { fullName: 'Cashier (Demo)' },
      },
    ];
    let deleted = false;

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierWithSubmit });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) return jsonResponse(200, { folioCharges: [] });
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.endsWith('/bookings/booking_1/payments') && (!init || init.method === undefined)) {
        return jsonResponse(200, { payments: deleted ? [] : payments });
      }
      if (url.endsWith('/bookings/booking_1/receipts') && (!init || init.method === undefined)) return jsonResponse(200, { receipts: [] });
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') return jsonResponse(200, emptyPreview);
      if (url.endsWith('/payments/payment_1') && init?.method === 'DELETE') {
        deleted = true;
        payments = [];
        return jsonResponse(204, {});
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Payment history' })).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Payment history' }));
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Delete' }).length).toBeGreaterThan(0));

    await user.click(screen.getAllByRole('button', { name: 'Delete' })[0]!);

    expect(window.confirm).toHaveBeenCalled();
    await waitFor(() => expect(deleted).toBe(true));
    await waitFor(() => expect(screen.getByText('No payments recorded yet.')).toBeInTheDocument());
  });

  // Spec.md §13 decision 26 (2026-11-15): the client's own finding —
  // a derived DOWNPAYMENT deduction applied with no cashier action and
  // no announcement. Available credit must be visible before it's
  // applied, and declining it must actually suppress the deduction.
  it('shows available credit with method/date, and unchecking "Apply this credit" re-previews without the deduction', async () => {
    const user = userEvent.setup();
    let applied = true;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, {
          folioCharges: [{ id: 'charge_1', bookingId: 'booking_1', source: 'ROOM', sourceId: 'bu_1', description: 'R01 room charge', qty: 2, unitPrice: 1100, amount: 2200, status: 'POSTED', overrides: [], hasBeenReceipted: false }],
        });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.endsWith('/bookings/booking_1/payments') && (!init || init.method === undefined)) return jsonResponse(200, { payments: [] });
      if (url.endsWith('/bookings/booking_1/receipts') && (!init || init.method === undefined)) return jsonResponse(200, { receipts: [] });
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') {
        const body = JSON.parse(init.body as string) as Record<string, unknown>;
        applied = body.applyAvailableCredit !== false;
        return jsonResponse(200, {
          ...previewWithRoomCharge,
          deductions: applied
            ? [{ type: 'DOWNPAYMENT', label: 'Payment received (Cash)', amount: 500, sourcePaymentId: 'payment_1', paymentSubmittedAt: '2026-11-10T00:00:00.000Z' }]
            : [],
          totalDeductions: applied ? 500 : 0,
          totalAmountDue: applied ? 1700 : 2200,
          availableCredit: [{ paymentId: 'payment_1', method: 'CASH', amount: 500, submittedAt: '2026-11-10T00:00:00.000Z' }],
        });
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    await waitFor(() => expect(screen.getByText('Unapplied payment credit available')).toBeInTheDocument());
    expect(screen.getAllByText(/Cash/).length).toBeGreaterThan(0);
    expect(screen.getByRole('checkbox', { name: 'Apply this credit to this receipt' })).toBeChecked();
    await waitFor(() => expect(screen.getAllByText(/₱1,700\.00/).length).toBeGreaterThan(0));

    await user.click(screen.getByRole('checkbox', { name: 'Apply this credit to this receipt' }));

    await waitFor(() => expect(applied).toBe(false));
    await waitFor(() => expect(screen.getAllByText(/₱2,200\.00/).length).toBeGreaterThan(0));
    // The credit is still shown — declining it only suppresses the draw.
    expect(screen.getByText('Unapplied payment credit available')).toBeInTheDocument();
  });

  // Spec.md §13 decision 26: a receipt reading ₱0.00 due while the
  // account still owes money needs explaining on the spot.
  it('notes an outstanding account balance when this receipt is fully covered', async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) {
        return jsonResponse(200, {
          folioCharges: [{ id: 'charge_1', bookingId: 'booking_1', source: 'OTHER', sourceId: null, description: 'Tapsilog', qty: 1, unitPrice: 400, amount: 400, status: 'POSTED', overrides: [], hasBeenReceipted: false }],
        });
      }
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.endsWith('/bookings/booking_1/payments') && (!init || init.method === undefined)) return jsonResponse(200, { payments: [] });
      if (url.endsWith('/bookings/booking_1/receipts') && (!init || init.method === undefined)) return jsonResponse(200, { receipts: [] });
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') {
        return jsonResponse(200, {
          ...emptyPreview,
          lines: [{ description: 'Tapsilog', qty: 1, unitPrice: 400, amount: 400 }],
          grandTotal: 400,
          totalDeductions: 400,
          totalAmountDue: 0,
          amountDue: 1000,
      outstandingBalance: 1000,
        });
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    await waitFor(() =>
      expect(
        screen.getByText(/This receipt is fully covered, but the account still has an outstanding balance of ₱1,000\.00/),
      ).toBeInTheDocument(),
    );
  });

  // Spec.md §13 decision 26: a receipt card used to show its own
  // issuance-time "Total Amount Due" next to the header's own live
  // "Amount due" — read as a second, contradicting debt. Now shows
  // Grand Total (what it covered), struck through once voided.
  it('a receipt card shows Grand Total, not Total Amount Due, struck through once voided', async () => {
    const voidedReceipt = { ...issuedReceipt, id: 'receipt_2', billingNumberFull: '83887-11142026-01', status: 'VOIDED', grandTotal: 400, lines: [{ description: 'Tapsilog', qty: 1, unitPrice: 400, amount: 400, sourceChargeId: null }] };
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [] });
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: checkedInBooking });
      if (url.endsWith('/room-nights')) return jsonResponse(200, { rooms: [unchargedRoom] });
      if (url.endsWith('/bookings/booking_1/folio-charges') && (!init || init.method === undefined)) return jsonResponse(200, { folioCharges: [] });
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.endsWith('/bookings/booking_1/payments') && (!init || init.method === undefined)) return jsonResponse(200, { payments: [] });
      if (url.endsWith('/bookings/booking_1/receipts') && (!init || init.method === undefined)) return jsonResponse(200, { receipts: [voidedReceipt] });
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') return jsonResponse(200, emptyPreview);
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    await waitFor(() => expect(screen.getByText('83887-11142026-01')).toBeInTheDocument());
    const heading = screen.getByText('83887-11142026-01');
    const card = heading.closest('.rounded-xl') as HTMLElement;
    expect(within(card).getByText('Grand Total')).toBeInTheDocument();
    expect(within(card).queryByText('Total Amount Due')).not.toBeInTheDocument();
    const grandTotalRow = within(card).getByText('Grand Total').closest('div');
    expect(grandTotalRow?.className).toContain('line-through');
  });

  it('a non-receipt:issue holder does not see the page', async () => {
    const otherUser = { ...cashierUser, roles: ['HOUSEKEEPING_STAFF'], permissions: { 'unit:read': 'ALL' } };
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: otherUser });
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/billing/booking_1');

    render(<App />);

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent("You don't have permission"));
  });
});
