import { Router } from 'express';
import { asyncHandler } from '../../lib/asyncHandler.js';
import { requirePermission } from '../auth/requirePermission.js';
import {
  addUnitToBookingSchema,
  assignExclusiveRoomsSchema,
  bookingGroupQuerySchema,
  checkInBookingSchema,
  checkOutBookingSchema,
  createPreArrivalBookingSchema,
  deleteBookingSchema,
  moveBookingUnitSchema,
  resolveConfirmedBookingSchema,
  searchBookingsQuerySchema,
  setBookingUnitPaxSchema,
} from './schema.js';
import {
  addUnitToBooking,
  assignExclusiveRooms,
  checkInBooking,
  checkOutUnits,
  createPreArrivalBooking,
  findOccupiedUnitsForReferenceNo,
  getBooking,
  listUpcomingBookingsForUnit,
  moveBookingUnit,
  resolveConfirmedBooking,
  searchBookings,
  setBookingUnitPax,
} from './service.js';
import { deleteBooking, previewBookingDeletion } from './deleteBooking.js';
import { guestContactSchema, saveGuestContact } from './guestContact.js';

export const bookingsRouter = Router();

// Redesign, 2026-08-24 (client decision, live-testing feedback): "this
// app's job is monitoring the resort's current, live state, not
// managing reservations." POST /bookings (creation), GET /bookings
// (search), and GET /bookings/:id are gone — every guest already has a
// real booking on the resort's external booking website before
// arriving, so there's no reservation to create ahead of time and
// nothing to search for before it exists in this app. Check-in below is
// now the only way a Booking row ever gets created.
bookingsRouter.post(
  '/bookings/checkin',
  requirePermission('booking:checkin'),
  asyncHandler(async (req, res) => {
    const body = checkInBookingSchema.parse(req.body);
    const result = await checkInBooking(body, req.authUser!);
    res.status(201).json(result);
  }),
);

// Checklist checkout, redesign 2026-08-24: "show a checklist of all
// rooms tied to that same Booking ID... let the user check/uncheck any
// combination." This endpoint builds that checklist — every unit
// currently Occupied under a CHECKED_IN booking sharing `referenceNo`,
// which the client pre-checks the unit it was opened from and lets the
// front desk adjust before calling POST /bookings/checkout.
bookingsRouter.get(
  '/bookings/group',
  requirePermission('booking:checkout'),
  asyncHandler(async (req, res) => {
    const query = bookingGroupQuerySchema.parse(req.query);
    const units = await findOccupiedUnitsForReferenceNo(query.referenceNo);
    res.status(200).json({ units });
  }),
);

// "Build checkout as a simple, permanent status flip... unconditional."
// `unitIds` is the confirmed checklist result — see checkOutUnits's own
// comment in service.ts for how a checkout call can finalize more than
// one Booking row at once (a group checked in across waves under one
// external ID) while leaving a partially-cleared row at CHECKED_IN.
bookingsRouter.post(
  '/bookings/checkout',
  requirePermission('booking:checkout'),
  asyncHandler(async (req, res) => {
    const body = checkOutBookingSchema.parse(req.body);
    const result = await checkOutUnits(body.unitIds, body, req.authUser!);
    res.status(200).json(result);
  }),
);

// Gated on unit:read, not a booking permission — this is fundamentally
// "does this unit have a reservation," the same kind of unit-level fact
// the units module's own /units/:id/timeline already answers. A Room
// Attendant (HOUSEKEEPING_STAFF) who holds unit:read but never
// booking:checkin/booking:checkout still needs to see this — real gap
// found live-testing: "a cashier or housekeeper looking at the Units
// page has no way to know a room has an upcoming booking at all." Lives
// on the bookings router (not units/router.ts) since it queries
// Booking/BookingUnit, which this module owns — mounted at a /units/...
// path is fine, Express doesn't care which router file declares a path.
bookingsRouter.get(
  '/units/:id/bookings',
  requirePermission('unit:read'),
  asyncHandler(async (req, res) => {
    const bookings = await listUpcomingBookingsForUnit(req.params.id as string);
    res.status(200).json({ bookings });
  }),
);

// Cashier-tab plan (spec.md §13.4, Stage B, 2026-11-05): the booking
// picker, gated by receipt:issue — this is specifically for finding a
// booking to bill, not a general-purpose reservation search (which the
// 2026-08-24 redesign deliberately removed, per this file's own
// top-of-file comment).
bookingsRouter.get(
  '/bookings/search',
  requirePermission('receipt:issue'),
  asyncHandler(async (req, res) => {
    const query = searchBookingsQuerySchema.parse(req.query);
    const bookings = await searchBookings(query);
    res.status(200).json({ bookings });
  }),
);

// Cashier-tab plan (spec.md §13.4, Stage B, 2026-11-05): a mid-stay room
// change. booking:checkin, not a new permission key — same front-office
// actor profile as check-in itself.
bookingsRouter.post(
  '/bookings/:bookingId/move-unit',
  requirePermission('booking:checkin'),
  asyncHandler(async (req, res) => {
    const body = moveBookingUnitSchema.parse(req.body);
    const result = await moveBookingUnit(req.params.bookingId as string, body, req.authUser!);
    res.status(200).json(result);
  }),
);

// Re-plan, spec.md §13 decision 16, 2026-11-05: billing before check-in —
// the cashier bills a READY room ahead of arrival. booking:checkin, same
// as the new CONFIRMED transitions it immediately exposes.
bookingsRouter.post(
  '/bookings/pre-arrival',
  requirePermission('booking:checkin'),
  asyncHandler(async (req, res) => {
    const body = createPreArrivalBookingSchema.parse(req.body);
    const result = await createPreArrivalBooking(body, req.authUser!);
    res.status(201).json(result);
  }),
);

// Resolves a CONFIRMED (pre-arrival) booking — guest actually checks in,
// cancels, or never shows. See resolveConfirmedBooking in service.ts for
// how NO_SHOW releases the unit back to READY.
bookingsRouter.post(
  '/bookings/:bookingId/resolve',
  requirePermission('booking:checkin'),
  asyncHandler(async (req, res) => {
    const body = resolveConfirmedBookingSchema.parse(req.body);
    const booking = await resolveConfirmedBooking(req.params.bookingId as string, body, req.authUser!);
    res.status(200).json({ booking });
  }),
);

// Decision 96. The same people who could cancel a booking.
bookingsRouter.get(
  '/bookings/:bookingId/deletion',
  requirePermission('booking:checkin'),
  asyncHandler(async (req, res) => {
    res.status(200).json({ deletion: await previewBookingDeletion(req.params.bookingId as string) });
  }),
);
bookingsRouter.post(
  '/bookings/:bookingId/delete',
  requirePermission('booking:checkin'),
  asyncHandler(async (req, res) => {
    const body = deleteBookingSchema.parse(req.body);
    res.status(200).json({ deleted: await deleteBooking(req.params.bookingId as string, body, req.authUser!) });
  }),
);

// Add-room-to-booking (spec.md §13 decision 16) — purely additive, never
// closes an existing assignment. Distinct from move-unit above.
bookingsRouter.post(
  '/bookings/:bookingId/add-unit',
  requirePermission('booking:checkin'),
  asyncHandler(async (req, res) => {
    const body = addUnitToBookingSchema.parse(req.body);
    const result = await addUnitToBooking(req.params.bookingId as string, body, req.authUser!);
    res.status(200).json(result);
  }),
);

// Spec.md §13 decision 38 (2026-11-19, built 2026-11-26): corrects a
// room's own guest count after the fact. folio:charge-gated, not a
// booking:* permission — the same actor already trusted to choose a
// rate plan and confirm a rate-plan-mismatch override is the right one
// to correct a count before charging.
bookingsRouter.post(
  '/bookings/:bookingId/exclusive/rooms',
  requirePermission('booking:checkin'),
  asyncHandler(async (req, res) => {
    const body = assignExclusiveRoomsSchema.parse(req.body);
    res.status(200).json(await assignExclusiveRooms(req.params.bookingId as string, body, req.authUser!));
  }),
);

bookingsRouter.patch(
  '/bookings/:bookingId/units/:bookingUnitId/pax',
  requirePermission('folio:charge'),
  asyncHandler(async (req, res) => {
    const body = setBookingUnitPaxSchema.parse(req.body);
    const bookingUnit = await setBookingUnitPax(req.params.bookingId as string, req.params.bookingUnitId as string, body.pax);
    res.status(200).json({ bookingUnit });
  }),
);

// The guest's address, contact number and email, saved as the cashier
// types them (decision 70). Same gate as the page they are typed on.
bookingsRouter.patch(
  '/bookings/:bookingId/guest-contact',
  requirePermission('receipt:issue'),
  asyncHandler(async (req, res) => {
    const body = guestContactSchema.parse(req.body);
    res.status(200).json({ guestContact: await saveGuestContact(req.params.bookingId as string, body) });
  }),
);

// Cashier-tab plan, Stage C (2026-11-05): a standalone booking read —
// the billing page needs the booking's own status (to show/hide the
// resolve actions and the CONFIRMED-vs-CHECKED_IN state) and its unit
// list (to build the room-move/add-unit pickers), neither of which any
// other response conveniently carries once the page is reloaded rather
// than just-created. Gated receipt:issue, matching the one screen that
// calls this — not a general-purpose booking lookup reintroducing the
// 2026-08-24 redesign's removed GET /bookings/:id.
bookingsRouter.get(
  '/bookings/:bookingId',
  requirePermission('receipt:issue'),
  asyncHandler(async (req, res) => {
    const booking = await getBooking(req.params.bookingId as string);
    res.status(200).json({ booking });
  }),
);
