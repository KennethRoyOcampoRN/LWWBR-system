import { GUEST_CONTACT_MAX_LENGTH, type GuestContact, type GuestContactField } from '@lwwbr/shared';
import type { Booking, Receipt } from '@prisma/client';
import { z } from 'zod';
import { ApiError } from '../../lib/apiError.js';
import { prisma } from '../../lib/prisma.js';

// The only place that knows what each table calls a guest's contact
// details (spec.md §13 decision 70). contactNo is the canonical name: the
// API, the screens and the printed receipt all use it. Booking.guestPhone
// is the odd one out.
type BookingColumns = Pick<Booking, 'guestAddress' | 'guestPhone' | 'guestEmail'>;
type ReceiptColumns = Pick<Receipt, 'guestAddress' | 'guestContactNo' | 'guestEmail'>;

const fromBooking = (b: BookingColumns): GuestContact => ({ address: b.guestAddress, contactNo: b.guestPhone, email: b.guestEmail });

export const contactFromReceipt = (r: ReceiptColumns): GuestContact => ({ address: r.guestAddress, contactNo: r.guestContactNo, email: r.guestEmail });

export const contactToReceipt = (c: GuestContact): ReceiptColumns => ({ guestAddress: c.address, guestContactNo: c.contactNo, guestEmail: c.email });

const FIELDS: GuestContactField[] = ['address', 'contactNo', 'email'];
const value = (field: GuestContactField) => z.string().trim().max(GUEST_CONTACT_MAX_LENGTH[field]).nullable().optional();
// Any of the three. Left out means "not touched"; null or '' means blank.
export const guestContactSchema = z.object({ address: value('address'), contactNo: value('contactNo'), email: value('email') }).strict();
export type GuestContactInput = z.infer<typeof guestContactSchema>;

// What is known about this guest: the booking's own details, then, for a
// field never entered on the booking, the latest receipt that has it. In a
// booking column null means never entered and '' means cleared on purpose,
// so an old receipt can't bring back what a cashier removed. Callers only
// ever see null for blank.
export async function knownGuestContact(booking: BookingColumns & { id: string }): Promise<GuestContact> {
  const contact = fromBooking(booking);
  if (FIELDS.some((field) => contact[field] === null)) {
    const receipts = await prisma.receipt.findMany({ where: { bookingId: booking.id }, orderBy: { issuedAt: 'desc' } });
    for (const field of FIELDS) {
      contact[field] ??= receipts.map((r) => contactFromReceipt(r)[field]).find((known) => known) ?? null;
    }
  }
  return { address: contact.address || null, contactNo: contact.contactNo || null, email: contact.email || null };
}

// For a new booking, where a blank field was never entered.
export const newBookingContact = (typed: GuestContactInput = {}): BookingColumns => ({
  guestAddress: typed.address || null,
  guestPhone: typed.contactNo || null,
  guestEmail: typed.email || null,
});

export function withTypedContact(known: GuestContact, typed: GuestContactInput = {}): GuestContact {
  const pick = (field: GuestContactField) => (typed[field] === undefined ? known[field] : typed[field] || null);
  return { address: pick('address'), contactNo: pick('contactNo'), email: pick('email') };
}

// Never touches a receipt: each keeps the copy it was issued with.
export async function saveGuestContact(bookingId: string, input: GuestContactInput): Promise<GuestContact> {
  const existing = await prisma.booking.findFirst({ where: { id: bookingId, deletedAt: null } });
  if (!existing) throw new ApiError(404, 'NOT_FOUND', 'Booking not found');
  const column = (typed: string | null | undefined) => (typed === undefined ? undefined : (typed ?? ''));
  const booking = await prisma.booking.update({
    where: { id: bookingId },
    data: { guestAddress: column(input.address), guestPhone: column(input.contactNo), guestEmail: column(input.email) },
  });
  return knownGuestContact(booking);
}
