import { PERMISSION_KEYS, ROLE_KEYS, ROLE_LABELS, ROLE_PERMISSIONS } from '@lwwbr/shared';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { PERMISSION_AREAS, PERMISSIONS_WITHOUT_A_PAGE } from '../src/lib/permissionText.js';
import { NAV_ITEMS } from '../src/routes/AppShell.js';
import { RolesPage } from '../src/routes/RolesPage.js';

const show = () => render(<MemoryRouter><RolesPage /></MemoryRouter>);
const described = PERMISSION_AREAS.flatMap((a) => a.permissions.map((p) => p.key));

describe('RolesPage', () => {
  it('describes every permission exactly once, or lists it as having no page', () => {
    expect([...described, ...PERMISSIONS_WITHOUT_A_PAGE].sort()).toEqual([...PERMISSION_KEYS].sort());
  });

  it('puts the areas in the sidebar’s order', () => {
    const nav = NAV_ITEMS.map((i) => i.label);
    const places = PERMISSION_AREAS.map((a) => nav.indexOf(a.area));
    expect(places).not.toContain(-1);
    expect(places).toEqual([...places].sort((a, b) => a - b));
  });

  it('has nothing that looks editable, for any role', async () => {
    show();
    const roles = screen.getByRole('navigation', { name: 'Roles' });
    for (const key of ROLE_KEYS) {
      await userEvent.click(within(roles).getByRole('button', { name: ROLE_LABELS[key] }));
      expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent(ROLE_LABELS[key]);
      for (const control of ['combobox', 'checkbox', 'switch', 'radio', 'textbox'] as const) expect(screen.queryByRole(control)).toBeNull();
      // The only buttons are the ones that choose which role to read.
      expect(screen.getAllByRole('button')).toHaveLength(ROLE_KEYS.length);
      const granted = described.filter((k) => ROLE_PERMISSIONS[key][k]);
      expect(screen.queryAllByText(/^(Yes|Own department only)$/)).toHaveLength(granted.length);
    }
    expect(screen.getByRole('link', { name: 'Users page' })).toHaveAttribute('href', '/users');
  });

  it('says "Own department only" on the two rows that are limited, and names what a role can’t do', async () => {
    show();
    await userEvent.click(screen.getByRole('button', { name: ROLE_LABELS.POC_HOUSEKEEPING }));
    const limited = screen.getAllByText('Own department only').map((el) => el.closest('li')?.textContent);
    expect(limited).toHaveLength(2);
    expect(limited[0]).toContain('workorder:read_all');
    expect(limited[1]).toContain('report:view');
    expect(screen.getByRole('region', { name: 'Reports' })).toHaveTextContent('Can’t: download reports; see who changed what.');
    expect(screen.getByRole('region', { name: 'Stock' })).toHaveTextContent('No access.');
  });
});
