import { bracketLabel } from '@lwwbr/shared';
import { ApiError } from '../../lib/apiError.js';
import { formatNight, manilaDateKey, nightsOfStay, resolveManilaDate } from '../../lib/manilaDate.js';
import { sumMoney } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import { resolvePlanForNight } from '../rateplans/nightPlans.js';
import { inRoomTransaction, loadPostedCharges, postingClock, syncCharges, type ChargeTarget, type LoadedCharge, type NightRate, type RateBand, type Tx } from './chargeSync.js';
import type { NightChange } from './roomNights.js';
import { amountOf, countOf, peso, planSuffix, type BillingActor, type ChargeLine } from './roomPricing.js';

// Billing for a booking that takes the whole resort (spec.md §13 decision
// 78). Its nights belong to the booking, never to a room, and are charged as
// independent sets of lines: the nightly price, and one for each extra-guest
// step reached. An exclusive booking has no RoomNight rows at all.

export interface ExclusiveNight {
  date: string;
  ratePlanId: string | null;
  ratePlanName: string | null;
  isPicked: boolean;
  unitPrice: number;
  planUnitPrice: number | null;
  isManual: boolean;
  reason: string | null;
  extraGuests: number;
  // Every step charged, lowest first.
  bands: Step[];
  // The cashier kept these steps: the plan no longer decides which ones.
  isBandManual: boolean;
  bandReason: string | null;
}

// One extra-guest step on one night. Price is null once its line is deleted.
export interface Step {
  fromGuests: number;
  toGuests: number | null;
  price: number | null;
  planPrice: number | null;
  isManual: boolean;
  reason: string | null;
}

interface StepState extends Step {
  // Null for a night saved before decision 86, which kept its one step on
  // the night itself.
  rowId: string | null;
  chargeId: string | null;
  isReceipted: boolean;
}

interface NightState extends Omit<ExclusiveNight, 'bands'> {
  bands: StepState[];
  rowId: string;
  updatedAt: Date;
  chargeId: string | null;
  isReceipted: boolean;
  isBandReceipted: boolean;
}

export interface ExclusiveFolio {
  bookingId: string;
  status: string;
  fallbackPlanId: string;
  guests: number;
  start: string;
  end: string;
  // Ever assigned one, released or not.
  hasRooms: boolean;
  nights: Map<string, NightState>;
  charges: LoadedCharge[];
}

export type BandChoice = { kind: 'AUTO' } | { kind: 'KEEP' } | { kind: 'PRICE'; unitPrice: number; reason: string };

export function isExclusivePlan(plan: { kind?: string } | null | undefined): boolean {
  return plan?.kind === 'EXCLUSIVE';
}

// Null when the booking is billed per room.
export async function loadExclusiveFolio(bookingId: string): Promise<ExclusiveFolio | null> {
  const booking = await prisma.booking.findFirst({
    where: { id: bookingId, deletedAt: null },
    include: {
      ratePlan: { select: { kind: true } },
      units: { where: { deletedAt: null }, select: { id: true } },
      exclusiveNights: { include: { ratePlan: { select: { name: true } }, bands: { orderBy: { fromGuests: 'asc' } } } },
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
    hasRooms: booking.units.length > 0,
    nights: new Map(
      booking.exclusiveNights.map((n) => {
        // A charge deleted some other way no longer covers its nights.
        const charge = byId.get(n.folioChargeId ?? '');
        const stepOn = (chargeId: string | null) => ({ chargeId: byId.get(chargeId ?? '')?.id ?? null, isReceipted: byId.get(chargeId ?? '')?.isReceipted ?? false });
        const bands: StepState[] = n.bands.map((b) => ({
          rowId: b.id, fromGuests: b.fromGuests, toGuests: b.toGuests, price: nullable(b.price), planPrice: nullable(b.planPrice), isManual: b.isManual, reason: b.reason,
          ...stepOn(b.chargeId),
        }));
        if (bands.length === 0 && n.bandFrom != null && n.bandPrice != null) {
          bands.push({
            rowId: null, fromGuests: n.bandFrom, toGuests: n.bandTo, price: Number(n.bandPrice), planPrice: nullable(n.planBandPrice), isManual: n.isBandManual, reason: n.bandReason,
            ...stepOn(n.bandChargeId),
          });
        }
        return [
          n.date,
          {
            rowId: n.id,
            updatedAt: n.updatedAt,
            date: n.date,
            ratePlanId: n.ratePlanId,
            ratePlanName: n.ratePlan?.name ?? null,
            isPicked: n.isPicked,
            unitPrice: Number(n.unitPrice),
            planUnitPrice: nullable(n.planUnitPrice),
            isManual: n.isManual,
            reason: n.reason,
            extraGuests: n.extraGuests,
            bands,
            isBandManual: n.isBandManual,
            bandReason: n.bandReason,
            chargeId: charge?.id ?? null,
            isReceipted: charge?.isReceipted ?? false,
            isBandReceipted: bands.some((b) => b.isReceipted),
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

type Bands = Pick<ExclusiveNight, 'extraGuests' | 'bands' | 'isBandManual' | 'bandReason'>;

const NO_BANDS = { bands: [], isBandManual: false, bandReason: null };

const stepOf = ({ fromGuests, toGuests, price, planPrice, isManual, reason }: Step): Step => ({ fromGuests, toGuests, price, planPrice, isManual, reason });

// The plan's own step with the same range.
function ladderStep(plan: ExclusivePlan | undefined, step: Pick<Step, 'fromGuests' | 'toGuests'>) {
  return plan?.brackets.find((b) => b.fromGuests === step.fromGuests && b.toGuests === step.toGuests);
}

// Whether there are extra guests the plan has no step for, so a price can be
// typed for them.
function isAboveLadder(plan: ExclusivePlan, extraGuests: number): boolean {
  const top = plan.brackets.at(-1);
  return extraGuests > 0 && (!top || (top.toGuests !== null && extraGuests > top.toGuests));
}

// COVERED charges the steps the plan does have and leaves out the guests
// above them, for the caller to report.
type StepsWanted = BandChoice | { kind: 'COVERED' };

// The extra-guest steps for one night: everyone above the guests the plan
// includes. The rooms held have no part in it (spec.md §13 decision 84). The
// steps add up: every one from the first to the one the count reaches, each
// at its own price for the whole step (decision 86). A price the cashier
// typed for a step in `current`, or its deletion, stays on that step.
function bandsFor(plan: ExclusivePlan | undefined, date: string, guests: number, choice: StepsWanted, current?: Pick<ExclusiveNight, 'extraGuests' | 'bands' | 'bandReason'>): Bands | Gap {
  const included = plan?.includedGuests ?? null;
  const extraGuests = included === null ? null : Math.max(0, guests - included);
  const keep = (from: NonNullable<typeof current>): Bands => ({
    bands: from.bands.map(stepOf), extraGuests: extraGuests ?? from.extraGuests, isBandManual: true, bandReason: from.bandReason ?? 'Extra-guest charges kept by the cashier',
  });
  if (choice.kind === 'KEEP' && current) return keep(current);
  if (!plan) return { date, code: 'RATE_PLAN_INACTIVE', message: `The exclusive plan for ${formatNight(date)} no longer exists. Pick a different one.` };
  if (extraGuests === null) return { date, code: 'RATE_PLAN_RATE_MISSING', message: `"${plan.name}" doesn't say how many guests its price includes. Set it in Rate Plans.` };
  if (extraGuests === 0) return { ...NO_BANDS, extraGuests };
  const top = plan.brackets.at(-1);
  // The guests above the last step, when the plan stops there.
  const above = { fromGuests: top?.toGuests ? top.toGuests + 1 : 1, toGuests: null };
  const isAbove = (s: Step) => s.fromGuests === above.fromGuests && s.toGuests === null;
  const typed = current?.bands.filter((b) => b.isManual) ?? [];
  // A price agreed for a step this plan doesn't have can't be placed on its
  // ladder, and is never dropped without a word.
  if (current && typed.some((s) => !ladderStep(plan, s) && !isAbove(s))) return keep(current);

  const bands: Step[] = plan.brackets
    .filter((b) => b.fromGuests <= extraGuests)
    .map((b) => {
      const mine = typed.find((s) => s.fromGuests === b.fromGuests);
      const step = { fromGuests: b.fromGuests, toGuests: b.toGuests, planPrice: Number(b.price) };
      return mine ? { ...stepOf(mine), ...step } : { ...step, price: Number(b.price), isManual: false, reason: null };
    });
  if (isAboveLadder(plan, extraGuests)) {
    const mine = typed.find(isAbove);
    if (choice.kind === 'PRICE') bands.push({ ...above, price: choice.unitPrice, planPrice: null, isManual: true, reason: choice.reason });
    else if (mine) bands.push(stepOf(mine));
    else if (top && choice.kind !== 'COVERED') {
      return {
        date, code: 'ABOVE_TOP_BRACKET',
        message: `${countOf(extraGuests, 'extra guest')} on ${formatNight(date)} is above the highest step of "${plan.name}" (${top.fromGuests}–${top.toGuests}). Set a price for the guests above ${top.toGuests}. It is added to the steps below.`,
      };
    }
  }
  return { bands, extraGuests, isBandManual: false, bandReason: null };
}

// A typed price only ever covers guests above the plan's last step. Any
// other step has its own line, and its price is changed there.
function requirePriceNeeded(choice: BandChoice, plans: (ExclusivePlan | undefined)[], guests: number) {
  if (choice.kind !== 'PRICE' || plans.some((p) => p && isAboveLadder(p, guests - (p.includedGuests ?? guests)))) return;
  throw new ApiError(422, 'PRICE_NOT_NEEDED', `The plan already has a price for every extra guest in a group of ${guests}, so nothing was changed. Use the plan's prices. A step's price can be changed on its own line afterwards.`);
}

interface PricingContext {
  plans: ExclusivePlan[];
  fallbackPlanId: string;
  guests: number;
}

// The plan a night not charged yet is priced on. Undefined when it is no
// longer active.
function planFor(ctx: PricingContext, date: string, choice?: ExclusiveNight): ExclusivePlan | undefined {
  const active = ctx.plans.filter((p) => p.isActive);
  if (choice?.isPicked) return active.find((p) => p.id === choice.ratePlanId);
  return resolvePlanForNight(active, date)?.plan ?? active.find((p) => p.id === ctx.fallbackPlanId);
}

function priceNight(ctx: PricingContext, date: string, choice?: ExclusiveNight, band: StepsWanted = { kind: 'AUTO' }): ExclusiveNight | Gap {
  const plan = planFor(ctx, date, choice);
  const isManual = choice?.isManual ?? false;
  if (!isManual && !plan) return { date, code: 'RATE_PLAN_INACTIVE', message: `The exclusive plan for ${formatNight(date)} is no longer active. Pick a different one.` };
  if (!isManual && plan!.exclusiveRate === null) return { date, code: 'RATE_PLAN_RATE_MISSING', message: `"${plan!.name}" has no exclusive price yet (${formatNight(date)}). Set it in Rate Plans.` };
  const planUnitPrice = plan?.exclusiveRate == null ? null : Number(plan.exclusiveRate);
  // A typed price can outlive its plan being switched off. The guests it
  // includes are still that plan's.
  const own = plan ?? ctx.plans.find((p) => p.id === (choice?.ratePlanId ?? ctx.fallbackPlanId));
  const bands = bandsFor(own, date, ctx.guests, choice?.isBandManual && band.kind !== 'PRICE' ? { kind: 'KEEP' } : band, choice);
  if (isGap(bands)) return bands;
  return {
    date,
    ratePlanId: own?.id ?? choice?.ratePlanId ?? null,
    ratePlanName: own?.name ?? choice?.ratePlanName ?? null,
    isPicked: choice?.isPicked ?? false,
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
  const groups = new Map<string, ExclusiveNight[]>();
  for (const n of nights) {
    const top = n.bands.at(-1);
    if (n.extraGuests === 0 || n.isBandManual || (top && (top.toGuests === null || n.extraGuests <= top.toGuests))) continue;
    const key = JSON.stringify([n.ratePlanName, n.extraGuests, top?.toGuests]);
    groups.set(key, [...(groups.get(key) ?? []), n]);
  }
  return [...groups.values()].map((group) => {
    const { extraGuests, bands, ratePlanName } = group[0]!;
    const dates = listDates(group.map((n) => n.date));
    const covered = bands.at(-1)?.toGuests;
    return covered
      ? `Only the first ${covered} of ${countOf(extraGuests, 'extra guest')} charged for ${dates}. ${ratePlanName} has no price above that.`
      : `${countOf(extraGuests, 'extra guest')} not charged for ${dates}. ${ratePlanName} has no price for them.`;
  });
}

// ————————————————————————————————————————————————————————————
// Nights to charges
// ————————————————————————————————————————————————————————————

// One night's part of a line. Parts with the same key print as one line, so a
// rate that changes mid-stay leaves one line per rate.
interface Part {
  date: string;
  key: string;
  description: string;
  rate: NightRate;
}

function partOf(n: ExclusiveNight, key: unknown[], description: string, price: Pick<NightRate, 'unitPrice' | 'planUnitPrice' | 'isManual' | 'reason'>): Part {
  const { date, ratePlanId, ratePlanName, isPicked } = n;
  return { date, key: JSON.stringify(key), description, rate: { date, ratePlanId, ratePlanName, isPicked, ...price, extraGuests: 0, extraPersonRate: null, isExtraManual: false } };
}

const nightlyPart = (n: ExclusiveNight): Part =>
  partOf(n, [n.ratePlanId, n.unitPrice, n.isManual], `Exclusive use${planSuffix(n.ratePlanName)}`, n);

// Not keyed by plan: the same step at the same price is one line. Never one
// line for several steps, whose total is a price nobody set.
const stepPart = (n: ExclusiveNight, s: Step & { price: number }): Part =>
  partOf(n, [s.fromGuests, s.toGuests, s.price, s.isManual], bracketLabel(s), { unitPrice: s.price, planUnitPrice: s.planPrice, isManual: s.isManual, reason: s.reason });

const isBilled = (s: Step): s is Step & { price: number } => s.price !== null;

function groupParts(parts: Part[]): RateBand[] {
  const groups = new Map<string, Part[]>();
  for (const p of [...parts].sort((a, b) => (a.date < b.date ? -1 : 1))) groups.set(p.key, [...(groups.get(p.key) ?? []), p]);
  return [...groups.values()].map((group) => {
    const { rate, description } = group[0]!;
    return {
      nights: group.map((p) => p.rate), ratePlanId: rate.ratePlanId, isManual: rate.isManual, isExtraManual: false,
      room: { description, qty: group.length, unitPrice: rate.unitPrice }, extra: null,
    };
  });
}

// Where each step on these nights starts, lowest first.
function stepStarts(nights: ExclusiveNight[]): number[] {
  return [...new Set(nights.flatMap((n) => n.bands.map((b) => b.fromGuests)))].sort((a, b) => a - b);
}

function stepParts(nights: ExclusiveNight[], fromGuests: number): Part[] {
  return nights.flatMap((n) => n.bands.filter((b) => b.fromGuests === fromGuests).filter(isBilled).map((b) => stepPart(n, b)));
}

export function exclusiveLines(nights: ExclusiveNight[]): (ChargeLine & { amount: number })[] {
  const lines = [...groupParts(nights.map(nightlyPart)), ...stepStarts(nights).flatMap((from) => groupParts(stepParts(nights, from)))];
  return lines.map((b) => ({ ...b.room, amount: amountOf(b.room) }));
}

function totalOf(nights: ExclusiveNight[]): number {
  return sumMoney(exclusiveLines(nights).map((l) => l.amount));
}

async function writeRow(tx: Tx, folio: ExclusiveFolio, n: ExclusiveNight, folioChargeId: string | null, stepChargeId: (fromGuests: number) => string | null) {
  const before = folio.nights.get(n.date);
  const { ratePlanId, isPicked, unitPrice, planUnitPrice, isManual, reason, extraGuests, isBandManual, bandReason } = n;
  const data = {
    ratePlanId, isPicked, unitPrice, planUnitPrice, isManual, reason, extraGuests, isBandManual, bandReason, folioChargeId,
    bandFrom: null, bandTo: null, bandPrice: null, planBandPrice: null, bandChargeId: null,
  };
  // A night two people charge at once fails on the unique (booking, date)
  // key, or on having been saved since it was read.
  const row = before
    ? await tx.bookingNight.update({ where: { id: before.rowId, folioChargeId: before.chargeId, updatedAt: before.updatedAt }, data })
    : await tx.bookingNight.create({ data: { bookingId: folio.bookingId, date: n.date, ...data } });
  const saved = new Map(before?.bands.flatMap((b) => (b.rowId ? [[b.fromGuests, b.rowId] as const] : [])));
  for (const band of n.bands) {
    const step = { ...stepOf(band), chargeId: stepChargeId(band.fromGuests) };
    const id = saved.get(band.fromGuests);
    saved.delete(band.fromGuests);
    if (id) await tx.bookingNightBand.update({ where: { id }, data: step });
    else await tx.bookingNightBand.create({ data: { bookingNightId: row.id, ...step } });
  }
  for (const id of saved.values()) await tx.bookingNightBand.delete({ where: { id } });
}

// Makes the booking's charges match `desired`: every night that should be
// charged, receipted ones included. Lines on a receipt are never changed.
// The nightly price is one set of lines and each step another, so each step
// keeps its own charge and history.
export async function syncExclusive(tx: Tx, folio: ExclusiveFolio, desired: ExclusiveNight[], actor: BillingActor) {
  const nextPostedAt = postingClock();
  const before = [...folio.nights.values()];
  const stepBefore = (date: string, from: number) => folio.nights.get(date)?.bands.find((b) => b.fromGuests === from);
  const stepIds = new Set(before.flatMap((n) => n.bands.map((b) => b.chargeId)));
  const sync = async (parts: Part[], charges: LoadedCharge[], nights: ChargeTarget['nights']) => {
    const written = new Map<string, string>();
    const byDate = new Map(parts.map((p) => [p.date, p]));
    const target: ChargeTarget = {
      line: { bookingId: folio.bookingId, source: 'EXCLUSIVE', sourceId: null },
      charges, nights, nextPostedAt,
      group: (rates) => groupParts(rates.map((r) => byDate.get(r.date)!)),
      writeNight: async (_tx, night, chargeId) => void written.set(night.date, chargeId),
    };
    await syncCharges(tx, target, parts.map((p) => p.rate), actor);
    return written;
  };

  const nightly = await sync(
    desired.filter((n) => !folio.nights.get(n.date)?.isReceipted).map(nightlyPart),
    folio.charges.filter((c) => !stepIds.has(c.id)),
    new Map(before.map((n) => [n.date, n])),
  );
  const steps = new Map<number, Map<string, string>>();
  for (const from of stepStarts([...before, ...desired])) {
    const old = before.flatMap((n) => n.bands.filter((b) => b.fromGuests === from).map((b) => [n.date, b] as const));
    const ids = new Set(old.map(([, b]) => b.chargeId));
    steps.set(from, await sync(
      stepParts(desired, from).filter((p) => !stepBefore(p.date, from)?.isReceipted),
      folio.charges.filter((c) => ids.has(c.id)),
      new Map(old),
    ));
  }
  for (const n of desired) {
    const was = folio.nights.get(n.date);
    await writeRow(tx, folio, n, was?.isReceipted ? was.chargeId : (nightly.get(n.date) ?? null), (from) => {
      const step = stepBefore(n.date, from);
      return step?.isReceipted ? step.chargeId : (steps.get(from)?.get(n.date) ?? null);
    });
  }
}

// ————————————————————————————————————————————————————————————
// Creating and charging
// ————————————————————————————————————————————————————————————

export interface ExclusiveConfirmation {
  // Set when the group is above the plan's highest step.
  needsPrice: boolean;
  guests: number;
}

// Prices a booking that doesn't exist yet. Refuses if any night has no
// price; asks for one if the group is above the plan's highest step.
export async function planNewExclusive(params: {
  bookingId?: string; fallbackPlanId: string; guests: number; from: string; to: string; bracket: BandChoice;
}): Promise<{ nights: ExclusiveNight[]; notices: string[] }> {
  const ctx: PricingContext = { ...params, plans: await loadExclusivePlans() };
  requirePriceNeeded(params.bracket, nightsOfStay(params.from, params.to).map((date) => planFor(ctx, date)), params.guests);
  const { nights, gaps } = splitGaps(nightsOfStay(params.from, params.to).map((date) => priceNight(ctx, date, undefined, params.bracket)));
  const unpriced = gaps.filter((g) => g.code !== 'ABOVE_TOP_BRACKET');
  if (unpriced.length > 0) throw gapError(unpriced);
  if (gaps[0]) {
    const details: ExclusiveConfirmation = { needsPrice: true, guests: params.guests };
    throw new ApiError(409, 'EXCLUSIVE_CONFIRM', gaps[0].message, details);
  }
  return { nights, notices: warningsFor(nights) };
}

export function emptyFolio(bookingId: string, rest: Pick<ExclusiveFolio, 'fallbackPlanId' | 'guests' | 'start' | 'end' | 'hasRooms' | 'status'>): ExclusiveFolio {
  return { bookingId, ...rest, nights: new Map(), charges: [] };
}

function pricingOf(folio: ExclusiveFolio, plans: ExclusivePlan[]): PricingContext {
  return { plans, fallbackPlanId: folio.fallbackPlanId, guests: folio.guests };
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
    ...charged.map(({ rowId: _row, updatedAt: _updated, chargeId: _charge, isReceipted, isBandReceipted: _bandReceipted, ...n }) => ({
      ...n,
      bands: n.bands.map(stepOf),
      status: isReceipted ? ('receipted' as const) : ('charged' as const),
      tiedWith: n.isPicked || n.isManual ? [] : (resolvePlanForNight(active, n.date)?.tiedWith ?? []),
    })),
    ...open.map((n) => ({ ...n, status: 'uncharged' as const, tiedWith: [] })),
  ].sort((a, b) => (a.date < b.date ? -1 : 1));
  // Every plan this stay uses, each with the guests its price includes. Null
  // when that was never entered: nothing can be charged on it until it is.
  const planIds = new Set(stay.map((d) => {
    const n = folio.nights.get(d);
    return isCharged(n) ? n.ratePlanId : planFor(ctx, d, n)?.id;
  }));
  return {
    guests: folio.guests,
    plans: plans.filter((p) => planIds.has(p.id)).map((p) => ({ name: p.name, includedGuests: p.includedGuests })),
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

function blankNight(date: string): ExclusiveNight {
  return { date, ratePlanId: null, ratePlanName: null, isPicked: false, unitPrice: 0, planUnitPrice: null, isManual: false, reason: null, ...NO_BANDS, extraGuests: 0 };
}

export async function setExclusiveNight(bookingId: string, date: string, change: NightChange, actor: BillingActor) {
  const folio = await requireExclusiveFolio(bookingId);
  const current = folio.nights.get(date);
  if (!isCharged(current) && !nightsOfStay(folio.start, folio.end).includes(date)) throw new ApiError(422, 'VALIDATION_ERROR', `${formatNight(date)} is not a night of this stay.`);
  if (current?.isReceipted || current?.isBandReceipted) throw new ApiError(409, 'ALREADY_RECEIPTED', `${formatNight(date)} is already on an issued receipt. Void that receipt first.`);
  const kept = current ?? blankNight(date);
  const choice: ExclusiveNight =
    change.kind === 'PLAN'
      ? { ...kept, isPicked: true, ratePlanId: change.ratePlanId, isManual: false, reason: null }
      : change.kind === 'PRICE'
        ? { ...kept, isManual: true, unitPrice: change.unitPrice, reason: change.reason }
        : { ...kept, isPicked: false, isManual: false, reason: null, ...NO_BANDS };
  const priced = priceNight(pricingOf(folio, await loadExclusivePlans()), date, choice);
  if (isGap(priced)) throw gapError([priced]);
  await inRoomTransaction(async (tx) => {
    if (current?.chargeId) await syncExclusive(tx, folio, sortedNights(folio).filter(isCharged).map((n) => (n.date === date ? priced : n)), actor);
    else if (change.kind === 'AUTO') {
      if (current) await tx.bookingNight.delete({ where: { id: current.rowId } });
    } else await writeRow(tx, folio, priced, null, () => null);
  });
}

type ExclusiveCharge = { id: string; bookingId: string };

async function loadLine(charge: ExclusiveCharge) {
  const folio = await requireExclusiveFolio(charge.bookingId);
  if (folio.charges.find((c) => c.id === charge.id)?.isReceipted) throw new ApiError(409, 'ALREADY_RECEIPTED', 'This charge is already on an issued receipt. Void that receipt first.');
  const nights = sortedNights(folio).filter(isCharged);
  const stepOn = (n: NightState) => n.bands.find((b) => b.chargeId === charge.id);
  return { folio, nights, isBand: nights.some(stepOn), stepOn, isOn: (n: NightState) => n.chargeId === charge.id || stepOn(n) !== undefined };
}

// Whether the cashier set anything about this night's extra guests.
const hasTypedStep = (n: ExclusiveNight) => n.isBandManual || n.bands.some((b) => b.isManual);

function withStep(n: ExclusiveNight, fromGuests: number, change: Partial<Step>): ExclusiveNight {
  return { ...n, bands: n.bands.map((b) => (b.fromGuests === fromGuests ? { ...stepOf(b), ...change } : b)) };
}

export async function overrideExclusiveCharge(charge: ExclusiveCharge, unitPrice: number, reason: string, actor: BillingActor) {
  const { folio, nights, stepOn, isOn } = await loadLine(charge);
  const desired = nights.map((n) => {
    if (!isOn(n)) return n;
    const step = stepOn(n);
    return step ? withStep(n, step.fromGuests, { price: unitPrice, isManual: true, reason }) : { ...n, unitPrice, isManual: true, reason };
  });
  await inRoomTransaction((tx) => syncExclusive(tx, folio, desired, actor));
}

// Puts one line back to the plan's price and leaves the others alone.
export async function releaseExclusiveCharge(charge: ExclusiveCharge, actor: BillingActor) {
  const { folio, nights, stepOn, isOn } = await loadLine(charge);
  const plans = await loadExclusivePlans();
  const ctx = pricingOf(folio, plans);
  const { nights: desired, gaps } = splitGaps<ExclusiveNight>(
    nights.map((n) => {
      if (!isOn(n)) return n;
      const step = stepOn(n);
      if (!step) {
        const priced = priceNight(ctx, n.date, { ...n, isManual: false, reason: null }, { kind: 'KEEP' });
        // Pricing a night again must not mark its extra guests as kept.
        return isGap(priced) ? priced : { ...priced, extraGuests: n.extraGuests, bands: n.bands, isBandManual: n.isBandManual, bandReason: n.bandReason };
      }
      const plan = plans.find((p) => p.id === n.ratePlanId);
      if (n.isBandManual) {
        // Its steps were kept as a whole, so the plan decides them all again,
        // for the guests there were that night.
        const others = { ...n, bands: n.bands.filter((b) => b !== step) };
        const bands = bandsFor(plan, n.date, (plan?.includedGuests ?? 0) + n.extraGuests, { kind: 'AUTO' }, others);
        return isGap(bands) ? bands : { ...n, ...bands };
      }
      const own = ladderStep(plan, step);
      if (!own) return { date: n.date, code: 'RATE_PLAN_RATE_MISSING' as const, message: `"${n.ratePlanName}" has no price for "${bracketLabel(step)}".` };
      return withStep(n, step.fromGuests, { price: Number(own.price), planPrice: Number(own.price), isManual: false, reason: null });
    }),
  );
  if (gaps.length > 0) throw gapError(gaps, ' There is no plan price to go back to.');
  if (desired.some((n) => stepOn(folio.nights.get(n.date)!) && !n.bands.some(isBilled))) {
    throw new ApiError(422, 'RATE_PLAN_RATE_MISSING', 'The plan charges nothing for extra guests on these nights, so there is no plan price to go back to. Keep this price or delete the line.');
  }
  await inRoomTransaction((tx) => syncExclusive(tx, folio, desired, actor));
}

// Takes nights off all their lines, keeping what a cashier chose for them
// so charging again doesn't silently drop an agreed price.
async function unchargeNights(tx: Tx, folio: ExclusiveFolio, drop: NightState[], actor: BillingActor) {
  const dates = new Set(drop.map((n) => n.date));
  await syncExclusive(tx, folio, sortedNights(folio).filter((n) => isCharged(n) && !dates.has(n.date)), actor);
  for (const n of drop) {
    if (n.isPicked || n.isManual || hasTypedStep(n)) await writeRow(tx, folio, n, null, () => null);
    else await tx.bookingNight.delete({ where: { id: n.rowId } });
  }
}

// Deleting the nightly price takes its extra guests with it. Deleting one
// step's line leaves the other steps, and is remembered: the next change must not bring it back.
export async function deleteExclusiveCharge(charge: ExclusiveCharge, actor: BillingActor) {
  const { folio, nights, isBand, stepOn, isOn } = await loadLine(charge);
  const affected = nights.filter(isOn);
  if (!isBand && affected.some((n) => n.isBandReceipted)) throw new ApiError(409, 'ALREADY_RECEIPTED', 'The extra guests for these nights are already on an issued receipt. Void that receipt first.');
  await inRoomTransaction((tx) =>
    isBand
      ? syncExclusive(tx, folio, nights.map((n) => (isOn(n) ? withStep(n, stepOn(n)!.fromGuests, { price: null, isManual: true, reason: 'Extra-guest line deleted' }) : n)), actor)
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
  const notices: string[] = [];

  let added: ExclusiveNight[] = [];
  if (charged.length > 0) {
    const ctx = pricingOf(folio, await loadExclusivePlans());
    const results = stay
      .filter((d) => !isCharged(folio.nights.get(d)))
      .map((date) => {
        const priced = priceNight(ctx, date, folio.nights.get(date));
        if (!isGap(priced) || priced.code !== 'ABOVE_TOP_BRACKET') return priced;
        // Charge what the plan does price; warningsFor says who is left.
        return priceNight(ctx, date, folio.nights.get(date), { kind: 'COVERED' });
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
  if (changesBill && !confirm) {
    throw new ApiError(
      409,
      'STAY_CHANGE',
      `Exclusive stay: ${countOf(charged.length, 'night')} → ${countOf(desired.length, 'night')}, ${peso(oldAmount)} → ${peso(newAmount)}. Confirm to change the checkout date.`,
      {
        unitCode: 'Exclusive stay', oldNights: charged.length, newNights: desired.length, oldAmount, newAmount, added: exclusiveLines(added),
        notes: [...notices, ...droppedPrices],
      },
    );
  }
  const outcome = {
    unitCode: 'Exclusive stay', oldCheckOut: folio.end, newCheckOut: checkOut, isCharged: charged.length > 0,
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
export { bandsFor, blankNight, gapError, hasTypedStep, isCharged, isGap, ladderStep, listDates, priceNight, pricingOf, requirePriceNeeded, sortedNights, totalOf, warningsFor };
