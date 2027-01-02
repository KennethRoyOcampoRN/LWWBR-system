import { randomUUID } from 'node:crypto';
import { cpus } from 'node:os';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mostConnections } from '../../src/lib/reconnect.js';

// Needs a real Postgres: a dead connection is exactly what a mock doesn't have.
const url = process.env.TEST_DATABASE_URL;
// More than Prisma's default here, so that a fixed count would leave some dead.
const CONNECTIONS = cpus().length * 2 + 11;

describe('How many connections there may be', () => {
  it('is what the URL says, or else what Prisma takes by default', () => {
    expect(mostConnections('postgresql://u:p@localhost:5432/db?schema=public&connection_limit=40')).toBe(40);
    expect(mostConnections('postgresql://u:p@localhost:5432/db')).toBe(cpus().length * 2 + 1);
  });
});

describe.skipIf(!url)('After Postgres closes every connection', () => {
  const name = `reconnect-${randomUUID().slice(0, 8)}`;
  let prisma: Awaited<typeof import('../../src/lib/prisma.js')>['prisma'];
  let admin: PrismaClient;
  let roleId: string;

  beforeAll(async () => {
    admin = new PrismaClient({ datasourceUrl: url });
    process.env.DATABASE_URL = `${url}${url!.includes('?') ? '&' : '?'}application_name=${name}&connection_limit=${CONNECTIONS}`;
    process.env.DIRECT_URL = url;
    ({ prisma } = await import('../../src/lib/prisma.js'));
    roleId = (await prisma.role.create({ data: { key: name, label: 'Before' } })).id;
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await admin?.role.deleteMany({ where: { key: { startsWith: name } } });
    await Promise.all([prisma?.$disconnect(), admin?.$disconnect()]);
  });

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await Promise.all(Array.from({ length: CONNECTIONS }, () => prisma.$queryRaw`SELECT pg_sleep(0.2)::text`));
    const closed = await admin.$queryRaw<unknown[]>`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = ${name}`;
    expect(closed.length).toBe(CONNECTIONS);
    await new Promise((done) => setTimeout(done, 100));
  });
  const label = async () => (await admin.role.findUniqueOrThrow({ where: { id: roleId } })).label;

  it('a query never used before works the first time, and so does a write after it', async () => {
    expect(await prisma.role.count({ where: { key: name } })).toBe(1);
    await prisma.role.update({ where: { id: roleId }, data: { label: 'Written alone' } });
    expect(await label()).toBe('Written alone');
  });

  it('after one read, no dead connection is left for a write to meet', async () => {
    await prisma.role.count();
    const writes = Array.from({ length: CONNECTIONS }, (_, n) => prisma.role.create({ data: { key: `${name}-w${n}`, label: 'x' } }));
    const failed = (await Promise.allSettled(writes)).filter((w) => w.status === 'rejected');
    expect(failed).toEqual([]);
  });

  it('many at once all work', async () => {
    const answers = await Promise.all(Array.from({ length: 12 }, () => prisma.role.findFirst({ where: { key: name } })));
    expect(answers.every((role) => role?.id === roleId)).toBe(true);
  });

  it('a transaction runs, once', async () => {
    const work = vi.fn(async () => void (await prisma.role.update({ where: { id: roleId }, data: { label: 'In a transaction' } })));
    await prisma.$transaction(work);
    expect(work).toHaveBeenCalledOnce();
    expect(await label()).toBe('In a transaction');
  });

  it('a transaction cut off half-way is undone and not run again', async () => {
    const work = vi.fn(async () => {
      await prisma.role.update({ where: { id: roleId }, data: { label: 'Half-way' } });
      await admin.$queryRaw`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = ${name}`;
      await new Promise((done) => setTimeout(done, 100));
      await prisma.role.findFirst({ where: { key: name } });
    });
    await expect(prisma.$transaction(work)).rejects.toThrow();
    expect(work).toHaveBeenCalledOnce();
    expect(await label()).not.toBe('Half-way');
  });

  it('a write on its own is not repeated, because it may have been saved', async () => {
    await expect(prisma.role.create({ data: { key: `${name}-2`, label: 'Unsure' } })).rejects.toMatchObject({ code: 'P1017' });
    expect(await admin.role.count({ where: { key: `${name}-2` } })).toBe(0);
  });
});
