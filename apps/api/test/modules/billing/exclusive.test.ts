import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { exclusivePlan, manila, seedResort } from '../../helpers/exclusiveScenario.js';
import { createFakeBillingDb } from '../../helpers/fakeBillingDb.js';

const db = createFakeBillingDb();
vi.mock('../../../src/lib/prisma.js', () => ({ prisma: db.client }));
vi.mock('../../../src/adapters/realtime/index.js', () => ({ getRealtimeAdapter: () => ({ emit: vi.fn() }) }));
vi.mock('../../../src/modules/units/service.js', async (original) => ({
  ...(await original<object>()),
  announceUnitStatusChange: vi.fn(),
  writeAutomaticUnitStatus: vi.fn((_client: unknown, id: string, status: string) => {
    db.rows('unit').find((u) => u.id === id)!.status = status;
  }),
}));
const { createApp } = await import('../../../src/app.js');
const { signAccessToken } = await import('../../../src/modules/auth/tokens.js');

type Method = 'get' | 'post' | 'patch' | 'delete';
const call = (method: Method, path: string, body?: object) => request(createApp())[method](`/api/v1${path}`).set('Cookie', [`lwwbr_access=${signAccessToken('boss')}`]).send(body);

// 2026-12-22 is a Tuesday: Thu 24 is a weekday night, Fri 25 and Sat 26 are
// weekend nights.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-22T04:00:00Z'));
  db.reset();
  seedResort(db.insert);
});

const book = (body: object = {}) =>
  call('post', '/bookings/pre-arrival', { guestName: 'Family', externalBookingId: 'X-1', checkInDate: '2026-12-22', checkOutDate: '2026-12-25', units: [], ratePlanId: 'xwd', exclusiveGuests: 22, ...body });
const rooms = (...ids: string[]) => ({ units: ids.map((unitId) => ({ unitId })) });
const total = () => db.rows('folioCharge').filter((c) => !c.deletedAt).reduce((sum, c) => sum + Number(c.amount), 0);
const lines = () => db.rows('folioCharge').filter((c) => !c.deletedAt).map((c) => [c.description, c.qty, c.unitPrice]);
const other = (row: { from: string; to: string | null; id?: string; unit?: string; status?: string }) => {
  const id = row.id ?? 'o1';
  db.insert('booking', { id, referenceNo: `REF-${id}`, guestName: `Guest ${id}`, status: row.status ?? 'CHECKED_IN', arrivalDate: manila(row.from), departureDate: row.to && manila(row.to), ratePlanId: 'std', totalAmount: null, exclusiveGuests: null });
  db.insert('bookingUnit', { id: `bu_${id}`, bookingId: id, unitId: row.unit ?? 'R09', occupiedFrom: manila(row.from), occupiedTo: row.to && manila(row.to), releasedAt: null, pax: null });
};

describe('booking the whole resort', () => {
  it('charges one nightly line and one extra-guest line, and never a room', async () => {
    const res = await book(rooms('R01', 'R02', 'C01')); // 22 guests, 8 included: 14 extra
    expect(res.status).toBe(201);
    expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 1–10', 3, 5000], ['Extra guests, 11–20', 3, 9000]]);
    expect(db.rows('roomNight')).toHaveLength(0);
    expect(db.rows('booking')[0]).toMatchObject({ exclusiveGuests: 22 });
    expect(db.rows('booking')[0]!.pax ?? null).toBeNull();
    expect(db.rows('bookingUnit').every((u) => u.pax === null)).toBe(true);
  });

  it('prints one line per rate, and one per step across both rates', async () => {
    await book({ ...rooms('R01', 'R02'), checkOutDate: '2026-12-27' });
    expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Exclusive use — Weekends', 2, 100000], ['Extra guests, 1–10', 5, 5000], ['Extra guests, 11–20', 5, 9000]]);
  });

  // Decision 84: the plan's own headcount, never the rooms.
  it.each([['no rooms', []], ['one room for four', ['R01']], ['every room and the cottage', ['R01', 'R02', 'R03', 'R09', 'C01']]])('charges the same with %s', async (_name, ids) => {
    const res = await book(rooms(...ids));
    expect(res.status).toBe(201);
    expect(res.body.roomChargeNotices).toEqual([]);
    expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 1–10', 3, 5000], ['Extra guests, 11–20', 3, 9000]]);
  });

  it('counts extra guests above the 100 the plan includes, from the 101st', async () => {
    for (const p of db.rows('ratePlan')) if (p.kind === 'EXCLUSIVE') p.includedGuests = 100;
    await book({ exclusiveGuests: 100 });
    expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000]]);
    await book({ externalBookingId: 'X-2', exclusiveGuests: 101 });
    expect(lines().slice(1)).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 1–10', 3, 5000]]);
  });

  it("uses each night's own plan for the guests included, as for the ladder", async () => {
    db.rows('ratePlan').find((p) => p.id === 'xwe')!.includedGuests = 20;
    await book({ checkOutDate: '2026-12-27' }); // 14 extra on weekdays, 2 at the weekend
    expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Exclusive use — Weekends', 2, 100000], ['Extra guests, 1–10', 5, 5000], ['Extra guests, 11–20', 3, 9000]]);
  });

  it('is refused on a plan that does not say how many guests it includes', async () => {
    db.rows('ratePlan').find((p) => p.id === 'xwd')!.includedGuests = null;
    const res = await book();
    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({ code: 'RATE_PLAN_RATE_MISSING', message: '"Weekdays" doesn\'t say how many guests its price includes. Set it in Rate Plans.' });
    expect(db.rows('booking')).toHaveLength(0);
  });

  it('refuses a day tour by name', async () => {
    for (const body of [{ chargeType: 'DAY_TOUR' }, { checkOutDate: '2026-12-22' }]) {
      const res = await book(body);
      expect(res.status).toBe(422);
      expect(res.body.error).toMatchObject({ code: 'EXCLUSIVE_DAY_TOUR', message: expect.stringContaining('not offered exclusively for day tours') });
    }
    expect(db.rows('booking')).toHaveLength(0);
  });

  it('takes one guest count, never one per room as well', async () => {
    expect((await book({ units: [{ unitId: 'R01', pax: 4 }] })).body.error.message).toContain('counted together, not per room');
    expect((await book({ exclusiveGuests: undefined })).body.error.message).toContain('how many guests are coming in total');
    expect((await book({ ratePlanId: 'std', ...rooms('R01') })).body.error.message).toContain('only for an exclusive rate plan');
    expect(db.rows('booking')).toHaveLength(0);
  });

  it('a group above the highest step needs a typed price and a reason', async () => {
    const res = await book({ ...rooms('R01'), exclusiveGuests: 40 });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'EXCLUSIVE_CONFIRM', details: { needsPrice: true } });
    expect(res.body.error.message).toContain('32 extra guests on Tue, Dec 22 is above the highest step of "Weekdays" (11–20). Set a price for the guests above 20. It is added to the steps below.');
    // Confirming alone is not an answer to "how much".
    expect((await book({ ...rooms('R01'), exclusiveGuests: 40, confirm: true })).status).toBe(409);
    expect(db.rows('booking')).toHaveLength(0);

    await book({ ...rooms('R01'), exclusiveGuests: 40, bracket: { kind: 'PRICE', unitPrice: 15000, reason: 'Agreed by phone' } });
    expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 1–10', 3, 5000], ['Extra guests, 11–20', 3, 9000], ['Extra guests, 21 and above', 3, 15000]]);
    expect(db.rows('folioChargeOverride')).toMatchObject([{ newUnitPrice: 15000, reason: 'Agreed by phone' }]);
  });

  it('a typed price the plan makes unnecessary is refused, never ignored', async () => {
    const res = await book({ bracket: { kind: 'PRICE', unitPrice: 1, reason: 'x' } });
    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({ code: 'PRICE_NOT_NEEDED' });
    expect(db.rows('booking')).toHaveLength(0);
  });

  it('with no steps, extra guests are not charged and the cashier is told', async () => {
    exclusivePlan(db.insert, 'xno', 'No steps', null, 70000, []);
    db.rows('ratePlan').filter((p) => p.id === 'xwd' || p.id === 'xwe').forEach((p) => (p.isActive = false));
    const res = await book({ ...rooms('R01'), ratePlanId: 'xno' });
    expect(lines()).toEqual([['Exclusive use — No steps', 3, 70000]]);
    expect(res.body.roomChargeNotices[0].message).toContain('14 extra guests not charged');
  });
});

// Decision 86. "109 pax will charge extra 5000 since it falls under 1–10, but
// 111 pax will charge 10000 since it fills under 1–10 5000 and 11–20 5000."
describe('the steps add up', () => {
  const step = (fromGuests: number, toGuests: number | null, price: number) => ({ fromGuests, toGuests, price });
  const oneNight = async (brackets: ReturnType<typeof step>[], exclusiveGuests: number, nights = 1) => {
    db.rows('ratePlan').filter((p) => p.kind === 'EXCLUSIVE').forEach((p) => (p.isActive = false));
    exclusivePlan(db.insert, 'x100', 'Resort', null, 80000, brackets, 100);
    return book({ ratePlanId: 'x100', exclusiveGuests, checkOutDate: `2026-12-${22 + nights}` });
  };
  const FIVES = [step(1, 10, 5000), step(11, 20, 5000), step(21, 30, 5000)];
  const extra = () => total() - 80000;

  it.each([[100, 0], [101, 5000], [109, 5000], [110, 5000], [111, 10000], [120, 10000], [121, 15000], [130, 15000]])('%i guests pay ₱%i extra a night', async (guests, expected) => {
    await oneNight(FIVES, guests);
    expect(extra()).toBe(expected);
  });

  it('adds each step at its own price, not one price per ten guests', async () => {
    await oneNight([step(1, 10, 5000), step(11, 15, 7000), step(16, 30, 12000)], 116);
    expect(extra()).toBe(24000);
  });

  it('prints one line per step over three nights, never one combined line', async () => {
    await oneNight(FIVES, 111, 3);
    expect(db.rows('folioCharge').slice(1).map((c) => [c.description, c.unitPrice, c.qty, c.amount])).toEqual([['Extra guests, 1–10', 5000, 3, 15000], ['Extra guests, 11–20', 5000, 3, 15000]]);
    const posted = db.rows('folioCharge').map((c) => c.postedAt.getTime());
    expect(new Set(posted).size).toBe(3);
    expect([...posted].sort((a, b) => a - b)).toEqual(posted);
  });

  it('"and above" is one more step on top, however large the group', async () => {
    await oneNight([step(1, 10, 5000), step(11, null, 6000)], 175);
    expect(lines().slice(1)).toEqual([['Extra guests, 1–10', 1, 5000], ['Extra guests, 11 and above', 1, 6000]]);
    expect(extra()).toBe(11000);
  });

  it('"stop here" still refuses above the last step, and a typed price is added to the steps', async () => {
    expect((await oneNight(FIVES, 131)).body.error).toMatchObject({ code: 'EXCLUSIVE_CONFIRM', details: { needsPrice: true } });
    expect(db.rows('booking')).toHaveLength(0);
    await book({ ratePlanId: 'x100', exclusiveGuests: 131, checkOutDate: '2026-12-23', bracket: { kind: 'PRICE', unitPrice: 8000, reason: 'Agreed' } });
    expect(extra()).toBe(23000);
    expect(lines().at(-1)).toEqual(['Extra guests, 31 and above', 1, 8000]);
  });
});

// Decision 82: whether the resort is free is the website's business.
describe('other bookings on the same nights', () => {
  it('are never mentioned: not when booking, giving rooms, extending or switching', async () => {
    other({ from: '2026-12-20', to: null });
    other({ id: 'o2', from: '2026-12-24', to: '2026-12-28', status: 'CONFIRMED', unit: 'R03' });
    expect((await book()).status).toBe(201);
    expect((await book({ externalBookingId: 'X-2' })).status).toBe(201);
    const url = `/bookings/${db.rows('booking').find((b) => b.referenceNo === 'X-1')!.id}/exclusive`;
    const asked = [
      await call('post', `${url}/rooms`, { unitIds: ['R01'] }),
      await call('patch', `${url}/checkout-date`, { checkOutDate: '2026-12-26' }),
    ];
    for (const res of asked) expect(JSON.stringify(res.body)).not.toMatch(/Guest o|REF-o|X-2|R09|R03/);
  });
});

// Decision 83. "Today" is Dec 22.
describe('a guest who has not arrived yet', () => {
  const send = (path: string, checkInDate: string, more: object) => call('post', path, { guestName: 'Ana', externalBookingId: 'A-1', checkInDate, units: [{ unitId: 'R01' }], ...more });
  it.each([
    ['a room booking', (d: string) => send('/bookings/pre-arrival', d, { checkOutDate: '2026-12-26' })],
    ['an exclusive booking', (d: string) => book({ checkInDate: d })],
    ['a walk-up', (d: string) => send('/bookings/checkin', d, {})],
  ])('%s is refused for tomorrow, and taken when entered late', async (_name, make) => {
    const early = await make('2026-12-23');
    expect(early.status).toBe(422);
    expect(early.body.error).toMatchObject({ code: 'NOT_ARRIVED_YET', message: 'The check-in date is Wed, Dec 23. A booking is entered here on the day the guest arrives, not before.' });
    expect(db.rows('booking')).toHaveLength(0);
    expect(db.rows('unit').every((u) => u.status === 'READY')).toBe(true);
    expect((await make('2026-12-21')).status).toBe(201);
  });

  it('goes by the date in Manila, not UTC', async () => {
    vi.setSystemTime(new Date('2026-12-22T17:00:00Z')); // already Dec 23 there
    expect((await book({ checkInDate: '2026-12-23' })).status).toBe(201);
  });
});

describe('one booking number', () => {
  it('refuses another booking under an exclusive number, and the reverse', async () => {
    await book();
    const late = await call('post', '/bookings/checkin', { guestName: 'Late', externalBookingId: 'X-1', checkInDate: '2026-12-22', ...rooms('R01') });
    expect(late.body.error).toMatchObject({ code: 'EXCLUSIVE_BOOKING_EXISTS' });
    other({ from: '2027-01-01', to: '2027-01-02', status: 'CONFIRMED' });
    expect((await book({ externalBookingId: 'REF-o1' })).body.error.code).toBe('BOOKING_NUMBER_IN_USE');
  });
});

describe('changing an exclusive stay', () => {
  const id = () => db.rows('booking')[0]!.id as string;
  const chargeId = (text: string) => db.rows('folioCharge').find((c) => !c.deletedAt && c.description.startsWith(text))!.id as string;
  const night = (date: string, body: object) => call('patch', `/bookings/${id()}/exclusive/nights/${date}`, body);
  const checkout = (checkOutDate: string, confirm = false) => call('patch', `/bookings/${id()}/exclusive/checkout-date`, { checkOutDate, confirm });
  const receipt = (...descriptions: string[]) => {
    db.insert('receipt', { id: 'r1', bookingId: id(), status: 'ISSUED' });
    for (const d of descriptions) db.insert('receiptLine', { id: `l_${d}`, receiptId: 'r1', sourceChargeId: chargeId(d) });
  };
  const STEPS = [['Extra guests, 1–10', 3, 5000], ['Extra guests, 11–20', 3, 9000]];
  beforeEach(async () => void (await book(rooms('R01', 'R02'))));

  it('one night can take another plan, a typed price, and go back', async () => {
    await night('2026-12-23', { kind: 'PLAN', ratePlanId: 'xwe' });
    expect(lines()).toEqual([['Exclusive use — Weekdays', 2, 80000], ...STEPS, ['Exclusive use — Weekends', 1, 100000]]);
    await night('2026-12-23', { kind: 'PRICE', unitPrice: 60000, reason: 'Pool closed' });
    expect(lines()).toContainEqual(['Exclusive use — Weekends', 1, 60000]);
    expect(db.rows('folioChargeOverride').at(-1)).toMatchObject({ previousUnitPrice: 100000, newUnitPrice: 60000, reason: 'Pool closed' });
    await night('2026-12-23', { kind: 'AUTO' });
    expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 1–10', 3, 5000], ['Extra guests, 11–20', 3, 9000]]);
  });

  it('any line can be priced by hand and returned to the plan, leaving the others alone', async () => {
    for (const [line, back] of [['Exclusive', 80000], ['Extra guests, 1–10', 5000], ['Extra guests, 11–20', 9000]] as const) {
      const before = lines().filter(([d]) => !String(d).startsWith(line));
      await call('post', `/folio-charges/${chargeId(line)}/override`, { newUnitPrice: 1234, reason: 'Deal' });
      expect(lines()).toContainEqual([expect.stringContaining(line), 3, 1234]);
      const res = await call('post', `/folio-charges/${chargeId(line)}/use-plan-price`);
      expect(res.status).toBe(200);
      expect(lines()).toContainEqual([expect.stringContaining(line), 3, back]);
      expect(lines()).toEqual(expect.arrayContaining(before));
    }
    expect([...db.rows('bookingNight'), ...db.rows('bookingNightBand')].some((n) => n.isManual || n.isBandManual)).toBe(false);
  });

  it('deleting the nightly line takes its extra guests; charging again restores both', async () => {
    expect((await call('delete', `/folio-charges/${chargeId('Exclusive')}`)).status).toBe(204);
    expect(lines()).toEqual([]);
    expect((await call('post', `/bookings/${id()}/exclusive/charges`)).status).toBe(201);
    expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 1–10', 3, 5000], ['Extra guests, 11–20', 3, 9000]]);
    expect((await call('post', `/bookings/${id()}/exclusive/charges`)).body.error.code).toBe('ALREADY_CHARGED');
  });

  it("a deleted step stays deleted when a night changes, and takes no other step with it", async () => {
    await call('delete', `/folio-charges/${chargeId('Extra guests, 11')}`);
    await night('2026-12-23', { kind: 'PRICE', unitPrice: 60000, reason: 'x' });
    expect(lines().filter(([d]) => String(d).startsWith('Extra'))).toEqual([['Extra guests, 1–10', 3, 5000]]);
  });

  it("a step's typed price survives taking the charges off, and new steps still join it", async () => {
    await call('post', `/folio-charges/${chargeId('Extra guests, 11')}/override`, { newUnitPrice: 7000, reason: 'Deal' });
    await call('delete', `/bookings/${id()}/exclusive/charges`);
    await call('patch', `/bookings/${id()}/exclusive/guests`, { guests: 12 });
    await call('patch', `/bookings/${id()}/exclusive/guests`, { guests: 22 });
    await call('post', `/bookings/${id()}/exclusive/charges`);
    expect(lines().slice(1)).toEqual([['Extra guests, 1–10', 3, 5000], ['Extra guests, 11–20', 3, 7000]]);
  });

  it("keeps a price typed for a step another plan doesn't have", async () => {
    exclusivePlan(db.insert, 'xhalf', 'Halves', null, 90000, [{ fromGuests: 1, toGuests: 5, price: 100 }, { fromGuests: 6, toGuests: null, price: 200 }]);
    await call('post', `/folio-charges/${chargeId('Extra guests, 11')}/override`, { newUnitPrice: 7000, reason: 'Deal' });
    await night('2026-12-23', { kind: 'PLAN', ratePlanId: 'xhalf' });
    expect(lines()).toEqual(expect.arrayContaining([['Exclusive use — Halves', 1, 90000], ['Extra guests, 1–10', 3, 5000], ['Extra guests, 11–20', 3, 7000]]));
  });

  it('taking the charges off keeps an agreed price for next time', async () => {
    await night('2026-12-23', { kind: 'PRICE', unitPrice: 60000, reason: 'Agreed' });
    await call('delete', `/bookings/${id()}/exclusive/charges`);
    expect(lines()).toEqual([]);
    await call('post', `/bookings/${id()}/exclusive/charges`);
    expect(lines()).toContainEqual(['Exclusive use — Weekdays', 1, 60000]);
  });

  it('the checkout date moves the booking and every room, after showing the numbers', async () => {
    const res = await checkout('2026-12-26');
    expect(res.body.error).toMatchObject({ code: 'STAY_CHANGE', details: { oldNights: 3, newNights: 4, oldAmount: 282000, newAmount: 396000 } });
    expect(lines()).toHaveLength(3);
    expect((await checkout('2026-12-26', true)).body.outcome.billing).toMatchObject({ newAmount: 396000 });
    expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 1–10', 4, 5000], ['Extra guests, 11–20', 4, 9000], ['Exclusive use — Weekends', 1, 100000]]);
    expect(db.rows('bookingUnit').map((u) => u.occupiedTo)).toEqual([manila('2026-12-26'), manila('2026-12-26')]);
    await checkout('2026-12-23', true);
    expect(lines()).toEqual([['Exclusive use — Weekdays', 1, 80000], ['Extra guests, 1–10', 1, 5000], ['Extra guests, 11–20', 1, 9000]]);
    expect(db.rows('bookingNight')).toHaveLength(1);
    expect(db.rows('bookingNightBand')).toHaveLength(2);
  });

  it('a receipted night can not be changed, dropped or deleted', async () => {
    receipt('Exclusive', 'Extra guests, 1–10', 'Extra guests, 11–20');
    for (const res of [
      await night('2026-12-23', { kind: 'AUTO' }), await checkout('2026-12-23', true), await call('delete', `/bookings/${id()}/exclusive/charges`),
      await call('delete', `/folio-charges/${chargeId('Extra')}`), await call('post', `/folio-charges/${chargeId('Exclusive')}/override`, { newUnitPrice: 1, reason: 'x' }),
    ]) expect(res.body.error).toMatchObject({ code: 'ALREADY_RECEIPTED' });
    expect((await checkout('2026-12-26', true)).status).toBe(200);
    expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ...STEPS, ['Exclusive use — Weekends', 1, 100000], ['Extra guests, 1–10', 1, 5000], ['Extra guests, 11–20', 1, 9000]]);
  });

  it('refuses every way of charging one of its rooms', async () => {
    const room = db.rows('bookingUnit')[0]!.id as string;
    for (const res of [
      await call('post', `/bookings/${id()}/folio-charges`, { source: 'ROOM', sourceId: room, ratePlanId: 'std' }),
      await call('post', `/bookings/${id()}/folio-charges`, { source: 'ROOM', sourceId: room, ratePlanId: 'std', chargeType: 'DAY_TOUR' }),
      await call('patch', `/bookings/${id()}/units/${room}/nights/2026-12-23`, { kind: 'PRICE', unitPrice: 1, reason: 'x' }),
      await call('patch', `/bookings/${id()}/units/${room}/checkout-date`, { checkOutDate: '2026-12-26' }),
    ]) expect(res.body.error).toMatchObject({ code: 'EXCLUSIVE_BOOKING' });
    expect((await call('get', `/bookings/${id()}/room-nights`)).body.rooms).toMatchObject([{ isExclusive: true, nights: [] }, { isExclusive: true, nights: [] }]);
  });

  it('the view says what each night costs, how many guests are extra, and what is uncharged', async () => {
    await call('delete', `/folio-charges/${chargeId('Exclusive')}`);
    const { exclusive } = (await call('get', `/bookings/${id()}/room-nights`)).body;
    expect(exclusive).toMatchObject({ guests: 22, plans: [{ name: 'Weekdays', includedGuests: 8 }], warnings: [], chargedNights: 0, totalNights: 3, chargedAmount: 0 });
    expect(exclusive.nights[0]).toMatchObject({ status: 'uncharged', unitPrice: 80000, extraGuests: 14, bands: [{ fromGuests: 1, toGuests: 10, price: 5000 }, { fromGuests: 11, toGuests: 20, price: 9000 }] });
  });
});

// Decision 85. Weekday nights to the 24th, weekend on the 25th.
it('the view names every plan the stay uses, with its own headcount or none', async () => {
  await book({ checkOutDate: '2026-12-26' });
  const view = async () => (await call('get', `/bookings/${db.rows('booking')[0]!.id}/room-nights`)).body.exclusive;
  db.rows('ratePlan').find((p) => p.id === 'xwe')!.includedGuests = 60;
  expect((await view()).plans).toEqual([{ name: 'Weekdays', includedGuests: 8 }, { name: 'Weekends', includedGuests: 60 }]);
  await call('delete', `/bookings/${db.rows('booking')[0]!.id}/exclusive/charges`);
  db.rows('ratePlan').find((p) => p.id === 'xwe')!.includedGuests = null;
  const missing = await view();
  expect(missing.plans).toEqual([{ name: 'Weekdays', includedGuests: 8 }, { name: 'Weekends', includedGuests: null }]);
  expect(missing.unpriced).toMatchObject([{ date: '2026-12-25' }]);
});

// Guests arrive on the 22nd; "now" moves on during the stay.
describe('rooms and guests changing during an exclusive stay', () => {
  const id = () => db.rows('booking').find((b) => b.referenceNo === 'X-1')!.id as string;
  const assign = (unitIds: string[]) => call('post', `/bookings/${id()}/exclusive/rooms`, { unitIds });
  const guests = (count: number, body: object = {}) => call('patch', `/bookings/${id()}/exclusive/guests`, { guests: count, ...body });
  const move = (fromUnitId: string, toUnitId: string) => call('post', `/bookings/${id()}/move-unit`, { fromUnitId, toUnitId });
  const checkOut = (unitIds: string[]) => call('post', '/bookings/checkout', { unitIds, confirmOutstandingBalance: true });
  const arrive = () => call('post', `/bookings/${id()}/resolve`, { toStatus: 'CHECKED_IN' });
  const receiptEverything = () => {
    db.insert('receipt', { id: 'r1', bookingId: id(), status: 'ISSUED' });
    db.rows('folioCharge').forEach((c, i) => db.insert('receiptLine', { id: `l${i}`, receiptId: 'r1', sourceChargeId: c.id }));
  };
  const on = (date: string) => vi.setSystemTime(new Date(`${date}T04:00:00Z`));

  describe('assigning rooms on arrival', () => {
    beforeEach(async () => void (await book()));

    it('takes the rooms at once and leaves the bill alone', async () => {
      const before = lines();
      const nights = JSON.stringify(db.rows('bookingNight'));
      expect((await assign(['R01', 'C01'])).status).toBe(200);
      expect(lines()).toEqual(before);
      expect(JSON.stringify(db.rows('bookingNight'))).toBe(nights);
      expect(db.rows('unit').filter((u) => u.status === 'OCCUPIED').map((u) => u.id)).toEqual(['R01', 'C01']);
    });

    it('can not be checked in with no room, or given one the ordinary way', async () => {
      expect((await arrive()).body.error.code).toBe('ROOMS_REQUIRED');
      expect((await call('post', `/bookings/${id()}/add-unit`, { unitId: 'R01' })).body.error.code).toBe('EXCLUSIVE_BOOKING');
    });
  });

  // Decision 85.
  describe('the date a room is held from', () => {
    const heldFrom = (unitId: string) => db.rows('bookingUnit').find((u) => u.unitId === unitId)!.occupiedFrom;

    it('is arrival for the first rooms, even when they are entered late', async () => {
      await book();
      on('2026-12-23');
      await assign(['R01', 'C01']);
      expect([heldFrom('R01'), heldFrom('C01')]).toEqual([manila('2026-12-22'), manila('2026-12-22')]);
    });

    it('is the day it was given out for one added to a cottage, so room rates never bill it for nights it was not held', async () => {
      await book(rooms('C01'));
      await arrive();
      on('2026-12-24');
      await assign(['R01']);
      expect(heldFrom('R01')).toEqual(manila('2026-12-24'));
      await call('delete', `/bookings/${id()}/exclusive/charges`);
      expect((await call('patch', `/bookings/${id()}/rate-plan`, { ratePlanId: 'std' })).status).toBe(200);
      expect(lines().sort()).toEqual([['Cottage (C01)', 3, 1500], ['Family (R01)', 1, 1500]]);
    });
  });

  describe('once the guests are in', () => {
    beforeEach(async () => {
      await book({ ...rooms('R01', 'R02', 'R03'), exclusiveGuests: 12 }); // 4 extra
      await arrive();
      on('2026-12-23');
    });

    it('moving, adding and releasing rooms never asks anything and never touches the bill', async () => {
      const before = JSON.stringify([db.rows('folioCharge'), db.rows('bookingNight')]);
      expect((await move('R03', 'R09')).status).toBe(200);
      expect((await assign(['C01'])).status).toBe(200);
      expect(db.rows('bookingUnit').at(-1)).toMatchObject({ unitId: 'C01', occupiedFrom: manila('2026-12-23') });
      expect((await checkOut(['R01', 'R02'])).body).toMatchObject({ finalizedBookingIds: [] });
      expect(db.rows('bookingUnit').filter((u) => u.releasedAt).map((u) => u.unitId)).toEqual(['R01', 'R02', 'R03']);
      expect(JSON.stringify([db.rows('folioCharge'), db.rows('bookingNight')])).toBe(before);
      expect(db.rows('booking')[0]).toMatchObject({ exclusiveGuests: 12, status: 'CHECKED_IN' });
    });

    it('a new guest count moves the step from tonight only, once confirmed', async () => {
      const asked = await guests(22);
      expect(asked.body.error).toMatchObject({
        code: 'EXCLUSIVE_CHANGE', message: 'Guests: 12 → 22. Total for the stay: ₱255,000.00 → ₱273,000.00. Check the guest count and confirm.',
        details: { before: [{ description: 'Extra guests, 1–10', qty: 2 }], after: [{ description: 'Extra guests, 1–10', qty: 2 }, { description: 'Extra guests, 11–20', qty: 2 }], canKeep: true },
      });
      expect(db.rows('booking')[0]).toMatchObject({ exclusiveGuests: 12 });
      await guests(22, { confirm: true });
      expect(lines().sort()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 11–20', 2, 9000], ['Extra guests, 1–10', 3, 5000]].sort());
      expect(db.rows('booking')[0]).toMatchObject({ exclusiveGuests: 22 });
    });

    it('a count inside the same step is saved without a question', async () => {
      expect((await guests(18)).status).toBe(200);
      expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 1–10', 3, 5000]]);
      expect(db.rows('bookingNight').map((n) => n.extraGuests)).toEqual([4, 10, 10]);
    });

    it('each night is counted against its own plan', async () => {
      db.rows('ratePlan').find((p) => p.id === 'xwe')!.includedGuests = 20;
      await call('patch', `/bookings/${id()}/exclusive/nights/2026-12-24`, { kind: 'PLAN', ratePlanId: 'xwe' });
      await guests(22, { confirm: true });
      expect(db.rows('bookingNight').map((n) => n.extraGuests)).toEqual([4, 14, 2]);
    });

    it('is refused, not asked for a price, when the plan no longer says how many guests it includes', async () => {
      db.rows('ratePlan').find((p) => p.id === 'xwd')!.includedGuests = null;
      expect((await guests(22, { confirm: true })).body.error).toMatchObject({ code: 'RATE_PLAN_RATE_MISSING' });
      expect(db.rows('booking')[0]).toMatchObject({ exclusiveGuests: 12 });
      // Rooms still move: they don't need a price.
      expect((await move('R03', 'R09')).status).toBe(200);
    });

    it('the cashier can keep the charges they have, or type a price above the last step', async () => {
      await guests(22, { bracket: { kind: 'KEEP' } });
      expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 1–10', 3, 5000]]);
      // Kept, so pricing the night again doesn't add the second step.
      await call('patch', `/bookings/${id()}/exclusive/nights/2026-12-24`, { kind: 'PRICE', unitPrice: 60000, reason: 'x' });
      expect(lines().some(([d]) => d === 'Extra guests, 11–20')).toBe(false);
      const res = await guests(60, { confirm: true });
      expect(res.body.error).toMatchObject({ details: { needsPrice: true, notes: ['The extra-guest charges kept by hand for Wed, Dec 23, Thu, Dec 24 are worked out again.'] } });
      await guests(60, { confirm: true, bracket: { kind: 'PRICE', unitPrice: 20000, reason: 'Agreed' } });
      expect(lines().filter(([d]) => String(d).startsWith('Extra')).sort()).toEqual([['Extra guests, 11–20', 2, 9000], ['Extra guests, 1–10', 3, 5000], ['Extra guests, 21 and above', 2, 20000]].sort());
      // It was agreed for that group, so another count above the top asks again.
      expect((await guests(61)).body.error.details).toMatchObject({ needsPrice: true });
      expect((await guests(22)).body.error.details.notes).toEqual(['Extra guests, 21 and above at ₱20,000.00, set by hand for Wed, Dec 23, Thu, Dec 24, is worked out again.']);
      expect((await guests(22, { bracket: { kind: 'PRICE', unitPrice: 1, reason: 'x' } })).body.error).toMatchObject({ code: 'PRICE_NOT_NEEDED' });
    });

    it('a price typed for one step stays when the count reaches another, and the cashier is told', async () => {
      const first = db.rows('folioCharge').find((c) => c.description === 'Extra guests, 1–10')!.id;
      await call('post', `/folio-charges/${first}/override`, { newUnitPrice: 4000, reason: 'Deal' });
      expect((await guests(22)).body.error.details.notes).toEqual(['Extra guests, 1–10 at ₱4,000.00, set by hand for Wed, Dec 23, Thu, Dec 24, stays.']);
      await guests(22, { confirm: true });
      expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 1–10', 3, 4000], ['Extra guests, 11–20', 2, 9000]]);
    });

    // Charged before decision 86: one step, on the night itself.
    describe('a night charged under the old single-step rule', () => {
      const makeOld = (night: object = {}) => {
        const charge = db.rows('folioCharge').find((c) => c.description === 'Extra guests, 1–10')!;
        Object.assign(charge, { description: 'Extra guests, 11–20', unitPrice: 9000, amount: 27000 });
        for (const n of db.rows('bookingNight')) Object.assign(n, { extraGuests: 14, bandFrom: 11, bandTo: 20, bandPrice: 9000, planBandPrice: 9000, bandChargeId: charge.id, ...night });
        db.rows('bookingNightBand').length = 0;
        db.rows('booking')[0]!.exclusiveGuests = 22;
      };

      it('is left as it was until reverted and charged again', async () => {
        makeOld();
        const { exclusive } = (await call('get', `/bookings/${id()}/room-nights`)).body;
        expect(exclusive).toMatchObject({ chargedAmount: 267000 });
        expect(exclusive.nights[0].bands).toMatchObject([{ fromGuests: 11, price: 9000 }]);
        // Changing something else about a night saves it the new way without
        // re-pricing its extra guests.
        await call('post', `/folio-charges/${db.rows('folioCharge').find((c) => c.description.startsWith('Exclusive'))!.id}/override`, { newUnitPrice: 70000, reason: 'x' });
        expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 70000], ['Extra guests, 11–20', 3, 9000]]);
        await call('delete', `/bookings/${id()}/exclusive/charges`);
        expect(lines()).toEqual([]);
        await call('post', `/bookings/${id()}/exclusive/charges`);
        expect(lines()).toEqual(expect.arrayContaining([['Extra guests, 1–10', 3, 5000], ['Extra guests, 11–20', 3, 9000]]));
        expect(db.rows('bookingNight').every((n) => n.bandPrice === null && n.bandChargeId === null)).toBe(true);
      });

      it('keeps a price typed for the whole group', async () => {
        makeOld({ isBandManual: true, bandPrice: 14000, bandReason: 'Agreed total' });
        await call('delete', `/bookings/${id()}/exclusive/charges`);
        await call('post', `/bookings/${id()}/exclusive/charges`);
        expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 11–20', 3, 14000]]);
        const line = db.rows('folioCharge').find((c) => !c.deletedAt && c.description.startsWith('Extra'))!.id;
        expect((await call('post', `/folio-charges/${line}/use-plan-price`)).status).toBe(200);
        expect(lines()).toEqual(expect.arrayContaining([['Extra guests, 1–10', 3, 5000], ['Extra guests, 11–20', 3, 9000]]));
      });
    });

    it('a receipted night stays as it is, and the cashier is told', async () => {
      receiptEverything();
      const res = await guests(40);
      expect(res.status).toBe(200);
      expect(res.body.notices[0].message).toBe('Wed, Dec 23, Thu, Dec 24 are on an issued receipt and stay as they are. Void that receipt to change them.');
      expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 1–10', 3, 5000]]);
    });

    it('the last rooms out end the stay', async () => {
      const res = await checkOut(['R01', 'R02', 'R03']);
      expect(res.body.finalizedBookingIds).toHaveLength(1);
      expect(lines()).toHaveLength(2);
    });

    it('a night added above the top step is charged, and the cashier is told who is not', async () => {
      await guests(40, { confirm: true, bracket: { kind: 'PRICE', unitPrice: 20000, reason: 'Agreed' } });
      const res = await call('patch', `/bookings/${id()}/exclusive/checkout-date`, { checkOutDate: '2026-12-26', confirm: true });
      expect(res.body.roomChargeNotices.map((n: { message: string }) => n.message).join(' ')).toContain('Only the first 20 of 32 extra guests charged for Fri, Dec 25. Weekends has no price above that.');
      expect(db.rows('bookingNight').at(-1)).toMatchObject({ extraGuests: 32, unitPrice: 100000 });
      expect(db.rows('bookingNightBand').slice(-2).map((b) => b.price)).toEqual([5000, 9000]);
    });
  });
});

describe('switching between room rates and the exclusive rate', () => {
  const id = () => db.rows('booking')[0]!.id as string;
  const switchTo = (ratePlanId: string, body: object = {}) => call('patch', `/bookings/${id()}/rate-plan`, { ratePlanId, ...body });
  const perRoom = () => book({ ratePlanId: 'std', exclusiveGuests: undefined, units: [{ unitId: 'R01', pax: 6 }, { unitId: 'R02', pax: 5 }] });

  it('is refused while rooms are charged, then one button takes them all off', async () => {
    await perRoom();
    expect((await switchTo('xwd', { exclusiveGuests: 11 })).body.error).toMatchObject({ code: 'ROOM_CHARGES_POSTED', message: 'Remove the room charges first, then switch to an exclusive rate.' });
    expect((await call('delete', `/bookings/${id()}/room-charges`)).body).toMatchObject({ unitCodes: ['R01', 'R02'], amount: 11700 });
    expect(lines()).toEqual([]);

    // The rooms' counts are offered as the one count, then cleared.
    expect((await switchTo('xwd')).body.error).toMatchObject({ code: 'EXCLUSIVE_CONFIRM', details: { guests: 11 } });
    const res = await switchTo('xwd', { exclusiveGuests: 11 });
    expect(res.body).toMatchObject({ newTotal: 255000, changes: [{ unitCode: 'Exclusive use', newlyCharged: true }] });
    expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 1–10', 3, 5000]]);
    expect(db.rows('bookingUnit').every((u) => u.pax === null)).toBe(true);
    expect((await call('patch', `/bookings/${id()}/units/${db.rows('bookingUnit')[0]!.id}/pax`, { pax: 3 })).body.error.code).toBe('EXCLUSIVE_BOOKING');
  });

  it('takes nothing off if one room is receipted', async () => {
    await perRoom();
    db.insert('receipt', { id: 'r1', bookingId: id(), status: 'ISSUED' });
    db.insert('receiptLine', { id: 'l1', receiptId: 'r1', sourceChargeId: db.rows('folioCharge')[0]!.id });
    const res = await call('delete', `/bookings/${id()}/room-charges`);
    expect(res.body.error.message).toBe('R01 is on an issued receipt. Void that receipt first. Nothing was removed.');
    expect(lines()).toHaveLength(4);
  });

  it('goes back to room rates once the exclusive charges are off, clearing the one count', async () => {
    await book(rooms('R01'));
    expect((await switchTo('std')).body.error.code).toBe('EXCLUSIVE_CHARGES_POSTED');
    await call('delete', `/bookings/${id()}/exclusive/charges`);
    expect((await switchTo('std')).status).toBe(200);
    expect(lines()).toEqual([['Family (R01)', 3, 1500]]);
    expect(db.rows('booking')[0]).toMatchObject({ exclusiveGuests: null });
    expect(db.rows('bookingNight')).toHaveLength(0);
  });

  it('re-prices from one exclusive plan to another, keeping a typed price', async () => {
    exclusivePlan(db.insert, 'xmas', 'Christmas', null, 150000, []);
    await book(rooms('R01', 'R02'));
    await call('patch', `/bookings/${id()}/exclusive/nights/2026-12-22`, { kind: 'PRICE', unitPrice: 70000, reason: 'Agreed' });
    const res = await switchTo('xmas', { allNights: true });
    expect(lines()).toEqual(expect.arrayContaining([['Exclusive use — Christmas', 2, 150000], ['Exclusive use — Christmas', 1, 70000]]));
    expect(lines()).toHaveLength(2);
    expect(res.body.notices.map((n: { message: string }) => n.message).join(' ')).toContain('Prices set by hand kept for Tue, Dec 22');
  });
});
