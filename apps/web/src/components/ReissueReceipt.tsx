import { Button } from './Button.js';
import { formatPeso } from './RoomNights.js';

// A receipt that no longer says what the guest has paid, and the way out:
// void it and issue its replacement (spec.md §13 decision 90).

export interface ReceiptOutOfDate {
  notShown: number;
  refunded: number;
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
