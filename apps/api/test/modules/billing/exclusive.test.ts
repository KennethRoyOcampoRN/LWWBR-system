import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { exclusivePlan, manila, seedResort } from '../../helpers/exclusiveScenario.js';
import { createFakeBillingDb } from '../../helpers/fakeBillingDb.js';

const db = createFakeBillingDb();
vi.mock('../../../src/lib/prisma.js', () => ({ prisma: db.client }));
vi.mock('../../../src/adapters/realtime/index.js', () => ({ getRealtimeAdapter: () => ({ emit: vi.fn() }) }));
vi.mock('../../../src/modules/units/service.js', async (original) => ({
  ...(await original<object>()),
  applyAutomaticUnitStatusChange: vi.fn((id: string, status: string) => {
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
const lines = () => db.rows('folioCharge').filter((c) => !c.deletedAt).map((c) => [c.description, c.qty, c.unitPrice]);
const other = (row: { from: string; to: string | null; id?: string; unit?: string; status?: string }) => {
  const id = row.id ?? 'o1';
  db.insert('booking', { id, referenceNo: `REF-${id}`, guestName: `Guest ${id}`, status: row.status ?? 'CHECKED_IN', arrivalDate: manila(row.from), departureDate: row.to && manila(row.to), ratePlanId: 'std', totalAmount: null, exclusiveGuests: null });
  db.insert('bookingUnit', { id: `bu_${id}`, bookingId: id, unitId: row.unit ?? 'R09', occupiedFrom: manila(row.from), occupiedTo: row.to && manila(row.to), releasedAt: null, pax: null });
};

describe('booking the whole resort', () => {
  it('charges one nightly line and one extra-guest line, and never a room', async () => {
    const res = await book(rooms('R01', 'R02', 'C01')); // 22 guests, 8 beds: 14 extra
    expect(res.status).toBe(201);
    expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 11–20', 3, 9000]]);
    expect(db.rows('roomNight')).toHaveLength(0);
    expect(db.rows('booking')[0]).toMatchObject({ exclusiveGuests: 22 });
    expect(db.rows('booking')[0]!.pax ?? null).toBeNull();
    expect(db.rows('bookingUnit').every((u) => u.pax === null)).toBe(true);
  });

  it('prints one line per rate, and one per step across both rates', async () => {
    await book({ ...rooms('R01', 'R02'), checkOutDate: '2026-12-27' });
    expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Exclusive use — Weekends', 2, 100000], ['Extra guests, 11–20', 5, 9000]]);
  });

  it('can be made with no rooms: the nightly price is charged and extra guests are left until rooms are known', async () => {
    const res = await book();
    expect(res.status).toBe(201);
    expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000]]);
    expect(res.body.roomChargeNotices[0].message).toBe('Extra guests are not charged yet. They are worked out once rooms are assigned.');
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
    expect(res.body.error.message).toContain('36 extra guests on Tue, Dec 22 is above the highest step of "Weekdays" (11–20)');
    // Confirming alone is not an answer to "how much".
    expect((await book({ ...rooms('R01'), exclusiveGuests: 40, confirm: true })).status).toBe(409);
    expect(db.rows('booking')).toHaveLength(0);

    await book({ ...rooms('R01'), exclusiveGuests: 40, bracket: { kind: 'PRICE', unitPrice: 15000, reason: 'Agreed by phone' } });
    expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 21 and above', 3, 15000]]);
    expect(db.rows('folioChargeOverride')).toMatchObject([{ newUnitPrice: 15000, reason: 'Agreed by phone' }]);
  });

  it('with no steps, extra guests are not charged and the cashier is told', async () => {
    exclusivePlan(db.insert, 'xno', 'No steps', null, 70000, []);
    db.rows('ratePlan').filter((p) => p.id === 'xwd' || p.id === 'xwe').forEach((p) => (p.isActive = false));
    const res = await book({ ...rooms('R01'), ratePlanId: 'xno' });
    expect(lines()).toEqual([['Exclusive use — No steps', 3, 70000]]);
    expect(res.body.roomChargeNotices[0].message).toContain('18 extra guests not charged');
  });
});

describe('rooms held by someone else', () => {
  it.each([
    ['a guest staying into it', { from: '2026-12-20', to: '2026-12-23' }, 'R09 (Guest o1, Sun, Dec 20 to Wed, Dec 23)'],
    ['a booking starting inside it', { from: '2026-12-24', to: '2026-12-28', status: 'CONFIRMED' }, 'R09 (Guest o1, Thu, Dec 24 to Mon, Dec 28)'],
    ['a walk-up guest with no checkout date', { from: '2026-12-01', to: null }, 'R09 (Guest o1, Tue, Dec 1 to no checkout date yet)'],
    ['a day tour on one of its days', { from: '2026-12-23', to: '2026-12-23', status: 'CONFIRMED' }, 'R09 (Guest o1, Wed, Dec 23 to the same day)'],
    ['a guest still in the room past their date', { from: '2026-12-18', to: '2026-12-20' }, 'R09 (Guest o1, Fri, Dec 18 to Sun, Dec 20)'],
  ])('%s stops the booking until confirmed, naming the room and dates', async (_name, stay, named) => {
    other(stay);
    const res = await book();
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain(named);
    expect(res.body.error.details.conflicts).toHaveLength(1);
    expect(db.rows('booking')).toHaveLength(1);
    expect((await book({ confirm: true })).status).toBe(201);
  });

  it.each([
    ['leaves the day it starts', { from: '2026-12-20', to: '2026-12-22' }, '2026-12-23'],
    ['arrives the day it ends', { from: '2026-12-25', to: '2026-12-27', status: 'CONFIRMED' }, undefined],
    ['was cancelled', { from: '2026-12-22', to: '2026-12-25', status: 'CANCELLED' }, undefined],
  ])('a guest who %s is no conflict', async (_name, stay, checkInDate) => {
    other(stay);
    expect((await book(checkInDate ? { checkInDate } : {})).status).toBe(201);
  });

  it('refuses a second exclusive booking on a shared night outright, even one with no rooms', async () => {
    await book();
    const res = await book({ externalBookingId: 'X-2', checkInDate: '2026-12-24', checkOutDate: '2026-12-26', confirm: true });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'EXCLUSIVE_ALREADY_BOOKED', message: expect.stringContaining('Family (X-1) already has the whole resort, Tue, Dec 22 to Fri, Dec 25') });
    expect((await book({ externalBookingId: 'X-3', checkInDate: '2026-12-25', checkOutDate: '2026-12-26' })).status).toBe(201);
  });

  it('refuses another booking under an exclusive number, and the reverse', async () => {
    await book();
    const late = await call('post', '/bookings/checkin', { guestName: 'Late', externalBookingId: 'X-1', checkInDate: '2026-12-22', ...rooms('R01') });
    expect(late.body.error).toMatchObject({ code: 'EXCLUSIVE_BOOKING_EXISTS' });
    other({ from: '2027-01-01', to: '2027-01-02', status: 'CONFIRMED' });
    expect((await book({ externalBookingId: 'REF-o1', checkInDate: '2027-02-01', checkOutDate: '2027-02-02' })).body.error.code).toBe('BOOKING_NUMBER_IN_USE');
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
  beforeEach(async () => void (await book(rooms('R01', 'R02'))));

  it('one night can take another plan, a typed price, and go back', async () => {
    await night('2026-12-23', { kind: 'PLAN', ratePlanId: 'xwe' });
    expect(lines()).toEqual([['Exclusive use — Weekdays', 2, 80000], ['Extra guests, 11–20', 3, 9000], ['Exclusive use — Weekends', 1, 100000]]);
    await night('2026-12-23', { kind: 'PRICE', unitPrice: 60000, reason: 'Pool closed' });
    expect(lines()).toContainEqual(['Exclusive use — Weekends', 1, 60000]);
    expect(db.rows('folioChargeOverride').at(-1)).toMatchObject({ previousUnitPrice: 100000, newUnitPrice: 60000, reason: 'Pool closed' });
    await night('2026-12-23', { kind: 'AUTO' });
    expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 11–20', 3, 9000]]);
  });

  it('either line can be priced by hand and returned to the plan, leaving the other alone', async () => {
    for (const [line, back] of [['Exclusive', 80000], ['Extra', 9000]] as const) {
      const before = lines().filter(([d]) => !String(d).startsWith(line));
      await call('post', `/folio-charges/${chargeId(line)}/override`, { newUnitPrice: 1234, reason: 'Deal' });
      expect(lines()).toContainEqual([expect.stringContaining(line), 3, 1234]);
      const res = await call('post', `/folio-charges/${chargeId(line)}/use-plan-price`);
      expect(res.status).toBe(200);
      expect(lines()).toContainEqual([expect.stringContaining(line), 3, back]);
      expect(lines()).toEqual(expect.arrayContaining(before));
    }
    expect(db.rows('bookingNight').some((n) => n.isManual || n.isBandManual)).toBe(false);
  });

  it('deleting the nightly line takes its extra guests; charging again restores both', async () => {
    expect((await call('delete', `/folio-charges/${chargeId('Exclusive')}`)).status).toBe(204);
    expect(lines()).toEqual([]);
    expect((await call('post', `/bookings/${id()}/exclusive/charges`)).status).toBe(201);
    expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 11–20', 3, 9000]]);
    expect((await call('post', `/bookings/${id()}/exclusive/charges`)).body.error.code).toBe('ALREADY_CHARGED');
  });

  it('a deleted extra-guest line stays deleted when another night changes', async () => {
    await call('delete', `/folio-charges/${chargeId('Extra')}`);
    await night('2026-12-23', { kind: 'PRICE', unitPrice: 60000, reason: 'x' });
    expect(lines().some(([d]) => String(d).startsWith('Extra'))).toBe(false);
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
    expect(res.body.error).toMatchObject({ code: 'STAY_CHANGE', details: { oldNights: 3, newNights: 4, oldAmount: 267000, newAmount: 376000 } });
    expect(lines()).toHaveLength(2);
    expect((await checkout('2026-12-26', true)).body.outcome.billing).toMatchObject({ newAmount: 376000 });
    expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 11–20', 4, 9000], ['Exclusive use — Weekends', 1, 100000]]);
    expect(db.rows('bookingUnit').map((u) => u.occupiedTo)).toEqual([manila('2026-12-26'), manila('2026-12-26')]);
    await checkout('2026-12-23', true);
    expect(lines()).toEqual([['Exclusive use — Weekdays', 1, 80000], ['Extra guests, 11–20', 1, 9000]]);
    expect(db.rows('bookingNight')).toHaveLength(1);
  });

  it('extending into nights someone else holds names them first', async () => {
    other({ from: '2026-12-25', to: '2026-12-28', status: 'CONFIRMED' });
    expect((await checkout('2026-12-26')).body.error.message).toContain('R09 (Guest o1, Fri, Dec 25 to Mon, Dec 28)');
  });

  it('a receipted night can not be changed, dropped or deleted', async () => {
    receipt('Exclusive', 'Extra');
    for (const res of [
      await night('2026-12-23', { kind: 'AUTO' }), await checkout('2026-12-23', true), await call('delete', `/bookings/${id()}/exclusive/charges`),
      await call('delete', `/folio-charges/${chargeId('Extra')}`), await call('post', `/folio-charges/${chargeId('Exclusive')}/override`, { newUnitPrice: 1, reason: 'x' }),
    ]) expect(res.body.error).toMatchObject({ code: 'ALREADY_RECEIPTED' });
    expect((await checkout('2026-12-26', true)).status).toBe(200);
    expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 11–20', 3, 9000], ['Exclusive use — Weekends', 1, 100000], ['Extra guests, 11–20', 1, 9000]]);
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
    expect(exclusive).toMatchObject({ guests: 22, capacity: 8, chargedNights: 0, totalNights: 3, chargedAmount: 0 });
    expect(exclusive.nights[0]).toMatchObject({ status: 'uncharged', unitPrice: 80000, extraGuests: 14, bandPrice: 9000 });
  });
});

// Guests arrive on the 22nd; "now" moves on during the stay.
describe('rooms and guests changing during an exclusive stay', () => {
  const id = () => db.rows('booking').find((b) => b.referenceNo === 'X-1')!.id as string;
  const assign = (unitIds: string[], body: object = {}) => call('post', `/bookings/${id()}/exclusive/rooms`, { unitIds, ...body });
  const guests = (count: number, body: object = {}) => call('patch', `/bookings/${id()}/exclusive/guests`, { guests: count, ...body });
  const move = (fromUnitId: string, toUnitId: string, exclusive?: object) => call('post', `/bookings/${id()}/move-unit`, { fromUnitId, toUnitId, exclusive });
  const checkOut = (unitIds: string[], exclusive?: object) => call('post', '/bookings/checkout', { unitIds, exclusive, confirmOutstandingBalance: true });
  const arrive = () => call('post', `/bookings/${id()}/resolve`, { toStatus: 'CHECKED_IN' });
  const receiptEverything = () => {
    db.insert('receipt', { id: 'r1', bookingId: id(), status: 'ISSUED' });
    db.rows('folioCharge').forEach((c, i) => db.insert('receiptLine', { id: `l${i}`, receiptId: 'r1', sourceChargeId: c.id }));
  };
  const on = (date: string) => vi.setSystemTime(new Date(`${date}T04:00:00Z`));

  describe('assigning rooms on arrival', () => {
    beforeEach(async () => void (await book()));

    it('works out the extra guests, shows the numbers, then charges them for the whole stay', async () => {
      const asked = await assign(['R01', 'R02'], { guests: 22 });
      expect(asked.status).toBe(409);
      expect(asked.body.error).toMatchObject({
        code: 'EXCLUSIVE_CHANGE',
        details: { oldCapacity: null, newCapacity: 8, before: [], after: [{ description: 'Extra guests, 11–20', qty: 3, amount: 27000 }], oldAmount: 240000, newAmount: 267000, canKeep: false },
      });
      expect(db.rows('bookingUnit')).toHaveLength(0);
      expect((await assign(['R01', 'R02'], { guests: 22, confirm: true })).status).toBe(200);
      expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 11–20', 3, 9000]]);
      expect(db.rows('unit').filter((u) => u.status === 'OCCUPIED').map((u) => u.id)).toEqual(['R01', 'R02']);
    });

    it('checks the resort again: someone given a room since is named before anything is written', async () => {
      other({ from: '2026-12-23', to: '2026-12-24', status: 'CONFIRMED' });
      const res = await assign(['R03', 'R01', 'R02'], { guests: 10 }); // within capacity: only the conflict is left to ask
      expect(res.status).toBe(409);
      expect(res.body.error.message).toContain('R09 (Guest o1, Wed, Dec 23 to Thu, Dec 24)');
      expect(res.body.error.details.conflicts).toHaveLength(1);
      expect(db.rows('bookingUnit')).toHaveLength(1);
      expect((await assign(['R03', 'R01', 'R02'], { guests: 10, confirm: true })).status).toBe(200);
      expect(db.rows('booking')[0]).toMatchObject({ exclusiveGuests: 10 });
    });

    it('asks how many guests there are if it was not told, even when confirmed', async () => {
      expect((await assign(['R03'], { confirm: true })).body.error).toMatchObject({ code: 'EXCLUSIVE_CHANGE', details: { guests: 22 } });
    });

    it('still bills extra guests when the nightly price is already on a receipt, without touching it', async () => {
      receiptEverything();
      await assign(['R01', 'R02'], { guests: 22, confirm: true });
      expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 11–20', 3, 9000]]);
      expect(db.rows('folioCharge')).toHaveLength(2);
      const preview = await call('post', `/bookings/${id()}/receipts/preview`, { deductions: [] });
      expect(preview.body.lines).toMatchObject([{ description: 'Extra guests, 11–20', amount: 27000 }]);
    });

    it('a cottage alone gives no capacity, so nobody is extra yet', async () => {
      const res = await assign(['C01'], { guests: 22 });
      expect(res.status).toBe(200);
      expect(lines()).toHaveLength(1);
    });

    it('can not be checked in with no room, or given one the ordinary way', async () => {
      expect((await arrive()).body.error.code).toBe('ROOMS_REQUIRED');
      expect((await call('post', `/bookings/${id()}/add-unit`, { unitId: 'R01' })).body.error.code).toBe('EXCLUSIVE_BOOKING');
    });
  });

  describe('once the guests are in', () => {
    beforeEach(async () => {
      await book(rooms('R01', 'R02', 'R03')); // 18 beds, 22 guests: 4 extra
      await arrive();
      on('2026-12-23');
    });

    it('a family leaving early takes its guests with it: the count is asked, and past nights stay', async () => {
      const asked = await checkOut(['R03'], { confirm: true });
      expect(asked.body.error).toMatchObject({ code: 'EXCLUSIVE_CHANGE', details: { guests: 22, oldCapacity: 18, newCapacity: 8, from: '2026-12-23' } });
      expect(db.rows('bookingUnit').every((u) => u.releasedAt === null)).toBe(true);

      expect((await checkOut(['R03'], { guests: 12 })).status).toBe(200); // still 4 extra: nothing to confirm
      expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 1–10', 3, 5000]]);
      expect(db.rows('booking')[0]).toMatchObject({ exclusiveGuests: 12, status: 'CHECKED_IN' });
    });

    it('if the guests stay, the step moves from tonight only, as its own line beside one unbroken nightly line', async () => {
      const asked = await checkOut(['R03'], { guests: 22 });
      expect(asked.body.error.details).toMatchObject({ before: [{ description: 'Extra guests, 1–10', qty: 2 }], after: [{ description: 'Extra guests, 11–20', qty: 2 }], canKeep: true });
      await checkOut(['R03'], { guests: 22, confirm: true });
      expect(lines().sort()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 11–20', 2, 9000], ['Extra guests, 1–10', 1, 5000]].sort());
    });

    it('the cashier can keep the step they have, or type a price', async () => {
      await checkOut(['R03'], { guests: 22, bracket: { kind: 'KEEP' } });
      expect(lines().filter(([d]) => String(d).startsWith('Extra')).map(([d, , p]) => [d, p])).toEqual([['Extra guests, 1–10', 5000], ['Extra guests, 1–10', 5000]]);
      const res = await guests(60, { confirm: true });
      expect(res.body.error).toMatchObject({ details: { needsPrice: true } });
      expect(res.body.error.message).toContain('Assign more rooms, or set a price for them');
      await guests(60, { confirm: true, bracket: { kind: 'PRICE', unitPrice: 20000, reason: 'Agreed' } });
      expect(lines()).toContainEqual(['Extra guests, 21 and above', 2, 20000]);
      // Working it out again says a typed price is about to go.
      expect((await guests(22)).body.error.details.notes[0]).toContain('extra-guest price of ₱20,000.00 set by hand');
    });

    it('moving to a room that sleeps as many just happens; one that sleeps fewer asks', async () => {
      const before = lines();
      expect((await move('R01', 'R09')).status).toBe(200);
      expect(lines()).toEqual(before);
      db.rows('unit').find((u) => u.id === 'R01')!.status = 'READY';
      expect((await move('R03', 'R01')).body.error).toMatchObject({ code: 'EXCLUSIVE_CHANGE', details: { oldCapacity: 18, newCapacity: 12 } });
      await move('R03', 'R01', { guests: 22 });
      expect(lines()).toEqual(before); // 10 extra: the same step
    });

    it('a receipted night stays as it is, and the cashier is told', async () => {
      receiptEverything();
      const res = await checkOut(['R03'], { guests: 40 });
      expect(res.status).toBe(200);
      expect(res.body.roomChargeNotices[0].message).toBe('Wed, Dec 23, Thu, Dec 24 are on an issued receipt and stay as they are. Void that receipt to change them.');
      expect(lines()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 1–10', 3, 5000]]);
    });

    it('the last rooms out end the stay and ask nothing about guests', async () => {
      const res = await checkOut(['R01', 'R02', 'R03']);
      expect(res.status).toBe(200);
      expect(res.body.finalizedBookingIds).toHaveLength(1);
      expect(lines()).toHaveLength(2);
    });

    it('a room added later in the stay counts from tonight', async () => {
      await assign(['R09'], { guests: 40, confirm: true }); // 22 beds, 18 extra
      expect(lines().sort()).toEqual([['Exclusive use — Weekdays', 3, 80000], ['Extra guests, 11–20', 2, 9000], ['Extra guests, 1–10', 1, 5000]].sort());
      expect(db.rows('bookingUnit').at(-1)).toMatchObject({ occupiedFrom: manila('2026-12-23') });
    });
  });
});

describe('switching between room rates and the exclusive rate', () => {
  const id = () => db.rows('booking')[0]!.id as string;
  const switchTo = (ratePlanId: string, body: object = {}) => call('patch', `/bookings/${id()}/rate-plan`, { ratePlanId, ...body });
  const perRoom = () => book({ ratePlanId: 'std', exclusiveGuests: undefined, units: [{ unitId: 'R01', pax: 6 }, { unitId: 'R02', pax: 5 }] });

  it('is refused while rooms are charged, then one button takes them all off', async () => {
    await perRoom();
    expect((await switchTo('xwd', { exclusiveGuests: 11 })).body.error).toMatchObject({ code: 'ROOM_CHARGES_POSTED', message: 'Take the room charges off first, then switch to an exclusive rate.' });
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
    expect(res.body.error.message).toBe('R01 is on an issued receipt. Void that receipt first. Nothing was taken off.');
    expect(lines()).toHaveLength(4);
  });

  it('names other guests in the resort before switching', async () => {
    await perRoom();
    await call('delete', `/bookings/${id()}/room-charges`);
    other({ from: '2026-12-23', to: '2026-12-24' });
    expect((await switchTo('xwd', { exclusiveGuests: 11 })).body.error.message).toContain('R09 (Guest o1');
    expect((await switchTo('xwd', { exclusiveGuests: 11, confirm: true })).status).toBe(200);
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

// Decision 81. X-1 has the whole resort for the nights of Dec 22, 23 and 24.
describe('an ordinary guest on nights already sold exclusively', () => {
  const pre = (body: object) => call('post', '/bookings/pre-arrival', { guestName: 'Ana', externalBookingId: 'A-1', units: [{ unitId: 'R01' }], ratePlanId: 'std', ...body });
  const walkIn = (body: object = {}) => call('post', '/bookings/checkin', { guestName: 'Ana', externalBookingId: 'A-1', checkInDate: '2026-12-22', units: [{ unitId: 'R01' }], ...body });
  const SOLD = 'Family (X-1) has the whole resort, Tue, Dec 22 to Fri, Dec 25. Confirm to give this guest a room anyway.';
  const ana = () => db.rows('booking').find((b) => b.referenceNo === 'A-1')!;
  const bed = () => db.rows('bookingUnit').find((u) => u.bookingId === ana().id)!;

  it('asks before a pre-arrival booking, on any shared night', async () => {
    await book();
    const dates = { checkInDate: '2026-12-24', checkOutDate: '2026-12-26' };
    const asked = await pre(dates);
    expect(asked.status).toBe(409);
    expect(asked.body.error).toMatchObject({ code: 'RESORT_SOLD', message: SOLD });
    expect(db.rows('booking')).toHaveLength(1);
    expect((await pre({ ...dates, confirm: true })).status).toBe(201);
  });

  it.each([
    ['arriving the day they leave', { checkInDate: '2026-12-25', checkOutDate: '2026-12-26' }, 201],
    ['a day tour the day they leave', { checkInDate: '2026-12-25', checkOutDate: '2026-12-25', chargeType: 'DAY_TOUR' }, 201],
    ['a day tour during their stay', { checkInDate: '2026-12-23', checkOutDate: '2026-12-23', chargeType: 'DAY_TOUR' }, 409],
  ])('%s', async (_name, dates, status) => {
    await book();
    expect((await pre(dates)).status).toBe(status);
  });

  it('says nothing once the exclusive booking is cancelled', async () => {
    await book();
    db.rows('booking')[0]!.status = 'CANCELLED';
    expect((await pre({ checkInDate: '2026-12-23', checkOutDate: '2026-12-24' })).status).toBe(201);
  });

  it('asks before a walk-up tonight, day tours included', async () => {
    await book();
    expect((await walkIn()).body.error).toMatchObject({ code: 'RESORT_SOLD', message: SOLD });
    expect((await walkIn({ chargeType: 'DAY_TOUR' })).body.error.code).toBe('RESORT_SOLD');
    expect(db.rows('booking')).toHaveLength(1);
    expect((await walkIn({ confirmResortSold: true })).status).toBe(201);
  });

  it('tells a walk-up when the resort is sold soon, without stopping the check-in', async () => {
    await book({ checkInDate: '2026-12-28', checkOutDate: '2026-12-30' });
    const res = await walkIn();
    expect(res.status).toBe(201);
    expect(res.body.roomChargeNotices).toEqual([{ unitCode: 'Whole resort', message: 'booked by Family (X-1) from Mon, Dec 28. This guest should check out by then.' }]);
  });

  it('asks when a walk-up is given a checkout date that reaches sold nights', async () => {
    await book({ checkInDate: '2026-12-24', checkOutDate: '2026-12-26' });
    await walkIn({ ratePlanId: 'std', units: [{ unitId: 'R01', pax: 2 }] });
    const charge = (body: object) => call('post', `/bookings/${ana().id}/folio-charges`, { source: 'ROOM', sourceId: bed().id, ratePlanId: 'std', ...body });
    expect((await charge({ checkOutDate: '2026-12-25' })).body.error.code).toBe('RESORT_SOLD');
    expect(bed().occupiedTo ?? null).toBeNull();
    // The same through Change checkout date, with nothing charged yet.
    const date = (body: object) => call('patch', `/bookings/${ana().id}/units/${bed().id}/checkout-date`, body);
    expect((await date({ checkOutDate: '2026-12-25' })).body.error.code).toBe('RESORT_SOLD');
    expect((await charge({ checkOutDate: '2026-12-24' })).status).toBe(201);

    // Now charged: one question, with the amounts and who has the resort.
    const asked = await date({ checkOutDate: '2026-12-25' });
    expect(asked.body.error).toMatchObject({ code: 'STAY_CHANGE', details: { notes: ['Family (X-1) has the whole resort, Thu, Dec 24 to Sat, Dec 26.'] } });
    expect((await date({ checkOutDate: '2026-12-25', confirm: true })).status).toBe(200);
    // Shortening again takes no new night.
    expect((await date({ checkOutDate: '2026-12-24' })).body.error.details.notes).toEqual([]);
  });

  it('asks before another room is added on sold nights', async () => {
    await book();
    await pre({ checkInDate: '2026-12-24', checkOutDate: '2026-12-26', confirm: true });
    const add = (body: object = {}) => call('post', `/bookings/${ana().id}/add-unit`, { unitId: 'R02', ...body });
    expect((await add()).body.error.code).toBe('RESORT_SOLD');
    expect(db.rows('bookingUnit')).toHaveLength(1);
    expect((await add({ confirmResortSold: true })).status).toBeLessThan(300);
  });
});
