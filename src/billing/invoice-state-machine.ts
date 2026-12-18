import {
  InvoiceType,
  PaymentOrderKind,
  PaymentOrderStatus,
  type PaymentOrder,
} from '../generated/prisma/client.js';
import { AppError } from '../utils/errors.js';

/**
 * Canonical financial invoice record backed directly by the `payment_orders` table.
 * Reuses the existing payment model without introducing duplicate invoice/payment tables.
 */
export type InvoiceRecord = PaymentOrder;
export type InvoiceStatus = PaymentOrderStatus;

export const PAID_INVOICE_STATUSES: ReadonlySet<PaymentOrderStatus> = new Set<PaymentOrderStatus>([
  PaymentOrderStatus.PAID,
  PaymentOrderStatus.OVERPAID,
]);

export const UNPAID_INVOICE_STATUSES: ReadonlySet<PaymentOrderStatus> = new Set<PaymentOrderStatus>(
  [
    PaymentOrderStatus.PENDING,
    PaymentOrderStatus.AWAITING_PAYMENT,
    PaymentOrderStatus.VERIFYING,
    PaymentOrderStatus.EXPIRED,
    PaymentOrderStatus.FAILED,
    PaymentOrderStatus.CANCELLED,
    PaymentOrderStatus.UNDERPAID,
  ],
);

export const OPEN_INVOICE_STATUSES: ReadonlySet<PaymentOrderStatus> = new Set<PaymentOrderStatus>([
  PaymentOrderStatus.PENDING,
  PaymentOrderStatus.AWAITING_PAYMENT,
  PaymentOrderStatus.VERIFYING,
  PaymentOrderStatus.UNDERPAID,
]);

export const TERMINAL_NON_PAID_INVOICE_STATUSES: ReadonlySet<PaymentOrderStatus> =
  new Set<PaymentOrderStatus>([
    PaymentOrderStatus.EXPIRED,
    PaymentOrderStatus.FAILED,
    PaymentOrderStatus.CANCELLED,
  ]);

/**
 * Valid invoice status transition graph.
 *
 * Critical financial invariants:
 * - Supports PENDING, PAID, EXPIRED, FAILED, CANCELLED, UNDERPAID, OVERPAID
 *   (plus provider workflow states AWAITING_PAYMENT, VERIFYING, REVIEW_REQUIRED, DISPUTED, REVERSED).
 * - A paid invoice (PAID or OVERPAID) MUST NEVER revert to any unpaid status.
 * - Terminal non-paid invoices (EXPIRED, FAILED, CANCELLED) cannot revert to open states.
 * - REVERSED is strictly terminal.
 */
export const ALLOWED_INVOICE_TRANSITIONS: Readonly<
  Record<PaymentOrderStatus, ReadonlySet<PaymentOrderStatus>>
> = {
  [PaymentOrderStatus.PENDING]: new Set<PaymentOrderStatus>([
    PaymentOrderStatus.AWAITING_PAYMENT,
    PaymentOrderStatus.VERIFYING,
    PaymentOrderStatus.UNDERPAID,
    PaymentOrderStatus.PAID,
    PaymentOrderStatus.OVERPAID,
    PaymentOrderStatus.EXPIRED,
    PaymentOrderStatus.FAILED,
    PaymentOrderStatus.CANCELLED,
    PaymentOrderStatus.REVIEW_REQUIRED,
    PaymentOrderStatus.DISPUTED,
    PaymentOrderStatus.REVERSED,
  ]),
  [PaymentOrderStatus.AWAITING_PAYMENT]: new Set<PaymentOrderStatus>([
    PaymentOrderStatus.VERIFYING,
    PaymentOrderStatus.UNDERPAID,
    PaymentOrderStatus.PAID,
    PaymentOrderStatus.OVERPAID,
    PaymentOrderStatus.EXPIRED,
    PaymentOrderStatus.FAILED,
    PaymentOrderStatus.CANCELLED,
    PaymentOrderStatus.REVIEW_REQUIRED,
    PaymentOrderStatus.DISPUTED,
    PaymentOrderStatus.REVERSED,
  ]),
  [PaymentOrderStatus.VERIFYING]: new Set<PaymentOrderStatus>([
    PaymentOrderStatus.UNDERPAID,
    PaymentOrderStatus.PAID,
    PaymentOrderStatus.OVERPAID,
    PaymentOrderStatus.EXPIRED,
    PaymentOrderStatus.FAILED,
    PaymentOrderStatus.CANCELLED,
    PaymentOrderStatus.REVIEW_REQUIRED,
    PaymentOrderStatus.DISPUTED,
    PaymentOrderStatus.REVERSED,
  ]),
  [PaymentOrderStatus.UNDERPAID]: new Set<PaymentOrderStatus>([
    PaymentOrderStatus.VERIFYING,
    PaymentOrderStatus.PAID,
    PaymentOrderStatus.OVERPAID,
    PaymentOrderStatus.EXPIRED,
    PaymentOrderStatus.FAILED,
    PaymentOrderStatus.CANCELLED,
    PaymentOrderStatus.REVIEW_REQUIRED,
    PaymentOrderStatus.DISPUTED,
    PaymentOrderStatus.REVERSED,
  ]),
  [PaymentOrderStatus.PAID]: new Set<PaymentOrderStatus>([
    PaymentOrderStatus.REVIEW_REQUIRED,
    PaymentOrderStatus.DISPUTED,
    PaymentOrderStatus.REVERSED,
  ]),
  [PaymentOrderStatus.OVERPAID]: new Set<PaymentOrderStatus>([
    PaymentOrderStatus.REVIEW_REQUIRED,
    PaymentOrderStatus.DISPUTED,
    PaymentOrderStatus.REVERSED,
  ]),
  [PaymentOrderStatus.EXPIRED]: new Set<PaymentOrderStatus>([
    PaymentOrderStatus.REVIEW_REQUIRED,
    PaymentOrderStatus.DISPUTED,
    PaymentOrderStatus.REVERSED,
  ]),
  [PaymentOrderStatus.FAILED]: new Set<PaymentOrderStatus>([
    PaymentOrderStatus.REVIEW_REQUIRED,
    PaymentOrderStatus.DISPUTED,
    PaymentOrderStatus.REVERSED,
  ]),
  [PaymentOrderStatus.CANCELLED]: new Set<PaymentOrderStatus>([
    PaymentOrderStatus.REVIEW_REQUIRED,
    PaymentOrderStatus.DISPUTED,
    PaymentOrderStatus.REVERSED,
  ]),
  [PaymentOrderStatus.REVIEW_REQUIRED]: new Set<PaymentOrderStatus>([
    PaymentOrderStatus.DISPUTED,
    PaymentOrderStatus.REVERSED,
  ]),
  [PaymentOrderStatus.DISPUTED]: new Set<PaymentOrderStatus>([PaymentOrderStatus.REVERSED]),
  [PaymentOrderStatus.REVERSED]: new Set<PaymentOrderStatus>(),
};

export class InvalidInvoiceStateTransitionError extends AppError {
  public readonly from: PaymentOrderStatus;
  public readonly to: PaymentOrderStatus;

  public constructor(from: PaymentOrderStatus, to: PaymentOrderStatus) {
    super(
      `Invalid invoice state transition from ${from} to ${to}`,
      'INVALID_INVOICE_STATE_TRANSITION',
    );
    this.from = from;
    this.to = to;
  }
}

export function mapPaymentOrderKindToInvoiceType(kind: PaymentOrderKind): InvoiceType {
  return kind === PaymentOrderKind.LIFETIME_ACCESS
    ? InvoiceType.LIFETIME_PURCHASE
    : InvoiceType.CREDIT_PURCHASE;
}

export function mapInvoiceTypeToPaymentOrderKind(invoiceType: InvoiceType): PaymentOrderKind {
  return invoiceType === InvoiceType.LIFETIME_PURCHASE
    ? PaymentOrderKind.LIFETIME_ACCESS
    : PaymentOrderKind.CREDIT_PACK;
}

export function isPaidInvoiceStatus(status: PaymentOrderStatus): boolean {
  return PAID_INVOICE_STATUSES.has(status);
}

export function isUnpaidInvoiceStatus(status: PaymentOrderStatus): boolean {
  return UNPAID_INVOICE_STATUSES.has(status);
}

export function isOpenInvoiceStatus(status: PaymentOrderStatus): boolean {
  return OPEN_INVOICE_STATUSES.has(status);
}

export function isTerminalNonPaidInvoiceStatus(status: PaymentOrderStatus): boolean {
  return TERMINAL_NON_PAID_INVOICE_STATUSES.has(status);
}

export function isValidInvoiceTransition(
  from: PaymentOrderStatus,
  to: PaymentOrderStatus,
  options?: { readonly allowSameState?: boolean },
): boolean {
  if (from === to) {
    return options?.allowSameState ?? false;
  }
  if (isPaidInvoiceStatus(from) && isUnpaidInvoiceStatus(to)) {
    return false;
  }
  return ALLOWED_INVOICE_TRANSITIONS[from].has(to);
}

export function assertValidInvoiceTransition(
  from: PaymentOrderStatus,
  to: PaymentOrderStatus,
  options?: { readonly allowSameState?: boolean },
): void {
  if (!isValidInvoiceTransition(from, to, options)) {
    throw new InvalidInvoiceStateTransitionError(from, to);
  }
}
