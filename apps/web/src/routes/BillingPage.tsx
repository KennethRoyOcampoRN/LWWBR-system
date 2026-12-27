import {
  CHARGE_TYPE_KEYS,
  CHARGE_TYPE_LABELS,
  FOLIO_CHARGE_SOURCE_KEYS,
  FOLIO_CHARGE_SOURCE_LABELS,
  isBookableUnitKind,
  PAYMENT_METHOD_KEYS,
  PAYMENT_METHOD_LABELS,
  RECEIPT_DEDUCTION_TYPE_KEYS,
  RECEIPT_DEDUCTION_TYPE_LABELS,
  type BookingStatusKey,
  type ChargeTypeKey,
  type GuestContact,
  type FolioChargeSourceKey,
  type PaymentKindKey,
  type PaymentMethodKey,
  type PaymentStatusKey,
  type RatePlanKindKey,
  type ReceiptDeductionTypeKey,
} from '@lwwbr/shared';
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { ActionResultMessage, type ActionResult } from '../components/ActionResult.js';
import { BookingProgress, type ProgressKey } from '../components/BookingProgress.js';
import { Button } from '../components/Button.js';
import { Card, Section } from '../components/Card.js';
import { DataTable, type DataTableColumn } from '../components/DataTable.js';
import { EmptyState } from '../components/EmptyState.js';
import { ExclusivePrompt, exclusiveQuestion, NO_ANSWER, type ExclusiveAnswer, type ExclusiveQuestion } from '../components/ExclusivePrompt.js';
import { ExclusiveRooms, type ExclusiveView } from '../components/ExclusiveRooms.js';
import { Field, INPUT_CLASSES } from '../components/Field.js';
import { ChangeCheckoutDate, checkOutText, formatPeso, roomChargeStatus, RoomNights, type RoomNightsView } from '../components/RoomNights.js';
import { GuestContactLines, useGuestContact } from '../components/GuestContact.js';
import { PageHeader } from '../components/PageHeader.js';
import { OpenedForm, PanelButton } from '../components/PanelButton.js';
import { PaymentKindPicker, PaymentKindTag } from '../components/PaymentKind.js';
import { describeVoidCost, OutOfDateNotice, ReissueConfirm, VoidCostNotice, type ReceiptOutOfDate, type ReissueProposal, type VoidCost } from '../components/ReissueReceipt.js';
import { DeleteBooking } from '../components/DeleteBooking.js';
import { isReasonGiven, NO_REASON_YET, VoidReason } from '../components/VoidReason.js';
import { StatusBadge } from '../components/StatusBadge.js';
import { CAPTION, NUMERIC_HERO } from '../components/typography.js';
import { useAuth } from '../context/AuthContext.js';
import { api, ApiRequestError } from '../lib/api.js';
import { BOOKING_STATUS_BADGE_VARIANT, BOOKING_STATUS_LABELS } from '../lib/bookingStyle.js';

interface DraftDeduction {
  type: ReceiptDeductionTypeKey;
  label: string;
  amount: number;
}

interface ComputedLine {
  description: string;
  qty: number;
  unitPrice: number;
  amount: number;
  // Spec.md §13 decision 25 (2026-11-14): which FolioCharge this line
  // came from — already returned by the API (gatherReceiptLines sets
  // it on every line), just not previously typed here. Lets a receipt
  // card cross-reference `folioCharges` to mark a line "Voided" if the
  // charge behind it has since been voided (only possible via Manage
  // Rooms' "Revert", which can void an already-receipted ROOM charge —
  // the charges-list Void action this used to also cover is gone).
  sourceChargeId: string | null;
}

interface ComputedDeduction extends DraftDeduction {
  amount: number;
  // Spec.md §13 decision 26 (2026-11-15): when this deduction is a
  // server-derived DOWNPAYMENT, when the payment behind it was taken
  // — undefined/null for a cashier-typed deduction, which has no
  // payment to date. "Payment received (Cash)" alone doesn't say when.
  // Optional (not just nullable) so the local draft array — which is
  // DraftDeduction, never actually a ComputedDeduction, and has no
  // server round-trip to supply this — still satisfies the type when
  // read by the same deductionColumns/DataTable the server-sourced
  // rows above also use.
  paymentSubmittedAt?: string | null;
}

// Spec.md §13 decision 26 (2026-11-15): unapplied payment credit —
// shown so the cashier can see it before any of it is drawn on, not
// after. Always present when credit exists, regardless of whether
// `applyAvailableCredit` actually drew on any of it this time.
interface AvailableCredit {
  paymentId: string;
  method: PaymentMethodKey;
  amount: number;
  submittedAt: string;
}

interface ResortHeader {
  name: string;
  address: string;
  cellNo: string | null;
  contactNo: string | null;
  website: string | null;
  facebookUrl: string | null;
  // The resort's standard times, "HH:mm". Printed text, not when this
  // guest arrived or left (decision 64).
  checkInTime: string | null;
  checkOutTime: string | null;
  logo: { url: string } | null;
}

interface GuestBlock extends GuestContact {
  name: string;
}

interface PreviewResponse {
  resort: ResortHeader;
  guest: GuestBlock;
  // The booking's own stay, as Manila calendar dates.
  stay: { checkInDate: string | null; checkOutDate: string | null; nightsOfStay: number | null; nightsNotHeld: string[] };
  lines: ComputedLine[];
  deductions: ComputedDeduction[];
  grandTotal: number;
  totalDeductions: number;
  totalAmountDue: number;
  // Spec.md §13 decision 18 (2026-11-06): the whole-account running
  // balance — a layout addition the client's own sample receipt
  // doesn't have.
  outstandingBalance: number;
  // Spec.md §13 decision 23 (2026-11-14): the cashier screen's totals
  // bridge (Charges, less payments, less discounts, equals Amount
  // due) — all four computed server-side, in `previewReceipt`, from
  // the exact same `computeFolioBalance` call that produces
  // `outstandingBalance`. The frontend used to re-derive these by
  // summing `folioCharges`/`payments`/`deductions` itself, which let
  // the bridge agree with the hero while both silently disagreed with
  // the server — the one figure that actually prints and persists.
  // There is now exactly one implementation of this arithmetic.
  chargesTotal: number;
  paymentsTotal: number;
  discountsTotal: number;
  // Typed discounts left out of the totals above because there are no
  // charges yet for them to come off.
  unappliedDiscounts: number;
  // Recorded, but waiting for a manager to verify before it counts.
  pendingPaymentsTotal: number;
  refundsTotal: number;
  // Unlike pendingPaymentsTotal, already counted in the balance
  // (decision 61). Not part of refundsTotal.
  pendingRefundsTotal: number;
  amountDue: number;
  // Why this draft can't be issued as a receipt yet.
  issueBlocker: { code: string; message: string } | null;
  // Spec.md §13 decision 25 (2026-11-14): display-only — what a receipt
  // would be numbered if issued right now, computed server-side from
  // booking.referenceNo (peekNextBillingNumber). No cashier input
  // exists for this anymore; typing it was always transcribing a value
  // the system already held.
  billingNumberPreview: string;
  // Spec.md §13 decision 26 (2026-11-15): see AvailableCredit's own
  // comment.
  availableCredit: AvailableCredit[];
}

interface IssuedReceipt extends PreviewResponse {
  id: string;
  billingNumberFull: string;
  status: string;
  issuedAt: string;
  // Fixed when the receipt was issued; null on older receipts.
  checkInDate: string | null;
  checkOutDate: string | null;
  nightsOfStay: number | null;
  // Nights inside the stay when no room was held.
  nightsNotHeld: string[];
  preparedByName: string;
  // Only in the booking's list: whether it still says what the guest paid.
  outOfDate?: ReceiptOutOfDate | null;
  voidCost?: VoidCost | null;
}

interface BookingUnitRow {
  id: string;
  unitId: string;
  releasedAt: string | null;
  // Added 2026-11-06 (item 2's fix): presence/absence decides whether
  // this room still needs a cashier-supplied checkout date before it
  // can be priced — null only for a walk-up room never yet billed, or
  // one newly added via addUnitToBooking.
  occupiedTo: string | null;
  unit: { id: string; code: string; name: string; status: string; unitTypeName: string };
  // Spec.md §13 decision 38 (2026-11-19, built 2026-11-26): this room's
  // own guest count, null when never recorded — cashier-editable via
  // PATCH .../units/:bookingUnitId/pax (setPax below).
  pax: number | null;
}

// Spec.md §13 decision 53 (2026-12-21): a plan is never hidden from the
// picker for lacking coverage — annotated instead, since it may still
// be right for some of a multi-room booking's rooms. uncoveredUnits
// lists which assigned rooms this plan has no rate for; empty means
// fully covered.
interface RatePlanOption {
  id: string;
  name: string;
  kind?: RatePlanKindKey;
  uncoveredUnits: { unitCode: string; unitTypeName: string }[];
}

interface RoomChargeNotice {
  unitCode: string;
  message: string;
}

interface PlanSwitchChange {
  bookingUnitId: string;
  unitCode: string;
  oldAmount: number;
  newAmount: number;
  newlyCharged: boolean;
}

interface BookingDetail {
  id: string;
  referenceNo: string;
  guestName: string;
  status: BookingStatusKey;
  units: BookingUnitRow[];
  // Spec.md §13 decision 53 (2026-12-21): the booking's own stored
  // plan — one plan for the whole stay, set at creation and changed
  // only through switchBookingRatePlan (PATCH .../rate-plan), never a
  // browser-only selection. Null for a booking created before this
  // column existed, or billed with no plan chosen yet.
  ratePlanId: string | null;
}

// Spec.md §13 decision 17 (2026-11-06): one audit row per override event
// on a FolioCharge. The earliest row's previousAmount is the "original"
// shown in the UI; see overriddenBadge below.
interface FolioChargeOverrideRow {
  id: string;
  previousUnitPrice: number;
  previousAmount: number;
  newUnitPrice: number;
  newAmount: number;
  reason: string;
  releasedToPlan: boolean;
  overriddenAt: string;
}

interface FolioChargeRow {
  id: string;
  bookingId: string;
  source: FolioChargeSourceKey;
  // For ROOM, the BookingUnit id this charge was priced against — same
  // field postFolioChargeSchema's own sourceId already carries. Added
  // 2026-11-06 (client's 2nd round) so the Rooms section can tell
  // "already posted" from "not yet charged" per room, rather than
  // leaving double-posting to the cashier's own memory.
  sourceId: string | null;
  chargeType: ChargeTypeKey;
  // Spec.md §13 decision 38 (2026-11-19, built 2026-11-26): null on the
  // room's own charge; set to that charge's id on the paired extra-
  // person line. This is what tells the two apart now that a room's
  // "already charged" lookup can no longer assume .find() finds the
  // only charge on that assignment — see postedCharge below.
  parentChargeId: string | null;
  description: string;
  qty: number;
  unitPrice: number;
  amount: number;
  status: string;
  overrides: FolioChargeOverrideRow[];
  // Spec.md §13 decision 21 (2026-11-06): true once some non-voided
  // receipt already references this charge — the fact that decides
  // Delete (never receipted, no reason needed) vs. Void (receipted,
  // visible and reasoned) automatically, per the client's own "the
  // purpose of delete is for errors, don't make it hard to delete
  // errors."
  hasBeenReceipted: boolean;
}

// Overridden now, not ever: the newest row may be the one that returned
// the charge to its plan.
function isManuallyPriced(charge: FolioChargeRow): boolean {
  const latest = charge.overrides?.at(-1);
  return latest !== undefined && !latest.releasedToPlan;
}

interface RoomMoveProposal {
  from: { unitCode: string; oldNights: number | null; newNights: number; oldAmount: number; newAmount: number };
  to: { unitCode: string; nights: number | null; amount: number | null };
  isDayTour: boolean;
  oldTotal: number;
  newTotal: number;
  notes: string[];
}

function nightCount(n: number): string {
  return `${n} night${n === 1 ? '' : 's'}`;
}

interface UnsettledFnbCharge {
  fnbOrderId: string;
  referenceNo: string;
  bookingId: string;
  unit: { id: string; code: string; name: string };
  subtotal: number;
  createdAt: string;
}

// Spec.md §13 decision 19 (2026-11-06): what the Payments section
// lists. submittedBy is joined server-side for its fullName — the
// cashier sees who recorded it, not a raw user id.
interface PaymentRow {
  id: string;
  amount: number;
  method: PaymentMethodKey;
  kind: PaymentKindKey;
  referenceNo: string | null;
  status: PaymentStatusKey;
  submittedAt: string;
  submittedBy: { fullName: string };
}

interface ReadyUnit {
  id: string;
  code: string;
  name: string;
  type: string;
  status: string;
}

// Spec.md §13 decision 25 (2026-11-14): one fewer than decision 23 had
// — Print Receipt is gone as a toggle (issuing now lives directly in
// the "Next receipt" panel, which *is* the next receipt) and Past
// Receipts is gone entirely (the right-hand receipts stack is always
// on screen, never behind a click). Still one key, not five booleans,
// for the same reason as before: opening one replaces the slot below
// the button bar rather than stacking.
type RightPanelKey = 'addCharge' | 'addDiscount' | 'manageRooms' | 'stayDates' | 'paymentHistory';

const PANELS: [RightPanelKey, string][] = [
  ['addCharge', 'Add charge'],
  ['addDiscount', 'Add discount'],
  ['manageRooms', 'Manage rooms'],
  ['stayDates', 'Dates on receipt'],
  ['paymentHistory', 'Payment history'],
];

// Non-ROOM sources only — a ROOM charge is always posted per-room, from
// the Rooms section's own "Post room charge" action, never from this
// generic form (postFolioChargeSchema itself rejects a client-submitted
// unitPrice/qty for ROOM — see billing/service.ts's own comment).
const NON_ROOM_SOURCE_KEYS = FOLIO_CHARGE_SOURCE_KEYS.filter((k) => k !== 'ROOM' && k !== 'EXCLUSIVE');

// Spec.md §13 decision 18 (2026-11-06): DOWNPAYMENT is now server-
// derived from recorded payments, not cashier-typed — the API rejects
// one with a 422 (receiptDeductionInputSchema), so it's dropped from
// this form's own type choices rather than left in to fail on submit.
const CASHIER_DEDUCTION_TYPE_KEYS = RECEIPT_DEDUCTION_TYPE_KEYS.filter((k) => k !== 'DOWNPAYMENT');

const EMPTY_CHARGE_FORM = { source: NON_ROOM_SOURCE_KEYS[0] as FolioChargeSourceKey, description: '', qty: '1', unitPrice: '' };
const EMPTY_DEDUCTION_FORM = { type: CASHIER_DEDUCTION_TYPE_KEYS[0] as ReceiptDeductionTypeKey, label: '', amount: '' };
// A date input's value; undefined when the cashier hasn't touched it.
function typedDate(value: string | undefined): string | null | undefined {
  return value === undefined ? undefined : value ? new Date(value).toISOString() : null;
}

function nightsBetween(from: string, to: string): string {
  if (!from || !to || to < from) return '';
  return String(Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000));
}

const EMPTY_PAYMENT_FORM = { amount: '', method: 'CASH' as PaymentMethodKey, kind: 'DOWNPAYMENT' as PaymentKindKey, referenceNo: '' };

function RoomMoveSummary({ proposal: { from, to, isDayTour, oldTotal, newTotal, notes } }: { proposal: RoomMoveProposal }) {
  return (
    <>
      <p className="font-medium">This move changes the bill</p>
      <ul className="flex flex-col gap-1">
        <li>
          <span className="font-medium">{from.unitCode}:</span>{' '}
          {isDayTour
            ? `day tour charge removed, ${formatPeso(from.oldAmount)} → ${formatPeso(from.newAmount)}`
            : from.oldNights === null
              ? `${nightCount(from.newNights)}, ${formatPeso(from.newAmount)} (not charged until now)`
              : `${nightCount(from.oldNights)} → ${nightCount(from.newNights)}, ${formatPeso(from.oldAmount)} → ${formatPeso(from.newAmount)}`}
        </li>
        <li>
          <span className="font-medium">{to.unitCode}:</span>{' '}
          {to.amount === null ? 'not charged yet' : `${to.nights === null ? 'day tour' : nightCount(to.nights)}, ${formatPeso(to.amount)}`}
        </li>
        <li className="font-medium">
          Room total: {formatPeso(oldTotal)} → {formatPeso(newTotal)}
        </li>
      </ul>
      {notes.map((note) => (
        <p key={note} className="text-xs text-ink-secondary">
          {note}
        </p>
      ))}
    </>
  );
}

// Re-plan, spec.md §13 decision 16, Stage C (2026-11-05): rebuilt around
// the running folio rather than a client-typed receipt draft.
// `receiptDraftSchema`/`issueReceiptSchema` no longer accept a `lines`
// array at all — both `previewReceipt` and `issueReceipt` build it
// themselves from the booking's own posted `FolioCharge` rows (gathered
// across every sibling booking sharing the external ID). This page's
// own folio table is read-only for exactly that reason: the cashier
// posts charges (room, F&B pull-in, other), and the receipt preview
// reflects whatever's actually been posted, not a separate draft that
// could drift from it. Reached either from UnitsPage's own "Bill guest"
// link on a booking row, or from the Cashier nav item's own picker/
// new-pre-arrival-booking flow (CashierPage.tsx).
export function BillingPage() {
  const { bookingId } = useParams<{ bookingId: string }>();
  const navigate = useNavigate();
  const { user } = useAuth();

  const [booking, setBooking] = useState<BookingDetail | 'loading' | 'error'>('loading');
  // Spec.md §13 decision 53 (2026-12-21): derived from the booking
  // itself, not its own state — the server's Booking.ratePlanId is the
  // single source of truth now, so there is nothing here to keep in
  // sync. Reading it this way means a refetch after switchRatePlan
  // (below) updates this automatically, with no separate setState call
  // that could drift from what the server actually recorded.
  const selectedRatePlanId = booking !== 'loading' && booking !== 'error' ? booking.ratePlanId : null;
  // Spec.md §13 decision 25 (2026-11-14): "current charges" means
  // exactly !hasBeenReceipted && status !== 'VOIDED'. Decision 27
  // (2026-11-15) removed per-charge void outright — a VOIDED status on
  // a FolioCharge is now historical only, never written by any live
  // path (Manage Rooms' "Revert" deletes a never-receipted charge the
  // same way the Charges list's own Delete action does; a receipted
  // one is corrected only by voiding its receipt).
  const [folioCharges, setFolioCharges] = useState<FolioChargeRow[]>([]);
  const [unsettledFnb, setUnsettledFnb] = useState<UnsettledFnbCharge[]>([]);
  const [readyUnits, setReadyUnits] = useState<ReadyUnit[]>([]);
  const [preview, setPreview] = useState<PreviewResponse | 'loading' | 'error'>('loading');
  const [deductions, setDeductions] = useState<DraftDeduction[]>([]);
  const [deductionForm, setDeductionForm] = useState(EMPTY_DEDUCTION_FORM);
  const [chargeForm, setChargeForm] = useState(EMPTY_CHARGE_FORM);
  const [postingCharge, setPostingCharge] = useState(false);
  // Spec.md §13 decision 17: cashier-editable amounts. Keyed by charge
  // id so only one row's override form is open at a time, same shape as
  // showReasonFor's own single-open-form pattern below.
  const [overridingChargeId, setOverridingChargeId] = useState<string | null>(null);
  const [overrideUnitPrice, setOverrideUnitPrice] = useState('');
  const [overrideReason, setOverrideReason] = useState('');
  const [overriding, setOverriding] = useState(false);
  // No reason is asked for: nothing is saved until the receipt is issued.
  const [editingDeductionIndex, setEditingDeductionIndex] = useState<number | null>(null);
  const [editDeductionLabel, setEditDeductionLabel] = useState('');
  const [editDeductionAmount, setEditDeductionAmount] = useState('');
  // Spec.md §13 decision 19: the Payments section — record a payment,
  // list what's already recorded, and distinguish CASH (effective
  // immediately) from everything else (awaits payment:verify).
  const [payments, setPayments] = useState<PaymentRow[]>([]);
  const [paymentForm, setPaymentForm] = useState(EMPTY_PAYMENT_FORM);
  const [postingPayment, setPostingPayment] = useState(false);
  const [paymentError, setPaymentError] = useState<string | null>(null);
  const [recordedPayment, setRecordedPayment] = useState<{ amount: number; method: PaymentMethodKey; kind: PaymentKindKey } | null>(null);
  // The server's numbers for a refund bigger than the guest's credit,
  // waiting for the cashier to confirm.
  const [refundWarning, setRefundWarning] = useState<string | null>(null);
  // Spec.md §13 decision 20: past receipts for this booking, and the
  // void action — same confirm-dialog-with-required-reason shape as
  // every other void/revert in this file.
  const [receipts, setReceipts] = useState<IssuedReceipt[]>([]);
  const [voidingReceiptId, setVoidingReceiptId] = useState<string | null>(null);
  const [voidAnswer, setVoidAnswer] = useState(NO_REASON_YET);
  const [voidingReceipt, setVoidingReceipt] = useState(false);
  // What the server says the replacement for an out-of-date receipt will show.
  const [reissuing, setReissuing] = useState<{ id: string; proposal: ReissueProposal } | null>(null);
  const [isReissuing, setIsReissuing] = useState(false);
  const [replacedNumber, setReplacedNumber] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const [resolveReason, setResolveReason] = useState('');
  const [isMarkingNoShow, setIsMarkingNoShow] = useState(false);
  const [isDeletingBooking, setIsDeletingBooking] = useState(false);
  const [deletingPayment, setDeletingPayment] = useState<{ payment: PaymentRow; answer: typeof NO_REASON_YET; busy: boolean } | null>(null);
  const [movingFromUnitId, setMovingFromUnitId] = useState<string | null>(null);
  const [moveToUnitId, setMoveToUnitId] = useState('');
  // The server's answer to a move it won't make unasked: the split it
  // proposes, or a receipt that stops it splitting at all.
  const [pendingMove, setPendingMove] = useState<
    { kind: 'split'; proposal: RoomMoveProposal } | { kind: 'receipted'; message: string } | null
  >(null);
  const [addUnitId, setAddUnitId] = useState('');
  const [addUnitPax, setAddUnitPax] = useState('');
  const [addUnitChargeType, setAddUnitChargeType] = useState<ChargeTypeKey | null>(null);
  const [roomNightsError, setRoomNightsError] = useState<string | null>(null);
  // Every action on this page ends in one of these two, beside its own
  // button (decision 73).
  const [result, setResult] = useState<ActionResult | null>(null);
  const say = (at: string, text: string) => setResult({ at, ok: true, text });
  const refuse = (at: string, err: unknown, what: string) =>
    setResult({
      at,
      ok: false,
      text: err instanceof ApiRequestError ? err.message : `${what} The server could not be reached, so check whether it went through before trying again.`,
    });
  const incomplete = (at: string, text: string) => setResult({ at, ok: false, text });
  const resultAt = (at: string) => <ActionResultMessage result={result} at={at} />;
  const roomOf = (bookingUnitId: string) => (booking === 'loading' || booking === 'error' ? undefined : booking.units.find((u) => u.id === bookingUnitId));
  const atRoom = (bookingUnitId: string) => `room:${roomOf(bookingUnitId)?.unitId}`;
  const [roomActionBusy, setRoomActionBusy] = useState(false);
  // Item 2's fix: a walk-up room (occupiedTo still null — never
  // priced) needs the cashier to supply a checkout date before it can
  // be charged. Keyed by BookingUnit id, one per room row.
  const [roomCheckOutDates, setRoomCheckOutDates] = useState<Record<string, string>>({});

  // Spec.md §13 decision 53 (2026-12-21): the rate plan picker. One
  // plan for the whole booking, not per room — "the rates of every room
  // selected will automatically change based on the rate plan selected"
  // (the client's own requirement) — stored on Booking.ratePlanId now,
  // not browser state, so it's a real recorded fact the moment a
  // booking is made (CashierPage.tsx's own picker) and the one thing
  // every device billing this booking agrees on. Rendered prominently
  // near the header's own "Amount due," per the client's own words —
  // "very noteworthy which is selected on the top" — not tucked inside
  // Manage rooms, which only consumes the selection.
  const [ratePlanOptions, setRatePlanOptions] = useState<RatePlanOption[]>([]);
  const [suggestedRatePlanId, setSuggestedRatePlanId] = useState<string | null>(null);
  const [ratePlanLoadError, setRatePlanLoadError] = useState<string | null>(null);
  // Spec.md §13 decision 53: changing the plan is a real server call
  // (switchBookingRatePlan), not a local setState — it re-prices every
  // live room's unreceipted charge atomically, or refuses outright. See
  // switchRatePlan below.
  const [switchingPlan, setSwitchingPlan] = useState(false);
  const [planSwitchError, setPlanSwitchError] = useState<string | null>(null);
  // Switching to an exclusive plan asks for guests and names anyone else in
  // the resort first.
  const [planSwitchQuestion, setPlanSwitchQuestion] = useState<{ ratePlanId: string; allNights: boolean; question: ExclusiveQuestion } | null>(null);
  const [planSwitchSummary, setPlanSwitchSummary] = useState<{
    ratePlanName: string;
    oldTotal: number;
    newTotal: number;
    changes: PlanSwitchChange[];
    planNights: number;
    totalNights: number;
  } | null>(null);
  // What the server couldn't charge, or charged differently than the
  // cashier may expect, after creating the booking (handed over by
  // CashierPage), adding a room, or switching plans.
  const location = useLocation();
  const [roomChargeNotices, setRoomChargeNotices] = useState<RoomChargeNotice[]>(
    () => (location.state as { roomChargeNotices?: RoomChargeNotice[] } | null)?.roomChargeNotices ?? [],
  );
  useEffect(() => {
    // Router state survives a reload; these notices describe one moment.
    if (location.state) navigate(location.pathname, { replace: true, state: null });
  }, [location, navigate]);
  // Spec.md §13 decision 31 (2026-11-16): the Rooms-section rate-
  // visibility fix — rate/nights/amount for the currently selected
  // plan, per room, fetched from the same pricing function a real
  // charge uses (GET .../rate-plans/price), never computed client-side.
  const [roomPricePreviews, setRoomPricePreviews] = useState<
    Record<
      string,
      | { status: 'loading' }
      | { status: 'error'; message: string }
      | {
          status: 'ok';
          // The exact lines a real charge would post, one per rate.
          lines: { description: string; qty: number; unitPrice: number; amount: number }[];
          total: number;
          warning: string | null;
        }
    >
  >({});
  // Null until loaded, so a room is never called uncharged on a guess.
  const [roomNights, setRoomNights] = useState<RoomNightsView[] | null>(null);
  // Set while the booking has the whole resort (decision 80).
  const [exclusive, setExclusive] = useState<ExclusiveView | null>(null);
  const [changingCheckoutFor, setChangingCheckoutFor] = useState<string | null>(null);
  const nightsOf = (bookingUnitId: string) => roomNights?.find((r) => r.bookingUnitId === bookingUnitId);
  // Spec.md §13 decision 38: per room, "Overnight" (default) or "Day
  // tour" — the cashier's own explicit choice, never inferred from
  // dates. Submitted with both the preview request and the real charge.
  const [roomChargeTypes, setRoomChargeTypes] = useState<Record<string, ChargeTypeKey>>({});
  // Spec.md §13 decision 29: the client's own concern — a three-room
  // booking drifting across plans unnoticed. Set when postRoomCharge's
  // own POST 409s RATE_PLAN_MISMATCH; confirming retries the same call
  // with confirmRatePlanMismatch: true.
  const [pendingRatePlanMismatch, setPendingRatePlanMismatch] = useState<{ bookingUnitId: string; checkOutDate?: string; message: string } | null>(
    null,
  );

  // Spec.md §13 decision 25 (2026-11-14): no more billingNumberTyped —
  // the billing number is display-only now (previewData.
  // billingNumberPreview), never a cashier input. preparedByName still
  // is one, just pre-filled from the signed-in user rather than blank.
  const [preparedByName, setPreparedByName] = useState(user?.fullName ?? '');
  const guestContact = useGuestContact(bookingId);
  // Only what the cashier typed over the booking's own stay. Anything not
  // typed keeps following the booking, so extending a stay can't leave an
  // old date on the receipt.
  const [stayEdit, setStayEdit] = useState<{ checkIn?: string; checkOut?: string; nights?: string }>({});

  const [previewing, setPreviewing] = useState(false);
  // Set when the last refresh failed: the figures in `preview` are from
  // before whatever just happened, so no money amount from it is shown.
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const latestPreview = useRef(0);
  // A list that failed to reload keeps what it had and says so. Emptying
  // it would read as "that payment was never recorded".
  const [paymentsStale, setPaymentsStale] = useState(false);
  const [chargesStale, setChargesStale] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const [issueError, setIssueError] = useState<string | null>(null);
  const [issuedReceipt, setIssuedReceipt] = useState<IssuedReceipt | null>(null);
  // Spec.md §13 decision 20: true only when issuedReceipt was loaded via
  // the Past Receipts table's "View" action, never when it's the result
  // of actually issuing one — see IssuedReceiptView's own comment.
  const [viewedPastReceipt, setViewedPastReceipt] = useState(false);

  // Spec.md §13 decision 23 (2026-11-14): the right column's single
  // open panel — see RightPanelKey's own comment. Take Payment is not
  // one of these; it renders unconditionally at the top of the right
  // column, since it's the main job, not an exception.
  const [rightPanel, setRightPanel] = useState<RightPanelKey | null>(null);

  // Spec.md §13 decision 26 (2026-11-15): the client's own finding —
  // a derived DOWNPAYMENT deduction applied with no cashier action and
  // no announcement is "alarming rather than convenient" at a counter
  // with a guest present. Defaults true (the exact pre-decision-26
  // behavior — cash effective on record, decision 18's own point,
  // still holds), but it's now a visible, reversible checkbox rather
  // than something that just happens. Toggling it re-runs the preview
  // so the draw/deduction actually appears or disappears live.
  const [applyAvailableCredit, setApplyAvailableCredit] = useState(true);

  // Spec.md §13 decision 52 (2026-12-21), client testing: "Amount due
  // ₱0.00" read as a settled bill rather than as "nothing posted yet" —
  // the room charge isn't automatic, it's posted by hand from Manage
  // rooms, and the summary said nothing about that gap. roomRefs/
  // highlightedRoomId exist only to make the summary's own "N room(s)
  // not yet charged" notice (below) a real jump-to-it link rather than
  // information the cashier still has to go hunting for — clicking it
  // opens Manage rooms and both scrolls to and briefly highlights the
  // specific room's own row.
  const panelBar = useRef<HTMLDivElement>(null);
  const paymentAmount = useRef<HTMLInputElement>(null);
  const nextReceipt = useRef<HTMLDivElement>(null);
  const receiptRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const roomRefs = useRef<Record<string, HTMLLIElement | null>>({});
  const [highlightedRoomId, setHighlightedRoomId] = useState<string | null>(null);

  const bookedStay = preview === 'loading' || preview === 'error' ? null : preview.stay;
  const stay = { checkIn: stayEdit.checkIn ?? bookedStay?.checkInDate ?? '', checkOut: stayEdit.checkOut ?? bookedStay?.checkOutDate ?? '', nights: '' };
  // Changing a date recounts the nights, until the nights are typed too.
  stay.nights =
    stayEdit.nights ??
    (stayEdit.checkIn === undefined && stayEdit.checkOut === undefined
      ? String(bookedStay?.nightsOfStay ?? '')
      : nightsBetween(stay.checkIn, stay.checkOut));

  function draftBody() {
    return {
      guestContact: guestContact.typed ?? undefined,
      // Left out unless typed; the server then uses the booking's stay.
      checkInDate: typedDate(stayEdit.checkIn),
      checkOutDate: typedDate(stayEdit.checkOut),
      nightsOfStay: Object.keys(stayEdit).length === 0 ? undefined : stay.nights === '' ? null : Number(stay.nights),
      preparedByName: preparedByName.trim(),
      deductions,
      applyAvailableCredit,
    };
  }

  // Spec.md §13 decision 26 (2026-11-15): `overrides` lets the
  // "Apply available credit" checkbox's own onChange hand in the new
  // value directly — setApplyAvailableCredit's update isn't visible to
  // draftBody()'s closure until the next render, so without this the
  // very next preview call would still send the stale, pre-click value.
  function runPreview(overrides?: Partial<ReturnType<typeof draftBody>>) {
    // Any payment, charge or refund can put a receipt out of date.
    refetchReceipts();
    if (!bookingId) return Promise.resolve();
    // Only the newest request may set the figures: an older one answering
    // late would put back totals from before the last action.
    const request = ++latestPreview.current;
    const isLatest = () => request === latestPreview.current;
    setPreviewing(true);
    setIssueError(null);
    return api
      .post<PreviewResponse>(`/bookings/${bookingId}/receipts/preview`, { ...draftBody(), ...overrides })
      .then((res) => {
        if (!isLatest()) return;
        setPreview(res);
        setSummaryError(null);
        guestContact.prefill(res.guest);
      })
      .catch((err) => {
        if (!isLatest()) return;
        setSummaryError(err instanceof ApiRequestError ? err.message : 'The server could not be reached.');
        setPreview((current) => (current === 'loading' ? 'error' : current));
      })
      .finally(() => {
        if (isLatest()) setPreviewing(false);
      });
  }

  function refetchFolio() {
    if (!bookingId) return;
    api
      .get<{ folioCharges: FolioChargeRow[] }>(`/bookings/${bookingId}/folio-charges`)
      .then((res) => {
        setFolioCharges(res.folioCharges);
        setChargesStale(false);
      })
      .catch(() => setChargesStale(true));
    api
      .get<{ rooms: RoomNightsView[]; exclusive?: ExclusiveView | null }>(`/bookings/${bookingId}/room-nights`)
      .then((res) => {
        setRoomNights(res.rooms);
        setExclusive(res.exclusive ?? null);
        setRoomNightsError(null);
      })
      .catch((err) => setRoomNightsError(err instanceof ApiRequestError ? err.message : "Could not load the rooms' nights."));
    api
      .get<{ charges: UnsettledFnbCharge[] }>(`/bookings/${bookingId}/unsettled-fnb-charges`)
      .then((res) => setUnsettledFnb(res.charges))
      .catch(() => setUnsettledFnb([]));
  }

  // Spec.md §13 decision 19: refetched alongside the folio — a payment
  // recorded here is what moves the balance and surfaces as a derived
  // DOWNPAYMENT deduction, so the two always need to refresh together.
  function refetchPayments() {
    if (!bookingId) return;
    api
      .get<{ payments: PaymentRow[] }>(`/bookings/${bookingId}/payments`)
      .then((res) => {
        setPayments(res.payments);
        setPaymentsStale(false);
      })
      .catch(() => setPaymentsStale(true));
  }

  // Spec.md §13 decision 20: refetched alongside the folio — voiding a
  // receipt releases its charges back to be re-billed (decision 18's
  // incremental exclusion), so the two always need to refresh together.
  const latestReceipts = useRef(0);
  function refetchReceipts() {
    if (!bookingId) return;
    const request = ++latestReceipts.current;
    const show = (rows: IssuedReceipt[]) => request === latestReceipts.current && setReceipts(rows);
    api
      .get<{ receipts: IssuedReceipt[] }>(`/bookings/${bookingId}/receipts`)
      .then((res) => show(res.receipts))
      .catch(() => show([]));
  }

  function refetchBooking() {
    if (!bookingId) return;
    api
      .get<{ booking: BookingDetail }>(`/bookings/${bookingId}`)
      .then((res) => setBooking(res.booking))
      .catch(() => setBooking('error'));
  }

  useEffect(() => {
    refetchBooking();
    refetchFolio();
    refetchPayments();
    void runPreview();
    refetchReadyUnits();
    // Only on mount (keyed on bookingId) — every later recompute/refetch
    // is an explicit action (adding a charge, Refresh totals), not an
    // auto-refetch on every keystroke.
  }, [bookingId]);

  // Spec.md §13 decision 53 (2026-12-21): fetched once per booking —
  // every live room and its own coverage annotation, gathered server-
  // side now (billing/service.ts's listRatePlanOptionsForBooking), not
  // keyed off "whichever room happens to be first" any more. The
  // suggestion is shown as a hint (below the picker) rather than
  // silently applied: Booking.ratePlanId is a real recorded fact now,
  // not browser state, so nothing here may set it without going through
  // switchRatePlan — including the very first choice on a legacy
  // booking from before this column existed.
  const ratePlanOptionsFetchedOnce = useRef(false);
  useEffect(() => {
    if (!bookingId || booking === 'loading' || booking === 'error' || ratePlanOptionsFetchedOnce.current) return;
    ratePlanOptionsFetchedOnce.current = true;
    refetchRatePlanOptions();
  }, [bookingId, booking]);

  function refetchRatePlanOptions() {
    api
      .get<{ ratePlans: RatePlanOption[]; suggestedRatePlanId: string | null }>(`/bookings/${bookingId}/rate-plans`)
      .then((res) => {
        setRatePlanOptions(res.ratePlans);
        setSuggestedRatePlanId(res.suggestedRatePlanId);
      })
      .catch((err) => setRatePlanLoadError(err instanceof ApiRequestError ? err.message : 'Could not load rate plans.'));
  }

  function refetchReadyUnits() {
    api
      .get<{ units: ReadyUnit[] }>('/units')
      .then((res) => setReadyUnits(res.units.filter((u) => u.status === 'READY' && isBookableUnitKind(u.type))))
      .catch(() => setReadyUnits([]));
  }

  // Spec.md §13 decision 53: the one place Booking.ratePlanId ever
  // changes — switchBookingRatePlan re-prices every live room's
  // unreceipted charge atomically, or refuses outright and leaves
  // everything exactly as it was (both on the server; this just
  // surfaces whichever happened). Refetching booking/folioCharges is
  // what makes selectedRatePlanId (derived above) and the pricing
  // preview below pick up the switch — no separate setState for the
  // plan itself anywhere in this file.
  async function switchRatePlan(newRatePlanId: string, allNights = false, answer: ExclusiveAnswer = NO_ANSWER) {
    if (!bookingId) return;
    setSwitchingPlan(true);
    setResult(null);
    setPlanSwitchError(null);
    setPlanSwitchSummary(null);
    setRoomChargeNotices([]);
    try {
      const result = await api.patch<{
        ratePlanId: string;
        ratePlanName: string;
        oldTotal: number;
        newTotal: number;
        changes: PlanSwitchChange[];
        planNights: number;
        totalNights: number;
        notices: RoomChargeNotice[];
      }>(`/bookings/${bookingId}/rate-plan`, {
        ratePlanId: newRatePlanId,
        chargeTypes: roomChargeTypes,
        allNights,
        ...(answer === NO_ANSWER ? {} : { exclusiveGuests: answer.guests, bracket: answer.bracket, confirm: answer.confirm }),
      });
      setPlanSwitchQuestion(null);
      setPlanSwitchSummary({
        ratePlanName: result.ratePlanName,
        oldTotal: result.oldTotal,
        newTotal: result.newTotal,
        changes: result.changes,
        planNights: result.planNights,
        totalNights: result.totalNights,
      });
      setRoomChargeNotices(result.notices);
      refetchBooking();
      refetchFolio();
      void runPreview();
    } catch (err) {
      const question = exclusiveQuestion(err, answer);
      setPlanSwitchQuestion(question && { ratePlanId: newRatePlanId, allNights, question });
      if (question) return;
      setPlanSwitchError(err instanceof ApiRequestError ? err.message : 'Could not switch the rate plan.');
    } finally {
      setSwitchingPlan(false);
    }
  }

  // Spec.md §13 decision 31 (2026-11-16): the Rooms-section rate-
  // visibility fix — re-prices every not-yet-charged room whenever the
  // selected plan changes (or a walk-up room's checkout date is typed),
  // via the same pricing function a real charge uses.
  useEffect(() => {
    if (!bookingId || booking === 'loading' || booking === 'error' || !selectedRatePlanId || !roomNights) return;
    // Rooms in an exclusive booking have no price of their own.
    if (exclusive || ratePlanOptions.find((p) => p.id === selectedRatePlanId)?.kind === 'EXCLUSIVE') return;
    const activeUnitsForPricing = booking.units.filter((u) => !u.releasedAt);
    for (const bu of activeUnitsForPricing) {
      if (roomChargeStatus(roomNights.find((r) => r.bookingUnitId === bu.id)) !== 'none') continue;
      const chargeType = roomChargeTypes[bu.id] ?? 'OVERNIGHT';
      const checkOutDate = bu.occupiedTo ? undefined : roomCheckOutDates[bu.id];
      // A day tour never needs a checkout date — it skips night-count
      // resolution entirely — so the "nothing to price yet" guard below
      // only applies to an overnight stay.
      if (chargeType === 'OVERNIGHT' && !bu.occupiedTo && !checkOutDate) continue;
      setRoomPricePreviews((prev) => ({ ...prev, [bu.id]: { status: 'loading' } }));
      const params = new URLSearchParams({ bookingUnitId: bu.id, ratePlanId: selectedRatePlanId, chargeType });
      if (checkOutDate) params.set('checkOutDate', checkOutDate);
      api
        .get<{
          lines: { description: string; qty: number; unitPrice: number; amount: number }[];
          total: number;
          warning: string | null;
        }>(`/bookings/${bookingId}/rate-plans/price?${params}`)
        .then((res) => setRoomPricePreviews((prev) => ({ ...prev, [bu.id]: { status: 'ok', ...res } })))
        .catch((err) =>
          setRoomPricePreviews((prev) => ({
            ...prev,
            [bu.id]: { status: 'error', message: err instanceof ApiRequestError ? err.message : 'Could not price this room.' },
          })),
        );
    }
  }, [bookingId, booking, selectedRatePlanId, roomNights, roomCheckOutDates, roomChargeTypes, exclusive, ratePlanOptions]);

  // Spec.md §13 decision 38: PATCH .../units/:bookingUnitId/pax — the
  // guest-count correction, called on blur rather than on every
  // keystroke (same reasoning as roomCheckOutDates' own typed-then-
  // submitted shape) so a half-typed number never fires a request.
  async function setRoomPax(bookingUnitId: string, pax: number | null) {
    const room = roomOf(bookingUnitId);
    // Leaving the field without changing it is not an action.
    if (!bookingId || !room || pax === room.pax) return;
    setResult(null);
    try {
      await api.patch(`/bookings/${bookingId}/units/${bookingUnitId}/pax`, { pax });
      say(atRoom(bookingUnitId), pax === null ? `${room.unit.code}: guest count cleared.` : `${room.unit.code}: ${pax} guest${pax === 1 ? '' : 's'} saved.`);
      refetchBooking();
      refetchFolio();
    } catch (err) {
      refuse(atRoom(bookingUnitId), err, 'Could not save the guest count.');
    }
  }

  // Spec.md §13 decision 52 (2026-12-21): the summary card's "N room(s)
  // not yet charged" notice is a real jump-to-it link, not just a
  // count — opens Manage rooms (if it isn't already) and leaves it to
  // the effect below to scroll to and briefly highlight that room's own
  // row once it's in the DOM.
  function goToUnchargedRoom(bookingUnitId: string) {
    setRightPanel('manageRooms');
    setHighlightedRoomId(bookingUnitId);
  }

  // On a small screen the panel opens below the fold, which looked like
  // nothing had happened (decision 88). Not when jumping to one room: that
  // scrolls to the room itself.
  useEffect(() => {
    if (rightPanel && !highlightedRoomId) panelBar.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    // Only when a panel opens, not when a room's highlight fades.
  }, [rightPanel]);

  function goTo(part: ProgressKey, state: string) {
    if (part === 'room') {
      if (firstUnchargedRoom) return goToUnchargedRoom(firstUnchargedRoom.id);
      if (rightPanel === 'manageRooms') return panelBar.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
      return setRightPanel('manageRooms');
    }
    if (part === 'payment' && state === 'waiting') return setRightPanel('paymentHistory');
    if (part === 'payment') {
      paymentAmount.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      return paymentAmount.current?.focus({ preventScroll: true });
    }
    const old = receipts.find((r) => r.outOfDate);
    (old ? receiptRefs.current[old.id] : nextReceipt.current)?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }

  useEffect(() => {
    if (!highlightedRoomId || rightPanel !== 'manageRooms') return;
    const node = roomRefs.current[highlightedRoomId];
    node?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    const timer = setTimeout(() => setHighlightedRoomId(null), 2500);
    return () => clearTimeout(timer);
  }, [highlightedRoomId, rightPanel]);

  async function handlePostCharge() {
    if (!bookingId) return;
    const qty = Number(chargeForm.qty);
    const unitPrice = Number(chargeForm.unitPrice);
    if (!chargeForm.description.trim()) return incomplete('addCharge', 'Enter a description.');
    if (!Number.isInteger(qty) || qty < 1) return incomplete('addCharge', 'Enter a whole number of 1 or more for the quantity.');
    if (chargeForm.unitPrice === '' || !(unitPrice >= 0)) return incomplete('addCharge', 'Enter a price.');
    setPostingCharge(true);
    setResult(null);
    try {
      await api.post(`/bookings/${bookingId}/folio-charges`, {
        source: chargeForm.source,
        description: chargeForm.description.trim(),
        qty,
        unitPrice,
      });
      say('addCharge', `${chargeForm.description.trim()} added: ${qty} × ${formatPeso(unitPrice)} = ${formatPeso(qty * unitPrice)}.`);
      setChargeForm(EMPTY_CHARGE_FORM);
      refetchFolio();
      void runPreview();
    } catch (err) {
      refuse('addCharge', err, 'Could not add this charge.');
    } finally {
      setPostingCharge(false);
    }
  }

  // Spec.md §13 decision 19 (2026-11-06): this is what makes decision
  // 18's entire backend half reachable — recording a payment here is
  // the only way the balance ever moves, a DOWNPAYMENT deduction is
  // ever derived, or Receipt.outstandingBalance is ever anything but
  // the full amount. void runPreview() afterward so a CASH payment's
  // effect on the balance/derived deduction shows immediately, exactly
  // the "effective on record" decision 18 itself describes — a non-
  // cash payment still shows up in the list below, just marked as
  // awaiting verification rather than moving anything yet.
  function changePaymentForm(change: Partial<typeof EMPTY_PAYMENT_FORM>) {
    setPaymentForm((f) => ({ ...f, ...change }));
    // A confirmation only covers the refund it was shown for.
    setRefundWarning(null);
  }

  async function handleSubmitPayment(confirmRefundOverCredit = false) {
    if (!bookingId) return;
    const amount = Number(paymentForm.amount);
    if (!(amount > 0)) {
      setRecordedPayment(null);
      setPaymentError('Enter an amount greater than zero.');
      return;
    }
    setPostingPayment(true);
    setResult(null);
    setPaymentError(null);
    setRecordedPayment(null);
    setRefundWarning(null);
    try {
      await api.post(`/bookings/${bookingId}/payments`, {
        amount,
        method: paymentForm.method,
        kind: paymentForm.kind,
        referenceNo: paymentForm.referenceNo.trim() || undefined,
        confirmRefundOverCredit: confirmRefundOverCredit || undefined,
      });
      setRecordedPayment({ amount, method: paymentForm.method, kind: paymentForm.kind });
      setPaymentForm(EMPTY_PAYMENT_FORM);
      refetchPayments();
      void runPreview();
    } catch (err) {
      if (err instanceof ApiRequestError && err.code === 'REFUND_EXCEEDS_CREDIT') setRefundWarning(err.message);
      else setPaymentError(err instanceof ApiRequestError ? err.message : 'Could not record this payment.');
    } finally {
      setPostingPayment(false);
    }
  }

  // A payment recorded by mistake (decision 25). It asks why and is logged
  // for the manager (decision 96). Refused while a receipt shows it.
  async function handleDeletePayment() {
    if (!deletingPayment || !isReasonGiven(deletingPayment.answer)) return;
    const { payment, answer } = deletingPayment;
    setDeletingPayment({ ...deletingPayment, busy: true });
    setResult(null);
    try {
      await api.post(`/payments/${payment.id}/delete`, { reason: answer.reason, note: answer.note.trim() || undefined });
      setRecordedPayment(null);
      say('paymentHistory', `${formatPeso(payment.amount)} ${PAYMENT_METHOD_LABELS[payment.method]} ${payment.kind === 'REFUND' ? 'refund' : 'payment'} deleted, and recorded for the manager.`);
      refetchPayments();
      void runPreview();
    } catch (err) {
      refuse('paymentHistory', err, 'Could not delete this payment.');
    } finally {
      setDeletingPayment(null);
    }
  }

  async function pullInFnbCharge(charge: UnsettledFnbCharge) {
    if (!bookingId) return;
    setResult(null);
    try {
      await api.post(`/bookings/${bookingId}/folio-charges`, {
        source: 'FNB',
        sourceId: charge.fnbOrderId,
        description: `F&B order ${charge.referenceNo} (${charge.unit.code})`,
        qty: 1,
        unitPrice: charge.subtotal,
      });
      say('restaurant', `Order ${charge.referenceNo} added to the bill: ${formatPeso(charge.subtotal)}.`);
      refetchFolio();
      void runPreview();
    } catch (err) {
      refuse('restaurant', err, 'Could not add this order to the bill.');
    }
  }

  // Bug caught in review, 2026-11-06 (spec.md §13 decision 16): this
  // used to report its error down in the Folio section — but
  // this action's own trigger button lives in the Rooms section, which
  // is where the cashier is looking. A 422 from this call was being caught and
  // shown where the cashier wasn't looking, so the button looked dead.
  //
  // Spec.md §13 decision 29 (2026-11-15): description is no longer a
  // parameter here — the server builds it, naming the selected plan.
  // ratePlanId is the cashier's current picker selection; a
  // RATE_PLAN_MISMATCH 409 is caught here (not left to refuse)
  // specifically so it can offer a confirm, not just report a failure —
  // confirmed is set true only on the retry after the cashier accepts
  // the warning dialog below.
  async function postRoomCharge(bookingUnitId: string, checkOutDate?: string, confirmed = false) {
    if (!bookingId || !selectedRatePlanId) return;
    setResult(null);
    try {
      await api.post(`/bookings/${bookingId}/folio-charges`, {
        source: 'ROOM',
        sourceId: bookingUnitId,
        ratePlanId: selectedRatePlanId,
        chargeType: roomChargeTypes[bookingUnitId] ?? 'OVERNIGHT',
        checkOutDate,
        confirmRatePlanMismatch: confirmed,
      });
      setPendingRatePlanMismatch(null);
      say(atRoom(bookingUnitId), `${roomOf(bookingUnitId)?.unit.code} is charged.`);
      refetchFolio();
      void runPreview();
    } catch (err) {
      if (err instanceof ApiRequestError && err.code === 'RATE_PLAN_MISMATCH') {
        setPendingRatePlanMismatch({ bookingUnitId, checkOutDate, message: err.message });
        return;
      }
      refuse(atRoom(bookingUnitId), err, 'Could not charge this room.');
    }
  }

  // Reverts every unreceipted charge of the room together: a stay on two
  // rates is two charges, and taking one off would half-bill it.
  async function revertRoomCharge(bookingUnitId: string) {
    // A typed night keeps its price; a typed day-tour price goes with its charge.
    const typedNight = nightsOf(bookingUnitId)?.nights.some((n) => n.isManual && n.status === 'charged');
    const typedDayTour = nightsOf(bookingUnitId)?.isDayTour && folioCharges.some((c) => c.sourceId === bookingUnitId && !c.hasBeenReceipted && c.status !== 'VOIDED' && isManuallyPriced(c));
    const price = typedNight
      ? ' A price typed by hand stays typed: charging the room again uses it.'
      : typedDayTour
        ? ' The price typed by hand is lost: charging the room again uses the rate plan.'
        : '';
    if (!window.confirm(`Remove ${roomOf(bookingUnitId)?.unit.code}'s charges that are not on a receipt yet? The room stays on this booking.${price}`)) return;
    setResult(null);
    try {
      await api.delete(`/bookings/${bookingId}/units/${bookingUnitId}/room-charges`);
      say(atRoom(bookingUnitId), `${roomOf(bookingUnitId)?.unit.code}'s charge is removed. The room is still on this booking.`);
      refetchFolio();
      void runPreview();
    } catch (err) {
      refuse(atRoom(bookingUnitId), err, "Could not remove this room's charge.");
    }
  }

  // Every room at once, or none if one is receipted: what a switch to an
  // exclusive rate needs first.
  async function revertAllRooms() {
    if (!window.confirm("Remove every room's charges that are not on a receipt yet? The rooms stay on this booking.")) return;
    setResult(null);
    setPlanSwitchError(null);
    try {
      const res = await api.delete<{ unitCodes?: string[]; amount?: number }>(`/bookings/${bookingId}/room-charges`);
      say('allRooms', `Room charges removed${res.unitCodes ? ` for ${res.unitCodes.join(', ')} (${formatPeso(res.amount ?? 0)})` : ''}.`);
      refetchFolio();
      void runPreview();
    } catch (err) {
      refuse('allRooms', err, 'Could not remove the room charges.');
    }
  }

  async function handleResolve(toStatus: 'CHECKED_IN' | 'NO_SHOW') {
    if (!bookingId) return;
    setResolving(true);
    setResult(null);
    try {
      await api.post(`/bookings/${bookingId}/resolve`, { toStatus, reason: resolveReason.trim() || undefined });
      setIsMarkingNoShow(false);
      setResolveReason('');
      say('summary', { CHECKED_IN: 'The guest is checked in.', NO_SHOW: 'This booking is marked no-show.' }[toStatus]);
      refetchBooking();
    } catch (err) {
      refuse('resolve', err, 'Could not update this booking.');
    } finally {
      setResolving(false);
    }
  }

  function closeMove() {
    setMovingFromUnitId(null);
    setMoveToUnitId('');
    setPendingMove(null);
  }

  async function handleMoveUnit(bu: BookingUnitRow, answer: { confirmSplit?: true; moveWithoutSplit?: true } = {}) {
    if (!bookingId || !moveToUnitId) return;
    setRoomActionBusy(true);
    setResult(null);
    try {
      const { roomChargeNotices: notices } = await api.post<{ roomChargeNotices: RoomChargeNotice[] }>(`/bookings/${bookingId}/move-unit`, {
        fromUnitId: bu.unitId,
        toUnitId: moveToUnitId,
        chargeType: roomChargeTypes[bu.id],
        ...answer,
      });
      const to = readyUnits.find((u) => u.id === moveToUnitId)?.code ?? 'the new room';
      say(`room:${moveToUnitId}`, [`Moved from ${bu.unit.code} to ${to}.`, ...notices.map((n) => `${n.unitCode}: ${n.message}`)].join(' '));
      closeMove();
      setRoomChargeNotices(notices);
      refetchBooking();
      refetchFolio();
      refetchReadyUnits();
      refetchRatePlanOptions();
      void runPreview();
    } catch (err) {
      if (err instanceof ApiRequestError && err.code === 'ROOM_MOVE_SPLIT') {
        setPendingMove({ kind: 'split', proposal: err.details as RoomMoveProposal });
        return;
      }
      if (err instanceof ApiRequestError && err.code === 'ROOM_MOVE_RECEIPTED') {
        setPendingMove({ kind: 'receipted', message: err.message });
        return;
      }
      refuse(`room:${bu.unitId}`, err, 'Could not move this guest.');
    } finally {
      setRoomActionBusy(false);
    }
  }

  async function handleAddUnit() {
    if (!bookingId || !addUnitId) return;
    setRoomActionBusy(true);
    setResult(null);
    try {
      const { roomChargeNotices: notices } = await api.post<{ roomChargeNotices: RoomChargeNotice[] }>(`/bookings/${bookingId}/add-unit`, {
        unitId: addUnitId,
        pax: addUnitPax ? Number(addUnitPax) : undefined,
        chargeType: addedRoomChargeType,
      });
      setRoomChargeNotices(notices);
      say('addRoom', [`${readyUnits.find((u) => u.id === addUnitId)?.code ?? 'The room'} is now on this booking.`, ...notices.map((n) => n.message)].join(' '));
      setAddUnitId('');
      setAddUnitPax('');
      refetchBooking();
      refetchFolio();
      refetchReadyUnits();
      refetchRatePlanOptions();
      void runPreview();
    } catch (err) {
      refuse('addRoom', err, 'Could not add this room.');
    } finally {
      setRoomActionBusy(false);
    }
  }

  // Discounts are part of the draft the server totals, so every change
  // re-totals. Passed explicitly: state isn't updated until next render.
  function changeDeductions(next: typeof deductions) {
    setDeductions(next);
    void runPreview({ deductions: next });
  }

  function commitDeduction() {
    const amount = Number(deductionForm.amount);
    if (!deductionForm.label.trim()) return incomplete('discount', 'Enter what the receipt will say.');
    if (!(amount > 0)) return incomplete('discount', 'Enter an amount greater than zero.');
    say('discount', `${deductionForm.label.trim()}: ${formatPeso(amount)} off this receipt. It is saved when the receipt is issued.`);
    changeDeductions([...deductions, { type: deductionForm.type, label: deductionForm.label.trim(), amount }]);
    setDeductionForm(EMPTY_DEDUCTION_FORM);
  }

  function removeDeduction(index: number) {
    say('discount', `${deductions[index]?.label} removed from this receipt.`);
    changeDeductions(deductions.filter((_, i) => i !== index));
  }

  function startEditDeduction(index: number) {
    const d = deductions[index];
    if (!d) return;
    setEditingDeductionIndex(index);
    setEditDeductionLabel(d.label);
    setEditDeductionAmount(String(d.amount));
  }

  function cancelEditDeduction() {
    setEditingDeductionIndex(null);
  }

  function commitEditDeduction() {
    if (editingDeductionIndex === null) return;
    const amount = Number(editDeductionAmount);
    if (!editDeductionLabel.trim()) return incomplete('editDiscount', 'Enter what the receipt will say.');
    if (!(amount > 0)) return incomplete('editDiscount', 'Enter an amount greater than zero.');
    say('discount', `${editDeductionLabel.trim()} is now ${formatPeso(amount)} off this receipt. It is saved when the receipt is issued.`);
    changeDeductions(deductions.map((d, i) => (i === editingDeductionIndex ? { ...d, label: editDeductionLabel.trim(), amount } : d)));
    setEditingDeductionIndex(null);
  }

  function startOverride(charge: FolioChargeRow) {
    setOverridingChargeId(charge.id);
    setOverrideUnitPrice(String(charge.unitPrice));
    setOverrideReason('');
    setResult(null);
  }

  function cancelOverride() {
    setOverridingChargeId(null);
    setResult(null);
  }

  async function handleOverride() {
    if (!overridingChargeId) return;
    const newUnitPrice = Number(overrideUnitPrice);
    if (overrideUnitPrice === '' || !(newUnitPrice >= 0)) return incomplete('override', 'Enter a price.');
    if (!overrideReason.trim()) return incomplete('override', 'Enter a reason. It is saved with your name.');
    const charge = folioCharges.find((c) => c.id === overridingChargeId);
    setOverriding(true);
    setResult(null);
    try {
      await api.post(`/folio-charges/${overridingChargeId}/override`, {
        newUnitPrice,
        reason: overrideReason.trim(),
      });
      setOverridingChargeId(null);
      say('currentCharges', `${charge?.description}: ${formatPeso(charge?.unitPrice ?? 0)} → ${formatPeso(newUnitPrice)} each.`);
      refetchFolio();
      void runPreview();
    } catch (err) {
      refuse('override', err, 'Could not change this price.');
    } finally {
      setOverriding(false);
    }
  }

  async function handleUsePlanPrice(chargeId: string) {
    if (!window.confirm("Drop the typed price and use the rate plan's price?")) return;
    setResult(null);
    try {
      await api.post(`/folio-charges/${chargeId}/use-plan-price`);
      say('currentCharges', `${folioCharges.find((c) => c.id === chargeId)?.description} is back to its rate plan price.`);
      refetchFolio();
      void runPreview();
    } catch (err) {
      refuse('currentCharges', err, 'Could not go back to the plan price.');
    }
  }

  // Spec.md §13 decision 21: the lower-friction sibling of void, for a
  // charge no receipt has ever referenced — no reason prompt, since
  // the client's own point was that an error corrected seconds later
  // shouldn't demand an explanation. A plain confirm is still worth
  // keeping (this has no undo in the UI, even though the audit
  // extension still records the delete) — just not a form.
  async function handleDeleteCharge(chargeId: string) {
    if (!window.confirm('Delete this charge from the bill?')) return;
    const charge = folioCharges.find((c) => c.id === chargeId);
    setResult(null);
    try {
      await api.delete(`/folio-charges/${chargeId}`);
      say('currentCharges', `${charge?.description} (${formatPeso(charge?.amount ?? 0)}) deleted.`);
      refetchFolio();
      void runPreview();
    } catch (err) {
      refuse('currentCharges', err, 'Could not delete this charge.');
    }
  }

  // Spec.md §13 decision 20: GET /receipts/:id — reuses the exact
  // issuedReceipt state/early-return the just-issued view already uses,
  // "Start another receipt" doubling as "back to billing" either way.
  async function viewReceipt(id: string) {
    setResult(null);
    try {
      const res = await api.get<{ receipt: IssuedReceipt }>(`/receipts/${id}`);
      setIssuedReceipt(res.receipt);
      setViewedPastReceipt(true);
    } catch (err) {
      refuse(`receipt:${id}`, err, 'Could not open this receipt.');
    }
  }

  // Spec.md §13 decision 20: voiding a receipt releases its charges
  // back to the folio for re-billing (decision 18's incremental
  // exclusion reads straight off a non-voided ReceiptLine, so nothing
  // special-case is needed here beyond refetching both lists).
  function openVoid(id: string) {
    setVoidingReceiptId(id);
    setVoidAnswer(NO_REASON_YET);
    setResult(null);
  }

  async function handleVoidReceipt() {
    if (!voidingReceiptId || !isReasonGiven(voidAnswer)) return;
    const receipt = receipts.find((x) => x.id === voidingReceiptId);
    setVoidingReceipt(true);
    setResult(null);
    try {
      await api.post(`/receipts/${voidingReceiptId}/void`, { reason: voidAnswer.reason, note: voidAnswer.note.trim() || undefined });
      setVoidingReceiptId(null);
      say(
        `receipt:${voidingReceiptId}`,
        `Voided. Its charges are back under Next receipt${receipt?.deductions.some((d) => d.type === 'DOWNPAYMENT') ? ', and its payments can be used again' : ''}.${receipt?.voidCost ? describeVoidCost(receipt.voidCost).map((line) => ` ${line}`).join('') : ''}`,
      );
      refetchFolio();
      void runPreview();
    } catch (err) {
      refuse(`receipt:${voidingReceiptId}`, err, 'Could not void this receipt.');
    } finally {
      setVoidingReceipt(false);
    }
  }

  // Asks the server what the replacement will say, then replaces it.
  async function reissue(id: string, answer: { confirm?: true; confirmDuplicateBillingNumber?: true } = {}) {
    setIssuedReceipt(null);
    setViewedPastReceipt(false);
    setResult(null);
    if (!preparedByName.trim()) return incomplete(`receipt:${id}`, 'Enter who prepared it, under Next receipt.');
    setIsReissuing(true);
    try {
      const res = await api.post<{ receipt: IssuedReceipt }>(`/receipts/${id}/reissue`, { ...draftBody(), ...answer });
      setReissuing(null);
      setReplacedNumber(receipts.find((r) => r.id === id)?.billingNumberFull ?? null);
      setIssuedReceipt(res.receipt);
    } catch (err) {
      if (err instanceof ApiRequestError && err.code === 'RECEIPT_REISSUE') {
        setReissuing({ id, proposal: err.details as ReissueProposal });
        return;
      }
      if (err instanceof ApiRequestError && err.code === 'DUPLICATE_BILLING_NUMBER' && window.confirm(`${err.message}\n\nClick OK to issue it anyway.`)) {
        return void reissue(id, { ...answer, confirmDuplicateBillingNumber: true });
      }
      setReissuing(null);
      refuse(`receipt:${id}`, err, 'Could not reissue this receipt.');
    } finally {
      setIsReissuing(false);
    }
  }

  async function handleIssue(confirmDuplicateBillingNumber = false) {
    if (!bookingId) return;
    setIssueError(null);
    setIssuing(true);
    try {
      const receipt = await api.post<{ receipt: IssuedReceipt }>(`/bookings/${bookingId}/receipts`, {
        ...draftBody(),
        confirmDuplicateBillingNumber,
      });
      setIssuedReceipt(receipt.receipt);
    } catch (err) {
      if (err instanceof ApiRequestError && err.code === 'DUPLICATE_BILLING_NUMBER') {
        const proceed = window.confirm(`${err.message}\n\nClick OK to issue it anyway.`);
        if (proceed) {
          setIssuing(false);
          await handleIssue(true);
          return;
        }
        setIssueError(null);
      } else {
        setIssueError(err instanceof ApiRequestError ? err.message : 'Could not issue the receipt.');
      }
    } finally {
      setIssuing(false);
    }
  }

  function startAnotherReceipt() {
    setIssuedReceipt(null);
    setReplacedNumber(null);
    setViewedPastReceipt(false);
    refetchFolio();
    setStayEdit({});
    changeDeductions([]);
  }

  // Spec.md §13 decision 25 (2026-11-14): "Next receipt" never
  // shows a receipted or voided row (see folioCharges's own state
  // comment above), so there's nothing left to pick between — every
  // row here only ever offers Override and Delete.
  function folioRowActions(l: FolioChargeRow) {
    return (
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="secondary" onClick={() => startOverride(l)}>
          Change price
        </Button>
        {(l.source === 'ROOM' || l.source === 'EXCLUSIVE') && isManuallyPriced(l) && (
          <Button type="button" variant="secondary" onClick={() => void handleUsePlanPrice(l.id)}>
            Use the plan's price
          </Button>
        )}
        <Button type="button" variant="secondary" onClick={() => void handleDeleteCharge(l.id)}>
          Delete
        </Button>
      </div>
    );
  }

  const folioColumns: DataTableColumn<FolioChargeRow>[] = [
    {
      key: 'description',
      header: 'Items',
      render: (l) => (
        <>
          {l.description}
          {/* Spec.md §13 decision 17: the earliest override row's
              previousAmount is "original". No badge once the charge is
              back at its plan's price. */}
          {isManuallyPriced(l) && (
            <span className="ml-2 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">
              Price changed (total was {formatPeso(l.overrides[0]!.previousAmount)})
            </span>
          )}
        </>
      ),
    },
    { key: 'source', header: 'Type', render: (l) => FOLIO_CHARGE_SOURCE_LABELS[l.source] },
    { key: 'unitPrice', header: 'Price', render: (l) => formatPeso(l.unitPrice) },
    { key: 'qty', header: 'Quantity/Days', render: (l) => l.qty },
    { key: 'amount', header: 'Total', render: (l) => formatPeso(l.amount) },
    {
      key: 'actions',
      header: 'Actions',
      render: folioRowActions,
      hideOnMobile: true,
    },
  ];

  // Spec.md §13 decision 25 (2026-11-14): the Status column is gone —
  // "Balance effect" already carries the half of it that matters (did
  // this payment move the balance), and a Delete action replaces it,
  // gated the same way submitting one is (payment:submit).
  const paymentColumns: DataTableColumn<PaymentRow>[] = [
    { key: 'method', header: 'Method', render: (p) => PAYMENT_METHOD_LABELS[p.method] },
    { key: 'amount', header: 'Amount', render: (p) => <span className="whitespace-nowrap">{formatPeso(p.kind === 'REFUND' ? -p.amount : p.amount)}</span> },
    { key: 'kind', header: 'Payment for', render: (p) => <PaymentKindTag kind={p.kind} /> },
    { key: 'submittedAt', header: 'When', render: (p) => new Date(p.submittedAt).toLocaleString('en-PH', { timeZone: 'Asia/Manila' }) },
    { key: 'submittedBy', header: 'Recorded by', render: (p) => p.submittedBy.fullName },
    {
      key: 'effect',
      header: 'Counted?',
      render: (p) =>
        p.status === 'REJECTED' ? (
          <span className="text-danger-600">No, rejected</span>
        ) : p.method === 'CASH' ? (
          <span className="font-medium text-success-600">Yes, cash</span>
        ) : p.status === 'VERIFIED' ? (
          <span className="font-medium text-success-600">Yes, verified</span>
        ) : p.kind === 'REFUND' ? (
          <span className="text-amber-700">Yes, waiting for a manager</span>
        ) : (
          <span className="text-amber-700">Not yet, waiting for a manager</span>
        ),
    },
    {
      key: 'actions',
      header: 'Actions',
      render: (p) =>
        Boolean(user?.permissions['payment:submit']) && (
          <Button variant="secondary" onClick={() => setDeletingPayment({ payment: p, answer: NO_REASON_YET, busy: false })}>
            Delete
          </Button>
        ),
      hideOnMobile: true,
    },
  ];

  const deductionColumns: DataTableColumn<ComputedDeduction & { index: number }>[] = [
    { key: 'label', header: 'Discount', render: (d) => d.label },
    { key: 'type', header: 'Type', render: (d) => RECEIPT_DEDUCTION_TYPE_LABELS[d.type] },
    { key: 'amount', header: 'Amount', render: (d) => `-${formatPeso(d.amount)}` },
    {
      key: 'actions',
      header: 'Actions',
      render: (d) => (
        <div className="flex gap-2">
          <Button variant="secondary" onClick={() => startEditDeduction(d.index)}>
            Edit
          </Button>
          <Button variant="secondary" onClick={() => removeDeduction(d.index)}>
            Remove
          </Button>
        </div>
      ),
      hideOnMobile: true,
    },
  ];

  if (issuedReceipt) {
    return (
      <IssuedReceiptView
        receipt={issuedReceipt}
        onStartAnother={startAnotherReceipt}
        viewedPast={viewedPastReceipt}
        replaces={replacedNumber}
        outOfDate={receipts.find((r) => r.id === issuedReceipt.id)?.outOfDate ?? null}
        onReissue={() => void reissue(issuedReceipt.id)}
      />
    );
  }

  const activeUnits = booking !== 'loading' && booking !== 'error' ? booking.units.filter((u) => !u.releasedAt) : [];
  // Rooms still owing a charge: none posted, or some nights left out.
  const unchargedRooms = roomNights ? activeUnits.filter((bu) => roomChargeStatus(nightsOf(bu.id)) !== 'full') : [];
  const notCharged = unchargedRooms.some((bu) => roomChargeStatus(nightsOf(bu.id)) === 'partial') ? 'not fully charged' : 'not yet charged';
  const uncharged = unchargedRooms.map((bu) => {
    const view = nightsOf(bu.id);
    return roomChargeStatus(view) === 'partial' ? `${bu.unit.code}: ${view!.chargedNights} of ${view!.totalNights} nights charged` : `${bu.unit.code} not charged yet`;
  });
  // Overnight nights the booking's own plan doesn't price, because a dated
  // plan or a cashier's pick does.
  const allNights = exclusive ? exclusive.nights : (roomNights ?? []).flatMap((r) => r.nights);
  const missingExclusiveNights = exclusive ? exclusive.totalNights - exclusive.chargedNights : 0;
  const roomPlans = ratePlanOptions.filter((p) => p.kind !== 'EXCLUSIVE');
  const exclusivePlans = ratePlanOptions.filter((p) => p.kind === 'EXCLUSIVE');
  const chargedRooms = activeUnits.filter((bu) => (nightsOf(bu.id)?.chargedAmount ?? 0) > 0);
  const nightsOnOtherPlans = allNights.filter((n) => n.ratePlanId !== selectedRatePlanId).length;
  const firstUnchargedRoom = unchargedRooms[0];
  // Follows how this booking's rooms are already charged until the
  // cashier picks: a day-tour group's extra cottage is a day tour too.
  const addedRoomChargeType =
    addUnitChargeType ??
    (roomNights?.some((r) => r.isDayTour) ? 'DAY_TOUR' : 'OVERNIGHT');
  // Spec.md §13 decision 19: the Payments section's own outstanding-
  // balance readout and the Deductions section's automatic-downpayment
  // readout both need the loaded preview, same narrowing idiom as
  // activeUnits above rather than re-narrowing `preview` inline at each
  // JSX site.
  const previewData = preview !== 'loading' && preview !== 'error' ? preview : null;
  const closePanel = (
    <button type="button" onClick={() => setRightPanel(null)} className="text-sm font-medium text-brand-700 underline">
      Close
    </button>
  );
  const isCredit = previewData !== null && previewData.amountDue < 0;
  // Spec.md §13 decision 25 (2026-11-14): "Next receipt" — never a
  // receipted or voided row (see folioCharges's own state comment).
  const activeCharges = folioCharges.filter((c) => c.status !== 'VOIDED' && !c.hasBeenReceipted);

  // Shown on a completed stay too, where it says why it can't be deleted.
  const deleteButton = booking !== 'loading' && booking !== 'error' && Boolean(user?.permissions['booking:checkin']) && !['CANCELLED', 'NO_SHOW'].includes(booking.status) && (
    <Button type="button" variant="secondary" aria-expanded={isDeletingBooking} onClick={() => setIsDeletingBooking(true)}>
      Delete booking
    </Button>
  );

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Bill guest"
        description="Charges, payments and receipts for this booking."
        actions={
          <>
            {booking !== 'loading' && booking !== 'error' && booking.status !== 'CONFIRMED' && deleteButton}
            <Button type="button" variant="secondary" onClick={() => navigate('/cashier')}>
              Back to Cashier
            </Button>
          </>
        }
      />
      {isDeletingBooking && bookingId && (
        <DeleteBooking
          bookingId={bookingId}
          version={JSON.stringify([receipts.map((r) => [r.id, r.status]), payments.map((p) => p.id), folioCharges.map((c) => [c.id, c.amount])])}
          canVoid={Boolean(user?.permissions['folio:void'])}
          onVoid={(id) => {
            openVoid(id);
            receiptRefs.current[id]?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
          }}
          onClose={() => setIsDeletingBooking(false)}
          onDeleted={(deleted) => navigate('/cashier', { state: { deleted } })}
        />
      )}

      {/* Re-plan, spec.md §13 decision 16: resolving a CONFIRMED
          (pre-arrival) booking — the guest actually arrives, or
          doesn't. Manual only, no automatic no-show timer. Kept as its
          own card, separate from the hero below, since it's a gate on
          the booking rather than a step in billing a guest who's
          already checked in. */}
      {booking !== 'loading' && booking !== 'error' && booking.status === 'CONFIRMED' && (
        <Card>
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium text-ink">Has this guest arrived?</p>
            {resultAt('resolve')}
            <div className="flex flex-wrap gap-2">
              <Button type="button" onClick={() => void handleResolve('CHECKED_IN')} disabled={resolving}>
                Check in guest
              </Button>
              <Button type="button" variant="secondary" onClick={() => setIsMarkingNoShow(true)} disabled={resolving}>
                Mark no-show
              </Button>
              {deleteButton}
            </div>
            {isMarkingNoShow && (
              <div className="flex flex-wrap items-end gap-3">
                <Field label="Note (optional)" hint="The no-show is recorded with your name for the manager, with anything paid.">
                  <input className={INPUT_CLASSES} value={resolveReason} onChange={(e) => setResolveReason(e.target.value)} />
                </Field>
                <Button type="button" onClick={() => void handleResolve('NO_SHOW')} disabled={resolving}>
                  {resolving ? 'Saving…' : 'Confirm no-show'}
                </Button>
                <Button type="button" variant="secondary" onClick={() => setIsMarkingNoShow(false)}>
                  Close
                </Button>
              </div>
            )}
          </div>
        </Card>
      )}

      {preview === 'loading' && <p className="text-sm text-ink-secondary">Loading…</p>}
      {preview === 'error' && (
        <div role="alert" className="flex flex-col items-start gap-2">
          <p>Could not load this booking. {summaryError}</p>
          <Button type="button" variant="secondary" onClick={() => void runPreview()} disabled={previewing}>
            Try again
          </Button>
        </div>
      )}

      {/* Spec.md §13 decision 25 (2026-11-14): third redesign pass,
          replacing decision 23's "Charges list + bridge, left; Take
          Payment + toggles, right" split with the model the client
          drew directly. The old split put a receipted charge in the
          same list as an unpaid one (distinguished only by a
          "Receipted" badge) and a toggled "Print Receipt" panel beside
          a "Charges" list that was really a mix of settled and
          unsettled money — two things that read as one, needing a
          badge to tell apart. Here they're structurally separate: a
          charge leaves "Next receipt" the moment it's receipted,
          appearing instead on its own receipt's card in the always-
          visible stack to the right — nothing to badge, because
          nothing is ambiguous.
          Three regions: (1) this top row — guest/rooms/booking and
          the whole-account Amount due (outstandingBalance, decisions
          23/24 — kept, not retired: the client's own sample receipt
          is issued *with* a balance outstanding, so the account-wide
          number has to keep meaning something even after a receipt
          exists) with its own totals bridge beneath it, beside Take
          Payment, unconditional, never a toggle. (2) the button bar,
          full width, holding what's left: Add charge/Add discount/
          Manage rooms/Dates on receipt/Payment history — Print Receipt
          and Past Receipts aren't here, because issuing now lives
          directly in "Next receipt" below (it *is* the next
          receipt) and past receipts are never behind a click.
          (3) the two working columns: "Next receipt" (left, wider)
          — only charges not yet receipted, headed so that's explicit,
          with its own total scoped to just this draft receipt and the
          billing number it would issue as, displayed, never typed
          (clarifying, not reversing, decision 16 — the client's own
          words: the typed number was always required to equal
          booking.referenceNo, so there was nothing left to transcribe)
          — and the receipts stack (right, narrower), newest first,
          always visible, each card self-contained. */}
      {preview !== 'loading' && preview !== 'error' && booking !== 'loading' && booking !== 'error' && (
        <>
          <BookingProgress
            input={{
              rooms: roomNights && {
                held: exclusive ? ['Whole resort'] : activeUnits.map((u) => u.unit.code),
                uncharged: missingExclusiveNights > 0 ? [`${missingExclusiveNights} of ${exclusive!.totalNights} exclusive nights not charged yet`] : uncharged,
                amount: exclusive ? exclusive.chargedAmount : roomNights.reduce((sum, r) => sum + r.chargedAmount, 0),
              },
              money: summaryError
                ? null
                : {
                    charges: preview.chargesTotal,
                    paid: preview.paymentsTotal - preview.refundsTotal - preview.pendingRefundsTotal,
                    due: preview.amountDue,
                    pending: preview.pendingPaymentsTotal,
                    notOnReceipt: preview.lines.reduce((sum, l) => sum + l.amount, 0),
                  },
              receipts: receipts.filter((r) => r.status !== 'VOIDED').map((r) => ({ number: r.billingNumberFull, isOutOfDate: Boolean(r.outOfDate) })),
              isClosed: booking.status === 'CANCELLED' || booking.status === 'NO_SHOW',
            }}
            onGo={goTo}
          />
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
            <Card>
              <div className="flex flex-col gap-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <p className="text-lg font-semibold text-ink">{booking.guestName}</p>
                    <p className="text-sm text-ink-secondary">
                      {exclusive && `Whole resort, ${exclusive.guests} guests · `}
                      {activeUnits.length > 0 ? activeUnits.map((u) => u.unit.code).join(', ') : exclusive ? 'No rooms assigned yet' : 'No rooms held'} · Booking{' '}
                      {booking.referenceNo}
                      <span role="status" className="ml-2 text-xs text-ink-muted">
                        {guestContact.saveState === 'saving' ? 'Saving details…' : guestContact.saveState === 'saved' ? 'Details saved' : ''}
                      </span>
                    </p>
                  </div>
                  <StatusBadge variant={BOOKING_STATUS_BADGE_VARIANT[booking.status]}>
                    {BOOKING_STATUS_LABELS[booking.status]}
                  </StatusBadge>
                </div>
                {resultAt('summary')}
                <GuestContactLines contact={guestContact} />
                {/* Spec.md §13 decision 29 (2026-11-15): the client's own
                    words — "very noteworthy which is selected on the
                    top" — this is the single biggest determinant of
                    what the guest pays, so it sits beside "Amount due,"
                    not tucked inside Manage rooms (which only ever
                    consumes this same selection). One plan for the
                    whole booking, not per room — spec.md §13 decision
                    53: now a real server call (switchRatePlan), not a
                    local setState, since changing it re-prices every
                    live room's charge. */}
                {ratePlanOptions.length > 0 && (
                  <div className="flex flex-col gap-1 rounded-lg border-2 border-brand-300 bg-brand-50 p-3">
                    <label htmlFor="rate-plan-select" className="text-xs font-semibold uppercase tracking-wide text-brand-700">
                      Rate plan
                    </label>
                    <select
                      id="rate-plan-select"
                      className={INPUT_CLASSES}
                      value={selectedRatePlanId ?? ''}
                      disabled={switchingPlan}
                      onChange={(e) => {
                        if (e.target.value) void switchRatePlan(e.target.value);
                      }}
                    >
                      {!selectedRatePlanId && <option value="">Select…</option>}
                      {ratePlanOptions.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                          {p.kind === 'EXCLUSIVE' ? ' — exclusive, whole resort' : ''}
                          {p.uncoveredUnits.length > 0
                            ? ` — no rate for ${p.uncoveredUnits.map((u) => u.unitCode).join(', ')}`
                            : ''}
                        </option>
                      ))}
                    </select>
                    {/* Spec.md §13 decision 53: a hint, not an auto-
                        selection — Booking.ratePlanId only ever changes
                        through switchRatePlan, including the very first
                        choice, so the suggestion is something the
                        cashier picks, never something that silently
                        applies itself. */}
                    {!selectedRatePlanId && suggestedRatePlanId && (
                      <p className="text-xs text-brand-700">
                        Suggested: {ratePlanOptions.find((p) => p.id === suggestedRatePlanId)?.name ?? ''}
                      </p>
                    )}
                    {selectedRatePlanId && nightsOnOtherPlans > 0 && (
                      <div className="flex flex-col items-start gap-1 text-xs text-brand-700">
                        <p>
                          This plan prices {allNights.length - nightsOnOtherPlans} of {allNights.length} nights. The others use the plan for their own dates, or one
                          picked by hand.
                        </p>
                        <button type="button" disabled={switchingPlan} onClick={() => void switchRatePlan(selectedRatePlanId, true)} className="font-medium underline">
                          Use this plan for all nights
                        </button>
                      </div>
                    )}
                    {switchingPlan && <p className="text-xs text-ink-secondary">Switching plan…</p>}
                  </div>
                )}
                {ratePlanLoadError && (
                  <p role="alert" className="text-sm font-medium text-danger-600">
                    {ratePlanLoadError}
                  </p>
                )}
                {planSwitchError && (
                  <p role="alert" className="text-sm font-medium text-danger-600">
                    {planSwitchError}
                  </p>
                )}
                {planSwitchQuestion && (
                  <ExclusivePrompt
                    key={JSON.stringify(planSwitchQuestion.question)}
                    question={planSwitchQuestion.question}
                    busy={switchingPlan}
                    confirmLabel="Switch to exclusive"
                    onAnswer={(answer) => void switchRatePlan(planSwitchQuestion.ratePlanId, planSwitchQuestion.allNights, answer)}
                    onCancel={() => setPlanSwitchQuestion(null)}
                  />
                )}
                {/* Spec.md §13 decision 53: "show the cashier what
                    changed — old total, new total" — the client's own
                    instruction, rather than silently swapping the
                    numbers under them. Dismissible, not sticky; the
                    actual new numbers are already live in the figures
                    below regardless of whether this is dismissed. */}
                {planSwitchSummary && (
                  <div role="status" className="flex flex-col gap-1 rounded-lg border border-brand-300 bg-brand-50 p-3 text-sm">
                    <div className="flex items-start justify-between gap-2">
                      <p className="font-medium text-ink">
                        {planSwitchSummary.changes.length === 0
                          ? `Rate plan set to ${planSwitchSummary.ratePlanName}. No room charges changed.`
                          : planSwitchSummary.changes.every((c) => c.newlyCharged)
                            ? `Charged at ${planSwitchSummary.ratePlanName} prices`
                            : `New prices from ${planSwitchSummary.ratePlanName}`}
                      </p>
                      <button
                        type="button"
                        onClick={() => setPlanSwitchSummary(null)}
                        className="text-xs text-ink-secondary underline"
                      >
                        Close
                      </button>
                    </div>
                    {planSwitchSummary.changes.length > 0 && (
                      <p className="text-ink-secondary">
                        {planSwitchSummary.oldTotal === planSwitchSummary.newTotal ? (
                          `Total unchanged at ${formatPeso(planSwitchSummary.newTotal)}`
                        ) : (
                          <>
                            {formatPeso(planSwitchSummary.oldTotal)} → <span className="font-medium text-ink">{formatPeso(planSwitchSummary.newTotal)}</span>
                          </>
                        )}
                      </p>
                    )}
                    <ul className="flex flex-col gap-0.5 text-xs text-ink-secondary">
                      {planSwitchSummary.changes.map((c) => (
                        <li key={c.bookingUnitId}>
                          {c.unitCode}:{' '}
                          {c.newlyCharged ? `charged ${formatPeso(c.newAmount)}` : `${formatPeso(c.oldAmount)} → ${formatPeso(c.newAmount)}`}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {roomChargeNotices.length > 0 && (
                  <div role="status" className="flex items-start justify-between gap-2 rounded-lg border border-warning-300 bg-warning-50 p-3 text-sm text-warning-700">
                    <ul className="flex flex-col gap-1">
                      {roomChargeNotices.map((n) => (
                        <li key={`${n.unitCode}-${n.message}`}>
                          <span className="font-medium">{n.unitCode}:</span> {n.message}
                        </li>
                      ))}
                    </ul>
                    <button type="button" onClick={() => setRoomChargeNotices([])} className="shrink-0 text-xs underline">
                      Close
                    </button>
                  </div>
                )}
                {/* Money figures from before the last action must never
                    pass for current: the cashier's next move would be to
                    take the payment again. */}
                {summaryError ? (
                  <div role="alert" className="flex flex-col items-start gap-2 rounded-lg border-2 border-danger-600 bg-danger-50 p-3 text-sm text-ink">
                    <p className="text-base font-semibold">Amount due is out of date</p>
                    <p>
                      The totals couldn't be refreshed after the last change, so they are hidden. Don't take a payment until they are back. {summaryError}
                    </p>
                    <Button type="button" variant="secondary" onClick={() => {
                        void runPreview();
                        refetchFolio();
                        refetchPayments();
                      }} disabled={previewing}>
                      {previewing ? 'Refreshing…' : 'Refresh totals'}
                    </Button>
                  </div>
                ) : (
                <div aria-busy={previewing}>
                  <p className={`${CAPTION} font-medium uppercase tracking-wide`}>
                    {isCredit ? 'Guest credit' : 'Amount due'}
                    {previewing && ' — updating…'}
                  </p>
                  {/* Visual redesign round 2 (spec.md §13 decision 40):
                      NUMERIC_HERO, the one hero figure on this page. */}
                  {/* Net of discounts typed but not issued yet, the same figure as
                      the breakdown below (decision 76). */}
                  <p className={NUMERIC_HERO}>{formatPeso(Math.abs(preview.amountDue))}</p>
                  {isCredit && (
                    <p className="mt-0.5 text-sm text-ink-secondary">
                      Paid ahead: the guest owes nothing yet, and this comes off the bill as charges are added.
                    </p>
                  )}
                  {/* Spec.md §13 decision 52 (2026-12-21), client
                      testing: a label beside the figure itself, not
                      just the notice box below — the client's own
                      report was misreading "Amount due ₱0.00" as
                      "settled" without ever reading that far, so the
                      number needs its own qualifier right where his
                      eye actually lands, not only further down the
                      card. Chosen over suppressing the "settled"
                      reading some other way (graying the figure out,
                      say) because the amount itself is correct and
                      real — zero payments and zero discounts are true
                      facts — only the *reading* of "zero therefore
                      done" is wrong, so the fix is a word next to the
                      number, not a different-looking number. */}
                  {missingExclusiveNights > 0 && (
                    <p className="mt-0.5 text-xs font-medium text-warning-600">
                      Not final — {missingExclusiveNights} of {exclusive!.totalNights} exclusive nights not charged
                    </p>
                  )}
                  {unchargedRooms.length > 0 && (
                    <p className="mt-0.5 text-xs font-medium text-warning-600">
                      Not final — {unchargedRooms.length} room{unchargedRooms.length === 1 ? '' : 's'} {notCharged}
                    </p>
                  )}
                </div>
                )}
                {exclusive?.warnings.filter((w) => !roomChargeNotices.some((n) => n.message === w)).map((warning) => (
                  <p key={warning} className="text-xs font-medium text-warning-600">
                    {warning}
                  </p>
                ))}
                {/* Spec.md §13 decisions 23/24: the whole-account
                    bridge — reads the exact same server-computed
                    fields the headline above reads, so this box's own
                    numbers can never drift from each other. This is a
                    different, wider total than "Next receipt" own
                    totals below: this one covers every charge ever
                    posted (receipted or not); that one covers only
                    what the next receipt would bill. */}
                {!summaryError && (
                <div className="flex flex-col gap-1 rounded-lg border border-gray-200 bg-gray-50 p-3 text-sm">
                  <div className="flex justify-between">
                    <span>Charges</span>
                    <span className="font-mono tabular-nums">{formatPeso(preview.chargesTotal)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>Less payments</span>
                    <span className="font-mono tabular-nums">-{formatPeso(preview.paymentsTotal)}</span>
                  </div>
                  {preview.refundsTotal > 0 && (
                    <div className="flex justify-between">
                      <span>Plus refunds given</span>
                      <span className="font-mono tabular-nums">{formatPeso(preview.refundsTotal)}</span>
                    </div>
                  )}
                  {preview.pendingRefundsTotal > 0 && (
                    <div className="flex justify-between text-warning-600">
                      <span>Plus refunds given, waiting for a manager to verify</span>
                      <span className="font-mono tabular-nums">{formatPeso(preview.pendingRefundsTotal)}</span>
                    </div>
                  )}
                  <div className="flex justify-between">
                    <span>Less discounts</span>
                    <span className="font-mono tabular-nums">-{formatPeso(preview.discountsTotal)}</span>
                  </div>
                  <div className="flex justify-between border-t border-gray-300 pt-1 text-base font-semibold text-ink">
                    <span>{preview.amountDue < 0 ? 'Guest credit' : 'Amount due'}</span>
                    <span className="font-mono tabular-nums">{formatPeso(Math.abs(preview.amountDue))}</span>
                  </div>
                  {preview.pendingPaymentsTotal > 0 && (
                    <p className="text-xs font-medium text-warning-600">
                      {formatPeso(preview.pendingPaymentsTotal)} more was paid but isn't counted yet: a manager needs to verify it.
                    </p>
                  )}
                  {preview.unappliedDiscounts > 0 && (
                    <p className="text-xs text-ink-secondary">
                      Discounts of {formatPeso(preview.unappliedDiscounts)} aren't counted until this receipt has enough charges.
                    </p>
                  )}
                </div>
                )}
              </div>
            </Card>

            {/* Spec.md §13 decision 23: Take Payment is not a toggle —
                it's the main job, always beside the amount it's read
                against. */}
            <Section title="Take Payment">
              {paymentError && (
                <p role="alert" className="text-sm font-medium text-danger-600">
                  {paymentError}
                </p>
              )}
              {recordedPayment && (
                <p role="status" className="text-sm font-medium text-ink">
                  {formatPeso(recordedPayment.amount)} {PAYMENT_METHOD_LABELS[recordedPayment.method]} {recordedPayment.kind === 'REFUND' ? 'refund ' : ''}recorded.{' '}
                  {summaryError
                    ? `Don't ${recordedPayment.kind === 'REFUND' ? 'pay it out' : 'take it'} again: only the totals failed to refresh.`
                    : recordedPayment.method === 'CASH'
                      ? 'It counts now.'
                      : recordedPayment.kind === 'REFUND'
                        ? "It has come off the guest's balance now. A manager still needs to verify it."
                        : 'The totals change once a manager verifies it.'}
                </p>
              )}
              <form
                className="flex flex-col gap-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleSubmitPayment();
                }}
              >
                <Field label="Amount">
                  <input
                    ref={paymentAmount}
                    type="number"
                    min="0.01"
                    step="0.01"
                    className={INPUT_CLASSES}
                    value={paymentForm.amount}
                    onChange={(e) => changePaymentForm({ amount: e.target.value })}
                  />
                </Field>
                <Field label="Method">
                  <select
                    className={INPUT_CLASSES}
                    value={paymentForm.method}
                    onChange={(e) => changePaymentForm({ method: e.target.value as PaymentMethodKey })}
                  >
                    {PAYMENT_METHOD_KEYS.map((key) => (
                      <option key={key} value={key}>
                        {PAYMENT_METHOD_LABELS[key]}
                      </option>
                    ))}
                  </select>
                </Field>
                <PaymentKindPicker value={paymentForm.kind} onChange={(kind) => changePaymentForm({ kind })} />
                <Field label="Reference No. (optional)">
                  <input
                    className={INPUT_CLASSES}
                    value={paymentForm.referenceNo}
                    onChange={(e) => changePaymentForm({ referenceNo: e.target.value })}
                  />
                </Field>
                {refundWarning ? (
                  <div role="alert" className="flex flex-col gap-3 rounded-lg border-2 border-warning-600 bg-warning-50 p-3 text-sm text-ink">
                    <p>{refundWarning}</p>
                    <div className="flex flex-wrap gap-2">
                      <Button type="button" onClick={() => void handleSubmitPayment(true)} disabled={postingPayment}>
                        Refund anyway
                      </Button>
                      <Button type="button" variant="secondary" onClick={() => setRefundWarning(null)}>
                        Cancel
                      </Button>
                    </div>
                  </div>
                ) : (
                  <Button type="submit" variant={paymentForm.kind === 'REFUND' ? 'danger' : 'primary'} disabled={postingPayment}>
                    {postingPayment ? 'Recording…' : paymentForm.kind === 'REFUND' ? 'Record refund' : 'Record payment'}
                  </Button>
                )}
              </form>
            </Section>
          </div>

          {/* Spec.md §13 decision 25: the button bar — full width,
              separating the header from the working area below. Print
              Receipt and Past Receipts aren't buttons anymore (see the
              region comment above); Take Payment isn't either, since
              it already has its own permanent box up top.
              Spec.md §13 decision 26: a 5-column grid stretched each
              button across its own equal-width cell, so a short label
              like "Add charge" sat left-aligned against a lot of empty
              cell — reading as "four buttons, then Payment history
              alone far to the right" rather than one grouped row. A
              flex row lets buttons hug their own content and each
              other instead. */}
          <div ref={panelBar} className="flex scroll-mt-4 flex-col">
          <div className="flex flex-wrap items-end gap-x-3">
            {PANELS.map(([key, label]) => (
              <PanelButton key={key} isTab isOpen={rightPanel === key} controls="billing-panel" onClick={() => setRightPanel(rightPanel === key ? null : key)}>
                {label}
              </PanelButton>
            ))}
          </div>
          <div id="billing-panel" className="[&>section>div]:border-2 [&>section>div]:border-brand-600">
            {/* Spec.md §13 decision 22: the charge-posting form and the
                F&B pull-in — occasional actions, not steps in the main
                flow. */}
            {rightPanel === 'addCharge' && (
              <Section title="Add charge" actions={closePanel}>
                <div className="flex flex-col gap-3">
                  <Field label="Type">
                    <select
                      className={INPUT_CLASSES}
                      value={chargeForm.source}
                      onChange={(e) => setChargeForm((f) => ({ ...f, source: e.target.value as FolioChargeSourceKey }))}
                    >
                      {NON_ROOM_SOURCE_KEYS.map((key) => (
                        <option key={key} value={key}>
                          {FOLIO_CHARGE_SOURCE_LABELS[key]}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="Description">
                    <input
                      className={INPUT_CLASSES}
                      value={chargeForm.description}
                      onChange={(e) => setChargeForm((f) => ({ ...f, description: e.target.value }))}
                    />
                  </Field>
                  <Field label="Quantity/Days">
                    <input
                      type="number"
                      min="1"
                      className={INPUT_CLASSES}
                      value={chargeForm.qty}
                      onChange={(e) => setChargeForm((f) => ({ ...f, qty: e.target.value }))}
                    />
                  </Field>
                  <Field label="Price">
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      className={INPUT_CLASSES}
                      value={chargeForm.unitPrice}
                      onChange={(e) => setChargeForm((f) => ({ ...f, unitPrice: e.target.value }))}
                    />
                  </Field>
                  <Button type="button" onClick={() => void handlePostCharge()} disabled={postingCharge}>
                    {postingCharge ? 'Adding…' : 'Add to bill'}
                  </Button>
                  {resultAt('addCharge')}
                </div>
                {/* Cashier-tab plan, Stage B (2026-11-05): the F&B
                    pull-in — unsettled charge-to-room orders across
                    every sibling booking, one click each to post to
                    the folio. */}
                <div>
                  <p className="mb-2 text-sm font-medium text-ink">Restaurant orders not on the bill yet</p>
                  {unsettledFnb.length === 0 && <EmptyState message="None." />}
                  <ul className="flex flex-col gap-2">
                    {unsettledFnb.map((c) => (
                      <li
                        key={c.fnbOrderId}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gray-200 p-3 text-sm"
                      >
                        <span>
                          {c.unit.code} — Order {c.referenceNo} — {formatPeso(c.subtotal)}
                        </span>
                        <Button type="button" variant="secondary" onClick={() => void pullInFnbCharge(c)}>
                          Add to bill
                        </Button>
                      </li>
                    ))}
                  </ul>
                </div>
                {resultAt('restaurant')}
              </Section>
            )}

            {/* Spec.md §13 decision 22: Deductions folds into "Add
                discount" — cashier-typed deductions are an exception to
                the main flow, not a step in it. */}
            {rightPanel === 'addDiscount' && (
              <Section title="Add discount" actions={closePanel}>
                <DataTable
                  columns={deductionColumns}
                  rows={deductions.map((d, index) => ({ ...d, index }))}
                  rowKey={(d) => String(d.index)}
                  emptyMessage="No discounts."
                  renderMobileActions={(d) => (
                    <>
                      <Button variant="secondary" onClick={() => startEditDeduction(d.index)}>
                        Edit
                      </Button>
                      <Button variant="secondary" onClick={() => removeDeduction(d.index)}>
                        Remove
                      </Button>
                    </>
                  )}
                />
                {/* Spec.md §13 decision 19 (2026-11-06): client's own catch
                    — decision 18 made DOWNPAYMENT server-derived and
                    dropped it from the dropdown above (correctly), but a
                    derived deduction still needs to be visible somewhere,
                    or a cashier who can't see a recorded payment's effect
                    will try to type one and hit the 422 cold. Read off
                    preview.deductions (the same server computation that
                    prices the receipt), not the local draft array — this
                    is never something commitDeduction/removeDeduction can
                    touch. */}
                {previewData && previewData.deductions.some((d) => d.type === 'DOWNPAYMENT') && (
                  <ul className="flex flex-col gap-1 rounded-lg border border-gray-200 bg-gray-50 p-3 text-sm">
                    {previewData.deductions
                      .filter((d) => d.type === 'DOWNPAYMENT')
                      .map((d, i) => (
                        <li key={i} className="flex items-center justify-between gap-2">
                          <span>
                            {d.label}
                            {/* Spec.md §13 decision 26: the date the
                                payment behind this was actually taken
                                — the label alone doesn't say when. */}
                            {d.paymentSubmittedAt && (
                              <span className="ml-2 text-ink-secondary">
                                ({new Date(d.paymentSubmittedAt).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' })})
                              </span>
                            )}
                            <span className="ml-2 rounded-full bg-gray-200 px-2 py-0.5 text-xs font-medium text-ink-secondary">
                              Payment already recorded
                            </span>
                          </span>
                          <span>-{formatPeso(d.amount)}</span>
                        </li>
                      ))}
                  </ul>
                )}
                {editingDeductionIndex !== null && (
                  <div className="flex flex-col gap-3 rounded-lg border border-amber-300 bg-amber-50 p-3">
                    <div className="flex flex-col gap-3">
                      <Field label="What the receipt will say">
                        <input className={INPUT_CLASSES} value={editDeductionLabel} onChange={(e) => setEditDeductionLabel(e.target.value)} />
                      </Field>
                      <Field label="Amount">
                        <input
                          type="number"
                          min="0.01"
                          step="0.01"
                          className={INPUT_CLASSES}
                          value={editDeductionAmount}
                          onChange={(e) => setEditDeductionAmount(e.target.value)}
                        />
                      </Field>
                      <div className="flex items-end gap-2">
                        <Button type="button" onClick={commitEditDeduction}>
                          Save
                        </Button>
                        <Button type="button" variant="secondary" onClick={cancelEditDeduction}>
                          Cancel
                        </Button>
                      </div>
                      {resultAt('editDiscount')}
                    </div>
                  </div>
                )}
                <div className="flex flex-col gap-3">
                  <Field label="Type">
                    <select
                      className={INPUT_CLASSES}
                      value={deductionForm.type}
                      onChange={(e) =>
                        setDeductionForm((f) => ({ ...f, type: e.target.value as ReceiptDeductionTypeKey }))
                      }
                    >
                      {CASHIER_DEDUCTION_TYPE_KEYS.map((key) => (
                        <option key={key} value={key}>
                          {RECEIPT_DEDUCTION_TYPE_LABELS[key]}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="What the receipt will say">
                    <input
                      className={INPUT_CLASSES}
                      value={deductionForm.label}
                      onChange={(e) => setDeductionForm((f) => ({ ...f, label: e.target.value }))}
                    />
                  </Field>
                  <Field label="Amount">
                    <input
                      type="number"
                      min="0.01"
                      step="0.01"
                      className={INPUT_CLASSES}
                      value={deductionForm.amount}
                      onChange={(e) => setDeductionForm((f) => ({ ...f, amount: e.target.value }))}
                    />
                  </Field>
                  <Button type="button" onClick={commitDeduction}>
                    Add discount
                  </Button>
                  {resultAt('discount')}
                </div>
              </Section>
            )}

            {/* Spec.md §13 decision 22: Manage rooms folds in everything
                the Rooms section used to render unconditionally — moving
                a room, assigning another, and charging/reverting a
                room's own stay. */}
            {rightPanel === 'manageRooms' && exclusive && bookingId && (
              <Section title="Manage rooms" actions={closePanel} description="This booking has the whole resort at one price per night.">
                <ExclusiveRooms
                  bookingId={bookingId}
                  view={exclusive}
                  rooms={activeUnits.map((bu) => ({ unitId: bu.unitId, code: bu.unit.code, name: bu.unit.name }))}
                  readyUnits={readyUnits}
                  ratePlans={exclusivePlans}
                  say={say}
                  refuse={refuse}
                  incomplete={incomplete}
                  resultAt={resultAt}
                  onChanged={() => {
                    refetchBooking();
                    refetchFolio();
                    refetchReadyUnits();
                    void runPreview();
                  }}
                />
              </Section>
            )}
            {rightPanel === 'manageRooms' && !exclusive && (
              <Section title="Manage rooms" actions={closePanel} description="Move the guest, add a room, or charge a room.">
                {activeUnits.length === 0 && <EmptyState message="No rooms currently held by this booking." />}
                <ul className="flex flex-col gap-2">
                  {activeUnits.map((bu) => {
                    const chargeType = roomChargeTypes[bu.id] ?? 'OVERNIGHT';
                    // Item 2's fix: a walk-up room has never had occupiedTo
                    // set — this app never collects a checkout date for it
                    // any other way — so the cashier supplies one here before
                    // the charge can be priced. A pre-arrival room (occupiedTo
                    // already set at booking time) never shows this field.
                    // Spec.md §13 decision 38: a day tour skips night-count
                    // resolution entirely, so it never needs one either.
                    const needsCheckOutDate = chargeType === 'OVERNIGHT' && !bu.occupiedTo;
                    // Spec.md §13 decision 31 (2026-11-16): the rate-
                    // visibility fix — null while there's nothing to
                    // price yet (a walk-up room's checkout date not
                    // typed in, or no plan selected at all).
                    const pricePreview = roomPricePreviews[bu.id];
                    const view = nightsOf(bu.id);
                    const chargeStatus = roomChargeStatus(view);
                    const checkOutKey = bu.occupiedTo && new Date(bu.occupiedTo).toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
                    return (
                      <li
                        key={bu.id}
                        ref={(node) => {
                          roomRefs.current[bu.id] = node;
                        }}
                        className={`flex flex-col gap-2 rounded-lg border p-3 transition-colors ${
                          highlightedRoomId === bu.id ? 'border-warning-500 bg-warning-50' : 'border-gray-200'
                        }`}
                      >
                        <div className="flex flex-col gap-2">
                          <span className="text-sm font-medium text-ink">
                            {bu.unit.code} — {bu.unit.name}
                            {checkOutKey && !view?.isDayTour && <span className="block text-xs font-normal text-ink-secondary">Checks out {checkOutText(checkOutKey)}</span>}
                          </span>
                          <div className="flex flex-wrap items-end gap-2">
                            {chargeStatus !== 'none' && view ? (
                              <>
                                <span className="rounded-full bg-success-50 px-2 py-1 text-xs font-medium text-success-600">
                                  Charged — {formatPeso(view.chargedAmount)}
                                </span>
                                {chargeStatus === 'partial' && (
                                  <>
                                    <span className="rounded-full bg-warning-50 px-2 py-1 text-xs font-medium text-warning-600">
                                      {view.chargedNights} of {view.totalNights} nights charged
                                    </span>
                                    <Button type="button" variant="secondary" onClick={() => void postRoomCharge(bu.id)} disabled={!selectedRatePlanId}>
                                      Charge remaining nights
                                    </Button>
                                  </>
                                )}
                                {/* Spec.md §13 decision 27: a receipted
                                    charge has no Revert, only the way to
                                    correct it. */}
                                {view.isReceipted ? (
                                  <span className="text-xs text-ink-secondary">
                                    On a receipt. Void that receipt to change it.
                                  </span>
                                ) : (
                                  <Button type="button" variant="secondary" onClick={() => void revertRoomCharge(bu.id)}>
                                    Remove charge
                                  </Button>
                                )}
                              </>
                            ) : (
                              <div className="flex flex-col gap-2">
                                <div className="flex flex-wrap items-end gap-2">
                                  {/* Spec.md §13 decision 38: the
                                      cashier's own explicit choice, next to
                                      this room's own charge controls,
                                      mirroring how rate-plan choice already
                                      works — visible, cashier-controlled,
                                      never inferred from dates. */}
                                  <Field label="Overnight / Day tour">
                                    <select
                                      className={INPUT_CLASSES}
                                      value={chargeType}
                                      onChange={(e) => setRoomChargeTypes((t) => ({ ...t, [bu.id]: e.target.value as ChargeTypeKey }))}
                                    >
                                      {CHARGE_TYPE_KEYS.map((key) => (
                                        <option key={key} value={key}>
                                          {CHARGE_TYPE_LABELS[key]}
                                        </option>
                                      ))}
                                    </select>
                                  </Field>
                                  {needsCheckOutDate && (
                                    <Field label="Checkout date (not given yet)">
                                      <input
                                        type="date"
                                        className={INPUT_CLASSES}
                                        value={roomCheckOutDates[bu.id] ?? ''}
                                        onChange={(e) => setRoomCheckOutDates((d) => ({ ...d, [bu.id]: e.target.value }))}
                                      />
                                    </Field>
                                  )}
                                  {/* Spec.md §13 decision 38, extended by
                                      client decision 2026-11-26: a day
                                      tour bills extra persons too (once,
                                      not per night — a day-tour cottage
                                      is exactly where a group goes over
                                      capacity), so this is no longer
                                      Overnight-only. Saved on blur, not
                                      on every keystroke. */}
                                  <Field label="Guests in this room">
                                    <input
                                      type="number"
                                      min={1}
                                      className={INPUT_CLASSES}
                                      defaultValue={bu.pax ?? ''}
                                      onBlur={(e) => {
                                        const value = e.target.value.trim();
                                        void setRoomPax(bu.id, value ? Number(value) : null);
                                      }}
                                    />
                                  </Field>
                                  {/* Relabeled 2026-11-06 (item 4's fix): the
                                      client read "Add room" (which only assigns a
                                      unit, addUnitToBooking below) as the way to
                                      add this room's own cost — "Charge room to
                                      folio" is the action that actually bills it. */}
                                  <Button
                                    type="button"
                                    variant="secondary"
                                    onClick={() => void postRoomCharge(bu.id, roomCheckOutDates[bu.id] || undefined)}
                                    disabled={(needsCheckOutDate && !roomCheckOutDates[bu.id]) || !selectedRatePlanId || pricePreview?.status === 'error'}
                                  >
                                    Charge this room
                                  </Button>
                                </div>
                                {/* Spec.md §13 decision 31 (2026-11-16): the
                                    Rooms-section rate-visibility fix — rate,
                                    nights, and the resulting amount, before
                                    the charge is posted, from the same
                                    pricing function the real charge uses. A
                                    failure here (RATE_PLAN_INACTIVE/
                                    RATE_PLAN_RATE_MISSING) renders right
                                    where the cashier is already looking, not
                                    only after they try to charge anyway. */}
                                {!selectedRatePlanId && (
                                  <p className="text-xs text-ink-secondary">Pick a rate plan above before charging this room.</p>
                                )}
                                {/* Spec.md §13 decision 53 (2026-12-21), found
                                    in review: with a plan picked but a walk-up
                                    room's checkout date still blank, the price-
                                    preview effect has nothing to price yet and
                                    skips this room entirely — which used to
                                    render nothing at all here, reading as
                                    broken rather than as "needs one more
                                    field." Says so in the same spot the price
                                    or an error would otherwise appear. */}
                                {selectedRatePlanId && needsCheckOutDate && !roomCheckOutDates[bu.id] && !pricePreview && (
                                  <p className="text-xs text-ink-secondary">Enter a checkout date above to see the price.</p>
                                )}
                                {selectedRatePlanId && pricePreview?.status === 'loading' && (
                                  <p className="text-xs text-ink-secondary">Working out the price…</p>
                                )}
                                {selectedRatePlanId && pricePreview?.status === 'error' && (
                                  <p role="alert" className="text-xs font-medium text-danger-600">
                                    {pricePreview.message}
                                  </p>
                                )}
                                {selectedRatePlanId && pricePreview?.status === 'ok' && (
                                  <div className="text-xs text-ink-secondary">
                                    {pricePreview.lines.map((line) => (
                                      <p key={`${line.description}-${line.unitPrice}`}>
                                        {line.description}: {formatPeso(line.unitPrice)} × {line.qty} = {formatPeso(line.amount)}
                                      </p>
                                    ))}
                                    <p className="font-medium text-ink">Total {formatPeso(pricePreview.total)}</p>
                                  </div>
                                )}
                                {/* Non-blocking by design (decision 38's own
                                    "never block, never silent") — a plain
                                    note, not a danger-colored alert; nothing
                                    here stops Charge this room above. */}
                                {selectedRatePlanId && pricePreview?.status === 'ok' && pricePreview.warning && (
                                  <p className="text-xs text-warning-600">{pricePreview.warning}</p>
                                )}
                              </div>
                            )}
                            <PanelButton
                              isOpen={movingFromUnitId === bu.id}
                              onClick={() => {
                                const opening = movingFromUnitId !== bu.id;
                                closeMove();
                                if (opening) setMovingFromUnitId(bu.id);
                              }}
                            >
                              Move
                            </PanelButton>
                            {bu.occupiedTo && !view?.isDayTour && (
                              <PanelButton isOpen={changingCheckoutFor === bu.id} onClick={() => setChangingCheckoutFor(changingCheckoutFor === bu.id ? null : bu.id)}>
                                Change checkout date
                              </PanelButton>
                            )}
                          </div>
                        </div>
                        {resultAt(`room:${bu.unitId}`)}
                        {changingCheckoutFor === bu.id && bookingId && checkOutKey && (
                          <OpenedForm>
                          <ChangeCheckoutDate
                            url={`/bookings/${bookingId}/units/${bu.id}`}
                            currentCheckOut={checkOutKey}
                            onClose={() => setChangingCheckoutFor(null)}
                            onChanged={(notices) => {
                              setResult(null);
                              setRoomChargeNotices(notices);
                              refetchBooking();
                              refetchFolio();
                              void runPreview();
                            }}
                          />
                          </OpenedForm>
                        )}
                        {movingFromUnitId === bu.id && (
                          <OpenedForm>
                          <div className="flex flex-wrap items-end gap-3">
                            <Field label="Move to (Ready only)">
                              <select className={INPUT_CLASSES} value={moveToUnitId} onChange={(e) => {
                                setMoveToUnitId(e.target.value);
                                setPendingMove(null);
                              }}>
                                <option value="">Select…</option>
                                {readyUnits.map((u) => (
                                  <option key={u.id} value={u.id}>
                                    {u.code} — {u.name}
                                  </option>
                                ))}
                              </select>
                              {/* Flagged in decision 44, fixed here: shares
                                  CashierPage's own "no rooms Ready" empty-
                                  state bug — an unexplained empty "Select…"
                                  read as broken rather than correct. */}
                              {readyUnits.length === 0 && (
                                <p className="mt-1 text-xs text-ink-secondary">
                                  No rooms are currently Ready. A room must be marked Ready before it can
                                  be assigned — see <Link to="/units" className="font-medium text-brand-600 hover:underline">Units</Link>.
                                </p>
                              )}
                            </Field>
                            {!pendingMove && (
                              <Button type="button" onClick={() => void handleMoveUnit(bu)} disabled={roomActionBusy || !moveToUnitId}>
                                Move guest
                              </Button>
                            )}
                            {pendingMove && (
                              <div role="alert" className="flex w-full flex-col gap-2 rounded-lg border border-warning-300 bg-warning-50 p-3 text-sm text-ink">
                                {pendingMove.kind === 'split' ? (
                                  <RoomMoveSummary proposal={pendingMove.proposal} />
                                ) : (
                                  <p>{pendingMove.message}</p>
                                )}
                                <div className="flex flex-wrap gap-2">
                                  <Button
                                    type="button"
                                    variant={pendingMove.kind === 'split' ? 'primary' : 'secondary'}
                                    disabled={roomActionBusy}
                                    onClick={() => void handleMoveUnit(bu, pendingMove.kind === 'split' ? { confirmSplit: true } : { moveWithoutSplit: true })}
                                  >
                                    {pendingMove.kind === 'split' ? 'Confirm move' : 'Move and leave the bill as it is'}
                                  </Button>
                                  <Button type="button" variant="secondary" onClick={closeMove}>
                                    Cancel
                                  </Button>
                                </div>
                              </div>
                            )}
                          </div>
                          </OpenedForm>
                        )}
                        {view && bookingId && chargeType === 'OVERNIGHT' && (
                          <RoomNights
                            url={`/bookings/${bookingId}/units/${bu.id}`}
                            view={view}
                            ratePlans={roomPlans}
                            onChanged={(message) => {
                              say(`room:${bu.unitId}`, `${bu.unit.code}, ${message}`);
                              refetchFolio();
                              void runPreview();
                            }}
                          />
                        )}
                      </li>
                    );
                  })}
                </ul>
                {/* Spec.md §13 decision 29 (2026-11-15): the client's own
                    concern — a three-room booking drifting across plans
                    without anyone noticing. Same confirm-and-bypass shape
                    as issueReceipt's own duplicate-billing-number warning. */}
                {pendingRatePlanMismatch && (
                  <div className="flex flex-col gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3">
                    <p className="text-sm font-medium text-amber-800">{pendingRatePlanMismatch.message}</p>
                    <div className="flex gap-2">
                      <Button
                        type="button"
                        onClick={() => void postRoomCharge(pendingRatePlanMismatch.bookingUnitId, pendingRatePlanMismatch.checkOutDate, true)}
                      >
                        Confirm anyway
                      </Button>
                      <Button type="button" variant="secondary" onClick={() => setPendingRatePlanMismatch(null)}>
                        Cancel
                      </Button>
                    </div>
                  </div>
                )}
                {chargedRooms.length > 1 && (
                  <Button type="button" variant="secondary" onClick={() => void revertAllRooms()}>
                    Remove all room charges
                  </Button>
                )}
                {resultAt('allRooms')}
                {roomNightsError && (
                  <p role="alert" className="text-sm font-medium text-danger-600">
                    {roomNightsError}
                  </p>
                )}
                <div className="flex flex-col gap-3">
                  <Field label="Assign another room to this booking (Ready only)">
                    <select className={INPUT_CLASSES} value={addUnitId} onChange={(e) => setAddUnitId(e.target.value)}>
                      <option value="">Select…</option>
                      {readyUnits.map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.code} — {u.name}
                        </option>
                      ))}
                    </select>
                    {readyUnits.length === 0 && (
                      <p className="mt-1 text-xs text-ink-secondary">
                        No rooms are currently Ready. A room must be marked Ready before it can be
                        assigned — see <Link to="/units" className="font-medium text-brand-600 hover:underline">Units</Link>.
                      </p>
                    )}
                  </Field>
                  <div className="flex flex-wrap gap-3">
                    <Field label="Guests in this room">
                      <input
                        type="number"
                        min={1}
                        step={1}
                        className={INPUT_CLASSES}
                        value={addUnitPax}
                        onChange={(e) => setAddUnitPax(e.target.value)}
                      />
                    </Field>
                    <Field label="Charge it as">
                      <select
                        className={INPUT_CLASSES}
                        value={addedRoomChargeType}
                        onChange={(e) => setAddUnitChargeType(e.target.value as ChargeTypeKey)}
                      >
                        {CHARGE_TYPE_KEYS.map((key) => (
                          <option key={key} value={key}>
                            {CHARGE_TYPE_LABELS[key]}
                          </option>
                        ))}
                      </select>
                    </Field>
                  </div>
                  {/* Decision 54: assigning a room also charges it when the
                      booking has a rate plan and a departure date. */}
                  <Button type="button" variant="secondary" onClick={() => void handleAddUnit()} disabled={roomActionBusy || !addUnitId}>
                    Assign room
                  </Button>
                  {resultAt('addRoom')}
                </div>
              </Section>
            )}

            {/* The guest's contact details are in the card at the top
                (decision 69). What's left here is filled in from the
                booking and rarely needs touching. */}
            {rightPanel === 'stayDates' && (
              <Section title="Dates on receipt" actions={closePanel} description="Only changes what the receipt prints. To extend or shorten the stay, use Manage rooms, then Change checkout date.">
                <div className="flex flex-col gap-3">
                  <Field label="Check-in date">
                    <input type="date" className={INPUT_CLASSES} value={stay.checkIn} onChange={(e) => setStayEdit((s) => ({ ...s, checkIn: e.target.value }))} />
                  </Field>
                  <Field label="Check-out date">
                    <input type="date" className={INPUT_CLASSES} value={stay.checkOut} onChange={(e) => setStayEdit((s) => ({ ...s, checkOut: e.target.value }))} />
                  </Field>
                  <Field
                    label="No. of nights of stay"
                    hint={Object.keys(stayEdit).length === 0 && bookedStay && bookedStay.nightsNotHeld.length > 0 ? `Prints with: ${noRoomNote(bookedStay.nightsNotHeld)}` : undefined}
                  >
                    <input
                      type="number"
                      min="0"
                      className={INPUT_CLASSES}
                      value={stay.nights}
                      onChange={(e) => setStayEdit((s) => ({ ...s, nights: e.target.value }))}
                    />
                  </Field>
                </div>
              </Section>
            )}

            {/* Spec.md §13 decision 22: payment history — reference
                material, looked up occasionally, not a step in taking a
                payment (that's the always-visible Take Payment panel
                above). */}
            {rightPanel === 'paymentHistory' && (
              <Section
                title="Payment history"
                actions={closePanel}
                description="Cash counts right away. Other payments count once a manager verifies them. Refunds count right away unless a manager rejects them."
              >
                {paymentsStale && (
                  <div role="alert" className="flex flex-wrap items-center gap-3 text-sm font-medium text-danger-600">
                    <span>This list couldn't be refreshed, so recent payments may be missing.</span>
                    <Button type="button" variant="secondary" onClick={refetchPayments}>
                      Reload payments
                    </Button>
                  </div>
                )}
                {(!paymentsStale || payments.length > 0) && (
                  <DataTable columns={paymentColumns} rows={payments} rowKey={(p) => p.id} emptyMessage="No payments recorded yet." />
                )}
                {resultAt('paymentHistory')}
                {deletingPayment && (
                  <OpenedForm key={deletingPayment.payment.id}>
                    <div className="flex flex-col items-start gap-3 text-sm text-ink">
                      <p className="font-medium">
                        Delete the {formatPeso(deletingPayment.payment.amount)} {PAYMENT_METHOD_LABELS[deletingPayment.payment.method]} {deletingPayment.payment.kind === 'REFUND' ? 'refund' : 'payment'}? It is recorded with your name for the manager.
                      </p>
                      <VoidReason question="Why is it being deleted?" value={deletingPayment.answer} onChange={(answer) => setDeletingPayment({ ...deletingPayment, answer })} />
                      <div className="flex flex-wrap gap-2">
                        <Button variant="secondary" onClick={() => setDeletingPayment(null)}>
                          Keep payment
                        </Button>
                        <Button variant="danger" onClick={() => void handleDeletePayment()} disabled={deletingPayment.busy || !isReasonGiven(deletingPayment.answer)}>
                          {deletingPayment.busy ? 'Deleting…' : 'Delete this payment'}
                        </Button>
                      </div>
                    </div>
                  </OpenedForm>
                )}
              </Section>
            )}

          </div>
          </div>

          {/* Spec.md §13 decision 25: region 3 — the working area.
              Left (wider): "Next receipt", scoped explicitly to what
              the next receipt would bill — a charge leaves this list
              the instant some receipt covers it, not when a badge says
              so. Right (narrower): every issued receipt, newest first,
              always on screen — never a "Past receipts" button. */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
            <div ref={nextReceipt} className="scroll-mt-4 [&>section>div]:border-2 [&>section>div]:border-dashed [&>section>div]:border-gray-400">
            <Section
              title={
                <>
                  Next receipt <span className="ml-1 rounded-full border border-gray-300 px-2 py-0.5 align-middle text-xs font-medium text-ink-secondary">Not issued yet</span>
                </>
              }
              description="Charges that are not on a receipt yet."
            >
              <div className="flex items-center justify-between gap-3">
                <p className="text-sm text-ink-secondary">
                  {chargesStale
                    ? "This list couldn't be refreshed, so recent charges may be missing."
                    : activeCharges.length === 0 ? '' : `${activeCharges.length} charge${activeCharges.length === 1 ? '' : 's'}`}
                </p>
                {/* Spec.md §13 decision 25: display-only — computed
                    server-side from booking.referenceNo, never typed.
                    A peek, not a reservation: the real number is
                    allocated atomically at issuance, inside
                    issueReceipt's own transaction. */}
                <span className="shrink-0 rounded bg-brand-50 px-3 py-1 text-sm font-semibold text-brand-700">
                  Will be No. {preview.billingNumberPreview}
                </span>
              </div>
              <DataTable
                columns={folioColumns}
                rows={activeCharges}
                rowKey={(l) => l.id}
                emptyMessage="No charges waiting for a receipt."
                renderMobileActions={folioRowActions}
              />
              {resultAt('currentCharges')}
              {/* Spec.md §13 decision 17: the confirm-dialog-with-
                  required-reason UX for a cashier-editable amount. The
                  audit trail (FolioChargeOverride) is what substitutes
                  for a manager approval here, so a reason is required. */}
              {overridingChargeId && (
                <div className="flex flex-col gap-3 rounded-lg border border-amber-300 bg-amber-50 p-3">
                  <p className="text-sm font-medium text-ink">
                    Change the price of {folioCharges.find((c) => c.id === overridingChargeId)?.description}
                  </p>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <Field label="New price">
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        className={INPUT_CLASSES}
                        value={overrideUnitPrice}
                        onChange={(e) => setOverrideUnitPrice(e.target.value)}
                      />
                    </Field>
                    <Field label="Reason" hint="Required. It is saved with your name.">
                      <input className={INPUT_CLASSES} value={overrideReason} onChange={(e) => setOverrideReason(e.target.value)} />
                    </Field>
                    <div className="flex items-end gap-2">
                      <Button type="button" onClick={() => void handleOverride()} disabled={overriding}>
                        {overriding ? 'Saving…' : 'Save price'}
                      </Button>
                      <Button type="button" variant="secondary" onClick={cancelOverride}>
                        Cancel
                      </Button>
                    </div>
                  </div>
                  {resultAt('override')}
                </div>
              )}
              {/* Spec.md §13 decision 26 (2026-11-15): the client's own
                  finding — a derived deduction appearing with no
                  cashier action and no announcement is alarming, not
                  convenient, at a counter with a guest present. Shown
                  whenever credit exists, before the totals block below
                  that would otherwise just show its effect as a fait
                  accompli — says how much, from which payment, and
                  when, and lets the cashier decide per receipt. */}
              {!summaryError && preview.availableCredit.length > 0 && (
                <div className="flex flex-col gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm">
                  <p className="font-medium text-ink">The guest has paid this, and it isn't on a receipt yet</p>
                  <ul className="flex flex-col gap-1">
                    {preview.availableCredit.map((c) => (
                      <li key={c.paymentId} className="flex justify-between gap-2">
                        <span>
                          {PAYMENT_METHOD_LABELS[c.method]} —{' '}
                          {new Date(c.submittedAt).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' })}
                        </span>
                        <span>{formatPeso(c.amount)}</span>
                      </li>
                    ))}
                  </ul>
                  {preview.lines.length > 0 && (
                    <label className="flex items-center gap-2 text-ink-secondary">
                      <input
                        type="checkbox"
                        checked={applyAvailableCredit}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setApplyAvailableCredit(checked);
                          void runPreview({ applyAvailableCredit: checked });
                        }}
                      />
                      Take it off this receipt
                    </label>
                  )}
                </div>
              )}
              {/* Spec.md §13 decision 25: this panel's own total,
                  scoped to only these unreceipted lines — a different,
                  narrower number than the header box's whole-account
                  bridge above, clearly headed so the two are never
                  mistaken for each other. */}
              {summaryError && (
                <p className="rounded-lg border border-gray-200 bg-gray-50 p-3 text-sm font-medium text-ink">
                  The totals are out of date. Refresh them at the top of the page before issuing a receipt.
                </p>
              )}
              {preview.issueBlocker && !summaryError && (
                <p className="rounded-lg border border-gray-200 bg-gray-50 p-3 text-sm font-medium text-ink">{preview.issueBlocker.message}</p>
              )}
              {!preview.issueBlocker && !summaryError && (
              // Plain on purpose: this is a document being prepared, not what
              // the guest owes (decision 87).
              <div className="flex flex-col gap-1 border-t border-dashed border-gray-400 pt-3 text-sm text-ink">
                <div className="flex justify-between">
                  <span>Charges on this receipt</span>
                  <span>{formatPeso(preview.grandTotal)}</span>
                </div>
                <div className="flex justify-between">
                  <span>Less payments and discounts</span>
                  <span>-{formatPeso(preview.totalDeductions)}</span>
                </div>
                <div className="flex justify-between font-medium">
                  <span>This receipt's total</span>
                  <span>{formatPeso(preview.totalAmountDue)}</span>
                </div>
                <p className="text-xs text-ink-secondary">Prints as Total Amount Due. What the guest owes is at the top.</p>
              </div>
              )}
              {/* Spec.md §13 decision 26: the client's own finding — a
                  receipt reading ₱0.00 due while the account still
                  reads a balance needs explaining, or a cashier prints
                  and lets the guest leave still owing money. */}
              {!summaryError && !preview.issueBlocker && preview.totalAmountDue === 0 && preview.amountDue > 0 && (
                <p className="text-sm font-medium text-amber-700">
                  This receipt is fully paid, but the guest still owes {formatPeso(preview.amountDue)} for other charges.
                </p>
              )}
              <Button type="button" variant="secondary" onClick={() => void runPreview()} disabled={previewing}>
                {previewing ? 'Refreshing…' : 'Refresh totals'}
              </Button>
              {issueError && (
                <p role="alert" className="text-sm font-medium text-danger-600">
                  {issueError}
                </p>
              )}
              <form
                className="flex flex-col gap-4"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleIssue(false);
                }}
              >
                {/* Spec.md §13 decision 25: pre-filled from the signed-
                    in user rather than blank — still editable for the
                    rare case someone else actually prepared it. */}
                <Field label="Prepared by">
                  <input className={INPUT_CLASSES} value={preparedByName} onChange={(e) => setPreparedByName(e.target.value)} />
                </Field>
                <Button type="submit" disabled={issuing || !preparedByName.trim() || Boolean(preview.issueBlocker) || Boolean(summaryError) || previewing}>
                  {issuing ? 'Issuing…' : 'Issue receipt'}
                </Button>
              </form>
            </Section>
            </div>

            {/* Spec.md §13 decision 25: the receipts stack — every
                issued receipt for this booking, newest first
                (listReceiptsForBooking's own issuedAt: 'desc' order),
                each card self-contained: its own lines, its own
                totals, its own View/Void. Nothing here is behind a
                click. */}
            <div className="flex flex-col gap-4">
              <h2 className="text-base font-semibold text-ink">Receipts</h2>
              {receipts.length === 0 && <EmptyState message="No receipts issued yet." />}
              {receipts.map((r) => (
                <div key={r.id} ref={(node) => { receiptRefs.current[r.id] = node; }} className="scroll-mt-4">
                <Card>
                  <div className="flex flex-col gap-3">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-sm font-semibold text-ink">{r.billingNumberFull}</h3>
                      {r.status === 'VOIDED' && (
                        <span className="rounded-full bg-gray-200 px-2 py-0.5 text-xs font-medium text-ink-secondary">Voided</span>
                      )}
                    </div>
                    {/* Spec.md §13 decision 27 (2026-11-15): no more
                        per-line voided cross-reference — a receipted
                        charge is no longer individually touchable, so
                        its lines here can never disagree with the
                        card's own frozen total. A whole receipt is
                        either live or voided; see the card-level strike
                        below for the latter. */}
                    <ul className="flex flex-col gap-1 text-sm">
                      {r.lines.map((line, i) => (
                        <li key={i} className="flex justify-between gap-2">
                          <span>{line.description}</span>
                          <span>{formatPeso(line.amount)}</span>
                        </li>
                      ))}
                    </ul>
                    {/* Spec.md §13 decision 26 (2026-11-15): the
                        client's own finding — "Total Amount Due" here
                        read as live debt next to the header's own
                        "Amount due", when it's really the grand total
                        this receipt covered at issuance, frozen
                        (decision 13's immutable snapshot). Payments
                        since then have moved the real, current balance
                        — which only ever belongs in the header, never
                        duplicated here. A voided receipt's total is
                        struck through, same treatment as a voided line
                        above — it owes nothing, and (decision 20) its
                        charges are back in "Next receipt" now, so
                        this total describes history, not a live debt
                        either way. */}
                    <div
                      className={`flex justify-between border-t border-gray-200 pt-1 text-sm font-semibold text-ink ${r.status === 'VOIDED' ? 'text-ink-secondary line-through' : ''}`}
                    >
                      <span>Grand Total</span>
                      <span>{formatPeso(r.grandTotal)}</span>
                    </div>
                    {r.outOfDate && reissuing?.id !== r.id && voidingReceiptId !== r.id && <OutOfDateNotice outOfDate={r.outOfDate} busy={isReissuing} onReissue={() => void reissue(r.id)} />}
                    {reissuing?.id === r.id && (
                      <ReissueConfirm proposal={reissuing.proposal} busy={isReissuing} onConfirm={() => void reissue(r.id, { confirm: true })} onCancel={() => setReissuing(null)} />
                    )}
                    <div className="flex gap-2">
                      <Button variant="secondary" onClick={() => void viewReceipt(r.id)}>
                        View
                      </Button>
                      {r.status !== 'VOIDED' && (
                        <Button
                          variant="secondary"
                          onClick={() => openVoid(r.id)}
                        >
                          Void
                        </Button>
                      )}
                    </div>
                    {resultAt(`receipt:${r.id}`)}
                    {/* Spec.md §13 decision 20: voiding releases this
                        receipt's charges back to "Next receipt" for
                        re-billing (decision 18's incremental exclusion
                        — no special-case code needed for that). */}
                    {voidingReceiptId === r.id && (
                      <div className="flex flex-wrap items-end gap-3 rounded-lg border border-amber-300 bg-amber-50 p-3">
                        <VoidCostNotice
                          cost={r.voidCost ?? { discounts: [], leftBehind: [] }}
                          isOutOfDate={Boolean(r.outOfDate)}
                          busy={isReissuing}
                          onReissue={() => {
                            setVoidingReceiptId(null);
                            void reissue(r.id);
                          }}
                        />
                        <VoidReason question="Why is it being voided?" value={voidAnswer} onChange={setVoidAnswer} />
                        <Button type="button" onClick={() => void handleVoidReceipt()} disabled={voidingReceipt || !isReasonGiven(voidAnswer)}>
                          {voidingReceipt ? 'Voiding…' : 'Confirm void'}
                        </Button>
                        <Button type="button" variant="secondary" onClick={() => setVoidingReceiptId(null)}>
                          Cancel
                        </Button>
                      </div>
                    )}
                  </div>
                </Card>
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

// Print layout, matching the sample Acknowledgement Receipt's own
// columns (Items | Price | Quantity/Days | Total) and totals block
// shape (Grand Total / Deductions / Total Amount Due). Browser print
// only for this stage — no PDF dependency, per the approved build plan
// (§4: "ship browser-print-only in stage 1 [of printing]; add
// server-side PDF generation later only if actually needed").
// Spec.md §13 decision 20 (2026-11-06): `viewedPast` distinguishes this
// from the just-issued flow so "Receipt issued" doesn't misdescribe a
// receipt that was merely reopened via the Past Receipts table's own
// "View" action (GET /receipts/:id) — same component, same printable
// layout either way, just the header text.
// Why the nights are fewer than the days between the two dates, such as
// "no room held on the nights of Dec 29–30".
function noRoomNote(nights: string[]): string {
  const day = (key: string) => new Date(`${key}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const runs: string[][] = [];
  for (const night of nights) {
    const run = runs.at(-1);
    if (run && Date.parse(night) - Date.parse(run.at(-1)!) === 86_400_000) run.push(night);
    else runs.push([night]);
  }
  const text = runs.map((run) => {
    const [first, last] = [day(run[0]!), day(run.at(-1)!)];
    if (first === last) return first;
    return first.slice(0, 3) === last.slice(0, 3) ? `${first}–${last.slice(4)}` : `${first}–${last}`;
  });
  return `no room held on the night${nights.length === 1 ? '' : 's'} of ${text.join(', ')}`;
}

function manilaDate(iso: string | null): string | null {
  return iso && new Date(iso).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' });
}

// "14:00" as "02:00:00 PM", the client's format. Text only: no date or
// timezone is involved.
function clockTime(time: string): string {
  const [hour, minute] = time.split(':') as [string, string];
  return `${String(Number(hour) % 12 || 12).padStart(2, '0')}:${minute}:00 ${Number(hour) < 12 ? 'AM' : 'PM'}`;
}

const LINES_KEPT_WITH_TOTALS = 2;

function IssuedReceiptView({
  receipt,
  onStartAnother,
  viewedPast = false,
  replaces,
  outOfDate,
  onReissue,
}: {
  receipt: IssuedReceipt;
  onStartAnother: () => void;
  viewedPast?: boolean;
  // The voided receipt this one was issued in place of.
  replaces: string | null;
  outOfDate: ReceiptOutOfDate | null;
  onReissue: () => void;
}) {
  // The standard times describe an overnight stay. On a day tour they
  // would print a check-out two hours before the check-in.
  const isDayTour = receipt.checkInDate !== null && manilaDate(receipt.checkInDate) === manilaDate(receipt.checkOutDate);
  const lineRow = (line: ComputedLine, i: number) => (
    <tr key={i} className="border-b border-gray-100">
      <td className="py-1 pr-2">{line.description}</td>
      <td className="py-1 pr-2">{line.unitPrice.toLocaleString('en-PH', { minimumFractionDigits: 2 })}</td>
      <td className="py-1 pr-2">{line.qty}</td>
      <td className="py-1">{formatPeso(line.amount)}</td>
    </tr>
  );
  const stayDate = (iso: string | null, time: string | null) =>
    [manilaDate(iso), iso && time && !isDayTour && clockTime(time)].filter(Boolean).join(' ');
  return (
    <div className="receipt-page flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
        <PageHeader title={viewedPast ? 'Receipt' : 'Receipt issued'} description={receipt.billingNumberFull} />
        <div className="flex gap-3">
          <Button type="button" onClick={() => window.print()}>
            Print
          </Button>
          <Button type="button" variant="secondary" onClick={onStartAnother}>
            Back to the bill
          </Button>
        </div>
      </div>

      {replaces && (
        <p role="status" className="rounded-lg border-2 border-warning-600 bg-warning-50 p-3 text-sm font-medium text-ink print:hidden">
          This replaces {replaces}, which is now void. Take back the guest's copy of {replaces} before giving them this one.
        </p>
      )}
      {outOfDate && (
        <div className="print:hidden">
          <OutOfDateNotice outOfDate={outOfDate} busy={false} onReissue={onReissue} />
        </div>
      )}

      <Card className="mx-auto w-full max-w-2xl print:max-w-none print:rounded-none print:border-0 print:p-0">
        <div className="receipt-body flex flex-col gap-4">
          <div className="receipt-header flex items-start justify-between gap-4">
            <div className="flex items-center gap-3">
              {receipt.resort.logo && <img src={receipt.resort.logo.url} alt="" className="h-16 w-16 object-contain" />}
              <div className="text-sm">
                <p className="font-semibold text-ink">{receipt.resort.name}</p>
                <p className="text-ink-secondary">{receipt.resort.address}</p>
                {receipt.resort.cellNo && <p className="text-ink-secondary">Cell No. {receipt.resort.cellNo}</p>}
                {receipt.resort.contactNo && <p className="text-ink-secondary">Contact No. {receipt.resort.contactNo}</p>}
                {receipt.resort.website && <p className="text-ink-secondary">Website: {receipt.resort.website}</p>}
                {receipt.resort.facebookUrl && <p className="text-ink-secondary">Facebook: {receipt.resort.facebookUrl}</p>}
              </div>
            </div>
            <div className="rounded bg-brand-50 px-3 py-1 text-right text-sm font-semibold text-brand-700">
              Billing No.
              <br />
              {receipt.billingNumberFull}
            </div>
          </div>

          <h1 className="text-center text-lg font-semibold text-ink">ACKNOWLEDGEMENT RECEIPT</h1>

          {/* The client's own labels (decision 63), who on the left and the
              stay on the right (decision 97). Every label always prints:
              staff write in whatever is blank by hand. One column on a
              phone, two on paper. */}
          <dl className="grid gap-x-6 text-sm leading-tight sm:grid-cols-2 print:grid-cols-2">
            {[
              ['Date', manilaDate(receipt.issuedAt), 'who'],
              ['Bill to', receipt.guest.name, 'who'],
              ['Contact No.', receipt.guest.contactNo, 'who'],
              ['Email', receipt.guest.email, 'wide'],
              ['Address', receipt.guest.address, 'wide'],
              ['Check-in Date', stayDate(receipt.checkInDate, receipt.resort.checkInTime), 'stay', 'sm:row-start-1 print:row-start-1'],
              ['Check-out Date', stayDate(receipt.checkOutDate, receipt.resort.checkOutTime), 'stay', 'sm:row-start-2 print:row-start-2'],
              ['No. of Nights of Stay', [receipt.nightsOfStay, receipt.nightsNotHeld.length > 0 && `(${noRoomNote(receipt.nightsNotHeld)})`].filter((part) => part !== null && part !== false).join(' '), 'stay', 'sm:row-start-3 print:row-start-3'],
            ].map(([label, value, place, row]) => (
              <div key={label} className={`flex min-w-0 ${place === 'stay' ? `sm:col-start-2 print:col-start-2 ${row}` : place === 'wide' ? 'sm:col-span-2 print:col-span-2' : 'sm:col-start-1 print:col-start-1'}`}>
                <dt className={`shrink-0 ${place === 'stay' ? 'w-36' : 'w-36 sm:w-24 print:w-24'}`}>{label}:</dt>
                <dd className="min-w-0 break-words">{value}</dd>
              </div>
            ))}
          </dl>

          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-gray-300">
                <th className="py-1 pr-2 font-medium">Items</th>
                <th className="py-1 pr-2 font-medium">Price</th>
                <th className="py-1 pr-2 font-medium">Quantity/Days</th>
                <th className="py-1 font-medium">Total</th>
              </tr>
            </thead>
            <tbody>{receipt.lines.slice(0, -LINES_KEPT_WITH_TOTALS).map(lineRow)}</tbody>
            {/* One group that a page break can't divide, so the totals never
                print on a page without lines above them. */}
            <tbody className="receipt-closing">
              {receipt.lines.slice(-LINES_KEPT_WITH_TOTALS).map(lineRow)}
              <tr>
                <td colSpan={4} className="pt-4">
          <div className="flex flex-col gap-4">
          <div className="ml-auto flex w-full max-w-sm flex-col gap-1 text-sm">
            <div className="flex justify-between">
              <span>Grand Total</span>
              <span>{formatPeso(receipt.grandTotal)}</span>
            </div>
            {receipt.deductions.length > 0 && (
              <>
                <span className="font-medium">Deductions:</span>
                {receipt.deductions.map((d, i) => (
                  <div key={i} className="flex justify-between pl-2">
                    <span>{d.label}</span>
                    <span>-{formatPeso(d.amount)}</span>
                  </div>
                ))}
              </>
            )}
            {/* The largest figure on the receipt (decision 65): what is still
                to be handed over, by the guest or, in credit, by the resort.
                Total Amount Due is what this receipt bills, whether or not
                it has since been paid. */}
            <div className="flex items-baseline justify-between gap-4 border-t border-gray-300 pt-1 font-bold text-ink">
              <span className="text-lg">{receipt.outstandingBalance < 0 ? 'Guest Credit' : 'Running Balance'}</span>
              <span className="text-2xl">{formatPeso(Math.abs(receipt.outstandingBalance))}</span>
            </div>
            <div className="flex justify-between text-ink">
              <span>TOTAL AMOUNT DUE</span>
              <span>{formatPeso(receipt.totalAmountDue)}</span>
            </div>
          </div>

          <p className="text-sm text-ink-secondary">Prepared by: {receipt.preparedByName}</p>
          </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}
