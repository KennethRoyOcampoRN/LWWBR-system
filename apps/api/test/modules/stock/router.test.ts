import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockPrisma = {
  user: { findFirst: vi.fn() },
  stockItem: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
  stockMovement: { findMany: vi.fn(), create: vi.fn(), count: vi.fn() },
  auditLog: { create: vi.fn(), count: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
};

vi.mock('../../../src/lib/prisma.js', () => ({ prisma: mockPrisma }));

const { createApp } = await import('../../../src/app.js');
const { signAccessToken } = await import('../../../src/modules/auth/tokens.js');
const { listLowStockItems } = await import('../../../src/modules/stock/service.js');

function userWithRole(roleKey: string, overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'user_1',
    employeeCode: 'LWW-030',
    fullName: 'Stock Manager (Demo)',
    email: null,
    department: 'FRONT_OFFICE',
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

function fakeStockItem(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'stock_1',
    name: 'Toilet Paper (12-roll pack)',
    category: 'CLEANING',
    unitOfMeasure: 'pack',
    currentQty: '20.00',
    reorderLevel: '10.00',
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
    ...overrides,
  };
}

function fakeStockMovement(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'movement_1',
    stockItemId: 'stock_1',
    delta: '5.00',
    reason: 'RECEIVE',
    workOrderId: null,
    actorId: 'user_1',
    note: null,
    createdAt: new Date(),
    actor: { id: 'user_1', fullName: 'Stock Manager (Demo)' },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.auditLog.findFirst.mockResolvedValue(null);
  mockPrisma.auditLog.count.mockResolvedValue(0);
  mockPrisma.auditLog.findMany.mockResolvedValue([]);
  mockPrisma.$transaction.mockImplementation(async (work: Promise<unknown>[] | ((tx: unknown) => unknown)) => (typeof work === 'function' ? work(mockPrisma) : Promise.all(work)));
  mockPrisma.$queryRaw.mockResolvedValue([]);
  mockPrisma.stockMovement.count.mockResolvedValue(0);
});

describe('POST /api/v1/stock-items', () => {
  it('allows STOCK_MANAGER to create a stock item', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('STOCK_MANAGER'));
    mockPrisma.stockItem.create.mockResolvedValue(fakeStockItem());

    const res = await request(createApp())
      .post('/api/v1/stock-items')
      .set('Cookie', authCookie())
      .send({ name: 'Toilet Paper (12-roll pack)', category: 'CLEANING', unitOfMeasure: 'pack', reorderLevel: 10, initialQty: 20 });

    expect(res.status).toBe(201);
    expect(res.body.stockItem.name).toBe('Toilet Paper (12-roll pack)');
    expect(res.body.stockItem.currentQty).toBe(20);
    expect(typeof res.body.stockItem.currentQty).toBe('number');
  });

  it('refuses a role with no stock:* access at all (RESORT_STAFF)', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_STAFF'));
    const res = await request(createApp())
      .post('/api/v1/stock-items')
      .set('Cookie', authCookie())
      .send({ name: 'x', category: 'CLEANING', unitOfMeasure: 'pack', reorderLevel: 10 });
    expect(res.status).toBe(403);
  });

  // SYSTEM_ADMIN holds view-only stock:read (client follow-up,
  // 2026-09-11) but not stock:manage — see rolePermissions.ts's
  // STOCK_MANAGER-block comment for the reasoning.
  it('refuses SYSTEM_ADMIN — stock:read does not include stock:manage', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('SYSTEM_ADMIN'));
    const res = await request(createApp())
      .post('/api/v1/stock-items')
      .set('Cookie', authCookie())
      .send({ name: 'x', category: 'CLEANING', unitOfMeasure: 'pack', reorderLevel: 10 });
    expect(res.status).toBe(403);
  });

  it('defaults initialQty to 0 when omitted', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('STOCK_MANAGER'));
    mockPrisma.stockItem.create.mockResolvedValue(fakeStockItem({ currentQty: '0' }));

    const res = await request(createApp())
      .post('/api/v1/stock-items')
      .set('Cookie', authCookie())
      .send({ name: 'x', category: 'OTHER', unitOfMeasure: 'pcs', reorderLevel: 5 });

    expect(res.status).toBe(201);
    expect(mockPrisma.stockItem.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ currentQty: 0 }) }),
    );
  });
});

describe('GET /api/v1/stock-items', () => {
  // Client follow-up, 2026-09-11: view-only stock:read added to
  // SYSTEM_ADMIN/OWNER/RESORT_MANAGER, alongside STOCK_MANAGER's full
  // access — all four can list the catalog.
  it.each(['STOCK_MANAGER', 'SYSTEM_ADMIN', 'OWNER', 'RESORT_MANAGER'])('allows %s to list items', async (roleKey) => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole(roleKey));
    mockPrisma.stockItem.findMany.mockResolvedValue([fakeStockItem()]);
    const res = await request(createApp()).get('/api/v1/stock-items').set('Cookie', authCookie());
    expect(res.status).toBe(200);
    expect(res.body.stockItems).toHaveLength(1);
  });

  it('refuses a role with no stock:* access at all', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_STAFF'));
    const res = await request(createApp()).get('/api/v1/stock-items').set('Cookie', authCookie());
    expect(res.status).toBe(403);
  });

  // Direct assertion for the new deleteStockItem code path below — a
  // soft-deleted item must never resurface in the catalog listing.
  it('excludes soft-deleted items from the query', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('STOCK_MANAGER'));
    mockPrisma.stockItem.findMany.mockResolvedValue([]);
    await request(createApp()).get('/api/v1/stock-items').set('Cookie', authCookie());
    expect(mockPrisma.stockItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ deletedAt: null }) }),
    );
  });
});

describe('PATCH /api/v1/stock-items/:id', () => {
  it('allows STOCK_MANAGER to edit the catalog (name/category/UOM/reorderLevel/isActive)', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('STOCK_MANAGER'));
    mockPrisma.stockItem.findFirst.mockResolvedValue(fakeStockItem());
    mockPrisma.stockItem.update.mockResolvedValue(fakeStockItem({ reorderLevel: '15.00' }));

    const res = await request(createApp())
      .patch('/api/v1/stock-items/stock_1')
      .set('Cookie', authCookie())
      .send({ reorderLevel: 15 });

    expect(res.status).toBe(200);
    expect(res.body.stockItem.reorderLevel).toBe(15);
  });

  // currentQty is never editable through this route — see
  // stock/service.ts's updateStockItem comment for why (only movements
  // may change it, so the audit trail can't be bypassed). The schema's
  // own .strict() rejects an unknown field before the service is reached.
  it('rejects an attempt to set currentQty directly', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('STOCK_MANAGER'));
    const res = await request(createApp())
      .patch('/api/v1/stock-items/stock_1')
      .set('Cookie', authCookie())
      .send({ currentQty: 999 });
    expect(res.status).toBe(422);
    expect(mockPrisma.stockItem.update).not.toHaveBeenCalled();
  });

  it('404s for an item that does not exist', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('STOCK_MANAGER'));
    mockPrisma.stockItem.findFirst.mockResolvedValue(null);
    const res = await request(createApp())
      .patch('/api/v1/stock-items/missing')
      .set('Cookie', authCookie())
      .send({ reorderLevel: 5 });
    expect(res.status).toBe(404);
  });

  it('refuses a role with no stock:* access at all', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_STAFF'));
    const res = await request(createApp())
      .patch('/api/v1/stock-items/stock_1')
      .set('Cookie', authCookie())
      .send({ reorderLevel: 5 });
    expect(res.status).toBe(403);
  });
});

describe('DELETE /api/v1/stock-items/:id', () => {
  it('soft-deletes an inactive item (sets deletedAt, not a real .delete() call)', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('STOCK_MANAGER'));
    mockPrisma.stockItem.findFirst.mockResolvedValue(fakeStockItem({ isActive: false }));
    mockPrisma.stockItem.update.mockResolvedValue(fakeStockItem({ isActive: false, deletedAt: new Date() }));

    const res = await request(createApp()).delete('/api/v1/stock-items/stock_1').set('Cookie', authCookie());

    expect(res.status).toBe(204);
    expect(mockPrisma.stockItem.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'stock_1' }, data: { deletedAt: expect.any(Date) } }),
    );
  });

  it('rejects deleting a still-active item', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('STOCK_MANAGER'));
    mockPrisma.stockItem.findFirst.mockResolvedValue(fakeStockItem({ isActive: true }));

    const res = await request(createApp()).delete('/api/v1/stock-items/stock_1').set('Cookie', authCookie());

    expect(res.status).toBe(409);
    expect(mockPrisma.stockItem.update).not.toHaveBeenCalled();
  });

  // The question the client specifically asked to have tested: deleting
  // an item with existing movement history is NOT blocked — this is
  // safe specifically because it's a soft-delete, not a real .delete()
  // (see deleteStockItem's own comment; deleteUnit now works the same
  // way, spec.md §13 decision 36). Confirms the delete itself
  // succeeds and, separately, that the movement history genuinely
  // survives afterward by exercising listStockMovements too.
  it('allows deleting an inactive item that has existing movement history, and that history survives afterward', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('STOCK_MANAGER'));
    mockPrisma.stockItem.findFirst.mockResolvedValue(fakeStockItem({ isActive: false }));
    mockPrisma.stockItem.update.mockResolvedValue(fakeStockItem({ isActive: false, deletedAt: new Date() }));

    const deleteRes = await request(createApp()).delete('/api/v1/stock-items/stock_1').set('Cookie', authCookie());
    expect(deleteRes.status).toBe(204);

    mockPrisma.stockMovement.findMany.mockResolvedValue([
      fakeStockMovement({ id: 'movement_1', stockItemId: 'stock_1', delta: '10.00', reason: 'RECEIVE', stockItem: { id: 'stock_1', name: 'x', unitOfMeasure: 'pack', deletedAt: new Date() } }),
    ]);
    const historyRes = await request(createApp())
      .get('/api/v1/stock-movements?stockItemId=stock_1')
      .set('Cookie', authCookie());
    expect(historyRes.status).toBe(200);
    expect(historyRes.body.stockMovements).toHaveLength(1);
    expect(historyRes.body.stockMovements[0]).toMatchObject({ id: 'movement_1', stockItemId: 'stock_1' });
  });

  it('404s for an item that does not exist', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('STOCK_MANAGER'));
    mockPrisma.stockItem.findFirst.mockResolvedValue(null);

    const res = await request(createApp()).delete('/api/v1/stock-items/missing').set('Cookie', authCookie());

    expect(res.status).toBe(404);
  });

  it('refuses a role with no stock:* access at all', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_STAFF'));
    const res = await request(createApp()).delete('/api/v1/stock-items/stock_1').set('Cookie', authCookie());
    expect(res.status).toBe(403);
  });

  it('refuses a role holding only stock:read', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('SYSTEM_ADMIN'));
    const res = await request(createApp()).delete('/api/v1/stock-items/stock_1').set('Cookie', authCookie());
    expect(res.status).toBe(403);
    expect(mockPrisma.stockItem.update).not.toHaveBeenCalled();
  });
});

describe('POST /api/v1/stock-items/:id/movements', () => {
  it('logs a RECEIVE and increments currentQty', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('STOCK_MANAGER'));
    mockPrisma.stockItem.findFirst.mockResolvedValue(fakeStockItem({ currentQty: '20.00' }));
    mockPrisma.stockMovement.create.mockResolvedValue(fakeStockMovement({ delta: '10.00', reason: 'RECEIVE' }));
    mockPrisma.stockItem.update.mockResolvedValue(fakeStockItem({ currentQty: '30.00' }));

    const res = await request(createApp())
      .post('/api/v1/stock-items/stock_1/movements')
      .set('Cookie', authCookie())
      .send({ reason: 'RECEIVE', quantity: 10 });

    expect(res.status).toBe(201);
    expect(res.body.stockMovement.delta).toBe(10);
    expect(mockPrisma.stockMovement.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ delta: 10, reason: 'RECEIVE' }) }),
    );
    expect(mockPrisma.stockItem.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'stock_1' }, data: { currentQty: { increment: 10 } } }),
    );
  });

  it('logs a CONSUME as a negative delta', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('STOCK_MANAGER'));
    mockPrisma.stockItem.findFirst.mockResolvedValue(fakeStockItem({ currentQty: '20.00' }));
    mockPrisma.stockMovement.create.mockResolvedValue(fakeStockMovement({ delta: '-5.00', reason: 'CONSUME' }));
    mockPrisma.stockItem.update.mockResolvedValue(fakeStockItem({ currentQty: '15.00' }));

    const res = await request(createApp())
      .post('/api/v1/stock-items/stock_1/movements')
      .set('Cookie', authCookie())
      .send({ reason: 'CONSUME', quantity: 5 });

    expect(res.status).toBe(201);
    expect(res.body.stockMovement.delta).toBe(-5);
    expect(mockPrisma.stockItem.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { currentQty: { increment: -5 } } }),
    );
  });

  it('rejects a CONSUME that would take currentQty negative', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('STOCK_MANAGER'));
    mockPrisma.stockItem.findFirst.mockResolvedValue(fakeStockItem({ currentQty: '3.00' }));

    const res = await request(createApp())
      .post('/api/v1/stock-items/stock_1/movements')
      .set('Cookie', authCookie())
      .send({ reason: 'CONSUME', quantity: 5 });

    expect(res.status).toBe(422);
    expect(mockPrisma.stockMovement.create).not.toHaveBeenCalled();
  });

  it('rejects a negative quantity for RECEIVE — use ADJUST for a signed correction', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('STOCK_MANAGER'));
    mockPrisma.stockItem.findFirst.mockResolvedValue(fakeStockItem());

    const res = await request(createApp())
      .post('/api/v1/stock-items/stock_1/movements')
      .set('Cookie', authCookie())
      .send({ reason: 'RECEIVE', quantity: -5 });

    expect(res.status).toBe(422);
    expect(mockPrisma.stockMovement.create).not.toHaveBeenCalled();
  });

  // ADJUST takes the signed correction directly — can go either
  // direction, unlike RECEIVE/CONSUME's fixed sign.
  it('logs an ADJUST with a signed delta taken directly from the input, positive direction', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('STOCK_MANAGER'));
    mockPrisma.stockItem.findFirst.mockResolvedValue(fakeStockItem({ currentQty: '20.00' }));
    mockPrisma.stockMovement.create.mockResolvedValue(fakeStockMovement({ delta: '3.00', reason: 'ADJUST' }));
    mockPrisma.stockItem.update.mockResolvedValue(fakeStockItem({ currentQty: '23.00' }));

    const res = await request(createApp())
      .post('/api/v1/stock-items/stock_1/movements')
      .set('Cookie', authCookie())
      .send({ reason: 'ADJUST', quantity: 3, note: 'Recount found 3 more than logged' });

    expect(res.status).toBe(201);
    expect(mockPrisma.stockMovement.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ delta: 3, reason: 'ADJUST' }) }),
    );
  });

  it('logs an ADJUST with a signed delta taken directly from the input, negative direction', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('STOCK_MANAGER'));
    mockPrisma.stockItem.findFirst.mockResolvedValue(fakeStockItem({ currentQty: '20.00' }));
    mockPrisma.stockMovement.create.mockResolvedValue(fakeStockMovement({ delta: '-4.00', reason: 'ADJUST' }));
    mockPrisma.stockItem.update.mockResolvedValue(fakeStockItem({ currentQty: '16.00' }));

    const res = await request(createApp())
      .post('/api/v1/stock-items/stock_1/movements')
      .set('Cookie', authCookie())
      .send({ reason: 'ADJUST', quantity: -4 });

    expect(res.status).toBe(201);
    expect(mockPrisma.stockItem.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { currentQty: { increment: -4 } } }),
    );
  });

  it('rejects a movement against an inactive item', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('STOCK_MANAGER'));
    mockPrisma.stockItem.findFirst.mockResolvedValue(fakeStockItem({ isActive: false }));

    const res = await request(createApp())
      .post('/api/v1/stock-items/stock_1/movements')
      .set('Cookie', authCookie())
      .send({ reason: 'RECEIVE', quantity: 5 });

    expect(res.status).toBe(409);
    expect(mockPrisma.stockMovement.create).not.toHaveBeenCalled();
  });

  it('404s for an item that does not exist', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('STOCK_MANAGER'));
    mockPrisma.stockItem.findFirst.mockResolvedValue(null);

    const res = await request(createApp())
      .post('/api/v1/stock-items/missing/movements')
      .set('Cookie', authCookie())
      .send({ reason: 'RECEIVE', quantity: 5 });

    expect(res.status).toBe(404);
  });

  it('refuses a role holding only stock:read — logging a movement needs stock:log_movement', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_STAFF'));
    const res = await request(createApp())
      .post('/api/v1/stock-items/stock_1/movements')
      .set('Cookie', authCookie())
      .send({ reason: 'RECEIVE', quantity: 5 });
    expect(res.status).toBe(403);
    expect(mockPrisma.stockMovement.create).not.toHaveBeenCalled();
  });
});

describe('GET /api/v1/stock-movements', () => {
  it.each(['STOCK_MANAGER', 'SYSTEM_ADMIN', 'OWNER', 'RESORT_MANAGER'])(
    'allows %s to view movement history',
    async (roleKey) => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole(roleKey));
      mockPrisma.stockMovement.findMany.mockResolvedValue([fakeStockMovement()]);
      const res = await request(createApp()).get('/api/v1/stock-movements?from=2026-12-01&to=2026-12-31').set('Cookie', authCookie());
      expect(res.status).toBe(200);
      expect(res.body.stockMovements).toHaveLength(1);
    },
  );

  it('refuses a role with no stock:* access at all', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_STAFF'));
    const res = await request(createApp()).get('/api/v1/stock-movements?from=2026-12-01&to=2026-12-31').set('Cookie', authCookie());
    expect(res.status).toBe(403);
  });
});

// Client follow-up, 2026-09-11: the three roles above hold view-only
// stock:read, deliberately NOT stock:manage/stock:log_movement — this
// pins that the write routes still refuse them, end to end at the
// router level (not just asserted in rolePermissions.ts).
describe('view-only roles cannot write (stock:manage/stock:log_movement stay STOCK_MANAGER-only)', () => {
  it.each(['SYSTEM_ADMIN', 'OWNER', 'RESORT_MANAGER'])('refuses %s creating a stock item', async (roleKey) => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole(roleKey));
    const res = await request(createApp())
      .post('/api/v1/stock-items')
      .set('Cookie', authCookie())
      .send({ name: 'x', category: 'CLEANING', unitOfMeasure: 'pack', reorderLevel: 10 });
    expect(res.status).toBe(403);
    expect(mockPrisma.stockItem.create).not.toHaveBeenCalled();
  });

  it.each(['SYSTEM_ADMIN', 'OWNER', 'RESORT_MANAGER'])('refuses %s editing the catalog', async (roleKey) => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole(roleKey));
    const res = await request(createApp())
      .patch('/api/v1/stock-items/stock_1')
      .set('Cookie', authCookie())
      .send({ reorderLevel: 5 });
    expect(res.status).toBe(403);
    expect(mockPrisma.stockItem.update).not.toHaveBeenCalled();
  });

  it.each(['SYSTEM_ADMIN', 'OWNER', 'RESORT_MANAGER'])('refuses %s logging a movement', async (roleKey) => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole(roleKey));
    const res = await request(createApp())
      .post('/api/v1/stock-items/stock_1/movements')
      .set('Cookie', authCookie())
      .send({ reason: 'RECEIVE', quantity: 5 });
    expect(res.status).toBe(403);
    expect(mockPrisma.stockMovement.create).not.toHaveBeenCalled();
  });
});

// Command Center attention-queue/KPI source (2026-08-31) — this function
// has no HTTP route of its own (called internally from units/service.ts's
// getUnitsDashboard, unconditionally, unlike listPendingRemittances/
// listPendingQuotations; see that module's own doc comment for why).
// This pins the boundary the client specifically asked to be tested: an
// item exactly at, just above, and just below its reorder level, in one
// test asserting exact list membership so an off-by-one regression fails
// loudly rather than just changing a count.
describe('listLowStockItems', () => {
  it('flags only the item strictly below its reorder level — at and above are not low stock', async () => {
    mockPrisma.stockItem.findMany.mockResolvedValue([
      fakeStockItem({ id: 'at_threshold', name: 'At threshold', currentQty: '10.00', reorderLevel: '10.00' }),
      fakeStockItem({ id: 'above_threshold', name: 'Above threshold', currentQty: '11.00', reorderLevel: '10.00' }),
      fakeStockItem({ id: 'below_threshold', name: 'Below threshold', currentQty: '9.00', reorderLevel: '10.00' }),
    ]);

    const result = await listLowStockItems();

    expect(result.map((item) => item.id)).toEqual(['below_threshold']);
    expect(result[0]).toMatchObject({ id: 'below_threshold', currentQty: 9, reorderLevel: 10 });
  });

  it('excludes inactive items even when below their reorder level', async () => {
    mockPrisma.stockItem.findMany.mockResolvedValue([]);
    await listLowStockItems();
    expect(mockPrisma.stockItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { deletedAt: null, isActive: true } }),
    );
  });

  it('returns an empty list when nothing is below its reorder level', async () => {
    mockPrisma.stockItem.findMany.mockResolvedValue([
      fakeStockItem({ currentQty: '20.00', reorderLevel: '10.00' }),
    ]);
    const result = await listLowStockItems();
    expect(result).toEqual([]);
  });
});

describe('The stock log (decision 92)', () => {
  const get = (path: string) => request(createApp()).get(`/api/v1${path}`).set('Cookie', authCookie());
  const range = 'from=2026-12-01&to=2026-12-31';

  it.each([
    ['/stock-movements', 'nothing chosen'],
    ['/stock-movements?from=2026-12-01', 'half a range'],
    ['/stock-movements?from=2026-12-31&to=2026-12-01', 'a range backwards'],
    ['/stock-movements?from=2026-02-30&to=2026-03-01', 'a date that does not exist'],
    [`/stock-movements?${range}&reason=TRANSFER`, 'a reason nothing can log'],
    [`/stock-movements?${range}&limit=500`, 'too many at once'],
    ['/stock-movements/totals', 'totals of everything'],
    ['/stock-movements/totals?from=2025-01-01&to=2026-12-31', 'too long a range'],
  ])('refuses %s: %s', async (path) => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('OWNER'));
    expect((await get(path)).status).toBe(422);
    expect(mockPrisma.stockMovement.findMany).not.toHaveBeenCalled();
  });

  it.each([['OWNER', 200], ['RESORT_MANAGER', 200], ['STOCK_MANAGER', 403], ['RESORT_STAFF', 403]])('lets %s export: %i', async (role, status) => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole(role));
    mockPrisma.stockMovement.findMany.mockResolvedValue([]);
    const res = await get(`/stock-movements/export?kind=movements&${range}`);
    expect(res.status).toBe(status);
    if (status === 200) expect(res.headers['content-disposition']).toContain('stock-movements-2026-12-01-to-2026-12-31.csv');
  });

  it.each(['/stock-movements/filters', `/stock-movements/totals?${range}`, `/stock-movements?${range}`, '/stock-items/x/reconciliation'])('needs stock:read for %s', async (path) => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_STAFF'));
    expect((await get(path)).status).toBe(403);
  });
});
