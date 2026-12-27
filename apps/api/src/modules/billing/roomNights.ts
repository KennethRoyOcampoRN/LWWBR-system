import { Prisma } from '@prisma/client';
import { ApiError } from '../../lib/apiError.js';
import { addDays, formatNight, manilaDateKey, nightsOfStay, resolveManilaDate } from '../../lib/manilaDate.js';
import { roundMoney, sumMoney } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import { resolvePlanForNight } from '../rateplans/nightPlans.js';
import {
  amountOf,
  countOf,
  createChargeWithExtraPerson,
  extraPersonLine,
  isManuallyPriced,
  LATEST_OVERRIDE,
  NO_GUEST_COUNT_WARNING,
  peso,
  planSuffix,
  priceDayTour,
  unbilledGuestsWarning,
  type BillingActor,
  type ChargeLine,
  type PricedUnit,
  type RoomChargeNotice,
} from './roomPricing.js';

// Per-night room billing (spec.md §13 decision 58). Every overnight room
// is priced one night at a time. The nights are the truth; the overnight
// FolioCharges are rebuilt from them by syncRoomCharges, one per distinct
// rate, so receipts and balances keep reading FolioCharge alone. Day tours
// have no nights and are handled as single charges.

type Tx = Pick<typeof prisma, 'folioCharge' | 'folioChargeOverride' | 'roomNight' | 'bookingUnit' | 'booking'>;

export interface NightRate {
  date: string;
  ratePlanId: string | null;
  ratePlanName: string | null;
  isPicked: boolean;
  unitPrice: number;
  planUnitPrice: number | null;
  isManual: boolean;
  extraGuests: number;
  extraPersonRate: number | null;
  isExtraManual: boolean;
  reason: string | null;
}

export interface RoomNightState extends NightRate {
  // Null for a night inferred from a charge posted before nights existed.
  rowId: string | null;
  chargeId: string | null;
  isReceipted: boolean;
}

interface PostedCharge {
  id: string;
  ratePlanId: string | null;
  description: string;
  qty: number;
  unitPrice: number;
  amount: number;
  isManual: boolean;
  isReceipted: boolean;
  extra: { id: string; description: string; qty: number; unitPrice: number; amount: number; isManual: boolean } | null;
}

export interface RoomFolio {
  id: string;
  bookingId: string;
  fallbackPlanId: string | null;
  unit: PricedUnit;
  pax: number | null;
  start: string;
  // The room's own checkout date. bookingEnd is the booking-wide one, used
  // only when a cashier charges the room by hand.
  end: string | null;
  bookingEnd: string | null;
  occupiedFrom: Date | null;
  arrivalDate: Date;
  dayTour: PostedCharge | null;
  charges: PostedCharge[];
  nights: Map<string, RoomNightState>;
  // Two charges from before nights existed cover the same nights. Only a
  // person can say which is wrong, so nothing here will change the room
  // until one is deleted.
  isDoubleCharged: boolean;
}

export function amountOfCharge(charge: PostedCharge): number {
  return roundMoney(charge.amount + (charge.extra?.amount ?? 0));
}

export async function loadRoomFolios(where: Prisma.BookingUnitWhereInput): Promise<RoomFolio[]> {
  const rooms = await prisma.bookingUnit.findMany({
    where: { ...where, deletedAt: null },
    include: { unit: { include: { unitType: true } }, booking: true, nights: { include: { ratePlan: { select: { name: true } } } } },
    orderBy: { createdAt: 'asc' },
  });
  if (rooms.length === 0) return [];
  const charges = await prisma.folioCharge.findMany({
    where: { source: 'ROOM', sourceId: { in: rooms.map((r) => r.id) }, status: 'POSTED', deletedAt: null },
    include: { ...LATEST_OVERRIDE, ratePlan: { select: { name: true } } },
    orderBy: { postedAt: 'asc' },
  });
  const receiptedIds = new Set(
    (
      await prisma.receiptLine.findMany({
        where: { sourceChargeId: { in: charges.map((c) => c.id) }, receipt: { status: { not: 'VOIDED' } } },
        select: { sourceChargeId: true },
      })
    ).map((line) => line.sourceChargeId),
  );

  return rooms.map((room) => {
    const own = charges.filter((c) => c.sourceId === room.id);
    const parents = own.filter((c) => c.parentChargeId === null);
    const toPosted = (c: (typeof own)[number]): PostedCharge => {
      const child = own.find((x) => x.parentChargeId === c.id);
      return {
        id: c.id,
        ratePlanId: c.ratePlanId,
        description: c.description,
        qty: c.qty,
        unitPrice: Number(c.unitPrice),
        amount: Number(c.amount),
        isManual: isManuallyPriced(c),
        isReceipted: receiptedIds.has(c.id) || (child !== undefined && receiptedIds.has(child.id)),
        extra: child
          ? { id: child.id, description: child.description, qty: child.qty, unitPrice: Number(child.unitPrice), amount: Number(child.amount), isManual: isManuallyPriced(child) }
          : null,
      };
    };
    const dayTourRow = parents.find((c) => c.chargeType === 'DAY_TOUR');
    const overnight = parents.filter((c) => c.chargeType === 'OVERNIGHT');
    const start = manilaDateKey(room.occupiedFrom ?? room.booking.arrivalDate);
    const posted = overnight.map(toPosted);
    const receiptedCharges = new Set(posted.filter((c) => c.isReceipted).map((c) => c.id));

    let isDoubleCharged = false;
    const nights = new Map<string, RoomNightState>();
    for (const n of room.nights) {
      // A charge deleted some other way no longer covers its nights.
      const chargeId = posted.some((c) => c.id === n.folioChargeId) ? n.folioChargeId : null;
      nights.set(n.date, {
        rowId: n.id,
        date: n.date,
        chargeId,
        isReceipted: chargeId !== null && receiptedCharges.has(chargeId),
        ratePlanId: n.ratePlanId,
        ratePlanName: n.ratePlan?.name ?? null,
        isPicked: n.isPicked,
        unitPrice: Number(n.unitPrice),
        planUnitPrice: n.planUnitPrice === null ? null : Number(n.planUnitPrice),
        isManual: n.isManual,
        extraGuests: n.extraGuests,
        extraPersonRate: n.extraPersonRate === null ? null : Number(n.extraPersonRate),
        isExtraManual: n.isExtraManual,
        reason: n.reason,
      });
    }

    // Charges from before this table existed: one charge for the whole
    // stay, counted from its first day. Its price is taken as it stands,
    // so nothing re-prices until somebody changes something.
    for (const c of posted) {
      if (room.nights.some((n) => n.folioChargeId === c.id)) continue;
      const planName = overnight.find((o) => o.id === c.id)!.ratePlan?.name ?? null;
      let date = start;
      for (let left = c.qty; left > 0; left -= 1, date = addDays(date, 1)) {
        if (nights.get(date)?.chargeId) {
          isDoubleCharged = true;
          continue;
        }
        nights.set(date, {
          rowId: nights.get(date)?.rowId ?? null,
          date,
          chargeId: c.id,
          isReceipted: c.isReceipted,
          ratePlanId: c.ratePlanId,
          ratePlanName: planName,
          isPicked: false,
          unitPrice: c.unitPrice,
          planUnitPrice: null,
          isManual: c.isManual,
          extraGuests: c.extra ? Math.round(c.extra.qty / c.qty) : 0,
          extraPersonRate: c.extra?.unitPrice ?? null,
          isExtraManual: c.extra?.isManual ?? false,
          reason: null,
        });
      }
    }

    return {
      id: room.id,
      bookingId: room.bookingId,
      fallbackPlanId: room.booking.ratePlanId,
      unit: { code: room.unit.code, unitType: room.unit.unitType },
      pax: room.pax,
      start,
      end: room.occupiedTo ? manilaDateKey(room.occupiedTo) : null,
      bookingEnd: room.booking.departureDate ? manilaDateKey(room.booking.departureDate) : null,
      occupiedFrom: room.occupiedFrom,
      arrivalDate: room.booking.arrivalDate,
      dayTour: dayTourRow ? toPosted(dayTourRow) : null,
      charges: posted,
      nights,
      isDoubleCharged,
    };
  });
}

function doubleChargeMessage(room: RoomFolio): string {
  return `${room.unit.code} is charged more than once for the same nights. Delete the extra charge under Current charges first.`;
}

export function requireSingleCharge(room: RoomFolio) {
  if (room.isDoubleCharged) throw new ApiError(409, 'DUPLICATE_ROOM_CHARGE', doubleChargeMessage(room));
}

async function requireRoomFolio(bookingId: string, bookingUnitId: string, allowDoubleCharge = false): Promise<RoomFolio> {
  const [room] = await loadRoomFolios({ id: bookingUnitId, bookingId });
  if (!room) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'sourceId must be an existing room assignment on this booking.');
  }
  if (!allowDoubleCharge) requireSingleCharge(room);
  return room;
}

function sortedNights(room: RoomFolio): RoomNightState[] {
  return [...room.nights.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}

function openNights(room: RoomFolio): RoomNightState[] {
  return sortedNights(room).filter((n) => n.chargeId !== null && !n.isReceipted);
}

// ————————————————————————————————————————————————————————————
// Pricing one night
// ————————————————————————————————————————————————————————————

type PricingPlan = Awaited<ReturnType<typeof loadPricingPlans>>[number];

// Room plans only. An exclusive plan covering a date must never win it for
// a room booking, which it has no rate for (decision 77).
export async function loadPricingPlans() {
  return prisma.ratePlan.findMany({ where: { deletedAt: null, isActive: true, kind: 'ROOM' }, include: { rates: true } });
}

interface PricingRoom {
  unit: PricedUnit;
  pax: number | null;
  fallbackPlanId: string | null;
}

export interface PricedNight extends NightRate {
  tiedWith: string[];
}

interface PricingGap {
  date: string;
  code: 'RATE_PLAN_INACTIVE' | 'RATE_PLAN_RATE_MISSING' | 'RATE_PLAN_REQUIRED';
  planName: string | null;
}

// Prices one night. The plan covering the date wins; failing that, the
// booking's own plan. `choice` carries what a cashier already set for the
// night: a picked plan, a typed price, or both.
//
// A plan with no rate for this room type is a gap, never skipped: falling
// through to the next plan would quietly charge Standard at Christmas.
function priceNight(room: PricingRoom, date: string, plans: PricingPlan[], choice?: NightRate): PricedNight | PricingGap {
  const auto = resolvePlanForNight(plans, date);
  const picked = choice?.isPicked ? choice.ratePlanId : null;
  const plan = picked ? plans.find((p) => p.id === picked) : (auto?.plan ?? plans.find((p) => p.id === room.fallbackPlanId));
  const isManual = choice?.isManual ?? false;
  const rate = plan?.rates.find((r) => r.unitTypeId === room.unit.unitType.id);

  if (!isManual && !plan) {
    return { date, code: picked || room.fallbackPlanId ? 'RATE_PLAN_INACTIVE' : 'RATE_PLAN_REQUIRED', planName: null };
  }
  if (!isManual && !rate) {
    return { date, code: 'RATE_PLAN_RATE_MISSING', planName: plan!.name };
  }

  const planUnitPrice = rate ? Number(rate.rate) : null;
  const overCapacity = room.pax === null ? null : Math.max(0, room.pax - room.unit.unitType.defaultCapacity);
  const extra = choice?.isExtraManual
    ? { extraGuests: choice.extraGuests, extraPersonRate: choice.extraPersonRate, isExtraManual: true }
    : {
        // A cleared guest count means "unknown", not "nobody extra": keep
        // billing whoever this night was already billed for.
        extraGuests: overCapacity ?? choice?.extraGuests ?? 0,
        extraPersonRate: rate?.extraPersonRate == null ? null : Number(rate.extraPersonRate),
        isExtraManual: false,
      };
  return {
    date,
    ratePlanId: plan?.id ?? choice?.ratePlanId ?? null,
    ratePlanName: plan?.name ?? choice?.ratePlanName ?? null,
    isPicked: picked !== null,
    unitPrice: isManual ? choice!.unitPrice : planUnitPrice!,
    planUnitPrice,
    isManual,
    ...extra,
    reason: choice?.reason ?? null,
    tiedWith: picked ? [] : (auto?.tiedWith ?? []),
  };
}

function isGap(result: PricedNight | PricingGap): result is PricingGap {
  return 'code' in result;
}

function priceNights(room: PricingRoom, dates: string[], plans: PricingPlan[], choices?: Map<string, NightRate>) {
  const nights: PricedNight[] = [];
  const gaps: PricingGap[] = [];
  for (const date of dates) {
    const result = priceNight(room, date, plans, choices?.get(date));
    if (isGap(result)) gaps.push(result);
    else nights.push(result);
  }
  return { nights, gaps };
}

function listNights(dates: string[]): string {
  const shown = dates.slice(0, 4).map(formatNight).join('; ');
  return dates.length > 4 ? `${shown}; and ${dates.length - 4} more` : shown;
}

function describeGaps(room: { unit: PricedUnit }, gaps: PricingGap[]): string {
  const byPlan = new Map<string, PricingGap[]>();
  for (const gap of gaps) {
    const key = `${gap.code}|${gap.planName}`;
    byPlan.set(key, [...(byPlan.get(key) ?? []), gap]);
  }
  return [...byPlan.values()]
    .map((group) => {
      const nights = listNights(group.map((g) => g.date));
      const { code, planName } = group[0]!;
      if (code === 'RATE_PLAN_RATE_MISSING') return `"${planName}" has no rate set for ${room.unit.code} (${room.unit.unitType.name}) on ${nights}.`;
      if (code === 'RATE_PLAN_INACTIVE') return `The rate plan for ${nights} is no longer active — pick a different one.`;
      return `No rate plan covers ${nights} — pick one for this booking.`;
    })
    .join(' ');
}

function gapError(gaps: { room: { unit: PricedUnit }; gaps: PricingGap[] }[], suffix = ''): ApiError {
  const message = gaps.map((g) => describeGaps(g.room, g.gaps)).join(' ');
  return new ApiError(422, gaps[0]!.gaps[0]!.code, `${message}${suffix}`);
}

function warningFor(room: PricingRoom, nights: NightRate[]): string | null {
  if (nights.length === 0) return null;
  if (room.pax === null && nights.some((n) => n.extraGuests === 0 && !n.isExtraManual)) return NO_GUEST_COUNT_WARNING;
  const unbilled = nights.filter((n) => n.extraGuests > 0 && n.extraPersonRate === null);
  if (unbilled.length === 0) return null;
  const plans = [...new Set(unbilled.map((n) => n.ratePlanName ?? 'this rate plan'))].join(', ');
  const which = unbilled.length === nights.length ? '' : ` (${listNights(unbilled.map((n) => n.date))})`;
  return `${unbilledGuestsWarning(unbilled[0]!.extraGuests, room.unit, plans)}${which}`;
}

// ————————————————————————————————————————————————————————————
// Nights to charges
// ————————————————————————————————————————————————————————————

interface RateBand<N extends NightRate = NightRate> {
  nights: N[];
  ratePlanId: string | null;
  isManual: boolean;
  isExtraManual: boolean;
  room: ChargeLine;
  extra: ChargeLine | null;
}

// One charge line per distinct rate, never an average: every unit price on
// a receipt is one somebody actually set. The nights of a band need not be
// consecutive.
function groupIntoBands<N extends NightRate>(unit: PricedUnit, nights: N[]): RateBand<N>[] {
  const groups = new Map<string, N[]>();
  for (const n of nights) {
    const key = JSON.stringify([n.ratePlanId, n.unitPrice, n.isManual, n.extraGuests, n.extraPersonRate, n.isExtraManual]);
    groups.set(key, [...(groups.get(key) ?? []), n]);
  }
  return [...groups.values()].map((group) => {
    const n = group[0]!;
    return {
      nights: group,
      ratePlanId: n.ratePlanId,
      isManual: n.isManual,
      isExtraManual: n.isExtraManual,
      room: { description: `${unit.unitType.name} (${unit.code})${planSuffix(n.ratePlanName)}`, qty: group.length, unitPrice: n.unitPrice },
      extra: n.extraGuests > 0 && n.extraPersonRate !== null ? extraPersonLine(n.extraGuests, group.length, unit, n.extraPersonRate) : null,
    };
  });
}

function totalOfNights(unit: PricedUnit, nights: NightRate[]): number {
  return sumMoney(groupIntoBands(unit, nights).flatMap((b) => [amountOf(b.room), b.extra ? amountOf(b.extra) : 0]));
}

function sameRate(a: NightRate, b: NightRate): boolean {
  return (
    a.ratePlanId === b.ratePlanId && a.isPicked === b.isPicked && a.unitPrice === b.unitPrice && a.planUnitPrice === b.planUnitPrice &&
    a.isManual === b.isManual && a.extraGuests === b.extraGuests && a.extraPersonRate === b.extraPersonRate &&
    a.isExtraManual === b.isExtraManual && a.reason === b.reason
  );
}

function nightData(n: NightRate, folioChargeId: string | null) {
  const { ratePlanId, isPicked, unitPrice, planUnitPrice, isManual, extraGuests, extraPersonRate, isExtraManual, reason } = n;
  return { ratePlanId, isPicked, unitPrice, planUnitPrice, isManual, extraGuests, extraPersonRate, isExtraManual, reason, folioChargeId };
}

// The where clause re-checks which charge the night was on when it was
// read, and a new night relies on the unique (room, date) key. Either way
// two people billing the same night at once cannot both succeed.
async function writeNight(tx: Tx, room: RoomFolio, night: NightRate, folioChargeId: string | null) {
  const before = room.nights.get(night.date);
  const data = nightData(night, folioChargeId);
  if (!before?.rowId) {
    await tx.roomNight.create({ data: { bookingUnitId: room.id, date: night.date, ...data } });
  } else if (before.chargeId !== folioChargeId || !sameRate(before, night)) {
    await tx.roomNight.update({ where: { id: before.rowId, folioChargeId: before.chargeId }, data });
  }
}

// Makes a room's unreceipted overnight charges match `desired`, the nights
// that should be charged and not yet receipted. Receipted charges and
// their nights are never touched here. An existing charge is kept for the
// band it shares most nights with, so its history stays attached.
async function syncRoomCharges(tx: Tx, room: RoomFolio, desired: NightRate[], actor: BillingActor) {
  const bands = groupIntoBands(room.unit, [...desired].sort((a, b) => (a.date < b.date ? -1 : 1)));
  const open = new Map(room.charges.filter((c) => !c.isReceipted).map((c) => [c.id, c]));
  const shared = (band: RateBand, chargeId: string) => band.nights.filter((n) => room.nights.get(n.date)?.chargeId === chargeId).length;
  const matches = new Map<RateBand, PostedCharge>();
  const pairs = bands
    .flatMap((band) => [...open.values()].map((charge) => ({ band, charge, nights: shared(band, charge.id) })))
    .filter((p) => p.nights > 0)
    .sort((a, b) => b.nights - a.nights);
  for (const { band, charge } of pairs) {
    if (matches.has(band) || !open.has(charge.id)) continue;
    matches.set(band, charge);
    open.delete(charge.id);
  }

  const now = new Date();
  // Receipts list charges by posting time: rates in the order they are
  // slept, each extra-person line right under its room line.
  let tick = now.getTime();
  const nextPostedAt = () => new Date(tick++);
  const recordPrice = (
    folioChargeId: string,
    previous: { unitPrice: number; amount: number },
    next: ChargeLine,
    release: boolean,
    reason: string,
  ) =>
    tx.folioChargeOverride.create({
      data: {
        folioChargeId,
        previousUnitPrice: previous.unitPrice,
        previousAmount: previous.amount,
        newUnitPrice: next.unitPrice,
        newAmount: amountOf(next),
        reason,
        releasedToPlan: release,
        overriddenById: actor.id,
        overriddenAt: now,
      },
    });

  const written: { band: RateBand; chargeId: string }[] = [];
  for (const band of bands) {
    const match = matches.get(band);
    const amount = amountOf(band.room);
    const planName = band.nights[0]!.ratePlanName ?? 'rate plan';
    const reason = [...new Set(band.nights.flatMap((n) => n.reason ?? []))].join('; ') || 'Price set by the cashier';
    let chargeId: string;
    if (match) {
      chargeId = match.id;
      const changed =
        match.qty !== band.room.qty || match.unitPrice !== band.room.unitPrice || match.description !== band.room.description || match.ratePlanId !== band.ratePlanId;
      if (changed) {
        await tx.folioCharge.update({ where: { id: match.id }, data: { ...band.room, amount, ratePlanId: band.ratePlanId } });
      }
      const typedNow = band.isManual ? band.nights.find((n) => !room.nights.get(n.date)?.isManual) : undefined;
      if (band.isManual ? typedNow || match.unitPrice !== band.room.unitPrice : match.isManual) {
        // A night joining an existing typed price still replaced its own.
        const planPrice = typedNow?.planUnitPrice ?? match.unitPrice;
        const previous = match.isManual && typedNow ? { unitPrice: planPrice, amount: roundMoney(planPrice * band.room.qty) } : match;
        await recordPrice(match.id, previous, band.room, !band.isManual, band.isManual ? reason : `Returned to the ${planName} price`);
      }
    } else {
      const base = { bookingId: room.bookingId, source: 'ROOM' as const, sourceId: room.id, ratePlanId: band.ratePlanId, chargeType: 'OVERNIGHT' as const };
      chargeId = (await createChargeWithExtraPerson(tx, base, band.room, null, actor, nextPostedAt())).id;
      if (band.isManual) {
        const planPrice = band.nights[0]!.planUnitPrice ?? band.room.unitPrice;
        await recordPrice(chargeId, { unitPrice: planPrice, amount: roundMoney(planPrice * band.room.qty) }, band.room, false, reason);
      }
    }

    const before = match?.extra ?? null;
    if (band.extra && before) {
      if (before.qty !== band.extra.qty || before.unitPrice !== band.extra.unitPrice || before.description !== band.extra.description || match!.ratePlanId !== band.ratePlanId) {
        await tx.folioCharge.update({ where: { id: before.id }, data: { ...band.extra, amount: amountOf(band.extra), ratePlanId: band.ratePlanId } });
      }
      if (band.isExtraManual ? !before.isManual || before.unitPrice !== band.extra.unitPrice : before.isManual) {
        await recordPrice(before.id, before, band.extra, !band.isExtraManual, band.isExtraManual ? reason : `Returned to the ${planName} price`);
      }
    } else if (band.extra) {
      const line = await tx.folioCharge.create({
        data: {
          bookingId: room.bookingId, source: 'ROOM', sourceId: room.id, parentChargeId: chargeId, ratePlanId: band.ratePlanId, chargeType: 'OVERNIGHT',
          ...band.extra, amount: amountOf(band.extra), postedById: actor.id, postedAt: nextPostedAt(),
        },
      });
      if (band.isExtraManual) {
        await recordPrice(line.id, { unitPrice: band.extra.unitPrice, amount: amountOf(band.extra) }, band.extra, false, reason);
      }
    } else if (before) {
      await tx.folioCharge.update({ where: { id: before.id }, data: { deletedAt: now } });
    }

    for (const night of band.nights) await writeNight(tx, room, night, chargeId);
    written.push({ band, chargeId });
  }

  for (const leftover of open.values()) {
    // Its nights joined another charge at the plan's price.
    const released = leftover.isManual ? desired.find((n) => room.nights.get(n.date)?.chargeId === leftover.id && !n.isManual) : undefined;
    if (released) {
      const line = { description: leftover.description, qty: leftover.qty, unitPrice: released.unitPrice };
      await recordPrice(leftover.id, leftover, line, true, `Returned to the ${released.ratePlanName ?? 'rate plan'} price`);
    }
    await tx.folioCharge.update({ where: { id: leftover.id }, data: { deletedAt: now } });
    if (leftover.extra) await tx.folioCharge.update({ where: { id: leftover.extra.id }, data: { deletedAt: now } });
  }
  return written;
}

async function deleteNights(tx: Tx, nights: RoomNightState[]) {
  for (const n of nights) {
    if (n.rowId) await tx.roomNight.delete({ where: { id: n.rowId } });
  }
}

// Takes nights off their charge but keeps what a cashier chose for them,
// so charging the room again doesn't silently drop an agreed price.
async function unchargeNights(tx: Tx, room: RoomFolio, nights: RoomNightState[]) {
  for (const n of nights) {
    if (!n.rowId) continue;
    if (n.isPicked || n.isManual || n.isExtraManual) await writeNight(tx, room, n, null);
    else await tx.roomNight.delete({ where: { id: n.rowId } });
  }
}

export async function inRoomTransaction<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
  try {
    return await prisma.$transaction((tx) => work(tx as Tx));
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === 'P2002' || error.code === 'P2025')) {
      throw new ApiError(409, 'CHARGES_CHANGED', "Someone else just changed this room's charges. Reload the page and try again.");
    }
    throw error;
  }
}

// ————————————————————————————————————————————————————————————
// Charging and previewing a room
// ————————————————————————————————————————————————————————————

function nightsToCharge(room: RoomFolio, typedCheckOut?: string): string[] {
  // A date the cashier typed for this room beats the booking-wide
  // departure date, which may have passed for a guest staying on.
  const end = room.end ?? typedCheckOut ?? room.bookingEnd;
  if (!end) {
    throw new ApiError(
      422,
      'ROOM_CHECKOUT_DATE_REQUIRED',
      'This room has no checkout date on file (a walk-up booking never collects one) — supply one to price this charge.',
    );
  }
  const dates = nightsOfStay(room.start, end);
  if (dates.length === 0) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'Check-out must be after check-in to price a room charge.');
  }
  return dates.filter((d) => !room.nights.get(d)?.chargeId);
}

export async function chargeRoomNights(bookingId: string, bookingUnitId: string, fallbackPlanId: string, typedCheckOut: string | undefined, actor: BillingActor) {
  const room = { ...(await requireRoomFolio(bookingId, bookingUnitId)), fallbackPlanId };
  if (room.dayTour) {
    throw new ApiError(409, 'ALREADY_CHARGED', `${room.unit.code} is already charged as a day tour. Revert that charge first.`);
  }
  const dates = nightsToCharge(room, typedCheckOut);
  if (dates.length === 0) {
    throw new ApiError(409, 'ALREADY_CHARGED', `Every night of ${room.unit.code}'s stay is already charged.`);
  }
  const { nights, gaps } = priceNights(room, dates, await loadPricingPlans(), room.nights);
  if (gaps.length > 0) throw gapError([{ room, gaps }]);

  const chargeId = await inRoomTransaction(async (tx) => {
    if (!room.occupiedFrom || !room.end) {
      const end = room.end ?? typedCheckOut ?? room.bookingEnd!;
      await tx.bookingUnit.update({
        where: { id: room.id },
        data: { occupiedFrom: room.occupiedFrom ?? room.arrivalDate, occupiedTo: resolveManilaDate(end) },
      });
    }
    const written = await syncRoomCharges(tx, room, [...openNights(room), ...nights], actor);
    return written.find((w) => w.band.nights.some((n) => n.date === dates[0]))!.chargeId;
  });
  return { chargeId, warning: warningFor(room, nights) };
}

export interface RoomPreviewLine extends ChargeLine {
  amount: number;
}

function previewLines(unit: PricedUnit, nights: NightRate[]): RoomPreviewLine[] {
  return groupIntoBands(unit, nights)
    .flatMap((b) => (b.extra ? [b.room, b.extra] : [b.room]))
    .map((line) => ({ ...line, amount: amountOf(line) }));
}

// What charging this room now would post. Writes nothing.
export async function previewRoomNights(bookingId: string, bookingUnitId: string, fallbackPlanId: string, typedCheckOut?: string) {
  const room = { ...(await requireRoomFolio(bookingId, bookingUnitId)), fallbackPlanId };
  const { nights, gaps } = priceNights(room, nightsToCharge(room, typedCheckOut), await loadPricingPlans(), room.nights);
  if (gaps.length > 0) throw gapError([{ room, gaps }]);
  const lines = previewLines(room.unit, nights);
  return { lines, total: sumMoney(lines.map((l) => l.amount)), nights, warning: warningFor(room, nights) };
}

// All-or-nothing check for rooms that don't exist yet: a group booking is
// refused before anything is written if any night of any room has no rate.
export async function requireNightsPriceable(
  rooms: { unit: PricedUnit; pax: number | null }[],
  fallbackPlanId: string,
  checkIn: string,
  checkOut: string,
) {
  const plans = await loadPricingPlans();
  const failures = rooms.flatMap((r) => {
    const room = { ...r, fallbackPlanId };
    const { gaps } = priceNights(room, nightsOfStay(checkIn, checkOut), plans);
    return gaps.length > 0 ? [{ room, gaps }] : [];
  });
  if (failures.length > 0) {
    throw gapError(
      failures,
      ' Booking refused — set the missing rate(s) first, or create the booking with no rate plan and pick a plan for those nights in Billing.',
    );
  }
}

export interface RoomNightView extends NightRate {
  status: 'charged' | 'receipted' | 'uncharged';
  tiedWith: string[];
}

export interface RoomNightsView {
  bookingUnitId: string;
  isDayTour: boolean;
  isReceipted: boolean;
  // Every night of the stay, or only the charged ones when the room has no
  // checkout date yet.
  nights: RoomNightView[];
  unpriced: { date: string; reason: string }[];
  chargedNights: number;
  totalNights: number | null;
  chargedAmount: number;
  problem: string | null;
}

// The billing page's per-room view. An uncharged night shows what it would
// cost, priced by the same function a real charge uses.
export async function listRoomNights(bookingId: string): Promise<RoomNightsView[]> {
  const [rooms, plans] = await Promise.all([loadRoomFolios({ bookingId, releasedAt: null }), loadPricingPlans()]);
  return rooms.map((room) => {
    if (room.dayTour) {
      return {
        bookingUnitId: room.id, isDayTour: true, isReceipted: room.dayTour.isReceipted, nights: [], unpriced: [],
        chargedNights: 0, totalNights: null, chargedAmount: amountOfCharge(room.dayTour), problem: null,
      };
    }
    const charged = sortedNights(room).filter((n) => n.chargeId !== null);
    const stay = room.end ? nightsOfStay(room.start, room.end) : [];
    const { nights: open, gaps } = priceNights(room, stay.filter((d) => !room.nights.get(d)?.chargeId), plans, room.nights);
    const nights: RoomNightView[] = [
      ...charged.map(({ rowId: _row, chargeId: _charge, isReceipted, ...n }) => ({
        ...n,
        status: isReceipted ? ('receipted' as const) : ('charged' as const),
        tiedWith: n.isPicked || n.isManual ? [] : (resolvePlanForNight(plans, n.date)?.tiedWith ?? []),
      })),
      ...open.map((n) => ({ ...n, status: 'uncharged' as const })),
    ].sort((a, b) => (a.date < b.date ? -1 : 1));
    return {
      bookingUnitId: room.id,
      isDayTour: false,
      isReceipted: charged.length > 0 && charged.every((n) => n.isReceipted),
      nights,
      unpriced: gaps.map((g) => ({ date: g.date, reason: describeGaps(room, [g]) })),
      chargedNights: charged.length,
      totalNights: room.end ? stay.length : null,
      chargedAmount: sumMoney(room.charges.map(amountOfCharge)),
      problem: room.isDoubleCharged ? doubleChargeMessage(room) : null,
    };
  });
}

// ————————————————————————————————————————————————————————————
// Changing one night
// ————————————————————————————————————————————————————————————

export type NightChange =
  | { kind: 'PLAN'; ratePlanId: string }
  | { kind: 'PRICE'; unitPrice: number; reason: string }
  // Back to whatever plan covers the date, dropping a picked plan, a typed
  // price and a changed extra-person line alike.
  | { kind: 'AUTO' };

export async function setNightRate(bookingId: string, bookingUnitId: string, date: string, change: NightChange, actor: BillingActor) {
  const room = await requireRoomFolio(bookingId, bookingUnitId);
  const current = room.nights.get(date);
  const stay = room.end ? nightsOfStay(room.start, room.end) : [];
  if (room.dayTour || (!current?.chargeId && !stay.includes(date))) {
    throw new ApiError(422, 'VALIDATION_ERROR', `${formatNight(date)} is not a night of ${room.unit.code}'s stay.`);
  }
  if (current?.isReceipted) {
    throw new ApiError(409, 'ALREADY_RECEIPTED', `${formatNight(date)} is already on an issued receipt — void that receipt first.`);
  }

  const blank: NightRate = {
    date, ratePlanId: null, ratePlanName: null, isPicked: false, unitPrice: 0, planUnitPrice: null, isManual: false,
    extraGuests: 0, extraPersonRate: null, isExtraManual: false, reason: null,
  };
  // Who is billed as extra survives a change of rate when the guest count
  // is no longer on file.
  const kept: NightRate = current ?? blank;
  const choice: NightRate =
    change.kind === 'PLAN'
      ? { ...kept, isPicked: true, ratePlanId: change.ratePlanId, isManual: false, reason: null }
      : change.kind === 'PRICE'
        ? { ...kept, isManual: true, unitPrice: change.unitPrice, reason: change.reason }
        : { ...kept, isPicked: false, isManual: false, isExtraManual: false, extraGuests: kept.isExtraManual ? 0 : kept.extraGuests, reason: null };
  const priced = priceNight(room, date, await loadPricingPlans(), choice);
  if (isGap(priced)) throw gapError([{ room, gaps: [priced] }]);

  await inRoomTransaction(async (tx) => {
    if (current?.chargeId) {
      await syncRoomCharges(tx, room, openNights(room).map((n) => (n.date === date ? priced : n)), actor);
    } else if (change.kind === 'AUTO') {
      if (current?.rowId) await tx.roomNight.delete({ where: { id: current.rowId } });
    } else {
      await writeNight(tx, room, priced, null);
    }
  });
}

// Every unreceipted overnight charge of a room at once: a stay on two
// rates is two charges, and reverting one would leave it half billed.
export async function revertRoomCharges(bookingId: string, bookingUnitId: string) {
  const room = await requireRoomFolio(bookingId, bookingUnitId, true);
  const charges = [...room.charges, ...(room.dayTour ? [room.dayTour] : [])].filter((c) => !c.isReceipted);
  if (charges.length === 0) {
    throw new ApiError(409, 'ALREADY_RECEIPTED', `${room.unit.code} has no charge that can be reverted. A receipted charge needs its receipt voided first.`);
  }
  await inRoomTransaction(async (tx) => {
    await unchargeNights(tx, room, openNights(room));
    const deletedAt = new Date();
    for (const c of charges) {
      await tx.folioCharge.update({ where: { id: c.id }, data: { deletedAt } });
      if (c.extra) await tx.folioCharge.update({ where: { id: c.extra.id }, data: { deletedAt } });
    }
  });
}

// ————————————————————————————————————————————————————————————
// Changing one overnight charge line
// ————————————————————————————————————————————————————————————

async function loadChargedRoom(charge: { bookingId: string; sourceId: string | null; parentChargeId: string | null; id: string }) {
  const room = await requireRoomFolio(charge.bookingId, charge.sourceId ?? '');
  const parentId = charge.parentChargeId ?? charge.id;
  const nights = openNights(room);
  if (!nights.some((n) => n.chargeId === parentId)) {
    throw new ApiError(409, 'ALREADY_RECEIPTED', 'This charge is already on an issued receipt — void that receipt first.');
  }
  return { room, nights, isInCharge: (n: RoomNightState) => n.chargeId === parentId };
}

// A typed price on a charge line is a typed price on each of its nights.
export async function overrideOvernightCharge(
  charge: { id: string; bookingId: string; sourceId: string | null; parentChargeId: string | null },
  unitPrice: number,
  reason: string,
  actor: BillingActor,
) {
  const { room, nights, isInCharge } = await loadChargedRoom(charge);
  const desired = nights.map((n) => {
    if (!isInCharge(n)) return n;
    return charge.parentChargeId
      ? { ...n, extraPersonRate: unitPrice, isExtraManual: true, reason }
      : { ...n, unitPrice, isManual: true, planUnitPrice: n.isManual ? n.planUnitPrice : n.unitPrice, reason };
  });
  await inRoomTransaction((tx) => syncRoomCharges(tx, room, desired, actor));
}

export async function releaseOvernightCharge(
  charge: { id: string; bookingId: string; sourceId: string | null; parentChargeId: string | null; ratePlanId: string | null },
  actor: BillingActor,
) {
  const { room, nights, isInCharge } = await loadChargedRoom(charge);
  const plans = await loadPricingPlans();
  const pricingRoom = { ...room, fallbackPlanId: room.fallbackPlanId ?? charge.ratePlanId };
  const gaps: PricingGap[] = [];
  const desired = nights.map((n) => {
    if (!isInCharge(n)) return n;
    const choice = charge.parentChargeId ? { ...n, isExtraManual: false } : { ...n, isManual: false, reason: null };
    const priced = priceNight(pricingRoom, n.date, plans, choice);
    if (isGap(priced)) {
      gaps.push(priced);
      return n;
    }
    // Only the line that was asked about changes.
    return charge.parentChargeId
      ? { ...n, extraGuests: priced.extraGuests, extraPersonRate: priced.extraPersonRate, isExtraManual: false }
      : { ...priced, extraGuests: n.extraGuests, extraPersonRate: n.extraPersonRate, isExtraManual: n.isExtraManual };
  });
  if (gaps.length > 0) throw gapError([{ room, gaps }], ' There is no plan price to go back to.');
  if (charge.parentChargeId && desired.filter((_, i) => isInCharge(nights[i]!)).some((n) => n.extraGuests === 0 || n.extraPersonRate === null)) {
    const warning = warningFor(room, desired.filter((_, i) => isInCharge(nights[i]!)));
    throw new ApiError(
      422,
      'RATE_PLAN_RATE_MISSING',
      `${warning ?? 'The guest count is now within capacity.'} There is no plan price to go back to — keep the manual price or delete this line.`,
    );
  }
  await inRoomTransaction((tx) => syncRoomCharges(tx, room, desired, actor));
}

// Called inside deleteFolioCharge's own transaction, so a deleted line and
// its nights can't disagree. Deleting an extra-person line is remembered
// on its nights: the next change to the room must not bring it back.
export async function detachDeletedCharge(tx: Pick<typeof prisma, 'roomNight'>, charge: { id: string; parentChargeId: string | null }) {
  const rows = await tx.roomNight.findMany({ where: { folioChargeId: charge.parentChargeId ?? charge.id } });
  for (const row of rows) {
    if (charge.parentChargeId) {
      await tx.roomNight.update({ where: { id: row.id }, data: { extraGuests: 0, extraPersonRate: null, isExtraManual: true } });
    } else if (row.isPicked || row.isManual || row.isExtraManual) {
      await tx.roomNight.update({ where: { id: row.id }, data: { folioChargeId: null } });
    } else {
      await tx.roomNight.delete({ where: { id: row.id } });
    }
  }
}

// ————————————————————————————————————————————————————————————
// Switching the booking's plan
// ————————————————————————————————————————————————————————————

export interface PlanSwitchChange {
  bookingUnitId: string;
  unitCode: string;
  oldAmount: number;
  newAmount: number;
  newlyCharged: boolean;
}

export interface PlanSwitchRoom {
  room: RoomFolio;
  desired: NightRate[];
  notices: RoomChargeNotice[];
  change: PlanSwitchChange | null;
  // Nights this booking's own plan ends up pricing, out of all of them.
  fallbackNights: number;
  nights: number;
}

// Works out one overnight room under the booking's new plan, writing
// nothing. The plan is the fallback, so nights covered by a dated plan
// follow that plan; allNights picks the new plan for every night instead.
// A typed price always stays.
export function planSwitchForRoom(room: RoomFolio, newPlan: { id: string; name: string }, allNights: boolean, plans: PricingPlan[]) {
  const pricingRoom = { ...room, fallbackPlanId: newPlan.id };
  const charged = openNights(room);
  const uncharged = room.end ? nightsOfStay(room.start, room.end).filter((d) => !room.nights.get(d)?.chargeId) : [];
  const choices = new Map<string, NightRate>();
  for (const date of [...charged.map((n) => n.date), ...uncharged]) {
    const night = room.nights.get(date);
    if (allNights) {
      choices.set(date, {
        ...(night ?? { date, unitPrice: 0, planUnitPrice: null, isManual: false, extraGuests: 0, extraPersonRate: null, isExtraManual: false, reason: null }),
        ratePlanId: newPlan.id, ratePlanName: newPlan.name, isPicked: true,
      });
    } else if (night) {
      choices.set(date, night);
    }
  }
  const { nights: desired, gaps } = priceNights(pricingRoom, [...choices.keys(), ...uncharged.filter((d) => !choices.has(d))].sort(), plans, choices);
  if (gaps.length > 0) return { room, gaps };

  const notices: RoomChargeNotice[] = [];
  const notice = (message: string) => notices.push({ unitCode: room.unit.code, message });
  const subset = (nights: NightRate[]) => (nights.length === desired.length ? '' : ` for ${listNights(nights.map((n) => n.date))}`);
  if (!room.end) notice('Not charged yet — enter its checkout date in Manage rooms.');
  for (const band of groupIntoBands(room.unit, desired)) {
    const n = band.nights[0]!;
    if (band.isManual) {
      notice(
        `Manual price of ${peso(n.unitPrice)} kept${subset(band.nights)}${n.planUnitPrice === null ? '' : ` — ${n.ratePlanName} would charge ${peso(n.planUnitPrice)}`}. Press "Use plan price" on that charge to change it.`,
      );
    }
    if (band.isExtraManual && band.extra) {
      notice(`Manual extra-person price of ${peso(band.extra.unitPrice)} kept${subset(band.nights)}. Press "Use plan price" on that charge to change it.`);
    }
  }
  const kept = desired.filter((n) => n.isPicked && n.ratePlanId !== newPlan.id && !n.isManual);
  if (kept.length > 0) {
    notice(`${listNights(kept.map((n) => n.date))}: kept the plan picked for ${kept.length === 1 ? 'that night' : 'those nights'} (${[...new Set(kept.map((n) => n.ratePlanName))].join(', ')}).`);
  }
  const oldExtra = sumMoney(room.charges.filter((c) => !c.isReceipted).map((c) => c.extra?.amount ?? 0));
  const stillBilled = desired.some((n) => n.extraGuests > 0 && n.extraPersonRate !== null);
  const warning = warningFor(room, desired);
  if (oldExtra > 0 && !stillBilled) notice(`Extra-person charge of ${peso(oldExtra)} removed. ${warning ?? 'The guest count is within capacity.'}`);
  else if (warning) notice(warning);

  const oldAmount = sumMoney(room.charges.map(amountOfCharge));
  const result: PlanSwitchRoom = {
    room,
    desired,
    notices,
    change:
      desired.length === 0
        ? null
        : { bookingUnitId: room.id, unitCode: room.unit.code, oldAmount, newAmount: totalOfNights(room.unit, desired), newlyCharged: charged.length === 0 },
    fallbackNights: desired.filter((n) => n.ratePlanId === newPlan.id).length,
    nights: desired.length,
  };
  return result;
}

export function switchGapError(failures: { room: RoomFolio; gaps: PricingGap[] }[]): ApiError {
  return gapError(failures, ' Switch refused — set the missing rate(s) first, or choose a different plan.');
}

export async function applySwitch(tx: Tx, plan: PlanSwitchRoom, actor: BillingActor) {
  if (plan.desired.length > 0) await syncRoomCharges(tx, plan.room, plan.desired, actor);
}

// ————————————————————————————————————————————————————————————
// Changing a checkout date
// ————————————————————————————————————————————————————————————

// What changing a checkout date did, so the screen can always say
// (decision 72). billing is null when the total did not move.
export interface CheckoutChangeOutcome {
  unitCode: string;
  oldCheckOut: string | null;
  newCheckOut: string;
  isCharged: boolean;
  billing: { oldNights: number; newNights: number; oldAmount: number; newAmount: number } | null;
}

export interface CheckoutChangeProposal {
  unitCode: string;
  oldNights: number;
  newNights: number;
  oldAmount: number;
  newAmount: number;
  added: RoomPreviewLine[];
  notes: string[];
}

// Extending or correcting a room's checkout date. If the room is already
// charged, added nights are priced and charged with it and dropped nights
// come off, after the cashier has seen the numbers. A room not charged yet
// only gets the new date. Nights on a receipt can't be dropped.
export async function changeCheckoutDate(bookingId: string, bookingUnitId: string, checkOut: string, confirm: boolean, actor: BillingActor) {
  const room = await requireRoomFolio(bookingId, bookingUnitId);
  if (room.dayTour) {
    throw new ApiError(422, 'VALIDATION_ERROR', `${room.unit.code} is charged as a day tour. Revert that charge before giving it a checkout date.`);
  }
  const stay = nightsOfStay(room.start, checkOut);
  if (stay.length === 0) {
    throw new ApiError(422, 'VALIDATION_ERROR', `Check-out must be after ${formatNight(room.start)}, the day this room's stay starts.`);
  }
  const charged = sortedNights(room).filter((n) => n.chargeId !== null);
  const dropped = sortedNights(room).filter((n) => n.date >= checkOut);
  const receiptedDrops = dropped.filter((n) => n.isReceipted);
  if (receiptedDrops.length > 0) {
    throw new ApiError(
      409,
      'ALREADY_RECEIPTED',
      `${listNights(receiptedDrops.map((n) => n.date))} ${receiptedDrops.length === 1 ? 'is' : 'are'} already on an issued receipt, so the stay can't be shortened here. Void that receipt first, or add a discount.`,
    );
  }

  let desired: NightRate[] = [];
  let proposal: CheckoutChangeProposal | null = null;
  const notices: RoomChargeNotice[] = [];
  if (charged.length > 0) {
    const missing = stay.filter((d) => !room.nights.get(d)?.chargeId);
    const { nights: added, gaps } = priceNights(room, missing, await loadPricingPlans(), room.nights);
    desired = [...openNights(room).filter((n) => n.date < checkOut), ...added];
    if (gaps.length > 0) notices.push({ unitCode: room.unit.code, message: `${countOf(gaps.length, 'night')} not charged yet — ${describeGaps(room, gaps)}` });
    const warning = warningFor(room, added);
    if (warning) notices.push({ unitCode: room.unit.code, message: warning });
    const receipted = sumMoney(room.charges.filter((c) => c.isReceipted).map(amountOfCharge));
    const droppedPrices = dropped.filter((n) => n.isManual).map((n) => `The typed price of ${peso(n.unitPrice)} for ${formatNight(n.date)} goes with that night.`);
    if (added.length > 0 || gaps.length > 0 || dropped.some((n) => n.chargeId)) {
      proposal = {
        unitCode: room.unit.code,
        oldNights: charged.length,
        newNights: stay.length,
        oldAmount: sumMoney(room.charges.map(amountOfCharge)),
        newAmount: roundMoney(receipted + totalOfNights(room.unit, desired)),
        added: previewLines(room.unit, added),
        notes: [...notices.map((n) => n.message), ...droppedPrices],
      };
    }
  }
  if (proposal && !confirm) {
    throw new ApiError(
      409,
      'STAY_CHANGE',
      `${proposal.unitCode}: ${countOf(proposal.oldNights, 'night')} → ${countOf(proposal.newNights, 'night')}, ${peso(proposal.oldAmount)} → ${peso(proposal.newAmount)}. Confirm to change the checkout date.`,
      proposal,
    );
  }

  const outcome: CheckoutChangeOutcome = {
    unitCode: room.unit.code,
    oldCheckOut: room.end,
    newCheckOut: checkOut,
    isCharged: charged.length > 0,
    billing: proposal && { oldNights: proposal.oldNights, newNights: proposal.newNights, oldAmount: proposal.oldAmount, newAmount: proposal.newAmount },
  };
  // The date the room already has, with nothing left to charge.
  if (room.end === checkOut && !proposal) return { notices, outcome };

  await inRoomTransaction(async (tx) => {
    await tx.bookingUnit.update({ where: { id: room.id }, data: { occupiedTo: resolveManilaDate(checkOut), ...(room.occupiedFrom ? {} : { occupiedFrom: room.arrivalDate }) } });
    if (proposal) await syncRoomCharges(tx, room, desired, actor);
    await deleteNights(tx, dropped);
    // The booking leaves when its last room does. A walk-up booking has no
    // departure date by design and keeps none.
    if (room.bookingEnd) {
      const rooms = await tx.bookingUnit.findMany({ where: { bookingId, deletedAt: null, releasedAt: null }, select: { occupiedTo: true } });
      const latest = rooms.reduce<Date | null>((max, r) => (r.occupiedTo && (!max || r.occupiedTo > max) ? r.occupiedTo : max), null);
      if (latest) await tx.booking.update({ where: { id: bookingId }, data: { departureDate: latest } });
    }
  });
  return { notices, outcome };
}

// ————————————————————————————————————————————————————————————
// Room moves
// ————————————————————————————————————————————————————————————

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
  applyCharges: (tx: Tx, newBookingUnitId: string, actor: BillingActor) => Promise<void>;
}

// Splits a stay at the move: nights before today stay with the old room,
// tonight onward go to the new one and are priced for it. A plan picked
// for a night goes along; a price typed for a night was for the old room,
// so it is dropped, and the proposal says so by date before anyone
// confirms. Works everything out without writing.
//
// Never edits a receipted charge. If tonight or later is receipted the
// split is refused; withoutSplit moves the guest and leaves every charge.
export async function planRoomMove(params: {
  bookingUnitId: string;
  bookingId: string;
  toUnit: PricedUnit;
  now: Date;
  // Only read for a room with no charge yet; a charged room keeps the
  // type it was charged as.
  isUnchargedDayTour: boolean;
  withoutSplit: boolean;
}): Promise<RoomMovePlan> {
  const { toUnit, now } = params;
  const room = await requireRoomFolio(params.bookingId, params.bookingUnitId);
  const today = manilaDateKey(now);
  const isDayTour = room.dayTour !== null || (room.charges.length === 0 && params.isUnchargedDayTour);
  // A booking moved before arrival keeps its future start date.
  const occupiedFrom = room.start > today ? resolveManilaDate(room.start) : now;
  const newStart = room.start > today ? room.start : today;
  const end = room.end ?? room.bookingEnd;
  const newDates = end && !isDayTour ? nightsOfStay(newStart, end) : [];
  const occupiedTo = end && (newDates.length > 0 || isDayTour) ? resolveManilaDate(end) : null;
  const usedDates = nightsOfStay(room.start, today);
  const all = sortedNights(room);
  const charged = all.filter((n) => n.chargeId !== null);

  const blocked = isDayTour ? Boolean(room.dayTour?.isReceipted) : all.some((n) => n.isReceipted && n.date >= today);
  if (blocked) {
    const receipted = charged.filter((n) => n.isReceipted).length;
    const billedFor = isDayTour ? 'a day tour' : `${countOf(receipted, 'night')} but ${countOf(usedDates.length, 'night')} ${usedDates.length === 1 ? 'was' : 'were'} used`;
    const remedy = 'a discount for what was billed but not used';
    if (!params.withoutSplit) {
      throw new ApiError(
        409,
        'ROOM_MOVE_RECEIPTED',
        `${room.unit.code} is already receipted for ${billedFor}, so its charge can't be corrected here. Void that receipt and then move the guest, or move the guest now and correct the bill yourself with ${remedy}.`,
      );
    }
    return {
      occupiedFrom,
      // Left open on purpose: a dated room is charged automatically on
      // the next plan switch, on top of nights already receipted.
      occupiedTo: null,
      proposal: null,
      notices: [{ unitCode: toUnit.code, message: `Not charged — ${room.unit.code} is still receipted for ${billedFor}. When you charge ${toUnit.code}, also add ${remedy} in ${room.unit.code}.` }],
      applyCharges: async () => {},
    };
  }

  const notes: string[] = [];
  const notices: RoomChargeNotice[] = [];
  const newRoomNotice = (message: string) => notices.push({ unitCode: toUnit.code, message });
  const oldAmount = sumMoney([...room.charges, ...(room.dayTour ? [room.dayTour] : [])].map(amountOfCharge));

  if (isDayTour) {
    const planId = room.fallbackPlanId ?? room.dayTour?.ratePlanId ?? null;
    let priced: Awaited<ReturnType<typeof priceDayTour>> | null = null;
    try {
      if (planId) priced = await priceDayTour(toUnit, room.pax, planId);
      else if (room.dayTour) newRoomNotice('Not charged yet — no rate plan is chosen for this booking.');
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      newRoomNotice(`Not charged yet — ${error.message}`);
    }
    if (priced?.warning) newRoomNotice(priced.warning);
    if (room.dayTour?.isManual || room.dayTour?.extra?.isManual) notes.push(`${room.unit.code}'s typed price will be dropped. ${toUnit.code} is charged at the rate plan's own price.`);
    const newAmount = priced ? roundMoney(amountOf(priced.room) + (priced.extraPerson ? amountOf(priced.extraPerson) : 0)) : null;
    return {
      occupiedFrom,
      occupiedTo,
      notices,
      proposal:
        room.dayTour || priced
          ? {
              from: { unitCode: room.unit.code, oldNights: null, newNights: 0, oldAmount, newAmount: 0 },
              to: { unitCode: toUnit.code, nights: null, amount: newAmount },
              isDayTour, oldTotal: oldAmount, newTotal: newAmount ?? 0,
              notes: [...notes, ...notices.map((n) => `${n.unitCode}: ${n.message}`)],
            }
          : null,
      applyCharges: async (tx, newBookingUnitId, actor) => {
        if (room.dayTour) {
          await tx.folioCharge.update({ where: { id: room.dayTour.id }, data: { deletedAt: now } });
          if (room.dayTour.extra) await tx.folioCharge.update({ where: { id: room.dayTour.extra.id }, data: { deletedAt: now } });
        }
        if (priced) {
          await createChargeWithExtraPerson(
            tx,
            { bookingId: room.bookingId, source: 'ROOM', sourceId: newBookingUnitId, ratePlanId: planId, chargeType: 'DAY_TOUR' },
            priced.room, priced.extraPerson, actor,
          );
        }
      },
    };
  }

  const plans = await loadPricingPlans();
  const fallbackPlanId = room.fallbackPlanId ?? charged[0]?.ratePlanId ?? null;

  // Old room: what it already has before today, plus any used night never
  // charged. A released room leaves Manage rooms, so this is the last
  // chance to bill those.
  const used = priceNights({ ...room, fallbackPlanId }, usedDates.filter((d) => !room.nights.get(d)?.chargeId), plans, room.nights);
  if (used.gaps.length > 0) {
    notes.push(`${countOf(used.gaps.length, 'night')} in ${room.unit.code} can't be charged: ${describeGaps(room, used.gaps)} Fix this before moving, or ${used.gaps.length === 1 ? 'that night goes' : 'those nights go'} unbilled.`);
  }
  const usedWarning = warningFor(room, used.nights);
  if (usedWarning) notes.push(`${room.unit.code}: ${usedWarning}`);
  const oldDesired: NightRate[] = [...openNights(room).filter((n) => n.date < today), ...used.nights];
  const receiptedAmount = sumMoney(room.charges.filter((c) => c.isReceipted).map(amountOfCharge));
  const newOldAmount = roundMoney(receiptedAmount + totalOfNights(room.unit, oldDesired));

  // New room: only a picked plan carries over.
  const newRoom: PricingRoom = { unit: toUnit, pax: room.pax, fallbackPlanId };
  const carried = new Map<string, NightRate>();
  for (const n of all) {
    if (n.isPicked && n.date >= today) {
      carried.set(n.date, { ...n, isManual: false, isExtraManual: false, extraGuests: n.isExtraManual ? 0 : n.extraGuests, reason: null });
    }
  }
  const moved = priceNights(newRoom, newDates, plans, carried);
  for (const n of all.filter((x) => x.date >= today && (x.isManual || x.isExtraManual))) {
    const after = moved.nights.find((m) => m.date === n.date);
    const what = n.isManual ? `typed price of ${peso(n.unitPrice)}` : 'changed extra-person charge';
    const next = !n.isManual || !after ? `It doesn't carry over to ${toUnit.code}.` : `${toUnit.code} will charge ${peso(after.unitPrice)} (${after.ratePlanName}).`;
    notes.push(`${formatNight(n.date)}: the ${what} for ${room.unit.code} will be dropped. ${next}`);
  }
  if (newDates.length === 0) {
    if (charged.length > 0 || fallbackPlanId) newRoomNotice('Not charged yet — enter its checkout date in Manage rooms.');
  } else if (moved.gaps.length > 0 && (charged.length > 0 || fallbackPlanId)) {
    newRoomNotice(`${moved.nights.length === 0 ? 'Not charged yet' : `${countOf(moved.gaps.length, 'night')} not charged yet`} — ${describeGaps(newRoom, moved.gaps)}`);
  }
  const movedWarning = warningFor(newRoom, moved.nights);
  if (movedWarning) newRoomNotice(movedWarning);
  const toAmount = moved.nights.length > 0 ? totalOfNights(toUnit, moved.nights) : null;
  const affectsFolio = charged.length > 0 || oldDesired.length > 0 || moved.nights.length > 0 || used.gaps.length > 0;

  return {
    occupiedFrom,
    occupiedTo,
    notices,
    proposal: affectsFolio
      ? {
          from: { unitCode: room.unit.code, oldNights: charged.length > 0 ? charged.length : null, newNights: usedDates.length, oldAmount, newAmount: newOldAmount },
          to: { unitCode: toUnit.code, nights: moved.nights.length > 0 ? moved.nights.length : null, amount: toAmount },
          isDayTour, oldTotal: oldAmount, newTotal: roundMoney(newOldAmount + (toAmount ?? 0)),
          notes: [...notes, ...notices.map((n) => `${n.unitCode}: ${n.message}`)],
        }
      : null,
    applyCharges: async (tx, newBookingUnitId, actor) => {
      await syncRoomCharges(tx, room, oldDesired, actor);
      await deleteNights(tx, all.filter((n) => n.date >= today));
      if (moved.nights.length > 0) {
        await syncRoomCharges(tx, { ...room, id: newBookingUnitId, unit: toUnit, charges: [], nights: new Map(), isDoubleCharged: false }, moved.nights, actor);
      }
    },
  };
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
