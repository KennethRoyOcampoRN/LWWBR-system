// One-off, for spec.md §13 decision 114: clears what the Payment Verification
// page leaves behind, which `prisma db push` can't see. Run it BEFORE db push,
// because it reads the table that db push removes:
//   - the uploaded proof photos, both their rows and the files on disk
//   - the old permission rows, which would stop the Roles page from saving
//   - the page's own reference-number counters
// It reads that table with raw SQL because the schema no longer has it. Safe to
// run again if it stops halfway: each photo's row is marked as deleted just
// before its file goes, so a second run knows a missing file was its own doing
// and finishes the job. Nothing else in the app sets that mark.
//
// Look first:  npx tsx scripts/removePaymentVerification.ts --dry-run
// Then:        npx tsx scripts/removePaymentVerification.ts
// Only if it stops over photos that are truly gone, add --forget-missing.
import 'dotenv/config';
import { resolve } from 'node:path';
import { Prisma } from '@prisma/client';
import { getStorageAdapter } from '../src/adapters/storage/index.js';
import { getEnv } from '../src/lib/env.js';
import { prisma } from '../src/lib/prisma.js';

interface Proof {
  id: string;
  storageKey: string;
  deletedAt: Date | null;
}

// Every column that can point at a file, read from the database so that none
// is missed, plus the resort logo, whose id is inside a Setting's JSON.
async function isUsedElsewhere(fileId: string): Promise<boolean> {
  const columns = await prisma.$queryRaw<{ table: string; column: string }[]>`
    SELECT c.conrelid::regclass::text AS "table", quote_ident(a.attname) AS "column"
    FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.contype = 'f' AND c.confrelid = '"FileObject"'::regclass AND c.conrelid <> '"RemittanceRequest"'::regclass`;
  for (const { table, column } of columns) {
    const rows = await prisma.$queryRaw<unknown[]>`SELECT 1 FROM ${Prisma.raw(table)} WHERE ${Prisma.raw(column)} = ${fileId} LIMIT 1`;
    if (rows.length > 0) return true;
  }
  const settings = await prisma.$queryRaw<unknown[]>`SELECT 1 FROM "Setting" WHERE strpos(value::text, ${fileId}) > 0 LIMIT 1`;
  return settings.length > 0;
}

async function main() {
  const isDryRun = process.argv.includes('--dry-run');
  const isForgettingMissing = process.argv.includes('--forget-missing');
  const [found] = await prisma.$queryRaw<{ exists: boolean }[]>`SELECT to_regclass('"RemittanceRequest"') IS NOT NULL AS exists`;
  if (!found?.exists) {
    console.warn('The Payment Verification table is already gone. Any proof photos it had can no longer be found from here.');
  } else {
    const [count] = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "RemittanceRequest"`;
    console.warn(`${count?.n ?? 0} payment verification request(s). db push deletes these with their table.`);

    const proofs = await prisma.$queryRaw<Proof[]>`
      SELECT DISTINCT f.id, f."storageKey", f."deletedAt" FROM "RemittanceRequest" r JOIN "FileObject" f ON f.id = r."proofFileId"`;
    const storage = getStorageAdapter();
    let removed = 0;
    let missing = 0;
    for (const proof of proofs) {
      if (await isUsedElsewhere(proof.id)) {
        console.warn(`  Kept, because something else uses it: ${proof.storageKey}`);
        continue;
      }
      // Deleting a file that isn't there succeeds without a word. That would
      // hide a wrong UPLOADS_DIR, and lose the only record of where the file is.
      const isThere = await storage.download(proof.storageKey).then(
        () => true,
        () => false,
      );
      const isOurDoing = !isThere && proof.deletedAt !== null;
      if (!isThere && !isOurDoing && !isForgettingMissing) {
        console.error(`  NOT FOUND, so left alone: ${proof.storageKey}`);
        missing += 1;
        continue;
      }
      if (!isDryRun) {
        if (isThere) {
          await prisma.fileObject.update({ where: { id: proof.id }, data: { deletedAt: new Date() } });
          await storage.delete(proof.storageKey);
        }
        await prisma.fileObject.delete({ where: { id: proof.id } });
      }
      removed += 1;
      const note = isThere ? '' : isOurDoing ? ' (an earlier run had already deleted the file)' : ' (record only: there was no file)';
      console.warn(`  ${isDryRun ? 'Would delete' : 'Deleted'}: ${proof.storageKey}${note}`);
    }
    console.warn(`${isDryRun ? 'Would delete' : 'Deleted'} ${removed} of ${proofs.length} proof photo(s).`);
    if (missing > 0) {
      process.exitCode = 1;
      console.error(`STOP: do not run db push yet. ${missing} photo(s) were not found.`);
      const env = getEnv();
      if (env.STORAGE_ADAPTER === 'local') console.error(`This looked in: ${resolve(env.UPLOADS_DIR)}`);
      console.error('If that is not where the photos are kept, correct UPLOADS_DIR in apps/api/.env and run this again.');
      console.error('If it is, and the photos are not there, they are already gone. Run this again with --forget-missing.');
      return;
    }
  }

  const isOld = { key: { startsWith: 'remittance:' } };
  const isOldCounter = { scope: { startsWith: 'RM-' } };
  const grants = await prisma.rolePermission.count({ where: { permission: isOld } });
  const permissions = await prisma.permission.count({ where: isOld });
  const counters = await prisma.referenceSequence.count({ where: isOldCounter });
  if (!isDryRun) {
    await prisma.$transaction([
      prisma.rolePermission.deleteMany({ where: { permission: isOld } }),
      prisma.permission.deleteMany({ where: isOld }),
      prisma.referenceSequence.deleteMany({ where: isOldCounter }),
    ]);
  }
  console.warn(`${isDryRun ? 'Would delete' : 'Deleted'} ${permissions} old permission(s), given to roles ${grants} time(s), and ${counters} number counter(s).`);
  if (!isDryRun) console.warn('Done. Now run: npx prisma db push');
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
