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
      role={result.ok ? 'status' : 'alert'}
      className={`w-full rounded-lg border p-2 text-sm font-medium ${
        result.ok ? 'border-gray-300 bg-gray-50 text-ink' : 'border-danger-600 bg-danger-50 text-ink'
      }`}
    >
      {result.text}
    </p>
  );
}
