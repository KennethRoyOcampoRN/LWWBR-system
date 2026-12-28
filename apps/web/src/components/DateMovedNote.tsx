import { formatDay } from '../lib/today.js';

// Shown when midnight passes while a check-in or booking is being typed.
export function DateMovedNote({ from, to }: { from: string | null; to: string }) {
  if (!from) return null;
  return (
    <p role="status" className="text-xs font-medium text-ink">
      It&apos;s now {formatDay(to)}, so the check-in date moved from {formatDay(from)}. If the guest arrived on {formatDay(from)}, change it back.
    </p>
  );
}
