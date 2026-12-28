import { useEffect, useRef, useState } from 'react';

// "YYYY-MM-DD" for today in Asia/Manila, as a default for the date
// picker — 'en-CA' formats a plain date as ISO order, no locale parsing
// needed to build the string back up.
export function todayInManila(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
}

// "2026-12-28" as "Dec 28".
export function formatDay(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
}

export function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

// Today, kept true on a page nobody closes (decision 103). A date worked out
// once, when the page opens, is yesterday's by morning. Checked when the page
// is looked at again, and every minute for a tablet that never sleeps.
export function useToday(onNewDay?: (was: string) => void): string {
  const [today, setToday] = useState(todayInManila);
  const shown = useRef(today);
  const latest = useRef(onNewDay);
  latest.current = onNewDay;

  useEffect(() => {
    const check = () => {
      const was = shown.current;
      const now = todayInManila();
      if (now === was) return;
      shown.current = now;
      setToday(now);
      latest.current?.(was);
    };
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    const timer = setInterval(check, 60_000);
    return () => {
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
      clearInterval(timer);
    };
  }, []);

  return today;
}

// A From and To that follow today until someone picks an end date. Picking
// one fixes both, or From could later move past it.
export function useDateRange(defaultFrom: (today: string) => string, onMoved?: () => void) {
  const [picked, setPicked] = useState<{ from?: string; to?: string }>({});
  const today = useToday(() => {
    if (picked.to === undefined) onMoved?.();
  });
  const from = picked.from ?? defaultFrom(today);
  const to = picked.to ?? today;
  return {
    today,
    from,
    to,
    setFrom: (next: string) => setPicked((p) => ({ ...p, from: next })),
    setTo: (next: string) => setPicked({ from, to: next }),
  };
}

// A check-in date that follows today until someone picks another. The date
// sets the price, so if it moves under a form someone has started, movedFrom
// says what it was.
export function useCheckInDate(isStarted: boolean) {
  const [picked, setPicked] = useState<string | null>(null);
  const [movedFrom, setMovedFrom] = useState<string | null>(null);
  const today = useToday((was) => {
    if (picked === null && isStarted) setMovedFrom((earlier) => earlier ?? was);
  });
  const choose = (next: string | null) => {
    setPicked(next);
    setMovedFrom(null);
  };
  return { today, checkInDate: picked ?? today, movedFrom, setCheckInDate: choose, resetCheckInDate: () => choose(null) };
}
