import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';

// Spec.md §13 decision 92: the stock list's own check, an item's history,
// and the stock log.
const respond = (status: number, body: unknown) =>
  Promise.resolve({ ok: status < 400, status, json: async () => body, blob: async () => new Blob(['x']) } as Response);

const user = (canExport: boolean) => ({
  id: 'user_1',
  employeeCode: 'LWW-001',
  fullName: 'Demo',
  email: null,
  department: 'FRONT_OFFICE',
  mustChangePassword: false,
  roles: ['OWNER'],
  permissions: { 'stock:read': 'ALL', ...(canExport && { 'report:export': 'ALL' }) },
});
const item = (id: string, name: string, recordsStatus: string) => ({ id, name, category: 'OTHER', unitOfMeasure: 'pcs', currentQty: 45, reorderLevel: 5, isActive: true, recordsStatus });
const movement = (id: string, over: object = {}) => ({
  id,
  delta: -3,
  reason: 'CONSUME',
  note: null,
  workOrderNo: null,
  createdAt: '2026-12-10T01:00:00Z',
  balance: 37,
  actor: { id: 'u', fullName: 'M. Cruz' },
  stockItem: { id: 'a', name: 'Soap', unitOfMeasure: 'pcs', deletedAt: null },
  ...over,
});

let asked: string[];
function serve(routes: Record<string, unknown>, canExport = false) {
  asked = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input).replace(/^.*\/api\/v1/, '');
      asked.push(url);
      if (url === '/auth/me') return respond(200, { user: user(canExport) });
      if (url === '/stock-movements/filters') return respond(200, { people: [{ id: 'u', fullName: 'M. Cruz' }], items: [{ id: 'a', name: 'Soap', isDeleted: false }, { id: 'z', name: 'Wax', isDeleted: true }] });
      const key = Object.keys(routes).find((k) => url.startsWith(k));
      return key ? respond(200, routes[key]) : respond(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    }),
  );
}
afterEach(() => vi.unstubAllGlobals());

async function openList(statuses: Record<string, string>, more: Record<string, unknown> = {}) {
  serve({ ...more, '/stock-items': { stockItems: Object.entries(statuses).map(([name, s]) => item(name, name, s)) } });
  window.history.pushState({}, '', '/stock');
  render(<App />);
  // Not the first table to appear, which is the loading placeholder.
  return within((await screen.findAllByRole('button', { name: Object.keys(statuses)[0] }))[0]!.closest('table')!);
}

describe('The Stock page', () => {
  it('links to the Stock log, and says what to do when nothing has been added', async () => {
    serve({ '/stock-items': { stockItems: [] } });
    window.history.pushState({}, '', '/stock');
    render(<App />);
    expect(await screen.findByText(/No stock items have been added yet\. Adding them needs the Stock Manager role/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Stock log' })).toHaveAttribute('href', '/stock/log');
  });
});

describe('The stock list says whether anything is off', () => {
  it('names the items whose records disagree, above the list and on the row', async () => {
    const table = await openList({ Soap: 'AGREES', Towels: 'DISAGREES', Bulbs: 'NO_OPENING' });
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent("1 item's records don't agree");
    expect(within(alert).getByRole('button', { name: 'Towels' })).toBeInTheDocument();
    expect(table.getAllByText("Records don't agree")).toHaveLength(1);
    // Not checkable is not the same as wrong.
    expect(table.getByText('Starting quantity not recorded')).toBeInTheDocument();
    expect(screen.getByText(/1 item can't be checked/)).toBeInTheDocument();
    expect(screen.queryByText(/records agree\./)).not.toBeInTheDocument();
  });

  it('says so when nothing is off, without vouching for what it cannot check', async () => {
    await openList({ Soap: 'AGREES', Bulbs: 'NO_OPENING' });
    expect(await screen.findByText('Every item that can be checked agrees.')).toBeInTheDocument();
  });

  it('claims nothing when no item can be checked', async () => {
    await openList({ Bulbs: 'NO_OPENING' });
    expect(await screen.findByText(/1 item can't be checked/)).toBeInTheDocument();
    expect(screen.queryByText(/agree/)).not.toBeInTheDocument();
  });
});

describe("An item's history", () => {
  const page = { stockMovements: [movement('m2', { note: 'Room 4', workOrderNo: 'WO-7' }), movement('m1', { reason: 'OPENING', delta: 40, balance: 40 })], nextCursor: 'm1', total: 3 };
  const check = (over: object) => ({ reconciliation: { currentQty: 37, logged: 37, difference: 0, openingQty: 40, recordsStatus: 'AGREES', ...over } });

  it.each([
    ['The records agree', /Started at 40, and the movements since come to −3\. If the shelf holds a different number, something was taken or added without being logged/, {}],
    ["The records don't agree", /history comes to 37 pcs, but the stored quantity is 35: 2 fewer than was logged/, { currentQty: 35, difference: -2, recordsStatus: 'DISAGREES' }],
    ['The starting quantity was never recorded', /movements come to −3 pcs and the stored quantity is 37/, { logged: -3, difference: 40, openingQty: null, recordsStatus: 'NO_OPENING' }],
  ])('says "%s"', async (title, explanation, over) => {
    const table = await openList({ Soap: 'AGREES' }, { '/stock-items/Soap/reconciliation': check(over), '/stock-movements?': page });
    await userEvent.click(table.getByRole('button', { name: 'Soap' }));
    const panel = within(await screen.findByRole('dialog', { name: 'Soap history' }));
    expect(await panel.findByText(title)).toBeInTheDocument();
    expect(panel.getByText(explanation)).toBeInTheDocument();
  });

  it('shows change, balance, who and why, adds older ones below, and filters', async () => {
    const table = await openList({ Soap: 'AGREES' }, { '/stock-items/Soap/reconciliation': check({}), '/stock-movements?stockItemId=Soap&cursor=m1': { stockMovements: [movement('m0', { note: 'oldest' })], nextCursor: null, total: 3 }, '/stock-movements?': page });
    await userEvent.click(table.getByRole('button', { name: 'Soap' }));
    const panel = within(await screen.findByRole('dialog'));
    await panel.findByText('Balance', { selector: 'th' });
    const rows = panel.getAllByRole('row').map((r) => r.textContent);
    expect(rows[1]).toMatch(/Dec 10, 2026.*−337ConsumedM\. CruzRoom 4Work order WO-7/);
    expect(rows[2]).toMatch(/4040Starting quantityM\. Cruz/);
    expect(panel.getByText('Showing 2 of 3')).toBeInTheDocument();

    await userEvent.click(panel.getByRole('button', { name: 'Show older' }));
    expect(await panel.findByText('Showing 3 of 3')).toBeInTheDocument();
    expect(panel.queryByRole('button', { name: 'Show older' })).not.toBeInTheDocument();

    await userEvent.selectOptions(panel.getByLabelText('Reason'), 'Corrected');
    await waitFor(() => expect(asked).toContain('/stock-movements?stockItemId=Soap&reason=ADJUST'));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('The stock log', () => {
  const total = (over: object) => ({ stockItemId: 'a', name: 'Soap', unitOfMeasure: 'pcs', isDeleted: false, opening: 0, received: 100, used: 60, correctedUp: 5, correctedDown: 5, net: 40, ...over });
  async function openLog(totals: object[], canExport = false) {
    serve({ '/stock-movements/totals': { totals }, '/stock-movements?': { stockMovements: [movement('m1')], nextCursor: null, total: 1 } }, canExport);
    window.history.pushState({}, '', '/stock/log');
    render(<App />);
    return within((await screen.findAllByText('100', { selector: 'td' }))[0]!.closest('table')!);
  }

  it('opens on this month to date, with corrections apart and deleted items marked', async () => {
    const table = await openLog([total({}), total({ stockItemId: 'z', name: 'Wax', isDeleted: true })]);
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
    expect(asked).toContain(`/stock-movements/totals?from=${today.slice(0, 8)}01&to=${today}`);
    expect(table.getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Item', 'Unit', 'Used', 'Received', 'Corrected up', 'Corrected down', 'Net']);
    expect(table.getByText('Wax (deleted)')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Export/ })).not.toBeInTheDocument();
  });

  it('shows a starting quantity column only when an item was added in the period', async () => {
    const table = await openLog([total({ opening: 40, net: 80 })]);
    expect(table.getByRole('columnheader', { name: 'Starting quantity' })).toBeInTheDocument();
  });

  it('asks for dates instead of asking the server for everything', async () => {
    await openLog([total({})]);
    const before = asked.length;
    await userEvent.clear(screen.getByLabelText('From'));
    expect(screen.getByRole('alert')).toHaveTextContent('Choose a first and last date.');
    expect(asked).toHaveLength(before);
  });

  it('exports for those who may', async () => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => undefined }));
    await openLog([total({})], true);
    await userEvent.click(screen.getByRole('button', { name: 'Export totals' }));
    await waitFor(() => expect(asked.some((u) => u.startsWith('/stock-movements/export?kind=totals&from='))).toBe(true));
    expect(screen.getByRole('button', { name: 'Export movements' })).toBeInTheDocument();
  });
});
