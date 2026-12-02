import type { PermissionKey } from './permissions.js';
import type { RoleKey } from './roles.js';

// Spec §7.1's unit status cycle, revised 2026-08-22 (client decision,
// operational correction — not a bug): the inspection step was dropped.
// At Lucky Waku-Waku the person who cleans a room's QC-inspects it and
// marks it ready in one motion; there is no separate handoff to a
// distinct inspector, so a standalone INSPECTED status between CLEANED
// and READY never reflected reality. Original 6-state cycle was:
//   VACANT_DIRTY -> CLEANING -> CLEANED -> INSPECTED -> READY -> OCCUPIED -> VACANT_DIRTY
// Current 5-state cycle:
//   VACANT_DIRTY -> CLEANING -> CLEANED -> READY -> OCCUPIED -> VACANT_DIRTY
// plus OUT_OF_ORDER / BLOCKED reachable from almost any state, both
// returning only to VACANT_DIRTY. See RETIRED_UNIT_STATUS_KEYS below for
// why INSPECTED still exists as a Prisma enum value and a TypeScript
// type even though it's no longer in this list.
export const UNIT_STATUS_KEYS = [
  'VACANT_DIRTY',
  'CLEANING',
  'CLEANED',
  'READY',
  'OCCUPIED',
  'OUT_OF_ORDER',
  'BLOCKED',
] as const;

export type UnitStatusKey = (typeof UNIT_STATUS_KEYS)[number];

// Historical-only: statuses that can never be entered again but may
// still appear in old data — Prisma's `UnitStatus` enum column can't
// have a value cleanly dropped once any row references it (Postgres has
// no "remove enum value" operation short of recreating the type), and
// more importantly a `UnitStatusEvent` row that says "this unit was
// INSPECTED at 9:44pm on 2026-08-21" is a true historical fact that must
// keep displaying correctly even after the status itself is retired —
// deleting or reinterpreting it would falsify the audit trail. Kept
// entirely separate from UNIT_STATUS_KEYS so no transition, dropdown, or
// validation path can ever produce INSPECTED again; display code (the
// timeline, and defensively the grid tile in case a live `Unit.status`
// row hasn't been corrected yet) is the only thing that should ever
// reference this.
export const RETIRED_UNIT_STATUS_KEYS = ['INSPECTED'] as const;
export type RetiredUnitStatusKey = (typeof RETIRED_UNIT_STATUS_KEYS)[number];

// Every value the Prisma `UnitStatus` enum column can actually contain,
// past or present — what display code should type against so a
// retired-status row (old event, or an unmigrated live unit) renders
// instead of crashing or showing `undefined`.
export const ALL_UNIT_STATUS_KEYS = [...UNIT_STATUS_KEYS, ...RETIRED_UNIT_STATUS_KEYS] as const;
export type AnyUnitStatusKey = UnitStatusKey | RetiredUnitStatusKey;

export interface UnitStatusTransition {
  to: UnitStatusKey;
  permission: PermissionKey;
  // 'manual': a human clicks a button for this — the API and the UI's
  // action-button list both read this table, per spec §7's "never
  // duplicate this logic." 'automatic': spec §7.1 states these happen as
  // a side effect of another module (booking check-in/check-out) rather
  // than a person choosing them directly — that module doesn't exist yet
  // (M4), so nothing calls these in M2, but the transition itself is
  // still valid and worth having in the table now rather than
  // duplicating it later. Until M4 wires the real trigger, an
  // ALL-scoped `unit:manage` holder (SYSTEM_ADMIN, RESORT_MANAGER) can
  // still invoke one manually as a correction — every transition needs
  // *some* permission gate, never none.
  trigger: 'manual' | 'automatic';
}

// { from: transition[] }. Spec: "a map of { from -> allowed to[] } plus
// the permission required." Kept as an object of arrays (not from->to->x)
// so "what can this state become" is a single lookup, which is what both
// the API's validator and the UI's button list actually need.
export const UNIT_STATUS_TRANSITIONS: Record<UnitStatusKey, UnitStatusTransition[]> = {
  VACANT_DIRTY: [
    { to: 'CLEANING', permission: 'unit:update_status', trigger: 'manual' },
    // Spec.md §13 decision 42 (2026-11-26), client decision: a direct
    // VACANT_DIRTY -> READY hop, added alongside CLEANING/CLEANED rather
    // than replacing them — at 16 units with one or two housekeepers,
    // forcing every room through three clicks to turn a morning over is
    // ceremony, not an audit trail. The client accepted the trade-off in
    // the room's own name: a room that skips CLEANING/CLEANED has no
    // event recording when cleaning started or finished, only that it
    // went dirty -> ready. Whoever wants that record still has it
    // available as the slower path.
    { to: 'READY', permission: 'unit:update_status', trigger: 'manual' },
    { to: 'OUT_OF_ORDER', permission: 'unit:block', trigger: 'manual' },
    { to: 'BLOCKED', permission: 'unit:block', trigger: 'manual' },
  ],
  CLEANING: [
    { to: 'CLEANED', permission: 'unit:update_status', trigger: 'manual' },
    // Spec.md §13 decision 50 (2026-12-02), client decision: a room
    // found Ready during cleaning (a false-dirty tile, a quick touch-up)
    // had nowhere to go but through CLEANED first — the same ceremony
    // decision 42 already cut for VACANT_DIRTY -> READY, applied here.
    { to: 'READY', permission: 'unit:update_status', trigger: 'manual' },
    { to: 'OUT_OF_ORDER', permission: 'unit:block', trigger: 'manual' },
    { to: 'BLOCKED', permission: 'unit:block', trigger: 'manual' },
  ],
  CLEANED: [
    // Revised 2026-08-22 (client decision): CLEANED -> READY is now a
    // normal manual transition — whoever holds the housekeeping
    // permission (`unit:update_status`, the same one that drives
    // VACANT_DIRTY->CLEANING and CLEANING->CLEANED) clicks it directly.
    // No separate QC step, no automatic-only gating: the person who
    // cleans the room is the same person who marks it ready, in one
    // motion. This used to be two hops (CLEANED -> INSPECTED via
    // workorder:verify, then an automatic-only INSPECTED -> READY) —
    // collapsing them removes one of the three transitions that used to
    // need the SYSTEM_ADMIN override below; only the two tied to M4's
    // booking flow still do.
    { to: 'READY', permission: 'unit:update_status', trigger: 'manual' },
    // Spec.md §13 decision 50 (2026-12-02): a room found dirty again at
    // final inspection — the other place decision 42's ceremony cut
    // still bit — now has a direct way back to VACANT_DIRTY instead of
    // only the force-correction panel.
    { to: 'VACANT_DIRTY', permission: 'unit:update_status', trigger: 'manual' },
    { to: 'OUT_OF_ORDER', permission: 'unit:block', trigger: 'manual' },
    { to: 'BLOCKED', permission: 'unit:block', trigger: 'manual' },
  ],
  READY: [
    // "READY -> OCCUPIED happens automatically on booking check-in." No
    // booking module yet (M4) to call this automatically.
    { to: 'OCCUPIED', permission: 'unit:manage', trigger: 'automatic' },
    // Spec.md §13 decision 50 (2026-12-02): a Ready room found dirty
    // again before anyone checked in (a spill, a false mark) can now go
    // straight back to VACANT_DIRTY manually, same reasoning as above.
    { to: 'VACANT_DIRTY', permission: 'unit:update_status', trigger: 'manual' },
    { to: 'OUT_OF_ORDER', permission: 'unit:block', trigger: 'manual' },
    { to: 'BLOCKED', permission: 'unit:block', trigger: 'manual' },
  ],
  OCCUPIED: [
    // "OCCUPIED -> VACANT_DIRTY happens automatically on check-out **and**
    // auto-creates a HOUSEKEEPING work order" — both the transition and
    // the auto-created ticket land with M4's check-out flow.
    //
    // Spec.md §13 decision 50 (2026-12-02): OCCUPIED is the one
    // deliberate exception to that decision's otherwise-open graph —
    // see the decision text. Left exactly as it was; nothing manual may
    // enter or leave this status, in either direction.
    { to: 'VACANT_DIRTY', permission: 'unit:manage', trigger: 'automatic' },
    { to: 'OUT_OF_ORDER', permission: 'unit:block', trigger: 'manual' },
  ],
  // Spec.md §13 decision 50 (2026-12-02), client decision: a repaired or
  // unblocked room used to have exactly one way out, to VACANT_DIRTY,
  // which made the system-admin-only Force status correction panel —
  // an emergency data-repair tool — the only way to do an ordinary
  // thing. Both exits now open fully, gated to the same `unit:block`
  // permission each already used for its own blocking direction.
  OUT_OF_ORDER: [
    { to: 'VACANT_DIRTY', permission: 'unit:block', trigger: 'manual' },
    { to: 'READY', permission: 'unit:block', trigger: 'manual' },
    { to: 'BLOCKED', permission: 'unit:block', trigger: 'manual' },
  ],
  BLOCKED: [
    { to: 'VACANT_DIRTY', permission: 'unit:block', trigger: 'manual' },
    { to: 'READY', permission: 'unit:block', trigger: 'manual' },
    { to: 'OUT_OF_ORDER', permission: 'unit:block', trigger: 'manual' },
  ],
};

// `from` is typed as UnitStatusKey (the forward-only 5 statuses), but
// these all take a defensive `?? []` fallback rather than a bare index:
// a live `Unit.status` row can still legitimately hold a retired value
// (INSPECTED) for as long as it takes someone to force-correct it after
// this deploy — `UNIT_STATUS_TRANSITIONS[retiredValue]` is `undefined`
// at runtime even though TypeScript can't see that from here, and the
// fallback is what keeps that a "no transitions available" state
// instead of a crash.
export function getTransition(from: UnitStatusKey, to: UnitStatusKey): UnitStatusTransition | undefined {
  return (UNIT_STATUS_TRANSITIONS[from] ?? []).find((t) => t.to === to);
}

export function canTransition(from: UnitStatusKey, to: UnitStatusKey): boolean {
  return getTransition(from, to) !== undefined;
}

// Manual transitions only, filtered to what `permissions` actually
// grants — exactly what a detail-drawer action-button list needs for its
// normal, staff-facing buttons. Automatic transitions are handled
// separately below (allowedOverrideTransitions) since they need a role
// check, not a permission check, and render as a distinct "override" UI
// element, not an ordinary status button.
export function allowedManualTransitions(
  from: UnitStatusKey,
  permissions: Partial<Record<PermissionKey, unknown>>,
): UnitStatusKey[] {
  return (UNIT_STATUS_TRANSITIONS[from] ?? [])
    .filter((t) => t.trigger === 'manual' && permissions[t.permission])
    .map((t) => t.to);
}

// Spec.md §13 decision 35 (2026-11-19): the universe of targets the bulk
// status-change dropdown offers — every status reachable via *some*
// manual transition, from *any* `from` state, permission-independent
// (a status a caller currently can't reach still appears, just with a
// 0-of-N count — the client's own "selecting all rooms and change
// status must show all options," not the intersection valid for every
// selected room). Computed from the transition table itself, not
// hand-listed, so a future transition change can never drift from what
// this actually offers. OCCUPIED is absent by construction — nothing in
// UNIT_STATUS_TRANSITIONS ever manually targets it, from any state —
// which is what keeps bulk unable to reach OCCUPIED regardless of who's
// asking, the same guarantee allowedManualTransitions already gave the
// single-room button list, now extended to a dropdown that shows every
// option instead of only the current selection's intersection.
export const BULK_MANUAL_TARGET_STATUSES: UnitStatusKey[] = Array.from(
  new Set(
    UNIT_STATUS_KEYS.flatMap((from) =>
      (UNIT_STATUS_TRANSITIONS[from] ?? []).filter((t) => t.trigger === 'manual').map((t) => t.to),
    ),
  ),
);

// Spec §5.1: "Do not hardcode role names in business logic... all
// authorization checks are permission checks." Deliberate, narrow
// exception, same reasoning as requiresTotp.ts: this isn't a resource
// permission check (that's still `unit:manage`, enforced separately by
// the API) — it's a stopgap policy, scoped by client decision
// (2026-08-22) to SYSTEM_ADMIN only, not RESORT_MANAGER, even though
// both hold `unit:manage`. The two remaining "automatic" unit-status
// transitions (READY->OCCUPIED, OCCUPIED->VACANT_DIRTY — INSPECTED was
// retired the same day, see above, collapsing what used to be a third)
// have no real trigger yet — the booking module (M4) meant to call them
// doesn't exist — so without an escape hatch a unit can get permanently
// stuck. This lives here, not duplicated separately in apps/api and
// apps/web, so the API's enforcement and the UI's override button can
// never drift on "who is allowed to do this."
const ROLES_ALLOWED_TO_OVERRIDE_AUTOMATIC_TRANSITIONS: ReadonlySet<RoleKey> = new Set(['SYSTEM_ADMIN']);

export function canOverrideAutomaticTransition(roles: readonly RoleKey[]): boolean {
  return roles.some((role) => ROLES_ALLOWED_TO_OVERRIDE_AUTOMATIC_TRANSITIONS.has(role));
}

// The automatic-only transitions from `from` that `roles` may invoke as
// a manual override — empty unless `roles` includes an allowed role.
// Distinct from allowedManualTransitions() so a caller (the detail
// drawer) can render these as a visually separate "admin override"
// control rather than an ordinary status button.
export function allowedOverrideTransitions(from: UnitStatusKey, roles: readonly RoleKey[]): UnitStatusKey[] {
  if (!canOverrideAutomaticTransition(roles)) return [];
  return (UNIT_STATUS_TRANSITIONS[from] ?? []).filter((t) => t.trigger === 'automatic').map((t) => t.to);
}
