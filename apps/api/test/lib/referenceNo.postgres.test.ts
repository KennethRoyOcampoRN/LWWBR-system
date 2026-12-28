import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// The day in a reference number moved from UTC to Manila (decision 103). The
// numbering is an upsert, so whether it can repeat is a question for Postgres.
const url = process.env.TEST_DATABASE_URL;
const HOUR = 3_600_000;

describe.skipIf(!url)('Reference numbers, on Postgres', () => {
  let prisma: Awaited<typeof import('../../src/lib/prisma.js')>['prisma'];
  let generateReferenceNo: Awaited<typeof import('../../src/lib/referenceNo.js')>['generateReferenceNo'];
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    process.env.DIRECT_URL = url;
    ({ prisma } = await import('../../src/lib/prisma.js'));
    ({ generateReferenceNo } = await import('../../src/lib/referenceNo.js'));
  });
  afterEach(() => vi.useRealTimers());
  afterAll(() => prisma?.$disconnect());

  const setClock = (at: number) => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date'], now: at });
  };
  // As it was before the change: the same sequence, stamped with UTC's day.
  async function before(prefix: string) {
    const scope = `${prefix}-${new Date().toISOString().slice(2, 10).replaceAll('-', '')}`;
    const { seq } = await prisma.referenceSequence.upsert({ where: { scope }, update: { seq: { increment: 1 } }, create: { scope, seq: 1 } });
    return `${scope}-${String(seq).padStart(4, '0')}`;
  }

  it('stamps the Manila day', async () => {
    const prefix = randomUUID().slice(0, 8);
    setClock(Date.parse('2026-12-28T07:00:00+08:00'));
    expect(await before(prefix)).toBe(`${prefix}-261227-0001`);
    expect(await generateReferenceNo(prefix)).toBe(`${prefix}-261228-0001`);
    setClock(Date.parse('2026-12-28T23:59:59+08:00'));
    expect(await generateReferenceNo(prefix)).toBe(`${prefix}-261228-0002`);
    setClock(Date.parse('2027-01-01T00:00:00+08:00'));
    expect(await generateReferenceNo(prefix)).toBe(`${prefix}-270101-0001`);
  });

  it('never repeats a number, whatever hour the change goes live', async () => {
    const start = Date.parse('2026-12-27T00:00:00+08:00');
    for (let live = 0; live < 24; live += 1) {
      const prefix = randomUUID().slice(0, 8);
      const issued: string[] = [];
      for (let hour = 0; hour < 72; hour += 1) {
        setClock(start + hour * HOUR);
        // Both at once in the hour of the change, as two copies of the API would be.
        const changed = hour - 24 - live;
        if (changed <= 0) issued.push(...(await Promise.all([before(prefix), before(prefix)])));
        if (changed >= 0) issued.push(...(await Promise.all([generateReferenceNo(prefix), generateReferenceNo(prefix)])));
      }
      expect(new Set(issued).size, `live at ${live}:00`).toBe(issued.length);
    }
  }, 60_000);
});
