import { STOCK_CATEGORY_KEYS, STOCK_HISTORY_REASON_KEYS, STOCK_MOVEMENT_REASON_KEYS } from '@lwwbr/shared';
import { z } from 'zod';
import { daysBetween } from '../../lib/manilaDate.js';

export const createStockItemSchema = z.object({
  name: z.string().trim().min(1).max(200),
  category: z.enum(STOCK_CATEGORY_KEYS),
  unitOfMeasure: z.string().trim().min(1).max(50),
  reorderLevel: z.number().nonnegative(),
  // Recorded as the item's OPENING movement, even at 0, so its history says
  // who set it (spec.md §13 decision 92).
  initialQty: z.number().nonnegative().optional(),
});
export type CreateStockItemInput = z.infer<typeof createStockItemSchema>;

export const updateStockItemSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    category: z.enum(STOCK_CATEGORY_KEYS).optional(),
    unitOfMeasure: z.string().trim().min(1).max(50).optional(),
    reorderLevel: z.number().nonnegative().optional(),
    isActive: z.boolean().optional(),
  })
  .strict();
export type UpdateStockItemInput = z.infer<typeof updateStockItemSchema>;

export const listStockItemsQuerySchema = z.object({
  isActive: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
});
export type ListStockItemsQuery = z.infer<typeof listStockItemsQuerySchema>;

// `quantity`'s sign meaning depends on `reason`, validated in the
// service, not here (needs the reason alongside it, and zod's
// cross-field refine reads worse than a plain if-chain for a 3-way
// branch): RECEIVE/CONSUME take a positive magnitude ("how many did you
// receive/use"); ADJUST takes the signed correction directly ("+3" or
// "-3"), since a miscount can go either direction and there is no
// natural sign to imply.
export const createStockMovementSchema = z.object({
  reason: z.enum(STOCK_MOVEMENT_REASON_KEYS),
  quantity: z.number().refine((n) => n !== 0, 'quantity must not be zero'),
  note: z.string().trim().max(500).optional(),
});
export type CreateStockMovementInput = z.infer<typeof createStockMovementSchema>;

const dateKey = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-31.')
  .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d), 'That date does not exist.');

const movementFilters = z.object({
  // Manila dates, both included.
  from: dateKey.optional(),
  to: dateKey.optional(),
  stockItemId: z.string().min(1).optional(),
  reason: z.enum(STOCK_HISTORY_REASON_KEYS).optional(),
  actorId: z.string().min(1).optional(),
});
export type StockMovementFilters = z.infer<typeof movementFilters>;

const inOrder = (q: StockMovementFilters) => !q.from || !q.to || q.from <= q.to;
const IN_ORDER = { message: 'The first date is after the last.', path: ['to'] };

// The history only grows, so nothing may ask for all of it.
export const listStockMovementsQuerySchema = movementFilters
  .extend({
    limit: z.coerce.number().int().min(1).max(200).default(50),
    // The last movement of the page before.
    cursor: z.string().min(1).optional(),
  })
  .refine((q) => q.stockItemId || (q.from && q.to), 'Choose an item, or a first and last date.')
  .refine(inOrder, IN_ORDER);
export type ListStockMovementsQuery = z.infer<typeof listStockMovementsQuerySchema>;

const MAX_RANGE_DAYS = 366;
const ranged = movementFilters.required({ from: true, to: true });
const isShort = (q: { from: string; to: string }) => daysBetween(q.from, q.to) < MAX_RANGE_DAYS;
const TOO_LONG = { message: `Choose ${MAX_RANGE_DAYS} days or fewer.`, path: ['to'] };

export const stockTotalsQuerySchema = ranged.refine(inOrder, IN_ORDER).refine(isShort, TOO_LONG);
export type StockTotalsQuery = z.infer<typeof stockTotalsQuerySchema>;

export const stockExportQuerySchema = ranged.extend({ kind: z.enum(['totals', 'movements']) }).refine(inOrder, IN_ORDER).refine(isShort, TOO_LONG);
export type StockExportQuery = z.infer<typeof stockExportQuerySchema>;
