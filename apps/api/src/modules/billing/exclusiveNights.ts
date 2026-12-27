import { bracketLabel } from '@lwwbr/shared';
import { ApiError } from '../../lib/apiError.js';
import { formatNight, manilaDateKey, nightsOfStay, resolveManilaDate } from '../../lib/manilaDate.js';
import { roundMoney, sumMoney } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import { resolvePlanForNight } from '../rateplans/nightPlans.js';
import { inRoomTransaction, loadPostedCharges, syncCharges, type ChargeTarget, type LoadedCharge, type NightRate, type RateBand, type Tx } from './chargeSync.js';
import { describeConflicts, findRoomConflicts, type RoomConflict } from './exclusiveConflicts.js';
import type { NightChange } from './roomNights.js';
import { amountOf, countOf, peso, planSuffix, type BillingActor, type ChargeLine } from './roomPricing.js';

// Billing for a booking that takes the whole resort (spec.md §13 decision
// 78). Its nights belong to the booking, never to a room, and are charged as
// two independent sets of lines: the nightly price, and the extra-guest
// step. An exclusive booking has no RoomNight rows at all.

export interface ExclusiveNight {
  date: string;
  ratePlanId: string | null;
  ratePlanName: string | null;
  isPicked: boolean;
  unitPrice: number;
  planUnitPrice: number | null;
  isManual: boolean;
  reason: string | null;
  // What the rooms held that night sleep; null while none is assigned.
  capacity: number | null;
  extraGuests: number;
  bandFrom: number | null;
  bandTo: number | null;
  bandPrice: number | null;
  planBandPrice: number | null;
  isBandManual: boolean;
  bandReason: string | null;
}

interface NightState extends ExclusiveNight {
  rowId: string;
  chargeId: string | null;
  bandChargeId: string | null;
  isReceipted: boolean;
  isBandReceipted: boolean;
}

export interface HeldRoom {
  bookingUnitId: string;
  unitCode: string;
  // 0 for a cottage: nobody sleeps in one.
  sleeps: number | null;
  from: string;
  // Exclusive. The booking's checkout date while the room is still held.
  to: string;
  isReleased: boolean;
}

export interface ExclusiveFolio {
  bookingId: string;
  status: string;
  fallbackPlanId: string;
  guests: number;
  start: string;
  end: string;
  rooms: HeldRoom[];
  nights: Map<string, NightState>;
  charges: LoadedCharge[];
}

export type BandChoice = { kind: 'AUTO' } | { kind: 'KEEP' } | { kind: 'PRICE'; unitPrice: number; reason: string };

export const NO_ROOMS_NOTICE = 'Extra guests are not charged yet. They are worked out once rooms are assigned.';

export function isExclusivePlan(plan: { kind?: string } | null | undefined): boolean {
  return plan?.kind === 'EXCLUSIVE';
}

export function sleepsOf(unit: { type: string; unitType: { defaultCapacity: number } }): number | null {
  return unit.type === 'ROOM' ? unit.unitType.defaultCapacity : null;
}

// Null when the booking is billed per room.
export async function loadExclusiveFolio(bookingId: string): Promise<ExclusiveFolio | null> {
  const booking = await prisma.booking.findFirst({
    where: { id: bookingId, deletedAt: null },
    include: {
      ratePlan: { select: { kind: true } },
      units: { where: { deletedAt: null }, include: { unit: { include: { unitType: true } } } },
      exclusiveNights: { include: { ratePlan: { select: { name: true } } } },
    },
  });
  if (!booking) throw new ApiError(404, 'NOT_FOUND', 'Booking not found');
  if (!isExclusivePlan(booking.ratePlan)) return null;
  if (!booking.ratePlanId || !booking.departureDate || booking.exclusiveGuests === null) {
    throw new ApiError(409, 'EXCLUSIVE_INCOMPLETE', 'This exclusive booking has no checkout date or guest count.');
  }
  const charges = await loadPostedCharges({ source: 'EXCLUSIVE', bookingId });
  const byId = new Map(charges.map((c) => [c.id, c]));
  const start = manilaDateKey(booking.arrivalDate);
  const end = manilaDateKey(booking.departureDate);
  const nullable = (n: unknown) => (n === null || n === undefined ? null : Number(n));
  return {
    bookingId,
    status: booking.status,
    fallbackPlanId: booking.ratePlanId,
    guests: booking.exclusiveGuests,
    start,
    end,
    rooms: booking.units.map((u) => ({
      bookingUnitId: u.id,
      unitCode: u.unit.code,
      sleeps: sleepsOf(u.unit),
      from: manilaDateKey(u.occupiedFrom ?? booking.arrivalDate),
      to: u.releasedAt && u.occupiedTo ? manilaDateKey(u.occupiedTo) : end,
      isReleased: u.releasedAt !== null,
    })),
    nights: new Map(
      booking.exclusiveNights.map((n) => {
        // A charge deleted some other way no longer covers its nights.
        const charge = byId.get(n.folioChargeId ?? '');
        const band = byId.get(n.bandChargeId ?? '');
        return [
          n.date,
          {
            rowId: n.id,
            date: n.date,
            ratePlanId: n.ratePlanId,
            ratePlanName: n.ratePlan?.name ?? null,
            isPicked: n.isPicked,
            unitPrice: Number(n.unitPrice),
            planUnitPrice: nullable(n.planUnitPrice),
            isManual: n.isManual,
            reason: n.reason,
            capacity: n.capacity,
            extraGuests: n.extraGuests,
            bandFrom: n.bandFrom,
            bandTo: n.bandTo,
            bandPrice: nullable(n.bandPrice),
            planBandPrice: nullable(n.planBandPrice),
            isBandManual: n.isBandManual,
            bandReason: n.bandReason,
            chargeId: charge?.id ?? null,
            bandChargeId: band?.id ?? null,
            isReceipted: charge?.isReceipted ?? false,
            isBandReceipted: band?.isReceipted ?? false,
          },
        ];
      }),
    ),
    charges,
  };
}

export async function requireExclusiveFolio(bookingId: string): Promise<ExclusiveFolio> {
  const folio = await loadExclusiveFolio(bookingId);
  if (!folio) throw new ApiError(422, 'NOT_EXCLUSIVE', 'This booking is billed per room, not as an exclusive booking.');
  return folio;
}

function sortedNights(folio: ExclusiveFolio): NightState[] {
  return [...folio.nights.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}

const isCharged = (n: NightState | undefined): n is NightState => n !== undefined && n.chargeId !== null;

function capacityOn(rooms: HeldRoom[], date: string): number | null {
  const sleeping = rooms.filter((r) => r.sleeps !== null && r.from <= date && date < r.to);
  return sleeping.length === 0 ? null : sleeping.reduce((sum, r) => sum + r.sleeps!, 0);
}

// ————————————————————————————————————————————————————————————
// Pricing one night
// ————————————————————————————————————————————————————————————

type ExclusivePlan = Awaited<ReturnType<typeof loadExclusivePlans>>[number];

// Inactive ones too: a night already charged keeps using its own plan's
// ladder. Only active plans are ever chosen for a night.
export async function loadExclusivePlans() {
  return prisma.ratePlan.findMany({ where: { deletedAt: null, kind: 'EXCLUSIVE' }, include: { brackets: { orderBy: { fromGuests: 'asc' } } } });
}

interface Gap {
  date: string;
  code: 'RATE_PLAN_INACTIVE' | 'RATE_PLAN_RATE_MISSING' | 'ABOVE_TOP_BRACKET';
  message: string;
}
const isGap = (x: object): x is Gap => 'code' in x;

type Band = Pick<ExclusiveNight, 'capacity' | 'extraGuests' | 'bandFrom' | 'bandTo' | 'bandPrice' | 'planBandPrice' | 'isBandManual' | 'bandReason'>;

const NO_BAND = { bandFrom: null, bandTo: null, bandPrice: null, planBandPrice: null, isBandManual: false, bandReason: null };

// The extra-guest step for one night. The price is for the whole step,
// whatever the number of guests inside it.
function bandFor(plan: ExclusivePlan | undefined, date: string, guests: number, capacity: number | null, choice: BandChoice, current?: ExclusiveNight): Band | Gap {
  if (capacity === null) return { ...NO_BAND, capacity, extraGuests: 0 };
  const extraGuests = Math.max(0, guests - capacity);
  if (choice.kind === 'KEEP' && current && current.capacity !== null) {
    const { bandFrom, bandTo, bandPrice, planBandPrice, bandReason } = current;
    return { bandFrom, bandTo, bandPrice, planBandPrice, capacity, extraGuests, isBandManual: true, bandReason: bandReason ?? 'Extra-guest step kept by the cashier' };
  }
  if (extraGuests === 0) return { ...NO_BAND, capacity, extraGuests };
  const ladder = plan?.brackets ?? [];
  const step = ladder.find((b) => b.fromGuests <= extraGuests && (b.toGuests === null || extraGuests <= b.toGuests));
  const top = ladder.at(-1);
  if (choice.kind === 'PRICE') {
    return {
      capacity, extraGuests, isBandManual: true, bandReason: choice.reason, bandPrice: choice.unitPrice, planBandPrice: step ? Number(step.price) : null,
      bandFrom: step?.fromGuests ?? (top?.toGuests ? top.toGuests + 1 : 1), bandTo: step?.toGuests ?? null,
    };
  }
  if (!step && top) {
    return {
      date, code: 'ABOVE_TOP_BRACKET',
      message: `${countOf(extraGuests, 'extra guest')} on ${formatNight(date)} is above the highest step of "${plan!.name}" (${top.fromGuests}–${top.toGuests}). Assign more rooms, or set a price for them.`,
    };
  }
  if (!step) return { ...NO_BAND, capacity, extraGuests };
  return { capacity, extraGuests, bandFrom: step.fromGuests, bandTo: step.toGuests, bandPrice: Number(step.price), planBandPrice: Number(step.price), isBandManual: false, bandReason: null };
}

interface PricingContext {
  plans: ExclusivePlan[];
  fallbackPlanId: string;
  guests: number;
  rooms: HeldRoom[];
}

function priceNight(ctx: PricingContext, date: string, choice?: ExclusiveNight, band: BandChoice = { kind: 'AUTO' }): ExclusiveNight | Gap {
  const active = ctx.plans.filter((p) => p.isActive);
  const picked = choice?.isPicked ? choice.ratePlanId : null;
  const plan = picked ? active.find((p) => p.id === picked) : (resolvePlanForNight(active, date)?.plan ?? active.find((p) => p.id === ctx.fallbackPlanId));
  const isManual = choice?.isManual ?? false;
  if (!isManual && !plan) return { date, code: 'RATE_PLAN_INACTIVE', message: `The exclusive plan for ${formatNight(date)} is no longer active. Pick a different one.` };
  if (!isManual && plan!.exclusiveRate === null) return { date, code: 'RATE_PLAN_RATE_MISSING', message: `"${plan!.name}" has no exclusive price yet (${formatNight(date)}). Set it in Rate Plans.` };
  const planUnitPrice = plan?.exclusiveRate == null ? null : Number(plan.exclusiveRate);
  const capacity = capacityOn(ctx.rooms, date);
  const bands = choice?.isBandManual && band.kind === 'AUTO' ? bandFor(plan, date, ctx.guests, capacity, { kind: 'KEEP' }, choice) : bandFor(plan, date, ctx.guests, capacity, band, choice);
  if (isGap(bands)) return bands;
  return {
    date,
    ratePlanId: plan?.id ?? choice?.ratePlanId ?? null,
    ratePlanName: plan?.name ?? choice?.ratePlanName ?? null,
    isPicked: picked !== null,
    unitPrice: isManual ? choice!.unitPrice : planUnitPrice!,
    planUnitPrice,
    isManual,
    reason: choice?.reason ?? null,
    ...bands,
  };
}

function splitGaps<T extends object>(results: (T | Gap)[]): { nights: T[]; gaps: Gap[] } {
  return { nights: results.filter((r): r is T => !isGap(r)), gaps: results.filter(isGap) };
}

function gapError(gaps: Gap[], suffix = ''): ApiError {
  const messages = [...new Map(gaps.map((g) => [`${g.code}`, g.message])).values()];
  return new ApiError(422, gaps[0]!.code, `${messages.join(' ')}${suffix}`);
}

function listDates(dates: string[]): string {
  return dates.length > 2 ? `${formatNight(dates[0]!)} to ${formatNight(dates.at(-1)!)} (${dates.length} nights)` : dates.map(formatNight).join(', ');
}

// What the cashier should know about nights that are, or would be, charged.
function warningsFor(nights: ExclusiveNight[]): string[] {
  const warnings: string[] = [];
  const unassigned = nights.filter((n) => n.capacity === null);
  if (unassigned.length > 0) warnings.push(NO_ROOMS_NOTICE);
  const unbilled = nights.filter((n) => n.extraGuests > 0 && n.bandPrice === null && !n.isBandManual);
  if (unbilled.length > 0) {
    const plans = [...new Set(unbilled.map((n) => n.ratePlanName))].join(', ');
    warnings.push(`${countOf(unbilled[0]!.extraGuests, 'extra guest')} not charged for ${listDates(unbilled.map((n) => n.date))}. ${plans} has no price for them.`);
  }
  return warnings;
}

// ————————————————————————————————————————————————————————————
// Nights to charges
// ————————————————————————————————————————————————————————————

// The two sets of lines, each as the plain nights syncCharges works with.
// Grouped apart, so a step that changes mid-stay leaves one line per rate.
const LINES = {
  price: {
    chargeId: (n: NightState) => n.chargeId,
    isManual: (n: ExclusiveNight) => n.isManual,
    toRate: (n: ExclusiveNight) => toRate(n, n.unitPrice, n.planUnitPrice, n.isManual, n.reason),
    key: (n: ExclusiveNight) => [n.ratePlanId, n.unitPrice, n.isManual],
    describe: (n: ExclusiveNight) => `Exclusive use${planSuffix(n.ratePlanName)}`,
  },
  band: {
    chargeId: (n: NightState) => n.bandChargeId,
    isManual: (n: ExclusiveNight) => n.isBandManual,
    toRate: (n: ExclusiveNight) => toRate(n, n.bandPrice ?? 0, n.planBandPrice, n.isBandManual, n.bandReason),
    // Not the plan: the same step at the same price is one line.
    key: (n: ExclusiveNight) => [n.bandFrom, n.bandTo, n.bandPrice, n.isBandManual],
    describe: (n: ExclusiveNight) => bracketLabel({ fromGuests: n.bandFrom!, toGuests: n.bandTo }),
  },
} as const;
type LineKind = keyof typeof LINES;

function toRate(n: ExclusiveNight, unitPrice: number, planUnitPrice: number | null, isManual: boolean, reason: string | null): NightRate {
  const { date, ratePlanId, ratePlanName, isPicked } = n;
  return { date, ratePlanId, ratePlanName, isPicked, unitPrice, planUnitPrice, isManual, reason, extraGuests: 0, extraPersonRate: null, isExtraManual: false };
}

function groupLines(kind: LineKind, nights: ExclusiveNight[]): RateBand[] {
  const spec = LINES[kind];
  const groups = new Map<string, ExclusiveNight[]>();
  for (const n of [...nights].sort((a, b) => (a.date < b.date ? -1 : 1))) {
    const key = JSON.stringify(spec.key(n));
    groups.set(key, [...(groups.get(key) ?? []), n]);
  }
  return [...groups.values()].map((group) => {
    const rates = group.map(spec.toRate);
    const first = rates[0]!;
    return {
      nights: rates, ratePlanId: first.ratePlanId, isManual: first.isManual, isExtraManual: false,
      room: { description: spec.describe(group[0]!), qty: group.length, unitPrice: first.unitPrice }, extra: null,
    };
  });
}

const hasBandLine = (n: ExclusiveNight) => n.bandPrice !== null && n.bandFrom !== null;

export function exclusiveLines(nights: ExclusiveNight[]): (ChargeLine & { amount: number })[] {
  return [...groupLines('price', nights), ...groupLines('band', nights.filter(hasBandLine))].map((b) => ({ ...b.room, amount: amountOf(b.room) }));
}

function totalOf(nights: ExclusiveNight[]): number {
  return sumMoney(exclusiveLines(nights).map((l) => l.amount));
}

function rowOf(n: ExclusiveNight, folioChargeId: string | null, bandChargeId: string | null) {
  const { ratePlanId, isPicked, unitPrice, planUnitPrice, isManual, reason, capacity, extraGuests, bandFrom, bandTo, bandPrice, planBandPrice, isBandManual, bandReason } = n;
  return { ratePlanId, isPicked, unitPrice, planUnitPrice, isManual, reason, capacity, extraGuests, bandFrom, bandTo, bandPrice, planBandPrice, isBandManual, bandReason, folioChargeId, bandChargeId };
}

async function writeRow(tx: Tx, folio: ExclusiveFolio, n: ExclusiveNight, chargeId: string | null, bandChargeId: string | null) {
  const before = folio.nights.get(n.date);
  const data = rowOf(n, chargeId, bandChargeId);
  // A night two people charge at once fails on the unique (booking, date)
  // key, or on the charge it was on when it was read.
  if (!before) await tx.bookingNight.create({ data: { bookingId: folio.bookingId, date: n.date, ...data } });
  else await tx.bookingNight.update({ where: { id: before.rowId, folioChargeId: before.chargeId, bandChargeId: before.bandChargeId }, data });
}

// Makes the booking's charges match `desired`: every night that should be
// charged, receipted ones included. Lines on a receipt are never changed.
export async function syncExclusive(tx: Tx, folio: ExclusiveFolio, desired: ExclusiveNight[], actor: BillingActor) {
  const chargeIds = { price: new Map<string, string>(), band: new Map<string, string>() };
  const bandIds = new Set([...folio.nights.values()].map((n) => n.bandChargeId));
  for (const kind of ['price', 'band'] as const) {
    const spec = LINES[kind];
    const isLocked = (n: ExclusiveNight) => {
      const before = folio.nights.get(n.date);
      return kind === 'price' ? (before?.isReceipted ?? false) : (before?.isBandReceipted ?? false);
    };
    const wanted = desired.filter((n) => !isLocked(n) && (kind === 'price' || hasBandLine(n)));
    const byDate = new Map(wanted.map((n) => [n.date, n]));
    const target: ChargeTarget = {
      line: { bookingId: folio.bookingId, source: 'EXCLUSIVE', sourceId: null },
      charges: folio.charges.filter((c) => bandIds.has(c.id) === (kind === 'band')),
      nights: new Map([...folio.nights].map(([date, n]) => [date, { chargeId: spec.chargeId(n), isManual: spec.isManual(n) }])),
      group: (rates) => groupLines(kind, rates.map((r) => byDate.get(r.date)!)),
      writeNight: async (_tx, night, chargeId) => {
        chargeIds[kind].set(night.date, chargeId);
      },
    };
    await syncCharges(tx, target, wanted.map(spec.toRate), actor);
  }
  for (const n of desired) {
    const before = folio.nights.get(n.date);
    await writeRow(
      tx, folio, n,
      before?.isReceipted ? before.chargeId : (chargeIds.price.get(n.date) ?? null),
      before?.isBandReceipted ? before.bandChargeId : (chargeIds.band.get(n.date) ?? null),
    );
  }
}

// ————————————————————————————————————————————————————————————
// Creating and charging
// ————————————————————————————————————————————————————————————

export interface ExclusiveConfirmation {
  conflicts: RoomConflict[];
  // Set when the group is above the plan's highest step.
  needsPrice: boolean;
  guests: number;
}

// Prices a booking that doesn't exist yet. Refuses if any night has no
// price; asks, naming rooms and dates, if the resort isn't empty.
export async function planNewExclusive(params: {
  bookingId?: string; fallbackPlanId: string; guests: number; from: string; to: string; rooms: HeldRoom[]; bracket: BandChoice; confirm: boolean;
}): Promise<{ nights: ExclusiveNight[]; notices: string[] }> {
  const conflicts = await findRoomConflicts(params);
  const ctx: PricingContext = { ...params, plans: await loadExclusivePlans() };
  const { nights, gaps } = splitGaps(nightsOfStay(params.from, params.to).map((date) => priceNight(ctx, date, undefined, params.bracket)));
  const unpriced = gaps.filter((g) => g.code !== 'ABOVE_TOP_BRACKET');
  if (unpriced.length > 0) throw gapError(unpriced);
  if (gaps.length > 0 || (conflicts.length > 0 && !params.confirm)) {
    const parts = [...(conflicts.length > 0 ? [describeConflicts(conflicts)] : []), ...(gaps[0] ? [gaps[0].message] : [])];
    const details: ExclusiveConfirmation = { conflicts, needsPrice: gaps.length > 0, guests: params.guests };
    throw new ApiError(409, 'EXCLUSIVE_CONFIRM', `${parts.join(' ')}${gaps.length > 0 ? '' : ' Confirm to book the whole resort anyway.'}`, details);
  }
  return { nights, notices: warningsFor(nights) };
}

export function emptyFolio(bookingId: string, rest: Pick<ExclusiveFolio, 'fallbackPlanId' | 'guests' | 'start' | 'end' | 'rooms' | 'status'>): ExclusiveFolio {
  return { bookingId, ...rest, nights: new Map(), charges: [] };
}

function pricingOf(folio: ExclusiveFolio, plans: ExclusivePlan[]): PricingContext {
  return { plans, fallbackPlanId: folio.fallbackPlanId, guests: folio.guests, rooms: folio.rooms };
}

// Charges every night not charged yet, after a revert or a deleted line.
export async function chargeExclusive(bookingId: string, actor: BillingActor) {
  const folio = await requireExclusiveFolio(bookingId);
  const missing = nightsOfStay(folio.start, folio.end).filter((d) => !isCharged(folio.nights.get(d)));
  if (missing.length === 0) throw new ApiError(409, 'ALREADY_CHARGED', 'Every night of this stay is already charged.');
  const ctx = pricingOf(folio, await loadExclusivePlans());
  const { nights, gaps } = splitGaps(missing.map((date) => priceNight(ctx, date, folio.nights.get(date))));
  if (gaps.length > 0) throw gapError(gaps);
  await inRoomTransaction((tx) => syncExclusive(tx, folio, [...sortedNights(folio).filter(isCharged), ...nights], actor));
  return { notices: warningsFor(nights) };
}

// ————————————————————————————————————————————————————————————
// The billing page's view
// ————————————————————————————————————————————————————————————

export interface ExclusiveNightView extends ExclusiveNight {
  status: 'charged' | 'receipted' | 'uncharged';
  tiedWith: string[];
}

export async function getExclusiveView(bookingId: string) {
  const folio = await loadExclusiveFolio(bookingId);
  if (!folio) return null;
  const plans = await loadExclusivePlans();
  const ctx = pricingOf(folio, plans);
  const active = plans.filter((p) => p.isActive);
  const stay = nightsOfStay(folio.start, folio.end);
  const charged = sortedNights(folio).filter(isCharged);
  const { nights: open, gaps } = splitGaps(stay.filter((d) => !isCharged(folio.nights.get(d))).map((d) => priceNight(ctx, d, folio.nights.get(d))));
  const nights: ExclusiveNightView[] = [
    ...charged.map(({ rowId: _row, chargeId: _charge, bandChargeId: _band, isReceipted, isBandReceipted: _bandReceipted, ...n }) => ({
      ...n,
      status: isReceipted ? ('receipted' as const) : ('charged' as const),
      tiedWith: n.isPicked || n.isManual ? [] : (resolvePlanForNight(active, n.date)?.tiedWith ?? []),
    })),
    ...open.map((n) => ({ ...n, status: 'uncharged' as const, tiedWith: [] })),
  ].sort((a, b) => (a.date < b.date ? -1 : 1));
  const today = manilaDateKey(new Date());
  const tonight = today < folio.start ? folio.start : today;
  return {
    guests: folio.guests,
    capacity: capacityOn(folio.rooms, tonight),
    checkInDate: folio.start,
    checkOutDate: folio.end,
    nights,
    unpriced: gaps.map((g) => ({ date: g.date, reason: g.message })),
    chargedNights: charged.length,
    totalNights: stay.length,
    chargedAmount: sumMoney(folio.charges.map((c) => c.amount)),
    isReceipted: charged.length > 0 && charged.every((n) => n.isReceipted),
    warnings: warningsFor(charged),
  };
}

// ————————————————————————————————————————————————————————————
// Changing one night, or one line
// ————————————————————————————————————————————————————————————

export async function setExclusiveNight(bookingId: string, date: string, change: NightChange, actor: BillingActor) {
  const folio = await requireExclusiveFolio(bookingId);
  const current = folio.nights.get(date);
  if (!isCharged(current) && !nightsOfStay(folio.start, folio.end).includes(date)) throw new ApiError(422, 'VALIDATION_ERROR', `${formatNight(date)} is not a night of this stay.`);
  if (current?.isReceipted || current?.isBandReceipted) throw new ApiError(409, 'ALREADY_RECEIPTED', `${formatNight(date)} is already on an issued receipt. Void that receipt first.`);
  const kept: ExclusiveNight = current ?? {
    date, ratePlanId: null, ratePlanName: null, isPicked: false, unitPrice: 0, planUnitPrice: null, isManual: false, reason: null, ...NO_BAND, capacity: null, extraGuests: 0,
  };
  const choice: ExclusiveNight =
    change.kind === 'PLAN'
      ? { ...kept, isPicked: true, ratePlanId: change.ratePlanId, isManual: false, reason: null }
      : change.kind === 'PRICE'
        ? { ...kept, isManual: true, unitPrice: change.unitPrice, reason: change.reason }
        : { ...kept, isPicked: false, isManual: false, isBandManual: false, reason: null };
  const priced = priceNight(pricingOf(folio, await loadExclusivePlans()), date, choice);
  if (isGap(priced)) throw gapError([priced]);
  await inRoomTransaction(async (tx) => {
    if (current?.chargeId) await syncExclusive(tx, folio, sortedNights(folio).filter(isCharged).map((n) => (n.date === date ? priced : n)), actor);
    else if (change.kind === 'AUTO') {
      if (current) await tx.bookingNight.delete({ where: { id: current.rowId } });
    } else await writeRow(tx, folio, priced, null, null);
  });
}

type ExclusiveCharge = { id: string; bookingId: string };

async function loadLine(charge: ExclusiveCharge) {
  const folio = await requireExclusiveFolio(charge.bookingId);
  if (folio.charges.find((c) => c.id === charge.id)?.isReceipted) throw new ApiError(409, 'ALREADY_RECEIPTED', 'This charge is already on an issued receipt. Void that receipt first.');
  const nights = sortedNights(folio).filter(isCharged);
  return { folio, nights, isBand: nights.some((n) => n.bandChargeId === charge.id), isOn: (n: NightState) => n.chargeId === charge.id || n.bandChargeId === charge.id };
}

export async function overrideExclusiveCharge(charge: ExclusiveCharge, unitPrice: number, reason: string, actor: BillingActor) {
  const { folio, nights, isBand, isOn } = await loadLine(charge);
  const desired = nights.map((n) => {
    if (!isOn(n)) return n;
    return isBand ? { ...n, bandPrice: unitPrice, isBandManual: true, bandReason: reason } : { ...n, unitPrice, isManual: true, reason };
  });
  await inRoomTransaction((tx) => syncExclusive(tx, folio, desired, actor));
}

export async function releaseExclusiveCharge(charge: ExclusiveCharge, actor: BillingActor) {
  const { folio, nights, isBand, isOn } = await loadLine(charge);
  const plans = await loadExclusivePlans();
  const ctx = pricingOf(folio, plans);
  const { nights: desired, gaps } = splitGaps<ExclusiveNight>(
    nights.map((n) => {
      if (!isOn(n)) return n;
      if (!isBand) return priceNight(ctx, n.date, { ...n, isManual: false, reason: null }, { kind: 'KEEP' });
      const band = bandFor(plans.find((p) => p.id === n.ratePlanId), n.date, folio.guests, capacityOn(folio.rooms, n.date), { kind: 'AUTO' });
      return isGap(band) ? band : { ...n, ...band };
    }),
  );
  if (gaps.length > 0) throw gapError(gaps, ' There is no plan price to go back to.');
  // Pricing a night again must not mark its extra-guest step as chosen.
  const restored = isBand ? desired : desired.map((n) => {
    const before = folio.nights.get(n.date)!;
    return { ...n, ...bandOf(before) };
  });
  if (isBand && restored.filter((n) => isOn(folio.nights.get(n.date)!)).some((n) => !hasBandLine(n))) {
    throw new ApiError(422, 'RATE_PLAN_RATE_MISSING', 'The plan charges nothing for extra guests on these nights, so there is no plan price to go back to. Keep this price or delete the line.');
  }
  await inRoomTransaction((tx) => syncExclusive(tx, folio, restored, actor));
}

function bandOf(n: ExclusiveNight): Band {
  const { capacity, extraGuests, bandFrom, bandTo, bandPrice, planBandPrice, isBandManual, bandReason } = n;
  return { capacity, extraGuests, bandFrom, bandTo, bandPrice, planBandPrice, isBandManual, bandReason };
}

// Takes nights off both their lines, keeping what a cashier chose for them
// so charging again doesn't silently drop an agreed price.
async function unchargeNights(tx: Tx, folio: ExclusiveFolio, drop: NightState[], actor: BillingActor) {
  const dates = new Set(drop.map((n) => n.date));
  await syncExclusive(tx, folio, sortedNights(folio).filter((n) => isCharged(n) && !dates.has(n.date)), actor);
  for (const n of drop) {
    if (n.isPicked || n.isManual || n.isBandManual) await writeRow(tx, folio, n, null, null);
    else await tx.bookingNight.delete({ where: { id: n.rowId } });
  }
}

// Deleting the nightly price takes its extra guests with it. Deleting the
// extra guests alone is remembered: the next change must not bring them back.
export async function deleteExclusiveCharge(charge: ExclusiveCharge, actor: BillingActor) {
  const { folio, nights, isBand, isOn } = await loadLine(charge);
  const affected = nights.filter(isOn);
  if (!isBand && affected.some((n) => n.isBandReceipted)) throw new ApiError(409, 'ALREADY_RECEIPTED', 'The extra guests for these nights are already on an issued receipt. Void that receipt first.');
  await inRoomTransaction((tx) =>
    isBand
      ? syncExclusive(tx, folio, nights.map((n) => (isOn(n) ? { ...n, bandFrom: null, bandTo: null, bandPrice: null, isBandManual: true, bandReason: 'Extra-guest line deleted' } : n)), actor)
      : unchargeNights(tx, folio, affected, actor),
  );
}

export async function revertExclusive(bookingId: string, actor: BillingActor) {
  const folio = await requireExclusiveFolio(bookingId);
  const open = sortedNights(folio).filter((n) => isCharged(n) && !n.isReceipted && !n.isBandReceipted);
  if (open.length === 0) throw new ApiError(409, 'ALREADY_RECEIPTED', 'There is no charge that can be taken off. A receipted charge needs its receipt voided first.');
  await inRoomTransaction((tx) => unchargeNights(tx, folio, open, actor));
}

// ————————————————————————————————————————————————————————————
// Changing the checkout date
// ————————————————————————————————————————————————————————————

// One date for the whole booking: every room still held moves with it.
export async function changeExclusiveCheckout(bookingId: string, checkOut: string, confirm: boolean, actor: BillingActor) {
  const folio = await requireExclusiveFolio(bookingId);
  const stay = nightsOfStay(folio.start, checkOut);
  if (stay.length === 0) throw new ApiError(422, 'VALIDATION_ERROR', `Check-out must be after ${formatNight(folio.start)}. Exclusive bookings are overnight only.`);
  const all = sortedNights(folio);
  const dropped = all.filter((n) => n.date >= checkOut);
  const locked = dropped.filter((n) => n.isReceipted || n.isBandReceipted);
  if (locked.length > 0) {
    throw new ApiError(409, 'ALREADY_RECEIPTED', `${listDates(locked.map((n) => n.date))} ${locked.length === 1 ? 'is' : 'are'} already on an issued receipt, so the stay can't be shortened here. Void that receipt first, or add a discount.`);
  }
  const charged = all.filter(isCharged);
  const conflicts = checkOut > folio.end ? await findRoomConflicts({ bookingId, from: folio.end, to: checkOut }) : [];
  const notes = conflicts.length > 0 ? [describeConflicts(conflicts)] : [];
  const notices: string[] = [];

  let added: ExclusiveNight[] = [];
  if (charged.length > 0) {
    // Rooms still held stay for the added nights.
    const rooms = folio.rooms.map((r) => (r.isReleased ? r : { ...r, to: checkOut }));
    const ctx = { ...pricingOf(folio, await loadExclusivePlans()), rooms };
    const results = stay
      .filter((d) => !isCharged(folio.nights.get(d)))
      .map((date) => {
        const priced = priceNight(ctx, date, folio.nights.get(date));
        if (!isGap(priced) || priced.code !== 'ABOVE_TOP_BRACKET') return priced;
        // The night itself has a price. Charge it; warningsFor says what is
        // left uncharged.
        const capacity = capacityOn(rooms, date);
        const base = priceNight({ ...ctx, rooms: [] }, date, folio.nights.get(date));
        return isGap(base) ? base : { ...base, capacity, extraGuests: Math.max(0, folio.guests - (capacity ?? 0)) };
      });
    const split = splitGaps(results);
    added = split.nights;
    notices.push(...split.gaps.map((g) => `Not charged yet: ${g.message}`), ...warningsFor(added));
  }
  const desired = [...charged.filter((n) => n.date < checkOut), ...added];
  const droppedPrices = dropped.filter((n) => n.isManual).map((n) => `The typed price of ${peso(n.unitPrice)} for ${formatNight(n.date)} goes with that night.`);
  const changesBill = added.length > 0 || dropped.some(isCharged);
  const oldAmount = sumMoney(folio.charges.map((c) => c.amount));
  const newAmount = totalOf(desired);
  if ((changesBill || conflicts.length > 0) && !confirm) {
    throw new ApiError(
      409,
      'STAY_CHANGE',
      `Exclusive stay: ${countOf(charged.length, 'night')} → ${countOf(desired.length, 'night')}, ${peso(oldAmount)} → ${peso(newAmount)}. ${notes.map((n) => `${n} `).join('')}Confirm to change the checkout date.`,
      {
        unitCode: 'Exclusive use', oldNights: charged.length, newNights: desired.length, oldAmount, newAmount, added: exclusiveLines(added),
        notes: [...notes, ...notices, ...droppedPrices],
      },
    );
  }
  const outcome = {
    unitCode: 'Exclusive use', oldCheckOut: folio.end, newCheckOut: checkOut, isCharged: charged.length > 0,
    billing: changesBill ? { oldNights: charged.length, newNights: desired.length, oldAmount, newAmount } : null,
  };
  if (folio.end === checkOut && !changesBill) return { notices: notices.map(asNotice), outcome };
  await inRoomTransaction(async (tx) => {
    const departureDate = resolveManilaDate(checkOut);
    await tx.booking.update({ where: { id: bookingId }, data: { departureDate } });
    await tx.bookingUnit.updateMany({ where: { bookingId, deletedAt: null, releasedAt: null }, data: { occupiedTo: departureDate } });
    if (changesBill) await syncExclusive(tx, folio, desired, actor);
    for (const n of dropped) await tx.bookingNight.delete({ where: { id: n.rowId } });
  });
  return { notices: notices.map(asNotice), outcome };
}

export const asNotice = (message: string) => ({ unitCode: 'Exclusive use', message });
export { bandFor, bandOf, capacityOn, isCharged, isGap, listDates, NO_BAND, pricingOf, priceNight, roundMoney, sortedNights, totalOf, warningsFor };
export type { Gap, NightState, PricingContext, ExclusivePlan };
