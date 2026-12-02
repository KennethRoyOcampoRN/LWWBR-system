import { describe, expect, it } from 'vitest';
import {
  allowedManualTransitions,
  allowedOverrideTransitions,
  canOverrideAutomaticTransition,
  canTransition,
  getTransition,
  RETIRED_UNIT_STATUS_KEYS,
  UNIT_STATUS_KEYS,
  UNIT_STATUS_TRANSITIONS,
  type UnitStatusKey,
} from '../src/unitStatus.js';

describe('unit status transition table (spec §7.1, revised 2026-08-22: INSPECTED retired)', () => {
  it('follows the 5-state main cycle in order', () => {
    expect(canTransition('VACANT_DIRTY', 'CLEANING')).toBe(true);
    expect(canTransition('CLEANING', 'CLEANED')).toBe(true);
    expect(canTransition('CLEANED', 'READY')).toBe(true);
    expect(canTransition('READY', 'OCCUPIED')).toBe(true);
    expect(canTransition('OCCUPIED', 'VACANT_DIRTY')).toBe(true);
  });

  it('rejects skipping VACANT_DIRTY -> CLEANED, the one hop decision 50 did not open', () => {
    expect(canTransition('VACANT_DIRTY', 'CLEANED')).toBe(false);
  });

  it('allows CLEANING -> READY directly (spec.md §13 decision 50), the same shortcut decision 42 gave VACANT_DIRTY -> READY', () => {
    // Client decision, 2026-12-02: a room found Ready mid-cleaning (a
    // false-dirty tile, a quick touch-up) had nowhere to go but through
    // CLEANED first. Added, not substituted — CLEANING -> CLEANED still
    // works for whoever wants the slower, recorded path.
    const direct = getTransition('CLEANING', 'READY');
    expect(direct?.permission).toBe('unit:update_status');
    expect(direct?.trigger).toBe('manual');
    expect(canTransition('CLEANING', 'CLEANED')).toBe(true);
  });

  it('allows VACANT_DIRTY -> READY directly (spec.md §13 decision 42), alongside the CLEANING/CLEANED path, not instead of it', () => {
    // Client decision, 2026-11-26: at 16 units with one or two
    // housekeepers, forcing a morning turnover through three manual
    // clicks was ceremony, not an audit trail. Added, not substituted —
    // VACANT_DIRTY -> CLEANING and CLEANED -> READY both still work for
    // whoever wants a record of when cleaning started/finished.
    const direct = getTransition('VACANT_DIRTY', 'READY');
    expect(direct?.permission).toBe('unit:update_status');
    expect(direct?.trigger).toBe('manual');
    expect(canTransition('VACANT_DIRTY', 'CLEANING')).toBe(true);
  });

  it('rejects going backwards', () => {
    expect(canTransition('CLEANED', 'CLEANING')).toBe(false);
    expect(canTransition('OCCUPIED', 'READY')).toBe(false);
  });

  it('no longer has INSPECTED anywhere in the forward-looking status list', () => {
    expect(UNIT_STATUS_KEYS).not.toContain('INSPECTED');
    // Retired, not forgotten — still its own list, for historical display
    // code (the timeline) to type against, just never reachable going
    // forward. See unitStatus.ts's RETIRED_UNIT_STATUS_KEYS comment.
    expect(RETIRED_UNIT_STATUS_KEYS).toEqual(['INSPECTED']);
  });

  it('allows OUT_OF_ORDER and BLOCKED from almost every state', () => {
    for (const status of UNIT_STATUS_KEYS) {
      if (status === 'OUT_OF_ORDER' || status === 'BLOCKED') continue;
      if (status === 'OCCUPIED') {
        // Spec doesn't list BLOCKED as reachable from an occupied unit —
        // you can't declare a guest's room "closed for renovation."
        expect(canTransition(status, 'OUT_OF_ORDER')).toBe(true);
        continue;
      }
      expect(canTransition(status, 'OUT_OF_ORDER')).toBe(true);
      expect(canTransition(status, 'BLOCKED')).toBe(true);
    }
  });

  it('opens OUT_OF_ORDER and BLOCKED to all three real exits (spec.md §13 decision 50), not only VACANT_DIRTY', () => {
    // Client decision, 2026-12-02: a repaired or unblocked room used to
    // have exactly one way out, forcing the system-admin-only Force
    // status correction panel for an ordinary move. Both now open fully
    // to each other and to READY, under the same unit:block permission
    // each already used for its own blocking direction — OCCUPIED stays
    // unreachable from either, by construction (see the test below).
    for (const to of ['VACANT_DIRTY', 'READY', 'BLOCKED'] as const) {
      const t = getTransition('OUT_OF_ORDER', to);
      expect(t?.permission).toBe('unit:block');
      expect(t?.trigger).toBe('manual');
    }
    for (const to of ['VACANT_DIRTY', 'READY', 'OUT_OF_ORDER'] as const) {
      const t = getTransition('BLOCKED', to);
      expect(t?.permission).toBe('unit:block');
      expect(t?.trigger).toBe('manual');
    }
    expect(new Set(UNIT_STATUS_TRANSITIONS.OUT_OF_ORDER.map((t) => t.to))).toEqual(
      new Set(['VACANT_DIRTY', 'READY', 'BLOCKED']),
    );
    expect(new Set(UNIT_STATUS_TRANSITIONS.BLOCKED.map((t) => t.to))).toEqual(
      new Set(['VACANT_DIRTY', 'READY', 'OUT_OF_ORDER']),
    );
  });

  it('allows CLEANED and READY back to VACANT_DIRTY directly (spec.md §13 decision 50) — the second ceremony cut', () => {
    // Client decision, 2026-12-02: a room found dirty again at final
    // inspection, or before anyone checked in, used to have no manual
    // way back to VACANT_DIRTY either.
    expect(getTransition('CLEANED', 'VACANT_DIRTY')?.permission).toBe('unit:update_status');
    expect(getTransition('CLEANED', 'VACANT_DIRTY')?.trigger).toBe('manual');
    expect(getTransition('READY', 'VACANT_DIRTY')?.permission).toBe('unit:update_status');
    expect(getTransition('READY', 'VACANT_DIRTY')?.trigger).toBe('manual');
  });

  it("OCCUPIED stays the one exception to decision 50's otherwise-open graph — unreachable by any manual move, from any state", () => {
    // Nothing manual may set a room to OCCUPIED (it's derived from a
    // live BookingUnit) — unit:force_status is the only way to enter
    // it. Decision 50 deliberately leaves OCCUPIED's own existing exits
    // (the automatic VACANT_DIRTY, and the pre-existing manual
    // OUT_OF_ORDER) untouched; it's entry into OCCUPIED that must stay
    // impossible by any manual move, from every other state.
    for (const from of UNIT_STATUS_KEYS) {
      if (from === 'OCCUPIED') continue;
      expect(UNIT_STATUS_TRANSITIONS[from].some((t) => t.to === 'OCCUPIED' && t.trigger === 'manual')).toBe(false);
    }
  });

  it('CLEANED -> READY is now a normal manual transition gated by unit:update_status, not workorder:verify', () => {
    // Client decision, 2026-08-22: the person who cleans the room is the
    // same person who marks it ready — no separate QC handoff, so this
    // uses the same housekeeping permission as the two transitions
    // before it in the cycle, and is no longer automatic-only.
    const readyTransition = getTransition('CLEANED', 'READY');
    expect(readyTransition?.permission).toBe('unit:update_status');
    expect(readyTransition?.trigger).toBe('manual');
  });

  it('marks only the two booking-driven transitions as automatic (down from three before INSPECTED was retired)', () => {
    expect(getTransition('READY', 'OCCUPIED')?.trigger).toBe('automatic');
    expect(getTransition('OCCUPIED', 'VACANT_DIRTY')?.trigger).toBe('automatic');
    expect(UNIT_STATUS_TRANSITIONS.CLEANED.every((t) => t.trigger === 'manual')).toBe(true);
  });

  it('never resolves a transition into the retired INSPECTED status', () => {
    // Cast needed since 'INSPECTED' is deliberately no longer a valid
    // UnitStatusKey — this proves nothing in the table can produce it.
    expect(canTransition('CLEANED', 'INSPECTED' as UnitStatusKey)).toBe(false);
  });

  it('a stale/retired `from` status degrades to no transitions available, rather than throwing', () => {
    // A live Unit row can still hold INSPECTED until someone force-
    // corrects it after this deploy (Postgres can't cleanly drop an
    // enum value already referenced by data, so it stays in the Prisma
    // enum). getTransition/canTransition must not crash on it.
    const retired = 'INSPECTED' as UnitStatusKey;
    expect(() => getTransition(retired, 'READY')).not.toThrow();
    expect(getTransition(retired, 'READY')).toBeUndefined();
    expect(canTransition(retired, 'READY')).toBe(false);
  });
});

describe('allowedManualTransitions', () => {
  it('returns only manual transitions the given permissions actually grant', () => {
    const housekeeping = { 'unit:update_status': 'ALL' };
    expect(allowedManualTransitions('CLEANING', housekeeping)).toEqual(['CLEANED', 'READY']);
    expect(allowedManualTransitions('CLEANED', housekeeping)).toEqual(['READY', 'VACANT_DIRTY']);
  });

  it('never includes automatic-only transitions, even for a caller with unit:manage', () => {
    const admin = { 'unit:manage': 'ALL', 'unit:block': 'ALL', 'unit:update_status': 'ALL' };
    expect(allowedManualTransitions('READY', admin)).not.toContain('OCCUPIED');
  });

  it('returns an empty list when the caller holds none of the required permissions', () => {
    expect(allowedManualTransitions('VACANT_DIRTY', {})).toEqual([]);
  });

  it('degrades to an empty list, not a crash, for a stale/retired `from` status', () => {
    const retired = 'INSPECTED' as UnitStatusKey;
    expect(() => allowedManualTransitions(retired, { 'unit:manage': 'ALL' })).not.toThrow();
    expect(allowedManualTransitions(retired, { 'unit:manage': 'ALL' })).toEqual([]);
  });
});

describe('canOverrideAutomaticTransition / allowedOverrideTransitions', () => {
  it('allows SYSTEM_ADMIN to override both remaining automatic transitions', () => {
    expect(canOverrideAutomaticTransition(['SYSTEM_ADMIN'])).toBe(true);
    expect(allowedOverrideTransitions('READY', ['SYSTEM_ADMIN'])).toEqual(['OCCUPIED']);
    expect(allowedOverrideTransitions('OCCUPIED', ['SYSTEM_ADMIN'])).toEqual(['VACANT_DIRTY']);
  });

  it('excludes RESORT_MANAGER, even though it holds unit:manage same as SYSTEM_ADMIN', () => {
    expect(canOverrideAutomaticTransition(['RESORT_MANAGER'])).toBe(false);
    expect(allowedOverrideTransitions('READY', ['RESORT_MANAGER'])).toEqual([]);
  });

  it('CLEANED no longer offers an override at all — its only automatic-only transition was retired with INSPECTED', () => {
    expect(allowedOverrideTransitions('CLEANED', ['SYSTEM_ADMIN'])).toEqual([]);
  });

  it('returns nothing for a status with no automatic transition at all', () => {
    expect(allowedOverrideTransitions('VACANT_DIRTY', ['SYSTEM_ADMIN'])).toEqual([]);
  });

  it('is true if SYSTEM_ADMIN is any one of several held roles', () => {
    expect(canOverrideAutomaticTransition(['CASHIER', 'SYSTEM_ADMIN'])).toBe(true);
  });

  it('degrades to an empty list, not a crash, for a stale/retired `from` status', () => {
    const retired = 'INSPECTED' as UnitStatusKey;
    expect(() => allowedOverrideTransitions(retired, ['SYSTEM_ADMIN'])).not.toThrow();
    expect(allowedOverrideTransitions(retired, ['SYSTEM_ADMIN'])).toEqual([]);
  });
});
