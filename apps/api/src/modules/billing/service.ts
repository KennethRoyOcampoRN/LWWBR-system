import { Prisma } from '@prisma/client';
import {
  BOOKING_STATUSES_NOT_BILLED,
  type BookingStatusKey,
  PAYMENT_METHOD_LABELS,
  type ChargeTypeKey,
  type PaymentMethodKey,
  type ReceiptDeductionTypeKey,
} from '@lwwbr/shared';
import { getStorageAdapter } from '../../adapters/storage/index.js';
import { ApiError } from '../../lib/apiError.js';
import { roundMoney, sumMoney } from '../../lib/money.js';
import { addDays, formatNight, manilaDateKey, nightsOfStay, RESORT_TIMEZONE, resolveManilaDate } from '../../lib/manilaDate.js';
import { prisma } from '../../lib/prisma.js';
import { contactFromReceipt, contactToReceipt, knownGuestContact, withTypedContact } from '../bookings/guestContact.js';
import { billingNumberScope, formatBillingNumber } from '../../lib/receiptNo.js';
import { listUnsettledChargeToRoomOrders } from '../fnb/service.js';
import {
  annotateRatePlanCoverage,
  checkRatePlanMismatch,
  listActiveRatePlans,
  requirePlanCoversRooms,
  suggestFallbackPlan,
} from '../rateplans/service.js';
import { getResortIdentityForSnapshot } from '../settings/service.js';
import { amountOfCharge, inRoomTransaction } from './chargeSync.js';
import { lockBooking, LOGGED, logPayment, requireBookingsNotDeleted, type LogClient } from './deletionLog.js';
import { switchExclusivePlan, switchToExclusive, type ExclusiveChangeInput } from './exclusiveChanges.js';
import { deleteExclusiveCharge, isExclusivePlan, loadExclusiveFolio, overrideExclusiveCharge, releaseExclusiveCharge } from './exclusiveNights.js';
import {
  applySwitch,
  chargeRoomNights,
  detachDeletedCharge,
  loadPricingPlans,
  loadRoomFolios,
  overrideOvernightCharge,
  planSwitchForRoom,
  previewRoomNights,
  releaseOvernightCharge,
  requireSingleCharge,
  switchGapError,
  type RoomFolio,
} from './roomNights.js';
import {
  amountOf,
  createChargeWithExtraPerson,
  isManuallyPriced,
  LATEST_OVERRIDE,
  peso,
  priceDayTour,
  type BillingActor,
  type PricedDayTour,
  type RoomChargeNotice,
} from './roomPricing.js';
import type {
  ChangePaymentStatusInput,
  DeletePaymentInput,
  IssueReceiptInput,
  ReissueReceiptInput,
  ListPaymentsQuery,
  OverrideFolioChargeInput,
  PostFolioChargeInput,
  ReceiptDraftInput,
  SubmitPaymentInput,
  VoidReceiptInput,
} from './schema.js';


async function requireBooking(bookingId: string) {
  const booking = await prisma.booking.findFirst({ where: { id: bookingId, deletedAt: null } });
  if (!booking) {
    throw new ApiError(404, 'NOT_FOUND', 'Booking not found');
  }
  return booking;
}

// Every booking on the same bill as this one: one number is one bill, with
// rooms coming and going under it. referenceNo is not unique, since a group
// can arrive in more than one booking.
//
// A room that has checked out stays on it, charges and payments both
// (decision 93). Leaving it off dropped its charges but kept a payment for
// them made on another room, which read as credit to give back.
//
// A cancelled booking or a no-show is a bill of its own, from its own page
// too. The number is often entered again with the rooms that did arrive
// (decision 94), and one receipt must not hold both.
async function gatherBookingIdsForBilling(entryBooking: { id: string; referenceNo: string; status: string }): Promise<string[]> {
  if (BOOKING_STATUSES_NOT_BILLED.includes(entryBooking.status as BookingStatusKey)) return [entryBooking.id];
  const siblings = await prisma.booking.findMany({
    where: {
      referenceNo: entryBooking.referenceNo,
      deletedAt: null,
      status: { notIn: [...BOOKING_STATUSES_NOT_BILLED] },
    },
    select: { id: true },
  });
  const ids = new Set(siblings.map((b) => b.id));
  ids.add(entryBooking.id);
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

// What charging a room now would post, from the same functions a real
// charge uses (spec.md §13 decision 31). Writes nothing.
export async function previewRoomCharge(
  bookingId: string,
  bookingUnitId: string,
  ratePlanId: string,
  chargeType: ChargeTypeKey = 'OVERNIGHT',
  cashierCheckOutDate?: string,
) {
  if (chargeType === 'OVERNIGHT') {
    return previewRoomNights(bookingId, bookingUnitId, ratePlanId, cashierCheckOutDate);
  }
  const room = await requireChargeableRoom(bookingId, bookingUnitId);
  const priced = await priceDayTour(room.unit, room.pax, ratePlanId);
  const lines = [priced.room, ...(priced.extraPerson ? [priced.extraPerson] : [])].map((l) => ({ ...l, amount: amountOf(l) }));
  return { lines, total: sumMoney(lines.map((l) => l.amount)), nights: [], warning: priced.warning };
}

async function requireChargeableRoom(bookingId: string, bookingUnitId: string) {
  const room = await prisma.bookingUnit.findFirst({
    where: { id: bookingUnitId, bookingId, deletedAt: null },
    include: { unit: { include: { unitType: true } } },
  });
  if (!room) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'sourceId must be an existing room assignment on this booking.');
  }
  return room;
}

// The cashier-facing plan picker: every active plan, annotated with the
// live rooms it has no rate for, plus a suggested fallback. A booking for
// a single day is offered the plan covering that day, since a day tour is
// priced whole; any other stay is offered Standard, because its nights
// find their own plans.
export async function listRatePlanOptionsForBooking(bookingId: string) {
  const booking = await requireBooking(bookingId);
  const liveUnits = await prisma.bookingUnit.findMany({
    where: { bookingId, deletedAt: null, releasedAt: null },
    include: { unit: { include: { unitType: true } } },
  });
  const day = manilaDateKey(booking.arrivalDate);
  const isDayTour = booking.departureDate !== null && manilaDateKey(booking.departureDate) === day;
  const bookingIds = await gatherBookingIdsForBilling(booking);
  const [activePlans, suggestion] = await Promise.all([
    listActiveRatePlans(true),
    suggestFallbackPlan({ bookingIds, dayTourDate: isDayTour ? day : null }),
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

// unitPrice/qty/description are cashier input for every source except
// ROOM — see postFolioChargeSchema's own refinements for why ROOM
// rejects all three outright instead of silently overwriting them.
// amount is always qty*unitPrice computed here, server-side, never
// trusted from the client — same reconciliation principle the receipt
// totals below are built on.
export async function postFolioCharge(bookingId: string, input: PostFolioChargeInput, actor: BillingActor) {
  const booking = await requireBooking(bookingId);

  if (input.source === 'ROOM') {
    // Guaranteed by the schema's own refinements, which don't narrow the
    // type for TypeScript.
    if (!input.sourceId || !input.ratePlanId) {
      throw new ApiError(422, 'VALIDATION_ERROR', 'sourceId and ratePlanId are required for ROOM charges.');
    }
    await requireRoomBilling(booking);
    const { chargeId, warning } =
      input.chargeType === 'DAY_TOUR'
        ? await chargeDayTour(booking, input.sourceId, input.ratePlanId, input.confirmRatePlanMismatch, actor)
        : await chargeRoomNights(bookingId, input.sourceId, input.ratePlanId, input.checkOutDate, actor);
    const charge = await prisma.folioCharge.findUniqueOrThrow({ where: { id: chargeId } });
    return { ...folioChargeToJson(charge), warning };
  }

  if (input.unitPrice === undefined) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'unitPrice is required.');
  }
  if (input.description === undefined) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'description is required.');
  }
  const line = { description: input.description, qty: input.qty ?? 1, unitPrice: input.unitPrice };
  const charge = await prisma.folioCharge.create({
    data: { bookingId, source: input.source, sourceId: input.sourceId, ...line, amount: amountOf(line), postedById: actor.id, postedAt: new Date() },
  });
  return { ...folioChargeToJson(charge), warning: null };
}

// Rooms of an exclusive booking are included in its rate (decision 78).
async function requireRoomBilling(booking: { ratePlanId: string | null }) {
  const plan = booking.ratePlanId ? await prisma.ratePlan.findFirst({ where: { id: booking.ratePlanId } }) : null;
  if (isExclusivePlan(plan)) throw new ApiError(422, 'EXCLUSIVE_BOOKING', 'This is an exclusive booking. Its rooms are included in the exclusive rate and are never charged on their own.');
}

// Day tours are priced whole on one plan, so a group drifting onto two
// plans is still worth a warning here (spec.md §13 decision 29). Overnight
// stays mix plans by design and have no such check.
async function chargeDayTour(
  booking: { id: string; referenceNo: string; status: string },
  bookingUnitId: string,
  ratePlanId: string,
  confirmMismatch: boolean,
  actor: BillingActor,
) {
  if (!confirmMismatch) {
    const { mismatched, lastRatePlanId } = await checkRatePlanMismatch(await gatherBookingIdsForBilling(booking), ratePlanId);
    if (mismatched) {
      const [lastPlan, chosenPlan] = await Promise.all([
        prisma.ratePlan.findFirst({ where: { id: lastRatePlanId! } }),
        prisma.ratePlan.findFirst({ where: { id: ratePlanId } }),
      ]);
      throw new ApiError(
        409,
        'RATE_PLAN_MISMATCH',
        `This booking's other rooms were last charged under "${lastPlan?.name ?? 'a different plan'}" — this charge would use "${chosenPlan?.name ?? 'a different plan'}" instead. Confirm to proceed anyway.`,
      );
    }
  }
  const room = await requireChargeableRoom(booking.id, bookingUnitId);
  const existing = await prisma.folioCharge.findFirst({
    where: { source: 'ROOM', sourceId: bookingUnitId, status: 'POSTED', deletedAt: null },
  });
  if (existing) {
    throw new ApiError(409, 'ALREADY_CHARGED', `${room.unit.code} is already charged. Remove that charge first.`);
  }
  const priced = await priceDayTour(room.unit, room.pax, ratePlanId);
  const charge = await prisma.$transaction((tx) =>
    createChargeWithExtraPerson(
      tx,
      { bookingId: booking.id, source: 'ROOM', sourceId: bookingUnitId, ratePlanId, chargeType: 'DAY_TOUR' },
      priced.room,
      priced.extraPerson,
      actor,
    ),
  );
  return { chargeId: charge.id, warning: priced.warning };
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

// Changes the booking's own rate plan and re-prices its live rooms, all
// or none (spec.md §13 decisions 53, 54, 58). For overnight rooms that
// plan is the fallback: nights a dated plan covers follow that plan, and
// nights a cashier picked or priced stay as set. allNights instead picks
// the new plan for every night.
//
// Released rooms are never touched. Refused outright if a live room is on
// an issued receipt, or if any night or day tour has no rate, so a booking
// is never left half switched. Live rooms with no charge yet are charged.
export async function switchBookingRatePlan(
  bookingId: string,
  newRatePlanId: string,
  actor: BillingActor,
  chargeTypes: Record<string, ChargeTypeKey> = {},
  allNights = false,
  exclusive: ExclusiveChangeInput = { bracket: { kind: 'AUTO' }, confirm: false },
) {
  const booking = await requireBooking(bookingId);
  const newPlan = await prisma.ratePlan.findFirst({ where: { id: newRatePlanId, deletedAt: null, isActive: true } });
  if (!newPlan) {
    throw new ApiError(422, 'RATE_PLAN_INACTIVE', 'This rate plan is no longer active — pick a different one.');
  }

  const wasExclusive = booking.ratePlanId !== null && isExclusivePlan(await prisma.ratePlan.findFirst({ where: { id: booking.ratePlanId } }));
  if (isExclusivePlan(newPlan)) return wasExclusive ? switchExclusivePlan(bookingId, newPlan, allNights, actor) : switchToExclusive(bookingId, newPlan, exclusive, actor);
  if (wasExclusive) {
    const charge = await prisma.folioCharge.findFirst({ where: { bookingId, source: 'EXCLUSIVE', status: 'POSTED', deletedAt: null } });
    if (charge) throw new ApiError(409, 'EXCLUSIVE_CHARGES_POSTED', 'Remove the exclusive charges first, then switch to a room rate.');
  }

  const rooms = await loadRoomFolios({ bookingId, releasedAt: null });
  rooms.forEach(requireSingleCharge);
  const receipted = rooms.find((r) => r.dayTour?.isReceipted || r.charges.some((c) => c.isReceipted));
  if (receipted) {
    throw new ApiError(
      409,
      'ALREADY_RECEIPTED',
      `${receipted.unit.code} is already on a receipt, so the plan was not changed. Void that receipt first, or check the room out.`,
    );
  }

  const isDayTour = (r: RoomFolio) => r.dayTour !== null || (r.charges.length === 0 && chargeTypes[r.id] === 'DAY_TOUR');
  const dayTourRooms = rooms.filter(isDayTour);
  await requirePlanCoversRooms(
    newPlan,
    dayTourRooms.map((r) => ({
      bookingUnitId: r.id,
      unitCode: r.unit.code,
      unitTypeId: r.unit.unitType.id,
      unitTypeName: r.unit.unitType.name,
      chargeType: 'DAY_TOUR',
    })),
    'Switch refused',
  );

  const plans = await loadPricingPlans();
  const results = rooms.filter((r) => !isDayTour(r)).map((r) => planSwitchForRoom(r, newPlan, allNights, plans));
  const failures = results.flatMap((r) => ('gaps' in r ? [r] : []));
  if (failures.length > 0) throw switchGapError(failures);
  const overnight = results.flatMap((r) => ('gaps' in r ? [] : [r]));
  const dayTours: ({ room: RoomFolio } & ReturnType<typeof planDayTourSwitch>)[] = [];
  for (const room of dayTourRooms) {
    dayTours.push({ room, ...planDayTourSwitch(room, newPlan, await priceDayTour(room.unit, room.pax, newPlan.id)) });
  }

  await inRoomTransaction(async (tx) => {
    await tx.booking.update({ where: { id: bookingId }, data: { ratePlanId: newRatePlanId, ...(wasExclusive ? { exclusiveGuests: null } : {}) } });
    if (wasExclusive) await tx.bookingNight.deleteMany({ where: { bookingId } });
    for (const room of overnight) await applySwitch(tx, room, actor);
    for (const { room, lines } of dayTours) {
      const posted = room.dayTour;
      if (!posted) {
        await createChargeWithExtraPerson(
          tx,
          { bookingId, source: 'ROOM', sourceId: room.id, ratePlanId: newPlan.id, chargeType: 'DAY_TOUR' },
          lines.room,
          lines.extra,
          actor,
        );
        continue;
      }
      await tx.folioCharge.update({ where: { id: posted.id }, data: { ...lines.room, amount: amountOf(lines.room), ratePlanId: newPlan.id } });
      if (posted.extra && lines.extra) {
        await tx.folioCharge.update({ where: { id: posted.extra.id }, data: { ...lines.extra, amount: amountOf(lines.extra), ratePlanId: newPlan.id } });
      } else if (posted.extra) {
        await tx.folioCharge.update({ where: { id: posted.extra.id }, data: { deletedAt: new Date() } });
      } else if (lines.extra) {
        await tx.folioCharge.create({
          data: {
            bookingId, source: 'ROOM', sourceId: room.id, parentChargeId: posted.id, ratePlanId: newPlan.id, chargeType: 'DAY_TOUR',
            ...lines.extra, amount: amountOf(lines.extra), postedById: actor.id, postedAt: new Date(),
          },
        });
      }
    }
  });

  const changes = [...overnight.flatMap((r) => (r.change ? [r.change] : [])), ...dayTours.map((d) => d.change)];
  return {
    ratePlanId: newRatePlanId,
    ratePlanName: newPlan.name,
    changes,
    notices: [...overnight, ...dayTours].flatMap((r) => r.notices),
    planNights: overnight.reduce((sum, r) => sum + r.fallbackNights, 0),
    totalNights: overnight.reduce((sum, r) => sum + r.nights, 0),
    oldTotal: sumMoney(changes.map((c) => c.oldAmount)),
    newTotal: sumMoney(changes.map((c) => c.newAmount)),
  };
}

// One day-tour room under the new plan, keeping any typed price.
function planDayTourSwitch(room: RoomFolio, newPlan: { name: string }, priced: PricedDayTour) {
  const posted = room.dayTour;
  const unitCode = room.unit.code;
  const notices: RoomChargeNotice[] = [];
  const roomLine = posted?.isManual ? { ...priced.room, unitPrice: posted.unitPrice } : priced.room;
  if (posted?.isManual) {
    notices.push({
      unitCode,
      message: `Typed price of ${peso(posted.unitPrice)} kept — ${newPlan.name} would charge ${peso(priced.room.unitPrice)}. Press "Use the plan's price" on that charge to change it.`,
    });
  }
  let { extraPerson: extra, warning } = priced;
  if (posted?.extra?.isManual) {
    extra = posted.extra;
    warning = null;
    notices.push({ unitCode, message: `Typed extra-person price of ${peso(posted.extra.unitPrice)} kept. Press "Use the plan's price" on that charge to change it.` });
  }
  if (posted?.extra && !extra) {
    notices.push({ unitCode, message: `Extra-person charge of ${peso(posted.extra.amount)} removed. ${warning ?? 'The guest count is within capacity.'}` });
  } else if (warning) {
    notices.push({ unitCode, message: warning });
  }
  const lines = { room: roomLine, extra: extra && { description: extra.description, qty: extra.qty, unitPrice: extra.unitPrice } };
  return {
    lines,
    notices,
    change: {
      bookingUnitId: room.id,
      unitCode,
      oldAmount: posted ? amountOfCharge(posted) : 0,
      newAmount: roundMoney(amountOf(roomLine) + (extra ? amountOf(extra) : 0)),
      newlyCharged: posted === null,
    },
  };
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
export async function deleteFolioCharge(id: string, actor: BillingActor) {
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
  if (existing.source === 'EXCLUSIVE') {
    await deleteExclusiveCharge(existing, actor);
    return { id };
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
    if (existing.source === 'ROOM' && existing.chargeType === 'OVERNIGHT') await detachDeletedCharge(tx, existing);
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
    throw new ApiError(409, 'ALREADY_VOIDED', "This charge was voided, so its price can't change.");
  }
  if (existing.source === 'EXCLUSIVE') {
    await overrideExclusiveCharge(existing, input.newUnitPrice, input.reason, actor);
    return folioChargeToJson(await prisma.folioCharge.findUniqueOrThrow({ where: { id } }));
  }
  if (existing.source === 'ROOM' && existing.chargeType === 'OVERNIGHT') {
    await overrideOvernightCharge(existing, input.newUnitPrice, input.reason, actor);
    return folioChargeToJson(await prisma.folioCharge.findUniqueOrThrow({ where: { id } }));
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
    include: LATEST_OVERRIDE,
  });
  if (!existing) {
    throw new ApiError(404, 'NOT_FOUND', 'Folio charge not found');
  }
  if (existing.status === 'VOIDED') {
    throw new ApiError(409, 'ALREADY_VOIDED', "This charge was voided, so its price can't change.");
  }
  const isExclusive = existing.source === 'EXCLUSIVE';
  if (!isExclusive && (existing.source !== 'ROOM' || !existing.ratePlanId || !existing.sourceId)) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'Only a room charge has a rate plan price to go back to.');
  }
  if (!isManuallyPriced(existing)) {
    throw new ApiError(409, 'NOT_OVERRIDDEN', 'This charge is already at its rate plan price.');
  }
  if (await isReferencedByAnIssuedReceipt(id)) {
    throw new ApiError(409, 'ALREADY_RECEIPTED', 'This charge is already on an issued receipt — void that receipt first.');
  }
  if (isExclusive || existing.chargeType === 'OVERNIGHT') {
    if (isExclusive) await releaseExclusiveCharge(existing, actor);
    else await releaseOvernightCharge(existing, actor);
    return folioChargeToJson(await prisma.folioCharge.findUniqueOrThrow({ where: { id } }));
  }

  const room = await requireChargeableRoom(existing.bookingId, existing.sourceId!);
  const priced = await priceDayTour(room.unit, room.pax, existing.ratePlanId!);
  const line = existing.parentChargeId ? priced.extraPerson : priced.room;
  if (!line) {
    throw new ApiError(
      422,
      'RATE_PLAN_RATE_MISSING',
      `${priced.warning ?? 'The guest count is now within capacity.'} There is no plan price to go back to — keep the typed price or delete this line.`,
    );
  }

  const amount = amountOf(line);
  const charge = await prisma.$transaction(async (tx) => {
    await tx.folioChargeOverride.create({
      data: {
        folioChargeId: id,
        previousUnitPrice: existing.unitPrice,
        previousAmount: existing.amount,
        newUnitPrice: line.unitPrice,
        newAmount: amount,
        reason: 'Returned to the rate plan price',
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
// A deleted booking keeps its payments, but nobody is asked to verify them.
const ON_A_LIVE_BOOKING = { OR: [{ bookingId: null }, { booking: { deletedAt: null } }] } satisfies Prisma.PaymentWhereInput;

export async function listAllPayments(query: ListPaymentsQuery) {
  const payments = await prisma.payment.findMany({
    where: { deletedAt: null, ...ON_A_LIVE_BOOKING, ...(query.status ? { status: query.status } : {}) },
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
  const booking = await requireBooking(bookingId);
  if (input.kind === 'REFUND' && !input.confirmRefundOverCredit) await assertRefundWithinCredit(booking, input.amount);
  const payment = await prisma.$transaction(async (tx) => {
    await requireBookingsNotDeleted(tx as unknown as LogClient, [bookingId]);
    return tx.payment.create({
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
  });
  return paymentToJson(payment);
}

// Refunding more than the guest has in credit leaves them owing, which is
// sometimes meant (the charge is removed next) and sometimes a typing
// slip, so it needs a confirmation with the numbers.
async function assertRefundWithinCredit(booking: { id: string; referenceNo: string; status: string }, amount: number) {
  const { outstandingBalance: owingBefore, pendingRefundsTotal } = await computeFolioBalance(await gatherBookingIdsForBilling(booking));
  const owingAfter = roundMoney(owingBefore + amount);
  if (owingAfter <= 0) return;
  const pending = pendingRefundsTotal > 0 ? ` (after ${peso(pendingRefundsTotal)} of refunds awaiting verification)` : '';
  const before = owingBefore < 0 ? `has ${peso(-owingBefore)} in credit` : owingBefore > 0 ? `already owes ${peso(owingBefore)}` : 'has no credit';
  throw new ApiError(
    409,
    'REFUND_EXCEEDS_CREDIT',
    `The guest ${before}${pending}. Refunding ${peso(amount)} would leave them owing ${peso(owingAfter)}.`,
  );
}

// Bidirectional, same shape as remittances' own
// changeRemittanceRequestStatus — VERIFIED can revert to PENDING.
export async function changePaymentStatus(id: string, input: ChangePaymentStatusInput, actor: BillingActor) {
  const existing = await prisma.payment.findFirst({ where: { id, deletedAt: null, ...ON_A_LIVE_BOOKING } });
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

  // Taking back a payment a receipt was paid with would leave the guest
  // holding a receipt that disagrees with their account (decision 75).
  if (isPaymentEffective(existing) && !isPaymentEffective({ ...existing, status: input.toStatus })) {
    await requireNotOnReceipt(id, input.toStatus === 'REJECTED' ? 'reject the payment' : 'set the payment back to pending');
  }

  const payment = await prisma.payment.update({ where: { id }, data });
  return paymentToJson(payment);
}

// A payment is used up only by a receipt that still stands. Voiding is how
// a mistaken receipt is corrected, so it gives back everything the receipt
// took: its payments here, its charges by the same filter on ReceiptLine
// (decision 66). Checked when read, so voiding has nothing to clean up.
const standing = (except?: string) => ({ status: { not: 'VOIDED' }, ...(except && { id: { not: except } }) }) satisfies Prisma.ReceiptWhereInput;
const STANDING_SETTLEMENT = { deletedAt: null, receipt: standing() } satisfies Prisma.FolioSettlementWhereInput;

async function requireNotOnReceipt(paymentId: string, action: string, client: Pick<LogClient, 'folioSettlement'> = prisma) {
  const settlements = await client.folioSettlement.findMany({
    where: { paymentId, ...STANDING_SETTLEMENT },
    include: { receipt: { select: { billingNumberFull: true } } },
  });
  if (settlements.length === 0) return;
  const receipts = [...new Set(settlements.map((s) => s.receipt.billingNumberFull))];
  const [many, them] = receipts.length > 1 ? ['receipts', 'those receipts'] : ['receipt', 'that receipt'];
  throw new ApiError(409, 'ALREADY_SETTLED', `This payment is on ${many} ${receipts.join(' and ')}. Void ${them} first, then ${action}.`);
}

// A payment recorded by mistake (decision 25). Refused while a receipt shows
// it. It needs a reason and goes in the deletion log: removing one payment is
// less work than removing a booking, so without this the log on bookings
// would be easy to walk around (decision 96).
export async function deletePayment(id: string, input: DeletePaymentInput, actor: BillingActor) {
  await prisma.$transaction(async (transaction) => {
    const tx = transaction as unknown as LogClient;
    const existing = await tx.payment.findFirst({ where: { id, deletedAt: null } });
    if (existing?.bookingId) await lockBooking(tx, existing.bookingId);
    // Read again under the lock: only one of two people deleting it is logged.
    if (!existing || !(await tx.payment.findFirst({ where: { id, deletedAt: null } }))) throw new ApiError(404, 'NOT_FOUND', 'Payment not found');
    await requireNotOnReceipt(id, 'delete the payment', tx);
    await logPayment(tx, id, { reason: input.reason, note: input.note }, actor);
    await tx.payment.update({ where: { id }, data: { deletedAt: new Date() } });
  }, LOGGED);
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
//
// `except` is a receipt about to be replaced: read as if already voided.
async function gatherReceiptLines(bookingIds: string[], except?: string): Promise<ComputedReceiptLine[]> {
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
          receipt: standing(except),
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
// DOWNPAYMENT draws) by the time this runs — purely a sum. A preview's
// draft may come out negative; findIssueBlocker keeps that from ever
// being issued.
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
//
// Decision 61: refunds differ ON PURPOSE. Do not "align" them with
// payments. Each direction takes the reading that can't lose the resort
// money: a payment isn't counted until it is known to have arrived, a
// refund is counted from the moment it is recorded because the money has
// already left. Waiting for verification would leave the guest a credit
// they no longer have, and a receipt could be paid with it. Rejecting a
// refund is what releases the money back.
function isPaymentEffective(payment: { method: string; status: string; kind: string }): boolean {
  if (payment.status === 'REJECTED') return false;
  return isRefund(payment) || !awaitsVerification(payment);
}

function awaitsVerification(payment: { method: string; status: string }): boolean {
  return payment.method !== 'CASH' && payment.status === 'PENDING';
}

// Payment.amount is always positive; kind says which way the money went.
// Anything that sums payments has to ask this first.
function isRefund(payment: { kind: string }): boolean {
  return payment.kind === 'REFUND';
}

interface AvailablePayment {
  id: string;
  remaining: number;
  submittedAt: Date;
  method: PaymentMethodKey;
}

// What's left of each effective payment that no earlier receipt's
// FolioSettlement has already claimed — FIFO by submittedAt, so an
// older payment is drawn down before a newer one. Money already refunded
// is taken off the newest payments first: a receipt can't be paid with
// money the guest has been given back.
async function listAvailableEffectivePayments(bookingIds: string[], except?: string): Promise<AvailablePayment[]> {
  const payments = await prisma.payment.findMany({
    where: { bookingId: { in: bookingIds }, deletedAt: null, status: { not: 'REJECTED' } },
    include: { settlements: { where: { deletedAt: null, receipt: standing(except) }, select: { amount: true } } },
    orderBy: { submittedAt: 'asc' },
  });
  const effective = payments.filter((p) => isPaymentEffective(p));
  let refunded = sumMoney(effective.filter((p) => isRefund(p)).map((p) => Number(p.amount)));
  const available = effective
    .filter((p) => !isRefund(p))
    .map((p) => {
      const settled = sumMoney(p.settlements.map((s) => Number(s.amount)));
      return { id: p.id, remaining: roundMoney(Number(p.amount) - settled), submittedAt: p.submittedAt, method: p.method as PaymentMethodKey };
    })
    .filter((p) => p.remaining > 0);
  for (const payment of [...available].reverse()) {
    const taken = Math.min(payment.remaining, refunded);
    payment.remaining = roundMoney(payment.remaining - taken);
    refunded = roundMoney(refunded - taken);
  }
  return available.filter((p) => p.remaining > 0);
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

// "Payment received (Cash) 12/27/2026", so two payments can be told apart
// (decision 98). The time follows only when another payment on the same
// receipt has the same date. Saved with the receipt, so it never changes.
function paymentLabel(draw: DownpaymentDraw, draws: DownpaymentDraw[]): string {
  const isDateShared = draws.some((d) => d !== draw && manilaDateKey(d.submittedAt) === manilaDateKey(draw.submittedAt));
  const inManila = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', { timeZone: RESORT_TIMEZONE, ...options }).format(draw.submittedAt);
  const date = inManila({ year: 'numeric', month: 'numeric', day: 'numeric' });
  // Newer Node puts a narrow space before AM.
  const time = inManila({ hour: '2-digit', minute: '2-digit' }).replace(/\s/g, ' ');
  return `Payment received (${PAYMENT_METHOD_LABELS[draw.method]}) ${date}${isDateShared ? ` ${time}` : ''}`;
}

// Spec.md §13 decision 18: DOWNPAYMENT deductions are server-derived,
// never cashier-typed (receiptDeductionInputSchema already rejects one
// in `input.deductions`). Never refuses: a preview has to answer whatever
// the draft looks like, because the account summary comes with it. Whether
// the draft can be issued is findIssueBlocker's question. When typed
// discounts exceed the charges, no payment is drawn, so a mistyped
// discount can't be masked by also drawing on one.
async function deriveReceiptDeductions(
  bookingIds: string[],
  lines: ComputedReceiptLine[],
  input: ReceiptDraftInput,
  except?: string,
): Promise<{ deductions: ComputedReceiptDeduction[]; draws: DownpaymentDraw[]; available: AvailablePayment[] }> {
  const clientDeductions: ComputedReceiptDeduction[] = input.deductions.map((deduction) => ({
    type: deduction.type,
    label: deduction.label,
    amount: roundMoney(deduction.amount),
    sourcePaymentId: deduction.sourcePaymentId ?? null,
  }));

  const grandTotal = sumMoney(lines.map((line) => line.amount));
  const clientDeductionTotal = sumMoney(clientDeductions.map((deduction) => deduction.amount));
  const interimDue = roundMoney(grandTotal - clientDeductionTotal);

  // Spec.md §13 decision 26 (2026-11-15): `available` is always
  // computed and returned, regardless of `applyAvailableCredit` — the
  // cashier screen shows what credit *could* be drawn on before any of
  // it actually is, the client's own ask ("say how much and from
  // which payment before it's applied"). Only `draws` (and the
  // deduction/FolioSettlement rows they produce) are gated on the
  // flag — a cashier declining it changes what gets applied, never
  // what gets shown.
  const available = await listAvailableEffectivePayments(bookingIds, except);
  const draws = input.applyAvailableCredit ? deriveDownpaymentDraws(available, interimDue) : [];
  const downpaymentDeductions: ComputedReceiptDeduction[] = draws.map((draw) => ({
    type: 'DOWNPAYMENT',
    label: paymentLabel(draw, draws),
    amount: draw.amount,
    sourcePaymentId: draw.paymentId,
  }));

  return { deductions: [...clientDeductions, ...downpaymentDeductions], draws, available };
}

interface IssueBlocker {
  code: 'NO_CHARGES' | 'DEDUCTIONS_EXCEED_GRAND_TOTAL';
  message: string;
}

// Why this draft can't be issued as a receipt yet, or null when it can.
// A receipt can't pay out more than it bills; a guest who has paid ahead
// of being charged is in credit, which is a balance, not a receipt.
function findIssueBlocker(lines: ComputedReceiptLine[], deductions: ComputedReceiptDeduction[], chargesTotal: number): IssueBlocker | null {
  if (lines.length === 0) {
    return {
      code: 'NO_CHARGES',
      message:
        chargesTotal > 0
          ? "Every charge is already on a receipt."
          : "Nothing is charged yet, so there is nothing to put on a receipt.",
    };
  }
  const grandTotal = sumMoney(lines.map((line) => line.amount));
  const typed = sumMoney(deductions.filter((d) => d.type !== 'DOWNPAYMENT').map((d) => d.amount));
  if (typed > grandTotal) {
    return {
      code: 'DEDUCTIONS_EXCEED_GRAND_TOTAL',
      message: `A receipt can't be issued yet: discounts of ${peso(typed)} are ${peso(roundMoney(typed - grandTotal))} more than the ${peso(grandTotal)} of charges on it. Add the missing charges or lower the discount.`,
    };
  }
  return null;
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
  // Money in. Refunds are separate, never netted off here.
  paymentsTotal: number;
  // Awaiting a manager's verification, and NOT counted (decision 18).
  pendingPaymentsTotal: number;
  // Cash or verified.
  refundsTotal: number;
  // Awaiting verification, but already counted (decision 61). Not part of
  // refundsTotal.
  pendingRefundsTotal: number;
  // Discounts on receipts that still stand (decision 76). A discount still
  // being typed isn't here: it belongs to the draft until issued.
  discountsGiven: number;
  // Charges minus discounts minus payments plus refunds, never clamped.
  // Negative means the guest has paid ahead and the resort is holding
  // their money.
  outstandingBalance: number;
}

// Spec.md §13 decision 18: the whole-account truth, independent of how
// FolioSettlement has attributed any payment to any particular receipt
// — every POSTED FolioCharge across the whole referenceNo group, minus
// every effective Payment under the CASH-is-immediate/others-need-
// VERIFIED split, plus every refund not rejected (decision 61). Used both for the printed receipt's own
// outstandingBalance snapshot and for checkOutUnits's pre-mutation
// balance warning (bookings/service.ts).
async function computeFolioBalance(bookingIds: string[], except?: string): Promise<FolioBalanceBreakdown> {
  const [charges, payments, discounts] = await Promise.all([
    prisma.folioCharge.findMany({ where: { bookingId: { in: bookingIds }, status: 'POSTED', deletedAt: null } }),
    prisma.payment.findMany({ where: { bookingId: { in: bookingIds }, deletedAt: null, status: { not: 'REJECTED' } } }),
    prisma.receiptDeduction.findMany({
      where: { type: { not: 'DOWNPAYMENT' }, receipt: { bookingId: { in: bookingIds }, ...standing(except) } },
    }),
  ]);
  const discountsGiven = sumMoney(discounts.map((d) => Number(d.amount)));
  const chargesTotal = sumMoney(charges.map((c) => roundMoney(c.qty * Number(c.unitPrice))));
  const total = (rows: typeof payments) => sumMoney(rows.map((p) => Number(p.amount)));
  const received = payments.filter((p) => !isRefund(p));
  const refunds = payments.filter((p) => isRefund(p) && isPaymentEffective(p));
  const paymentsTotal = total(received.filter((p) => isPaymentEffective(p)));
  const refundsTotal = total(refunds.filter((p) => !awaitsVerification(p)));
  const pendingRefundsTotal = total(refunds.filter((p) => awaitsVerification(p)));
  return {
    chargesTotal,
    paymentsTotal,
    refundsTotal,
    pendingPaymentsTotal: total(received.filter((p) => !isPaymentEffective(p))),
    pendingRefundsTotal,
    discountsGiven,
    outstandingBalance: roundMoney(chargesTotal - discountsGiven - paymentsTotal + refundsTotal + pendingRefundsTotal),
  };
}

// Takes the Booking row itself, not just its id — every caller
// (checkOutUnits included) already has one in hand from its own query,
// and re-fetching it here would be a redundant round trip this
// function has no reason to make.
export async function getFolioOutstandingBalance(entryBooking: { id: string; referenceNo: string; status: string }): Promise<number> {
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

interface ReceiptStay {
  // Manila calendar dates, "YYYY-MM-DD".
  checkInDate: string | null;
  checkOutDate: string | null;
  nightsOfStay: number | null;
  // Nights between the two dates when no room was held.
  nightsNotHeld: string[];
}

// The stay a receipt states: first check-in to last check-out across the
// rooms billed together. Nights already charged extend it, so a guest who
// leaves early but pays for every night gets a receipt whose dates agree
// with its lines.
//
// The nights describe the stay; the lines bill the rooms. They are not
// meant to add up: two rooms for the same night is one night (decision 67).
// So this counts the nights on which at least one room was held.
async function deriveStay(booking: { id: string; ratePlanId?: string | null; arrivalDate: Date; departureDate: Date | null }, bookingIds: string[]): Promise<ReceiptStay> {
  // The whole resort is held whatever happens to one room, so an exclusive
  // stay is the booking's own, plus any night already charged.
  const exclusive = booking.ratePlanId ? await loadExclusiveFolio(booking.id) : null;
  if (exclusive) {
    const last = [...exclusive.nights.values()].filter((n) => n.chargeId).map((n) => addDays(n.date, 1));
    const checkOutDate = [exclusive.end, ...last].sort().at(-1)!;
    return { checkInDate: exclusive.start, checkOutDate, nightsOfStay: nightsOfStay(exclusive.start, checkOutDate).length, nightsNotHeld: [] };
  }
  const rooms = await prisma.bookingUnit.findMany({
    where: { bookingId: { in: bookingIds }, deletedAt: null },
    include: { nights: true },
  });
  const starts: string[] = [];
  const ends: string[] = [];
  const held = new Set<string>();
  let openEnded = false;
  for (const room of rooms) {
    const from = room.occupiedFrom ?? booking.arrivalDate;
    // Given up before the stay began: nobody slept there.
    if (room.releasedAt && room.occupiedTo && room.occupiedTo <= from) continue;
    starts.push(manilaDateKey(from));
    if (room.occupiedTo) {
      const to = manilaDateKey(room.occupiedTo);
      ends.push(to);
      for (const night of nightsOfStay(manilaDateKey(from), to)) held.add(night);
    } else if (!room.releasedAt) openEnded = true;
    for (const night of room.nights) {
      if (!night.folioChargeId) continue;
      ends.push(addDays(night.date, 1));
      held.add(night.date);
    }
  }
  const hasRooms = starts.length > 0;
  if (!hasRooms) {
    starts.push(manilaDateKey(booking.arrivalDate));
    if (booking.departureDate) ends.push(manilaDateKey(booking.departureDate));
  }
  const checkInDate = starts.sort()[0]!;
  const checkOutDate = openEnded ? null : (ends.sort().at(-1) ?? null);
  if (!checkOutDate) return { checkInDate, checkOutDate, nightsOfStay: null, nightsNotHeld: [] };
  const span = nightsOfStay(checkInDate, checkOutDate);
  const nightsNotHeld = hasRooms ? span.filter((night) => !held.has(night)) : [];
  return { checkInDate, checkOutDate, nightsOfStay: span.length - nightsNotHeld.length, nightsNotHeld };
}

export async function previewReceipt(bookingId: string, input: ReceiptDraftInput) {
  const booking = await requireBooking(bookingId);
  const resortIdentity = await getResortIdentityForSnapshot();
  const bookingIds = await gatherBookingIdsForBilling(booking);
  const lines = await gatherReceiptLines(bookingIds);
  const { deductions, available } = await deriveReceiptDeductions(bookingIds, lines, input);
  const totals = computeReceiptTotals(lines, deductions);
  const { chargesTotal, paymentsTotal, refundsTotal, pendingPaymentsTotal, pendingRefundsTotal, discountsGiven, outstandingBalance } = await computeFolioBalance(bookingIds);
  const issueBlocker = findIssueBlocker(lines, deductions, chargesTotal);

  // Spec.md §13 decision 23 (2026-11-14): the cashier screen's totals
  // bridge (Charges, less payments, less discounts, equals Amount due)
  // reads these four fields rather than re-deriving them client-side —
  // a second implementation of this arithmetic in the browser is what
  // let the bridge and the printed receipt disagree in the first place.
  // discountsTotal is the discounts already on standing receipts plus the
  // ones on this draft: cashier-typed deductions only (never the
  // derived DOWNPAYMENT ones, which are already netted out of
  // paymentsTotal above — counting both would double-subtract the same
  // money), and amountDue is outstandingBalance net of the draft's,
  // exactly the number a cashier building this receipt is working
  // toward.
  // Discounts the draft can't carry yet are held out of the summary: with
  // nothing to discount, they would read as money owed to the guest.
  const typedDiscounts = sumMoney(totals.deductions.filter((d) => d.type !== 'DOWNPAYMENT').map((d) => d.amount));
  const draftDiscounts = issueBlocker ? 0 : typedDiscounts;
  const discountsTotal = roundMoney(discountsGiven + draftDiscounts);
  const amountDue = roundMoney(outstandingBalance - draftDiscounts);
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
      checkInTime: resortIdentity.checkInTime ?? null,
      checkOutTime: resortIdentity.checkOutTime ?? null,
      logo: await logoSnapshotToJson(resortIdentity.logoFileId),
    },
    guest: {
      name: booking.guestName,
      ...withTypedContact(await knownGuestContact(booking), input.guestContact),
    },
    stay: await deriveStay(booking, bookingIds),
    lines: totals.lines,
    deductions: totals.deductions,
    grandTotal: totals.grandTotal,
    totalDeductions: totals.totalDeductions,
    totalAmountDue: totals.totalAmountDue,
    outstandingBalance,
    chargesTotal,
    paymentsTotal,
    discountsTotal,
    unappliedDiscounts: roundMoney(typedDiscounts - draftDiscounts),
    refundsTotal,
    pendingPaymentsTotal,
    pendingRefundsTotal,
    amountDue,
    issueBlocker,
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
  resortCheckInTime: string | null;
  resortCheckOutTime: string | null;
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
    resortCheckInTime,
    resortCheckOutTime,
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
      checkInTime: resortCheckInTime,
      checkOutTime: resortCheckOutTime,
      logo: await logoSnapshotToJson(logoFileId),
    },
    guest: {
      name: guestName,
      ...contactFromReceipt({ guestAddress, guestContactNo, guestEmail }),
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
export async function issueReceipt(bookingId: string, input: IssueReceiptInput, actor: BillingActor, replaces?: { id: string; bookingIds: string[] }) {
  const booking = await requireBooking(bookingId);
  const resortIdentity = await getResortIdentityForSnapshot();
  const bookingIds = replaces?.bookingIds ?? (await gatherBookingIdsForBilling(booking));
  const lines = await gatherReceiptLines(bookingIds, replaces?.id);
  const { deductions, draws } = await deriveReceiptDeductions(bookingIds, lines, input, replaces?.id);
  const { chargesTotal, outstandingBalance: balanceBefore } = await computeFolioBalance(bookingIds, replaces?.id);
  const blocker = findIssueBlocker(lines, deductions, chargesTotal);
  if (blocker) throw new ApiError(422, blocker.code, blocker.message);
  const stay = await deriveStay(booking, bookingIds);
  // What is left to pay once this receipt's own discounts are given.
  const outstandingBalance = roundMoney(balanceBefore - sumMoney(deductions.filter((d) => d.type !== 'DOWNPAYMENT').map((d) => d.amount)));
  const guestContact = withTypedContact(await knownGuestContact(booking), input.guestContact);
  const typedDate = (typed: string | null | undefined, known: string | null) =>
    typed === undefined ? known && resolveManilaDate(known) : typed && new Date(typed);
  const totals = computeReceiptTotals(lines, deductions);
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
        await requireBookingsNotDeleted(tx as unknown as LogClient, bookingIds);
        const { seq } = await tx.referenceSequence.upsert({
          where: { scope },
          update: { seq: { increment: 1 } },
          create: { scope, seq: 1 },
        });
        if (replaces) {
          // Together with the new one, so the guest is never left with
          // neither. Only one of two people reissuing at once gets here.
          // `update`, not `updateMany`: only that one reaches the audit log.
          try {
            await tx.receipt.update({
              where: { id: replaces.id, status: { not: 'VOIDED' } },
              data: { status: 'VOIDED', voidedById: actor.id, voidedAt: new Date(), voidReasonKey: 'REISSUED_FOR_PAYMENT', voidReason: `Reissued as ${formatBillingNumber(scope, seq)} to show what the guest has paid` },
            });
          } catch (err) {
            if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') throw new ApiError(409, 'ALREADY_VOIDED', 'This receipt is already voided.');
            throw err;
          }
        }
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
            resortCheckInTime: resortIdentity.checkInTime ?? null,
            resortCheckOutTime: resortIdentity.checkOutTime ?? null,
            logoFileId: resortIdentity.logoFileId,
            guestName: booking.guestName,
            ...contactToReceipt(guestContact),
            checkInDate: typedDate(input.checkInDate, stay.checkInDate),
            checkOutDate: typedDate(input.checkOutDate, stay.checkOutDate),
            nightsOfStay: input.nightsOfStay === undefined ? stay.nightsOfStay : input.nightsOfStay,
            // Only true of the booking's own stay, not one a cashier typed.
            nightsNotHeld: [input.checkInDate, input.checkOutDate, input.nightsOfStay].every((typed) => typed === undefined) ? stay.nightsNotHeld : [],
            grandTotal: totals.grandTotal,
            totalAmountDue: totals.totalAmountDue,
            outstandingBalance,
            issuedById: actor.id,
            issuedAt: new Date(),
            preparedByName: input.preparedByName,
            lines: { create: totals.lines },
            deductions: {
              create: totals.deductions.map(({ type, label, amount, sourcePaymentId }) => ({ type, label, amount, sourcePaymentId })),
            },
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
  const [outOfDate, bookingIds] = await Promise.all([findOutOfDateReceipts(bookingId), requireBooking(bookingId).then(gatherBookingIdsForBilling)]);
  return Promise.all(
    coverage.map(async (c) => ({
      ...(await receiptToJson(c.receipt)),
      outOfDate: outOfDate.get(c.receipt.id) ?? null,
      voidCost: c.receipt.status === 'VOIDED' ? null : await costOfVoiding(c.receipt, bookingIds),
    })),
  );
}

interface ReceiptContents {
  lines: { sourceChargeId: string | null; amount: Prisma.Decimal }[];
  deductions: { type: string; label: string; amount: Prisma.Decimal; sourcePaymentId: string | null }[];
}

// Whose charges and payments a receipt holds. A group's receipt can cover a
// booking since cancelled, which gatherBookingIdsForBilling leaves out.
async function readReceiptSources(receipts: ReceiptContents[]) {
  const ids = (list: (string | null)[]) => list.filter((id): id is string => id !== null);
  const [charges, payments] = await Promise.all([
    prisma.folioCharge.findMany({ where: { id: { in: ids(receipts.flatMap((r) => r.lines.map((l) => l.sourceChargeId))) } } }),
    prisma.payment.findMany({ where: { id: { in: ids(receipts.flatMap((r) => r.deductions.map((d) => d.sourcePaymentId))) } } }),
  ]);
  return { charges, payments, bookingIds: [...new Set(ids([...charges, ...payments].map((row) => row.bookingId)))] };
}

export interface CostOfVoiding {
  // Typed for this receipt, so they go with it.
  discounts: { label: string; amount: number }[];
  // On bookings a new receipt from here would no longer cover.
  leftBehind: { bookingId: string; rooms: string[]; status: string; charges: number; payments: number }[];
}

// What a plain void followed by Issue receipt would lose, in silence, that
// reissuing keeps (decision 91). `bookingIds` is what a new receipt covers.
async function costOfVoiding(receipt: ReceiptContents, bookingIds: string[]): Promise<CostOfVoiding> {
  const sources = await readReceiptSources([receipt]);
  const gone = sources.bookingIds.filter((id) => !bookingIds.includes(id));
  const [bookings, units] =
    gone.length === 0
      ? [[], []]
      : await Promise.all([
          prisma.booking.findMany({ where: { id: { in: gone } } }),
          prisma.bookingUnit.findMany({ where: { bookingId: { in: gone } }, include: { unit: true } }),
        ]);
  return {
    discounts: receipt.deductions.filter((d) => d.type !== 'DOWNPAYMENT').map((d) => ({ label: d.label, amount: Number(d.amount) })),
    leftBehind: bookings.map((booking) => {
      const chargeIds = new Map(sources.charges.filter((c) => c.bookingId === booking.id).map((c) => [c.id, c.sourceId]));
      const paymentIds = new Set(sources.payments.filter((p) => p.bookingId === booking.id).map((p) => p.id));
      const held = units.filter((u) => u.bookingId === booking.id);
      // The rooms charged, not one the guest was moved out of.
      const charged = held.filter((u) => [...chargeIds.values()].includes(u.id));
      return {
        bookingId: booking.id,
        rooms: [...new Set((charged.length > 0 ? charged : held).map((u) => u.unit.code))],
        status: booking.status,
        charges: sumMoney(receipt.lines.filter((l) => l.sourceChargeId && chargeIds.has(l.sourceChargeId)).map((l) => Number(l.amount))),
        payments: sumMoney(receipt.deductions.filter((d) => d.sourcePaymentId && paymentIds.has(d.sourcePaymentId)).map((d) => Number(d.amount))),
      };
    }),
  };
}

export interface ReceiptOutOfDate {
  // Paid, but on no receipt although this one still shows money owing.
  notShown: number;
  // Shown as paid here, but since given back to the guest.
  refunded: number;
}

// Which standing receipts no longer say what the guest has paid (decision
// 90). New charges don't count: they go on the next receipt, and so does the
// money that pays for them.
async function findOutOfDateReceipts(bookingId: string): Promise<Map<string, ReceiptOutOfDate>> {
  const read = (ids: string[]) => prisma.receipt.findMany({ where: { bookingId: { in: ids }, ...standing() }, include: { lines: true, deductions: true }, orderBy: { issuedAt: 'asc' } });
  let bookingIds = await gatherBookingIdsForBilling(await requireBooking(bookingId));
  let receipts = await read(bookingIds);
  // A booking since cancelled still paid its share: left out, its payment
  // would look like money given back.
  for (;;) {
    const all = [...new Set([...bookingIds, ...(await readReceiptSources(receipts)).bookingIds])];
    if (all.length === bookingIds.length) break;
    bookingIds = all;
    receipts = await read(bookingIds);
  }
  const [available, payments, unreceipted] = await Promise.all([
    listAvailableEffectivePayments(bookingIds),
    prisma.payment.findMany({ where: { bookingId: { in: bookingIds }, deletedAt: null, status: { not: 'REJECTED' } } }),
    gatherReceiptLines(bookingIds),
  ]);
  const shown = (r: (typeof receipts)[number]) => sumMoney(r.deductions.filter((d) => d.type === 'DOWNPAYMENT').map((d) => Number(d.amount)));
  const effective = payments.filter((p) => isPaymentEffective(p));
  const kept = roundMoney(sumMoney(effective.filter((p) => !isRefund(p)).map((p) => Number(p.amount))) - sumMoney(effective.filter(isRefund).map((p) => Number(p.amount))));
  const found = new Map<string, ReceiptOutOfDate>();

  // Oldest first, the order a receipt draws payments in.
  let spare = roundMoney(sumMoney(available.map((p) => p.remaining)) - sumMoney(unreceipted.map((l) => l.amount)));
  for (const r of receipts) {
    const notShown = roundMoney(Math.min(Number(r.totalAmountDue), spare));
    if (notShown <= 0) continue;
    found.set(r.id, { notShown, refunded: 0 });
    spare = roundMoney(spare - notShown);
  }
  // Newest first: refunds are taken off the latest payments.
  let over = roundMoney(sumMoney(receipts.map(shown)) - kept);
  for (const r of [...receipts].reverse()) {
    const refunded = roundMoney(Math.min(shown(r), over));
    if (refunded <= 0) continue;
    found.set(r.id, { notShown: found.get(r.id)?.notShown ?? 0, refunded });
    over = roundMoney(over - refunded);
  }
  return found;
}

// Voids a receipt that no longer says what the guest has paid and issues its
// replacement, both or neither (decision 90). Asks first, with the numbers,
// because the guest is holding the old copy.
export async function reissueReceipt(id: string, input: ReissueReceiptInput, actor: BillingActor) {
  const old = await prisma.receipt.findFirst({ where: { id }, include: RECEIPT_INCLUDE });
  if (!old) throw new ApiError(404, 'NOT_FOUND', 'Receipt not found');
  if (old.status === 'VOIDED') throw new ApiError(409, 'ALREADY_VOIDED', 'This receipt is already voided.');
  if (!(await findOutOfDateReceipts(old.bookingId)).has(id)) {
    throw new ApiError(409, 'RECEIPT_UP_TO_DATE', 'This receipt already shows everything the guest has paid, so there is nothing to reissue.');
  }
  const booking = await requireBooking(old.bookingId);
  // Every booking the original covered, cancelled since or not.
  const bookingIds = [...new Set([...(await gatherBookingIdsForBilling(booking)), ...(await readReceiptSources([old])).bookingIds])];
  const lines = await gatherReceiptLines(bookingIds, id);
  const carried = new Set(lines.map((l) => l.sourceChargeId));
  const lost = old.lines.filter((l) => l.sourceChargeId && !carried.has(l.sourceChargeId));
  if (lost.length > 0) {
    throw new ApiError(
      409,
      'REISSUE_WOULD_DROP_CHARGES',
      `Nothing was changed. ${lost.map((l) => l.description).join(', ')} would be missing from the new receipt, because it is no longer on the bill.`,
    );
  }
  // Its discounts were typed for these charges, so they come along. Left
  // behind, the guest would be billed more by the replacement.
  const discounts = old.deductions.filter((d) => d.type !== 'DOWNPAYMENT').map((d) => ({ type: d.type, label: d.label, amount: Number(d.amount) }));
  const draft: IssueReceiptInput = { ...input, deductions: [...discounts, ...input.deductions], applyAvailableCredit: true };
  if (input.confirm) return issueReceipt(old.bookingId, draft, actor, { id, bookingIds });

  const { deductions } = await deriveReceiptDeductions(bookingIds, lines, draft, id);
  const { chargesTotal, outstandingBalance } = await computeFolioBalance(bookingIds, id);
  const blocker = findIssueBlocker(lines, deductions, chargesTotal);
  if (blocker) throw new ApiError(422, blocker.code, blocker.message);
  const totals = computeReceiptTotals(lines, deductions);
  const paid = sumMoney(deductions.filter((d) => d.type === 'DOWNPAYMENT').map((d) => d.amount));
  const discount = roundMoney(totals.totalDeductions - paid);
  const onOld = new Set(old.lines.map((l) => l.sourceChargeId));
  const added = lines.filter((l) => !onOld.has(l.sourceChargeId));
  const stay = await deriveStay(booking, bookingIds);
  const dates = (from: Date | string | null | undefined, to: Date | string | null | undefined) =>
    [from, to].map((d) => (d ? formatNight(typeof d === 'string' && d.length === 10 ? d : manilaDateKey(new Date(d))) : 'blank')).join(' to ');
  const oldDates = dates(old.checkInDate, old.checkOutDate);
  const newDates = dates(input.checkInDate === undefined ? stay.checkInDate : input.checkInDate, input.checkOutDate === undefined ? stay.checkOutDate : input.checkOutDate);
  throw new ApiError(409, 'RECEIPT_REISSUE', `${old.billingNumberFull} will be voided and replaced.`, {
    oldNumber: old.billingNumberFull,
    newNumber: await peekNextBillingNumber(booking.referenceNo),
    charges: totals.grandTotal,
    discount,
    paid,
    // What the new receipt will print as its running balance.
    balance: roundMoney(outstandingBalance - discount),
    notes: [
      ...(added.length > 0 ? [`It will also include ${added.map((l) => `${l.description} (${peso(l.amount)})`).join(', ')}, not on a receipt yet.`] : []),
      ...(oldDates !== newDates ? [`The old receipt says ${oldDates}. The new one will say ${newDates}. To print other dates, set them in Dates on receipt first.`] : []),
    ],
  });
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
  // Only the first of two people voiding at once is recorded, so the reason
  // and name on it are never overwritten.
  const receipt = await prisma.receipt
    .update({
      where: { id, status: { not: 'VOIDED' } },
      data: { status: 'VOIDED', voidedById: actor.id, voidedAt: new Date(), voidReasonKey: input.reason, voidReason: input.note || null },
      include: RECEIPT_INCLUDE,
    })
    .catch((err: unknown) => {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') throw new ApiError(409, 'ALREADY_VOIDED', 'This receipt is already voided.');
      throw err;
    });
  return receiptToJson(receipt);
}
