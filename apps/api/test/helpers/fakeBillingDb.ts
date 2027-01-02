/* eslint-disable @typescript-eslint/no-explicit-any -- rows of every table share one shape here */
import { runInTransaction } from '../../src/lib/transaction.js';
import { Prisma } from '@prisma/client';

// A small in-memory stand-in for the tables room billing touches, for
// tests about what the money adds up to rather than which calls were
// made. It keeps the two guarantees that code leans on: the unique
// (room, date) key, and a transaction that rolls back.

export type Row = Record<string, any>;
type Where = Record<string, any> | undefined;

function same(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return (a ?? null) === (b ?? null);
}

function knownError(code: string) {
  return new Prisma.PrismaClientKnownRequestError(code, { code, clientVersion: 'test' });
}

// A real database refuses a column it doesn't have; so must this, or a test
// passes on a write that fails in production (decision 61).
const COLUMNS = new Map(Prisma.dmmf.datamodel.models.map((m) => [m.name.charAt(0).toLowerCase() + m.name.slice(1), new Set(m.fields.map((f) => f.name))]));
function assertColumns(model: string, data: Row) {
  const unknown = Object.keys(data).filter((key) => !COLUMNS.get(model)?.has(key));
  if (unknown.length > 0) throw new Error(`fakeBillingDb: ${model} has no column ${unknown.join(', ')}`);
}

export function createFakeBillingDb() {
  let tables: Record<string, Row[]> = {};
  let nextId = 1;
  const table = (name: string) => (tables[name] ??= []);

  // Relations: how to find the related row(s) from one row.
  const relations: Record<string, Record<string, (row: Row) => Row | Row[] | null>> = {
    bookingUnit: {
      unit: (r) => table('unit').find((u) => u.id === r.unitId) ?? null,
      booking: (r) => table('booking').find((b) => b.id === r.bookingId) ?? null,
      nights: (r) => table('roomNight').filter((n) => n.bookingUnitId === r.id),
    },
    booking: {
      units: (r) => table('bookingUnit').filter((u) => u.bookingId === r.id),
      createdBy: () => ({ fullName: 'Test Person' }),
      ratePlan: (r) => table('ratePlan').find((p) => p.id === r.ratePlanId) ?? null,
      exclusiveNights: (r) => table('bookingNight').filter((n) => n.bookingId === r.id),
    },
    unit: { unitType: (r) => table('unitType').find((t) => t.id === r.unitTypeId) ?? null },
    folioCharge: {
      ratePlan: (r) => table('ratePlan').find((p) => p.id === r.ratePlanId) ?? null,
      overrides: (r) => table('folioChargeOverride').filter((o) => o.folioChargeId === r.id),
    },
    roomNight: { ratePlan: (r) => table('ratePlan').find((p) => p.id === r.ratePlanId) ?? null },
    ratePlan: {
      rates: (r) => table('ratePlanRate').filter((x) => x.ratePlanId === r.id),
      brackets: (r) => table('ratePlanBracket').filter((x) => x.ratePlanId === r.id),
    },
    bookingNight: {
      ratePlan: (r) => table('ratePlan').find((p) => p.id === r.ratePlanId) ?? null,
      bands: (r) => table('bookingNightBand').filter((b) => b.bookingNightId === r.id),
    },
    payment: { booking: (r) => table('booking').find((b) => b.id === r.bookingId) ?? null, submittedBy: () => ({ fullName: 'Test Person' }), settlements: (r) => table('folioSettlement').filter((x) => x.paymentId === r.id) },
    folioSettlement: { receipt: (r) => table('receipt').find((x) => x.id === r.receiptId) ?? null },
    receipt: {
      lines: (r) => table('receiptLine').filter((x) => x.receiptId === r.id),
      deductions: (r) => table('receiptDeduction').filter((x) => x.receiptId === r.id),
    },
    receiptBooking: { receipt: (r) => table('receipt').find((x) => x.id === r.receiptId) ?? null },
    receiptDeduction: { receipt: (r) => table('receipt').find((x) => x.id === r.receiptId) ?? null },
    receiptLine: { receipt: (r) => table('receipt').find((x) => x.id === r.receiptId) ?? null },
  };
  const targets: Record<string, string> = { unit: 'unit', booking: 'booking', nights: 'roomNight', exclusiveNights: 'bookingNight', bands: 'bookingNightBand', units: 'bookingUnit', unitType: 'unitType', ratePlan: 'ratePlan', overrides: 'folioChargeOverride', rates: 'ratePlanRate', brackets: 'ratePlanBracket', receipt: 'receipt', settlements: 'folioSettlement', createdBy: 'user', submittedBy: 'user', lines: 'receiptLine', deductions: 'receiptDeduction' };

  function matches(model: string, row: Row, where: Where): boolean {
    return Object.entries(where ?? {}).every(([key, want]) => {
      if (want === undefined) return true;
      if (key === 'OR') return (want as Where[]).some((w) => matches(model, row, w));
      const relation = relations[model]?.[key];
      if (relation) return matches(targets[key]!, (relation(row) as Row) ?? {}, want);
      if (want && typeof want === 'object' && !(want instanceof Date)) {
        if ('in' in want) return want.in.includes(row[key]);
        if ('not' in want) return !same(row[key], want.not);
        // A compound unique key: { bookingUnitId_date: { … } }.
        if (Object.keys(want).join('_') === key) return matches(model, row, want);
        if ('notIn' in want) return !want.notIn.includes(row[key]);
        throw new Error(`fakeBillingDb: unsupported filter on ${model}.${key}: ${JSON.stringify(want)}`);
      }
      return same(row[key], want);
    });
  }

  function sortRows(rows: Row[], orderBy: Row | undefined): Row[] {
    if (!orderBy) return rows;
    const [key, direction] = Object.entries(orderBy)[0]!;
    // By a related row's column, such as a receipt's issuedAt: not supported,
    // so rows stay in the order they were written.
    if (typeof direction === 'object') return rows;
    const sign = direction === 'desc' ? -1 : 1;
    return rows.map((r, i) => ({ r, i })).sort((a, b) => sign * (Number(a.r[key]) - Number(b.r[key]) || a.i - b.i)).map((x) => x.r);
  }

  function expand(model: string, row: Row, args: Row | undefined): Row {
    const out = { ...row };
    for (const [key, spec] of Object.entries(args?.include ?? {})) {
      // No relation defined: the row was inserted with it already nested.
      if (!relations[model]?.[key]) continue;
      const related = relations[model][key]!(row);
      const inner = spec === true ? undefined : (spec as Row);
      out[key] = Array.isArray(related)
        ? sortRows(related, inner?.orderBy).filter((r) => matches(targets[key]!, r, inner?.where)).slice(0, inner?.take).map((r) => expand(targets[key]!, r, inner))
        : related && expand(targets[key]!, related, inner);
    }
    return out;
  }

  function delegate(model: string) {
    const find = (args: Row = {}) =>
      sortRows(table(model).filter((r) => matches(model, r, args.where)), args.orderBy).map((r) => expand(model, r, args));
    const one = (args: Row) => {
      const row = table(model).find((r) => matches(model, r, args.where));
      if (!row) throw knownError('P2025');
      return row;
    };
    // BookingNightBand rows go with their night, as in the schema.
    const remove = (row: Row) => {
      tables[model] = table(model).filter((r) => r !== row);
      if (model === 'bookingNight') tables.bookingNightBand = table('bookingNightBand').filter((b) => b.bookingNightId !== row.id);
    };
    return {
      findMany: async (args?: Row) => find(args),
      findFirst: async (args?: Row) => find(args)[0] ?? null,
      findUnique: async (args?: Row) => find(args)[0] ?? null,
      findUniqueOrThrow: async (args: Row) => expand(model, one(args), args),
      create: async ({ data, include }: Row) => {
        assertColumns(model, data);
        if (model === 'bookingNight' && table(model).some((r) => r.bookingId === data.bookingId && r.date === data.date)) throw knownError('P2002');
        if (model === 'roomNight' && table(model).some((r) => r.bookingUnitId === data.bookingUnitId && r.date === data.date)) throw knownError('P2002');
        const defaults: Row = model === 'ratePlan' ? { kind: 'ROOM', isActive: true, exclusiveRate: null, includedGuests: null } : model === 'payment' ? { submittedAt: new Date() } : model === 'folioCharge' ? { status: 'POSTED', chargeType: 'OVERNIGHT', parentChargeId: null } : {};
        const { units, lines, deductions, ...plain } = data;
        const row: Row = { id: `${model}_${nextId++}`, deletedAt: null, releasedAt: null, createdAt: new Date(Date.now() + nextId), ...defaults, ...plain };
        table(model).push(row);
        if (units) for (const u of units.create) await delegate('bookingUnit').create({ data: { bookingId: row.id, ...u } });
        for (const line of lines?.create ?? []) await delegate('receiptLine').create({ data: { receiptId: row.id, ...line } });
        for (const d of deductions?.create ?? []) await delegate('receiptDeduction').create({ data: { receiptId: row.id, ...d } });
        return expand(model, row, { include: include ?? (units ? { units: true } : {}) });
      },
      // Only the sequence counter upserts: create it, or add one.
      upsert: async (args: Row) => {
        const row = table(model).find((r) => matches(model, r, args.where));
        if (!row) return delegate(model).create({ data: args.create });
        for (const [key, value] of Object.entries(args.update as Row)) row[key] = value?.increment ? row[key] + value.increment : value;
        return { ...row };
      },
      update: async (args: Row) => {
        assertColumns(model, args.data);
        const row = one(args);
        // Prisma leaves a column alone when its value is undefined.
        for (const [key, value] of Object.entries(args.data)) if (value !== undefined) row[key] = value;
        return expand(model, row, args);
      },
      updateMany: async (args: Row) => {
        assertColumns(model, args.data);
        const rows = table(model).filter((r) => matches(model, r, args.where));
        for (const row of rows) Object.assign(row, args.data);
        return { count: rows.length };
      },
      deleteMany: async (args: Row) => {
        for (const row of table(model).filter((r) => matches(model, r, args.where))) remove(row);
      },
      delete: async (args: Row) => {
        const row = one(args);
        remove(row);
        return row;
      },
    };
  }

  const db: Record<string, any> = {
    // Only for locking a booking that isn't deleted.
    $queryRaw: async (_sql: unknown, id: string) => table('booking').filter((b) => b.id === id && !b.deletedAt),
    $transaction: async (work: (tx: unknown) => Promise<unknown>) => {
      const before = structuredClone(Object.fromEntries(Object.entries(tables)));
      try {
        return await runInTransaction(client, () => work(client));
      } catch (error) {
        tables = before;
        throw error;
      }
    },
  };
  const client: any = new Proxy(db, { get: (target, name: string) => (target[name] ??= delegate(name)) });

  return {
    client,
    rows: (name: string) => table(name),
    insert: (name: string, row: Row) => {
      assertColumns(name, row);
      const full = { ...(name === 'ratePlan' && { kind: 'ROOM' }), deletedAt: null, createdAt: new Date('2026-01-01T00:00:00Z'), ...row };
      table(name).push(full);
      return full;
    },
    reset: () => {
      tables = {};
      nextId = 1;
    },
  };
}
