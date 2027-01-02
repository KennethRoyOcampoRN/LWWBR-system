// A guest's contact details, under the names used everywhere outside the
// database (spec.md §13 decision 70). The booking's own column for the
// number is guestPhone; apps/api's guestContact.ts is the one place that
// translates.
export interface GuestContact {
  address: string | null;
  contactNo: string | null;
  email: string | null;
}
export type GuestContactField = keyof GuestContact;

export const GUEST_CONTACT_LABELS: Record<GuestContactField, string> = {
  address: 'Address',
  contactNo: 'Contact No.',
  email: 'Email',
};
export const GUEST_CONTACT_MAX_LENGTH: Record<GuestContactField, number> = { address: 500, contactNo: 50, email: 200 };
