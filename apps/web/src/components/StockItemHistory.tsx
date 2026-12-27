import type { StockRecordsStatusKey } from '@lwwbr/shared';
import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';
import { EMPTY_FILTERS, formatChange, formatQty } from '../lib/stockHistory.js';
import { MovementFilterBar, MovementList, useStockLogFilters } from './StockMovements.js';

export interface StockReconciliation {
  currentQty: number;
  logged: number;
  // Stored less logged.
  difference: number;
  openingQty: number | null;
  recordsStatus: StockRecordsStatusKey;
}

// The two ways a count can be wrong need different answers, so this says
// which one it is: the app disagreeing with itself, or with the shelf.
function RecordsCheck({ check, unit }: { check: StockReconciliation; unit: string }) {
  const { currentQty, logged, difference, openingQty, recordsStatus } = check;
  if (recordsStatus === 'DISAGREES') {
    return (
      <div role="alert" className="rounded-lg border-2 border-danger-600 bg-danger-50 p-3 text-sm text-ink">
        <p className="font-semibold">The records don't agree</p>
        <p>
          The history comes to {formatQty(logged)} {unit}, but the stored quantity is {formatQty(currentQty)}: {formatQty(Math.abs(difference))} {difference < 0 ? 'fewer' : 'more'} than was logged. Every
          movement logged in the app changes both together, so this was changed some other way. Counting the shelf won't explain it.
        </p>
      </div>
    );
  }
  if (recordsStatus === 'NO_OPENING') {
    return (
      <div className="rounded-lg border border-warning-600/40 bg-warning-50 p-3 text-sm text-ink">
        <p className="font-semibold">The starting quantity was never recorded</p>
        <p>
          The movements come to {formatChange(logged)} {unit} and the stored quantity is {formatQty(currentQty)}. Without the starting quantity there is no way to tell whether that is right.
        </p>
      </div>
    );
  }
  return (
    <div className="rounded-lg border border-gray-200 bg-gray-50 p-3 text-sm text-ink">
      <p className="font-semibold">
        <span aria-hidden="true" className="text-success-600">
          ✓{' '}
        </span>
        The records agree
      </p>
      <p>
        {openingQty === null ? 'Everything on hand was logged.' : `Started at ${formatQty(openingQty)}, and the movements since come to ${formatChange(Math.round((logged - openingQty) * 100) / 100)}.`} If the
        shelf holds a different number, something was taken or added without being logged.
      </p>
    </div>
  );
}

export function StockItemHistory({ item, onClose }: { item: { id: string; name: string; unitOfMeasure: string; reorderLevel: number }; onClose: () => void }) {
  const [check, setCheck] = useState<StockReconciliation | 'loading' | 'error'>('loading');
  const [filters, setFilters] = useState({ ...EMPTY_FILTERS, stockItemId: item.id });
  const options = useStockLogFilters();
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    heading.current?.focus();
    api
      .get<{ reconciliation: StockReconciliation }>(`/stock-items/${item.id}/reconciliation`)
      .then((res) => setCheck(res.reconciliation))
      .catch(() => setCheck('error'));
  }, [item.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div role="dialog" aria-label={`${item.name} history`} className="fixed inset-y-0 right-0 z-10 flex w-full max-w-3xl flex-col gap-4 overflow-y-auto border-l border-gray-200 bg-white p-4 shadow-lg sm:p-6">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 ref={heading} tabIndex={-1} className="break-words text-lg font-semibold text-ink focus:outline-none">
            {item.name}
          </h2>
          {typeof check === 'object' && (
            <p className="text-sm text-ink-secondary">
              {formatQty(check.currentQty)} {item.unitOfMeasure} now · reorder at {formatQty(item.reorderLevel)}
            </p>
          )}
        </div>
        <button type="button" onClick={onClose} className="shrink-0 text-sm font-medium text-brand-700 underline">
          Close
        </button>
      </div>
      {check === 'error' && (
        <p role="alert" className="text-sm font-medium text-danger-600">
          Could not check the records.
        </p>
      )}
      {typeof check === 'object' && <RecordsCheck check={check} unit={item.unitOfMeasure} />}
      <MovementFilterBar filters={filters} onChange={setFilters} options={options} />
      <MovementList filters={filters} isOneItem />
    </div>
  );
}
