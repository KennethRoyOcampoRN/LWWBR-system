import { UNIT_STATUS_KEYS } from '@lwwbr/shared';
import { z } from 'zod';

const UNIT_KINDS = ['ROOM', 'COTTAGE', 'COMMON_AREA', 'FACILITY'] as const;

// Spec.md §13 decision 37 (2026-11-19): baseRate/dayTourRate/
// extraPersonRate removed — a room type is identity and capacity now,
// never a price. Pricing lives entirely on RatePlanRate (decisions
// 29/30, extended by 37 to carry day-tour/extra-person rates too). The
// three columns still physically exist on UnitType (see that model's
// own schema.prisma comment on why they aren't dropped yet) but nothing
// in this schema, or anywhere past it, reads or writes them again.
export const createUnitTypeSchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).optional(),
  defaultCapacity: z.number().int().positive(),
  colorHex: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  sortOrder: z.number().int().optional(),
});

export const updateUnitTypeSchema = createUnitTypeSchema.partial().extend({
  isActive: z.boolean().optional(),
});

export const createUnitSchema = z.object({
  code: z.string().trim().min(1).max(20),
  name: z.string().trim().min(1).max(200),
  unitTypeId: z.string().min(1),
  type: z.enum(UNIT_KINDS),
  capacity: z.number().int().positive().optional(),
  floor: z.string().trim().max(50).optional(),
  notes: z.string().trim().max(2000).optional(),
  sortOrder: z.number().int().optional(),
});

export const updateUnitSchema = z.object({
  // Client testing feedback, 2026-11-26: a unit's code must be
  // renameable (a mislabeled room found after the fact, or a renumbering
  // during a slow season). `Unit.code` is `@unique` across every row
  // regardless of `deletedAt` (decision 36 — a deleted room's code is
  // never freed), so a rename colliding with a deleted room's retained
  // code is a real, expected case, not an edge case — see
  // `updateUnit`'s own pre-check for how that's surfaced as a clear
  // error rather than a raw constraint violation.
  code: z.string().trim().min(1).max(20).optional(),
  name: z.string().trim().min(1).max(200).optional(),
  unitTypeId: z.string().min(1).optional(),
  type: z.enum(UNIT_KINDS).optional(),
  capacity: z.number().int().positive().optional(),
  floor: z.string().trim().max(50).nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
  isActive: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
});

export const changeUnitStatusSchema = z.object({
  toStatus: z.enum(UNIT_STATUS_KEYS),
  note: z.string().trim().max(2000).optional(),
  version: z.number().int().nonnegative(),
});

// Spec.md §13 decision 34 (2026-11-18): bulk status change — no
// per-room version here, unlike changeUnitStatusSchema's own. A
// client-supplied version would be stale for most of a batch by the
// time Apply is clicked (the whole point of selecting many rooms at
// once); bulkChangeUnitStatus reads each unit's current version itself,
// immediately before attempting its own transition, so a genuinely
// concurrent edit still 409s for that one room — reported in the
// per-room results — without the rest of the batch needing to race a
// snapshot taken when the grid first loaded. Capped at 50 — the whole
// property is 23 units today, so this is headroom, not a real ceiling.
export const bulkChangeUnitStatusSchema = z.object({
  unitIds: z.array(z.string().min(1)).min(1).max(50),
  toStatus: z.enum(UNIT_STATUS_KEYS),
});

// Forced status correction (client decision, 2026-08-22): jumps a unit
// directly to any of the 8 statuses, bypassing the §7.1 transition table
// entirely. The note is optional — client decision, 2026-08-22, reversing
// the original mandatory-note requirement.
export const forceUnitStatusSchema = z.object({
  toStatus: z.enum(UNIT_STATUS_KEYS),
  note: z.string().trim().max(2000).optional(),
  version: z.number().int().nonnegative(),
  confirmRelease: z.boolean().optional(),
});

export type BulkChangeUnitStatusInput = z.infer<typeof bulkChangeUnitStatusSchema>;
export type CreateUnitTypeInput = z.infer<typeof createUnitTypeSchema>;
export type UpdateUnitTypeInput = z.infer<typeof updateUnitTypeSchema>;
export type CreateUnitInput = z.infer<typeof createUnitSchema>;
export type UpdateUnitInput = z.infer<typeof updateUnitSchema>;
export type ChangeUnitStatusInput = z.infer<typeof changeUnitStatusSchema>;
export type ForceUnitStatusInput = z.infer<typeof forceUnitStatusSchema>;
