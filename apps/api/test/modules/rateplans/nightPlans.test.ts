import { describe, expect, it } from 'vitest';
import { findPlanTies, resolvePlanForNight, type DatedPlan } from '../../../src/modules/rateplans/nightPlans.js';

const manila = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) - 8 * 60 * 60 * 1000);
const FRI = 1 << 5;
const SAT = 1 << 6;
const SUN = 1;

function plan(name: string, when: { from?: string; to?: string; weekdays?: number; created?: string } = {}): DatedPlan {
  return {
    id: name, name,
    startDate: when.from ? manila(when.from) : null,
    endDate: when.to ? manila(when.to) : null,
    weekdayMask: when.weekdays ?? null,
    createdAt: new Date(when.created ?? '2026-01-01'),
  };
}
const winner = (plans: DatedPlan[], date: string) => resolvePlanForNight(plans, date)?.plan.name ?? null;

// 2026-12-25 is a Friday.
describe('resolvePlanForNight', () => {
  const weekend = plan('Weekend', { weekdays: FRI | SAT });
  const december = plan('December', { from: '2026-12-01', to: '2026-12-31' });
  const holidays = plan('Holidays', { from: '2026-12-24', to: '2026-12-26' });
  const xmas = plan('Christmas', { from: '2026-12-25', to: '2026-12-25' });

  it('ranks a shorter range over a longer one, a range over weekdays, and never applies a plan with neither', () => {
    const all = [plan('Standard'), weekend, december, holidays, xmas];
    expect(winner(all, '2026-12-25')).toBe('Christmas');
    expect(winner(all, '2026-12-26')).toBe('Holidays');
    expect(winner(all, '2026-12-19')).toBe('December'); // a Saturday
    expect(winner(all, '2027-01-02')).toBe('Weekend');
    expect(winner(all, '2027-01-04')).toBeNull();
  });

  it('includes the first and last day of a range, and nothing outside it', () => {
    expect(['2026-12-23', '2026-12-24', '2026-12-26', '2026-12-27'].map((d) => winner([holidays], d))).toEqual([null, 'Holidays', 'Holidays', null]);
  });

  it('breaks an equal range by fewer weekdays', () => {
    const decFriday = plan('December Fridays', { from: '2026-12-01', to: '2026-12-31', weekdays: FRI });
    expect(winner([december, decFriday], '2026-12-25')).toBe('December Fridays');
    expect(winner([december, decFriday], '2026-12-26')).toBe('December');
  });

  it('settles a genuine tie by newest, and names the plan that lost', () => {
    const newer = plan('Promo', { from: '2026-12-25', to: '2026-12-25', created: '2026-06-01' });
    for (const order of [[xmas, newer], [newer, xmas]]) {
      expect(resolvePlanForNight(order, '2026-12-25')).toMatchObject({ plan: { name: 'Promo' }, tiedWith: ['Christmas'] });
    }
    expect(resolvePlanForNight([xmas, december], '2026-12-25')!.tiedWith).toEqual([]);
  });
});

describe('findPlanTies', () => {
  it('reports both sides of a tie with the dates and which one wins', () => {
    const a = plan('A', { from: '2026-12-20', to: '2026-12-25' });
    const b = plan('B', { from: '2026-12-24', to: '2026-12-29', created: '2026-06-01' });
    const ties = findPlanTies([a, b]);
    expect(ties.get('A')).toEqual([{ planId: 'B', planName: 'B', wins: false, when: 'Thu, Dec 24 to Fri, Dec 25' }]);
    expect(ties.get('B')).toEqual([{ planId: 'A', planName: 'A', wins: true, when: 'Thu, Dec 24 to Fri, Dec 25' }]);
  });

  it('finds weekday plans sharing a day', () => {
    const ties = findPlanTies([plan('Weekend', { weekdays: FRI | SAT }), plan('Sat-Sun', { weekdays: SAT | SUN })]);
    expect(ties.get('Weekend')![0]!.when).toBe('every Sat');
  });

  it.each([
    ['one is more specific', plan('A', { from: '2026-12-24', to: '2026-12-26' }), plan('B', { from: '2026-12-25', to: '2026-12-25' })],
    ['equal ranges never share a date', plan('A', { from: '2026-12-01', to: '2026-12-02' }), plan('B', { from: '2026-12-03', to: '2026-12-04' })],
    ['equal ranges share dates but not weekdays', plan('A', { from: '2026-12-01', to: '2026-12-31', weekdays: FRI }), plan('B', { from: '2026-12-01', to: '2026-12-31', weekdays: SAT })],
    ['neither has dates or weekdays', plan('A'), plan('B')],
  ])('stays quiet when %s', (_name, a, b) => {
    expect(findPlanTies([a, b]).get('A')).toEqual([]);
  });
});
