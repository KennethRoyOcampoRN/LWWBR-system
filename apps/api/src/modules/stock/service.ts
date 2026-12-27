import { STOCK_MOVEMENT_REASON_LABELS, type StockHistoryReasonKey, type StockRecordsStatusKey } from '@lwwbr/shared';
import { Prisma } from '@prisma/client';
import { ApiError } from '../../lib/apiError.js';
import { toCsv } from '../../lib/csv.js';
import { addDays, manilaDateKey, RESORT_TIMEZONE, resolveManilaDate } from '../../lib/manilaDate.js';
import { prisma } from '../../lib/prisma.js';
import type {
  CreateStockItemInput,
  CreateStockMovementInput,
  ListStockItemsQuery,
  ListStockMovementsQuery,
  StockExportQuery,
  StockMovementFilters,
  UpdateStockItemInput,
} from './schema.js';

interface StockActor {
  id: string;
}

// Prisma's Decimal doesn't serialize to a plain JSON number on its own —
// same pattern as amenities/service.ts's amenityItemToJson.
function stockItemToJson<T extends { currentQty: unknown; reorderLevel: unknown }>(item: T) {
  return { ...item, currentQty: Number(item.currentQty), reorderLevel: Number(item.reorderLevel) };
}

function stockMovementToJson<T extends { delta: unknown }>(movement: T) {
  return { ...movement, delta: Number(movement.delta) };
}

// The starting quantity is the item's first movement, saved with the item or
// not at all: an item without one can't be checked, and nothing would say who
// set it. Written at 0 too, so that a missing one always means "never
// recorded" (spec.md §13 decision 92).
export async function createStockItem(input: CreateStockItemInput, actor: StockActor) {
  const openingQty = input.initialQty ?? 0;
  const item = await prisma.$transaction(async (tx) => {
    const created = await tx.stockItem.create({
      data: {
        name: input.name,
        category: input.category,
        unitOfMeasure: input.unitOfMeasure,
        reorderLevel: input.reorderLevel,
        currentQty: openingQty,
      },
    });
    await tx.stockMovement.create({ data: { stockItemId: created.id, delta: openingQty, reason: 'OPENING', actorId: actor.id } });
    return created;
  });
  return stockItemToJson(item);
}

// currentQty is deliberately not editable here — it stays driven only by
// movements (see createStockMovement below), so the audit trail can't be
// silently bypassed by hand-editing the count. updateStockItemSchema's
// own `.strict()` already rejects a currentQty field in the request body
// before this is ever reached; this comment is about why, not enforcement.
export async function updateStockItem(id: string, input: UpdateStockItemInput, _actor: StockActor) {
  const existing = await prisma.stockItem.findFirst({ where: { id, deletedAt: null } });
  if (!existing) {
    throw new ApiError(404, 'NOT_FOUND', 'Stock item not found');
  }
  const item = await prisma.stockItem.update({ where: { id }, data: input });
  return stockItemToJson(item);
}

// Client-directed feature, 2026-09-11: a genuine soft-delete via
// deletedAt, NOT the hard-delete pattern fnb/service.ts's
// deleteMenuItem (and amenities/service.ts's deleteAmenityItem) use.
// Those are safe to hard-delete only because their history rows
// (FnbOrderLine/AmenityRequest) have a nullable FK with onDelete:
// SetNull plus a name snapshot taken at creation time — neither exists
// for StockMovement.stockItemId (required, no SetNull, no snapshot), so
// a real .delete() here would either throw a raw FK-constraint error or
// need a schema change this feature doesn't call for. Soft-delete
// sidesteps the problem entirely: the StockItem row never actually
// leaves the table, so StockMovement.stockItemId never dangles —
// deliberately NOT blocked on movement history existing, since nothing
// is actually destroyed (deleteUnit switched to this same soft-delete
// shape for the same reason, spec.md §13 decision 36). Movements stay
// fully intact and listable, just orphaned
// from a now-invisible catalog item, exactly like every other
// soft-deleted record with historical references in this app. Still
// gated on isActive first (409 ITEM_STILL_ACTIVE), matching the
// existing "delete only once deactivated" UX from Amenities/F&B.
export async function deleteStockItem(id: string, _actor: StockActor) {
  const existing = await prisma.stockItem.findFirst({ where: { id, deletedAt: null } });
  if (!existing) {
    throw new ApiError(404, 'NOT_FOUND', 'Stock item not found');
  }
  if (existing.isActive) {
    throw new ApiError(409, 'ITEM_STILL_ACTIVE', 'Deactivate the item before deleting it.');
  }
  await prisma.stockItem.update({ where: { id }, data: { deletedAt: new Date() } });
}

export async function listStockItems(query: ListStockItemsQuery) {
  const items = await prisma.stockItem.findMany({
    where: { deletedAt: null, ...(query.isActive === undefined ? {} : { isActive: query.isActive }) },
    orderBy: [{ name: 'asc' }],
  });
  const records = await readRecords(items.map((item) => item.id));
  return items.map((item) => ({ ...stockItemToJson(item), ...recordsOf(records, item.id, Number(item.currentQty)) }));
}

interface RecordsRow {
  id: string;
  currentQty: unknown;
  logged: unknown;
  hasOpening: boolean;
}

// An item's stored quantity beside the sum of its movements. One statement:
// read apart, a movement logged between the two would look like a mismatch.
async function readRecords(ids: string[]): Promise<Map<string, RecordsRow>> {
  if (ids.length === 0) return new Map();
  const rows = await prisma.$queryRaw<RecordsRow[]>`
    SELECT i.id, i."currentQty", COALESCE(SUM(m.delta), 0) AS logged, COALESCE(BOOL_OR(m.reason = 'OPENING'), false) AS "hasOpening"
    FROM "StockItem" i LEFT JOIN "StockMovement" m ON m."stockItemId" = i.id
    WHERE i.id IN (${Prisma.join(ids)})
    GROUP BY i.id`;
  return new Map(rows.map((row) => [row.id, row]));
}

function recordsOf(records: Map<string, RecordsRow>, id: string, storedQty: number) {
  const row = records.get(id);
  if (!row) return { currentQty: storedQty, difference: 0, recordsStatus: 'NO_OPENING' as StockRecordsStatusKey };
  const currentQty = Number(row.currentQty);
  // Hundredths, so 0.1 + 0.2 can't be a mismatch.
  const difference = Math.round((currentQty - Number(row.logged)) * 100) / 100;
  const recordsStatus: StockRecordsStatusKey = difference === 0 ? 'AGREES' : row.hasOpening ? 'DISAGREES' : 'NO_OPENING';
  return { currentQty, difference, recordsStatus };
}

// Whether one item's history adds up to its stored quantity. Always over the
// whole history, whatever the screen is filtered to.
export async function reconcileStockItem(id: string) {
  const item = await prisma.stockItem.findFirst({ where: { id } });
  if (!item) throw new ApiError(404, 'NOT_FOUND', 'Stock item not found');
  const [records, opening] = await Promise.all([
    readRecords([id]),
    prisma.stockMovement.findFirst({ where: { stockItemId: id, reason: 'OPENING' }, include: STOCK_MOVEMENT_INCLUDE }),
  ]);
  const { currentQty, difference, recordsStatus } = recordsOf(records, id, Number(item.currentQty));
  return { currentQty, difference, recordsStatus, logged: Number(records.get(id)?.logged ?? 0), openingQty: opening && Number(opening.delta) };
}

const STOCK_MOVEMENT_INCLUDE = { actor: { select: { id: true, fullName: true } } } as const;

// RECEIVE/CONSUME take a positive `quantity` (magnitude); ADJUST takes
// the signed correction directly — see createStockMovementSchema's own
// comment. Movement + currentQty update run in one $transaction (array
// form, same convention as roles/service.ts's grant replace) with
// Prisma's `increment` doing the arithmetic server-side, so two
// concurrent movements can never silently clobber each other's delta the
// way a naive read-then-write would. The negative-quantity guard for
// CONSUME is checked against the currentQty read just above the
// transaction — a small, accepted race window (another movement landing
// in between) rather than a hard DB-level constraint, consistent with
// this app's existing risk tolerance elsewhere (no optimistic-lock
// version field exists on StockItem to do better without a schema
// change, and this app's actual movement volume doesn't warrant one).
export async function createStockMovement(
  stockItemId: string,
  input: CreateStockMovementInput,
  actor: StockActor,
) {
  const item = await prisma.stockItem.findFirst({ where: { id: stockItemId, deletedAt: null } });
  if (!item) {
    throw new ApiError(404, 'NOT_FOUND', 'Stock item not found');
  }
  if (!item.isActive) {
    throw new ApiError(409, 'ITEM_INACTIVE', 'This stock item is inactive — reactivate it before logging movements.');
  }

  let delta: number;
  if (input.reason === 'ADJUST') {
    delta = input.quantity;
  } else {
    if (input.quantity < 0) {
      throw new ApiError(422, 'VALIDATION_ERROR', 'quantity must be positive for RECEIVE/CONSUME — use ADJUST for a signed correction.');
    }
    delta = input.reason === 'RECEIVE' ? input.quantity : -input.quantity;
  }

  const resultingQty = Number(item.currentQty) + delta;
  if (resultingQty < 0) {
    throw new ApiError(422, 'INSUFFICIENT_STOCK', `Only ${item.currentQty} ${item.unitOfMeasure} of ${item.name} available.`);
  }

  const [movement] = await prisma.$transaction([
    prisma.stockMovement.create({
      data: { stockItemId, delta, reason: input.reason, actorId: actor.id, note: input.note },
      include: STOCK_MOVEMENT_INCLUDE,
    }),
    prisma.stockItem.update({ where: { id: stockItemId }, data: { currentQty: { increment: delta } } }),
  ]);

  return stockMovementToJson(movement);
}

function movementsWhere(q: StockMovementFilters): Prisma.StockMovementWhereInput {
  return {
    ...(q.stockItemId && { stockItemId: q.stockItemId }),
    ...(q.reason && { reason: q.reason }),
    ...(q.actorId && { actorId: q.actorId }),
    ...((q.from || q.to) && {
      createdAt: { ...(q.from && { gte: resolveManilaDate(q.from) }), ...(q.to && { lt: resolveManilaDate(addDays(q.to, 1)) }) },
    }),
  };
}

const HISTORY_INCLUDE = { ...STOCK_MOVEMENT_INCLUDE, stockItem: { select: { id: true, name: true, unitOfMeasure: true, deletedAt: true } } } as const;
// The id settles movements logged in the same instant.
const NEWEST_FIRST: Prisma.StockMovementOrderByWithRelationInput[] = [{ createdAt: 'desc' }, { id: 'desc' }];

async function workOrderRefs(movements: { workOrderId: string | null }[]): Promise<Map<string, string>> {
  const ids = movements.flatMap((m) => (m.workOrderId ? [m.workOrderId] : []));
  if (ids.length === 0) return new Map();
  const orders = await prisma.workOrder.findMany({ where: { id: { in: ids } }, select: { id: true, referenceNo: true } });
  return new Map(orders.map((o) => [o.id, o.referenceNo]));
}

// What was on hand after each movement. Added up over the item's whole
// history before any filter or page, which choose the rows shown and never
// the balance on them.
async function balancesAfter(stockItemId: string, movementIds: string[]): Promise<Map<string, number>> {
  if (movementIds.length === 0) return new Map();
  const rows = await prisma.$queryRaw<{ id: string; balance: unknown }[]>`
    SELECT id, balance FROM (
      SELECT id, SUM(delta) OVER (ORDER BY "createdAt", id) AS balance FROM "StockMovement" WHERE "stockItemId" = ${stockItemId}
    ) history WHERE id IN (${Prisma.join(movementIds)})`;
  return new Map(rows.map((row) => [row.id, Number(row.balance)]));
}

export async function listStockMovements(query: ListStockMovementsQuery) {
  const where = movementsWhere(query);
  // One more than asked, to know whether there is another page.
  const [found, total] = await Promise.all([
    prisma.stockMovement.findMany({
      where,
      include: HISTORY_INCLUDE,
      orderBy: NEWEST_FIRST,
      take: query.limit + 1,
      // From the last row seen, not a page number: a movement logged while
      // someone is reading then neither repeats a row nor skips one.
      ...(query.cursor && { cursor: { id: query.cursor }, skip: 1 }),
    }),
    prisma.stockMovement.count({ where }),
  ]);
  const page = found.slice(0, query.limit);
  const [balances, orders] = await Promise.all([query.stockItemId ? balancesAfter(query.stockItemId, page.map((m) => m.id)) : null, workOrderRefs(page)]);
  return {
    stockMovements: page.map((m) => ({ ...stockMovementToJson(m), workOrderNo: orders.get(m.workOrderId ?? '') ?? null, ...(balances && { balance: balances.get(m.id) ?? null }) })),
    nextCursor: found.length > query.limit ? page.at(-1)!.id : null,
    total,
  };
}

// Who has logged movements and on which items, for the log's filters. Someone
// who may read stock can't necessarily read the user list, and the catalog
// leaves out deleted items, whose stock was still used.
export async function listStockMovementFilters() {
  const [people, items] = await Promise.all([
    prisma.user.findMany({ where: { stockMovements: { some: {} } }, select: { id: true, fullName: true }, orderBy: { fullName: 'asc' } }),
    prisma.stockItem.findMany({ where: { OR: [{ deletedAt: null }, { movements: { some: {} } }] }, select: { id: true, name: true, deletedAt: true }, orderBy: { name: 'asc' } }),
  ]);
  return { people, items: items.map((i) => ({ id: i.id, name: i.name, isDeleted: i.deletedAt !== null })) };
}

export interface StockItemTotals {
  stockItemId: string;
  name: string;
  unitOfMeasure: string;
  isDeleted: boolean;
  opening: number;
  received: number;
  used: number;
  // Apart, or +5 and -5 would come to nothing. A large `correctedDown` can
  // be use that nobody logged.
  correctedUp: number;
  correctedDown: number;
  net: number;
}

export async function totalStockMovements(query: StockMovementFilters): Promise<StockItemTotals[]> {
  const where = movementsWhere(query);
  const sum = (delta: Prisma.DecimalFilter) => prisma.stockMovement.groupBy({ by: ['stockItemId', 'reason'], where: { ...where, delta }, _sum: { delta: true } });
  const [up, down, touched] = await Promise.all([sum({ gt: 0 }), sum({ lt: 0 }), prisma.stockMovement.groupBy({ by: ['stockItemId'], where, _sum: { delta: true } })]);
  const items = await prisma.stockItem.findMany({ where: { id: { in: touched.map((t) => t.stockItemId) } }, orderBy: [{ name: 'asc' }, { id: 'asc' }] });
  const of = (rows: typeof up, id: string, reason: string) => Math.abs(Number(rows.find((r) => r.stockItemId === id && r.reason === reason)?._sum.delta ?? 0));
  return items.map((item) => ({
    stockItemId: item.id,
    name: item.name,
    unitOfMeasure: item.unitOfMeasure,
    isDeleted: item.deletedAt !== null,
    opening: of(up, item.id, 'OPENING'),
    received: of(up, item.id, 'RECEIVE'),
    used: of(down, item.id, 'CONSUME'),
    correctedUp: of(up, item.id, 'ADJUST'),
    correctedDown: of(down, item.id, 'ADJUST'),
    net: Number(touched.find((t) => t.stockItemId === item.id)!._sum.delta ?? 0),
  }));
}

function manilaTime(date: Date): string {
  return `${manilaDateKey(date)} ${date.toLocaleTimeString('en-GB', { timeZone: RESORT_TIMEZONE, hour: '2-digit', minute: '2-digit' })}`;
}

export async function exportStockMovements({ kind, ...filters }: StockExportQuery): Promise<string> {
  const itemName = (name: string, isDeleted: boolean) => (isDeleted ? `${name} (deleted)` : name);
  if (kind === 'totals') {
    const rows = await totalStockMovements(filters);
    return toCsv(
      [
        { key: 'item', label: 'Item' },
        { key: 'unitOfMeasure', label: 'Unit' },
        { key: 'opening', label: 'Starting quantity' },
        { key: 'used', label: 'Used' },
        { key: 'received', label: 'Received' },
        { key: 'correctedUp', label: 'Corrected up' },
        { key: 'correctedDown', label: 'Corrected down' },
        { key: 'net', label: 'Net' },
      ],
      rows.map((row) => ({ ...row, item: itemName(row.name, row.isDeleted) })),
    );
  }
  const movements = await prisma.stockMovement.findMany({ where: movementsWhere(filters), include: HISTORY_INCLUDE, orderBy: NEWEST_FIRST });
  const orders = await workOrderRefs(movements);
  return toCsv(
    [
      { key: 'at', label: 'Date and time (Manila)' },
      { key: 'item', label: 'Item' },
      { key: 'unit', label: 'Unit' },
      { key: 'change', label: 'Change' },
      { key: 'reason', label: 'Reason' },
      { key: 'who', label: 'Who' },
      { key: 'note', label: 'Note' },
      { key: 'workOrder', label: 'Work order' },
    ],
    movements.map((m) => ({
      at: manilaTime(m.createdAt),
      item: itemName(m.stockItem.name, m.stockItem.deletedAt !== null),
      unit: m.stockItem.unitOfMeasure,
      change: Number(m.delta),
      reason: STOCK_MOVEMENT_REASON_LABELS[m.reason as StockHistoryReasonKey] ?? m.reason,
      who: m.actor.fullName,
      note: m.note,
      workOrder: orders.get(m.workOrderId ?? '') ?? null,
    })),
  );
}

export interface LowStockItem {
  id: string;
  name: string;
  category: string;
  unitOfMeasure: string;
  currentQty: number;
  reorderLevel: number;
}

// Command Center's low-stock KPI/attention-queue source. Deliberately
// unscoped by any stock:* permission — called unconditionally from
// getUnitsDashboard, same as listSlaBreachedWorkOrders/
// listOverdueAmenityRequests, both gated on unit:read alone (see that
// module's own doc comment for why that's not a leak). Unlike
// remittance:*/quotation:* last slice, there is no restricted-visibility
// question here at all — this is the client's own explicit instruction,
// not an inference, so kpi.lowStockItems/the queue array are ALWAYS
// present on the dashboard response, never optional/omitted, the
// opposite contract from pendingRemittances/pendingQuotations.
//
// "Drops below" (spec's own wording) is strict `<`, not `<=` — an item
// exactly at its reorder level is not yet flagged. Inactive items are
// excluded: no point alerting on a discontinued item's stale count.
export async function listLowStockItems(): Promise<LowStockItem[]> {
  const items = await prisma.stockItem.findMany({
    where: { deletedAt: null, isActive: true },
    select: { id: true, name: true, category: true, unitOfMeasure: true, currentQty: true, reorderLevel: true },
    orderBy: [{ name: 'asc' }],
  });
  return items
    .filter((item) => Number(item.currentQty) < Number(item.reorderLevel))
    .map((item) => ({
      id: item.id,
      name: item.name,
      category: item.category,
      unitOfMeasure: item.unitOfMeasure,
      currentQty: Number(item.currentQty),
      reorderLevel: Number(item.reorderLevel),
    }));
}
