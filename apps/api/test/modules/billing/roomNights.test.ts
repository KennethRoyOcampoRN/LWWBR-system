import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBillingDb } from '../../helpers/fakeBillingDb.js';

const db = createFakeBillingDb();
vi.mock('../../../src/lib/prisma.js', () => ({ prisma: db.client }));
vi.mock('../../../src/adapters/realtime/index.js', () => ({ getRealtimeAdapter: () => ({ emit: vi.fn() }) }));
vi.mock('../../../src/modules/units/service.js', async (original) => ({
  ...(await original<object>()),
  announceUnitStatusChange: vi.fn(),
  writeAutomaticUnitStatus: vi.fn(),
}));

const { writeAutomaticUnitStatus } = await import('../../../src/modules/units/service.js');
const { createApp } = await import('../../../src/app.js');
const { signAccessToken } = await import('../../../src/modules/auth/tokens.js');

// Manila midnight on a calendar date, written out in UTC on purpose: these
// tests must not lean on the date helpers they check.
const manila = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) - 8 * 60 * 60 * 1000);

const FRI_SAT = (1 << 5) | (1 << 6);
const WEEKDAYS = 0b0011111; // Sun to Thu

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-22T04:00:00Z')); // noon in Manila
  db.reset();
  vi.mocked(writeAutomaticUnitStatus).mockClear();
  db.insert('user', {
    id: 'user_1', employeeCode: 'LWW-1', fullName: 'Cashier', email: null, department: 'FRONT_OFFICE', isActive: true, mustChangePassword: false,
    roles: [{ role: { key: 'CASHIER' } }],
  });
  db.insert('unitType', { id: 'fam', name: 'Family Room', defaultCapacity: 2 });
  db.insert('unitType', { id: 'std', name: 'Standard Room', defaultCapacity: 2 });
  db.insert('unit', { id: 'u1', code: 'R01', type: 'ROOM', status: 'OCCUPIED', unitTypeId: 'fam' });
  db.insert('unit', { id: 'u2', code: 'R02', type: 'ROOM', status: 'READY', unitTypeId: 'std' });
  plan('standard', 'Standard', {}, { fam: [1200, 100], std: [1000, 100] });
});

function plan(id: string, name: string, when: { from?: string; to?: string; weekdays?: number; createdAt?: string }, rates: Record<string, [number, number | null]>) {
  db.insert('ratePlan', {
    id, name, isActive: true,
    startDate: when.from ? manila(when.from) : null,
    endDate: when.to ? manila(when.to) : null,
    weekdayMask: when.weekdays ?? null,
    createdAt: new Date(when.createdAt ?? '2026-01-01'),
  });
  for (const [unitTypeId, [rate, extraPersonRate]] of Object.entries(rates)) {
    db.insert('ratePlanRate', { id: `${id}_${unitTypeId}`, ratePlanId: id, unitTypeId, rate, dayTourRate: 500, extraPersonRate });
  }
}
const weekendAndWeekdays = () => {
  plan('weekdays', 'Weekdays', { weekdays: WEEKDAYS }, { fam: [1500, 200], std: [1100, 150] });
  plan('weekend', 'Weekend', { weekdays: FRI_SAT }, { fam: [2000, 300], std: [1600, 250] });
};

// 2026-12-24 is a Thursday.
function stay(from: string, to: string | null, opts: { pax?: number | null; ratePlanId?: string | null; occupiedFrom?: Date } = {}) {
  db.insert('booking', {
    id: 'b1', referenceNo: 'EXT-1', guestName: 'G', status: 'CHECKED_IN', arrivalDate: manila(from), departureDate: to && manila(to),
    ratePlanId: opts.ratePlanId === undefined ? 'standard' : opts.ratePlanId, totalAmount: null,
  });
  db.insert('bookingUnit', {
    id: 'bu1', bookingId: 'b1', unitId: 'u1', occupiedFrom: opts.occupiedFrom ?? manila(from), occupiedTo: to && manila(to), releasedAt: null,
    pax: opts.pax === undefined ? 2 : opts.pax,
  });
}

const call = (method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object) =>
  request(createApp())[method](`/api/v1${path}`).set('Cookie', [`lwwbr_access=${signAccessToken('user_1')}`]).send(body);
const charge = (body: object = {}) => call('post', '/bookings/b1/folio-charges', { source: 'ROOM', sourceId: 'bu1', ratePlanId: 'standard', ...body });
const night = (date: string, body: object, room = 'bu1') => call('patch', `/bookings/b1/units/${room}/nights/${date}`, body);
const checkout = (checkOutDate: string, confirm = false) => call('patch', '/bookings/b1/units/bu1/checkout-date', { checkOutDate, confirm });
const switchTo = (ratePlanId: string, body: object = {}) => call('patch', '/bookings/b1/rate-plan', { ratePlanId, ...body });
const move = (body: object = {}) => call('post', '/bookings/b1/move-unit', { fromUnitId: 'u1', toUnitId: 'u2', ...body });

function posted(room = 'bu1') {
  return db.rows('folioCharge').filter((c) => c.sourceId === room && !c.deletedAt).map((c) => `${c.description} | ${c.qty} x ${c.unitPrice} = ${c.amount}`).sort();
}
const total = () => db.rows('folioCharge').filter((c) => !c.deletedAt).reduce((sum, c) => sum + c.amount, 0);
const dates = (room = 'bu1') => db.rows('roomNight').filter((n) => n.bookingUnitId === room && n.folioChargeId).map((n) => n.date).sort();
function receiptEverything() {
  db.insert('receipt', { id: 'r1', status: 'ISSUED' });
  for (const c of db.rows('folioCharge').filter((x) => !x.deletedAt)) db.insert('receiptLine', { id: `rl_${c.id}`, receiptId: 'r1', sourceChargeId: c.id });
}
function snapshot() {
  return JSON.stringify([db.rows('folioCharge'), db.rows('roomNight'), db.rows('bookingUnit'), db.rows('booking')]);
}

describe('pricing a stay night by night', () => {
  it('bills each rate as its own line, never an average', async () => {
    weekendAndWeekdays();
    stay('2026-12-24', '2026-12-28'); // Thu, Fri, Sat, Sun
    expect((await charge()).status).toBe(201);
    expect(posted()).toEqual([
      'Family Room (R01) — Weekdays | 2 x 1500 = 3000',
      'Family Room (R01) — Weekend | 2 x 2000 = 4000',
    ]);
    expect(dates()).toEqual(['2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27']);
  });

  it('bills extra guests at each night\'s own rate, one line under each room line', async () => {
    weekendAndWeekdays();
    stay('2026-12-24', '2026-12-27', { pax: 4 });
    await charge();
    expect(posted()).toEqual([
      'Extra person × 2 guests × 1 night — Family Room (R01) | 2 x 200 = 400',
      'Extra person × 2 guests × 2 nights — Family Room (R01) | 4 x 300 = 1200',
      'Family Room (R01) — Weekdays | 1 x 1500 = 1500',
      'Family Room (R01) — Weekend | 2 x 2000 = 4000',
    ]);
  });

  it('falls back to the booking\'s own plan for nights no dated plan covers', async () => {
    plan('xmas', 'Christmas', { from: '2026-12-25', to: '2026-12-25' }, { fam: [3000, null] });
    stay('2026-12-24', '2026-12-27');
    await charge();
    expect(posted()).toEqual(['Family Room (R01) | 2 x 1200 = 2400', 'Family Room (R01) — Christmas | 1 x 3000 = 3000']);
  });

  it('leaves only the nights without an extra-person rate unbilled, and names them', async () => {
    plan('xmas', 'Christmas', { from: '2026-12-25', to: '2026-12-25' }, { fam: [3000, null] });
    stay('2026-12-24', '2026-12-26', { pax: 3 });
    const res = await charge();
    expect(res.body.folioCharge.warning).toBe(
      "1 guest over capacity weren't billed — no extra-person rate set for Family Room under Christmas (Fri, Dec 25)",
    );
    expect(posted().filter((l) => l.startsWith('Extra'))).toEqual(['Extra person × 1 guest × 1 night — Family Room (R01) | 1 x 100 = 100']);
  });

  it('refuses a night whose plan has no rate for the room, naming the night, instead of charging Standard', async () => {
    plan('xmas', 'Christmas', { from: '2026-12-25', to: '2026-12-25' }, { std: [3000, null] });
    stay('2026-12-24', '2026-12-27');
    const res = await charge();
    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({ code: 'RATE_PLAN_RATE_MISSING', message: '"Christmas" has no rate set for R01 (Family Room) on Fri, Dec 25.' });
    expect(posted()).toEqual([]);
  });

  it('refuses to charge the same nights twice', async () => {
    stay('2026-12-24', '2026-12-26');
    await charge();
    const res = await charge();
    expect(res.body.error.code).toBe('ALREADY_CHARGED');
    expect(total()).toBe(2400);
  });

  it('previews exactly what charging posts, and writes nothing', async () => {
    weekendAndWeekdays();
    stay('2026-12-24', '2026-12-27', { pax: 4 });
    const before = snapshot();
    const res = await call('get', '/bookings/b1/rate-plans/price?bookingUnitId=bu1&ratePlanId=standard');
    expect(snapshot()).toBe(before);
    expect(res.body.total).toBe(7100);
    await charge();
    expect(total()).toBe(7100);
    expect(res.body.lines.map((l: { description: string }) => l.description).sort()).toEqual(posted().map((l) => l.split(' | ')[0]));
  });
});

// Manila midnight is 16:00 UTC the day before, so a UTC date is wrong for
// a third of every day.
describe('a night is a Manila calendar date', () => {
  it.each([
    // The same instant is Thursday 24 December in UTC and Friday 25
    // December in Manila.
    ['a stay starting just after Manila midnight', new Date('2026-12-24T16:30:00Z')],
    ['a stay starting at 7:59 AM Manila, still the day before in UTC', new Date('2026-12-24T23:59:00Z')],
    ['a stay starting in the afternoon, the same date in both', new Date('2026-12-25T07:00:00Z')],
    ['a stay starting at 11:59 PM Manila', new Date('2026-12-25T15:59:00Z')],
  ])('%s is billed for Manila nights at Manila rates', async (_name, occupiedFrom) => {
    weekendAndWeekdays();
    stay('2026-12-25', '2026-12-27', { occupiedFrom });
    await charge();
    // Under UTC dates the first two would be Thursday to Saturday: three
    // nights, one of them at the weekday rate.
    expect(dates()).toEqual(['2026-12-25', '2026-12-26']);
    expect(posted()).toEqual(['Family Room (R01) — Weekend | 2 x 2000 = 4000']);
  });

  it('prices New Year\'s Eve on 31 December across the year boundary', async () => {
    plan('nye', 'New Year', { from: '2026-12-31', to: '2026-12-31' }, { fam: [5000, null] });
    stay('2026-12-31', '2027-01-02', { occupiedFrom: new Date('2026-12-30T16:00:00Z') });
    await charge();
    expect(dates()).toEqual(['2026-12-31', '2027-01-01']);
    expect(posted()).toContain('Family Room (R01) — New Year | 1 x 5000 = 5000');
  });

  it('splits a move just after Manila midnight on the new Manila day', async () => {
    stay('2026-12-22', '2026-12-25');
    await charge();
    vi.setSystemTime(new Date('2026-12-22T16:05:00Z')); // 12:05 AM on the 23rd in Manila
    await move({ confirmSplit: true });
    expect(dates('bu1')).toEqual(['2026-12-22']);
    expect(dates(db.rows('bookingUnit')[1]!.id)).toEqual(['2026-12-23', '2026-12-24']);
  });
});

describe('the order lines print in', () => {
  it('follows the nights, with each extra-person line under its own room line', async () => {
    weekendAndWeekdays();
    stay('2026-12-24', '2026-12-26', { pax: 3 });
    await charge();
    const inOrder = [...db.rows('folioCharge')].sort((a, b) => a.postedAt - b.postedAt);
    expect(inOrder.map((c) => c.unitPrice)).toEqual([1500, 200, 2000, 300]);
    expect(new Set(inOrder.map((c) => c.postedAt.getTime())).size).toBe(4);
  });
});

describe('changing one night', () => {
  beforeEach(async () => {
    weekendAndWeekdays();
    stay('2026-12-24', '2026-12-27'); // 1500 + 2000 + 2000
    await charge();
  });

  it('puts a picked plan on that night only', async () => {
    expect((await night('2026-12-25', { kind: 'PLAN', ratePlanId: 'weekdays' })).status).toBe(204);
    expect(posted()).toEqual(['Family Room (R01) — Weekdays | 2 x 1500 = 3000', 'Family Room (R01) — Weekend | 1 x 2000 = 2000']);
  });

  it('gives a typed price its own line and an audit row with the plan\'s price', async () => {
    await night('2026-12-25', { kind: 'PRICE', unitPrice: 1000, reason: 'Regular guest' });
    expect(posted()).toEqual([
      'Family Room (R01) — Weekdays | 1 x 1500 = 1500',
      'Family Room (R01) — Weekend | 1 x 1000 = 1000',
      'Family Room (R01) — Weekend | 1 x 2000 = 2000',
    ]);
    expect(db.rows('folioChargeOverride')).toEqual([
      expect.objectContaining({ previousUnitPrice: 2000, newUnitPrice: 1000, reason: 'Regular guest', releasedToPlan: false, overriddenById: 'user_1' }),
    ]);
  });

  it('requires a reason for a typed price', async () => {
    expect((await night('2026-12-25', { kind: 'PRICE', unitPrice: 1000 })).status).toBe(422);
  });

  it.each(['PLAN', 'PRICE'])('a %s change survives a plan switch, and AUTO undoes it', async (kind) => {
    await night('2026-12-25', kind === 'PLAN' ? { kind, ratePlanId: 'weekdays' } : { kind, unitPrice: 1000, reason: 'r' });
    const after = total();
    const res = await switchTo('standard');
    expect(total()).toBe(after);
    expect(res.body.notices[0].message).toMatch(/kept/);
    await night('2026-12-25', { kind: 'AUTO' });
    expect(posted()).toEqual(['Family Room (R01) — Weekdays | 1 x 1500 = 1500', 'Family Room (R01) — Weekend | 2 x 2000 = 4000']);
  });

  it('records every night that joins an existing typed price', async () => {
    await night('2026-12-25', { kind: 'PRICE', unitPrice: 1000, reason: 'a' });
    await night('2026-12-26', { kind: 'PRICE', unitPrice: 1000, reason: 'b' });
    expect(posted()).toEqual(['Family Room (R01) — Weekdays | 1 x 1500 = 1500', 'Family Room (R01) — Weekend | 2 x 1000 = 2000']);
    expect(db.rows('folioChargeOverride').map((o) => o.previousUnitPrice)).toEqual([2000, 2000]);
  });

  it('refuses a receipted night and a night outside the stay', async () => {
    expect((await night('2026-12-27', { kind: 'AUTO' })).status).toBe(422);
    receiptEverything();
    const res = await night('2026-12-25', { kind: 'AUTO' });
    expect(res.body.error.code).toBe('ALREADY_RECEIPTED');
  });

  it('keeps a night\'s typed price through revert and charge again', async () => {
    await night('2026-12-25', { kind: 'PRICE', unitPrice: 1000, reason: 'r' });
    await call('delete', '/bookings/b1/units/bu1/room-charges');
    expect(total()).toBe(0);
    await charge();
    expect(total()).toBe(4500);
  });

  it('deleting one line leaves its nights uncharged and the others alone', async () => {
    const weekend = db.rows('folioCharge').find((c) => c.description.includes('Weekend'))!;
    await call('delete', `/folio-charges/${weekend.id}`);
    const res = await call('get', '/bookings/b1/room-nights');
    expect(res.body.rooms[0]).toMatchObject({ chargedNights: 1, totalNights: 3 });
    expect(res.body.rooms[0].nights.map((n: { status: string }) => n.status)).toEqual(['charged', 'uncharged', 'uncharged']);
    await charge();
    expect(total()).toBe(5500);
  });

  it('a deleted extra-person line stays deleted when another night changes', async () => {
    db.rows('bookingUnit')[0]!.pax = 3;
    await call('delete', '/bookings/b1/units/bu1/room-charges');
    await charge();
    const extra = db.rows('folioCharge').find((c) => !c.deletedAt && c.unitPrice === 300)!;
    await call('delete', `/folio-charges/${extra.id}`);
    await night('2026-12-24', { kind: 'PRICE', unitPrice: 1400, reason: 'r' });
    expect(posted().filter((l) => l.startsWith('Extra'))).toEqual(['Extra person × 1 guest × 1 night — Family Room (R01) | 1 x 200 = 200']);
  });

  it('overriding a whole line prices each of its nights, and "use plan price" returns them', async () => {
    const weekend = db.rows('folioCharge').find((c) => c.description.includes('Weekend'))!;
    await call('post', `/folio-charges/${weekend.id}/override`, { newUnitPrice: 1800, reason: 'deal' });
    expect(total()).toBe(1500 + 3600);
    await switchTo('standard');
    expect(total()).toBe(1500 + 3600);
    expect((await call('post', `/folio-charges/${weekend.id}/use-plan-price`)).status).toBe(200);
    expect(total()).toBe(5500);
    expect(db.rows('folioChargeOverride').map((o) => [o.newUnitPrice, o.releasedToPlan])).toEqual([[1800, false], [2000, true]]);
    expect((await call('post', `/folio-charges/${weekend.id}/use-plan-price`)).body.error.code).toBe('NOT_OVERRIDDEN');
  });
});

describe('a typed extra-person price', () => {
  it('stays through a switch, goes back on request, and says when there is nothing to go back to', async () => {
    plan('promo', 'Promo', {}, { fam: [900, 150] });
    stay('2026-12-24', '2026-12-26', { pax: 4 });
    await charge();
    const extra = db.rows('folioCharge').find((c) => c.parentChargeId)!;
    await call('post', `/folio-charges/${extra.id}/override`, { newUnitPrice: 50, reason: 'r' });
    expect(total()).toBe(2400 + 200);
    await switchTo('promo');
    expect(total()).toBe(1800 + 200);
    const promoRate = db.rows('ratePlanRate').find((r) => r.id === 'promo_fam')!;
    promoRate.extraPersonRate = null;
    const res = await call('post', `/folio-charges/${extra.id}/use-plan-price`);
    expect(res.body.error).toMatchObject({ code: 'RATE_PLAN_RATE_MISSING', message: expect.stringContaining('no plan price to go back to') });
    promoRate.extraPersonRate = 150;
    expect((await call('post', `/folio-charges/${extra.id}/use-plan-price`)).status).toBe(200);
    expect(total()).toBe(1800 + 600);
  });
});

describe('switching the booking\'s plan', () => {
  it('re-prices only the nights that fall back to it, and says how many', async () => {
    plan('xmas', 'Christmas', { from: '2026-12-25', to: '2026-12-25' }, { fam: [3000, null] });
    plan('promo', 'Promo', {}, { fam: [900, 100] });
    stay('2026-12-24', '2026-12-27');
    await charge();
    const res = await switchTo('promo');
    expect(res.body).toMatchObject({ planNights: 2, totalNights: 3, oldTotal: 5400, newTotal: 4800 });
    expect(posted()).toEqual(['Family Room (R01) — Christmas | 1 x 3000 = 3000', 'Family Room (R01) — Promo | 2 x 900 = 1800']);
  });

  it('uses it for every night when asked, except typed prices', async () => {
    weekendAndWeekdays();
    plan('promo', 'Promo', {}, { fam: [900, 100] });
    stay('2026-12-24', '2026-12-27');
    await charge();
    await night('2026-12-26', { kind: 'PRICE', unitPrice: 1234, reason: 'r' });
    const res = await switchTo('promo', { allNights: true });
    expect(res.body).toMatchObject({ planNights: 3, totalNights: 3 });
    expect(posted()).toEqual(['Family Room (R01) — Promo | 1 x 1234 = 1234', 'Family Room (R01) — Promo | 2 x 900 = 1800']);
    // And those nights stay on it through a later switch.
    await switchTo('standard');
    expect(posted()).toContain('Family Room (R01) — Promo | 2 x 900 = 1800');
  });

  it('refuses all of it when a fallback night has no rate, changing nothing', async () => {
    plan('promo', 'Promo', {}, { std: [900, 100] });
    stay('2026-12-24', '2026-12-26');
    await charge();
    const before = snapshot();
    const res = await switchTo('promo');
    expect(res.status).toBe(422);
    expect(res.body.error.message).toContain('"Promo" has no rate set for R01 (Family Room)');
    expect(snapshot()).toBe(before);
  });

  it('does not ask the new plan for a rate it never needs', async () => {
    weekendAndWeekdays();
    plan('promo', 'Promo', {}, { std: [900, 100] });
    stay('2026-12-24', '2026-12-26');
    await charge();
    expect((await switchTo('promo')).status).toBe(200);
  });

  it('removes extra-person charges the new plan can\'t price, and says so', async () => {
    plan('promo', 'Promo', {}, { fam: [900, null] });
    stay('2026-12-24', '2026-12-26', { pax: 4 });
    await charge();
    const res = await switchTo('promo');
    expect(posted()).toEqual(['Family Room (R01) — Promo | 2 x 900 = 1800']);
    expect(res.body.notices[0].message).toContain('Extra-person charge of ₱400.00 removed. 2 guests over capacity');
  });

  it('keeps billing the same extra guests when the guest count was cleared', async () => {
    plan('promo', 'Promo', {}, { fam: [900, 150] });
    stay('2026-12-24', '2026-12-26', { pax: 4 });
    await charge();
    db.rows('bookingUnit')[0]!.pax = null;
    await switchTo('promo');
    expect(posted()).toContain('Extra person × 2 guests × 2 nights — Family Room (R01) | 4 x 150 = 600');
  });

  it('charges a dated room nobody charged, and leaves an undated one', async () => {
    stay('2026-12-24', '2026-12-26');
    db.insert('bookingUnit', { id: 'bu2', bookingId: 'b1', unitId: 'u2', occupiedFrom: manila('2026-12-24'), occupiedTo: null, releasedAt: null, pax: 2 });
    const res = await switchTo('standard');
    expect(total()).toBe(2400);
    expect(res.body.changes).toEqual([expect.objectContaining({ unitCode: 'R01', newlyCharged: true })]);
    expect(res.body.notices).toEqual([{ unitCode: 'R02', message: 'Not charged yet — enter its checkout date in Manage rooms.' }]);
  });

  it('re-prices a day tour whole on the new plan', async () => {
    plan('promo', 'Promo', {}, { fam: [900, 100] });
    db.rows('ratePlanRate').find((r) => r.id === 'promo_fam')!.dayTourRate = 350;
    stay('2026-12-24', '2026-12-24');
    await charge({ chargeType: 'DAY_TOUR' });
    expect(total()).toBe(500);
    await switchTo('promo');
    expect(posted()).toEqual(['Family Room (R01) — Day tour — Promo | 1 x 350 = 350']);
  });
});

describe('charges posted before nights existed', () => {
  beforeEach(() => {
    weekendAndWeekdays();
    stay('2026-12-24', '2026-12-27', { pax: 4, ratePlanId: 'weekdays' });
    const base = { bookingId: 'b1', source: 'ROOM', sourceId: 'bu1', status: 'POSTED', chargeType: 'OVERNIGHT', ratePlanId: 'weekdays', postedAt: new Date(0) };
    db.insert('folioCharge', { ...base, id: 'old', parentChargeId: null, description: 'Family Room (R01) — Weekdays', qty: 3, unitPrice: 1500, amount: 4500 });
    db.insert('folioCharge', { ...base, id: 'old_x', parentChargeId: 'old', description: 'Extra', qty: 6, unitPrice: 200, amount: 1200 });
  });

  it('count as charged, and are not re-priced by reading, or by adding a night', async () => {
    const res = await call('get', '/bookings/b1/room-nights');
    expect(res.body.rooms[0]).toMatchObject({ chargedNights: 3, totalNights: 3, chargedAmount: 5700 });
    expect((await charge()).body.error.code).toBe('ALREADY_CHARGED');
    await checkout('2026-12-28', true); // adds Sunday, a weekday rate
    expect(total()).toBe(5700 + 1500 + 400);
    expect(posted()).toContain('Family Room (R01) — Weekdays | 4 x 1500 = 6000');
  });

  it('move to per-night rates only when somebody switches the plan', async () => {
    await switchTo('standard');
    expect(posted().filter((l) => !l.startsWith('Extra'))).toEqual([
      'Family Room (R01) — Weekdays | 1 x 1500 = 1500',
      'Family Room (R01) — Weekend | 2 x 2000 = 4000',
    ]);
  });

  it('changing one night leaves the others at their old price', async () => {
    await night('2026-12-25', { kind: 'AUTO' });
    expect(posted()).toContain('Family Room (R01) — Weekdays | 2 x 1500 = 3000');
    expect(posted()).toContain('Family Room (R01) — Weekend | 1 x 2000 = 2000');
  });

  it('two old charges over the same nights are refused, not guessed at', async () => {
    db.insert('folioCharge', { ...db.rows('folioCharge')[0], id: 'dup' });
    expect((await checkout('2026-12-28', true)).body.error.code).toBe('DUPLICATE_ROOM_CHARGE');
    expect((await switchTo('standard')).body.error.code).toBe('DUPLICATE_ROOM_CHARGE');
    // Still readable, with the way out named, and fixed by deleting one.
    const { body } = await call('get', '/bookings/b1/room-nights');
    expect(body.rooms[0]).toMatchObject({ chargedNights: 3, chargedAmount: 10200, problem: expect.stringContaining('Delete the extra charge') });
    await call('delete', '/folio-charges/dup');
    expect((await checkout('2026-12-28', true)).status).toBe(200);
  });
});

describe('changing a checkout date after charging', () => {
  beforeEach(async () => {
    weekendAndWeekdays();
    stay('2026-12-23', '2026-12-25'); // Wed, Thu at 1500
    await charge();
  });

  it('shows the numbers first and writes nothing', async () => {
    const before = snapshot();
    const res = await checkout('2026-12-27');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('STAY_CHANGE');
    expect(res.body.error.message).toBe('R01: 2 nights → 4 nights, ₱3,000.00 → ₱7,000.00. Confirm to change the checkout date.');
    expect(res.body.error.details.added).toEqual([{ description: 'Family Room (R01) — Weekend', qty: 2, unitPrice: 2000, amount: 4000 }]);
    expect(snapshot()).toBe(before);
  });

  it('prices and charges added nights at their own rates once confirmed', async () => {
    expect((await checkout('2026-12-27', true)).status).toBe(200);
    expect(posted()).toEqual(['Family Room (R01) — Weekdays | 2 x 1500 = 3000', 'Family Room (R01) — Weekend | 2 x 2000 = 4000']);
    expect(dates()).toEqual(['2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26']);
    expect(db.rows('booking')[0]!.departureDate).toEqual(manila('2026-12-27'));
  });

  it('bills added nights as new charges beside a receipted one, which stays untouched', async () => {
    receiptEverything();
    const before = structuredClone(db.rows('folioCharge')[0]);
    await checkout('2026-12-28', true); // Fri, Sat, and a Sunday at the same rate as the receipted line
    expect(db.rows('folioCharge')[0]).toEqual(before);
    expect(posted()).toEqual([
      'Family Room (R01) — Weekdays | 1 x 1500 = 1500',
      'Family Room (R01) — Weekdays | 2 x 1500 = 3000',
      'Family Room (R01) — Weekend | 2 x 2000 = 4000',
    ]);
  });

  it('takes dropped nights off, but refuses to drop a receipted one', async () => {
    await checkout('2026-12-24', true);
    expect(posted()).toEqual(['Family Room (R01) — Weekdays | 1 x 1500 = 1500']);
    receiptEverything();
    db.rows('bookingUnit')[0]!.occupiedTo = manila('2026-12-25');
    await checkout('2026-12-26', true);
    receiptEverything();
    const res = await checkout('2026-12-24', true);
    expect(res.body.error.code).toBe('ALREADY_RECEIPTED');
  });

  it('leaves a night it can\'t price uncharged and visible, and charges the rest', async () => {
    plan('xmas', 'Christmas', { from: '2026-12-25', to: '2026-12-25' }, { std: [3000, null] });
    const res = await checkout('2026-12-27', true);
    expect(res.body.roomChargeNotices[0].message).toBe('1 night not charged yet — "Christmas" has no rate set for R01 (Family Room) on Fri, Dec 25.');
    const view = (await call('get', '/bookings/b1/room-nights')).body.rooms[0];
    expect(view).toMatchObject({ chargedNights: 3, totalNights: 4 });
    expect(view.unpriced).toEqual([{ date: '2026-12-25', reason: expect.stringContaining('Christmas') }]);
  });

  it('only changes the date of a room not charged yet', async () => {
    await call('delete', '/bookings/b1/units/bu1/room-charges');
    expect((await checkout('2026-12-27')).status).toBe(200);
    expect(total()).toBe(0);
  });

  it('says when a dropped night had a typed price', async () => {
    await night('2026-12-24', { kind: 'PRICE', unitPrice: 900, reason: 'r' });
    const res = await checkout('2026-12-24');
    expect(res.body.error.details.notes).toEqual(['The typed price of ₱900.00 for Thu, Dec 24 goes with that night.']);
  });
});

describe('moving a guest', () => {
  beforeEach(async () => {
    weekendAndWeekdays();
    stay('2026-12-21', '2026-12-27', { pax: 4 }); // today is Tue 22 Dec
    await charge();
  });

  it('keeps nights before today, and prices the rest for the new room by date', async () => {
    const before = snapshot();
    const refused = await move();
    expect(refused.body.error.code).toBe('ROOM_MOVE_SPLIT');
    expect(snapshot()).toBe(before);
    expect(refused.body.error.details.from).toMatchObject({ oldNights: 6, newNights: 1, newAmount: 1900 });

    expect((await move({ confirmSplit: true })).status).toBe(200);
    const newRoom = db.rows('bookingUnit')[1]!.id;
    expect(dates('bu1')).toEqual(['2026-12-21']);
    expect(dates(newRoom)).toEqual(['2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26']);
    expect(posted('bu1')).toEqual(['Extra person × 2 guests × 1 night — Family Room (R01) | 2 x 200 = 400', 'Family Room (R01) — Weekdays | 1 x 1500 = 1500']);
    expect(posted(newRoom)).toEqual([
      'Extra person × 2 guests × 2 nights — Standard Room (R02) | 4 x 250 = 1000',
      'Extra person × 2 guests × 3 nights — Standard Room (R02) | 6 x 150 = 900',
      'Standard Room (R02) — Weekdays | 3 x 1100 = 3300',
      'Standard Room (R02) — Weekend | 2 x 1600 = 3200',
    ]);
    expect(refused.body.error.details.newTotal).toBe(total());
  });

  it('carries a picked plan over, and names a typed price it will drop, by night, before confirming', async () => {
    await night('2026-12-24', { kind: 'PLAN', ratePlanId: 'weekend' });
    await night('2026-12-25', { kind: 'PRICE', unitPrice: 999, reason: 'promised' });
    const res = await move();
    expect(res.body.error.details.notes).toEqual([
      'Fri, Dec 25: the typed price of ₱999.00 for R01 will be dropped. R02 will charge ₱1,600.00 (Weekend).',
    ]);
    await move({ confirmSplit: true });
    const newRoom = db.rows('bookingUnit')[1]!.id;
    expect(posted(newRoom)).toContain('Standard Room (R02) — Weekend | 3 x 1600 = 4800');
    expect(db.rows('roomNight').find((n) => n.bookingUnitId === newRoom && n.date === '2026-12-24')).toMatchObject({ isPicked: true, ratePlanId: 'weekend' });
  });

  it('keeps a typed price on a night already spent in the old room', async () => {
    await night('2026-12-21', { kind: 'PRICE', unitPrice: 999, reason: 'r' });
    const res = await move();
    expect(res.body.error.details.notes).toEqual([]);
    await move({ confirmSplit: true });
    expect(posted('bu1')).toContain('Family Room (R01) — Weekdays | 1 x 999 = 999');
  });

  it('refuses when tonight or later is receipted, and can move without correcting', async () => {
    receiptEverything();
    const res = await move({ confirmSplit: true });
    expect(res.body.error).toMatchObject({ code: 'ROOM_MOVE_RECEIPTED', message: expect.stringContaining('on a receipt for 6 nights but 1 night was used') });
    const before = db.rows('folioCharge').length;
    const moved = await move({ moveWithoutSplit: true });
    expect(moved.body.roomChargeNotices[0].message).toContain('add a discount');
    expect(db.rows('folioCharge')).toHaveLength(before);
    expect(db.rows('bookingUnit')[1]).toMatchObject({ occupiedTo: null, pax: 4 });
  });

  it('charges the old room\'s used night when it was never charged', async () => {
    await call('delete', '/bookings/b1/units/bu1/room-charges');
    await move({ confirmSplit: true });
    expect(dates('bu1')).toEqual(['2026-12-21']);
    expect(total()).toBe(1900 + 8400);
  });

  it('leaves only the nights the new room can\'t price uncharged', async () => {
    db.rows('ratePlanRate').splice(db.rows('ratePlanRate').findIndex((r) => r.id === 'weekend_std'), 1);
    const res = await move({ confirmSplit: true });
    expect(res.body.roomChargeNotices[0].message).toContain('2 nights not charged yet — "Weekend" has no rate set for R02');
    expect(dates(db.rows('bookingUnit')[1]!.id)).toEqual(['2026-12-22', '2026-12-23', '2026-12-24']);
  });

  it('moves a booking that has not started with its whole stay', async () => {
    db.rows('bookingUnit')[0]!.occupiedFrom = manila('2026-12-24');
    db.rows('roomNight').length = 0;
    db.rows('folioCharge').length = 0;
    await charge();
    await move({ confirmSplit: true });
    expect(posted('bu1')).toEqual([]);
    expect(db.rows('bookingUnit')[1]!.occupiedFrom).toEqual(manila('2026-12-24'));
  });

  it('moves a day tour\'s admission instead of charging two', async () => {
    db.rows('roomNight').length = 0;
    db.rows('folioCharge').length = 0;
    await charge({ chargeType: 'DAY_TOUR' });
    await move({ confirmSplit: true });
    expect(posted('bu1')).toEqual([]);
    expect(posted(db.rows('bookingUnit')[1]!.id)[1]).toContain('Day tour');
  });
});

describe('charging a room: dates and plans', () => {
  it('uses the booking\'s departure date for a room with none, and records it on the room', async () => {
    stay('2026-12-24', '2026-12-26');
    db.rows('bookingUnit')[0]!.occupiedTo = null;
    await charge();
    expect(total()).toBe(2400);
    expect(db.rows('bookingUnit')[0]!.occupiedTo).toEqual(manila('2026-12-26'));
  });

  it('bills a walk-up from its arrival date to the checkout date the cashier types, and needs one', async () => {
    stay('2026-12-24', null);
    db.rows('bookingUnit')[0]!.occupiedFrom = null;
    expect((await charge()).body.error.code).toBe('ROOM_CHECKOUT_DATE_REQUIRED');
    await charge({ checkOutDate: '2026-12-27' });
    expect(dates()).toEqual(['2026-12-24', '2026-12-25', '2026-12-26']);
    expect(db.rows('bookingUnit')[0]).toMatchObject({ occupiedFrom: manila('2026-12-24'), occupiedTo: manila('2026-12-27') });
  });

  it('takes a typed checkout date over a booking departure that has passed', async () => {
    stay('2026-12-22', '2026-12-21', { occupiedFrom: new Date('2026-12-22T07:00:00Z') });
    db.rows('bookingUnit')[0]!.occupiedTo = null;
    await charge({ checkOutDate: '2026-12-23' });
    expect(dates()).toEqual(['2026-12-22']);
  });

  it('refuses an inactive plan only for nights that need it', async () => {
    db.rows('ratePlan')[0]!.isActive = false;
    stay('2026-12-25', '2026-12-26');
    expect((await charge()).body.error.code).toBe('RATE_PLAN_INACTIVE');
    weekendAndWeekdays();
    expect((await charge()).status).toBe(201);
  });

  it('does not warn about mixed plans across an overnight group, but still does for day tours', async () => {
    plan('promo', 'Promo', {}, { fam: [900, 100], std: [800, 100] });
    stay('2026-12-24', '2026-12-26');
    db.insert('bookingUnit', { id: 'bu2', bookingId: 'b1', unitId: 'u2', occupiedFrom: manila('2026-12-24'), occupiedTo: manila('2026-12-26'), releasedAt: null, pax: 2 });
    await charge();
    expect((await charge({ sourceId: 'bu2', ratePlanId: 'promo' })).status).toBe(201);
    await call('delete', '/bookings/b1/units/bu2/room-charges');
    const res = await charge({ sourceId: 'bu2', ratePlanId: 'promo', chargeType: 'DAY_TOUR' });
    expect(res.body.error.code).toBe('RATE_PLAN_MISMATCH');
    expect((await charge({ sourceId: 'bu2', ratePlanId: 'promo', chargeType: 'DAY_TOUR', confirmRatePlanMismatch: true })).status).toBe(201);
  });

  it.each([
    [null, "No guest count for this room, so extra guests were not charged."],
    [2, null],
  ])('with a guest count of %s bills no extra line and warns: %s', async (pax, warning) => {
    stay('2026-12-24', '2026-12-26', { pax });
    const res = await charge();
    expect(res.body.folioCharge.warning).toBe(warning);
    expect(posted()).toEqual(['Family Room (R01) | 2 x 1200 = 2400']);
  });
});

describe('day tours', () => {
  beforeEach(() => stay('2026-12-25', '2026-12-25', { pax: 5 }));
  const dayTour = () => charge({ chargeType: 'DAY_TOUR' });

  it('charges one admission and each extra guest once, with no nights, whatever plans cover the date', async () => {
    weekendAndWeekdays();
    db.rows('bookingUnit')[0]!.occupiedTo = null;
    expect((await dayTour()).status).toBe(201);
    expect(posted()).toEqual(['Extra person × 3 guests — Family Room (R01) | 3 x 100 = 300', 'Family Room (R01) — Day tour | 1 x 500 = 500']);
    expect(db.rows('roomNight')).toEqual([]);
    expect((await dayTour()).body.error.code).toBe('ALREADY_CHARGED');
    expect((await charge()).body.error.code).toBe('ALREADY_CHARGED');
  });

  it('refuses rather than falling back to the nightly rate', async () => {
    db.rows('ratePlanRate')[0]!.dayTourRate = null;
    expect((await dayTour()).body.error.code).toBe('RATE_PLAN_DAYTOUR_RATE_MISSING');
    expect(posted()).toEqual([]);
  });

  it('warns when extra guests can\'t be billed', async () => {
    db.rows('ratePlanRate')[0]!.extraPersonRate = null;
    expect((await dayTour()).body.folioCharge.warning).toBe("3 guests over capacity weren't billed — no extra-person rate set for Family Room under Standard");
  });

  it('keeps typed prices through a switch, returns them on request, and refuses a plan with no day-tour rate', async () => {
    plan('promo', 'Promo', {}, { fam: [900, 100] });
    await dayTour();
    const [room, extra] = db.rows('folioCharge');
    await call('post', `/folio-charges/${room!.id}/override`, { newUnitPrice: 400, reason: 'r' });
    await call('post', `/folio-charges/${extra!.id}/override`, { newUnitPrice: 50, reason: 'r' });
    const res = await switchTo('promo');
    expect(total()).toBe(400 + 150);
    expect(res.body.notices).toHaveLength(2);
    await call('post', `/folio-charges/${room!.id}/use-plan-price`);
    await call('post', `/folio-charges/${extra!.id}/use-plan-price`);
    expect(total()).toBe(500 + 300);
    db.rows('ratePlanRate').find((r) => r.ratePlanId === 'standard' && r.unitTypeId === 'fam')!.dayTourRate = null;
    expect((await switchTo('standard')).body.error).toMatchObject({ code: 'RATE_PLAN_DAYTOUR_RATE_MISSING', message: expect.stringContaining('R01 (Family Room)') });
  });
});

describe('a switch and receipts', () => {
  it('is refused while a live room is receipted, naming it, but not for a room the guest has left', async () => {
    stay('2026-12-24', '2026-12-26');
    db.insert('bookingUnit', { id: 'bu2', bookingId: 'b1', unitId: 'u2', occupiedFrom: manila('2026-12-24'), occupiedTo: manila('2026-12-26'), releasedAt: null, pax: 2 });
    await charge();
    receiptEverything();
    await charge({ sourceId: 'bu2' });
    plan('promo', 'Promo', {}, { fam: [900, 100], std: [800, 100] });
    expect((await switchTo('promo')).body.error).toMatchObject({ code: 'ALREADY_RECEIPTED', message: expect.stringContaining('R01') });
    db.rows('bookingUnit')[0]!.releasedAt = new Date();
    expect((await switchTo('promo')).status).toBe(200);
    expect(total()).toBe(2400 + 1600);
  });
});

describe('which plan is suggested', () => {
  const suggestion = async (path: string) => {
    const { body } = await call('get', path);
    return [body.suggestedRatePlanId, body.reason];
  };

  it('is Standard for an overnight stay even when a dated plan covers it', async () => {
    weekendAndWeekdays();
    stay('2026-12-25', '2026-12-27');
    expect(await suggestion('/bookings/b1/rate-plans')).toEqual(['standard', 'standard-default']);
    expect(await suggestion('/rate-plans/for-new-booking?unitIds=u1&checkInDate=2026-12-25')).toEqual(['standard', 'standard-default']);
  });

  it('is the plan covering the day for a day tour, or the one the group last used', async () => {
    plan('xmas', 'Christmas', { from: '2026-12-25', to: '2026-12-25' }, { fam: [3000, null] });
    stay('2026-12-25', '2026-12-25');
    expect(await suggestion('/bookings/b1/rate-plans')).toEqual(['xmas', 'date-match']);
    expect(await suggestion('/rate-plans/for-new-booking?unitIds=u1&checkInDate=2026-12-25&chargeType=DAY_TOUR')).toEqual(['xmas', 'date-match']);
    await charge({ chargeType: 'DAY_TOUR' });
    expect(await suggestion('/bookings/b1/rate-plans')).toEqual(['standard', 'remembered']);
  });

  it('is nothing when there is no Standard plan', async () => {
    db.rows('ratePlan').length = 0;
    stay('2026-12-25', '2026-12-27');
    expect(await suggestion('/bookings/b1/rate-plans')).toEqual([null, 'none']);
  });

  it('annotates plans with the rooms they have no rate for instead of hiding them', async () => {
    plan('promo', 'Promo', {}, { std: [900, 100] });
    stay('2026-12-25', '2026-12-27');
    const { body } = await call('get', '/bookings/b1/rate-plans');
    expect(body.ratePlans.find((p: { id: string }) => p.id === 'promo').uncoveredUnits).toEqual([{ unitCode: 'R01', unitTypeName: 'Family Room' }]);
  });
});

describe('moves at the edges', () => {
  it('on arrival day takes the whole stay to the new room and closes the old one', async () => {
    stay('2026-12-22', '2026-12-24');
    await charge();
    await move({ confirmSplit: true });
    expect(posted('bu1')).toEqual([]);
    expect(vi.mocked(writeAutomaticUnitStatus).mock.calls.map(([, id, status]) => [id, status])).toEqual([['u1', 'VACANT_DIRTY'], ['u2', 'OCCUPIED']]);
    const [old, created] = db.rows('bookingUnit');
    expect(old).toMatchObject({ releasedAt: new Date(), occupiedTo: new Date() });
    expect(created).toMatchObject({ unitId: 'u2', occupiedTo: manila('2026-12-24'), releasedAt: null });
    expect(posted(created!.id)).toEqual(['Standard Room (R02) | 2 x 1000 = 2000']);
  });

  it('is not stopped by a receipt that covers only nights already used', async () => {
    stay('2026-12-20', '2026-12-22');
    await charge();
    receiptEverything();
    await checkout('2026-12-24', true);
    const res = await move({ confirmSplit: true });
    expect(res.status).toBe(200);
    expect(posted('bu1')).toEqual(['Family Room (R01) | 2 x 1200 = 2400']);
    expect(posted(db.rows('bookingUnit')[1]!.id)).toEqual(['Standard Room (R02) | 2 x 1000 = 2000']);
  });

  it('needs no confirmation when there is nothing to charge', async () => {
    stay('2026-12-22', '2026-12-24', { ratePlanId: null });
    expect((await move()).body).toMatchObject({ toUnitId: 'u2', roomChargeNotices: [] });
  });
});

describe('adding a room to a booking', () => {
  const add = (body: object = {}) => call('post', '/bookings/b1/add-unit', { unitId: 'u2', pax: 4, ...body });
  beforeEach(() => weekendAndWeekdays());

  it('before arrival takes the booking\'s dates and charges every night', async () => {
    stay('2026-12-24', '2026-12-26');
    db.rows('booking')[0]!.status = 'CONFIRMED';
    expect((await add()).body.roomChargeNotices).toEqual([]);
    expect(posted(db.rows('bookingUnit')[1]!.id)).toEqual([
      'Extra person × 2 guests × 1 night — Standard Room (R02) | 2 x 150 = 300',
      'Extra person × 2 guests × 1 night — Standard Room (R02) | 2 x 250 = 500',
      'Standard Room (R02) — Weekdays | 1 x 1100 = 1100',
      'Standard Room (R02) — Weekend | 1 x 1600 = 1600',
    ]);
  });

  it('starts today when the guest is in-house', async () => {
    stay('2026-12-21', '2026-12-24');
    await add();
    expect(dates(db.rows('bookingUnit')[1]!.id)).toEqual(['2026-12-22', '2026-12-23']);
  });

  it.each([
    ['no departure date', '2026-12-22', null, {}],
    ['a departure date already passed', '2026-12-20', '2026-12-22', {}],
    ['no rate plan', '2026-12-22', '2026-12-24', { ratePlanId: null }],
  ])('charges nothing with %s', async (_name, from, to, opts) => {
    stay(from, to, opts);
    expect((await add()).status).toBe(200);
    expect(db.rows('bookingUnit')[1]).toMatchObject({ pax: 4 });
    expect(total()).toBe(0);
  });

  it('adds the room and says why when it can\'t be charged', async () => {
    stay('2026-12-22', '2026-12-24');
    db.rows('ratePlanRate').splice(db.rows('ratePlanRate').findIndex((r) => r.id === 'weekdays_std'), 1);
    const res = await add();
    expect(res.status).toBe(200);
    expect(res.body.roomChargeNotices[0]).toMatchObject({ unitCode: 'R02', message: expect.stringContaining('Not charged yet — "Weekdays" has no rate set') });
  });
});

describe('two people billing at once', () => {
  it('cannot both charge the same night', async () => {
    stay('2026-12-24', '2026-12-26');
    const results = await Promise.all([charge(), charge()]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(total()).toBe(2400);
  });
});

describe('what changing a checkout date reports (decision 72)', () => {
  const checksOut = () => db.rows('bookingUnit')[0]!.occupiedTo as Date;
  beforeEach(() => stay('2026-12-22', '2026-12-24'));

  it('says so when the room already has that date, and writes nothing', async () => {
    await charge();
    const before = checksOut();
    const res = await checkout('2026-12-24');
    expect(res.status).toBe(200);
    expect(res.body.outcome).toMatchObject({ unitCode: 'R01', oldCheckOut: '2026-12-24', newCheckOut: '2026-12-24', isCharged: true, billing: null });
    expect(checksOut()).toBe(before);
  });

  it('reports a change with nothing to charge', async () => {
    const res = await checkout('2026-12-26');
    expect(res.body.outcome).toMatchObject({ oldCheckOut: '2026-12-24', newCheckOut: '2026-12-26', isCharged: false, billing: null });
    expect(checksOut()).toEqual(manila('2026-12-26'));
  });

  it('reports what was charged', async () => {
    await charge();
    const before = total();
    const { outcome } = (await checkout('2026-12-26', true)).body;
    expect(outcome).toMatchObject({ isCharged: true, billing: { oldNights: 2, newNights: 4, oldAmount: before, newAmount: total() } });
    expect(total()).toBeGreaterThan(before);
  });
});

describe('creating a group booking', () => {
  // The day the group arrives (decision 83).
  beforeEach(() => void vi.setSystemTime(new Date('2026-12-24T04:00:00Z')));
  const book = (body: object = {}) =>
    call('post', '/bookings/pre-arrival', {
      guestName: 'G', externalBookingId: 'E', checkInDate: '2026-12-24', checkOutDate: '2026-12-26', ratePlanId: 'standard',
      units: [{ unitId: 'u1', pax: 2 }, { unitId: 'u2', pax: 2 }], ...body,
    });
  beforeEach(() => {
    for (const u of db.rows('unit')) u.status = 'READY';
    weekendAndWeekdays();
  });

  it('charges every room, night by night', async () => {
    const res = await book();
    expect(res.status).toBe(201);
    expect(res.body.roomChargeNotices).toEqual([]);
    expect(total()).toBe(1500 + 2000 + 1100 + 1600);
  });

  it('keeps the contact details given, and leaves a blank one as never entered', async () => {
    const booking = (await book({ guestContact: { contactNo: ' 0917 ', email: '', address: '' } })).body.booking;
    expect(db.rows('booking').find((b) => b.id === booking.id)).toMatchObject({ guestPhone: '0917', guestEmail: null, guestAddress: null });
    expect((await call('post', `/bookings/${booking.id}/receipts/preview`, {})).body.guest).toMatchObject({ contactNo: '0917', email: null, address: null });
    expect((await book({ guestContact: { contactNo: '9'.repeat(51) } })).status).toBe(422);
  });

  it('charges day tours whole, and reports a room left out by a plan mismatch', async () => {
    db.insert('booking', { id: 'other', referenceNo: 'E', status: 'CONFIRMED', arrivalDate: manila('2026-12-24'), ratePlanId: 'weekend' });
    db.insert('folioCharge', { id: 'c0', bookingId: 'other', source: 'ROOM', sourceId: 'x', ratePlanId: 'weekend', status: 'POSTED', chargeType: 'DAY_TOUR', parentChargeId: null, postedAt: new Date(), amount: 0 });
    const res = await book({ checkOutDate: '2026-12-24', chargeType: 'DAY_TOUR' });
    expect(res.status).toBe(201);
    expect(res.body.roomChargeNotices).toEqual([
      { unitCode: 'R01', message: expect.stringContaining('Not charged yet') },
      { unitCode: 'R02', message: expect.stringContaining('Not charged yet') },
    ]);
    const ok = await book({ externalBookingId: 'F', checkOutDate: '2026-12-24', chargeType: 'DAY_TOUR' });
    expect(ok.body.roomChargeNotices).toEqual([]);
    expect(total()).toBe(1000);
  });

  it('is refused whole when one night of one room has no rate, naming all three', async () => {
    db.rows('ratePlanRate').splice(db.rows('ratePlanRate').findIndex((r) => r.id === 'weekend_std'), 1);
    const res = await book();
    expect(res.status).toBe(422);
    expect(res.body.error.message).toContain('"Weekend" has no rate set for R02 (Standard Room) on Fri, Dec 25. Booking refused');
    expect(db.rows('booking')).toEqual([]);
  });
});
