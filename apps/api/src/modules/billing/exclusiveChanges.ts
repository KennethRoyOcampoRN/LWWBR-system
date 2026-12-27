import { ApiError } from '../../lib/apiError.js';
import { formatNight, manilaDateKey, nightsOfStay, resolveManilaDate } from '../../lib/manilaDate.js';
import { sumMoney } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import { inRoomTransaction } from './chargeSync.js';
import { requireNoSharedNumber } from './sharedBookingNumber.js';
import {
  asNotice, bandFor, emptyFolio, gapError, exclusiveLines, isCharged, blankNight, isGap, listDates, loadExclusivePlans, planNewExclusive, priceNight, pricingOf, requireExclusiveFolio,
  sleepsOf, sortedNights, syncExclusive, totalOf, warningsFor,
  type BandChoice, type ExclusiveFolio, type ExclusiveNight, type HeldRoom,
} from './exclusiveNights.js';
import { peso, type BillingActor } from './roomPricing.js';

// What a change of guests or plan does to an exclusive booking (spec.md §13
// decisions 79 and 84). Rooms change nothing: they are occupancy only.

export interface ExclusiveChangeInput {
  // Everyone now, children included.
  guests?: number;
  bracket: BandChoice;
  confirm: boolean;
}

export interface ExclusiveChangeDetails {
  guests: number;
  before: { description: string; qty: number; amount: number }[];
  after: { description: string; qty: number; amount: number }[];
  oldAmount: number;
  newAmount: number;
  canKeep: boolean;
  needsPrice: boolean;
  notes: string[];
}

const isStepLine = (l: { description: string }) => l.description.startsWith('Extra guests');

// The only thing that moves the extra-guest step of a night already charged,
// short of changing its plan. From tonight on, and only once confirmed.
export async function changeExclusiveGuests(bookingId: string, input: ExclusiveChangeInput & { guests: number }, actor: BillingActor) {
  const folio = await requireExclusiveFolio(bookingId);
  const { guests } = input;
  const today = manilaDateKey(new Date());
  const plans = await loadExclusivePlans();
  const charged = sortedNights(folio).filter(isCharged);
  // Past and receipted nights never change.
  const isOpen = (n: (typeof charged)[number]) => n.date >= today && !n.isReceipted && !n.isBandReceipted;
  const open = charged.filter(isOpen);

  const results = open.map((n) => {
    const band = bandFor(plans.find((p) => p.id === n.ratePlanId), n.date, guests, input.bracket, n);
    return isGap(band) ? band : { ...n, ...band };
  });
  const gaps = results.filter(isGap);
  const unpriced = gaps.filter((g) => g.code !== 'ABOVE_TOP_BRACKET');
  if (unpriced.length > 0) throw gapError(unpriced);
  const newOpen = results.filter((r): r is (typeof charged)[number] => !isGap(r));
  const byDate = new Map(newOpen.map((n) => [n.date, n]));
  const desired = charged.map((n) => byDate.get(n.date) ?? n);

  const oldAmount = totalOf(charged);
  const newAmount = totalOf(desired);
  const notes: string[] = [];
  if (input.bracket.kind !== 'KEEP') {
    const typed = open.filter((n) => n.isBandManual);
    if (typed.length > 0) {
      const price = typed[0]!.bandPrice;
      notes.push(`The ${price === null ? 'removed extra-guest charge' : `extra-guest price of ${peso(price)}`} set by hand for ${listDates(typed.map((n) => n.date))} is worked out again.`);
    }
  }
  const frozen = guests === folio.guests ? [] : charged.filter((n) => n.date >= today && !isOpen(n));
  const kept: string[] = [];
  if (frozen.length > 0) kept.push(`${listDates(frozen.map((n) => n.date))} ${frozen.length === 1 ? 'is' : 'are'} on an issued receipt and ${frozen.length === 1 ? 'stays as it is' : 'stay as they are'}. Void that receipt to change ${frozen.length === 1 ? 'it' : 'them'}.`);
  kept.push(...warningsFor(newOpen, folio.rooms));
  notes.push(...kept);

  const needsPrice = gaps.length > 0;
  if (needsPrice || (!input.confirm && oldAmount !== newAmount)) {
    const stepLines = (nights: ExclusiveNight[]) => exclusiveLines(nights).filter(isStepLine).map(({ description, qty, amount }) => ({ description, qty, amount }));
    const details: ExclusiveChangeDetails = {
      guests, before: stepLines(open), after: needsPrice ? [] : stepLines(newOpen), oldAmount, newAmount, canKeep: open.length > 0, needsPrice, notes,
    };
    const message = needsPrice ? gaps[0]!.message : `Guests: ${folio.guests} → ${guests}. Total for the stay: ${peso(oldAmount)} → ${peso(newAmount)}. Check the guest count and confirm.`;
    throw new ApiError(409, 'EXCLUSIVE_CHANGE', message, details);
  }

  await inRoomTransaction(async (tx) => {
    if (guests !== folio.guests) await tx.booking.update({ where: { id: bookingId }, data: { exclusiveGuests: guests } });
    if (open.length > 0) await syncExclusive(tx, folio, desired, actor);
  });
  return { guests, notices: kept.map(asNotice) };
}

// The stay a newly assigned room is held for. The first rooms of a booking
// count from its arrival, since the guests slept somewhere; a room added
// later in the stay starts tonight.
export function exclusiveRoomStay(folio: ExclusiveFolio): { from: string; to: string } {
  const today = manilaDateKey(new Date());
  if (folio.end <= today) throw new ApiError(409, 'STAY_ENDED', `This stay ended ${formatNight(folio.end)}. Change its checkout date first.`);
  const isFirst = folio.rooms.every((r) => r.sleeps === null);
  return { from: isFirst || folio.status !== 'CHECKED_IN' || today < folio.start ? folio.start : today, to: folio.end };
}

// ————————————————————————————————————————————————————————————
// Switching plans
// ————————————————————————————————————————————————————————————

interface SwitchTarget {
  id: string;
  name: string;
}

export interface SwitchResult {
  ratePlanId: string;
  ratePlanName: string;
  changes: { bookingUnitId: string; unitCode: string; oldAmount: number; newAmount: number; newlyCharged: boolean }[];
  notices: { unitCode: string; message: string }[];
  planNights: number;
  totalNights: number;
  oldTotal: number;
  newTotal: number;
}

function switchResult(plan: SwitchTarget, nights: ExclusiveNight[], oldAmount: number, newlyCharged: boolean, notices: string[]): SwitchResult {
  const newAmount = totalOf(nights);
  return {
    ratePlanId: plan.id, ratePlanName: plan.name, notices: notices.map(asNotice),
    changes: [{ bookingUnitId: '', unitCode: 'Exclusive use', oldAmount, newAmount, newlyCharged }],
    planNights: nights.filter((n) => n.ratePlanId === plan.id).length, totalNights: nights.length, oldTotal: oldAmount, newTotal: newAmount,
  };
}

// Exclusive to exclusive: the plan is the fallback for nights no dated plan
// covers, as for rooms. A typed nightly price or step stays.
export async function switchExclusivePlan(bookingId: string, plan: SwitchTarget, allNights: boolean, actor: BillingActor): Promise<SwitchResult> {
  const folio = await requireExclusiveFolio(bookingId);
  if ([...folio.nights.values()].some((n) => n.isReceipted || n.isBandReceipted)) {
    throw new ApiError(409, 'ALREADY_RECEIPTED', "This stay is already on an issued receipt. Void that receipt before switching the booking's plan.");
  }
  const ctx = { ...pricingOf(folio, await loadExclusivePlans()), fallbackPlanId: plan.id };
  const results = nightsOfStay(folio.start, folio.end).map((date) => {
    const current = folio.nights.get(date);
    if (!allNights) return priceNight(ctx, date, current);
    return priceNight(ctx, date, { ...(current ?? blankNight(date)), ratePlanId: plan.id, ratePlanName: plan.name, isPicked: true });
  });
  const gap = results.find(isGap);
  if (gap) throw new ApiError(422, gap.code, `${gap.message} Switch refused.`);
  const nights = results.filter((r): r is ExclusiveNight => !isGap(r));
  const oldAmount = sumMoney(folio.charges.map((c) => c.amount));
  const typed = nights.filter((n) => n.isManual || n.isBandManual);
  const notices = [...(typed.length > 0 ? [`Prices set by hand kept for ${listDates(typed.map((n) => n.date))}.`] : []), ...warningsFor(nights, folio.rooms)];
  await inRoomTransaction(async (tx) => {
    await tx.booking.update({ where: { id: bookingId }, data: { ratePlanId: plan.id } });
    await syncExclusive(tx, folio, nights, actor);
  });
  return switchResult(plan, nights, oldAmount, folio.charges.length === 0, notices);
}

// A booking billed per room becomes exclusive. Only while no room is
// charged: converting charges would have to throw away agreed prices room by
// room. The rooms' guest counts become the booking's one count.
export async function switchToExclusive(bookingId: string, plan: SwitchTarget, input: ExclusiveChangeInput, actor: BillingActor): Promise<SwitchResult> {
  const booking = await prisma.booking.findFirst({
    where: { id: bookingId, deletedAt: null },
    include: { units: { where: { deletedAt: null }, include: { unit: { include: { unitType: true } }, nights: true } } },
  });
  if (!booking) throw new ApiError(404, 'NOT_FOUND', 'Booking not found');
  const charge = await prisma.folioCharge.findFirst({ where: { bookingId, source: 'ROOM', status: 'POSTED', deletedAt: null } });
  if (charge) throw new ApiError(409, 'ROOM_CHARGES_POSTED', 'Take the room charges off first, then switch to an exclusive rate.');
  await requireNoSharedNumber(booking.referenceNo, true, bookingId);

  const live = booking.units.filter((u) => u.releasedAt === null);
  const undated = live.filter((u) => !u.occupiedTo && !booking.departureDate);
  const ends = [booking.departureDate, ...live.map((u) => u.occupiedTo)].filter((d): d is Date => d !== null).map(manilaDateKey).sort();
  if (undated.length > 0 || ends.length === 0) {
    throw new ApiError(422, 'ROOM_CHECKOUT_DATE_REQUIRED', `Enter a checkout date in Manage rooms first${undated.length > 0 ? ` for ${undated.map((u) => u.unit.code).join(', ')}` : ''}. An exclusive booking needs one.`);
  }
  const start = manilaDateKey(booking.arrivalDate);
  const end = ends.at(-1)!;
  if (end <= start) throw new ApiError(422, 'EXCLUSIVE_DAY_TOUR', 'The resort is not offered exclusively for day tours. An exclusive booking needs at least one night.');

  const rooms: HeldRoom[] = booking.units.map((u) => ({
    bookingUnitId: u.id, unitCode: u.unit.code, sleeps: sleepsOf(u.unit), from: manilaDateKey(u.occupiedFrom ?? booking.arrivalDate),
    to: u.releasedAt && u.occupiedTo ? manilaDateKey(u.occupiedTo) : end, isReleased: u.releasedAt !== null,
  }));
  const agreed = booking.units.filter((u) => u.nights.some((n) => n.isManual || n.isPicked || n.isExtraManual)).map((u) => u.unit.code);
  const notes = agreed.length > 0 ? [`Prices and plans chosen for single nights in ${agreed.join(', ')} are dropped.`] : [];
  if (input.guests === undefined) {
    const counted = live.reduce((sum, u) => sum + (u.pax ?? 0), 0);
    throw new ApiError(409, 'EXCLUSIVE_CONFIRM', ['How many guests are there in total, children included?', ...notes].join(' '), { needsPrice: false, guests: counted || null, notes });
  }
  const guests = input.guests;
  const { nights, notices } = await planNewExclusive({ bookingId, fallbackPlanId: plan.id, guests, from: start, to: end, rooms, bracket: input.bracket });
  const departureDate = resolveManilaDate(end);
  await inRoomTransaction(async (tx) => {
    await tx.booking.update({ where: { id: bookingId }, data: { ratePlanId: plan.id, exclusiveGuests: guests, departureDate } });
    await tx.bookingUnit.updateMany({ where: { bookingId, deletedAt: null }, data: { pax: null } });
    await tx.bookingUnit.updateMany({ where: { bookingId, deletedAt: null, releasedAt: null }, data: { occupiedTo: departureDate } });
    await tx.roomNight.deleteMany({ where: { bookingUnitId: { in: booking.units.map((u) => u.id) } } });
    await syncExclusive(tx, emptyFolio(bookingId, { fallbackPlanId: plan.id, guests, start, end, rooms, status: booking.status }), nights, actor);
  });
  return switchResult(plan, nights, 0, true, [...notes, ...notices]);
}
