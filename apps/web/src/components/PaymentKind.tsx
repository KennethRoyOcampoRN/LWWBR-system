import { PAYMENT_KIND_KEYS, PAYMENT_KIND_LABELS, type PaymentKindKey } from '@lwwbr/shared';

const isRefund = (kind: PaymentKindKey) => kind === 'REFUND';

// What the payment is for, always on screen (spec.md §13 decision 68).
// Real radio buttons, so arrow keys and screen readers work. Refund is the
// one choice that sends money out, so it sits below a line, on its own
// row, in the danger colour: a deliberate choice, not a slip from Full
// payment.
export function PaymentKindPicker({ value, onChange }: { value: PaymentKindKey; onChange: (kind: PaymentKindKey) => void }) {
  const option = (kind: PaymentKindKey) => (
    <label
      key={kind}
      className={`flex cursor-pointer items-center justify-center whitespace-nowrap rounded-lg border-2 px-2 py-1.5 font-medium has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-offset-2 ${
        isRefund(kind)
          ? `has-[:focus-visible]:ring-danger-600 ${value === kind ? 'border-danger-600 bg-danger-600 text-white' : 'border-danger-600 bg-white text-danger-600'}`
          : `flex-auto has-[:focus-visible]:ring-brand-600 ${value === kind ? 'border-brand-600 bg-brand-600 text-white' : 'border-gray-300 bg-white text-ink-secondary hover:bg-brand-50'}`
      }`}
    >
      <input type="radio" name="payment-kind" value={kind} checked={value === kind} onChange={() => onChange(kind)} className="sr-only" />
      {PAYMENT_KIND_LABELS[kind]}
    </label>
  );
  return (
    <fieldset className="flex flex-col gap-2 text-sm">
      <legend className="mb-1 font-medium text-ink">Payment for</legend>
      <div className="flex flex-wrap gap-1.5">{PAYMENT_KIND_KEYS.filter((kind) => !isRefund(kind)).map(option)}</div>
      <div className="flex items-center gap-3 border-t border-gray-300 pt-2">
        {PAYMENT_KIND_KEYS.filter(isRefund).map(option)}
        <span className="text-xs text-ink-secondary">Money going back to the guest</span>
      </div>
    </fieldset>
  );
}

// The same words and the same colour for refunds wherever payments are
// listed.
export function PaymentKindTag({ kind }: { kind: PaymentKindKey }) {
  if (!isRefund(kind)) return <>{PAYMENT_KIND_LABELS[kind]}</>;
  return <span className="whitespace-nowrap rounded-lg bg-danger-600 px-2 py-0.5 text-xs font-semibold text-white">{PAYMENT_KIND_LABELS[kind]}</span>;
}
