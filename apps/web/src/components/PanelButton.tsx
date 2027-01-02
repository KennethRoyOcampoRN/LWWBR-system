import { useEffect, useRef, type ReactNode } from 'react';
import { Button } from './Button.js';

// A button that opens something further down (spec.md §13 decision 88). While
// it is open the button is filled and points at it, and what it opened has
// the same outline and scrolls into view: on the client's 1366 x 768 screen
// the panels open almost entirely below the fold.
export function PanelButton({ isOpen, onClick, children }: { isOpen: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <Button
      variant={isOpen ? 'primary' : 'secondary'}
      aria-expanded={isOpen}
      onClick={onClick}
      // The border keeps the button the same size open and closed.
      className={isOpen ? 'border border-brand-600' : ''}
    >
      {children}
      {isOpen && <span aria-hidden="true" className="-ml-1 text-xs">▲</span>}
    </Button>
  );
}

// A row of folder tabs over one shared panel (spec.md §13 decision 116). The
// open tab is white like the panel and covers the panel's top border, so the
// two are one shape; the others are shorter and tinted, and stop behind that
// border. With nothing open, the row's own line takes its place. Below `lg`
// the tabs can wrap onto two lines, where one on the top line can't touch the
// panel, so there they are ordinary buttons.
export function PanelTabs<Key extends string>({ tabs, openKey, onChange, panelId, children }: { tabs: readonly (readonly [Key, string])[]; openKey: Key | null; onChange: (key: Key | null) => void; panelId: string; children: ReactNode }) {
  return (
    <>
      <div className={`flex flex-wrap items-end gap-x-3 lg:gap-x-1 lg:border-b-2 lg:pl-3 ${openKey ? 'lg:border-transparent' : 'lg:border-brand-200'}`}>
        {tabs.map(([key, label]) => {
          const isOpen = key === openKey;
          return (
            <button
              key={key}
              type="button"
              aria-expanded={isOpen}
              aria-controls={isOpen ? panelId : undefined}
              onClick={() => onChange(isOpen ? null : key)}
              className={`mb-2 rounded-xl border px-4 py-2 text-sm font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600 lg:rounded-b-none lg:border-2 lg:border-b-0 ${
                isOpen
                  ? 'border-brand-600 bg-brand-600 text-white lg:relative lg:z-10 lg:-mb-0.5 lg:bg-white lg:pb-3 lg:text-brand-700'
                  : 'border-brand-200 bg-white text-brand-700 hover:bg-brand-50 lg:mb-0 lg:bg-brand-50 lg:py-1.5 lg:text-ink-secondary lg:hover:bg-brand-100 lg:hover:text-brand-700'
              }`}
            >
              {label}
            </button>
          );
        })}
      </div>
      <div id={panelId} className="lg:-mt-0.5 [&>section>div]:border-2 [&>section>div]:border-brand-600">
        {children}
      </div>
    </>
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
