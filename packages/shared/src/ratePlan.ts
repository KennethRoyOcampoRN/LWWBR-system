export const RATE_PLAN_KIND_KEYS = ['ROOM', 'EXCLUSIVE'] as const;
export type RatePlanKindKey = (typeof RATE_PLAN_KIND_KEYS)[number];
export const RATE_PLAN_KIND_LABELS: Record<RatePlanKindKey, string> = {
  ROOM: 'Per room',
  EXCLUSIVE: 'Exclusive (whole resort)',
};

// One step of an exclusive plan's extra-guest ladder. toGuests is null for
// "and above".
export interface GuestBracket {
  fromGuests: number;
  toGuests: number | null;
  price: number;
}

// What a receipt calls a step: "Extra guests, 11–20".
export function bracketLabel({ fromGuests, toGuests }: Pick<GuestBracket, 'fromGuests' | 'toGuests'>): string {
  if (toGuests === null) return `Extra guests, ${fromGuests} and above`;
  return fromGuests === toGuests ? `Extra guests, ${fromGuests}` : `Extra guests, ${fromGuests}–${toGuests}`;
}
