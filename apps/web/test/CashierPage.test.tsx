import { render, screen, waitFor } from '@testing-library/react';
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

const readyUnit = { id: 'unit_1', code: 'R01', name: 'Room 1', type: 'ROOM', status: 'READY' };

describe('CashierPage — the Cashier-tab booking picker and pre-arrival flow', () => {
  it('defaults to the in-house + pre-arrival scope and shows each booking\'s own status', async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.includes('/bookings/search')) {
        expect(url).toContain('scope=in_house');
        return jsonResponse(200, {
          bookings: [
            {
              id: 'booking_1',
              referenceNo: 'EXT-200',
              guestName: 'Jane Dela Cruz',
              status: 'CONFIRMED',
              arrivalDate: '2026-11-10T00:00:00.000Z',
              departureDate: '2026-11-12T00:00:00.000Z',
              endAt: null,
              units: [{ code: 'R01', name: 'Room 1' }],
            },
          ],
        });
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/cashier');

    render(<App />);

    await waitFor(() => expect(screen.getByText('Jane Dela Cruz')).toBeInTheDocument());
    expect(screen.getByText('Booked (not arrived)')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Jane Dela Cruz/ })).toHaveAttribute('href', '/billing/booking_1');
  });

  it('creates a pre-arrival booking and navigates to its billing page', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.includes('/bookings/search')) return jsonResponse(200, { bookings: [] });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [readyUnit] });
      if (url.endsWith('/bookings/pre-arrival') && init?.method === 'POST') {
        const body = JSON.parse(init.body as string);
        expect(body).toMatchObject({ guestName: 'Jane Dela Cruz', externalBookingId: 'EXT-200', units: [{ unitId: 'unit_1' }], guestContact: { contactNo: '0917', email: '', address: '' } });
        return jsonResponse(201, { booking: { id: 'booking_1', status: 'CONFIRMED' } });
      }
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: { id: 'booking_1', referenceNo: 'EXT-200', guestName: 'Jane Dela Cruz', status: 'CONFIRMED', units: [] } });
      if (url.endsWith('/bookings/booking_1/folio-charges') && !init?.method) return jsonResponse(200, { folioCharges: [] });
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') {
        return jsonResponse(200, {
          resort: { name: 'r', address: 'a', cellNo: null, contactNo: null, website: null, facebookUrl: null, logo: null },
          guest: { name: 'Jane Dela Cruz', address: null, contactNo: null, email: null },
          stay: { checkInDate: null, checkOutDate: null, nightsOfStay: null, nightsNotHeld: [] },
          lines: [],
          deductions: [],
          grandTotal: 0,
          totalDeductions: 0,
          totalAmountDue: 0,
        });
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/cashier');

    render(<App />);

    await waitFor(() => expect(screen.getByRole('button', { name: 'New pre-arrival booking' })).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'New pre-arrival booking' }));

    await user.type(screen.getByLabelText('Guest name'), 'Jane Dela Cruz');
    await user.type(screen.getByLabelText('Contact No. (optional)'), '0917');
    await user.type(screen.getByLabelText('Booking ID (from the external booking website)'), 'EXT-200');
    await user.type(screen.getByLabelText('Check-in date'), '2026-11-10');
    await user.type(screen.getByLabelText('Check-out date'), '2026-11-12');
    await user.click(await screen.findByLabelText('R01 — Room 1'));
    await user.click(screen.getByRole('button', { name: 'Create booking' }));

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Bill guest' })).toBeInTheDocument());
  });

  // Spec.md §13 decision 53 (2026-12-21), item 1: the plan is chosen
  // right here, not left for BillingPage to ask for afterward — and
  // submitted with the booking, not held as browser-only state.
  it('shows the rate plan picker and charge-type field, defaults to the suggestion/OVERNIGHT, and submits both', async () => {
    const user = userEvent.setup();
    let postedBody: Record<string, unknown> | null = null;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.includes('/bookings/search')) return jsonResponse(200, { bookings: [] });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [readyUnit] });
      if (url.includes('/rate-plans/for-new-booking')) {
        return jsonResponse(200, {
          ratePlans: [{ id: 'plan_1', name: 'Standard', uncoveredUnits: [] }],
          suggestedRatePlanId: 'plan_1',
        });
      }
      if (url.endsWith('/bookings/pre-arrival') && init?.method === 'POST') {
        postedBody = JSON.parse(init.body as string);
        return jsonResponse(201, { booking: { id: 'booking_1', status: 'CONFIRMED' } });
      }
      if (url.endsWith('/bookings/booking_1') && !init?.method) return jsonResponse(200, { booking: { id: 'booking_1', referenceNo: 'EXT-200', guestName: 'Jane Dela Cruz', status: 'CONFIRMED', units: [] } });
      if (url.endsWith('/bookings/booking_1/folio-charges') && !init?.method) return jsonResponse(200, { folioCharges: [] });
      if (url.endsWith('/bookings/booking_1/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.endsWith('/bookings/booking_1/receipts/preview') && init?.method === 'POST') {
        return jsonResponse(200, {
          resort: { name: 'r', address: 'a', cellNo: null, contactNo: null, website: null, facebookUrl: null, logo: null },
          guest: { name: 'Jane Dela Cruz', address: null, contactNo: null, email: null },
          stay: { checkInDate: null, checkOutDate: null, nightsOfStay: null, nightsNotHeld: [] },
          lines: [], deductions: [], grandTotal: 0, totalDeductions: 0, totalAmountDue: 0,
        });
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/cashier');

    render(<App />);

    await waitFor(() => expect(screen.getByRole('button', { name: 'New pre-arrival booking' })).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'New pre-arrival booking' }));

    await user.type(screen.getByLabelText('Guest name'), 'Jane Dela Cruz');
    await user.type(screen.getByLabelText('Booking ID (from the external booking website)'), 'EXT-200');
    await user.type(screen.getByLabelText('Check-in date'), '2026-11-10');
    await user.type(screen.getByLabelText('Check-out date'), '2026-11-12');
    await user.click(await screen.findByLabelText('R01 — Room 1'));

    // Preselected, not just hinted at: an ignored hint used to leave
    // every room uncharged.
    await waitFor(() => expect(screen.getByLabelText('Rate plan')).toHaveValue('plan_1'));
    expect((screen.getByLabelText('Overnight / Day tour') as HTMLSelectElement).value).toBe('OVERNIGHT');

    await user.click(screen.getByRole('button', { name: 'Create booking' }));

    await waitFor(() => expect(postedBody).toMatchObject({ ratePlanId: 'plan_1', chargeType: 'OVERNIGHT' }));
  });

  // Decision 54: the client's groups book several rooms under one number.
  it('books several rooms at once with their own guest counts, and carries charge notices to the billing page', async () => {
    const user = userEvent.setup();
    let postedBody: Record<string, unknown> | null = null;
    const room = (n: number) => ({ id: `unit_${n}`, code: `R0${n}`, name: `Room ${n}`, type: 'ROOM', status: 'READY' });
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.includes('/bookings/search')) return jsonResponse(200, { bookings: [] });
      if (url.endsWith('/units')) return jsonResponse(200, { units: [room(1), room(2), room(3)] });
      if (url.includes('/rate-plans/for-new-booking')) {
        const coversAll = !url.includes('unitIds=unit_2');
        return jsonResponse(200, {
          ratePlans: [
            { id: 'plan_1', name: 'Weekdays', uncoveredUnits: coversAll ? [] : [{ unitCode: 'R02', unitTypeName: 'Family' }] },
            { id: 'plan_2', name: 'Standard', uncoveredUnits: [] },
          ],
          suggestedRatePlanId: 'plan_1',
        });
      }
      if (url.endsWith('/bookings/pre-arrival')) {
        postedBody = JSON.parse(init!.body as string);
        return jsonResponse(201, { booking: { id: 'booking_1' }, roomChargeNotices: [{ unitCode: 'R02', message: 'Not charged yet — reason.' }] });
      }
      if (url.endsWith('/bookings/booking_1')) return jsonResponse(200, { booking: { id: 'booking_1', referenceNo: 'EXT-200', guestName: 'Jane', status: 'CONFIRMED', ratePlanId: 'plan_2', units: [] } });
      if (url.endsWith('/folio-charges')) return jsonResponse(200, { folioCharges: [] });
      if (url.endsWith('/unsettled-fnb-charges')) return jsonResponse(200, { charges: [] });
      if (url.endsWith('/receipts/preview')) {
        return jsonResponse(200, {
          resort: { name: 'r', address: 'a', cellNo: null, contactNo: null, website: null, facebookUrl: null, logo: null },
          guest: { name: 'Jane', address: null, contactNo: null, email: null },
          stay: { checkInDate: null, checkOutDate: null, nightsOfStay: null, nightsNotHeld: [] },
          lines: [], deductions: [], grandTotal: 0, totalDeductions: 0, totalAmountDue: 0, outstandingBalance: 0,
          chargesTotal: 0, paymentsTotal: 0, discountsTotal: 0, amountDue: 0, billingNumberPreview: 'x', availableCredit: [],
        });
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/cashier');
    render(<App />);

    await user.click(await screen.findByRole('button', { name: 'New pre-arrival booking' }));
    await user.type(screen.getByLabelText('Guest name'), 'Jane');
    await user.type(screen.getByLabelText('Booking ID (from the external booking website)'), 'EXT-200');
    await user.type(screen.getByLabelText('Check-in date'), '2026-11-10');
    await user.type(screen.getByLabelText('Check-out date'), '2026-11-12');

    await user.click(screen.getByRole('button', { name: 'Create booking' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Select at least one room.');

    await user.click(await screen.findByLabelText('R01 — Room 1'));
    await waitFor(() => expect(screen.getByLabelText('Rate plan')).toHaveValue('plan_1'));
    // The suggested plan misses R02, and the server would refuse it: back
    // to a hint, with the gap named.
    await user.click(screen.getByLabelText('R02 — Room 2'));
    await waitFor(() => expect(screen.getByLabelText('Rate plan')).toHaveValue(''));
    expect(screen.getByRole('option', { name: 'Weekdays — no rate for R02' })).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('Rate plan'), 'plan_2');
    await user.type(screen.getByLabelText('Guests in R02'), '6');
    await user.click(screen.getByRole('button', { name: 'Create booking' }));

    await waitFor(() => expect(postedBody).toMatchObject({ ratePlanId: 'plan_2', units: [{ unitId: 'unit_1' }, { unitId: 'unit_2', pax: 6 }] }));
    expect(await screen.findByText(/Not charged yet — reason\./)).toBeInTheDocument();
  });

  // Decision 80.
  it('books the whole resort: one guest count, no rooms needed, and other guests are named before it goes through', async () => {
    const user = userEvent.setup();
    const posted: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.includes('/bookings/search')) return jsonResponse(200, { bookings: [] });
      if (url.endsWith('/units')) return jsonResponse(200, { units: [readyUnit] });
      if (url.includes('/rate-plans/for-new-booking')) {
        expect(url).toContain('includeExclusive=true');
        return jsonResponse(200, { ratePlans: [{ id: 'x1', name: 'Weekdays', kind: 'EXCLUSIVE', uncoveredUnits: [] }], suggestedRatePlanId: null });
      }
      if (url.endsWith('/bookings/pre-arrival')) {
        posted.push(JSON.parse(init!.body as string));
        return posted.length === 1
          ? jsonResponse(409, { error: { code: 'EXCLUSIVE_CONFIRM', message: 'Not empty for the whole stay: R09.', details: { conflicts: [{}], needsPrice: false, guests: 22 } } })
          : jsonResponse(201, { booking: { id: 'booking_1' }, roomChargeNotices: [] });
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    }));
    window.history.pushState({}, '', '/cashier');
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'New pre-arrival booking' }));
    await user.type(screen.getByLabelText('Guest name'), 'Jane');
    await user.type(screen.getByLabelText('Booking ID (from the external booking website)'), 'EXT-200');
    await user.type(screen.getByLabelText('Check-in date'), '2026-11-10');
    await user.type(screen.getByLabelText('Check-out date'), '2026-11-12');
    await user.click(await screen.findByLabelText('R01 — Room 1'));
    await user.type(screen.getByLabelText('Guests in R01'), '4');
    await user.selectOptions(screen.getByLabelText('Rate plan'), await screen.findByRole('option', { name: 'Weekdays — exclusive, whole resort' }));
    expect(screen.queryByLabelText('Guests in R01')).toBeNull();
    await user.click(screen.getByLabelText('R01 — Room 1'));

    await user.click(screen.getByRole('button', { name: 'Create booking' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Enter how many guests are coming in total, children included.');
    await user.type(screen.getByLabelText('Guests in total, children included'), '22');
    await user.click(screen.getByRole('button', { name: 'Create booking' }));
    expect(await screen.findByText('Not empty for the whole stay: R09.')).toHaveAttribute('role', 'alert');
    expect(posted[0]).toMatchObject({ ratePlanId: 'x1', exclusiveGuests: 22, units: [], confirm: false });
    await user.click(screen.getByRole('button', { name: 'Book the whole resort anyway' }));
    await waitFor(() => expect(posted[1]).toMatchObject({ exclusiveGuests: 22, confirm: true }));
  });

  // Spec.md §13 decision 53: a default, not an inference — shown and
  // changeable, never read by priceRoomCharge itself (decision 38).
  it('defaults the charge type to DAY_TOUR once check-in and check-out are typed equal', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.includes('/bookings/search')) return jsonResponse(200, { bookings: [] });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [readyUnit] });
      if (url.includes('/rate-plans/for-new-booking')) return jsonResponse(200, { ratePlans: [], suggestedRatePlanId: null });
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/cashier');

    render(<App />);

    await waitFor(() => expect(screen.getByRole('button', { name: 'New pre-arrival booking' })).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'New pre-arrival booking' }));

    await user.type(screen.getByLabelText('Check-in date'), '2026-11-10');
    await user.type(screen.getByLabelText('Check-out date'), '2026-11-10');

    await waitFor(() => expect((screen.getByLabelText('Overnight / Day tour') as HTMLSelectElement).value).toBe('DAY_TOUR'));
  });

  it('explains plainly when no rooms are Ready, instead of an unexplained empty picker', async () => {
    const user = userEvent.setup();
    const dirtyUnit = { id: 'unit_2', code: 'R02', name: 'Room 2', type: 'ROOM', status: 'VACANT_DIRTY' };
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.includes('/bookings/search')) return jsonResponse(200, { bookings: [] });
      if (url.endsWith('/units') && (!init || init.method === undefined)) return jsonResponse(200, { units: [dirtyUnit] });
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.pushState({}, '', '/cashier');

    render(<App />);

    await waitFor(() => expect(screen.getByRole('button', { name: 'New pre-arrival booking' })).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'New pre-arrival booking' }));

    expect(await screen.findByText(/No rooms are currently Ready/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Units' })).toHaveAttribute('href', '/units');
    expect(screen.queryByLabelText(/R02/)).not.toBeInTheDocument();
  });

  it('links to the receipt header settings only for someone allowed to change them', async () => {
    for (const allowed of [true, false]) {
      vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) =>
        String(input).endsWith('/auth/me')
          ? jsonResponse(200, { user: { ...cashierUser, permissions: { 'receipt:issue': 'ALL', ...(allowed && { 'resort:configure': 'ALL' }) } } })
          : String(input).includes('/bookings')
            ? jsonResponse(200, { bookings: [] })
            : jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } }),
      ));
      window.history.pushState({}, '', '/cashier');
      const view = render(<App />);
      await screen.findByRole('heading', { name: 'Cashier' });
      const link = screen.queryByRole('link', { name: 'Edit receipt header' });
      if (allowed) expect(link).toHaveAttribute('href', '/resort-settings');
      else expect(link).not.toBeInTheDocument();
      view.unmount();
    }
  });

  // Decision 81.
  it('asks before an ordinary booking on nights somebody has the whole resort', async () => {
    const user = userEvent.setup();
    const posted: { confirm?: boolean }[] = [];
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/auth/me')) return jsonResponse(200, { user: cashierUser });
      if (url.includes('/bookings/search')) return jsonResponse(200, { bookings: [] });
      if (url.endsWith('/units')) return jsonResponse(200, { units: [readyUnit] });
      if (url.includes('/rate-plans/for-new-booking')) return jsonResponse(200, { ratePlans: [], suggestedRatePlanId: null });
      if (url.endsWith('/bookings/pre-arrival')) {
        posted.push(JSON.parse(init!.body as string));
        return posted.length === 1
          ? jsonResponse(409, { error: { code: 'RESORT_SOLD', message: 'Santos (X-1) has the whole resort.', details: { sold: [] } } })
          : jsonResponse(201, { booking: { id: 'booking_1' }, roomChargeNotices: [] });
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    }));
    window.history.pushState({}, '', '/cashier');
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'New pre-arrival booking' }));
    await user.type(screen.getByLabelText('Guest name'), 'Jane');
    await user.type(screen.getByLabelText('Booking ID (from the external booking website)'), 'EXT-200');
    await user.type(screen.getByLabelText('Check-in date'), '2026-11-10');
    await user.type(screen.getByLabelText('Check-out date'), '2026-11-12');
    await user.click(await screen.findByLabelText('R01 — Room 1'));
    await user.click(screen.getByRole('button', { name: 'Create booking' }));
    expect(await screen.findByText('Santos (X-1) has the whole resort.')).toHaveAttribute('role', 'alert');
    await user.click(screen.getByRole('button', { name: 'Book anyway' }));
    await waitFor(() => expect(posted.map((p) => p.confirm ?? false)).toEqual([false, true]));
  });
});
