import { formatPeso } from './RoomNights.js';

// Where a booking stands: room charged, paid, on a receipt, and which of
// them is next (spec.md §13 decision 89). Worked out from the booking every
// time. It is advice and a shortcut: it never acts and never blocks.

export type ProgressKey = 'room' | 'payment' | 'receipt';
type State = 'done' | 'open' | 'waiting';
export interface ProgressPart {
  key: ProgressKey;
  state: State;
  text: string;
}

export interface ProgressInput {
  // Null while it is loading or couldn't be refreshed.
  // `uncharged` holds one sentence per room, such as "R01 not charged yet".
  rooms: { held: string[]; uncharged: string[]; amount: number } | null;
  money: { charges: number; paid: number; due: number; pending: number; notOnReceipt: number } | null;
  // Standing receipts, newest first.
  receipts: { number: string; isOutOfDate: boolean }[];
  // Cancelled or no-show: nothing is next.
  isClosed: boolean;
}

function list(codes: string[]): string {
  return codes.length > 3 ? `${codes.length} rooms` : codes.join(', ');
}

function roomPart(rooms: ProgressInput['rooms']): ProgressPart {
  const part = (state: State, text: string): ProgressPart => ({ key: 'room', state, text });
  if (!rooms) return part('open', 'Checking…');
  if (rooms.uncharged.length > 0) return part('open', rooms.uncharged.length > 2 ? `${rooms.uncharged.length} of ${rooms.held.length} rooms not fully charged` : rooms.uncharged.join('. '));
  if (rooms.held.length === 0) return part(rooms.amount > 0 ? 'done' : 'open', rooms.amount > 0 ? `Charged, ${formatPeso(rooms.amount)}` : 'No room on this booking');
  return part('done', `${list(rooms.held)} charged, ${formatPeso(rooms.amount)}`);
}

function paymentPart(money: ProgressInput['money']): ProgressPart {
  const part = (state: State, text: string): ProgressPart => ({ key: 'payment', state, text });
  if (!money) return part('open', 'Refresh the totals first');
  const { charges, paid, due, pending } = money;
  const waiting = `${formatPeso(pending)} waiting for a manager to verify`;
  // Money already handed over must never look like money still to collect.
  if (pending > 0 && pending >= due) return part('waiting', waiting);
  if (due < 0) return part('done', `${formatPeso(-due)} paid ahead`);
  if (due === 0) return charges > 0 ? part('done', 'Fully paid') : part('open', 'Nothing charged yet');
  return part('open', [paid > 0 && `${formatPeso(paid)} paid`, `${formatPeso(due)} still due`, pending > 0 && waiting].filter(Boolean).join(', '));
}

function receiptPart(money: ProgressInput['money'], receipts: ProgressInput['receipts']): ProgressPart {
  const part = (state: State, text: string): ProgressPart => ({ key: 'receipt', state, text });
  if (!money) return part('open', 'Refresh the totals first');
  const old = receipts.find((r) => r.isOutOfDate);
  if (old) return part('open', `${old.number} is out of date`);
  if (money.notOnReceipt > 0) return part('open', `${formatPeso(money.notOnReceipt)} not on a receipt yet`);
  if (money.charges === 0) return part('open', 'Nothing to put on one yet');
  return part('done', receipts.length === 1 ? `Everything is on ${receipts[0]!.number}` : 'Everything is on a receipt');
}

export function bookingProgress(input: ProgressInput): { parts: ProgressPart[]; next: ProgressKey | null } {
  const { rooms, money, receipts, isClosed } = input;
  const parts = [roomPart(rooms), paymentPart(money), receiptPart(money, receipts)];
  const payment = parts[1]!;
  let next: ProgressKey | null = null;
  if (isClosed || !rooms || !money) next = null;
  else if (rooms.uncharged.length > 0) next = 'room';
  else if (payment.state === 'waiting') next = null;
  else if (money.due > 0) next = 'payment';
  else if (money.notOnReceipt > 0 || receipts.some((r) => r.isOutOfDate)) next = 'receipt';
  return { parts, next };
}

const NAMES: Record<ProgressKey, string> = { room: 'Room', payment: 'Payment', receipt: 'Receipt' };
const MARKS: Record<State, string> = { done: '✓', open: '○', waiting: '…' };
const SPOKEN: Record<State, string> = { done: 'done', open: 'not done', waiting: 'waiting' };

export function BookingProgress({ input, onGo }: { input: ProgressInput; onGo: (key: ProgressKey, state: State) => void }) {
  const { parts, next } = bookingProgress(input);
  return (
    <nav aria-label="Where this booking stands" className="grid grid-cols-1 divide-y divide-gray-200 overflow-hidden rounded-xl border border-gray-200 bg-white sm:grid-cols-3 sm:divide-x sm:divide-y-0">
      {parts.map(({ key, state, text }) => {
        const isNext = key === next;
        return (
          <button
            key={key}
            type="button"
            aria-current={isNext ? 'step' : undefined}
            onClick={() => onGo(key, state)}
            className={`flex items-start gap-2.5 border-b-4 px-4 pb-2 pt-3 text-left text-sm focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand-600 ${
              isNext ? 'border-b-brand-600 bg-brand-50' : 'border-b-transparent hover:bg-gray-50'
            }`}
          >
            <span aria-hidden="true" className={`w-4 shrink-0 text-base font-bold leading-5 ${state === 'done' ? 'text-success-600' : isNext ? 'text-brand-700' : 'text-ink-secondary'}`}>
              {isNext ? '→' : MARKS[state]}
            </span>
            <span className="min-w-0">
              <span className="font-semibold text-ink">{NAMES[key]}</span>
              <span className="sr-only">, {SPOKEN[state]}</span>
              {isNext && <span className="ml-1.5 text-xs font-bold uppercase tracking-wide text-brand-700">Next</span>}
              <span className="block break-words text-ink-secondary">{text}</span>
            </span>
          </button>
        );
      })}
    </nav>
  );
}
