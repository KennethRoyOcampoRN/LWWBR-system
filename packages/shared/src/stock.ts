// Client-directed feature, 2026-08-31: stock monitoring and purchasing,
// in/out only — no StockRequest approval workflow (see stock:*'s own
// comment in permissions.ts). StockItem/StockMovement were already
// modeled in M0 per spec's Phase 2 backlog note but never wired to any
// code until now.
export const STOCK_CATEGORY_KEYS = ['CLEANING', 'MAINTENANCE', 'KITCHEN', 'OFFICE', 'OTHER'] as const;
export type StockCategoryKey = (typeof STOCK_CATEGORY_KEYS)[number];

export const STOCK_CATEGORY_LABELS: Record<StockCategoryKey, string> = {
  CLEANING: 'Cleaning',
  MAINTENANCE: 'Maintenance',
  KITCHEN: 'Kitchen',
  OFFICE: 'Office',
  OTHER: 'Other',
};

// The underlying Prisma StockMovementReason enum also has TRANSFER —
// deliberately not exposed here. There's no location concept modeled on
// StockItem at all, so "transfer" has nothing to transfer between yet;
// out of scope for this version, not silently dropped.
export const STOCK_MOVEMENT_REASON_KEYS = ['RECEIVE', 'CONSUME', 'ADJUST'] as const;
export type StockMovementReasonKey = (typeof STOCK_MOVEMENT_REASON_KEYS)[number];

// What a movement can say, as opposed to what someone can log: an item's
// starting quantity is written once, when the item is created.
export const STOCK_HISTORY_REASON_KEYS = [...STOCK_MOVEMENT_REASON_KEYS, 'OPENING'] as const;
export type StockHistoryReasonKey = (typeof STOCK_HISTORY_REASON_KEYS)[number];

export const STOCK_MOVEMENT_REASON_LABELS: Record<StockHistoryReasonKey, string> = {
  OPENING: 'Starting quantity',
  RECEIVE: 'Received',
  CONSUME: 'Consumed',
  ADJUST: 'Adjusted (miscount correction)',
};

// Whether an item's movements add up to its stored quantity.
export const STOCK_RECORDS_STATUS_KEYS = [
  'AGREES',
  // The app disagrees with itself: something changed one without the other.
  'DISAGREES',
  // They don't add up, but the starting quantity was never recorded, so
  // that proves nothing.
  'NO_OPENING',
] as const;
export type StockRecordsStatusKey = (typeof STOCK_RECORDS_STATUS_KEYS)[number];
