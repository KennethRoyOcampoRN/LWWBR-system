import { Prisma } from '@prisma/client';
import { ApiError } from '../../lib/apiError.js';
import { roundMoney } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import { amountOf, createChargeWithExtraPerson, isManuallyPriced, LATEST_OVERRIDE, type BillingActor, type ChargeLine } from './roomPricing.js';

// Turns nights into charges, for a room's nights (roomNights.ts) and an
// exclusive booking's (exclusiveNights.ts) alike. The rules on receipted
// charges, typed prices and their history live here once.

export type Tx = Pick<typeof prisma, 'folioCharge' | 'folioChargeOverride' | 'roomNight' | 'bookingNight' | 'bookingNightBand' | 'bookingUnit' | 'booking'>;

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

export interface PostedCharge {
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

export function amountOfCharge(charge: PostedCharge): number {
  return roundMoney(charge.amount + (charge.extra?.amount ?? 0));
}

export interface LoadedCharge extends PostedCharge {
  sourceId: string | null;
  chargeType: string;
  ratePlanName: string | null;
}

// Posted charges with their extra-person line folded in, oldest first.
export async function loadPostedCharges(where: Prisma.FolioChargeWhereInput): Promise<LoadedCharge[]> {
  const rows = await prisma.folioCharge.findMany({
    where: { ...where, status: 'POSTED', deletedAt: null },
    include: { ...LATEST_OVERRIDE, ratePlan: { select: { name: true } } },
    orderBy: { postedAt: 'asc' },
  });
  const receiptedIds = new Set(
    (
      await prisma.receiptLine.findMany({
        where: { sourceChargeId: { in: rows.map((c) => c.id) }, receipt: { status: { not: 'VOIDED' } } },
        select: { sourceChargeId: true },
      })
    ).map((line) => line.sourceChargeId),
  );
  const priced = (c: (typeof rows)[number]) => ({
    id: c.id, description: c.description, qty: c.qty, unitPrice: Number(c.unitPrice), amount: Number(c.amount), isManual: isManuallyPriced(c),
  });
  return rows
    .filter((c) => c.parentChargeId === null)
    .map((c) => {
      const child = rows.find((x) => x.parentChargeId === c.id);
      return {
        ...priced(c),
        ratePlanId: c.ratePlanId,
        ratePlanName: c.ratePlan?.name ?? null,
        sourceId: c.sourceId,
        chargeType: c.chargeType,
        isReceipted: receiptedIds.has(c.id) || (child !== undefined && receiptedIds.has(child.id)),
        extra: child ? priced(child) : null,
      };
    });
}

export interface RateBand<N extends NightRate = NightRate> {
  nights: N[];
  ratePlanId: string | null;
  isManual: boolean;
  isExtraManual: boolean;
  room: ChargeLine;
  extra: ChargeLine | null;
}

// What the charges being synced belong to, and how its nights are grouped
// into lines and saved.
export interface ChargeTarget {
  line: { bookingId: string; source: 'ROOM' | 'EXCLUSIVE'; sourceId: string | null };
  charges: PostedCharge[];
  nights: Map<string, { chargeId: string | null; isManual: boolean }>;
  group: (nights: NightRate[]) => RateBand[];
  writeNight: (tx: Tx, night: NightRate, chargeId: string) => Promise<void>;
  // Shared when several sets are posted together, so they print in order.
  nextPostedAt?: () => Date;
}

export function postingClock(): () => Date {
  let tick = Date.now();
  return () => new Date(tick++);
}

// Makes unreceipted overnight charges match `desired`, the nights
// that should be charged and not yet receipted. Receipted charges and
// their nights are never touched here. An existing charge is kept for the
// band it shares most nights with, so its history stays attached.
export async function syncCharges(tx: Tx, target: ChargeTarget, desired: NightRate[], actor: BillingActor) {
  const bands = target.group([...desired].sort((a, b) => (a.date < b.date ? -1 : 1)));
  const open = new Map(target.charges.filter((c) => !c.isReceipted).map((c) => [c.id, c]));
  const shared = (band: RateBand, chargeId: string) => band.nights.filter((n) => target.nights.get(n.date)?.chargeId === chargeId).length;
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
  const nextPostedAt = target.nextPostedAt ?? postingClock();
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
      const typedNow = band.isManual ? band.nights.find((n) => !target.nights.get(n.date)?.isManual) : undefined;
      if (band.isManual ? typedNow || match.unitPrice !== band.room.unitPrice : match.isManual) {
        // A night joining an existing typed price still replaced its own.
        const planPrice = typedNow?.planUnitPrice ?? match.unitPrice;
        const previous = match.isManual && typedNow ? { unitPrice: planPrice, amount: roundMoney(planPrice * band.room.qty) } : match;
        await recordPrice(match.id, previous, band.room, !band.isManual, band.isManual ? reason : `Returned to the ${planName} price`);
      }
    } else {
      const base = { ...target.line, ratePlanId: band.ratePlanId, chargeType: 'OVERNIGHT' as const };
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
          ...target.line, parentChargeId: chargeId, ratePlanId: band.ratePlanId, chargeType: 'OVERNIGHT',
          ...band.extra, amount: amountOf(band.extra), postedById: actor.id, postedAt: nextPostedAt(),
        },
      });
      if (band.isExtraManual) {
        await recordPrice(line.id, { unitPrice: band.extra.unitPrice, amount: amountOf(band.extra) }, band.extra, false, reason);
      }
    } else if (before) {
      await tx.folioCharge.update({ where: { id: before.id }, data: { deletedAt: now } });
    }

    for (const night of band.nights) await target.writeNight(tx, night, chargeId);
    written.push({ band, chargeId });
  }

  for (const leftover of open.values()) {
    // Its nights joined another charge at the plan's price.
    const released = leftover.isManual ? desired.find((n) => target.nights.get(n.date)?.chargeId === leftover.id && !n.isManual) : undefined;
    if (released) {
      const line = { description: leftover.description, qty: leftover.qty, unitPrice: released.unitPrice };
      await recordPrice(leftover.id, leftover, line, true, `Returned to the ${released.ratePlanName ?? 'rate plan'} price`);
    }
    await tx.folioCharge.update({ where: { id: leftover.id }, data: { deletedAt: now } });
    if (leftover.extra) await tx.folioCharge.update({ where: { id: leftover.extra.id }, data: { deletedAt: now } });
  }
  return written;
}

export async function inRoomTransaction<T>(work: (tx: Tx) => Promise<T>, options?: { timeout: number; maxWait: number }): Promise<T> {
  try {
    return await prisma.$transaction((tx) => work(tx as Tx), options);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === 'P2002' || error.code === 'P2025')) {
      throw new ApiError(409, 'CHARGES_CHANGED', "Someone else just changed this booking's charges. Reload the page and try again.");
    }
    throw error;
  }
}
