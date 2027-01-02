import { manilaDateKey } from './manilaDate.js';
import { prisma } from './prisma.js';

// Spec §6.1: "WorkOrder, Booking, FnbOrder, AmenityRequest, StockRequest,
// Incident each get a human-readable referenceNo (WO-260821-0031,
// LWW-2026-0417). Generate in a single shared service with a per-day
// sequence." One `ReferenceSequence` row per (prefix, date) scope; the
// upsert's implicit INSERT-or-UPDATE takes a row-level lock in Postgres,
// so two concurrent requests for the same scope still get distinct,
// gapless sequence numbers rather than a race.
//
// The date is Manila's (decision 103). Before that it was UTC's, so numbers
// made before 8 AM carry the day before. They stay as they are: people have
// quoted them. The two can't collide, because the stamp is the sequence's own
// key: a day that already has UTC-stamped numbers carries on from the last.
export async function generateReferenceNo(prefix: string, digits = 4): Promise<string> {
  const scope = `${prefix}-${manilaDateKey(new Date()).slice(2).replaceAll('-', '')}`;

  const { seq } = await prisma.referenceSequence.upsert({
    where: { scope },
    update: { seq: { increment: 1 } },
    create: { scope, seq: 1 },
  });

  return `${scope}-${String(seq).padStart(digits, '0')}`;
}
