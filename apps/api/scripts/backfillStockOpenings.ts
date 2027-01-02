// One-off, for spec.md §13 decision 92: records the starting quantity of
// stock items created before it became a movement. See
// src/modules/stock/backfillOpenings.ts for what it will and won't do.
//
// Look first:  npx tsx scripts/backfillStockOpenings.ts --dry-run
// Then:        npx tsx scripts/backfillStockOpenings.ts
import { prisma } from '../src/lib/prisma.js';
import { backfillStockOpenings } from '../src/modules/stock/backfillOpenings.js';
import { listStockItems } from '../src/modules/stock/service.js';

async function main() {
  const isDryRun = process.argv.includes('--dry-run');
  const { recorded, notRecorded } = await backfillStockOpenings({ isDryRun });
  console.warn(`${isDryRun ? 'Would record' : 'Recorded'} the starting quantity of ${recorded.length} item(s).`);
  for (const item of recorded) console.warn(`  ${item.name}: ${item.qty}`);
  if (notRecorded.length > 0) {
    console.warn(`Left ${notRecorded.length} item(s) without one:`);
    for (const item of notRecorded) console.warn(`  ${item.name}: ${item.why}`);
  }
  if (isDryRun) return;
  const wrong = (await listStockItems({ isActive: undefined })).filter((item) => item.recordsStatus === 'DISAGREES');
  console.warn(`${wrong.length} item(s) whose records don't agree${wrong.length > 0 ? ':' : '.'}`);
  for (const item of wrong) console.warn(`  ${item.name}: stored ${item.currentQty}, ${item.difference > 0 ? '+' : ''}${item.difference} against its movements`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
