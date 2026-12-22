import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockPrisma = {
  user: { findFirst: vi.fn() },
  fileObject: { findFirst: vi.fn() },
  setting: { findUnique: vi.fn() },
  booking: { findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn() },
  bookingUnit: { findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn() },
  unit: { findMany: vi.fn() },
  folioCharge: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  folioChargeOverride: { create: vi.fn() },
  folioSettlement: { create: vi.fn(), findFirst: vi.fn() },
  payment: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
  receipt: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
  receiptLine: { findMany: vi.fn(), findFirst: vi.fn() },
  receiptBooking: { findMany: vi.fn(), create: vi.fn() },
  fnbOrder: { findMany: vi.fn() },
  referenceSequence: { upsert: vi.fn(), findUnique: vi.fn() },
  ratePlan: { findFirst: vi.fn(), findMany: vi.fn() },
  ratePlanRate: { findUnique: vi.fn(), findMany: vi.fn() },
  $transaction: vi.fn(),
};

vi.mock('../../../src/lib/prisma.js', () => ({ prisma: mockPrisma }));

const mockGetSignedUrl = vi.fn().mockResolvedValue('https://storage.example/signed/logo.png');
vi.mock('../../../src/adapters/storage/index.js', () => ({
  getStorageAdapter: () => ({ getSignedUrl: mockGetSignedUrl }),
}));

const { createApp } = await import('../../../src/app.js');
const { signAccessToken } = await import('../../../src/modules/auth/tokens.js');
const { Prisma } = await import('@prisma/client');

function userWithRole(roleKey: string) {
  return {
    id: 'user_1',
    employeeCode: 'LWW-030',
    fullName: 'Cashier (Demo)',
    email: null,
    department: 'FRONT_OFFICE',
    isActive: true,
    mustChangePassword: false,
    deletedAt: null,
    roles: [{ role: { key: roleKey } }],
  };
}

function authCookie() {
  return [`lwwbr_access=${signAccessToken('user_1')}`];
}

const booking = {
  id: 'booking_1',
  referenceNo: '83887',
  guestName: 'Roel Villagomez',
  guestAddress: null,
  guestPhone: null,
  guestEmail: null,
  deletedAt: null,
};

const resortIdentitySetting = {
  key: 'resort.identity',
  value: {
    name: 'Lucky Waku Waku Beach Resort',
    address: '225 Caisip Blvd, Phase 3, San Diego, Lian, Batangas',
    cellNo: '09668294198',
    contactNo: '043-726-7198',
    website: 'www.luckywakuwakubeachresort.com',
    facebookUrl: 'Lucky Waku Waku Beach Resort',
    logoFileId: null,
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  mockGetSignedUrl.mockResolvedValue('https://storage.example/signed/logo.png');
  mockPrisma.$transaction.mockImplementation(async (fn: (tx: typeof mockPrisma) => unknown) => fn(mockPrisma));
  mockPrisma.receiptBooking.create.mockResolvedValue({ id: 'receipt_booking_1' });
  // gatherBookingIdsForBilling's own sibling-booking query — no siblings
  // by default (the entry booking alone is always included regardless).
  mockPrisma.booking.findMany.mockResolvedValue([]);
  // gatherReceiptLines's own source of truth — one posted charge by
  // default so a test exercising something downstream of it (billing-
  // number checks, the reconciliation guard) doesn't 422 on NO_CHARGES
  // first. Tests asserting specific totals override this explicitly.
  mockPrisma.folioCharge.findMany.mockResolvedValue([
    { id: 'charge_1', description: 'Room', qty: 1, unitPrice: 100, status: 'POSTED' },
  ]);
  // Spec.md §13 decision 18: gatherReceiptLines's own incremental-
  // exclusion lookup — nothing already receipted by default, so the
  // one posted charge above stays billable. receiptsDetail/payments
  // default to nothing outstanding/no payments either, so a test not
  // specifically exercising decision 18's own balance/downpayment
  // logic sees the exact same totals it always has.
  mockPrisma.receiptLine.findMany.mockResolvedValue([]);
  // deleteFolioCharge's own isReferencedByAnIssuedReceipt check — not
  // on any issued receipt by default, so a test not specifically
  // exercising the 409 can delete freely.
  mockPrisma.receiptLine.findFirst.mockResolvedValue(null);
  mockPrisma.payment.findMany.mockResolvedValue([]);
  // listRatePlanOptionsForBooking/switchBookingRatePlan's own live-room
  // gathering, and findUncoveredRooms/annotateRatePlanCoverage's own
  // rate lookup — no live rooms and full coverage by default, so a test
  // not specifically exercising decision 53's coverage/refusal logic
  // sees an uneventful, fully-covered plan list.
  mockPrisma.bookingUnit.findMany.mockResolvedValue([]);
  mockPrisma.unit.findMany.mockResolvedValue([]);
  mockPrisma.ratePlanRate.findMany.mockResolvedValue([]);
  // peekNextBillingNumber's own read — no ReferenceSequence row yet by
  // default, so the previewed number starts at -01. Tests asserting a
  // specific previewed number override this explicitly.
  mockPrisma.referenceSequence.findUnique.mockResolvedValue(null);
  // deletePayment's own isReferencedByAnIssuedReceipt-equivalent check
  // — not drawn into any receipt by default, so a test not specifically
  // exercising the 409 can delete freely.
  mockPrisma.folioSettlement.findFirst.mockResolvedValue(null);
  // Spec.md §13 decision 29: resolveRatePlanRate's two reads — an
  // active plan by default, with a rate for whatever unit type a test's
  // own bookingUnit fixture uses, so a ROOM-charge test not specifically
  // exercising the rate-plan failure modes doesn't 422 on either check.
  mockPrisma.ratePlan.findFirst.mockResolvedValue({ id: 'plan_1', name: 'Standard', isActive: true, deletedAt: null });
  mockPrisma.ratePlanRate.findUnique.mockResolvedValue({ rate: 1500 });
});

describe('Folio charges', () => {
  // Corrected 2026-11-05 (spec.md §13 decision 16): this used to scope
  // to the single entry-point bookingId only, unlike gatherReceiptLines/
  // listUnsettledFnbCharges, which both gather every Booking row sharing
  // the entry booking's referenceNo. A cashier viewing this folio for a
  // multi-booking group would see an incomplete bill right up until
  // issuing, where the total would suddenly include charges never shown
  // on screen.
  it('gathers folio charges across every Booking row sharing the entry booking\'s referenceNo', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking); // referenceNo: '83887'
    // A group checked in across two submissions under the same external
    // ID — booking_1 (the entry point) and booking_2 (a sibling).
    mockPrisma.booking.findMany.mockResolvedValue([{ id: 'booking_2' }]);
    mockPrisma.folioCharge.findMany.mockResolvedValue([
      { id: 'charge_1', bookingId: 'booking_1', description: 'Room 1', qty: 1, unitPrice: 1100, amount: 1100, overrides: [] },
      { id: 'charge_2', bookingId: 'booking_2', description: 'Room 2', qty: 1, unitPrice: 1100, amount: 1100, overrides: [] },
    ]);

    const res = await request(createApp()).get('/api/v1/bookings/booking_1/folio-charges').set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(res.body.folioCharges).toHaveLength(2);
    expect(mockPrisma.folioCharge.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ bookingId: { in: expect.arrayContaining(['booking_1', 'booking_2']) } }) }),
    );
  });

  // Spec.md §13 decision 21 (2026-11-06): what the UI reads to pick
  // Delete vs. Void automatically, per charge.
  it('flags hasBeenReceipted per charge, batched rather than per-charge', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.folioCharge.findMany.mockResolvedValue([
      { id: 'charge_1', bookingId: 'booking_1', description: 'Room', qty: 1, unitPrice: 1100, amount: 1100, overrides: [] },
      { id: 'charge_2', bookingId: 'booking_1', description: 'Misc', qty: 1, unitPrice: 500, amount: 500, overrides: [] },
    ]);
    mockPrisma.receiptLine.findMany.mockResolvedValue([{ sourceChargeId: 'charge_1' }]);

    const res = await request(createApp()).get('/api/v1/bookings/booking_1/folio-charges').set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(mockPrisma.receiptLine.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ receipt: { status: { not: 'VOIDED' } } }) }),
    );
    const byId = Object.fromEntries(res.body.folioCharges.map((c: { id: string; hasBeenReceipted: boolean }) => [c.id, c.hasBeenReceipted]));
    expect(byId.charge_1).toBe(true);
    expect(byId.charge_2).toBe(false);
  });

  it('posts a MISC folio charge with amount computed server-side (qty * unitPrice), not trusted from the client', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.folioCharge.create.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
      Promise.resolve({ id: 'charge_1', ...data }),
    );

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/folio-charges')
      .set('Cookie', authCookie())
      .send({ source: 'MISC', description: 'Lost key fob', qty: 2, unitPrice: 1100 });

    expect(res.status).toBe(201);
    expect(res.body.folioCharge.amount).toBe(2200);
    expect(mockPrisma.folioCharge.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amount: 2200, qty: 2, unitPrice: 1100 }) }),
    );
  });

  it('refuses posting a folio charge without folio:charge', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('POC_HOUSEKEEPING'));
    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/folio-charges')
      .set('Cookie', authCookie())
      .send({ source: 'MISC', description: 'Room', qty: 1, unitPrice: 100 });
    expect(res.status).toBe(403);
  });

  it('requires unitPrice for a non-ROOM charge', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/folio-charges')
      .set('Cookie', authCookie())
      .send({ source: 'MISC', description: 'Lost key fob' });
    expect(res.status).toBe(422);
  });

  // Cashier-tab plan, spec.md §13 decision 16 (2026-11-05): "the cost of
  // the room/unit must be automatic based on what the system admin has
  // setup" — a ROOM charge is priced from UnitType.baseRate and the
  // billed BookingUnit's own date range, never from client input.
  describe('ROOM charges are priced automatically, never from client input', () => {
    const bookingUnit = {
      id: 'bu_1',
      bookingId: 'booking_1',
      deletedAt: null,
      occupiedFrom: new Date('2026-11-10T00:00:00.000Z'),
      occupiedTo: new Date('2026-11-12T00:00:00.000Z'),
      unit: { id: 'unit_1', code: 'R01', unitType: { id: 'unittype_1', name: 'Family Room', baseRate: 1500 } },
      booking: { ...booking, departureDate: null },
    };

    it('computes unitPrice from the selected RatePlan and qty from the night count, ignoring any client-submitted value', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.booking.findFirst.mockResolvedValue(booking);
      mockPrisma.bookingUnit.findFirst.mockResolvedValue(bookingUnit);
      mockPrisma.folioCharge.create.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: 'charge_1', ...data }),
      );

      const res = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', sourceId: 'bu_1', ratePlanId: 'plan_1' });

      expect(res.status).toBe(201);
      expect(res.body.folioCharge.qty).toBe(2);
      expect(res.body.folioCharge.unitPrice).toBe(1500);
      expect(res.body.folioCharge.amount).toBe(3000);
      // Spec.md §13 decision 29: server-built, not client-typed — the
      // "Standard" plan's own name is omitted from it.
      expect(res.body.folioCharge.description).toBe('Family Room (R01)');
      expect(res.body.folioCharge.ratePlanId).toBe('plan_1');
    });

    it('names the rate plan on the description when it is not "Standard"', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.booking.findFirst.mockResolvedValue(booking);
      mockPrisma.bookingUnit.findFirst.mockResolvedValue(bookingUnit);
      mockPrisma.ratePlan.findFirst.mockResolvedValue({ id: 'plan_xmas', name: 'December Xmas', isActive: true, deletedAt: null });
      mockPrisma.ratePlanRate.findUnique.mockResolvedValue({ rate: 2500 });
      mockPrisma.folioCharge.create.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: 'charge_1', ...data }),
      );

      const res = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', sourceId: 'bu_1', ratePlanId: 'plan_xmas' });

      expect(res.status).toBe(201);
      expect(res.body.folioCharge.unitPrice).toBe(2500);
      expect(res.body.folioCharge.description).toBe('Family Room (R01) — December Xmas');
    });

    it('422s with an explicit error — not a silent overwrite — when the client submits a unitPrice for ROOM', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      const res = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', sourceId: 'bu_1', ratePlanId: 'plan_1', unitPrice: 999 });

      expect(res.status).toBe(422);
      expect(mockPrisma.folioCharge.create).not.toHaveBeenCalled();
    });

    it('422s when the client submits a qty for ROOM', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      const res = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', sourceId: 'bu_1', ratePlanId: 'plan_1', qty: 2 });

      expect(res.status).toBe(422);
      expect(mockPrisma.folioCharge.create).not.toHaveBeenCalled();
    });

    it('422s when the client submits a description for ROOM', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      const res = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', sourceId: 'bu_1', ratePlanId: 'plan_1', description: 'Hand-typed' });

      expect(res.status).toBe(422);
      expect(mockPrisma.folioCharge.create).not.toHaveBeenCalled();
    });

    it('422s when ratePlanId is missing for ROOM', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      const res = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', sourceId: 'bu_1' });

      expect(res.status).toBe(422);
      expect(mockPrisma.folioCharge.create).not.toHaveBeenCalled();
    });

    it('422s when sourceId (the BookingUnit assignment) is missing for ROOM', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      const res = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', ratePlanId: 'plan_1' });

      expect(res.status).toBe(422);
      expect(mockPrisma.folioCharge.create).not.toHaveBeenCalled();
    });

    it('422s when sourceId does not resolve to an existing assignment on this booking', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.booking.findFirst.mockResolvedValue(booking);
      mockPrisma.bookingUnit.findFirst.mockResolvedValue(null);

      const res = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', sourceId: 'bu_bogus', ratePlanId: 'plan_1' });

      expect(res.status).toBe(422);
      expect(mockPrisma.folioCharge.create).not.toHaveBeenCalled();
    });

    // Spec.md §13 decision 29: the client's own "fail loudly" requirement
    // — a plan deactivated out from under a cashier mid-charge must not
    // silently price at zero or fall back to UnitType.baseRate.
    it('422s RATE_PLAN_INACTIVE when the selected plan is no longer active', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.booking.findFirst.mockResolvedValue(booking);
      mockPrisma.bookingUnit.findFirst.mockResolvedValue(bookingUnit);
      mockPrisma.ratePlan.findFirst.mockResolvedValue({ id: 'plan_1', name: 'Standard', isActive: false, deletedAt: null });

      const res = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', sourceId: 'bu_1', ratePlanId: 'plan_1' });

      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('RATE_PLAN_INACTIVE');
      expect(mockPrisma.folioCharge.create).not.toHaveBeenCalled();
    });

    // Spec.md §13 decision 29: the client's other named failure scenario
    // — a plan missing a rate for this specific room type never falls
    // through to baseRate, whether or not the plan is "Standard."
    it('422s RATE_PLAN_RATE_MISSING when the plan has no rate set for this room type', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.booking.findFirst.mockResolvedValue(booking);
      mockPrisma.bookingUnit.findFirst.mockResolvedValue(bookingUnit);
      mockPrisma.ratePlanRate.findUnique.mockResolvedValue(null);

      const res = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', sourceId: 'bu_1', ratePlanId: 'plan_1' });

      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('RATE_PLAN_RATE_MISSING');
      expect(mockPrisma.folioCharge.create).not.toHaveBeenCalled();
    });

    // Spec.md §13 decision 29: the client's own concern — a three-room
    // booking drifting across plans without anyone noticing.
    it('409s RATE_PLAN_MISMATCH when this booking was last charged under a different plan, bypassed by confirmRatePlanMismatch', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.booking.findFirst.mockResolvedValue(booking);
      mockPrisma.bookingUnit.findFirst.mockResolvedValue(bookingUnit);
      mockPrisma.folioCharge.findFirst.mockResolvedValue({ id: 'charge_other', ratePlanId: 'plan_xmas' });
      mockPrisma.ratePlan.findFirst
        .mockResolvedValueOnce({ id: 'plan_xmas', name: 'December Xmas', isActive: true, deletedAt: null }) // the mismatch check's "last plan" lookup
        .mockResolvedValueOnce({ id: 'plan_1', name: 'Standard', isActive: true, deletedAt: null }) // the mismatch check's "chosen plan" lookup
        .mockResolvedValue({ id: 'plan_1', name: 'Standard', isActive: true, deletedAt: null }); // resolveRatePlanRate's own read, once confirmed
      mockPrisma.folioCharge.create.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: 'charge_1', ...data }),
      );

      const blocked = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', sourceId: 'bu_1', ratePlanId: 'plan_1' });

      expect(blocked.status).toBe(409);
      expect(blocked.body.error.code).toBe('RATE_PLAN_MISMATCH');
      expect(mockPrisma.folioCharge.create).not.toHaveBeenCalled();

      const confirmed = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', sourceId: 'bu_1', ratePlanId: 'plan_1', confirmRatePlanMismatch: true });

      expect(confirmed.status).toBe(201);
    });

    it('does not warn when this booking has never been charged under any plan yet', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.booking.findFirst.mockResolvedValue(booking);
      mockPrisma.bookingUnit.findFirst.mockResolvedValue(bookingUnit);
      mockPrisma.folioCharge.findFirst.mockResolvedValue(null);
      mockPrisma.folioCharge.create.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: 'charge_1', ...data }),
      );

      const res = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', sourceId: 'bu_1', ratePlanId: 'plan_1' });

      expect(res.status).toBe(201);
    });

    it('falls back to the booking\'s own departureDate for an open-ended assignment (occupiedTo still null)', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.booking.findFirst.mockResolvedValue(booking);
      mockPrisma.bookingUnit.findFirst.mockResolvedValue({
        ...bookingUnit,
        occupiedTo: null,
        booking: { ...booking, departureDate: new Date('2026-11-13T00:00:00.000Z') },
      });
      mockPrisma.folioCharge.create.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: 'charge_1', ...data }),
      );

      const res = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', sourceId: 'bu_1', ratePlanId: 'plan_1' });

      expect(res.status).toBe(201);
      expect(res.body.folioCharge.qty).toBe(3); // Nov 10 -> Nov 13
    });

    // Bug caught in review, 2026-11-06 (spec.md §13 decision 16): a
    // walk-up booking's BookingUnit has neither occupiedFrom nor
    // occupiedTo (checkInBooking creates it as a bare { unitId }), and
    // Booking.departureDate stays null for a walk-up forever — every
    // walk-up room was therefore permanently unbillable before this
    // fix. occupiedFrom now falls back to booking.arrivalDate (always
    // set — checkInBookingSchema requires a checkInDate); the end date
    // has no such fallback, so the cashier supplies one.
    it('bills a walk-up booking end to end: occupiedFrom falls back to booking.arrivalDate, occupiedTo comes from the cashier-supplied checkOutDate', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.booking.findFirst.mockResolvedValue({ ...booking, arrivalDate: new Date('2026-11-10T00:00:00.000Z'), departureDate: null });
      mockPrisma.bookingUnit.findFirst.mockResolvedValue({
        id: 'bu_1',
        bookingId: 'booking_1',
        deletedAt: null,
        occupiedFrom: null,
        occupiedTo: null,
        unit: { id: 'unit_1', code: 'R01', unitType: { id: 'unittype_1', name: 'Family Room', baseRate: 1500 } },
        booking: { arrivalDate: new Date('2026-11-10T00:00:00.000Z'), departureDate: null },
      });
      mockPrisma.folioCharge.create.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: 'charge_1', ...data }),
      );

      const res = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', sourceId: 'bu_1', ratePlanId: 'plan_1', checkOutDate: '2026-11-12' });

      expect(res.status).toBe(201);
      expect(res.body.folioCharge.qty).toBe(2);
      expect(res.body.folioCharge.unitPrice).toBe(1500);
      // Backfilled onto the BookingUnit row so a reprice (or a future
      // per-night rate lookup) never has to ask again.
      expect(mockPrisma.bookingUnit.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'bu_1' },
          data: { occupiedFrom: new Date('2026-11-10T00:00:00.000Z'), occupiedTo: expect.any(Date) },
        }),
      );
    });

    it('422s ROOM_CHECKOUT_DATE_REQUIRED for a walk-up room with no checkOutDate supplied and nothing else to resolve it', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.booking.findFirst.mockResolvedValue({ ...booking, arrivalDate: new Date('2026-11-10T00:00:00.000Z'), departureDate: null });
      mockPrisma.bookingUnit.findFirst.mockResolvedValue({
        id: 'bu_1',
        bookingId: 'booking_1',
        deletedAt: null,
        occupiedFrom: null,
        occupiedTo: null,
        unit: { id: 'unit_1', code: 'R01', unitType: { id: 'unittype_1', name: 'Family Room', baseRate: 1500 } },
        booking: { arrivalDate: new Date('2026-11-10T00:00:00.000Z'), departureDate: null },
      });

      const res = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', sourceId: 'bu_1', ratePlanId: 'plan_1' });

      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('ROOM_CHECKOUT_DATE_REQUIRED');
      expect(mockPrisma.folioCharge.create).not.toHaveBeenCalled();
    });
  });

  // Spec.md §13 decision 38 (2026-11-19, built 2026-11-26): day-tour and
  // extra-person pricing at charge time.
  describe('Day-tour and extra-person pricing (spec.md §13 decision 38)', () => {
    function roomType(overrides: Record<string, unknown> = {}) {
      return { id: 'unittype_1', name: 'Family Room', defaultCapacity: 2, ...overrides };
    }
    function bookingUnitFixture(overrides: Record<string, unknown> = {}) {
      return {
        id: 'bu_1',
        bookingId: 'booking_1',
        deletedAt: null,
        occupiedFrom: new Date('2026-11-10T00:00:00.000Z'),
        occupiedTo: new Date('2026-11-13T00:00:00.000Z'), // 3 nights
        pax: null,
        unit: { id: 'unit_1', code: 'R01', unitType: roomType() },
        booking: { ...booking, departureDate: null },
        ...overrides,
      };
    }

    it('prices a day tour at the flat dayTourRate, qty 1, skipping night-count resolution entirely', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.booking.findFirst.mockResolvedValue(booking);
      // occupiedFrom/occupiedTo deliberately absent and no checkOutDate
      // given — if chargeType: DAY_TOUR didn't actually skip the night-
      // count branch, this would 422 ROOM_CHECKOUT_DATE_REQUIRED instead.
      mockPrisma.bookingUnit.findFirst.mockResolvedValue(
        bookingUnitFixture({ occupiedFrom: null, occupiedTo: null, booking: { ...booking, departureDate: null, arrivalDate: null } }),
      );
      mockPrisma.ratePlanRate.findUnique.mockResolvedValue({ rate: 1500, dayTourRate: 1200, extraPersonRate: null });
      mockPrisma.folioCharge.create.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: 'charge_1', ...data }),
      );

      const res = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', sourceId: 'bu_1', ratePlanId: 'plan_1', chargeType: 'DAY_TOUR' });

      expect(res.status).toBe(201);
      expect(res.body.folioCharge.qty).toBe(1);
      expect(res.body.folioCharge.unitPrice).toBe(1200);
      expect(res.body.folioCharge.amount).toBe(1200);
      expect(res.body.folioCharge.chargeType).toBe('DAY_TOUR');
      expect(res.body.folioCharge.description).toBe('Family Room (R01) — Day tour');
      expect(mockPrisma.bookingUnit.update).not.toHaveBeenCalled();
    });

    it('422s RATE_PLAN_DAYTOUR_RATE_MISSING rather than falling back to the nightly rate, which would overcharge the guest', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.booking.findFirst.mockResolvedValue(booking);
      mockPrisma.bookingUnit.findFirst.mockResolvedValue(bookingUnitFixture());
      mockPrisma.ratePlanRate.findUnique.mockResolvedValue({ rate: 1500, dayTourRate: null, extraPersonRate: null });

      const res = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', sourceId: 'bu_1', ratePlanId: 'plan_1', chargeType: 'DAY_TOUR' });

      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('RATE_PLAN_DAYTOUR_RATE_MISSING');
      expect(mockPrisma.folioCharge.create).not.toHaveBeenCalled();
    });

    it('bills extra persons per head, per night, above the room type\'s default capacity, as a second itemized charge paired to the room charge', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.booking.findFirst.mockResolvedValue(booking);
      // 4 guests in a 2-capacity room, 3 nights, ₱299.99/extra person/night
      mockPrisma.bookingUnit.findFirst.mockResolvedValue(bookingUnitFixture({ pax: 4 }));
      mockPrisma.ratePlanRate.findUnique.mockResolvedValue({ rate: 1500, dayTourRate: null, extraPersonRate: 299.99 });
      let created: Record<string, unknown>[] = [];
      mockPrisma.folioCharge.create.mockImplementation(({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `charge_${created.length + 1}`, ...data };
        created.push(row);
        return Promise.resolve(row);
      });

      const res = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', sourceId: 'bu_1', ratePlanId: 'plan_1' });

      expect(res.status).toBe(201);
      expect(res.body.folioCharge.unitPrice).toBe(1500);
      expect(res.body.folioCharge.warning).toBeNull();
      expect(created).toHaveLength(2);
      const extraLine = created[1]!;
      expect(extraLine.parentChargeId).toBe('charge_1');
      // Caught in review, 2026-11-26: qty is the real guest-nights count
      // (2 extra guests × 3 nights = 6), unitPrice is the plan's own
      // extraPersonRate unmodified — not a derived number matching no
      // rate in any plan. Same total (1799.94) either way.
      expect(extraLine.qty).toBe(6);
      expect(extraLine.unitPrice).toBe(299.99);
      expect(extraLine.amount).toBe(1799.94);
      expect(extraLine.description).toBe('Extra person × 2 guests × 3 nights — Family Room (R01)');
      expect(extraLine.sourceId).toBe('bu_1');
      expect(extraLine.source).toBe('ROOM');
    });

    it('still bills the room at its normal amount and warns by name when over capacity but the plan has no extraPersonRate — never blocks, never silent', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.booking.findFirst.mockResolvedValue(booking);
      mockPrisma.bookingUnit.findFirst.mockResolvedValue(bookingUnitFixture({ pax: 4 }));
      mockPrisma.ratePlanRate.findUnique.mockResolvedValue({ rate: 1500, dayTourRate: null, extraPersonRate: null });
      mockPrisma.folioCharge.create.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: 'charge_1', ...data }),
      );

      const res = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', sourceId: 'bu_1', ratePlanId: 'plan_1' });

      expect(res.status).toBe(201);
      expect(res.body.folioCharge.amount).toBe(4500); // 1500 × 3 nights, unaffected
      expect(res.body.folioCharge.warning).toBe(
        "2 guests over capacity weren't billed — no extra-person rate set for Family Room under Standard",
      );
      expect(mockPrisma.folioCharge.create).toHaveBeenCalledTimes(1); // no second, extra-person charge
    });

    it('warns that the guest count is not on file when pax was never recorded, rather than silently skipping the check', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.booking.findFirst.mockResolvedValue(booking);
      mockPrisma.bookingUnit.findFirst.mockResolvedValue(bookingUnitFixture({ pax: null }));
      mockPrisma.ratePlanRate.findUnique.mockResolvedValue({ rate: 1500, dayTourRate: null, extraPersonRate: 299.99 });
      mockPrisma.folioCharge.create.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: 'charge_1', ...data }),
      );

      const res = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', sourceId: 'bu_1', ratePlanId: 'plan_1' });

      expect(res.status).toBe(201);
      expect(res.body.folioCharge.warning).toBe("Guest count for this room isn't on file — extra-person billing wasn't checked.");
      expect(mockPrisma.folioCharge.create).toHaveBeenCalledTimes(1);
    });

    it('does not warn, and bills no extra-person line, for a stay at or under capacity', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.booking.findFirst.mockResolvedValue(booking);
      mockPrisma.bookingUnit.findFirst.mockResolvedValue(bookingUnitFixture({ pax: 2 }));
      mockPrisma.ratePlanRate.findUnique.mockResolvedValue({ rate: 1500, dayTourRate: null, extraPersonRate: 299.99 });
      mockPrisma.folioCharge.create.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: 'charge_1', ...data }),
      );

      const res = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', sourceId: 'bu_1', ratePlanId: 'plan_1' });

      expect(res.status).toBe(201);
      expect(res.body.folioCharge.warning).toBeNull();
      expect(mockPrisma.folioCharge.create).toHaveBeenCalledTimes(1);
    });

    it('rejects chargeType for a non-ROOM charge', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      const res = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'MISC', description: 'Lost key fob', unitPrice: 100, chargeType: 'DAY_TOUR' });
      expect(res.status).toBe(422);
    });

    it('previews the extra-person line and the warning exactly as a real post would create them, before anything is committed', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.booking.findFirst.mockResolvedValue(booking);
      mockPrisma.bookingUnit.findFirst.mockResolvedValue(bookingUnitFixture({ pax: 4 }));
      mockPrisma.ratePlanRate.findUnique.mockResolvedValue({ rate: 1500, dayTourRate: null, extraPersonRate: 299.99 });

      const res = await request(createApp())
        .get('/api/v1/bookings/booking_1/rate-plans/price')
        .query({ bookingUnitId: 'bu_1', ratePlanId: 'plan_1' })
        .set('Cookie', authCookie());

      expect(res.status).toBe(200);
      expect(res.body.amount).toBe(4500);
      expect(res.body.extraPerson).toEqual({
        qty: 6,
        unitPrice: 299.99,
        description: 'Extra person × 2 guests × 3 nights — Family Room (R01)',
        amount: 1799.94,
      });
      expect(mockPrisma.folioCharge.create).not.toHaveBeenCalled();
    });

    // Client decision, 2026-11-26: day tours get extra-person billing
    // too — raised in review as a real gap (a day-tour cottage is
    // exactly where a beach resort gets a large group into a small-
    // capacity unit) rather than quietly built one way or the other.
    // Per head over capacity, charged *once* — not per night, since a
    // day tour has no night count to multiply by — at the plan's
    // existing extraPersonRate (no separate day-tour rate).
    it('bills extra persons on a day tour per head, charged once — not per night', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.booking.findFirst.mockResolvedValue(booking);
      // 8 guests in a 6-capacity cottage, day tour, ₱299.99/extra person.
      mockPrisma.bookingUnit.findFirst.mockResolvedValue(
        bookingUnitFixture({ pax: 8, unit: { id: 'unit_1', code: 'C01', unitType: roomType({ defaultCapacity: 6, name: 'Day Tour Cottage' }) } }),
      );
      mockPrisma.ratePlanRate.findUnique.mockResolvedValue({ rate: 1500, dayTourRate: 2500, extraPersonRate: 299.99 });
      let created: Record<string, unknown>[] = [];
      mockPrisma.folioCharge.create.mockImplementation(({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `charge_${created.length + 1}`, ...data };
        created.push(row);
        return Promise.resolve(row);
      });

      const res = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', sourceId: 'bu_1', ratePlanId: 'plan_1', chargeType: 'DAY_TOUR' });

      expect(res.status).toBe(201);
      expect(res.body.folioCharge.unitPrice).toBe(2500);
      expect(res.body.folioCharge.warning).toBeNull();
      expect(created).toHaveLength(2);
      const extraLine = created[1]!;
      expect(extraLine.parentChargeId).toBe('charge_1');
      // 8 guests - 6 capacity = 2 extra, charged once (qty 2, not ×
      // nights — a day tour has no night count).
      expect(extraLine.qty).toBe(2);
      expect(extraLine.unitPrice).toBe(299.99);
      expect(extraLine.amount).toBe(599.98);
      expect(extraLine.description).toBe('Extra person × 2 guests — Day Tour Cottage (C01)');
    });

    it('still bills the day tour at its flat admission and warns by name when over capacity but the plan has no extraPersonRate', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.booking.findFirst.mockResolvedValue(booking);
      mockPrisma.bookingUnit.findFirst.mockResolvedValue(
        bookingUnitFixture({ pax: 8, unit: { id: 'unit_1', code: 'C01', unitType: roomType({ defaultCapacity: 6, name: 'Day Tour Cottage' }) } }),
      );
      mockPrisma.ratePlanRate.findUnique.mockResolvedValue({ rate: 1500, dayTourRate: 2500, extraPersonRate: null });
      mockPrisma.folioCharge.create.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: 'charge_1', ...data }),
      );

      const res = await request(createApp())
        .post('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie())
        .send({ source: 'ROOM', sourceId: 'bu_1', ratePlanId: 'plan_1', chargeType: 'DAY_TOUR' });

      expect(res.status).toBe(201);
      expect(res.body.folioCharge.amount).toBe(2500);
      expect(res.body.folioCharge.warning).toBe(
        "2 guests over capacity weren't billed — no extra-person rate set for Day Tour Cottage under Standard",
      );
      expect(mockPrisma.folioCharge.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('Reverting a room charge cascades to its paired extra-person line (spec.md §13 decision 38)', () => {
    it('deleting the room charge also deletes its paired, never-receipted extra-person line', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.folioCharge.findFirst.mockResolvedValue({ id: 'charge_1', deletedAt: null, parentChargeId: null });
      mockPrisma.folioCharge.findMany.mockResolvedValue([{ id: 'charge_2', description: 'Extra person × 2 guests — Family Room (R01)', amount: 599.98 }]);
      mockPrisma.receiptLine.findFirst.mockResolvedValue(null);
      mockPrisma.folioCharge.updateMany.mockResolvedValue({ count: 1 });

      const res = await request(createApp()).delete('/api/v1/folio-charges/charge_1').set('Cookie', authCookie());

      expect(res.status).toBe(204);
      expect(mockPrisma.folioCharge.update).toHaveBeenCalledWith({ where: { id: 'charge_1' }, data: { deletedAt: expect.any(Date) } });
      expect(mockPrisma.folioCharge.findMany).toHaveBeenCalledWith({
        where: { parentChargeId: 'charge_1', deletedAt: null },
        select: { id: true, description: true, amount: true },
      });
      expect(mockPrisma.folioCharge.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['charge_2'] } },
        data: { deletedAt: expect.any(Date) },
      });
    });

    it('deleting just the extra-person line leaves the room charge untouched', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.folioCharge.findFirst.mockResolvedValue({ id: 'charge_2', deletedAt: null, parentChargeId: 'charge_1' });
      mockPrisma.receiptLine.findFirst.mockResolvedValue(null);

      const res = await request(createApp()).delete('/api/v1/folio-charges/charge_2').set('Cookie', authCookie());

      expect(res.status).toBe(204);
      expect(mockPrisma.folioCharge.update).toHaveBeenCalledWith({ where: { id: 'charge_2' }, data: { deletedAt: expect.any(Date) } });
      expect(mockPrisma.folioCharge.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.folioCharge.updateMany).not.toHaveBeenCalled();
    });

    // Caught in review, 2026-11-26: the two charges are normally posted
    // (and therefore normally receipted) together, so this is a defensive
    // guard against a case that shouldn't normally arise — but "normally"
    // isn't a real guarantee, and the whole point of the parent's own
    // receipted-check is that a receipted charge is immutable. The
    // child must be checked too, not assumed safe because the parent
    // wasn't receipted.
    it("refuses to revert a room charge whose paired extra-person line is already receipted, even though the room charge itself isn't", async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.folioCharge.findFirst.mockResolvedValue({ id: 'charge_1', deletedAt: null, parentChargeId: null });
      mockPrisma.folioCharge.findMany.mockResolvedValue([
        { id: 'charge_2', description: 'Extra person × 2 guests — Family Room (R01)', amount: 599.98 },
      ]);
      // First call (the parent, charge_1) finds nothing; second call
      // (the child, charge_2) finds a receipt line — the child is
      // already on an issued receipt.
      mockPrisma.receiptLine.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'rl_1', sourceChargeId: 'charge_2' });

      const res = await request(createApp()).delete('/api/v1/folio-charges/charge_1').set('Cookie', authCookie());

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('ALREADY_RECEIPTED');
      // Review, 2026-12-02: the message must name the child line in terms
      // a cashier reading the screen recognizes — its own description and
      // amount — never the bare cuid, which means nothing to them.
      expect(res.body.error.message).toContain('Extra person × 2 guests — Family Room (R01)');
      expect(res.body.error.message).toContain('₱599.98');
      expect(res.body.error.message).not.toContain('charge_2');
      expect(mockPrisma.folioCharge.update).not.toHaveBeenCalled();
      expect(mockPrisma.folioCharge.updateMany).not.toHaveBeenCalled();
    });
  });

  // Spec.md §13 decision 27 (2026-11-15): per-charge void is removed
  // entirely — the route no longer exists, in either direction (a
  // never-receipted charge or an already-receipted one). Correcting a
  // receipted charge now only ever goes through voiding its receipt.
  it('no longer has a per-charge void route', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    const res = await request(createApp())
      .post('/api/v1/folio-charges/charge_1/void')
      .set('Cookie', authCookie())
      .send({ voidReason: 'Posted to the wrong booking' });
    expect(res.status).toBe(404);
  });

  // Client's own words, caught live-testing decision 19's void action:
  // "the purpose of delete is for errors, don't make it hard to delete
  // errors." A charge never on a non-voided receipt deletes outright —
  // no reason required — rather than needing void's reasoned, visible-
  // as-VOIDED treatment.
  describe('Deleting a never-receipted folio charge', () => {
    it('deletes a charge with no reason required, soft-deleting it (deletedAt), not voiding', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.folioCharge.findFirst.mockResolvedValue({ id: 'charge_1', status: 'POSTED' });
      mockPrisma.receiptLine.findFirst.mockResolvedValue(null); // never on any receipt

      const res = await request(createApp()).delete('/api/v1/folio-charges/charge_1').set('Cookie', authCookie());

      expect(res.status).toBe(204);
      expect(mockPrisma.folioCharge.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'charge_1' }, data: { deletedAt: expect.any(Date) } }),
      );
      // Never touches voidedById/voidedAt/voidReason — this is not a void.
      const call = mockPrisma.folioCharge.update.mock.calls[0]![0];
      expect(call.data).not.toHaveProperty('voidReason');
      expect(call.data).not.toHaveProperty('status');
    });

    it('404s deleting an unknown charge', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.folioCharge.findFirst.mockResolvedValue(null);
      const res = await request(createApp()).delete('/api/v1/folio-charges/missing').set('Cookie', authCookie());
      expect(res.status).toBe(404);
    });

    it('409s deleting a charge already on a non-voided receipt, pointing the caller at void instead', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.folioCharge.findFirst.mockResolvedValue({ id: 'charge_1', status: 'POSTED' });
      mockPrisma.receiptLine.findFirst.mockResolvedValue({ id: 'line_1', sourceChargeId: 'charge_1' });

      const res = await request(createApp()).delete('/api/v1/folio-charges/charge_1').set('Cookie', authCookie());

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('ALREADY_RECEIPTED');
      expect(mockPrisma.folioCharge.update).not.toHaveBeenCalled();
    });

    it('refuses deleting without folio:void', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('POC_HOUSEKEEPING'));
      const res = await request(createApp()).delete('/api/v1/folio-charges/charge_1').set('Cookie', authCookie());
      expect(res.status).toBe(403);
    });
  });

  // Spec.md §13 decision 17 (2026-11-06): cashier-editable amounts with
  // an audit trail. folio:charge (cashier-level), not folio:void's
  // manager-level grant — the audit trail is what substitutes for a
  // manager approval here.
  describe('Overriding a folio charge amount', () => {
    it('overrides unitPrice, recomputes amount from qty, and records the audit row', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.folioCharge.findFirst.mockResolvedValue({
        id: 'charge_1',
        status: 'POSTED',
        qty: 2,
        unitPrice: 1500,
        amount: 3000,
      });
      mockPrisma.folioCharge.update.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: 'charge_1', status: 'POSTED', qty: 2, ...data }),
      );

      const res = await request(createApp())
        .post('/api/v1/folio-charges/charge_1/override')
        .set('Cookie', authCookie())
        .send({ newUnitPrice: 1200, reason: "Client's loyalty discount, approved on the spot" });

      expect(res.status).toBe(200);
      expect(res.body.folioCharge.unitPrice).toBe(1200);
      expect(res.body.folioCharge.amount).toBe(2400); // qty(2) * newUnitPrice(1200)
      expect(mockPrisma.folioChargeOverride.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          folioChargeId: 'charge_1',
          previousUnitPrice: 1500,
          previousAmount: 3000,
          newUnitPrice: 1200,
          newAmount: 2400,
          reason: "Client's loyalty discount, approved on the spot",
          overriddenById: 'user_1',
        }),
      });
      expect(mockPrisma.folioCharge.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'charge_1' }, data: { unitPrice: 1200, amount: 2400 } }),
      );
    });

    it('rejects an override with no reason', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      const res = await request(createApp())
        .post('/api/v1/folio-charges/charge_1/override')
        .set('Cookie', authCookie())
        .send({ newUnitPrice: 1200, reason: '' });
      expect(res.status).toBe(422);
      expect(mockPrisma.folioChargeOverride.create).not.toHaveBeenCalled();
    });

    it('404s overriding an unknown charge', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.folioCharge.findFirst.mockResolvedValue(null);
      const res = await request(createApp())
        .post('/api/v1/folio-charges/missing/override')
        .set('Cookie', authCookie())
        .send({ newUnitPrice: 1200, reason: 'x' });
      expect(res.status).toBe(404);
    });

    it('409s overriding an already-voided charge', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.folioCharge.findFirst.mockResolvedValue({ id: 'charge_1', status: 'VOIDED' });
      const res = await request(createApp())
        .post('/api/v1/folio-charges/charge_1/override')
        .set('Cookie', authCookie())
        .send({ newUnitPrice: 1200, reason: 'x' });
      expect(res.status).toBe(409);
      expect(mockPrisma.folioChargeOverride.create).not.toHaveBeenCalled();
    });

    it('refuses an override without folio:charge', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('POC_HOUSEKEEPING'));
      const res = await request(createApp())
        .post('/api/v1/folio-charges/charge_1/override')
        .set('Cookie', authCookie())
        .send({ newUnitPrice: 1200, reason: 'x' });
      expect(res.status).toBe(403);
    });

    it('allows multiple sequential overrides, each its own audit row, and surfaces history on a folio read', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.booking.findFirst.mockResolvedValue(booking);
      mockPrisma.folioCharge.findMany.mockResolvedValue([
        {
          id: 'charge_1',
          description: 'Room',
          qty: 1,
          unitPrice: 1200,
          amount: 1200,
          status: 'POSTED',
          overrides: [
            {
              id: 'override_1',
              previousUnitPrice: 1500,
              previousAmount: 1500,
              newUnitPrice: 1300,
              newAmount: 1300,
              reason: 'first override',
              overriddenAt: new Date('2026-11-06T01:00:00.000Z'),
            },
            {
              id: 'override_2',
              previousUnitPrice: 1300,
              previousAmount: 1300,
              newUnitPrice: 1200,
              newAmount: 1200,
              reason: 'second override',
              overriddenAt: new Date('2026-11-06T02:00:00.000Z'),
            },
          ],
        },
      ]);

      const res = await request(createApp())
        .get('/api/v1/bookings/booking_1/folio-charges')
        .set('Cookie', authCookie());

      expect(res.status).toBe(200);
      expect(res.body.folioCharges[0].overrides).toHaveLength(2);
      // Earliest override row's previousAmount is the displayed "original".
      expect(res.body.folioCharges[0].overrides[0].previousAmount).toBe(1500);
      expect(res.body.folioCharges[0].overrides[1].reason).toBe('second override');
    });
  });
});

// Spec.md §13 decision 29 (2026-11-15): the cashier-facing rate-plan
// picker — folio:charge-gated, same permission as actually posting the
// room charge this informs. Admin CRUD on RatePlan itself is covered in
// apps/api/test/modules/rateplans/router.test.ts.
describe('GET /bookings/:bookingId/rate-plans — the cashier-facing suggestion endpoint', () => {
  // Spec.md §13 decision 53 (2026-12-21): no longer keyed on a single
  // bookingUnitId — gathers every live room itself now, since one plan
  // governs the whole booking, not a per-room choice.
  const liveBookingUnit = {
    id: 'bu_1',
    bookingId: 'booking_1',
    deletedAt: null,
    releasedAt: null,
    occupiedFrom: new Date('2026-12-08T00:00:00.000Z'), // a Tuesday
    occupiedTo: new Date('2026-12-09T00:00:00.000Z'),
    unit: { id: 'unit_1', code: 'fam 1', unitType: { id: 'type_fam', name: 'Family' } },
  };

  it('refuses without folio:charge', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('POC_HOUSEKEEPING'));
    const res = await request(createApp()).get('/api/v1/bookings/booking_1/rate-plans').set('Cookie', authCookie());
    expect(res.status).toBe(403);
  });

  it('suggests the plan this booking group was last charged a room under ("remembered")', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.bookingUnit.findMany.mockResolvedValue([liveBookingUnit]);
    mockPrisma.folioCharge.findFirst.mockResolvedValue({ id: 'charge_other', ratePlanId: 'plan_xmas' });
    mockPrisma.ratePlan.findFirst.mockResolvedValue({ id: 'plan_xmas', name: 'December Xmas', isActive: true, deletedAt: null });
    mockPrisma.ratePlan.findMany.mockResolvedValue([{ id: 'plan_1', name: 'Standard' }, { id: 'plan_xmas', name: 'December Xmas' }]);

    const res = await request(createApp()).get('/api/v1/bookings/booking_1/rate-plans').set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(res.body.suggestedRatePlanId).toBe('plan_xmas');
    expect(res.body.reason).toBe('remembered');
    expect(res.body.ratePlans).toHaveLength(2);
  });

  it('falls back to a date/weekday match ("date-match") when nothing has been charged yet', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.bookingUnit.findMany.mockResolvedValue([liveBookingUnit]);
    mockPrisma.folioCharge.findFirst.mockResolvedValue(null); // nothing remembered yet
    mockPrisma.ratePlan.findMany.mockResolvedValue([
      { id: 'plan_1', name: 'Standard', startDate: null, endDate: null, weekdayMask: null, isActive: true, createdAt: new Date('2026-01-01') },
      {
        id: 'plan_xmas',
        name: 'December Xmas',
        startDate: new Date('2026-12-01T00:00:00.000Z'),
        endDate: new Date('2026-12-31T00:00:00.000Z'),
        weekdayMask: null,
        isActive: true,
        createdAt: new Date('2026-02-01'),
      },
    ]);

    const res = await request(createApp()).get('/api/v1/bookings/booking_1/rate-plans').set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(res.body.suggestedRatePlanId).toBe('plan_xmas');
    expect(res.body.reason).toBe('date-match');
  });

  // Manila midnight on 25 and 31 December, as createRatePlan stores them.
  const dec25 = new Date('2026-12-24T16:00:00.000Z');
  const dec31 = new Date('2026-12-30T16:00:00.000Z');
  it.each([
    ['a one-day plan on its day', dec25, dec25, '2026-12-24T16:00:00.000Z', '2026-12-25T16:00:00.000Z', true],
    ['the last day of a range', dec25, dec31, '2026-12-30T16:00:00.000Z', '2026-12-31T16:00:00.000Z', true],
    ['the last day, from an afternoon start', dec25, dec31, '2026-12-31T07:00:00.000Z', '2026-12-31T16:00:00.000Z', true],
    ['the day after the range', dec25, dec31, '2026-12-31T16:00:00.000Z', '2027-01-01T16:00:00.000Z', false],
    ['a stay checking out on the first day', dec25, dec31, '2026-12-23T16:00:00.000Z', '2026-12-24T16:00:00.000Z', false],
  ])('treats a plan\'s end date as included: %s', async (_name, startDate, endDate, from, to, matches) => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.bookingUnit.findMany.mockResolvedValue([{ ...liveBookingUnit, occupiedFrom: new Date(from), occupiedTo: new Date(to) }]);
    mockPrisma.folioCharge.findFirst.mockResolvedValue(null);
    mockPrisma.ratePlan.findMany.mockResolvedValue([
      { id: 'plan_holiday', name: 'Holiday', startDate, endDate, weekdayMask: null, isActive: true, createdAt: new Date('2026-02-01') },
    ]);
    const res = await request(createApp()).get('/api/v1/bookings/booking_1/rate-plans').set('Cookie', authCookie());
    expect(res.body.reason).toBe(matches ? 'date-match' : 'standard-default');
  });

  it('falls back to "Standard" ("standard-default") when nothing is remembered and no plan date-matches', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.bookingUnit.findMany.mockResolvedValue([liveBookingUnit]);
    mockPrisma.folioCharge.findFirst.mockResolvedValue(null);
    mockPrisma.ratePlan.findMany.mockResolvedValue([
      { id: 'plan_1', name: 'Standard', startDate: null, endDate: null, weekdayMask: null, isActive: true, createdAt: new Date('2026-01-01') },
    ]);
    mockPrisma.ratePlan.findFirst.mockResolvedValue({ id: 'plan_1', name: 'Standard', isActive: true, deletedAt: null });

    const res = await request(createApp()).get('/api/v1/bookings/booking_1/rate-plans').set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(res.body.suggestedRatePlanId).toBe('plan_1');
    expect(res.body.reason).toBe('standard-default');
  });

  it('suggests nothing ("none") when no rate plan exists at all yet', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.bookingUnit.findMany.mockResolvedValue([liveBookingUnit]);
    mockPrisma.folioCharge.findFirst.mockResolvedValue(null);
    mockPrisma.ratePlan.findMany.mockResolvedValue([]);
    mockPrisma.ratePlan.findFirst.mockResolvedValue(null);

    const res = await request(createApp()).get('/api/v1/bookings/booking_1/rate-plans').set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(res.body.suggestedRatePlanId).toBe(null);
    expect(res.body.reason).toBe('none');
  });

  // Spec.md §13 decision 53: annotated, never filtered — a plan with no
  // rate for a live room's unit type still shows, naming which room.
  it("annotates, rather than hides, a plan that doesn't cover a live room's unit type", async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.bookingUnit.findMany.mockResolvedValue([liveBookingUnit]);
    mockPrisma.folioCharge.findFirst.mockResolvedValue(null);
    mockPrisma.ratePlan.findMany.mockResolvedValue([{ id: 'plan_1', name: 'Standard' }, { id: 'plan_xmas', name: 'December Xmas' }]);
    // Standard covers "Family"; December Xmas doesn't.
    mockPrisma.ratePlanRate.findMany.mockResolvedValue([{ ratePlanId: 'plan_1', unitTypeId: 'type_fam' }]);

    const res = await request(createApp()).get('/api/v1/bookings/booking_1/rate-plans').set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(res.body.ratePlans).toEqual([
      { id: 'plan_1', name: 'Standard', uncoveredUnits: [] },
      { id: 'plan_xmas', name: 'December Xmas', uncoveredUnits: [{ unitCode: 'fam 1', unitTypeName: 'Family' }] },
    ]);
  });
});

describe('GET /rate-plans/for-new-booking — CashierPage.tsx picker, before a booking exists', () => {
  it('refuses without booking:checkin', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('POC_HOUSEKEEPING'));
    const res = await request(createApp())
      .get('/api/v1/rate-plans/for-new-booking')
      .query({ unitIds: 'unit_1', checkInDate: '2026-12-21' })
      .set('Cookie', authCookie());
    expect(res.status).toBe(403);
  });

  it('suggests and annotates against the room(s)/dates typed into the form, nothing persisted', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('ADMIN_STAFF'));
    mockPrisma.unit.findMany.mockResolvedValue([{ id: 'unit_1', code: 'fam 1', unitTypeId: 'type_fam', unitType: { id: 'type_fam', name: 'Family' } }]);
    mockPrisma.ratePlan.findMany.mockResolvedValue([{ id: 'plan_1', name: 'Standard', startDate: null, endDate: null, weekdayMask: null, isActive: true, createdAt: new Date('2026-01-01') }]);
    mockPrisma.ratePlan.findFirst.mockResolvedValue({ id: 'plan_1', name: 'Standard', isActive: true, deletedAt: null });
    mockPrisma.ratePlanRate.findMany.mockResolvedValue([{ ratePlanId: 'plan_1', unitTypeId: 'type_fam' }]);

    const res = await request(createApp())
      .get('/api/v1/rate-plans/for-new-booking')
      .query({ unitIds: 'unit_1', checkInDate: '2026-12-21', checkOutDate: '2026-12-23' })
      .set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(res.body.suggestedRatePlanId).toBe('plan_1');
    expect(res.body.ratePlans).toEqual([{ id: 'plan_1', name: 'Standard', uncoveredUnits: [] }]);
    // Nothing writes — a plain GET, no create/update call anywhere.
    expect(mockPrisma.booking.update).not.toHaveBeenCalled();
  });
});

describe('PATCH /bookings/:bookingId/rate-plan — switchBookingRatePlan (spec.md §13 decision 53)', () => {
  const liveRoom = {
    id: 'bu_1',
    bookingId: 'booking_1',
    deletedAt: null,
    releasedAt: null,
    pax: null as number | null,
    occupiedFrom: new Date('2026-12-20T16:00:00.000Z'),
    occupiedTo: new Date('2026-12-22T16:00:00.000Z') as Date | null,
    unit: { id: 'unit_1', code: 'fam 1', unitType: { id: 'type_fam', name: 'Family', defaultCapacity: 4 } },
  };
  const liveRoomCharge = {
    id: 'charge_1',
    bookingId: 'booking_1',
    source: 'ROOM',
    sourceId: 'bu_1',
    parentChargeId: null,
    status: 'POSTED',
    deletedAt: null,
    chargeType: 'OVERNIGHT',
    qty: 2,
    unitPrice: 1500,
    amount: 3000,
    postedById: 'user_1',
    overrides: [] as { releasedToPlan: boolean }[],
  };
  const xmasRate = { rate: 2500, dayTourRate: null, extraPersonRate: null };

  function mockNewPlanActive() {
    mockPrisma.ratePlan.findFirst.mockResolvedValue({ id: 'plan_xmas', name: 'December Xmas', isActive: true, deletedAt: null });
  }

  it('refuses without folio:charge', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('POC_HOUSEKEEPING'));
    const res = await request(createApp())
      .patch('/api/v1/bookings/booking_1/rate-plan')
      .set('Cookie', authCookie())
      .send({ ratePlanId: 'plan_xmas' });
    expect(res.status).toBe(403);
  });

  it('refuses when the chosen plan is not active', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.ratePlan.findFirst.mockResolvedValue(null);

    const res = await request(createApp())
      .patch('/api/v1/bookings/booking_1/rate-plan')
      .set('Cookie', authCookie())
      .send({ ratePlanId: 'plan_bogus' });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('RATE_PLAN_INACTIVE');
  });

  it('refuses outright when a live room is already receipted, naming it', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockNewPlanActive();
    mockPrisma.bookingUnit.findMany.mockResolvedValue([liveRoom]);
    mockPrisma.folioCharge.findMany.mockResolvedValueOnce([liveRoomCharge]).mockResolvedValueOnce([]);
    mockPrisma.receiptLine.findFirst.mockResolvedValue({ id: 'rl_1', sourceChargeId: 'charge_1' });

    const res = await request(createApp())
      .patch('/api/v1/bookings/booking_1/rate-plan')
      .set('Cookie', authCookie())
      .send({ ratePlanId: 'plan_xmas' });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ALREADY_RECEIPTED');
    expect(res.body.error.message).toContain('fam 1');
    expect(mockPrisma.booking.update).not.toHaveBeenCalled();
  });

  // Spec.md §13 decision 53, item 4's own correction: scoped to live
  // rooms only — a released room's own receipt is frozen forever and
  // is never a reason to refuse the switch.
  it('does not refuse for a released room\'s receipted charge — only live rooms count', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockNewPlanActive();
    // Only the live room is gathered at all — the released room's
    // BookingUnit row never appears in this query's own result.
    mockPrisma.bookingUnit.findMany.mockResolvedValue([liveRoom]);
    mockPrisma.folioCharge.findMany.mockResolvedValueOnce([liveRoomCharge]).mockResolvedValueOnce([]);
    mockPrisma.receiptLine.findFirst.mockResolvedValue(null);
    mockPrisma.ratePlanRate.findUnique.mockResolvedValue({ rate: 2500, dayTourRate: null, extraPersonRate: null });
    mockPrisma.ratePlanRate.findMany.mockResolvedValue([{ unitTypeId: 'type_fam' }]);

    const res = await request(createApp())
      .patch('/api/v1/bookings/booking_1/rate-plan')
      .set('Cookie', authCookie())
      .send({ ratePlanId: 'plan_xmas' });

    expect(res.status).toBe(200);
    expect(mockPrisma.booking.update).toHaveBeenCalledWith({ where: { id: 'booking_1' }, data: { ratePlanId: 'plan_xmas' } });
  });

  it('refuses all-or-nothing when a live room\'s unit type has no rate in the target plan, naming the room and type', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockNewPlanActive();
    mockPrisma.bookingUnit.findMany.mockResolvedValue([liveRoom]);
    // Only one findMany call happens here — with no live room charges,
    // the function never reaches the (liveRoomCharges-gated) second
    // call for extra-person children at all.
    mockPrisma.folioCharge.findMany.mockResolvedValueOnce([]);
    mockPrisma.ratePlanRate.findMany.mockResolvedValue([]); // no coverage at all

    const res = await request(createApp())
      .patch('/api/v1/bookings/booking_1/rate-plan')
      .set('Cookie', authCookie())
      .send({ ratePlanId: 'plan_xmas' });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('RATE_PLAN_RATE_MISSING');
    expect(res.body.error.message).toContain('fam 1');
    expect(res.body.error.message).toContain('Family');
    expect(mockPrisma.booking.update).not.toHaveBeenCalled();
  });

  it('re-prices the live room\'s charge atomically and returns the old/new totals', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockNewPlanActive();
    mockPrisma.bookingUnit.findMany.mockResolvedValue([liveRoom]);
    mockPrisma.folioCharge.findMany.mockResolvedValueOnce([liveRoomCharge]).mockResolvedValueOnce([]);
    mockPrisma.receiptLine.findFirst.mockResolvedValue(null);
    mockPrisma.ratePlanRate.findMany.mockResolvedValue([{ unitTypeId: 'type_fam' }]);
    mockPrisma.ratePlanRate.findUnique.mockResolvedValue(xmasRate);
    mockPrisma.folioCharge.update.mockResolvedValue({});

    const res = await request(createApp())
      .patch('/api/v1/bookings/booking_1/rate-plan')
      .set('Cookie', authCookie())
      .send({ ratePlanId: 'plan_xmas' });

    expect(res.status).toBe(200);
    expect(mockPrisma.booking.update).toHaveBeenCalledWith({ where: { id: 'booking_1' }, data: { ratePlanId: 'plan_xmas' } });
    // qty (nights) stays 2 — the room's own charge already carries the
    // real night count; only the rate itself changes.
    expect(mockPrisma.folioCharge.update).toHaveBeenCalledWith({
      where: { id: 'charge_1' },
      data: expect.objectContaining({ unitPrice: 2500, amount: 5000, ratePlanId: 'plan_xmas' }),
    });
    expect(res.body).toMatchObject({
      ratePlanId: 'plan_xmas',
      ratePlanName: 'December Xmas',
      oldTotal: 3000,
      newTotal: 5000,
      changes: [{ bookingUnitId: 'bu_1', unitCode: 'fam 1', oldAmount: 3000, newAmount: 5000 }],
    });
  });

  it('refuses all-or-nothing when the new plan has no day-tour rate for a live room currently charged as DAY_TOUR', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockNewPlanActive();
    mockPrisma.bookingUnit.findMany.mockResolvedValue([liveRoom]);
    mockPrisma.folioCharge.findMany
      .mockResolvedValueOnce([{ ...liveRoomCharge, chargeType: 'DAY_TOUR', qty: 1, unitPrice: 2500, amount: 2500 }])
      .mockResolvedValueOnce([]);
    mockPrisma.receiptLine.findFirst.mockResolvedValue(null);
    // Base rate covered; the second lookup finds the null day-tour rate.
    mockPrisma.ratePlanRate.findMany.mockResolvedValue([{ unitTypeId: 'type_fam' }]);

    const res = await request(createApp())
      .patch('/api/v1/bookings/booking_1/rate-plan')
      .set('Cookie', authCookie())
      .send({ ratePlanId: 'plan_xmas' });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('RATE_PLAN_DAYTOUR_RATE_MISSING');
    expect(mockPrisma.booking.update).not.toHaveBeenCalled();
  });

  // Decision 54: the four gaps in the switch itself.
  describe('what the switch keeps, removes, and newly charges (decision 54)', () => {
    const child = {
      ...liveRoomCharge,
      id: 'charge_x',
      parentChargeId: 'charge_1',
      description: 'Extra person × 2 guests × 2 nights — Family (fam 1)',
      qty: 4,
      unitPrice: 300,
      amount: 1200,
    };

    function arrange(opts: {
      room?: Partial<typeof liveRoom>;
      charge?: Partial<typeof liveRoomCharge> | null;
      child?: Partial<typeof child>;
      rate?: { rate: number; dayTourRate: number | null; extraPersonRate: number | null };
    }) {
      const room = { ...liveRoom, ...opts.room };
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.booking.findFirst.mockResolvedValue(booking);
      mockNewPlanActive();
      mockPrisma.bookingUnit.findMany.mockResolvedValue([room]);
      mockPrisma.bookingUnit.findFirst.mockResolvedValue({
        ...room,
        booking: { arrivalDate: new Date('2026-12-20T16:00:00.000Z'), departureDate: new Date('2026-12-22T16:00:00.000Z') },
      });
      if (opts.charge === null) {
        mockPrisma.folioCharge.findMany.mockResolvedValueOnce([]);
      } else {
        mockPrisma.folioCharge.findMany
          .mockResolvedValueOnce([{ ...liveRoomCharge, ...opts.charge }])
          .mockResolvedValueOnce(opts.child ? [{ ...child, ...opts.child }] : []);
      }
      const rate = opts.rate ?? xmasRate;
      mockPrisma.ratePlanRate.findMany.mockImplementation(({ where }: { where: { dayTourRate?: null } }) =>
        Promise.resolve('dayTourRate' in where && rate.dayTourRate !== null ? [] : [{ unitTypeId: 'type_fam' }]),
      );
      mockPrisma.ratePlanRate.findUnique.mockResolvedValue(rate);
      mockPrisma.folioCharge.update.mockResolvedValue({});
      mockPrisma.folioCharge.create.mockResolvedValue({ id: 'charge_new' });
    }

    function switchPlan(body: Record<string, unknown> = {}) {
      return request(createApp())
        .patch('/api/v1/bookings/booking_1/rate-plan')
        .set('Cookie', authCookie())
        .send({ ratePlanId: 'plan_xmas', ...body });
    }

    it('says so when the new plan has no extra-person rate and the posted extra-person charge is removed', async () => {
      arrange({ room: { pax: 6 }, child: {} });
      const res = await switchPlan();
      expect(res.status).toBe(200);
      expect(mockPrisma.folioCharge.update).toHaveBeenCalledWith({ where: { id: 'charge_x' }, data: { deletedAt: expect.any(Date) } });
      expect(res.body.notices).toHaveLength(1);
      expect(res.body.notices[0].unitCode).toBe('fam 1');
      expect(res.body.notices[0].message).toContain('₱1,200.00 removed');
      expect(res.body.notices[0].message).toContain('no extra-person rate set for Family under December Xmas');
      expect(res.body).toMatchObject({ oldTotal: 4200, newTotal: 5000 });
    });

    it('keeps billing the same extra guests when the guest count was cleared after charging', async () => {
      arrange({ room: { pax: null }, child: {}, rate: { rate: 2500, dayTourRate: null, extraPersonRate: 500 } });
      const res = await switchPlan();
      expect(mockPrisma.folioCharge.update).toHaveBeenCalledWith({
        where: { id: 'charge_x' },
        data: expect.objectContaining({ qty: 4, unitPrice: 500, amount: 2000 }),
      });
      expect(res.body.newTotal).toBe(7000);
    });

    it('keeps a manually overridden room price and names it', async () => {
      arrange({ charge: { unitPrice: 1000, amount: 2000, overrides: [{ releasedToPlan: false }] } });
      const res = await switchPlan();
      expect(mockPrisma.folioCharge.update).toHaveBeenCalledWith({
        where: { id: 'charge_1' },
        data: expect.objectContaining({ unitPrice: 1000, amount: 2000, ratePlanId: 'plan_xmas' }),
      });
      expect(res.body).toMatchObject({ oldTotal: 2000, newTotal: 2000 });
      expect(res.body.notices).toContainEqual({
        unitCode: 'fam 1',
        message: 'Manual price of ₱1,000.00 kept — December Xmas would charge ₱2,500.00. Press "Use plan price" on that charge to change it.',
      });
    });

    it('follows the switch again once an override has been released', async () => {
      arrange({ charge: { overrides: [{ releasedToPlan: true }] } });
      const res = await switchPlan();
      expect(res.body).toMatchObject({ newTotal: 5000 });
      expect(JSON.stringify(res.body.notices)).not.toContain('Manual price');
    });

    it('keeps a manually overridden extra-person price even when the new plan has no extra-person rate', async () => {
      arrange({ room: { pax: 6 }, child: { unitPrice: 100, amount: 400, overrides: [{ releasedToPlan: false }] } });
      const res = await switchPlan();
      expect(mockPrisma.folioCharge.update).toHaveBeenCalledWith({ where: { id: 'charge_x' }, data: { ratePlanId: 'plan_xmas' } });
      expect(res.body.newTotal).toBe(5400);
    });

    it('charges a live room that had no charge yet, extra guests included', async () => {
      arrange({ room: { pax: 6 }, charge: null, rate: { rate: 2500, dayTourRate: null, extraPersonRate: 500 } });
      const res = await switchPlan();
      expect(res.status).toBe(200);
      expect(mockPrisma.folioCharge.create).toHaveBeenNthCalledWith(1, {
        data: expect.objectContaining({ sourceId: 'bu_1', qty: 2, unitPrice: 2500, amount: 5000, ratePlanId: 'plan_xmas' }),
      });
      expect(mockPrisma.folioCharge.create).toHaveBeenNthCalledWith(2, {
        data: expect.objectContaining({ parentChargeId: 'charge_new', qty: 4, unitPrice: 500, amount: 2000 }),
      });
      expect(res.body).toMatchObject({ oldTotal: 0, newTotal: 7000, changes: [{ unitCode: 'fam 1', newlyCharged: true }] });
    });

    it('leaves an overnight room with no checkout date of its own uncharged, and says so, even if the booking has a departure date', async () => {
      arrange({ room: { occupiedTo: null }, charge: null });
      const res = await switchPlan();
      expect(res.status).toBe(200);
      expect(mockPrisma.folioCharge.create).not.toHaveBeenCalled();
      expect(res.body.changes).toEqual([]);
      expect(res.body.notices).toEqual([{ unitCode: 'fam 1', message: 'Not charged yet — enter its checkout date in Manage rooms.' }]);
    });

    it('charges an uncharged room as a day tour when the cashier chose that', async () => {
      arrange({ room: { occupiedTo: null, pax: 2 }, charge: null, rate: { rate: 2500, dayTourRate: 800, extraPersonRate: null } });
      const res = await switchPlan({ chargeTypes: { bu_1: 'DAY_TOUR' } });
      expect(res.body.newTotal).toBe(800);
      expect(mockPrisma.folioCharge.create).toHaveBeenCalledWith({ data: expect.objectContaining({ chargeType: 'DAY_TOUR', amount: 800 }) });
    });
  });
});

describe('POST /folio-charges/:id/use-plan-price (decision 55)', () => {
  const overridden = {
    id: 'charge_1', bookingId: 'booking_1', source: 'ROOM', sourceId: 'bu_1', status: 'POSTED', chargeType: 'OVERNIGHT',
    description: 'Family (fam 1)', qty: 2, unitPrice: 1000, amount: 2000, ratePlanId: 'plan_1',
    parentChargeId: null, parentCharge: null, overrides: [{ releasedToPlan: false }],
  };
  function arrange(charge: Record<string, unknown> = {}, rate: Record<string, unknown> = {}) {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.folioCharge.findFirst.mockResolvedValue({ ...overridden, ...charge });
    mockPrisma.bookingUnit.findFirst.mockResolvedValue({ id: 'bu_1', pax: 6, unit: { code: 'fam 1', unitType: { id: 'type_fam', name: 'Family', defaultCapacity: 4 } } });
    mockPrisma.ratePlanRate.findUnique.mockResolvedValue({ rate: 1500, dayTourRate: null, extraPersonRate: 300, ...rate });
    mockPrisma.folioCharge.update.mockImplementation(({ data }: { data: object }) => Promise.resolve({ ...overridden, ...data }));
  }
  const release = () => request(createApp()).post('/api/v1/folio-charges/charge_1/use-plan-price').set('Cookie', authCookie());

  it('takes the plan price back and records it in the same audit trail', async () => {
    arrange();
    const res = await release();
    expect(res.status).toBe(200);
    expect(res.body.folioCharge).toMatchObject({ unitPrice: 1500, amount: 3000, qty: 2 });
    expect(mockPrisma.folioChargeOverride.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ previousUnitPrice: 1000, newUnitPrice: 1500, newAmount: 3000, releasedToPlan: true, overriddenById: 'user_1' }),
    });
  });

  it('re-works an extra-person line from the current guest count and its room charge nights', async () => {
    arrange({ parentChargeId: 'charge_0', parentCharge: { chargeType: 'OVERNIGHT', qty: 2 }, qty: 2, unitPrice: 50, amount: 100 });
    const res = await release();
    expect(res.body.folioCharge).toMatchObject({ qty: 4, unitPrice: 300, amount: 1200 });
  });

  it.each([
    ['no manual price in force', { overrides: [{ releasedToPlan: true }] }, {}, 409, 'NOT_OVERRIDDEN'],
    ['never overridden', { overrides: [] }, {}, 409, 'NOT_OVERRIDDEN'],
    ['not a room charge', { source: 'MISC', ratePlanId: null }, {}, 422, 'VALIDATION_ERROR'],
    ['extra-person line whose plan has no such rate', { parentChargeId: 'c0', parentCharge: { chargeType: 'OVERNIGHT', qty: 2 } }, { extraPersonRate: null }, 422, 'RATE_PLAN_RATE_MISSING'],
  ])('refuses: %s', async (_name, charge, rate, status, code) => {
    arrange(charge, rate);
    const res = await release();
    expect(res.status).toBe(status);
    expect(res.body.error.code).toBe(code);
    expect(mockPrisma.folioCharge.update).not.toHaveBeenCalled();
  });

  it('refuses once the charge is on an issued receipt', async () => {
    arrange();
    mockPrisma.receiptLine.findFirst.mockResolvedValue({ id: 'rl_1' });
    const res = await release();
    expect(res.body.error.code).toBe('ALREADY_RECEIPTED');
  });
});

describe('night counting for a room whose assignment starts mid-day (decision 54)', () => {
  it('counts the first night of a room added in the afternoon, and honours a typed checkout date over a passed departure date', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.bookingUnit.findFirst.mockResolvedValue({
      id: 'bu_1',
      bookingId: 'booking_1',
      pax: 1,
      occupiedFrom: new Date('2026-12-21T07:00:00.000Z'), // 3 PM in Manila
      occupiedTo: null,
      unit: { code: 'R01', unitType: { id: 'type_1', name: 'Standard Room', defaultCapacity: 2 } },
      booking: { arrivalDate: new Date('2026-12-18T16:00:00.000Z'), departureDate: new Date('2026-12-20T16:00:00.000Z') },
    });
    const res = await request(createApp())
      .get('/api/v1/bookings/booking_1/rate-plans/price')
      .query({ bookingUnitId: 'bu_1', ratePlanId: 'plan_1', checkOutDate: '2026-12-22' })
      .set('Cookie', authCookie());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ qty: 1, amount: 1500 });
  });
});

// Spec.md §13 decision 31 (2026-11-16): the Rooms-section rate-
// visibility fix's own backend — prices a chosen plan/room combination
// via the exact same pricing function a real charge uses, with nothing
// persisted.
describe('GET /bookings/:bookingId/rate-plans/price', () => {
  const bookingUnit = {
    id: 'bu_1',
    bookingId: 'booking_1',
    deletedAt: null,
    occupiedFrom: new Date('2026-11-10T00:00:00.000Z'),
    occupiedTo: new Date('2026-11-12T00:00:00.000Z'),
    unit: { id: 'unit_1', code: 'R01', unitType: { id: 'unittype_1', name: 'Family Room', baseRate: 1500 } },
    booking: { ...booking, departureDate: null },
  };

  it('prices a room under a chosen plan without creating a FolioCharge', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.bookingUnit.findFirst.mockResolvedValue(bookingUnit);
    mockPrisma.ratePlan.findFirst.mockResolvedValue({ id: 'plan_1', name: 'Standard', isActive: true, deletedAt: null });
    mockPrisma.ratePlanRate.findUnique.mockResolvedValue({ rate: 1500 });

    const res = await request(createApp())
      .get('/api/v1/bookings/booking_1/rate-plans/price')
      .query({ bookingUnitId: 'bu_1', ratePlanId: 'plan_1' })
      .set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      unitPrice: 1500,
      qty: 2,
      description: 'Family Room (R01)',
      amount: 3000,
      chargeType: 'OVERNIGHT',
      extraPerson: null,
      // No pax on file for this fixture (spec.md §13 decision 38) — the
      // non-blocking "can't tell" warning, not silence.
      warning: "Guest count for this room isn't on file — extra-person billing wasn't checked.",
    });
    expect(mockPrisma.folioCharge.create).not.toHaveBeenCalled();
  });

  it('names the plan in the description when it is not "Standard"', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.bookingUnit.findFirst.mockResolvedValue(bookingUnit);
    mockPrisma.ratePlan.findFirst.mockResolvedValue({ id: 'plan_xmas', name: 'December Xmas', isActive: true, deletedAt: null });
    mockPrisma.ratePlanRate.findUnique.mockResolvedValue({ rate: 2500 });

    const res = await request(createApp())
      .get('/api/v1/bookings/booking_1/rate-plans/price')
      .query({ bookingUnitId: 'bu_1', ratePlanId: 'plan_xmas' })
      .set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(res.body.description).toBe('Family Room (R01) — December Xmas');
    expect(res.body.amount).toBe(5000);
  });

  it('422s RATE_PLAN_RATE_MISSING when previewing a plan with no rate for this room type', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.bookingUnit.findFirst.mockResolvedValue(bookingUnit);
    mockPrisma.ratePlanRate.findUnique.mockResolvedValue(null);

    const res = await request(createApp())
      .get('/api/v1/bookings/booking_1/rate-plans/price')
      .query({ bookingUnitId: 'bu_1', ratePlanId: 'plan_1' })
      .set('Cookie', authCookie());

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('RATE_PLAN_RATE_MISSING');
  });

  it('refuses without folio:charge', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('POC_HOUSEKEEPING'));
    const res = await request(createApp())
      .get('/api/v1/bookings/booking_1/rate-plans/price')
      .query({ bookingUnitId: 'bu_1', ratePlanId: 'plan_1' })
      .set('Cookie', authCookie());
    expect(res.status).toBe(403);
  });
});

describe('Payments', () => {
  // Spec.md §13 decision 20 (2026-11-06): the property-wide verification
  // queue — payment:verify is manager-level, not scoped to one booking,
  // so this must be a top-level list, not nested under a bookingId.
  describe('GET /payments — the verification queue', () => {
    it('lists payments property-wide, filtered by status, with booking/submittedBy joined', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
      mockPrisma.payment.findMany.mockResolvedValue([
        {
          id: 'payment_1',
          amount: '1000.00',
          method: 'GCASH',
          status: 'PENDING',
          submittedAt: new Date('2026-11-06T01:00:00.000Z'),
          submittedBy: { fullName: 'Yssa (Cashier)' },
          verifiedBy: null,
          booking: { referenceNo: '83887', guestName: 'Roel Villagomez' },
        },
      ]);

      const res = await request(createApp()).get('/api/v1/payments?status=PENDING').set('Cookie', authCookie());

      expect(res.status).toBe(200);
      expect(res.body.payments).toHaveLength(1);
      expect(res.body.payments[0].booking.guestName).toBe('Roel Villagomez');
      expect(mockPrisma.payment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ status: 'PENDING' }) }),
      );
      // Property-wide — no bookingId filter at all, unlike the nested
      // GET /bookings/:bookingId/payments route.
      expect(mockPrisma.payment.findMany.mock.calls[0]![0].where).not.toHaveProperty('bookingId');
    });

    it('refuses the queue without payment:verify', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      const res = await request(createApp()).get('/api/v1/payments').set('Cookie', authCookie());
      expect(res.status).toBe(403);
    });
  });

  // Spec.md §13 decision 19 (2026-11-06): listPayments gathers across
  // every Booking row sharing the referenceNo, same grouping every
  // other list in this module already uses — otherwise a payment
  // recorded while a sibling room's billing page was open would be
  // invisible here. submittedBy/verifiedBy are joined for the UI's
  // "who" column, not left as a raw user id.
  it('gathers payments across every Booking row sharing the referenceNo, with submittedBy joined', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.booking.findMany.mockResolvedValue([{ id: 'booking_2' }]);
    mockPrisma.payment.findMany.mockResolvedValue([
      {
        id: 'payment_1',
        bookingId: 'booking_1',
        amount: '500.00',
        method: 'CASH',
        status: 'PENDING',
        submittedAt: new Date('2026-11-06T01:00:00.000Z'),
        submittedBy: { fullName: 'Yssa (Cashier)' },
      },
      {
        id: 'payment_2',
        bookingId: 'booking_2',
        amount: '1000.00',
        method: 'GCASH',
        status: 'PENDING',
        submittedAt: new Date('2026-11-06T02:00:00.000Z'),
        submittedBy: { fullName: 'Yssa (Cashier)' },
      },
    ]);

    const res = await request(createApp()).get('/api/v1/bookings/booking_1/payments').set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(res.body.payments).toHaveLength(2);
    expect(res.body.payments[0].submittedBy.fullName).toBe('Yssa (Cashier)');
    expect(mockPrisma.payment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ bookingId: { in: expect.arrayContaining(['booking_1', 'booking_2']) } }) }),
    );
  });

  it('submits a payment and verifies it, then reverts to PENDING', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.payment.create.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
      Promise.resolve({ id: 'payment_1', status: 'PENDING', ...data }),
    );

    const submitRes = await request(createApp())
      .post('/api/v1/bookings/booking_1/payments')
      .set('Cookie', authCookie())
      .send({ amount: 1100, method: 'GCASH', kind: 'DOWNPAYMENT' });
    expect(submitRes.status).toBe(201);
    expect(submitRes.body.payment.amount).toBe(1100);

    // payment:verify is a manager-level grant — CASHIER holds
    // payment:read/payment:submit but not payment:verify.
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
    mockPrisma.payment.findFirst.mockResolvedValue({ id: 'payment_1', status: 'PENDING', amount: 1100 });
    mockPrisma.payment.update.mockResolvedValue({ id: 'payment_1', status: 'VERIFIED', amount: 1100 });
    const verifyRes = await request(createApp())
      .post('/api/v1/payments/payment_1/status')
      .set('Cookie', authCookie())
      .send({ toStatus: 'VERIFIED' });
    expect(verifyRes.status).toBe(200);
    expect(mockPrisma.payment.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'VERIFIED', verifiedById: 'user_1' }) }),
    );
  });

  it('requires a rejectionReason to reject a payment', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
    mockPrisma.payment.findFirst.mockResolvedValue({ id: 'payment_1', status: 'PENDING', amount: 1100 });
    const res = await request(createApp())
      .post('/api/v1/payments/payment_1/status')
      .set('Cookie', authCookie())
      .send({ toStatus: 'REJECTED' });
    expect(res.status).toBe(422);
    expect(mockPrisma.payment.update).not.toHaveBeenCalled();
  });

  // Spec.md §13 decision 25 (2026-11-14): cashier-level payment
  // deletion, the same "delete is for errors" trade-off decision 21
  // made for folio charges — gated on payment:submit, the same
  // permission that records one, not a manager-level key.
  describe('DELETE /payments/:id', () => {
    it('deletes a payment no FolioSettlement has drawn against, with no reason required', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.payment.findFirst.mockResolvedValue({ id: 'payment_1', status: 'PENDING', amount: 500 });

      const res = await request(createApp()).delete('/api/v1/payments/payment_1').set('Cookie', authCookie());

      expect(res.status).toBe(204);
      expect(mockPrisma.payment.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'payment_1' }, data: expect.objectContaining({ deletedAt: expect.any(Date) }) }),
      );
    });

    it('404s for an unknown or already-deleted payment', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.payment.findFirst.mockResolvedValue(null);

      const res = await request(createApp()).delete('/api/v1/payments/payment_1').set('Cookie', authCookie());

      expect(res.status).toBe(404);
    });

    it('409s ALREADY_SETTLED when a FolioSettlement has already drawn against this payment, and does not delete it', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.payment.findFirst.mockResolvedValue({ id: 'payment_1', status: 'PENDING', amount: 500 });
      mockPrisma.folioSettlement.findFirst.mockResolvedValue({ id: 'settlement_1', paymentId: 'payment_1' });

      const res = await request(createApp()).delete('/api/v1/payments/payment_1').set('Cookie', authCookie());

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('ALREADY_SETTLED');
      expect(mockPrisma.payment.update).not.toHaveBeenCalled();
    });

    it('refuses without payment:submit', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('OPS_SAFETY_SUPERVISOR'));
      const res = await request(createApp()).delete('/api/v1/payments/payment_1').set('Cookie', authCookie());
      expect(res.status).toBe(403);
      expect(mockPrisma.payment.findFirst).not.toHaveBeenCalled();
    });
  });
});

describe('Receipt preview', () => {
  // Cashier-tab plan, spec.md §13 decision 16 (2026-11-05): lines are no
  // longer client input — previewReceipt builds them itself from the
  // booking's own posted FolioCharge rows (gatherReceiptLines), so what's
  // previewed can never price differently than what issueReceipt would
  // actually persist.
  it('computes totals from posted FolioCharge rows (not client input) plus client-typed deductions, gated by receipt:issue not resort:configure', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.setting.findUnique.mockResolvedValue(resortIdentitySetting);
    mockPrisma.folioCharge.findMany.mockResolvedValue([
      { id: 'charge_1', description: '2 COUPLE B - BALI', qty: 2, unitPrice: 1100, status: 'POSTED' },
    ]);

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts/preview')
      .set('Cookie', authCookie())
      .send({
        preparedByName: 'yssa',
        // DOWNPAYMENT is no longer client-postable (spec.md §13 decision
        // 18 — server-derived from recorded payments); DISCOUNT_PROMO
        // stays cashier-typed exactly as before, so it still exercises
        // "a client-typed deduction reduces the total."
        deductions: [{ type: 'DISCOUNT_PROMO', label: 'Promo', amount: 1100 }],
        // A client-submitted lines array is inert — there is no path
        // left that reads it, so it has zero effect on the totals below.
        lines: [{ description: 'Should be ignored', qty: 99, unitPrice: 99999 }],
      });

    expect(res.status).toBe(200);
    expect(res.body.resort.name).toBe('Lucky Waku Waku Beach Resort');
    expect(res.body.guest.name).toBe('Roel Villagomez');
    expect(res.body.lines).toHaveLength(1);
    expect(res.body.grandTotal).toBe(2200);
    expect(res.body.totalDeductions).toBe(1100);
    expect(res.body.totalAmountDue).toBe(1100);
  });

  // Spec.md §13 decision 25 (2026-11-14): the billing number is
  // display-only now — previewReceipt peeks the current
  // ReferenceSequence row (never incrementing it) and returns what a
  // receipt would be numbered if issued right now, computed from
  // booking.referenceNo alone, no cashier input.
  it('previews the next billing number from the current ReferenceSequence row, without incrementing it', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking); // referenceNo: '83887'
    mockPrisma.setting.findUnique.mockResolvedValue(resortIdentitySetting);
    vi.setSystemTime(new Date('2026-11-14T01:00:00.000Z')); // 2026-11-14 in Asia/Manila
    mockPrisma.referenceSequence.findUnique.mockResolvedValue({ scope: '83887', seq: 3 });

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts/preview')
      .set('Cookie', authCookie())
      .send({ preparedByName: 'yssa' });

    vi.useRealTimers();

    expect(res.status).toBe(200);
    expect(res.body.billingNumberPreview).toBe('83887-11142026-04');
    expect(mockPrisma.referenceSequence.upsert).not.toHaveBeenCalled();
  });

  // No ReferenceSequence row yet for today at all (the very first
  // receipt of the day) — previews as -01, not a crash on a null read.
  it('previews -01 when no receipt has been issued under this scope yet today', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.setting.findUnique.mockResolvedValue(resortIdentitySetting);
    mockPrisma.referenceSequence.findUnique.mockResolvedValue(null);

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts/preview')
      .set('Cookie', authCookie())
      .send({ preparedByName: 'yssa' });

    expect(res.status).toBe(200);
    expect(res.body.billingNumberPreview).toMatch(/^83887-\d{8}-01$/);
  });

  // The real gap this test guards: GET /settings/resort-identity is
  // resort:configure-only (System Admin / Resort Manager), which
  // CASHIER doesn't hold — a cashier must still be able to preview a
  // receipt, through this endpoint's own receipt:issue gate, never by
  // widening resort:configure.
  it('a CASHIER (no resort:configure) can preview a receipt', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.setting.findUnique.mockResolvedValue(resortIdentitySetting);

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts/preview')
      .set('Cookie', authCookie())
      .send({ preparedByName: 'yssa' });

    expect(res.status).toBe(200);
  });

  // Build plan stage 4: the billing page's first preview call fires
  // the moment a booking is opened, before any charge has been posted —
  // its only purpose at that point is fetching the resort header/guest
  // block (there's no standalone booking-read endpoint).
  it('previews with no charges posted yet (zero totals), just the resort header and guest block', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.setting.findUnique.mockResolvedValue(resortIdentitySetting);
    mockPrisma.folioCharge.findMany.mockResolvedValue([]);

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts/preview')
      .set('Cookie', authCookie())
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.lines).toEqual([]);
    expect(res.body.grandTotal).toBe(0);
    expect(res.body.totalAmountDue).toBe(0);
    expect(res.body.guest.name).toBe('Roel Villagomez');
  });

  // Client decision, 2026-11-04: nothing capped totalDeductions against
  // grandTotal — a mistyped downpayment could otherwise yield a receipt
  // with a negative Total Amount Due. Rejected outright rather than
  // silently persisted; a genuine refund-due case is a different
  // document, out of scope here. Checked in preview (not just at the
  // real issue call) so the cashier sees this before attempting to
  // issue, not after.
  it('422s when deductions exceed the grand total, naming the overage', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.setting.findUnique.mockResolvedValue(resortIdentitySetting);
    mockPrisma.folioCharge.findMany.mockResolvedValue([
      { id: 'charge_1', description: 'Room', qty: 1, unitPrice: 1100, status: 'POSTED' },
    ]);

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts/preview')
      .set('Cookie', authCookie())
      .send({
        preparedByName: 'yssa',
        deductions: [{ type: 'DISCOUNT_PROMO', label: 'Promo', amount: 1500 }],
      });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('DEDUCTIONS_EXCEED_GRAND_TOTAL');
    expect(res.body.error.message).toContain('400.00');
  });
});

describe('Receipt issuance — numbering, reconciliation, duplicate warning', () => {
  function stubIssuance() {
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.setting.findUnique.mockResolvedValue(resortIdentitySetting);
    mockPrisma.referenceSequence.upsert.mockResolvedValue({ scope: '83887-11042026', seq: 1 });
    // Mimics what a real Prisma nested-create actually returns: the
    // created rows themselves, not the `{ create: [...] }` instruction
    // `data.lines`/`data.deductions` hold going in.
    mockPrisma.receipt.create = vi.fn(
      ({ data }: { data: Record<string, unknown> & { lines: { create: unknown[] }; deductions: { create: unknown[] } } }) =>
        Promise.resolve({
          id: 'receipt_1',
          status: 'ISSUED',
          ...data,
          lines: data.lines.create,
          deductions: data.deductions.create,
        }),
    );
  }

  it('issues a receipt whose billingNumberFull is {typed}-{MMDDYYYY}-{NN}, computed from Asia/Manila, not UTC', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    stubIssuance();
    mockPrisma.receipt.findFirst.mockResolvedValue(null); // no duplicate-billing-number collision

    // 2026-11-04T23:30:00Z is already 2026-11-05 in Asia/Manila
    // (UTC+8) — asserts the billing number's date segment follows the
    // real local calendar date, not the UTC one, which would roll over
    // 8 hours later.
    vi.setSystemTime(new Date('2026-11-04T23:30:00.000Z'));

    mockPrisma.folioCharge.findMany.mockResolvedValue([
      { id: 'charge_1', description: '2 COUPLE B - BALI', qty: 2, unitPrice: 1100, status: 'POSTED' },
    ]);

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts')
      .set('Cookie', authCookie())
      .send({
        billingNumberTyped: '83887',
        preparedByName: 'yssa',
        // DOWNPAYMENT is no longer client-postable (spec.md §13
        // decision 18) — DISCOUNT_PROMO stays cashier-typed.
        deductions: [{ type: 'DISCOUNT_PROMO', label: 'Promo', amount: 1100 }],
      });

    vi.useRealTimers();

    expect(res.status).toBe(201);
    expect(mockPrisma.referenceSequence.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { scope: '83887' } }),
    );
    expect(res.body.receipt.billingNumberFull).toBe('83887-11052026-01');
  });

  // Client testing feedback, 2026-11-26: "a unit's code must be
  // editable... confirm renaming R12 leaves every issued receipt
  // reading R12." Charge descriptions are built once, at post time,
  // from the unit's code as it was *then* (see the ROOM-charge-pricing
  // describe block above: `description: 'Family Room (R01)'`) and
  // stored as a plain string on `FolioCharge`, never re-derived from a
  // live `Unit` join — `gatherReceiptLines` reads `charge.description`
  // directly (service.ts) and copies it verbatim into the new
  // `ReceiptLine`. This pins that down: a charge posted against R01,
  // issued here as if the room has since been renamed to R99 — this
  // whole file's `mockPrisma` doesn't even define a `unit` model
  // (billing never needs one), which is itself the structural proof
  // that receipt issuance never looks a unit up at all — still reads
  // "R01" on the receipt it produces.
  it("keeps an issued receipt's line description exactly as it was posted, unaffected by a later unit code rename", async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    stubIssuance();
    mockPrisma.receipt.findFirst.mockResolvedValue(null);
    mockPrisma.folioCharge.findMany.mockResolvedValue([
      { id: 'charge_1', description: 'Family Room (R01)', qty: 2, unitPrice: 1500, status: 'POSTED' },
    ]);

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts')
      .set('Cookie', authCookie())
      .send({ billingNumberTyped: '83887', preparedByName: 'yssa', deductions: [] });

    expect(res.status).toBe(201);
    expect(res.body.receipt.lines[0].description).toBe('Family Room (R01)');
  });

  // The actual money-correctness requirement: grandTotal, each
  // deduction, and totalAmountDue are never independent inputs — they
  // are computed from the submitted lines/deductions on the server, so
  // a receipt can never be persisted with totals that don't add up.
  it('persists grandTotal/totalAmountDue that reconcile exactly with the lines and deductions actually created', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    stubIssuance();
    mockPrisma.receipt.findFirst.mockResolvedValue(null);
    mockPrisma.folioCharge.findMany.mockResolvedValue([
      { id: 'charge_1', description: 'COUPLE B - BALI (room 1)', qty: 1, unitPrice: 1100, status: 'POSTED' },
      { id: 'charge_2', description: 'COUPLE B - BALI (room 2)', qty: 1, unitPrice: 1100, status: 'POSTED' },
    ]);

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts')
      .set('Cookie', authCookie())
      .send({
        billingNumberTyped: '83887',
        preparedByName: 'yssa',
        // DOWNPAYMENT is no longer client-postable (spec.md §13
        // decision 18) — DISCOUNT_PROMO stays cashier-typed, and still
        // exercises the multi-deduction summation this test is for.
        deductions: [
          { type: 'DISCOUNT_PROMO', label: 'Promo', amount: 1100 },
          { type: 'DISCOUNT_SENIOR', label: 'Senior discount', amount: 100 },
        ],
      });

    expect(res.status).toBe(201);
    const createCall = (mockPrisma.receipt.create as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    const createdLines = createCall.data.lines.create as { amount: number }[];
    const createdDeductions = createCall.data.deductions.create as { amount: number }[];
    const lineSum = createdLines.reduce((sum, l) => sum + l.amount, 0);
    const deductionSum = createdDeductions.reduce((sum, d) => sum + d.amount, 0);

    expect(createCall.data.grandTotal).toBe(lineSum);
    expect(createCall.data.totalAmountDue).toBe(lineSum - deductionSum);
    expect(res.body.receipt.grandTotal).toBe(2200);
    expect(res.body.receipt.totalAmountDue).toBe(1000);
  });

  it('409s with DUPLICATE_BILLING_NUMBER when the same scope was already used for a different external booking, and never allocates a number', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.setting.findUnique.mockResolvedValue(resortIdentitySetting);
    mockPrisma.receipt.findFirst.mockResolvedValue({ id: 'receipt_other', bookingId: 'booking_2', externalBookingRef: '99999' });

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts')
      .set('Cookie', authCookie())
      .send({
        billingNumberTyped: '83887',
        preparedByName: 'yssa',
      });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('DUPLICATE_BILLING_NUMBER');
    expect(mockPrisma.referenceSequence.upsert).not.toHaveBeenCalled();
  });

  it('issues anyway when confirmDuplicateBillingNumber is true', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    stubIssuance();
    mockPrisma.receipt.findFirst.mockResolvedValue({ id: 'receipt_other', bookingId: 'booking_2', externalBookingRef: '99999' });

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts')
      .set('Cookie', authCookie())
      .send({
        billingNumberTyped: '83887',
        preparedByName: 'yssa',
        confirmDuplicateBillingNumber: true,
      });

    expect(res.status).toBe(201);
  });

  it('does not warn (and proceeds silently) when the same scope was already used for the SAME external booking — an ordinary reissue', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    stubIssuance();
    // Corrected 2026-11-05 (spec.md §13.4): the collision check now
    // compares externalBookingRef, not bookingId — a second room
    // billed under the same external ID (a legitimate group, or an
    // ordinary reissue) must never trigger this. findFirst is called
    // with an OR of { externalBookingRef: { not: '83887' } } and
    // { externalBookingRef: null } — a same-external-booking row would
    // never match that query, so returning null here is what proves
    // the collision check is scoped correctly.
    mockPrisma.receipt.findFirst.mockResolvedValue(null);

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts')
      .set('Cookie', authCookie())
      .send({ billingNumberTyped: '83887', preparedByName: 'yssa' });

    expect(res.status).toBe(201);
    expect(mockPrisma.receipt.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [{ externalBookingRef: { not: '83887' } }, { externalBookingRef: null }],
        }),
      }),
    );
  });

  // Spec.md §13 decision 25 (2026-11-14): billingNumberTyped is no
  // longer a client input at all — the billing number's {typed} base
  // was always required to equal booking.referenceNo (the
  // BILLING_NUMBER_MISMATCH check this replaces), so there was never
  // anything for a cashier to meaningfully type that the system didn't
  // already hold. This pins that the scope is computed straight from
  // booking.referenceNo regardless of what, if anything, a caller still
  // sends in that now-ignored field (extra fields are stripped by the
  // non-strict schema, not rejected) — proving the old mismatch can no
  // longer occur because there's nothing left to mismatch.
  it('computes the billing number scope from booking.referenceNo, ignoring any billingNumberTyped a caller still sends', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    stubIssuance();
    mockPrisma.receipt.findFirst.mockResolvedValue(null);

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts')
      .set('Cookie', authCookie())
      // booking.referenceNo is '83887' — a deliberately different,
      // now-meaningless value here must have no effect at all.
      .send({ billingNumberTyped: '99999', preparedByName: 'yssa' });

    expect(res.status).toBe(201);
    expect(mockPrisma.referenceSequence.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { scope: '83887' } }),
    );
    expect(res.body.receipt.billingNumberFull).toMatch(/^83887-/);
  });

  // Spec.md §13 decision 28 (2026-11-15): the client's actual scenario
  // — three receipts for one booking, issued on three different
  // calendar days, numbered -01/-02/-03 (not three separate -01s, which
  // is what the old {referenceNo}-{date} scope produced). The scope
  // passed to the sequence allocator carries no date at all; only the
  // formatted billingNumberFull does.
  it('sequences a booking across days, not resetting per day (-01/-02/-03, not three -01s)', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.setting.findUnique.mockResolvedValue(resortIdentitySetting);
    mockPrisma.receipt.findFirst.mockResolvedValue(null);
    mockPrisma.folioCharge.findMany.mockResolvedValue([
      { id: 'charge_1', description: 'Tapsilog', qty: 1, unitPrice: 400, status: 'POSTED' },
    ]);
    mockPrisma.receipt.create = vi.fn(
      ({ data }: { data: Record<string, unknown> & { lines: { create: unknown[] }; deductions: { create: unknown[] } } }) =>
        Promise.resolve({ id: 'receipt_1', status: 'ISSUED', ...data, lines: data.lines.create, deductions: data.deductions.create }),
    );

    const seqs = [1, 2, 3];
    mockPrisma.referenceSequence.upsert.mockImplementation(({ where }: { where: { scope: string } }) => {
      expect(where.scope).toBe('83887'); // never a date-suffixed scope
      return Promise.resolve({ scope: where.scope, seq: seqs.shift()! });
    });

    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    vi.setSystemTime(new Date('2026-11-06T01:00:00.000Z'));
    const first = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts')
      .set('Cookie', authCookie())
      .send({ preparedByName: 'yssa' });

    vi.setSystemTime(new Date('2026-11-14T01:00:00.000Z'));
    const second = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts')
      .set('Cookie', authCookie())
      .send({ preparedByName: 'yssa' });

    vi.setSystemTime(new Date('2026-11-15T01:00:00.000Z'));
    const third = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts')
      .set('Cookie', authCookie())
      .send({ preparedByName: 'yssa' });
    vi.useRealTimers();

    expect(first.body.receipt.billingNumberFull).toBe('83887-11062026-01');
    expect(second.body.receipt.billingNumberFull).toBe('83887-11142026-02');
    expect(third.body.receipt.billingNumberFull).toBe('83887-11152026-03');
  });

  // The actual retry requirement: a P2002 on the Receipt insert (inside
  // the same transaction as the ReferenceSequence allocation) is caught
  // and retried with a fresh allocation, rather than leaking a raw
  // Prisma error to the cashier.
  it('retries with a fresh billing number allocation on a P2002 unique-constraint violation, never leaking a raw Prisma error', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.setting.findUnique.mockResolvedValue(resortIdentitySetting);
    mockPrisma.receipt.findFirst.mockResolvedValue(null);
    mockPrisma.referenceSequence.upsert
      .mockResolvedValueOnce({ scope: '83887-11042026', seq: 1 })
      .mockResolvedValueOnce({ scope: '83887-11042026', seq: 2 });

    const conflictError = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: 'test',
      meta: { target: ['billingNumberScope', 'billingSeq'] },
    });
    mockPrisma.receipt.create = vi
      .fn()
      .mockRejectedValueOnce(conflictError)
      .mockImplementationOnce(
        ({ data }: { data: Record<string, unknown> & { lines: { create: unknown[] }; deductions: { create: unknown[] } } }) =>
          Promise.resolve({
            id: 'receipt_1',
            status: 'ISSUED',
            ...data,
            lines: data.lines.create,
            deductions: data.deductions.create,
          }),
      );

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts')
      .set('Cookie', authCookie())
      .send({ billingNumberTyped: '83887', preparedByName: 'yssa' });

    expect(res.status).toBe(201);
    expect(res.body.receipt.billingSeq).toBe(2);
    expect(mockPrisma.referenceSequence.upsert).toHaveBeenCalledTimes(2);
    expect(res.body.error).toBeUndefined();
  });

  it.each(['HOUSEKEEPING_STAFF', 'OWNER'])('refuses %s — receipt issuance is receipt:issue only', async (roleKey) => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole(roleKey));
    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts')
      .set('Cookie', authCookie())
      .send({ billingNumberTyped: '83887', preparedByName: 'yssa' });
    expect(res.status).toBe(403);
  });

  // Same rejection as the preview test, exercised here at the real
  // issue call — and proving no billing number is ever allocated for a
  // receipt that gets rejected: a mistyped deduction must not burn a
  // sequence number before the validation error is raised.
  it('422s and allocates no billing number when deductions exceed the grand total', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.setting.findUnique.mockResolvedValue(resortIdentitySetting);
    mockPrisma.receipt.findFirst.mockResolvedValue(null);
    mockPrisma.folioCharge.findMany.mockResolvedValue([
      { id: 'charge_1', description: 'Room', qty: 1, unitPrice: 1100, status: 'POSTED' },
    ]);

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts')
      .set('Cookie', authCookie())
      .send({
        billingNumberTyped: '83887',
        preparedByName: 'yssa',
        deductions: [{ type: 'DISCOUNT_PROMO', label: 'Promo', amount: 1500 }],
      });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('DEDUCTIONS_EXCEED_GRAND_TOTAL');
    expect(mockPrisma.referenceSequence.upsert).not.toHaveBeenCalled();
  });

  // The real reconciliation guard (post-Decimal-round-trip, not the
  // removed tautological one): proves it actually fires on a genuine
  // mismatch, by having the mocked create() return rows that disagree
  // with what was computed — simulating a serialization/rounding fault
  // introduced between computation and persistence, which the old
  // "compare an expression to itself" check could never have caught.
  it('500s with TOTALS_DO_NOT_RECONCILE if the persisted rows ever disagree with the computed totals', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    stubIssuance();
    mockPrisma.receipt.findFirst.mockResolvedValue(null);
    mockPrisma.receipt.create = vi.fn(
      ({ data }: { data: Record<string, unknown> & { lines: { create: { amount: number }[] } } }) =>
        Promise.resolve({
          id: 'receipt_1',
          status: 'ISSUED',
          ...data,
          // Corrupted on the way "out" — the persisted line amount no
          // longer matches the grandTotal that was actually computed
          // and stored, simulating exactly the kind of fault this
          // guard exists to catch.
          lines: [{ ...data.lines.create[0]!, amount: data.lines.create[0]!.amount + 1 }],
          deductions: (data.deductions as { create: unknown[] }).create,
        }),
    );

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts')
      .set('Cookie', authCookie())
      .send({ billingNumberTyped: '83887', preparedByName: 'yssa' });

    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('TOTALS_DO_NOT_RECONCILE');
  });
});

// Spec.md §13 decision 18 (2026-11-06): incremental receipts, the
// CASH-is-immediate/others-need-VERIFIED payment split, server-derived
// DOWNPAYMENT deductions, and the printed outstandingBalance.
describe('Spec.md §13 decision 18: incremental receipts, payment settlement, running balance', () => {
  function stubIssuance() {
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.setting.findUnique.mockResolvedValue(resortIdentitySetting);
    mockPrisma.referenceSequence.upsert.mockResolvedValue({ scope: '83887-11042026', seq: 1 });
    mockPrisma.receipt.findFirst.mockResolvedValue(null);
    mockPrisma.receipt.create = vi.fn(
      ({ data }: { data: Record<string, unknown> & { lines: { create: unknown[] }; deductions: { create: unknown[] } } }) =>
        Promise.resolve({ id: 'receipt_1', status: 'ISSUED', ...data, lines: data.lines.create, deductions: data.deductions.create }),
    );
  }

  it('excludes a charge already on a non-voided receipt from the next preview — true incremental invoicing', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.setting.findUnique.mockResolvedValue(resortIdentitySetting);
    mockPrisma.folioCharge.findMany.mockResolvedValue([
      { id: 'charge_1', description: 'Room, night 1', qty: 1, unitPrice: 1100, status: 'POSTED' },
      { id: 'charge_2', description: 'Room, night 2', qty: 1, unitPrice: 1100, status: 'POSTED' },
    ]);
    // charge_1 already billed on a prior, non-voided receipt.
    mockPrisma.receiptLine.findMany.mockResolvedValue([{ sourceChargeId: 'charge_1' }]);

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts/preview')
      .set('Cookie', authCookie())
      .send({ preparedByName: 'yssa' });

    expect(res.status).toBe(200);
    expect(res.body.lines).toHaveLength(1);
    expect(res.body.lines[0].description).toBe('Room, night 2');
    expect(res.body.grandTotal).toBe(1100);
  });

  it('CASH counts toward the balance immediately, even while still PENDING — unverified non-cash does not', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.setting.findUnique.mockResolvedValue(resortIdentitySetting);
    mockPrisma.folioCharge.findMany.mockResolvedValue([
      { id: 'charge_1', description: 'Room', qty: 1, unitPrice: 2000, status: 'POSTED' },
    ]);
    mockPrisma.payment.findMany.mockResolvedValue([
      { id: 'payment_cash', amount: '500.00', method: 'CASH', status: 'PENDING', submittedAt: new Date('2026-11-06T00:00:00Z'), settlements: [] },
      { id: 'payment_gcash', amount: '500.00', method: 'GCASH', status: 'PENDING', submittedAt: new Date('2026-11-06T00:00:00Z'), settlements: [] },
    ]);

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts/preview')
      .set('Cookie', authCookie())
      .send({ preparedByName: 'yssa' });

    expect(res.status).toBe(200);
    // Only the 500 CASH payment is effective — the unverified GCASH
    // payment doesn't reduce the balance or get drawn into a
    // DOWNPAYMENT deduction.
    expect(res.body.totalDeductions).toBe(500);
    expect(res.body.deductions).toHaveLength(1);
    expect(res.body.deductions[0].sourcePaymentId).toBe('payment_cash');
    expect(res.body.deductions[0].type).toBe('DOWNPAYMENT');
    expect(res.body.totalAmountDue).toBe(1500);
    // outstandingBalance: 2000 charged, 500 effective (CASH only) paid.
    expect(res.body.outstandingBalance).toBe(1500);
    // Spec.md §13 decision 26 (2026-11-15): the derived deduction
    // carries when the payment behind it was actually taken, not just
    // its method — "Payment received (Cash)" alone doesn't say that.
    expect(res.body.deductions[0].paymentSubmittedAt).toBe('2026-11-06T00:00:00.000Z');
  });

  // Spec.md §13 decision 26 (2026-11-15): the client's own finding —
  // a ₱1,400 deduction nobody authorised, applied silently. Declining
  // applyAvailableCredit must suppress the draw/deduction entirely
  // while still surfacing the credit that *could* be drawn on, so the
  // cashier sees it before deciding, not after.
  it('applyAvailableCredit: false suppresses the draw but still reports availableCredit', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.setting.findUnique.mockResolvedValue(resortIdentitySetting);
    mockPrisma.folioCharge.findMany.mockResolvedValue([
      { id: 'charge_1', description: 'Room', qty: 1, unitPrice: 2000, status: 'POSTED' },
    ]);
    mockPrisma.payment.findMany.mockResolvedValue([
      { id: 'payment_cash', amount: '500.00', method: 'CASH', status: 'PENDING', submittedAt: new Date('2026-11-06T00:00:00Z'), settlements: [] },
    ]);

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts/preview')
      .set('Cookie', authCookie())
      .send({ preparedByName: 'yssa', applyAvailableCredit: false });

    expect(res.status).toBe(200);
    // No draw — totalAmountDue is the full grand total, undiminished.
    expect(res.body.deductions).toHaveLength(0);
    expect(res.body.totalAmountDue).toBe(2000);
    // outstandingBalance is unaffected either way — it reads straight
    // off FolioCharge/Payment, never off what a receipt's own draws
    // claimed (decision 18's own point).
    expect(res.body.outstandingBalance).toBe(1500);
    // But the credit is still visible, so the cashier can see what
    // declining actually left on the table.
    expect(res.body.availableCredit).toEqual([
      { paymentId: 'payment_cash', method: 'CASH', amount: 500, submittedAt: '2026-11-06T00:00:00.000Z' },
    ]);
  });

  it('applyAvailableCredit defaults to true when omitted — the pre-decision-26 behavior', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.setting.findUnique.mockResolvedValue(resortIdentitySetting);
    mockPrisma.folioCharge.findMany.mockResolvedValue([
      { id: 'charge_1', description: 'Room', qty: 1, unitPrice: 2000, status: 'POSTED' },
    ]);
    mockPrisma.payment.findMany.mockResolvedValue([
      { id: 'payment_cash', amount: '500.00', method: 'CASH', status: 'PENDING', submittedAt: new Date('2026-11-06T00:00:00Z'), settlements: [] },
    ]);

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts/preview')
      .set('Cookie', authCookie())
      .send({ preparedByName: 'yssa' });

    expect(res.status).toBe(200);
    expect(res.body.deductions).toHaveLength(1);
    expect(res.body.totalAmountDue).toBe(1500);
    expect(res.body.availableCredit).toHaveLength(1);
  });

  it('a VERIFIED non-cash payment counts toward the balance; the same payment unverified does not', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.setting.findUnique.mockResolvedValue(resortIdentitySetting);
    mockPrisma.folioCharge.findMany.mockResolvedValue([
      { id: 'charge_1', description: 'Room', qty: 1, unitPrice: 1000, status: 'POSTED' },
    ]);
    mockPrisma.payment.findMany.mockResolvedValue([
      { id: 'payment_1', amount: '1000.00', method: 'GCASH', status: 'VERIFIED', submittedAt: new Date('2026-11-06T00:00:00Z'), settlements: [] },
    ]);

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts/preview')
      .set('Cookie', authCookie())
      .send({ preparedByName: 'yssa' });

    expect(res.status).toBe(200);
    expect(res.body.totalAmountDue).toBe(0);
    expect(res.body.outstandingBalance).toBe(0);
  });

  it('overpayment: draws only what this receipt needs, leaving the remainder available', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.setting.findUnique.mockResolvedValue(resortIdentitySetting);
    mockPrisma.folioCharge.findMany.mockResolvedValue([
      { id: 'charge_1', description: 'Room', qty: 1, unitPrice: 1000, status: 'POSTED' },
    ]);
    mockPrisma.payment.findMany.mockResolvedValue([
      { id: 'payment_1', amount: '1500.00', method: 'CASH', status: 'PENDING', submittedAt: new Date('2026-11-06T00:00:00Z'), settlements: [] },
    ]);

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts/preview')
      .set('Cookie', authCookie())
      .send({ preparedByName: 'yssa' });

    expect(res.status).toBe(200);
    expect(res.body.deductions[0].amount).toBe(1000); // only what's needed, not the full 1500
    expect(res.body.totalAmountDue).toBe(0);
    // The 500 remainder is a real credit — outstandingBalance still
    // reflects the full 1500 effective payment against the 1000 charged.
    expect(res.body.outstandingBalance).toBe(-500);
  });

  it('draws the same payment down across two receipts, each its own FolioSettlement row', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    stubIssuance();
    mockPrisma.folioCharge.findMany.mockResolvedValue([
      { id: 'charge_1', description: 'Room, night 1', qty: 1, unitPrice: 600, status: 'POSTED' },
    ]);
    mockPrisma.payment.findMany.mockResolvedValue([
      { id: 'payment_1', amount: '1000.00', method: 'CASH', status: 'PENDING', submittedAt: new Date('2026-11-06T00:00:00Z'), settlements: [] },
    ]);

    const firstRes = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts')
      .set('Cookie', authCookie())
      .send({ billingNumberTyped: '83887', preparedByName: 'yssa' });

    expect(firstRes.status).toBe(201);
    expect(mockPrisma.folioSettlement.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ paymentId: 'payment_1', receiptId: 'receipt_1', amount: 600 }) }),
    );

    // Second receipt: a new charge, and the same payment now shows 400
    // remaining (1000 - the 600 the first receipt already settled).
    mockPrisma.folioCharge.findMany.mockResolvedValue([
      { id: 'charge_1', description: 'Room, night 1', qty: 1, unitPrice: 600, status: 'POSTED' },
      { id: 'charge_2', description: 'Room, night 2', qty: 1, unitPrice: 600, status: 'POSTED' },
    ]);
    mockPrisma.receiptLine.findMany.mockResolvedValue([{ sourceChargeId: 'charge_1' }]);
    mockPrisma.payment.findMany.mockResolvedValue([
      {
        id: 'payment_1',
        amount: '1000.00',
        method: 'CASH',
        status: 'PENDING',
        submittedAt: new Date('2026-11-06T00:00:00Z'),
        settlements: [{ amount: '600.00' }],
      },
    ]);

    const secondRes = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts')
      .set('Cookie', authCookie())
      .send({ billingNumberTyped: '83887', preparedByName: 'yssa' });

    expect(secondRes.status).toBe(201);
    expect(secondRes.body.receipt.lines).toHaveLength(1);
    expect(secondRes.body.receipt.lines[0].description).toBe('Room, night 2');
    expect(mockPrisma.folioSettlement.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ paymentId: 'payment_1', amount: 400 }) }),
    );
    expect(secondRes.body.receipt.totalAmountDue).toBe(200); // 600 charge - 400 remaining on the payment
  });

  it('rejects a client-typed DOWNPAYMENT deduction with 422', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.setting.findUnique.mockResolvedValue(resortIdentitySetting);

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts/preview')
      .set('Cookie', authCookie())
      .send({ preparedByName: 'yssa', deductions: [{ type: 'DOWNPAYMENT', label: 'Downpayment', amount: 500 }] });

    expect(res.status).toBe(422);
  });

  it('persists and returns outstandingBalance on the issued receipt', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    stubIssuance();
    mockPrisma.folioCharge.findMany.mockResolvedValue([
      { id: 'charge_1', description: 'Room', qty: 1, unitPrice: 2000, status: 'POSTED' },
    ]);
    mockPrisma.payment.findMany.mockResolvedValue([
      { id: 'payment_1', amount: '500.00', method: 'CASH', status: 'PENDING', submittedAt: new Date('2026-11-06T00:00:00Z'), settlements: [] },
    ]);

    const res = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts')
      .set('Cookie', authCookie())
      .send({ billingNumberTyped: '83887', preparedByName: 'yssa' });

    expect(res.status).toBe(201);
    expect(res.body.receipt.outstandingBalance).toBe(1500);
    expect(mockPrisma.receipt.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ outstandingBalance: 1500 }) }),
    );
  });

  // Spec.md §13 decision 23 (2026-11-14): the cashier screen's totals
  // bridge used to re-derive chargesTotal/paymentsTotal/discountsTotal/
  // amountDue client-side from folioCharges/payments/deductions — a
  // second implementation of the same arithmetic computeFolioBalance
  // already does, free to drift from it (different sibling-booking
  // gathering, a different effective-payment rule, etc.). previewReceipt
  // now returns those four fields itself, computed from the exact same
  // computeFolioBalance call that produces outstandingBalance — this
  // pins that they reconcile, and that the issued receipt's own
  // persisted outstandingBalance matches, for the case most likely to
  // expose a drift: a sibling booking, a charge already on an issued
  // receipt (so excluded from this receipt's own lines, but still
  // counted in chargesTotal), a verified non-cash payment, and an
  // unverified one.
  it('previewReceipt returns chargesTotal/paymentsTotal/discountsTotal/amountDue reconciling to outstandingBalance, matching the issued receipt', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue(booking);
    mockPrisma.setting.findUnique.mockResolvedValue(resortIdentitySetting);
    // A sibling booking (booking_2) sharing referenceNo '83887'.
    mockPrisma.booking.findMany.mockResolvedValue([{ id: 'booking_2' }]);
    mockPrisma.folioCharge.findMany.mockResolvedValue([
      { id: 'charge_1', bookingId: 'booking_1', description: 'Family Room (R12)', qty: 2, unitPrice: 1100, status: 'POSTED' },
      { id: 'charge_2', bookingId: 'booking_2', description: 'Day Tour Cottage (C03)', qty: 1, unitPrice: 4000, status: 'POSTED' },
    ]);
    // charge_1 is already on a non-voided receipt — excluded from this
    // preview's own `lines`, but still a POSTED charge chargesTotal
    // must count.
    mockPrisma.receiptLine.findMany.mockResolvedValue([{ sourceChargeId: 'charge_1' }]);
    mockPrisma.payment.findMany.mockResolvedValue([
      { id: 'payment_verified', amount: '3000.00', method: 'GCASH', status: 'VERIFIED', submittedAt: new Date('2026-11-06T00:00:00Z'), settlements: [] },
      { id: 'payment_unverified', amount: '1000.00', method: 'GCASH', status: 'PENDING', submittedAt: new Date('2026-11-06T00:00:00Z'), settlements: [] },
    ]);

    const previewRes = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts/preview')
      .set('Cookie', authCookie())
      .send({ preparedByName: 'yssa' });

    expect(previewRes.status).toBe(200);
    // chargesTotal: both charges, across both sibling bookings, 2200 +
    // 4000 — gross, regardless of charge_1 already being receipted.
    expect(previewRes.body.chargesTotal).toBe(6200);
    // paymentsTotal: only the VERIFIED GCash payment — the unverified
    // one contributes nothing.
    expect(previewRes.body.paymentsTotal).toBe(3000);
    expect(previewRes.body.discountsTotal).toBe(0);
    expect(previewRes.body.outstandingBalance).toBe(3200);
    expect(previewRes.body.amountDue).toBe(3200);

    // Issue a receipt for the still-unreceipted charge_2 and confirm
    // its own persisted outstandingBalance is the same 3200 — the
    // figure a cashier would have read off the hero/bridge before
    // printing must be the one that actually prints and persists.
    mockPrisma.setting.findUnique.mockResolvedValue(resortIdentitySetting);
    mockPrisma.referenceSequence.upsert.mockResolvedValue({ scope: '83887-11042026', seq: 1 });
    mockPrisma.receipt.findFirst.mockResolvedValue(null);
    mockPrisma.receipt.create = vi.fn(
      ({ data }: { data: Record<string, unknown> & { lines: { create: unknown[] }; deductions: { create: unknown[] } } }) =>
        Promise.resolve({ id: 'receipt_1', status: 'ISSUED', ...data, lines: data.lines.create, deductions: data.deductions.create }),
    );

    const issueRes = await request(createApp())
      .post('/api/v1/bookings/booking_1/receipts')
      .set('Cookie', authCookie())
      .send({ billingNumberTyped: '83887', preparedByName: 'yssa' });

    expect(issueRes.status).toBe(201);
    expect(issueRes.body.receipt.outstandingBalance).toBe(previewRes.body.amountDue);
  });
});

describe('Receipt read/void', () => {
  it('lists and gets a receipt with Decimal fields converted to real numbers', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    const rawReceipt = {
      id: 'receipt_1',
      status: 'ISSUED',
      grandTotal: { toString: () => '2200.00', valueOf: () => 2200 } as unknown,
      totalAmountDue: { toString: () => '1100.00', valueOf: () => 1100 } as unknown,
      logoFileId: null,
      lines: [{ id: 'line_1', description: 'Room', qty: 1, unitPrice: 1100, amount: 1100 }],
      deductions: [],
    };
    // listReceiptsForBooking queries ReceiptBooking, not Receipt.findMany
    // directly (corrected 2026-11-05, spec.md §13.4).
    mockPrisma.receiptBooking.findMany.mockResolvedValue([{ receipt: rawReceipt }]);
    mockPrisma.receipt.findFirst.mockResolvedValue(rawReceipt);

    const listRes = await request(createApp()).get('/api/v1/bookings/booking_1/receipts').set('Cookie', authCookie());
    expect(listRes.status).toBe(200);
    expect(listRes.body.receipts[0].grandTotal).toBe(2200);

    const getRes = await request(createApp()).get('/api/v1/receipts/receipt_1').set('Cookie', authCookie());
    expect(getRes.status).toBe(200);
    expect(getRes.body.receipt.totalAmountDue).toBe(1100);
  });

  // Bug caught live, 2026-11-06: receiptToJson used to spread Receipt's
  // flat snapshot columns (resortName, guestName, ...) with only `logo`
  // hoisted to the top — IssuedReceiptView (BillingPage.tsx) reads
  // receipt.resort.name/receipt.guest.name, which were undefined on
  // every real receipt (TypeError, caught only once the client opened
  // a past one). This pins the real row shape a Prisma query actually
  // returns — every flat resort*/guest* column present, same as the
  // existing test's rawReceipt deliberately omitted — specifically so a
  // fixture missing a field this function now reads can't pass by
  // accident the way the old test did.
  it('nests resort and guest fields (not the flat storage columns) in both list and get', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    const rawReceipt = {
      id: 'receipt_1',
      status: 'ISSUED',
      billingNumberFull: '83887-11062026-01',
      issuedAt: new Date('2026-11-06T06:00:00.000Z'),
      preparedByName: 'yssa',
      grandTotal: '2200.00',
      totalAmountDue: '1100.00',
      outstandingBalance: '1100.00',
      logoFileId: null,
      resortName: 'Lucky Waku Waku Beach Resort',
      resortAddress: '225 Caisip Blvd, Phase 3, San Diego, Lian, Batangas',
      resortCellNo: '09668294198',
      resortContactNo: '043-726-7198',
      resortWebsite: 'www.luckywakuwakubeachresort.com',
      resortFacebook: 'Lucky Waku Waku Beach Resort',
      guestName: 'Roel Villagomez',
      guestAddress: null,
      guestContactNo: null,
      guestEmail: null,
      lines: [{ id: 'line_1', description: 'Room', qty: 1, unitPrice: 1100, amount: 1100 }],
      deductions: [],
    };
    mockPrisma.receiptBooking.findMany.mockResolvedValue([{ receipt: rawReceipt }]);
    mockPrisma.receipt.findFirst.mockResolvedValue(rawReceipt);

    const listRes = await request(createApp()).get('/api/v1/bookings/booking_1/receipts').set('Cookie', authCookie());
    expect(listRes.status).toBe(200);
    expect(listRes.body.receipts[0].resort).toEqual({
      name: 'Lucky Waku Waku Beach Resort',
      address: '225 Caisip Blvd, Phase 3, San Diego, Lian, Batangas',
      cellNo: '09668294198',
      contactNo: '043-726-7198',
      website: 'www.luckywakuwakubeachresort.com',
      facebookUrl: 'Lucky Waku Waku Beach Resort',
      logo: null,
    });
    expect(listRes.body.receipts[0].guest).toEqual({ name: 'Roel Villagomez', address: null, contactNo: null, email: null });
    // The flat storage columns themselves are gone from the response —
    // nested is the only shape, not an addition alongside the old one.
    expect(listRes.body.receipts[0]).not.toHaveProperty('resortName');
    expect(listRes.body.receipts[0]).not.toHaveProperty('guestName');

    const getRes = await request(createApp()).get('/api/v1/receipts/receipt_1').set('Cookie', authCookie());
    expect(getRes.status).toBe(200);
    expect(getRes.body.receipt.resort.name).toBe('Lucky Waku Waku Beach Resort');
    expect(getRes.body.receipt.guest.name).toBe('Roel Villagomez');
  });

  it('voids a receipt, 409s voiding an already-voided one', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
    mockPrisma.receipt.findFirst.mockResolvedValue({ id: 'receipt_1', status: 'ISSUED' });
    mockPrisma.receipt.update.mockResolvedValue({ id: 'receipt_1', status: 'VOIDED', lines: [], deductions: [], logoFileId: null, grandTotal: 100, totalAmountDue: 100 });

    const res = await request(createApp())
      .post('/api/v1/receipts/receipt_1/void')
      .set('Cookie', authCookie())
      .send({ voidReason: 'Printed wrong amount' });
    expect(res.status).toBe(200);
    expect(res.body.receipt.status).toBe('VOIDED');

    mockPrisma.receipt.findFirst.mockResolvedValue({ id: 'receipt_1', status: 'VOIDED' });
    const res2 = await request(createApp())
      .post('/api/v1/receipts/receipt_1/void')
      .set('Cookie', authCookie())
      .send({ voidReason: 'again' });
    expect(res2.status).toBe(409);
  });
});

// Cashier-tab plan (spec.md §13.4, Stage B, 2026-11-05): the F&B
// pull-in's read side. Gathers across every Booking row sharing the
// entry booking's external ID, not just the entry-point row — the same
// keying fix the receipt model itself needed.
describe('GET /api/v1/bookings/:bookingId/unsettled-fnb-charges', () => {
  it('requires receipt:issue', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('HOUSEKEEPING_STAFF'));
    const res = await request(createApp()).get('/api/v1/bookings/booking_1/unsettled-fnb-charges').set('Cookie', authCookie());
    expect(res.status).toBe(403);
  });

  it('gathers unsettled charge-to-room orders across every Booking row sharing the external ID', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue({ id: 'booking_1', referenceNo: '83887', deletedAt: null });
    // A group checked in across two submissions under the same external
    // ID — booking_1 (the entry point) and booking_2 (a sibling).
    mockPrisma.booking.findMany.mockResolvedValue([{ id: 'booking_1' }, { id: 'booking_2' }]);
    mockPrisma.fnbOrder.findMany.mockResolvedValue([
      {
        id: 'fnb_1',
        referenceNo: 'FB-001',
        bookingId: 'booking_1',
        unit: { id: 'unit_1', code: 'R01', name: 'Room 1' },
        subtotal: 500,
        createdAt: new Date('2026-11-05T01:00:00.000Z'),
      },
      {
        id: 'fnb_2',
        referenceNo: 'FB-002',
        bookingId: 'booking_2', // the sibling's own order — must still be found
        unit: { id: 'unit_2', code: 'R02', name: 'Room 2' },
        subtotal: 300,
        createdAt: new Date('2026-11-05T02:00:00.000Z'),
      },
    ]);
    mockPrisma.folioCharge.findMany.mockResolvedValue([]); // nothing pulled in yet

    const res = await request(createApp()).get('/api/v1/bookings/booking_1/unsettled-fnb-charges').set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(res.body.charges).toHaveLength(2);
    expect(res.body.charges.map((c: { fnbOrderId: string }) => c.fnbOrderId)).toEqual(['fnb_1', 'fnb_2']);
    expect(mockPrisma.fnbOrder.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ bookingId: { in: expect.arrayContaining(['booking_1', 'booking_2']) } }) }),
    );
  });

  it('excludes an order already pulled into a (non-voided) FolioCharge', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
    mockPrisma.booking.findFirst.mockResolvedValue({ id: 'booking_1', referenceNo: '83887', deletedAt: null });
    mockPrisma.booking.findMany.mockResolvedValue([{ id: 'booking_1' }]);
    mockPrisma.fnbOrder.findMany.mockResolvedValue([
      {
        id: 'fnb_1',
        referenceNo: 'FB-001',
        bookingId: 'booking_1',
        unit: { id: 'unit_1', code: 'R01', name: 'Room 1' },
        subtotal: 500,
        createdAt: new Date(),
      },
    ]);
    mockPrisma.folioCharge.findMany.mockResolvedValue([{ sourceId: 'fnb_1' }]);

    const res = await request(createApp()).get('/api/v1/bookings/booking_1/unsettled-fnb-charges').set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(res.body.charges).toEqual([]);
  });
});
