// One-off, for spec.md §13 decision 117: empties the two tables the old Roles
// page saved to. Nothing ever read them, so no one's access changes. Before
// clearing, it lists how they differ from what is really in force, because an
// edit someone made there is an edit they thought had worked.
//
// Look first:  npx tsx scripts/clearSavedPermissions.ts --dry-run
// Then:        npx tsx scripts/clearSavedPermissions.ts
import 'dotenv/config';
import { PERMISSION_KEYS, ROLE_KEYS, ROLE_LABELS, ROLE_PERMISSIONS } from '@lwwbr/shared';
import { prisma } from '../src/lib/prisma.js';

async function main() {
  const isDryRun = process.argv.includes('--dry-run');
  const verb = isDryRun ? 'Would delete' : 'Deleted';
  const saved = await prisma.rolePermission.findMany({ include: { role: true, permission: true } });
  const permissions = await prisma.permission.count();

  if (saved.length > 0) {
    console.warn('Saved on the old Roles page, but never in force:');
    let differences = 0;
    for (const role of ROLE_KEYS) {
      const rows = new Map(saved.filter((s) => s.role.key === role && !s.deletedAt).map((s) => [s.permission.key, s.scope]));
      for (const key of PERMISSION_KEYS) {
        const inForce = ROLE_PERMISSIONS[role][key];
        if (rows.get(key) === inForce) continue;
        differences += 1;
        console.warn(`  ${ROLE_LABELS[role]}: ${key} saved as ${rows.get(key) ?? 'NONE'}, really ${inForce ?? 'NONE'}`);
      }
    }
    if (differences === 0) console.warn('  Nothing. What was saved matches what is in force.');
  }

  // Never assignable, because the Users page only offers the built-in roles.
  const custom = await prisma.role.findMany({ where: { key: { notIn: [...ROLE_KEYS] } } });
  for (const role of custom) console.warn(`Role "${role.label}" was made on the old page. It was never usable, and is left as it is.`);

  if (!isDryRun) await prisma.$transaction([prisma.rolePermission.deleteMany(), prisma.permission.deleteMany()]);
  console.warn(`${verb} ${saved.length} saved grant(s) and ${permissions} permission name(s). No one's access changes.`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
