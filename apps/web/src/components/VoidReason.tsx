import { useId } from 'react';
import { VOID_REASON_LABELS, VOID_REASONS_TO_CHOOSE, type VoidReasonKey } from '@lwwbr/shared';
import { Field, INPUT_CLASSES } from './Field.js';

export interface VoidReasonAnswer {
  reason: VoidReasonKey | null;
  note: string;
}
export const NO_REASON_YET: VoidReasonAnswer = { reason: null, note: '' };
export const isReasonGiven = ({ reason, note }: VoidReasonAnswer) => reason !== null && (reason !== 'OTHER' || note.trim() !== '');

// Why a receipt is voided, or a booking or payment deleted, chosen so reports
// can count it (decisions 95 and 96).
// Nothing is chosen beforehand: a default would become the most common reason.
export function VoidReason({ question, value, onChange }: { question: string; value: VoidReasonAnswer; onChange: (value: VoidReasonAnswer) => void }) {
  const group = useId();
  return (
    <div className="flex w-full flex-col gap-3">
      <fieldset>
        <legend className="mb-2 text-sm font-medium text-ink">{question}</legend>
        <div className="flex flex-wrap gap-2">
          {VOID_REASONS_TO_CHOOSE.map((key) => (
            <label
              key={key}
              className={`flex min-h-11 cursor-pointer items-center rounded-lg border-2 px-3 text-sm font-medium has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-brand-600 has-[:focus-visible]:ring-offset-2 ${value.reason === key ? 'border-brand-600 bg-brand-600 text-white' : 'border-gray-300 bg-white text-ink-secondary hover:bg-brand-50'}`}
            >
              <input type="radio" name={group} className="sr-only" checked={value.reason === key} onChange={() => onChange({ ...value, reason: key })} />
              {VOID_REASON_LABELS[key]}
            </label>
          ))}
        </div>
      </fieldset>
      <Field label={value.reason === 'OTHER' ? 'Note' : 'Note (optional)'} hint={value.reason === 'OTHER' ? 'Required for Other. Write what happened.' : 'Saved with your name.'}>
        <input className={INPUT_CLASSES} maxLength={500} value={value.note} onChange={(e) => onChange({ ...value, note: e.target.value })} />
      </Field>
    </div>
  );
}
