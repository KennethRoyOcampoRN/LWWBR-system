import { useState } from 'react';
import { ApiRequestError } from '../lib/api.js';
import { Button } from './Button.js';
import { Field, INPUT_CLASSES } from './Field.js';
import { formatPeso } from './RoomNights.js';

// The question the server asks before it changes an exclusive booking
// (spec.md §13 decisions 78 to 80): the guest count, and what the extra guests will cost. The numbers all come from the
// server; this only shows them and sends the answer back.

export type BracketChoice = { kind: 'AUTO' } | { kind: 'KEEP' } | { kind: 'PRICE'; unitPrice: number; reason: string };

export interface ExclusiveAnswer {
  guests?: number;
  bracket: BracketChoice;
  confirm: boolean;
}

export const NO_ANSWER: ExclusiveAnswer = { bracket: { kind: 'AUTO' }, confirm: false };

interface StepLine {
  description: string;
  qty: number;
  amount: number;
}

export interface ExclusiveQuestion {
  message: string;
  // What the server was told when it asked.
  answered: ExclusiveAnswer;
  guests: number | null;
  needsPrice: boolean;
  canKeep: boolean;
  before: StepLine[];
  after: StepLine[];
  notes: string[];
}

export function exclusiveQuestion(err: unknown, answered: ExclusiveAnswer): ExclusiveQuestion | null {
  if (!(err instanceof ApiRequestError) || (err.code !== 'EXCLUSIVE_CHANGE' && err.code !== 'EXCLUSIVE_CONFIRM')) return null;
  const details = (err.details ?? {}) as Partial<ExclusiveQuestion>;
  return {
    message: err.message,
    answered,
    guests: details.guests ?? null,
    needsPrice: details.needsPrice ?? false,
    canKeep: details.canKeep ?? false,
    before: details.before ?? [],
    after: details.after ?? [],
    notes: details.notes ?? [],
  };
}

const stepText = (l: StepLine) => `${l.description}, ${l.qty} night${l.qty === 1 ? '' : 's'}: ${formatPeso(l.amount)}`;

// Give it a key that changes with the question, so an answer typed for one
// never carries into the next.
export function ExclusivePrompt({
  question,
  busy,
  confirmLabel,
  asksGuests = true,
  onAnswer,
  onCancel,
}: {
  question: ExclusiveQuestion;
  busy: boolean;
  confirmLabel: string;
  // Off where the form around it already has the guest count. A typed price
  // is then the whole answer, with no totals to come back and confirm.
  asksGuests?: boolean;
  onAnswer: (answer: ExclusiveAnswer) => void;
  onCancel: () => void;
}) {
  const asked = question.answered.bracket;
  const [guests, setGuests] = useState(question.guests === null ? '' : String(question.guests));
  const [kind, setKind] = useState<BracketChoice['kind']>(question.needsPrice ? 'PRICE' : asked.kind);
  const [price, setPrice] = useState(asked.kind === 'PRICE' ? String(asked.unitPrice) : '');
  const [reason, setReason] = useState(asked.kind === 'PRICE' ? asked.reason : '');
  const [missing, setMissing] = useState<string | null>(null);

  // Anything different from what the numbers above were worked out for has to
  // be worked out again before it can be confirmed.
  const isSameAnswer =
    (!asksGuests || Number(guests) === question.guests) &&
    kind === asked.kind &&
    (asked.kind !== 'PRICE' || (Number(price) === asked.unitPrice && reason.trim() === asked.reason)) &&
    !question.needsPrice;
  const offersSteps = question.needsPrice || question.canKeep || question.before.length > 0 || question.after.length > 0;

  function submit() {
    setMissing(null);
    const count = Number(guests);
    if (asksGuests && (!Number.isInteger(count) || count < 1)) return setMissing('Enter how many guests there are in total, children included.');
    if (kind === 'PRICE' && (price.trim() === '' || !(Number(price) >= 0))) return setMissing('Enter a price per night for the guests above the last step.');
    if (kind === 'PRICE' && !reason.trim()) return setMissing('Enter a reason for the typed price.');
    onAnswer({
      guests: asksGuests ? count : question.answered.guests,
      bracket: kind === 'PRICE' ? { kind, unitPrice: Number(price), reason: reason.trim() } : { kind },
      confirm: isSameAnswer,
    });
  }

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-warning-600/40 bg-warning-50 p-3 text-sm text-ink">
      <p role="alert" className="font-medium">
        {question.message}
      </p>
      {(question.before.length > 0 || question.after.length > 0) && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
          <dt>Now</dt>
          <dd>{question.before.map(stepText).join('; ') || 'No extra-guest charge'}</dd>
          <dt>New</dt>
          <dd className="font-medium">{question.needsPrice ? 'Needs a price' : question.after.map(stepText).join('; ') || 'No extra-guest charge'}</dd>
        </dl>
      )}
      {question.notes.map((note) => (
        <p key={note} className="text-xs">
          {note}
        </p>
      ))}
      {asksGuests && (
        <Field label="Guests in total, children included">
          <input type="number" min={1} step={1} className={`${INPUT_CLASSES} w-32`} value={guests} onChange={(e) => setGuests(e.target.value)} />
        </Field>
      )}
      {offersSteps && (
        <fieldset className="flex flex-col gap-1">
          <legend className="mb-1 font-medium">Extra guests</legend>
          {(
            [
              ['AUTO', "Use the plan's prices"],
              ['KEEP', 'Keep the charges they have now'],
              ['PRICE', 'Type a price for the guests above the last step'],
            ] as const
          )
            .filter(([key]) => (key === 'KEEP' ? question.canKeep : key === 'AUTO' || question.needsPrice || asked.kind === 'PRICE'))
            .map(([key, label]) => (
              <label key={key} className="flex items-center gap-2">
                <input type="radio" name="extra-guest-price" checked={kind === key} onChange={() => setKind(key)} />
                {label}
              </label>
            ))}
          {kind === 'PRICE' && (
            <div className="flex flex-wrap gap-2 pt-1">
              <p className="w-full text-xs text-ink-secondary">Added on top of the steps below it, as its own line on the bill.</p>
              <Field label="Price per night (₱)">
                <input type="number" min={0} step="0.01" className={`${INPUT_CLASSES} w-32`} value={price} onChange={(e) => setPrice(e.target.value)} />
              </Field>
              <Field label="Reason for this price">
                <input className={INPUT_CLASSES} value={reason} onChange={(e) => setReason(e.target.value)} />
              </Field>
            </div>
          )}
        </fieldset>
      )}
      {missing && (
        <p role="alert" className="text-xs font-medium text-danger-600">
          {missing}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy} onClick={submit}>
          {busy ? 'Working…' : isSameAnswer || !asksGuests ? confirmLabel : 'Work it out'}
        </Button>
        <Button variant="secondary" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
