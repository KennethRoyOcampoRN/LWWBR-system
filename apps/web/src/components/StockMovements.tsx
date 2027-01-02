import { STOCK_HISTORY_REASON_KEYS } from '@lwwbr/shared';
import { useEffect, useRef, useState } from 'react';
import { api, ApiRequestError } from '../lib/api.js';
import { formatChange, formatMovementTime, formatQty, reasonLabel, toQuery, type MovementFilters, type StockLogFilters, type StockMovementPage, type StockMovementRow } from '../lib/stockHistory.js';
import { Button } from './Button.js';
import { DataTable, type DataTableColumn } from './DataTable.js';
import { Field, INPUT_CLASSES } from './Field.js';
import { FilterBar } from './FilterBar.js';

// The filters and the list of movements, the same in one item's history and
// in the stock log.

export function useStockLogFilters(): StockLogFilters {
  const [options, setOptions] = useState<StockLogFilters>({ people: [], items: [] });
  useEffect(() => {
    // Without them the lists offer only "All", and the dates still work.
    api.get<StockLogFilters>('/stock-movements/filters').then(setOptions).catch(() => undefined);
  }, []);
  return options;
}

export function MovementFilterBar({ filters, onChange, options, withItem = false }: { filters: MovementFilters; onChange: (next: MovementFilters) => void; options: StockLogFilters; withItem?: boolean }) {
  const set = (key: keyof MovementFilters) => (e: { target: { value: string } }) => onChange({ ...filters, [key]: e.target.value });
  return (
    <FilterBar>
      <Field label="From">
        <input type="date" className={INPUT_CLASSES} value={filters.from} max={filters.to || undefined} onChange={set('from')} />
      </Field>
      <Field label="To">
        <input type="date" className={INPUT_CLASSES} value={filters.to} min={filters.from || undefined} onChange={set('to')} />
      </Field>
      {withItem && (
        <Field label="Item">
          <select className={INPUT_CLASSES} value={filters.stockItemId} onChange={set('stockItemId')}>
            <option value="">All items</option>
            {options.items.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
                {item.isDeleted ? ' (deleted)' : ''}
              </option>
            ))}
          </select>
        </Field>
      )}
      <Field label="Reason">
        <select className={INPUT_CLASSES} value={filters.reason} onChange={set('reason')}>
          <option value="">All reasons</option>
          {STOCK_HISTORY_REASON_KEYS.map((key) => (
            <option key={key} value={key}>
              {reasonLabel(key)}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Who">
        <select className={INPUT_CLASSES} value={filters.actorId} onChange={set('actorId')}>
          <option value="">Everyone</option>
          {options.people.map((person) => (
            <option key={person.id} value={person.id}>
              {person.fullName}
            </option>
          ))}
        </select>
      </Field>
    </FilterBar>
  );
}

// `filters` null: not enough chosen yet to ask.
export function MovementList({ filters, isOneItem }: { filters: MovementFilters | null; isOneItem: boolean }) {
  const query = filters && toQuery(filters);
  const [rows, setRows] = useState<StockMovementRow[] | 'loading' | 'error'>('loading');
  const [page, setPage] = useState<{ nextCursor: string | null; total: number }>({ nextCursor: null, total: 0 });
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Only the answer to the filters on screen may fill the list.
  const latest = useRef(query);
  latest.current = query;

  useEffect(() => {
    if (query === null) return;
    setRows('loading');
    setError(null);
    api
      .get<StockMovementPage>(`/stock-movements?${query}`)
      .then((res) => {
        if (latest.current !== query) return;
        setRows(res.stockMovements);
        setPage(res);
      })
      .catch((err) => {
        if (latest.current !== query) return;
        setRows('error');
        setError(err instanceof ApiRequestError ? err.message : null);
      });
  }, [query]);

  async function showOlder() {
    setIsLoadingMore(true);
    setError(null);
    try {
      const res = await api.get<StockMovementPage>(`/stock-movements?${query}&cursor=${page.nextCursor}`);
      if (latest.current !== query) return;
      setRows((current) => (Array.isArray(current) ? [...current, ...res.stockMovements] : current));
      setPage(res);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Could not load older movements.');
    } finally {
      setIsLoadingMore(false);
    }
  }

  if (query === null) return null;
  const number = 'text-right font-mono tabular-nums whitespace-nowrap';
  const columns: DataTableColumn<StockMovementRow>[] = [
    { key: 'at', header: 'Date and time', render: (m) => formatMovementTime(m.createdAt) },
    ...(isOneItem ? [] : [{ key: 'item', header: 'Item', render: (m: StockMovementRow) => `${m.stockItem.name}${m.stockItem.deletedAt ? ' (deleted)' : ''}` }]),
    {
      key: 'change',
      header: 'Change',
      className: number,
      headerClassName: 'text-right',
      render: (m) => (m.reason === 'OPENING' ? formatQty(m.delta) : `${formatChange(m.delta)}${isOneItem ? '' : ` ${m.stockItem.unitOfMeasure}`}`),
    },
    ...(isOneItem ? [{ key: 'balance', header: 'Balance', className: number, headerClassName: 'text-right', render: (m: StockMovementRow) => (m.balance == null ? '' : formatQty(m.balance)) }] : []),
    { key: 'reason', header: 'Reason', render: (m) => reasonLabel(m.reason) },
    { key: 'who', header: 'Who', render: (m) => m.actor.fullName },
    {
      key: 'note',
      header: 'Note',
      className: 'break-words',
      render: (m) => (
        <>
          {m.note}
          {m.workOrderNo && <span className="block text-xs text-ink-secondary">Work order {m.workOrderNo}</span>}
        </>
      ),
    },
  ];
  return (
    <div className="flex flex-col gap-3">
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(m) => m.id}
        emptyMessage="No movements match."
        errorMessage={error ?? 'Could not load the movements.'}
      />
      {Array.isArray(rows) && rows.length > 0 && (
        <div className="flex flex-wrap items-center gap-3 text-sm text-ink-secondary">
          <span>
            Showing {rows.length} of {page.total}
          </span>
          {page.nextCursor && (
            <Button variant="secondary" disabled={isLoadingMore} onClick={() => void showOlder()}>
              {isLoadingMore ? 'Loading…' : 'Show older'}
            </Button>
          )}
          {error && (
            <span role="alert" className="font-medium text-danger-600">
              {error}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
