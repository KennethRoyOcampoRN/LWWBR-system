import type { PermissionKey } from '@lwwbr/shared';

// The Roles page's words for each permission (spec.md §13 decision 117).
// Written from what each key's check in the API lets through, not from its
// name: folio:void, for one, also voids receipts.

export interface PermissionText {
  key: PermissionKey;
  label: string;
  allows: string;
}

// Grouped by the page where the work is done, in the sidebar's order.
export const PERMISSION_AREAS: { area: string; permissions: PermissionText[] }[] = [
  {
    area: 'Units',
    permissions: [
      { key: 'unit:read', label: 'See the rooms', allows: 'Open Units and the Command Center, and see each room’s status and history.' },
      { key: 'booking:checkin', label: 'Check guests in and manage bookings', allows: 'Check a guest in, take a booking before arrival, add or change rooms, and cancel or delete a booking.' },
      { key: 'booking:checkout', label: 'Check guests out', allows: 'Check a guest out of a room.' },
      { key: 'unit:update_status', label: 'Update cleaning status', allows: 'Mark a room dirty, being cleaned, cleaned or ready.' },
      { key: 'unit:block', label: 'Block a room', allows: 'Take a room out of use, for repairs for example, and bring it back.' },
      { key: 'unit:force_status', label: 'Correct a room’s status', allows: 'Set a room to any status, to fix one that is wrong.' },
      { key: 'unit:manage', label: 'Add and edit rooms', allows: 'Add, rename or remove rooms.' },
      { key: 'unittype:manage', label: 'Add and edit room types', allows: 'Add, change or remove room types.' },
      { key: 'rateplan:manage', label: 'Set room prices', allows: 'Add, change or remove rate plans and their prices.' },
    ],
  },
  {
    area: 'Cashier',
    permissions: [
      { key: 'receipt:issue', label: 'Open bills and issue receipts', allows: 'Open the Cashier page and a guest’s bill, edit the guest’s contact details, and make receipts.' },
      { key: 'receipt:read', label: 'See receipts', allows: 'See and reprint receipts already issued.' },
      { key: 'folio:read', label: 'See charges', allows: 'See what has been charged to a booking.' },
      { key: 'folio:charge', label: 'Add and change charges', allows: 'Charge rooms and extras, give discounts, and change prices, rate plan, checkout date or number of guests.' },
      { key: 'folio:void', label: 'Void charges and receipts', allows: 'Take a charge off a bill, and void or reissue a receipt.' },
      { key: 'payment:read', label: 'See payments', allows: 'See what a guest has paid.' },
      { key: 'payment:submit', label: 'Record payments', allows: 'Record a payment or refund, and delete one entered by mistake.' },
    ],
  },
  {
    area: 'Work Orders',
    permissions: [
      { key: 'workorder:read', label: 'See their own work orders', allows: 'See the work orders they reported or were given.' },
      { key: 'workorder:read_all', label: 'See other people’s work orders', allows: 'See work orders they have no part in.' },
      { key: 'workorder:create', label: 'Report an issue', allows: 'Create a work order.' },
      { key: 'workorder:assign', label: 'Assign work', allows: 'Choose who does a work order, or give it to someone else.' },
      { key: 'workorder:update_status', label: 'Do the work', allows: 'Mark a work order as started or done.' },
      { key: 'workorder:verify', label: 'Check finished work', allows: 'Confirm that work is done, or send it back. Department heads can do this only for their own department.' },
      { key: 'workorder:close', label: 'Cancel work orders', allows: 'Cancel a work order that isn’t finished.' },
    ],
  },
  {
    area: 'Amenities',
    permissions: [
      { key: 'amenity:read', label: 'See amenities', allows: 'See the items guests can borrow, and who has them.' },
      { key: 'amenity:request', label: 'Request an item', allows: 'Ask for an item for a guest.' },
      { key: 'amenity:approve', label: 'Approve requests', allows: 'Approve or cancel a request.' },
      { key: 'amenity:issue', label: 'Hand items out', allows: 'Mark an approved item as given to the guest.' },
      { key: 'amenity:return', label: 'Take items back', allows: 'Mark an item as returned, lost or damaged.' },
      { key: 'amenity:manage', label: 'Add and edit items', allows: 'Add, change or remove the items guests can borrow.' },
    ],
  },
  {
    area: 'Restaurant',
    permissions: [
      { key: 'fnb:read', label: 'See orders and the menu', allows: 'Open the Restaurant page.' },
      { key: 'fnb:create', label: 'Take orders', allows: 'Place a food or drink order.' },
      { key: 'fnb:update_status', label: 'Move orders along', allows: 'Mark an order as being prepared, ready or served, or cancel it.' },
      { key: 'fnb:manage_menu', label: 'Edit the menu', allows: 'Add, change or remove dishes and their prices.' },
    ],
  },
  {
    area: 'Stock',
    permissions: [
      { key: 'stock:read', label: 'See stock', allows: 'See stock items, how many are left, and the stock log.' },
      { key: 'stock:manage', label: 'Add and edit stock items', allows: 'Add, change or remove stock items.' },
      { key: 'stock:log_movement', label: 'Record stock in and out', allows: 'Record stock that arrives, is used, or is corrected.' },
    ],
  },
  {
    area: 'Reports',
    permissions: [
      { key: 'report:view', label: 'See reports', allows: 'Open the Reports page. A few reports are limited to certain roles.' },
      { key: 'report:export', label: 'Download reports', allows: 'Save a report or the stock log as a file for Excel.' },
      { key: 'audit:read', label: 'See who changed what', allows: 'Open the audit report, which lists the changes people made.' },
    ],
  },
  {
    area: 'Shifts & DTR',
    permissions: [
      { key: 'shift:read', label: 'See shifts and clock in', allows: 'See the roster, and time in and out.' },
      { key: 'shift:manage', label: 'Manage shifts', allows: 'Make and change the roster, and review time records that were flagged.' },
      { key: 'restday:request', label: 'Ask for a rest day', allows: 'Send in a rest day request.' },
      { key: 'restday:approve', label: 'Approve rest days', allows: 'See everyone’s rest day requests, and approve or refuse them.' },
      { key: 'system:configure', label: 'Set where staff can clock in', allows: 'Set the areas staff must be inside to time in.' },
    ],
  },
  {
    area: 'Users',
    permissions: [
      { key: 'user:read', label: 'See users', allows: 'See the list of staff accounts.' },
      { key: 'user:manage', label: 'Add and edit users', allows: 'Add staff, choose their roles, reset a password, or turn an account off.' },
    ],
  },
  {
    area: 'Roles',
    permissions: [{ key: 'role:manage', label: 'See this page', allows: 'See what each role can do.' }],
  },
  {
    area: 'Resort Settings',
    permissions: [{ key: 'resort:configure', label: 'Edit the resort’s details', allows: 'Change the name, address, contact details and logo printed on receipts.' }],
  },
];

// Still checked by the API, but no screen uses them: Quotations is hidden
// (decision 12) and incidents have no page. When one gets a page again, move
// its keys into PERMISSION_AREAS.
export const PERMISSIONS_WITHOUT_A_PAGE: PermissionKey[] = ['quotation:create', 'quotation:read', 'quotation:update_status', 'incident:create', 'incident:read'];
