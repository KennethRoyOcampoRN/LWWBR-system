import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Stock history on a real Postgres (decision 92): balances and the records
// check are SQL. Skipped unless TEST_DATABASE_URL names a throwaway database.
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('Stock history, on Postgres', () => {
  let prisma: Awaited<typeof import('../../../src/lib/prisma.js')>['prisma'];
  let backfill: Awaited<typeof import('../../../src/modules/stock/backfillOpenings.js')>;
  let call: (method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object) => request.Test;
  let actorId: string;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    process.env.DIRECT_URL = url;
    ({ prisma } = await import('../../../src/lib/prisma.js'));
    backfill = await import('../../../src/modules/stock/backfillOpenings.js');
    const { createApp } = await import('../../../src/app.js');
    const { signAccessToken } = await import('../../../src/modules/auth/tokens.js');
    const app = createApp();
    const role = await prisma.role.upsert({ where: { key: 'STOCK_MANAGER' }, update: {}, create: { key: 'STOCK_MANAGER', label: 'Stock' } });
    actorId = (
      await prisma.user.create({
        data: { employeeCode: randomUUID().slice(0, 8), fullName: 'M. Cruz', passwordHash: 'x', mustChangePassword: false, department: 'FRONT_OFFICE', roles: { create: { roleId: role.id } } },
      })
    ).id;
    call = (method, path, body) => request(app)[method](`/api/v1${path}`).set('Cookie', `lwwbr_access=${signAccessToken(actorId)}`).send(body);
  });
  afterAll(() => prisma?.$disconnect());

  async function add(initialQty?: number, name = `Soap ${randomUUID().slice(0, 6)}`): Promise<string> {
    const { status, body } = await call('post', '/stock-items', { name, category: 'OTHER', unitOfMeasure: 'pcs', reorderLevel: 5, initialQty });
    expect(status).toBe(201);
    return body.stockItem.id;
  }
  const log = async (id: string, reason: string, quantity: number) => expect((await call('post', `/stock-items/${id}/movements`, { reason, quantity })).status).toBe(201);
  // Straight into the table, for a movement at a chosen moment.
  const at = (stockItemId: string, createdAt: string, delta: number, reason: 'RECEIVE' | 'CONSUME' | 'ADJUST' = 'CONSUME') =>
    prisma.stockMovement.create({ data: { stockItemId, delta, reason, actorId, createdAt: new Date(createdAt) } });
  const history = async (query: string) => (await call('get', `/stock-movements?${query}`)).body;
  const check = async (id: string) => (await call('get', `/stock-items/${id}/reconciliation`)).body.reconciliation;
  const listed = async (id: string) => (await call('get', '/stock-items')).body.stockItems.find((i: { id: string }) => i.id === id);
  type Row = { id: string; delta: number; balance: number; reason: string; actor: { fullName: string } };

  it('starts with who set the starting quantity, and adds up from there', async () => {
    const id = await add(40);
    await log(id, 'CONSUME', 3);
    await log(id, 'RECEIVE', 10);
    const { stockMovements } = await history(`stockItemId=${id}`);
    expect(stockMovements.map((m: Row) => [m.reason, m.delta, m.balance])).toEqual([['RECEIVE', 10, 47], ['CONSUME', -3, 37], ['OPENING', 40, 40]]);
    expect(stockMovements[2].actor.fullName).toBe('M. Cruz');
    expect(await check(id)).toEqual({ currentQty: 47, logged: 47, difference: 0, recordsStatus: 'AGREES', openingQty: 40 });
    expect(await listed(id)).toMatchObject({ currentQty: 47, recordsStatus: 'AGREES', difference: 0 });
  });

  it('records a start of nothing too, so a missing one always means never recorded', async () => {
    const id = await add();
    expect(await check(id)).toMatchObject({ openingQty: 0, recordsStatus: 'AGREES' });
    expect((await history(`stockItemId=${id}`)).total).toBe(1);
  });

  it('adds fractions without inventing a mismatch', async () => {
    const id = await add(0.1);
    await log(id, 'RECEIVE', 0.2);
    expect(await check(id)).toMatchObject({ currentQty: 0.3, difference: 0, recordsStatus: 'AGREES' });
  });

  it('shows a mismatch on the list and inside the item, with the right sign, and an adjustment does not hide it', async () => {
    const id = await add(47);
    await prisma.$executeRaw`UPDATE "StockItem" SET "currentQty" = 45 WHERE id = ${id}`;
    expect(await listed(id)).toMatchObject({ currentQty: 45, difference: -2, recordsStatus: 'DISAGREES' });
    await log(id, 'ADJUST', 2);
    expect(await check(id)).toMatchObject({ currentQty: 47, logged: 49, difference: -2, recordsStatus: 'DISAGREES' });
  });

  it('never logs a second starting quantity', async () => {
    const id = await add(5);
    expect((await call('post', `/stock-items/${id}/movements`, { reason: 'OPENING', quantity: 5 })).status).toBe(422);
  });

  it('keeps every balance the same on the next page and under a filter, and does not repeat a row logged while reading', async () => {
    const id = await add(100);
    for (let i = 1; i <= 6; i++) await at(id, `2030-01-0${i}T04:00:00Z`, i % 2 ? -i : i, i % 2 ? 'CONSUME' : 'RECEIVE');
    // The same instant: the id settles the order.
    await at(id, '2030-01-06T04:00:00Z', -1);
    const all = (await history(`stockItemId=${id}`)).stockMovements as Row[];
    expect(all[0]!.balance).toBe(100 - 1 + 2 - 3 + 4 - 5 + 6 - 1);
    const balanceOf = new Map(all.map((m) => [m.id, m.balance]));

    const first = await history(`stockItemId=${id}&limit=3`);
    await log(id, 'RECEIVE', 50);
    await at(id, '2031-01-01T00:00:00Z', 9, 'RECEIVE');
    const second = await history(`stockItemId=${id}&limit=3&cursor=${first.nextCursor}`);
    const third = await history(`stockItemId=${id}&limit=3&cursor=${second.nextCursor}`);
    // The row logged now sorts below the 2030 ones, so it is read; the one
    // from 2031 sorts above the first page, so it isn't.
    const seen = [...first.stockMovements, ...second.stockMovements, ...third.stockMovements] as Row[];
    expect(new Set(seen.map((m) => m.id)).size).toBe(seen.length);
    for (const m of all) expect(seen.some((s) => s.id === m.id)).toBe(true);
    expect(third.nextCursor).toBeNull();

    const used = await history(`stockItemId=${id}&reason=CONSUME&from=2030-01-02&to=2030-01-06`);
    expect(used.total).toBe(3);
    for (const m of used.stockMovements as Row[]) expect(m.balance).toBe(balanceOf.get(m.id)! + 50);
  });

  it('puts a movement on its Manila day, either side of midnight', async () => {
    const id = await add(10);
    const [last, next] = [await at(id, '2028-12-31T15:59:59Z', -1), await at(id, '2028-12-31T16:00:00Z', -2)];
    const on = async (day: string) => (await history(`stockItemId=${id}&from=${day}&to=${day}`)).stockMovements.map((m: Row) => m.id);
    expect(await on('2028-12-31')).toEqual([last.id]);
    expect(await on('2029-01-01')).toEqual([next.id]);
  });

  it('totals every matching movement, corrections apart, deleted items included', async () => {
    const name = `Shampoo ${randomUUID().slice(0, 6)}`;
    const id = await add(40, name);
    for (let i = 0; i < 60; i++) await at(id, '2027-03-05T04:00:00Z', -1);
    await at(id, '2027-03-06T04:00:00Z', 100, 'RECEIVE');
    await at(id, '2027-03-07T04:00:00Z', 5, 'ADJUST');
    await at(id, '2027-03-08T04:00:00Z', -5, 'ADJUST');
    await call('patch', `/stock-items/${id}`, { isActive: false });
    expect((await call('delete', `/stock-items/${id}`)).status).toBe(204);

    const march = 'from=2027-03-01&to=2027-03-31';
    const { totals } = (await call('get', `/stock-movements/totals?${march}`)).body;
    expect(totals).toEqual([{ stockItemId: id, name, unitOfMeasure: 'pcs', isDeleted: true, opening: 0, received: 100, used: 60, correctedUp: 5, correctedDown: 5, net: 40 }]);
    const page = await history(march);
    expect([page.stockMovements.length, page.total]).toEqual([50, 63]);
    // Several items: no balance, which would mean nothing.
    expect(page.stockMovements[0]).not.toHaveProperty('balance');

    const { people, items } = (await call('get', '/stock-movements/filters')).body;
    expect(people).toContainEqual({ id: actorId, fullName: 'M. Cruz' });
    expect(items).toContainEqual({ id, name, isDeleted: true });

    const { exportStockMovements } = await import('../../../src/modules/stock/service.js');
    const range = { from: '2027-03-01', to: '2027-03-31' };
    expect((await exportStockMovements({ kind: 'totals', ...range })).split('\r\n')).toEqual([
      '\uFEFFItem,Unit,Starting quantity,Used,Received,Corrected up,Corrected down,Net', `${name} (deleted),pcs,0,60,100,5,5,40`, '',
    ]);
    const rows = (await exportStockMovements({ kind: 'movements', ...range })).trim().split('\r\n');
    expect(rows).toHaveLength(64);
    expect(rows[1]).toBe(`2027-03-08 12:00,${name} (deleted),pcs,-5,Adjusted (miscount correction),M. Cruz,,`);
  });

  it('saves no item when its starting quantity cannot be saved', async () => {
    const { createStockItem } = await import('../../../src/modules/stock/service.js');
    const name = `Ghost ${randomUUID()}`;
    await expect(createStockItem({ name, category: 'OTHER', unitOfMeasure: 'pcs', reorderLevel: 1, initialQty: 4 }, { id: 'nobody' })).rejects.toThrow();
    expect(await prisma.stockItem.count({ where: { name } })).toBe(0);
  });

  it('backfills a starting quantity from the audit log only, and never from today', async () => {
    const tag = randomUUID().slice(0, 6);
    // As items were created before: a quantity, and no movement.
    const make = (label: string, qty: number) => prisma.stockItem.create({ data: { name: `${tag} ${label}`, category: 'OTHER', unitOfMeasure: 'pcs', currentQty: qty } });
    const entry = (id: string) => prisma.auditLog.findFirstOrThrow({ where: { entity: 'StockItem', entityId: id, action: 'CREATE' } });
    const good = await make('good', 40);
    await prisma.auditLog.update({ where: { id: (await entry(good.id)).id }, data: { actorId } });
    await log(good.id, 'CONSUME', 3);
    const off = await make('off', 40);
    await prisma.auditLog.update({ where: { id: (await entry(off.id)).id }, data: { actorId } });
    await prisma.$executeRaw`UPDATE "StockItem" SET "currentQty" = 30 WHERE id = ${off.id}`;
    const unaudited = await make('unaudited', 12);
    await prisma.auditLog.delete({ where: { id: (await entry(unaudited.id)).id } });
    const nameless = await make('nameless', 9);

    // Before: it can't be checked, which is not the same as being wrong.
    expect(await listed(good.id)).toMatchObject({ recordsStatus: 'NO_OPENING' });
    const dry = await backfill.backfillStockOpenings({ isDryRun: true });
    expect(dry.recorded).toContainEqual({ id: good.id, name: `${tag} good`, qty: 40 });
    expect(await prisma.stockMovement.count({ where: { stockItemId: good.id, reason: 'OPENING' } })).toBe(0);

    const { notRecorded } = await backfill.backfillStockOpenings({ isDryRun: false });
    expect(notRecorded).toContainEqual({ id: unaudited.id, name: `${tag} unaudited`, why: 'no record of its creation' });
    expect(notRecorded).toContainEqual({ id: nameless.id, name: `${tag} nameless`, why: 'its creation record names nobody' });
    const opening = await prisma.stockMovement.findFirstOrThrow({ where: { stockItemId: good.id, reason: 'OPENING' } });
    expect(opening).toMatchObject({ actorId, createdAt: (await entry(good.id)).createdAt, note: backfill.BACKFILL_NOTE });
    expect((await history(`stockItemId=${good.id}`)).stockMovements.map((m: Row) => m.balance)).toEqual([37, 40]);
    expect(await check(good.id)).toMatchObject({ recordsStatus: 'AGREES' });
    // What the backfill is for: the item that really is wrong now says so.
    expect(await check(off.id)).toMatchObject({ recordsStatus: 'DISAGREES', difference: -10 });
    expect(await check(unaudited.id)).toMatchObject({ recordsStatus: 'NO_OPENING', openingQty: null });

    const again = await backfill.backfillStockOpenings({ isDryRun: false });
    expect(again.recorded).toEqual([]);
  });
});
