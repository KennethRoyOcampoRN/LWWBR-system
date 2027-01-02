import { prisma } from '../../lib/prisma.js';

export const BACKFILL_NOTE = 'Added later, from the audit log of when the item was created';

export interface OpeningBackfill {
  recorded: { id: string; name: string; qty: number }[];
  // Left without one on purpose. Working it out from today's quantity would
  // hide the very mismatch being looked for, and would look like evidence.
  notRecorded: { id: string; name: string; why: string }[];
}

// Gives each item created before openings were movements its OPENING one,
// from the audit log's record of its creation (spec.md §13 decision 92).
// Deleted items too: the stock log still shows them. Running it again
// changes nothing.
export async function backfillStockOpenings({ isDryRun }: { isDryRun: boolean }): Promise<OpeningBackfill> {
  const result: OpeningBackfill = { recorded: [], notRecorded: [] };
  const items = await prisma.stockItem.findMany({ where: { movements: { none: { reason: 'OPENING' } } }, orderBy: { name: 'asc' } });
  for (const { id, name } of items) {
    const entry = await prisma.auditLog.findFirst({ where: { entity: 'StockItem', entityId: id, action: 'CREATE' }, orderBy: { createdAt: 'asc' } });
    const saved = (entry?.after as { currentQty?: unknown } | null | undefined)?.currentQty;
    const qty = saved === undefined || saved === null || saved === '' ? NaN : Number(saved);
    const why = !entry ? 'no record of its creation' : Number.isNaN(qty) ? 'its creation record has no quantity' : !entry.actorId ? 'its creation record names nobody' : null;
    if (why) {
      result.notRecorded.push({ id, name, why });
      continue;
    }
    if (!isDryRun) {
      await prisma.stockMovement.create({ data: { stockItemId: id, delta: qty, reason: 'OPENING', actorId: entry!.actorId!, note: BACKFILL_NOTE, createdAt: entry!.createdAt } });
    }
    result.recorded.push({ id, name, qty });
  }
  return result;
}
