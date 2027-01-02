import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockPrisma = {
  user: { findFirst: vi.fn() },
  unit: { findFirst: vi.fn() },
  bookingUnit: { findMany: vi.fn() },
  menuItem: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
  fnbOrder: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
  setting: { findUnique: vi.fn() },
  referenceSequence: { upsert: vi.fn() },
  auditLog: { create: vi.fn(), count: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
  fileObject: { findFirst: vi.fn() },
};

vi.mock('../../../src/lib/prisma.js', () => ({ prisma: mockPrisma }));

const mockRealtimeEmit = vi.fn();
vi.mock('../../../src/adapters/realtime/index.js', () => ({
  getRealtimeAdapter: () => ({ emit: mockRealtimeEmit }),
}));

const mockGetSignedUrl = vi.fn();
vi.mock('../../../src/adapters/storage/index.js', () => ({
  getStorageAdapter: () => ({ getSignedUrl: mockGetSignedUrl }),
}));

const { createApp } = await import('../../../src/app.js');
const { signAccessToken } = await import('../../../src/modules/auth/tokens.js');

function userWithRole(roleKey: string, overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'user_1',
    employeeCode: 'LWW-014',
    fullName: 'Restaurant Manager (Demo)',
    email: null,
    department: 'RESTAURANT',
    isActive: true,
    mustChangePassword: false,
    deletedAt: null,
    roles: [{ role: { key: roleKey } }],
    ...overrides,
  };
}

function authCookie() {
  return [`lwwbr_access=${signAccessToken('user_1')}`];
}

function fakeMenuItem(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'menu_1',
    name: 'Sisig',
    category: 'Main',
    price: 250,
    isAvailable: true,
    prepMinutes: 15,
    sortOrder: 0,
    photoFileId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
    ...overrides,
  };
}

function fakeFnbOrder(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'order_1',
    referenceNo: 'FB-260824-0001',
    unitId: null,
    bookingId: null,
    guestName: null,
    type: 'DINE_IN',
    scheduledFor: null,
    settlement: 'PAY_NOW',
    status: 'RECEIVED',
    version: 0,
    subtotal: 250,
    notes: null,
    createdById: 'user_1',
    acknowledgedById: null,
    acknowledgedAt: null,
    preparingAt: null,
    readyAt: null,
    servedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
    unit: null,
    createdBy: { id: 'user_1', fullName: 'Restaurant Manager (Demo)' },
    lines: [{ id: 'line_1', fnbOrderId: 'order_1', menuItemId: 'menu_1', qty: 1, unitPrice: 250, notes: null, menuItem: { id: 'menu_1', name: 'Sisig' } }],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetSignedUrl.mockImplementation((key: string) => Promise.resolve(`https://signed.example/${key}`));
  mockPrisma.auditLog.findFirst.mockResolvedValue(null);
  mockPrisma.auditLog.count.mockResolvedValue(0);
  mockPrisma.auditLog.findMany.mockResolvedValue([]);
  mockPrisma.referenceSequence.upsert.mockResolvedValue({ scope: 'FB-260824', seq: 1 });
  mockPrisma.setting.findUnique.mockResolvedValue(null);
  mockRealtimeEmit.mockResolvedValue(undefined);
});

describe('GET /api/v1/menu-items', () => {
  // MAINTENANCE_STAFF holds no fnb:* key at all.
  it('requires fnb:read', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('MAINTENANCE_STAFF'));
    const res = await request(createApp()).get('/api/v1/menu-items').set('Cookie', authCookie());
    expect(res.status).toBe(403);
  });

  it('lists menu items with price as a plain number', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('ADMIN_STAFF'));
    mockPrisma.menuItem.findMany.mockResolvedValue([fakeMenuItem()]);

    const res = await request(createApp()).get('/api/v1/menu-items').set('Cookie', authCookie());
    expect(res.status).toBe(200);
    expect(res.body.menuItems).toHaveLength(1);
    expect(res.body.menuItems[0].price).toBe(250);
    expect(typeof res.body.menuItems[0].price).toBe('number');
  });
});

describe('POST /api/v1/menu-items', () => {
  // ADMIN_STAFF holds fnb:read (can see the menu) but not
  // fnb:manage_menu (can't edit it) — the read/manage split this route
  // pair exists to enforce.
  it('requires fnb:manage_menu, not just fnb:read', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('ADMIN_STAFF'));
    const res = await request(createApp())
      .post('/api/v1/menu-items')
      .set('Cookie', authCookie())
      .send({ name: 'Lechon Kawali', category: 'Main', price: 280 });
    expect(res.status).toBe(403);
  });

  it('creates a menu item, defaulting isAvailable and sortOrder', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESTAURANT_MANAGER'));
    mockPrisma.menuItem.create.mockResolvedValue(
      fakeMenuItem({ name: 'Lechon Kawali', category: 'Main', price: 280, prepMinutes: undefined, sortOrder: 0 }),
    );

    const res = await request(createApp())
      .post('/api/v1/menu-items')
      .set('Cookie', authCookie())
      .send({ name: 'Lechon Kawali', category: 'Main', price: 280 });

    expect(res.status).toBe(201);
    expect(mockPrisma.menuItem.create).toHaveBeenCalledWith({
      data: {
        name: 'Lechon Kawali',
        category: 'Main',
        price: 280,
        isAvailable: true,
        prepMinutes: undefined,
        sortOrder: 0,
        photoFileId: null,
      },
    });
    expect(res.body.menuItem.price).toBe(280);
  });

  // Setup Restaurant (client-directed feature, 2026-11-04): one photo per
  // dish, same upload-then-attach, signed-URL pattern as the resort logo.
  it('creates a menu item with a photo, returning a signed URL', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESTAURANT_MANAGER'));
    mockPrisma.fileObject.findFirst.mockResolvedValue({
      id: 'file_1',
      filename: 'sisig.jpg',
      mimeType: 'image/jpeg',
      storageKey: 'menu-items/sisig.jpg',
      deletedAt: null,
    });
    mockPrisma.menuItem.create.mockResolvedValue(fakeMenuItem({ name: 'Sisig', photoFileId: 'file_1' }));

    const res = await request(createApp())
      .post('/api/v1/menu-items')
      .set('Cookie', authCookie())
      .send({ name: 'Sisig', category: 'Main', price: 250, photoFileId: 'file_1' });

    expect(res.status).toBe(201);
    expect(res.body.menuItem.photo).toEqual({
      id: 'file_1',
      filename: 'sisig.jpg',
      mimeType: 'image/jpeg',
      url: 'https://signed.example/menu-items/sisig.jpg',
    });
  });

  it('rejects an unknown photoFileId on create', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESTAURANT_MANAGER'));
    mockPrisma.fileObject.findFirst.mockResolvedValue(null);

    const res = await request(createApp())
      .post('/api/v1/menu-items')
      .set('Cookie', authCookie())
      .send({ name: 'Sisig', category: 'Main', price: 250, photoFileId: 'file_does_not_exist' });

    expect(res.status).toBe(422);
    expect(mockPrisma.menuItem.create).not.toHaveBeenCalled();
  });

  it('rejects a negative price', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESTAURANT_MANAGER'));
    const res = await request(createApp())
      .post('/api/v1/menu-items')
      .set('Cookie', authCookie())
      .send({ name: 'Free Soup', category: 'Soup', price: -1 });
    expect(res.status).toBe(422);
  });
});

describe('PATCH /api/v1/menu-items/:id', () => {
  it('requires fnb:manage_menu', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('ADMIN_STAFF'));
    const res = await request(createApp())
      .patch('/api/v1/menu-items/menu_1')
      .set('Cookie', authCookie())
      .send({ isAvailable: false });
    expect(res.status).toBe(403);
  });

  it('returns 404 for an unknown item', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESTAURANT_MANAGER'));
    mockPrisma.menuItem.findFirst.mockResolvedValue(null);

    const res = await request(createApp())
      .patch('/api/v1/menu-items/does_not_exist')
      .set('Cookie', authCookie())
      .send({ isAvailable: false });
    expect(res.status).toBe(404);
  });

  it('toggles availability', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESTAURANT_MANAGER'));
    mockPrisma.menuItem.findFirst.mockResolvedValue(fakeMenuItem());
    mockPrisma.menuItem.update.mockResolvedValue(fakeMenuItem({ isAvailable: false }));

    const res = await request(createApp())
      .patch('/api/v1/menu-items/menu_1')
      .set('Cookie', authCookie())
      .send({ isAvailable: false });

    expect(res.status).toBe(200);
    expect(res.body.menuItem.isAvailable).toBe(false);
  });
});

describe('POST /api/v1/fnb-orders', () => {
  it('requires fnb:create', async () => {
    // HOUSEKEEPING_STAFF holds no fnb:* key at all.
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('HOUSEKEEPING_STAFF'));
    const res = await request(createApp())
      .post('/api/v1/fnb-orders')
      .set('Cookie', authCookie())
      .send({ type: 'DINE_IN', settlement: 'PAY_NOW', lines: [{ menuItemId: 'menu_1', qty: 1 }] });
    expect(res.status).toBe(403);
  });

  it('rejects an unknown or unavailable menu item', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESTAURANT_MANAGER'));
    mockPrisma.menuItem.findMany.mockResolvedValue([]);
    const res = await request(createApp())
      .post('/api/v1/fnb-orders')
      .set('Cookie', authCookie())
      .send({ type: 'DINE_IN', settlement: 'PAY_NOW', lines: [{ menuItemId: 'menu_1', qty: 1 }] });
    expect(res.status).toBe(422);
  });

  it('requires scheduledFor for an ADVANCE_ORDER', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESTAURANT_MANAGER'));
    const res = await request(createApp())
      .post('/api/v1/fnb-orders')
      .set('Cookie', authCookie())
      .send({ type: 'ADVANCE_ORDER', settlement: 'PAY_NOW', lines: [{ menuItemId: 'menu_1', qty: 1 }] });
    expect(res.status).toBe(422);
  });

  // Spec §7.6's original NO_ACTIVE_FOLIO gate doesn't survive with no
  // folio to validate against, but the client asked to keep a lighter
  // version: CHARGE_TO_ROOM still requires a real, currently-occupied
  // unit — cheap and still useful monitoring information, no balance
  // math behind it.
  it('rejects CHARGE_TO_ROOM with no unitId', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESTAURANT_MANAGER'));
    const res = await request(createApp())
      .post('/api/v1/fnb-orders')
      .set('Cookie', authCookie())
      .send({ type: 'DINE_IN', settlement: 'CHARGE_TO_ROOM', lines: [{ menuItemId: 'menu_1', qty: 1 }] });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects CHARGE_TO_ROOM against a unit that is not OCCUPIED', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESTAURANT_MANAGER'));
    mockPrisma.unit.findFirst.mockResolvedValue({ id: 'unit_1', status: 'VACANT_DIRTY' });
    const res = await request(createApp())
      .post('/api/v1/fnb-orders')
      .set('Cookie', authCookie())
      .send({ type: 'ROOM_SERVICE', settlement: 'CHARGE_TO_ROOM', unitId: 'unit_1', lines: [{ menuItemId: 'menu_1', qty: 1 }] });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('UNIT_NOT_OCCUPIED');
  });

  it('creates an order, snapshotting menu prices and computing the subtotal', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESTAURANT_MANAGER'));
    mockPrisma.unit.findFirst.mockResolvedValue({ id: 'unit_1', status: 'OCCUPIED' });
    // Cashier-tab plan (spec.md §13.4): a CHARGE_TO_ROOM order resolves
    // bookingId server-side from the unit's current active assignment.
    mockPrisma.bookingUnit.findMany.mockResolvedValue([{ id: 'bu_1', unitId: 'unit_1', booking: { id: 'booking_1' } }]);
    mockPrisma.menuItem.findMany.mockResolvedValue([
      fakeMenuItem({ id: 'menu_1', price: 250 }),
      fakeMenuItem({ id: 'menu_2', name: 'Halo-Halo', price: 120 }),
    ]);
    mockPrisma.fnbOrder.create.mockResolvedValue(
      fakeFnbOrder({
        settlement: 'CHARGE_TO_ROOM',
        unitId: 'unit_1',
        subtotal: 620,
        lines: [
          { id: 'line_1', menuItemId: 'menu_1', qty: 2, unitPrice: 250, notes: null, menuItem: { id: 'menu_1', name: 'Sisig' } },
          { id: 'line_2', menuItemId: 'menu_2', qty: 1, unitPrice: 120, notes: null, menuItem: { id: 'menu_2', name: 'Halo-Halo' } },
        ],
      }),
    );

    const res = await request(createApp())
      .post('/api/v1/fnb-orders')
      .set('Cookie', authCookie())
      .send({
        type: 'ROOM_SERVICE',
        settlement: 'CHARGE_TO_ROOM',
        unitId: 'unit_1',
        lines: [
          { menuItemId: 'menu_1', qty: 2 },
          { menuItemId: 'menu_2', qty: 1 },
        ],
      });

    expect(res.status).toBe(201);
    expect(mockPrisma.fnbOrder.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          subtotal: 620,
          lines: {
            create: [
              { menuItemId: 'menu_1', menuItemName: 'Sisig', qty: 2, unitPrice: 250, notes: undefined },
              { menuItemId: 'menu_2', menuItemName: 'Halo-Halo', qty: 1, unitPrice: 120, notes: undefined },
            ],
          },
        }),
      }),
    );
    expect(res.body.fnbOrder.subtotal).toBe(620);
    expect(res.body.fnbOrder.lines[0].unitPrice).toBe(250);
    expect(mockRealtimeEmit).toHaveBeenCalledWith('property', 'fnb.order.created', expect.objectContaining({ entityId: 'order_1' }));
  });

  // Bug caught in review, 2026-11-05 (spec.md §13 decision 16): after a
  // room move, a unit has one released BookingUnit row and one live one,
  // and a query with no releasedAt filter could resolve either — a
  // restaurant charge landing on the previous occupant's folio instead
  // of the current one's. Pins both the filter and the ordering
  // (defense in depth against a duplicate live row, which shouldn't
  // exist under the one-booking-per-unit invariant but would be a worse
  // bug to leave unordered if it ever did).
  it('resolves the active BookingUnit by releasedAt: null with a deterministic ordering, not just unitId', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESTAURANT_MANAGER'));
    mockPrisma.unit.findFirst.mockResolvedValue({ id: 'unit_1', status: 'OCCUPIED' });
    mockPrisma.bookingUnit.findMany.mockResolvedValue([{ id: 'bu_1', unitId: 'unit_1', booking: { id: 'booking_1' } }]);
    mockPrisma.menuItem.findMany.mockResolvedValue([fakeMenuItem({ id: 'menu_1', price: 250 })]);
    mockPrisma.fnbOrder.create.mockResolvedValue(fakeFnbOrder());

    await request(createApp())
      .post('/api/v1/fnb-orders')
      .set('Cookie', authCookie())
      .send({ type: 'ROOM_SERVICE', settlement: 'CHARGE_TO_ROOM', unitId: 'unit_1', lines: [{ menuItemId: 'menu_1', qty: 1 }] });

    const call = mockPrisma.bookingUnit.findMany.mock.calls[0]?.[0];
    expect(call.where).toEqual(expect.objectContaining({ unitId: { in: ['unit_1'] }, releasedAt: null }));
    expect(call.orderBy).toEqual({ createdAt: 'desc' });
  });
});

describe('GET /api/v1/fnb-orders', () => {
  it('requires fnb:read', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('HOUSEKEEPING_STAFF'));
    const res = await request(createApp()).get('/api/v1/fnb-orders').set('Cookie', authCookie());
    expect(res.status).toBe(403);
  });

  it('lists orders', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('ADMIN_STAFF'));
    mockPrisma.fnbOrder.findMany.mockResolvedValue([fakeFnbOrder()]);
    const res = await request(createApp()).get('/api/v1/fnb-orders').set('Cookie', authCookie());
    expect(res.status).toBe(200);
    expect(res.body.fnbOrders).toHaveLength(1);
  });

  // Client decision, 2026-08-25 (Option B): itemName prefers the
  // snapshot taken at order time, falls back to the live MenuItem
  // relation for a pre-snapshot historical row, and finally to a
  // placeholder once the item is genuinely deleted (menuItem: null).
  it('itemName prefers the snapshot, then the live relation, then a placeholder', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('ADMIN_STAFF'));
    mockPrisma.fnbOrder.findMany.mockResolvedValue([
      fakeFnbOrder({
        id: 'order_snap',
        lines: [
          { id: 'l_snap', menuItemId: 'menu_1', menuItemName: 'Sisig (snapshot)', qty: 1, unitPrice: 250, notes: null, menuItem: { id: 'menu_1', name: 'Sisig (live)' } },
          { id: 'l_legacy', menuItemId: 'menu_2', menuItemName: null, qty: 1, unitPrice: 60, notes: null, menuItem: { id: 'menu_2', name: 'Iced Tea (live)' } },
          { id: 'l_gone', menuItemId: null, menuItemName: null, qty: 1, unitPrice: 60, notes: null, menuItem: null },
        ],
      }),
    ]);
    const res = await request(createApp()).get('/api/v1/fnb-orders').set('Cookie', authCookie());
    expect(res.status).toBe(200);
    const [snap, legacy, gone] = res.body.fnbOrders[0].lines;
    expect(snap.itemName).toBe('Sisig (snapshot)');
    expect(legacy.itemName).toBe('Iced Tea (live)');
    expect(gone.itemName).toBe('(deleted item)');
  });

  // The board query hides RECEIVED/PREPARING/READY orders of type
  // ADVANCE_ORDER until the lead-time window opens (spec §7.3) —
  // asserted against the actual where-clause built, since a mocked
  // findMany can't otherwise exercise it.
  it('boardOnly applies the active-status and advance-order lead-time filter', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('ADMIN_STAFF'));
    mockPrisma.fnbOrder.findMany.mockResolvedValue([]);
    mockPrisma.setting.findUnique.mockResolvedValue({ key: 'fnb.advanceOrderLeadMinutes', value: 90 });

    const res = await request(createApp()).get('/api/v1/fnb-orders?boardOnly=true').set('Cookie', authCookie());
    expect(res.status).toBe(200);
    expect(mockPrisma.fnbOrder.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { in: ['RECEIVED', 'PREPARING', 'READY'] },
          OR: [{ type: { not: 'ADVANCE_ORDER' } }, { scheduledFor: { lte: expect.any(Date) } }],
        }),
      }),
    );
  });

  // Real gap found live-testing, 2026-08-25: once an order left the
  // active kanban board, its full detail was only visible by digging
  // into Supabase directly. history=true is the order-history view.
  it('history filters to SERVED/CANCELLED, newest first, capped', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('ADMIN_STAFF'));
    mockPrisma.fnbOrder.findMany.mockResolvedValue([]);

    const res = await request(createApp()).get('/api/v1/fnb-orders?history=true').set('Cookie', authCookie());
    expect(res.status).toBe(200);
    expect(mockPrisma.fnbOrder.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: { in: ['SERVED', 'CANCELLED'] } }),
        orderBy: [{ createdAt: 'desc' }],
        take: 200,
      }),
    );
  });

  it('history narrows further when combined with an explicit status', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('ADMIN_STAFF'));
    mockPrisma.fnbOrder.findMany.mockResolvedValue([]);

    const res = await request(createApp())
      .get('/api/v1/fnb-orders?history=true&status=CANCELLED')
      .set('Cookie', authCookie());
    expect(res.status).toBe(200);
    expect(mockPrisma.fnbOrder.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: 'CANCELLED' }) }),
    );
  });
});

describe('POST /api/v1/fnb-orders/:id/status', () => {
  it('rejects an invalid transition', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESTAURANT_STAFF'));
    mockPrisma.fnbOrder.findFirst.mockResolvedValue(fakeFnbOrder({ status: 'RECEIVED' }));
    const res = await request(createApp())
      .post('/api/v1/fnb-orders/order_1/status')
      .set('Cookie', authCookie())
      .send({ toStatus: 'SERVED' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('INVALID_TRANSITION');
  });

  // RESORT_MANAGER holds fnb:read/fnb:create but not fnb:update_status
  // (see rolePermissions.ts's own header comment: those roles see the
  // kitchen board but don't drag tickets through it — that's Restaurant
  // Manager/Staff's job).
  it('rejects a status change for a caller without fnb:update_status', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
    mockPrisma.fnbOrder.findFirst.mockResolvedValue(fakeFnbOrder({ status: 'RECEIVED' }));
    const res = await request(createApp())
      .post('/api/v1/fnb-orders/order_1/status')
      .set('Cookie', authCookie())
      .send({ toStatus: 'PREPARING' });
    expect(res.status).toBe(403);
  });

  it('moves RECEIVED -> PREPARING, recording who acknowledged it', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESTAURANT_STAFF'));
    mockPrisma.fnbOrder.findFirst.mockResolvedValue(fakeFnbOrder({ status: 'RECEIVED' }));
    mockPrisma.fnbOrder.update.mockResolvedValue(fakeFnbOrder({ status: 'PREPARING' }));

    const res = await request(createApp())
      .post('/api/v1/fnb-orders/order_1/status')
      .set('Cookie', authCookie())
      .send({ toStatus: 'PREPARING' });

    expect(res.status).toBe(200);
    expect(mockPrisma.fnbOrder.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'PREPARING', acknowledgedById: 'user_1' }),
      }),
    );
    expect(mockRealtimeEmit).toHaveBeenCalledWith(
      'property',
      'fnb.order.status.changed',
      expect.objectContaining({ entityId: 'order_1' }),
    );
  });

  // Client decision, 2026-08-25: cancelling an order must require and
  // record a reason, same as forceUnitStatus's mandatory note for a
  // forced status correction.
  it('rejects cancelling without a cancelReason', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESTAURANT_STAFF'));
    mockPrisma.fnbOrder.findFirst.mockResolvedValue(fakeFnbOrder({ status: 'RECEIVED' }));
    const res = await request(createApp())
      .post('/api/v1/fnb-orders/order_1/status')
      .set('Cookie', authCookie())
      .send({ toStatus: 'CANCELLED' });
    expect(res.status).toBe(422);
    expect(mockPrisma.fnbOrder.update).not.toHaveBeenCalled();
  });

  it('cancels an order with a reason, recording who cancelled it and why', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESTAURANT_STAFF'));
    mockPrisma.fnbOrder.findFirst.mockResolvedValue(fakeFnbOrder({ status: 'RECEIVED' }));
    mockPrisma.fnbOrder.update.mockResolvedValue(
      fakeFnbOrder({ status: 'CANCELLED', cancelledById: 'user_1', cancelReason: 'Guest changed their mind' }),
    );

    const res = await request(createApp())
      .post('/api/v1/fnb-orders/order_1/status')
      .set('Cookie', authCookie())
      .send({ toStatus: 'CANCELLED', cancelReason: 'Guest changed their mind' });

    expect(res.status).toBe(200);
    expect(mockPrisma.fnbOrder.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'CANCELLED',
          cancelledById: 'user_1',
          cancelReason: 'Guest changed their mind',
        }),
      }),
    );
    expect(res.body.fnbOrder.cancelReason).toBe('Guest changed their mind');
  });
});

// Client decision, 2026-08-25 (Option B): a real MenuItem.delete() is
// now safe since FnbOrderLine snapshots name/price at order time.
describe('DELETE /api/v1/menu-items/:id', () => {
  it('requires fnb:manage_menu', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('ADMIN_STAFF'));
    const res = await request(createApp()).delete('/api/v1/menu-items/menu_1').set('Cookie', authCookie());
    expect(res.status).toBe(403);
    expect(mockPrisma.menuItem.delete).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown item', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESTAURANT_MANAGER'));
    mockPrisma.menuItem.findFirst.mockResolvedValue(null);
    const res = await request(createApp()).delete('/api/v1/menu-items/does_not_exist').set('Cookie', authCookie());
    expect(res.status).toBe(404);
  });

  it('refuses to delete a still-available item', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESTAURANT_MANAGER'));
    mockPrisma.menuItem.findFirst.mockResolvedValue(fakeMenuItem({ isAvailable: true }));
    const res = await request(createApp()).delete('/api/v1/menu-items/menu_1').set('Cookie', authCookie());
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ITEM_STILL_AVAILABLE');
    expect(mockPrisma.menuItem.delete).not.toHaveBeenCalled();
  });

  it('deletes an already-unavailable item', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESTAURANT_MANAGER'));
    mockPrisma.menuItem.findFirst.mockResolvedValue(fakeMenuItem({ isAvailable: false }));
    mockPrisma.menuItem.delete.mockResolvedValue(fakeMenuItem({ isAvailable: false }));
    const res = await request(createApp()).delete('/api/v1/menu-items/menu_1').set('Cookie', authCookie());
    expect(res.status).toBe(204);
    expect(mockPrisma.menuItem.delete).toHaveBeenCalledWith({ where: { id: 'menu_1' } });
  });
});
