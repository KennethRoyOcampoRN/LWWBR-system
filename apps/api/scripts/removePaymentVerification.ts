// One-off, for spec.md §13 decision 114: clears what the Payment Verification
// page leaves behind, which `prisma db push` can't see. Run it BEFORE db push,
// because it reads the table that db push removes:
//   - the uploaded proof photos, both their rows and the files on disk
//   - the old permission rows, which would stop the Roles page from saving
//   - the page's own reference-number counters
// It reads that table with raw SQL because the schema no longer has it. Safe to
// run again: a photo's row goes only after its file has.
//
// Look first:  npx tsx scripts/removePaymentVerification.ts --dry-run
// Then:        npx tsx scripts/removePaymentVerification.ts
import 'dotenv/config';
import { Prisma } from '@prisma/client';
import { getStorageAdapter } from '../src/adapters/storage/index.js';
import { prisma } from '../src/lib/prisma.js';

interface Proof {
  id: string;
  storageKey: string;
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
  const [found] = await prisma.$queryRaw<{ exists: boolean }[]>`SELECT to_regclass('"RemittanceRequest"') IS NOT NULL AS exists`;
  if (!found?.exists) {
    console.warn('The Payment Verification table is already gone. Any proof photos it had can no longer be found from here.');
  } else {
    const [count] = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "RemittanceRequest"`;
    console.warn(`${count?.n ?? 0} payment verification request(s). db push deletes these with their table.`);

    const proofs = await prisma.$queryRaw<Proof[]>`
      SELECT DISTINCT f.id, f."storageKey" FROM "RemittanceRequest" r JOIN "FileObject" f ON f.id = r."proofFileId"`;
    const storage = getStorageAdapter();
    let removed = 0;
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
      if (!isThere) {
        console.error(`  NOT FOUND, so left alone: ${proof.storageKey}`);
        process.exitCode = 1;
        continue;
      }
      if (!isDryRun) {
        await storage.delete(proof.storageKey);
        await prisma.fileObject.delete({ where: { id: proof.id } });
      }
      removed += 1;
      console.warn(`  ${isDryRun ? 'Would delete' : 'Deleted'}: ${proof.storageKey}`);
    }
    console.warn(`${isDryRun ? 'Would delete' : 'Deleted'} ${removed} of ${proofs.length} proof photo(s).`);
    if (process.exitCode) {
      console.error('STOP: do not run db push yet. Check UPLOADS_DIR in apps/api/.env, and run this from apps/api.');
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
