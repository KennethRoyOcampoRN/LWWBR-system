import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { PAYMENT_METHOD_LABELS, type PaymentMethodKey } from '@lwwbr/shared';
import { api, ApiRequestError } from '../lib/api.js';
import { Button } from './Button.js';
import { isReasonGiven, NO_REASON_YET, VoidReason } from './VoidReason.js';

interface DeletionPreview {
  bookingNumber: string;
  guestName: string;
  rooms: string[];
  totalCharged: number;
  totalPaid: number;
  payments: { amount: number; method: PaymentMethodKey; kind: string; status: string }[];
  alsoOpen: string[];
  seen: string;
  completed: string | null;
  standingReceipts: { id: string; bookingId: string; number: string; amount: number }[];
  asksAboutCleaning: boolean;
  others: { guestName: string; rooms: string[] }[];
}

const peso = (amount: number) => `₱${amount.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const list = (items: string[]) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);

// Says what deleting this booking removes, asks why, and deletes it (decision
// 96). `version` changes when the page's own figures do, so what is shown here
// is read again. The server refuses if it still differs from what was shown.
export function DeleteBooking({
  bookingId,
  version,
  canVoid,
  onVoid,
  onClose,
  onDeleted,
}: {
  bookingId: string;
  version: string;
  canVoid: boolean;
  onVoid: (receiptId: string) => void;
  onClose: () => void;
  onDeleted: (deleted: { bookingNumber: string; guestName: string }) => void;
}) {
  const [preview, setPreview] = useState<DeletionPreview | null>(null);
  const [answer, setAnswer] = useState(NO_REASON_YET);
  const [needsCleaning, setNeedsCleaning] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reads, setReads] = useState(0);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let isCurrent = true;
    api
      .get<{ deletion: DeletionPreview }>(`/bookings/${bookingId}/deletion`)
      .then((res) => isCurrent && setPreview(res.deletion))
      .catch((err) => isCurrent && setError(err instanceof ApiRequestError ? err.message : 'Could not read this booking.'));
    return () => {
      isCurrent = false;
    };
  }, [bookingId, version, reads]);
  useEffect(() => {
    box.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }, []);

  async function submit() {
    if (!preview || !isReasonGiven(answer)) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.post<{ deleted: { bookingNumber: string; guestName: string } }>(`/bookings/${bookingId}/delete`, {
        reason: answer.reason,
        note: answer.note.trim() || undefined,
        seen: preview.seen,
        roomsNeedCleaning: needsCleaning ?? undefined,
      });
      onDeleted(res.deleted);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Could not delete this booking.');
      // Whatever stopped it, show the figures as they are now.
      setReads((n) => n + 1);
      setBusy(false);
    }
  }

  const alert = error && (
    <p role="alert" className="rounded-lg border border-danger-600 bg-danger-50 p-2 text-sm font-medium text-ink">
      {error}
    </p>
  );
  const close = (label: string) => (
    <Button variant="secondary" onClick={onClose}>
      {label}
    </Button>
  );
  const frame = (children: React.ReactNode) => (
    <div ref={box} role="group" aria-label="Delete booking" className="flex scroll-m-4 flex-col items-start gap-3 rounded-lg border-2 border-danger-600 bg-white p-4 text-sm text-ink">
      {children}
    </div>
  );
  if (!preview) return frame(<>{alert || <p>Reading this booking…</p>}{close('Close')}</>);
  if (preview.completed) return frame(<><p className="font-medium">{preview.completed}</p>{close('Close')}</>);

  const { standingReceipts: standing } = preview;
  if (standing.length > 0) {
    return frame(
      <>
        <p className="font-medium">
          Receipt {list(standing.map((r) => `${r.number} (${peso(r.amount)})`))} must be voided first. The guest may be holding it.
        </p>
        {canVoid ? (
          <div className="flex flex-wrap gap-2">
            {standing.map((r) =>
              r.bookingId === bookingId ? (
                <Button key={r.id} onClick={() => onVoid(r.id)}>
                  Void {r.number}…
                </Button>
              ) : (
                <Link key={r.id} to={`/billing/${r.bookingId}`} className="self-center font-medium text-brand-700 underline">
                  Open the bill {r.number} was issued from
                </Link>
              ),
            )}
            {close('Keep booking')}
          </div>
        ) : (
          <>
            <p>Ask a cashier or manager to void it.</p>
            {close('Close')}
          </>
        )}
      </>,
    );
  }

  const counted = preview.payments.filter((p) => p.status !== 'REJECTED');
  const isReady = isReasonGiven(answer) && (!preview.asksAboutCleaning || needsCleaning !== null);
  return frame(
    <>
      <h2 className="text-base font-semibold">
        Delete booking {preview.bookingNumber}, {preview.guestName}?
      </h2>
      <ul className="flex list-disc flex-col gap-1 pl-5">
        {preview.rooms.length > 0 && <li>{list(preview.rooms)} will be released.</li>}
        <li>{peso(preview.totalCharged)} of charges will leave your screens.</li>
        {counted.length > 0 && (
          <li className="font-semibold text-danger-600">
            {list(counted.map((p) => `${peso(p.amount)} ${PAYMENT_METHOD_LABELS[p.method]}${p.kind === 'REFUND' ? ' refund' : ''}`))} recorded on it will not move to another booking. Record again what still applies.
          </li>
        )}
        {preview.alsoOpen.map((line) => (
          <li key={line}>{line}. Nothing will remind you of it afterwards.</li>
        ))}
        {preview.others.map((o, i) => (
          <li key={i}>
            {o.guestName}{o.rooms.length > 0 && ` (${o.rooms.join(', ')})`} is also under {preview.bookingNumber} and stays.
            {counted.length > 0 && ' Payments deleted here stop counting on that bill.'}
          </li>
        ))}
      </ul>
      <p>This is recorded with your name for the manager.</p>
      <VoidReason question="Why is it being deleted?" value={answer} onChange={setAnswer} />
      {preview.asksAboutCleaning && (
        <fieldset>
          <legend className="mb-2 font-medium">Do the rooms need cleaning?</legend>
          <div className="flex flex-wrap gap-4">
            {([['Yes, send housekeeping', true], ['No, they are ready', false]] as const).map(([label, value]) => (
              <label key={label} className="flex items-center gap-2">
                <input type="radio" name="needs-cleaning" checked={needsCleaning === value} onChange={() => setNeedsCleaning(value)} />
                {label}
              </label>
            ))}
          </div>
        </fieldset>
      )}
      {alert}
      <div className="flex flex-wrap gap-2">
        {close('Keep booking')}
        <Button variant="danger" onClick={() => void submit()} disabled={busy || !isReady}>
          {busy ? 'Deleting…' : 'Delete this booking'}
        </Button>
      </div>
    </>,
  );
}
