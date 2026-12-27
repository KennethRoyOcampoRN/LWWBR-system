import { useEffect, useRef, type ReactNode } from 'react';
import { Button } from './Button.js';

// A button that opens something further down (spec.md §13 decision 88). While
// it is open the button is filled and points at it, and what it opened has
// the same outline and scrolls into view: on the client's 1366 x 768 screen
// the panels open almost entirely below the fold. `isTab` joins it to its
// panel, on screens wide enough for the buttons to fit in one row.
export function PanelButton({ isOpen, onClick, children, isTab = false, controls }: { isOpen: boolean; onClick: () => void; children: ReactNode; isTab?: boolean; controls?: string }) {
  return (
    <Button
      variant={isOpen ? 'primary' : 'secondary'}
      aria-expanded={isOpen}
      aria-controls={isOpen ? controls : undefined}
      onClick={onClick}
      // The border keeps the button the same size open and closed.
      className={`${isOpen ? 'border border-brand-600' : ''} ${isTab ? (isOpen ? 'mb-2 lg:mb-0 lg:rounded-b-none lg:pb-4' : 'mb-2') : ''}`}
    >
      {children}
      {isOpen && <span aria-hidden="true" className="-ml-1 text-xs">▲</span>}
    </Button>
  );
}

// A small form a PanelButton opened inside a list row.
export function OpenedForm({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // In braces: Chrome returns a promise here, which React would take for
    // this effect's cleanup and crash on when the form closes.
    box.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }, []);
  return (
    <div ref={box} className="scroll-m-4 rounded-lg border-2 border-brand-600 p-3">
      {children}
    </div>
  );
}
