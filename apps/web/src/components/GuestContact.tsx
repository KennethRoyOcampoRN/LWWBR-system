import { GUEST_CONTACT_LABELS, GUEST_CONTACT_MAX_LENGTH, type GuestContact, type GuestContactField } from '@lwwbr/shared';
import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';

const SAVE_DELAY_MS = 800;
type Typed = Record<GuestContactField, string>;
export type ContactSaveState = 'idle' | 'saving' | 'saved' | 'failed';

// One booking's details. Each save works on the session it started with, so
// a slow reply can never put one guest's details on another's booking.
interface Session {
  bookingId: string | undefined;
  latest: Typed | null;
  saved: Typed | null;
  inFlight: boolean;
  // A save was asked for while one was in flight.
  again: boolean;
  timer?: ReturnType<typeof setTimeout>;
}
const newSession = (bookingId: string | undefined): Session => ({ bookingId, latest: null, saved: null, inFlight: false, again: false });

async function saveSession(session: Session, report: (state: ContactSaveState) => void): Promise<void> {
  clearTimeout(session.timer);
  const { bookingId, latest, saved } = session;
  // One request at a time, so an older value can't land last.
  if (session.inFlight) session.again = true;
  if (!bookingId || !latest || !saved || session.inFlight) return;
  const changed = (Object.keys(latest) as GuestContactField[]).filter((field) => latest[field].trim() !== saved[field].trim());
  if (changed.length === 0) return;
  session.inFlight = true;
  session.again = false;
  report('saving');
  try {
    // keepalive: still sent if the tab is being closed.
    await api.patch(`/bookings/${bookingId}/guest-contact`, Object.fromEntries(changed.map((field) => [field, latest[field]])), { keepalive: true });
  } catch {
    session.inFlight = false;
    report('failed');
    return;
  }
  session.inFlight = false;
  session.saved = latest;
  report('saved');
  if (session.again) await saveSession(session, report);
}

// The guest's details as typed on the billing card, saved to the booking a
// moment after typing stops (spec.md §13 decision 70). `prefill` fills them
// once; after that they are the cashier's, so a reply that arrives while
// they are clearing a field can't put it back.
export function useGuestContact(bookingId: string | undefined) {
  const [typed, setTyped] = useState<Typed | null>(null);
  const [saveState, setSaveState] = useState<ContactSaveState>('idle');
  const current = useRef(newSession(bookingId));

  function save() {
    const session = current.current;
    return saveSession(session, (state) => {
      if (session === current.current) setSaveState(state);
    });
  }

  useEffect(() => {
    current.current = newSession(bookingId);
    const flush = () => void saveSession(current.current, () => {});
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
      current.current = newSession(undefined);
      setTyped(null);
      setSaveState('idle');
    };
  }, [bookingId]);

  return {
    typed,
    saveState,
    save,
    prefill(contact: GuestContact) {
      const session = current.current;
      if (session.latest) return;
      session.latest = { address: contact.address ?? '', contactNo: contact.contactNo ?? '', email: contact.email ?? '' };
      session.saved = session.latest;
      setTyped(session.latest);
    },
    change(field: GuestContactField, value: string) {
      const session = current.current;
      if (!session.latest) return;
      session.latest = { ...session.latest, [field]: value };
      setTyped(session.latest);
      clearTimeout(session.timer);
      session.timer = setTimeout(() => void save(), SAVE_DELAY_MS);
    },
  };
}

// Two lines, in the shape the printed receipt has (decision 69). Ruled
// lines, not boxes, so they stay quiet while empty.
export function GuestContactLines({ contact }: { contact: ReturnType<typeof useGuestContact> }) {
  const line = (field: GuestContactField, className = '', labelClassName = 'w-20') => (
    <label className={`flex items-baseline gap-2 ${className}`}>
      <span className={`shrink-0 text-ink-secondary ${labelClassName}`}>{GUEST_CONTACT_LABELS[field]}:</span>
      <input
        className="min-w-0 flex-1 border-0 border-b border-gray-300 bg-transparent px-1 py-0.5 text-ink hover:border-gray-500 focus:border-brand-600 focus:outline-none focus:ring-1 focus:ring-brand-600"
        maxLength={GUEST_CONTACT_MAX_LENGTH[field]}
        value={contact.typed?.[field] ?? ''}
        onChange={(e) => contact.change(field, e.target.value)}
        onBlur={() => void contact.save()}
      />
    </label>
  );
  return (
    <div className="-mt-2 flex flex-col gap-1 text-sm">
      {line('address')}
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {line('contactNo', 'w-52')}
        {line('email', 'min-w-48 flex-1', '')}
      </div>
      {contact.saveState === 'failed' && (
        <p role="alert" className="text-sm font-medium text-danger-600">
          The guest's details couldn't be saved.{' '}
          <button type="button" className="underline" onClick={() => void contact.save()}>
            Try again
          </button>
        </p>
      )}
    </div>
  );
}
