// Build plan stage 3 (spec.md §13 decision 13, 2026-11-04): key arrays
// and labels for the FolioCharge/Payment/Receipt enums, same
// REMITTANCE_STATUS_KEYS-style pattern as remittance.ts — mirrors the
// Prisma enums in schema.prisma exactly; keep both in sync by hand,
// same as every other enum pair in this codebase.

export const FOLIO_CHARGE_SOURCE_KEYS = ['ROOM', 'EXCLUSIVE', 'FNB', 'AMENITY', 'DEPOSIT', 'DAMAGE', 'PENALTY', 'MISC'] as const;
export type FolioChargeSourceKey = (typeof FOLIO_CHARGE_SOURCE_KEYS)[number];
export const FOLIO_CHARGE_SOURCE_LABELS: Record<FolioChargeSourceKey, string> = {
  ROOM: 'Room',
  EXCLUSIVE: 'Exclusive use',
  FNB: 'Food & beverage',
  AMENITY: 'Amenity',
  DEPOSIT: 'Deposit',
  DAMAGE: 'Damage',
  PENALTY: 'Penalty',
  MISC: 'Other',
};

export const FOLIO_CHARGE_STATUS_KEYS = ['POSTED', 'VOIDED'] as const;
export type FolioChargeStatusKey = (typeof FOLIO_CHARGE_STATUS_KEYS)[number];

// Spec.md §13 decision 38 (2026-11-19, built 2026-11-26): ROOM-only —
// identified explicitly by the cashier, never inferred from identical
// check-in/check-out dates. Defaults to OVERNIGHT.
export const CHARGE_TYPE_KEYS = ['OVERNIGHT', 'DAY_TOUR'] as const;
export type ChargeTypeKey = (typeof CHARGE_TYPE_KEYS)[number];
export const CHARGE_TYPE_LABELS: Record<ChargeTypeKey, string> = {
  OVERNIGHT: 'Overnight',
  DAY_TOUR: 'Day tour',
};

export const PAYMENT_METHOD_KEYS = ['GCASH', 'BANK', 'CASH', 'CARD', 'OTHER'] as const;
export type PaymentMethodKey = (typeof PAYMENT_METHOD_KEYS)[number];
export const PAYMENT_METHOD_LABELS: Record<PaymentMethodKey, string> = {
  GCASH: 'GCash',
  BANK: 'Bank transfer',
  CASH: 'Cash',
  CARD: 'Card',
  OTHER: 'Other',
};

export const PAYMENT_KIND_KEYS = ['DOWNPAYMENT', 'BALANCE', 'FULL', 'REFUND'] as const;
export type PaymentKindKey = (typeof PAYMENT_KIND_KEYS)[number];
export const PAYMENT_KIND_LABELS: Record<PaymentKindKey, string> = {
  DOWNPAYMENT: 'Downpayment',
  BALANCE: 'Balance',
  FULL: 'Full payment',
  REFUND: 'Refund',
};

export const PAYMENT_STATUS_KEYS = ['PENDING', 'VERIFIED', 'REJECTED'] as const;
export type PaymentStatusKey = (typeof PAYMENT_STATUS_KEYS)[number];
export const PAYMENT_STATUS_LABELS: Record<PaymentStatusKey, string> = {
  PENDING: 'Pending',
  VERIFIED: 'Verified',
  REJECTED: 'Rejected',
};

export const RECEIPT_STATUS_KEYS = ['ISSUED', 'VOIDED'] as const;
export type ReceiptStatusKey = (typeof RECEIPT_STATUS_KEYS)[number];
export const RECEIPT_STATUS_LABELS: Record<ReceiptStatusKey, string> = {
  ISSUED: 'Issued',
  VOIDED: 'Voided',
};

// Why a receipt was voided (decision 95), or a booking or payment deleted
// (decision 96). Chosen, not typed, so reports can
// count it. Adding a reason is safe. Never change what an existing one means:
// voids already recorded under it would change meaning too. To retire one,
// leave it here and drop it from VOID_REASONS_TO_CHOOSE.
export const VOID_REASON_KEYS = [
  'WRONG_BOOKING_NUMBER',
  'GUEST_CANCELLED',
  'ROOMS_CHANGED',
  'WRONG_CHARGE',
  'WRONG_DISCOUNT',
  'WRONG_PAYMENT',
  'WRONG_DETAILS',
  'OTHER',
  'REISSUED_FOR_PAYMENT',
] as const;
export type VoidReasonKey = (typeof VOID_REASON_KEYS)[number];
export const VOID_REASON_LABELS: Record<VoidReasonKey, string> = {
  WRONG_BOOKING_NUMBER: 'Wrong booking number',
  GUEST_CANCELLED: 'Guest cancelled',
  ROOMS_CHANGED: 'Room cancelled or changed',
  WRONG_CHARGE: 'Wrong price or charge',
  WRONG_DISCOUNT: 'Wrong or missing discount',
  WRONG_PAYMENT: 'Wrong payment',
  WRONG_DETAILS: 'Wrong name, dates or details',
  OTHER: 'Other',
  REISSUED_FOR_PAYMENT: 'Reissued to show payment',
};
// What a person can choose. "Reissued" is recorded only by Void and reissue,
// so it always means that button was used.
export const VOID_REASONS_TO_CHOOSE = [
  'WRONG_BOOKING_NUMBER',
  'GUEST_CANCELLED',
  'ROOMS_CHANGED',
  'WRONG_CHARGE',
  'WRONG_DISCOUNT',
  'WRONG_PAYMENT',
  'WRONG_DETAILS',
  'OTHER',
] as const satisfies readonly VoidReasonKey[];

// What a deletion log row records (decision 96).
export const DELETION_KIND_KEYS = ['BOOKING', 'PAYMENT', 'NO_SHOW'] as const;
export type DeletionKindKey = (typeof DELETION_KIND_KEYS)[number];
export const DELETION_KIND_LABELS: Record<DeletionKindKey, string> = {
  BOOKING: 'Booking deleted',
  PAYMENT: 'Payment deleted',
  NO_SHOW: 'Marked no-show',
};

// Client decision, 2026-11-04 (the sample receipt's own "Deductions"
// block — see spec.md §13 decision 13 and Receipt's own schema.prisma
// comment): Downpayment, a discount (promo/senior/PWD), and a refund/
// correction are each their own row, not independent scalar fields.
// Senior and PWD get their own values rather than one generic DISCOUNT
// since both are PH statutory discounts (RA 9994, RA 10754) worth
// reporting separately later.
export const RECEIPT_DEDUCTION_TYPE_KEYS = [
  'DOWNPAYMENT',
  'DISCOUNT_PROMO',
  'DISCOUNT_SENIOR',
  'DISCOUNT_PWD',
  'REFUND_CORRECTION',
] as const;
export type ReceiptDeductionTypeKey = (typeof RECEIPT_DEDUCTION_TYPE_KEYS)[number];
export const RECEIPT_DEDUCTION_TYPE_LABELS: Record<ReceiptDeductionTypeKey, string> = {
  DOWNPAYMENT: 'Downpayment',
  DISCOUNT_PROMO: 'Discount (promo)',
  DISCOUNT_SENIOR: 'Discount (senior citizen)',
  DISCOUNT_PWD: 'Discount (PWD)',
  REFUND_CORRECTION: 'Correction',
};
