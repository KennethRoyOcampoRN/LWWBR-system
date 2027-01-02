import { STOCK_MOVEMENT_REASON_LABELS, type StockHistoryReasonKey } from '@lwwbr/shared';

// Shared by an item's history and the stock log (spec.md §13 decision 92).

export interface StockMovementRow {
  id: string;
  delta: number;
  reason: StockHistoryReasonKey;
  note: string | null;
  createdAt: string;
  workOrderNo: string | null;
  // What was on hand afterwards. Only for one item's history.
  balance?: number | null;
  actor: { id: string; fullName: string };
  stockItem: { id: string; name: string; unitOfMeasure: string; deletedAt: string | null };
}

export interface StockMovementPage {
  stockMovements: StockMovementRow[];
  nextCursor: string | null;
  total: number;
}

export interface StockLogFilters {
  people: { id: string; fullName: string }[];
  items: { id: string; name: string; isDeleted: boolean }[];
}

export const EMPTY_FILTERS = { from: '', to: '', stockItemId: '', reason: '', actorId: '' };
export type MovementFilters = typeof EMPTY_FILTERS;

export function toQuery(params: Record<string, string>): string {
  return new URLSearchParams(Object.entries(params).filter(([, value]) => value !== '')).toString();
}

export function formatQty(qty: number): string {
  return qty.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

// "+10", "−3": the sign is the point of a change, so it is always there.
export function formatChange(qty: number): string {
  return qty === 0 ? '0' : `${qty > 0 ? '+' : '−'}${formatQty(Math.abs(qty))}`;
}

export function formatMovementTime(iso: string): string {
  return new Date(iso).toLocaleString('en-US', { timeZone: 'Asia/Manila', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function reasonLabel(reason: StockHistoryReasonKey): string {
  return reason === 'ADJUST' ? 'Corrected' : STOCK_MOVEMENT_REASON_LABELS[reason];
}
