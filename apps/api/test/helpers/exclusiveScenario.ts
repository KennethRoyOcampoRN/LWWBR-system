import type { Row } from './fakeBillingDb.js';

type Insert = (name: string, row: Row) => unknown;
export const manila = (date: string) => new Date(`${date}T00:00:00+08:00`);

export const LADDER = [
  { fromGuests: 1, toGuests: 10, price: 5000 },
  { fromGuests: 11, toGuests: 20, price: 9000 },
];

// Two exclusive plans that include 8 guests each, and five units. What the
// rooms sleep must never matter to an exclusive booking.
export function seedResort(insert: Insert) {
  insert('user', { id: 'boss', employeeCode: 'LWW-1', fullName: 'Boss', email: null, department: 'MANAGEMENT', isActive: true, mustChangePassword: false, roles: [{ role: { key: 'SYSTEM_ADMIN' } }] });
  insert('unitType', { id: 'fam', name: 'Family', defaultCapacity: 4 });
  insert('unitType', { id: 'dorm', name: 'Dorm', defaultCapacity: 10 });
  insert('unitType', { id: 'cot', name: 'Cottage', defaultCapacity: 20 });
  for (const [id, unitTypeId, type] of [['R01', 'fam', 'ROOM'], ['R02', 'fam', 'ROOM'], ['R03', 'dorm', 'ROOM'], ['R09', 'fam', 'ROOM'], ['C01', 'cot', 'COTTAGE']] as const) {
    insert('unit', { id, code: id, name: id, unitTypeId, type, status: 'READY' });
  }
  insert('ratePlan', { id: 'std', name: 'Standard', kind: 'ROOM', isActive: true, startDate: null, endDate: null, weekdayMask: null, exclusiveRate: null });
  for (const unitTypeId of ['fam', 'dorm', 'cot']) insert('ratePlanRate', { id: `std_${unitTypeId}`, ratePlanId: 'std', unitTypeId, rate: 1500, dayTourRate: 500, extraPersonRate: 300 });
  exclusivePlan(insert, 'xwd', 'Weekdays', 0b0011111, 80000);
  exclusivePlan(insert, 'xwe', 'Weekends', 0b1100000, 100000);
}

export function exclusivePlan(insert: Insert, id: string, name: string, weekdayMask: number | null, exclusiveRate: number | null, brackets: { fromGuests: number; toGuests: number | null; price: number }[] = LADDER, includedGuests: number | null = 8) {
  insert('ratePlan', { id, name, kind: 'EXCLUSIVE', isActive: true, startDate: null, endDate: null, weekdayMask, exclusiveRate, includedGuests });
  brackets.forEach((b, i) => insert('ratePlanBracket', { id: `${id}_${i}`, ratePlanId: id, ...b }));
}
