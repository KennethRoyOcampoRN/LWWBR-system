import { useState } from 'react';
import { api, ApiRequestError } from '../lib/api.js';
import { Button } from './Button.js';
import { Field, INPUT_CLASSES } from './Field.js';

export interface RoomNight {
  date: string;
  ratePlanId: string | null;
  ratePlanName: string | null;
  isPicked: boolean;
  unitPrice: number;
  planUnitPrice: number | null;
  isManual: boolean;
  extraGuests: number;
  extraPersonRate: number | null;
  status: 'charged' | 'receipted' | 'uncharged';
  tiedWith: string[];
  // Shown after the plan, such as an exclusive stay's extra-guest step.
  note?: string;
}

export interface RoomNightsView {
  bookingUnitId: string;
  isDayTour: boolean;
  isReceipted: boolean;
  nights: RoomNight[];
  unpriced: { date: string; reason: string }[];
  chargedNights: number;
  totalNights: number | null;
  chargedAmount: number;
  // Set when something needs a person first, such as an old double charge.
  problem?: string | null;
  // Included in the booking's exclusive rate, so never charged by itself.
  isExclusive?: boolean;
}

// The one answer to "is this room charged?", shared by the summary notice,
// the price preview and Manage rooms.
export function roomChargeStatus(view: RoomNightsView | undefined): 'none' | 'partial' | 'full' {
  if (!view) return 'none';
  if (view.isDayTour || view.isExclusive) return 'full';
  if (view.chargedNights === 0) return 'none';
  return view.totalNights !== null && view.chargedNights < view.totalNights ? 'partial' : 'full';
}

export function formatPeso(amount: number): string {
  return `${amount < 0 ? '-' : ''}₱${Math.abs(amount).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// date is a plain calendar date from the server; read as UTC so no
// device's own timezone can shift it.
export function formatNight(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

const STATUS_LABELS: Record<RoomNight['status'], string> = { charged: 'Charged', receipted: 'Receipted', uncharged: 'Not charged' };

export function RoomNights({
  url,
  view,
  ratePlans,
  onChanged,
}: {
  // Whose nights: one room, or a whole exclusive booking.
  url: string;
  view: Pick<RoomNightsView, 'nights' | 'unpriced' | 'problem'>;
  ratePlans: { id: string; name: string }[];
  // What was changed, in words.
  onChanged: (message: string) => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  if (view.problem) {
    return (
      <p role="alert" className="text-sm font-medium text-danger-600">
        {view.problem}
      </p>
    );
  }
  if (view.nights.length === 0 && view.unpriced.length === 0) return null;
  const rows = [
    ...view.nights.map((night) => ({ date: night.date, night, reason: null })),
    ...view.unpriced.map((u) => ({ date: u.date, night: null, reason: u.reason })),
  ].sort((a, b) => (a.date < b.date ? -1 : 1));

  return (
    <ul aria-label="Nights" className="flex flex-col divide-y divide-gray-100 rounded-lg border border-gray-200 text-sm">
      {rows.map(({ date, night, reason }) => (
        <li key={date} className="flex flex-col gap-2 px-3 py-2">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <div className="flex min-w-0 flex-col">
              <span className="font-medium text-ink">{formatNight(date)}</span>
              {night ? (
                <span className="text-xs text-ink-secondary">
                  {night.ratePlanName ?? 'No plan'}
                  {night.isPicked && ' (picked)'}
                  {night.extraGuests > 0 && night.extraPersonRate !== null && ` · ${night.extraGuests} extra × ${formatPeso(night.extraPersonRate)}`}
                  {night.note && ` · ${night.note}`}
                  {night.isManual && night.planUnitPrice !== null && ` · plan price ${formatPeso(night.planUnitPrice)}`}
                </span>
              ) : (
                <span className="text-xs text-warning-600">{reason}</span>
              )}
              {night && night.tiedWith.length > 0 && (
                <span className="text-xs text-warning-600">
                  {night.tiedWith.join(', ')} also {night.tiedWith.length === 1 ? 'covers' : 'cover'} this night. {night.ratePlanName} was used because it is newer.
                </span>
              )}
            </div>
            <div className="flex items-center gap-3">
              {night && <span className={`font-mono tabular-nums ${night.isManual ? 'font-semibold' : ''}`}>{formatPeso(night.unitPrice)}</span>}
              <span className={`text-xs ${night && night.status !== 'uncharged' ? 'text-success-600' : 'text-warning-600'}`}>
                {STATUS_LABELS[night?.status ?? 'uncharged']}
              </span>
              {night?.status !== 'receipted' && (
                <button
                  type="button"
                  aria-label={`Change rate for ${formatNight(date)}`}
                  onClick={() => setEditing(editing === date ? null : date)}
                  className="text-xs font-medium text-brand-700 underline"
                >
                  {editing === date ? 'Close' : 'Change'}
                </button>
              )}
            </div>
          </div>
          {editing === date && (
            <NightEditor
              url={`${url}/nights/${date}`}
              night={night}
              ratePlans={ratePlans}
              onSaved={(what) => {
                setEditing(null);
                onChanged(`${formatNight(date)}: ${what}`);
              }}
            />
          )}
        </li>
      ))}
    </ul>
  );
}

function NightEditor({
  url,
  night,
  ratePlans,
  onSaved,
}: {
  url: string;
  night: RoomNight | null;
  ratePlans: { id: string; name: string }[];
  onSaved: (what: string) => void;
}) {
  const [planId, setPlanId] = useState(night?.isPicked ? (night.ratePlanId ?? '') : '');
  const [price, setPrice] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function save(body: object, what: string) {
    setSaving(true);
    setError(null);
    try {
      await api.patch(url, body);
      onSaved(what);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Could not change this night.');
      setSaving(false);
    }
  }

  const typed = Number(price);
  return (
    <div className="flex flex-col gap-3 rounded-lg bg-gray-50 p-3">
      <div className="flex flex-wrap items-end gap-2">
        <Field label="Rate plan for this night">
          <select className={INPUT_CLASSES} value={planId} onChange={(e) => setPlanId(e.target.value)}>
            <option value="">Choose…</option>
            {ratePlans.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </Field>
        <Button variant="secondary" disabled={saving || !planId} onClick={() => void save({ kind: 'PLAN', ratePlanId: planId }, `now uses ${ratePlans.find((p) => p.id === planId)?.name}.`)}>
          Use this plan
        </Button>
        {(night?.isPicked || night?.isManual) && (
          <Button variant="secondary" disabled={saving} onClick={() => void save({ kind: 'AUTO' }, 'back to its automatic rate.')}>
            Use automatic rate
          </Button>
        )}
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <Field label="Or type a price (₱)">
          <input type="number" min={0} step="0.01" className={`${INPUT_CLASSES} w-32`} value={price} onChange={(e) => setPrice(e.target.value)} />
        </Field>
        <Field label="Reason">
          <input className={INPUT_CLASSES} value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
        <Button
          variant="secondary"
          disabled={saving || price === '' || !(typed >= 0) || !reason.trim()}
          onClick={() => void save({ kind: 'PRICE', unitPrice: typed, reason: reason.trim() }, `price set to ${formatPeso(typed)}.`)}
        >
          Set price
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-xs font-medium text-danger-600">
          {error}
        </p>
      )}
    </div>
  );
}

interface CheckoutChangeProposal {
  unitCode: string;
  oldNights: number;
  newNights: number;
  oldAmount: number;
  newAmount: number;
  added: { description: string; qty: number; unitPrice: number; amount: number }[];
  notes: string[];
}

function nightCount(n: number): string {
  return `${n} night${n === 1 ? '' : 's'}`;
}

interface CheckoutChangeOutcome {
  unitCode: string;
  oldCheckOut: string | null;
  newCheckOut: string;
  isCharged: boolean;
  billing: { oldNights: number; newNights: number; oldAmount: number; newAmount: number } | null;
}

function dayBefore(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

// A checkout date is easily misread as the last night in the list, so both
// are always given together.
export function checkOutText(date: string): string {
  return `${formatNight(date)} (last night ${formatNight(dayBefore(date))})`;
}

function describeOutcome({ unitCode, oldCheckOut, newCheckOut, isCharged, billing }: CheckoutChangeOutcome): string {
  const date =
    oldCheckOut === newCheckOut
      ? `${unitCode} already checks out ${checkOutText(newCheckOut)}, so the date was not changed.`
      : `${unitCode} now checks out ${checkOutText(newCheckOut)}.`;
  if (billing) {
    return `${date} ${nightCount(billing.oldNights)} → ${nightCount(billing.newNights)}, ${formatPeso(billing.oldAmount)} → ${formatPeso(billing.newAmount)}.`;
  }
  if (oldCheckOut === newCheckOut) return date;
  return `${date} ${isCharged ? 'The total did not change.' : 'Nothing is charged yet, so there was nothing to re-price.'}`;
}

// Extends or corrects the checkout date of one room, or of a whole exclusive
// booking. If it is charged the
// server answers with the numbers first, and nothing changes until they
// are confirmed. Every way this can end says so here, next to the button,
// and stays until closed (decision 72).
export function ChangeCheckoutDate({
  url,
  currentCheckOut,
  onChanged,
  onClose,
}: {
  url: string;
  currentCheckOut: string;
  onChanged: (notices: { unitCode: string; message: string }[]) => void;
  onClose: () => void;
}) {
  const [date, setDate] = useState(currentCheckOut);
  const [proposal, setProposal] = useState<CheckoutChangeProposal | null>(null);
  // Someone else has the whole resort on the new nights, and nothing is
  // charged yet, so there are no amounts to show (decision 81).
  const [soldMessage, setSoldMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function submit(confirm: boolean) {
    setError(null);
    setDone(null);
    // A half-typed or impossible date reads as empty.
    if (!date) {
      setError('Enter the full checkout date: month, day and year.');
      return;
    }
    setSaving(true);
    try {
      const res = await api.patch<{ roomChargeNotices: { unitCode: string; message: string }[]; outcome: CheckoutChangeOutcome }>(
        `${url}/checkout-date`,
        { checkOutDate: date, confirm },
      );
      setProposal(null);
      setSoldMessage(null);
      setDone([describeOutcome(res.outcome), ...res.roomChargeNotices.map((n) => n.message)].join(' '));
      onChanged(res.roomChargeNotices);
    } catch (err) {
      if (err instanceof ApiRequestError && err.code === 'STAY_CHANGE' && err.details) setProposal(err.details as CheckoutChangeProposal);
      else if (err instanceof ApiRequestError && err.code === 'RESORT_SOLD') setSoldMessage(err.message);
      else {
        setSoldMessage(null);
        setProposal(null);
        setError(err instanceof ApiRequestError ? err.message : 'The server could not be reached, so the checkout date may not have changed. Check it above before trying again.');
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-2">
        <Field label="New checkout date">
          <input
            type="date"
            className={INPUT_CLASSES}
            value={date}
            onChange={(e) => {
              setDate(e.target.value);
              setProposal(null);
              setSoldMessage(null);
              setError(null);
              setDone(null);
            }}
          />
        </Field>
        {!proposal && !soldMessage && (
          <>
            <Button variant="secondary" disabled={saving} onClick={() => void submit(false)}>
              {saving ? 'Checking…' : 'Change date'}
            </Button>
            <Button variant="secondary" onClick={onClose}>
              Close
            </Button>
          </>
        )}
      </div>
      {done && (
        <p role="status" className="rounded-lg border border-gray-300 bg-gray-50 p-3 text-sm font-medium text-ink">
          {done}
        </p>
      )}
      {soldMessage && (
        <div role="alert" className="flex flex-col gap-2 rounded-lg border border-warning-600/40 bg-warning-50 p-3 text-sm text-ink">
          <p className="font-medium">{soldMessage}</p>
          <div className="flex gap-2">
            <Button disabled={saving} onClick={() => void submit(true)}>
              {saving ? 'Saving…' : 'Change date anyway'}
            </Button>
            <Button variant="secondary" onClick={onClose}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {proposal && (
        <div role="alert" className="flex flex-col gap-2 rounded-lg border border-warning-600/40 bg-warning-50 p-3 text-sm text-ink">
          <p className="font-medium">
            {proposal.unitCode}: {nightCount(proposal.oldNights)} → {nightCount(proposal.newNights)}, {formatPeso(proposal.oldAmount)} →{' '}
            {formatPeso(proposal.newAmount)}
          </p>
          {proposal.added.map((line) => (
            <p key={`${line.description}-${line.unitPrice}`} className="text-xs">
              + {line.description}: {line.qty} × {formatPeso(line.unitPrice)} = {formatPeso(line.amount)}
            </p>
          ))}
          {proposal.notes.map((note) => (
            <p key={note} className="text-xs">
              {note}
            </p>
          ))}
          <div className="flex gap-2">
            <Button disabled={saving} onClick={() => void submit(true)}>
              {saving ? 'Saving…' : 'Confirm new date'}
            </Button>
            <Button variant="secondary" onClick={onClose}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm font-medium text-danger-600">
          {error}
        </p>
      )}
    </div>
  );
}
