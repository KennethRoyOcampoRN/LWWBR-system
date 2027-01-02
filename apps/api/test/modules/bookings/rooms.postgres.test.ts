import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Call } from '../../helpers/voidedReceiptScenario.js';

// Giving out and moving rooms saves everything or nothing (decision 108).
// Each write is made to fail in turn, by the database itself.
// Skipped unless TEST_DATABASE_URL names a throwaway database.
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('Giving out rooms, on Postgres', () => {
  let prisma: Awaited<typeof import('../../../src/lib/prisma.js')>['prisma'];
  let call: Call;
  let typeId: string;
  let exclusivePlanId: string;
  let roomPlanId: string;
  let dayPlanId: string;
  let adminId: string;
  let today: string;
  let until: string;

  beforeAll(async () => {
    // Marks this file's own connections, so a write made to fail here doesn't
    // fail in the other files sharing the database.
    const own = new URL(url!);
    own.searchParams.set('options', '-c test.file=rooms');
    process.env.DATABASE_URL = own.toString();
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
    adminId = id;
    call = (method, path, body) => request(app)[method](`/api/v1${path}`).set('Cookie', `lwwbr_access=${signAccessToken(id)}`).send(body);
    typeId = (await prisma.unitType.create({ data: { name: randomUUID(), defaultCapacity: 6 } })).id;
    exclusivePlanId = (await prisma.ratePlan.create({ data: { name: 'Whole resort', kind: 'EXCLUSIVE', exclusiveRate: 80000, includedGuests: 100, createdById: id } })).id;
    roomPlanId = (await prisma.ratePlan.create({ data: { name: 'Standard', createdById: id, rates: { create: [{ unitTypeId: typeId, rate: 1500 }] } } })).id;
    dayPlanId = (await prisma.ratePlan.create({ data: { name: 'Day', createdById: id, rates: { create: [{ unitTypeId: typeId, rate: 1500, dayTourRate: 900 }] } } })).id;
  });
  afterAll(() => prisma?.$disconnect());

  const newRoom = async () => (await prisma.unit.create({ data: { code: randomUUID().slice(0, 6), name: 'Room', type: 'ROOM', status: 'READY', capacity: 6, unitTypeId: typeId } })).id;
  async function book(unitIds: string[], isExclusive: boolean): Promise<{ id: string; referenceNo: string }> {
    const { status, body } = await call('post', '/bookings/pre-arrival', {
      guestName: 'Sample', externalBookingId: randomUUID().slice(0, 8), checkInDate: today, checkOutDate: until, units: unitIds.map((unitId) => (isExclusive ? { unitId } : { unitId, pax: 2 })),
      ...(isExclusive ? { ratePlanId: exclusivePlanId, exclusiveGuests: 20 } : { ratePlanId: roomPlanId }),
    });
    expect(status).toBe(201);
    return body.booking;
  }
  const assign = (id: string, unitIds: string[]) => call('post', `/bookings/${id}/exclusive/rooms`, { unitIds });
  async function failing<T>(table: string, when: string, run: () => Promise<T>, errorCode = 'P0001'): Promise<T> {
    const name = `fail_${randomUUID().slice(0, 8)}`;
    await prisma.$executeRawUnsafe(`CREATE FUNCTION ${name}() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'made to fail' USING ERRCODE = '${errorCode}'; END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER ${name} BEFORE INSERT OR UPDATE ON "${table}" FOR EACH ROW WHEN (current_setting('test.file', true) = 'rooms' AND ${when}) EXECUTE FUNCTION ${name}()`);
    try {
      return await run();
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER ${name} ON "${table}"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION ${name}()`);
    }
  }

  const ref = () => randomUUID().slice(0, 8);
  const walkIn = (referenceNo: string, unitIds: string[]) =>
    call('post', '/bookings/checkin', { guestName: 'Sample', externalBookingId: referenceNo, checkInDate: today, units: unitIds.map((unitId) => ({ unitId, pax: 2 })), waiverSigned: true, wristbandsIssued: 1, ratePlanId: dayPlanId, chargeType: 'DAY_TOUR' });
  const reserve = (referenceNo: string, unitIds: string[], isExclusive: boolean) =>
    call('post', '/bookings/pre-arrival', {
      guestName: 'Sample', externalBookingId: referenceNo, checkInDate: today, checkOutDate: until, units: unitIds.map((unitId) => (isExclusive ? { unitId } : { unitId, pax: 2 })),
      ...(isExclusive ? { ratePlanId: exclusivePlanId, exclusiveGuests: 20 } : { ratePlanId: roomPlanId }),
    });

  // Everything a half-saved change could leave behind, of this file's own.
  const everything = async (unitIds: string[]) => {
    const booking = { createdById: adminId };
    return {
      units: await prisma.unit.findMany({ where: { id: { in: unitIds } }, orderBy: { id: 'asc' } }),
      bookings: await prisma.booking.findMany({ where: booking, orderBy: { id: 'asc' }, include: { units: { orderBy: { id: 'asc' } }, folioCharges: { orderBy: { id: 'asc' } }, checkIn: true } }),
      nights: [await prisma.roomNight.count({ where: { bookingUnit: { booking } } }), await prisma.bookingNight.count({ where: { booking } })],
      history: await prisma.unitStatusEvent.count({ where: { unitId: { in: unitIds } } }),
      cleaning: await prisma.workOrder.count({ where: { unitId: { in: unitIds } } }),
      audit: await prisma.auditLog.count({ where: { actorId: adminId } }),
    };
  };

  // Each starts with rooms a and b, and returns the change to make.
  type Path = { starts: (a: string, b: string) => Promise<() => ReturnType<Call>>; tables: string[]; charges: number };
  const paths: Record<string, Path> = {
    'assigning rooms to an exclusive booking': {
      starts: async (a, b) => { const { id } = await book([], true); return () => assign(id, [a, b]); },
      tables: ['BookingUnit', 'Booking', 'Unit', 'UnitStatusEvent', 'AuditLog'], charges: 1,
    },
    'moving a room': {
      starts: async (a, b) => { const { id } = await book([a], false); return () => call('post', `/bookings/${id}/move-unit`, { fromUnitId: a, toUnitId: b, confirmSplit: true }); },
      tables: ['BookingUnit', 'FolioCharge', 'Unit', 'UnitStatusEvent', 'AuditLog'], charges: 1,
    },
    'moving a room of an exclusive booking': {
      starts: async (a, b) => { const { id } = await book([a], true); return () => call('post', `/bookings/${id}/move-unit`, { fromUnitId: a, toUnitId: b }); },
      tables: ['BookingUnit', 'Unit', 'UnitStatusEvent', 'AuditLog'], charges: 1,
    },
    'a walk-in check-in': {
      starts: async (a, b) => { const number = ref(); return () => walkIn(number, [a, b]); },
      tables: ['Booking', 'BookingUnit', 'Unit', 'UnitStatusEvent', 'FolioCharge', 'CheckInRecord', 'AuditLog'], charges: 2,
    },
    "the Cashier's new booking": {
      starts: async (a, b) => { const number = ref(); return () => reserve(number, [a, b], false); },
      tables: ['Booking', 'BookingUnit', 'Unit', 'UnitStatusEvent', 'FolioCharge', 'RoomNight', 'AuditLog'], charges: 2,
    },
    'a new exclusive booking with rooms': {
      starts: async (a, b) => { const number = ref(); return () => reserve(number, [a, b], true); },
      tables: ['Booking', 'BookingUnit', 'Unit', 'UnitStatusEvent', 'FolioCharge', 'BookingNight', 'AuditLog'], charges: 1,
    },
    'adding a room': {
      starts: async (a, b) => { const { id } = await book([a], false); return () => call('post', `/bookings/${id}/add-unit`, { unitId: b, pax: 2 }); },
      tables: ['BookingUnit', 'Unit', 'UnitStatusEvent', 'FolioCharge', 'RoomNight', 'AuditLog'], charges: 2,
    },
  };

  describe.each(Object.entries(paths))('%s', (_, { starts, tables, charges }) => {
    it.each(tables)('changes nothing when %s fails, and works when tried again', async (table) => {
      const [a, b] = [await newRoom(), await newRoom()];
      const change = await starts(a, b);
      const before = await everything([a, b]);
      expect((await failing(table, 'true', change)).status).toBe(500);
      expect(await everything([a, b])).toEqual(before);

      const { status, body } = await change();
      expect([status, body.roomChargeNotices ?? []]).toEqual([expect.toBeOneOf([200, 201]), []]);
      const hold = await prisma.bookingUnit.findFirstOrThrow({ where: { unitId: b, releasedAt: null }, include: { booking: { include: { folioCharges: { where: { status: 'POSTED', deletedAt: null } } } }, unit: true } });
      expect(hold.unit.status).toBe('OCCUPIED');
      expect(hold.booking.folioCharges).toHaveLength(charges);
    });

    it('fails on the second room without keeping the first', async () => {
      const [a, b] = [await newRoom(), await newRoom()];
      const change = await starts(a, b);
      const before = await everything([a, b]);
      expect((await failing('Unit', `NEW.id = '${b}'`, change)).status).toBe(500);
      expect(await everything([a, b])).toEqual(before);
    });
  });

  // The guest is at the desk, so the cashier has to be told what to do.
  describe('when a save fails for a reason someone can act on', () => {
    afterEach(() => vi.unstubAllEnvs());
    const FULL = '53100';

    it.each(['AuditLog', 'Booking', 'UnitStatusEvent'])('says the disk is full, in production too, when it stops %s', async (table) => {
      const [room, number] = [await newRoom(), ref()];
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('LAN_MODE', 'true');
      const { status, body } = await failing(table, 'true', () => walkIn(number, [room]), FULL);
      expect([status, body.error.code]).toEqual([507, 'DISK_FULL']);
      expect(body.error.message).toBe("This was not saved. The resort's main computer has run out of disk space. Trying again won't help until someone frees up space on it. Tell the system admin now.");
      expect(await prisma.booking.count({ where: { referenceNo: number } })).toBe(0);
    });

    it('says the log failed when only that did', async () => {
      const room = await newRoom();
      const { body } = await failing('AuditLog', 'true', () => walkIn(ref(), [room]));
      expect(body.error).toMatchObject({ code: 'AUDIT_LOG_FAILED', message: expect.stringMatching(/^This was not saved\. The system could not record who did it/) });
    });

    // A single write has no transaction to undo it with.
    it('does not claim nothing was saved when the change was', async () => {
      const { id } = await book([await newRoom()], false);
      const { body } = await failing('AuditLog', 'true', () => call('post', `/bookings/${id}/resolve`, { toStatus: 'CHECKED_IN' }), FULL);
      expect(body.error.message).toMatch(/^This may already be saved, so reload the page and check/);
      expect((await prisma.booking.findUniqueOrThrow({ where: { id } })).status).toBe('CHECKED_IN');
    });
  });

  it('two people giving out the same room at once: one gets it, the other is told', async () => {
    const room = await newRoom();
    const exclusive = await book([], true);
    const results = await Promise.all([reserve(ref(), [room], false), walkIn(ref(), [room]), assign(exclusive.id, [room])]);
    expect(results.filter((r) => r.status < 300)).toHaveLength(1);
    for (const refused of results.filter((r) => r.status >= 300)) expect([refused.status, refused.body.error.code]).toEqual([409, 'UNIT_UNAVAILABLE']);
    expect(await prisma.bookingUnit.count({ where: { unitId: room } })).toBe(1);
  });

  it('a room with no rate is still given out, uncharged, and says so', async () => {
    const type = await prisma.unitType.create({ data: { name: randomUUID(), defaultCapacity: 2 } });
    const room = await newRoom();
    await prisma.unit.update({ where: { id: room }, data: { unitTypeId: type.id } });
    const { status, body } = await walkIn(ref(), [room]);
    expect(status).toBe(201);
    expect(body.roomChargeNotices[0].message).toContain('Not charged yet');
    expect((await prisma.unit.findUniqueOrThrow({ where: { id: room } })).status).toBe('OCCUPIED');
  });

  // What the old check-out could leave: checked in, no room, and perhaps the
  // record of a check-out that never finished.
  it.each([false, true])('a booking checked in with no room can be given one and checked out (old record left: %s)', async (isRecordLeft) => {
    const [a, b] = [await newRoom(), await newRoom()];
    const { id } = await book([a], false);
    await call('post', `/bookings/${id}/resolve`, { toStatus: 'CHECKED_IN' });
    await prisma.bookingUnit.updateMany({ where: { bookingId: id }, data: { releasedAt: new Date() } });
    const { createdById } = await prisma.booking.findUniqueOrThrow({ where: { id } });
    if (isRecordLeft) await prisma.checkOutRecord.create({ data: { bookingId: id, checkedOutAt: new Date(), checkedOutById: createdById! } });
    expect((await call('post', `/bookings/${id}/add-unit`, { unitId: b, pax: 2 })).status).toBe(200);
    expect((await call('post', '/bookings/checkout', { unitIds: [b], confirmOutstandingBalance: true })).body.finalizedBookingIds).toEqual([id]);
  });
});
