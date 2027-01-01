import { bracketLabel, type GuestBracket } from '@lwwbr/shared';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api.js';
import { Button } from './Button.js';
import { ExclusivePrompt, exclusiveQuestion, NO_ANSWER, type ExclusiveAnswer, type ExclusiveQuestion } from './ExclusivePrompt.js';
import { Field, INPUT_CLASSES } from './Field.js';
import { OpenedForm, PanelButton } from './PanelButton.js';
import { ChangeCheckoutDate, checkOutText, formatNight, formatPeso, RoomNights, type RoomNight } from './RoomNights.js';

// Manage rooms for a booking that has the whole resort (spec.md §13 decision
// 80). Its nights, guests and checkout date belong to the booking; a room is
// only somewhere to sleep and changes nothing on the bill (decision 84).

export interface ExclusiveNightRow extends Omit<RoomNight, 'extraGuests' | 'extraPersonRate'> {
  extraGuests: number;
  // Every step charged that night. No price once its line was deleted.
  bands: (Omit<GuestBracket, 'price'> & { price: number | null; isManual: boolean })[];
  // The steps were kept by hand when the guest count changed.
  isBandManual: boolean;
}

export interface ExclusiveView {
  guests: number;
  // Every plan the stay uses. No headcount means nobody entered one yet.
  plans: { name: string; includedGuests: number | null }[];
  checkInDate: string;
  checkOutDate: string;
  nights: ExclusiveNightRow[];
  unpriced: { date: string; reason: string }[];
  chargedNights: number;
  totalNights: number;
  chargedAmount: number;
  isReceipted: boolean;
  warnings: string[];
}

interface Notice {
  message: string;
}

interface Room {
  unitId: string;
  code: string;
  name: string;
}

function includedText(plans: { name: string; includedGuests: number | null }[]): string | null {
  const set = plans.filter((p) => p.includedGuests !== null);
  if (set.length === 0) return null;
  const covers = plans.length === 1 ? `This rate includes ${set[0]!.includedGuests} guests.` : set.map((p) => `"${p.name}" includes ${p.includedGuests} guests.`).join(' ');
  return `${covers} Guests above that are extra.`;
}

function stepNote(n: ExclusiveNightRow): string | undefined {
  return n.bands.flatMap((b) => (b.price === null ? [] : [`${bracketLabel(b)}: ${formatPeso(b.price)}`])).join(' · ') || undefined;
}

export function ExclusiveRooms({
  bookingId,
  view,
  rooms,
  readyUnits,
  ratePlans,
  say,
  refuse,
  incomplete,
  resultAt,
  isAwaitingArrival,
  onChanged,
}: {
  bookingId: string;
  isAwaitingArrival: boolean;
  view: ExclusiveView;
  rooms: Room[];
  readyUnits: { id: string; code: string; name: string }[];
  // Exclusive plans only.
  ratePlans: { id: string; name: string }[];
  // The page keeps one result for all its actions (decision 73).
  say: (at: string, text: string) => void;
  refuse: (at: string, err: unknown, what: string) => void;
  incomplete: (at: string, text: string) => void;
  resultAt: (at: string) => ReactNode;
  onChanged: () => void;
}) {
  const url = `/bookings/${bookingId}/exclusive`;
  const [guests, setGuests] = useState<string | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [movingFrom, setMovingFrom] = useState<string | null>(null);
  const [moveTo, setMoveTo] = useState('');
  const [isChangingDate, setIsChangingDate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<{ question: ExclusiveQuestion; answer: (a: ExclusiveAnswer) => void } | null>(null);
  // A room given to someone else since it was ticked can't be assigned.
  const pickedReady = picked.filter((id) => readyUnits.some((u) => u.id === id));

  // Every action here ends as done, refused, or a question to answer.
  async function run(at: string, send: (answer: ExclusiveAnswer) => Promise<{ done: string; notices?: Notice[]; saidAt?: string }>, failed: string, answer = NO_ANSWER) {
    setBusy(true);
    try {
      const { done, notices = [], saidAt = at } = await send(answer);
      setAsking(null);
      say(saidAt, [done, ...notices.map((n) => n.message)].join(' '));
      onChanged();
    } catch (err) {
      const question = exclusiveQuestion(err, answer);
      if (question) setAsking({ question, answer: (next) => void run(at, send, failed, next) });
      else {
        setAsking(null);
        refuse(at, err, failed);
      }
    } finally {
      setBusy(false);
    }
  }

  function saveGuests() {
    const count = Number(guests ?? view.guests);
    if (!Number.isInteger(count) || count < 1) return incomplete('exclusiveGuests', 'Enter a whole number of 1 or more.');
    if (count === view.guests) return say('exclusiveGuests', `The guest count is already ${count}.`);
    void run(
      'exclusiveGuests',
      async (answer) => {
        const res = await api.patch<{ guests: number; notices: Notice[] }>(`${url}/guests`, { ...answer, guests: answer.guests ?? count });
        setGuests(null);
        return { done: `${res.guests ?? answer.guests ?? count} guests saved.`, notices: res.notices };
      },
      'Could not save the guest count.',
    );
  }

  function assignRooms() {
    const codes = pickedReady.map((id) => readyUnits.find((u) => u.id === id)!.code).join(', ');
    void run(
      'exclusiveAssign',
      async () => {
        await api.post(`${url}/rooms`, { unitIds: pickedReady });
        setPicked([]);
        return { done: `${codes} assigned.${isAwaitingArrival ? ' The guest is checked in.' : ''}` };
      },
      'Could not assign these rooms.',
    );
  }

  function moveGuest(from: Room) {
    const to = readyUnits.find((u) => u.id === moveTo);
    if (!to) return;
    void run(
      `exclusiveRoom:${from.unitId}`,
      async () => {
        await api.post(`/bookings/${bookingId}/move-unit`, { fromUnitId: from.unitId, toUnitId: to.id });
        setMovingFrom(null);
        // The row it was clicked in is gone, so it is said above the list.
        return { done: `Moved from ${from.code} to ${to.code}.`, saidAt: 'exclusiveRooms' };
      },
      'Could not move this guest.',
    );
  }

  const charge = () =>
    run('exclusiveCharges', async () => {
      const res = await api.post<{ notices?: Notice[] }>(`${url}/charges`, {});
      return { done: 'The stay is charged.', notices: res.notices };
    }, 'Could not charge this stay.');

  function revert() {
    if (!window.confirm("Remove this stay's charges that are not on a receipt yet? The booking and its rooms stay. Prices typed by hand stay typed.")) return;
    void run('exclusiveCharges', async () => {
      await api.delete(`${url}/charges`);
      return { done: 'The exclusive charges are removed.' };
    }, 'Could not remove the charges.');
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-3 rounded-lg border border-gray-200 p-3">
        <div className="text-sm">
          <p className="font-medium text-ink">Whole resort</p>
          <p className="text-xs text-ink-secondary">
            {formatNight(view.checkInDate)} to {checkOutText(view.checkOutDate)}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {view.chargedNights > 0 && (
            <span className="rounded-full bg-success-50 px-2 py-1 text-xs font-medium text-success-600">Charged — {formatPeso(view.chargedAmount)}</span>
          )}
          {view.chargedNights < view.totalNights && (
            <>
              <span className="rounded-full bg-warning-50 px-2 py-1 text-xs font-medium text-warning-600">
                {view.chargedNights} of {view.totalNights} nights charged
              </span>
              <Button variant="secondary" disabled={busy} onClick={() => void charge()}>
                {view.chargedNights === 0 ? 'Charge the stay' : 'Charge remaining nights'}
              </Button>
            </>
          )}
          {view.isReceipted ? (
            <span className="text-xs text-ink-secondary">On a receipt. Void that receipt to change it.</span>
          ) : (
            view.chargedNights > 0 && (
              <Button variant="secondary" disabled={busy} onClick={revert}>
                Remove charge
              </Button>
            )
          )}
          <PanelButton isOpen={isChangingDate} onClick={() => setIsChangingDate(!isChangingDate)}>
            Change checkout date
          </PanelButton>
        </div>
        {resultAt('exclusiveCharges')}
        {isChangingDate && (
          <OpenedForm>
            <ChangeCheckoutDate url={url} currentCheckOut={view.checkOutDate} onClose={() => setIsChangingDate(false)} onChanged={onChanged} />
          </OpenedForm>
        )}
        <RoomNights
          url={url}
          view={{ unpriced: view.unpriced, nights: view.nights.map((n) => ({ ...n, extraGuests: 0, extraPersonRate: null, isAdjusted: n.isBandManual || n.bands.some((b) => b.isManual), note: stepNote(n) })) }}
          ratePlans={ratePlans}
          onChanged={(message) => {
            say('exclusiveCharges', message);
            onChanged();
          }}
        />
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Guests in total, children included">
            <input type="number" min={1} step={1} className={`${INPUT_CLASSES} w-32`} value={guests ?? String(view.guests)} onChange={(e) => setGuests(e.target.value)} />
          </Field>
          <Button variant="secondary" disabled={busy} onClick={saveGuests}>
            Save guests
          </Button>
        </div>
        {includedText(view.plans) && <p className="text-xs text-ink-secondary">{includedText(view.plans)}</p>}
        {view.plans.filter((p) => p.includedGuests === null).map((p) => (
          <p key={p.name} role="alert" className="text-xs font-medium text-warning-600">
            "{p.name}" doesn't say how many guests its price includes, so nothing new can be charged on it. It has to be entered in Units → Rate Plans first.
          </p>
        ))}
        {resultAt('exclusiveGuests')}
        {asking && (
          <ExclusivePrompt
            key={JSON.stringify(asking.question)}
            question={asking.question}
            busy={busy}
            confirmLabel="Confirm guests"
            onAnswer={asking.answer}
            onCancel={() => setAsking(null)}
          />
        )}
      </div>

      <div className="flex flex-col gap-2">
        <h3 className="text-sm font-medium text-ink">Rooms</h3>
        {resultAt('exclusiveRooms')}
        {rooms.length === 0 && <p className="text-xs text-ink-secondary">None assigned yet.</p>}
        <ul className="flex flex-col gap-2">
          {rooms.map((room) => (
            <li key={room.unitId} className="flex flex-col gap-2 rounded-lg border border-gray-200 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium text-ink">
                  {room.code} — {room.name}
                  <span className="block text-xs font-normal text-ink-secondary">Included in the exclusive rate</span>
                </span>
                <PanelButton
                  isOpen={movingFrom === room.unitId}
                  onClick={() => {
                    setMovingFrom(movingFrom === room.unitId ? null : room.unitId);
                    setMoveTo('');
                  }}
                >
                  Move
                </PanelButton>
              </div>
              {resultAt(`exclusiveRoom:${room.unitId}`)}
              {movingFrom === room.unitId && (
                <OpenedForm>
                <div className="flex flex-wrap items-end gap-2">
                  <Field label="Move to (Ready only)" hint={readyUnits.length === 0 ? 'No rooms are currently Ready.' : undefined}>
                    <select
                      className={INPUT_CLASSES}
                      value={moveTo}
                      onChange={(e) => {
                        setMoveTo(e.target.value);
                      }}
                    >
                      <option value="">Select…</option>
                      {readyUnits.map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.code} — {u.name}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Button disabled={busy || !moveTo} onClick={() => moveGuest(room)}>
                    Move guest
                  </Button>
                </div>
                </OpenedForm>
              )}
            </li>
          ))}
        </ul>
      </div>

      <fieldset className="flex flex-col gap-2 text-sm">
        <legend className="mb-1 font-medium text-ink">Assign rooms (Ready only){pickedReady.length > 0 ? ` — ${pickedReady.length} selected` : ''}</legend>
        {readyUnits.length === 0 ? (
          <p className="text-xs text-ink-secondary">
            No rooms are currently Ready. A room must be marked Ready before it can be assigned — see{' '}
            <Link to="/units" className="font-medium text-brand-600 hover:underline">
              Units
            </Link>
            .
          </p>
        ) : (
          <>
            <button
              type="button"
              className="w-fit text-xs font-medium text-brand-700 underline"
              onClick={() => setPicked(pickedReady.length === readyUnits.length ? [] : readyUnits.map((u) => u.id))}
            >
              {pickedReady.length === readyUnits.length ? 'Clear selection' : `Select all ${readyUnits.length} Ready rooms`}
            </button>
            <ul className="grid max-h-72 grid-cols-1 gap-x-4 gap-y-1 overflow-y-auto rounded-lg border border-gray-300 p-3 sm:grid-cols-2">
              {readyUnits.map((u) => (
                <li key={u.id}>
                  <label className="flex min-h-9 items-center gap-2">
                    <input
                      type="checkbox"
                      checked={picked.includes(u.id)}
                      onChange={() => {
                        setPicked(picked.includes(u.id) ? picked.filter((id) => id !== u.id) : [...picked, u.id]);
                      }}
                    />
                    {u.code} — {u.name}
                  </label>
                </li>
              ))}
            </ul>
            {isAwaitingArrival && <p className="text-xs text-ink-secondary">Assigning rooms also checks the guest in.</p>}
            <Button variant="secondary" disabled={busy || pickedReady.length === 0} onClick={assignRooms}>
              Assign rooms
            </Button>
          </>
        )}
        {resultAt('exclusiveAssign')}
      </fieldset>
    </div>
  );
}
