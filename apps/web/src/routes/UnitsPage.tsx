import {
  allowedManualTransitions,
  allowedOverrideTransitions,
  BULK_MANUAL_TARGET_STATUSES,
  CHARGE_TYPE_KEYS,
  CHARGE_TYPE_LABELS,
  isBookableUnitKind,
  RATE_PLAN_KIND_KEYS,
  RATE_PLAN_KIND_LABELS,
  UNIT_KIND_GROUP_KEYS,
  UNIT_KIND_GROUP_LABELS,
  UNIT_KIND_KEYS,
  UNIT_KIND_LABELS,
  UNIT_STATUS_KEYS,
  unitKindGroup,
  type AnyUnitStatusKey,
  type BookingStatusKey,
  type ChargeTypeKey,
  type GuestBracket,
  type RatePlanKindKey,
  type UnitKindKey,
  type UnitStatusKey,
} from '@lwwbr/shared';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../components/Button.js';
import { Card, Section } from '../components/Card.js';
import { DataTable, type DataTableColumn } from '../components/DataTable.js';
import { EmptyState } from '../components/EmptyState.js';
import { ExclusivePrompt, exclusiveQuestion, NO_ANSWER, type ExclusiveAnswer, type ExclusiveQuestion } from '../components/ExclusivePrompt.js';
import { ExclusiveRateEditor } from '../components/ExclusiveRateEditor.js';
import { Field, INPUT_CLASSES } from '../components/Field.js';
import { formatPeso } from '../components/RoomNights.js';
import { Skeleton, SkeletonCard, SkeletonList } from '../components/Skeleton.js';
import { StatusBadge } from '../components/StatusBadge.js';
import { BODY, CAPTION, PAGE_TITLE, SECTION_TITLE } from '../components/typography.js';
import { useAuth } from '../context/AuthContext.js';
import { api, ApiRequestError } from '../lib/api.js';
import { BOOKING_STATUS_BADGE_VARIANT, BOOKING_STATUS_LABELS, BOOKING_TYPE_LABELS } from '../lib/bookingStyle.js';
import { subscribeToUnitStatusChanges, type RealtimeConnectionStatus } from '../lib/realtime.js';
import { UNIT_STATUS_CLASSES, UNIT_STATUS_LABELS } from '../lib/unitStatusStyle.js';

// Spec §3 resiliency rule (adapted from the Socket.IO-era "TanStack Query
// still polls every 60s as a fallback and refetches on window focus" —
// same principle, this app just doesn't use TanStack Query): a dropped
// realtime connection must never leave a stale board with no recovery
// path, so the grid also refetches on this interval regardless of
// whether the realtime channel is connected.
const UNITS_POLL_INTERVAL_MS = 60_000;

interface UnitRow {
  id: string;
  code: string;
  name: string;
  unitTypeId: string;
  type: string;
  capacity: number;
  floor: string | null;
  sortOrder: number;
  // AnyUnitStatusKey, not the forward-only UnitStatusKey: a live unit
  // can still legitimately be sitting at a retired status (INSPECTED,
  // retired 2026-08-22) until someone force-corrects it after this
  // deploy — the type says so honestly rather than lying about it.
  status: AnyUnitStatusKey;
  version: number;
  notes: string | null;
  isActive: boolean;
  // The note from whichever status-change panel (Change status, Admin
  // override, Force status correction) produced the unit's *current*
  // status — same display everywhere, no distinct treatment per panel.
  // Disappears the instant a later transition happens without a note, or
  // gets replaced if the new one has a note of its own.
  latestNote: string | null;
  // Cashier-tab plan, Stage C (2026-11-05): booking id + guest name +
  // status on every occupied unit's own card — "the unit cards must
  // show booking ID and guest name" (client's own words), with status
  // the one field that tells a CONFIRMED (pre-arrival, room OCCUPIED
  // but nobody there yet) booking apart from an actual CHECKED_IN
  // guest, per decision 16's own mitigation for OCCUPIED-at-booking-time.
  currentBooking: { bookingId: string; referenceNo: string; guestName: string; status: BookingStatusKey } | null;
}

// Caught live, 2026-11-18: UnitType.name has no uniqueness constraint
// (service layer rejects a new active duplicate going forward, but the
// client's own existing "Family Room" pair predates that and still
// exists) — anywhere a unit type is listed by name alone, two same-
// named rows are indistinguishable. Capacity told them apart alongside
// base rate until decision 37 (2026-11-19) removed base rate from
// UnitType entirely — capacity alone now, which no longer disambiguates
// two same-named, same-capacity types (the client's own actual case),
// but that pair is a mistake meant to be fixed via Delete (decision 32),
// not a shape this label needs to keep solving for indefinitely.
function unitTypeOptionLabel(t: UnitTypeRow): string {
  return `${t.name} — ${t.defaultCapacity} pax`;
}

// Setup Rooms (client-directed feature, 2026-11-04): expanded from the
// id/name shape the Check-in/Add-unit pickers only ever needed, to the
// full UnitType record the new management section below lists and edits.
// No photo field — client decision, 2026-11-05: item photos on UnitType
// are unnecessary (unlike AmenityItem/MenuItem, which keep theirs).
// Spec.md §13 decision 37 (2026-11-19): baseRate/dayTourRate/
// extraPersonRate removed — a room type is identity and capacity now,
// never a price (see RatePlanRateRow below for where pricing moved).
interface UnitTypeRow {
  id: string;
  name: string;
  description: string | null;
  defaultCapacity: number;
  colorHex: string | null;
  isActive: boolean;
  sortOrder: number;
}

// Real gap found live-testing, 2026-08-23: bookings existed in complete
// isolation from the Units view. This is deliberately a separate concept
// from TimelineEvent below — a reservation, not a status transition —
// and never blended into the status badge or the Timeline list.
interface UpcomingBooking {
  id: string;
  referenceNo: string;
  guestName: string;
  type: 'OVERNIGHT' | 'DAY_TOUR';
  status: string;
  startAt: string;
  // Nullable, redesign 2026-08-24: Check-in never collects a departure
  // date, so a currently-CHECKED_IN stay has no known end until the
  // actual checkout moment fills this in.
  endAt: string | null;
}

// The checkout checklist's own row shape — GET /bookings/group?referenceNo=.
interface CheckOutCandidateUnit {
  unitId: string;
  code: string;
  name: string;
  bookingId: string;
  guestName: string;
}

interface TimelineEvent {
  id: string;
  // Always AnyUnitStatusKey: this is a historical record, and a past
  // event can genuinely reference the retired INSPECTED status forever.
  fromStatus: AnyUnitStatusKey;
  toStatus: AnyUnitStatusKey;
  note: string | null;
  createdAt: string;
  actor: { id: string; fullName: string; employeeCode: string };
}

// A retired status (INSPECTED) can't be pre-selected in the force-
// correction dropdown since it's no longer a valid target. Default to
// the unit's real status if it's still forward-valid, or to READY — the
// natural replacement for a unit stuck at the retired INSPECTED — if it
// isn't.
function defaultForceToStatus(status: AnyUnitStatusKey): UnitStatusKey {
  return (UNIT_STATUS_KEYS as readonly string[]).includes(status) ? (status as UnitStatusKey) : 'READY';
}

function UnitDetailDrawer({
  unit,
  unitTypeName,
  unitTypes,
  onClose,
  onChanged,
  onDeleted,
}: {
  unit: UnitRow;
  unitTypeName: string;
  unitTypes: UnitTypeRow[];
  onClose: () => void;
  onChanged: (unit: UnitRow) => void;
  onDeleted: () => void;
}) {
  const { user } = useAuth();
  const canManage = Boolean(user?.permissions['unit:manage']);
  const [timeline, setTimeline] = useState<TimelineEvent[] | 'loading' | 'error'>('loading');
  const [upcomingBookings, setUpcomingBookings] = useState<UpcomingBooking[] | 'loading' | 'error'>('loading');
  const [note, setNote] = useState('');
  const [changingTo, setChangingTo] = useState<UnitStatusKey | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [forceToStatus, setForceToStatus] = useState<UnitStatusKey>(() => defaultForceToStatus(unit.status));
  const [forceNote, setForceNote] = useState('');
  const [forcing, setForcing] = useState(false);
  const [forceError, setForceError] = useState<string | null>(null);

  // Redesign, 2026-08-24 (live-testing feedback): check-in is no longer
  // an action performed *on* a row here — every guest already has a real
  // external booking, so there's no pre-existing PENDING reservation to
  // act on anymore. Check-in moved to its own panel below the grid (see
  // CheckInPanel, at the bottom of this file). Check-out stays, now as a
  // checklist rather than a binary prompt — "show a checklist of all
  // rooms tied to that same Booking ID... let the user check/uncheck any
  // combination," since a group's rooms can span more than one Booking
  // row (checked in across waves under the same external ID).
  const [checkOutChecklistBookingId, setCheckOutChecklistBookingId] = useState<string | null>(null);
  const [checkOutChecklist, setCheckOutChecklist] = useState<CheckOutCandidateUnit[] | 'loading' | 'error'>('loading');
  const [checkOutSelectedUnitIds, setCheckOutSelectedUnitIds] = useState<string[]>([]);
  const [checkOutSubmitting, setCheckOutSubmitting] = useState(false);
  const [checkOutError, setCheckOutError] = useState<string | null>(null);
  const [checkOutNotice, setCheckOutNotice] = useState<string | null>(null);
  const [checkOutQuestion, setCheckOutQuestion] = useState<ExclusiveQuestion | null>(null);

  // Real gap found live-testing, 2026-08-25: there was no UI to edit a
  // unit's own details at all — every field was stuck at whatever the
  // seed script created. Same start/cancel/submit-edit pattern as
  // AmenitiesPage.tsx's inline item edit; fields are captured into local
  // state on "Edit" rather than bound live to `unit` so a background
  // realtime status update while editing can't silently overwrite an
  // in-progress form value.
  const [editingUnit, setEditingUnit] = useState(false);
  const [editCode, setEditCode] = useState(unit.code);
  const [editType, setEditType] = useState<UnitKindKey>(unit.type as UnitKindKey);
  const [editUnitTypeId, setEditUnitTypeId] = useState(unit.unitTypeId);
  const [editName, setEditName] = useState(unit.name);
  const [editCapacity, setEditCapacity] = useState(String(unit.capacity));
  const [editFloor, setEditFloor] = useState(unit.floor ?? '');
  const [editNotes, setEditNotes] = useState(unit.notes ?? '');
  const [editSortOrder, setEditSortOrder] = useState(String(unit.sortOrder));
  const [editError, setEditError] = useState<string | null>(null);
  const [editSubmitting, setEditSubmitting] = useState(false);
  const [activeError, setActiveError] = useState<string | null>(null);

  const startEditUnit = () => {
    setEditingUnit(true);
    setEditError(null);
    setEditCode(unit.code);
    setEditType(unit.type as UnitKindKey);
    setEditUnitTypeId(unit.unitTypeId);
    setEditName(unit.name);
    setEditCapacity(String(unit.capacity));
    setEditFloor(unit.floor ?? '');
    setEditNotes(unit.notes ?? '');
    setEditSortOrder(String(unit.sortOrder));
  };
  const cancelEditUnit = () => setEditingUnit(false);

  const submitEditUnit = async (event: FormEvent) => {
    event.preventDefault();
    setEditError(null);
    setEditSubmitting(true);
    try {
      const res = await api.patch<{ unit: UnitRow }>(`/units/${unit.id}`, {
        code: editCode.trim(),
        name: editName,
        type: editType,
        unitTypeId: editUnitTypeId,
        capacity: Number(editCapacity),
        floor: editFloor.trim() || null,
        notes: editNotes.trim() || null,
        sortOrder: Number(editSortOrder),
      });
      onChanged({ ...unit, ...res.unit });
      setEditingUnit(false);
    } catch (err) {
      setEditError(err instanceof ApiRequestError ? err.message : 'Could not save the changes.');
    } finally {
      setEditSubmitting(false);
    }
  };

  const toggleUnitActive = async () => {
    setActiveError(null);
    try {
      const res = await api.patch<{ unit: UnitRow }>(`/units/${unit.id}`, { isActive: !unit.isActive });
      onChanged({ ...unit, ...res.unit });
    } catch (err) {
      setActiveError(err instanceof ApiRequestError ? err.message : 'Could not update the unit.');
    }
  };

  // Spec.md §13 decision 36 (2026-11-19): a soft delete now, reversing
  // the original 2026-08-25 hard-delete design that refused a unit with
  // any real history. The server no longer checks history at all — see
  // deleteUnit's own doc comment in service.ts — so UNIT_HAS_HISTORY
  // can no longer happen; the room disappears from this grid but every
  // booking/work order/receipt that references it keeps working, and
  // its code can never be reused. Still only offered once already
  // deactivated, same two-step guard as MenuItem/AmenityItem — the
  // server's own 409 UNIT_STILL_ACTIVE is the real guard; this confirm
  // dialog is a second, client-side one on top of it. Not restorable
  // from anywhere — no UI exists to undo this, matching every other
  // soft-delete in this app.
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const deleteUnit = async () => {
    if (!window.confirm(`Delete "${unit.code} — ${unit.name}"? It will disappear from this grid, but its records stay (reports keep referencing it) and its code can never be reused. This cannot be undone.`)) return;
    setDeleteError(null);
    setDeleting(true);
    try {
      await api.delete(`/units/${unit.id}`);
      onDeleted();
    } catch (err) {
      setDeleteError(err instanceof ApiRequestError ? err.message : 'Could not delete the unit.');
    } finally {
      setDeleting(false);
    }
  };

  // Refetches on unit.id (opening a different unit) AND unit.version
  // (this same unit's status changed, from any source — clicking a
  // button in this very drawer, or a realtime broadcast from another
  // browser patching UnitsPage's `units` state, which flows down here as
  // a new `unit` prop with a bumped version). Without the version
  // dependency, the tile's colour/label updated live but this list sat
  // stale until the drawer was closed and reopened — real bug, reported
  // live 2026-08-23.
  useEffect(() => {
    setTimeline('loading');
    api
      .get<{ events: TimelineEvent[] }>(`/units/${unit.id}/timeline`)
      .then((res) => setTimeline(res.events))
      .catch(() => setTimeline('error'));
  }, [unit.id, unit.version]);

  const fetchUpcomingBookings = useCallback(() => {
    return api
      .get<{ bookings: UpcomingBooking[] }>(`/units/${unit.id}/bookings`)
      .then((res) => setUpcomingBookings(res.bookings))
      .catch(() => setUpcomingBookings((prev) => (Array.isArray(prev) ? prev : 'error')));
  }, [unit.id]);

  // unit.version is now a dependency too (redesign, 2026-08-24) — a
  // check-in/check-out from this exact drawer, but also one completed
  // from a different browser (another terminal's front desk) against
  // this same unit, bumps the unit's version via the real automatic
  // transition. Without it, this list could sit showing a booking as
  // still "Awaiting arrival" or "Checked in" after someone elsewhere
  // already acted on it — the same staleness bug Timeline's own
  // unit.version dependency above was added to fix.
  useEffect(() => {
    setUpcomingBookings('loading');
    void fetchUpcomingBookings();
  }, [unit.id, unit.version, fetchUpcomingBookings]);

  // Multi-room checkout as a checklist, client decision 2026-08-24: opens
  // the checklist for whichever units currently share this booking's
  // external ID and are still Occupied — pre-checks this drawer's own
  // unit, since that's the room the front desk actually clicked "Check
  // out" from.
  async function openCheckOutChecklist(booking: UpcomingBooking) {
    setCheckOutError(null);
    setCheckOutChecklistBookingId(booking.id);
    setCheckOutChecklist('loading');
    try {
      const res = await api.get<{ units: CheckOutCandidateUnit[] }>(
        `/bookings/group?referenceNo=${encodeURIComponent(booking.referenceNo)}`,
      );
      setCheckOutChecklist(res.units);
      setCheckOutSelectedUnitIds(res.units.some((u) => u.unitId === unit.id) ? [unit.id] : []);
    } catch {
      setCheckOutChecklist('error');
    }
  }

  function toggleCheckOutUnit(unitId: string) {
    setCheckOutQuestion(null);
    setCheckOutSelectedUnitIds((prev) => (prev.includes(unitId) ? prev.filter((id) => id !== unitId) : [...prev, unitId]));
  }

  function cancelCheckOutChecklist() {
    setCheckOutQuestion(null);
    setCheckOutChecklistBookingId(null);
    setCheckOutSelectedUnitIds([]);
    setCheckOutError(null);
  }

  // Spec.md §13 decision 18 (2026-11-06): warn but allow, not an
  // unconditional status flip. Same confirm-and-proceed shape
  // BillingPage.tsx already uses for DUPLICATE_BILLING_NUMBER — the
  // server computes and returns the outstanding balance in a 409, the
  // UI only asks the cashier to confirm it, never computes its own.
  async function confirmCheckOut(confirmOutstandingBalance = false, exclusive?: ExclusiveAnswer) {
    setCheckOutSubmitting(true);
    setCheckOutError(null);
    setCheckOutNotice(null);
    try {
      const res = await api.post<{ roomChargeNotices?: { message: string }[] }>('/bookings/checkout', {
        unitIds: checkOutSelectedUnitIds,
        confirmOutstandingBalance,
        ...(exclusive ? { exclusive } : {}),
      });
      if (res?.roomChargeNotices?.length) setCheckOutNotice(res.roomChargeNotices.map((n) => n.message).join(' '));
      setCheckOutQuestion(null);
      setCheckOutChecklistBookingId(null);
      setCheckOutSelectedUnitIds([]);
      await fetchUpcomingBookings();
    } catch (err) {
      // Rooms leaving an exclusive booking that stays on: how many guests are
      // left decides what the extra guests cost (decision 79).
      const question = exclusiveQuestion(err, exclusive ?? NO_ANSWER);
      setCheckOutQuestion(question);
      if (question) return;
      if (err instanceof ApiRequestError && err.code === 'OUTSTANDING_BALANCE') {
        const proceed = window.confirm(`${err.message}\n\nClick OK to check out anyway.`);
        if (proceed) {
          setCheckOutSubmitting(false);
          await confirmCheckOut(true, exclusive);
          return;
        }
        setCheckOutError(null);
      } else {
        setCheckOutError(err instanceof ApiRequestError ? err.message : 'Could not check out these rooms.');
      }
    } finally {
      setCheckOutSubmitting(false);
    }
  }

  // Both functions defensively return [] for a retired/unknown `from`
  // status rather than throwing (see unitStatus.ts) — the cast here is
  // safe even for a live unit still stuck at the retired INSPECTED.
  const allowedNext = allowedManualTransitions(unit.status as UnitStatusKey, user?.permissions ?? {});
  const overrideNext = allowedOverrideTransitions(unit.status as UnitStatusKey, user?.roles ?? []);

  async function changeStatus(toStatus: UnitStatusKey) {
    setError(null);
    setChangingTo(toStatus);
    try {
      const trimmedNote = note.trim();
      const result = await api.post<{ id: string; status: UnitStatusKey; version: number }>(
        `/units/${unit.id}/status`,
        { toStatus, version: unit.version, note: trimmedNote || undefined },
      );
      onChanged({
        ...unit,
        status: result.status,
        version: result.version,
        latestNote: trimmedNote || null,
      });
      setNote('');
    } catch (err) {
      if (err instanceof ApiRequestError && err.code === 'VERSION_CONFLICT') {
        setError('Someone else changed this unit — refresh the grid and try again.');
      } else {
        setError(err instanceof ApiRequestError ? err.message : 'Could not change status.');
      }
    } finally {
      setChangingTo(null);
    }
  }

  async function forceStatusCorrection() {
    setForceError(null);
    setForcing(true);
    try {
      const trimmedNote = forceNote.trim();
      const result = await api.post<{ id: string; status: UnitStatusKey; version: number }>(
        `/units/${unit.id}/force-status`,
        { toStatus: forceToStatus, version: unit.version, note: trimmedNote || undefined },
      );
      onChanged({
        ...unit,
        status: result.status,
        version: result.version,
        latestNote: trimmedNote || null,
      });
      setForceNote('');
    } catch (err) {
      if (err instanceof ApiRequestError && err.code === 'VERSION_CONFLICT') {
        setForceError('Someone else changed this unit — refresh the grid and try again.');
      } else {
        setForceError(
          err instanceof ApiRequestError ? err.message : 'Could not force the status correction.',
        );
      }
    } finally {
      setForcing(false);
    }
  }

  return (
    <div className="fixed inset-y-0 right-0 z-10 flex w-full max-w-sm flex-col gap-4 overflow-y-auto border-l border-gray-200 bg-white p-4 shadow-lg">
      <div className="flex items-start justify-between">
        <div>
          <h2 className={PAGE_TITLE}>
            {unit.code} — {unit.name}
          </h2>
          <p className={BODY}>
            {unitTypeName} · Capacity {unit.capacity}
            {unit.floor ? ` · Floor ${unit.floor}` : ''}
          </p>
        </div>
        <button onClick={onClose} className="text-sm text-gray-500 hover:underline">
          Close
        </button>
      </div>

      <span
        className={`inline-block w-fit rounded-full border px-3 py-1 text-sm font-medium ${UNIT_STATUS_CLASSES[unit.status]}`}
      >
        {UNIT_STATUS_LABELS[unit.status]}
      </span>

      {/* Decision 43's own tile rewrite keeps this drawer-only now — the
          board tile dropped the Booking ID line to stay to four lines,
          so this is the one place it's still readable. The status badge
          (decision 16's own mitigation) is what tells staff a CONFIRMED,
          not-yet-arrived booking apart from a guest actually in the
          room. */}
      {unit.currentBooking && (
        <div className="flex flex-col gap-1 rounded border border-gray-200 p-3 text-sm">
          <p className="font-medium text-ink">{unit.currentBooking.guestName}</p>
          <p className={CAPTION}>Booking ID {unit.currentBooking.referenceNo}</p>
          <StatusBadge variant={BOOKING_STATUS_BADGE_VARIANT[unit.currentBooking.status]}>
            {BOOKING_STATUS_LABELS[unit.currentBooking.status]}
          </StatusBadge>
        </div>
      )}

      {!unit.isActive && (
        <span className="inline-block w-fit rounded-full border border-gray-400 bg-gray-200 px-3 py-1 text-sm font-medium text-gray-800">
          Inactive
        </span>
      )}

      {canManage && (
        <div className="flex flex-col gap-2 rounded border border-gray-200 p-3">
          <div className="flex items-center justify-between">
            <p className="text-sm font-medium">Unit details</p>
            <div className="flex gap-2">
              <button
                onClick={() => (editingUnit ? cancelEditUnit() : startEditUnit())}
                className="text-xs font-medium text-blue-700 hover:underline"
              >
                {editingUnit ? 'Close' : 'Edit'}
              </button>
              <button onClick={() => void toggleUnitActive()} className="text-xs font-medium text-blue-700 hover:underline">
                {unit.isActive ? 'Deactivate' : 'Reactivate'}
              </button>
              {/*
                Only offered once already inactive — matches the
                server's own 409 UNIT_STILL_ACTIVE guard, so this never
                fires a request that's certain to be refused. Spec.md
                §13 decision 36: delete itself is a soft delete now, no
                history check left underneath to surface via deleteError.
              */}
              {!unit.isActive && (
                <button
                  onClick={() => void deleteUnit()}
                  disabled={deleting}
                  className="text-xs font-medium text-red-700 hover:underline disabled:opacity-50"
                >
                  {deleting ? 'Deleting…' : 'Delete'}
                </button>
              )}
            </div>
          </div>
          {activeError && (
            <p role="alert" className="text-xs text-red-600">
              {activeError}
            </p>
          )}
          {deleteError && (
            <p role="alert" className="text-xs text-red-600">
              {deleteError}
            </p>
          )}

          {editingUnit && (
            <form onSubmit={(e) => void submitEditUnit(e)} className="flex flex-col gap-2">
              {editError && (
                <p role="alert" className="text-xs text-red-600">
                  {editError}
                </p>
              )}
              {/* Client testing feedback, 2026-11-26: "a unit's code must
                  be editable" — a mislabeled room found after the fact,
                  or a renumbering during a slow season, had no fix
                  before this short of deleting and recreating the unit
                  (which would also burn the old code forever, per
                  decision 36). The server 409s with a specific message
                  when the new code belongs to another unit, active or
                  soft-deleted — surfaced here exactly as `editError`
                  already surfaces any other save failure, no special
                  handling needed. */}
              <label className="flex flex-col gap-1 text-xs font-medium text-gray-600">
                Code
                <input
                  required
                  value={editCode}
                  onChange={(e) => setEditCode(e.target.value)}
                  className="rounded border border-gray-300 px-2 py-1 text-sm text-gray-900"
                />
              </label>
              <label className="flex flex-col gap-1 text-xs font-medium text-gray-600">
                Type
                <select
                  required
                  value={editType}
                  onChange={(e) => setEditType(e.target.value as UnitKindKey)}
                  className="rounded border border-gray-300 px-2 py-1 text-sm text-gray-900"
                >
                  {UNIT_KIND_GROUP_KEYS.map((group) => (
                    <optgroup key={group} label={UNIT_KIND_GROUP_LABELS[group]}>
                      {UNIT_KIND_KEYS.filter((kind) => unitKindGroup(kind) === group).map((kind) => (
                        <option key={kind} value={kind}>
                          {UNIT_KIND_LABELS[kind]}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-xs font-medium text-gray-600">
                Unit type
                <select
                  required
                  value={editUnitTypeId}
                  onChange={(e) => setEditUnitTypeId(e.target.value)}
                  className="rounded border border-gray-300 px-2 py-1 text-sm text-gray-900"
                >
                  {unitTypes.map((t) => (
                    <option key={t.id} value={t.id}>
                      {unitTypeOptionLabel(t)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-xs font-medium text-gray-600">
                Name
                <input
                  required
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  className="rounded border border-gray-300 px-2 py-1 text-sm text-gray-900"
                />
              </label>
              <label className="flex flex-col gap-1 text-xs font-medium text-gray-600">
                Capacity
                <input
                  required
                  type="number"
                  min={1}
                  value={editCapacity}
                  onChange={(e) => setEditCapacity(e.target.value)}
                  className="rounded border border-gray-300 px-2 py-1 text-sm text-gray-900"
                />
              </label>
              <label className="flex flex-col gap-1 text-xs font-medium text-gray-600">
                Floor (optional)
                <input
                  value={editFloor}
                  onChange={(e) => setEditFloor(e.target.value)}
                  className="rounded border border-gray-300 px-2 py-1 text-sm text-gray-900"
                />
              </label>
              <label className="flex flex-col gap-1 text-xs font-medium text-gray-600">
                Notes (optional)
                <input
                  value={editNotes}
                  onChange={(e) => setEditNotes(e.target.value)}
                  className="rounded border border-gray-300 px-2 py-1 text-sm text-gray-900"
                />
              </label>
              {/* Client testing feedback, 2026-11-26: `Unit.sortOrder`
                  and `listUnits`' own `[{ sortOrder: 'asc' }, { code:
                  'asc' }]` ordering already existed server-side with no
                  caller — the same backend-complete-no-caller shape this
                  session already found with unit types. A plain number
                  field is what's asked for here; see spec.md §13
                  decision 46 for the proposal that typing an ordinal for
                  each of 16+ rooms, watched all day on a board, is worse
                  than dragging tiles into place, and why that's a
                  separate, larger piece of work rather than built here. */}
              <label className="flex flex-col gap-1 text-xs font-medium text-gray-600">
                Sort order (within its group)
                <input
                  required
                  type="number"
                  value={editSortOrder}
                  onChange={(e) => setEditSortOrder(e.target.value)}
                  className="rounded border border-gray-300 px-2 py-1 text-sm text-gray-900"
                />
              </label>
              <button
                type="submit"
                disabled={editSubmitting}
                className="w-fit rounded bg-blue-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
              >
                {editSubmitting ? 'Saving…' : 'Save changes'}
              </button>
            </form>
          )}
        </div>
      )}

      {/* Deliberately separate from the status badge above and the
          Timeline below — a reservation, not a status. The live status
          color stays governed only by check-in/check-out, never by
          whether a booking exists. */}
      <div className="flex flex-col gap-1 rounded border border-gray-200 p-3">
        <p className="text-sm font-medium">Bookings</p>
        {upcomingBookings === 'loading' && <SkeletonList items={2} />}
        {upcomingBookings === 'error' && <p role="alert" className="text-sm text-red-600">Could not load bookings.</p>}
        {Array.isArray(upcomingBookings) && upcomingBookings.length === 0 && (
          <EmptyState message="No current or upcoming bookings for this unit." />
        )}
        {Array.isArray(upcomingBookings) && upcomingBookings.length > 0 && (
          <ul className="flex flex-col gap-2">
            {upcomingBookings.map((booking) => {
              // Redesign, 2026-08-24: check-in is gone from this list —
              // every guest already has a real external booking, so
              // there's never a pre-existing PENDING row to act on here
              // anymore (see CheckInPanel below the grid instead). Only
              // checkout remains a row-level action, gated on the
              // permission the same way the Verify button is hidden from
              // a cross-department POC.
              //
              // Keyed off unit.status (this drawer's own room), not
              // booking.status — real gap found live-testing 2026-08-24:
              // a booking checked in through the old, now-removed "New
              // booking" flow may never have completed its own
              // transition to CHECKED_IN before that flow was deleted,
              // permanently hiding this button for a room that's
              // genuinely still Occupied. The room's own live status is
              // the actual fact that matters here; the booking's
              // bookkeeping status doesn't affect whether the room needs
              // to be checked out. GET /units/:id/bookings already
              // excludes CANCELLED/CHECKED_OUT bookings server-side, so
              // anything reaching this list is a valid checkout target
              // once the room itself is Occupied.
              const canCheckOut = Boolean(user?.permissions['booking:checkout']) && unit.status === 'OCCUPIED';
              const showChecklist = checkOutChecklistBookingId === booking.id;
              return (
                <li key={booking.id} className="flex flex-col gap-1 text-sm">
                  <div>
                    Booked: {booking.guestName},{' '}
                    {new Date(booking.startAt).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' })}
                    {booking.endAt
                      ? ` – ${new Date(booking.endAt).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' })}`
                      : ''}
                    , ref {booking.referenceNo}
                    <span className="ml-1 text-xs text-gray-500">
                      ({BOOKING_TYPE_LABELS[booking.type]})
                    </span>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    {canCheckOut && !showChecklist && (
                      <button
                        onClick={() => void openCheckOutChecklist(booking)}
                        className="w-fit rounded bg-blue-600 px-2 py-1 text-xs font-medium text-white disabled:opacity-50"
                      >
                        Check out
                      </button>
                    )}
                    {/* Build plan stage 4 (spec.md §13 decision 13,
                        2026-11-04): the entry point into billing — no
                        standalone "pick a booking" screen exists (and
                        wasn't asked for), so this is the one place a
                        cashier reaches a specific booking by id,
                        same as Check out above. Gated on receipt:issue,
                        not booking:checkout — a cashier who bills
                        doesn't necessarily check guests out. */}
                    {Boolean(user?.permissions['receipt:issue']) && (
                      <Link
                        to={`/billing/${booking.id}`}
                        className="w-fit rounded bg-brand-600 px-2 py-1 text-xs font-medium text-white hover:bg-brand-600/90"
                      >
                        Bill guest
                      </Link>
                    )}
                  </div>

                  {/* Checklist checkout, client decision 2026-08-24: "show
                      a checklist of all rooms tied to that same Booking
                      ID... let the user check/uncheck any combination."
                      Pre-checks this drawer's own unit; can span more
                      than one Booking row (a group checked in across
                      waves under the same external ID) since it's built
                      from GET /bookings/group, not this one row alone. */}
                  {showChecklist && (
                    <div className="flex flex-col gap-2 rounded border border-blue-300 bg-blue-50 p-2 text-xs text-blue-900">
                      {checkOutChecklist === 'loading' && <Skeleton className="h-4 w-32" />}
                      {checkOutChecklist === 'error' && (
                        <p role="alert" className="text-red-700">
                          Could not load the rooms for this booking.
                        </p>
                      )}
                      {Array.isArray(checkOutChecklist) && (
                        <>
                          <p className="font-medium">
                            {checkOutChecklist.length > 1
                              ? `${checkOutChecklist.length} rooms are on Booking ID ${booking.referenceNo} — pick which to check out:`
                              : 'Confirm check-out:'}
                          </p>
                          <ul className="flex flex-col gap-1">
                            {checkOutChecklist.map((candidate) => (
                              <li key={candidate.unitId}>
                                <label className="flex items-center gap-2">
                                  <input
                                    type="checkbox"
                                    checked={checkOutSelectedUnitIds.includes(candidate.unitId)}
                                    onChange={() => toggleCheckOutUnit(candidate.unitId)}
                                  />
                                  {candidate.code} — {candidate.name}
                                  {candidate.guestName !== booking.guestName ? ` (${candidate.guestName})` : ''}
                                </label>
                              </li>
                            ))}
                          </ul>
                        </>
                      )}
                      {checkOutQuestion && (
                        <ExclusivePrompt
                          key={JSON.stringify(checkOutQuestion)}
                          question={checkOutQuestion}
                          busy={checkOutSubmitting}
                          confirmLabel="Check out"
                          onAnswer={(answer) => void confirmCheckOut(false, answer)}
                          onCancel={() => setCheckOutQuestion(null)}
                        />
                      )}
                      <div className={checkOutQuestion ? 'hidden' : 'flex flex-wrap gap-2'}>
                        <button
                          onClick={() => void confirmCheckOut()}
                          disabled={checkOutSubmitting || checkOutSelectedUnitIds.length === 0}
                          className="rounded bg-blue-600 px-2 py-1 font-medium text-white disabled:opacity-50"
                        >
                          {checkOutSubmitting
                            ? 'Checking out…'
                            : `Check out ${checkOutSelectedUnitIds.length || ''} room${checkOutSelectedUnitIds.length === 1 ? '' : 's'}`}
                        </button>
                        <button
                          onClick={cancelCheckOutChecklist}
                          disabled={checkOutSubmitting}
                          className="text-blue-700 hover:underline disabled:opacity-50"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {checkOutNotice && (
          <p role="status" className="text-xs text-ink">
            {checkOutNotice}
          </p>
        )}
        {checkOutError && (
          <p role="alert" className="text-xs text-red-600">
            {checkOutError}
          </p>
        )}
      </div>

      {allowedNext.length > 0 && (
        <div className="flex flex-col gap-2 rounded border border-gray-200 p-3">
          <p className="text-sm font-medium">Change status</p>
          <input
            className="rounded border border-gray-300 px-2 py-1 text-sm"
            placeholder="Optional note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <div className="flex flex-wrap gap-2">
            {allowedNext.map((status) => (
              <button
                key={status}
                onClick={() => void changeStatus(status)}
                disabled={changingTo !== null}
                className="rounded bg-blue-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
              >
                {changingTo === status ? 'Saving…' : `Mark ${UNIT_STATUS_LABELS[status]}`}
              </button>
            ))}
          </div>
        </div>
      )}

      {overrideNext.length > 0 && (
        <div className="flex flex-col gap-2 rounded border border-amber-300 bg-amber-50 p-3">
          <p className="text-sm font-medium text-amber-900">Admin override</p>
          <p className="text-xs text-amber-800">
            These transitions normally happen automatically via check-in/check-out — this is a
            manual stopgap for when that real flow can't be used (stale data, testing). Every use is
            audited distinctly. Prefer the real check-in/check-out flow when it's available.
          </p>
          <div className="flex flex-wrap gap-2">
            {overrideNext.map((status) => (
              <button
                key={status}
                onClick={() => void changeStatus(status)}
                disabled={changingTo !== null}
                className="rounded border border-amber-600 bg-amber-100 px-3 py-1.5 text-sm font-medium text-amber-900 disabled:opacity-50"
              >
                {changingTo === status ? 'Saving…' : `Override → ${UNIT_STATUS_LABELS[status]}`}
              </button>
            ))}
          </div>
        </div>
      )}

      {error && (
        <p role="alert" className="text-sm text-red-600">
          {error}
        </p>
      )}

      {user?.permissions['unit:force_status'] && (
        <div className="flex flex-col gap-2 rounded border-2 border-dashed border-rose-300 bg-rose-50 p-3">
          <p className="text-sm font-medium text-rose-900">Force status correction</p>
          <p className="text-xs text-rose-800">
            Jump this unit directly to any status to fix data staff forgot to update in real time.
            Distinct from "Change status" above — this skips the normal sequence entirely.
          </p>
          <label className="flex flex-col gap-1 text-xs text-rose-900">
            Correct status to
            <select
              className="rounded border border-rose-300 px-2 py-1 text-sm text-gray-900"
              value={forceToStatus}
              onChange={(e) => setForceToStatus(e.target.value as UnitStatusKey)}
            >
              {UNIT_STATUS_KEYS.map((status) => (
                <option key={status} value={status}>
                  {UNIT_STATUS_LABELS[status]}
                </option>
              ))}
            </select>
          </label>
          <input
            className="rounded border border-rose-300 px-2 py-1 text-sm"
            placeholder="Optional note — why is this being corrected?"
            value={forceNote}
            onChange={(e) => setForceNote(e.target.value)}
          />
          {forceError && (
            <p role="alert" className="text-xs text-rose-700">
              {forceError}
            </p>
          )}
          <button
            onClick={() => void forceStatusCorrection()}
            disabled={forcing}
            className="w-fit rounded border border-rose-600 bg-rose-100 px-3 py-1.5 text-sm font-medium text-rose-900 disabled:opacity-50"
          >
            {forcing ? 'Saving…' : 'Force correction'}
          </button>
        </div>
      )}

      <div>
        <p className="mb-2 text-sm font-medium">Timeline</p>
        {timeline === 'loading' && <SkeletonList />}
        {timeline === 'error' && <p role="alert">Could not load timeline.</p>}
        {Array.isArray(timeline) && timeline.length === 0 && <EmptyState message="No status changes recorded yet." />}
        {Array.isArray(timeline) && (
          <ul className="flex flex-col gap-2">
            {timeline.map((event) => (
              <li key={event.id} className="border-l-2 border-gray-200 pl-3 text-sm">
                <p>
                  {UNIT_STATUS_LABELS[event.fromStatus]} → {UNIT_STATUS_LABELS[event.toStatus]}
                </p>
                <p className="text-xs text-gray-500">
                  {event.actor.fullName} · {new Date(event.createdAt).toLocaleString()}
                </p>
                {event.note && <p className="text-xs text-gray-600">"{event.note}"</p>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

// Spec §7.5: "A unit that is OUT_OF_ORDER or BLOCKED cannot be assigned
// at all" — pre-filtered client-side so the front desk never even tries
// to pick one, though the server enforces the same rule regardless.
// Reused from the old "New booking" form's own picker — same live-
// status-aware checklist, just without the rate/pricing fields.
//
// OCCUPIED added 2026-08-24 — real bug found live-testing: the picker
// disabled BLOCKED/OUT_OF_ORDER but left an already-Occupied room fully
// selectable, risking a double-booking of a room that already has a
// guest in it. The server's own hard block (409 UNIT_UNAVAILABLE)
// already rejects this regardless — this is the same "never even try"
// UX treatment as the other two, not a new rule.
function isBookable(unit: UnitRow): boolean {
  return unit.isActive && unit.status !== 'OUT_OF_ORDER' && unit.status !== 'BLOCKED' && unit.status !== 'OCCUPIED';
}

// Real bug found live-testing, 2026-08-25: the picker listed common
// areas (Beach Front, CR-Female/Male, Function Hall, Pool, Restaurant —
// COMMON_AREA/FACILITY) as selectable check-in destinations alongside
// real accommodations. Unlike isBookable above (a *temporary* live-state
// disable, still shown greyed out so the front desk understands why),
// this is a permanent category exclusion — a common area was never
// going to become a valid check-in target, so it's filtered out of the
// list entirely rather than shown disabled. The server carries the same
// rule independently (422 UNIT_NOT_BOOKABLE in checkInBooking).
function isGuestAccommodation(unit: UnitRow): boolean {
  return isBookableUnitKind(unit.type);
}

// "YYYY-MM-DD" for today in Asia/Manila, as a default for the date
// picker — 'en-CA' formats a plain date as ISO order, no locale parsing
// needed to build the string back up.
function todayInManila(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
}

// New feature, 2026-08-24 (client decision, live-testing feedback):
// "this app's job is monitoring the resort's current, live state, not
// managing reservations... every guest ... already arrives with a real
// external booking ID." Replaces the old Bookings-page reservation form
// entirely — this both creates the Booking record and moves the
// selected room(s) to OCCUPIED in one action, deliberately just the four
// fields asked for. Gated on booking:checkin by the caller (UnitsPage
// below), same as every other permission-gated panel in this app.
// Spec.md §13 decision 53 (2026-12-21): shared shape with
// CashierPage.tsx's own picker — a plan is never hidden for lacking
// coverage, only annotated.
interface CheckInRatePlanOption {
  id: string;
  name: string;
  uncoveredUnits: { unitCode: string; unitTypeName: string }[];
}

function CheckInPanel({ units, onCheckedIn }: { units: UnitRow[]; onCheckedIn: () => void }) {
  const [guestName, setGuestName] = useState('');
  const [externalBookingId, setExternalBookingId] = useState('');
  const [checkInDate, setCheckInDate] = useState(todayInManila);
  const [selectedUnitIds, setSelectedUnitIds] = useState<string[]>([]);
  const [paxByUnitId, setPaxByUnitId] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [notReadyWarning, setNotReadyWarning] = useState<{ unitCode: string; unitStatus: string } | null>(null);
  // Somebody has the whole resort tonight (decision 81). Keeps the answer to
  // the not-Ready question, which the server asks first.
  const [resortSold, setResortSold] = useState<{ message: string; acknowledgeNotReady: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [chargeNotices, setChargeNotices] = useState<{ unitCode: string; message: string }[]>([]);

  // Spec.md §13 decision 53, item 1: a plan for the whole walk-up
  // submission, chosen here rather than left for BillingPage to ask
  // for afterward. chargeType is one flat choice for every selected
  // room, not per-room — a walk-up group is practically always
  // homogeneous, and this is a cashier-visible default, never an
  // inference (decision 38 still holds for pricing itself). Defaults
  // to OVERNIGHT: this form collects no checkout date, so there's no
  // check-in-equals-check-out comparison to make here the way
  // CashierPage.tsx's pre-arrival form can.
  const [ratePlanOptions, setRatePlanOptions] = useState<CheckInRatePlanOption[]>([]);
  const [pickedRatePlanId, setPickedRatePlanId] = useState<string | null>(null);
  const [suggestedRatePlanId, setSuggestedRatePlanId] = useState<string | null>(null);
  const suggestedPlan = ratePlanOptions.find((p) => p.id === suggestedRatePlanId);
  const ratePlanId = pickedRatePlanId ?? (suggestedPlan?.uncoveredUnits.length === 0 ? suggestedPlan.id : '');
  const [chargeType, setChargeType] = useState<ChargeTypeKey>('OVERNIGHT');

  useEffect(() => {
    if (selectedUnitIds.length === 0 || !checkInDate) {
      setRatePlanOptions([]);
      setPickedRatePlanId(null);
      setSuggestedRatePlanId(null);
      return;
    }
    let stale = false;
    const params = new URLSearchParams({ checkInDate, chargeType });
    for (const unitId of selectedUnitIds) params.append('unitIds', unitId);
    api
      .get<{ ratePlans: CheckInRatePlanOption[]; suggestedRatePlanId: string | null }>(`/rate-plans/for-new-booking?${params}`)
      .then((res) => {
        if (stale) return;
        setRatePlanOptions(res.ratePlans);
        setSuggestedRatePlanId(res.suggestedRatePlanId);
      })
      .catch(() => {
        if (stale) return;
        setRatePlanOptions([]);
        setSuggestedRatePlanId(null);
      });
    return () => {
      stale = true;
    };
  }, [selectedUnitIds, checkInDate, chargeType]);

  // The question was about the check-in as it was typed then.
  useEffect(() => setResortSold(null), [selectedUnitIds, checkInDate, chargeType]);

  function toggleUnit(id: string) {
    setSelectedUnitIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  async function submit(acknowledgeNotReady: boolean, confirmResortSold = false) {
    setSubmitting(true);
    setError(null);
    try {
      const res = await api.post<{ roomChargeNotices?: { unitCode: string; message: string }[] }>('/bookings/checkin', {
        guestName: guestName.trim(),
        externalBookingId: externalBookingId.trim(),
        checkInDate,
        units: selectedUnitIds.map((unitId) => ({ unitId, pax: paxByUnitId[unitId] ? Number(paxByUnitId[unitId]) : undefined })),
        acknowledgeNotReady,
        ...(confirmResortSold && { confirmResortSold }),
        ratePlanId: ratePlanId || undefined,
        chargeType,
      });
      setSuccess(`${guestName.trim()} checked in — Booking ID ${externalBookingId.trim()}.`);
      setResortSold(null);
      setNotReadyWarning(null);
      setGuestName('');
      setExternalBookingId('');
      setCheckInDate(todayInManila());
      setChargeNotices(res.roomChargeNotices ?? []);
      setSelectedUnitIds([]);
      setPaxByUnitId({});
      setPickedRatePlanId(null);
      setChargeType('OVERNIGHT');
      onCheckedIn();
    } catch (err) {
      // Spec §7.5: "A unit that simply isn't READY yet at check-in raises
      // a warning the front desk acknowledges rather than a hard block."
      // First attempt omits acknowledgeNotReady; a 409 UNIT_NOT_READY
      // shows the warning, and "Check in anyway" resubmits with it true.
      if (err instanceof ApiRequestError && err.code === 'UNIT_NOT_READY') {
        const details = err.details as { unitCode?: string; unitStatus?: string } | undefined;
        setNotReadyWarning({ unitCode: details?.unitCode ?? 'The unit', unitStatus: details?.unitStatus ?? 'not ready' });
      } else if (err instanceof ApiRequestError && err.code === 'RESORT_SOLD') {
        setNotReadyWarning(null);
        setResortSold({ message: err.message, acknowledgeNotReady });
      } else {
        setError(err instanceof ApiRequestError ? err.message : 'Could not check in this guest.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSuccess(null);
    setChargeNotices([]);
    if (selectedUnitIds.length === 0) {
      setError('Select at least one room.');
      return;
    }
    await submit(false);
  }

  const selectedCount = selectedUnitIds.length;

  return (
    // Compact/vertical layout, 2026-08-24 (UI refinement) — roughly 1/3
    // page width rather than full-width, fields stacked top to bottom
    // (Booking ID, Guest name, Check-in date, then Rooms collapsed behind
    // a <details> the way "Report an issue" already collapses on Work
    // Orders) instead of the previous 3-column spread with an always-open
    // ~23-room checklist. Layout/sizing only — every behavior below
    // (live status per room, disabled states, not-ready warning) is
    // unchanged.
    <div className="flex w-full flex-col gap-3 rounded border border-blue-300 bg-blue-50 p-4 md:w-1/3">
      <h2 className="text-sm font-semibold">Check-in</h2>
      <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3">
        <label className="flex flex-col gap-1 text-sm">
          Booking ID
          <input
            required
            className="rounded border border-gray-300 px-2 py-1"
            value={externalBookingId}
            onChange={(e) => setExternalBookingId(e.target.value)}
            placeholder="from the resort's booking website"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Guest name
          <input
            required
            className="rounded border border-gray-300 px-2 py-1"
            value={guestName}
            onChange={(e) => setGuestName(e.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Check-in date
          <input
            required
            type="date"
            className="rounded border border-gray-300 px-2 py-1"
            value={checkInDate}
            onChange={(e) => setCheckInDate(e.target.value)}
          />
        </label>

        <details className="rounded border border-gray-200 bg-white p-3">
          <summary className="cursor-pointer text-sm font-medium">
            Rooms
            {selectedCount > 0 ? ` (${selectedCount} selected)` : ''}
            <span className="ml-1 text-xs font-normal text-gray-500">
              (rooms/cottages only — common areas aren&apos;t listed; out-of-order/blocked/occupied ones are shown but
              cannot be selected)
            </span>
          </summary>
          <ul className="mt-2 flex flex-col gap-1">
            {units.filter(isGuestAccommodation).map((unit) => {
              const bookable = isBookable(unit);
              const checked = selectedUnitIds.includes(unit.id);
              return (
                <li key={unit.id} className="flex flex-wrap items-center gap-2 text-sm">
                  <label className={`flex items-center gap-2 ${bookable ? '' : 'opacity-50'}`}>
                    <input type="checkbox" disabled={!bookable} checked={checked} onChange={() => toggleUnit(unit.id)} />
                    {unit.code} — {unit.name}
                  </label>
                  <span className={`rounded-full border px-2 py-0.5 text-xs font-medium ${UNIT_STATUS_CLASSES[unit.status]}`}>
                    {UNIT_STATUS_LABELS[unit.status]}
                  </span>
                  {checked && (
                    <input
                      type="number"
                      min={1}
                      step={1}
                      placeholder="Guests"
                      aria-label={`Guests in ${unit.code}`}
                      className="w-20 rounded border border-gray-300 px-2 py-1"
                      value={paxByUnitId[unit.id] ?? ''}
                      onChange={(e) => setPaxByUnitId((prev) => ({ ...prev, [unit.id]: e.target.value }))}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        </details>

        {selectedCount > 0 && (
          <>
            <label className="flex flex-col gap-1 text-sm">
              Rate plan
              <select className="rounded border border-gray-300 px-2 py-1" value={ratePlanId} onChange={(e) => setPickedRatePlanId(e.target.value)}>
                <option value="">Select…</option>
                {ratePlanOptions.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {p.uncoveredUnits.length > 0 ? ` — no rate for ${p.uncoveredUnits.map((u) => u.unitCode).join(', ')}` : ''}
                  </option>
                ))}
              </select>
            </label>
            {/* Outside the <label> above, deliberately — a hint inside it
                would get folded into the select's own accessible name
                (getByLabelText('Rate plan') would stop matching the
                moment a suggestion appears), same trap Field.tsx's own
                comment documents for every other form on this page. */}
            {suggestedPlan && ratePlanId !== suggestedPlan.id && (
              <span className="text-xs text-blue-700">Suggested: {suggestedPlan.name}</span>
            )}
            <label className="flex flex-col gap-1 text-sm">
              Overnight / Day tour
              <select
                className="rounded border border-gray-300 px-2 py-1"
                value={chargeType}
                onChange={(e) => setChargeType(e.target.value as ChargeTypeKey)}
              >
                {CHARGE_TYPE_KEYS.map((key) => (
                  <option key={key} value={key}>
                    {CHARGE_TYPE_LABELS[key]}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}

        {notReadyWarning && (
          <div role="alert" className="flex flex-col gap-2 rounded border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900">
            <p>
              {notReadyWarning.unitCode} is not Ready yet (currently{' '}
              {UNIT_STATUS_LABELS[notReadyWarning.unitStatus as AnyUnitStatusKey] ?? notReadyWarning.unitStatus}). Spec §7.5:
              real check-ins happen while the room is still being finished — this is a warning, not a hard block.
            </p>
            <button
              type="button"
              onClick={() => void submit(true)}
              disabled={submitting}
              className="w-fit rounded border border-amber-600 bg-amber-100 px-3 py-1.5 text-sm font-medium text-amber-900 disabled:opacity-50"
            >
              {submitting ? 'Checking in…' : 'Check in anyway'}
            </button>
          </div>
        )}

        {error && (
          <p role="alert" className="text-sm text-red-600">
            {error}
          </p>
        )}
        {success && (
          <p role="status" className="text-sm font-medium text-green-800">
            {success}
          </p>
        )}
        {chargeNotices.length > 0 && (
          <ul className="flex flex-col gap-0.5 text-xs text-amber-900">
            {chargeNotices.map((n) => (
              <li key={`${n.unitCode}-${n.message}`}>
                {n.unitCode}: {n.message}
              </li>
            ))}
          </ul>
        )}

        {resortSold && (
          <div role="alert" className="flex flex-col gap-2 rounded border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900">
            <p>{resortSold.message}</p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void submit(resortSold.acknowledgeNotReady, true)}
                disabled={submitting}
                className="w-fit rounded border border-amber-600 bg-amber-100 px-3 py-1.5 text-sm font-medium text-amber-900 disabled:opacity-50"
              >
                {submitting ? 'Checking in…' : 'Check in anyway'}
              </button>
              <button type="button" onClick={() => setResortSold(null)} disabled={submitting} className="text-sm hover:underline disabled:opacity-50">
                Cancel
              </button>
            </div>
          </div>
        )}

        {!notReadyWarning && !resortSold && (
          <button
            type="submit"
            disabled={submitting}
            className="w-fit rounded bg-blue-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
          >
            {submitting ? 'Checking in…' : 'Check in'}
          </button>
        )}
      </form>
    </div>
  );
}

// Real gap found live-testing, 2026-08-25: there was no UI to add a unit
// at all — every unit was stuck at whatever the seed script created,
// despite spec §9/§10 always describing that data as placeholder pending
// a real admin UI. Type is the first field, client decision: choosing it
// determines which of the three groups (see UNIT_KIND_GROUP_LABELS) the
// new unit lands in — the <optgroup>s make that visible at the point of
// choice, not just in how the grid sorts it afterward.
function AddUnitForm({ unitTypes, onCreated }: { unitTypes: UnitTypeRow[]; onCreated: () => void }) {
  const [open, setOpen] = useState(false);
  const [type, setType] = useState<UnitKindKey>('ROOM');
  const [unitTypeId, setUnitTypeId] = useState('');
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [capacity, setCapacity] = useState('');
  const [floor, setFloor] = useState('');
  const [notes, setNotes] = useState('');
  const [sortOrder, setSortOrder] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const resetForm = () => {
    setType('ROOM');
    setUnitTypeId('');
    setCode('');
    setName('');
    setCapacity('');
    setFloor('');
    setNotes('');
    setSortOrder('');
    setError(null);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await api.post('/units', {
        code,
        name,
        type,
        unitTypeId,
        capacity: capacity ? Number(capacity) : undefined,
        floor: floor.trim() || undefined,
        notes: notes.trim() || undefined,
        sortOrder: sortOrder ? Number(sortOrder) : undefined,
      });
      resetForm();
      setOpen(false);
      onCreated();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Could not add the unit.');
    } finally {
      setSubmitting(false);
    }
  };

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="w-fit rounded bg-blue-600 px-3 py-1.5 text-sm font-medium text-white"
      >
        + Add unit
      </button>
    );
  }

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3 rounded-xl border border-gray-200 p-4">
      <div className="flex items-center justify-between">
        <h2 className={SECTION_TITLE}>Add a unit</h2>
        <button
          type="button"
          onClick={() => {
            setOpen(false);
            resetForm();
          }}
          className="text-xs text-gray-500 hover:underline"
        >
          Close
        </button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1 text-xs font-medium text-gray-600">
          Type
          <select
            required
            value={type}
            onChange={(e) => setType(e.target.value as UnitKindKey)}
            className="rounded border border-gray-300 px-2 py-1 text-sm"
          >
            {UNIT_KIND_GROUP_KEYS.map((group) => (
              <optgroup key={group} label={UNIT_KIND_GROUP_LABELS[group]}>
                {UNIT_KIND_KEYS.filter((kind) => unitKindGroup(kind) === group).map((kind) => (
                  <option key={kind} value={kind}>
                    {UNIT_KIND_LABELS[kind]}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs font-medium text-gray-600">
          Unit type (rate/capacity template)
          <select
            required
            value={unitTypeId}
            onChange={(e) => setUnitTypeId(e.target.value)}
            className="rounded border border-gray-300 px-2 py-1 text-sm"
          >
            <option value="" disabled>
              Select…
            </option>
            {unitTypes.map((t) => (
              <option key={t.id} value={t.id}>
                {unitTypeOptionLabel(t)}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs font-medium text-gray-600">
          Code
          <input
            required
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="e.g. R21"
            className="rounded border border-gray-300 px-2 py-1 text-sm"
          />
        </label>
        <label className="flex flex-col gap-1 text-xs font-medium text-gray-600">
          Name
          <input
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Room 21"
            className="rounded border border-gray-300 px-2 py-1 text-sm"
          />
        </label>
        <label className="flex flex-col gap-1 text-xs font-medium text-gray-600">
          Capacity (optional — defaults from unit type)
          <input
            type="number"
            min={1}
            value={capacity}
            onChange={(e) => setCapacity(e.target.value)}
            className="rounded border border-gray-300 px-2 py-1 text-sm"
          />
        </label>
        <label className="flex flex-col gap-1 text-xs font-medium text-gray-600">
          Floor (optional)
          <input
            value={floor}
            onChange={(e) => setFloor(e.target.value)}
            className="rounded border border-gray-300 px-2 py-1 text-sm"
          />
        </label>
        <label className="flex flex-col gap-1 text-xs font-medium text-gray-600">
          Sort order (optional — within its group, defaults to 0)
          <input
            type="number"
            value={sortOrder}
            onChange={(e) => setSortOrder(e.target.value)}
            className="rounded border border-gray-300 px-2 py-1 text-sm"
          />
        </label>
      </div>
      <label className="flex flex-col gap-1 text-xs font-medium text-gray-600">
        Notes (optional)
        <input value={notes} onChange={(e) => setNotes(e.target.value)} className="rounded border border-gray-300 px-2 py-1 text-sm" />
      </label>
      <button
        type="submit"
        disabled={submitting}
        className="w-fit rounded bg-blue-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
      >
        {submitting ? 'Adding…' : 'Add unit'}
      </button>
    </form>
  );
}

// Spec.md §13 decision 37 (2026-11-19): baseRate/dayTourRate/
// extraPersonRate removed from this form entirely — a room type is
// identity and capacity now, never a price. Pricing moves to the Rate
// Plans rate editor below (RatePlanRateRow), the only place a price is
// entered anywhere in this app from now on.
interface UnitTypeFormState {
  name: string;
  description: string;
  defaultCapacity: string;
  colorHex: string;
}

const EMPTY_UNIT_TYPE_FORM: UnitTypeFormState = {
  name: '',
  description: '',
  defaultCapacity: '2',
  colorHex: '',
};

function unitTypeFormToBody(form: UnitTypeFormState) {
  return {
    name: form.name.trim(),
    description: form.description.trim() || undefined,
    defaultCapacity: Number(form.defaultCapacity),
    colorHex: form.colorHex.trim() || undefined,
  };
}

// Setup Rooms (client-directed feature, 2026-11-04): POST/PATCH
// /unit-types already existed server-side (build plan stage/decision
// 13's predecessor work never needed them) but nothing in the web app
// ever called them — rooms were stuck on spec §10's seeded placeholder
// rates with no way to change them outside the database. Follows the
// same "management section on the page that already uses the catalog"
// convention as AmenitiesPage/FnbPage's own inline item-management
// forms, rather than a separate page or folding it into Resort Settings
// (which is scoped to resort identity/branding, a different concern).
// No photo field — client decision, 2026-11-05: item photos on UnitType
// are unnecessary (unlike AmenityItem/MenuItem, which keep theirs).
function SetupRoomsSection({ unitTypes, onSaved }: { unitTypes: UnitTypeRow[]; onSaved: () => void }) {
  const [addForm, setAddForm] = useState(EMPTY_UNIT_TYPE_FORM);
  const [addError, setAddError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState(EMPTY_UNIT_TYPE_FORM);
  const [editError, setEditError] = useState<string | null>(null);
  const [editSubmitting, setEditSubmitting] = useState(false);

  async function handleAdd(e: FormEvent) {
    e.preventDefault();
    setAddError(null);
    setAdding(true);
    try {
      await api.post('/unit-types', unitTypeFormToBody(addForm));
      setAddForm(EMPTY_UNIT_TYPE_FORM);
      onSaved();
    } catch (err) {
      setAddError(err instanceof ApiRequestError ? err.message : 'Could not add the room type.');
    } finally {
      setAdding(false);
    }
  }

  function startEdit(type: UnitTypeRow) {
    setEditingId(type.id);
    setEditForm({
      name: type.name,
      description: type.description ?? '',
      defaultCapacity: String(type.defaultCapacity),
      colorHex: type.colorHex ?? '',
    });
    setEditError(null);
  }

  function cancelEdit() {
    setEditingId(null);
    setEditError(null);
  }

  async function submitEdit(e: FormEvent, id: string) {
    e.preventDefault();
    setEditError(null);
    setEditSubmitting(true);
    try {
      await api.patch(`/unit-types/${id}`, unitTypeFormToBody(editForm));
      setEditingId(null);
      onSaved();
    } catch (err) {
      setEditError(err instanceof ApiRequestError ? err.message : 'Could not save the room type.');
    } finally {
      setEditSubmitting(false);
    }
  }

  async function toggleActive(type: UnitTypeRow) {
    await api.patch(`/unit-types/${type.id}`, { isActive: !type.isActive });
    onSaved();
  }

  // Caught live, 2026-11-18: the client created a duplicate "Family
  // Room" by accident with no way to remove it — only Deactivate
  // existed. No reason prompt, same as deleting a never-receipted
  // folio charge — correcting a mistake, not a financial action. The
  // server 409s with the room count if any still use this type; that
  // message is shown plainly rather than guessed at client-side.
  const [deleteError, setDeleteError] = useState<string | null>(null);
  async function handleDelete(type: UnitTypeRow) {
    if (!window.confirm(`Delete "${type.name}"? This cannot be undone.`)) return;
    setDeleteError(null);
    try {
      await api.delete(`/unit-types/${type.id}`);
      onSaved();
    } catch (err) {
      setDeleteError(err instanceof ApiRequestError ? err.message : 'Could not delete this room type.');
    }
  }

  const columns: DataTableColumn<UnitTypeRow>[] = [
    { key: 'name', header: 'Name', render: (t) => <span className="font-medium">{t.name}</span> },
    { key: 'capacity', header: 'Capacity', render: (t) => t.defaultCapacity },
    {
      key: 'status',
      header: 'Status',
      render: (t) => <StatusBadge variant={t.isActive ? 'success' : 'neutral'}>{t.isActive ? 'Active' : 'Inactive'}</StatusBadge>,
    },
    {
      key: 'actions',
      header: '',
      render: (t) => (
        <div className="flex gap-3">
          <button type="button" onClick={() => (editingId === t.id ? cancelEdit() : startEdit(t))} className="text-xs font-medium text-brand-700 hover:underline">
            {editingId === t.id ? 'Close' : 'Edit'}
          </button>
          <button type="button" onClick={() => void toggleActive(t)} className="text-xs font-medium text-brand-700 hover:underline">
            {t.isActive ? 'Deactivate' : 'Reactivate'}
          </button>
          <button type="button" onClick={() => void handleDelete(t)} className="text-xs font-medium text-danger-600 hover:underline">
            Delete
          </button>
        </div>
      ),
    },
  ];

  return (
    <Section title="Setup: Rooms" description="Room types and rates — printed and charged from here.">
      <div className="flex flex-col gap-4">
        {deleteError && (
          <p role="alert" className="text-sm font-medium text-danger-600">
            {deleteError}
          </p>
        )}
        <DataTable
          columns={columns}
          rows={unitTypes}
          rowKey={(t) => t.id}
          mobileTitle={(t) => t.name}
          emptyMessage="No room types yet."
        />

        {editingId && (
          <Card className="border border-gray-200">
            <form onSubmit={(e) => void submitEdit(e, editingId)} className="flex flex-col gap-4">
              {editError && <p role="alert" className="text-sm font-medium text-danger-600">{editError}</p>}
              <UnitTypeFormFields form={editForm} setForm={setEditForm} />
              <div className="flex gap-2">
                <Button type="submit" disabled={editSubmitting}>
                  {editSubmitting ? 'Saving…' : 'Save changes'}
                </Button>
                <Button type="button" variant="secondary" onClick={cancelEdit}>
                  Cancel
                </Button>
              </div>
            </form>
          </Card>
        )}

        <Card className="border border-gray-200">
          <form onSubmit={(e) => void handleAdd(e)} className="flex flex-col gap-4">
            <h3 className="text-sm font-semibold text-ink">Add a room type</h3>
            {addError && <p role="alert" className="text-sm font-medium text-danger-600">{addError}</p>}
            <UnitTypeFormFields form={addForm} setForm={setAddForm} />
            <Button type="submit" disabled={adding} className="w-fit">
              {adding ? 'Adding…' : 'Add room type'}
            </Button>
          </form>
        </Card>
      </div>
    </Section>
  );
}

function UnitTypeFormFields({
  form,
  setForm,
}: {
  form: UnitTypeFormState;
  setForm: (updater: (f: UnitTypeFormState) => UnitTypeFormState) => void;
}) {
  return (
    <>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label="Name">
          <input required className={INPUT_CLASSES} value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
        </Field>
        <Field label="Default capacity">
          <input
            required
            type="number"
            min={1}
            className={INPUT_CLASSES}
            value={form.defaultCapacity}
            onChange={(e) => setForm((f) => ({ ...f, defaultCapacity: e.target.value }))}
          />
        </Field>
        <Field label="Color (optional)">
          <input type="color" className={INPUT_CLASSES} value={form.colorHex || '#64748b'} onChange={(e) => setForm((f) => ({ ...f, colorHex: e.target.value }))} />
        </Field>
      </div>
      <Field label="Description (optional)">
        <textarea className={INPUT_CLASSES} value={form.description} onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))} />
      </Field>
    </>
  );
}

// Spec.md §13 decision 29/30 (2026-11-15): named rate plans the cashier
// explicitly chooses at billing time, replacing the never-built date-
// range/weekday rule engine. This is the admin CRUD surface for it —
// Setup: Rates, alongside Setup: Rooms (RatePlansSection above), since
// that's where room pricing already lives.
// Spec.md §13 decision 37 (2026-11-19): dayTourRate/extraPersonRate
// moved here from UnitType — nullable, same as on the model itself.
interface RatePlanRateRow {
  id: string;
  unitTypeId: string;
  rate: number;
  dayTourRate: number | null;
  extraPersonRate: number | null;
  unitType: { id: string; name: string };
}

interface RatePlanRow {
  id: string;
  name: string;
  startDate: string | null;
  endDate: string | null;
  weekdayMask: number | null;
  kind: RatePlanKindKey;
  exclusiveRate: number | null;
  brackets: GuestBracket[];
  isActive: boolean;
  rates: RatePlanRateRow[];
  // Plans exactly as specific on a shared date, where only which one is
  // newer decides.
  ties: { planId: string; planName: string; wins: boolean; when: string }[];
}

const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function weekdayMaskSummary(mask: number | null): string {
  if (mask === null) return '';
  const days = WEEKDAY_LABELS.filter((_, i) => ((mask >> i) & 1) === 1);
  if (days.length === 0) return '';
  return days.length === 7 ? 'every day' : days.join('/');
}

function dateRangeSummary(startDate: string | null, endDate: string | null): string {
  if (!startDate || !endDate) return '';
  const fmt = (d: string) => new Date(d).toLocaleDateString('en-PH', { month: 'short', day: 'numeric', timeZone: 'Asia/Manila' });
  return `${fmt(startDate)}–${fmt(endDate)}`;
}

// The nights a plan prices by itself. With neither dates nor weekdays it
// never applies unless a booking or a cashier chooses it.
function appliesToSummary(plan: RatePlanRow): string {
  const parts = [dateRangeSummary(plan.startDate, plan.endDate), weekdayMaskSummary(plan.weekdayMask)].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : 'Only when chosen';
}

function exclusiveSummary(plan: RatePlanRow): string {
  if (plan.exclusiveRate === null) return 'Exclusive: no price yet';
  const steps = plan.brackets.length;
  return `Exclusive: ${formatPeso(plan.exclusiveRate)} a night, ${steps === 0 ? 'extra guests not charged' : `${steps} extra-guest step${steps === 1 ? '' : 's'}`}`;
}

const EMPTY_RATE_PLAN_FORM = { name: '', kind: 'ROOM' as RatePlanKindKey, startDate: '', endDate: '', weekdays: new Set<number>() };

// Spec.md §13 decision 37 (2026-11-19): one draft per unit type in the
// rate editor now carries all three prices, not just the nightly rate.
interface RateDraft {
  rate: string;
  dayTourRate: string;
  extraPersonRate: string;
}
const EMPTY_RATE_DRAFT: RateDraft = { rate: '', dayTourRate: '', extraPersonRate: '' };

interface PlanNights {
  startDate: string;
  endDate: string;
  weekdays: Set<number>;
}

function weekdayMaskOf(weekdays: Set<number>): number | null {
  return weekdays.size > 0 ? [...weekdays].reduce((mask, day) => mask | (1 << day), 0) : null;
}

function PlanNightsFields({ value, onChange }: { value: PlanNights; onChange: (next: Partial<PlanNights>) => void }) {
  return (
    <>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label="First date (optional)">
          <input type="date" className={INPUT_CLASSES} value={value.startDate} onChange={(e) => onChange({ startDate: e.target.value })} />
        </Field>
        <Field label="Last date, included (optional)">
          <input type="date" className={INPUT_CLASSES} value={value.endDate} onChange={(e) => onChange({ endDate: e.target.value })} />
        </Field>
      </div>
      <fieldset className="flex flex-col gap-1 text-sm">
        <legend className="font-medium text-ink">Weekdays (optional)</legend>
        <p className="text-xs text-ink-secondary">A night belongs to the day it starts: Friday night is Fri, so a weekend is usually Fri and Sat.</p>
        <div className="flex flex-wrap gap-3">
          {WEEKDAY_LABELS.map((label, day) => (
            <label key={day} className="flex items-center gap-1 text-sm text-ink-secondary">
              <input
                type="checkbox"
                checked={value.weekdays.has(day)}
                onChange={(e) => {
                  const weekdays = new Set(value.weekdays);
                  if (e.target.checked) weekdays.add(day);
                  else weekdays.delete(day);
                  onChange({ weekdays });
                }}
              />
              {label}
            </label>
          ))}
        </div>
      </fieldset>
    </>
  );
}

// The calendar date a stored plan date means at the resort.
function manilaDateInput(iso: string | null): string {
  return iso ? new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' }) : '';
}

function RatePlansSection({
  unitTypes,
  units,
  onSaved,
}: {
  unitTypes: UnitTypeRow[];
  units: UnitRow[];
  onSaved: () => void;
}) {
  const [ratePlans, setRatePlans] = useState<RatePlanRow[] | 'loading' | 'error'>('loading');
  const [addForm, setAddForm] = useState(EMPTY_RATE_PLAN_FORM);
  const [addError, setAddError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  // Single-open-editor pattern, same as SetupRoomsSection's own
  // editingId above — only one plan's rates are being edited at a time.
  const [editingId, setEditingId] = useState<string | null>(null);
  const [rateDrafts, setRateDrafts] = useState<Record<string, RateDraft>>({});
  const [rateError, setRateError] = useState<string | null>(null);
  const [savingRateFor, setSavingRateFor] = useState<string | null>(null);
  const [nightsForm, setNightsForm] = useState<(PlanNights & { planId: string }) | null>(null);
  const [nightsError, setNightsError] = useState<string | null>(null);

  const fetchRatePlans = useCallback(() => {
    return api
      .get<{ ratePlans: RatePlanRow[] }>('/rate-plans')
      .then((res) => setRatePlans(res.ratePlans))
      .catch(() => setRatePlans('error'));
  }, []);

  useEffect(() => {
    void fetchRatePlans();
  }, [fetchRatePlans]);

  async function handleAdd(e: FormEvent) {
    e.preventDefault();
    if (!addForm.name.trim()) return;
    setAddError(null);
    setAdding(true);
    try {
      await api.post('/rate-plans', {
        name: addForm.name.trim(),
        kind: addForm.kind,
        startDate: addForm.startDate || undefined,
        endDate: addForm.endDate || undefined,
        weekdayMask: weekdayMaskOf(addForm.weekdays) ?? undefined,
      });
      setAddForm(EMPTY_RATE_PLAN_FORM);
      void fetchRatePlans();
      onSaved();
    } catch (err) {
      setAddError(err instanceof ApiRequestError ? err.message : 'Could not create the rate plan.');
    } finally {
      setAdding(false);
    }
  }

  // Caught live, 2026-11-18: the client's own "WEEKDAYS" plan read
  // "0 / 6 room types" set — correct per the fail-loud design (any room
  // charged under it 422s RATE_PLAN_RATE_MISSING), but nothing warned
  // before activation, only after a cashier hit the gap. Scoped to
  // unit types that actually have a room assigned — a type with zero
  // rooms left unpriced doesn't matter operationally, so it shouldn't
  // block activating an otherwise-ready plan.
  async function toggleActive(plan: RatePlanRow) {
    const activating = !plan.isActive;
    if (activating && plan.kind === 'EXCLUSIVE') {
      if (plan.exclusiveRate === null && !window.confirm(`"${plan.name}" has no price yet, so nothing can be booked on it. Activate anyway?`)) return;
    } else if (activating) {
      const unitTypeIdsInUse = new Set(units.map((u) => u.unitTypeId));
      const uncoveredInUse = unitTypes.filter((ut) => unitTypeIdsInUse.has(ut.id) && !plan.rates.some((r) => r.unitTypeId === ut.id));
      if (uncoveredInUse.length > 0) {
        const names = uncoveredInUse.map((ut) => ut.name).join(', ');
        if (!window.confirm(`"${plan.name}" has no rate yet for: ${names}. A room of that type will fail to charge under this plan until one is set. Activate anyway?`)) {
          return;
        }
      }
    }
    await api.patch(`/rate-plans/${plan.id}`, { isActive: activating });
    void fetchRatePlans();
    onSaved();
  }

  async function saveNights(e: FormEvent) {
    e.preventDefault();
    if (!nightsForm) return;
    setNightsError(null);
    try {
      await api.patch(`/rate-plans/${nightsForm.planId}`, {
        startDate: nightsForm.startDate || null,
        endDate: nightsForm.endDate || null,
        weekdayMask: weekdayMaskOf(nightsForm.weekdays),
      });
      setNightsForm(null);
      void fetchRatePlans();
      onSaved();
    } catch (err) {
      setNightsError(err instanceof ApiRequestError ? err.message : "Could not save this plan's nights.");
    }
  }

  async function handleDelete(plan: RatePlanRow) {
    if (!window.confirm(`Delete "${plan.name}"? This cannot be undone.`)) return;
    await api.delete(`/rate-plans/${plan.id}`);
    if (editingId === plan.id) setEditingId(null);
    void fetchRatePlans();
    onSaved();
  }

  function startEditingRates(plan: RatePlanRow) {
    setEditingId(plan.id);
    setRateError(null);
    const drafts: Record<string, RateDraft> = {};
    for (const ut of unitTypes) {
      const existing = plan.rates.find((r) => r.unitTypeId === ut.id);
      drafts[ut.id] = existing
        ? {
            rate: String(existing.rate),
            dayTourRate: existing.dayTourRate === null ? '' : String(existing.dayTourRate),
            extraPersonRate: existing.extraPersonRate === null ? '' : String(existing.extraPersonRate),
          }
        : { ...EMPTY_RATE_DRAFT };
    }
    setRateDrafts(drafts);
  }

  // Spec.md §13 decision 37 (2026-11-19): dayTourRate/extraPersonRate
  // save as a full replace alongside rate on every call, matching the
  // API's own schema — there's no separate "just the day tour field"
  // save button, so there's nothing to leave partially applied.
  async function saveRate(planId: string, unitTypeId: string) {
    const draft = rateDrafts[unitTypeId] ?? EMPTY_RATE_DRAFT;
    const rate = Number(draft.rate);
    if (!draft.rate || !(rate >= 0)) {
      setRateError('Enter a non-negative nightly rate before saving.');
      return;
    }
    const dayTourRate = draft.dayTourRate.trim() === '' ? null : Number(draft.dayTourRate);
    if (dayTourRate !== null && !(dayTourRate >= 0)) {
      setRateError('Day tour rate must be a non-negative number, or left blank.');
      return;
    }
    const extraPersonRate = draft.extraPersonRate.trim() === '' ? null : Number(draft.extraPersonRate);
    if (extraPersonRate !== null && !(extraPersonRate >= 0)) {
      setRateError('Extra person rate must be a non-negative number, or left blank.');
      return;
    }
    setRateError(null);
    setSavingRateFor(unitTypeId);
    try {
      await api.put(`/rate-plans/${planId}/rates/${unitTypeId}`, { rate, dayTourRate, extraPersonRate });
      void fetchRatePlans();
      onSaved();
    } catch (err) {
      setRateError(err instanceof ApiRequestError ? err.message : 'Could not save this rate.');
    } finally {
      setSavingRateFor(null);
    }
  }

  // Spec.md §13 decision 30: the client's own "fail loudly" requirement
  // lives at the pricing layer, not here — this is just what makes that
  // reachable from Setup. Confirmed, not silent: removing a rate takes
  // this room type out of what the plan can charge at all — including,
  // now, its day-tour and extra-person rates, since the whole row goes.
  async function clearRate(planId: string, unitTypeId: string) {
    if (!window.confirm('Remove this rate? This room type can no longer be charged under this plan until a rate is set again.')) return;
    await api.delete(`/rate-plans/${planId}/rates/${unitTypeId}`);
    setRateDrafts((d) => ({ ...d, [unitTypeId]: { ...EMPTY_RATE_DRAFT } }));
    void fetchRatePlans();
    onSaved();
  }

  const columns: DataTableColumn<RatePlanRow>[] = [
    { key: 'name', header: 'Name', render: (p) => <span className="font-medium">{p.name}</span> },
    {
      key: 'suggest',
      header: 'Applies to nights',
      render: (p) => (
        <div className="flex flex-col gap-0.5">
          <span>{appliesToSummary(p)}</span>
          {(p.ties ?? []).map((t) => (
            <span key={t.planId} className="text-xs text-warning-600">
              Same as {t.planName} for {t.when}. {t.wins ? p.name : t.planName} wins because it is newer. Change the dates or days of one of them.
            </span>
          ))}
        </div>
      ),
    },
    { key: 'coverage', header: 'Rates set', render: (p) => (p.kind === 'EXCLUSIVE' ? exclusiveSummary(p) : `${p.rates.length} / ${unitTypes.length} room types`) },
    {
      key: 'status',
      header: 'Status',
      render: (p) => <StatusBadge variant={p.isActive ? 'success' : 'neutral'}>{p.isActive ? 'Active' : 'Inactive'}</StatusBadge>,
    },
    {
      key: 'actions',
      header: '',
      render: (p) => (
        <div className="flex gap-3">
          <button
            type="button"
            onClick={() => (editingId === p.id ? setEditingId(null) : startEditingRates(p))}
            className="text-xs font-medium text-brand-700 hover:underline"
          >
            {editingId === p.id ? 'Close' : 'Edit rates'}
          </button>
          <button
            type="button"
            onClick={() => {
              setNightsError(null);
              setNightsForm(
                nightsForm?.planId === p.id
                  ? null
                  : {
                      planId: p.id,
                      startDate: manilaDateInput(p.startDate),
                      endDate: manilaDateInput(p.endDate),
                      weekdays: new Set(WEEKDAY_LABELS.flatMap((_, day) => (((p.weekdayMask ?? 0) >> day) & 1 ? [day] : []))),
                    },
              );
            }}
            className="text-xs font-medium text-brand-700 hover:underline"
          >
            Edit nights
          </button>
          <button type="button" onClick={() => void toggleActive(p)} className="text-xs font-medium text-brand-700 hover:underline">
            {p.isActive ? 'Deactivate' : 'Activate'}
          </button>
          <button type="button" onClick={() => void handleDelete(p)} className="text-xs font-medium text-danger-600 hover:underline">
            Delete
          </button>
        </div>
      ),
    },
  ];

  const editingPlan = Array.isArray(ratePlans) ? ratePlans.find((p) => p.id === editingId) : undefined;

  return (
    <Section title="Rate Plans" description='Price lists for each room type. A plan with dates or weekdays prices those nights by itself: a shorter date range beats a longer one, and any date range beats weekdays. An exclusive plan prices the whole resort instead, and never competes with the others.'>
      <div className="flex flex-col gap-4">
        {ratePlans === 'loading' && <SkeletonList items={3} />}
        {ratePlans === 'error' && <EmptyState message="Could not load rate plans." />}
        {Array.isArray(ratePlans) && (
          <DataTable columns={columns} rows={ratePlans} rowKey={(p) => p.id} mobileTitle={(p) => p.name} emptyMessage="No rate plans yet." />
        )}

        {nightsForm && (
          <Card className="border border-gray-200">
            <form onSubmit={(e) => void saveNights(e)} className="flex flex-col gap-4">
              <h3 className="text-sm font-semibold text-ink">
                Nights for "{Array.isArray(ratePlans) ? ratePlans.find((p) => p.id === nightsForm.planId)?.name : ''}"
              </h3>
              {nightsError && (
                <p role="alert" className="text-sm font-medium text-danger-600">
                  {nightsError}
                </p>
              )}
              <PlanNightsFields value={nightsForm} onChange={(nights) => setNightsForm((f) => f && { ...f, ...nights })} />
              <div className="flex gap-2">
                <Button type="submit">Save nights</Button>
                <Button variant="secondary" onClick={() => setNightsForm(null)}>
                  Cancel
                </Button>
              </div>
            </form>
          </Card>
        )}

        {editingPlan?.kind === 'EXCLUSIVE' && (
          <Card className="border border-gray-200">
            <ExclusiveRateEditor key={editingPlan.id} plan={editingPlan} onSaved={() => void fetchRatePlans()} onClose={() => setEditingId(null)} />
          </Card>
        )}

        {editingPlan && editingPlan.kind !== 'EXCLUSIVE' && (
          <Card className="border border-gray-200">
            <div className="flex flex-col gap-3">
              <h3 className="text-sm font-semibold text-ink">Rates for "{editingPlan.name}"</h3>
              {rateError && (
                <p role="alert" className="text-sm font-medium text-danger-600">
                  {rateError}
                </p>
              )}
              <div className="flex flex-col gap-2">
                {unitTypes.map((ut) => {
                  // Caught live, 2026-11-18: a room type with no rate
                  // under the selected plan 422s RATE_PLAN_RATE_MISSING
                  // at charge time — correct, but the setup screen
                  // should show the gap before a cashier hits it, not
                  // only let the count column imply one exists.
                  const isUnpriced = !editingPlan.rates.some((r) => r.unitTypeId === ut.id);
                  const draft = rateDrafts[ut.id] ?? EMPTY_RATE_DRAFT;
                  return (
                    <div key={ut.id} className="flex flex-wrap items-end gap-2 border-b border-gray-100 pb-2 last:border-b-0">
                      <Field label={unitTypeOptionLabel(ut)}>
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          className={INPUT_CLASSES}
                          value={draft.rate}
                          onChange={(e) => setRateDrafts((d) => ({ ...d, [ut.id]: { ...draft, rate: e.target.value } }))}
                        />
                      </Field>
                      {/* Spec.md §13 decision 37 (2026-11-19): dayTourRate/
                          extraPersonRate moved here from the room-type
                          form — a plan is a complete price list now, the
                          client's own two live examples (Day Tour
                          Cottage's ₱1,200, Family Room's ₱299.99). Both
                          optional: not every room type runs day tours or
                          charges for extra guests. */}
                      <Field label="Day tour (₱, optional)">
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          className={INPUT_CLASSES}
                          value={draft.dayTourRate}
                          onChange={(e) => setRateDrafts((d) => ({ ...d, [ut.id]: { ...draft, dayTourRate: e.target.value } }))}
                        />
                      </Field>
                      <Field label="Extra person (₱, optional)">
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          className={INPUT_CLASSES}
                          value={draft.extraPersonRate}
                          onChange={(e) => setRateDrafts((d) => ({ ...d, [ut.id]: { ...draft, extraPersonRate: e.target.value } }))}
                        />
                      </Field>
                      {isUnpriced && <span className="text-xs font-medium text-amber-700">No rate set</span>}
                      <Button type="button" variant="secondary" onClick={() => void saveRate(editingPlan.id, ut.id)} disabled={savingRateFor === ut.id}>
                        Save
                      </Button>
                      {!isUnpriced && (
                        <Button type="button" variant="secondary" onClick={() => void clearRate(editingPlan.id, ut.id)}>
                          Clear
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>
              <Button type="button" variant="secondary" onClick={() => setEditingId(null)} className="w-fit">
                Done
              </Button>
            </div>
          </Card>
        )}

        <Card className="border border-gray-200">
          <form onSubmit={(e) => void handleAdd(e)} className="flex flex-col gap-4">
            <h3 className="text-sm font-semibold text-ink">Add a rate plan</h3>
            {addError && (
              <p role="alert" className="text-sm font-medium text-danger-600">
                {addError}
              </p>
            )}
            <Field label="Name">
              <input required className={INPUT_CLASSES} value={addForm.name} onChange={(e) => setAddForm((f) => ({ ...f, name: e.target.value }))} />
            </Field>
            <Field label="Charges" hint="This can't be changed later.">
              <select className={INPUT_CLASSES} value={addForm.kind} onChange={(e) => setAddForm((f) => ({ ...f, kind: e.target.value as RatePlanKindKey }))}>
                {RATE_PLAN_KIND_KEYS.map((kind) => (
                  <option key={kind} value={kind}>
                    {RATE_PLAN_KIND_LABELS[kind]}
                  </option>
                ))}
              </select>
            </Field>
            <PlanNightsFields value={addForm} onChange={(nights) => setAddForm((f) => ({ ...f, ...nights }))} />
            <Button type="submit" disabled={adding} className="w-fit">
              {adding ? 'Adding…' : 'Add rate plan'}
            </Button>
          </form>
        </Card>
      </div>
    </Section>
  );
}

// Spec.md §13 decision 34 (2026-11-18): bulk status change — the API's
// own BulkUnitStatusResult shape, duplicated here rather than imported
// since it's an API response type, not a shared domain type.
interface BulkUnitStatusResult {
  unitId: string;
  code: string | null;
  status: 'OK' | 'FAILED';
  message?: string;
}

export function UnitsPage() {
  const { user } = useAuth();
  const [units, setUnits] = useState<UnitRow[] | 'loading' | 'error'>('loading');
  const [unitTypes, setUnitTypes] = useState<UnitTypeRow[]>([]);
  const [selectedUnitId, setSelectedUnitId] = useState<string | null>(null);
  const [realtimeStatus, setRealtimeStatus] = useState<RealtimeConnectionStatus>('connecting');
  // Spec.md §13 decision 34: bulk status change selection + outcome.
  // bulkOutcome is keyed by unitId and persists on the grid (client
  // instruction: "report partial results where the person is looking...
  // visible on the grid, not in a panel they'd scroll to") until the
  // selection changes again or it's explicitly cleared.
  const [bulkSelectedIds, setBulkSelectedIds] = useState<Set<string>>(new Set());
  const [bulkTargetStatus, setBulkTargetStatus] = useState<UnitStatusKey | ''>('');
  const [bulkApplying, setBulkApplying] = useState(false);
  const [bulkOutcome, setBulkOutcome] = useState<Map<string, BulkUnitStatusResult> | null>(null);
  const [bulkSummary, setBulkSummary] = useState<string | null>(null);
  // Tracks whether the realtime channel has ever reached 'connected', so
  // the reconnecting banner only shows for an actual drop, not for the
  // brief 'connecting' state every page load starts in.
  const hasConnectedOnce = useRef(false);

  const fetchUnits = useCallback(() => {
    return api
      .get<{ units: UnitRow[] }>('/units')
      .then((res) => setUnits(res.units))
      .catch(() => setUnits((prev) => (Array.isArray(prev) ? prev : 'error')));
  }, []);

  const fetchUnitTypes = useCallback(() => {
    return api.get<{ unitTypes: UnitTypeRow[] }>('/unit-types').then((res) => setUnitTypes(res.unitTypes));
  }, []);

  useEffect(() => {
    Promise.all([fetchUnits(), fetchUnitTypes()]).catch(() => setUnits('error'));
  }, [fetchUnits, fetchUnitTypes]);

  // Fallback recovery path (spec §3): a 60s poll and a window-focus
  // refetch, independent of whether the realtime channel below is
  // currently connected — the grid can never get permanently stale just
  // because a socket dropped and didn't come back.
  useEffect(() => {
    const interval = setInterval(() => void fetchUnits(), UNITS_POLL_INTERVAL_MS);
    const onFocus = () => void fetchUnits();
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, [fetchUnits]);

  // Live updates: every open Units page reflects a status change from
  // any of the three panels (normal, override, forced correction) as
  // soon as it's broadcast — spec §11's "a status change in one browser
  // appears in another within 2s without refresh."
  useEffect(() => {
    const unsubscribe = subscribeToUnitStatusChanges(
      (payload) => {
        setUnits((prev) => {
          if (!Array.isArray(prev)) return prev;
          return prev.map((u) => {
            if (u.id !== payload.entityId || payload.version <= u.version) {
              return u;
            }
            return {
              ...u,
              status: payload.toStatus as UnitStatusKey,
              version: payload.version,
              latestNote: payload.note,
            };
          });
        });
      },
      (status) => {
        if (status === 'connected') hasConnectedOnce.current = true;
        setRealtimeStatus(status);
      },
    );
    return unsubscribe;
  }, []);

  function handleChanged(updated: UnitRow) {
    setUnits((prev) =>
      Array.isArray(prev) ? prev.map((u) => (u.id === updated.id ? updated : u)) : prev,
    );
  }

  // Spec.md §13 decision 34: toggling, or picking a new "select all" set,
  // always drops the previous apply's on-grid outcome markers — client
  // instruction was that results stay visible until the next action, not
  // forever, and a changed selection is the clearest signal "the next
  // action" has started.
  function toggleBulkSelection(unitId: string) {
    setBulkOutcome(null);
    setBulkSummary(null);
    setBulkSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(unitId)) next.delete(unitId);
      else next.add(unitId);
      return next;
    });
  }

  function selectAllByStatus(status: AnyUnitStatusKey, unitIds: string[]) {
    setBulkOutcome(null);
    setBulkSummary(null);
    setBulkTargetStatus('');
    setBulkSelectedIds(new Set(unitIds));
  }

  function clearBulkSelection() {
    setBulkSelectedIds(new Set());
    setBulkTargetStatus('');
    setBulkOutcome(null);
    setBulkSummary(null);
  }

  async function handleBulkApply() {
    if (!bulkTargetStatus || bulkSelectedIds.size === 0) return;
    setBulkApplying(true);
    try {
      const result = await api.post<{
        results: BulkUnitStatusResult[];
        succeededCount: number;
        failedCount: number;
      }>('/units/bulk-status', {
        unitIds: Array.from(bulkSelectedIds),
        toStatus: bulkTargetStatus,
      });
      const outcome = new Map(result.results.map((r) => [r.unitId, r]));
      setBulkOutcome(outcome);
      setBulkSummary(
        result.failedCount === 0
          ? `All ${result.succeededCount} room${result.succeededCount === 1 ? '' : 's'} changed to ${UNIT_STATUS_LABELS[bulkTargetStatus]}.`
          : `${result.succeededCount} of ${result.results.length} room${result.results.length === 1 ? '' : 's'} changed to ${UNIT_STATUS_LABELS[bulkTargetStatus]}. ${result.failedCount} didn't — see below.`,
      );
      // Only the rooms that actually changed come off the selection — the
      // failed ones stay selected (and marked, per-card) so the person can
      // see exactly what to retry without re-picking them.
      setBulkSelectedIds(new Set(result.results.filter((r) => r.status === 'FAILED').map((r) => r.unitId)));
      setBulkTargetStatus('');
      void fetchUnits();
    } catch (err) {
      setBulkSummary(err instanceof ApiRequestError ? err.message : 'Could not change these rooms.');
    } finally {
      setBulkApplying(false);
    }
  }

  const unitTypeName = (id: string) => unitTypes.find((t) => t.id === id)?.name ?? 'Unknown type';
  const selectedUnit = Array.isArray(units)
    ? units.find((u) => u.id === selectedUnitId)
    : undefined;
  const showReconnecting = realtimeStatus === 'reconnecting' && hasConnectedOnce.current;
  const canManageUnits = Boolean(user?.permissions['unit:manage']);
  // Spec.md §13 decision 34: shown to anyone who could change at least
  // one status manually — same no-single-gate reasoning as the API route
  // (which permission applies depends on the transition requested), so
  // this mirrors the single-room drawer's own "render the controls, let
  // an empty allowed-list speak for itself" approach rather than hiding
  // the whole feature behind one permission.
  const canBulkStatus =
    Boolean(user?.permissions['unit:update_status']) ||
    Boolean(user?.permissions['unit:block']) ||
    Boolean(user?.permissions['unit:manage']);
  const unitList = Array.isArray(units) ? units : [];
  // Client refinement, 2026-11-18: "selecting by status is the actual
  // workflow, not select-all" — one-click "select all Dirty" etc, each
  // showing its own count, computed only from statuses actually present.
  const presentStatusCounts: Array<{ status: AnyUnitStatusKey; count: number; unitIds: string[] }> = [];
  for (const status of UNIT_STATUS_KEYS) {
    const matching = unitList.filter((u) => u.status === status);
    if (matching.length > 0) presentStatusCounts.push({ status, count: matching.length, unitIds: matching.map((u) => u.id) });
  }
  const bulkSelectedUnits = unitList.filter((u) => bulkSelectedIds.has(u.id));
  // Spec.md §13 decision 35 (2026-11-19): client's own words, "selecting
  // all rooms and change status must show all options" — the dropdown no
  // longer narrows to the intersection valid for every selected room
  // (which is empty for most real mixed selections, leaving the cashier
  // stuck). Every status BULK_MANUAL_TARGET_STATUSES offers is shown,
  // each annotated with how many of the *current* selection can actually
  // take it — permission-independent eligibility, computed per room via
  // the same allowedManualTransitions the single-room drawer already
  // uses, so a 0-of-N option is informative, not broken. OCCUPIED is
  // absent from BULK_MANUAL_TARGET_STATUSES by construction (see its own
  // doc comment) — this is still the thing that keeps it unreachable via
  // bulk, now backed up by a hard guard in bulkChangeUnitStatus itself.
  const bulkStatusOptions = BULK_MANUAL_TARGET_STATUSES.map((status) => ({
    status,
    eligibleCount: bulkSelectedUnits.filter((u) =>
      allowedManualTransitions(u.status as UnitStatusKey, user?.permissions ?? {}).includes(status),
    ).length,
  }));
  // Bug found in client testing, 2026-11-26: every bulkStatusOptions entry
  // rendered as a selectable <option> regardless of eligibleCount, so
  // choosing e.g. "Ready (0 of 10)" fired a request where every room
  // failed and nothing visibly changed — read by the client as the app
  // being broken, correctly. `selectedOption` backs both the zero-count
  // warning below the select and the Apply button's own disabled check,
  // so a doomed request can't be submitted at all, not just explained
  // after the fact.
  const selectedOption = bulkStatusOptions.find((o) => o.status === bulkTargetStatus);
  const canManageUnitTypes = Boolean(user?.permissions['unittype:manage']);
  // Spec.md §13 decision 29/30 (2026-11-15): rateplan:manage, not
  // unittype:manage — a materially different, money-sensitive concern,
  // same reasoning as receipt:issue staying separate from folio:*.
  const canManageRatePlans = Boolean(user?.permissions['rateplan:manage']);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-2">
        <h1 className={PAGE_TITLE}>Units</h1>
        {showReconnecting && (
          <span role="status" className="rounded-full bg-warning-50 px-2 py-0.5 text-xs font-medium text-warning-600">
            Reconnecting…
          </span>
        )}
      </div>

      {units === 'loading' && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6">
          {Array.from({ length: 12 }, (_, i) => (
            <SkeletonCard key={i} />
          ))}
        </div>
      )}
      {units === 'error' && <p role="alert">Could not load units.</p>}

      {/* Spec.md §13 decision 34 (2026-11-18): bulk status change toolbar.
          Client refinement: "selecting by status is the actual workflow,
          not select-all" — thirteen Dirty rooms every morning, one click
          each to Cleaning then Ready. Each button is a full replace of
          the selection (not an add), and shows its own count. */}
      {canBulkStatus && Array.isArray(units) && units.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded border border-gray-200 bg-gray-50 p-2">
          <span className="text-xs font-medium text-gray-600">Select:</span>
          <Button
            type="button"
            variant="secondary"
            onClick={() => selectAllByStatus('VACANT_DIRTY', unitList.map((u) => u.id))}
          >
            All rooms ({unitList.length})
          </Button>
          {presentStatusCounts.map(({ status, count, unitIds }) => (
            <Button key={status} type="button" variant="secondary" onClick={() => selectAllByStatus(status, unitIds)}>
              Select all {UNIT_STATUS_LABELS[status]} ({count})
            </Button>
          ))}
        </div>
      )}

      {/* Action bar — appears once anything is selected, sits directly
          above the grid it acts on (not a side panel/modal) so the
          partial-result summary below lands exactly where the person is
          already looking, per the client's explicit "we've been caught
          by misplaced error states twice on the billing page." */}
      {canBulkStatus && bulkSelectedIds.size > 0 && (
        <div className="flex flex-col gap-2 rounded border border-brand-300 bg-brand-50 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">{bulkSelectedIds.size} room{bulkSelectedIds.size === 1 ? '' : 's'} selected</span>
            <select
              className={INPUT_CLASSES}
              value={bulkTargetStatus}
              onChange={(e) => setBulkTargetStatus(e.target.value as UnitStatusKey)}
              aria-label="Change selected rooms to"
            >
              <option value="">Change status to…</option>
              {bulkStatusOptions.map(({ status, eligibleCount }) => (
                <option key={status} value={status} disabled={eligibleCount === 0}>
                  {UNIT_STATUS_LABELS[status]} ({eligibleCount} of {bulkSelectedIds.size})
                </option>
              ))}
            </select>
            <Button
              type="button"
              onClick={() => void handleBulkApply()}
              disabled={!bulkTargetStatus || bulkApplying || selectedOption?.eligibleCount === 0}
            >
              {bulkApplying ? 'Applying…' : 'Apply'}
            </Button>
            <Button type="button" variant="secondary" onClick={clearBulkSelection}>
              Clear
            </Button>
          </div>
          {/* Said before applying, not just after a failed request — same
              bug class as the disabled options above, for a browser or
              assistive tech that still lets a disabled option through. */}
          {selectedOption && selectedOption.eligibleCount === 0 && (
            <p className="text-sm font-medium text-danger-600">
              None of the selected rooms can become {UNIT_STATUS_LABELS[selectedOption.status]} right now —
              choose a different status or a different selection.
            </p>
          )}
          {bulkSummary && <p className="text-sm font-medium">{bulkSummary}</p>}
          {bulkOutcome && bulkOutcome.size > 0 && (
            <ul className="flex flex-col gap-0.5 text-xs text-gray-700">
              {Array.from(bulkOutcome.values())
                .filter((r) => r.status === 'FAILED')
                .map((r) => (
                  <li key={r.unitId} className="text-red-700">
                    {r.code ?? r.unitId}: {r.message ?? 'Could not change this room.'}
                  </li>
                ))}
            </ul>
          )}
        </div>
      )}

      {/* Client decision, 2026-08-25: three-way grouping — Rooms &
          Cottages / Common areas / Facilities — used here and in the
          Add-unit form's own Type field below. Facilities renders even
          while empty (spec's seeded common areas are all COMMON_AREA,
          confirmed against seed.ts — none are FACILITY today) so a
          future facility gets its own section automatically, no code
          change needed. */}
      {/* Visual redesign, round 2 (spec.md §13 decision 40, 2026-11-20):
          the room board is this app's signature element — sixteen
          bookable units read by colour across a desk, scanned rather
          than read — and it's the one place design effort is spent,
          per the client's own brief. Three changes from round 1: (1)
          `UNIT_STATUS_CLASSES` now maps onto the five existing
          semantic tokens by urgency rather than one raw hue per
          status, with Occupied deliberately the quietest tile on the
          board (see that file's own comment for why — the client's own
          diagnosis, purple being the hue closest to brand violet made
          a full house look like the most urgent night of the month).
          (2) the room code is the dominant element, set in the mono
          face reserved for money and room codes specifically — the
          two things in this app read at speed — sized above section-
          title weight, since it's the actual scan target; status drops
          directly under it in its own semantic colour, short and
          bold; guest/booking info demotes to caption weight, shown
          only when occupied. (3) density: columns scale further at
          wider breakpoints than any other grid in this app (up to 8
          across) specifically so sixteen room/cottage tiles fit two
          short rows on a normal front-desk monitor without scrolling —
          the literal promise of "read at a glance," not just a
          restyle. A larger radius than Card's own (`rounded-2xl`, not
          the flatter `rounded-xl` every ordinary content surface uses
          now) is the one place this round spends that boldness rather
          than flattening it away. */}
      {Array.isArray(units) &&
        UNIT_KIND_GROUP_KEYS.map((group) => {
          const groupUnits = units.filter((unit) => unitKindGroup(unit.type) === group);
          return (
            <div key={group} className="flex flex-col gap-2">
              <h2 className={SECTION_TITLE}>
                {UNIT_KIND_GROUP_LABELS[group]} ({groupUnits.length})
              </h2>
              {groupUnits.length === 0 && <EmptyState message="None yet." />}
              {groupUnits.length > 0 && (
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-7 xl:grid-cols-8">
                  {groupUnits.map((unit) => {
                    const outcome = bulkOutcome?.get(unit.id);
                    return (
                    <button
                      key={unit.id}
                      onClick={() => setSelectedUnitId(unit.id)}
                      className={`relative flex flex-col items-start gap-0.5 rounded-2xl border-2 p-3 text-left transition-colors ${UNIT_STATUS_CLASSES[unit.status]} ${unit.isActive ? '' : 'opacity-50'} ${outcome?.status === 'FAILED' ? 'ring-2 ring-danger-600' : ''} ${outcome?.status === 'OK' ? 'ring-2 ring-success-600' : ''}`}
                    >
                      {canBulkStatus && (
                        <input
                          type="checkbox"
                          aria-label={`Select room ${unit.code}`}
                          checked={bulkSelectedIds.has(unit.id)}
                          onClick={(e) => e.stopPropagation()}
                          onChange={() => toggleBulkSelection(unit.id)}
                          className="absolute left-1.5 top-1.5 h-4 w-4"
                        />
                      )}
                      {unit.latestNote && (
                        <span
                          role="img"
                          aria-label={`Note: ${unit.latestNote}`}
                          title={`Note: ${unit.latestNote}`}
                          tabIndex={0}
                          className="absolute right-1.5 top-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-ink text-[10px] font-bold leading-none text-white"
                        >
                          i
                        </span>
                      )}
                      {/* Per-card outcome marker — the client's "report
                          partial results where the person is looking"
                          refinement applied literally: each room that
                          just failed a bulk apply is flagged on its own
                          card, not only in the summary line above. */}
                      {outcome?.status === 'FAILED' && (
                        <span
                          role="img"
                          aria-label={`Could not change: ${outcome.message ?? 'unknown error'}`}
                          title={outcome.message ?? 'Could not change this room.'}
                          className="absolute bottom-1.5 right-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-danger-600 text-[10px] font-bold leading-none text-white"
                        >
                          !
                        </span>
                      )}
                      {/* Spec.md §13 decision 43 (2026-11-26): hierarchy
                          swapped back from decision 40's code-dominant
                          tile — the client wants the name read first,
                          the code as a quiet secondary line, then guest
                          + Booking ID (only when occupied). `ml-5` on
                          the name reserves the checkbox's own absolute-
                          positioned footprint (top-1.5 left-1.5, h-4
                          w-4) — without it the name sits directly
                          underneath, not beside, the checkbox.

                          Correction, caught in review after this shipped
                          (2026-11-26): the status word used to sit on its
                          own third line here, and the Booking ID was cut
                          entirely to make room for it within the
                          client's own four-line budget — but the client
                          had separately, months earlier, required the
                          Booking ID on every card ("on the units when
                          checking in the booking ID must be visible in
                          every room card and the name" — still named in
                          `listUnits`'s own comment, units/service.ts).
                          Dropping a stated requirement to fit inside a
                          budget the client raised was not a trade-off
                          this session was free to make on its own.
                          Fixed by cutting the status word instead — it
                          is the one genuinely redundant line, since the
                          tile's own colour already encodes status
                          (decision 41's entire point: "a cashier reads
                          the room board by colour, not by text") — and
                          putting the Booking ID back in its place. Kept
                          to four lines max, still per the client's own
                          "four lines of text on a tile meant to be read
                          by colour is the risk": name, code, guest,
                          Booking ID when occupied; just name and code
                          otherwise. The full status badge (for the one
                          real gap this leaves — OUT_OF_ORDER and BLOCKED
                          share the same "danger" colour family and used
                          to be told apart by label text too, per this
                          file's own `UNIT_STATUS_CLASSES` comment) is
                          still one click away in the drawer, which has
                          never stopped showing it.

                          The unit type asked for on this line does NOT
                          fit: tried literally (screenshotted at 1600px,
                          8 tiles across — the board's own working
                          density from decision 40, kept here since nothing
                          asked to undo it) and "Standard Room"/"Day Tour
                          Cottage" truncated mid-word ("Standard R…"),
                          worse than not showing it — a cashier scanning
                          by colour would be reading garbled fragments,
                          not type names. Proposed and applied: the type
                          stays off the tile and lives in the drawer,
                          which already shows it in full and unsquished
                          (`{unitTypeName} · Capacity {unit.capacity}`,
                          see UnitDetailDrawer's own header above) —
                          one click away rather than crowded onto a line
                          with no room for it. */}
                      <span className={`w-full truncate text-base font-semibold leading-tight ${canBulkStatus ? 'ml-5' : ''}`}>
                        {unit.name}
                      </span>
                      <span className={`w-full truncate font-mono ${CAPTION}`}>{unit.code}</span>
                      {/* Inactive is the one state colour alone can't
                          convey (an inactive unit keeps its last real
                          status's own tile colour, dimmed via the
                          opacity-50 wrapper below) — the only reason
                          this line still exists at all now that the
                          status word itself is gone. */}
                      {!unit.isActive && (
                        <span className="text-sm font-semibold uppercase tracking-wide">Inactive</span>
                      )}
                      {/* Correction, caught in review (2026-11-26): the
                          Booking ID was cut from this card entirely in
                          decision 43/45's round, to make room for the
                          status word within the client's own four-line
                          budget — but the client's own, months-earlier
                          instruction was explicit: "the booking ID must
                          be visible in every room card and the name."
                          Restored here, in the status word's old slot —
                          the status word was the actually-redundant
                          line, since the tile's own colour already
                          carries that signal (decision 41). The
                          CONFIRMED-vs-CHECKED_IN distinction (decision
                          16's own stated mitigation, "a CONFIRMED,
                          pre-arrival booking must not look identical to
                          a real guest in the room") stays folded into
                          the guest line rather than its own line. */}
                      {unit.currentBooking && (
                        <>
                          <span className="mt-1 w-full truncate border-t border-current/20 pt-1 text-[11px] font-medium leading-tight text-ink">
                            {unit.currentBooking.guestName}
                            {unit.currentBooking.status === 'CONFIRMED' ? ' · Not arrived' : ''}
                          </span>
                          <span className={`w-full truncate ${CAPTION}`}>Booking {unit.currentBooking.referenceNo}</span>
                        </>
                      )}
                    </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}

      {canManageUnits && <AddUnitForm unitTypes={unitTypes} onCreated={() => void fetchUnits()} />}

      {canManageUnitTypes && <SetupRoomsSection unitTypes={unitTypes} onSaved={() => void fetchUnitTypes()} />}

      {canManageRatePlans && (
        <RatePlansSection unitTypes={unitTypes} units={Array.isArray(units) ? units : []} onSaved={() => void fetchUnitTypes()} />
      )}

      {/* New feature, 2026-08-24: check-in as a quick-action below the
          grid, gated on booking:checkin — same pattern as the Verify
          button being hidden from a cross-department POC, so roles
          without it (housekeeping, maintenance) see no clutter. */}
      {Boolean(user?.permissions['booking:checkin']) && Array.isArray(units) && (
        <CheckInPanel units={units} onCheckedIn={() => void fetchUnits()} />
      )}

      {selectedUnit && (
        <UnitDetailDrawer
          unit={selectedUnit}
          unitTypeName={unitTypeName(selectedUnit.unitTypeId)}
          unitTypes={unitTypes}
          onClose={() => setSelectedUnitId(null)}
          onChanged={handleChanged}
          onDeleted={() => {
            setSelectedUnitId(null);
            void fetchUnits();
          }}
        />
      )}
    </div>
  );
}
