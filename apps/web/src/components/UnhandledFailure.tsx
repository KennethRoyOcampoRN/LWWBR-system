import { useEffect, useState } from 'react';
import { ApiRequestError } from '../lib/api.js';

// The net under every button (decision 113). A page should show what went wrong
// beside the button that was pressed; if one forgets, the failure still shows
// here instead of nowhere.
export function UnhandledFailure() {
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    const show = (event: PromiseRejectionEvent) => {
      if (event.reason instanceof ApiRequestError) setMessage(event.reason.message);
    };
    window.addEventListener('unhandledrejection', show);
    return () => window.removeEventListener('unhandledrejection', show);
  }, []);

  if (!message) return null;
  return (
    <div
      role="alert"
      data-unhandled
      className="fixed inset-x-4 bottom-4 z-50 mx-auto flex max-w-xl items-start justify-between gap-4 rounded-xl border border-danger-600 bg-danger-50 p-4 text-sm font-medium text-ink shadow-lg"
    >
      <p>That did not work. {message}</p>
      <button type="button" onClick={() => setMessage(null)} className="shrink-0 underline">
        Close
      </button>
    </div>
  );
}
