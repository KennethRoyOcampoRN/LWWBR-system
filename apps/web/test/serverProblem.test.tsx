import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';

const answer = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status }));
const down = () => answer(503, { error: { code: 'DATABASE_DOWN', message: 'Its database is not answering.' } });
const signedOut = () => answer(401, { error: { code: 'UNAUTHENTICATED', message: 'x' } });
const serve = (routes: Record<string, () => Promise<Response>>) =>
  vi.stubGlobal('fetch', vi.fn((url: string) => (routes[url.replace('/api/v1', '')] ?? signedOut)()));

beforeEach(() => void vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  ['signed in', { '/auth/me': down }],
  ['signed in, with a session due for renewal', { '/auth/me': signedOut, '/auth/refresh': down }],
  ['signed out', { '/auth/me': signedOut, '/auth/refresh': signedOut, '/health/database': down }],
  ['the server itself not there', { '/auth/me': () => Promise.reject(new TypeError('Failed to fetch')) }],
])('with the database down it says so, and asks for no password: %s', async (_name, routes) => {
  serve(routes);
  render(<App />);
  expect(await screen.findByText('The system is not working right now')).toBeInTheDocument();
  expect(screen.getByRole('alert')).toHaveTextContent(/database is not answering|could not be reached/);
  expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
  // Opens by itself once the database is back.
  serve({ '/health/database': () => answer(200, { status: 'ok' }) });
  await act(() => vi.advanceTimersByTimeAsync(5100));
  expect(await screen.findByLabelText('Password')).toBeInTheDocument();
});
