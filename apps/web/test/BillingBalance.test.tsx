import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';

// The Take Payment card and the account summary (spec.md §13 decision 59).

const reply = (status: number, body: unknown) =>
  Promise.resolve({ status, ok: status < 300, json: () => Promise.resolve(body) } as Response);

const user = {
  id: 'user_1', employeeCode: 'L', fullName: 'Cashier', email: null, department: 'FRONT_OFFICE', mustChangePassword: false,
  roles: ['CASHIER'], permissions: { 'receipt:issue': 'ALL' },
};
const booking = { id: 'b1', referenceNo: '80512', guestName: 'Ana Cruz', status: 'CONFIRMED', ratePlanId: null, units: [] };
const base = {
  resort: { name: 'Lucky', address: '', cellNo: '', contactNo: '', website: '', facebookUrl: '', logo: null },
  guest: { name: 'Ana Cruz', address: null, contactNo: null, email: null },
  stay: { checkInDate: null, checkOutDate: null, nightsOfStay: null, nightsNotHeld: [] },
  lines: [] as object[], deductions: [], grandTotal: 0, totalDeductions: 0, totalAmountDue: 0,
  chargesTotal: 0, paymentsTotal: 0, discountsTotal: 0, unappliedDiscounts: 0, pendingPaymentsTotal: 0, refundsTotal: 0, pendingRefundsTotal: 0,
  outstandingBalance: 0, amountDue: 0, issueBlocker: null as { code: string; message: string } | null,
  billingNumberPreview: '80512-01', availableCredit: [],
};
const noCharges = { ...base, issueBlocker: { code: 'NO_CHARGES', message: "Nothing is charged yet, so there is nothing to put on a receipt." } };
const charged = {
  ...base, lines: [{ description: 'Room', qty: 1, unitPrice: 5000, amount: 5000 }],
  grandTotal: 5000, totalAmountDue: 5000, chargesTotal: 5000, outstandingBalance: 5000, amountDue: 5000,
};
const inCredit = { ...noCharges, paymentsTotal: 2000, outstandingBalance: -2000, amountDue: -2000 };
const failure = () => reply(500, { error: { code: 'X', message: 'Server hiccup.' } });

const issuedBodies: Record<string, unknown>[] = [];
const contactSaves: Record<string, unknown>[] = [];
let replyToContactSave = () => reply(200, {});
let receiptExtras: object = {};
beforeEach(() => {
  contactSaves.length = 0;
  replyToContactSave = () => reply(200, {});
  issuedBodies.length = 0;
  receiptExtras = {};
});

type Draft = { deductions?: { amount: number }[] };
async function open(preview: (call: number, body: Draft) => Promise<Response>, payments: () => Promise<Response> = () => reply(200, { payments: [] }), postPayment: (body: Record<string, unknown>) => Promise<Response> = () => reply(201, { payment: {} })) {
  const drafts: Draft[] = [];
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const isPost = init?.method === 'POST';
    if (url.endsWith('/auth/me')) return reply(200, { user });
    if (url.endsWith('/receipts/preview')) {
      drafts.push(JSON.parse(init!.body as string) as Draft);
      return preview(drafts.length, drafts[drafts.length - 1]!);
    }
    if (url.endsWith('/payments')) return isPost ? postPayment(JSON.parse(init!.body as string) as Record<string, unknown>) : payments();
    if (url.endsWith('/receipts')) {
      if (isPost) issuedBodies.push(JSON.parse(init!.body as string) as Record<string, unknown>);
      return isPost
        ? reply(201, { receipt: { ...charged, nightsNotHeld: [], ...receiptExtras, id: 'r1', billingNumberFull: '80512-01', status: 'ISSUED', issuedAt: '2026-12-22T01:00:00Z', preparedByName: 'Cashier' } })
        : reply(200, { receipts: [] });
    }
    if (url.endsWith('/guest-contact')) {
      contactSaves.push(JSON.parse(init!.body as string) as Record<string, unknown>);
      return replyToContactSave();
    }
    if (url.endsWith('/bookings/b1')) return reply(200, { booking });
    if (url.endsWith('/folio-charges')) return reply(200, { folioCharges: [] });
    if (url.endsWith('/room-nights')) return reply(200, { rooms: [] });
    if (url.endsWith('/unsettled-fnb-charges')) return reply(200, { charges: [] });
    if (url.includes('/rate-plans')) return reply(200, { ratePlans: [], suggestedRatePlanId: null });
    if (url.endsWith('/units')) return reply(200, { units: [] });
    return reply(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
  }));
  window.history.pushState({}, '', '/billing/b1');
  render(<App />);
  await screen.findByRole('button', { name: 'Record payment' });
  await waitFor(() => expect(drafts.length).toBeGreaterThan(0));
  return { ui: userEvent.setup(), drafts };
}

const takePayment = () => screen.getByRole('heading', { name: 'Take Payment' }).closest('section')!;

async function record(ui: ReturnType<typeof userEvent.setup>, amount: string, method = 'CASH') {
  await ui.selectOptions(within(takePayment()).getByLabelText('Method'), method);
  await ui.type(within(takePayment()).getByLabelText('Amount'), amount);
  await ui.click(screen.getByRole('button', { name: 'Record payment' }));
}

async function addDiscount(ui: ReturnType<typeof userEvent.setup>) {
  await ui.click(screen.getByRole('button', { name: 'Add discount' }));
  await ui.type(screen.getByLabelText('What the receipt will say'), 'Promo');
  await ui.type(screen.getAllByLabelText('Amount').at(-1)!, '300');
  await ui.click(screen.getAllByRole('button', { name: 'Add discount' }).at(-1)!);
}

describe('BillingPage — balance after an action', () => {
  it('hides every total and says so when the refresh after a payment fails, then recovers', async () => {
    const { ui } = await open((n) => (n === 1 ? reply(200, charged) : n === 2 ? failure() : reply(200, { ...charged, paymentsTotal: 2000, outstandingBalance: 3000, amountDue: 3000, totalAmountDue: 3000 })));
    expect((await screen.findAllByText('₱5,000.00')).length).toBeGreaterThan(1);

    await record(ui, '2000');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Amount due is out of date');
    expect(alert).toHaveTextContent('Server hiccup.');
    expect(within(takePayment()).getByRole('status')).toHaveTextContent("₱2,000.00 Cash recorded. Don't take it again");
    expect(screen.queryByText('₱5,000.00')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Issue receipt' })).toBeDisabled();

    await ui.click(screen.getAllByRole('button', { name: 'Refresh totals' })[0]!);
    expect((await screen.findAllByText('₱3,000.00')).length).toBeGreaterThan(1);
    expect(screen.queryByText('Amount due is out of date')).not.toBeInTheDocument();
  });

  it('shows a deposit taken before any charge as guest credit, and says why no receipt can be issued', async () => {
    const { ui } = await open((n) => reply(200, n === 1 ? noCharges : inCredit));
    await record(ui, '2000');

    await waitFor(() => expect(screen.getAllByText('Guest credit')).toHaveLength(2));
    expect(screen.getAllByText('₱2,000.00').length).toBeGreaterThan(1);
    expect(screen.queryByText('Amount due')).not.toBeInTheDocument();
    expect(within(takePayment()).getByRole('status')).toHaveTextContent('It counts now.');
    expect(screen.getByText(/Nothing is charged yet/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Issue receipt' })).toBeDisabled();
  });

  it('says a GCash payment is waiting for a manager when Amount due does not move', async () => {
    const { ui } = await open((n) => reply(200, n === 1 ? charged : { ...charged, pendingPaymentsTotal: 2000 }));
    await record(ui, '2000', 'GCASH');

    expect(await screen.findByText(/₱2,000.00 more was paid but isn't counted yet/)).toBeInTheDocument();
    expect(within(takePayment()).getByRole('status')).toHaveTextContent('once a manager verifies it');
  });

  it('ignores an older answer that arrives after a newer one', async () => {
    let answerLate: (r: Response) => void = () => {};
    const { ui, drafts } = await open((n) => {
      if (n === 1) return reply(200, charged);
      if (n === 2) return new Promise<Response>((resolve) => (answerLate = resolve));
      return reply(200, { ...charged, outstandingBalance: 3000, amountDue: 3000, totalAmountDue: 3000 });
    });
    await record(ui, '1000');
    await waitFor(() => expect(drafts).toHaveLength(2));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Record payment' })).toBeEnabled());
    await record(ui, '1000');
    expect((await screen.findAllByText('₱3,000.00')).length).toBeGreaterThan(1);

    answerLate(await reply(200, { ...charged, outstandingBalance: 4000, amountDue: 4000, totalAmountDue: 4000 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText('₱4,000.00')).not.toBeInTheDocument();
  });

  it('re-totals when a discount is added, and drops it when starting another receipt', async () => {
    const { ui, drafts } = await open(() => reply(200, charged));
    await addDiscount(ui);
    await waitFor(() => expect(drafts.at(-1)!.deductions).toMatchObject([{ amount: 300 }]));

    await waitFor(() => expect(screen.getByRole('button', { name: 'Issue receipt' })).toBeEnabled());
    await ui.click(screen.getByRole('button', { name: 'Issue receipt' }));
    const before = drafts.length;
    await ui.click(await screen.findByRole('button', { name: 'Back to the bill' }));
    await waitFor(() => expect(drafts.length).toBeGreaterThan(before));
    for (const draft of drafts.slice(before)) expect(draft.deductions ?? []).toEqual([]);
  });

  it('never shows an empty payment history because the list failed to load', async () => {
    const { ui } = await open(() => reply(200, charged), failure);
    await ui.click(screen.getByRole('button', { name: 'Payment history' }));
    expect(await screen.findByText(/recent payments may be missing/)).toBeInTheDocument();
    expect(screen.queryByText('No payments recorded yet.')).not.toBeInTheDocument();
  });

  it('confirms a refund bigger than the credit with the numbers, and shows it apart from payments', async () => {
    const posted: Record<string, unknown>[] = [];
    const { ui } = await open(
      () => reply(200, posted.some((b) => b.confirmRefundOverCredit) ? { ...charged, paymentsTotal: 2000, refundsTotal: 800, outstandingBalance: 3800, amountDue: 3800 } : charged),
      () => reply(200, { payments: [{ id: 'p1', amount: 800, method: 'CASH', kind: 'REFUND', status: 'PENDING', submittedAt: '2026-12-22T01:00:00Z', submittedBy: { fullName: 'C' } }] }),
      (body) => {
        posted.push(body);
        return body.confirmRefundOverCredit
          ? reply(201, { payment: {} })
          : reply(409, { error: { code: 'REFUND_EXCEEDS_CREDIT', message: 'Would leave them owing ₱300.00.' } });
      },
    );
    await ui.click(within(takePayment()).getByRole('radio', { name: 'Refund' }));
    await ui.type(within(takePayment()).getByLabelText('Amount'), '80');
    await ui.click(screen.getByRole('button', { name: 'Record refund' }));
    expect(await within(takePayment()).findByRole('alert')).toHaveTextContent('owing ₱300.00');

    // Changing the amount withdraws the confirmation it no longer matches.
    await ui.type(within(takePayment()).getByLabelText('Amount'), '0');
    expect(within(takePayment()).queryByRole('alert')).not.toBeInTheDocument();
    await ui.click(screen.getByRole('button', { name: 'Record refund' }));
    await ui.click(await screen.findByRole('button', { name: 'Refund anyway' }));

    await waitFor(() => expect(posted.at(-1)).toMatchObject({ amount: 800, kind: 'REFUND', confirmRefundOverCredit: true }));
    expect(await screen.findByText('Plus refunds given')).toBeInTheDocument();
    expect(within(takePayment()).getByRole('status')).toHaveTextContent('₱800.00 Cash refund recorded.');
    await ui.click(screen.getByRole('button', { name: 'Payment history' }));
    expect((await screen.findAllByText('-₱800.00')).length).toBeGreaterThan(0);
  });

  it('offers the kind as one radio group, reachable by arrow keys, and turns the submit button into a refund', async () => {
    const { ui } = await open(() => reply(200, charged));
    const group = within(takePayment()).getByRole('group', { name: 'Payment for' });
    const radios = within(group).getAllByRole('radio');
    expect(radios.map((r) => (r as HTMLInputElement).value)).toEqual(['DOWNPAYMENT', 'BALANCE', 'FULL', 'REFUND']);
    expect(radios[0]).toBeChecked();

    await ui.click(radios[0]!);
    await ui.keyboard('{ArrowRight}');
    expect(radios[1]).toBeChecked();
    expect(screen.getByRole('button', { name: 'Record payment' })).toBeInTheDocument();

    await ui.click(within(group).getByRole('radio', { name: 'Refund' }));
    expect(radios.filter((r) => (r as HTMLInputElement).checked)).toEqual([radios[3]]);
    expect(screen.getByRole('button', { name: 'Record refund' })).toHaveClass('bg-danger-600');
  });

  it('says an unverified refund is already counted, on its own line apart from verified ones', async () => {
    const { ui } = await open(
      (n) => reply(200, n === 1 ? { ...inCredit, refundsTotal: 300 } : { ...inCredit, refundsTotal: 300, pendingRefundsTotal: 1000, outstandingBalance: -700, amountDue: -700 }),
      () => reply(200, { payments: [{ id: 'p1', amount: 1000, method: 'BANK', kind: 'REFUND', status: 'PENDING', submittedAt: '2026-12-22T01:00:00Z', submittedBy: { fullName: 'C' } }] }),
    );
    await ui.click(within(takePayment()).getByRole('radio', { name: 'Refund' }));
    await ui.selectOptions(within(takePayment()).getByLabelText('Method'), 'BANK');
    await ui.type(within(takePayment()).getByLabelText('Amount'), '1000');
    await ui.click(screen.getByRole('button', { name: 'Record refund' }));

    expect((await screen.findByText('Plus refunds given, waiting for a manager to verify')).parentElement).toHaveTextContent('₱1,000.00');
    expect(screen.getByText('Plus refunds given').parentElement).toHaveTextContent('₱300.00');
    expect(within(takePayment()).getByRole('status')).toHaveTextContent("come off the guest's balance now");
    await ui.click(screen.getByRole('button', { name: 'Payment history' }));
    expect((await screen.findAllByText('Yes, waiting for a manager')).length).toBeGreaterThan(0);
  });
});

describe('Receipt guest and stay details (decision 63)', () => {
  const withStay = { ...charged, stay: { checkInDate: '2026-12-30', checkOutDate: '2027-01-02', nightsOfStay: 3, nightsNotHeld: [] } };
  const rows = () => [...document.querySelectorAll('dl > div')].map((r) => r.textContent);
  const issue = async (ui: ReturnType<typeof userEvent.setup>) => {
    await ui.click(screen.getByRole('button', { name: 'Issue receipt' }));
    await screen.findByRole('heading', { name: 'Receipt issued' });
  };

  it('prints every label, who and then the stay, blank where nothing is known', async () => {
    const { ui } = await open(() => reply(200, withStay));
    await issue(ui);
    expect(rows()).toEqual([
      'Date:12/22/2026', 'Bill to:Ana Cruz', 'Contact No.:', 'Email:', 'Address:', 'Check-in Date:', 'Check-out Date:', 'No. of Nights of Stay:',
    ]);
  });

  it('prints what the receipt saved, on Manila dates, even where the booking now differs', async () => {
    receiptExtras = {
      guest: { name: 'Ana Cruz', address: 'Lian, Batangas', contactNo: '0917', email: 'a@example.com' },
      checkInDate: '2026-12-28T16:00:00.000Z', checkOutDate: '2026-12-29T16:00:00.000Z', nightsOfStay: 1,
    };
    const { ui } = await open(() => reply(200, withStay));
    await issue(ui);
    expect(rows().slice(2)).toEqual([
      'Contact No.:0917', 'Email:a@example.com', 'Address:Lian, Batangas', 'Check-in Date:12/29/2026', 'Check-out Date:12/30/2026', 'No. of Nights of Stay:1',
    ]);
  });

  it.each([
    ['both times', '14:00', '12:00', '2027-01-01T16:00:00.000Z', '12/30/2026 02:00:00 PM', '1/2/2027 12:00:00 PM'],
    ['midnight and one missing time', '00:05', null, '2027-01-01T16:00:00.000Z', '12/30/2026 12:05:00 AM', '1/2/2027'],
    ['no time where the date is blank', '14:00', '12:00', null, '12/30/2026 02:00:00 PM', ''],
    ['no times on a day tour', '14:00', '12:00', '2026-12-29T16:00:00.000Z', '12/30/2026', '12/30/2026'],
  ])('prints the standard times beside the dates: %s', async (_name, checkInTime, checkOutTime, checkOutDate, printedIn, printedOut) => {
    receiptExtras = { resort: { ...base.resort, checkInTime, checkOutTime }, checkInDate: '2026-12-29T16:00:00.000Z', checkOutDate, nightsOfStay: null };
    const { ui } = await open(() => reply(200, withStay));
    await issue(ui);
    expect(rows().slice(5, 7)).toEqual([`Check-in Date:${printedIn}`, `Check-out Date:${printedOut}`]);
  });

  it.each([
    [5000, 'Running Balance', '₱5,000.00'],
    [-700, 'Guest Credit', '₱700.00'],
  ])('makes a balance of %i the largest figure, with Total Amount Due under it', async (outstandingBalance, label, figure) => {
    receiptExtras = { outstandingBalance, totalAmountDue: 10000 };
    const { ui } = await open(() => reply(200, withStay));
    await issue(ui);
    const balance = screen.getByText(label);
    const due = screen.getByText('TOTAL AMOUNT DUE');
    expect(balance.compareDocumentPosition(due) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(balance.parentElement!).getByText(figure)).toHaveClass('text-2xl');
    expect(balance.parentElement).toHaveClass('font-bold');
    expect(due.parentElement).not.toHaveClass('font-bold');
  });

  it('shows the booked stay, sends only what was typed, and recounts nights when a date changes', async () => {
    const { ui } = await open(() => reply(200, withStay));
    await ui.click(screen.getByRole('button', { name: 'Dates on receipt' }));
    expect(screen.getByLabelText('Check-in date')).toHaveValue('2026-12-30');
    expect(screen.getByLabelText('No. of nights of stay')).toHaveValue(3);

    fireEvent.change(screen.getByLabelText('Check-out date'), { target: { value: '2027-01-01' } });
    expect(screen.getByLabelText('No. of nights of stay')).toHaveValue(2);
    await ui.type(screen.getByLabelText('Address:'), 'Lian, Batangas');
    await issue(ui);
    expect(issuedBodies[0]).toMatchObject({ guestContact: { address: 'Lian, Batangas' }, checkOutDate: '2027-01-01T00:00:00.000Z', nightsOfStay: 2 });
    expect(issuedBodies[0]).not.toHaveProperty('checkInDate');
  });

  it.each([
    [['2026-12-29', '2026-12-30'], '3 (no room held on the nights of Dec 29–30)'],
    [['2026-12-31', '2027-01-01', '2027-01-03'], '3 (no room held on the nights of Dec 31–Jan 1, Jan 3)'],
    [['2026-12-30'], '3 (no room held on the night of Dec 30)'],
    [[], '3'],
  ])('explains the nights only when there was a gap: %j', async (nightsNotHeld, printed) => {
    receiptExtras = { nightsOfStay: 3, nightsNotHeld };
    const { ui } = await open(() => reply(200, withStay));
    await issue(ui);
    expect(rows()[7]).toBe(`No. of Nights of Stay:${printed}`);
  });

  it('has the guest details on screen without a click, filled from the booking', async () => {
    const { ui } = await open(() => reply(200, { ...withStay, guest: { name: 'Ana Cruz', address: null, contactNo: '0917', email: null } }));
    await waitFor(() => expect(screen.getByLabelText('Contact No.:')).toHaveValue('0917'));
    await ui.type(screen.getByLabelText('Email:'), 'a@example.com');
    await issue(ui);
    expect(issuedBodies[0]).toMatchObject({ guestContact: { address: '', contactNo: '0917', email: 'a@example.com' } });
  });

  it('leaves an untouched stay for the server to fill in', async () => {
    const { ui } = await open(() => reply(200, withStay));
    await issue(ui);
    for (const key of ['checkInDate', 'checkOutDate', 'nightsOfStay']) expect(issuedBodies[0]).not.toHaveProperty(key);
  });
});

describe("Saving the guest's contact details (decision 70)", () => {
  const known = { ...charged, guest: { name: 'Ana Cruz', address: 'Lian', contactNo: '0917', email: null } };
  const contactNo = () => screen.getByLabelText('Contact No.:');
  const ready = () => waitFor(() => expect(contactNo()).toHaveValue('0917'));

  it('saves once typing stops, sending only what changed', async () => {
    const { ui } = await open(() => reply(200, known));
    await ready();
    await ui.type(contactNo(), '12345');
    expect(contactSaves).toEqual([]);
    await waitFor(() => expect(contactSaves).toEqual([{ contactNo: '091712345' }]), { timeout: 2000 });
    expect(await screen.findByText('Details saved')).toBeInTheDocument();
  });

  it('saves on leaving the field, and never puts back a field the cashier cleared', async () => {
    const { ui, drafts } = await open(() => reply(200, known));
    await ready();
    await ui.clear(contactNo());
    await ui.tab();
    await waitFor(() => expect(contactSaves).toEqual([{ contactNo: '' }]));
    const before = drafts.length;
    await ui.click(screen.getAllByRole('button', { name: 'Refresh totals' })[0]!);
    await waitFor(() => expect(drafts.length).toBeGreaterThan(before));
    expect(contactNo()).toHaveValue('');
  });

  it('saves what was typed when the page is left straight away', async () => {
    const { ui } = await open(() => reply(200, known));
    await ready();
    await ui.type(contactNo(), '1');
    cleanup();
    await waitFor(() => expect(contactSaves).toEqual([{ contactNo: '09171' }]));
  });

  it('keeps what was typed when saving fails, says so, and can try again', async () => {
    replyToContactSave = failure;
    const { ui } = await open(() => reply(200, known));
    await ready();
    await ui.type(contactNo(), '1');
    await ui.tab();
    expect(await screen.findByText(/details couldn't be saved/)).toBeInTheDocument();
    expect(contactNo()).toHaveValue('09171');
    replyToContactSave = () => reply(200, {});
    await ui.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Details saved')).toBeInTheDocument();
  });

  it('sends a later edit after the one in flight, never alongside it', async () => {
    let answer: (r: Response) => void = () => {};
    replyToContactSave = () => new Promise<Response>((resolve) => (answer = resolve));
    const { ui } = await open(() => reply(200, known));
    await ready();
    await ui.type(contactNo(), '1');
    await ui.tab();
    await ui.type(contactNo(), '2');
    await ui.tab();
    expect(contactSaves).toHaveLength(1);
    answer(await reply(200, {}));
    await waitFor(() => expect(contactSaves).toEqual([{ contactNo: '09171' }, { contactNo: '091712' }]));
  });
});
