import {
  CHARGE_TYPE_KEYS,
  CHARGE_TYPE_LABELS,
  GUEST_CONTACT_LABELS,
  GUEST_CONTACT_MAX_LENGTH,
  isBookableUnitKind,
  type BookingStatusKey,
  type ChargeTypeKey,
  type GuestContactField,
  type RatePlanKindKey,
} from '@lwwbr/shared';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Form } from '../components/Form.js';
import { Button } from '../components/Button.js';
import { Card, Section } from '../components/Card.js';
import { EmptyState } from '../components/EmptyState.js';
import { ExclusivePrompt, exclusiveQuestion, NO_ANSWER, type ExclusiveAnswer, type ExclusiveQuestion } from '../components/ExclusivePrompt.js';
import { Field, INPUT_CLASSES } from '../components/Field.js';
import { PageHeader } from '../components/PageHeader.js';
import { StatusBadge } from '../components/StatusBadge.js';
import { useAuth } from '../context/AuthContext.js';
import { BOOKING_STATUS_BADGE_VARIANT, BOOKING_STATUS_LABELS } from '../lib/bookingStyle.js';
import { api, ApiRequestError } from '../lib/api.js';
import { useCheckInDate } from '../lib/today.js';
import { DateMovedNote } from '../components/DateMovedNote.js';

// Spec.md §13 decision 53 (2026-12-21): shared shape between this
// form's own rate-plan picker and BillingPage.tsx's — a plan is never
// hidden from the picker for lacking coverage, only annotated.
interface RatePlanOption {
  id: string;
  name: string;
  kind?: RatePlanKindKey;
  uncoveredUnits: { unitCode: string; unitTypeName: string }[];
}

interface BookingRow {
  id: string;
  referenceNo: string;
  guestName: string;
  status: BookingStatusKey;
  arrivalDate: string;
  departureDate: string | null;
  endAt: string | null;
  units: { code: string; name: string }[];
}

interface ReadyUnit {
  id: string;
  code: string;
  name: string;
  type: string;
  status: string;
}

const emptyPreArrivalForm = () => ({
  guestName: '',
  externalBookingId: '',
  checkOutDate: '',
  notes: '',
  // Optional here: the billing card asks again, and fills in from these
  // (decision 71).
  contactNo: '',
  email: '',
  address: '',
});

// Same limit createPreArrivalBookingSchema enforces.
const MAX_ROOMS = 10;

// Cashier-tab plan, Stage C (2026-11-05): the standalone picker — "find
// this guest's bill," client's own framing, not "is this guest
// pre-arrival or in-house" (searchBookings's own scope correction, same
// decision). One list for the default/in-house view; `status` on each
// row is what keeps a pre-arrival booking visually distinguishable from
// a checked-in one, same approach as the unit card. `recent` stays its
// own explicit scope (recently departed), not folded into this list.
export function CashierPage() {
  const { user } = useAuth();
  const [scope, setScope] = useState<'in_house' | 'recent'>('in_house');
  const [q, setQ] = useState('');
  const [bookings, setBookings] = useState<BookingRow[] | 'loading' | 'error'>('loading');
  const [showNewForm, setShowNewForm] = useState(false);
  // Set by the bill of a booking that was just deleted.
  const { state } = useLocation() as { state: { deleted?: { bookingNumber: string; guestName: string } } | null };
  const deleted = state?.deleted;
  const [numberAgain, setNumberAgain] = useState<string | undefined>();

  function fetchBookings() {
    setBookings('loading');
    const params = new URLSearchParams();
    if (q.trim()) params.set('q', q.trim());
    else params.set('scope', scope);
    api
      .get<{ bookings: BookingRow[] }>(`/bookings/search?${params.toString()}`)
      .then((res) => setBookings(res.bookings))
      .catch(() => setBookings('error'));
  }

  useEffect(() => {
    void fetchBookings();
    // Only on mount and on scope change — a text search is explicit
    // (Search button / Enter), not an auto-refetch on every keystroke.
  }, [scope]);

  function handleSearchSubmit(e: FormEvent) {
    e.preventDefault();
    fetchBookings();
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Cashier"
        description="Find a booking to bill, or open a new pre-arrival bill before the guest checks in."
        actions={
          <>
            {user?.permissions['resort:configure'] && (
              <Link to="/resort-settings" className="text-sm font-medium text-brand-700 underline">
                Edit receipt header
              </Link>
            )}
            <Button type="button" onClick={() => {
                setNumberAgain(undefined);
                setShowNewForm((v) => !v);
              }}>
              {showNewForm ? 'Cancel' : 'New pre-arrival booking'}
            </Button>
          </>
        }
      />

      {deleted && (
        <div role="status" className="flex flex-wrap items-center gap-3 rounded-lg border border-gray-300 bg-gray-50 p-3 text-sm font-medium text-ink">
          Booking {deleted.bookingNumber}, {deleted.guestName}, is deleted and its rooms are free. It is recorded for the manager.
          {!showNewForm && (
            <Button
              variant="secondary"
              onClick={() => {
                setNumberAgain(deleted.bookingNumber);
                setShowNewForm(true);
              }}
            >
              Enter {deleted.bookingNumber} again
            </Button>
          )}
        </div>
      )}
      {showNewForm && <NewPreArrivalBookingForm bookingNumber={numberAgain} onCreated={() => setShowNewForm(false)} />}

      <Section title="Find a booking">
        <Form
          onSubmit={handleSearchSubmit}
          className="flex flex-wrap items-end gap-3"
          error={null}
          actions={
            q && (
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  setQ('');
                  fetchBookings();
                }}
              >
                Clear
              </Button>
            )
          }
        >
          <Field label="Guest name, booking ID, or billing number">
            <input className={INPUT_CLASSES} value={q} onChange={(e) => setQ(e.target.value)} />
          </Field>
          <Button type="submit" variant="secondary">
            Search
          </Button>
        </Form>

        {!q && (
          <div className="flex gap-2">
            <Button type="button" variant={scope === 'in_house' ? 'primary' : 'secondary'} onClick={() => setScope('in_house')}>
              In-house
            </Button>
            <Button type="button" variant={scope === 'recent' ? 'primary' : 'secondary'} onClick={() => setScope('recent')}>
              Recently departed
            </Button>
          </div>
        )}

        {bookings === 'loading' && <p className="text-sm text-ink-secondary">Loading…</p>}
        {bookings === 'error' && <p role="alert">Could not load bookings.</p>}
        {Array.isArray(bookings) && bookings.length === 0 && <EmptyState message="No bookings found." />}
        {Array.isArray(bookings) && bookings.length > 0 && (
          <ul className="flex flex-col gap-2">
            {bookings.map((b) => (
              <li key={b.id}>
                <Link to={`/billing/${b.id}`} className="block rounded-lg border border-gray-200 p-3 hover:border-brand-300 hover:bg-brand-50">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-col">
                      <span className="text-sm font-semibold text-ink">{b.guestName}</span>
                      <span className="text-xs text-ink-secondary">
                        Booking ID {b.referenceNo} · {b.units.map((u) => u.code).join(', ') || 'No room yet'}
                      </span>
                    </div>
                    <StatusBadge variant={BOOKING_STATUS_BADGE_VARIANT[b.status]}>{BOOKING_STATUS_LABELS[b.status]}</StatusBadge>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}

// Re-plan, spec.md §13 decision 16: billing before check-in — pick a
// READY unit, set check-in/check-out dates, and the booking exists (and
// can be billed) before the guest arrives. Takes every room of a group
// at once (decision 54); one that joins later is added from the billing
// page.
function NewPreArrivalBookingForm({ bookingNumber, onCreated }: { bookingNumber?: string | undefined; onCreated: () => void }) {
  const navigate = useNavigate();
  // Filled in when a deleted booking's number is entered again (decision 96).
  const [form, setForm] = useState(() => ({ ...emptyPreArrivalForm(), externalBookingId: bookingNumber ?? '' }));
  const [readyUnits, setReadyUnits] = useState<ReadyUnit[]>([]);
  // Selected rooms, in the order picked: unit id → guest count as typed.
  const [rooms, setRooms] = useState<{ unitId: string; pax: string }[]>([]);
  // Entered the day the guest arrives (decision 83).
  const { today, checkInDate, movedFrom, setCheckInDate, resetCheckInDate } = useCheckInDate(rooms.length > 0 || Object.values(form).some((value) => value !== ''));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Spec.md §13 decision 53 (2026-12-21), item 1: the plan is chosen
  // right here, where the cashier is already entering dates and a room
  // — not left to BillingPage to ask for afterward. Defaulted to the
  // same suggestion listRatePlanOptionsForBooking itself computes
  // (listRatePlanOptionsForNewBooking, the pre-booking twin), shown and
  // preselected but always changeable. A suggestion that misses one of
  // the rooms is only hinted at, since the server would refuse it.
  const [ratePlanOptions, setRatePlanOptions] = useState<RatePlanOption[]>([]);
  const [pickedRatePlanId, setPickedRatePlanId] = useState<string | null>(null);
  const [suggestedRatePlanId, setSuggestedRatePlanId] = useState<string | null>(null);
  const suggestedPlan = ratePlanOptions.find((p) => p.id === suggestedRatePlanId);
  const ratePlanId = pickedRatePlanId ?? (suggestedPlan?.uncoveredUnits.length === 0 ? suggestedPlan.id : '');
  // Spec.md §13 decision 53, item "charge type stays explicit": a
  // default, not an inference — OVERNIGHT, or DAY_TOUR once check-in
  // equals check-out, until the cashier changes it themselves (tracked
  // by the ref below so the default never overwrites their own choice).
  const [chargeType, setChargeType] = useState<ChargeTypeKey>('OVERNIGHT');
  const chargeTypeTouched = useRef(false);
  // An exclusive plan takes the whole resort: one guest count, and rooms can
  // wait until arrival (decision 80).
  const isExclusive = ratePlanOptions.find((p) => p.id === ratePlanId)?.kind === 'EXCLUSIVE';
  const [exclusiveGuests, setExclusiveGuests] = useState('');
  const [question, setQuestion] = useState<ExclusiveQuestion | null>(null);
  const maxRooms = isExclusive ? readyUnits.length : MAX_ROOMS;

  useEffect(() => {
    api
      .get<{ units: ReadyUnit[] }>('/units')
      .then((res) => setReadyUnits(res.units.filter((u) => u.status === 'READY' && isBookableUnitKind(u.type))))
      .catch(() => setReadyUnits([]));
  }, []);

  useEffect(() => {
    if (!chargeTypeTouched.current && checkInDate && form.checkOutDate) {
      setChargeType(checkInDate === form.checkOutDate ? 'DAY_TOUR' : 'OVERNIGHT');
    }
  }, [checkInDate, form.checkOutDate]);

  const roomIds = rooms.map((r) => r.unitId).join(',');
  useEffect(() => {
    if (!checkInDate) {
      setRatePlanOptions([]);
      setPickedRatePlanId(null);
      setSuggestedRatePlanId(null);
      return;
    }
    // Ticking several rooms fires several requests; only the last one's
    // answer describes the rooms now selected.
    let stale = false;
    const params = new URLSearchParams({ checkInDate, chargeType, includeExclusive: 'true' });
    for (const unitId of roomIds.split(',').filter(Boolean)) params.append('unitIds', unitId);
    api
      .get<{ ratePlans: RatePlanOption[]; suggestedRatePlanId: string | null }>(`/rate-plans/for-new-booking?${params}`)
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
  }, [roomIds, checkInDate, chargeType]);

  function toggleRoom(unitId: string) {
    setRooms((prev) => (prev.some((r) => r.unitId === unitId) ? prev.filter((r) => r.unitId !== unitId) : [...prev, { unitId, pax: '' }]));
  }

  // A question was about the booking as it was typed then.
  useEffect(() => setQuestion(null), [checkInDate, form.checkOutDate, form.externalBookingId, roomIds, ratePlanId, chargeType, exclusiveGuests]);

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void submit(NO_ANSWER);
  }

  async function submit(answer: ExclusiveAnswer) {
    setError(null);
    if (!isExclusive && rooms.length === 0) {
      setError('Select at least one room. Only an exclusive rate plan can be booked without one.');
      return;
    }
    if (isExclusive && !(Number.isInteger(Number(exclusiveGuests)) && Number(exclusiveGuests) > 0)) {
      setError('Enter how many guests are coming in total, children included.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.post<{ booking: { id: string }; roomChargeNotices: { unitCode: string; message: string }[] }>('/bookings/pre-arrival', {
        guestName: form.guestName.trim(),
        externalBookingId: form.externalBookingId.trim(),
        checkInDate,
        checkOutDate: form.checkOutDate,
        units: rooms.map((r) => ({ unitId: r.unitId, pax: !isExclusive && r.pax ? Number(r.pax) : undefined })),
        ...(isExclusive ? { exclusiveGuests: Number(exclusiveGuests), bracket: answer.bracket } : {}),
        notes: form.notes.trim() || undefined,
        guestContact: { contactNo: form.contactNo, email: form.email, address: form.address },
        ratePlanId: ratePlanId || undefined,
        chargeType,
      });
      setForm(emptyPreArrivalForm());
      resetCheckInDate();
      setRooms([]);
      setPickedRatePlanId(null);
      chargeTypeTouched.current = false;
      setChargeType('OVERNIGHT');
      onCreated();
      navigate(`/billing/${res.booking.id}`, { state: { roomChargeNotices: res.roomChargeNotices } });
    } catch (err) {
      const asked = exclusiveQuestion(err, answer);
      setQuestion(asked);
      if (!asked) setError(err instanceof ApiRequestError ? err.message : 'Could not create the booking.');
    } finally {
      setSubmitting(false);
    }
  }

  const contactField = (field: GuestContactField) => (
    <Field label={`${GUEST_CONTACT_LABELS[field]} (optional)`}>
      <input
        className={INPUT_CLASSES}
        maxLength={GUEST_CONTACT_MAX_LENGTH[field]}
        value={form[field]}
        onChange={(e) => setForm((f) => ({ ...f, [field]: e.target.value }))}
      />
    </Field>
  );

  return (
    <Card>
      <Form
        onSubmit={handleSubmit}
        className="flex flex-col gap-4"
        error={error}
        actions={
          question ? (
            <ExclusivePrompt
              key={JSON.stringify(question)}
              question={question}
              busy={submitting}
              confirmLabel="Create booking"
              asksGuests={false}
              onAnswer={(answer) => void submit(answer)}
              onCancel={() => setQuestion(null)}
            />
          ) : (
            <Button type="submit" disabled={submitting}>
              {submitting ? 'Creating…' : 'Create booking'}
            </Button>
          )
        }
      >
        <h2 className="text-base font-semibold text-ink">New pre-arrival booking</h2>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Guest name">
            <input
              required
              className={INPUT_CLASSES}
              value={form.guestName}
              onChange={(e) => setForm((f) => ({ ...f, guestName: e.target.value }))}
            />
          </Field>
          <Field label="Booking ID (from the external booking website)">
            <input
              required
              className={INPUT_CLASSES}
              value={form.externalBookingId}
              onChange={(e) => setForm((f) => ({ ...f, externalBookingId: e.target.value }))}
            />
          </Field>
          {contactField('contactNo')}
          {contactField('email')}
          <div className="sm:col-span-2">{contactField('address')}</div>
          <div className="flex flex-col gap-1">
            <Field label="Check-in date">
              <input
                required
                type="date"
                max={today}
                className={INPUT_CLASSES}
                value={checkInDate}
                onChange={(e) => setCheckInDate(e.target.value)}
              />
            </Field>
            <DateMovedNote from={movedFrom} to={checkInDate} />
          </div>
          <Field label="Check-out date">
            <input
              required
              type="date"
              className={INPUT_CLASSES}
              value={form.checkOutDate}
              onChange={(e) => setForm((f) => ({ ...f, checkOutDate: e.target.value }))}
            />
          </Field>
          <fieldset className="flex flex-col gap-1 text-sm sm:col-span-2">
            <legend className="mb-1 font-medium text-ink">
              Rooms (Ready only){rooms.length > 0 ? ` — ${rooms.length} selected` : ''}
            </legend>
            {isExclusive && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-secondary">
                <span>Rooms can be assigned later.</span>
                {readyUnits.length > 0 && (
                  <button
                    type="button"
                    className="font-medium text-brand-700 underline"
                    onClick={() => setRooms(rooms.length === readyUnits.length ? [] : readyUnits.map((u) => ({ unitId: u.id, pax: '' })))}
                  >
                    {rooms.length === readyUnits.length ? 'Clear selection' : `Select all ${readyUnits.length} Ready rooms`}
                  </button>
                )}
              </div>
            )}
            {readyUnits.length === 0 ? (
              <p className="text-xs text-ink-secondary">
                No rooms are currently Ready. A room must be marked Ready before a guest can be
                booked into it — see <Link to="/units" className="font-medium text-brand-600 hover:underline">Units</Link>.
              </p>
            ) : (
              <ul className="grid max-h-72 grid-cols-1 gap-x-4 gap-y-1 overflow-y-auto rounded-lg border border-gray-300 p-3 sm:grid-cols-2">
                {readyUnits.map((u) => {
                  const room = rooms.find((r) => r.unitId === u.id);
                  return (
                    <li key={u.id} className="flex min-h-9 items-center justify-between gap-2">
                      <label className="flex min-w-0 items-center gap-2">
                        <input
                          type="checkbox"
                          checked={Boolean(room)}
                          disabled={!room && rooms.length >= maxRooms}
                          onChange={() => toggleRoom(u.id)}
                        />
                        {u.code} — {u.name}
                      </label>
                      {room && !isExclusive && (
                        <input
                          type="number"
                          min={1}
                          step={1}
                          placeholder="Guests"
                          aria-label={`Guests in ${u.code}`}
                          className={`${INPUT_CLASSES} w-24 shrink-0`}
                          value={room.pax}
                          onChange={(e) =>
                            setRooms((prev) => prev.map((r) => (r.unitId === u.id ? { ...r, pax: e.target.value } : r)))
                          }
                        />
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {!isExclusive && rooms.length >= MAX_ROOMS && (
              <p className="text-xs text-ink-secondary">Up to {MAX_ROOMS} rooms at once. Add more from the billing page.</p>
            )}
          </fieldset>
          <Field
            label="Rate plan"
            hint={
              suggestedPlan && !isExclusive
                ? ratePlanId === suggestedPlan.id
                  ? chargeType === 'DAY_TOUR'
                    ? 'Suggested for this date — change it if needed.'
                    : 'For nights not covered by a plan with its own dates or weekdays.'
                  : `Suggested: ${suggestedPlan.name}`
                : undefined
            }
          >
            <select className={INPUT_CLASSES} value={ratePlanId} onChange={(e) => setPickedRatePlanId(e.target.value)}>
              <option value="">Select…</option>
              {ratePlanOptions.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.kind === 'EXCLUSIVE' ? ' — exclusive, whole resort' : ''}
                  {p.uncoveredUnits.length > 0 ? ` — no rate for ${p.uncoveredUnits.map((u) => u.unitCode).join(', ')}` : ''}
                </option>
              ))}
            </select>
          </Field>
          {isExclusive && (
            <Field label="Guests in total, children included">
              <input type="number" min={1} step={1} className={INPUT_CLASSES} value={exclusiveGuests} onChange={(e) => setExclusiveGuests(e.target.value)} />
            </Field>
          )}
          <Field label="Overnight / Day tour">
            <select
              className={INPUT_CLASSES}
              value={chargeType}
              onChange={(e) => {
                chargeTypeTouched.current = true;
                setChargeType(e.target.value as ChargeTypeKey);
              }}
            >
              {CHARGE_TYPE_KEYS.map((key) => (
                <option key={key} value={key}>
                  {CHARGE_TYPE_LABELS[key]}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Notes (optional)">
            <input className={INPUT_CLASSES} value={form.notes} onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))} />
          </Field>
        </div>
        {/* By the button: at the top of a form this long it was off screen. */}
      </Form>
    </Card>
  );
}
