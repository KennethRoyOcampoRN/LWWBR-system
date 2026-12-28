import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';
import { useDateRange, useToday } from '../src/lib/today.js';

// Decision 103: a page left open overnight. 11 PM on the 27th in Manila, then
// 7 AM on the 28th, which is still the 27th in UTC.
const EVENING = new Date('2026-12-27T23:00:00+08:00');
const MORNING = new Date('2026-12-28T07:00:00+08:00');
async function comeBack() {
  // Let the page finish opening before it is left.
  await act(async () => {});
  act(() => {
    vi.setSystemTime(MORNING);
    window.dispatchEvent(new Event('focus'));
  });
}

const json = (status: number, body: unknown) => Promise.resolve({ status, ok: status < 300, json: () => Promise.resolve(body) } as Response);
const permissions = Object.fromEntries(['unit:read', 'booking:checkin', 'booking:read', 'folio:post', 'report:view', 'shift:manage', 'shift:read', 'restday:request', 'receipt:issue', 'stock:read', 'stock:adjust'].map((key) => [key, 'ALL']));
const user = { id: 'u1', employeeCode: 'LWW-001', fullName: 'Demo', email: null, department: 'MANAGEMENT', mustChangePassword: false, roles: ['RESORT_MANAGER'], permissions };
const room = { id: 'r1', code: 'R01', name: 'Room 1', unitTypeId: 't1', type: 'ROOM', capacity: 4, floor: null, status: 'READY', version: 0, notes: null, isActive: true, sortOrder: 0, latestNote: null };

function open(path: string, routes: Record<string, unknown> = {}) {
  const answers: Record<string, unknown> = { '/auth/me': { user }, '/units': { units: [room] }, '/unit-types': { unitTypes: [] }, ...routes };
  const fetchMock = vi.fn((input: RequestInfo | URL, _init?: RequestInit) => {
    const key = Object.keys(answers).find((k) => String(input).split('?')[0]!.endsWith(k));
    return key ? json(200, answers[key]) : json(404, { error: { code: 'NOT_FOUND', message: 'nf' } });
  });
  vi.stubGlobal('fetch', fetchMock);
  window.history.pushState({}, '', path);
  render(<App />);
  return fetchMock;
}

beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: EVENING }));
afterEach(() => vi.useRealTimers());

describe('A page left open past midnight', () => {
  it('moves the check-in date to today, and checks the guest in on it', async () => {
    const fetchMock = open('/units', { '/bookings/checkin': {} });
    expect(await screen.findByLabelText('Check-in date')).toHaveValue('2026-12-27');
    await comeBack();
    expect(screen.getByLabelText('Check-in date')).toHaveValue('2026-12-28');
    // Nothing had been typed, so there is nothing to warn about.
    expect(screen.queryByText(/the check-in date moved/)).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Booking ID'), { target: { value: '30001' } });
    fireEvent.change(screen.getByLabelText(/^Guest name$/), { target: { value: 'Sample' } });
    fireEvent.click(screen.getByLabelText(/R01/));
    fireEvent.click(screen.getByRole('button', { name: /^Check in/ }));
    await screen.findByText(/Sample checked in/);
    const sent = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/bookings/checkin'))!;
    expect(JSON.parse(String(sent[1]!.body))).toMatchObject({ checkInDate: '2026-12-28' });
  });

  it('says so when the date moves under a check-in someone has started', async () => {
    open('/units');
    fireEvent.change(await screen.findByLabelText('Guest name'), { target: { value: 'Sample' } });
    await comeBack();
    expect(screen.getByText("It's now Dec 28, so the check-in date moved from Dec 27. If the guest arrived on Dec 27, change it back.")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Check-in date'), { target: { value: '2026-12-27' } });
    expect(screen.queryByText(/the check-in date moved/)).not.toBeInTheDocument();
  });

  it('leaves a check-in date somebody picked', async () => {
    open('/units');
    fireEvent.change(await screen.findByLabelText('Check-in date'), { target: { value: '2026-12-26' } });
    await comeBack();
    expect(screen.getByLabelText('Check-in date')).toHaveValue('2026-12-26');
  });

  it("moves the Cashier's new booking too, and says so once it is started", async () => {
    open('/cashier', { '/bookings': { bookings: [] } });
    fireEvent.click(await screen.findByRole('button', { name: 'New pre-arrival booking' }));
    expect(screen.getByLabelText('Check-in date')).toHaveValue('2026-12-27');
    fireEvent.change(screen.getByLabelText(/^Guest name$/), { target: { value: 'Sample' } });
    await comeBack();
    expect(screen.getByLabelText('Check-in date')).toHaveValue('2026-12-28');
    expect(screen.getByText(/the check-in date moved from Dec 27/)).toBeInTheDocument();
  });

  it("moves the report dates and clears yesterday's figures, so they can't be read as today's", async () => {
    open('/reports', { '/reports/occupancy': { report: { key: 'revenue-summary', from: 'a', to: 'b', summary: {}, csvColumns: [{ key: 'gross', label: 'Gross' }], rows: [{ gross: 12345 }] } } });
    fireEvent.click(await screen.findByRole('button', { name: 'Run report' }));
    await screen.findAllByText('12345');
    await comeBack();
    expect(screen.queryAllByText('12345')).toHaveLength(0);
    expect(screen.getByLabelText('From')).toHaveValue('2026-12-28');
    expect(screen.getByLabelText('To')).toHaveValue('2026-12-28');
    expect(screen.getByText("It's now Dec 28, so the dates moved to today. Run the report again.")).toBeInTheDocument();
  });

  it('keeps a report whose dates somebody picked', async () => {
    open('/reports', { '/reports/occupancy': { report: { key: 'revenue-summary', from: 'a', to: 'b', summary: {}, csvColumns: [{ key: 'gross', label: 'Gross' }], rows: [{ gross: 12345 }] } } });
    fireEvent.change(await screen.findByLabelText('From'), { target: { value: '2026-12-20' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-12-26' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run report' }));
    await screen.findAllByText('12345');
    await comeBack();
    expect(screen.getAllByText('12345')).not.toHaveLength(0);
    expect(screen.getByLabelText('To')).toHaveValue('2026-12-26');
  });

  it("asks for this morning's time logs", async () => {
    const fetchMock = open('/shifts', { '/time-logs': { timeLogs: [] }, '/time-logs/flagged': { timeLogs: [] }, '/time-logs/mine': { timeLogs: [] }, '/shifts/assignable-users': { users: [] }, '/rest-day-requests': { restDayRequests: [] } });
    expect(await screen.findByLabelText('To')).toHaveValue('2026-12-27');
    await comeBack();
    expect(screen.getByLabelText('From')).toHaveValue('2026-12-15');
    expect(screen.getByLabelText('To')).toHaveValue('2026-12-28');
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/time-logs?from=2026-12-15&to=2026-12-28'))).toBe(true);
  });

  it('moves the stock log', async () => {
    open('/stock/log', { '/stock-movements/filters': { people: [], items: [] }, '/stock-movements/totals': { totals: [] }, '/stock-movements': { stockMovements: [], nextCursor: null, total: 0 } });
    expect(await screen.findByLabelText('To')).toHaveValue('2026-12-27');
    await comeBack();
    expect(screen.getByLabelText('From')).toHaveValue('2026-12-01');
    expect(screen.getByLabelText('To')).toHaveValue('2026-12-28');
  });
});

describe('useToday', () => {
  it('notices within a minute on a screen that never sleeps or loses focus', () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: new Date('2026-12-27T23:59:30+08:00') });
    const { result } = renderHook(() => useToday());
    expect(result.current).toBe('2026-12-27');
    act(() => void vi.advanceTimersByTime(60_000));
    expect(result.current).toBe('2026-12-28');
  });

  it('never lets From move past a To somebody picked', async () => {
    const { result } = renderHook(() => useDateRange((today) => today));
    act(() => result.current.setTo('2026-12-27'));
    await comeBack();
    expect(result.current).toMatchObject({ from: '2026-12-27', to: '2026-12-27' });
  });
});
