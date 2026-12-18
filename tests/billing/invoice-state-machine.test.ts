import { describe, expect, it } from 'vitest';
import {
  ALLOWED_INVOICE_TRANSITIONS,
  InvalidInvoiceStateTransitionError,
  OPEN_INVOICE_STATUSES,
  PAID_INVOICE_STATUSES,
  TERMINAL_NON_PAID_INVOICE_STATUSES,
  UNPAID_INVOICE_STATUSES,
  assertValidInvoiceTransition,
  isOpenInvoiceStatus,
  isPaidInvoiceStatus,
  isTerminalNonPaidInvoiceStatus,
  isUnpaidInvoiceStatus,
  isValidInvoiceTransition,
  mapInvoiceTypeToPaymentOrderKind,
  mapPaymentOrderKindToInvoiceType,
} from '../../src/billing/invoice-state-machine.js';
import {
  InvoiceType,
  PaymentOrderKind,
  PaymentOrderStatus,
} from '../../src/generated/prisma/client.js';

describe('Phase 1: Invoice State Machine & Financial Type Mappings', () => {
  it('supports all required invoice statuses and classifies paid, unpaid, open, and terminal states accurately', () => {
    const requiredStatuses: readonly PaymentOrderStatus[] = [
      PaymentOrderStatus.PENDING,
      PaymentOrderStatus.PAID,
      PaymentOrderStatus.EXPIRED,
      PaymentOrderStatus.FAILED,
      PaymentOrderStatus.CANCELLED,
      PaymentOrderStatus.UNDERPAID,
      PaymentOrderStatus.OVERPAID,
    ];

    for (const status of requiredStatuses) {
      expect(ALLOWED_INVOICE_TRANSITIONS[status]).toBeDefined();
    }

    expect([...PAID_INVOICE_STATUSES].sort()).toEqual(
      [PaymentOrderStatus.OVERPAID, PaymentOrderStatus.PAID].sort(),
    );
    expect(isPaidInvoiceStatus(PaymentOrderStatus.PAID)).toBe(true);
    expect(isPaidInvoiceStatus(PaymentOrderStatus.OVERPAID)).toBe(true);
    expect(isPaidInvoiceStatus(PaymentOrderStatus.PENDING)).toBe(false);
    expect(isPaidInvoiceStatus(PaymentOrderStatus.UNDERPAID)).toBe(false);

    for (const status of UNPAID_INVOICE_STATUSES) {
      expect(isUnpaidInvoiceStatus(status)).toBe(true);
      expect(isPaidInvoiceStatus(status)).toBe(false);
    }

    for (const status of OPEN_INVOICE_STATUSES) {
      expect(isOpenInvoiceStatus(status)).toBe(true);
    }
    expect(isOpenInvoiceStatus(PaymentOrderStatus.PAID)).toBe(false);
    expect(isOpenInvoiceStatus(PaymentOrderStatus.EXPIRED)).toBe(false);
    expect(isOpenInvoiceStatus(PaymentOrderStatus.FAILED)).toBe(false);
    expect(isOpenInvoiceStatus(PaymentOrderStatus.CANCELLED)).toBe(false);

    for (const status of TERMINAL_NON_PAID_INVOICE_STATUSES) {
      expect(isTerminalNonPaidInvoiceStatus(status)).toBe(true);
    }
  });

  it('strictly forbids reverting PAID or OVERPAID invoices back to ANY unpaid status', () => {
    for (const paidStatus of PAID_INVOICE_STATUSES) {
      for (const unpaidStatus of UNPAID_INVOICE_STATUSES) {
        expect(isValidInvoiceTransition(paidStatus, unpaidStatus)).toBe(false);
        expect(() => {
          assertValidInvoiceTransition(paidStatus, unpaidStatus);
        }).toThrow(InvalidInvoiceStateTransitionError);
      }
      // Cannot flip between PAID and OVERPAID once settled either
      const otherPaid =
        paidStatus === PaymentOrderStatus.PAID
          ? PaymentOrderStatus.OVERPAID
          : PaymentOrderStatus.PAID;
      expect(isValidInvoiceTransition(paidStatus, otherPaid)).toBe(false);
    }
  });

  it('strictly forbids reopening EXPIRED, FAILED, CANCELLED, or REVERSED invoices', () => {
    for (const terminalStatus of [
      PaymentOrderStatus.EXPIRED,
      PaymentOrderStatus.FAILED,
      PaymentOrderStatus.CANCELLED,
    ]) {
      for (const openStatus of OPEN_INVOICE_STATUSES) {
        expect(isValidInvoiceTransition(terminalStatus, openStatus)).toBe(false);
      }
      expect(isValidInvoiceTransition(terminalStatus, PaymentOrderStatus.PAID)).toBe(false);
      expect(isValidInvoiceTransition(terminalStatus, PaymentOrderStatus.OVERPAID)).toBe(false);
      // Flagging for manual review / dispute / reversal remains auditable
      expect(isValidInvoiceTransition(terminalStatus, PaymentOrderStatus.REVIEW_REQUIRED)).toBe(
        true,
      );
    }

    for (const status of Object.values(PaymentOrderStatus)) {
      expect(isValidInvoiceTransition(PaymentOrderStatus.REVERSED, status)).toBe(false);
    }
  });

  it('permits valid invoice lifecycles across PENDING, UNDERPAID, PAID, OVERPAID, EXPIRED, FAILED, and CANCELLED', () => {
    const validPairs: ReadonlyArray<readonly [PaymentOrderStatus, PaymentOrderStatus]> = [
      [PaymentOrderStatus.PENDING, PaymentOrderStatus.AWAITING_PAYMENT],
      [PaymentOrderStatus.PENDING, PaymentOrderStatus.PAID],
      [PaymentOrderStatus.PENDING, PaymentOrderStatus.OVERPAID],
      [PaymentOrderStatus.PENDING, PaymentOrderStatus.EXPIRED],
      [PaymentOrderStatus.PENDING, PaymentOrderStatus.FAILED],
      [PaymentOrderStatus.PENDING, PaymentOrderStatus.CANCELLED],
      [PaymentOrderStatus.PENDING, PaymentOrderStatus.UNDERPAID],
      [PaymentOrderStatus.AWAITING_PAYMENT, PaymentOrderStatus.VERIFYING],
      [PaymentOrderStatus.AWAITING_PAYMENT, PaymentOrderStatus.UNDERPAID],
      [PaymentOrderStatus.AWAITING_PAYMENT, PaymentOrderStatus.PAID],
      [PaymentOrderStatus.AWAITING_PAYMENT, PaymentOrderStatus.OVERPAID],
      [PaymentOrderStatus.AWAITING_PAYMENT, PaymentOrderStatus.EXPIRED],
      [PaymentOrderStatus.AWAITING_PAYMENT, PaymentOrderStatus.FAILED],
      [PaymentOrderStatus.AWAITING_PAYMENT, PaymentOrderStatus.CANCELLED],
      [PaymentOrderStatus.UNDERPAID, PaymentOrderStatus.PAID],
      [PaymentOrderStatus.UNDERPAID, PaymentOrderStatus.OVERPAID],
      [PaymentOrderStatus.UNDERPAID, PaymentOrderStatus.EXPIRED],
      [PaymentOrderStatus.PAID, PaymentOrderStatus.REVIEW_REQUIRED],
      [PaymentOrderStatus.PAID, PaymentOrderStatus.DISPUTED],
      [PaymentOrderStatus.PAID, PaymentOrderStatus.REVERSED],
      [PaymentOrderStatus.OVERPAID, PaymentOrderStatus.DISPUTED],
    ];

    for (const [from, to] of validPairs) {
      expect(isValidInvoiceTransition(from, to)).toBe(true);
      expect(() => {
        assertValidInvoiceTransition(from, to);
      }).not.toThrow();
    }

    // Same-state transition requires explicit allowSameState: true
    expect(isValidInvoiceTransition(PaymentOrderStatus.PENDING, PaymentOrderStatus.PENDING)).toBe(
      false,
    );
    expect(
      isValidInvoiceTransition(PaymentOrderStatus.PENDING, PaymentOrderStatus.PENDING, {
        allowSameState: true,
      }),
    ).toBe(true);
  });

  it('maps InvoiceType and PaymentOrderKind bidirectionally with exact equivalence', () => {
    expect(mapPaymentOrderKindToInvoiceType(PaymentOrderKind.LIFETIME_ACCESS)).toBe(
      InvoiceType.LIFETIME_PURCHASE,
    );
    expect(mapPaymentOrderKindToInvoiceType(PaymentOrderKind.CREDIT_PACK)).toBe(
      InvoiceType.CREDIT_PURCHASE,
    );
    expect(mapInvoiceTypeToPaymentOrderKind(InvoiceType.LIFETIME_PURCHASE)).toBe(
      PaymentOrderKind.LIFETIME_ACCESS,
    );
    expect(mapInvoiceTypeToPaymentOrderKind(InvoiceType.CREDIT_PURCHASE)).toBe(
      PaymentOrderKind.CREDIT_PACK,
    );
  });
});
