import { Router } from 'express';
import { asyncHandler } from '../../lib/asyncHandler.js';
import { requirePermission } from '../auth/requirePermission.js';
import {
  changeCheckoutDateSchema,
  changePaymentStatusSchema,
  exclusiveChangeSchema,
  issueReceiptSchema,
  listPaymentsQuerySchema,
  listRatePlanOptionsQuerySchema,
  nightParamsSchema,
  overrideFolioChargeSchema,
  postFolioChargeSchema,
  previewRoomChargeQuerySchema,
  ratePlanOptionsForNewBookingQuerySchema,
  receiptDraftSchema,
  setNightRateSchema,
  submitPaymentSchema,
  switchRatePlanSchema,
  voidReceiptSchema,
  deletePaymentSchema,
  reissueReceiptSchema,
} from './schema.js';
import { listRatePlanOptionsForNewBooking } from '../rateplans/service.js';
import { changeExclusiveGuests } from './exclusiveChanges.js';
import { changeExclusiveCheckout, chargeExclusive, getExclusiveView, revertExclusive, setExclusiveNight } from './exclusiveNights.js';
import { changeCheckoutDate, listRoomNights, revertAllRoomCharges, revertRoomCharges, setNightRate } from './roomNights.js';
import {
  changePaymentStatus,
  deleteFolioCharge,
  deletePayment,
  getReceipt,
  issueReceipt,
  listAllPayments,
  listFolioCharges,
  listPayments,
  listRatePlanOptionsForBooking,
  listReceiptsForBooking,
  listUnsettledFnbCharges,
  overrideFolioCharge,
  postFolioCharge,
  previewReceipt,
  previewRoomCharge,
  submitPayment,
  switchBookingRatePlan,
  useRatePlanPrice,
  voidReceipt,
  reissueReceipt,
} from './service.js';

export const billingRouter = Router();

// Build plan stage 3 (spec.md §13 decision 13, 2026-11-04): folio
// line-item CRUD, payment submission/verification, and receipt
// issuance. API only — no UI yet (stage 4).

billingRouter.get(
  '/bookings/:bookingId/folio-charges',
  requirePermission('folio:read'),
  asyncHandler(async (req, res) => {
    res.status(200).json({ folioCharges: await listFolioCharges(req.params.bookingId as string) });
  }),
);

billingRouter.post(
  '/bookings/:bookingId/folio-charges',
  requirePermission('folio:charge'),
  asyncHandler(async (req, res) => {
    const body = postFolioChargeSchema.parse(req.body);
    const folioCharge = await postFolioCharge(req.params.bookingId as string, body, { id: req.authUser!.id });
    res.status(201).json({ folioCharge });
  }),
);

// Spec.md §13 decision 53 (2026-12-21): CashierPage.tsx's own picker,
// before a booking exists — same cashier-facing read/suggest shape as
// the two booking-scoped routes below, just keyed on the room(s) and
// dates typed into the creation form instead of a real bookingId.
// booking:checkin-gated, not folio:charge, since nothing being charged
// exists yet — this is the permission that actually gates reaching
// this form at all (UnitsPage's Check-in panel / CashierPage's
// pre-arrival form).
billingRouter.get(
  '/rate-plans/for-new-booking',
  requirePermission('booking:checkin'),
  asyncHandler(async (req, res) => {
    const query = ratePlanOptionsForNewBookingQuerySchema.parse(req.query);
    const result = await listRatePlanOptionsForNewBooking(query.unitIds, query.checkInDate, query.chargeType, query.includeExclusive);
    res.status(200).json(result);
  }),
);

// Spec.md §13 decision 29 (2026-11-15): the cashier-facing rate-plan
// picker — folio:charge-gated, the same permission required to
// actually post the ROOM charge this informs. rateplan:manage (the
// admin CRUD surface, apps/api/src/modules/rateplans/router.ts) is
// deliberately not required here; a cashier never edits a plan, only
// selects from the active ones.
billingRouter.get(
  '/bookings/:bookingId/rate-plans',
  requirePermission('folio:charge'),
  asyncHandler(async (req, res) => {
    listRatePlanOptionsQuerySchema.parse(req.query);
    const result = await listRatePlanOptionsForBooking(req.params.bookingId as string);
    res.status(200).json(result);
  }),
);

// Spec.md §13 decision 53 (2026-12-21): the client's own requirement —
// changing the plan re-prices every live room at once, atomically, or
// refuses outright (switchBookingRatePlan's own header comment has the
// full refusal rules). Same folio:charge gate as posting a room charge
// itself — this is the same kind of money-affecting action.
billingRouter.patch(
  '/bookings/:bookingId/rate-plan',
  requirePermission('folio:charge'),
  asyncHandler(async (req, res) => {
    const body = switchRatePlanSchema.parse(req.body);
    const result = await switchBookingRatePlan(req.params.bookingId as string, body.ratePlanId, { id: req.authUser!.id }, body.chargeTypes, body.allNights, {
      guests: body.exclusiveGuests,
      bracket: body.bracket,
      confirm: body.confirm,
    });
    res.status(200).json(result);
  }),
);

// Spec.md §13 decision 31 (2026-11-16): the Rooms-section rate-
// visibility fix — prices a specific plan/room combination before the
// cashier commits to charging it, via the exact same pricing function
// the real charge uses. folio:charge-gated, same as the route above.
billingRouter.get(
  '/bookings/:bookingId/rate-plans/price',
  requirePermission('folio:charge'),
  asyncHandler(async (req, res) => {
    const query = previewRoomChargeQuerySchema.parse(req.query);
    const result = await previewRoomCharge(
      req.params.bookingId as string,
      query.bookingUnitId,
      query.ratePlanId,
      query.chargeType,
      query.checkOutDate,
    );
    res.status(200).json(result);
  }),
);

// Spec.md §13 decision 58: what every night of every live room costs.
billingRouter.get(
  '/bookings/:bookingId/room-nights',
  requirePermission('folio:read'),
  asyncHandler(async (req, res) => {
    const bookingId = req.params.bookingId as string;
    // Together, so the page never sees rooms without knowing they are
    // included in an exclusive rate.
    const [rooms, exclusive] = await Promise.all([listRoomNights(bookingId), getExclusiveView(bookingId)]);
    res.status(200).json({ rooms, exclusive });
  }),
);

billingRouter.patch(
  '/bookings/:bookingId/units/:bookingUnitId/nights/:date',
  requirePermission('folio:charge'),
  asyncHandler(async (req, res) => {
    const { bookingId, bookingUnitId, date } = nightParamsSchema.parse(req.params);
    await setNightRate(bookingId, bookingUnitId, date, setNightRateSchema.parse(req.body), { id: req.authUser!.id });
    res.status(204).end();
  }),
);

billingRouter.patch(
  '/bookings/:bookingId/units/:bookingUnitId/checkout-date',
  requirePermission('folio:charge'),
  asyncHandler(async (req, res) => {
    const body = changeCheckoutDateSchema.parse(req.body);
    const { notices, outcome } = await changeCheckoutDate(
      req.params.bookingId as string,
      req.params.bookingUnitId as string,
      body.checkOutDate,
      body.confirm,
      { id: req.authUser!.id },
    );
    res.status(200).json({ roomChargeNotices: notices, outcome });
  }),
);

// Same permission as deleting any other unreceipted charge.
billingRouter.delete(
  '/bookings/:bookingId/units/:bookingUnitId/room-charges',
  requirePermission('folio:void'),
  asyncHandler(async (req, res) => {
    await revertRoomCharges(req.params.bookingId as string, req.params.bookingUnitId as string);
    res.status(204).end();
  }),
);

// Spec.md §13 decision 27 (2026-11-15): per-charge void is removed
// entirely — a charge not yet on any receipt is deleted outright (no
// trace, no reason); one already on an issued receipt is corrected by
// voiding that receipt, not by voiding the charge in place. folio:void
// still gates this route and POST /receipts/:id/void below — the
// permission name is unchanged, only the charge-level action it used
// to also cover is gone. No request body: no reason required.
billingRouter.delete(
  '/folio-charges/:id',
  requirePermission('folio:void'),
  asyncHandler(async (req, res) => {
    await deleteFolioCharge(req.params.id as string, { id: req.authUser!.id });
    res.status(204).end();
  }),
);

// Spec.md §13 decision 17 (2026-11-06): folio:charge, not a manager-level
// permission — same reasoning as posting a charge in the first place:
// an on-the-spot rate is done live with the guest present, and the audit
// trail (FolioChargeOverride) is what substitutes for approval here.
billingRouter.post(
  '/folio-charges/:id/override',
  requirePermission('folio:charge'),
  asyncHandler(async (req, res) => {
    const body = overrideFolioChargeSchema.parse(req.body);
    const folioCharge = await overrideFolioCharge(req.params.id as string, body, { id: req.authUser!.id });
    res.status(200).json({ folioCharge });
  }),
);

billingRouter.post(
  '/folio-charges/:id/use-plan-price',
  requirePermission('folio:charge'),
  asyncHandler(async (req, res) => {
    const folioCharge = await useRatePlanPrice(req.params.id as string, { id: req.authUser!.id });
    res.status(200).json({ folioCharge });
  }),
);

billingRouter.get(
  '/bookings/:bookingId/payments',
  requirePermission('payment:read'),
  asyncHandler(async (req, res) => {
    res.status(200).json({ payments: await listPayments(req.params.bookingId as string) });
  }),
);

billingRouter.post(
  '/bookings/:bookingId/payments',
  requirePermission('payment:submit'),
  asyncHandler(async (req, res) => {
    const body = submitPaymentSchema.parse(req.body);
    const payment = await submitPayment(req.params.bookingId as string, body, { id: req.authUser!.id });
    res.status(201).json({ payment });
  }),
);

// Spec.md §13 decision 25 (2026-11-14): same permission as submitting
// one — payment:submit already covers "a cashier records this
// unilaterally," and delete is the lower-friction undo for a slip made
// seconds earlier, same trade-off decision 21 made for folio:void vs.
// folio:charge. No request body: no reason required.
// Needs a reason and is logged since decision 96.
billingRouter.post(
  '/payments/:id/delete',
  requirePermission('payment:submit'),
  asyncHandler(async (req, res) => {
    await deletePayment(req.params.id as string, deletePaymentSchema.parse(req.body), { id: req.authUser!.id });
    res.status(204).end();
  }),
);

// Spec.md §13 decision 20 (2026-11-06): the verification queue's own
// read side — property-wide, gated on payment:verify itself rather than
// payment:read, since this is specifically for the four roles who can
// act on what it shows (System Admin/Owner/Resort Manager/Admin Head),
// not a general payments list.
billingRouter.get(
  '/payments',
  requirePermission('payment:verify'),
  asyncHandler(async (req, res) => {
    const query = listPaymentsQuerySchema.parse(req.query);
    res.status(200).json({ payments: await listAllPayments(query) });
  }),
);

// Bidirectional — one route marks VERIFIED/REJECTED or reverts to
// PENDING, same shape as remittances' own POST /remittance-requests/:id/status.
billingRouter.post(
  '/payments/:id/status',
  requirePermission('payment:verify'),
  asyncHandler(async (req, res) => {
    const body = changePaymentStatusSchema.parse(req.body);
    const payment = await changePaymentStatus(req.params.id as string, body, { id: req.authUser!.id });
    res.status(200).json({ payment });
  }),
);

// Build plan stage 2 follow-up (client, 2026-11-04): resolves the gap
// flagged after stage 2 — GET /settings/resort-identity is
// resort:configure-only, which CASHIER/ADMIN_STAFF/ADMIN_HEAD don't
// hold, so a billing screen that previewed the header via that route
// would 403 for the people who actually issue receipts. This preview
// endpoint is gated by receipt:issue instead (the permission everyone
// who bills a guest already holds) and reads the resort-identity
// Setting server-side — the cashier UI never calls
// /settings/resort-identity directly. Computes the exact same totals
// issueReceipt below would, from the exact same draft shape
// (receiptDraftSchema), so what's previewed is never a different
// calculation than what gets persisted on confirm.
// Cashier-tab plan (spec.md §13.4, Stage B, 2026-11-05): the F&B
// pull-in's read side — gated receipt:issue, same as the preview
// endpoint below, since this is specifically for billing use.
billingRouter.get(
  '/bookings/:bookingId/unsettled-fnb-charges',
  requirePermission('receipt:issue'),
  asyncHandler(async (req, res) => {
    res.status(200).json({ charges: await listUnsettledFnbCharges(req.params.bookingId as string) });
  }),
);

billingRouter.post(
  '/bookings/:bookingId/receipts/preview',
  requirePermission('receipt:issue'),
  asyncHandler(async (req, res) => {
    const body = receiptDraftSchema.parse(req.body);
    res.status(200).json(await previewReceipt(req.params.bookingId as string, body));
  }),
);

billingRouter.post(
  '/bookings/:bookingId/receipts',
  requirePermission('receipt:issue'),
  asyncHandler(async (req, res) => {
    const body = issueReceiptSchema.parse(req.body);
    const receipt = await issueReceipt(req.params.bookingId as string, body, { id: req.authUser!.id });
    res.status(201).json({ receipt });
  }),
);

billingRouter.get(
  '/bookings/:bookingId/receipts',
  requirePermission('receipt:read'),
  asyncHandler(async (req, res) => {
    res.status(200).json({ receipts: await listReceiptsForBooking(req.params.bookingId as string) });
  }),
);

billingRouter.get(
  '/receipts/:id',
  requirePermission('receipt:read'),
  asyncHandler(async (req, res) => {
    res.status(200).json({ receipt: await getReceipt(req.params.id as string) });
  }),
);

// folio:void, not a new receipt:void key — same reuse-rather-than-widen
// decision already made for the schema (spec.md §13 decision 13 build
// plan): voiding a receipt is the same class of action as voiding a
// folio charge, gated the same way.
billingRouter.post(
  '/receipts/:id/void',
  requirePermission('folio:void'),
  asyncHandler(async (req, res) => {
    const body = voidReceiptSchema.parse(req.body);
    const receipt = await voidReceipt(req.params.id as string, body, { id: req.authUser!.id });
    res.status(200).json({ receipt });
  }),
);

billingRouter.post(
  '/receipts/:id/reissue',
  requirePermission('folio:void'),
  requirePermission('receipt:issue'),
  asyncHandler(async (req, res) => {
    const body = reissueReceiptSchema.parse(req.body);
    res.status(201).json({ receipt: await reissueReceipt(req.params.id as string, body, { id: req.authUser!.id }) });
  }),
);

// Exclusive bookings (spec.md §13 decision 78).
billingRouter.post(
  '/bookings/:bookingId/exclusive/charges',
  requirePermission('folio:charge'),
  asyncHandler(async (req, res) => {
    res.status(201).json(await chargeExclusive(req.params.bookingId as string, { id: req.authUser!.id }));
  }),
);

billingRouter.delete(
  '/bookings/:bookingId/exclusive/charges',
  requirePermission('folio:void'),
  asyncHandler(async (req, res) => {
    await revertExclusive(req.params.bookingId as string, { id: req.authUser!.id });
    res.status(204).end();
  }),
);

billingRouter.patch(
  '/bookings/:bookingId/exclusive/nights/:date',
  requirePermission('folio:charge'),
  asyncHandler(async (req, res) => {
    const { bookingId, date } = nightParamsSchema.omit({ bookingUnitId: true }).parse(req.params);
    await setExclusiveNight(bookingId, date, setNightRateSchema.parse(req.body), { id: req.authUser!.id });
    res.status(204).end();
  }),
);

billingRouter.patch(
  '/bookings/:bookingId/exclusive/checkout-date',
  requirePermission('folio:charge'),
  asyncHandler(async (req, res) => {
    const body = changeCheckoutDateSchema.parse(req.body);
    const { notices, outcome } = await changeExclusiveCheckout(req.params.bookingId as string, body.checkOutDate, body.confirm, { id: req.authUser!.id });
    res.status(200).json({ roomChargeNotices: notices, outcome });
  }),
);

billingRouter.patch(
  '/bookings/:bookingId/exclusive/guests',
  requirePermission('folio:charge'),
  asyncHandler(async (req, res) => {
    const body = exclusiveChangeSchema.parse(req.body);
    res.status(200).json(await changeExclusiveGuests(req.params.bookingId as string, body, { id: req.authUser!.id }));
  }),
);

billingRouter.delete(
  '/bookings/:bookingId/room-charges',
  requirePermission('folio:void'),
  asyncHandler(async (req, res) => {
    res.status(200).json(await revertAllRoomCharges(req.params.bookingId as string));
  }),
);
