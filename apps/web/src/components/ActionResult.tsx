import { useState } from 'react';
import { ApiRequestError } from '../lib/api.js';
import { showOnScreen } from './Form.js';

// What the last click on a money screen did (spec.md §13 decision 73).
// `at` names the spot beside the button that was clicked, so a page keeps
// one result and it can only ever show in one place.
export interface ActionResult {
  at: string;
  ok: boolean;
  text: string;
}

export function ActionResultMessage({ result, at }: { result: ActionResult | null; at: string }) {
  if (result?.at !== at) return null;
  return (
    <p
      ref={showOnScreen}
      role={result.ok ? 'status' : 'alert'}
      className={`mt-1.5 w-full min-w-48 rounded-lg border p-2 text-sm font-medium ${
        result.ok ? 'border-gray-300 bg-gray-50 text-ink' : 'border-danger-600 bg-danger-50 text-ink'
      }`}
    >
      {result.text}
    </p>
  );
}

// For a page with a button on every row (decision 113). `run` does what the
// button does and, if it fails, `resultAt` with the same `at` says so beside
// that button. At the top of the page it was off the screen for a long list.
export function useActionResult() {
  const [result, setResult] = useState<ActionResult | null>(null);

  function say(at: string, text: string) {
    setResult({ at, ok: false, text });
  }

  async function run(at: string, ifNoReason: string, work: () => Promise<unknown>) {
    setResult(null);
    try {
      await work();
    } catch (err) {
      say(at, err instanceof ApiRequestError ? err.message : ifNoReason);
    }
  }

  return { run, say, clear: () => setResult(null), resultAt: (at: string) => <ActionResultMessage result={result} at={at} /> };
}
