import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../components/Button.js';
import { Section } from '../components/Card.js';
import { DataTable, type DataTableColumn } from '../components/DataTable.js';
import { PageHeader } from '../components/PageHeader.js';
import { MovementFilterBar, MovementList, useStockLogFilters } from '../components/StockMovements.js';
import { useAuth } from '../context/AuthContext.js';
import { api, ApiRequestError } from '../lib/api.js';
import { EMPTY_FILTERS, formatChange, formatQty, toQuery, type MovementFilters } from '../lib/stockHistory.js';
import { useDateRange } from '../lib/today.js';

interface TotalsRow {
  stockItemId: string;
  name: string;
  unitOfMeasure: string;
  isDeleted: boolean;
  opening: number;
  received: number;
  used: number;
  correctedUp: number;
  correctedDown: number;
  net: number;
}

function shortDate(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
}

// Everything used, received and corrected over a period (spec.md §13
// decision 92). Opens on this month to date.
export function StockLogPage() {
  const { user } = useAuth();
  const canExport = Boolean(user?.permissions['report:export']);
  const [others, setOthers] = useState(EMPTY_FILTERS);
  const { from, to, setFrom, setTo } = useDateRange((today) => `${today.slice(0, 8)}01`);
  const filters = { ...others, from, to };
  function setFilters(next: MovementFilters) {
    setOthers(next);
    if (next.from !== from) setFrom(next.from);
    if (next.to !== to) setTo(next.to);
  }
  const options = useStockLogFilters();
  const [totals, setTotals] = useState<TotalsRow[] | 'loading' | 'error'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const isRanged = filters.from !== '' && filters.to !== '';
  const query = toQuery(filters);
  const latest = useRef(query);
  latest.current = query;

  useEffect(() => {
    if (!isRanged) return;
    setTotals('loading');
    setError(null);
    api
      .get<{ totals: TotalsRow[] }>(`/stock-movements/totals?${query}`)
      .then((res) => latest.current === query && setTotals(res.totals))
      .catch((err) => {
        if (latest.current !== query) return;
        setTotals('error');
        setError(err instanceof ApiRequestError ? err.message : null);
      });
  }, [query, isRanged]);

  async function exportCsv(kind: 'totals' | 'movements') {
    setExporting(kind);
    setExportError(null);
    try {
      const url = URL.createObjectURL(await api.downloadCsv(`/stock-movements/export?kind=${kind}&${query}`));
      const link = document.createElement('a');
      link.href = url;
      link.download = `stock-${kind}-${filters.from}-to-${filters.to}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setExportError(err instanceof ApiRequestError ? err.message : 'Could not export.');
    } finally {
      setExporting(null);
    }
  }

  const qty = (key: 'opening' | 'used' | 'received' | 'correctedUp' | 'correctedDown', header: string): DataTableColumn<TotalsRow> => ({
    key,
    header,
    className: 'text-right font-mono tabular-nums',
    headerClassName: 'text-right',
    render: (row) => formatQty(row[key]),
  });
  const columns: DataTableColumn<TotalsRow>[] = [
    { key: 'item', header: 'Item', render: (row) => `${row.name}${row.isDeleted ? ' (deleted)' : ''}` },
    { key: 'unit', header: 'Unit', render: (row) => row.unitOfMeasure },
    // Only when an item was added in the period, or Net wouldn't add up.
    ...(Array.isArray(totals) && totals.some((row) => row.opening > 0) ? [qty('opening', 'Starting quantity')] : []),
    qty('used', 'Used'),
    qty('received', 'Received'),
    qty('correctedUp', 'Corrected up'),
    qty('correctedDown', 'Corrected down'),
    { key: 'net', header: 'Net', className: 'text-right font-mono font-semibold tabular-nums', headerClassName: 'text-right', render: (row) => formatChange(row.net) },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Stock log"
        description="What was used, received and corrected."
        actions={
          <Link to="/stock" className="text-sm font-medium text-brand-700 underline">
            Back to Stock
          </Link>
        }
      />
      <MovementFilterBar filters={filters} onChange={setFilters} options={options} withItem />
      {!isRanged ? (
        <p role="alert" className="text-sm font-medium text-ink">
          Choose a first and last date.
        </p>
      ) : (
        <>
          <Section
            title={`Totals for ${shortDate(filters.from)} to ${shortDate(filters.to)}`}
            description="Used counts only what was logged as consumed. A large “Corrected down” can be use that nobody logged."
            actions={
              canExport && (
                <Button variant="secondary" disabled={exporting !== null} onClick={() => void exportCsv('totals')}>
                  {exporting === 'totals' ? 'Exporting…' : 'Export totals'}
                </Button>
              )
            }
          >
            <DataTable columns={columns} rows={totals} rowKey={(row) => row.stockItemId} emptyMessage="No movements match." errorMessage={error ?? 'Could not load the totals.'} />
          </Section>
          {exportError && (
            <p role="alert" className="text-sm font-medium text-danger-600">
              {exportError}
            </p>
          )}
          <Section
            title="Movements"
            actions={
              canExport && (
                <Button variant="secondary" disabled={exporting !== null} onClick={() => void exportCsv('movements')}>
                  {exporting === 'movements' ? 'Exporting…' : 'Export movements'}
                </Button>
              )
            }
          >
            <MovementList filters={filters} isOneItem={false} />
          </Section>
        </>
      )}
    </div>
  );
}
