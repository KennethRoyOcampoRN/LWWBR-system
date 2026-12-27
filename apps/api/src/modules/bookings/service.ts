import {
  BOOKING_STATUSES_EXCLUDED_FROM_AVAILABILITY,
  isBookableUnitKind,
  type BookingStatusKey,
  type ChargeTypeKey,
  type PermissionKey,
  type PermissionScope,
  type RoleKey,
} from '@lwwbr/shared';
import { getRealtimeAdapter } from '../../adapters/realtime/index.js';
import { ApiError } from '../../lib/apiError.js';
import { formatNight, manilaDateKey, resolveManilaDate, startOfManilaDay } from '../../lib/manilaDate.js';
import { prisma } from '../../lib/prisma.js';
// First real cross-module import in this codebase — see
// applyAutomaticUnitStatusChange's own doc comment in units/service.ts
// for why: Unit/UnitStatusEvent lifecycle is owned there, check-in/
// check-out are the trigger, and this avoids a second copy of the
// version-increment / event-write / broadcast logic.
import { applyAutomaticUnitStatusChange } from '../units/service.js';
// Spec.md §13 decision 18 (2026-11-06): checkout's own warn-but-allow
// balance check reads the same whole-account truth the printed receipt
// does — one computation, not two independently-maintained ones.
import { inRoomTransaction } from '../billing/chargeSync.js';
import { exclusiveRoomStay, planExclusiveChange, type ExclusiveChangeInput, type ExclusiveChangePlan } from '../billing/exclusiveChanges.js';
import { findResortSoldSoon, findRoomConflicts, requireNoSharedNumber, requireResortNotSold } from '../billing/exclusiveConflicts.js';
import { asNotice, emptyFolio, isExclusivePlan, loadExclusiveFolio, planNewExclusive, requireExclusiveFolio, sleepsOf, syncExclusive } from '../billing/exclusiveNights.js';
import { describeRoomMove, planRoomMove, requireNightsPriceable } from '../billing/roomNights.js';
import type { RoomChargeNotice } from '../billing/roomPricing.js';
import { getFolioOutstandingBalance, postFolioCharge } from '../billing/service.js';
import { requirePlanCoversRooms } from '../rateplans/service.js';
import { newBookingContact } from './guestContact.js';
import type {
  AddUnitToBookingInput,
  AssignExclusiveRoomsInput,
  CheckInBookingInput,
  CheckOutBookingInput,
  CreatePreArrivalBookingInput,
  MoveBookingUnitInput,
  ResolveConfirmedBookingInput,
  SearchBookingsQuery,
} from './schema.js';

// Redesign, 2026-08-24 (client decision, live-testing feedback): "this
// app's job is monitoring the resort's current, live state, not
// managing reservations... every guest already has a real booking ID
// before arriving." The old availability engine (getBookingWindowSettings,
// resolveDateTime, windowsConflict, createBooking, searchBookings) is
// gone entirely — there's no reservation to create or search for
// anymore. A Booking row now only ever comes into existence via
// checkInBooking below, already occupying real rooms right now.

// department/roles/permissions, added 2026-08-24: applyAutomaticUnitStatusChange
// needs the caller's full identity (not just id) to auto-create the
// post-checkout HOUSEKEEPING work order via createWorkOrder, which
// itself expects that shape. req.authUser (router.ts) already carries
// every one of these fields — see AuthenticatedUser in auth/service.ts —
// so no router change was needed to satisfy this.
interface BookingActor {
  id: string;
  department: string;
  roles: readonly RoleKey[];
  permissions: Partial<Record<PermissionKey, PermissionScope>>;
}

// Spec.md §13 decision 53 (2026-12-21), item 5: "post the room charge
// automatically on booking creation, once a plan and a room are both
// present, through the existing postFolioCharge ROOM path — no new
// pricing code." Called right after a BookingUnit exists, for each
// room, once per creation call. Never allowed to fail the booking
// itself — a guest and a room existing is the real event; the charge
// is a convenience on top of it, and a gap here is never silent in the
// way that matters: decision 52's own uncharged-room notice on the
// billing summary catches exactly this case, by design, whatever the
// reason (no checkout date yet on a walk-up OVERNIGHT room, the chosen
// plan not covering this room's unit type, a rate-plan mismatch against
// a sibling booking already charged under a different plan). The
// button stays the one path for all of those — this call is the
// exception getting handled automatically, not a replacement for it.
//
// Returns what the cashier needs to know about this room, or null when
// it was charged in full — never swallowed (decision 38).
async function tryAutoPostRoomCharge(
  bookingId: string,
  room: { bookingUnitId: string; unitCode: string },
  ratePlanId: string,
  chargeType: ChargeTypeKey,
  actor: BookingActor,
): Promise<RoomChargeNotice | null> {
  try {
    const { warning } = await postFolioCharge(
      bookingId,
      { source: 'ROOM', sourceId: room.bookingUnitId, ratePlanId, chargeType, confirmRatePlanMismatch: false, confirmResortSold: false },
      { id: actor.id },
    );
    return warning ? { unitCode: room.unitCode, message: warning } : null;
  } catch (error) {
    console.error(`Auto-post of room charge failed for booking ${bookingId}/unit ${room.bookingUnitId} — left uncharged:`, error);
    const reason = error instanceof ApiError ? error.message : 'Charge it from Manage rooms.';
    return { unitCode: room.unitCode, message: `Not charged yet — ${reason}` };
  }
}

// totalAmount/rate are nullable now (Prisma schema, 2026-08-24) — pricing
// is out of scope, so a Check-in-created row never has one. Number(null)
// would silently coerce to 0, which looks like a real zero-cost booking
// rather than "not collected" — preserved as null instead.
function bookingToJson<
  T extends { totalAmount: unknown; units: { rate: unknown; [k: string]: unknown }[]; [k: string]: unknown },
>(booking: T) {
  return {
    ...booking,
    totalAmount: booking.totalAmount === null ? null : Number(booking.totalAmount),
    units: booking.units.map((u) => ({ ...u, rate: u.rate === null ? null : Number(u.rate) })),
  };
}

// Looks up by internal cuid only. Unlike before the redesign, this is no
// longer also a referenceNo lookup — referenceNo isn't unique anymore
// (see checkInBookingSchema's own comment), so a lookup by that string
// can legitimately match more than one row and has its own dedicated
// query (findOccupiedUnitsForReferenceNo below) rather than pretending a
// single Booking is the answer. Every remaining caller of this function
// already holds a real Booking.id from a row it just created or is
// updating, never a raw string typed by a user.
async function findBookingWithUnits(id: string) {
  const booking = await prisma.booking.findFirst({
    where: { id, deletedAt: null },
    include: { units: { include: { unit: { include: { unitType: true } } } } },
  });
  if (!booking) {
    throw new ApiError(404, 'NOT_FOUND', 'Booking not found');
  }
  return booking;
}

export async function getBooking(id: string) {
  const booking = await findBookingWithUnits(id);
  return bookingToJson({
    ...booking,
    units: booking.units.map((bu) => ({
      id: bu.id,
      unitId: bu.unitId,
      rate: bu.rate,
      // Cashier-tab plan, Stage C (2026-11-05): the billing page needs
      // to tell a still-held assignment apart from one this booking has
      // moved away from (releasedAt: null — see BookingUnit's own
      // schema comment) to build its room list and the move/add-unit
      // pickers correctly. occupiedTo added 2026-11-06 (item 2's fix):
      // the frontend uses its presence/absence to decide whether to
      // show the "supply a checkout date" field for a walk-up room that
      // has never been priced yet — once priceRoomCharge backfills it,
      // the field stops appearing for that room automatically.
      releasedAt: bu.releasedAt,
      occupiedTo: bu.occupiedTo,
      // Spec.md §13 decision 38 (2026-11-19, built 2026-11-26): so the
      // Manage Rooms screen can show/edit this room's own guest count
      // without a second round trip. The over-capacity comparison
      // itself happens server-side, in priceRoomCharge, against the
      // actual UnitType.defaultCapacity — never duplicated here.
      pax: bu.pax,
      unit: {
        id: bu.unit.id,
        code: bu.unit.code,
        name: bu.unit.name,
        status: bu.unit.status,
        // 2026-11-06 (item 4's fix): the room-charge description used
        // to hardcode "{code} room charge" — the guest-facing receipt
        // line read "C01 room charge" instead of a real room
        // description. The frontend builds it from the unit type's own
        // name instead, which this wasn't exposing before.
        unitTypeName: bu.unit.unitType.name,
      },
    })),
  });
}

// Redesign, 2026-08-24: powers the checkout checklist — "show a
// checklist of all rooms tied to that same Booking ID... let the user
// check/uncheck any combination." Groups by the raw referenceNo string
// rather than a single Booking.id, since a group's rooms can have been
// checked in across more than one submission under the same external
// ID (client decision) and each submission is its own Booking row.
//
// Scoped to Unit.status === 'OCCUPIED' as the primary signal, not a
// strict `booking.status === 'CHECKED_IN'` requirement — real gap found
// live-testing 2026-08-24: a booking created and checked in through the
// *old*, now-removed "New booking" flow may never have actually
// transitioned to CHECKED_IN before that flow was deleted, leaving it
// stuck at a legacy PENDING/CONFIRMED status with no transition back
// then. (CONFIRMED has real edges again as of decision 16's pre-arrival
// flow, but a genuinely stuck pre-redesign row is still just sitting on
// a status nothing will ever act on specifically for it.) The room
// itself is still genuinely, physically Occupied regardless of what
// that bookkeeping field says, and that's the fact that actually
// matters for "can this be checked out." Only
// CANCELLED/CHECKED_OUT/NO_SHOW are excluded — a booking in any of
// those states has no business being treated as the current occupant
// of anything. releasedAt: null, added in review 2026-11-05 alongside
// the sweep that found the same gap in checkOutUnits/listUpcomingBookingsForUnit/
// listUnits/createFnbOrder: without it, a unit moved away from and later
// re-added to the *same* referenceNo group (moveBookingUnit away, then
// addUnitToBooking back) would list twice — once for each row — not a
// wrong-guest attribution like those other call sites, but still a
// stale row this checklist has no business showing.
export async function findOccupiedUnitsForReferenceNo(referenceNo: string) {
  const bookingUnits = await prisma.bookingUnit.findMany({
    where: {
      deletedAt: null,
      releasedAt: null,
      booking: { deletedAt: null, referenceNo, status: { notIn: [...BOOKING_STATUSES_EXCLUDED_FROM_AVAILABILITY] } },
      unit: { deletedAt: null, status: 'OCCUPIED' },
    },
    include: {
      unit: { select: { id: true, code: true, name: true, status: true } },
      booking: { select: { id: true, guestName: true } },
    },
    orderBy: { unit: { code: 'asc' } },
  });
  return bookingUnits.map((bu) => ({
    unitId: bu.unit.id,
    code: bu.unit.code,
    name: bu.unit.name,
    bookingId: bu.booking.id,
    guestName: bu.booking.guestName,
  }));
}

// The new, and now only, guest-arrival entry point (client decision,
// 2026-08-24): "every guest ... already arrives with a real external
// booking ID — there is no scenario where a reservation needs to be
// created inside this app." What used to be create-then-separately-
// check-in is now one action — this creates the Booking row directly,
// already CHECKED_IN, at the exact moment the front desk confirms the
// guest is standing there. Validates every selected unit *before*
// writing anything (all-or-nothing for a multi-unit check-in), same
// pattern as the original check-in slice.
export async function checkInBooking(input: CheckInBookingInput, actor: BookingActor) {
  const unitIds = input.units.map((u) => u.unitId);
  if (new Set(unitIds).size !== unitIds.length) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'The same unit was selected more than once.');
  }
  await requireNoSharedNumber(input.externalBookingId, false);
  if (input.ratePlanId && isExclusivePlan(await prisma.ratePlan.findFirst({ where: { id: input.ratePlanId } }))) {
    throw new ApiError(422, 'EXCLUSIVE_BOOKING', 'An exclusive booking needs a checkout date and a total guest count. Create it from the Cashier page, then check it in.');
  }

  const units = await prisma.unit.findMany({ where: { id: { in: unitIds }, deletedAt: null } });
  if (units.length !== unitIds.length) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'One or more selected units could not be found.');
  }

  for (const unit of units) {
    // Real bug found live-testing, 2026-08-25: common areas (Beach
    // Front, CR-Female/Male, Function Hall, Pool, Restaurant —
    // COMMON_AREA/FACILITY) were checkable-into alongside real guest
    // accommodations. The picker now filters these out client-side
    // (UnitsPage.tsx), but this is the real block — same "never even
    // try, and reject it anyway if it somehow reaches here" pairing as
    // every other unavailable-unit check in this loop.
    if (!isBookableUnitKind(unit.type)) {
      throw new ApiError(422, 'UNIT_NOT_BOOKABLE', `${unit.code} is not a guest accommodation and cannot be checked in.`, {
        unitId: unit.id,
        unitCode: unit.code,
        unitType: unit.type,
      });
    }
    if (unit.status === 'OUT_OF_ORDER' || unit.status === 'BLOCKED') {
      throw new ApiError(
        409,
        'UNIT_UNAVAILABLE',
        `${unit.code} is ${unit.status === 'OUT_OF_ORDER' ? 'out of order' : 'blocked'} and cannot be checked in.`,
        { unitId: unit.id, unitCode: unit.code, reason: unit.status },
      );
    }
    if (unit.status === 'OCCUPIED') {
      throw new ApiError(409, 'UNIT_UNAVAILABLE', `${unit.code} is already occupied by another booking.`, {
        unitId: unit.id,
        unitCode: unit.code,
        reason: 'OCCUPIED',
      });
    }
    // Spec §7.5: "A unit that simply isn't READY yet at check-in raises
    // a warning the front desk acknowledges rather than a hard block —
    // real check-ins happen while the room is still being finished."
    if (unit.status !== 'READY' && !input.acknowledgeNotReady) {
      throw new ApiError(
        409,
        'UNIT_NOT_READY',
        `${unit.code} is not Ready yet (currently ${unit.status}) — confirm to check in anyway.`,
        { unitId: unit.id, unitCode: unit.code, unitStatus: unit.status },
      );
    }
  }

  // Tonight only: a walk-up has no checkout date (decision 81).
  const today = manilaDateKey(new Date());
  const firstNight = input.checkInDate > today ? input.checkInDate : today;
  await requireResortNotSold({ from: firstNight, to: firstNight }, input.confirmResortSold);

  // type/source are constants, not collected by the new form — see the
  // Prisma schema's own comment on Booking for why they're kept rather
  // than dropped (a later milestone may still want them).
  const booking = await prisma.booking.create({
    data: {
      referenceNo: input.externalBookingId,
      guestName: input.guestName,
      source: 'OTHER',
      type: 'OVERNIGHT',
      status: 'CHECKED_IN',
      arrivalDate: resolveManilaDate(input.checkInDate),
      startAt: new Date(),
      notes: input.notes,
      createdById: actor.id,
      ratePlanId: input.ratePlanId ?? null,
      units: { create: input.units.map((u) => ({ unitId: u.unitId, pax: u.pax ?? null })) },
    },
    include: { units: true },
  });

  for (const unit of units) {
    await applyAutomaticUnitStatusChange(unit.id, 'OCCUPIED', actor);
  }

  // Spec.md §13 decision 53, item 5: a walk-up room only auto-posts
  // when it can actually be priced without a checkout date — true for
  // DAY_TOUR (no night count to resolve), never true for OVERNIGHT
  // here, since this form collects no checkout date at all (see this
  // schema's own header comment). An OVERNIGHT walk-up room stays
  // uncharged until the cashier supplies one from Manage Rooms — the
  // same exception item 5 itself names.
  const roomChargeNotices: RoomChargeNotice[] = [];
  if (input.ratePlanId && input.chargeType === 'DAY_TOUR') {
    for (const bu of booking.units) {
      const unitCode = units.find((u) => u.id === bu.unitId)!.code;
      const notice = await tryAutoPostRoomCharge(booking.id, { bookingUnitId: bu.id, unitCode }, input.ratePlanId, input.chargeType, actor);
      if (notice) roomChargeNotices.push(notice);
    }
  }

  const soldSoon = input.chargeType === 'DAY_TOUR' ? undefined : await findResortSoldSoon();
  if (soldSoon) {
    roomChargeNotices.push({ unitCode: 'Whole resort', message: `booked by ${soldSoon.guestName} (${soldSoon.referenceNo}) from ${formatNight(soldSoon.from)}. This guest should check out by then.` });
  }

  await prisma.checkInRecord.create({
    data: {
      bookingId: booking.id,
      checkedInAt: new Date(),
      checkedInById: actor.id,
      waiverSigned: input.waiverSigned,
      wristbandsIssued: input.wristbandsIssued,
      keyDepositAmount: input.keyDepositAmount,
      vehiclePlate: input.vehiclePlate,
      idPresented: input.idPresented,
      notes: input.notes,
    },
  });

  try {
    await getRealtimeAdapter().emit('property', 'booking.checkin', {
      entityId: booking.id,
      actorId: actor.id,
      at: new Date().toISOString(),
      summary: `${input.externalBookingId} checked in — ${input.guestName} (${units.map((u) => u.code).join(', ')})`,
      referenceNo: input.externalBookingId,
      unitIds,
    });
  } catch (error) {
    console.error('Realtime broadcast for booking.checkin failed:', error);
  }

  return { booking: await getBooking(booking.id), roomChargeNotices };
}

// Validates a single candidate unit for either the pre-arrival flow or
// add-room-to-booking — same guard shape as checkInBooking's own loop
// above (not OUT_OF_ORDER/BLOCKED/OCCUPIED, a bookable kind), minus the
// OUT_OF_ORDER/BLOCKED unit's own UNIT_NOT_READY acknowledgement step,
// which neither new flow collects (both only ever offer a currently-
// READY unit to begin with — see each caller's own comment for why).
async function requireAvailableUnitForNewAssignment(unitId: string) {
  const unit = await prisma.unit.findFirst({ where: { id: unitId, deletedAt: null }, include: { unitType: true } });
  if (!unit) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'The selected unit could not be found.');
  }
  if (!isBookableUnitKind(unit.type)) {
    throw new ApiError(422, 'UNIT_NOT_BOOKABLE', `${unit.code} is not a guest accommodation.`, {
      unitId: unit.id,
      unitCode: unit.code,
      unitType: unit.type,
    });
  }
  if (unit.status !== 'READY') {
    throw new ApiError(409, 'UNIT_UNAVAILABLE', `${unit.code} is not Ready (currently ${unit.status}).`, {
      unitId: unit.id,
      unitCode: unit.code,
      reason: unit.status,
    });
  }
  return unit;
}

// Bug found in review, 2026-11-05 (spec.md §13 decision 16), then fixed
// twice: `occupiedTo` does not mean "closed" by itself — it means two
// different things depending on who wrote it. `createPreArrivalBooking`
// below writes the *planned* checkout date into it at creation time
// (the assignment is still live; occupiedTo just happens to be
// non-null). `moveBookingUnit` writes the *actual* closure timestamp
// when a room changes. A plain `occupiedTo: null` filter only recognizes
// the walk-up shape and silently excludes every pre-arrival row — the
// first bug found, which left `resolveConfirmedBooking`'s release loop
// running over zero rows for every `CONFIRMED` booking. The first fix
// (`occupiedTo` null OR still in the future) still broke on a late
// no-show: a Dec 1-3 booking resolved `NO_SHOW` on Dec 5 has
// `occupiedTo = Dec 3`, neither null nor in the future by then, so that
// predicate excluded it too — same permanently-`OCCUPIED` outcome, just
// a narrower window. No date-based predicate can resolve this: a past
// `occupiedTo` is genuinely ambiguous between "closed" and "stay whose
// planned end has passed." `BookingUnit.releasedAt` (its own schema
// comment has the full reasoning) is the real fix — null is
// unambiguously "still held," regardless of what `occupiedTo` says or
// when "now" happens to fall.
const ACTIVE_BOOKING_UNIT_WHERE = { releasedAt: null } as const;

// Re-plan, spec.md §13 decision 16, 2026-11-05: billing before check-in.
// The cashier picks a READY unit, sets check-in/check-out dates, and
// the booking exists — and can be billed against — before the guest
// ever arrives. Distinct from checkInBooking above, which stays
// exactly as-is for a walk-up guest already standing there.
//
// The unit goes OCCUPIED right now, not at actual arrival — a
// deliberate substitute for the date-overlap engine the 2026-08-24
// redesign deleted (windowsConflict, BookingWindowSettings). Without
// it, nothing would stop two cashiers booking the same currently-READY
// room for two different stays; reusing the existing one-booking-per-
// unit invariant (a unit can't be OCCUPIED by two bookings at once)
// prevents that for free, with no reservation-window logic to rebuild.
// The cost — a room booked for a future date looks identical on the
// housekeeping board to one with a guest in it right now — is
// mitigated in the frontend by showing the covering booking's own
// status (CONFIRMED vs CHECKED_IN), not by a new UnitStatus (a real
// Reserved status was considered and declined — see decision 16).
//
// checkOutDate is required here (unlike checkInBookingSchema) because
// the night count drives room pricing — it writes straight into the
// new BookingUnit's own occupiedFrom/occupiedTo, the Cashier-tab plan's
// (§13.4) own fields, finally getting a real writer.
//
// Everything is validated before anything is written: one unavailable
// room, or one room the plan has no rate for, refuses the whole group.
export async function createPreArrivalBooking(input: CreatePreArrivalBookingInput, actor: BookingActor) {
  const chosenPlan = input.ratePlanId ? await prisma.ratePlan.findFirst({ where: { id: input.ratePlanId, deletedAt: null, isActive: true } }) : null;
  if (isExclusivePlan(chosenPlan)) return createExclusiveBooking(input, chosenPlan!, actor);
  if (input.exclusiveGuests !== undefined) throw new ApiError(422, 'VALIDATION_ERROR', 'A guest count for the whole booking is only for an exclusive rate plan. Count guests per room instead.');
  if (input.units.length === 0) throw new ApiError(422, 'VALIDATION_ERROR', 'Choose at least one room.');
  if (input.units.length > 10) throw new ApiError(422, 'VALIDATION_ERROR', 'A booking can take at most 10 rooms at once.');
  await requireNoSharedNumber(input.externalBookingId, false);
  if (new Set(input.units.map((u) => u.unitId)).size !== input.units.length) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'The same unit was selected more than once.');
  }
  const occupiedFrom = resolveManilaDate(input.checkInDate);
  const occupiedTo = resolveManilaDate(input.checkOutDate);
  const isSameDay = occupiedTo.getTime() === occupiedFrom.getTime();
  if (occupiedTo < occupiedFrom || (isSameDay && input.chargeType !== 'DAY_TOUR')) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'Check-out date must be after check-in date, unless this is a day tour.');
  }

  const units: Awaited<ReturnType<typeof requireAvailableUnitForNewAssignment>>[] = [];
  for (const { unitId } of input.units) {
    units.push(await requireAvailableUnitForNewAssignment(unitId));
  }

  if (input.ratePlanId) {
    const plan = chosenPlan;
    if (!plan) {
      throw new ApiError(422, 'RATE_PLAN_INACTIVE', 'This rate plan is no longer active — pick a different one.');
    }
    if (input.chargeType === 'DAY_TOUR') {
      await requirePlanCoversRooms(
        plan,
        units.map((u) => ({
          bookingUnitId: u.id,
          unitCode: u.code,
          unitTypeId: u.unitTypeId,
          unitTypeName: u.unitType.name,
          chargeType: input.chargeType,
        })),
        'Booking refused',
      );
    } else {
      await requireNightsPriceable(
        units.map((u, i) => ({ unit: u, pax: input.units[i]!.pax ?? null })),
        plan.id,
        input.checkInDate,
        input.checkOutDate,
      );
    }
  }

  await requireResortNotSold({ from: input.checkInDate, to: input.checkOutDate }, input.confirm);

  const booking = await prisma.booking.create({
    data: {
      referenceNo: input.externalBookingId,
      guestName: input.guestName,
      ...newBookingContact(input.guestContact),
      source: 'OTHER',
      type: 'OVERNIGHT',
      status: 'CONFIRMED',
      arrivalDate: occupiedFrom,
      departureDate: occupiedTo,
      startAt: new Date(),
      notes: input.notes,
      createdById: actor.id,
      ratePlanId: input.ratePlanId ?? null,
      units: { create: input.units.map((u) => ({ unitId: u.unitId, occupiedFrom, occupiedTo, pax: u.pax ?? null })) },
    },
    include: { units: true },
  });

  for (const unit of units) {
    await applyAutomaticUnitStatusChange(unit.id, 'OCCUPIED', actor);
  }

  // Coverage is already settled above, so what can still leave a room
  // uncharged here is a day tour under the same external ID charged on a
  // different plan.
  const roomChargeNotices: RoomChargeNotice[] = [];
  if (input.ratePlanId) {
    for (const bu of booking.units) {
      const unitCode = units.find((u) => u.id === bu.unitId)!.code;
      const notice = await tryAutoPostRoomCharge(booking.id, { bookingUnitId: bu.id, unitCode }, input.ratePlanId, input.chargeType, actor);
      if (notice) roomChargeNotices.push(notice);
    }
  }

  try {
    await getRealtimeAdapter().emit('property', 'booking.status.changed', {
      entityId: booking.id,
      actorId: actor.id,
      at: new Date().toISOString(),
      summary: `${input.externalBookingId} billed ahead of arrival — ${input.guestName} (${units.map((u) => u.code).join(', ')})`,
      fromStatus: null,
      toStatus: 'CONFIRMED',
    });
  } catch (error) {
    console.error('Realtime broadcast for booking.status.changed (pre-arrival) failed:', error);
  }

  return { booking: await getBooking(booking.id), roomChargeNotices };
}

// The whole resort for one party (spec.md §13 decision 78). Rooms can be
// left out until the guests arrive; the nightly price doesn't depend on
// them. Priced and checked against other bookings before anything is written.
async function createExclusiveBooking(input: CreatePreArrivalBookingInput, plan: { id: string }, actor: BookingActor) {
  // The client's decision, not a missing feature: exclusive use is sold by
  // the night only.
  if (input.chargeType === 'DAY_TOUR' || input.checkInDate === input.checkOutDate) {
    throw new ApiError(422, 'EXCLUSIVE_DAY_TOUR', 'The resort is not offered exclusively for day tours. An exclusive booking needs at least one night.');
  }
  if (input.checkOutDate < input.checkInDate) throw new ApiError(422, 'VALIDATION_ERROR', 'Check-out date must be after check-in date.');
  if (input.exclusiveGuests === undefined) throw new ApiError(422, 'VALIDATION_ERROR', 'Enter how many guests are coming in total, children included.');
  // One count or the other, never both: they could disagree.
  if (input.units.some((u) => u.pax !== undefined)) throw new ApiError(422, 'VALIDATION_ERROR', 'Guests of an exclusive booking are counted together, not per room.');
  if (new Set(input.units.map((u) => u.unitId)).size !== input.units.length) throw new ApiError(422, 'VALIDATION_ERROR', 'The same unit was selected more than once.');
  await requireNoSharedNumber(input.externalBookingId, true);
  const units: Awaited<ReturnType<typeof requireAvailableUnitForNewAssignment>>[] = [];
  for (const { unitId } of input.units) units.push(await requireAvailableUnitForNewAssignment(unitId));

  const stay = { from: input.checkInDate, to: input.checkOutDate };
  const rooms = units.map((u) => ({ bookingUnitId: u.id, unitCode: u.code, sleeps: sleepsOf(u), ...stay, isReleased: false }));
  const guests = input.exclusiveGuests;
  const { nights, notices } = await planNewExclusive({ fallbackPlanId: plan.id, guests, ...stay, rooms, bracket: input.bracket, confirm: input.confirm });

  const occupiedFrom = resolveManilaDate(input.checkInDate);
  const occupiedTo = resolveManilaDate(input.checkOutDate);
  const booking = await inRoomTransaction(async (tx) => {
    const created = await tx.booking.create({
      data: {
        referenceNo: input.externalBookingId, guestName: input.guestName, ...newBookingContact(input.guestContact),
        source: 'OTHER', type: 'OVERNIGHT', status: 'CONFIRMED', arrivalDate: occupiedFrom, departureDate: occupiedTo, startAt: new Date(),
        notes: input.notes, createdById: actor.id, ratePlanId: plan.id, exclusiveGuests: guests,
        units: { create: units.map((u) => ({ unitId: u.id, occupiedFrom, occupiedTo, pax: null })) },
      },
    });
    const folio = emptyFolio(created.id, { fallbackPlanId: plan.id, guests, start: stay.from, end: stay.to, rooms, status: 'CONFIRMED' });
    await syncExclusive(tx, folio, nights, { id: actor.id });
    return created;
  });
  for (const unit of units) await applyAutomaticUnitStatusChange(unit.id, 'OCCUPIED', actor);

  try {
    await getRealtimeAdapter().emit('property', 'booking.status.changed', {
      entityId: booking.id, actorId: actor.id, at: new Date().toISOString(),
      summary: `${input.externalBookingId} booked the whole resort — ${input.guestName}`, fromStatus: null, toStatus: 'CONFIRMED',
    });
  } catch (error) {
    console.error('Realtime broadcast for booking.status.changed (exclusive) failed:', error);
  }
  return { booking: await getBooking(booking.id), roomChargeNotices: notices.map(asNotice) };
}

// Resolves a CONFIRMED (pre-arrival) booking one of three ways. All
// three are manual front-desk actions (no automatic no-show timer —
// considered, deferred per decision 16) and all gated booking:checkin
// (BOOKING_TRANSITIONS, packages/shared/src/booking.ts).
//
// CHECKED_IN is a status-only flip — the unit is already OCCUPIED from
// the moment the booking was created, so there's no unit-status side
// effect here, unlike checkInBooking's own walk-up path.
//
// CANCELLED/NO_SHOW both release the unit. A room that was booked but
// never actually slept in isn't dirty — it goes straight back to
// READY, not VACANT_DIRTY (no HOUSEKEEPING ticket either, the same
// toStatus === 'VACANT_DIRTY' guard in applyAutomaticUnitStatusChange
// already excludes READY from that for free). Without this release, a
// cancelled or no-show booking would leave its unit permanently
// OCCUPIED and unbookable — the main failure mode this design
// introduces, and the reason this function exists rather than treating
// the status flip as the whole job. The released BookingUnit row is
// also closed on both fields now (corrected 2026-11-06, spec.md §13
// decision 16 — same sweep that fixed checkOutUnits/moveBookingUnit for
// the identical gap): releasedAt marks it unambiguously inactive (see
// BookingUnit.releasedAt's own schema comment); occupiedTo moves to the
// resolution moment rather than staying at the originally planned end
// — a cancelled/no-show stay was never actually occupied past this
// point, and leaving occupiedTo at the old plan risked a real (if
// unlikely) ROOM charge posted afterward pricing nights that never
// happened.
export async function resolveConfirmedBooking(
  bookingId: string,
  input: ResolveConfirmedBookingInput,
  actor: BookingActor,
) {
  const now = new Date();
  const booking = await prisma.booking.findFirst({
    where: { id: bookingId, deletedAt: null },
    include: { units: { where: { deletedAt: null, ...ACTIVE_BOOKING_UNIT_WHERE }, include: { unit: true } } },
  });
  if (!booking) {
    throw new ApiError(404, 'NOT_FOUND', 'Booking not found');
  }
  if (booking.status !== 'CONFIRMED') {
    throw new ApiError(422, 'INVALID_TRANSITION', 'Only a CONFIRMED (pre-arrival) booking can be resolved this way.');
  }

  if (input.toStatus === 'CHECKED_IN' && booking.units.length === 0) {
    throw new ApiError(422, 'ROOMS_REQUIRED', 'No room is assigned to this booking yet. Assign its rooms in Billing, then check it in.');
  }

  await prisma.booking.update({ where: { id: bookingId }, data: { status: input.toStatus } });

  if (input.toStatus === 'CANCELLED' || input.toStatus === 'NO_SHOW') {
    for (const bu of booking.units) {
      await prisma.bookingUnit.update({ where: { id: bu.id }, data: { releasedAt: now, occupiedTo: now } });
      await applyAutomaticUnitStatusChange(bu.unit.id, 'READY', actor);
    }
  }

  try {
    await getRealtimeAdapter().emit('property', 'booking.status.changed', {
      entityId: bookingId,
      actorId: actor.id,
      at: new Date().toISOString(),
      summary: `${booking.referenceNo} ${input.toStatus === 'CHECKED_IN' ? 'checked in' : input.toStatus === 'CANCELLED' ? 'cancelled' : 'marked no-show'} — ${booking.guestName}`,
      fromStatus: 'CONFIRMED',
      toStatus: input.toStatus,
    });
  } catch (error) {
    console.error('Realtime broadcast for booking.status.changed (resolve pre-arrival) failed:', error);
  }

  return getBooking(bookingId);
}

// "Build checkout as a simple, permanent status flip: OCCUPIED ->
// VACANT_DIRTY, unconditional — not gated on any payment-settlement
// check, now or later." No balance/folio check anywhere in this
// function, deliberately — payment lives entirely outside this system
// per the client's own architectural correction, 2026-08-23.
//
// Checklist checkout, redesign 2026-08-24: `unitIds` is the exact set of
// units the front desk confirmed from the checklist — always sent
// explicitly, never inferred, since those units can now legitimately
// belong to more than one Booking row sharing the same external ID (a
// group checked in across more than one submission). Every requested
// unit is validated (currently Occupied, under a CHECKED_IN booking)
// before anything is written — all-or-nothing, same principle as
// check-in's own validate-before-writing pass. Units are grouped by
// their *own* Booking row afterward: a Booking only finalizes to
// CHECKED_OUT — and only then gets its CheckOutRecord — once every one
// of its own units has actually cleared, exactly as before; a partial
// checkout leaves that particular Booking row at CHECKED_IN.
export async function checkOutUnits(unitIds: string[], input: CheckOutBookingInput, actor: BookingActor) {
  // releasedAt: null, added in review 2026-11-05 (spec.md §13 decision
  // 16) alongside the same gap found in listUnits/createFnbOrder/
  // listUpcomingBookingsForUnit: without it, a unitId that was moved
  // away from one booking into another (moveBookingUnit) still matches
  // its old, released row here too — pulling a booking that no longer
  // actually holds this unit into the checkout call's own validation and
  // grouping, which could try to finalize the wrong Booking row. Same
  // filter on the nested `units` include: the per-booking "is every
  // unit of this booking clear" check below must only look at units the
  // booking *currently* holds, not one it moved away from (which could
  // easily still read OCCUPIED, just under someone else's booking now).
  const requested = await prisma.bookingUnit.findMany({
    where: { unitId: { in: unitIds }, deletedAt: null, releasedAt: null, booking: { deletedAt: null } },
    include: {
      unit: true,
      booking: { include: { units: { where: { releasedAt: null }, include: { unit: true } } } },
    },
  });

  const foundUnitIds = new Set(requested.map((bu) => bu.unitId));
  const missing = unitIds.filter((id) => !foundUnitIds.has(id));
  if (missing.length > 0) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'One or more selected units are not part of any active booking.');
  }

  // Re-tightened 2026-11-05 (spec.md §13 decision 16): this briefly
  // required only "not CANCELLED/CHECKED_OUT" (2026-08-24) because a
  // legacy PENDING/CONFIRMED booking from before that redesign had no
  // way to move forward at all, and this was its only escape hatch.
  // That's no longer true — CONFIRMED now has real forward edges
  // (CHECKED_IN/CANCELLED/NO_SHOW, BOOKING_TRANSITIONS) — so a
  // CONFIRMED (pre-arrival, not-yet-arrived) booking must be routed
  // through one of *those*, not accidentally "checked out" through
  // this endpoint instead. Back to requiring CHECKED_IN specifically.
  for (const bu of requested) {
    if (bu.unit.status !== 'OCCUPIED') {
      throw new ApiError(422, 'INVALID_TRANSITION', `${bu.unit.code} is not currently Occupied.`);
    }
    if (bu.booking.status !== 'CHECKED_IN') {
      throw new ApiError(422, 'INVALID_TRANSITION', `${bu.unit.code}'s booking has not checked in.`);
    }
  }

  // Group the requested units by their own Booking row — a single
  // checkout call can span more than one row (a group checked in across
  // waves under the same external ID), and each row finalizes
  // independently based on whether *its own* units are all clear. Built
  // here, before any mutation, so both the balance check below and the
  // actual finalization loop further down read the identical "would
  // this booking actually finalize" answer from the same pre-mutation
  // unit-status snapshot.
  const requestedUnitIdsByBooking = new Map<string, Set<string>>();
  const bookingById = new Map<string, (typeof requested)[number]['booking']>();
  for (const bu of requested) {
    bookingById.set(bu.booking.id, bu.booking);
    const set = requestedUnitIdsByBooking.get(bu.booking.id) ?? new Set<string>();
    set.add(bu.unit.id);
    requestedUnitIdsByBooking.set(bu.booking.id, set);
  }

  // Spec.md §13 decision 18 (2026-11-06): warn but allow, not an
  // unconditional status flip — reversing the "stays unconditional"
  // framing reaffirmed as recently as 2026-08-23 and decision 13.
  // Checked before any mutation (unit-status changes, BookingUnit.
  // releasedAt below) so a 409 here never leaves a half-finished
  // checkout behind — same confirm-and-proceed shape issueReceipt
  // already uses for DUPLICATE_BILLING_NUMBER: the server computes and
  // returns the balance, the caller resubmits with
  // confirmOutstandingBalance: true only after the cashier's own
  // confirm dialog.
  if (!input.confirmOutstandingBalance) {
    let totalOutstanding = 0;
    for (const [bookingId, requestedIds] of requestedUnitIdsByBooking) {
      const booking = bookingById.get(bookingId)!;
      const stillOccupied = booking.units.some((bu) => !requestedIds.has(bu.unit.id) && bu.unit.status === 'OCCUPIED');
      if (stillOccupied) continue;
      totalOutstanding += await getFolioOutstandingBalance(booking);
    }
    if (totalOutstanding > 0) {
      throw new ApiError(
        409,
        'OUTSTANDING_BALANCE',
        `This booking still has an outstanding balance of ₱${totalOutstanding.toFixed(2)}. Confirm to check out anyway.`,
      );
    }
  }

  // Rooms leaving an exclusive booking that stays on lower its capacity, so
  // the extra-guest step may move. Asked before anything is written. The
  // last rooms out end the stay, which has no nights left to change.
  const checkOutMoment = new Date();
  const today = manilaDateKey(checkOutMoment);
  const exclusivePlans: { plan: ExclusiveChangePlan; bookingUnitIds: string[] }[] = [];
  for (const [bookingId, requestedIds] of requestedUnitIdsByBooking) {
    const booking = bookingById.get(bookingId)!;
    if (!booking.units.some((bu) => !requestedIds.has(bu.unit.id) && bu.unit.status === 'OCCUPIED')) continue;
    const folio = booking.ratePlanId ? await loadExclusiveFolio(bookingId) : null;
    if (!folio) continue;
    const bookingUnitIds = requested.filter((bu) => bu.booking.id === bookingId).map((bu) => bu.id);
    const rooms = folio.rooms.map((r) => (bookingUnitIds.includes(r.bookingUnitId) ? { ...r, to: today, isReleased: true } : r));
    exclusivePlans.push({ plan: await planExclusiveChange(folio, rooms, input.exclusive ?? NO_EXCLUSIVE_ANSWER), bookingUnitIds });
  }
  for (const { plan, bookingUnitIds } of exclusivePlans) {
    await inRoomTransaction(async (tx) => {
      await tx.bookingUnit.updateMany({ where: { id: { in: bookingUnitIds } }, data: { releasedAt: checkOutMoment, occupiedTo: checkOutMoment } });
      await plan.apply(tx, { id: actor.id });
    });
  }

  for (const bu of requested) {
    await applyAutomaticUnitStatusChange(bu.unit.id, 'VACANT_DIRTY', actor);
  }

  // Bug caught in review, 2026-11-06 (spec.md §13 decision 16): this
  // used to close out nothing on the BookingUnit row itself — only
  // Unit.status changed. Two consequences, both real: (1) with
  // occupiedTo left at the originally planned departure, a guest with
  // several rooms who releases one two nights early would still have
  // that room price to the full planned stay if a ROOM charge were
  // posted against it afterward — the released room keeps billing for
  // nights it was no longer held. (2) with releasedAt left null, this
  // row kept reading as "still held" (releasedAt: null) forever —
  // createFnbOrder's own active-assignment lookup, and every other
  // query filtering on it, would have kept treating this guest as the
  // unit's current occupant even after a new booking later moved in.
  // Both now close here: releasedAt marks the row inactive
  // unambiguously (see BookingUnit.releasedAt's own schema comment);
  // occupiedTo is set to the actual checkout moment — not merely left
  // alone — specifically so a later per-night price lookup reflects
  // nights genuinely stayed, not the original plan.
  for (const bu of requested) {
    await prisma.bookingUnit.update({ where: { id: bu.id }, data: { releasedAt: checkOutMoment, occupiedTo: checkOutMoment } });
  }

  const finalizedBookingIds: string[] = [];
  for (const [bookingId, requestedIds] of requestedUnitIdsByBooking) {
    const booking = bookingById.get(bookingId)!;
    const stillOccupied = booking.units.some(
      (bu) => !requestedIds.has(bu.unit.id) && bu.unit.status === 'OCCUPIED',
    );
    if (stillOccupied) {
      continue;
    }

    await prisma.checkOutRecord.create({
      data: {
        bookingId,
        checkedOutAt: new Date(),
        checkedOutById: actor.id,
        damagesNoted: input.damagesNoted,
        depositRefunded: input.depositRefunded,
      },
    });
    // endAt is the *actual* departure moment now, not a planned one —
    // it was null since Check-in never collects a departure date (see
    // the Prisma schema's own comment on Booking).
    await prisma.booking.update({ where: { id: bookingId }, data: { status: 'CHECKED_OUT', endAt: new Date() } });
    finalizedBookingIds.push(bookingId);

    try {
      await getRealtimeAdapter().emit('property', 'booking.status.changed', {
        entityId: bookingId,
        actorId: actor.id,
        at: new Date().toISOString(),
        summary: `${booking.referenceNo} checked out — ${booking.guestName}`,
        fromStatus: 'CHECKED_IN',
        toStatus: 'CHECKED_OUT',
      });
    } catch (error) {
      console.error('Realtime broadcast for booking.status.changed (check-out) failed:', error);
    }
  }

  return { checkedOutUnitIds: unitIds, finalizedBookingIds, roomChargeNotices: exclusivePlans.flatMap((p) => p.plan.notices.map(asNotice)) };
}

// Real gap found live-testing, 2026-08-23: bookings existed in complete
// isolation from the Units view — a room could have a guest arriving in
// an hour and the unit drawer showed nothing about it, only its live
// status (correctly still governed by check-in/check-out, not bookings)
// and its status-change Timeline (correctly scoped to status transitions
// only, not reservations). This is a third, separate concept the drawer
// needs: "does this unit have a reservation," shown alongside but never
// blended into either of those two.
//
// Deliberately reuses BOOKING_STATUSES_EXCLUDED_FROM_AVAILABILITY rather
// than inventing a second definition of "not relevant anymore." The
// `endAt` filter: `endAt` is nullable (open-ended until actual checkout
// — see the Prisma schema's own comment), so a currently-occupied stay
// with no known end must still show up here — `endAt: null` is included
// alongside `endAt >= now` rather than excluded by a plain `gte` filter,
// which would silently drop every current guest with no set departure.
//
// `unit: { status: 'OCCUPIED' }` added to the same OR, 2026-08-24 — real
// gap found live-testing, twice over. First attempt added `status:
// 'CHECKED_IN'` to this OR, reasoning that a checked-in booking is
// always current regardless of endAt — true, but it assumed every
// legitimately-occupied room's booking actually *reached* CHECKED_IN.
// It doesn't: a booking created through the old, now-removed "New
// booking" flow may never have completed its own transition before that
// flow was deleted, leaving it stuck at a legacy PENDING/CONFIRMED
// status with no transition back then (CONFIRMED has real edges again
// as of decision 16, but that doesn't reach a row stuck there from
// before this function's own fix). That first fix still
// filtered such a booking out by endAt once its old departure date
// passed, exactly reproducing the original bug for a booking with a
// stuck status. The room being Occupied is the actual ground truth for
// "is this still current" — not the booking's own bookkeeping status,
// which historical data can leave in an unreachable state this session's
// several redesigns never anticipated. The endAt-based branches still
// matter for a legacy PENDING/CONFIRMED booking whose unit *isn't*
// Occupied (e.g. already manually corrected back to a clean state) — a
// long-past planned arrival that never happened shouldn't linger there.
export async function listUpcomingBookingsForUnit(unitId: string) {
  // releasedAt: null, added in review 2026-11-05 (spec.md §13 decision
  // 16) alongside the same gap found in listUnits/createFnbOrder/
  // checkOutUnits: without it, a BookingUnit row this unit was moved
  // away from (moveBookingUnit) can still match — its booking isn't
  // excluded, and the unit's own current status is OCCUPIED (just under
  // whoever has it now) — showing the drawer a stale booking instead of
  // (or alongside) the real current occupant.
  const bookingUnits = await prisma.bookingUnit.findMany({
    where: {
      unitId,
      deletedAt: null,
      releasedAt: null,
      booking: {
        deletedAt: null,
        status: { notIn: [...BOOKING_STATUSES_EXCLUDED_FROM_AVAILABILITY] },
      },
      OR: [{ unit: { status: 'OCCUPIED' } }, { booking: { endAt: null } }, { booking: { endAt: { gte: new Date() } } }],
    },
    include: {
      booking: {
        select: { id: true, referenceNo: true, guestName: true, type: true, status: true, startAt: true, endAt: true },
      },
    },
    orderBy: { booking: { startAt: 'asc' } },
    take: 5,
  });
  return bookingUnits.map((bu) => bu.booking);
}

// Cashier-tab plan (spec.md §13.4, Stage B, 2026-11-05): the booking
// picker. There was no bookings-search endpoint at all before this (see
// this file's own top-of-file comment on why it was removed in the
// 2026-08-24 redesign) — this one exists for a narrower, real reason:
// the Cashier tab needs to find a booking to bill, not browse every
// booking ever.
//
// Corrected 2026-11-05 (spec.md §13 decision 16): "arriving" was
// originally dropped because a Booking row was only ever created
// already CHECKED_IN — true before decision 16, false after. A
// CONFIRMED (pre-arrival) booking is exactly as billable as a
// checked-in one, which is the whole point of billing-before-check-in,
// so in_house/default now mean "status IN (CHECKED_IN, CONFIRMED)" —
// one list, not a separate scope, per the client's own reasoning: a
// cashier's question is "find this guest's bill," not "is this guest
// pre-arrival or in-house" — forcing that choice first is backwards,
// and a separate scope would hide the thing this tab exists for from
// its own default view. The two stay visually distinguishable by each
// row's own `status` in the response (same approach as the unit card),
// not by which list they're in.
const RECENT_DEPARTURE_WINDOW_DAYS = 7;
const IN_HOUSE_STATUSES = ['CHECKED_IN', 'CONFIRMED'] as const;

export async function searchBookings(query: SearchBookingsQuery) {
  const scopeFilter: Record<string, unknown> =
    query.scope === 'recent'
      ? { status: 'CHECKED_OUT', endAt: { gte: new Date(Date.now() - RECENT_DEPARTURE_WINDOW_DAYS * 24 * 60 * 60 * 1000) } }
      : query.scope === 'in_house'
        ? { status: { in: [...IN_HOUSE_STATUSES] } }
        // No scope and no text query: default to the picker's natural
        // initial view (in-house + pre-arrival) rather than "every
        // booking ever."
        : query.q
          ? { status: { not: 'CANCELLED' } }
          : { status: { in: [...IN_HOUSE_STATUSES] } };

  const textFilter = query.q
    ? {
        OR: [
          { guestName: { contains: query.q, mode: 'insensitive' as const } },
          { referenceNo: { contains: query.q, mode: 'insensitive' as const } },
          // Matches an already-issued billing number back to whichever
          // Booking row(s) it actually covered — ReceiptBooking, not
          // Receipt.bookingId directly, same reasoning as
          // listReceiptsForBooking in billing/service.ts.
          { receiptCoverage: { some: { receipt: { billingNumberFull: { contains: query.q, mode: 'insensitive' as const } } } } },
        ],
      }
    : {};

  const bookings = await prisma.booking.findMany({
    where: { deletedAt: null, ...scopeFilter, ...textFilter },
    select: {
      id: true,
      referenceNo: true,
      guestName: true,
      status: true,
      arrivalDate: true,
      departureDate: true,
      endAt: true,
      units: { where: { deletedAt: null }, select: { unit: { select: { code: true, name: true } } } },
    },
    orderBy: { startAt: 'desc' },
    take: 50,
  });
  return bookings.map((b) => ({
    id: b.id,
    referenceNo: b.referenceNo,
    guestName: b.guestName,
    status: b.status,
    arrivalDate: b.arrivalDate,
    departureDate: b.departureDate,
    endAt: b.endAt,
    units: b.units.map((bu) => bu.unit),
  }));
}

// Cashier-tab plan (spec.md §13.4, Stage B, 2026-11-05): a mid-stay room
// change under one booking. Closes the old BookingUnit row and opens a
// new one for the new unit (occupiedFrom = now), same bookingId — this
// is two writes, not an update, per the schema's own comment on
// BookingUnit. Closing now sets both releasedAt and occupiedTo to the
// move's own moment (corrected 2026-11-06, spec.md §13 decision 16 —
// same sweep that fixed checkOutUnits for the identical gap): releasedAt
// marks the row unambiguously inactive (BookingUnit.releasedAt's own
// schema comment); occupiedTo moving to "now" — not staying at whatever
// it meant before the move — is what makes the moved-away room price
// correctly for the nights it actually held, not the stay's original
// full plan. A previous version of this comment argued occupiedTo
// should stay untouched for per-night rate resolution's sake; that
// reasoning was wrong — the room genuinely stopped being held at this
// moment, and a price lookup needs that truth, not the pre-move plan.
// Reuses booking:checkin rather than minting a new permission key: same
// front-office actor profile as check-in itself. Two concurrent
// BookingUnit rows with overlapping ranges for one booking is simply a
// multi-room booking, not something this function needs to detect or
// prevent — it only ever closes the one row it was told to move.
export async function moveBookingUnit(bookingId: string, input: MoveBookingUnitInput, actor: BookingActor) {
  const booking = await prisma.booking.findFirst({ where: { id: bookingId, deletedAt: null } });
  if (!booking) {
    throw new ApiError(404, 'NOT_FOUND', 'Booking not found');
  }
  if (BOOKING_STATUSES_EXCLUDED_FROM_AVAILABILITY.includes(booking.status as BookingStatusKey)) {
    throw new ApiError(422, 'INVALID_TRANSITION', 'This booking is already closed out and cannot be moved.');
  }

  const now = new Date();
  const activeAssignment = await prisma.bookingUnit.findFirst({
    where: { bookingId, unitId: input.fromUnitId, deletedAt: null, ...ACTIVE_BOOKING_UNIT_WHERE },
    include: { unit: true },
  });
  if (!activeAssignment) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'This booking has no current, open assignment for that unit.');
  }

  const toUnit = await prisma.unit.findFirst({ where: { id: input.toUnitId, deletedAt: null }, include: { unitType: true } });
  if (!toUnit) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'The destination unit could not be found.');
  }
  if (!isBookableUnitKind(toUnit.type)) {
    throw new ApiError(422, 'UNIT_NOT_BOOKABLE', `${toUnit.code} is not a guest accommodation and cannot be moved into.`);
  }
  if (toUnit.status === 'OUT_OF_ORDER' || toUnit.status === 'BLOCKED' || toUnit.status === 'OCCUPIED') {
    throw new ApiError(409, 'UNIT_UNAVAILABLE', `${toUnit.code} is not available to move into (currently ${toUnit.status}).`, {
      unitId: toUnit.id,
      unitCode: toUnit.code,
      reason: toUnit.status,
    });
  }

  const folio = booking.ratePlanId ? await loadExclusiveFolio(bookingId) : null;
  if (folio) {
    // No split: the resort's price doesn't depend on the room. Only a room
    // that sleeps a different number can change anything.
    const today = manilaDateKey(now);
    const from = folio.start > today ? folio.start : today;
    const rooms = [
      ...folio.rooms.map((r) => (r.bookingUnitId === activeAssignment.id ? { ...r, to: from, isReleased: true } : r)),
      { bookingUnitId: '', unitCode: toUnit.code, sleeps: sleepsOf(toUnit), from, to: folio.end, isReleased: false },
    ];
    const plan = await planExclusiveChange(folio, rooms, input.exclusive ?? NO_EXCLUSIVE_ANSWER);
    await inRoomTransaction(async (tx) => {
      await tx.bookingUnit.update({ where: { id: activeAssignment.id }, data: { releasedAt: now, occupiedTo: from > today ? resolveManilaDate(from) : now } });
      await tx.bookingUnit.create({
        data: { bookingId, unitId: toUnit.id, occupiedFrom: from > today ? resolveManilaDate(from) : now, occupiedTo: resolveManilaDate(folio.end), pax: null },
      });
      await plan.apply(tx, { id: actor.id });
    });
    return finishRoomMove(booking, activeAssignment.unit, toUnit, plan.notices.map(asNotice), now, actor);
  }

  const move = await planRoomMove({
    bookingId,
    bookingUnitId: activeAssignment.id,
    toUnit,
    now,
    isUnchargedDayTour: input.chargeType === 'DAY_TOUR',
    withoutSplit: input.moveWithoutSplit,
  });
  if (move.proposal && !input.confirmSplit) {
    throw new ApiError(409, 'ROOM_MOVE_SPLIT', `${describeRoomMove(move.proposal)} Confirm to move this guest.`, move.proposal);
  }

  // The move and its charges succeed or fail together: a moved guest with
  // an uncorrected charge is the double billing this exists to stop.
  await inRoomTransaction(async (tx) => {
    await tx.bookingUnit.update({ where: { id: activeAssignment.id }, data: { releasedAt: now, occupiedTo: now } });
    const created = await tx.bookingUnit.create({
      data: { bookingId, unitId: toUnit.id, occupiedFrom: move.occupiedFrom, occupiedTo: move.occupiedTo, pax: activeAssignment.pax },
    });
    await move.applyCharges(tx, created.id, { id: actor.id });
  });

  return finishRoomMove(booking, activeAssignment.unit, toUnit, move.notices, now, actor);
}

async function finishRoomMove(
  booking: { id: string; referenceNo: string; status: string },
  fromUnit: { id: string; code: string },
  toUnit: { id: string; code: string },
  roomChargeNotices: RoomChargeNotice[],
  now: Date,
  actor: BookingActor,
) {
  await applyAutomaticUnitStatusChange(fromUnit.id, 'VACANT_DIRTY', actor);
  await applyAutomaticUnitStatusChange(toUnit.id, 'OCCUPIED', actor);

  try {
    await getRealtimeAdapter().emit('property', 'booking.status.changed', {
      entityId: booking.id,
      actorId: actor.id,
      at: now.toISOString(),
      summary: `${booking.referenceNo} moved from ${fromUnit.code} to ${toUnit.code}`,
      fromStatus: booking.status,
      toStatus: booking.status,
    });
  } catch (error) {
    console.error('Realtime broadcast for booking.status.changed (room move) failed:', error);
  }

  return { bookingId: booking.id, fromUnitId: fromUnit.id, toUnitId: toUnit.id, roomChargeNotices };
}

// The stay an added room is held (and billed) for. It leaves with the
// booking, but only starts at the booking's arrival if the guest hasn't
// arrived: a room added on day 2 of a stay wasn't held on day 1.
function resolveAddedRoomStay(
  booking: { status: string; arrivalDate: Date; departureDate: Date | null },
  chargeType: ChargeTypeKey,
  now: Date,
): { occupiedFrom: Date; occupiedTo: Date | null } {
  if (booking.departureDate) {
    const today = startOfManilaDay(now);
    const occupiedFrom = booking.status === 'CHECKED_IN' && today > booking.arrivalDate ? today : booking.arrivalDate;
    if (occupiedFrom < booking.departureDate || (chargeType === 'DAY_TOUR' && occupiedFrom <= booking.departureDate)) {
      return { occupiedFrom, occupiedTo: booking.departureDate };
    }
  }
  return { occupiedFrom: now, occupiedTo: null };
}

// Add-room-to-booking (spec.md §13 decision 16, 2026-11-05) — distinct
// from moveBookingUnit above: this never closes an existing assignment,
// it only ever opens a new one. Same unit-availability guard as
// createPreArrivalBooking (a currently-READY unit only), and the new
// unit goes OCCUPIED the same way. For a room that joins the group after
// the booking was made; rooms known up front go in at creation.
export async function addUnitToBooking(bookingId: string, input: AddUnitToBookingInput, actor: BookingActor) {
  const booking = await prisma.booking.findFirst({ where: { id: bookingId, deletedAt: null } });
  if (!booking) {
    throw new ApiError(404, 'NOT_FOUND', 'Booking not found');
  }
  if (BOOKING_STATUSES_EXCLUDED_FROM_AVAILABILITY.includes(booking.status as BookingStatusKey)) {
    throw new ApiError(422, 'INVALID_TRANSITION', 'This booking is already closed out — a room cannot be added to it.');
  }

  if (booking.ratePlanId && (await loadExclusiveFolio(bookingId))) {
    throw new ApiError(422, 'EXCLUSIVE_BOOKING', 'This is an exclusive booking. Use "Assign rooms", which also works out the extra guests.');
  }

  const unit = await requireAvailableUnitForNewAssignment(input.unitId);
  const now = new Date();
  const { occupiedFrom, occupiedTo } = resolveAddedRoomStay(booking, input.chargeType, now);
  await requireResortNotSold({ bookingId, from: manilaDateKey(occupiedFrom), to: manilaDateKey(occupiedTo ?? occupiedFrom) }, input.confirmResortSold);
  const bookingUnit = await prisma.bookingUnit.create({
    data: { bookingId, unitId: unit.id, occupiedFrom, occupiedTo, pax: input.pax ?? null },
  });
  await applyAutomaticUnitStatusChange(unit.id, 'OCCUPIED', actor);

  // Unlike creation, a plan with no rate for this room doesn't refuse
  // the room: the guest needs it either way, and the notice says why it
  // is still uncharged.
  const roomChargeNotices: RoomChargeNotice[] = [];
  if (booking.ratePlanId && (input.chargeType === 'DAY_TOUR' || occupiedTo)) {
    const notice = await tryAutoPostRoomCharge(bookingId, { bookingUnitId: bookingUnit.id, unitCode: unit.code }, booking.ratePlanId, input.chargeType, actor);
    if (notice) roomChargeNotices.push(notice);
  }

  try {
    await getRealtimeAdapter().emit('property', 'booking.status.changed', {
      entityId: bookingId,
      actorId: actor.id,
      at: now.toISOString(),
      summary: `${booking.referenceNo} added ${unit.code}`,
      fromStatus: booking.status,
      toStatus: booking.status,
    });
  } catch (error) {
    console.error('Realtime broadcast for booking.status.changed (add room) failed:', error);
  }

  return { booking: await getBooking(bookingId), roomChargeNotices };
}

const NO_EXCLUSIVE_ANSWER: ExclusiveChangeInput = { bracket: { kind: 'AUTO' }, confirm: false };

// Rooms for an exclusive booking (spec.md §13 decision 79). Nothing is
// charged for a room; capacity goes up, so the extra-guest step may move.
// Checks the rest of the resort again: other guests may have been given
// rooms since the booking was made.
export async function assignExclusiveRooms(bookingId: string, input: AssignExclusiveRoomsInput, actor: BookingActor) {
  const folio = await requireExclusiveFolio(bookingId);
  if (BOOKING_STATUSES_EXCLUDED_FROM_AVAILABILITY.includes(folio.status as BookingStatusKey)) {
    throw new ApiError(422, 'INVALID_TRANSITION', 'This booking is already closed out — a room cannot be added to it.');
  }
  if (new Set(input.unitIds).size !== input.unitIds.length) throw new ApiError(422, 'VALIDATION_ERROR', 'The same unit was selected more than once.');
  const units: Awaited<ReturnType<typeof requireAvailableUnitForNewAssignment>>[] = [];
  for (const id of input.unitIds) units.push(await requireAvailableUnitForNewAssignment(id));

  const stay = exclusiveRoomStay(folio);
  const conflicts = await findRoomConflicts({ bookingId, from: folio.start, to: folio.end });
  const added = units.map((u) => ({ bookingUnitId: '', unitCode: u.code, sleeps: sleepsOf(u), ...stay, isReleased: false }));
  const plan = await planExclusiveChange(folio, [...folio.rooms, ...added], input, conflicts);
  const dates = { occupiedFrom: resolveManilaDate(stay.from), occupiedTo: resolveManilaDate(stay.to) };
  await inRoomTransaction(async (tx) => {
    for (const u of units) await tx.bookingUnit.create({ data: { bookingId, unitId: u.id, ...dates, pax: null } });
    await plan.apply(tx, { id: actor.id });
  });
  for (const u of units) await applyAutomaticUnitStatusChange(u.id, 'OCCUPIED', actor);

  const booking = await getBooking(bookingId);
  try {
    await getRealtimeAdapter().emit('property', 'booking.status.changed', {
      entityId: bookingId, actorId: actor.id, at: new Date().toISOString(), summary: `${booking.referenceNo} assigned ${units.map((u) => u.code).join(', ')}`,
      fromStatus: folio.status, toStatus: folio.status,
    });
  } catch (error) {
    console.error('Realtime broadcast for booking.status.changed (assign rooms) failed:', error);
  }
  return { booking, roomChargeNotices: plan.notices.map(asNotice) };
}

// Spec.md §13 decision 38 (2026-11-19, built 2026-11-26): corrects a
// room's own guest count after the fact — gated folio:charge (not a
// booking:* permission) at the router, since the actor trusted to
// choose a rate plan and confirm a rate-plan-mismatch override is the
// right one to correct a count before charging, not a separate admin
// permission. Scoped to a specific BookingUnit row, not the booking as
// a whole — the same per-assignment granularity occupiedFrom/occupiedTo
// already use, for the identical reason: a multi-room booking has no
// single "the" guest count.
export async function setBookingUnitPax(bookingId: string, bookingUnitId: string, pax: number | null) {
  const bookingUnit = await prisma.bookingUnit.findFirst({
    where: { id: bookingUnitId, bookingId, deletedAt: null },
    include: { booking: { include: { ratePlan: { select: { kind: true } } } } },
  });
  if (isExclusivePlan(bookingUnit?.booking?.ratePlan)) {
    throw new ApiError(422, 'EXCLUSIVE_BOOKING', 'Guests of an exclusive booking are counted together, not per room.');
  }
  if (!bookingUnit) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'bookingUnitId must be an existing room assignment on this booking.');
  }
  return prisma.bookingUnit.update({ where: { id: bookingUnitId }, data: { pax } });
}
