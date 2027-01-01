import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// What a transaction takes with it when it is undone (decision 108), on a real
// Postgres. One connection only, which is how a pooled database is set up, and
// where anything that strays onto a second one waits forever.
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('Transactions, on one connection', () => {
  let prisma: Awaited<typeof import('../../src/lib/prisma.js')>['prisma'];
  beforeAll(async () => {
    const one = new URL(url!);
    one.searchParams.set('connection_limit', '1');
    process.env.DATABASE_URL = one.toString();
    process.env.DIRECT_URL = url;
    ({ prisma } = await import('../../src/lib/prisma.js'));
  });
  afterAll(() => prisma?.$disconnect());

  const addType = (client: Pick<typeof prisma, 'unitType'>, name: string) => client.unitType.create({ data: { name, defaultCapacity: 2 } });
  const saved = async (...ids: string[]) => [await prisma.unitType.count({ where: { id: { in: ids } } }), await prisma.auditLog.count({ where: { entityId: { in: ids } } })];

  it('logs a change that is saved, with what it was before', async () => {
    const id = await prisma.$transaction(async (tx) => {
      const { id } = await addType(tx, randomUUID());
      await tx.unitType.update({ where: { id }, data: { defaultCapacity: 5 } });
      return id;
    });
    const log = await prisma.auditLog.findMany({ where: { entityId: id }, orderBy: { createdAt: 'asc' } });
    expect(log.map((row) => row.action)).toEqual(['CREATE', 'UPDATE']);
    expect(log[1]).toMatchObject({ before: { defaultCapacity: 2 }, after: { defaultCapacity: 5 } });
  });

  it('leaves no log of a change that was undone', async () => {
    let id = '';
    await expect(prisma.$transaction(async (tx) => {
      ({ id } = await addType(tx, randomUUID()));
      throw new Error('undo');
    })).rejects.toThrow('undo');
    expect(await saved(id)).toEqual([0, 0]);
  });

  it('takes along code that uses prisma itself, or starts its own transaction', async () => {
    const ids: string[] = [];
    await expect(prisma.$transaction(async (tx) => {
      ids.push((await addType(tx, randomUUID())).id);
      expect(await prisma.unitType.count({ where: { id: ids[0]! } })).toBe(1);
      ids.push((await addType(prisma, randomUUID())).id);
      ids.push(await prisma.$transaction(async (inner) => (await addType(inner, randomUUID())).id));
      const [{ n }] = (await prisma.$queryRaw`SELECT count(*)::int AS n FROM "UnitType" WHERE id = ANY(${ids})`) as [{ n: number }];
      expect(n).toBe(3);
      throw new Error('undo');
    })).rejects.toThrow('undo');
    expect(await saved(...ids)).toEqual([0, 0]);
  });

  it('keeps transactions running at the same time apart', async () => {
    const run = (isUndone: boolean) => prisma.$transaction(async () => {
      const { id } = await addType(prisma, randomUUID());
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (isUndone) throw Object.assign(new Error('undo'), { id });
      return id;
    }, { maxWait: 5000 });
    const [kept, undone] = await Promise.allSettled([run(false), run(true)]);
    expect(await saved((kept as PromiseFulfilledResult<string>).value)).toEqual([1, 1]);
    expect(await saved((undone as PromiseRejectedResult).reason.id)).toEqual([0, 0]);
  });

  it('a list of changes is logged once all are saved, and not when one fails', async () => {
    const [a, b] = [await addType(prisma, randomUUID()), await addType(prisma, randomUUID())];
    const change = (id: string) => prisma.unitType.update({ where: { id }, data: { defaultCapacity: 9 } });
    await prisma.$transaction([change(a.id), change(b.id)]);
    expect(await saved(a.id, b.id)).toEqual([2, 4]);
    await expect(prisma.$transaction([change(a.id), change('nobody')])).rejects.toThrow();
    expect(await saved(a.id)).toEqual([1, 2]);
  });

  // Taken on `prisma`, these hold only because it joins the transaction. Lose
  // that and the lock is gone at once, with nothing else to show for it.
  describe('locks', () => {
    async function locks() {
      const { lockRooms } = await import('../../src/modules/bookings/service.js');
      const { lockBooking, requireBookingsNotDeleted } = await import('../../src/modules/billing/deletionLog.js');
      const { writeAutomaticUnitStatus } = await import('../../src/modules/units/service.js');
      return { lockRooms, lockBooking, requireBookingsNotDeleted, writeAutomaticUnitStatus };
    }

    it('refuse to be taken outside a transaction', async () => {
      const { lockRooms, lockBooking, requireBookingsNotDeleted, writeAutomaticUnitStatus } = await locks();
      await expect(lockRooms(['x'])).rejects.toThrow('outside a transaction');
      await expect(lockBooking(prisma, 'x')).rejects.toThrow('outside a transaction');
      await expect(requireBookingsNotDeleted(prisma, ['x'])).rejects.toThrow('outside a transaction');
      await expect(writeAutomaticUnitStatus(prisma, 'x', 'OCCUPIED', { id: 'x' })).rejects.toThrow('outside a transaction');
    });

    it('hold against another connection until the transaction ends', async () => {
      const { lockRooms } = await locks();
      const type = await addType(prisma, randomUUID());
      const { id } = await prisma.unit.create({ data: { code: randomUUID().slice(0, 6), name: 'Room', type: 'ROOM', status: 'READY', capacity: 2, unitTypeId: type.id } });
      const { PrismaClient } = await import('@prisma/client');
      const other = new PrismaClient({ datasourceUrl: url });
      const take = () => other.$queryRaw`SELECT id FROM "Unit" WHERE id = ${id} FOR NO KEY UPDATE NOWAIT`;
      await prisma.$transaction(async () => {
        await lockRooms([id]);
        await expect(take()).rejects.toThrow('could not obtain lock');
      });
      expect(await take()).toHaveLength(1);
      await other.$disconnect();
    });
  });
});
