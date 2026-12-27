import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBillingDb } from '../../helpers/fakeBillingDb.js';

const db = createFakeBillingDb();
vi.mock('../../../src/lib/prisma.js', () => ({ prisma: db.client }));
const { createApp } = await import('../../../src/app.js');
const { signAccessToken } = await import('../../../src/modules/auth/tokens.js');

const call = (method: 'get' | 'post' | 'put' | 'patch', path: string, body?: object) =>
  request(createApp())[method](`/api/v1${path}`).set('Cookie', [`lwwbr_access=${signAccessToken('admin')}`]).send(body);
const manila = (date: string) => new Date(`${date}T00:00:00+08:00`);

beforeEach(() => {
  db.reset();
  db.insert('user', { id: 'admin', employeeCode: 'A', fullName: 'A', email: null, department: 'MANAGEMENT', isActive: true, mustChangePassword: false, roles: [{ role: { key: 'SYSTEM_ADMIN' } }] });
  db.insert('unitType', { id: 'fam', name: 'Family', defaultCapacity: 4 });
  db.insert('unit', { id: 'u1', code: 'R01', name: 'R01', unitTypeId: 'fam', type: 'ROOM', status: 'OCCUPIED' });
  db.insert('booking', { id: 'b1', referenceNo: 'E', guestName: 'G', status: 'CHECKED_IN', arrivalDate: manila('2026-07-10'), departureDate: manila('2026-07-12'), ratePlanId: 'std', totalAmount: null });
  db.insert('bookingUnit', { id: 'bu1', bookingId: 'b1', unitId: 'u1', occupiedFrom: manila('2026-07-10'), occupiedTo: manila('2026-07-12'), releasedAt: null, pax: 2 });
  db.insert('ratePlan', { id: 'std', name: 'Standard', isActive: true, startDate: null, endDate: null, weekdayMask: null });
  db.insert('ratePlanRate', { id: 'r', ratePlanId: 'std', unitTypeId: 'fam', rate: 1500, dayTourRate: null, extraPersonRate: null });
});

const create = async (kind = 'EXCLUSIVE', name = 'July exclusive') => (await call('post', '/rate-plans', { name, kind, startDate: '2026-07-01', endDate: '2026-07-31' })).body.ratePlan;
const save = (id: string, body: object) => call('put', `/rate-plans/${id}/exclusive-rate`, { includedGuests: 100, ...body });
const ladder = [
  { fromGuests: 1, toGuests: 10, price: 5000 },
  { fromGuests: 11, toGuests: 20, price: 9000 },
];

describe('exclusive plans (decision 77)', () => {
  it('never win a date for an ordinary room booking', async () => {
    const plan = await create();
    await save(plan.id, { rate: 80000, brackets: [] });
    expect((await call('post', '/bookings/b1/folio-charges', { source: 'ROOM', sourceId: 'bu1', ratePlanId: 'std' })).status).toBe(201);
    expect(db.rows('folioCharge').map((c) => [c.description, c.qty, c.unitPrice])).toEqual([['Family (R01)', 2, 1500]]);
  });

  it('are not reported as tied with a room plan for the same dates, only with each other', async () => {
    await create();
    await create('ROOM', 'July');
    const ties = async () => Object.fromEntries((await call('get', '/rate-plans')).body.ratePlans.map((p: { name: string; ties: unknown[] }) => [p.name, p.ties.length]));
    expect(await ties()).toMatchObject({ 'July exclusive': 0, July: 0 });
    await create('EXCLUSIVE', 'Second');
    expect(await ties()).toMatchObject({ 'July exclusive': 1, Second: 1, July: 0 });
  });

  it('save a price and a whole ladder, replacing the one before', async () => {
    const { id } = await create();
    expect((await save(id, { rate: 80000, brackets: ladder })).body.ratePlan).toMatchObject({ exclusiveRate: 80000, includedGuests: 100, brackets: ladder });
    await save(id, { rate: 90000, brackets: [{ fromGuests: 1, toGuests: null, price: 7000 }] });
    expect(db.rows('ratePlanBracket')).toHaveLength(1);
    expect((await call('get', '/rate-plans')).body.ratePlans.find((p: { id: string }) => p.id === id)).toMatchObject({ exclusiveRate: 90000, brackets: [{ fromGuests: 1, toGuests: null, price: 7000 }] });
  });

  it.each([
    ['a ladder that starts late', [{ fromGuests: 2, toGuests: 10, price: 1 }], 'Step 1 must start at 1 extra guest.'],
    ['a gap', [ladder[0], { fromGuests: 12, toGuests: 20, price: 1 }], 'Step 2 must start at 11 extra guests.'],
    ['an overlap', [ladder[0], { fromGuests: 10, toGuests: 20, price: 1 }], 'Step 2 must start at 11 extra guests.'],
    ['an open step that is not last', [{ fromGuests: 1, toGuests: null, price: 1 }, ladder[1]], 'Only the last step can cover everyone above it.'],
    ['a step that ends before it starts', [ladder[0], { fromGuests: 11, toGuests: 5, price: 1 }], 'Step 2 must end at 11 or more.'],
  ])('refuse %s', async (_name, brackets, message) => {
    const { id } = await create();
    const res = await save(id, { rate: 1, brackets });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(res.body)).toContain(message);
    expect(db.rows('ratePlanBracket')).toHaveLength(0);
  });

  it.each([undefined, null, 0, 2.5])('are not saved with %s guests included', async (includedGuests) => {
    const { id } = await create();
    expect((await save(id, { rate: 80000, includedGuests, brackets: ladder })).status).toBeGreaterThanOrEqual(400);
    expect(db.rows('ratePlan').find((p) => p.id === id)).toMatchObject({ exclusiveRate: null, includedGuests: null });
  });

  it('keep room rates and exclusive rates apart, and never change kind', async () => {
    const { id } = await create();
    expect((await call('put', `/rate-plans/${id}/rates/fam`, { rate: 1 })).status).toBe(422);
    expect((await save('std', { rate: 1, brackets: [] })).status).toBe(422);
    await call('patch', `/rate-plans/${id}`, { kind: 'ROOM' });
    expect(db.rows('ratePlan').find((p) => p.id === id)!.kind).toBe('EXCLUSIVE');
  });

  it('can not be posted as a hand-typed charge', async () => {
    const res = await call('post', '/bookings/b1/folio-charges', { source: 'EXCLUSIVE', description: 'x', unitPrice: 1 });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(db.rows('folioCharge')).toHaveLength(0);
  });
});
