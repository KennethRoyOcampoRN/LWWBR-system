import { ROLE_KEYS, ROLE_LABELS, ROLE_PERMISSIONS, type RoleKey } from '@lwwbr/shared';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Card } from '../components/Card.js';
import { PageHeader } from '../components/PageHeader.js';
import { BODY, SECTION_TITLE } from '../components/typography.js';
import { PERMISSION_AREAS } from '../lib/permissionText.js';

// For reading only (client decision, spec.md §13 decision 117). It shows
// ROLE_PERMISSIONS itself, the list the API checks, so what it says is always
// what is in force. Nothing here may look as if it could be changed.
export function RolesPage() {
  const [role, setRole] = useState<RoleKey>(ROLE_KEYS[0]);
  const grants = ROLE_PERMISSIONS[role];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Roles"
        description={
          <>
            What each role can do. This page is for reading only. What someone can do depends on the roles ticked for them on the{' '}
            <Link to="/users" className="font-medium text-brand-700 underline">
              Users page
            </Link>
            . Someone with two roles can do everything either one allows.
          </>
        }
      />

      <div className="flex flex-col gap-4 md:flex-row md:items-start">
        <nav aria-label="Roles" className="md:w-60 md:shrink-0">
          <ul className="flex flex-col gap-1">
            {ROLE_KEYS.map((key) => (
              <li key={key}>
                <button
                  type="button"
                  aria-current={key === role ? 'true' : undefined}
                  onClick={() => setRole(key)}
                  className={`w-full rounded-xl px-3 py-2 text-left text-sm transition-colors ${
                    key === role ? 'bg-brand-600 text-white' : 'text-ink-secondary hover:bg-brand-50 hover:text-brand-700'
                  }`}
                >
                  {ROLE_LABELS[key]}
                </button>
              </li>
            ))}
          </ul>
        </nav>

        <Card className="min-w-0 flex-1">
          <h2 className="mb-4 text-lg font-semibold text-ink">{ROLE_LABELS[role]}</h2>
          <div className="flex flex-col gap-6">
            {PERMISSION_AREAS.map(({ area, permissions }) => {
              const granted = permissions.filter((p) => grants[p.key]);
              const withheld = permissions.filter((p) => !grants[p.key]);
              return (
                <section key={area} aria-label={area}>
                  <h3 className={`border-b border-gray-200 pb-1 ${SECTION_TITLE}`}>{area}</h3>
                  {granted.length === 0 && <p className={`pt-2 ${BODY}`}>No access.</p>}
                  <ul>
                    {granted.map(({ key, label, allows }) => (
                      <li key={key} className="flex items-start justify-between gap-4 border-b border-gray-100 py-2">
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-ink">
                            {label} <span className="ml-1 font-mono text-xs font-normal text-ink-muted">{key}</span>
                          </p>
                          <p className={BODY}>{allows}</p>
                        </div>
                        <p className="shrink-0 text-sm font-medium text-ink">{grants[key] === 'DEPARTMENT' ? 'Own department only' : 'Yes'}</p>
                      </li>
                    ))}
                  </ul>
                  {granted.length > 0 && withheld.length > 0 && (
                    <p className={`pt-2 ${BODY}`}>
                      <span className="font-medium">Can’t:</span> {withheld.map((p) => p.label.charAt(0).toLowerCase() + p.label.slice(1)).join('; ')}.
                    </p>
                  )}
                </section>
              );
            })}
          </div>
        </Card>
      </div>
    </div>
  );
}
