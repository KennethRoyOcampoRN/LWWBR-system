import {
  CHARGE_TYPE_KEYS,
  FOLIO_CHARGE_SOURCE_KEYS,
  PAYMENT_KIND_KEYS,
  PAYMENT_METHOD_KEYS,
  PAYMENT_STATUS_KEYS,
  RECEIPT_DEDUCTION_TYPE_KEYS,
  VOID_REASONS_TO_CHOOSE,
} from '@lwwbr/shared';
import { z } from 'zod';
import { guestContactSchema } from '../bookings/guestContact.js';

// Build plan stage 3 (spec.md §13 decision 13, 2026-11-04): folio
// line-item CRUD, payment submission/verification, and receipt
// issuance — same zod style as every other module's schema.ts
// (geofenceInputSchema, createRemittanceRequestSchema).

// Cashier-tab plan, spec.md §13 decision 16 (2026-11-05): "the cost of
// the room/unit must be automatic based on what the system admin has
// setup" (client's own words) — a ROOM charge is priced server-side from
// UnitType.baseRate and the billed BookingUnit's own date range
// (service.ts's priceRoomCharge), never from client input. unitPrice and
// qty are both optional here (rather than the plain-required shape every
// other source still uses) specifically so the refinements below can
// tell "ROOM, correctly omitted" apart from "non-ROOM, missing" and
// reject each the right way: a client that still sends unitPrice/qty for
// ROOM gets an explicit 422, not a silent overwrite — silently ignoring
// it would hide a caller that's still doing the wrong thing.
export const postFolioChargeSchema = z
  .object({
    // An exclusive charge comes from the booking's nights, never by hand.
    source: z.enum(FOLIO_CHARGE_SOURCE_KEYS).refine((s) => s !== 'EXCLUSIVE', 'An exclusive charge is posted from the booking itself.'),
    // For ROOM, this is the BookingUnit id being priced — required so
    // priceRoomCharge knows which assignment's date range/UnitType to
    // read. For every other source it stays what it always was: an
    // optional loose pointer back to whatever record the charge came
    // from (an FnbOrder, an AmenityRequest, ...).
    sourceId: z.string().min(1).optional(),
    // Optional, not plain-required, as of spec.md §13 decision 29
    // (2026-11-15) — same "ROOM is automatic, everything else stays
    // cashier-typed" split the refinements below already apply to
    // unitPrice/qty, now extended to description: a ROOM charge's
    // description is built server-side from the unit, unit type, and
    // selected rate plan (service.ts's priceRoomCharge), including the
    // plan's own name when it isn't "Standard" — a client-typed
    // description for ROOM can no longer be partially right, since it
    // would omit that name.
    description: z.string().trim().min(1).max(300).optional(),
    qty: z.number().int().positive().optional(),
    unitPrice: z.number().nonnegative().optional(),
    // Bug caught in review, 2026-11-06 (spec.md §13 decision 16): a
    // walk-up booking's BookingUnit never gets a checkout date from any
    // other source — checkInBooking never collects one, and
    // Booking.departureDate stays null for a walk-up forever (the
    // 2026-08-24 redesign's own deliberate choice) — so priceRoomCharge
    // had no date to price against and 422'd on every single walk-up
    // room, the one flow that already existed. Optional and ROOM-only
    // in practice (priceRoomCharge ignores it once a real date is
    // already resolvable); see that function's own comment for exactly
    // when this is actually required.
    checkOutDate: z.string().date().optional(),
    // Spec.md §13 decision 29 (2026-11-15): the cashier's explicit rate
    // plan choice for a ROOM charge — required, never inferred server-
    // side, since inferring it would defeat the entire point of
    // "cashier chooses." The UI pre-selects a suggested default (see
    // billing/router.ts's own GET /bookings/:bookingId/rate-plans), but
    // still sends it explicitly; nothing here silently falls back to
    // one. Rejected outright for every other source, same as sourceId.
    ratePlanId: z.string().min(1).optional(),
    // Set only after the cashier confirms the RATE_PLAN_MISMATCH warning
    // dialog (service.ts's checkRatePlanMismatch) — same confirm-and-
    // bypass shape as issueReceipt's confirmDuplicateBillingNumber, never
    // defaulted true by this schema.
    confirmRatePlanMismatch: z.boolean().default(false),
    // Spec.md §13 decision 38 (2026-11-19, built 2026-11-26): ROOM-only,
    // same shape as ratePlanId — identified explicitly by the cashier,
    // never inferred from identical check-in/check-out dates. Optional,
    // defaulting to OVERNIGHT in priceRoomCharge so nothing existing
    // breaks.
    chargeType: z.enum(CHARGE_TYPE_KEYS).optional(),
  })
  .refine((data) => data.source === 'ROOM' || data.chargeType === undefined, {
    message: 'chargeType only applies to ROOM charges.',
    path: ['chargeType'],
  })
  .refine((data) => data.source !== 'ROOM' || data.unitPrice === undefined, {
    message: "Room charges are priced automatically from the unit type's rate — do not submit unitPrice.",
    path: ['unitPrice'],
  })
  .refine((data) => data.source !== 'ROOM' || data.qty === undefined, {
    message: 'Room charges compute their own night count automatically — do not submit qty.',
    path: ['qty'],
  })
  .refine((data) => data.source !== 'ROOM' || data.description === undefined, {
    message: "Room charges build their own description automatically — do not submit description.",
    path: ['description'],
  })
  .refine((data) => data.source !== 'ROOM' || Boolean(data.sourceId), {
    message: 'sourceId (the BookingUnit assignment being billed) is required for ROOM charges.',
    path: ['sourceId'],
  })
  .refine((data) => data.source !== 'ROOM' || Boolean(data.ratePlanId), {
    message: 'ratePlanId is required for ROOM charges.',
    path: ['ratePlanId'],
  })
  .refine((data) => data.source === 'ROOM' || data.ratePlanId === undefined, {
    message: 'ratePlanId only applies to ROOM charges.',
    path: ['ratePlanId'],
  })
  .refine((data) => data.source === 'ROOM' || data.unitPrice !== undefined, {
    message: 'unitPrice is required.',
    path: ['unitPrice'],
  })
  .refine((data) => data.source === 'ROOM' || data.description !== undefined, {
    message: 'description is required.',
    path: ['description'],
  });
export type PostFolioChargeInput = z.infer<typeof postFolioChargeSchema>;

// Spec.md §13 decision 53 (2026-12-21): no longer takes a bookingUnitId
// — one plan governs the whole booking now, not a per-room choice, so
// the picker's own query has nothing left to parametrize. Kept as an
// empty schema (not deleted) so the route handler still has something
// to validate against if a future query param is ever added here.
export const listRatePlanOptionsQuerySchema = z.object({});
export type ListRatePlanOptionsQuery = z.infer<typeof listRatePlanOptionsQuerySchema>;

// Spec.md §13 decision 53 (2026-12-21): the plan-switch endpoint's own
// body — just the chosen plan. See switchBookingRatePlan's own header
// comment (service.ts) for the refusal rules this enforces before ever
// reaching this schema's own concern (shape only).
export const switchRatePlanSchema = z.object({
  ratePlanId: z.string().min(1),
  // Keyed by BookingUnit id: the cashier's Overnight/Day tour choice for
  // rooms not charged yet, which the switch now charges. A room already
  // charged keeps the type it was charged as.
  chargeTypes: z.record(z.string(), z.enum(CHARGE_TYPE_KEYS)).optional(),
  // Use this plan for every night, not only nights no dated plan covers.
  allNights: z.boolean().optional(),
  // Switching a room booking to an exclusive plan: everyone, children
  // included.
  exclusiveGuests: z.number().int().positive().max(5000).optional(),
  bracket: z.lazy(() => bandChoiceSchema),
  confirm: z.boolean().optional().default(false),
});
export type SwitchRatePlanInput = z.infer<typeof switchRatePlanSchema>;

// Spec.md §13 decision 53: CashierPage.tsx's own picker, before a
// booking exists to hang a bookingUnitId off of. unitIds is a repeated
// query param (?unitIds=a&unitIds=b) — Express/qs gives an array for
// two or more but a bare string for exactly one, so this coerces either
// shape to an array rather than rejecting the single-room case.
export const ratePlanOptionsForNewBookingQuerySchema = z.object({
  // None yet is fine: an exclusive booking can be made before its rooms are
  // chosen, and then holds as many as the resort has.
  unitIds: z.preprocess((v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]), z.array(z.string().min(1)).max(200)),
  includeExclusive: z.enum(['true', 'false']).optional().transform((v) => v === 'true'),
  checkInDate: z.string().date(),
  chargeType: z.enum(CHARGE_TYPE_KEYS).default('OVERNIGHT'),
});
export type RatePlanOptionsForNewBookingQuery = z.infer<typeof ratePlanOptionsForNewBookingQuerySchema>;

// Spec.md §13 decision 31 (2026-11-16): the Rooms-section rate-
// visibility fix's own query — a chosen ratePlanId, unlike the
// suggestion endpoint above, since this prices a specific choice
// rather than suggesting one.
export const previewRoomChargeQuerySchema = z.object({
  bookingUnitId: z.string().min(1),
  ratePlanId: z.string().min(1),
  checkOutDate: z.string().date().optional(),
  // Spec.md §13 decision 38: previews the exact charge a real post would
  // create, day-tour pricing included — defaults to OVERNIGHT, same as
  // postFolioChargeSchema's own chargeType.
  chargeType: z.enum(CHARGE_TYPE_KEYS).optional(),
});
export type PreviewRoomChargeQuery = z.infer<typeof previewRoomChargeQuerySchema>;

// Spec.md §13 decision 17 (2026-11-06): "any amount except the total
// becomes cashier-editable, with a confirmation step" — overrides
// unitPrice, not amount directly, so amount stays qty*unitPrice (the
// same invariant decision 16 built postFolioChargeSchema around) rather
// than letting the two drift apart. reason is required and non-empty —
// the audit trail (FolioChargeOverride) is what substitutes for
// requiring manager approval on an on-the-spot rate, so an override
// with no stated reason would defeat the entire point of keeping one.
export const overrideFolioChargeSchema = z.object({
  newUnitPrice: z.number().nonnegative(),
  reason: z.string().trim().min(1).max(500),
});
export type OverrideFolioChargeInput = z.infer<typeof overrideFolioChargeSchema>;

export const setNightRateSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('PLAN'), ratePlanId: z.string().min(1) }),
  // A reason is required for the same cause as overrideFolioChargeSchema.
  z.object({ kind: z.literal('PRICE'), unitPrice: z.number().nonnegative(), reason: z.string().trim().min(1).max(500) }),
  z.object({ kind: z.literal('AUTO') }),
]);

export const nightParamsSchema = z.object({
  bookingId: z.string().min(1),
  bookingUnitId: z.string().min(1),
  date: z.string().date(),
});

export const changeCheckoutDateSchema = z.object({
  checkOutDate: z.string().date(),
  // Set only after the cashier has seen STAY_CHANGE's numbers.
  confirm: z.boolean().optional().default(false),
});

export const submitPaymentSchema = z.object({
  amount: z.number().positive(),
  method: z.enum(PAYMENT_METHOD_KEYS),
  referenceNo: z.string().trim().max(100).optional(),
  proofFileId: z.string().min(1).optional(),
  kind: z.enum(PAYMENT_KIND_KEYS),
  // Set only after the cashier has seen REFUND_EXCEEDS_CREDIT's numbers.
  confirmRefundOverCredit: z.boolean().optional().default(false),
});
export type SubmitPaymentInput = z.infer<typeof submitPaymentSchema>;

// Bidirectional, same shape as remittances' own
// changeRemittanceRequestStatusSchema — VERIFIED can revert to PENDING,
// REJECTED needs a reason the same way a void does.
export const changePaymentStatusSchema = z.object({
  toStatus: z.enum(['PENDING', 'VERIFIED', 'REJECTED']),
  rejectionReason: z.string().trim().max(500).optional(),
});
export type ChangePaymentStatusInput = z.infer<typeof changePaymentStatusSchema>;

// Spec.md §13 decision 20 (2026-11-06): the property-wide verification
// queue — GET /payments, not scoped to one booking. Same optional-
// status-filter shape as remittances' own listRemittanceRequestsQuerySchema;
// the UI defaults to PENDING (the actual queue), but the filter stays
// open-ended rather than hardcoding that server-side.
export const listPaymentsQuerySchema = z.object({
  status: z.enum(PAYMENT_STATUS_KEYS).optional(),
});
export type ListPaymentsQuery = z.infer<typeof listPaymentsQuerySchema>;

// Spec.md §13 decision 18 (2026-11-06): DOWNPAYMENT deductions are now
// server-derived from recorded payments (billing/service.ts's own
// deriveDownpaymentDraws) rather than cashier-typed — rejected outright,
// not silently dropped, so a client still sending one (an old cached
// page, a stale script) gets an explicit 422 rather than a deduction
// that quietly never shows up. The other four types
// (DISCOUNT_PROMO/DISCOUNT_SENIOR/DISCOUNT_PWD/REFUND_CORRECTION) stay
// exactly as cashier-typed as decision 16 left them.
const receiptDeductionInputSchema = z
  .object({
    type: z.enum(RECEIPT_DEDUCTION_TYPE_KEYS),
    label: z.string().trim().min(1).max(200),
    amount: z.number().positive(),
    sourcePaymentId: z.string().min(1).optional(),
  })
  .refine((data) => data.type !== 'DOWNPAYMENT', {
    message: 'DOWNPAYMENT deductions are computed automatically from recorded payments — do not submit one.',
    path: ['type'],
  });

// Shared by both the preview and the real issuance — a preview computes
// the exact same totals the real issue call would, from the exact same
// shape, so what the cashier sees before confirming is never a
// different calculation than what gets persisted.
//
// Cashier-tab plan, spec.md §13 decision 16 (2026-11-05): `lines` is gone
// — a client-submitted lines array (with its unread sourceChargeId) was
// the actual integrity gap this round fixes. Both previewReceipt and
// issueReceipt now build their lines themselves, server-side, from the
// booking's own non-voided FolioCharge rows (gatherReceiptLines in
// service.ts) — there is no remaining path, preview included, where a
// client can submit a lines array that affects what a receipt shows or
// totals. Deductions stay client-typed — nothing in the client's plan
// asked for discounts/downpayments to be automatic.
//
// Deliberately permissive here (blank preparedByName allowed) — build
// plan stage 4 (2026-11-04): the billing page's first preview call, made
// the moment a booking is opened for billing, exists only to fetch the
// resort header/guest block (there's no standalone "GET /bookings/:id" —
// see this module's own README entry). `issueReceiptSchema` below
// tightens this back to required for the real, money-moving call.
export const receiptDraftSchema = z.object({
  // What is on the card now. Left out: what the booking knows.
  guestContact: guestContactSchema.optional(),
  // Left out: the booking's own stay is used. null: printed blank.
  checkInDate: z.string().datetime().nullable().optional(),
  checkOutDate: z.string().datetime().nullable().optional(),
  // 0 for a day tour.
  nightsOfStay: z.number().int().nonnegative().nullable().optional(),
  preparedByName: z.string().trim().max(200).default(''),
  deductions: z.array(receiptDeductionInputSchema).default([]),
  // Spec.md §13 decision 26 (2026-11-15): whether this receipt draws
  // down any unapplied payment credit into a derived DOWNPAYMENT
  // deduction. Defaults true — same effective-on-record behavior
  // decision 18 always had — but it's now a cashier-visible,
  // reversible choice (BillingPage.tsx's own "Apply available
  // credit" checkbox) rather than something that happens silently.
  applyAvailableCredit: z.boolean().default(true),
});
export type ReceiptDraftInput = z.infer<typeof receiptDraftSchema>;

export const issueReceiptSchema = receiptDraftSchema.extend({
  preparedByName: z.string().trim().min(1).max(200),
  // See billing/service.ts's own issueReceipt comment: true skips the
  // soft duplicate-billing-number warning and issues anyway — the
  // cashier UI sets this only after the person confirms the warning
  // dialog, never as a default.
  confirmDuplicateBillingNumber: z.boolean().default(false),
});
export type IssueReceiptInput = z.infer<typeof issueReceiptSchema>;

// Without `confirm` the server answers with what the replacement will say.
export const reissueReceiptSchema = issueReceiptSchema.extend({ confirm: z.boolean().default(false) });
export type ReissueReceiptInput = z.infer<typeof reissueReceiptSchema>;

// Spec.md §13 decision 27 (2026-11-15): the sole remaining void path —
// per-charge void is gone, so this is now how any receipted charge
// gets corrected, not just how a mistaken receipt as a whole is voided.
// A mistaken receipt is voided (status: VOIDED), never deleted, same
// append-only reasoning as FolioCharge's own POSTED/VOIDED (see
// Receipt's own schema.prisma comment for why it has no deletedAt).
// A reason clicked from the list, with a note that only Other requires. For a
// void (decision 95), and for deleting a booking or a payment (decision 96).
export const chosenReasonShape = {
  reason: z.enum(VOID_REASONS_TO_CHOOSE),
  note: z.string().trim().max(500).optional(),
};
export const hasNoteIfOther = (v: { reason: string; note?: string | undefined }) => v.reason !== 'OTHER' || Boolean(v.note);
export const NOTE_FOR_OTHER = { path: ['note'], message: 'Write what the reason is.' };

export const voidReceiptSchema = z.object(chosenReasonShape).refine(hasNoteIfOther, NOTE_FOR_OTHER);
export const deletePaymentSchema = voidReceiptSchema;
export type DeletePaymentInput = z.infer<typeof deletePaymentSchema>;
export type VoidReceiptInput = z.infer<typeof voidReceiptSchema>;

// How an exclusive booking's extra guests are charged: the plan's own steps,
// the steps they have now, or the plan's steps plus a typed price for the
// guests above the last one.
export const bandChoiceSchema = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('AUTO') }),
    z.object({ kind: z.literal('KEEP') }),
    z.object({ kind: z.literal('PRICE'), unitPrice: z.number().nonnegative(), reason: z.string().trim().min(1).max(500) }),
  ])
  .optional()
  .default({ kind: 'AUTO' });

// Sent when an exclusive booking's guest count changes.
export const exclusiveChangeSchema = z.object({
  guests: z.number().int().positive().max(5000),
  bracket: bandChoiceSchema,
  confirm: z.boolean().optional().default(false),
});
