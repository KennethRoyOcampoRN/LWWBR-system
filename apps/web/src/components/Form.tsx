import type { FormHTMLAttributes, ReactNode } from 'react';

// A message can still land just under the fold, so it scrolls itself into view
// when it appears. As a ref, this runs once, when the element is added.
export function showOnScreen(element: HTMLElement | null) {
  // The button below it first: the new message may have pushed it off.
  element?.nextElementSibling?.scrollIntoView?.({ block: 'nearest' });
  element?.scrollIntoView?.({ block: 'nearest' });
}

export function ErrorText({ children }: { children: ReactNode }) {
  return (
    <p ref={showOnScreen} role="alert" className="w-full text-sm font-medium text-danger-600">
      {children}
    </p>
  );
}

// Every form in the app (ESLint refuses a bare <form>). What went wrong always
// shows right above the buttons, because that is where the person who pressed
// one is looking: at the top of a long form it was off the screen (decision
// 113). `error` and `actions` are required so that no form can leave out
// either; a form that can't fail says `error={null}`.
export function Form({
  error,
  actions,
  children,
  className = 'flex flex-col gap-3',
  ...rest
}: FormHTMLAttributes<HTMLFormElement> & { error: string | null; actions: ReactNode }) {
  return (
    <form className={className} {...rest}>
      {children}
      {error && <ErrorText>{error}</ErrorText>}
      {actions}
    </form>
  );
}
