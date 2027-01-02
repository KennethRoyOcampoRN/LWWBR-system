import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Call } from '../../helpers/voidedReceiptScenario.js';

// Stays from booking to check-out, on a real Postgres (decision 104). Each
// step had its own test, and nobody had walked an exclusive one to the door.
// Skipped unless TEST_DATABASE_URL names a throwaway database.
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('Checking out, on Postgres', () => {
  let prisma: Awaited<typeof import('../../../src/lib/prisma.js')>['prisma'];
  let call: Call;
  let typeId: string;
  let exclusivePlanId: string;
  let roomPlanId: string;
  let today: string;
  let until: string;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    process.env.DIRECT_URL = url;
    ({ prisma } = await import('../../../src/lib/prisma.js'));
    const { addDays, manilaDateKey } = await import('../../../src/lib/manilaDate.js');
    today = manilaDateKey(new Date());
    until = addDays(today, 2);
    const { createApp } = await import('../../../src/app.js');
    const { signAccessToken } = await import('../../../src/modules/auth/tokens.js');
    const app = createApp();
    await prisma.role.createMany({ data: [{ key: 'SYSTEM_ADMIN', label: 'Admin' }], skipDuplicates: true });
    const role = await prisma.role.findUniqueOrThrow({ where: { key: 'SYSTEM_ADMIN' } });
    const { id } = await prisma.user.create({
      data: { employeeCode: randomUUID().slice(0, 8), fullName: 'Test Admin', passwordHash: 'x', mustChangePassword: false, department: 'MANAGEMENT', roles: { create: { roleId: role.id } } },
    });
    call = (method, path, body) => request(app)[method](`/api/v1${path}`).set('Cookie', `lwwbr_access=${signAccessToken(id)}`).send(body);
    typeId = (await prisma.unitType.create({ data: { name: randomUUID(), defaultCapacity: 6 } })).id;
    exclusivePlanId = (await prisma.ratePlan.create({ data: { name: 'Whole resort', kind: 'EXCLUSIVE', exclusiveRate: 80000, includedGuests: 100, createdById: id } })).id;
    roomPlanId = (await prisma.ratePlan.create({ data: { name: 'Standard', createdById: id, rates: { create: [{ unitTypeId: typeId, rate: 1500 }] } } })).id;
  });
  afterAll(() => prisma?.$disconnect());

  const newRoom = async () => (await prisma.unit.create({ data: { code: randomUUID().slice(0, 6), name: 'Room', type: 'ROOM', status: 'READY', capacity: 6, unitTypeId: typeId } })).id;
  async function book(unitIds: string[], isExclusive: boolean): Promise<{ id: string; referenceNo: string }> {
    const { status, body } = await call('post', '/bookings/pre-arrival', {
      guestName: 'Sample', externalBookingId: randomUUID().slice(0, 8), checkInDate: today, checkOutDate: until, units: unitIds.map((unitId) => ({ unitId })),
      ...(isExclusive ? { ratePlanId: exclusivePlanId, exclusiveGuests: 20 } : { ratePlanId: roomPlanId }),
    });
    expect(status).toBe(201);
    return body.booking;
  }
  const assign = (id: string, unitIds: string[]) => call('post', `/bookings/${id}/exclusive/rooms`, { unitIds });
  const checkOut = (unitIds: string[], confirmOutstandingBalance = false) => call('post', '/bookings/checkout', { unitIds, confirmOutstandingBalance });
  const card = async (unitId: string) => (await call('get', '/units')).body.units.find((u: { id: string }) => u.id === unitId);
  const statusOf = async (id: string) => (await call('get', `/bookings/${id}`)).body.booking.status;
  async function forceReady(unitId: string) {
    const { version } = await prisma.unit.findUniqueOrThrow({ where: { id: unitId } });
    expect((await call('post', `/units/${unitId}/force-status`, { toStatus: 'OUT_OF_ORDER', version })).status).toBe(200);
    // As the old code left it: Ready, with the booking still holding it.
    await prisma.unit.update({ where: { id: unitId }, data: { status: 'READY' } });
  }

  it('an exclusive stay: booked, given rooms, charged, paid, receipted, checked out', async () => {
    const [a, b] = [await newRoom(), await newRoom()];
    const booking = await book([], true);
    expect(await statusOf(booking.id)).toBe('CONFIRMED');

    expect((await assign(booking.id, [a, b])).status).toBe(200);
    expect(await statusOf(booking.id)).toBe('CHECKED_IN');
    expect((await card(a)).currentBooking).toMatchObject({ bookingId: booking.id, status: 'CHECKED_IN' });
    expect((await call('post', `/bookings/${booking.id}/resolve`, { toStatus: 'NO_SHOW' })).status).toBe(422);

    expect((await call('post', `/bookings/${booking.id}/folio-charges`, { source: 'MISC', description: 'Towel', qty: 2, unitPrice: 100 })).status).toBe(201);
    expect((await checkOut([a, b])).body.error.code).toBe('OUTSTANDING_BALANCE');
    expect((await call('post', `/bookings/${booking.id}/payments`, { amount: 160200, method: 'CASH', kind: 'FULL' })).status).toBe(201);
    const issued = await call('post', `/bookings/${booking.id}/receipts`, { preparedByName: 'T', deductions: [] });
    expect(issued.body.receipt).toMatchObject({ grandTotal: 160200, totalAmountDue: 0 });

    // One room first: the stay goes on until the last one is out.
    expect((await checkOut([a])).body.finalizedBookingIds).toEqual([]);
    expect((await checkOut([b])).body.finalizedBookingIds).toEqual([booking.id]);
    expect(await statusOf(booking.id)).toBe('CHECKED_OUT');
    expect((await card(b)).status).toBe('VACANT_DIRTY');
  });

  it('a booking whose guest is not checked in says where to do it', async () => {
    const room = await newRoom();
    const booking = await book([room], false);
    const refused = await checkOut([room], true);
    expect(refused.body.error.message).toContain(`Booking ${booking.referenceNo}`);
    expect(refused.body.error.message).toContain('Open it in Billing and press "Check in guest"');
    await call('post', `/bookings/${booking.id}/resolve`, { toStatus: 'CHECKED_IN' });
    expect((await checkOut([room], true)).status).toBe(200);
  });

  // The client's own screen: "Checked in" on the card, and a refusal saying
  // it was not, from a booking nobody could see.
  describe('a room an older booking never let go of', () => {
    async function twoBookings() {
      const [shared, other] = [await newRoom(), await newRoom()];
      const old = await book([shared, other], false);
      await forceReady(shared);
      const now = await book([], true);
      await assign(now.id, [shared]);
      return { shared, other, old, now };
    }

    it('belongs to the newer booking everywhere, and checks out', async () => {
      const { shared, other, old, now } = await twoBookings();
      expect((await card(shared)).currentBooking).toMatchObject({ bookingId: now.id, status: 'CHECKED_IN' });
      const group = async (ref: string) => (await call('get', `/bookings/group?referenceNo=${ref}`)).body.units.map((u: { unitId: string }) => u.unitId);
      expect(await group(now.referenceNo)).toEqual([shared]);
      expect(await group(old.referenceNo)).toEqual([other]);
      expect((await checkOut([shared], true)).body.finalizedBookingIds).toEqual([now.id]);
      expect(await statusOf(old.id)).toBe('CONFIRMED');
    });

    it('does not keep the older booking from ending with its own last room', async () => {
      const { other, old, now } = await twoBookings();
      await call('post', `/bookings/${old.id}/resolve`, { toStatus: 'CHECKED_IN' });
      expect((await checkOut([other], true)).body.finalizedBookingIds).toEqual([old.id]);
      expect(await statusOf(now.id)).toBe('CHECKED_IN');
    });

    it('stays Occupied when the older booking is moved out of it', async () => {
      const { shared, old } = await twoBookings();
      const moved = await call('post', `/bookings/${old.id}/move-unit`, { fromUnitId: shared, toUnitId: await newRoom(), confirmSplit: true });
      expect(moved.status).toBe(200);
      expect((await card(shared)).status).toBe('OCCUPIED');
    });

    it('stays Occupied when the older booking is marked no-show', async () => {
      const { shared, other, old } = await twoBookings();
      expect((await call('post', `/bookings/${old.id}/resolve`, { toStatus: 'NO_SHOW' })).status).toBe(200);
      expect((await card(shared)).status).toBe('OCCUPIED');
      expect((await card(other)).status).toBe('READY');
    });
  });

  // Decision 107. Each write is made to fail in turn, in the database itself.
  describe('a check-out that fails partway', () => {
    async function stay(count: number) {
      const rooms: string[] = [];
      for (let i = 0; i < count; i++) rooms.push(await newRoom());
      const booking = await book([], true);
      await assign(booking.id, rooms);
      return { rooms, booking };
    }
    const picture = async (bookingId: string) => {
      const { status, endAt, units, checkOut: record } = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, include: { checkOut: true, units: { include: { unit: true }, orderBy: { id: 'asc' } } } });
      return { status, endAt, hasRecord: record !== null, rooms: units.map((u) => [u.unit.status, u.unit.version, u.releasedAt]) };
    };
    async function failing<T>(table: string, when: string, run: () => Promise<T>): Promise<T> {
      const name = `fail_${randomUUID().slice(0, 8)}`;
      await prisma.$executeRawUnsafe(`CREATE FUNCTION ${name}() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'made to fail'; END $$ LANGUAGE plpgsql`);
      await prisma.$executeRawUnsafe(`CREATE TRIGGER ${name} BEFORE INSERT OR UPDATE ON "${table}" FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION ${name}()`);
      try {
        return await run();
      } finally {
        await prisma.$executeRawUnsafe(`DROP TRIGGER ${name} ON "${table}"`);
        await prisma.$executeRawUnsafe(`DROP FUNCTION ${name}()`);
      }
    }

    it.each([
      ['the room status', 'Unit', (room: string) => `NEW.id = '${room}'`],
      ['the room status history', 'UnitStatusEvent', (room: string) => `NEW."unitId" = '${room}'`],
      ['letting go of the room', 'BookingUnit', (room: string) => `NEW."unitId" = '${room}'`],
      ['the check-out record', 'CheckOutRecord', (_: string, booking: string) => `NEW."bookingId" = '${booking}'`],
      ['the booking', 'Booking', (_: string, booking: string) => `NEW.id = '${booking}'`],
    ])('changes nothing when %s fails, and works when tried again', async (_name, table, when) => {
      const { rooms, booking } = await stay(4);
      const before = await picture(booking.id);
      const failed = await failing(table, when(rooms[2]!, booking.id), () => checkOut(rooms, true));
      expect(failed.status).toBe(500);
      expect(await picture(booking.id)).toEqual(before);
      expect((await checkOut(rooms, true)).body.finalizedBookingIds).toEqual([booking.id]);
      expect((await picture(booking.id)).rooms.every(([status, , released]) => status === 'VACANT_DIRTY' && released)).toBe(true);
    });

    it('pressed twice at once, checks out once', async () => {
      const { rooms, booking } = await stay(4);
      const answers = await Promise.all([checkOut(rooms, true), checkOut(rooms, true)]);
      expect(answers.map((a) => a.status).sort()).toEqual([200, 422]);
      expect(answers.find((a) => a.status === 422)!.body.error.message).toContain('already checked out');
      expect(await prisma.unitStatusEvent.count({ where: { unitId: { in: rooms }, toStatus: 'VACANT_DIRTY' } })).toBe(4);
      expect(await statusOf(booking.id)).toBe('CHECKED_OUT');
    });

    it('lets go of every room when the stay ends, even one no longer Occupied', async () => {
      const { rooms, booking } = await stay(2);
      await prisma.unit.update({ where: { id: rooms[0]! }, data: { status: 'VACANT_DIRTY' } });
      expect((await checkOut([rooms[1]!], true)).body.finalizedBookingIds).toEqual([booking.id]);
      expect((await picture(booking.id)).rooms.every(([, , released]) => released)).toBe(true);
    });

    // What the client hit. The rows are as the old code left them: an earlier
    // stay that ended but still held one of its rooms.
    async function clientsRoom() {
      const { rooms: [c03], booking: earlier } = await stay(1);
      await prisma.booking.update({ where: { id: earlier.id }, data: { status: 'CHECKED_OUT' } });
      await prisma.unit.update({ where: { id: c03! }, data: { status: 'READY' } });
      const others = [await newRoom(), await newRoom()];
      const guest = await book([], true);
      await assign(guest.id, [...others, c03!]);
      return { c03: c03!, others, guest, earlier };
    }
    const force = async (unitId: string, more: object = {}) =>
      call('post', `/units/${unitId}/force-status`, { toStatus: 'READY', version: (await prisma.unit.findUniqueOrThrow({ where: { id: unitId } })).version, ...more });
    const openHolds = (unitId: string) => prisma.bookingUnit.count({ where: { unitId, releasedAt: null } });

    it("an earlier stay's leftover hold does not stop the next guest checking out every room together", async () => {
      const { c03, others, guest } = await clientsRoom();
      expect((await checkOut([...others, c03], true)).body.finalizedBookingIds).toEqual([guest.id]);
    });

    it('the room left behind checks out normally', async () => {
      const { c03, others, guest } = await clientsRoom();
      await checkOut(others, true);
      expect((await card(c03)).currentBooking).toMatchObject({ bookingId: guest.id, status: 'CHECKED_IN' });
      expect((await checkOut([c03], true)).body.finalizedBookingIds).toEqual([guest.id]);
      expect((await card(c03)).status).toBe('VACANT_DIRTY');
    });

    it('forcing it Ready asks first, then clears both holds and ends the stay', async () => {
      const { c03, others, guest } = await clientsRoom();
      await checkOut(others, true);
      const asked = await force(c03);
      expect(asked.body.error).toMatchObject({ code: 'BOOKING_IN_ROOM' });
      expect(asked.body.error.message).toContain(`Booking ${guest.referenceNo}`);
      expect(asked.body.error.message).toContain('their last room, so they will be checked out. ₱160000.00 is still unpaid.');
      expect(await statusOf(guest.id)).toBe('CHECKED_IN');
      expect((await force(c03, { confirmRelease: true })).status).toBe(200);
      expect([await openHolds(c03), (await card(c03)).status, await statusOf(guest.id)]).toEqual([0, 'READY', 'CHECKED_OUT']);
      const next = await book([], true);
      await assign(next.id, [c03]);
      expect((await checkOut([c03], true)).body.finalizedBookingIds).toEqual([next.id]);
    });

    it('forcing Ready clears a room still Occupied under a booking already checked out, without asking', async () => {
      const { rooms: [room], booking } = await stay(1);
      await prisma.booking.update({ where: { id: booking.id }, data: { status: 'CHECKED_OUT' } });
      expect((await force(room!)).status).toBe(200);
      expect([await openHolds(room!), (await card(room!)).status]).toEqual([0, 'READY']);
    });

    it('forcing one of several rooms Ready leaves the stay open, and it ends with the others', async () => {
      const { rooms, booking } = await stay(2);
      expect((await force(rooms[0]!)).body.error.message).not.toContain('last room');
      expect((await force(rooms[0]!, { confirmRelease: true })).status).toBe(200);
      expect(await statusOf(booking.id)).toBe('CHECKED_IN');
      expect((await checkOut([rooms[1]!], true)).body.finalizedBookingIds).toEqual([booking.id]);
    });

    it('forcing Ready changes nothing when ending the stay fails', async () => {
      const { rooms: [room], booking } = await stay(1);
      const before = await picture(booking.id);
      expect((await failing('Booking', `NEW.id = '${booking.id}'`, () => force(room!, { confirmRelease: true }))).status).toBe(500);
      expect(await picture(booking.id)).toEqual(before);
    });
  });
});
