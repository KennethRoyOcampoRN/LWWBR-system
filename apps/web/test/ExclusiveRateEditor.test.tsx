import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ExclusiveRateEditor } from '../src/components/ExclusiveRateEditor.js';

const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

function setup() {
  const sent: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => {
    sent.push(JSON.parse(init.body as string));
    return Promise.resolve({ status: 200, ok: true, json: () => Promise.resolve({}) } as Response);
  }));
  render(<ExclusiveRateEditor plan={{ id: 'p', name: 'Exclusive', exclusiveRate: null, includedGuests: null, brackets: [] }} onSaved={() => {}} onClose={() => {}} />);
  return sent;
}

it('makes the top of the ladder an explicit choice, and leaves no gaps between steps', async () => {
  const sent = setup();
  click('Save exclusive rate');
  expect(screen.getByRole('alert')).toHaveTextContent('Enter the price per night.');
  fill('Whole resort, per night (₱)', '80000');
  click('Save exclusive rate');
  expect(screen.getByRole('alert')).toHaveTextContent('Enter how many guests the price includes.');
  fill('Guests included in that price', '100');
  click('Add a step');
  fill('Step 1: up to', '10');
  fill('Step 1: adds (₱)', '5000');
  click('Save exclusive rate');
  expect(screen.getByRole('alert')).toHaveTextContent('Choose what happens above the last step.');

  click('Add a step');
  expect(screen.getByText('From 11')).toBeInTheDocument();
  fill('Step 2: adds (₱)', '9000');
  // A total, not a price: the second step is added to the first.
  expect(screen.getByText('1–10 extra: ₱5,000.00 a night in total')).toBeInTheDocument();
  fireEvent.click(screen.getByLabelText('The last step has no upper limit: 11 or more extra guests pay ₱14,000.00 a night in total'));
  expect(screen.getByText('11 or more: ₱14,000.00 a night in total')).toBeInTheDocument();
  click('Save exclusive rate');
  await waitFor(() => expect(sent).toEqual([{ rate: 80000, includedGuests: 100, brackets: [{ fromGuests: 1, toGuests: 10, price: 5000 }, { fromGuests: 11, toGuests: null, price: 9000 }] }]));
  expect(await screen.findByRole('status')).toHaveTextContent('Exclusive saved.');
});

it('can stop the ladder instead', async () => {
  const sent = setup();
  fill('Whole resort, per night (₱)', '80000');
  fill('Guests included in that price', '100');
  click('Add a step');
  fill('Step 1: up to', '10');
  fill('Step 1: adds (₱)', '5000');
  fireEvent.click(screen.getByLabelText('Stop at 10, which is ₱5,000.00 a night in total: a larger group is refused until the cashier types a price to add to that'));
  click('Save exclusive rate');
  await waitFor(() => expect(sent).toEqual([{ rate: 80000, includedGuests: 100, brackets: [{ fromGuests: 1, toGuests: 10, price: 5000 }] }]));
});
