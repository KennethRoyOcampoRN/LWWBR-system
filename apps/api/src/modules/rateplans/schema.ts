import { RATE_PLAN_KIND_KEYS } from '@lwwbr/shared';
import { z } from 'zod';

// Spec.md §13 decision 29/§13.3 (2026-11-15): named rate plans the
// cashier explicitly chooses at billing time, replacing the never-built
// RateRule design. startDate/endDate/weekdayMask are a suggestion
// mechanism only (see service.ts's suggestRatePlanForBooking) — nothing
// here evaluates them against a stay to decide what the guest pays, so
// all three stay nullable rather than required together.
export const createRatePlanSchema = z.object({
  name: z.string().trim().min(1).max(100),
  startDate: z.string().date().optional(),
  endDate: z.string().date().optional(),
  // bit i = weekday i (Sun=0..Sat=6); 127 = every day. Suggestion input
  // only — see the model comment in schema.prisma.
  weekdayMask: z.number().int().min(0).max(127).optional(),
  // Not in the update schema: bookings rely on it never changing.
  kind: z.enum(RATE_PLAN_KIND_KEYS).optional().default('ROOM'),
});
export type CreateRatePlanInput = z.infer<typeof createRatePlanSchema>;

export const updateRatePlanSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  // null explicitly clears a previously-set suggestion field; undefined
  // leaves it untouched — same optional-vs-null distinction this
  // codebase's other partial-update schemas already use.
  startDate: z.string().date().nullable().optional(),
  endDate: z.string().date().nullable().optional(),
  weekdayMask: z.number().int().min(0).max(127).nullable().optional(),
  isActive: z.boolean().optional(),
});
export type UpdateRatePlanInput = z.infer<typeof updateRatePlanSchema>;

// Spec.md §13 decision 37 (2026-11-19): dayTourRate/extraPersonRate
// moved here from UnitType — nullable and optional, same as on the
// model itself, since not every room type runs day tours or charges
// for extra guests. The Setup Rates editor always submits its current
// full draft row (all three fields) on every Save, so the service
// layer treats a missing value the same as an explicit null — a full
// replace, not a partial update; there's no caller that would want
// "leave it as whatever it was" semantics here.
export const setRatePlanRateSchema = z.object({
  rate: z.number().nonnegative(),
  dayTourRate: z.number().nonnegative().nullable().optional(),
  extraPersonRate: z.number().nonnegative().nullable().optional(),
});
export type SetRatePlanRateInput = z.infer<typeof setRatePlanRateSchema>;

// An exclusive plan's price, the guests it includes and its whole
// extra-guest ladder, saved together. The steps run from 1 with no gap or overlap, so no group can
// fall between two prices; only the last may be open ("and above").
export const setExclusiveRateSchema = z
  .object({
    rate: z.number().nonnegative(),
    includedGuests: z.number().int().positive().max(5000),
    brackets: z
      .array(z.object({ fromGuests: z.number().int().positive(), toGuests: z.number().int().positive().nullable(), price: z.number().nonnegative() }))
      .max(20),
  })
  .superRefine(({ brackets }, ctx) => {
    const problem = (message: string) => ctx.addIssue({ code: 'custom', path: ['brackets'], message });
    let next = 1;
    for (const [i, b] of brackets.entries()) {
      if (b.fromGuests !== next) return problem(`Step ${i + 1} must start at ${next} extra guest${next === 1 ? '' : 's'}.`);
      if (b.toGuests === null) {
        if (i < brackets.length - 1) return problem('Only the last step can cover everyone above it.');
        return;
      }
      if (b.toGuests < b.fromGuests) return problem(`Step ${i + 1} must end at ${b.fromGuests} or more.`);
      next = b.toGuests + 1;
    }
  });
export type SetExclusiveRateInput = z.infer<typeof setExclusiveRateSchema>;
