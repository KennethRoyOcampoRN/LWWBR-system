import type { GuestBracket } from '@lwwbr/shared';
import { useState } from 'react';
import { api, ApiRequestError } from '../lib/api.js';
import { Button } from './Button.js';
import { Field, INPUT_CLASSES } from './Field.js';
import { formatPeso } from './RoomNights.js';

interface StepDraft {
  to: string;
  price: string;
}
type Top = 'AND_ABOVE' | 'STOP' | '';

// An exclusive plan's price and extra-guest ladder (spec.md §13 decision
// 77). Only the upper end of a step is typed; the next one starts after
// it, so there can be no gap. What happens above the last step has to be
// chosen, never assumed.
export function ExclusiveRateEditor({
  plan,
  onSaved,
  onClose,
}: {
  plan: { id: string; name: string; exclusiveRate: number | null; includedGuests: number | null; brackets: GuestBracket[] };
  onSaved: () => void;
  onClose: () => void;
}) {
  const [rate, setRate] = useState(plan.exclusiveRate === null ? '' : String(plan.exclusiveRate));
  const [included, setIncluded] = useState(plan.includedGuests === null ? '' : String(plan.includedGuests));
  const [steps, setSteps] = useState<StepDraft[]>(plan.brackets.map((b) => ({ to: b.toGuests === null ? '' : String(b.toGuests), price: String(b.price) })));
  const last = plan.brackets.at(-1);
  const [top, setTop] = useState<Top>(last ? (last.toGuests === null ? 'AND_ABOVE' : 'STOP') : '');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const isOpen = (i: number) => i === steps.length - 1 && top === 'AND_ABOVE';
  const startOf = (i: number): number => (i === 0 ? 1 : (Number(steps[i - 1]!.to) || 0) + 1);
  const change = (next: StepDraft[]) => {
    setSteps(next);
    setMessage(null);
  };

  function problem(): string | null {
    if (rate === '' || !(Number(rate) >= 0)) return 'Enter the price per night.';
    if (!(Number.isInteger(Number(included)) && Number(included) >= 1)) return 'Enter how many guests the price includes.';
    for (const [i, step] of steps.entries()) {
      if (!isOpen(i) && !(Number.isInteger(Number(step.to)) && Number(step.to) >= startOf(i))) return `Step ${i + 1}: enter the highest number of extra guests, ${startOf(i)} or more.`;
      if (step.price === '' || !(Number(step.price) >= 0)) return `Step ${i + 1}: enter a price.`;
    }
    if (steps.length > 0 && top === '') return 'Choose what happens above the last step.';
    return null;
  }

  async function save() {
    const wrong = problem();
    if (wrong) return setMessage({ ok: false, text: wrong });
    setSaving(true);
    setMessage(null);
    try {
      await api.put(`/rate-plans/${plan.id}/exclusive-rate`, {
        rate: Number(rate),
        includedGuests: Number(included),
        brackets: steps.map((step, i) => ({ fromGuests: startOf(i), toGuests: isOpen(i) ? null : Number(step.to), price: Number(step.price) })),
      });
      setMessage({ ok: true, text: `${plan.name} saved. Bookings already charged keep their price.` });
      onSaved();
    } catch (err) {
      setMessage({ ok: false, text: err instanceof ApiRequestError ? err.message : 'Could not save this rate.' });
    } finally {
      setSaving(false);
    }
  }

  // What a group pays a night once it reaches step i: that step and every one
  // below it (spec.md §13 decision 86).
  const totalAt = (i: number) => formatPeso(steps.slice(0, i + 1).reduce((sum, s) => sum + (Number(s.price) || 0), 0));
  const highest = steps.length > 0 ? Number(steps.at(-1)!.to) || startOf(steps.length - 1) : 0;
  return (
    <div className="flex flex-col gap-4">
      <h3 className="text-sm font-semibold text-ink">Exclusive rate for "{plan.name}"</h3>
      <Field label="Whole resort, per night (₱)">
        <input
          type="number"
          min={0}
          step="0.01"
          className={`${INPUT_CLASSES} w-48`}
          value={rate}
          onChange={(e) => {
            setRate(e.target.value);
            setMessage(null);
          }}
        />
      </Field>
      <Field label="Guests included in that price">
        <input
          type="number"
          min={1}
          step={1}
          className={`${INPUT_CLASSES} w-48`}
          value={included}
          onChange={(e) => {
            setIncluded(e.target.value);
            setMessage(null);
          }}
        />
      </Field>
      <div className="flex flex-col gap-2">
        <p className="text-sm font-medium text-ink">Extra guests, per night</p>
        <p className="text-xs text-ink-secondary">
          The steps add up: a group pays every step from the first to the one it reaches. Each price is for the whole step, whether 1 guest or all of them. Extra guests are those above the number included. Children count. The rooms assigned make no difference.
        </p>
        {steps.length === 0 && <p className="text-sm text-ink-secondary">No steps yet, so extra guests are not charged.</p>}
        {steps.map((step, i) => (
          <div key={i} className="flex flex-wrap items-end gap-2">
            <span className="w-20 pb-2 text-sm tabular-nums text-ink">From {startOf(i)}</span>
            {isOpen(i) ? (
              <span className="pb-2 text-sm text-ink">and above</span>
            ) : (
              <Field label={`Step ${i + 1}: up to`}>
                <input type="number" min={startOf(i)} step={1} className={`${INPUT_CLASSES} w-24`} value={step.to} onChange={(e) => change(steps.map((s, j) => (j === i ? { ...s, to: e.target.value } : s)))} />
              </Field>
            )}
            <Field label={`Step ${i + 1}: adds (₱)`}>
              <input type="number" min={0} step="0.01" className={`${INPUT_CLASSES} w-32`} value={step.price} onChange={(e) => change(steps.map((s, j) => (j === i ? { ...s, price: e.target.value } : s)))} />
            </Field>
            {step.price !== '' && (
              <span className="pb-2 text-sm tabular-nums text-ink">
                {isOpen(i) ? `${startOf(i)} or more` : step.to === '' ? 'This step' : startOf(i) === Number(step.to) ? `${step.to} extra` : `${startOf(i)}–${step.to} extra`}: {totalAt(i)} a night in total
              </span>
            )}
            {i === steps.length - 1 && (
              <Button variant="secondary" onClick={() => change(steps.slice(0, -1))}>
                Remove step {i + 1}
              </Button>
            )}
          </div>
        ))}
        <Button
          variant="secondary"
          onClick={() => {
            change([...steps, { to: '', price: '' }]);
            // The old last step isn't the last any more.
            if (top === 'AND_ABOVE') setTop('');
          }}
        >
          Add a step
        </Button>
      </div>
      {steps.length > 0 && (
        <fieldset className="flex flex-col gap-1 text-sm">
          <legend className="mb-1 font-medium text-ink">Above the last step</legend>
          {(
            [
              ['AND_ABOVE', `The last step has no upper limit: ${startOf(steps.length - 1)} or more extra guests pay ${totalAt(steps.length - 1)} a night in total`],
              ['STOP', `Stop at ${highest}, which is ${totalAt(steps.length - 1)} a night in total: a larger group is refused until the cashier types a price to add to that`],
            ] as const
          ).map(([value, label]) => (
            <label key={value} className="flex items-center gap-2">
              <input
                type="radio"
                name="bracket-top"
                checked={top === value}
                onChange={() => {
                  setTop(value);
                  setMessage(null);
                }}
              />
              {label}
            </label>
          ))}
        </fieldset>
      )}
      {message && (
        <p role={message.ok ? 'status' : 'alert'} className={`text-sm font-medium ${message.ok ? 'text-success-600' : 'text-danger-600'}`}>
          {message.text}
        </p>
      )}
      <div className="flex gap-2">
        <Button onClick={() => void save()} disabled={saving}>
          {saving ? 'Saving…' : 'Save exclusive rate'}
        </Button>
        <Button variant="secondary" onClick={onClose}>
          Done
        </Button>
      </div>
    </div>
  );
}
