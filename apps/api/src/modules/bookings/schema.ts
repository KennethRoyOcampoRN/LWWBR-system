import { CHARGE_TYPE_KEYS } from '@lwwbr/shared';
import { z } from 'zod';
import { bandChoiceSchema, exclusiveChangeSchema } from '../billing/schema.js';
import { guestContactSchema } from './guestContact.js';

// Redesign, 2026-08-24 (client decision, live-testing feedback): "this
// app's job is monitoring the resort's current, live state, not
// managing reservations... there is no scenario where a reservation
// needs to be created inside this app." createBookingSchema/
// bookingUnitInputSchema/searchBookingsQuerySchema are gone — every
// guest already carries a real booking ID from the resort's external
// booking website, so there is no "create a reservation" step and
// nothing left to search for ahead of arrival.
//
// Check-in now *creates* the Booking row directly, at the moment the
// guest is standing in front of the desk — deliberately just the four
// fields asked for: guest name, the external booking ID (free text,
// captured as-is — not generated here the way the old referenceNo was),
// a check-in date, and the room(s) being assigned. No pax, no rate, no
// departure date — none of that is collected anymore; see the Prisma
// schema's own comment on Booking for how those columns went nullable
// to match.
export const checkInBookingSchema = z.object({
  guestName: z.string().trim().min(1).max(200),
  // Free text on purpose — this captures whatever the external booking
  // website's own reference looks like, not a format this app controls
  // or validates. Deliberately not required to be unique: a group can
  // arrive in waves under the same external ID across more than one
  // check-in submission (client decision, 2026-08-24) — see
  // findOccupiedUnitsForReferenceNo in service.ts for how checkout
  // groups rooms back together by this string.
  externalBookingId: z.string().trim().min(1).max(200),
  checkInDate: z.string().date(),
  // Spec.md §13 decision 38 (2026-11-19, built 2026-11-26): optional,
  // per room — a walk-up booking can assign several rooms in one
  // submission, and a guest count is a fact about one room's own stay
  // (BookingUnit.pax), not the booking as a whole. Not required: a
  // front desk that doesn't know yet, or doesn't need to care for a
  // stay within capacity, types nothing — same "collect only what's
  // asked for" posture as every other optional field added since the
  // 2026-08-24 redesign.
  units: z.array(z.object({ unitId: z.string().min(1), pax: z.number().int().positive().optional() })).min(1).max(10),
  // Spec.md §13 decision 53 (2026-12-21): one plan for the whole
  // booking, chosen on this same form (CashierPage.tsx's own picker,
  // defaulted to the suggestion) — optional only because a legacy
  // caller or a test might omit it; the form itself always sends one
  // once a plan is selectable at all. A single flat "Overnight/Day
  // tour" choice for the whole walk-up submission, not per room — a
  // walk-up group is practically always homogeneous, and decision 38's
  // "never inferred from dates" still holds: this is a cashier-chosen
  // default, not a guess.
  ratePlanId: z.string().min(1).optional(),
  chargeType: z.enum(CHARGE_TYPE_KEYS).optional().default('OVERNIGHT'),
  // Spec §7.5: "A unit that simply isn't READY yet at check-in raises a
  // warning the front desk acknowledges rather than a hard block — real
  // check-ins happen while the room is still being finished." First
  // attempt omits this; the server responds 409 UNIT_NOT_READY if any
  // unit isn't READY, and the client resubmits with this set to true to
  // proceed anyway. OUT_OF_ORDER/BLOCKED/already-OCCUPIED units are
  // never overridable this way — hard blocks regardless.
  acknowledgeNotReady: z.boolean().optional().default(false),
  // Set only after the cashier has seen RESORT_SOLD.
  confirmResortSold: z.boolean().optional().default(false),
  // CheckInRecord's own operational-detail columns (waiver, wristbands,
  // key deposit, ID presented) aren't part of the four fields the new
  // Check-in form asks for, but the table's columns are still NOT NULL —
  // these stay optional-with-defaults so a bare submit still satisfies
  // that constraint, exactly as the original check-in slice designed it.
  // Nothing currently sends them; kept so a future UI can populate them
  // without another backend change.
  waiverSigned: z.boolean().optional().default(false),
  wristbandsIssued: z.number().int().min(0).optional().default(0),
  keyDepositAmount: z.number().nonnegative().optional().default(0),
  vehiclePlate: z.string().trim().max(50).optional(),
  idPresented: z.boolean().optional().default(false),
  notes: z.string().trim().max(2000).optional(),
});
export type CheckInBookingInput = z.infer<typeof checkInBookingSchema>;

// "Build checkout as a simple, permanent status flip... unconditional —
// not gated on any payment-settlement check, now or later." No balance
// field anywhere in this schema, deliberately — see the client's own
// architectural note: payment lives entirely outside this system.
//
// Checklist checkout, redesign 2026-08-24: "show a checklist of all
// rooms tied to that same Booking ID... let the user check/uncheck any
// combination." `unitIds` is that checklist's result — every unit the
// front desk actually confirmed should check out right now, which can
// span more than one Booking row once a group's rooms were checked in
// across more than one submission under the same external ID. See
// checkOutUnits in service.ts.
export const checkOutBookingSchema = z.object({
  unitIds: z.array(z.string().min(1)).min(1).max(20),
  damagesNoted: z.string().trim().max(2000).optional(),
  depositRefunded: z.boolean().optional().default(false),
  // Spec.md §13 decision 18 (2026-11-06): warn but allow, not an
  // unconditional status flip — same confirm-and-proceed shape as
  // issueReceipt's own confirmDuplicateBillingNumber. The server
  // computes and returns the outstanding balance in a 409; this is set
  // only after the cashier confirms that warning dialog, never as a
  // default.
  confirmOutstandingBalance: z.boolean().optional().default(false),
  // For rooms leaving an exclusive booking that stays on.
  exclusive: exclusiveChangeSchema.optional(),
});
export type CheckOutBookingInput = z.infer<typeof checkOutBookingSchema>;

// Powers the checkout checklist itself — given the unit the front desk
// clicked "Check out" from, find every other currently-Occupied unit
// sharing that same booking's external ID, so the client can render the
// full checklist before the checkout call above is ever made.
export const bookingGroupQuerySchema = z.object({
  referenceNo: z.string().trim().min(1).max(200),
});
export type BookingGroupQuery = z.infer<typeof bookingGroupQuerySchema>;

// Cashier-tab plan (spec.md §13.4, Stage B, 2026-11-05): the booking
// picker — narrower than a general search, by design. "arriving" was
// considered and dropped: a Booking row is only ever created already
// CHECKED_IN, so there's nothing a pre-arrival scope could ever match.
export const searchBookingsQuerySchema = z.object({
  q: z.string().trim().min(1).max(200).optional(),
  scope: z.enum(['in_house', 'recent']).optional(),
});
export type SearchBookingsQuery = z.infer<typeof searchBookingsQuerySchema>;

// Cashier-tab plan (spec.md §13.4, Stage B, 2026-11-05): a mid-stay room
// change. fromUnitId disambiguates which of a booking's (possibly
// several, for a multi-room booking) current unit assignments is being
// moved — see moveBookingUnit in service.ts.
export const moveBookingUnitSchema = z.object({
  fromUnitId: z.string().min(1),
  toUnitId: z.string().min(1),
  // The cashier's Overnight/Day tour choice for a room not charged yet.
  chargeType: z.enum(CHARGE_TYPE_KEYS).optional().default('OVERNIGHT'),
  // Set only after the cashier has seen ROOM_MOVE_SPLIT's numbers.
  confirmSplit: z.boolean().optional().default(false),
  // Set only after ROOM_MOVE_RECEIPTED: move the guest, leave every
  // charge as it is.
  moveWithoutSplit: z.boolean().optional().default(false),
  exclusive: exclusiveChangeSchema.optional(),
});
export type MoveBookingUnitInput = z.infer<typeof moveBookingUnitSchema>;

// Re-plan, spec.md §13 decision 16, 2026-11-05: billing before check-in
// — the cashier picks a READY unit, sets check-in/check-out dates
// (required here, unlike checkInBookingSchema — night count drives
// room pricing), and posts charges; check-in happens later, against
// this already-existing booking. Takes several rooms at once (decision
// 54), same shape as checkInBookingSchema: groups book ahead under one
// booking number, so this is where they actually arrive. See
// createPreArrivalBooking in service.ts for why the units go OCCUPIED
// immediately rather than waiting for arrival.
export const createPreArrivalBookingSchema = z.object({
  guestName: z.string().trim().min(1).max(200),
  externalBookingId: z.string().trim().min(1).max(200),
  checkInDate: z.string().date(),
  checkOutDate: z.string().date(),
  units: z.array(z.object({ unitId: z.string().min(1), pax: z.number().int().positive().optional() }))// Up to 10 rooms, except an exclusive booking: any number, or none yet.
  // The service checks, since only the plan says which this is.
  .max(200),
  notes: z.string().trim().max(2000).optional(),
  guestContact: guestContactSchema.optional(),
  // Spec.md §13 decision 53 (2026-12-21): the stored plan, chosen on
  // this same form (CashierPage.tsx's own picker, defaulted to the
  // suggestion). chargeType defaults to OVERNIGHT, or DAY_TOUR when the
  // form's own check-in and check-out dates are typed equal — a
  // default the cashier sees and can change, never an inference
  // priceRoomCharge itself makes (decision 38 still holds: charge type
  // is never guessed from dates at pricing time).
  ratePlanId: z.string().min(1).optional(),
  chargeType: z.enum(CHARGE_TYPE_KEYS).optional().default('OVERNIGHT'),
  // Exclusive bookings only: everyone, children included. Rooms carry no
  // counts of their own then.
  exclusiveGuests: z.number().int().positive().max(5000).optional(),
  bracket: bandChoiceSchema,
  // Exclusive: other guests are in the resort. Ordinary: someone else has
  // the whole resort (RESORT_SOLD).
  confirm: z.boolean().optional().default(false),
});
export type CreatePreArrivalBookingInput = z.infer<typeof createPreArrivalBookingSchema>;

// Spec.md §13 decision 38: editable afterward by whoever already
// controls billing inputs — the same actor trusted to choose a rate
// plan and confirm a mismatch override is the right one to correct a
// guest count before charging, not a separate admin permission.
// Nullable, not just optional: clearing a previously-set count back to
// "not on file" is a real action (a miscount corrected to unknown
// rather than to a specific wrong number), distinct from omitting the
// field entirely.
export const setBookingUnitPaxSchema = z.object({
  pax: z.number().int().positive().nullable(),
});
export type SetBookingUnitPaxInput = z.infer<typeof setBookingUnitPaxSchema>;

// Resolves a CONFIRMED (pre-arrival) booking one of three ways — the
// guest actually arrives, or doesn't. All three gated booking:checkin
// (BOOKING_TRANSITIONS, packages/shared/src/booking.ts) — manual
// front-desk actions only, no automatic no-show timer.
export const resolveConfirmedBookingSchema = z.object({
  toStatus: z.enum(['CHECKED_IN', 'CANCELLED', 'NO_SHOW']),
  reason: z.string().trim().max(500).optional(),
});
export type ResolveConfirmedBookingInput = z.infer<typeof resolveConfirmedBookingSchema>;

// Add-room-to-booking (spec.md §13 decision 16) — distinct from
// moveBookingUnitSchema above: this never closes an existing
// assignment, it only ever opens a new one.
export const addUnitToBookingSchema = z.object({
  unitId: z.string().min(1),
  pax: z.number().int().positive().optional(),
  chargeType: z.enum(CHARGE_TYPE_KEYS).optional().default('OVERNIGHT'),
  confirmResortSold: z.boolean().optional().default(false),
});
export type AddUnitToBookingInput = z.infer<typeof addUnitToBookingSchema>;

// Rooms for an exclusive booking, usually on arrival. All in one go: one at a
// time, every guest without a room yet would count as extra.
export const assignExclusiveRoomsSchema = exclusiveChangeSchema.extend({ unitIds: z.array(z.string().min(1)).min(1).max(200) });
export type AssignExclusiveRoomsInput = z.infer<typeof assignExclusiveRoomsSchema>;
