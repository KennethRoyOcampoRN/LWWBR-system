import { TZDate } from '@date-fns/tz';
import { Prisma } from '@prisma/client';
import {
  BOOKING_STATUSES_EXCLUDED_FROM_AVAILABILITY,
  PAYMENT_METHOD_LABELS,
  type ChargeTypeKey,
  type PaymentMethodKey,
  type ReceiptDeductionTypeKey,
} from '@lwwbr/shared';
import { getStorageAdapter } from '../../adapters/storage/index.js';
import { ApiError } from '../../lib/apiError.js';
import { roundMoney, sumMoney } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import { billingNumberScope, formatBillingNumber } from '../../lib/receiptNo.js';
import { listUnsettledChargeToRoomOrders } from '../fnb/service.js';
import {
  annotateRatePlanCoverage,
  checkRatePlanMismatch,
  listActiveRatePlans,
  requirePlanCoversRooms,
  resolveRatePlanRate,
  suggestRatePlanForBooking,
} from '../rateplans/service.js';
import { getResortIdentityForSnapshot } from '../settings/service.js';
import type {
  ChangePaymentStatusInput,
  IssueReceiptInput,
  ListPaymentsQuery,
  OverrideFolioChargeInput,
  PostFolioChargeInput,
  ReceiptDraftInput,
  SubmitPaymentInput,
  VoidReceiptInput,
} from './schema.js';

interface BillingActor {
  id: string;
}

async function requireBooking(bookingId: string) {
  const booking = await prisma.booking.findFirst({ where: { id: bookingId, deletedAt: null } });
  if (!booking) {
    throw new ApiError(404, 'NOT_FOUND', 'Booking not found');
  }
  return booking;
}

// Cashier-tab plan (spec.md §13.4, 2026-11-05): given the entry-point
// booking a bill was opened from, find every Booking row sharing its
// referenceNo that's still "current" (not CANCELLED/CHECKED_OUT) —
// reusing BOOKING_STATUSES_EXCLUDED_FROM_AVAILABILITY, the exact
// constant findOccupiedUnitsForReferenceNo in bookings/service.ts
// already uses for the checkout checklist, rather than inventing a
// second definition of "still active." referenceNo is not unique (a
// group can check in across more than one submission under the same
// external ID, each its own Booking row) — this is what makes the F&B
// pull-in correct for such a group instead of reproducing the exact
// keying bug the client caught in the receipt model itself.
async function gatherBookingIdsForBilling(entryBooking: { id: string; referenceNo: string }): Promise<string[]> {
  const siblings = await prisma.booking.findMany({
    where: {
      referenceNo: entryBooking.referenceNo,
      deletedAt: null,
      status: { notIn: [...BOOKING_STATUSES_EXCLUDED_FROM_AVAILABILITY] },
    },
    select: { id: true },
  });
  const ids = new Set(siblings.map((b) => b.id));
  ids.add(entryBooking.id); // always include the entry point, even if its own status is excluded
  return [...ids];
}

// Cashier-tab plan (spec.md §13.4, Stage B, 2026-11-05): the F&B
// pull-in's read side — gathers unsettled charge-to-room orders across
// every Booking row sharing the entry booking's external ID, not just
// the entry-point row itself.
export async function listUnsettledFnbCharges(bookingId: string) {
  const booking = await requireBooking(bookingId);
  const bookingIds = await gatherBookingIdsForBilling(booking);
  return listUnsettledChargeToRoomOrders(bookingIds);
}

// ————————————————————————————————————————————————————————————
// Folio charges
// ————————————————————————————————————————————————————————————

function folioChargeToJson<T extends { unitPrice: unknown; amount: unknown }>(charge: T) {
  return { ...charge, unitPrice: Number(charge.unitPrice), amount: Number(charge.amount) };
}

// Spec.md §13 decision 17 (2026-11-06).
function folioChargeOverrideToJson<
  T extends { previousUnitPrice: unknown; previousAmount: unknown; newUnitPrice: unknown; newAmount: unknown },
>(override: T) {
  return {
    ...override,
    previousUnitPrice: Number(override.previousUnitPrice),
    previousAmount: Number(override.previousAmount),
    newUnitPrice: Number(override.newUnitPrice),
    newAmount: Number(override.newAmount),
  };
}

// Corrected 2026-11-05, same review that caught the issueReceipt/
// previewReceipt sibling-gathering requirement: this used to scope to
// the single entry-point bookingId only, while gatherReceiptLines (what
// issueReceipt/previewReceipt actually bill) and listUnsettledFnbCharges
// above both gather every Booking row sharing the entry booking's
// referenceNo. A cashier viewing this folio for a multi-booking group
// would see an incomplete bill right up until issuing, where the total
// would suddenly include charges never shown on screen — the same
// wrong-attribution failure mode this whole decision has been chasing,
// just surfacing as "the system charged more than it showed me" instead
// of a misattributed charge.
export async function listFolioCharges(bookingId: string) {
  const booking = await requireBooking(bookingId);
  const bookingIds = await gatherBookingIdsForBilling(booking);
  const charges = await prisma.folioCharge.findMany({
    where: { bookingId: { in: bookingIds }, deletedAt: null },
    // Spec.md §13 decision 17: override history rides along on every
    // read of the folio — it's what drives the "overridden" badge and
    // the original/new/reason/who/when the cashier UI shows per line.
    include: { overrides: { orderBy: { createdAt: 'asc' } } },
    orderBy: { createdAt: 'asc' },
  });
  // Spec.md §13 decision 21 (2026-11-06): the fact the UI needs to pick
  // Delete vs. Void automatically per row, batched here rather than
  // isReferencedByAnIssuedReceipt per charge — this list is exactly the
  // shape an N+1 query would otherwise creep into.
  const receiptedChargeIds = new Set(
    (
      await prisma.receiptLine.findMany({
        where: { sourceChargeId: { in: charges.map((c) => c.id) }, receipt: { status: { not: 'VOIDED' } } },
        select: { sourceChargeId: true },
      })
    ).map((line) => line.sourceChargeId),
  );
  return charges.map((charge) => ({
    ...folioChargeToJson(charge),
    overrides: charge.overrides.map(folioChargeOverrideToJson),
    hasBeenReceipted: receiptedChargeIds.has(charge.id),
  }));
}

const MS_PER_NIGHT = 24 * 60 * 60 * 1000;

// Same Asia/Manila-midnight parsing as bookings/service.ts's own
// resolveManilaDate — spec §3.2: "Timezone Asia/Manila everywhere...
// never store naive local time." Duplicated locally rather than
// imported: that helper isn't exported, and this module's one caller
// (the checkOutDate fallback below) doesn't justify promoting it to a
// shared lib location on its own.
const RESORT_TIMEZONE = 'Asia/Manila';
function resolveManilaDate(dateStr: string): Date {
  const [year, month, day] = dateStr.split('-').map(Number) as [number, number, number];
  return new TZDate(year, month - 1, day, 0, 0, RESORT_TIMEZONE);
}

function startOfManilaDay(date: Date): Date {
  const local = new TZDate(date.getTime(), RESORT_TIMEZONE);
  return new TZDate(local.getFullYear(), local.getMonth(), local.getDate(), 0, 0, RESORT_TIMEZONE);
}

// Cashier-tab plan, spec.md §13 decision 16 (2026-11-05): "the cost of
// the room/unit must be automatic based on what the system admin has
// setup" (client's own words). sourceId for a ROOM charge is the
// BookingUnit assignment being billed — its own occupiedFrom/occupiedTo
// gives the night count. The per-night price itself is spec.md §13
// decision 29's job as of 2026-11-15 — a named RatePlan the cashier
// chose, resolved via rateplans/service.ts's resolveRatePlanRate, not
// UnitType.baseRate directly (that field is now only ever reached
// indirectly, through the seeded "Standard" plan's own RatePlanRate
// row — see that decision's own note on why there is no longer a
// baseRate fallback at this layer).
//
// Bug caught in review, 2026-11-06: this used to require
// bookingUnit.occupiedFrom outright and 422 if it was null — which it
// always is for a walk-up booking, since checkInBooking creates
// BookingUnit rows as bare { unitId } with no dates at all. Every
// walk-up booking (the one flow that already existed before decision
// 16) was therefore permanently unbillable. Fixed with the same
// null-or-fallback shape the end date already used: occupiedFrom falls
// back to booking.arrivalDate, which checkInBookingSchema's own
// required checkInDate guarantees is never null for any booking,
// walk-up or pre-arrival. The end date has no such guaranteed fallback
// — Booking.departureDate stays null for a walk-up forever (2026-08-24
// redesign's own deliberate choice) — so when neither occupiedTo nor
// departureDate resolves it, the cashier is asked for one explicitly
// (checkOutDate, postFolioChargeSchema) rather than silently guessing.
// Once resolved from any source, both dates are written back onto the
// BookingUnit row so a later reprice never has to ask again — this is
// the same row a pre-arrival booking already has these fields on from
// creation; a walk-up's just gets filled in lazily, at the moment
// billing actually needs it, which is the only moment this app ever
// learns it.
// Something about a room's charge the cashier has to be told: a room
// left uncharged, or billed for less than the stay may owe.
export interface RoomChargeNotice {
  unitCode: string;
  message: string;
}

interface PricedRoomCharge {
  unitPrice: number;
  qty: number;
  description: string;
  chargeType: ChargeTypeKey;
  // Spec.md §13 decision 38: null unless this stay is over its room
  // type's default capacity by a known amount with a plan-level rate to
  // bill it at — itemized separately rather than folded into unitPrice
  // above, so nightly-rate revenue and extra-person revenue stay
  // distinguishable in any report that ever cares about the difference.
  extraPerson: { unitPrice: number; qty: number; description: string } | null;
  // Non-blocking, surfaced wherever the cashier is already looking
  // (the price preview and the posted charge's own response) rather
  // than silently charging less than the stay actually owes.
  warning: string | null;
}

// Spec.md §13 decision 38, extended by client decision 2026-11-26: day
// tours get extra-person billing too — a day-tour cottage is exactly
// where a beach resort gets a large group into a small-capacity unit,
// and billing flat admission with no extra-person charge regardless of
// headcount was an unintentional gap, not a decision. Shared between
// both chargeType branches below: the only real difference is that an
// overnight stay bills per head *per night* (`perNight: true`, `nights`
// the real count), while a day tour bills per head *once*, since there
// is no night count to multiply by (`perNight: false`, `nights`
// ignored) — the client's own call, to keep a day tour a flat per-head
// add-on rather than inventing a pretend "night" for it.
function priceExtraPersons(params: {
  pax: number | null;
  defaultCapacity: number;
  extraPersonRate: number | null;
  perNight: boolean;
  nights: number;
  unitTypeName: string;
  unitCode: string;
  ratePlanName: string;
}): { extraPerson: PricedRoomCharge['extraPerson']; warning: string | null } {
  if (params.pax == null) {
    return { extraPerson: null, warning: "Guest count for this room isn't on file — extra-person billing wasn't checked." };
  }
  const extraPersons = Math.max(0, params.pax - params.defaultCapacity);
  if (extraPersons <= 0) {
    return { extraPerson: null, warning: null };
  }
  if (params.extraPersonRate === null) {
    return {
      extraPerson: null,
      warning: `${extraPersons} guest${extraPersons === 1 ? '' : 's'} over capacity weren't billed — no extra-person rate set for ${params.unitTypeName} under ${params.ratePlanName}`,
    };
  }
  // Caught in review, 2026-11-26: qty is the real count being billed
  // (guest-nights for an overnight stay, plain extra guests for a day
  // tour) and unitPrice is the plan's own extraPersonRate, unmodified —
  // never a derived number (e.g. rate × nights) that matches no rate in
  // any plan, since this lands in a receipt line that has to stand up
  // as a BIR document.
  return {
    extraPerson: {
      ...extraPersonLine(extraPersons, params.perNight ? params.nights : null, params.unitTypeName, params.unitCode),
      unitPrice: params.extraPersonRate,
    },
    warning: null,
  };
}

// nights is null for a day tour, billed per head once.
function extraPersonLine(guests: number, nights: number | null, unitTypeName: string, unitCode: string) {
  return {
    qty: guests * (nights ?? 1),
    description: `Extra person × ${countOf(guests, 'guest')}${nights === null ? '' : ` × ${countOf(nights, 'night')}`} — ${unitTypeName} (${unitCode})`,
  };
}

function countOf(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

function peso(amount: number): string {
  return `₱${amount.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

async function priceRoomCharge(
  bookingId: string,
  bookingUnitId: string,
  ratePlanId: string,
  chargeType: ChargeTypeKey = 'OVERNIGHT',
  cashierCheckOutDate?: string,
): Promise<PricedRoomCharge> {
  const bookingUnit = await prisma.bookingUnit.findFirst({
    where: { id: bookingUnitId, bookingId, deletedAt: null },
    include: { unit: { include: { unitType: true } }, booking: true },
  });
  if (!bookingUnit) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'sourceId must be an existing room assignment on this booking.');
  }

  const { unit, pax } = bookingUnit;
  if (chargeType === 'DAY_TOUR') {
    return priceStay({ unit, pax, ratePlanId, chargeType, nights: 1 });
  }

  // A room added or moved into mid-stay starts at a clock time, not
  // midnight. Counted from there, an afternoon start rounds away its
  // first night.
  const occupiedFrom = bookingUnit.occupiedFrom ?? bookingUnit.booking.arrivalDate;
  const from = startOfManilaDay(occupiedFrom);

  // A date the cashier typed for this room beats the booking-wide
  // departure date, which may already have passed for a guest staying on.
  const to =
    bookingUnit.occupiedTo ??
    (cashierCheckOutDate ? resolveManilaDate(cashierCheckOutDate) : bookingUnit.booking.departureDate);
  if (!to) {
    throw new ApiError(
      422,
      'ROOM_CHECKOUT_DATE_REQUIRED',
      'This room has no checkout date on file (a walk-up booking never collects one) — supply one to price this charge.',
    );
  }

  const nights = nightsBetween(from, to);
  if (nights <= 0) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'Check-out must be after check-in to price a room charge.');
  }

  if (!bookingUnit.occupiedFrom || !bookingUnit.occupiedTo) {
    await prisma.bookingUnit.update({ where: { id: bookingUnit.id }, data: { occupiedFrom, occupiedTo: to } });
  }

  return priceStay({ unit, pax, ratePlanId, chargeType, nights });
}

// Prices one room for a known number of nights, with no booking row
// needed: a room move has to show the new room's price before anything
// is written.
async function priceStay(stay: {
  unit: { code: string; unitType: { id: string; name: string; defaultCapacity: number } };
  pax: number | null;
  ratePlanId: string;
  chargeType: ChargeTypeKey;
  nights: number;
}): Promise<PricedRoomCharge> {
  const { chargeType, nights, pax } = stay;
  const { rate, dayTourRate, extraPersonRate, ratePlanName } = await resolveRatePlanRate(stay.ratePlanId, stay.unit.unitType.id);
  // Spec.md §13 decision 29: the plan's own name appears on the
  // description — and so on the printed receipt — whenever it isn't
  // "Standard" (every room defaults to that plan, so naming it on an
  // ordinary receipt would be noise, not information). A guest asking
  // why a night costs ₱2,500 should see "Christmas rate," the client's
  // own example.
  const planSuffix = ratePlanName === 'Standard' ? '' : ` — ${ratePlanName}`;

  // Spec.md §13 decision 38: day tour skips the whole night-count
  // resolution below — there is no overnight span to resolve — and
  // prices at one flat admission. A day tour's own missing-rate case is
  // a true fail-loud, unlike a room's (which always has a known nightly
  // rate to fall back to): "charging what you can" here is zero, which
  // is not a safe partial amount, so this 422s rather than falling back
  // to the nightly rate (which would overcharge the guest — the exact
  // failure mode the client flagged and must never happen).
  if (chargeType === 'DAY_TOUR') {
    if (dayTourRate === null) {
      throw new ApiError(
        422,
        'RATE_PLAN_DAYTOUR_RATE_MISSING',
        `"${ratePlanName}" has no day-tour rate set for ${stay.unit.unitType.name} — set one in Rate Plans before charging a day tour under it.`,
      );
    }
    const description = `${stay.unit.unitType.name} (${stay.unit.code}) — Day tour${planSuffix}`;
    // Client decision, 2026-11-26: per head over capacity, charged once
    // — not per night, since a day tour has no night count to multiply
    // by — using the plan's existing extraPersonRate (no separate day-
    // tour extra-person rate).
    const { extraPerson, warning } = priceExtraPersons({
      pax,
      defaultCapacity: stay.unit.unitType.defaultCapacity,
      extraPersonRate,
      perNight: false,
      nights: 1,
      unitTypeName: stay.unit.unitType.name,
      unitCode: stay.unit.code,
      ratePlanName,
    });
    return { unitPrice: dayTourRate, qty: 1, description, chargeType: 'DAY_TOUR', extraPerson, warning };
  }

  const description = `${stay.unit.unitType.name} (${stay.unit.code})${planSuffix}`;

  // Spec.md §13 decision 38: per head, per night, above the room type's
  // default capacity — a 4-guest stay in a 2-capacity room at
  // ₱1,500/night with a ₱299.99 extra-person rate bills
  // 1500 + (2 × 299.99) per night. `pax` null and a missing
  // extraPersonRate get the identical non-blocking treatment — the room
  // still bills at its normal amount, and the cashier is told exactly
  // why extra-person billing didn't happen, naming how many guests (or
  // that the count isn't on file) rather than staying quiet about it.
  const { extraPerson, warning } = priceExtraPersons({
    pax,
    defaultCapacity: stay.unit.unitType.defaultCapacity,
    extraPersonRate,
    perNight: true,
    nights,
    unitTypeName: stay.unit.unitType.name,
    unitCode: stay.unit.code,
    ratePlanName,
  });

  return { unitPrice: rate, qty: nights, description, chargeType: 'OVERNIGHT', extraPerson, warning };
}

// Spec.md §13 decision 31 (2026-11-16): the Rooms-section rate-
// visibility fix — a cashier charging a room had no on-screen number to
// check against what they tell the guest until after the fact. Calls
// the exact same pricing function postFolioCharge's ROOM branch does,
// not a parallel reimplementation (the lesson decision 24 already
// learned the hard way about client-side money arithmetic drifting
// from the server's own) — the only difference from an actual charge is
// that nothing is persisted as a FolioCharge here. The occupiedFrom/
// occupiedTo backfill priceRoomCharge does as a side effect is harmless
// to share with a preview call: it writes the same real dates a charge
// would, never a guess that could be wrong.
export async function previewRoomCharge(
  bookingId: string,
  bookingUnitId: string,
  ratePlanId: string,
  chargeType: ChargeTypeKey = 'OVERNIGHT',
  cashierCheckOutDate?: string,
) {
  const priced = await priceRoomCharge(bookingId, bookingUnitId, ratePlanId, chargeType, cashierCheckOutDate);
  return {
    ...priced,
    amount: roundMoney(priced.qty * priced.unitPrice),
    extraPerson: priced.extraPerson
      ? { ...priced.extraPerson, amount: roundMoney(priced.extraPerson.qty * priced.extraPerson.unitPrice) }
      : null,
  };
}

// Spec.md §13 decision 29 (2026-11-15), reworked under decision 53
// (2026-12-21): backs the cashier-facing picker — GET
// /bookings/:bookingId/rate-plans, folio:charge-gated, same permission
// required to actually post the room charge this informs. One plan
// now governs the whole booking (decision 53), not a choice re-made per
// room, so this no longer takes a bookingUnitId at all — it gathers
// every live (releasedAt null) room itself, for both halves of the
// response: the suggestion's own stay window (earliest live room's
// start to latest live room's end, across the whole booking, not just
// one room picked arbitrarily) and the per-plan coverage annotation
// (decision 53's own findUncoveredRooms/annotateRatePlanCoverage —
// shared, not reimplemented here). A booking with no live rooms at all
// (everything released, or billed before any room was assigned) still
// returns a real plan list, just with an empty annotation and a
// same-day provisional window for the suggestion's own date-match
// logic — never persisted, never shown as a real date, so a wrong
// guess here costs nothing.
export async function listRatePlanOptionsForBooking(bookingId: string) {
  const booking = await requireBooking(bookingId);
  const liveUnits = await prisma.bookingUnit.findMany({
    where: { bookingId, deletedAt: null, releasedAt: null },
    include: { unit: { include: { unitType: true } } },
  });

  const starts = liveUnits.map((u) => (u.occupiedFrom ?? booking.arrivalDate).getTime());
  const stayFrom = new Date(starts.length > 0 ? Math.min(...starts) : booking.arrivalDate.getTime());
  const ends = liveUnits.map((u) => (u.occupiedTo ?? booking.departureDate ?? new Date(stayFrom.getTime() + MS_PER_NIGHT)).getTime());
  const stayTo = new Date(Math.max(...ends, stayFrom.getTime() + MS_PER_NIGHT));

  const bookingIds = await gatherBookingIdsForBilling(booking);
  const [activePlans, suggestion] = await Promise.all([
    listActiveRatePlans(),
    suggestRatePlanForBooking(bookingIds, stayFrom, stayTo),
  ]);
  const rooms = liveUnits.map((u) => ({
    bookingUnitId: u.id,
    unitCode: u.unit.code,
    unitTypeId: u.unit.unitType.id,
    unitTypeName: u.unit.unitType.name,
  }));
  const ratePlans = await annotateRatePlanCoverage(activePlans, rooms);
  return { ratePlans, suggestedRatePlanId: suggestion.ratePlanId, reason: suggestion.reason };
}

const LATEST_OVERRIDE = {
  overrides: { select: { releasedToPlan: true }, orderBy: { createdAt: 'desc' }, take: 1 },
} as const;

// Whether the charge carries a cashier's price right now, not whether it
// ever did. Expects LATEST_OVERRIDE's shape: newest row first.
function isManuallyPriced(charge: { overrides: { releasedToPlan: boolean }[] }): boolean {
  const latest = charge.overrides[0];
  return latest !== undefined && !latest.releasedToPlan;
}

// What a room's extra-person line should be at the given plan's rate.
// Null extraPerson means nothing can be billed; warning says why, or is
// null when the guest count is simply within capacity.
function repriceExtraPersons(
  room: { pax: number | null; unit: { code: string; unitType: { name: string; defaultCapacity: number } } },
  roomCharge: { chargeType: ChargeTypeKey; qty: number },
  postedLine: { qty: number; description: string } | undefined,
  plan: { extraPersonRate: number | null; ratePlanName: string },
): { extraPerson: PricedRoomCharge['extraPerson']; warning: string | null } {
  const { unitType, code } = room.unit;
  // A cleared guest count means "unknown", not "nobody extra": the line
  // already posted is the best record of who is being billed.
  if (postedLine && room.pax === null) {
    if (plan.extraPersonRate === null) {
      return { extraPerson: null, warning: `No extra-person rate set for ${unitType.name} under ${plan.ratePlanName}.` };
    }
    return {
      extraPerson: { qty: postedLine.qty, unitPrice: plan.extraPersonRate, description: postedLine.description },
      warning: "Guest count isn't on file — the extra-person line was re-priced for the guests already billed.",
    };
  }
  const isOvernight = roomCharge.chargeType === 'OVERNIGHT';
  return priceExtraPersons({
    pax: room.pax,
    defaultCapacity: unitType.defaultCapacity,
    extraPersonRate: plan.extraPersonRate,
    perNight: isOvernight,
    nights: isOvernight ? roomCharge.qty : 1,
    unitTypeName: unitType.name,
    unitCode: code,
    ratePlanName: plan.ratePlanName,
  });
}

// A charge and its optional extra-person line, written together. Always
// called inside a transaction: an over-capacity room charge without its
// paired line would look like nothing was owed for the extra guests.
async function createChargeWithExtraPerson(
  tx: Pick<typeof prisma, 'folioCharge'>,
  charge: {
    bookingId: string;
    source: PostFolioChargeInput['source'];
    sourceId: string | undefined;
    ratePlanId: string | null;
    chargeType: ChargeTypeKey;
    description: string;
    qty: number;
    unitPrice: number;
    extraPerson: PricedRoomCharge['extraPerson'];
  },
  actor: BillingActor,
) {
  const { extraPerson, ...line } = charge;
  const posted = { postedById: actor.id, postedAt: new Date() };
  const created = await tx.folioCharge.create({
    data: { ...line, amount: roundMoney(line.qty * line.unitPrice), ...posted },
  });
  if (extraPerson) {
    await tx.folioCharge.create({
      data: {
        ...line,
        ...extraPerson,
        parentChargeId: created.id,
        amount: roundMoney(extraPerson.qty * extraPerson.unitPrice),
        ...posted,
      },
    });
  }
  return created;
}

// unitPrice/qty/description are cashier input for every source except
// ROOM — see postFolioChargeSchema's own refinements for why ROOM
// rejects all three outright instead of silently overwriting them.
// amount is always qty*unitPrice computed here, server-side, never
// trusted from the client — same reconciliation principle the receipt
// totals below are built on.
export async function postFolioCharge(bookingId: string, input: PostFolioChargeInput, actor: BillingActor) {
  const booking = await requireBooking(bookingId);

  let qty: number;
  let unitPrice: number;
  let description: string;
  let ratePlanId: string | null;
  let chargeType: ChargeTypeKey = 'OVERNIGHT';
  let extraPerson: PricedRoomCharge['extraPerson'] = null;
  let warning: string | null = null;
  if (input.source === 'ROOM') {
    // input.sourceId/ratePlanId's presence is already guaranteed by the
    // schema's own refinements; these checks exist only because those
    // refinements don't narrow PostFolioChargeInput's type for
    // TypeScript.
    if (!input.sourceId) {
      throw new ApiError(422, 'VALIDATION_ERROR', 'sourceId is required for ROOM charges.');
    }
    if (!input.ratePlanId) {
      throw new ApiError(422, 'VALIDATION_ERROR', 'ratePlanId is required for ROOM charges.');
    }
    // Spec.md §13 decision 29 (2026-11-15): the client's own concern —
    // a three-room booking could otherwise drift across plans without
    // anyone noticing. Checked across every sibling Booking row sharing
    // this booking's external reference, same gathering every other
    // cross-booking folio read in this module already does. Bypassed
    // only after the cashier confirms the warning dialog
    // (confirmRatePlanMismatch), never defaulted true by the schema.
    if (!input.confirmRatePlanMismatch) {
      const bookingIds = await gatherBookingIdsForBilling(booking);
      const { mismatched, lastRatePlanId } = await checkRatePlanMismatch(bookingIds, input.ratePlanId);
      if (mismatched) {
        const [lastPlan, chosenPlan] = await Promise.all([
          prisma.ratePlan.findFirst({ where: { id: lastRatePlanId! } }),
          prisma.ratePlan.findFirst({ where: { id: input.ratePlanId } }),
        ]);
        throw new ApiError(
          409,
          'RATE_PLAN_MISMATCH',
          `This booking's other rooms were last charged under "${lastPlan?.name ?? 'a different plan'}" — this charge would use "${chosenPlan?.name ?? 'a different plan'}" instead. Confirm to proceed anyway.`,
        );
      }
    }
    const priced = await priceRoomCharge(bookingId, input.sourceId, input.ratePlanId, input.chargeType, input.checkOutDate);
    qty = priced.qty;
    unitPrice = priced.unitPrice;
    description = priced.description;
    ratePlanId = input.ratePlanId;
    chargeType = priced.chargeType;
    extraPerson = priced.extraPerson;
    warning = priced.warning;
  } else {
    if (input.unitPrice === undefined) {
      throw new ApiError(422, 'VALIDATION_ERROR', 'unitPrice is required.');
    }
    if (input.description === undefined) {
      throw new ApiError(422, 'VALIDATION_ERROR', 'description is required.');
    }
    qty = input.qty ?? 1;
    unitPrice = input.unitPrice;
    description = input.description;
    ratePlanId = null;
  }

  // Spec.md §13 decision 38: the extra-person line, when there is one,
  // is created in the same transaction as the room charge it's paired
  // with — the two must exist together or not at all, never one without
  // the other (a crash between them would otherwise leave an
  // unexplained orphan room charge with a guest count over capacity and
  // nothing billed for it, indistinguishable from the "rate missing"
  // warning case it's supposed to be paired with).
  const charge = await prisma.$transaction((tx) =>
    createChargeWithExtraPerson(
      tx,
      { bookingId, source: input.source, sourceId: input.sourceId, ratePlanId, chargeType, description, qty, unitPrice, extraPerson },
      actor,
    ),
  );
  return { ...folioChargeToJson(charge), warning };
}

// True once some non-voided Receipt's own ReceiptLine references this
// charge — the exact fact that decides delete vs. void below, and the
// same fact gatherReceiptLines's own incremental-exclusion check reads
// (a charge on a non-voided receipt is "already billed"; one that
// isn't has nothing yet referencing it).
async function isReferencedByAnIssuedReceipt(chargeId: string): Promise<boolean> {
  const line = await prisma.receiptLine.findFirst({
    where: { sourceChargeId: chargeId, receipt: { status: { not: 'VOIDED' } } },
  });
  return line !== null;
}

// Client's own words, caught live-testing decision 19's void action:
// "the purpose of delete is for errors, don't make it hard to delete
// errors." A charge no document has ever referenced doesn't need an
// audit trail substituting for anyone's approval — there's nothing for
// the trail to protect, since nothing downstream could have relied on
// it yet. Soft-delete (deletedAt), not a hard DELETE: the audit
// extension (lib/auditExtension.ts) records every `update` generically,
// so this still shows up there with no special-case code, exactly the
// way every other soft-delete in this codebase already does.
//
// Spec.md §13 decision 53 (2026-12-21): the client's own stated
// requirement — "the rates of every room selected will automatically
// change based on the rate plan selected" — built as one atomic
// operation per booking, not a per-room re-price a cashier triggers
// individually. Three refusal rules, checked in this order, each
// all-or-nothing for the whole booking:
//
// (1) Scoped to live rooms only (`releasedAt: null`) throughout — a
// released room's own charge is already frozen forever (checked out,
// done) and is not "a room selected" any more in the client's own
// words, so it never factors into either the receipted-refusal below
// or the coverage check, and is never touched by the re-price.
//
// (2) Refuse outright if any *live* room's own ROOM charge (or its
// paired extra-person line) is already on an issued receipt. A
// released room's receipt is left alone entirely (rule 1) — this is
// specifically about a live room receipted mid-stay (a partial
// payment receipt), where "re-price it anyway" would silently rewrite
// a number already handed to the guest on paper. Refusing is a
// deliberate call, not the only option — see this function's own
// header comment history for why allow-the-unreceipted-rooms was
// rejected: a booking priced on two plans simultaneously is exactly
// what this whole feature exists to prevent, and it would still be
// true even if the only receipted room were live rather than released.
//
// (3) Refuse outright if the new plan has no rate for any live room's
// unit type (`findUncoveredRooms`, shared with the picker's own
// annotation — one function, not two) — or, a gap that function
// doesn't check since it isn't base-rate coverage: no day-tour rate
// for a live room currently charged as DAY_TOUR. A partial re-price
// across a multi-room booking is the worst outcome available here, so
// this never happens — either every live room re-prices, or none do.
//
// Decision 54: the switch also charges live rooms nobody has charged
// yet, keeps any price a cashier set by hand, and returns a notice for
// everything it kept, removed, or could not charge.
export async function switchBookingRatePlan(
  bookingId: string,
  newRatePlanId: string,
  actor: BillingActor,
  chargeTypes: Record<string, ChargeTypeKey> = {},
) {
  await requireBooking(bookingId);
  const newPlan = await prisma.ratePlan.findFirst({ where: { id: newRatePlanId, deletedAt: null, isActive: true } });
  if (!newPlan) {
    throw new ApiError(422, 'RATE_PLAN_INACTIVE', 'This rate plan is no longer active — pick a different one.');
  }

  const liveUnits = await prisma.bookingUnit.findMany({
    where: { bookingId, deletedAt: null, releasedAt: null },
    include: { unit: { include: { unitType: true } } },
  });
  const liveUnitIds = liveUnits.map((u) => u.id);
  const includeOverrides = LATEST_OVERRIDE;

  const liveRoomCharges =
    liveUnitIds.length === 0
      ? []
      : await prisma.folioCharge.findMany({
          where: { bookingId, source: 'ROOM', sourceId: { in: liveUnitIds }, status: 'POSTED', deletedAt: null, parentChargeId: null },
          include: includeOverrides,
        });
  const extraPersonChildren =
    liveRoomCharges.length === 0
      ? []
      : await prisma.folioCharge.findMany({
          where: { parentChargeId: { in: liveRoomCharges.map((c) => c.id) }, status: 'POSTED', deletedAt: null },
          include: includeOverrides,
        });
  const childByParentId = new Map(extraPersonChildren.map((c) => [c.parentChargeId!, c]));

  for (const charge of [...liveRoomCharges, ...extraPersonChildren]) {
    if (await isReferencedByAnIssuedReceipt(charge.id)) {
      const unit = liveUnits.find((u) => u.id === charge.sourceId);
      throw new ApiError(
        409,
        'ALREADY_RECEIPTED',
        `${unit?.unit.code ?? 'A room'} is already receipted while still in-house — switch refused. Check that room out (or void its receipt) before switching the booking's plan.`,
      );
    }
  }

  const chargeTypeByUnitId = new Map<string, ChargeTypeKey>(liveRoomCharges.map((c) => [c.sourceId!, c.chargeType]));
  await requirePlanCoversRooms(
    newPlan,
    liveUnits.map((u) => ({
      bookingUnitId: u.id,
      unitCode: u.unit.code,
      unitTypeId: u.unit.unitType.id,
      unitTypeName: u.unit.unitType.name,
      chargeType: chargeTypeByUnitId.get(u.id) ?? chargeTypes[u.id] ?? 'OVERNIGHT',
    })),
    'Switch refused',
  );

  // Resolved once per distinct unit type actually present, not once per
  // room — a 3-room booking of the same unit type doesn't need the same
  // lookup three times.
  const resolvedByUnitTypeId = new Map<string, Awaited<ReturnType<typeof resolveRatePlanRate>>>();
  for (const unit of liveUnits) {
    if (!resolvedByUnitTypeId.has(unit.unit.unitType.id)) {
      resolvedByUnitTypeId.set(unit.unit.unitType.id, await resolveRatePlanRate(newRatePlanId, unit.unit.unitType.id));
    }
  }

  const notices: RoomChargeNotice[] = [];
  const roomsToCharge: { unit: (typeof liveUnits)[number]; priced: PricedRoomCharge }[] = [];
  for (const unit of liveUnits) {
    if (chargeTypeByUnitId.has(unit.id)) continue;
    const chargeType = chargeTypes[unit.id] ?? 'OVERNIGHT';
    // The room's own date only, never the booking-wide fallback: a room
    // the guest was moved into has none, and the room they left may
    // already be charged for those same nights.
    if (chargeType === 'OVERNIGHT' && !unit.occupiedTo) {
      notices.push({ unitCode: unit.unit.code, message: 'Not charged yet — enter its checkout date in Manage rooms.' });
      continue;
    }
    try {
      const priced = await priceRoomCharge(bookingId, unit.id, newRatePlanId, chargeType);
      roomsToCharge.push({ unit, priced });
      if (priced.warning) notices.push({ unitCode: unit.unit.code, message: priced.warning });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      notices.push({ unitCode: unit.unit.code, message: `Not charged yet — ${error.message}` });
    }
  }

  const changes: { bookingUnitId: string; unitCode: string; oldAmount: number; newAmount: number; newlyCharged: boolean }[] = [];
  const planSuffix = newPlan.name === 'Standard' ? '' : ` — ${newPlan.name}`;

  await prisma.$transaction(async (tx) => {
    await tx.booking.update({ where: { id: bookingId }, data: { ratePlanId: newRatePlanId } });

    for (const charge of liveRoomCharges) {
      const unit = liveUnits.find((u) => u.id === charge.sourceId)!;
      const unitCode = unit.unit.code;
      const resolved = resolvedByUnitTypeId.get(unit.unit.unitType.id)!;
      const child = childByParentId.get(charge.id);
      const oldAmount = Number(charge.amount) + (child ? Number(child.amount) : 0);

      const planUnitPrice = charge.chargeType === 'DAY_TOUR' ? resolved.dayTourRate! : resolved.rate;
      const keepManualPrice = isManuallyPriced(charge);
      const newUnitPrice = keepManualPrice ? Number(charge.unitPrice) : planUnitPrice;
      const newAmount = keepManualPrice ? Number(charge.amount) : roundMoney(charge.qty * planUnitPrice);
      if (keepManualPrice) {
        notices.push({
          unitCode,
          message: `Manual price of ${peso(newUnitPrice)} kept — ${newPlan.name} would charge ${peso(planUnitPrice)}. Press "Use plan price" on that charge to change it.`,
        });
      }
      const description =
        charge.chargeType === 'DAY_TOUR'
          ? `${unit.unit.unitType.name} (${unitCode}) — Day tour${planSuffix}`
          : `${unit.unit.unitType.name} (${unitCode})${planSuffix}`;
      await tx.folioCharge.update({
        where: { id: charge.id },
        data: { unitPrice: newUnitPrice, amount: newAmount, description, ratePlanId: newRatePlanId },
      });

      let newExtraAmount = 0;
      if (child && isManuallyPriced(child)) {
        newExtraAmount = Number(child.amount);
        await tx.folioCharge.update({ where: { id: child.id }, data: { ratePlanId: newRatePlanId } });
        notices.push({
          unitCode,
          message: `Manual extra-person price of ${peso(Number(child.unitPrice))} kept. Press "Use plan price" on that charge to change it.`,
        });
      } else {
        const { extraPerson, warning } = repriceExtraPersons(unit, charge, child, resolved);

        if (extraPerson) {
          newExtraAmount = roundMoney(extraPerson.qty * extraPerson.unitPrice);
          if (child) {
            await tx.folioCharge.update({
              where: { id: child.id },
              data: { ...extraPerson, amount: newExtraAmount, ratePlanId: newRatePlanId },
            });
          } else {
            await tx.folioCharge.create({
              data: {
                bookingId,
                source: 'ROOM',
                sourceId: unit.id,
                parentChargeId: charge.id,
                ...extraPerson,
                ratePlanId: newRatePlanId,
                chargeType: charge.chargeType,
                amount: newExtraAmount,
                postedById: actor.id,
                postedAt: new Date(),
              },
            });
          }
          if (warning) notices.push({ unitCode, message: warning });
        } else if (child) {
          await tx.folioCharge.update({ where: { id: child.id }, data: { deletedAt: new Date() } });
          notices.push({
            unitCode,
            message: `Extra-person charge of ${peso(Number(child.amount))} removed. ${warning ?? 'The guest count is within capacity.'}`,
          });
        } else if (warning) {
          notices.push({ unitCode, message: warning });
        }
      }

      changes.push({
        bookingUnitId: unit.id,
        unitCode,
        oldAmount: roundMoney(oldAmount),
        newAmount: roundMoney(newAmount + newExtraAmount),
        newlyCharged: false,
      });
    }

    for (const { unit, priced } of roomsToCharge) {
      await createChargeWithExtraPerson(
        tx,
        {
          bookingId,
          source: 'ROOM',
          sourceId: unit.id,
          ratePlanId: newRatePlanId,
          chargeType: priced.chargeType,
          description: priced.description,
          qty: priced.qty,
          unitPrice: priced.unitPrice,
          extraPerson: priced.extraPerson,
        },
        actor,
      );
      const extraAmount = priced.extraPerson ? priced.extraPerson.qty * priced.extraPerson.unitPrice : 0;
      changes.push({
        bookingUnitId: unit.id,
        unitCode: unit.unit.code,
        oldAmount: 0,
        newAmount: roundMoney(roundMoney(priced.qty * priced.unitPrice) + roundMoney(extraAmount)),
        newlyCharged: true,
      });
    }
  });

  return {
    ratePlanId: newRatePlanId,
    ratePlanName: newPlan.name,
    changes,
    notices,
    oldTotal: roundMoney(changes.reduce((sum, c) => sum + c.oldAmount, 0)),
    newTotal: roundMoney(changes.reduce((sum, c) => sum + c.newAmount, 0)),
  };
}

// Spec.md §13 decision 27 (2026-11-15): once a non-voided receipt
// exists referencing this charge, it is no longer individually
// touchable at all — per-charge void (voidFolioCharge) is removed
// entirely, since a card whose lines can change independently of its
// own frozen total can never agree with that total. The only
// correction path for a receipted charge is voiding the whole receipt
// (voidReceipt below), which releases every one of its charges back
// to "current," unreceipted, and therefore deletable by this same
// function — no separate charge-level undo is needed once that's done.
// Spec.md §13 decision 38: reverting a room charge cascades to its
// paired extra-person line (the two were posted together as one
// decision, so a reverted room charge leaving a dangling, now-
// unexplained extra-person charge behind would be worse than deleting
// neither); deleting just the extra-person line — `existing.
// parentChargeId` already set — leaves the room charge alone, the
// default behavior below with no extra code needed for that direction.
export async function deleteFolioCharge(id: string, _actor: BillingActor) {
  const existing = await prisma.folioCharge.findFirst({ where: { id, deletedAt: null } });
  if (!existing) {
    throw new ApiError(404, 'NOT_FOUND', 'Folio charge not found');
  }
  if (await isReferencedByAnIssuedReceipt(id)) {
    throw new ApiError(
      409,
      'ALREADY_RECEIPTED',
      'This charge is already on an issued receipt — void that receipt instead of deleting the charge.',
    );
  }
  // Caught in review, 2026-11-26: the two charges are normally posted
  // (and therefore normally receipted) together, so this guard rarely
  // fires in practice — but "normally" is exactly the word that
  // shouldn't decide whether a receipted charge is immutable. A
  // never-receipted room charge whose paired extra-person line was
  // somehow receipted on its own (a future code path, a hand-edited
  // row, anything this guard doesn't need to predict) must refuse the
  // whole revert rather than silently soft-deleting a line a receipt
  // already depends on.
  let childIds: string[] = [];
  if (existing.parentChargeId === null) {
    const children = await prisma.folioCharge.findMany({
      where: { parentChargeId: id, deletedAt: null },
      select: { id: true, description: true, amount: true },
    });
    childIds = children.map((c) => c.id);
    for (const child of children) {
      if (await isReferencedByAnIssuedReceipt(child.id)) {
        throw new ApiError(
          409,
          'ALREADY_RECEIPTED',
          // Review, 2026-12-02: the cuid this used to print here is
          // meaningless to a cashier looking at the screen — the line's
          // own description and amount are what they're actually seeing.
          `This charge's paired extra-person line ("${child.description}", ₱${Number(child.amount).toFixed(2)}) is already on an issued receipt — void that receipt instead of deleting the charge.`,
        );
      }
    }
  }
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.folioCharge.update({ where: { id }, data: { deletedAt: now } });
    if (childIds.length > 0) {
      await tx.folioCharge.updateMany({ where: { id: { in: childIds } }, data: { deletedAt: now } });
    }
  });
  return { id };
}

// Spec.md §13 decision 17 (2026-11-06): the cashier-editable-amount
// override. Targets unitPrice, not amount directly — amount is always
// qty*unitPrice, the same invariant postFolioChargeSchema (decision 16)
// already builds around, so the two never get a chance to drift apart.
// Writes the audit row and the charge's new figures in one transaction —
// an override whose audit row didn't survive a crash would be
// indistinguishable from a silently-edited charge, which defeats the
// entire reason this is cashier-level instead of manager-gated.
export async function overrideFolioCharge(id: string, input: OverrideFolioChargeInput, actor: BillingActor) {
  const existing = await prisma.folioCharge.findFirst({ where: { id, deletedAt: null } });
  if (!existing) {
    throw new ApiError(404, 'NOT_FOUND', 'Folio charge not found');
  }
  if (existing.status === 'VOIDED') {
    throw new ApiError(409, 'ALREADY_VOIDED', 'A voided charge cannot be overridden.');
  }
  const newAmount = roundMoney(existing.qty * input.newUnitPrice);
  const now = new Date();
  const charge = await prisma.$transaction(async (tx) => {
    await tx.folioChargeOverride.create({
      data: {
        folioChargeId: id,
        previousUnitPrice: existing.unitPrice,
        previousAmount: existing.amount,
        newUnitPrice: input.newUnitPrice,
        newAmount,
        reason: input.reason,
        overriddenById: actor.id,
        overriddenAt: now,
      },
    });
    return tx.folioCharge.update({
      where: { id },
      data: { unitPrice: input.newUnitPrice, amount: newAmount },
    });
  });
  return folioChargeToJson(charge);
}

// The way back from overrideFolioCharge: the charge takes its own rate
// plan's price again and follows later plan switches. Recorded as one
// more row in the same audit trail, never by deleting the override.
export async function useRatePlanPrice(id: string, actor: BillingActor) {
  const existing = await prisma.folioCharge.findFirst({
    where: { id, deletedAt: null },
    include: { ...LATEST_OVERRIDE, parentCharge: true },
  });
  if (!existing) {
    throw new ApiError(404, 'NOT_FOUND', 'Folio charge not found');
  }
  if (existing.status === 'VOIDED') {
    throw new ApiError(409, 'ALREADY_VOIDED', 'A voided charge cannot be re-priced.');
  }
  if (existing.source !== 'ROOM' || !existing.ratePlanId || !existing.sourceId) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'Only a room charge has a rate plan price to go back to.');
  }
  if (!isManuallyPriced(existing)) {
    throw new ApiError(409, 'NOT_OVERRIDDEN', 'This charge is already at its rate plan price.');
  }
  if (await isReferencedByAnIssuedReceipt(id)) {
    throw new ApiError(409, 'ALREADY_RECEIPTED', 'This charge is already on an issued receipt — void that receipt first.');
  }
  const room = await prisma.bookingUnit.findFirst({
    where: { id: existing.sourceId },
    include: { unit: { include: { unitType: true } } },
  });
  if (!room) {
    throw new ApiError(404, 'NOT_FOUND', 'The room this charge was posted for could not be found.');
  }

  const plan = await resolveRatePlanRate(existing.ratePlanId, room.unit.unitType.id);
  let line: { qty: number; unitPrice: number; description: string };
  if (existing.parentCharge) {
    const { extraPerson, warning } = repriceExtraPersons(room, existing.parentCharge, existing, plan);
    if (!extraPerson) {
      throw new ApiError(
        422,
        'RATE_PLAN_RATE_MISSING',
        `${warning ?? 'The guest count is now within capacity.'} There is no plan price to go back to — keep the manual price or delete this line.`,
      );
    }
    line = extraPerson;
  } else {
    const unitPrice = existing.chargeType === 'DAY_TOUR' ? plan.dayTourRate : plan.rate;
    if (unitPrice === null) {
      throw new ApiError(
        422,
        'RATE_PLAN_DAYTOUR_RATE_MISSING',
        `"${plan.ratePlanName}" has no day-tour rate set for ${room.unit.unitType.name}, so there is no plan price to go back to.`,
      );
    }
    line = { qty: existing.qty, unitPrice, description: existing.description };
  }

  const amount = roundMoney(line.qty * line.unitPrice);
  const charge = await prisma.$transaction(async (tx) => {
    await tx.folioChargeOverride.create({
      data: {
        folioChargeId: id,
        previousUnitPrice: existing.unitPrice,
        previousAmount: existing.amount,
        newUnitPrice: line.unitPrice,
        newAmount: amount,
        reason: `Returned to the ${plan.ratePlanName} price`,
        releasedToPlan: true,
        overriddenById: actor.id,
        overriddenAt: new Date(),
      },
    });
    return tx.folioCharge.update({ where: { id }, data: { ...line, amount } });
  });
  return folioChargeToJson(charge);
}

// ————————————————————————————————————————————————————————————
// Room moves
// ————————————————————————————————————————————————————————————

interface MovingRoom {
  code: string;
  unitType: { id: string; name: string; defaultCapacity: number };
}

export interface RoomMoveProposal {
  from: { unitCode: string; oldNights: number | null; newNights: number; oldAmount: number; newAmount: number };
  to: { unitCode: string; nights: number | null; amount: number | null };
  isDayTour: boolean;
  oldTotal: number;
  newTotal: number;
  notes: string[];
}

export interface RoomMovePlan {
  // The stay the new assignment is created with.
  occupiedFrom: Date;
  occupiedTo: Date | null;
  // Null when the move has no effect on the folio.
  proposal: RoomMoveProposal | null;
  notices: RoomChargeNotice[];
  applyCharges: (tx: Pick<typeof prisma, 'folioCharge'>, newBookingUnitId: string, actor: BillingActor) => Promise<void>;
}

// Splits one stay's charges at the move: the old room keeps the nights
// from its start to today, the new room takes today to departure. Works
// everything out without writing, so the cashier can see the numbers
// before confirming.
//
// Never edits a receipted charge. That refuses the split outright;
// withoutSplit moves the guest and leaves every charge alone.
export async function planRoomMove(params: {
  booking: { id: string; ratePlanId: string | null; arrivalDate: Date; departureDate: Date | null };
  from: { id: string; occupiedFrom: Date | null; occupiedTo: Date | null; pax: number | null; unit: MovingRoom };
  toUnit: MovingRoom;
  now: Date;
  // Only read for a room with no charge yet; a charged room keeps the
  // type it was charged as.
  unchargedType: ChargeTypeKey;
  withoutSplit: boolean;
}): Promise<RoomMovePlan> {
  const { booking, from, toUnit, now } = params;
  const charges = await prisma.folioCharge.findMany({
    where: { bookingId: booking.id, source: 'ROOM', sourceId: from.id, status: 'POSTED', deletedAt: null },
    include: LATEST_OVERRIDE,
  });
  const roomCharges = charges.filter((c) => c.parentChargeId === null);
  if (roomCharges.length > 1) {
    throw new ApiError(409, 'DUPLICATE_ROOM_CHARGE', `${from.unit.code} is charged more than once. Revert the extra charge before moving this guest.`);
  }
  const charge = roomCharges[0];
  const extraLine = charges.find((c) => c.parentChargeId === charge?.id);

  const today = startOfManilaDay(now);
  const start = startOfManilaDay(from.occupiedFrom ?? booking.arrivalDate);
  const nightsUsed = Math.max(0, nightsBetween(start, today));
  // A booking moved before arrival keeps its future start date.
  const occupiedFrom = start > today ? start : now;
  const plannedEnd = from.occupiedTo ?? booking.departureDate;
  const chargeType = charge?.chargeType ?? params.unchargedType;
  const isDayTour = chargeType === 'DAY_TOUR';
  const nightsLeft = plannedEnd ? nightsBetween(startOfManilaDay(occupiedFrom), plannedEnd) : 0;
  const occupiedTo = nightsLeft > 0 || isDayTour ? plannedEnd : null;

  // A receipt for exactly the nights used is right as it stands, so it
  // doesn't block the move.
  const needsCorrection = charge !== undefined && (isDayTour || charge.qty !== nightsUsed);
  for (const line of needsCorrection ? charges : []) {
    if (!(await isReferencedByAnIssuedReceipt(line.id))) continue;
    const billedFor = isDayTour ? 'a day tour' : countOf(charge!.qty, 'night');
    const usedText = isDayTour ? '' : ` but ${countOf(nightsUsed, 'night')} ${nightsUsed === 1 ? 'was' : 'were'} used`;
    const remedy = !isDayTour && nightsUsed > charge!.qty ? 'a charge for the missing nights' : 'a discount for what was billed but not used';
    if (!params.withoutSplit) {
      throw new ApiError(
        409,
        'ROOM_MOVE_RECEIPTED',
        `${from.unit.code} is already receipted for ${billedFor}${usedText}, so its charge can't be corrected here. Void that receipt and then move the guest, or move the guest now and correct the bill yourself with ${remedy}.`,
      );
    }
    return {
      occupiedFrom,
      // Left open on purpose: a dated room is charged automatically on
      // the next plan switch, on top of nights already receipted.
      occupiedTo: null,
      proposal: null,
      notices: [
        {
          unitCode: toUnit.code,
          message: `Not charged — ${from.unit.code} is still receipted for ${billedFor}${usedText}. When you charge ${toUnit.code}, also add ${remedy} in ${from.unit.code}.`,
        },
      ],
      applyCharges: async () => {},
    };
  }

  const ratePlanId = booking.ratePlanId ?? charge?.ratePlanId ?? null;
  const oldNightsToBill = isDayTour ? 0 : nightsUsed;
  if (!charge && !ratePlanId && oldNightsToBill === 0) {
    return { occupiedFrom, occupiedTo, proposal: null, notices: [], applyCharges: async () => {} };
  }

  const notes: string[] = [];
  const notices: RoomChargeNotice[] = [];

  const tryPrice = async (unit: MovingRoom, nights: number): Promise<{ priced: PricedRoomCharge } | { reason: string }> => {
    if (!ratePlanId) return { reason: 'No rate plan is chosen for this booking.' };
    try {
      return { priced: await priceStay({ unit, pax: from.pax, ratePlanId, chargeType, nights }) };
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      return { reason: error.message };
    }
  };
  const totalOf = (p: PricedRoomCharge) =>
    roundMoney(roundMoney(p.qty * p.unitPrice) + (p.extraPerson ? roundMoney(p.extraPerson.qty * p.extraPerson.unitPrice) : 0));

  // Old room.
  const oldAmount = roundMoney(Number(charge?.amount ?? 0) + Number(extraLine?.amount ?? 0));
  let newOldAmount = 0;
  let oldRoomToPost: PricedRoomCharge | null = null;
  let trimmedRoom: { qty: number; amount: number } | null = null;
  let trimmedExtra: { qty: number; description: string; amount: number } | null = null;
  if (charge && !needsCorrection) {
    newOldAmount = oldAmount;
  } else if (charge && oldNightsToBill > 0) {
    trimmedRoom = { qty: oldNightsToBill, amount: roundMoney(oldNightsToBill * Number(charge.unitPrice)) };
    if (extraLine) {
      // The guests already billed, not the current count: this corrects
      // nights, nothing else.
      const line = extraPersonLine(Math.round(extraLine.qty / charge.qty), oldNightsToBill, from.unit.unitType.name, from.unit.code);
      trimmedExtra = { ...line, amount: roundMoney(line.qty * Number(extraLine.unitPrice)) };
    }
    newOldAmount = roundMoney(trimmedRoom.amount + (trimmedExtra?.amount ?? 0));
  } else if (!charge && oldNightsToBill > 0) {
    const result = await tryPrice(from.unit, oldNightsToBill);
    if ('priced' in result) {
      oldRoomToPost = result.priced;
      newOldAmount = totalOf(result.priced);
      if (result.priced.warning) notes.push(`${from.unit.code}: ${result.priced.warning}`);
    } else {
      notes.push(
        `${from.unit.code}'s ${countOf(oldNightsToBill, 'night')} can't be charged: ${result.reason} Fix this before moving, or those nights go unbilled.`,
      );
    }
  }

  if (charge && charges.some(isManuallyPriced)) {
    notes.push(`${from.unit.code} was manually priced. ${toUnit.code} is charged at the rate plan's own price.`);
  }

  // New room.
  let newRoomToPost: PricedRoomCharge | null = null;
  if (isDayTour || nightsLeft > 0) {
    const result = await tryPrice(toUnit, isDayTour ? 1 : nightsLeft);
    if ('priced' in result) {
      newRoomToPost = result.priced;
      if (result.priced.warning) notices.push({ unitCode: toUnit.code, message: result.priced.warning });
    } else {
      notices.push({ unitCode: toUnit.code, message: `Not charged yet — ${result.reason}` });
    }
  } else {
    notices.push({ unitCode: toUnit.code, message: 'Not charged yet — enter its checkout date in Manage rooms.' });
  }
  notes.push(...notices.map((n) => `${n.unitCode}: ${n.message}`));
  const toAmount = newRoomToPost ? totalOf(newRoomToPost) : null;

  return {
    occupiedFrom,
    occupiedTo,
    notices,
    proposal: {
      from: { unitCode: from.unit.code, oldNights: charge && !isDayTour ? charge.qty : null, newNights: oldNightsToBill, oldAmount, newAmount: newOldAmount },
      to: { unitCode: toUnit.code, nights: isDayTour ? null : nightsLeft > 0 ? nightsLeft : null, amount: toAmount },
      isDayTour,
      oldTotal: oldAmount,
      newTotal: roundMoney(newOldAmount + (toAmount ?? 0)),
      notes,
    },
    applyCharges: async (tx, newBookingUnitId, actor) => {
      if (charge && trimmedRoom) {
        await tx.folioCharge.update({ where: { id: charge.id }, data: trimmedRoom });
        if (extraLine && trimmedExtra) await tx.folioCharge.update({ where: { id: extraLine.id }, data: trimmedExtra });
      } else if (needsCorrection) {
        await tx.folioCharge.updateMany({ where: { id: { in: charges.map((c) => c.id) } }, data: { deletedAt: now } });
      }
      const toPost = [
        { priced: oldRoomToPost, sourceId: from.id },
        { priced: newRoomToPost, sourceId: newBookingUnitId },
      ];
      for (const { priced, sourceId } of toPost) {
        if (!priced) continue;
        const { chargeType, description, qty, unitPrice, extraPerson } = priced;
        await createChargeWithExtraPerson(
          tx,
          { bookingId: booking.id, source: 'ROOM', sourceId, ratePlanId, chargeType, description, qty, unitPrice, extraPerson },
          actor,
        );
      }
    },
  };
}

function nightsBetween(from: Date, to: Date): number {
  return Math.round((to.getTime() - from.getTime()) / MS_PER_NIGHT);
}

export function describeRoomMove(p: RoomMoveProposal): string {
  const from = p.isDayTour
    ? `${p.from.unitCode}: day tour charge of ${peso(p.from.oldAmount)} removed.`
    : p.from.oldNights === null
      ? `${p.from.unitCode}: ${countOf(p.from.newNights, 'night')}, ${peso(p.from.newAmount)}.`
      : `${p.from.unitCode}: ${countOf(p.from.oldNights, 'night')} → ${countOf(p.from.newNights, 'night')}, ${peso(p.from.oldAmount)} → ${peso(p.from.newAmount)}.`;
  const to =
    p.to.amount === null
      ? `${p.to.unitCode}: not charged yet.`
      : `${p.to.unitCode}: ${p.to.nights === null ? 'day tour' : countOf(p.to.nights, 'night')}, ${peso(p.to.amount)}.`;
  return `${from} ${to} Room total: ${peso(p.oldTotal)} → ${peso(p.newTotal)}.`;
}

// ————————————————————————————————————————————————————————————
// Payments
// ————————————————————————————————————————————————————————————

function paymentToJson<T extends { amount: unknown }>(payment: T) {
  return { ...payment, amount: Number(payment.amount) };
}

// Spec.md §13 decision 19 (2026-11-06): gathered across every Booking
// row sharing the referenceNo — same `gatherBookingIdsForBilling`
// grouping every other list in this module already uses — rather than
// the single entry-point bookingId alone. A payment recorded while a
// sibling room's billing page was open would otherwise be invisible
// here, the same wrong-attribution gap decision 16 already fixed for
// `listFolioCharges`. `submittedBy`/`verifiedBy` are joined for their
// `fullName` — the UI shows who recorded/verified a payment, not just
// a raw user id.
export async function listPayments(bookingId: string) {
  const booking = await requireBooking(bookingId);
  const bookingIds = await gatherBookingIdsForBilling(booking);
  const payments = await prisma.payment.findMany({
    where: { bookingId: { in: bookingIds }, deletedAt: null },
    include: { submittedBy: { select: { fullName: true } }, verifiedBy: { select: { fullName: true } } },
    orderBy: { createdAt: 'asc' },
  });
  return payments.map(paymentToJson);
}

// Spec.md §13 decision 20 (2026-11-06): the verification queue —
// property-wide, not scoped to a booking, since the point is reviewing
// submitted proof across every booking at once, not opening one
// billing page at a time. A pending non-cash payment is otherwise stuck
// forever: payment:verify is held only by System Admin/Owner/Resort
// Manager/Admin Head, none of whom necessarily have a reason to open
// any one booking's billing page, so the queue is the only reachable
// surface for the action that actually exists to serve it.
export async function listAllPayments(query: ListPaymentsQuery) {
  const payments = await prisma.payment.findMany({
    where: { deletedAt: null, ...(query.status ? { status: query.status } : {}) },
    include: {
      submittedBy: { select: { fullName: true } },
      verifiedBy: { select: { fullName: true } },
      booking: { select: { referenceNo: true, guestName: true } },
    },
    orderBy: { submittedAt: 'asc' },
  });
  return payments.map(paymentToJson);
}

export async function submitPayment(bookingId: string, input: SubmitPaymentInput, actor: BillingActor) {
  await requireBooking(bookingId);
  const payment = await prisma.payment.create({
    data: {
      bookingId,
      amount: input.amount,
      method: input.method,
      referenceNo: input.referenceNo,
      proofFileId: input.proofFileId,
      kind: input.kind,
      submittedById: actor.id,
      submittedAt: new Date(),
    },
  });
  return paymentToJson(payment);
}

// Bidirectional, same shape as remittances' own
// changeRemittanceRequestStatus — VERIFIED can revert to PENDING.
export async function changePaymentStatus(id: string, input: ChangePaymentStatusInput, actor: BillingActor) {
  const existing = await prisma.payment.findFirst({ where: { id, deletedAt: null } });
  if (!existing) {
    throw new ApiError(404, 'NOT_FOUND', 'Payment not found');
  }

  const data: Prisma.PaymentUncheckedUpdateInput = { status: input.toStatus };
  if (input.toStatus === 'REJECTED') {
    if (!input.rejectionReason) {
      throw new ApiError(422, 'VALIDATION_ERROR', 'A rejection reason is required to reject a payment.');
    }
    data.rejectionReason = input.rejectionReason;
    data.verifiedById = actor.id;
    data.verifiedAt = new Date();
  } else if (input.toStatus === 'VERIFIED') {
    data.rejectionReason = null;
    data.verifiedById = actor.id;
    data.verifiedAt = new Date();
  } else {
    data.rejectionReason = null;
    data.verifiedById = null;
    data.verifiedAt = null;
  }

  const payment = await prisma.payment.update({ where: { id }, data });
  return paymentToJson(payment);
}

// Spec.md §13 decision 25 (2026-11-14): cashier-level payment deletion
// — the same "delete is for errors, don't make it hard to delete
// errors" trade-off decision 21 made for a folio charge, applied to
// its own sibling mistake (a misrecorded payment). The line is drawn
// by the equivalent fact: whether any FolioSettlement has already
// drawn against this payment, i.e. whether some issued receipt's own
// totals already depend on it. Never referenced yet: delete outright,
// no reason required — a slip corrected seconds later shouldn't need
// one. Already drawn on: 409, pointing at the real fix (void the
// receipt that drew on it, which — decision 18's incremental model —
// releases the draw automatically) rather than silently invalidating
// an already-issued document's own persisted totals.
export async function deletePayment(id: string, _actor: BillingActor) {
  const existing = await prisma.payment.findFirst({ where: { id, deletedAt: null } });
  if (!existing) {
    throw new ApiError(404, 'NOT_FOUND', 'Payment not found');
  }
  const settlement = await prisma.folioSettlement.findFirst({ where: { paymentId: id, deletedAt: null } });
  if (settlement) {
    throw new ApiError(
      409,
      'ALREADY_SETTLED',
      'This payment has already been drawn into an issued receipt — void that receipt instead of deleting the payment.',
    );
  }
  await prisma.payment.update({ where: { id }, data: { deletedAt: new Date() } });
  return { id };
}

// ————————————————————————————————————————————————————————————
// Receipts
// ————————————————————————————————————————————————————————————

interface ComputedReceiptLine {
  description: string;
  qty: number;
  unitPrice: number;
  amount: number;
  sourceChargeId: string | null;
}

interface ComputedReceiptDeduction {
  type: ReceiptDeductionTypeKey;
  label: string;
  amount: number;
  sourcePaymentId: string | null;
  // Spec.md §13 decision 26 (2026-11-15): when this is a derived
  // DOWNPAYMENT deduction, when the payment it draws on was actually
  // taken — "Payment received (Cash)" alone doesn't answer "what is
  // this?" without opening Payment history. Null for a cashier-typed
  // deduction, which has no payment behind it to date.
  paymentSubmittedAt: string | null;
}

interface ComputedReceiptTotals {
  lines: ComputedReceiptLine[];
  deductions: ComputedReceiptDeduction[];
  grandTotal: number;
  totalDeductions: number;
  totalAmountDue: number;
}

// Cashier-tab plan, spec.md §13 decision 16 (2026-11-05): the real
// running folio — "if the cashier or resto would like to bill a room...
// a bill [is] based on the BOOKING number" (client's own words). Both
// previewReceipt and issueReceipt call this, so a preview can never
// price differently than issuance: every non-voided FolioCharge across
// every Booking row sharing the entry booking's referenceNo
// (gatherBookingIdsForBilling — the same grouping the F&B pull-in
// already uses). `amount` is recomputed from qty*unitPrice here rather
// than trusted from the already-persisted FolioCharge.amount, same
// never-trust-a-stored-total posture as everything else in this file.
//
// Spec.md §13 decision 18 (2026-11-06): reverses decision 16's "every
// receipt is a full snapshot of the whole folio" — a charge already
// referenced by a non-voided Receipt's own ReceiptLine is now excluded,
// the same filter-the-already-claimed-ids-in-JS shape
// listUnsettledChargeToRoomOrders (fnb/service.ts) already uses to
// exclude an already-pulled-in F&B order, rather than a literal SQL
// NOT EXISTS. A charge posted after a receipt is issued appears on the
// *next* receipt only, never re-billed on every one after it; voiding a
// receipt makes its charges available again automatically, since they
// then no longer match any non-voided ReceiptLine — no special-case
// code needed for that reversal.
async function gatherReceiptLines(bookingIds: string[]): Promise<ComputedReceiptLine[]> {
  const charges = await prisma.folioCharge.findMany({
    where: { bookingId: { in: bookingIds }, status: 'POSTED', deletedAt: null },
    orderBy: { postedAt: 'asc' },
  });
  if (charges.length === 0) return [];

  const alreadyReceiptedChargeIds = new Set(
    (
      await prisma.receiptLine.findMany({
        where: {
          sourceChargeId: { in: charges.map((c) => c.id) },
          receipt: { status: { not: 'VOIDED' } },
        },
        select: { sourceChargeId: true },
      })
    ).map((line) => line.sourceChargeId),
  );

  return charges
    .filter((charge) => !alreadyReceiptedChargeIds.has(charge.id))
    .map((charge) => {
      const qty = charge.qty;
      const unitPrice = Number(charge.unitPrice);
      return {
        description: charge.description,
        qty,
        unitPrice,
        amount: roundMoney(qty * unitPrice),
        sourceChargeId: charge.id,
      };
    });
}

// The one place a receipt's totals are computed — grandTotal and
// totalAmountDue are never independent inputs, so a receipt can't be
// persisted with totals that don't reconcile with its own lines: there
// is no code path that accepts a client-submitted total, or a
// client-submitted line, at all — `lines` comes from gatherReceiptLines
// above, never from `input`. `deductions` is already fully built by
// deriveReceiptDeductions below (client-typed plus server-derived
// DOWNPAYMENT draws) by the time this runs — purely a sum, no further
// validation, since deriveReceiptDeductions already guarded against a
// negative total on the client-typed portion before ever computing a
// draw.
function computeReceiptTotals(lines: ComputedReceiptLine[], deductions: ComputedReceiptDeduction[]): ComputedReceiptTotals {
  const grandTotal = sumMoney(lines.map((line) => line.amount));
  const totalDeductions = sumMoney(deductions.map((deduction) => deduction.amount));
  const totalAmountDue = roundMoney(grandTotal - totalDeductions);
  return { lines, deductions, grandTotal, totalDeductions, totalAmountDue };
}

// Spec.md §13 decision 18 (2026-11-06): CASH counts immediately — it is
// the primary record, no proof to check; GCASH/BANK/CARD/OTHER only
// count once a manager has VERIFIED them (payment:verify is held only
// by System Admin/Owner/Resort Manager/Admin Head — a cashier who
// submitted a non-cash payment can't self-verify it). A REJECTED
// payment never counts, cash or not — rejecting one is how a mistaken
// cash entry gets corrected.
function isPaymentEffective(payment: { method: string; status: string }): boolean {
  if (payment.status === 'REJECTED') return false;
  return payment.method === 'CASH' || payment.status === 'VERIFIED';
}

interface AvailablePayment {
  id: string;
  remaining: number;
  submittedAt: Date;
  method: PaymentMethodKey;
}

// What's left of each effective payment that no earlier receipt's
// FolioSettlement has already claimed — FIFO by submittedAt, so an
// older payment is drawn down before a newer one.
async function listAvailableEffectivePayments(bookingIds: string[]): Promise<AvailablePayment[]> {
  const payments = await prisma.payment.findMany({
    where: { bookingId: { in: bookingIds }, deletedAt: null, status: { not: 'REJECTED' } },
    include: { settlements: { where: { deletedAt: null }, select: { amount: true } } },
    orderBy: { submittedAt: 'asc' },
  });
  return payments
    .filter((p) => isPaymentEffective(p))
    .map((p) => {
      const settled = sumMoney(p.settlements.map((s) => Number(s.amount)));
      return { id: p.id, remaining: roundMoney(Number(p.amount) - settled), submittedAt: p.submittedAt, method: p.method as PaymentMethodKey };
    })
    .filter((p) => p.remaining > 0);
}

interface DownpaymentDraw {
  paymentId: string;
  amount: number;
  method: PaymentMethodKey;
  submittedAt: Date;
}

// Pure — no DB access — so preview and issuance can call it identically
// against whatever `listAvailableEffectivePayments` already fetched.
// Draws only up to `amountNeeded`; never force-applies more of a
// payment than a receipt actually needs, which is what leaves an
// overpayment's remainder unclaimed and available to the next receipt.
function deriveDownpaymentDraws(available: AvailablePayment[], amountNeeded: number): DownpaymentDraw[] {
  const draws: DownpaymentDraw[] = [];
  let remainingNeed = amountNeeded;
  for (const payment of available) {
    if (remainingNeed <= 0) break;
    const draw = roundMoney(Math.min(payment.remaining, remainingNeed));
    if (draw <= 0) continue;
    draws.push({ paymentId: payment.id, amount: draw, method: payment.method, submittedAt: payment.submittedAt });
    remainingNeed = roundMoney(remainingNeed - draw);
  }
  return draws;
}

// Spec.md §13 decision 18: DOWNPAYMENT deductions are server-derived,
// never cashier-typed (receiptDeductionInputSchema already rejects one
// in `input.deductions`). Client-typed deductions are validated against
// the grand total first — same DEDUCTIONS_EXCEED_GRAND_TOTAL guard
// decision 16 built, just moved here — before any payment is drawn
// down, so a mistyped discount can never be masked by also drawing on a
// payment.
async function deriveReceiptDeductions(
  bookingIds: string[],
  lines: ComputedReceiptLine[],
  input: ReceiptDraftInput,
): Promise<{ deductions: ComputedReceiptDeduction[]; draws: DownpaymentDraw[]; available: AvailablePayment[] }> {
  const clientDeductions: ComputedReceiptDeduction[] = input.deductions.map((deduction) => ({
    type: deduction.type,
    label: deduction.label,
    amount: roundMoney(deduction.amount),
    sourcePaymentId: deduction.sourcePaymentId ?? null,
    paymentSubmittedAt: null,
  }));

  const grandTotal = sumMoney(lines.map((line) => line.amount));
  const clientDeductionTotal = sumMoney(clientDeductions.map((deduction) => deduction.amount));
  const interimDue = roundMoney(grandTotal - clientDeductionTotal);

  // See computeReceiptTotals's own history: a genuine refund-due case
  // (deductions exceeding what was charged) is a materially different
  // document from an acknowledgement receipt, so it's rejected outright
  // rather than silently persisted a negative amount due.
  if (interimDue < 0) {
    throw new ApiError(
      422,
      'DEDUCTIONS_EXCEED_GRAND_TOTAL',
      `Deductions total ₱${clientDeductionTotal.toFixed(2)}, which exceeds the grand total of ₱${grandTotal.toFixed(2)} by ₱${Math.abs(interimDue).toFixed(2)}. Adjust the deduction amount(s) before issuing.`,
    );
  }

  // Spec.md §13 decision 26 (2026-11-15): `available` is always
  // computed and returned, regardless of `applyAvailableCredit` — the
  // cashier screen shows what credit *could* be drawn on before any of
  // it actually is, the client's own ask ("say how much and from
  // which payment before it's applied"). Only `draws` (and the
  // deduction/FolioSettlement rows they produce) are gated on the
  // flag — a cashier declining it changes what gets applied, never
  // what gets shown.
  const available = await listAvailableEffectivePayments(bookingIds);
  const draws = input.applyAvailableCredit ? deriveDownpaymentDraws(available, interimDue) : [];
  const downpaymentDeductions: ComputedReceiptDeduction[] = draws.map((draw) => ({
    type: 'DOWNPAYMENT',
    label: `Payment received (${PAYMENT_METHOD_LABELS[draw.method]})`,
    amount: draw.amount,
    sourcePaymentId: draw.paymentId,
    paymentSubmittedAt: draw.submittedAt.toISOString(),
  }));

  return { deductions: [...clientDeductions, ...downpaymentDeductions], draws, available };
}

// Spec.md §13 decision 23 (2026-11-14): the breakdown behind the
// balance, not just the final number — the client's own finding was
// that a client-side re-derivation of this same arithmetic (summing
// folioCharges/payments/deductions in BillingPage.tsx) could silently
// drift from what this function actually computes, since it gathers
// sibling bookings, applies the CASH-vs-VERIFIED split, and (via
// chargesTotal/paymentsTotal here) is the one true source for both
// figures. There must be exactly one implementation of this rule;
// everything else — the cashier screen's hero number, its totals
// bridge, the printed receipt — reads from here, never re-sums.
interface FolioBalanceBreakdown {
  chargesTotal: number;
  paymentsTotal: number;
  outstandingBalance: number;
}

// Spec.md §13 decision 18: the whole-account truth, independent of how
// FolioSettlement has attributed any payment to any particular receipt
// — every POSTED FolioCharge across the whole referenceNo group, minus
// every effective Payment under the CASH-is-immediate/others-need-
// VERIFIED split. Used both for the printed receipt's own
// outstandingBalance snapshot and for checkOutUnits's pre-mutation
// balance warning (bookings/service.ts).
async function computeFolioBalance(bookingIds: string[]): Promise<FolioBalanceBreakdown> {
  const [charges, payments] = await Promise.all([
    prisma.folioCharge.findMany({ where: { bookingId: { in: bookingIds }, status: 'POSTED', deletedAt: null } }),
    prisma.payment.findMany({ where: { bookingId: { in: bookingIds }, deletedAt: null, status: { not: 'REJECTED' } } }),
  ]);
  const chargesTotal = sumMoney(charges.map((c) => roundMoney(c.qty * Number(c.unitPrice))));
  const paymentsTotal = sumMoney(payments.filter((p) => isPaymentEffective(p)).map((p) => Number(p.amount)));
  return { chargesTotal, paymentsTotal, outstandingBalance: roundMoney(chargesTotal - paymentsTotal) };
}

// Takes the Booking row itself, not just its id — every caller
// (checkOutUnits included) already has one in hand from its own query,
// and re-fetching it here would be a redundant round trip this
// function has no reason to make.
export async function getFolioOutstandingBalance(entryBooking: { id: string; referenceNo: string }): Promise<number> {
  const bookingIds = await gatherBookingIdsForBilling(entryBooking);
  return (await computeFolioBalance(bookingIds)).outstandingBalance;
}

async function logoSnapshotToJson(logoFileId: string | null) {
  if (!logoFileId) return null;
  const file = await prisma.fileObject.findFirst({ where: { id: logoFileId, deletedAt: null } });
  if (!file) return null;
  return {
    id: file.id,
    filename: file.filename,
    mimeType: file.mimeType,
    url: await getStorageAdapter().getSignedUrl(file.storageKey),
  };
}

// Spec.md §13 decision 25 (2026-11-14): display-only — the cashier
// screen shows what a receipt would be numbered without a cashier ever
// typing or confirming it. A peek, not a reservation: it reads the
// current ReferenceSequence row without incrementing it, so the real
// number (allocated atomically inside issueReceipt's own transaction)
// can differ if another receipt for a different booking under the
// same scope is issued in between — acceptable, since nothing downstream
// trusts this value for anything but display.
async function peekNextBillingNumber(referenceNo: string): Promise<string> {
  const scope = billingNumberScope(referenceNo);
  const existing = await prisma.referenceSequence.findUnique({ where: { scope } });
  return formatBillingNumber(scope, (existing?.seq ?? 0) + 1);
}

export async function previewReceipt(bookingId: string, input: ReceiptDraftInput) {
  const booking = await requireBooking(bookingId);
  const resortIdentity = await getResortIdentityForSnapshot();
  const bookingIds = await gatherBookingIdsForBilling(booking);
  const lines = await gatherReceiptLines(bookingIds);
  const { deductions, available } = await deriveReceiptDeductions(bookingIds, lines, input);
  const totals = computeReceiptTotals(lines, deductions);
  const { chargesTotal, paymentsTotal, outstandingBalance } = await computeFolioBalance(bookingIds);

  // Spec.md §13 decision 23 (2026-11-14): the cashier screen's totals
  // bridge (Charges, less payments, less discounts, equals Amount due)
  // reads these four fields rather than re-deriving them client-side —
  // a second implementation of this arithmetic in the browser is what
  // let the bridge and the printed receipt disagree in the first place.
  // discountsTotal is the cashier-typed deductions only (never the
  // derived DOWNPAYMENT ones, which are already netted out of
  // paymentsTotal above — counting both would double-subtract the same
  // money), and amountDue is outstandingBalance net of those discounts,
  // exactly the number a cashier building this receipt is working
  // toward.
  const discountsTotal = sumMoney(totals.deductions.filter((d) => d.type !== 'DOWNPAYMENT').map((d) => d.amount));
  const amountDue = roundMoney(outstandingBalance - discountsTotal);
  const billingNumberPreview = await peekNextBillingNumber(booking.referenceNo);
  // Spec.md §13 decision 26 (2026-11-15): shown regardless of whether
  // `applyAvailableCredit` actually drew on any of it — "say how much
  // and from which payment before it's applied."
  const availableCredit = available.map((p) => ({
    paymentId: p.id,
    method: p.method,
    amount: p.remaining,
    submittedAt: p.submittedAt.toISOString(),
  }));

  return {
    resort: {
      name: resortIdentity.name,
      address: resortIdentity.address,
      cellNo: resortIdentity.cellNo,
      contactNo: resortIdentity.contactNo,
      website: resortIdentity.website,
      facebookUrl: resortIdentity.facebookUrl,
      logo: await logoSnapshotToJson(resortIdentity.logoFileId),
    },
    guest: {
      name: booking.guestName,
      address: booking.guestAddress,
      contactNo: input.guestContactNo ?? booking.guestPhone,
      email: input.guestEmail ?? booking.guestEmail,
    },
    lines: totals.lines,
    deductions: totals.deductions,
    grandTotal: totals.grandTotal,
    totalDeductions: totals.totalDeductions,
    totalAmountDue: totals.totalAmountDue,
    outstandingBalance,
    chargesTotal,
    paymentsTotal,
    discountsTotal,
    amountDue,
    billingNumberPreview,
    availableCredit,
  };
}

type RawReceiptWithChildren = {
  grandTotal: unknown;
  totalAmountDue: unknown;
  outstandingBalance: unknown;
  logoFileId: string | null;
  resortName: string;
  resortAddress: string;
  resortCellNo: string | null;
  resortContactNo: string | null;
  resortWebsite: string | null;
  resortFacebook: string | null;
  guestName: string;
  guestAddress: string | null;
  guestContactNo: string | null;
  guestEmail: string | null;
  lines: { unitPrice: unknown; amount: unknown; [key: string]: unknown }[];
  deductions: { amount: unknown; [key: string]: unknown }[];
  [key: string]: unknown;
};

// Bug caught live, 2026-11-06: `IssuedReceiptView` (BillingPage.tsx) was
// built against previewReceipt's own nested `resort`/`guest` shape and
// never worked against an actually-issued receipt — this function used
// to spread Receipt's flat snapshot columns (`resortName`,
// `resortAddress`, ...) with only `logo` hoisted to the top, so
// `receipt.resort` was undefined on every real receipt (TypeError:
// Cannot read properties of undefined (reading 'logo')), caught only
// once the client actually opened a past receipt rather than the
// just-issued one a test fixture had hand-built in the preview shape.
// Fixed here, not in the component: one serializer, one shape — the
// flat columns are a storage detail, never a second public contract to
// keep in sync by hand.
async function receiptToJson(receipt: RawReceiptWithChildren) {
  const {
    lines,
    deductions,
    logoFileId,
    grandTotal,
    totalAmountDue,
    outstandingBalance,
    resortName,
    resortAddress,
    resortCellNo,
    resortContactNo,
    resortWebsite,
    resortFacebook,
    guestName,
    guestAddress,
    guestContactNo,
    guestEmail,
    ...rest
  } = receipt;
  return {
    ...rest,
    resort: {
      name: resortName,
      address: resortAddress,
      cellNo: resortCellNo,
      contactNo: resortContactNo,
      website: resortWebsite,
      facebookUrl: resortFacebook,
      logo: await logoSnapshotToJson(logoFileId),
    },
    guest: {
      name: guestName,
      address: guestAddress,
      contactNo: guestContactNo,
      email: guestEmail,
    },
    grandTotal: Number(grandTotal),
    totalAmountDue: Number(totalAmountDue),
    // Spec.md §13 decision 18: the whole-account running balance at
    // issuance — a layout addition to the printed receipt.
    outstandingBalance: Number(outstandingBalance),
    lines: lines.map((line) => ({ ...line, unitPrice: Number(line.unitPrice), amount: Number(line.amount) })),
    deductions: deductions.map((deduction) => ({ ...deduction, amount: Number(deduction.amount) })),
  };
}

// The real reconciliation guard — unlike the removed check that used
// to live in computeReceiptTotals (which compared an expression against
// itself and could never fail), this recomputes from the rows exactly
// as they come back out of `receiptToJson`: after the round trip
// through Postgres's NUMERIC(12,2) columns and Prisma's Decimal
// conversion, not from the pre-insert numbers that went in. A
// serialization or rounding fault introduced anywhere in that path —
// not just a logic bug in computeReceiptTotals — would show up here.
// Same recomputation the test suite's own reconciliation test performs
// independently against the rows passed to `prisma.receipt.create`.
function assertReceiptReconciles(json: {
  grandTotal: number;
  totalAmountDue: number;
  lines: { amount: number }[];
  deductions: { amount: number }[];
}): void {
  const lineSum = sumMoney(json.lines.map((line) => line.amount));
  const deductionSum = sumMoney(json.deductions.map((deduction) => deduction.amount));
  if (lineSum !== json.grandTotal || roundMoney(lineSum - deductionSum) !== json.totalAmountDue) {
    throw new ApiError(
      500,
      'TOTALS_DO_NOT_RECONCILE',
      'Internal error: the persisted receipt totals do not reconcile with its own lines and deductions.',
    );
  }
}

const RECEIPT_INCLUDE = { lines: true, deductions: true } as const;

// Defense in depth, not the primary safeguard: the atomic
// ReferenceSequence upsert (same mechanism referenceNo.ts's
// generateReferenceNo already relies on) means two concurrent issuances
// for the same {typed, date} scope always get distinct seq values —
// this P2002 branch exists for the gap that leaves open regardless (a
// retry after a crash between the two statements, or anything else
// that could reuse an already-committed {scope, seq} pair), so a
// cashier never sees a raw Prisma constraint-violation error: it's
// caught here and the whole allocate+insert pair is retried inside a
// fresh transaction, which re-reads the now-current ReferenceSequence
// row and gets a new seq.
function isUniqueConstraintViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

const MAX_BILLING_NUMBER_ATTEMPTS = 5;

// Corrected 2026-11-05 (spec.md §13.4) — the client caught a design
// error here: this used to compare bookingId, which warns on every
// second room of a legitimate group checked in across more than one
// submission under the same external ID (referenceNo isn't unique —
// see gatherBookingIdsForBilling's own comment). The scope (narrowed to
// just `referenceNo` by decision 28, 2026-11-15 — no date segment) is
// deliberately NOT globally unique across bookings — so this checks
// whether an existing receipt under the same scope belongs to a
// *different external booking*; if so, it's a soft warn (409
// DUPLICATE_BILLING_NUMBER) the caller can bypass by resubmitting with
// confirmDuplicateBillingNumber: true. A same-external-booking match
// (an ordinary reissue, or another room under the same group) now
// correctly never triggers this.
//
// The `OR` with an explicit `externalBookingRef: null` branch is
// deliberate, not redundant with the `not` filter — pinned empirically
// against a real Postgres (spec.md §13.4's own note), not assumed:
// Prisma compiles `{ not: value }` on a nullable column to plain SQL
// `<>`, not `IS DISTINCT FROM`, so a legacy receipt with no
// externalBookingRef yet (pre-backfill) would match neither side of
// that comparison and be invisible to collision detection entirely. An
// unknown (null) row is treated as "flag it," matching how a financial
// collision check should err — toward a false-positive warning a
// cashier clicks through once, never toward silently missing a real
// collision.
async function isDuplicateBillingNumber(scope: string, externalBookingRef: string): Promise<boolean> {
  const collision = await prisma.receipt.findFirst({
    where: {
      billingNumberScope: scope,
      OR: [{ externalBookingRef: { not: externalBookingRef } }, { externalBookingRef: null }],
    },
  });
  return collision !== null;
}

// Client-confirmed design (spec.md §13 decision 13 build plan, gap 4,
// scope narrowed by decision 28, 2026-11-15): the scope (now just
// `booking.referenceNo` — no date segment) is deliberately NOT globally
// unique across bookings — since decision 25 the billing number is
// never cashier-typed, so the only way two receipts land under the
// same scope is two Booking rows sharing the same external reference,
// which is exactly the legitimate "one group, several rooms" case.
// Before issuing, this checks whether an existing receipt under the
// same scope belongs to a *different* booking; if so, it's a soft warn
// (409 DUPLICATE_BILLING_NUMBER) the caller can bypass by resubmitting
// with confirmDuplicateBillingNumber: true (set only after the cashier
// confirms a warning dialog) — a same-booking match (an ordinary
// reissue, or another room under the same group) never triggers this.
export async function issueReceipt(bookingId: string, input: IssueReceiptInput, actor: BillingActor) {
  const booking = await requireBooking(bookingId);
  const resortIdentity = await getResortIdentityForSnapshot();
  const bookingIds = await gatherBookingIdsForBilling(booking);
  const lines = await gatherReceiptLines(bookingIds);
  if (lines.length === 0) {
    throw new ApiError(422, 'NO_CHARGES', 'This folio has no posted charges yet — nothing to issue a receipt for.');
  }
  const { deductions, draws } = await deriveReceiptDeductions(bookingIds, lines, input);
  const totals = computeReceiptTotals(lines, deductions);
  const { outstandingBalance } = await computeFolioBalance(bookingIds);
  // Spec.md §13 decision 25 (2026-11-14): clarifies, rather than
  // reverses, decision 16's "typed from the pre-printed receipt
  // booklet" framing — the client's own words: "80512 is the booking
  // ID that the cashier enters from our external booking app and the
  // same number we use for billing." The typed base was never a
  // second, independent value to transcribe; it was always required to
  // equal booking.referenceNo (the BILLING_NUMBER_MISMATCH check this
  // replaces), so there was nothing for a cashier to meaningfully type
  // here that the system didn't already hold. Computed straight from
  // the booking itself now — no input, no mismatch to guard against.
  const scope = billingNumberScope(booking.referenceNo);

  if (!input.confirmDuplicateBillingNumber) {
    if (await isDuplicateBillingNumber(scope, booking.referenceNo)) {
      throw new ApiError(
        409,
        'DUPLICATE_BILLING_NUMBER',
        'This billing number was already used today for a different booking. Confirm to issue it anyway.',
      );
    }
  }

  for (let attempt = 1; attempt <= MAX_BILLING_NUMBER_ATTEMPTS; attempt++) {
    try {
      // Allocating the sequence and inserting the Receipt in the same
      // transaction means a failed insert (including the P2002 this
      // function retries on) rolls the sequence increment back too —
      // a retry re-reads the pre-attempt ReferenceSequence row rather
      // than burning a number the failed attempt never actually used.
      const receipt = await prisma.$transaction(async (tx) => {
        const { seq } = await tx.referenceSequence.upsert({
          where: { scope },
          update: { seq: { increment: 1 } },
          create: { scope, seq: 1 },
        });
        const created = await tx.receipt.create({
          data: {
            bookingId,
            externalBookingRef: booking.referenceNo,
            billingNumberScope: scope,
            billingSeq: seq,
            billingNumberFull: formatBillingNumber(scope, seq),
            resortName: resortIdentity.name,
            resortAddress: resortIdentity.address,
            resortCellNo: resortIdentity.cellNo,
            resortContactNo: resortIdentity.contactNo,
            resortWebsite: resortIdentity.website,
            resortFacebook: resortIdentity.facebookUrl,
            logoFileId: resortIdentity.logoFileId,
            guestName: booking.guestName,
            guestAddress: booking.guestAddress,
            guestContactNo: input.guestContactNo ?? booking.guestPhone ?? null,
            guestEmail: input.guestEmail ?? booking.guestEmail ?? null,
            checkInDate: input.checkInDate ? new Date(input.checkInDate) : null,
            checkOutDate: input.checkOutDate ? new Date(input.checkOutDate) : null,
            nightsOfStay: input.nightsOfStay ?? null,
            grandTotal: totals.grandTotal,
            totalAmountDue: totals.totalAmountDue,
            outstandingBalance,
            issuedById: actor.id,
            issuedAt: new Date(),
            preparedByName: input.preparedByName,
            lines: { create: totals.lines },
            deductions: { create: totals.deductions },
          },
          include: RECEIPT_INCLUDE,
        });
        // Spec.md §13 decision 18: one FolioSettlement per payment this
        // receipt actually drew on — what lets the same Payment draw
        // down incrementally across several receipts. Created in the
        // same transaction as the Receipt itself, keyed to its own id,
        // so a retry on a billing-number collision can't leave a draw
        // committed against a Receipt that never actually got created.
        for (const draw of draws) {
          await tx.folioSettlement.create({
            data: {
              bookingId,
              paymentId: draw.paymentId,
              receiptId: created.id,
              amount: draw.amount,
              settledById: actor.id,
              settledAt: new Date(),
            },
          });
        }
        // One ReceiptBooking row for the entry-point booking — this
        // stage doesn't yet gather and bill a sibling booking's own
        // room lines (that's Stage D, combined with rate rules' own
        // per-night stage per spec.md §13.3/§13.4); a sibling's F&B
        // charges pulled in via the existing postFolioCharge flow
        // already attach to THIS booking's folio regardless of which
        // Booking row the source FnbOrder itself belongs to, so no
        // second ReceiptBooking row is needed for that case either.
        await tx.receiptBooking.create({ data: { receiptId: created.id, bookingId } });
        return created;
      });
      const json = await receiptToJson(receipt);
      assertReceiptReconciles(json);
      return json;
    } catch (err) {
      if (isUniqueConstraintViolation(err) && attempt < MAX_BILLING_NUMBER_ATTEMPTS) {
        continue;
      }
      if (isUniqueConstraintViolation(err)) {
        throw new ApiError(
          409,
          'BILLING_NUMBER_ALLOCATION_FAILED',
          'Could not allocate a unique billing number after multiple attempts. Please try again.',
        );
      }
      throw err;
    }
  }

  // Unreachable — the loop above always returns or throws — but TypeScript
  // can't see that from a try/catch inside a for loop, so this satisfies
  // the "function must return" check without an `as never` cast.
  throw new ApiError(500, 'UNREACHABLE', 'issueReceipt fell through its retry loop unexpectedly.');
}

// Queries ReceiptBooking, not Receipt.bookingId directly (corrected
// 2026-11-05, spec.md §13.4) — a receipt issued from a different room's
// entry point can still have covered this booking (a group checked in
// across more than one submission under the same external ID), and
// this must show up here too, not just in the entry-point room's own
// history.
export async function listReceiptsForBooking(bookingId: string) {
  const coverage = await prisma.receiptBooking.findMany({
    where: { bookingId },
    include: { receipt: { include: RECEIPT_INCLUDE } },
    orderBy: { receipt: { issuedAt: 'desc' } },
  });
  return Promise.all(coverage.map((c) => receiptToJson(c.receipt)));
}

export async function getReceipt(id: string) {
  const receipt = await prisma.receipt.findFirst({ where: { id }, include: RECEIPT_INCLUDE });
  if (!receipt) {
    throw new ApiError(404, 'NOT_FOUND', 'Receipt not found');
  }
  return receiptToJson(receipt);
}

export async function voidReceipt(id: string, input: VoidReceiptInput, actor: BillingActor) {
  const existing = await prisma.receipt.findFirst({ where: { id } });
  if (!existing) {
    throw new ApiError(404, 'NOT_FOUND', 'Receipt not found');
  }
  if (existing.status === 'VOIDED') {
    throw new ApiError(409, 'ALREADY_VOIDED', 'This receipt is already voided.');
  }
  const receipt = await prisma.receipt.update({
    where: { id },
    data: { status: 'VOIDED', voidedById: actor.id, voidedAt: new Date(), voidReason: input.voidReason },
    include: RECEIPT_INCLUDE,
  });
  return receiptToJson(receipt);
}
