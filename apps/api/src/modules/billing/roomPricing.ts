import type { ChargeTypeKey } from '@lwwbr/shared';
import { ApiError } from '../../lib/apiError.js';
import { roundMoney } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import { resolveRatePlanRate } from '../rateplans/service.js';

export interface BillingActor {
  id: string;
}

// Something about a room's charge the cashier has to be told: a room
// left uncharged, or billed for less than the stay may owe.
export interface RoomChargeNotice {
  unitCode: string;
  message: string;
}

export interface PricedUnit {
  code: string;
  unitType: { id: string; name: string; defaultCapacity: number };
}

export interface ChargeLine {
  description: string;
  qty: number;
  unitPrice: number;
}

export function countOf(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

export function peso(amount: number): string {
  return `₱${amount.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function amountOf(line: { qty: number; unitPrice: number }): number {
  return roundMoney(line.qty * line.unitPrice);
}

// "Standard" is left off: every room defaults to it, so naming it on an
// ordinary receipt is noise. Any other plan is named, so a guest asking
// why a night costs ₱2,500 can read the answer.
export function planSuffix(planName: string | null): string {
  return planName === null || planName === 'Standard' ? '' : ` — ${planName}`;
}

// qty is the real count billed (guest-nights, or guests for a day tour)
// and unitPrice stays the plan's own rate, never a derived figure: this
// lands on a BIR receipt line. nights is null for a day tour.
export function extraPersonLine(guests: number, nights: number | null, unit: PricedUnit, unitPrice: number): ChargeLine {
  return {
    qty: guests * (nights ?? 1),
    unitPrice,
    description: `Extra person × ${countOf(guests, 'guest')}${nights === null ? '' : ` × ${countOf(nights, 'night')}`} — ${unit.unitType.name} (${unit.code})`,
  };
}

export const NO_GUEST_COUNT_WARNING = "Guest count for this room isn't on file — extra-person billing wasn't checked.";

export function unbilledGuestsWarning(guests: number, unit: PricedUnit, planName: string): string {
  return `${countOf(guests, 'guest')} over capacity weren't billed — no extra-person rate set for ${unit.unitType.name} under ${planName}`;
}

export interface PricedDayTour {
  room: ChargeLine;
  extraPerson: ChargeLine | null;
  warning: string | null;
}

// A day tour has no nights: one flat admission on the booking's own plan,
// and extra guests billed once per head. A missing day-tour rate fails
// loudly instead of falling back to the nightly rate, which would
// overcharge (spec.md §13 decision 38).
export async function priceDayTour(unit: PricedUnit, pax: number | null, ratePlanId: string): Promise<PricedDayTour> {
  const { dayTourRate, extraPersonRate, ratePlanName } = await resolveRatePlanRate(ratePlanId, unit.unitType.id);
  if (dayTourRate === null) {
    throw new ApiError(
      422,
      'RATE_PLAN_DAYTOUR_RATE_MISSING',
      `"${ratePlanName}" has no day-tour rate set for ${unit.unitType.name} — set one in Rate Plans before charging a day tour under it.`,
    );
  }
  const room = { description: `${unit.unitType.name} (${unit.code}) — Day tour${planSuffix(ratePlanName)}`, qty: 1, unitPrice: dayTourRate };
  if (pax === null) return { room, extraPerson: null, warning: NO_GUEST_COUNT_WARNING };
  const guests = Math.max(0, pax - unit.unitType.defaultCapacity);
  if (guests === 0) return { room, extraPerson: null, warning: null };
  if (extraPersonRate === null) return { room, extraPerson: null, warning: unbilledGuestsWarning(guests, unit, ratePlanName) };
  return { room, extraPerson: extraPersonLine(guests, null, unit, extraPersonRate), warning: null };
}

export const LATEST_OVERRIDE = {
  overrides: { select: { releasedToPlan: true }, orderBy: { createdAt: 'desc' }, take: 1 },
} as const;

// Whether the charge carries a cashier's price right now, not whether it
// ever did. Expects LATEST_OVERRIDE's shape: newest row first.
export function isManuallyPriced(charge: { overrides: { releasedToPlan: boolean }[] }): boolean {
  const latest = charge.overrides[0];
  return latest !== undefined && !latest.releasedToPlan;
}

// A charge and its optional extra-person line, written together. Always
// called inside a transaction: an over-capacity room charge without its
// paired line would look like nothing was owed for the extra guests.
export async function createChargeWithExtraPerson(
  tx: Pick<typeof prisma, 'folioCharge'>,
  charge: {
    bookingId: string;
    source: 'ROOM' | 'EXCLUSIVE';
    sourceId: string | null;
    ratePlanId: string | null;
    chargeType: ChargeTypeKey;
  },
  room: ChargeLine,
  extraPerson: ChargeLine | null,
  actor: BillingActor,
  postedAt = new Date(),
) {
  const posted = { postedById: actor.id, postedAt };
  const created = await tx.folioCharge.create({ data: { ...charge, ...room, amount: amountOf(room), ...posted } });
  if (extraPerson) {
    await tx.folioCharge.create({
      data: { ...charge, ...extraPerson, parentChargeId: created.id, amount: amountOf(extraPerson), ...posted, postedAt: new Date(postedAt.getTime() + 1) },
    });
  }
  return created;
}
