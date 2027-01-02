// Seeded roles per spec §5.2. Roles are positions, not people — no
// individual's name appears here (spec §12 rule 9). The list
// is fixed: SYSTEM_ADMIN chooses who holds each role, on the Users page, but
// not what a role can do (spec.md §13 decision 117). apps/api/prisma/seed.ts
// writes one Role row for each, for UserRole to point at.

export const ROLE_KEYS = [
  'SYSTEM_ADMIN',
  'OWNER',
  'RESORT_MANAGER',
  'OPS_SAFETY_SUPERVISOR',
  'ADMIN_HEAD',
  'ADMIN_STAFF',
  'CASHIER',
  'POC_HOUSEKEEPING',
  'HOUSEKEEPING_STAFF',
  'POC_MAINTENANCE',
  'MAINTENANCE_STAFF',
  'RESORT_STAFF',
  'RESTAURANT_MANAGER',
  'RESTAURANT_STAFF',
  // Client-directed feature, 2026-08-31: purely an assignable add-on
  // role for the stock monitoring/purchasing feature (see permissions.ts's
  // stock:* comment) — not baked into any existing role's default grants,
  // assigned to specific employees by System Admin exactly like any
  // other role, through the existing Users page checkboxes (which render
  // off this list, so no separate wiring was needed).
  'STOCK_MANAGER',
] as const;

export type RoleKey = (typeof ROLE_KEYS)[number];

export const ROLE_LABELS: Record<RoleKey, string> = {
  SYSTEM_ADMIN: 'Marketing Manager / System Admin',
  OWNER: 'Owner',
  RESORT_MANAGER: 'Resort Manager / Operations Head',
  OPS_SAFETY_SUPERVISOR: 'Operations & Safety Supervisor',
  ADMIN_HEAD: 'Admin Head',
  ADMIN_STAFF: 'Admin Staff',
  CASHIER: 'Cashier',
  POC_HOUSEKEEPING: 'POC Housekeeping',
  HOUSEKEEPING_STAFF: 'Room Attendant',
  POC_MAINTENANCE: 'POC Maintenance & Facilities',
  MAINTENANCE_STAFF: 'Maintenance Technician',
  RESORT_STAFF: 'Resort Staff',
  RESTAURANT_MANAGER: 'Restaurant Manager',
  RESTAURANT_STAFF: 'Restaurant Staff',
  STOCK_MANAGER: 'Stock Manager',
};
