import { Link } from 'react-router-dom';
import { Button } from './Button.js';
import { formatPeso } from './RoomNights.js';

// A receipt that no longer says what the guest has paid, and the way out:
// void it and issue its replacement (spec.md §13 decision 90).

export interface ReceiptOutOfDate {
  notShown: number;
  refunded: number;
}

// What issuing a new receipt by hand would lose (decision 91).
export interface VoidCost {
  discounts: { label: string; amount: number }[];
  leftBehind: { bookingId: string; rooms: string[]; status: string; charges: number; payments: number }[];
}

const LEFT_BECAUSE: Record<string, string> = { CHECKED_OUT: 'checked out', CANCELLED: 'cancelled', NO_SHOW: 'a no-show' };
const roomsOf = (rooms: string[]) => (rooms.length > 0 ? rooms.join(', ') : 'Another booking in this group');

export function describeVoidCost(cost: VoidCost): string[] {
  return [
    ...(cost.discounts.length > 0 ? [`Type again: ${cost.discounts.map((d) => `${d.label}, ${formatPeso(d.amount)}`).join('; ')}. Otherwise the guest is billed that much more.`] : []),
    ...cost.leftBehind.map((b) => {
      const what = [b.charges > 0 && `${formatPeso(b.charges)} of charges`, b.payments > 0 && `${formatPeso(b.payments)} of payments`].filter(Boolean).join(' and ');
      return `${roomsOf(b.rooms)} (${LEFT_BECAUSE[b.status] ?? 'no longer active'}): ${what} won't be on a new receipt from this page.`;
    }),
  ];
}

export function VoidCostNotice({ cost, isOutOfDate, busy, onReissue }: { cost: VoidCost; isOutOfDate: boolean; busy: boolean; onReissue: () => void }) {
  const lines = describeVoidCost(cost);
  return (
    <div className="flex w-full flex-col items-start gap-2 text-sm text-ink">
      <p>Take back the guest's copy. Once voided it is no longer good.</p>
      {lines.length > 0 && (
        <>
          <p className="font-semibold">If you issue a new one yourself, it will not carry these over:</p>
          <ul className="list-disc pl-5">
            {lines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          {cost.leftBehind.map((b) => (
            <Link key={b.bookingId} to={`/billing/${b.bookingId}`} className="font-medium text-brand-700 underline">
              Open the bill for {roomsOf(b.rooms)}
            </Link>
          ))}
        </>
      )}
      {isOutOfDate && (
        <div className="flex w-full flex-col items-start gap-2 border-y border-amber-300 py-3">
          <p>
            This receipt is out of date. <strong>Void and reissue</strong> replaces it in one step{lines.length > 0 ? ' and keeps all of this' : ''}.
          </p>
          <Button type="button" disabled={busy} onClick={onReissue}>
            Void and reissue
          </Button>
          <p>Or void it without replacing it:</p>
        </div>
      )}
    </div>
  );
}

export interface ReissueProposal {
  oldNumber: string;
  newNumber: string;
  charges: number;
  discount: number;
  paid: number;
  balance: number;
  notes: string[];
}

export function OutOfDateNotice({ outOfDate, busy, onReissue }: { outOfDate: ReceiptOutOfDate; busy: boolean; onReissue: () => void }) {
  return (
    <div className="flex flex-col items-start gap-2 rounded-lg border border-warning-600/40 bg-warning-50 p-3 text-sm text-ink">
      <p className="font-semibold">This receipt is out of date</p>
      {outOfDate.notShown > 0 && <p>The guest has paid {formatPeso(outOfDate.notShown)} that it doesn't show.</p>}
      {outOfDate.refunded > 0 && <p>It shows {formatPeso(outOfDate.refunded)} as paid that has been refunded.</p>}
      <Button disabled={busy} onClick={onReissue}>
        Void and reissue
      </Button>
    </div>
  );
}

export function ReissueConfirm({ proposal, busy, onConfirm, onCancel }: { proposal: ReissueProposal; busy: boolean; onConfirm: () => void; onCancel: () => void }) {
  const rows: [string, string][] = [
    ['Charges', formatPeso(proposal.charges)],
    ...(proposal.discount > 0 ? [['Less discounts', `-${formatPeso(proposal.discount)}`] as [string, string]] : []),
    ['Less payments', `-${formatPeso(proposal.paid)}`],
    [proposal.balance < 0 ? 'Guest credit' : 'Balance left', formatPeso(Math.abs(proposal.balance))],
  ];
  return (
    <div role="alert" className="flex flex-col gap-3 rounded-lg border-2 border-warning-600 bg-warning-50 p-3 text-sm text-ink">
      <p className="text-base font-semibold">Take back the guest's copy of {proposal.oldNumber} first</p>
      <p>
        It will be void and shows the wrong amount paid. {proposal.newNumber} replaces it and will say:
      </p>
      <dl className="flex flex-col gap-1">
        {rows.map(([label, value], i) => (
          <div key={label} className={`flex justify-between gap-2 ${i === rows.length - 1 ? 'border-t border-gray-300 pt-1 font-semibold' : ''}`}>
            <dt>{label}</dt>
            <dd className="font-mono tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      {proposal.notes.map((note) => (
        <p key={note}>{note}</p>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy} onClick={onConfirm}>
          {busy ? 'Reissuing…' : 'I have the old copy, reissue'}
        </Button>
        <Button variant="secondary" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
