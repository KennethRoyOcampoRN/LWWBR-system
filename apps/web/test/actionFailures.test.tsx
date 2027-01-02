import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';
import { ErrorText, Form } from '../src/components/Form.js';
import { UnhandledFailure } from '../src/components/UnhandledFailure.js';
import { ApiRequestError } from '../src/lib/api.js';

// Decision 113: a button that fails says so where it was pressed.

const json = (status: number, body: unknown) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

const cook = {
  id: 'u1',
  employeeCode: 'LWW-002',
  fullName: 'Sample Cook',
  email: null,
  department: 'FNB',
  mustChangePassword: false,
  roles: [],
  permissions: { 'fnb:read': 'ALL', 'fnb:update_status': 'ALL' },
};
const order = {
  id: 'o1',
  referenceNo: 'FNB-1',
  type: 'DINE_IN',
  status: 'PREPARING',
  settlement: 'PAY_NOW',
  subtotal: 100,
  createdAt: new Date().toISOString(),
  lines: [{ id: 'l1', itemName: 'Rice', qty: 1, unitPrice: 100 }],
  unit: null,
  guestName: null,
  scheduledFor: null,
};
const refused = { error: { code: 'X', message: 'The database is not answering.' } };

beforeEach(() => {
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method && init.method !== 'GET') return json(503, refused);
    if (url.includes('/auth/me')) return json(200, { user: cook });
    if (url.includes('/fnb-orders')) return json(200, { fnbOrders: url.includes('history') ? [] : [order], orders: url.includes('history') ? [] : [order] });
    if (url.includes('/menu-items')) return json(200, { menuItems: [] });
    return json(200, { units: [], notifications: [], unreadCount: 0 });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('A button that fails', () => {
  it('tells the kitchen, on the order itself, that Ready did not save', async () => {
    window.history.pushState({}, '', '/restaurant');
    render(<App />);
    const ready = await screen.findByRole('button', { name: 'Mark ready' });
    await userEvent.click(ready);
    const message = await screen.findByText('The database is not answering.');
    expect(message.closest('div')).toBe(ready.parentElement?.parentElement);
  });

  it('tells someone signing out that they are still signed in', async () => {
    window.history.pushState({}, '', '/restaurant');
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
    expect(await screen.findByText('You are still signed in. The database is not answering.')).toBeInTheDocument();
  });

  it('is caught by the net when its page forgot to handle it', async () => {
    render(<UnhandledFailure />);
    const event = new Event('unhandledrejection') as Event & { reason?: unknown };
    event.reason = new ApiRequestError(500, 'X', 'Try again.');
    window.dispatchEvent(event);
    expect(await screen.findByText('That did not work. Try again.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByText('That did not work. Try again.')).toBeNull();
  });

  it('shows the error of a form right above its buttons, and scrolls to it', () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    render(
      <Form error="Too long." actions={<button type="submit">Save</button>}>
        <input aria-label="Name" />
      </Form>,
    );
    expect(screen.getByRole('alert').nextElementSibling).toBe(screen.getByRole('button', { name: 'Save' }));
    expect(scroll.mock.contexts.at(-1)).toBe(screen.getByRole('alert'));
    render(<ErrorText>Other</ErrorText>);
    expect(scroll).toHaveBeenCalledTimes(3);
  });
});
