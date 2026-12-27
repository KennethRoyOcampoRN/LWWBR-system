import { ApiError } from '../../lib/apiError.js';
import { formatNight, manilaDateKey, nightsOfStay, resolveManilaDate } from '../../lib/manilaDate.js';
import { sumMoney } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import { inRoomTransaction, type Tx } from './chargeSync.js';
import { describeConflicts, requireNoSharedNumber, type RoomConflict } from './exclusiveConflicts.js';
import {
  asNotice, bandFor, capacityOn, emptyFolio, exclusiveLines, isCharged, blankNight, isGap, listDates, loadExclusivePlans, planNewExclusive, priceNight, pricingOf, requireExclusiveFolio,
  sleepsOf, sortedNights, syncExclusive, totalOf, warningsFor,
  type BandChoice, type ExclusiveFolio, type ExclusiveNight, type HeldRoom,
} from './exclusiveNights.js';
import { countOf, peso, type BillingActor } from './roomPricing.js';

// What a change of rooms, guests or plan does to an exclusive booking (spec.md
// §13 decision 79). The nightly price never moves with the rooms; the
// extra-guest step can, from tonight on, and only once confirmed.

export interface ExclusiveChangeInput {
  // Everyone now, children included. Asked for whenever capacity changes: a
  // family that leaves takes its guests with it, and the old count would put
  // the bill up.
  guests?: number;
  bracket: BandChoice;
  confirm: boolean;
}

export interface ExclusiveChangeDetails {
  guests: number;
  oldCapacity: number | null;
  newCapacity: number | null;
  // The first night that can change.
  from: string | null;
  before: { description: string; qty: number; amount: number }[];
  after: { description: string; qty: number; amount: number }[];
  oldAmount: number;
  newAmount: number;
  canKeep: boolean;
  needsPrice: boolean;
  conflicts: RoomConflict[];
  notes: string[];
}

export interface ExclusiveChangePlan {
  notices: string[];
  apply: (tx: Tx, actor: BillingActor) => Promise<void>;
}

const isStepLine = (l: { description: string }) => l.description.startsWith('Extra guests');

// Works out the booking with `rooms` held instead, writing nothing. Throws
// EXCLUSIVE_CHANGE with the numbers while there is anything left to ask.
export async function planExclusiveChange(folio: ExclusiveFolio, rooms: HeldRoom[], input: ExclusiveChangeInput, conflicts: RoomConflict[] = []): Promise<ExclusiveChangePlan> {
  const today = manilaDateKey(new Date());
  const plans = await loadExclusivePlans();
  const guests = input.guests ?? folio.guests;
  const charged = sortedNights(folio).filter(isCharged);
  // Past and receipted nights never change. A night whose step was never
  // worked out, because no room was assigned, is still open: its extra
  // guests go on as a new charge even if its nightly price is receipted.
  const isOpen = (n: (typeof charged)[number]) => !n.isBandReceipted && (n.capacity === null || (n.date >= today && !n.isReceipted));
  const open = charged.filter(isOpen);

  const gaps: string[] = [];
  const desired: ExclusiveNight[] = charged.map((n) => {
    if (!isOpen(n)) return n;
    const band = bandFor(plans.find((p) => p.id === n.ratePlanId), n.date, guests, capacityOn(rooms, n.date), input.bracket, n);
    if (!isGap(band)) return { ...n, ...band };
    gaps.push(band.message);
    return n;
  });

  const openDates = new Set(open.map((n) => n.date));
  const newOpen = desired.filter((n) => openDates.has(n.date));
  const capacityChanged = open.some((n) => capacityOn(rooms, n.date) !== n.capacity);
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
  const frozen = charged.filter((n) => n.date >= today && !isOpen(n) && (guests !== folio.guests || capacityOn(rooms, n.date) !== n.capacity));
  const frozenNotes: string[] = [];
  if (frozen.length > 0) frozenNotes.push(`${listDates(frozen.map((n) => n.date))} ${frozen.length === 1 ? 'is' : 'are'} on an issued receipt and ${frozen.length === 1 ? 'stays as it is' : 'stay as they are'}. Void that receipt to change ${frozen.length === 1 ? 'it' : 'them'}.`);
  notes.push(...frozenNotes, ...warningsFor(newOpen));

  const needsPrice = gaps.length > 0;
  const mustAskGuests = capacityChanged && input.guests === undefined;
  if (needsPrice || mustAskGuests || (!input.confirm && (oldAmount !== newAmount || conflicts.length > 0))) {
    const first = open[0];
    const oldCapacity = first?.capacity ?? null;
    const newCapacity = first ? capacityOn(rooms, first.date) : null;
    const parts = [
      ...(conflicts.length > 0 ? [describeConflicts(conflicts)] : []),
      ...(capacityChanged ? [
            oldCapacity === null
              ? `These rooms sleep ${newCapacity}, with ${countOf(guests, 'guest')}.`
              : `The rooms sleep ${oldCapacity} → ${newCapacity ?? 0}, with ${countOf(guests, 'guest')}.`,
          ] : []),
      ...(needsPrice ? [gaps[0]!] : [`Total for the stay: ${peso(oldAmount)} → ${peso(newAmount)}.`]),
      ...(needsPrice ? [] : ['Check the guest count and confirm.']),
    ];
    const stepLines = (nights: ExclusiveNight[]) => exclusiveLines(nights).filter(isStepLine).map(({ description, qty, amount }) => ({ description, qty, amount }));
    const details: ExclusiveChangeDetails = {
      guests, oldCapacity, newCapacity, from: first?.date ?? null, before: stepLines(open), after: needsPrice ? [] : stepLines(newOpen), oldAmount, newAmount,
      canKeep: open.some((n) => n.capacity !== null), needsPrice, conflicts, notes,
    };
    throw new ApiError(409, 'EXCLUSIVE_CHANGE', parts.join(' '), details);
  }

  return {
    notices: [...frozenNotes, ...warningsFor(newOpen)],
    apply: async (tx, actor) => {
      if (guests !== folio.guests) await tx.booking.update({ where: { id: folio.bookingId }, data: { exclusiveGuests: guests } });
      if (open.length > 0) await syncExclusive(tx, folio, desired, actor);
    },
  };
}

export async function changeExclusiveGuests(bookingId: string, input: ExclusiveChangeInput & { guests: number }, actor: BillingActor) {
  const folio = await requireExclusiveFolio(bookingId);
  const plan = await planExclusiveChange(folio, folio.rooms, input);
  await inRoomTransaction((tx) => plan.apply(tx, actor));
  return { guests: input.guests, notices: plan.notices.map(asNotice) };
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
  const notices = [...(typed.length > 0 ? [`Prices set by hand kept for ${listDates(typed.map((n) => n.date))}.`] : []), ...warningsFor(nights)];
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
    throw new ApiError(409, 'EXCLUSIVE_CONFIRM', ['How many guests are there in total, children included?', ...notes].join(' '), { conflicts: [], needsPrice: false, guests: counted || null, notes });
  }
  const guests = input.guests;
  const { nights, notices } = await planNewExclusive({ bookingId, fallbackPlanId: plan.id, guests, from: start, to: end, rooms, bracket: input.bracket, confirm: input.confirm });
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
