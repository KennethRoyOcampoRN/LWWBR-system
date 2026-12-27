import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockPrisma = {
  user: { findFirst: vi.fn() },
  unit: { findMany: vi.fn() },
  unitStatusEvent: { findMany: vi.fn() },
  workOrder: { findMany: vi.fn() },
  fnbOrder: { findMany: vi.fn() },
  amenityRequest: { findMany: vi.fn() },
  auditLog: { findMany: vi.fn() },
  receipt: { findMany: vi.fn() },
  payment: { findMany: vi.fn() },
  folioChargeOverride: { findMany: vi.fn() },
};

vi.mock('../../../src/lib/prisma.js', () => ({ prisma: mockPrisma }));

const mockGetSignedUrl = vi.fn();
vi.mock('../../../src/adapters/storage/index.js', () => ({
  getStorageAdapter: () => ({ getSignedUrl: mockGetSignedUrl }),
}));

const { createApp } = await import('../../../src/app.js');
const { signAccessToken } = await import('../../../src/modules/auth/tokens.js');

function userWithRole(roleKey: string, overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'user_1',
    employeeCode: 'LWW-001',
    fullName: 'Resort Manager (Demo)',
    email: null,
    department: 'MANAGEMENT',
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

beforeEach(() => {
  vi.clearAllMocks();
  mockGetSignedUrl.mockImplementation((key: string) => Promise.resolve(`https://signed.example/${key}`));
});

describe('GET /api/v1/reports/:key', () => {
  it('requires report:view', async () => {
    // RESTAURANT_STAFF holds no report:* key at all.
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESTAURANT_STAFF'));
    const res = await request(createApp())
      .get('/api/v1/reports/occupancy?from=2026-08-24&to=2026-08-25')
      .set('Cookie', authCookie());
    expect(res.status).toBe(403);
  });

  it('rejects an unknown report key', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
    const res = await request(createApp())
      .get('/api/v1/reports/does-not-exist?from=2026-08-24&to=2026-08-25')
      .set('Cookie', authCookie());
    expect(res.status).toBe(422); // zod rejects an unrecognized enum value at the router
  });

  it('rejects from after to', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
    const res = await request(createApp())
      .get('/api/v1/reports/occupancy?from=2026-08-26&to=2026-08-24')
      .set('Cookie', authCookie());
    expect(res.status).toBe(422);
  });

  // A DEPARTMENT-scoped report:view holder has no department axis on
  // Unit to be scoped to — see service.ts's buildOccupancyReport comment.
  it('refuses occupancy for a DEPARTMENT-scoped report:view holder', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('POC_HOUSEKEEPING', { department: 'HOUSEKEEPING' }));
    const res = await request(createApp())
      .get('/api/v1/reports/occupancy?from=2026-08-24&to=2026-08-25')
      .set('Cookie', authCookie());
    expect(res.status).toBe(403);
  });

  it('builds the occupancy report by day and by unit', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
    // Only ROOM/COTTAGE units are ever returned to this report — see the
    // `filters to ROOM/COTTAGE` test below for the where-clause itself.
    // A real DB, given that where-clause, would never hand back a
    // COMMON_AREA/FACILITY row, so the mock doesn't include one here.
    mockPrisma.unit.findMany.mockResolvedValue([
      { id: 'unit_1', code: 'R01', name: 'Room 1', type: 'ROOM', createdAt: new Date('2026-08-01T00:00:00Z') },
      { id: 'unit_2', code: 'R02', name: 'Room 2', type: 'ROOM', createdAt: new Date('2026-08-01T00:00:00Z') },
    ]);
    // R01 becomes OCCUPIED on the 24th; R02 never transitions (stays at
    // the VACANT_DIRTY column default with no logged event).
    mockPrisma.unitStatusEvent.findMany.mockResolvedValue([
      { unitId: 'unit_1', toStatus: 'OCCUPIED', createdAt: new Date('2026-08-24T10:00:00+08:00') },
    ]);

    const res = await request(createApp())
      .get('/api/v1/reports/occupancy?from=2026-08-24&to=2026-08-25')
      .set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(res.body.report.rows).toHaveLength(4); // 2 units x 2 days
    const day24R01 = res.body.report.rows.find((r: { date: string; unitCode: string }) => r.date === '2026-08-24' && r.unitCode === 'R01');
    expect(day24R01.status).toBe('OCCUPIED');
    expect(day24R01.group).toBe('Rooms & Cottages');
    const day24R02 = res.body.report.rows.find((r: { date: string; unitCode: string }) => r.date === '2026-08-24' && r.unitCode === 'R02');
    expect(day24R02.status).toBe('VACANT_DIRTY');
    expect(res.body.report.summary.byDay).toEqual([
      { date: '2026-08-24', occupiedCount: 1, totalUnits: 2, occupancyRate: 0.5 },
      { date: '2026-08-25', occupiedCount: 1, totalUnits: 2, occupancyRate: 0.5 },
    ]);
  });

  // Real bug found live-testing, 2026-08-26: common areas (Pool, Beach
  // Front, Function Hall, the CRs, the Restaurant) aren't bookable and
  // can't be "occupied" the way a room can, but were showing up in this
  // report and skewing the occupancy-rate denominator. Fixed by filtering
  // to BOOKABLE_UNIT_KINDS (packages/shared/src/unitKind.ts) — the same
  // ROOM/COTTAGE list the Check-in picker already uses — reused here
  // rather than reimplemented.
  it('filters to ROOM/COTTAGE units only (BOOKABLE_UNIT_KINDS), excluding COMMON_AREA/FACILITY', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
    mockPrisma.unit.findMany.mockResolvedValue([]);
    mockPrisma.unitStatusEvent.findMany.mockResolvedValue([]);

    await request(createApp()).get('/api/v1/reports/occupancy?from=2026-08-24&to=2026-08-25').set('Cookie', authCookie());

    expect(mockPrisma.unit.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ type: { in: ['ROOM', 'COTTAGE'] } }) }),
    );
  });

  it('builds the work-orders report with volume, breakdowns, SLA breaches, and time-to-close', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
    const now = Date.now();
    mockPrisma.workOrder.findMany.mockResolvedValue([
      {
        id: 'wo_1',
        referenceNo: 'WO-001',
        type: 'MAINTENANCE',
        department: 'MAINTENANCE',
        status: 'VERIFIED',
        unit: { code: 'R01', name: 'Room 1' },
        createdAt: new Date(now - 120 * 60_000),
        dueAt: new Date(now - 90 * 60_000),
        completedAt: new Date(now - 30 * 60_000),
        verifiedAt: new Date(now - 20 * 60_000), // closed after dueAt -> breached; 100min to close
      },
      {
        id: 'wo_2',
        referenceNo: 'WO-002',
        type: 'HOUSEKEEPING',
        department: 'HOUSEKEEPING',
        status: 'IN_PROGRESS',
        unit: { code: 'R01', name: 'Room 1' },
        createdAt: new Date(now - 60 * 60_000),
        dueAt: new Date(now - 10 * 60_000), // still open past due -> breached
        completedAt: null,
        verifiedAt: null,
      },
      {
        id: 'wo_3',
        referenceNo: 'WO-003',
        type: 'GENERAL',
        department: 'FRONT_OFFICE',
        status: 'CANCELLED',
        unit: null,
        createdAt: new Date(now - 30 * 60_000),
        dueAt: new Date(now - 5 * 60_000), // past due, but CANCELLED never breaches
        completedAt: null,
        verifiedAt: null,
      },
    ]);

    const res = await request(createApp())
      .get('/api/v1/reports/work-orders?from=2026-08-24&to=2026-08-25')
      .set('Cookie', authCookie());

    expect(res.status).toBe(200);
    const { summary, rows } = res.body.report;
    expect(summary.totalVolume).toBe(3);
    expect(summary.slaBreachedCount).toBe(2);
    expect(summary.avgTimeToCloseMinutes).toBe(100);
    expect(summary.byType).toEqual(
      expect.arrayContaining([
        { type: 'MAINTENANCE', count: 1 },
        { type: 'HOUSEKEEPING', count: 1 },
        { type: 'GENERAL', count: 1 },
      ]),
    );
    expect(summary.topRecurringUnits[0]).toEqual({ unitCode: 'R01', unitName: 'Room 1', count: 2 });
    expect(rows.find((r: { id: string }) => r.id === 'wo_3').slaBreached).toBe(false);
  });

  // POC_MAINTENANCE holds report:view at DEPARTMENT scope — the
  // work-orders report DOES have a department axis, unlike occupancy, so
  // it's forced to their own department rather than refused outright.
  it('forces the work-orders report to the caller\'s own department for a DEPARTMENT-scoped holder', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('POC_MAINTENANCE', { department: 'MAINTENANCE' }));
    mockPrisma.workOrder.findMany.mockResolvedValue([]);

    const res = await request(createApp())
      .get('/api/v1/reports/work-orders?from=2026-08-24&to=2026-08-25&department=RESTAURANT')
      .set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(mockPrisma.workOrder.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ department: 'MAINTENANCE' }) }),
    );
  });

  // Unlike occupancy (refused outright, no department axis at all), this
  // report's data genuinely IS housekeeping's own — a same-department
  // holder sees it normally.
  it('allows the housekeeping report for a DEPARTMENT-scoped holder in Housekeeping', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('POC_HOUSEKEEPING', { department: 'HOUSEKEEPING' }));
    mockPrisma.unitStatusEvent.findMany.mockResolvedValue([]);

    const res = await request(createApp())
      .get('/api/v1/reports/housekeeping?from=2026-08-24&to=2026-08-25')
      .set('Cookie', authCookie());

    expect(res.status).toBe(200);
  });

  // A DEPARTMENT-scoped holder from a different department has no
  // housekeeping data of their own — refused, same as occupancy but
  // department-aware rather than blanket.
  it('refuses the housekeeping report for a DEPARTMENT-scoped holder outside Housekeeping', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('POC_MAINTENANCE', { department: 'MAINTENANCE' }));
    const res = await request(createApp())
      .get('/api/v1/reports/housekeeping?from=2026-08-24&to=2026-08-25')
      .set('Cookie', authCookie());
    expect(res.status).toBe(403);
  });

  it('builds the housekeeping report: rooms cleaned per attendant and average clean time', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
    mockPrisma.unitStatusEvent.findMany.mockResolvedValue([
      // unit_1: a complete 30-minute clean by Attendant A, finished inside range.
      {
        unitId: 'unit_1',
        toStatus: 'CLEANING',
        actorId: 'user_a',
        createdAt: new Date('2026-08-24T09:00:00+08:00'),
        unit: { code: 'R01', name: 'Room 1' },
        actor: { fullName: 'Attendant A' },
      },
      {
        unitId: 'unit_1',
        toStatus: 'CLEANED',
        actorId: 'user_a',
        createdAt: new Date('2026-08-24T09:30:00+08:00'),
        unit: { code: 'R01', name: 'Room 1' },
        actor: { fullName: 'Attendant A' },
      },
      // unit_2: a CLEANED event with no preceding CLEANING start observed
      // (e.g. a forced correction) — skipped, no clean cycle to measure.
      {
        unitId: 'unit_2',
        toStatus: 'CLEANED',
        actorId: 'user_b',
        createdAt: new Date('2026-08-24T10:00:00+08:00'),
        unit: { code: 'R02', name: 'Room 2' },
        actor: { fullName: 'Attendant B' },
      },
      // unit_3: a 20-minute clean by Attendant A again, finished inside range.
      {
        unitId: 'unit_3',
        toStatus: 'CLEANING',
        actorId: 'user_a',
        createdAt: new Date('2026-08-25T08:00:00+08:00'),
        unit: { code: 'R03', name: 'Room 3' },
        actor: { fullName: 'Attendant A' },
      },
      {
        unitId: 'unit_3',
        toStatus: 'CLEANED',
        actorId: 'user_a',
        createdAt: new Date('2026-08-25T08:20:00+08:00'),
        unit: { code: 'R03', name: 'Room 3' },
        actor: { fullName: 'Attendant A' },
      },
    ]);

    const res = await request(createApp())
      .get('/api/v1/reports/housekeeping?from=2026-08-24&to=2026-08-25')
      .set('Cookie', authCookie());

    expect(res.status).toBe(200);
    const { summary, rows } = res.body.report;
    expect(rows).toHaveLength(2);
    expect(summary.totalRoomsCleaned).toBe(2);
    expect(summary.avgCleanTimeMinutes).toBe(25); // (30 + 20) / 2
    expect(summary.byAttendant).toEqual([
      { attendantId: 'user_a', attendantName: 'Attendant A', roomsCleaned: 2, avgCleanTimeMinutes: 25 },
    ]);
    expect(rows.find((r: { unitCode: string }) => r.unitCode === 'R01')).toMatchObject({
      attendantName: 'Attendant A',
      cleanTimeMinutes: 30,
    });
  });

  it('excludes a clean cycle that started before the range and has not finished by "to"', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
    mockPrisma.unitStatusEvent.findMany.mockResolvedValue([
      {
        unitId: 'unit_1',
        toStatus: 'CLEANING',
        actorId: 'user_a',
        createdAt: new Date('2026-08-24T09:00:00+08:00'),
        unit: { code: 'R01', name: 'Room 1' },
        actor: { fullName: 'Attendant A' },
      },
    ]);

    const res = await request(createApp())
      .get('/api/v1/reports/housekeeping?from=2026-08-24&to=2026-08-24')
      .set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(res.body.report.rows).toEqual([]);
    expect(res.body.report.summary.totalRoomsCleaned).toBe(0);
    expect(res.body.report.summary.avgCleanTimeMinutes).toBeNull();
  });

  // Same reasoning as housekeeping's own department-scope test: unlike
  // occupancy, this report's data genuinely belongs to one department.
  it('allows the maintenance log for a DEPARTMENT-scoped holder in Maintenance', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('POC_MAINTENANCE', { department: 'MAINTENANCE' }));
    mockPrisma.workOrder.findMany.mockResolvedValue([]);

    const res = await request(createApp())
      .get('/api/v1/reports/maintenance-log?from=2026-08-24&to=2026-08-25')
      .set('Cookie', authCookie());

    expect(res.status).toBe(200);
  });

  it('refuses the maintenance log for a DEPARTMENT-scoped holder outside Maintenance', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('POC_HOUSEKEEPING', { department: 'HOUSEKEEPING' }));
    const res = await request(createApp())
      .get('/api/v1/reports/maintenance-log?from=2026-08-24&to=2026-08-25')
      .set('Cookie', authCookie());
    expect(res.status).toBe(403);
  });

  it('builds the maintenance log: filters to type MAINTENANCE, groups by day, and returns signed issue/completion photo URLs', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
    mockPrisma.workOrder.findMany.mockResolvedValue([
      {
        id: 'wo_1',
        referenceNo: 'WO-001',
        title: 'Leaking faucet',
        status: 'VERIFIED',
        unit: { code: 'R01', name: 'Room 1' },
        createdAt: new Date('2026-08-24T09:00:00+08:00'),
        photos: [
          { id: 'photo_issue', kind: 'ISSUE', caption: 'Before', file: { storageKey: 'wo1/issue.jpg' } },
          { id: 'photo_done', kind: 'COMPLETION', caption: 'After', file: { storageKey: 'wo1/done.jpg' } },
        ],
      },
      {
        id: 'wo_2',
        referenceNo: 'WO-002',
        title: 'AC not cooling',
        status: 'IN_PROGRESS',
        unit: { code: 'R02', name: 'Room 2' },
        createdAt: new Date('2026-08-25T09:00:00+08:00'),
        photos: [{ id: 'photo_issue2', kind: 'ISSUE', caption: null, file: { storageKey: 'wo2/issue.jpg' } }],
      },
    ]);

    const res = await request(createApp())
      .get('/api/v1/reports/maintenance-log?from=2026-08-24&to=2026-08-25')
      .set('Cookie', authCookie());

    expect(res.status).toBe(200);
    const { summary, rows } = res.body.report;
    expect(mockPrisma.workOrder.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ type: 'MAINTENANCE' }) }),
    );
    expect(summary.totalTickets).toBe(2);
    expect(summary.byDay).toEqual([
      { date: '2026-08-24', ticketCount: 1 },
      { date: '2026-08-25', ticketCount: 1 },
    ]);
    const wo1 = rows.find((r: { id: string }) => r.id === 'wo_1');
    expect(wo1.issuePhotos).toEqual([{ id: 'photo_issue', url: 'https://signed.example/wo1/issue.jpg', caption: 'Before' }]);
    expect(wo1.completionPhotos).toEqual([{ id: 'photo_done', url: 'https://signed.example/wo1/done.jpg', caption: 'After' }]);
    expect(wo1.issuePhotoUrls).toBe('https://signed.example/wo1/issue.jpg');
    expect(mockGetSignedUrl).toHaveBeenCalledWith('wo1/issue.jpg', 3600);
    const wo2 = rows.find((r: { id: string }) => r.id === 'wo_2');
    expect(wo2.completionPhotos).toEqual([]);
    expect(wo2.completionPhotoUrls).toBe('');
  });

  // Same reasoning as housekeeping/maintenance-log's own department-scope
  // tests: this report's data genuinely belongs to Restaurant.
  it('allows F&B orders for a DEPARTMENT-scoped holder in Restaurant', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESTAURANT_MANAGER', { department: 'RESTAURANT' }));
    mockPrisma.fnbOrder.findMany.mockResolvedValue([]);

    const res = await request(createApp())
      .get('/api/v1/reports/fnb-orders?from=2026-08-24&to=2026-08-25')
      .set('Cookie', authCookie());

    expect(res.status).toBe(200);
  });

  it('refuses F&B orders for a DEPARTMENT-scoped holder outside Restaurant', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('POC_MAINTENANCE', { department: 'MAINTENANCE' }));
    const res = await request(createApp())
      .get('/api/v1/reports/fnb-orders?from=2026-08-24&to=2026-08-25')
      .set('Cookie', authCookie());
    expect(res.status).toBe(403);
  });

  it('builds the F&B orders report: volume includes cancelled, revenue/top items exclude it, prep time from preparingAt->readyAt', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
    mockPrisma.fnbOrder.findMany.mockResolvedValue([
      {
        id: 'fnb_1',
        referenceNo: 'FNB-001',
        type: 'DINE_IN',
        status: 'SERVED',
        unit: { code: 'R01' },
        guestName: 'Juan',
        createdAt: new Date('2026-08-24T09:00:00+08:00'),
        preparingAt: new Date('2026-08-24T09:05:00+08:00'),
        readyAt: new Date('2026-08-24T09:25:00+08:00'), // 20 min prep
        subtotal: '500.00',
        lines: [{ menuItemName: 'Adobo', qty: 2, unitPrice: '150.00' }],
      },
      {
        id: 'fnb_2',
        referenceNo: 'FNB-002',
        type: 'ROOM_SERVICE',
        status: 'CANCELLED',
        unit: { code: 'R02' },
        guestName: 'Maria',
        createdAt: new Date('2026-08-24T10:00:00+08:00'),
        preparingAt: null,
        readyAt: null,
        subtotal: '300.00',
        lines: [{ menuItemName: 'Sisig', qty: 1, unitPrice: '300.00' }],
      },
      {
        id: 'fnb_3',
        referenceNo: 'FNB-003',
        type: 'DINE_IN',
        status: 'SERVED',
        unit: null,
        guestName: null,
        createdAt: new Date('2026-08-24T11:00:00+08:00'),
        preparingAt: new Date('2026-08-24T11:00:00+08:00'),
        readyAt: new Date('2026-08-24T11:10:00+08:00'), // 10 min prep
        subtotal: '150.00',
        lines: [{ menuItemName: 'Adobo', qty: 1, unitPrice: '150.00' }],
      },
    ]);

    const res = await request(createApp())
      .get('/api/v1/reports/fnb-orders?from=2026-08-24&to=2026-08-25')
      .set('Cookie', authCookie());

    expect(res.status).toBe(200);
    const { summary, rows } = res.body.report;
    expect(summary.totalVolume).toBe(3); // includes the cancelled order
    expect(summary.totalRevenue).toBe(650); // 500 + 150, cancelled 300 excluded
    expect(summary.avgPrepTimeMinutes).toBe(15); // (20 + 10) / 2
    expect(summary.topItems).toEqual([{ itemName: 'Adobo', qty: 3 }]); // Sisig excluded (cancelled order)
    const cancelled = rows.find((r: { id: string }) => r.id === 'fnb_2');
    expect(cancelled.prepTimeMinutes).toBeNull();
    expect(cancelled.subtotal).toBe(300); // still shown on the row itself, just excluded from revenue
  });

  it('returns null avgPrepTimeMinutes and zero revenue/volume when no orders are in range', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
    mockPrisma.fnbOrder.findMany.mockResolvedValue([]);

    const res = await request(createApp())
      .get('/api/v1/reports/fnb-orders?from=2026-08-24&to=2026-08-25')
      .set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(res.body.report.summary).toEqual({
      totalVolume: 0,
      totalRevenue: 0,
      avgPrepTimeMinutes: null,
      topItems: [],
    });
  });

  // Client decision, 2026-08-26: this report is gated by oversight role
  // (SYSTEM_ADMIN, RESORT_MANAGER, or any role holding amenity:manage/
  // amenity:approve), not the ordinary report:view ALL/DEPARTMENT split
  // — amenities have no single owning department. POC_HOUSEKEEPING holds
  // amenity:approve, so it's allowed even though its report:view is only
  // DEPARTMENT-scoped; RESTAURANT_MANAGER and POC_MAINTENANCE hold
  // neither amenity:manage nor amenity:approve and are refused despite
  // holding report:view.
  it('allows amenity utilisation for SYSTEM_ADMIN, RESORT_MANAGER, and POC_HOUSEKEEPING (amenity:approve holder)', async () => {
    mockPrisma.amenityRequest.findMany.mockResolvedValue([]);

    for (const role of ['SYSTEM_ADMIN', 'RESORT_MANAGER', 'POC_HOUSEKEEPING']) {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole(role, { department: 'HOUSEKEEPING' }));
      const res = await request(createApp())
        .get('/api/v1/reports/amenity-utilisation?from=2026-08-24&to=2026-08-25')
        .set('Cookie', authCookie());
      expect(res.status).toBe(200);
    }
  });

  it('refuses amenity utilisation for report:view holders without an amenity oversight role', async () => {
    for (const [role, department] of [
      ['RESTAURANT_MANAGER', 'RESTAURANT'],
      ['POC_MAINTENANCE', 'MAINTENANCE'],
      ['OWNER', 'MANAGEMENT'],
      ['CASHIER', 'FRONT_OFFICE'],
    ] as const) {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole(role, { department }));
      const res = await request(createApp())
        .get('/api/v1/reports/amenity-utilisation?from=2026-08-24&to=2026-08-25')
        .set('Cookie', authCookie());
      expect(res.status).toBe(403);
    }
  });

  it('builds the amenity utilisation report: qty issued only counts requests that were actually issued, loss/damage tracked per item', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
    mockPrisma.amenityRequest.findMany.mockResolvedValue([
      {
        id: 'am_1',
        referenceNo: 'LWW-AM-0001',
        amenityItemName: 'Beach towel',
        amenityItem: { name: 'Beach towel' },
        unit: { code: 'R01' },
        qty: 2,
        status: 'RETURNED',
        createdAt: new Date('2026-08-24T09:00:00+08:00'),
        issuedAt: new Date('2026-08-24T09:05:00+08:00'),
        returnedAt: new Date('2026-08-24T18:00:00+08:00'),
        conditionOnReturn: 'Good',
      },
      {
        id: 'am_2',
        referenceNo: 'LWW-AM-0002',
        amenityItemName: 'Kayak',
        amenityItem: { name: 'Kayak' },
        unit: { code: 'R02' },
        qty: 1,
        status: 'LOST_DAMAGED',
        createdAt: new Date('2026-08-24T10:00:00+08:00'),
        issuedAt: new Date('2026-08-24T10:05:00+08:00'),
        returnedAt: null,
        conditionOnReturn: 'Paddle lost',
      },
      {
        id: 'am_3',
        referenceNo: 'LWW-AM-0003',
        amenityItemName: 'Beach towel',
        amenityItem: { name: 'Beach towel' },
        unit: { code: 'R03' },
        qty: 3,
        status: 'CANCELLED',
        createdAt: new Date('2026-08-24T11:00:00+08:00'),
        issuedAt: null,
        returnedAt: null,
        conditionOnReturn: null,
      },
    ]);

    const res = await request(createApp())
      .get('/api/v1/reports/amenity-utilisation?from=2026-08-24&to=2026-08-25')
      .set('Cookie', authCookie());

    expect(res.status).toBe(200);
    const { summary, rows } = res.body.report;
    expect(summary.totalRequests).toBe(3);
    expect(summary.totalQtyIssued).toBe(3); // 2 (returned) + 1 (lost) — the cancelled 3 never issued
    expect(summary.lostDamagedCount).toBe(1);
    expect(summary.byItem).toEqual(
      expect.arrayContaining([
        { itemName: 'Beach towel', requestCount: 2, qtyIssued: 2, lostDamagedCount: 0 },
        { itemName: 'Kayak', requestCount: 1, qtyIssued: 1, lostDamagedCount: 1 },
      ]),
    );
    const cancelled = rows.find((r: { id: string }) => r.id === 'am_3');
    expect(cancelled.issuedAt).toBeNull();
  });

  // Spec §8.4 item 9: "SYSTEM_ADMIN, RESORT_MANAGER, OWNER only." Unlike
  // the amenity report, this needs no new role-gate function — audit:read
  // is already granted to exactly those three roles and nowhere else, so
  // checking that one permission directly is the whole restriction.
  it('allows the audit extract for SYSTEM_ADMIN, RESORT_MANAGER, and OWNER (the audit:read holders)', async () => {
    mockPrisma.auditLog.findMany.mockResolvedValue([]);

    for (const role of ['SYSTEM_ADMIN', 'RESORT_MANAGER', 'OWNER']) {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole(role));
      const res = await request(createApp())
        .get('/api/v1/reports/audit-extract?from=2026-08-24&to=2026-08-25')
        .set('Cookie', authCookie());
      expect(res.status).toBe(200);
    }
  });

  it('refuses the audit extract for report:view holders without audit:read', async () => {
    for (const [role, department] of [
      ['OPS_SAFETY_SUPERVISOR', 'GROUNDS_SAFETY'],
      ['ADMIN_HEAD', 'FRONT_OFFICE'],
      ['RESTAURANT_MANAGER', 'RESTAURANT'],
    ] as const) {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole(role, { department }));
      const res = await request(createApp())
        .get('/api/v1/reports/audit-extract?from=2026-08-24&to=2026-08-25')
        .set('Cookie', authCookie());
      expect(res.status).toBe(403);
    }
  });

  it('builds the audit extract: resolves actor names, redacted before/after already safe to surface, breakdowns by action/entity/actor', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
    mockPrisma.auditLog.findMany.mockResolvedValue([
      {
        id: 'audit_1',
        actorId: 'user_5',
        actor: { fullName: 'Resort Manager (Demo)' },
        action: 'update',
        entity: 'WorkOrder',
        entityId: 'wo_1',
        ip: '10.0.0.1',
        userAgent: 'Mozilla/5.0',
        before: { status: 'OPEN' },
        after: { status: 'ASSIGNED' },
        createdAt: new Date('2026-08-24T09:00:00+08:00'),
      },
      {
        id: 'audit_2',
        actorId: null,
        actor: null,
        action: 'LOGIN_FAILURE',
        entity: 'Session',
        entityId: 'unknown',
        ip: '10.0.0.2',
        userAgent: null,
        before: null,
        after: null,
        createdAt: new Date('2026-08-24T10:00:00+08:00'),
      },
    ]);

    const res = await request(createApp())
      .get('/api/v1/reports/audit-extract?from=2026-08-24&to=2026-08-25')
      .set('Cookie', authCookie());

    expect(res.status).toBe(200);
    const { summary, rows } = res.body.report;
    expect(summary.totalEvents).toBe(2);
    expect(summary.byAction).toEqual(
      expect.arrayContaining([{ action: 'update', count: 1 }, { action: 'LOGIN_FAILURE', count: 1 }]),
    );
    expect(summary.byEntity).toEqual(
      expect.arrayContaining([{ entity: 'WorkOrder', count: 1 }, { entity: 'Session', count: 1 }]),
    );
    const withActor = rows.find((r: { id: string }) => r.id === 'audit_1');
    expect(withActor.actorName).toBe('Resort Manager (Demo)');
    expect(withActor.before).toBe(JSON.stringify({ status: 'OPEN' }));
    expect(withActor.after).toBe(JSON.stringify({ status: 'ASSIGNED' }));
    const noActor = rows.find((r: { id: string }) => r.id === 'audit_2');
    expect(noActor.actorName).toBe('System');
    expect(noActor.before).toBeNull();
  });
});

describe('GET /api/v1/reports/:key/export', () => {
  it('requires report:export, distinct from report:view', async () => {
    // POC_HOUSEKEEPING holds report:view but not report:export.
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('POC_HOUSEKEEPING', { department: 'HOUSEKEEPING' }));
    const res = await request(createApp())
      .get('/api/v1/reports/work-orders/export?from=2026-08-24&to=2026-08-25&format=csv')
      .set('Cookie', authCookie());
    expect(res.status).toBe(403);
  });

  it('exports the work-orders report as CSV', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
    mockPrisma.workOrder.findMany.mockResolvedValue([
      {
        id: 'wo_1',
        referenceNo: 'WO-001',
        type: 'MAINTENANCE',
        department: 'MAINTENANCE',
        status: 'OPEN',
        unit: { code: 'R01', name: 'Room 1' },
        createdAt: new Date('2026-08-24T10:00:00Z'),
        dueAt: null,
        completedAt: null,
        verifiedAt: null,
      },
    ]);

    const res = await request(createApp())
      .get('/api/v1/reports/work-orders/export?from=2026-08-24&to=2026-08-25&format=csv')
      .set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.text).toContain('Reference,Type,Department');
    expect(res.text).toContain('WO-001,MAINTENANCE,MAINTENANCE');
  });

  it('exports the housekeeping report as CSV', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
    mockPrisma.unitStatusEvent.findMany.mockResolvedValue([
      {
        unitId: 'unit_1',
        toStatus: 'CLEANING',
        actorId: 'user_a',
        createdAt: new Date('2026-08-24T09:00:00+08:00'),
        unit: { code: 'R01', name: 'Room 1' },
        actor: { fullName: 'Attendant A' },
      },
      {
        unitId: 'unit_1',
        toStatus: 'CLEANED',
        actorId: 'user_a',
        createdAt: new Date('2026-08-24T09:30:00+08:00'),
        unit: { code: 'R01', name: 'Room 1' },
        actor: { fullName: 'Attendant A' },
      },
    ]);

    const res = await request(createApp())
      .get('/api/v1/reports/housekeeping/export?from=2026-08-24&to=2026-08-25&format=csv')
      .set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.text).toContain('Unit,Unit name,Attendant');
    expect(res.text).toContain('R01,Room 1,Attendant A');
  });

  it('exports the maintenance log as CSV, carrying authenticated photo URLs', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
    mockPrisma.workOrder.findMany.mockResolvedValue([
      {
        id: 'wo_1',
        referenceNo: 'WO-001',
        title: 'Leaking faucet',
        status: 'VERIFIED',
        unit: { code: 'R01', name: 'Room 1' },
        createdAt: new Date('2026-08-24T09:00:00+08:00'),
        photos: [{ id: 'photo_issue', kind: 'ISSUE', caption: null, file: { storageKey: 'wo1/issue.jpg' } }],
      },
    ]);

    const res = await request(createApp())
      .get('/api/v1/reports/maintenance-log/export?from=2026-08-24&to=2026-08-25&format=csv')
      .set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.text).toContain('Date,Reference,Title');
    expect(res.text).toContain('https://signed.example/wo1/issue.jpg');
  });

  it('exports the F&B orders report as CSV', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
    mockPrisma.fnbOrder.findMany.mockResolvedValue([
      {
        id: 'fnb_1',
        referenceNo: 'FNB-001',
        type: 'DINE_IN',
        status: 'SERVED',
        unit: { code: 'R01' },
        guestName: 'Juan',
        createdAt: new Date('2026-08-24T09:00:00+08:00'),
        preparingAt: new Date('2026-08-24T09:05:00+08:00'),
        readyAt: new Date('2026-08-24T09:25:00+08:00'),
        subtotal: '500.00',
        lines: [{ menuItemName: 'Adobo', qty: 2, unitPrice: '150.00' }],
      },
    ]);

    const res = await request(createApp())
      .get('/api/v1/reports/fnb-orders/export?from=2026-08-24&to=2026-08-25&format=csv')
      .set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.text).toContain('Reference,Type,Status');
    expect(res.text).toContain('FNB-001,DINE_IN,SERVED');
  });

  it('exports the amenity utilisation report as CSV, gated by the same oversight-role check', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
    mockPrisma.amenityRequest.findMany.mockResolvedValue([
      {
        id: 'am_1',
        referenceNo: 'LWW-AM-0001',
        amenityItemName: 'Beach towel',
        amenityItem: { name: 'Beach towel' },
        unit: { code: 'R01' },
        qty: 2,
        status: 'RETURNED',
        createdAt: new Date('2026-08-24T09:00:00+08:00'),
        issuedAt: new Date('2026-08-24T09:05:00+08:00'),
        returnedAt: new Date('2026-08-24T18:00:00+08:00'),
        conditionOnReturn: 'Good',
      },
    ]);

    const res = await request(createApp())
      .get('/api/v1/reports/amenity-utilisation/export?from=2026-08-24&to=2026-08-25&format=csv')
      .set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.text).toContain('Reference,Item,Unit');
    expect(res.text).toContain('LWW-AM-0001,Beach towel,R01');
  });

  it('refuses the amenity utilisation CSV export for report:export holders without an amenity oversight role', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESTAURANT_MANAGER', { department: 'RESTAURANT' }));
    const res = await request(createApp())
      .get('/api/v1/reports/amenity-utilisation/export?from=2026-08-24&to=2026-08-25&format=csv')
      .set('Cookie', authCookie());
    expect(res.status).toBe(403);
  });

  it('exports the audit extract as CSV, with before/after as JSON text columns', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
    mockPrisma.auditLog.findMany.mockResolvedValue([
      {
        id: 'audit_1',
        actorId: 'user_5',
        actor: { fullName: 'Resort Manager (Demo)' },
        action: 'update',
        entity: 'WorkOrder',
        entityId: 'wo_1',
        ip: '10.0.0.1',
        userAgent: 'Mozilla/5.0',
        before: { status: 'OPEN' },
        after: { status: 'ASSIGNED' },
        createdAt: new Date('2026-08-24T09:00:00+08:00'),
      },
    ]);

    const res = await request(createApp())
      .get('/api/v1/reports/audit-extract/export?from=2026-08-24&to=2026-08-25&format=csv')
      .set('Cookie', authCookie());

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.text).toContain('Timestamp,Actor,Action');
    expect(res.text).toContain('Resort Manager (Demo)');
    expect(res.text).toContain('""status"":""ASSIGNED""'); // CSV-doubled quotes around the JSON payload
  });

  it('refuses the audit extract CSV export for report:export holders without audit:read', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESTAURANT_MANAGER', { department: 'RESTAURANT' }));
    const res = await request(createApp())
      .get('/api/v1/reports/audit-extract/export?from=2026-08-24&to=2026-08-25&format=csv')
      .set('Cookie', authCookie());
    expect(res.status).toBe(403);
  });
});

// Build plan stage 5 (spec.md §13 decision 13): three receipts reports —
// detail (accounting record), summary (owner revenue view), by-cashier
// (shift reconciliation). Same billing has no department axis reasoning
// as occupancy: all three refuse a DEPARTMENT-scoped report:view holder
// outright rather than scoping them to a department that doesn't exist
// on Receipt.
describe('GET /api/v1/reports/receipts-detail, receipts-summary, receipts-by-cashier', () => {
  it('refuses all three receipts reports for a DEPARTMENT-scoped report:view holder', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(userWithRole('POC_HOUSEKEEPING', { department: 'HOUSEKEEPING' }));
    for (const key of ['revenue-summary', 'receipts-detail', 'receipts-summary', 'receipts-by-cashier']) {
      const res = await request(createApp())
        .get(`/api/v1/reports/${key}?from=2026-08-24&to=2026-08-25`)
        .set('Cookie', authCookie());
      expect(res.status).toBe(403);
    }
  });

  describe('receipts-detail', () => {
    it('includes a voided receipt as its own row, keeps senior/PWD discounts as separate columns, and excludes the voided row from summary totals', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
      mockPrisma.receipt.findMany.mockResolvedValue([
        {
          billingNumberFull: '83887-08242026-01',
          issuedAt: new Date('2026-08-24T09:00:00+08:00'),
          guestName: 'Roel Villagomez',
          booking: { referenceNo: 'BK-0001' },
          grandTotal: '2200.00',
          totalAmountDue: '1100.00',
          issuedBy: { fullName: 'Yssa (Cashier)' },
          status: 'ISSUED',
          deductions: [
            { type: 'DOWNPAYMENT', amount: '1100.00' },
            { type: 'DISCOUNT_SENIOR', amount: '0.00' },
          ],
          lines: [],
        },
        {
          billingNumberFull: '83887-08242026-02',
          issuedAt: new Date('2026-08-24T10:00:00+08:00'),
          guestName: 'Maria Cruz',
          booking: { referenceNo: 'BK-0002' },
          grandTotal: '1000.00',
          totalAmountDue: '1000.00',
          issuedBy: { fullName: 'Yssa (Cashier)' },
          status: 'VOIDED',
          deductions: [],
          lines: [],
        },
      ]);

      const res = await request(createApp())
        .get('/api/v1/reports/receipts-detail?from=2026-08-24&to=2026-08-25')
        .set('Cookie', authCookie());

      expect(res.status).toBe(200);
      const { summary, rows } = res.body.report;
      expect(rows).toHaveLength(2);
      const voidedRow = rows.find((r: { status: string }) => r.status === 'VOIDED');
      expect(voidedRow).toBeTruthy(); // still appears for the audit record
      const issuedRow = rows.find((r: { status: string }) => r.status === 'ISSUED');
      expect(issuedRow.discountSenior).toBe(0);
      expect(issuedRow.downpayment).toBe(1100);
      expect(summary.totalReceipts).toBe(2);
      expect(summary.issuedCount).toBe(1);
      expect(summary.voidedCount).toBe(1);
      // Only the ISSUED receipt's totals count — the voided receipt's
      // 1000/1000 never shows up here.
      expect(summary.grandTotal).toBe(2200);
      expect(summary.totalAmountDue).toBe(1100);
    });

    // Spec.md §13 decision 17 follow-up (owner review, 2026-11-06): the
    // audit trail only substitutes for a manager approval if the person
    // who would have approved can find it without opening every receipt
    // — so this report, not just the Folio-table badge, must surface a
    // line's override history.
    it('surfaces an overridden line: original amount, current amount, reason, and who — but only overrides that existed by issuance', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
      mockPrisma.receipt.findMany.mockResolvedValue([
        {
          billingNumberFull: '83887-11062026-01',
          issuedAt: new Date('2026-11-06T09:00:00+08:00'),
          guestName: 'Roel Villagomez',
          booking: { referenceNo: 'BK-0001' },
          grandTotal: '2000.00',
          totalAmountDue: '2000.00',
          issuedBy: { fullName: 'Yssa (Cashier)' },
          status: 'ISSUED',
          deductions: [],
          lines: [{ description: 'R01 room charge', amount: '2000.00', sourceChargeId: 'charge_1' }],
        },
      ]);
      mockPrisma.folioChargeOverride.findMany.mockResolvedValue([
        {
          folioChargeId: 'charge_1',
          previousAmount: '2200.00',
          newAmount: '2000.00',
          reason: "Client's loyalty discount, approved on the spot",
          overriddenAt: new Date('2026-11-06T00:30:00.000Z'), // before issuance — applies
          overriddenBy: { fullName: 'Yssa (Cashier)' },
        },
        {
          folioChargeId: 'charge_1',
          previousAmount: '2000.00',
          newAmount: '1800.00',
          reason: 'Override made after this receipt was already issued',
          overriddenAt: new Date('2026-11-07T00:00:00.000Z'), // after issuance — must not apply
          overriddenBy: { fullName: 'Yssa (Cashier)' },
        },
      ]);

      const res = await request(createApp())
        .get('/api/v1/reports/receipts-detail?from=2026-11-06&to=2026-11-06')
        .set('Cookie', authCookie());

      expect(res.status).toBe(200);
      const row = res.body.report.rows[0];
      expect(row.overriddenLineCount).toBe(1);
      expect(row.overrideDetail).toContain('R01 room charge');
      expect(row.overrideDetail).toContain('was 2200');
      expect(row.overrideDetail).toContain('now 2000');
      expect(row.overrideDetail).toContain("Client's loyalty discount, approved on the spot");
      expect(row.overrideDetail).toContain('Yssa (Cashier)');
      // The later override (made after this receipt issued) never
      // touched what this receipt actually billed.
      expect(row.overrideDetail).not.toContain('after this receipt was already issued');
    });

    it('a line with no override history contributes nothing to overriddenLineCount/overrideDetail', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
      mockPrisma.receipt.findMany.mockResolvedValue([
        {
          billingNumberFull: '83887-11062026-02',
          issuedAt: new Date('2026-11-06T09:00:00+08:00'),
          guestName: 'Maria Cruz',
          booking: { referenceNo: 'BK-0002' },
          grandTotal: '1100.00',
          totalAmountDue: '1100.00',
          issuedBy: { fullName: 'Yssa (Cashier)' },
          status: 'ISSUED',
          deductions: [],
          lines: [{ description: 'R02 room charge', amount: '1100.00', sourceChargeId: 'charge_2' }],
        },
      ]);
      mockPrisma.folioChargeOverride.findMany.mockResolvedValue([]);

      const res = await request(createApp())
        .get('/api/v1/reports/receipts-detail?from=2026-11-06&to=2026-11-06')
        .set('Cookie', authCookie());

      expect(res.status).toBe(200);
      const row = res.body.report.rows[0];
      expect(row.overriddenLineCount).toBe(0);
      expect(row.overrideDetail).toBe('');
    });

    it('exports receipts-detail as CSV with per-deduction-type columns', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
      mockPrisma.receipt.findMany.mockResolvedValue([
        {
          billingNumberFull: '83887-08242026-01',
          issuedAt: new Date('2026-08-24T09:00:00+08:00'),
          guestName: 'Roel Villagomez',
          booking: { referenceNo: 'BK-0001' },
          grandTotal: '2200.00',
          totalAmountDue: '1100.00',
          issuedBy: { fullName: 'Yssa (Cashier)' },
          status: 'ISSUED',
          deductions: [{ type: 'DOWNPAYMENT', amount: '1100.00' }],
          lines: [],
        },
      ]);

      const res = await request(createApp())
        .get('/api/v1/reports/receipts-detail/export?from=2026-08-24&to=2026-08-25&format=csv')
        .set('Cookie', authCookie());

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/csv');
      expect(res.text).toContain('Billing No.');
      expect(res.text).toContain('Grand total,Payments on receipt,Discount (promo)');
      expect(res.text).toContain('83887-08242026-01');
    });
  });

  // Decision 101, in the client's words: "GROSS should be all payments".
  describe('revenue-summary', () => {
    const pay = (at: string, amount: string, kind = 'BALANCE') => ({ submittedAt: new Date(at), amount, kind });
    const receipt = (at: string, status: string, deductions: { type: string; amount: string }[] = []) => ({ issuedAt: new Date(at), status, deductions });
    const run = async (from = '2026-08-24', to = '2026-08-25') =>
      (await request(createApp()).get(`/api/v1/reports/revenue-summary?from=${from}&to=${to}`).set('Cookie', authCookie())).body.report;
    beforeEach(() => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('OWNER'));
      mockPrisma.receipt.findMany.mockResolvedValue([]);
      mockPrisma.payment.findMany.mockResolvedValue([]);
    });

    it('shows a discount without subtracting it: ₱10,000 room, ₱2,000 off, ₱8,000 paid', async () => {
      mockPrisma.payment.findMany.mockResolvedValue([pay('2026-08-24T09:00:00+08:00', '8000.00')]);
      mockPrisma.receipt.findMany.mockResolvedValue([receipt('2026-08-24T09:05:00+08:00', 'ISSUED', [{ type: 'DISCOUNT_PROMO', amount: '2000.00' }, { type: 'DOWNPAYMENT', amount: '8000.00' }])]);
      expect((await run()).rows[0]).toEqual({ period: '2026-08-24', gross: 8000, refunds: 0, net: 8000, discounts: 2000, receiptCount: 1, voidedCount: 0 });
    });

    it('counts a payment on the Manila day it was recorded, with or without a receipt', async () => {
      // 7am on the 24th in Manila is still the 23rd in UTC.
      mockPrisma.payment.findMany.mockResolvedValue([pay('2026-08-23T23:00:00Z', '90000.00', 'DOWNPAYMENT'), pay('2026-08-24T15:59:00Z', '95000.00', 'FULL'), pay('2026-08-24T16:00:00Z', '1.00')]);
      const { rows, summary } = await run();
      expect(rows).toMatchObject([{ gross: 185000, net: 185000, receiptCount: 0 }, { gross: 1, net: 1 }]);
      expect(summary.grandTotal).toMatchObject({ gross: 185001, net: 185001 });
    });

    it('takes refunds off, below zero if need be, and leaves corrections with discounts', async () => {
      mockPrisma.payment.findMany.mockResolvedValue([pay('2026-08-24T09:00:00+08:00', '500.00'), pay('2026-08-24T10:00:00+08:00', '1200.50', 'REFUND')]);
      mockPrisma.receipt.findMany.mockResolvedValue([
        receipt('2026-08-24T09:05:00+08:00', 'ISSUED', [{ type: 'REFUND_CORRECTION', amount: '300.00' }, { type: 'DISCOUNT_SENIOR', amount: '20.00' }, { type: 'DISCOUNT_PWD', amount: '1.10' }]),
        receipt('2026-08-24T09:06:00+08:00', 'VOIDED', [{ type: 'DISCOUNT_PROMO', amount: '999.00' }]),
      ]);
      expect((await run()).rows[0]).toMatchObject({ gross: 500, refunds: 1200.5, net: -700.5, discounts: 321.1, receiptCount: 1, voidedCount: 1 });
    });

    it('leaves out deleted payments and those of deleted bookings, and goes by month beyond 31 days', async () => {
      const { rows, summary } = await run('2026-08-01', '2026-09-01');
      expect(summary.granularity).toBe('month');
      expect(rows.map((r: { period: string }) => r.period)).toEqual(['2026-08', '2026-09']);
      expect(mockPrisma.payment.findMany.mock.calls.at(-1)![0].where).toMatchObject({ deletedAt: null, OR: [{ bookingId: null }, { booking: { deletedAt: null } }] });
    });

    it('exports plain numbers', async () => {
      mockPrisma.payment.findMany.mockResolvedValue([pay('2026-08-24T09:00:00+08:00', '228700.00')]);
      const res = await request(createApp()).get('/api/v1/reports/revenue-summary/export?from=2026-08-24&to=2026-08-24&format=csv').set('Cookie', authCookie());
      expect(res.text).toContain('Date,Gross,Refunds,Net,Discounts,Receipts issued (not voided),Receipts voided');
      expect(res.text).toContain('2026-08-24,228700,0,228700,0,0,0');
    });
  });

  describe('receipts-summary', () => {
    // A receipt issued at 7am Manila (2026-08-23T23:00:00Z) must land in
    // the 2026-08-24 Manila bucket, not 2026-08-23 — the exact failure
    // mode a UTC-day grouping would produce.
    it('buckets a receipt issued at 7am Manila into the correct Manila day, not the UTC day', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
      mockPrisma.receipt.findMany.mockResolvedValue([
        {
          issuedAt: new Date('2026-08-23T23:00:00.000Z'), // 2026-08-24T07:00:00+08:00
          grandTotal: '1000.00',
          totalAmountDue: '1000.00',
          status: 'ISSUED',
          deductions: [],
        },
      ]);

      const res = await request(createApp())
        .get('/api/v1/reports/receipts-summary?from=2026-08-24&to=2026-08-25')
        .set('Cookie', authCookie());

      expect(res.status).toBe(200);
      const { rows } = res.body.report;
      const day24 = rows.find((r: { period: string }) => r.period === '2026-08-24');
      const day25 = rows.find((r: { period: string }) => r.period === '2026-08-25');
      expect(day24.receiptCount).toBe(1);
      expect(day24.charges).toBe(1000);
      expect(day25.receiptCount).toBe(0);
    });

    it('uses day granularity for a 31-day-or-less range and month granularity beyond it', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
      mockPrisma.receipt.findMany.mockResolvedValue([]);

      const dayRes = await request(createApp())
        .get('/api/v1/reports/receipts-summary?from=2026-08-01&to=2026-08-31') // 31 days
        .set('Cookie', authCookie());
      expect(dayRes.status).toBe(200);
      expect(dayRes.body.report.summary.granularity).toBe('day');
      expect(dayRes.body.report.rows[0].period).toBe('2026-08-01');

      const monthRes = await request(createApp())
        .get('/api/v1/reports/receipts-summary?from=2026-08-01&to=2026-09-01') // 32 days
        .set('Cookie', authCookie());
      expect(monthRes.status).toBe(200);
      expect(monthRes.body.report.summary.granularity).toBe('month');
      expect(monthRes.body.report.rows[0].period).toBe('2026-08');
    });

    it('excludes a voided receipt from the money columns but counts it in voidedCount', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
      mockPrisma.receipt.findMany.mockResolvedValue([
        {
          issuedAt: new Date('2026-08-24T09:00:00+08:00'),
          grandTotal: '2200.00',
          totalAmountDue: '1100.00',
          status: 'ISSUED',
          deductions: [{ type: 'DOWNPAYMENT', amount: '1100.00' }],
        },
        {
          issuedAt: new Date('2026-08-24T10:00:00+08:00'),
          grandTotal: '500.00',
          totalAmountDue: '500.00',
          status: 'VOIDED',
          deductions: [],
        },
      ]);

      const res = await request(createApp())
        .get('/api/v1/reports/receipts-summary?from=2026-08-24&to=2026-08-25')
        .set('Cookie', authCookie());

      expect(res.status).toBe(200);
      const day24 = res.body.report.rows.find((r: { period: string }) => r.period === '2026-08-24');
      expect(day24.receiptCount).toBe(1);
      expect(day24.voidedCount).toBe(1);
      expect(day24).toMatchObject({ charges: 2200, paymentsOnReceipts: 1100, owedWhenIssued: 1100 });
      expect(res.body.report.summary.grandTotal.voidedCount).toBe(1);
    });

    // The client's own question: "why is 185000 part of deduction, it is payment".
    it.each(['receipts-summary', 'receipts-by-cashier'])('%s keeps payments, discounts and corrections apart, and they add up', async (key) => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
      const receipt = (grandTotal: string, totalAmountDue: string, deductions: { type: string; amount: string }[]) => ({
        issuedById: 'u1', issuedBy: { id: 'u1', fullName: 'Yssa' }, issuedAt: new Date('2026-08-24T09:00:00+08:00'), status: 'ISSUED', grandTotal, totalAmountDue, deductions,
      });
      mockPrisma.receipt.findMany.mockResolvedValue([
        receipt('228700.00', '43700.00', [{ type: 'DOWNPAYMENT', amount: '90000.00' }, { type: 'DOWNPAYMENT', amount: '95000.00' }]),
        receipt('10000.00', '6200.10', [
          { type: 'DISCOUNT_PROMO', amount: '1000.00' },
          { type: 'DISCOUNT_SENIOR', amount: '2000.00' },
          { type: 'DISCOUNT_PWD', amount: '499.90' },
          { type: 'REFUND_CORRECTION', amount: '300.00' },
        ]),
      ]);
      const res = await request(createApp()).get(`/api/v1/reports/${key}?from=2026-08-24&to=2026-08-24`).set('Cookie', authCookie());
      const expected = { charges: 238700, corrections: 300, discounts: 3499.9, paymentsOnReceipts: 185000, owedWhenIssued: 49900.1 };
      expect(res.body.report.rows).toMatchObject([expected]);
      expect(res.body.report.summary.grandTotal).toMatchObject(expected);
      expect(expected.charges - expected.corrections - expected.discounts - expected.paymentsOnReceipts).toBeCloseTo(expected.owedWhenIssued, 2);
    });

    it('exports receipts-summary as CSV', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
      mockPrisma.receipt.findMany.mockResolvedValue([]);

      const res = await request(createApp())
        .get('/api/v1/reports/receipts-summary/export?from=2026-08-24&to=2026-08-25&format=csv')
        .set('Cookie', authCookie());

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/csv');
      expect(res.text).toContain('Date,Charges,Corrections,Discounts,Payments on receipts,Owed when issued,Receipts issued (not voided),Receipts voided');
    });
  });

  describe('receipts-by-cashier', () => {
    it('groups receipts by issuing user, excludes a voided receipt from revenue sums, and counts it in voidedCount', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
      mockPrisma.receipt.findMany.mockResolvedValue([
        {
          issuedById: 'user_cashier_1',
          issuedBy: { id: 'user_cashier_1', fullName: 'Yssa' },
          issuedAt: new Date('2026-08-24T09:00:00+08:00'),
          grandTotal: '2200.00',
          totalAmountDue: '1100.00',
          status: 'ISSUED',
          deductions: [{ type: 'DOWNPAYMENT', amount: '1100.00' }],
        },
        {
          issuedById: 'user_cashier_1',
          issuedBy: { id: 'user_cashier_1', fullName: 'Yssa' },
          issuedAt: new Date('2026-08-24T11:00:00+08:00'),
          grandTotal: '800.00',
          totalAmountDue: '800.00',
          status: 'VOIDED',
          deductions: [],
        },
        {
          issuedById: 'user_cashier_2',
          issuedBy: { id: 'user_cashier_2', fullName: 'Ana' },
          issuedAt: new Date('2026-08-24T12:00:00+08:00'),
          grandTotal: '500.00',
          totalAmountDue: '500.00',
          status: 'ISSUED',
          deductions: [],
        },
      ]);

      const res = await request(createApp())
        .get('/api/v1/reports/receipts-by-cashier?from=2026-08-24&to=2026-08-25')
        .set('Cookie', authCookie());

      expect(res.status).toBe(200);
      const { summary, rows } = res.body.report;
      expect(rows).toHaveLength(2);
      const yssa = rows.find((r: { cashierName: string }) => r.cashierName === 'Yssa');
      expect(yssa.issuedCount).toBe(1);
      expect(yssa.voidedCount).toBe(1);
      expect(yssa.charges).toBe(2200); // the voided 800 never counted
      expect(yssa.paymentsOnReceipts).toBe(1100);
      expect(yssa.discounts).toBe(0);
      expect(yssa.owedWhenIssued).toBe(1100);
      const ana = rows.find((r: { cashierName: string }) => r.cashierName === 'Ana');
      expect(ana.issuedCount).toBe(1);
      expect(ana.voidedCount).toBe(0);
      expect(summary.grandTotal.charges).toBe(2700);
      expect(summary.grandTotal.voidedCount).toBe(1);
    });

    it('exports receipts-by-cashier as CSV', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
      mockPrisma.receipt.findMany.mockResolvedValue([]);

      const res = await request(createApp())
        .get('/api/v1/reports/receipts-by-cashier/export?from=2026-08-24&to=2026-08-25&format=csv')
        .set('Cookie', authCookie());

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/csv');
      expect(res.text).toContain('Issued by,Receipts issued (not voided),Charges,Corrections,Discounts,Payments on receipts,Owed when issued,Receipts voided');
    });
  });

  describe('receipts-voids', () => {
    const voided = (over: object) => ({
      billingNumberFull: 'X-01', externalBookingRef: '11111', guestName: 'Ana Peña', grandTotal: '9000.00', status: 'VOIDED',
      issuedAt: new Date('2026-08-20T10:00:00+08:00'), voidedAt: new Date('2026-08-24T09:14:00+08:00'),
      issuedBy: { fullName: 'Yssa' }, voidedBy: { fullName: 'Ben' }, voidReasonKey: 'WRONG_CHARGE', voidReason: null, ...over,
    });

    it('counts by reason and person on the day of the void, and never guesses an old reason', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('CASHIER'));
      mockPrisma.receipt.findMany.mockResolvedValue([
        voided({ voidReasonKey: null, voidReason: 'Reissued as X-02 to show what the guest has paid', grandTotal: '500.50' }),
        voided({ voidReasonKey: 'REISSUED_FOR_PAYMENT', voidedBy: { fullName: 'Yssa' } }),
        voided({}),
        voided({ voidReason: 'Rate was for weekday' }),
      ]);
      const res = await request(createApp()).get('/api/v1/reports/receipts-voids?from=2026-08-24&to=2026-08-25').set('Cookie', authCookie());
      expect(res.status).toBe(200);
      expect(mockPrisma.receipt.findMany.mock.calls.at(-1)![0].where).toEqual({
        status: 'VOIDED',
        voidedAt: { gte: expect.any(Date), lt: expect.any(Date) },
      });
      expect(res.body.report.summary).toEqual({
        byReason: [
          { name: 'Wrong price or charge', count: 2, amount: 18000 },
          { name: 'Reissued to show payment', count: 1, amount: 9000 },
          { name: 'Before reasons were recorded', count: 1, amount: 500.5 },
        ],
        byPerson: [{ name: 'Ben', count: 3, amount: 18500.5 }, { name: 'Yssa', count: 1, amount: 9000 }],
        total: { count: 4, amount: 27500.5 },
      });
    });

    it('exports everything needed to filter in Excel', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('RESORT_MANAGER'));
      mockPrisma.receipt.findMany.mockResolvedValue([voided({ voidReason: '=1+1, twice' })]);
      const res = await request(createApp()).get('/api/v1/reports/receipts-voids/export?from=2026-08-24&to=2026-08-25&format=csv').set('Cookie', authCookie());
      expect(res.text).toBe(
        '\uFEFFVoided at,Receipt,Booking number,Guest,Amount voided,Reason,Note,Voided by,Issued at,Issued by\r\n' +
          `2026-08-24 09:14:00,X-01,11111,Ana Peña,9000,Wrong price or charge,"'=1+1, twice",Ben,2026-08-20 10:00:00,Yssa\r\n`,
      );
    });

    it('is refused with department-only report access, like the other receipt reports', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(userWithRole('POC_HOUSEKEEPING'));
      const res = await request(createApp()).get('/api/v1/reports/receipts-voids?from=2026-08-24&to=2026-08-25').set('Cookie', authCookie());
      expect(res.status).toBe(403);
    });
  });
});
