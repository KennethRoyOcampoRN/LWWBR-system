import type { ChargeTypeKey, RatePlanKindKey } from '@lwwbr/shared';
import { ApiError } from '../../lib/apiError.js';
import { formatNight, manilaDateKey, resolveManilaDate } from '../../lib/manilaDate.js';
import { prisma } from '../../lib/prisma.js';
import { findPlanTies, resolvePlanForNight } from './nightPlans.js';
import type { CreateRatePlanInput, SetExclusiveRateInput, SetRatePlanRateInput, UpdateRatePlanInput } from './schema.js';

interface RatePlanActor {
  id: string;
}

function ratePlanRateToJson<T extends { rate: unknown; dayTourRate: unknown; extraPersonRate: unknown }>(rate: T) {
  return {
    ...rate,
    rate: Number(rate.rate),
    dayTourRate: rate.dayTourRate === null ? null : Number(rate.dayTourRate),
    extraPersonRate: rate.extraPersonRate === null ? null : Number(rate.extraPersonRate),
  };
}

function ratePlanToJson<
  T extends { rates?: { rate: unknown; dayTourRate: unknown; extraPersonRate: unknown }[]; exclusiveRate: unknown; brackets?: { price: unknown }[] },
>(plan: T) {
  return {
    ...plan,
    exclusiveRate: plan.exclusiveRate == null ? null : Number(plan.exclusiveRate),
    rates: plan.rates?.map(ratePlanRateToJson),
    brackets: plan.brackets?.map((b) => ({ ...b, price: Number(b.price) })),
  };
}

const RATE_PLAN_INCLUDE = {
  rates: { include: { unitType: { select: { id: true, name: true } } } },
  brackets: { orderBy: { fromGuests: 'asc' } },
} as const;

// Lightweight listing for the cashier-facing picker (billing/router.ts's
// GET /bookings/:bookingId/rate-plans) — just id/name, not the full
// admin shape listRatePlans returns (nested RatePlanRate rows, inactive
// and soft-deleted plans included). A cashier chooses from active plans
// only; an inactive or deleted one is never offered, only ever reached
// historically via a FolioCharge.ratePlanId that already points at one.
// Exclusive plans are left out unless asked for: a walk-up check-in can't use
// one (decision 78).
export async function listActiveRatePlans(includeExclusive = false) {
  return prisma.ratePlan.findMany({
    where: { deletedAt: null, isActive: true, ...(includeExclusive ? {} : { kind: 'ROOM' as const }) },
    select: { id: true, name: true, kind: true },
    orderBy: { name: 'asc' },
  });
}

export async function listRatePlans() {
  const plans = await prisma.ratePlan.findMany({
    where: { deletedAt: null },
    include: RATE_PLAN_INCLUDE,
    orderBy: { createdAt: 'asc' },
  });
  // Only active plans price anything, so only they can tie. Shown here
  // because this is where a tie can be fixed; the counter just gets the
  // winner.
  // Room and exclusive plans never compete (decision 77), so nor can they
  // tie.
  const ties = new Map([false, true].flatMap((exclusive) => [...findPlanTies(plans.filter((p) => p.isActive && (p.kind === 'EXCLUSIVE') === exclusive))]));
  return plans.map((p) => ({ ...ratePlanToJson(p), ties: ties.get(p.id) ?? [] }));
}

// A plan applies to nights by date range only when both ends are set; one
// alone would silently never apply.
function requireValidRange(startDate: string | null, endDate: string | null) {
  if (Boolean(startDate) !== Boolean(endDate)) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'Set both a first and a last date, or neither.');
  }
  if (startDate && endDate && endDate < startDate) {
    throw new ApiError(422, 'VALIDATION_ERROR', `The last date can't be before ${formatNight(startDate)}.`);
  }
}

export async function createRatePlan(input: CreateRatePlanInput, actor: RatePlanActor) {
  requireValidRange(input.startDate ?? null, input.endDate ?? null);
  const plan = await prisma.ratePlan.create({
    data: {
      name: input.name,
      startDate: input.startDate ? resolveManilaDate(input.startDate) : null,
      endDate: input.endDate ? resolveManilaDate(input.endDate) : null,
      weekdayMask: input.weekdayMask ?? null,
      kind: input.kind,
      createdById: actor.id,
    },
    include: RATE_PLAN_INCLUDE,
  });
  return ratePlanToJson(plan);
}

async function requireRatePlan(id: string) {
  const plan = await prisma.ratePlan.findFirst({ where: { id, deletedAt: null } });
  if (!plan) {
    throw new ApiError(404, 'NOT_FOUND', 'Rate plan not found');
  }
  return plan;
}

export async function updateRatePlan(id: string, input: UpdateRatePlanInput, _actor: RatePlanActor) {
  const existing = await requireRatePlan(id);
  if (input.startDate !== undefined || input.endDate !== undefined) {
    const current = (date: Date | null) => (date ? manilaDateKey(date) : null);
    requireValidRange(
      input.startDate === undefined ? current(existing.startDate) : input.startDate,
      input.endDate === undefined ? current(existing.endDate) : input.endDate,
    );
  }
  const plan = await prisma.ratePlan.update({
    where: { id },
    data: {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.startDate !== undefined ? { startDate: input.startDate ? resolveManilaDate(input.startDate) : null } : {}),
      ...(input.endDate !== undefined ? { endDate: input.endDate ? resolveManilaDate(input.endDate) : null } : {}),
      ...(input.weekdayMask !== undefined ? { weekdayMask: input.weekdayMask } : {}),
      ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
    },
    include: RATE_PLAN_INCLUDE,
  });
  return ratePlanToJson(plan);
}

// Spec.md §13 decision 29: soft-delete only, same posture as every other
// model in this codebase — FolioCharge.ratePlanId is purely historical
// (the charge's own unitPrice is already the frozen, resolved number),
// so nothing downstream needs this row to keep existing; it's deleted
// so it stops being offered or suggested, not because anything would
// break if it disappeared.
export async function deleteRatePlan(id: string, _actor: RatePlanActor) {
  await requireRatePlan(id);
  await prisma.ratePlan.update({ where: { id }, data: { deletedAt: new Date() } });
  return { id };
}

// Upsert, not a plain update — the Setup UI's "fill in a rate for every
// room type" flow calls this once per unit type, and the first call for
// any given (plan, unitType) pair has no existing row to update yet.
// Spec.md §13 decision 37: dayTourRate/extraPersonRate are a full
// replace on every call (undefined treated the same as null), matching
// the schema's own doc comment — the Setup Rates editor always submits
// its whole current draft row, never a partial one.
export async function setRatePlanRate(ratePlanId: string, unitTypeId: string, input: SetRatePlanRateInput, _actor: RatePlanActor) {
  const plan = await requireRatePlan(ratePlanId);
  if (plan.kind === 'EXCLUSIVE') throw new ApiError(422, 'VALIDATION_ERROR', `"${plan.name}" is an exclusive plan. It has one price for the whole resort, not a rate per room type.`);
  const unitType = await prisma.unitType.findFirst({ where: { id: unitTypeId, deletedAt: null } });
  if (!unitType) {
    throw new ApiError(404, 'NOT_FOUND', 'Unit type not found');
  }
  const dayTourRate = input.dayTourRate ?? null;
  const extraPersonRate = input.extraPersonRate ?? null;
  const rate = await prisma.ratePlanRate.upsert({
    where: { ratePlanId_unitTypeId: { ratePlanId, unitTypeId } },
    create: { ratePlanId, unitTypeId, rate: input.rate, dayTourRate, extraPersonRate },
    update: { rate: input.rate, dayTourRate, extraPersonRate },
  });
  return ratePlanRateToJson(rate);
}

// Spec.md §13 decision 29: the deliberate "fail loudly" escape hatch —
// removing a plan's rate for one room type means that room type can no
// longer be charged under this plan at all (resolveRatePlanRate below
// 422s rather than falling through to anything), not that it silently
// prices at zero or at UnitType.baseRate. Exists specifically so the
// client's own two failure scenarios (every plan deactivated; a plan
// missing a rate for one room type) are both reachable and testable.
export async function setExclusiveRate(ratePlanId: string, input: SetExclusiveRateInput, _actor: RatePlanActor) {
  const plan = await requireRatePlan(ratePlanId);
  if (plan.kind !== 'EXCLUSIVE') throw new ApiError(422, 'VALIDATION_ERROR', `"${plan.name}" is priced per room type, not as an exclusive rate.`);
  await prisma.$transaction(async (tx) => {
    await tx.ratePlan.update({ where: { id: ratePlanId }, data: { exclusiveRate: input.rate, includedGuests: input.includedGuests } });
    await tx.ratePlanBracket.deleteMany({ where: { ratePlanId } });
    for (const bracket of input.brackets) await tx.ratePlanBracket.create({ data: { ratePlanId, ...bracket } });
  });
  return ratePlanToJson(await prisma.ratePlan.findUniqueOrThrow({ where: { id: ratePlanId }, include: RATE_PLAN_INCLUDE }));
}

export async function deleteRatePlanRate(ratePlanId: string, unitTypeId: string, _actor: RatePlanActor) {
  const existing = await prisma.ratePlanRate.findUnique({ where: { ratePlanId_unitTypeId: { ratePlanId, unitTypeId } } });
  if (!existing) {
    throw new ApiError(404, 'NOT_FOUND', 'This rate plan has no rate set for this room type.');
  }
  await prisma.ratePlanRate.delete({ where: { ratePlanId_unitTypeId: { ratePlanId, unitTypeId } } });
  return { ratePlanId, unitTypeId };
}

// Spec.md §13 decision 29 (2026-11-15): the client's own requirement —
// "a room with no price under the selected plan needs to fail loudly
// rather than silently charge zero." No fallback to UnitType.baseRate
// here at all, not even for the seeded "Standard" plan — every plan,
// Standard included, must have complete RatePlanRate coverage, or the
// one room type it's missing 422s exactly the way any other plan's gap
// would. This is what billing/service.ts's priceRoomCharge calls to
// turn a cashier's chosen ratePlanId into an actual number.
// Spec.md §13 decision 38 (2026-11-19, built 2026-11-26): dayTourRate/
// extraPersonRate returned alongside rate — one resolved call, not a
// second query, now that priceRoomCharge needs all three. Both stay
// nullable: a plan can have a nightly rate with no day-tour or
// extra-person rate set yet for a given room type, which is a real,
// expected gap (see priceRoomCharge's own handling of each), not an
// error at this layer the way a missing nightly rate already is.
export async function resolveRatePlanRate(
  ratePlanId: string,
  unitTypeId: string,
): Promise<{ rate: number; dayTourRate: number | null; extraPersonRate: number | null; ratePlanName: string }> {
  const plan = await prisma.ratePlan.findFirst({ where: { id: ratePlanId, deletedAt: null } });
  if (!plan || !plan.isActive) {
    throw new ApiError(
      422,
      'RATE_PLAN_INACTIVE',
      'This rate plan is no longer active — pick a different one before charging this room.',
    );
  }
  const rate = await prisma.ratePlanRate.findUnique({ where: { ratePlanId_unitTypeId: { ratePlanId, unitTypeId } } });
  if (!rate) {
    throw new ApiError(
      422,
      'RATE_PLAN_RATE_MISSING',
      `"${plan.name}" has no rate set for this room type yet — set one in Rate Plans before charging a room under it.`,
    );
  }
  return {
    rate: Number(rate.rate),
    // `?? null`, not a strict null check: real Prisma rows always carry
    // both columns (null or a value), but a test mock that only sets
    // `{ rate }` leaves these `undefined` — treated the same as `null`
    // here rather than producing `Number(undefined)` (NaN).
    dayTourRate: rate.dayTourRate == null ? null : Number(rate.dayTourRate),
    extraPersonRate: rate.extraPersonRate == null ? null : Number(rate.extraPersonRate),
    ratePlanName: plan.name,
  };
}

// Spec.md §13 decision 29: "remembered" half of the per-booking rate
// plan memory — the newest ROOM FolioCharge with a non-null ratePlanId
// across every Booking row the cashier's own gatherBookingIdsForBilling
// already gathers for this external booking group. Deliberately not
// filtered on FolioCharge.status: a charge that was later voided or
// deleted still reflects a real choice the cashier made for this
// booking a moment ago, which is exactly what this exists to recall —
// only a soft-deleted row (deletedAt) is excluded, same as every other
// query in this codebase that reads "this booking's charges."
export async function getLastUsedRatePlanId(bookingIds: string[]): Promise<string | null> {
  const last = await prisma.folioCharge.findFirst({
    where: { bookingId: { in: bookingIds }, source: 'ROOM', ratePlanId: { not: null }, deletedAt: null },
    orderBy: { postedAt: 'desc' },
  });
  return last?.ratePlanId ?? null;
}

interface RatePlanSuggestion {
  ratePlanId: string | null;
  reason: 'remembered' | 'date-match' | 'standard-default' | 'none';
}

// The plan a booking starts with. For an overnight stay that is only the
// fallback for nights no dated plan covers, so it is Standard: offering a
// date-matched plan would stretch it over every uncovered night (spec.md
// §13 decision 58). A day tour is priced whole on this plan, so it still
// gets the group's last plan, or the one covering its date.
export async function suggestFallbackPlan(params: { bookingIds: string[]; dayTourDate: string | null }): Promise<RatePlanSuggestion> {
  if (params.dayTourDate) {
    const lastUsed = params.bookingIds.length > 0 ? await getLastUsedRatePlanId(params.bookingIds) : null;
    const plans = await prisma.ratePlan.findMany({ where: { deletedAt: null, isActive: true, kind: 'ROOM' } });
    if (lastUsed && plans.some((p) => p.id === lastUsed)) return { ratePlanId: lastUsed, reason: 'remembered' };
    const match = resolvePlanForNight(plans, params.dayTourDate);
    if (match) return { ratePlanId: match.plan.id, reason: 'date-match' };
  }
  const standard = await prisma.ratePlan.findFirst({ where: { name: 'Standard', kind: 'ROOM', deletedAt: null, isActive: true } });
  return standard ? { ratePlanId: standard.id, reason: 'standard-default' } : { ratePlanId: null, reason: 'none' };
}

// Spec.md §13 decision 29: a three-room booking could otherwise drift
// across plans without anyone noticing — the client's own concern.
// Mismatch is only ever checked against the "remembered" rung above
// (reason: 'remembered'); if nothing has been charged under a plan yet
// for this booking group, there's nothing to mismatch against, so this
// returns false rather than warning on the very first room charged.
export async function checkRatePlanMismatch(
  bookingIds: string[],
  chosenRatePlanId: string,
): Promise<{ mismatched: boolean; lastRatePlanId: string | null }> {
  const lastRatePlanId = await getLastUsedRatePlanId(bookingIds);
  return { mismatched: lastRatePlanId !== null && lastRatePlanId !== chosenRatePlanId, lastRatePlanId };
}

// Spec.md §13 decision 53 (2026-12-21): the one place "does this plan
// cover this room" is actually answered, shared by both callers that
// need it rather than written twice — the cashier-facing picker's own
// per-plan annotation (listRatePlanOptionsForBooking, billing/
// service.ts) and the plan-switch endpoint's all-or-nothing refusal
// (switchBookingRatePlan, same file). A room "covered" by a plan means
// exactly what resolveRatePlanRate checks: a RatePlanRate row exists
// for (that plan, that room's unit type) — extraPersonRate/dayTourRate
// are deliberately not part of this check, same as resolveRatePlanRate
// itself, which 422s on a missing nightly rate but never on those two.
export interface RatePlanCoverageRoom {
  bookingUnitId: string;
  unitCode: string;
  unitTypeId: string;
  unitTypeName: string;
}

export async function findUncoveredRooms(
  ratePlanId: string,
  rooms: RatePlanCoverageRoom[],
): Promise<RatePlanCoverageRoom[]> {
  if (rooms.length === 0) return [];
  const unitTypeIds = [...new Set(rooms.map((r) => r.unitTypeId))];
  const rates = await prisma.ratePlanRate.findMany({
    where: { ratePlanId, unitTypeId: { in: unitTypeIds } },
    select: { unitTypeId: true },
  });
  const covered = new Set(rates.map((r) => r.unitTypeId));
  return rooms.filter((r) => !covered.has(r.unitTypeId));
}

// All-or-nothing coverage refusal, shared by booking creation and the
// plan switch so the two can't disagree about what "covered" means or
// how a gap is named. dayTourRate is checked separately because it is
// nullable on an otherwise-covered row.
export async function requirePlanCoversRooms(
  plan: { id: string; name: string },
  rooms: (RatePlanCoverageRoom & { chargeType: ChargeTypeKey })[],
  refusal: 'Booking refused' | 'Switch refused',
): Promise<void> {
  const nameRooms = (gaps: RatePlanCoverageRoom[]) => gaps.map((r) => `${r.unitCode} (${r.unitTypeName})`).join(', ');
  const uncovered = await findUncoveredRooms(plan.id, rooms);
  if (uncovered.length > 0) {
    throw new ApiError(
      422,
      'RATE_PLAN_RATE_MISSING',
      `"${plan.name}" has no rate set for: ${nameRooms(uncovered)}. ${refusal} — set the missing rate(s) first, or choose a different plan.`,
    );
  }

  const dayTourRooms = rooms.filter((r) => r.chargeType === 'DAY_TOUR');
  if (dayTourRooms.length === 0) return;
  const missing = await prisma.ratePlanRate.findMany({
    where: { ratePlanId: plan.id, unitTypeId: { in: [...new Set(dayTourRooms.map((r) => r.unitTypeId))] }, dayTourRate: null },
    select: { unitTypeId: true },
  });
  const missingTypeIds = new Set(missing.map((r) => r.unitTypeId));
  const dayTourGaps = dayTourRooms.filter((r) => missingTypeIds.has(r.unitTypeId));
  if (dayTourGaps.length > 0) {
    throw new ApiError(
      422,
      'RATE_PLAN_DAYTOUR_RATE_MISSING',
      `"${plan.name}" has no day-tour rate set for: ${nameRooms(dayTourGaps)}. ${refusal} — set the missing rate(s) first, or choose a different plan.`,
    );
  }
}

export interface RatePlanOption {
  id: string;
  name: string;
  kind: RatePlanKindKey;
  // Spec.md §13 decision 53: annotated, never filtered out of the
  // picker — a plan right for some of a multi-room booking's rooms and
  // wrong for others is still a real, selectable choice (the cashier
  // may only be charging the rooms it does cover right now), so hiding
  // it would remove information rather than add clarity. One entry per
  // uncovered room, not de-duplicated by unit type, so "fam 1" and
  // "fam 2" both show up if both are uncovered.
  uncoveredUnits: { unitCode: string; unitTypeName: string }[];
}

export async function annotateRatePlanCoverage(
  plans: { id: string; name: string; kind: RatePlanKindKey }[],
  rooms: RatePlanCoverageRoom[],
): Promise<RatePlanOption[]> {
  if (rooms.length === 0 || plans.length === 0) {
    return plans.map((p) => ({ ...p, uncoveredUnits: [] }));
  }
  const unitTypeIds = [...new Set(rooms.map((r) => r.unitTypeId))];
  const rates = await prisma.ratePlanRate.findMany({
    where: { ratePlanId: { in: plans.map((p) => p.id) }, unitTypeId: { in: unitTypeIds } },
    select: { ratePlanId: true, unitTypeId: true },
  });
  const coveredByPlan = new Map<string, Set<string>>();
  for (const rate of rates) {
    if (!coveredByPlan.has(rate.ratePlanId)) coveredByPlan.set(rate.ratePlanId, new Set());
    coveredByPlan.get(rate.ratePlanId)!.add(rate.unitTypeId);
  }
  return plans.map((plan) => {
    // An exclusive plan prices no room, so it can't be missing one.
    if (plan.kind === 'EXCLUSIVE') return { id: plan.id, name: plan.name, kind: plan.kind, uncoveredUnits: [] };
    const covered = coveredByPlan.get(plan.id) ?? new Set<string>();
    const uncoveredUnits = rooms
      .filter((r) => !covered.has(r.unitTypeId))
      .map((r) => ({ unitCode: r.unitCode, unitTypeName: r.unitTypeName }));
    return { id: plan.id, name: plan.name, kind: plan.kind, uncoveredUnits };
  });
}

// Spec.md §13 decision 53 (2026-12-21), item 1: CashierPage.tsx's own
// picker — a plan has to be chosen *before* a Booking row (and its
// BookingUnits) exist, so listRatePlanOptionsForBooking (which reads a
// real booking's live rooms) doesn't apply here. Same two things that
// function returns — a suggestion and per-plan coverage — computed
// against the room(s) and dates the cashier has typed into the
// creation form so far, nothing persisted or priced as a side effect.
export async function listRatePlanOptionsForNewBooking(
  unitIds: string[],
  checkInDate: string,
  chargeType: ChargeTypeKey,
  includeExclusive = false,
) {
  const units = await prisma.unit.findMany({
    where: { id: { in: unitIds }, deletedAt: null },
    include: { unitType: true },
  });
  const [activePlans, suggestion] = await Promise.all([
    listActiveRatePlans(includeExclusive),
    suggestFallbackPlan({ bookingIds: [], dayTourDate: chargeType === 'DAY_TOUR' ? checkInDate : null }),
  ]);
  const rooms = units.map((u) => ({
    bookingUnitId: u.id,
    unitCode: u.code,
    unitTypeId: u.unitTypeId,
    unitTypeName: u.unitType.name,
  }));
  const ratePlans = await annotateRatePlanCoverage(activePlans, rooms);
  return { ratePlans, suggestedRatePlanId: suggestion.ratePlanId, reason: suggestion.reason };
}
