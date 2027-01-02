import { addDays, daysBetween, formatNight, manilaDateKey, weekdayOf } from '../../lib/manilaDate.js';

// Which rate plan prices a given night (spec.md §13 decision 58). Pure:
// callers pass every active plan.

export interface DatedPlan {
  id: string;
  name: string;
  startDate: Date | null;
  endDate: Date | null;
  weekdayMask: number | null;
  createdAt: Date;
}

interface PlanRule {
  range: { from: string; to: string; days: number } | null;
  weekdays: number;
  weekdayCount: number;
}

const EVERY_DAY = 0b1111111;

// Null for a plan with neither dates nor weekdays: it never applies by
// itself, only as a booking's fallback or when a cashier picks it.
function ruleOf(plan: DatedPlan): PlanRule | null {
  const range =
    plan.startDate && plan.endDate
      ? { from: manilaDateKey(plan.startDate), to: manilaDateKey(plan.endDate), days: daysBetween(manilaDateKey(plan.startDate), manilaDateKey(plan.endDate)) + 1 }
      : null;
  if (!range && !plan.weekdayMask) return null;
  const weekdays = plan.weekdayMask || EVERY_DAY;
  return { range, weekdays, weekdayCount: [0, 1, 2, 3, 4, 5, 6].filter((d) => (weekdays >> d) & 1).length };
}

function covers(rule: PlanRule, date: string): boolean {
  if (rule.range && (date < rule.range.from || date > rule.range.to)) return false;
  return ((rule.weekdays >> weekdayOf(date)) & 1) === 1;
}

// Negative when a is more specific. A date range beats weekdays alone, a
// shorter range beats a longer one, then fewer weekdays beat more.
function compareRules(a: PlanRule, b: PlanRule): number {
  if (!a.range !== !b.range) return a.range ? -1 : 1;
  if (a.range && b.range && a.range.days !== b.range.days) return a.range.days - b.range.days;
  return a.weekdayCount - b.weekdayCount;
}

function newestFirst(a: DatedPlan, b: DatedPlan): number {
  return b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1);
}

// tiedWith names plans that were exactly as specific and lost only by
// being older.
export function resolvePlanForNight<T extends DatedPlan>(plans: T[], date: string): { plan: T; tiedWith: string[] } | null {
  const candidates = plans
    .flatMap((plan) => {
      const rule = ruleOf(plan);
      return rule && covers(rule, date) ? [{ plan, rule }] : [];
    })
    .sort((a, b) => compareRules(a.rule, b.rule) || newestFirst(a.plan, b.plan));
  const winner = candidates[0];
  if (!winner) return null;
  return {
    plan: winner.plan,
    tiedWith: candidates.slice(1).filter((c) => compareRules(c.rule, winner.rule) === 0).map((c) => c.plan.name),
  };
}

export interface PlanTie {
  planId: string;
  planName: string;
  wins: boolean;
  // "Fri, Dec 25", "Thu, Dec 24 to Sat, Dec 26", or "every Sat".
  when: string;
}

const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function whenBothApply(a: PlanRule, b: PlanRule): string | null {
  if (!a.range || !b.range) {
    const shared = WEEKDAY_NAMES.filter((_, day) => (a.weekdays & b.weekdays) >> day & 1);
    return shared.length > 0 ? `every ${shared.join(', ')}` : null;
  }
  const from = a.range.from > b.range.from ? a.range.from : b.range.from;
  const to = a.range.to < b.range.to ? a.range.to : b.range.to;
  let first: string | null = null;
  let last = '';
  for (let date = from; date <= to; date = addDays(date, 1)) {
    if (!covers(a, date) || !covers(b, date)) continue;
    first ??= date;
    last = date;
  }
  if (!first) return null;
  return first === last ? formatNight(first) : `${formatNight(first)} to ${formatNight(last)}`;
}

// Pairs of plans that are equally specific on some shared date, so only
// their creation order decides. Shown where an admin can fix it; the
// counter just gets the winner.
export function findPlanTies(plans: DatedPlan[]): Map<string, PlanTie[]> {
  const ties = new Map<string, PlanTie[]>(plans.map((p) => [p.id, []]));
  const ruled = plans.flatMap((plan) => {
    const rule = ruleOf(plan);
    return rule ? [{ plan, rule }] : [];
  });
  for (const [i, a] of ruled.entries()) {
    for (const b of ruled.slice(i + 1)) {
      if (compareRules(a.rule, b.rule) !== 0) continue;
      const when = whenBothApply(a.rule, b.rule);
      if (!when) continue;
      const aWins = newestFirst(a.plan, b.plan) < 0;
      ties.get(a.plan.id)!.push({ planId: b.plan.id, planName: b.plan.name, wins: aWins, when });
      ties.get(b.plan.id)!.push({ planId: a.plan.id, planName: a.plan.name, wins: !aWins, when });
    }
  }
  return ties;
}
