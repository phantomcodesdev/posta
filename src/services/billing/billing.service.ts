import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import {
  buildCreditPackFromRecord,
  formatCurrencyCents,
  parseDecimalAmountToCents,
  validateCreditPackagePricing,
  type CreditPackDefinition,
} from '../../billing/credit-packs.js';
import type {
  CustomCreditPurchaseCalculationResult,
  CustomCreditPurchaseValidationErrorCode,
} from '../../billing/credit-purchase-calculator.js';
import type {
  NormalizedProviderPaymentStatus,
  PaymentProviderAdapter,
} from '../../billing/payment-provider.js';
import {
  PAID_INVOICE_STATUSES,
  isPaidInvoiceStatus,
  isTerminalNonPaidInvoiceStatus,
  isValidInvoiceTransition,
} from '../../billing/invoice-state-machine.js';
import {
  AccountAccessState,
  CreditCategory,
  CreditTransactionType,
  InvoiceType,
  PaymentOrderKind,
  PaymentOrderStatus,
  PaymentProvider,
  UserStatus,
  type CreditTransaction,
  type PaymentOrder,
  type PaymentWebhookEvent,
  type Prisma,
  type PrismaClient,
} from '../../generated/prisma/client.js';
import { AppError, ConflictError, NotFoundError } from '../../utils/errors.js';
import { sanitizeErrorForLog } from '../../utils/redact.js';
import {
  createCreditPurchaseCalculatorService,
  type CreditPurchaseCalculatorService,
  type CreditPurchaseRulesSnapshot,
} from './credit-purchase-calculator.service.js';
import {
  resolveEffectiveAccessState,
  type AccountEntitlementSnapshot,
  type EntitlementService,
} from './entitlement.service.js';

export type LifetimePurchaseInitResult =
  | {
      readonly ok: true;
      readonly order: PaymentOrder;
      readonly paymentUrl: string;
      readonly amountDisplay: string;
      readonly bonusCredits: number;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'ALREADY_LIFETIME_ACTIVE'
        | 'ALREADY_EXEMPT'
        | 'ACCOUNT_SUSPENDED'
        | 'PAYMENT_PROVIDER_UNCONFIGURED'
        | 'PAYMENT_PROVIDER_ERROR';
      readonly userMessage: string;
    };

export type CreditPackPurchaseInitResult =
  | {
      readonly ok: true;
      readonly order: PaymentOrder;
      readonly pack: CreditPackDefinition;
      readonly paymentUrl: string;
      readonly amountDisplay: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'INVALID_PACK'
        | 'INVALID_PACK_PRICING'
        | 'EXCEEDS_MAXIMUM_AMOUNT'
        | 'PAYMENT_REQUIRED'
        | 'ALREADY_EXEMPT'
        | 'ACCOUNT_SUSPENDED'
        | 'PAYMENT_PROVIDER_UNCONFIGURED'
        | 'PAYMENT_PROVIDER_ERROR';
      readonly userMessage: string;
    };

export type CustomCreditPurchaseInitResult =
  | {
      readonly ok: true;
      readonly order: PaymentOrder;
      readonly paymentUrl: string;
      readonly amountCents: number;
      readonly amountDecimal: string;
      readonly amountDisplay: string;
      readonly currency: string;
      readonly credits: number;
      readonly creditsPerUsd: number;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'INVALID_AMOUNT'
        | 'PAYMENT_REQUIRED'
        | 'ALREADY_EXEMPT'
        | 'ACCOUNT_SUSPENDED'
        | 'PAYMENT_PROVIDER_UNCONFIGURED'
        | 'PAYMENT_PROVIDER_ERROR';
      readonly validationCode?: CustomCreditPurchaseValidationErrorCode;
      readonly userMessage: string;
    };

export interface VerifiedPaymentEvent {
  readonly providerInvoiceId: string;
  readonly orderNumber: string;
  readonly providerStatus: string;
  readonly normalizedStatus: NormalizedProviderPaymentStatus;
  readonly amount: string;
  readonly currency: string;
  readonly paymentAmount: string | null;
  readonly paymentAmountUsd?: string | null;
  readonly paymentCurrency: string | null;
  readonly network?: string | null;
  readonly txHash: string | null;
  readonly payerAddress?: string | null;
  readonly additionalData?: string | null;
  readonly expiresAt?: Date | null;
  readonly eventKey?: string | null;
  readonly isFinal: boolean;
  readonly source: 'webhook' | 'api_reverification' | 'reconciliation';
  /**
   * Documented late-payment reconciliation exception: ONLY permitted for authoritative
   * provider API verification (`source !== 'webhook'`) when settling a genuinely finalized
   * late payment on an EXPIRED / FAILED / CANCELLED invoice.
   */
  readonly allowTerminalLatePaymentReconciliation?: boolean;
  readonly rawPayload?: Record<string, unknown>;
}

export interface ReverifyOrderOptions {
  readonly allowTerminalLatePaymentReconciliation?: boolean;
}

export interface PaymentAuditTrace {
  readonly order: PaymentOrder;
  readonly webhookEvents: readonly PaymentWebhookEvent[];
  readonly creditTransactions: readonly CreditTransaction[];
}

export type PaymentSettlementResult =
  | {
      readonly status: 'settled';
      readonly orderId: string;
      readonly orderNumber: string;
      readonly userId: string;
      readonly kind: PaymentOrderKind;
      readonly orderStatus: PaymentOrderStatus;
      readonly creditsGranted: number;
      readonly creditTransactionId: string | null;
      readonly lifetimeActivated: boolean;
      readonly overpaid: boolean;
    }
  | {
      readonly status: 'duplicate_ignored';
      readonly orderId: string;
      readonly orderNumber: string;
      readonly userId: string;
    }
  | {
      readonly status: 'flagged_for_review';
      readonly orderId: string;
      readonly orderNumber: string;
      readonly userId: string;
      readonly orderStatus: PaymentOrderStatus;
      readonly reviewReason: string;
    }
  | {
      readonly status: 'updated_non_paid';
      readonly orderId: string;
      readonly orderNumber: string;
      readonly orderStatus: PaymentOrderStatus;
    }
  | {
      readonly status: 'rejected';
      readonly reason:
        | 'INVALID_SIGNATURE'
        | 'IP_NOT_ALLOWED'
        | 'INVALID_PAYLOAD'
        | 'ORDER_NOT_FOUND'
        | 'ORDER_MISMATCH'
        | 'USER_MISMATCH'
        | 'AMOUNT_MISMATCH'
        | 'CURRENCY_MISMATCH'
        | 'NETWORK_MISMATCH';
      readonly detail: string;
    };

export interface CreditWalletSummary {
  readonly totalAvailableCredits: number;
  readonly totalRecordedCredits: number;
  readonly reservedCredits: number;
  readonly complimentaryLifetimeCreditsRemaining: number;
  readonly adminComplimentaryCreditsRemaining: number;
  readonly purchasedCreditsRemaining: number;
  readonly lifetimeComplimentaryCreditsReceived: number;
  readonly adminComplimentaryCreditsReceived: number;
  readonly totalComplimentaryCreditsReceived: number;
  readonly purchasedCreditsReceived: number;
  readonly creditsConsumed: number;
  readonly adminCreditsRevoked: number;
}

export interface PaginatedCreditHistory {
  readonly snapshot: AccountEntitlementSnapshot;
  readonly summary: CreditWalletSummary;
  readonly items: readonly CreditTransaction[];
  readonly page: number;
  readonly pageSize: number;
  readonly totalItems: number;
  readonly totalPages: number;
  readonly hasPreviousPage: boolean;
  readonly hasNextPage: boolean;
}

export interface CreditHistoryPageOptions {
  readonly page?: number;
  readonly pageSize?: number;
}

export interface PaginatedPaymentHistory {
  readonly items: readonly PaymentOrder[];
  readonly page: number;
  readonly pageSize: number;
  readonly totalItems: number;
  readonly totalPages: number;
  readonly hasPreviousPage: boolean;
  readonly hasNextPage: boolean;
}

export interface PaymentHistoryPageOptions {
  readonly page?: number;
  readonly pageSize?: number;
}

export interface BillingService {
  getAvailableCreditPacks(): Promise<readonly CreditPackDefinition[]>;
  getCreditPurchaseRules(): Promise<CreditPurchaseRulesSnapshot>;
  quoteCustomCreditPurchase(input: {
    readonly rawAmount: unknown;
    readonly currency?: string;
  }): Promise<CustomCreditPurchaseCalculationResult>;
  initiateLifetimePurchase(userId: string): Promise<LifetimePurchaseInitResult>;
  initiateCreditPackPurchase(userId: string, packId: string): Promise<CreditPackPurchaseInitResult>;
  initiateCustomCreditPurchase(
    userId: string,
    input: { readonly rawAmount: unknown; readonly currency?: string },
  ): Promise<CustomCreditPurchaseInitResult>;
  processVerifiedHeleketWebhook(
    rawBody: string,
    options?: { readonly sourceIp?: string },
  ): Promise<PaymentSettlementResult>;
  reverifyOrderWithProvider(
    orderNumber: string,
    source?: 'api_reverification' | 'reconciliation',
    options?: ReverifyOrderOptions,
  ): Promise<PaymentSettlementResult>;
  settleVerifiedPaymentEvent(event: VerifiedPaymentEvent): Promise<PaymentSettlementResult>;
  tracePaymentAudit(lookup: {
    readonly providerInvoiceId?: string;
    readonly orderNumber?: string;
    readonly orderId?: string;
  }): Promise<PaymentAuditTrace | null>;
  getOrderForUser(userId: string, orderId: string): Promise<PaymentOrder | null>;
  getPendingOrdersForUser(userId: string, limit?: number): Promise<PaymentOrder[]>;
  getUserInvoicesPage(
    userId: string,
    options?: PaymentHistoryPageOptions,
  ): Promise<PaginatedPaymentHistory>;
  listPaymentHistory(userId: string, limit?: number): Promise<PaymentOrder[]>;
  getPaymentHistoryPage(
    userId: string,
    options?: PaymentHistoryPageOptions,
  ): Promise<PaginatedPaymentHistory>;
  listCreditTransactions(userId: string, limit?: number): Promise<CreditTransaction[]>;
  getCreditHistoryPage(
    userId: string,
    options?: CreditHistoryPageOptions,
  ): Promise<PaginatedCreditHistory>;
}

export interface CreateBillingServiceDeps {
  readonly prisma: PrismaClient;
  readonly entitlementService: EntitlementService;
  readonly heleketClient: PaymentProviderAdapter;
  readonly creditPurchaseCalculatorService?: CreditPurchaseCalculatorService;
  readonly notifyUser?: (telegramUserId: string, message: string) => Promise<void>;
  readonly logger: Logger;
}

const DEFAULT_CREDIT_HISTORY_PAGE_SIZE = 6;
const MAX_CREDIT_HISTORY_PAGE_SIZE = 20;
const DEFAULT_PAYMENT_HISTORY_PAGE_SIZE = 5;
const MAX_PAYMENT_HISTORY_PAGE_SIZE = 20;

export const OPEN_PAYMENT_ORDER_STATUSES: readonly PaymentOrderStatus[] = [
  PaymentOrderStatus.PENDING,
  PaymentOrderStatus.AWAITING_PAYMENT,
  PaymentOrderStatus.VERIFYING,
  PaymentOrderStatus.UNDERPAID,
];

function generateOrderNumber(prefix: 'lt' | 'cr'): string {
  return `ord_${prefix}_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
}

function isSettledOrderStatus(status: PaymentOrderStatus): boolean {
  return isPaidInvoiceStatus(status);
}

function readNotifiedOutcomes(metadataJson: Prisma.JsonValue | null): string[] {
  if (!metadataJson || typeof metadataJson !== 'object' || Array.isArray(metadataJson)) {
    return [];
  }
  const raw = (metadataJson as Record<string, unknown>)['notifiedOutcomes'];
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((item): item is string => typeof item === 'string');
}

function mergeOrderMetadata(
  existing: Prisma.JsonValue | null,
  rawPayload: Record<string, unknown> | undefined,
  notifyKeyToAdd?: string,
): Prisma.InputJsonValue {
  const base: Record<string, unknown> =
    existing && typeof existing === 'object' && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};
  const merged: Record<string, unknown> = rawPayload ? { ...base, ...rawPayload } : base;
  const notified = new Set(readNotifiedOutcomes(existing));
  if (notifyKeyToAdd) {
    notified.add(notifyKeyToAdd);
  }
  if (notified.size > 0) {
    merged['notifiedOutcomes'] = [...notified];
  }
  return merged as Prisma.InputJsonValue;
}

function formatOrderItemSummary(
  order: Pick<PaymentOrder, 'kind' | 'creditsToGrant' | 'creditPackageId'>,
): string {
  if (order.kind === PaymentOrderKind.LIFETIME_ACCESS) {
    return `Lifetime Bot Access (+${order.creditsToGrant.toLocaleString('en-US')} complimentary credits)`;
  }
  return order.creditPackageId
    ? `Credit Package (${order.creditsToGrant.toLocaleString('en-US')} credits)`
    : `Custom Credit Purchase (${order.creditsToGrant.toLocaleString('en-US')} credits)`;
}

function parseAdditionalDataOwner(raw: string | null | undefined): {
  readonly userId?: string;
  readonly telegramUserId?: string;
  readonly kind?: string;
  readonly invoiceType?: string;
} | null {
  if (!raw || raw.trim().length === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const userId = typeof obj['userId'] === 'string' ? obj['userId'].trim() : undefined;
    const telegramUserId =
      typeof obj['telegramUserId'] === 'string'
        ? obj['telegramUserId'].trim()
        : typeof obj['tgId'] === 'string'
          ? obj['tgId'].trim()
          : undefined;
    const kind = typeof obj['kind'] === 'string' ? obj['kind'].trim() : undefined;
    const invoiceType =
      typeof obj['invoiceType'] === 'string' ? obj['invoiceType'].trim() : undefined;
    if (!userId && !telegramUserId && !kind && !invoiceType) {
      return null;
    }
    return {
      ...(userId ? { userId } : {}),
      ...(telegramUserId ? { telegramUserId } : {}),
      ...(kind ? { kind } : {}),
      ...(invoiceType ? { invoiceType } : {}),
    };
  } catch {
    return null;
  }
}

function resolveCancelledOrExpiredStatus(
  normalized: NormalizedProviderPaymentStatus,
  orderExpiresAt: Date | null,
  eventExpiresAt: Date | null | undefined,
  now: Date,
): PaymentOrderStatus {
  if (normalized === 'expired') {
    return PaymentOrderStatus.EXPIRED;
  }
  if (normalized === 'cancelled') {
    const effectiveExpiry = orderExpiresAt ?? eventExpiresAt ?? null;
    if (effectiveExpiry && now.getTime() >= effectiveExpiry.getTime()) {
      return PaymentOrderStatus.EXPIRED;
    }
    return PaymentOrderStatus.CANCELLED;
  }
  if (normalized === 'failed') {
    return PaymentOrderStatus.FAILED;
  }
  if (normalized === 'underpaid') {
    return PaymentOrderStatus.UNDERPAID;
  }
  if (normalized === 'disputed') {
    return PaymentOrderStatus.DISPUTED;
  }
  if (normalized === 'reversed') {
    return PaymentOrderStatus.REVERSED;
  }
  if (normalized === 'review_required') {
    return PaymentOrderStatus.REVIEW_REQUIRED;
  }
  return PaymentOrderStatus.VERIFYING;
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === 'P2002'
  );
}

export function createBillingService(deps: CreateBillingServiceDeps): BillingService {
  const { prisma, entitlementService, heleketClient, notifyUser, logger } = deps;
  const creditPurchaseCalculator =
    deps.creditPurchaseCalculatorService ??
    createCreditPurchaseCalculatorService({ entitlementService });

  const safelyNotify = async (telegramUserId: string, message: string): Promise<void> => {
    if (!notifyUser) {
      return;
    }
    try {
      await notifyUser(telegramUserId, message);
    } catch (error) {
      logger.warn(
        { component: 'billing-service', telegramUserId, err: sanitizeErrorForLog(error) },
        'Failed to deliver Telegram billing notification after verified payment update',
      );
    }
  };

  const recordWebhookEventIfApplicable = async (
    tx: Prisma.TransactionClient,
    event: VerifiedPaymentEvent,
    paymentOrderId: string | null,
    outcome: string,
  ): Promise<boolean> => {
    if (event.source !== 'webhook' || !event.eventKey) {
      return false;
    }
    const existing = await tx.paymentWebhookEvent.findUnique({
      where: { eventKey: event.eventKey },
      select: { id: true },
    });
    if (existing) {
      return true;
    }
    try {
      await tx.paymentWebhookEvent.create({
        data: {
          provider: PaymentProvider.HELEKET,
          eventKey: event.eventKey,
          paymentOrderId,
          providerInvoiceId: event.providerInvoiceId,
          orderNumber: event.orderNumber,
          providerStatus: event.providerStatus,
          providerTxHash: event.txHash,
          providerNetwork: event.network ?? null,
          amount: event.amount,
          currency: event.currency.trim().toUpperCase(),
          paymentAmount: event.paymentAmount,
          paymentAmountUsd: event.paymentAmountUsd ?? null,
          isFinal: event.isFinal,
          outcome,
          ...(event.rawPayload ? { payloadJson: event.rawPayload as Prisma.InputJsonValue } : {}),
        },
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        return true;
      }
      throw error;
    }
    return false;
  };

  const settleVerifiedPaymentEvent = async (
    event: VerifiedPaymentEvent,
  ): Promise<PaymentSettlementResult> => {
    const settlement = await prisma.$transaction(async (tx) => {
      // Lock the target order row FOR UPDATE to serialize concurrent webhooks & reconciliation sweeps.
      const orderCandidates = await tx.$queryRaw<Array<{ readonly id: string }>>`
        SELECT id
        FROM payment_orders
        WHERE order_number = ${event.orderNumber}
           OR provider_invoice_id = ${event.providerInvoiceId}
        LIMIT 1
        FOR UPDATE
      `;

      const targetOrderId = orderCandidates[0]?.id;
      if (!targetOrderId) {
        await recordWebhookEventIfApplicable(tx, event, null, 'rejected_ORDER_NOT_FOUND');
        return {
          result: {
            status: 'rejected' as const,
            reason: 'ORDER_NOT_FOUND' as const,
            detail: `No internal payment order matches order_id=${event.orderNumber} / uuid=${event.providerInvoiceId}`,
          },
          notification: null,
        };
      }

      const order = await tx.paymentOrder.findUnique({
        where: { id: targetOrderId },
        include: { user: true },
      });

      if (!order) {
        await recordWebhookEventIfApplicable(tx, event, null, 'rejected_ORDER_NOT_FOUND');
        return {
          result: {
            status: 'rejected' as const,
            reason: 'ORDER_NOT_FOUND' as const,
            detail: `Payment order ${targetOrderId} disappeared during settlement`,
          },
          notification: null,
        };
      }

      // Strictly confirm BOTH order_id and existing provider_invoice_id match (prevents cross-order / invoice swap).
      if (order.orderNumber !== event.orderNumber) {
        await recordWebhookEventIfApplicable(tx, event, order.id, 'rejected_ORDER_MISMATCH');
        return {
          result: {
            status: 'rejected' as const,
            reason: 'ORDER_MISMATCH' as const,
            detail: `Order mismatch: invoice ${event.providerInvoiceId} belongs to ${order.orderNumber}, not ${event.orderNumber}`,
          },
          notification: null,
        };
      }

      if (order.providerInvoiceId && order.providerInvoiceId !== event.providerInvoiceId) {
        await recordWebhookEventIfApplicable(tx, event, order.id, 'rejected_ORDER_MISMATCH');
        return {
          result: {
            status: 'rejected' as const,
            reason: 'ORDER_MISMATCH' as const,
            detail: `Provider invoice mismatch for ${order.orderNumber}: expected ${order.providerInvoiceId}, received ${event.providerInvoiceId}`,
          },
          notification: null,
        };
      }

      // Cross-check embedded user ownership in additional_data when present (prevents wrong-user attribution).
      const embeddedOwner = parseAdditionalDataOwner(event.additionalData);
      if (embeddedOwner) {
        if (embeddedOwner.userId && embeddedOwner.userId !== order.userId) {
          await recordWebhookEventIfApplicable(tx, event, order.id, 'rejected_USER_MISMATCH');
          return {
            result: {
              status: 'rejected' as const,
              reason: 'USER_MISMATCH' as const,
              detail: `Payment user mismatch for ${order.orderNumber}: additional_data userId does not match order owner`,
            },
            notification: null,
          };
        }
        const expectedTgId = order.telegramUserId ?? order.user.telegramUserId;
        if (embeddedOwner.telegramUserId && embeddedOwner.telegramUserId !== expectedTgId) {
          await recordWebhookEventIfApplicable(tx, event, order.id, 'rejected_USER_MISMATCH');
          return {
            result: {
              status: 'rejected' as const,
              reason: 'USER_MISMATCH' as const,
              detail: `Payment Telegram user mismatch for ${order.orderNumber}: additional_data telegramUserId does not match order owner`,
            },
            notification: null,
          };
        }
        if (embeddedOwner.kind && embeddedOwner.kind !== order.kind) {
          await recordWebhookEventIfApplicable(tx, event, order.id, 'rejected_ORDER_MISMATCH');
          return {
            result: {
              status: 'rejected' as const,
              reason: 'ORDER_MISMATCH' as const,
              detail: `Payment kind mismatch for ${order.orderNumber}: expected ${order.kind}, received ${embeddedOwner.kind}`,
            },
            notification: null,
          };
        }
        if (embeddedOwner.invoiceType && embeddedOwner.invoiceType !== order.invoiceType) {
          await recordWebhookEventIfApplicable(tx, event, order.id, 'rejected_ORDER_MISMATCH');
          return {
            result: {
              status: 'rejected' as const,
              reason: 'ORDER_MISMATCH' as const,
              detail: `Invoice type mismatch for ${order.orderNumber}: expected ${order.invoiceType}, received ${embeddedOwner.invoiceType}`,
            },
            notification: null,
          };
        }
      }

      const eventCurrency = event.currency.trim().toUpperCase();
      if (eventCurrency !== order.currency.trim().toUpperCase()) {
        await recordWebhookEventIfApplicable(tx, event, order.id, 'rejected_CURRENCY_MISMATCH');
        return {
          result: {
            status: 'rejected' as const,
            reason: 'CURRENCY_MISMATCH' as const,
            detail: `Expected currency ${order.currency}, received ${eventCurrency}`,
          },
          notification: null,
        };
      }

      // Validate network when an explicit expected network was pinned on the order.
      if (
        order.expectedNetwork &&
        event.network &&
        order.expectedNetwork.trim().toLowerCase() !== event.network.trim().toLowerCase()
      ) {
        await recordWebhookEventIfApplicable(tx, event, order.id, 'rejected_NETWORK_MISMATCH');
        return {
          result: {
            status: 'rejected' as const,
            reason: 'NETWORK_MISMATCH' as const,
            detail: `Expected network ${order.expectedNetwork}, received ${event.network}`,
          },
          notification: null,
        };
      }

      // Strict replay deduplication for exact duplicate webhook deliveries.
      if (event.source === 'webhook' && event.eventKey) {
        const existingWebhook = await tx.paymentWebhookEvent.findUnique({
          where: { eventKey: event.eventKey },
          select: { id: true },
        });
        if (existingWebhook) {
          return {
            result: {
              status: 'duplicate_ignored' as const,
              orderId: order.id,
              orderNumber: order.orderNumber,
              userId: order.userId,
            },
            notification: null,
          };
        }
      }

      const now = new Date();
      const alreadyNotified = new Set(readNotifiedOutcomes(order.metadataJson));
      const reconcileStamp =
        event.source === 'reconciliation' || event.source === 'api_reverification'
          ? { lastReconciledAt: now }
          : {};
      const webhookRefUpdate =
        event.source === 'webhook' && event.eventKey ? { lastWebhookEventRef: event.eventKey } : {};
      const networkUpdate = event.network ? { providerNetwork: event.network } : {};

      // Validate expected invoice amount strictly.
      // On `paid` / `overpaid`:
      // 1. Invoice `amount` MUST strictly equal our internal `order.amountCents`.
      // 2. When `payment_amount_usd` is present for USD orders, it MUST parse cleanly and be >= `order.amountCents`.
      const eventAmountCents = parseDecimalAmountToCents(event.amount);
      if (eventAmountCents === null) {
        await recordWebhookEventIfApplicable(tx, event, order.id, 'rejected_AMOUNT_MISMATCH');
        return {
          result: {
            status: 'rejected' as const,
            reason: 'AMOUNT_MISMATCH' as const,
            detail: `Invalid payment amount format "${event.amount}" for ${order.orderNumber}`,
          },
          notification: null,
        };
      }

      let paidUsdCents: number | null = null;
      if (event.normalizedStatus === 'paid' || event.normalizedStatus === 'overpaid') {
        if (eventAmountCents !== order.amountCents) {
          await recordWebhookEventIfApplicable(tx, event, order.id, 'rejected_AMOUNT_MISMATCH');
          return {
            result: {
              status: 'rejected' as const,
              reason: 'AMOUNT_MISMATCH' as const,
              detail: `Expected exact invoice amount ${order.amountCents} cents, received invoice amount ${event.amount}`,
            },
            notification: null,
          };
        }

        if (order.currency.trim().toUpperCase() === 'USD' && event.paymentAmountUsd) {
          paidUsdCents = parseDecimalAmountToCents(event.paymentAmountUsd);
          if (paidUsdCents === null || paidUsdCents < order.amountCents) {
            await recordWebhookEventIfApplicable(tx, event, order.id, 'rejected_AMOUNT_MISMATCH');
            return {
              result: {
                status: 'rejected' as const,
                reason: 'AMOUNT_MISMATCH' as const,
                detail: `Paid USD amount (${event.paymentAmountUsd}) is invalid or below expected ${formatCurrencyCents(order.amountCents, order.currency)}`,
              },
              notification: null,
            };
          }
        }
      }

      // 1. Handle UNDERPAID (`wrong_amount` / `wrong_amount_waiting`):
      // NEVER automatically grant lifetime access or full credit pack benefits!
      if (event.normalizedStatus === 'underpaid') {
        if (
          isSettledOrderStatus(order.status) ||
          !isValidInvoiceTransition(order.status, PaymentOrderStatus.UNDERPAID, {
            allowSameState: true,
          })
        ) {
          await recordWebhookEventIfApplicable(tx, event, order.id, 'duplicate_ignored');
          return {
            result: {
              status: 'duplicate_ignored' as const,
              orderId: order.id,
              orderNumber: order.orderNumber,
              userId: order.userId,
            },
            notification: null,
          };
        }

        const isFinalUnderpayment =
          event.isFinal || event.providerStatus.trim().toLowerCase() === 'wrong_amount';
        const paidDisplay = event.paymentAmountUsd
          ? `$${event.paymentAmountUsd} USD`
          : event.paymentAmount
            ? `${event.paymentAmount} ${event.paymentCurrency ?? event.currency}`
            : 'less than required';
        const reviewReason = isFinalUnderpayment
          ? `Underpayment (${event.providerStatus}) on order ${order.orderNumber}: received ${paidDisplay} for expected ${formatCurrencyCents(order.amountCents, order.currency)}. Benefit NOT granted; manual admin review required.`
          : `Partial payment received (${event.providerStatus}) on order ${order.orderNumber}: received ${paidDisplay}; awaiting remaining surcharge before expiration.`;

        const underpaidNotifyKey = isFinalUnderpayment
          ? 'notify:UNDERPAID_FINAL'
          : 'notify:UNDERPAID_WAITING';
        const shouldNotifyUnderpaid = !alreadyNotified.has(underpaidNotifyKey);

        await tx.paymentOrder.update({
          where: { id: order.id },
          data: {
            status: PaymentOrderStatus.UNDERPAID,
            providerInvoiceId: order.providerInvoiceId ?? event.providerInvoiceId,
            providerStatus: event.providerStatus,
            providerPaidAmount: event.paymentAmount ?? event.paymentAmountUsd ?? null,
            providerPaidCurrency: event.paymentCurrency,
            providerTxHash: event.txHash ?? order.providerTxHash,
            providerPayerAddress: event.payerAddress ?? order.providerPayerAddress,
            ...networkUpdate,
            ...webhookRefUpdate,
            ...reconcileStamp,
            requiresReview: isFinalUnderpayment,
            reviewNote: reviewReason,
            failureReason: reviewReason,
            metadataJson: mergeOrderMetadata(
              order.metadataJson,
              event.rawPayload,
              shouldNotifyUnderpaid ? underpaidNotifyKey : undefined,
            ),
          },
        });

        await recordWebhookEventIfApplicable(
          tx,
          event,
          order.id,
          isFinalUnderpayment ? 'flagged_underpaid' : 'updated_underpaid_waiting',
        );

        if (isFinalUnderpayment) {
          await tx.userEntitlement.upsert({
            where: { userId: order.userId },
            create: {
              userId: order.userId,
              accessState:
                order.user.status === UserStatus.ACTIVE
                  ? AccountAccessState.PAYMENT_REQUIRED
                  : AccountAccessState.SUSPENDED,
              isSuspended: order.user.status !== UserStatus.ACTIVE,
              flaggedForReview: true,
              reviewReason,
              reviewFlaggedAt: now,
            },
            update: {
              flaggedForReview: true,
              reviewReason,
              reviewFlaggedAt: now,
            },
          });

          return {
            result: {
              status: 'flagged_for_review' as const,
              orderId: order.id,
              orderNumber: order.orderNumber,
              userId: order.userId,
              orderStatus: PaymentOrderStatus.UNDERPAID,
              reviewReason,
            },
            notification: shouldNotifyUnderpaid
              ? {
                  telegramUserId: order.user.telegramUserId,
                  text: [
                    'Payment Underpaid — Review Required',
                    '',
                    `Order Reference: ${order.orderNumber}`,
                    `Expected Amount: ${formatCurrencyCents(order.amountCents, order.currency)} (${order.currency})`,
                    `Received: ${paidDisplay}`,
                    '',
                    'Because the full invoice amount was not received, lifetime access / credits were NOT granted automatically.',
                    'Your order has been flagged for review.',
                  ].join('\n'),
                }
              : null,
          };
        }

        return {
          result: {
            status: 'updated_non_paid' as const,
            orderId: order.id,
            orderNumber: order.orderNumber,
            orderStatus: PaymentOrderStatus.UNDERPAID,
          },
          notification: shouldNotifyUnderpaid
            ? {
                telegramUserId: order.user.telegramUserId,
                text: [
                  'Partial Payment Received — Remaining Balance Due',
                  '',
                  `Order Reference: ${order.orderNumber}`,
                  `Expected Amount: ${formatCurrencyCents(order.amountCents, order.currency)} (${order.currency})`,
                  `Received So Far: ${paidDisplay}`,
                  '',
                  'Your order is currently UNDERPAID. Please complete the remaining surcharge on the Heleket payment page before the invoice expires.',
                ].join('\n'),
              }
            : null,
        };
      }

      // 2. Handle REVIEW_REQUIRED / DISPUTED / REVERSED (`locked` AML, `system_fail`, refunds, disputes):
      // NEVER silently delete credit ledger history — preserve records & flag for admin review!
      if (
        event.normalizedStatus === 'review_required' ||
        event.normalizedStatus === 'disputed' ||
        event.normalizedStatus === 'reversed'
      ) {
        const nextOrderStatus =
          event.normalizedStatus === 'reversed'
            ? PaymentOrderStatus.REVERSED
            : event.normalizedStatus === 'disputed'
              ? PaymentOrderStatus.DISPUTED
              : PaymentOrderStatus.REVIEW_REQUIRED;
        const reviewReason = `Verified Heleket payment ${order.orderNumber} reported status "${event.providerStatus}" (${nextOrderStatus}). Flagged for manual administrative review; existing credit history preserved.`;
        const reviewNotifyKey = `notify:REVIEW:${nextOrderStatus}`;
        const shouldNotifyReview = !alreadyNotified.has(reviewNotifyKey);

        await tx.paymentOrder.update({
          where: { id: order.id },
          data: {
            status: nextOrderStatus,
            providerInvoiceId: order.providerInvoiceId ?? event.providerInvoiceId,
            providerStatus: event.providerStatus,
            providerPaidAmount: event.paymentAmount ?? order.providerPaidAmount,
            providerPaidCurrency: event.paymentCurrency ?? order.providerPaidCurrency,
            providerTxHash: event.txHash ?? order.providerTxHash,
            providerPayerAddress: event.payerAddress ?? order.providerPayerAddress,
            ...networkUpdate,
            ...webhookRefUpdate,
            ...reconcileStamp,
            disputedAt: order.disputedAt ?? now,
            requiresReview: true,
            reviewNote: reviewReason,
            failureReason: reviewReason,
            metadataJson: mergeOrderMetadata(
              order.metadataJson,
              event.rawPayload,
              shouldNotifyReview ? reviewNotifyKey : undefined,
            ),
          },
        });

        await tx.userEntitlement.upsert({
          where: { userId: order.userId },
          create: {
            userId: order.userId,
            accessState:
              order.user.status === UserStatus.ACTIVE
                ? AccountAccessState.PAYMENT_REQUIRED
                : AccountAccessState.SUSPENDED,
            isSuspended: order.user.status !== UserStatus.ACTIVE,
            flaggedForReview: true,
            reviewReason,
            reviewFlaggedAt: now,
          },
          update: {
            flaggedForReview: true,
            reviewReason,
            reviewFlaggedAt: now,
          },
        });

        await tx.$queryRaw`
          SELECT id FROM user_entitlements WHERE user_id = ${order.userId} FOR UPDATE
        `;

        const currentEnt = await tx.userEntitlement.findUnique({
          where: { userId: order.userId },
        });
        const flagKey = `payment-review:${order.id}:${event.providerStatus.toLowerCase()}`;
        const existingFlag = await tx.creditTransaction.findUnique({
          where: { idempotencyKey: flagKey },
        });
        if (!existingFlag && currentEnt) {
          await tx.creditTransaction.create({
            data: {
              userId: order.userId,
              type: CreditTransactionType.REFUND_REVERSAL_FLAG,
              category: CreditCategory.SYSTEM,
              amount: 0,
              balanceAfter: currentEnt.creditBalance,
              complimentaryBalanceAfter: currentEnt.complimentaryCreditBalance,
              adminComplimentaryBalanceAfter: currentEnt.adminComplimentaryCreditBalance,
              purchasedBalanceAfter: currentEnt.purchasedCreditBalance,
              idempotencyKey: flagKey,
              paymentOrderId: order.id,
              description: reviewReason,
              metadataJson: {
                providerStatus: event.providerStatus,
                providerInvoiceId: event.providerInvoiceId,
                network: event.network ?? null,
                source: event.source,
              },
            },
          });
        }

        await recordWebhookEventIfApplicable(tx, event, order.id, `flagged_${nextOrderStatus}`);

        return {
          result: {
            status: 'flagged_for_review' as const,
            orderId: order.id,
            orderNumber: order.orderNumber,
            userId: order.userId,
            orderStatus: nextOrderStatus,
            reviewReason,
          },
          notification: shouldNotifyReview
            ? {
                telegramUserId: order.user.telegramUserId,
                text: [
                  'Payment Requires Review',
                  '',
                  `Order Reference: ${order.orderNumber}`,
                  `Item: ${formatOrderItemSummary(order)}`,
                  `Amount: ${formatCurrencyCents(order.amountCents, order.currency)} (${order.currency})`,
                  `Status: ${nextOrderStatus}`,
                  '',
                  'Your payment has been flagged for review. No access or credits were modified automatically, and your existing account history remains preserved.',
                  'Please contact support with your order reference if you need assistance.',
                ].join('\n'),
              }
            : null,
        };
      }

      // 3. Handle non-paid states: PENDING / VERIFYING / FAILED / EXPIRED / CANCELLED
      if (event.normalizedStatus !== 'paid' && event.normalizedStatus !== 'overpaid') {
        const nextStatus = resolveCancelledOrExpiredStatus(
          event.normalizedStatus,
          order.expiresAt,
          event.expiresAt,
          now,
        );
        if (
          isSettledOrderStatus(order.status) ||
          !isValidInvoiceTransition(order.status, nextStatus, { allowSameState: true })
        ) {
          await recordWebhookEventIfApplicable(tx, event, order.id, 'duplicate_ignored');
          return {
            result: {
              status: 'duplicate_ignored' as const,
              orderId: order.id,
              orderNumber: order.orderNumber,
              userId: order.userId,
            },
            notification: null,
          };
        }

        const isTerminalNonPaid =
          nextStatus === PaymentOrderStatus.EXPIRED ||
          nextStatus === PaymentOrderStatus.FAILED ||
          nextStatus === PaymentOrderStatus.CANCELLED;
        const nonPaidNotifyKey = isTerminalNonPaid ? `notify:${nextStatus}` : undefined;
        const shouldNotifyNonPaid = Boolean(
          nonPaidNotifyKey && !alreadyNotified.has(nonPaidNotifyKey),
        );

        await tx.paymentOrder.update({
          where: { id: order.id },
          data: {
            status: nextStatus,
            providerInvoiceId: order.providerInvoiceId ?? event.providerInvoiceId,
            providerStatus: event.providerStatus,
            providerPaidAmount: event.paymentAmount ?? order.providerPaidAmount,
            providerPaidCurrency: event.paymentCurrency ?? order.providerPaidCurrency,
            providerTxHash: event.txHash ?? order.providerTxHash,
            providerPayerAddress: event.payerAddress ?? order.providerPayerAddress,
            ...(nextStatus === PaymentOrderStatus.EXPIRED
              ? { expiredAt: order.expiredAt ?? now }
              : {}),
            ...(nextStatus === PaymentOrderStatus.FAILED
              ? { failedAt: order.failedAt ?? now }
              : {}),
            ...(nextStatus === PaymentOrderStatus.CANCELLED
              ? { cancelledAt: order.cancelledAt ?? now }
              : {}),
            ...networkUpdate,
            ...webhookRefUpdate,
            ...reconcileStamp,
            ...(isTerminalNonPaid
              ? { failureReason: `Heleket status: ${event.providerStatus}` }
              : {}),
            metadataJson: mergeOrderMetadata(
              order.metadataJson,
              event.rawPayload,
              shouldNotifyNonPaid ? nonPaidNotifyKey : undefined,
            ),
          },
        });

        await recordWebhookEventIfApplicable(tx, event, order.id, `updated_${nextStatus}`);

        let nonPaidNotification: { telegramUserId: string; text: string } | null = null;
        if (shouldNotifyNonPaid) {
          const amountDisplay = formatCurrencyCents(order.amountCents, order.currency);
          const itemLabel = formatOrderItemSummary(order);
          if (nextStatus === PaymentOrderStatus.EXPIRED) {
            nonPaidNotification = {
              telegramUserId: order.user.telegramUserId,
              text: [
                'Payment Invoice Expired',
                '',
                `Order Reference: ${order.orderNumber}`,
                `Item: ${itemLabel}`,
                `Amount: ${amountDisplay} (${order.currency})`,
                'Status: EXPIRED',
                '',
                'This Heleket payment invoice expired before payment was confirmed. No lifetime access or credits were granted.',
                'You can start a new payment anytime from /account or /credits.',
              ].join('\n'),
            };
          } else {
            nonPaidNotification = {
              telegramUserId: order.user.telegramUserId,
              text: [
                nextStatus === PaymentOrderStatus.CANCELLED
                  ? 'Payment Cancelled'
                  : 'Payment Failed',
                '',
                `Order Reference: ${order.orderNumber}`,
                `Item: ${itemLabel}`,
                `Amount: ${amountDisplay} (${order.currency})`,
                `Status: ${nextStatus}`,
                '',
                'This Heleket payment did not complete, so no lifetime access or credits were granted.',
                'You can create a new invoice anytime from /account or /credits.',
              ].join('\n'),
            };
          }
        }

        return {
          result: {
            status: 'updated_non_paid' as const,
            orderId: order.id,
            orderNumber: order.orderNumber,
            orderStatus: nextStatus,
          },
          notification: nonPaidNotification,
        };
      }

      // 4. Verified PAID or OVERPAID (`paid` / `paid_over`) settlement — strictly idempotent!
      if (isSettledOrderStatus(order.status) && order.settledAt !== null) {
        await recordWebhookEventIfApplicable(tx, event, order.id, 'duplicate_ignored');
        return {
          result: {
            status: 'duplicate_ignored' as const,
            orderId: order.id,
            orderNumber: order.orderNumber,
            userId: order.userId,
          },
          notification: null,
        };
      }

      // Disputed or reversed invoices MUST NEVER auto-grant benefits or be reconciled to paid.
      if (
        order.status === PaymentOrderStatus.DISPUTED ||
        order.status === PaymentOrderStatus.REVERSED
      ) {
        await recordWebhookEventIfApplicable(tx, event, order.id, 'duplicate_ignored');
        return {
          result: {
            status: 'duplicate_ignored' as const,
            orderId: order.id,
            orderNumber: order.orderNumber,
            userId: order.userId,
          },
          notification: null,
        };
      }

      // Documented Terminal / Review-Locked Late-Payment Reconciliation Rule (Phase 5 §6 & Phase 6 §5):
      // EXPIRED, FAILED, CANCELLED, and REVIEW_REQUIRED invoices MUST NOT auto-grant benefits from
      // webhooks or routine sweeps. Settlement is ONLY permitted when explicitly reconciled via
      // authoritative Heleket `POST /v1/payment/info` (`source !== 'webhook'` &&
      // `allowTerminalLatePaymentReconciliation === true`) with `is_final === true` and a verified
      // blockchain transaction hash (`txHash`).
      const eligibleForDocumentedLateReconciliation =
        event.source !== 'webhook' &&
        event.allowTerminalLatePaymentReconciliation === true &&
        event.isFinal &&
        Boolean(event.txHash && event.txHash.trim().length > 0);

      if (
        order.status === PaymentOrderStatus.REVIEW_REQUIRED &&
        !eligibleForDocumentedLateReconciliation
      ) {
        await recordWebhookEventIfApplicable(tx, event, order.id, 'duplicate_ignored');
        return {
          result: {
            status: 'duplicate_ignored' as const,
            orderId: order.id,
            orderNumber: order.orderNumber,
            userId: order.userId,
          },
          notification: null,
        };
      }

      let latePaymentReconciled = false;
      if (
        isTerminalNonPaidInvoiceStatus(order.status) ||
        order.status === PaymentOrderStatus.REVIEW_REQUIRED
      ) {
        if (!eligibleForDocumentedLateReconciliation) {
          const paidDisplay = event.paymentAmountUsd
            ? `$${event.paymentAmountUsd} USD`
            : (event.paymentAmount ?? event.amount);
          const reviewReason = `Late verified payment (${event.providerStatus}, paid ${paidDisplay}) received for ${order.status} invoice ${order.orderNumber}. Benefits NOT auto-granted; flagged for administrative reconciliation under documented late-payment policy.`;
          const lateNotifyKey = 'notify:REVIEW:LATE_TERMINAL';
          const shouldNotifyLate = !alreadyNotified.has(lateNotifyKey);

          await tx.paymentOrder.update({
            where: { id: order.id },
            data: {
              status: PaymentOrderStatus.REVIEW_REQUIRED,
              providerInvoiceId: order.providerInvoiceId ?? event.providerInvoiceId,
              providerStatus: event.providerStatus,
              providerPaidAmount:
                event.paymentAmount ?? event.paymentAmountUsd ?? order.providerPaidAmount,
              providerPaidCurrency: event.paymentCurrency ?? order.providerPaidCurrency,
              providerTxHash: event.txHash ?? order.providerTxHash,
              providerPayerAddress: event.payerAddress ?? order.providerPayerAddress,
              ...networkUpdate,
              ...webhookRefUpdate,
              ...reconcileStamp,
              disputedAt: order.disputedAt ?? now,
              requiresReview: true,
              reviewNote: reviewReason,
              metadataJson: mergeOrderMetadata(
                order.metadataJson,
                {
                  ...(event.rawPayload ?? {}),
                  previousTerminalStatus: order.status,
                  latePaymentAmountUsd: event.paymentAmountUsd ?? null,
                },
                shouldNotifyLate ? lateNotifyKey : undefined,
              ),
            },
          });

          await tx.userEntitlement.upsert({
            where: { userId: order.userId },
            create: {
              userId: order.userId,
              accessState:
                order.user.status === UserStatus.ACTIVE
                  ? AccountAccessState.PAYMENT_REQUIRED
                  : AccountAccessState.SUSPENDED,
              isSuspended: order.user.status !== UserStatus.ACTIVE,
              flaggedForReview: true,
              reviewReason,
              reviewFlaggedAt: now,
            },
            update: {
              flaggedForReview: true,
              reviewReason,
              reviewFlaggedAt: now,
            },
          });

          await recordWebhookEventIfApplicable(
            tx,
            event,
            order.id,
            'flagged_late_payment_terminal',
          );

          return {
            result: {
              status: 'flagged_for_review' as const,
              orderId: order.id,
              orderNumber: order.orderNumber,
              userId: order.userId,
              orderStatus: PaymentOrderStatus.REVIEW_REQUIRED,
              reviewReason,
            },
            notification: shouldNotifyLate
              ? {
                  telegramUserId: order.user.telegramUserId,
                  text: [
                    'Late Payment Detected — Review Required',
                    '',
                    `Invoice ID: ${order.orderNumber}`,
                    `Previous Invoice Status: ${order.status}`,
                    `Amount: ${formatCurrencyCents(order.amountCents, order.currency)} (${order.currency})`,
                    '',
                    'A payment arrived after this invoice was already expired/closed. Benefits were not granted automatically and your payment has been logged for review.',
                  ].join('\n'),
                }
              : null,
          };
        }

        latePaymentReconciled = true;
      }

      // Overpayment Detection Rule (Phase 5 §5):
      // Triggered on Heleket `paid_over` OR when USD paid amount strictly exceeds the invoiced amount.
      // Exact ordered credits are granted ONCE without silently altering expected credit quantity;
      // actual paid amounts are preserved and flagged (`requiresReview = true`) for admin review.
      const isOverpaid =
        event.normalizedStatus === 'overpaid' ||
        (paidUsdCents !== null && paidUsdCents > order.amountCents);
      const finalOrderStatus = isOverpaid ? PaymentOrderStatus.OVERPAID : PaymentOrderStatus.PAID;
      const overpaymentReviewNote = isOverpaid
        ? `Overpayment (${event.providerStatus}) verified on ${order.orderNumber}: paid ${event.paymentAmountUsd ? `$${event.paymentAmountUsd} USD` : (event.paymentAmount ?? event.amount)} for expected ${formatCurrencyCents(order.amountCents, order.currency)}. Exact purchased benefit (${order.creditsToGrant.toLocaleString('en-US')} credits) granted once without modifying expected credits; surplus flagged for accounting review.`
        : null;

      await tx.userEntitlement.upsert({
        where: { userId: order.userId },
        create: {
          userId: order.userId,
          accessState:
            order.user.status === UserStatus.ACTIVE
              ? AccountAccessState.PAYMENT_REQUIRED
              : AccountAccessState.SUSPENDED,
          isSuspended: order.user.status !== UserStatus.ACTIVE,
        },
        update: {},
      });

      await tx.$queryRaw`
        SELECT id FROM user_entitlements WHERE user_id = ${order.userId} FOR UPDATE
      `;

      const entitlement = await tx.userEntitlement.findUnique({
        where: { userId: order.userId },
      });
      if (!entitlement) {
        throw new AppError(
          'Failed to load locked UserEntitlement record',
          'ENTITLEMENT_LOCK_ERROR',
        );
      }

      const isDuplicateLifetimePayment =
        order.kind === PaymentOrderKind.LIFETIME_ACCESS &&
        entitlement.lifetimeActive &&
        entitlement.lifetimePaymentOrderId !== null &&
        entitlement.lifetimePaymentOrderId !== order.id;

      const duplicateLifetimeNote = isDuplicateLifetimePayment
        ? `Duplicate lifetime payment verified on ${order.orderNumber} for already-active lifetime account (original order ${entitlement.lifetimePaymentOrderId}). No duplicate bonus credits granted; flagged for refund/accounting review.`
        : null;
      const combinedReviewNote =
        [overpaymentReviewNote, duplicateLifetimeNote].filter(Boolean).join(' | ') || null;
      const shouldFlagOrderForReview = isOverpaid || isDuplicateLifetimePayment;

      const settledNotifyKey = 'notify:SETTLED';
      const shouldNotifySettled = !alreadyNotified.has(settledNotifyKey);

      await tx.paymentOrder.update({
        where: { id: order.id },
        data: {
          status: finalOrderStatus,
          providerInvoiceId: order.providerInvoiceId ?? event.providerInvoiceId,
          providerStatus: event.providerStatus,
          providerPaidAmount: event.paymentAmount ?? event.paymentAmountUsd ?? null,
          providerPaidCurrency: event.paymentCurrency,
          providerTxHash: event.txHash,
          providerPayerAddress: event.payerAddress ?? order.providerPayerAddress,
          ...networkUpdate,
          ...webhookRefUpdate,
          ...reconcileStamp,
          verifiedAt: now,
          paidAt: now,
          settledAt: now,
          requiresReview: shouldFlagOrderForReview,
          ...(combinedReviewNote ? { reviewNote: combinedReviewNote } : {}),
          metadataJson: mergeOrderMetadata(
            order.metadataJson,
            {
              ...(event.rawPayload ?? {}),
              ...(event.paymentAmountUsd ? { paymentAmountUsd: event.paymentAmountUsd } : {}),
              ...(latePaymentReconciled ? { latePaymentReconciled: true } : {}),
            },
            shouldNotifySettled ? settledNotifyKey : undefined,
          ),
        },
      });

      await recordWebhookEventIfApplicable(
        tx,
        event,
        order.id,
        isOverpaid ? 'settled_overpaid' : 'settled_paid',
      );

      if (order.kind === PaymentOrderKind.LIFETIME_ACCESS) {
        // Strict once-per-user uniqueness on lifetime bonus credits!
        const bonusIdempotencyKey = `lifetime-bonus:${order.userId}`;
        const existingBonusTx = await tx.creditTransaction.findUnique({
          where: { idempotencyKey: bonusIdempotencyKey },
        });

        let creditTxId: string | null = existingBonusTx?.id ?? entitlement.lifetimeBonusGrantTxId;
        let creditsGranted = 0;
        let nextComplimentary = entitlement.complimentaryCreditBalance;
        const nextAdminComplimentary = entitlement.adminComplimentaryCreditBalance;
        const nextPurchased = entitlement.purchasedCreditBalance;
        let nextTotal = nextComplimentary + nextAdminComplimentary + nextPurchased;

        if (!existingBonusTx && !entitlement.lifetimeBonusGrantTxId && order.creditsToGrant > 0) {
          creditsGranted = order.creditsToGrant;
          nextComplimentary = entitlement.complimentaryCreditBalance + creditsGranted;
          nextTotal = nextComplimentary + nextAdminComplimentary + nextPurchased;

          const createdTx = await tx.creditTransaction.create({
            data: {
              userId: order.userId,
              type: CreditTransactionType.LIFETIME_BONUS,
              category: CreditCategory.LIFETIME_COMPLIMENTARY,
              amount: creditsGranted,
              balanceAfter: nextTotal,
              complimentaryBalanceAfter: nextComplimentary,
              adminComplimentaryBalanceAfter: nextAdminComplimentary,
              purchasedBalanceAfter: nextPurchased,
              idempotencyKey: bonusIdempotencyKey,
              paymentOrderId: order.id,
              description: `Complimentary bonus credits included with one-time lifetime access purchase (${order.orderNumber})`,
              metadataJson: {
                provider: PaymentProvider.HELEKET,
                orderNumber: order.orderNumber,
                providerInvoiceId: event.providerInvoiceId,
                providerTxHash: event.txHash,
                network: event.network ?? null,
                amountCents: order.amountCents,
                currency: order.currency,
                paymentAmount: event.paymentAmount,
                paymentAmountUsd: event.paymentAmountUsd ?? null,
                source: event.source,
                overpaid: isOverpaid,
                latePaymentReconciled,
              },
            },
          });
          creditTxId = createdTx.id;
        }

        // Suspension ALWAYS overrides lifetime access — never automatically unsuspend!
        const nextAccessState = resolveEffectiveAccessState({
          userStatus: order.user.status,
          isSuspended: entitlement.isSuspended,
          isExempt: entitlement.isExempt,
          lifetimeActive: true,
        });

        await tx.userEntitlement.update({
          where: { userId: order.userId },
          data: {
            accessState: nextAccessState,
            lifetimeActive: true,
            lifetimePurchasedAt: entitlement.lifetimePurchasedAt ?? now,
            lifetimePaymentOrderId: entitlement.lifetimePaymentOrderId ?? order.id,
            lifetimePaymentAmountCents: entitlement.lifetimePaymentAmountCents ?? order.amountCents,
            lifetimePaymentCurrency: entitlement.lifetimePaymentCurrency ?? order.currency,
            lifetimePaymentProvider: entitlement.lifetimePaymentProvider ?? order.provider,
            lifetimeBonusGrantTxId: creditTxId,
            lifetimeBonusCreditsGranted:
              entitlement.lifetimeBonusCreditsGranted > 0
                ? entitlement.lifetimeBonusCreditsGranted
                : creditsGranted,
            creditBalance: nextTotal,
            complimentaryCreditBalance: nextComplimentary,
            adminComplimentaryCreditBalance: nextAdminComplimentary,
            purchasedCreditBalance: nextPurchased,
            zeroCreditNotifiedAt: null,
            lastCreditAlertKey: null,
            lastCreditAlertAt: null,
          },
        });

        const amountLabel = formatCurrencyCents(order.amountCents, order.currency);
        return {
          result: {
            status: 'settled' as const,
            orderId: order.id,
            orderNumber: order.orderNumber,
            userId: order.userId,
            kind: order.kind,
            orderStatus: finalOrderStatus,
            creditsGranted,
            creditTransactionId: creditTxId,
            lifetimeActivated: !isDuplicateLifetimePayment,
            overpaid: isOverpaid,
          },
          notification: shouldNotifySettled
            ? {
                telegramUserId: order.user.telegramUserId,
                text:
                  nextAccessState === AccountAccessState.SUSPENDED
                    ? [
                        'Lifetime Access Payment Recorded',
                        '',
                        `Payment Verified: ${amountLabel} (${order.currency}) via Heleket${isOverpaid ? ' (Overpaid — surplus logged for review)' : ''}`,
                        `Order Reference: ${order.orderNumber}`,
                        `Complimentary Bonus Credits Recorded: +${creditsGranted.toLocaleString('en-US')}`,
                        '',
                        'Note: Your account is currently suspended. Distribution remains disabled until an administrator restores your account.',
                      ].join('\n')
                    : [
                        'Lifetime Access Activated!',
                        '',
                        `Payment Verified: ${amountLabel} (${order.currency}) via Heleket${isOverpaid ? ' (Overpaid — surplus flagged for review)' : ''}`,
                        `Order Reference: ${order.orderNumber}`,
                        'Lifetime Access: Active (permanent one-time access)',
                        `Complimentary Bonus Credits Granted: ${creditsGranted.toLocaleString('en-US')}`,
                        `Current Credit Balance: ${nextTotal.toLocaleString('en-US')} credits`,
                        '',
                        'Your bot distribution is now enabled. Open /account at any time to inspect your access status or buy additional credits.',
                      ].join('\n'),
              }
            : null,
        };
      }

      // CREDIT_PACK settlement — tracked strictly in PURCHASED category (never expires by default)!
      // Suspension is NEVER cleared automatically by a credit purchase.
      const purchaseKey = `credit-purchase:${order.id}`;
      const existingPurchaseTx = await tx.creditTransaction.findUnique({
        where: { idempotencyKey: purchaseKey },
      });

      let creditTxId: string | null = existingPurchaseTx?.id ?? null;
      let creditsGranted = 0;
      const nextComplimentary = entitlement.complimentaryCreditBalance;
      const nextAdminComplimentary = entitlement.adminComplimentaryCreditBalance;
      let nextPurchased = entitlement.purchasedCreditBalance;
      let nextTotal = nextComplimentary + nextAdminComplimentary + nextPurchased;

      const effectiveAccessState = resolveEffectiveAccessState({
        userStatus: order.user.status,
        isSuspended: entitlement.isSuspended,
        isExempt: entitlement.isExempt,
        lifetimeActive: entitlement.lifetimeActive,
      });

      if (!existingPurchaseTx && order.creditsToGrant > 0) {
        creditsGranted = order.creditsToGrant;
        nextPurchased = entitlement.purchasedCreditBalance + creditsGranted;
        nextTotal = nextComplimentary + nextAdminComplimentary + nextPurchased;

        const createdTx = await tx.creditTransaction.create({
          data: {
            userId: order.userId,
            type: CreditTransactionType.PURCHASED_CREDITS,
            category: CreditCategory.PURCHASED,
            amount: creditsGranted,
            balanceAfter: nextTotal,
            complimentaryBalanceAfter: nextComplimentary,
            adminComplimentaryBalanceAfter: nextAdminComplimentary,
            purchasedBalanceAfter: nextPurchased,
            idempotencyKey: purchaseKey,
            paymentOrderId: order.id,
            description: `Purchased ${creditsGranted.toLocaleString('en-US')} distribution credits (${order.orderNumber})`,
            metadataJson: {
              provider: PaymentProvider.HELEKET,
              orderNumber: order.orderNumber,
              providerInvoiceId: event.providerInvoiceId,
              providerTxHash: event.txHash,
              network: event.network ?? null,
              creditPackageId: order.creditPackageId,
              amountCents: order.amountCents,
              currency: order.currency,
              paymentAmount: event.paymentAmount,
              paymentAmountUsd: event.paymentAmountUsd ?? null,
              source: event.source,
              overpaid: isOverpaid,
              latePaymentReconciled,
            },
          },
        });
        creditTxId = createdTx.id;

        await tx.userEntitlement.update({
          where: { userId: order.userId },
          data: {
            creditBalance: nextTotal,
            purchasedCreditBalance: nextPurchased,
            zeroCreditNotifiedAt: null,
            lastCreditAlertKey: null,
            lastCreditAlertAt: null,
          },
        });
      }

      const amountLabel = formatCurrencyCents(order.amountCents, order.currency);
      const isSuspended = effectiveAccessState === AccountAccessState.SUSPENDED;
      return {
        result: {
          status: 'settled' as const,
          orderId: order.id,
          orderNumber: order.orderNumber,
          userId: order.userId,
          kind: order.kind,
          orderStatus: finalOrderStatus,
          creditsGranted,
          creditTransactionId: creditTxId,
          lifetimeActivated: false,
          overpaid: isOverpaid,
        },
        notification: shouldNotifySettled
          ? {
              telegramUserId: order.user.telegramUserId,
              text: [
                'Credit Purchase Confirmed!',
                '',
                `Payment Verified: ${amountLabel} (${order.currency}) via Heleket${isOverpaid ? ' (Overpaid — exact package credited; surplus flagged for review)' : ''}`,
                `Order Reference: ${order.orderNumber}`,
                `Purchased Credits Added: +${creditsGranted.toLocaleString('en-US')}`,
                `Current Total Balance: ${nextTotal.toLocaleString('en-US')} credits`,
                `  • Lifetime Complimentary: ${nextComplimentary.toLocaleString('en-US')}`,
                ...(nextAdminComplimentary > 0
                  ? [`  • Admin Complimentary: ${nextAdminComplimentary.toLocaleString('en-US')}`]
                  : []),
                `  • Purchased Credits: ${nextPurchased.toLocaleString('en-US')}`,
                '',
                ...(isSuspended
                  ? [
                      'Note: Your account is currently suspended. Distribution will NOT resume automatically until an administrator restores your account.',
                    ]
                  : [
                      'Your distribution credits are now active and ready for new incoming channel posts.',
                    ]),
              ].join('\n'),
            }
          : null,
      };
    });

    if (settlement.result.status === 'settled') {
      logger.info(
        {
          component: 'billing-service',
          provider: PaymentProvider.HELEKET,
          providerInvoiceId: event.providerInvoiceId,
          providerTxHash: event.txHash,
          orderId: settlement.result.orderId,
          orderNumber: settlement.result.orderNumber,
          userId: settlement.result.userId,
          kind: settlement.result.kind,
          orderStatus: settlement.result.orderStatus,
          creditsGranted: settlement.result.creditsGranted,
          creditTransactionId: settlement.result.creditTransactionId,
          lifetimeActivated: settlement.result.lifetimeActivated,
          overpaid: settlement.result.overpaid,
          network: event.network ?? null,
          source: event.source,
        },
        'Settled verified Heleket payment order atomically',
      );
      if (settlement.notification) {
        await safelyNotify(settlement.notification.telegramUserId, settlement.notification.text);
      }
    } else if (settlement.result.status === 'flagged_for_review') {
      logger.warn(
        {
          component: 'billing-service',
          provider: PaymentProvider.HELEKET,
          providerInvoiceId: event.providerInvoiceId,
          providerTxHash: event.txHash,
          orderId: settlement.result.orderId,
          orderNumber: settlement.result.orderNumber,
          userId: settlement.result.userId,
          orderStatus: settlement.result.orderStatus,
          reviewReason: settlement.result.reviewReason,
          source: event.source,
        },
        'Flagged payment order and account for administrative review',
      );
      if (settlement.notification) {
        await safelyNotify(settlement.notification.telegramUserId, settlement.notification.text);
      }
    } else if (settlement.result.status === 'rejected') {
      logger.warn(
        {
          component: 'billing-service',
          provider: PaymentProvider.HELEKET,
          providerInvoiceId: event.providerInvoiceId,
          orderNumber: event.orderNumber,
          reason: settlement.result.reason,
          detail: settlement.result.detail,
          source: event.source,
        },
        'Rejected payment event during settlement validation',
      );
    } else if (settlement.result.status === 'duplicate_ignored') {
      logger.info(
        {
          component: 'billing-service',
          provider: PaymentProvider.HELEKET,
          providerInvoiceId: event.providerInvoiceId,
          orderId: settlement.result.orderId,
          orderNumber: settlement.result.orderNumber,
          userId: settlement.result.userId,
          source: event.source,
        },
        'Ignored duplicate or already-finalized Heleket payment event',
      );
    } else if (settlement.notification) {
      await safelyNotify(settlement.notification.telegramUserId, settlement.notification.text);
    }

    return settlement.result;
  };

  return {
    async getAvailableCreditPacks(): Promise<readonly CreditPackDefinition[]> {
      return entitlementService.listCreditPackages({ includeInactive: false });
    },

    getCreditPurchaseRules(): Promise<CreditPurchaseRulesSnapshot> {
      return creditPurchaseCalculator.getCreditPurchaseRules();
    },

    quoteCustomCreditPurchase(input: {
      readonly rawAmount: unknown;
      readonly currency?: string;
    }): Promise<CustomCreditPurchaseCalculationResult> {
      return creditPurchaseCalculator.quoteCustomCreditPurchase(input);
    },

    async initiateLifetimePurchase(userId: string): Promise<LifetimePurchaseInitResult> {
      const snapshot = await entitlementService.getAccountEntitlement(userId);

      if (snapshot.accessState === AccountAccessState.SUSPENDED) {
        return {
          ok: false,
          reason: 'ACCOUNT_SUSPENDED',
          userMessage: snapshot.suspensionReason
            ? `Your account is currently suspended (${snapshot.suspensionReason}) and cannot complete purchases until an administrator restores it.`
            : 'Your account is currently suspended and cannot complete purchases until an administrator restores it.',
        };
      }

      if (snapshot.accessState === AccountAccessState.EXEMPT) {
        return {
          ok: false,
          reason: 'ALREADY_EXEMPT',
          userMessage:
            'Your account already has complimentary exempt access. You do not need to purchase lifetime access or credits.',
        };
      }

      if (snapshot.lifetimeActive || snapshot.accessState === AccountAccessState.LIFETIME_ACTIVE) {
        return {
          ok: false,
          reason: 'ALREADY_LIFETIME_ACTIVE',
          userMessage:
            'Your account already has active Lifetime Access. Lifetime access is a one-time purchase and cannot be bought again. Use "Buy Credits" if you need additional distribution credits.',
        };
      }

      if (!heleketClient.isConfigured()) {
        return {
          ok: false,
          reason: 'PAYMENT_PROVIDER_UNCONFIGURED',
          userMessage:
            'Heleket payments are not configured on this bot instance yet. Please contact the administrator.',
        };
      }

      const { lifetimePriceCents, lifetimeCurrency, lifetimeBonusCredits } = snapshot.billingConfig;
      const orderNumber = generateOrderNumber('lt');

      const pendingOrder = await prisma.paymentOrder.create({
        data: {
          orderNumber,
          userId,
          telegramUserId: snapshot.telegramUserId,
          kind: PaymentOrderKind.LIFETIME_ACCESS,
          invoiceType: InvoiceType.LIFETIME_PURCHASE,
          provider: PaymentProvider.HELEKET,
          amountCents: lifetimePriceCents,
          currency: lifetimeCurrency,
          creditsToGrant: lifetimeBonusCredits,
          status: PaymentOrderStatus.PENDING,
          metadataJson: {
            product: 'lifetime_bot_access',
            includedBonusCredits: lifetimeBonusCredits,
            telegramUserId: snapshot.telegramUserId,
          },
        },
      });

      try {
        const invoice = await heleketClient.createInvoice({
          orderNumber,
          amountCents: lifetimePriceCents,
          currency: lifetimeCurrency,
          additionalData: JSON.stringify({
            userId,
            telegramUserId: snapshot.telegramUserId,
            kind: PaymentOrderKind.LIFETIME_ACCESS,
            invoiceType: InvoiceType.LIFETIME_PURCHASE,
          }),
        });

        const updatedOrder = await prisma.paymentOrder.update({
          where: { id: pendingOrder.id },
          data: {
            status: PaymentOrderStatus.AWAITING_PAYMENT,
            providerInvoiceId: invoice.providerInvoiceId,
            paymentUrl: invoice.paymentUrl,
            providerStatus: invoice.providerStatus,
            providerNetwork: invoice.network,
            expiresAt: invoice.expiresAt,
          },
        });

        logger.info(
          {
            component: 'billing-service',
            userId,
            telegramUserId: snapshot.telegramUserId,
            orderId: updatedOrder.id,
            orderNumber: updatedOrder.orderNumber,
            amountCents: updatedOrder.amountCents,
            currency: updatedOrder.currency,
          },
          'Created Heleket lifetime access invoice',
        );

        return {
          ok: true,
          order: updatedOrder,
          paymentUrl: invoice.paymentUrl,
          amountDisplay: formatCurrencyCents(lifetimePriceCents, lifetimeCurrency),
          bonusCredits: lifetimeBonusCredits,
        };
      } catch (error) {
        await prisma.paymentOrder.update({
          where: { id: pendingOrder.id },
          data: {
            status: PaymentOrderStatus.FAILED,
            failedAt: new Date(),
            failureReason: sanitizeErrorForLog(error).message,
          },
        });
        logger.error(
          { component: 'billing-service', userId, orderNumber, err: sanitizeErrorForLog(error) },
          'Failed to create Heleket lifetime access invoice',
        );
        return {
          ok: false,
          reason: 'PAYMENT_PROVIDER_ERROR',
          userMessage:
            'Could not create a Heleket payment invoice right now. Please try again in a moment.',
        };
      }
    },

    async initiateCreditPackPurchase(
      userId: string,
      packId: string,
    ): Promise<CreditPackPurchaseInitResult> {
      // Ensure DB package catalog is initialized before lookup; never accept arbitrary user quantities/prices.
      await entitlementService.ensureDefaultCreditPackages();

      const normalizedCode = packId.trim().toLowerCase();
      const dbPackage = await prisma.creditPackage.findUnique({
        where: { code: normalizedCode },
      });

      if (!dbPackage || !dbPackage.isActive) {
        return {
          ok: false,
          reason: 'INVALID_PACK',
          userMessage:
            'That credit package is not available. Please select an active credit package from the Buy Credits menu.',
        };
      }

      const snapshot = await entitlementService.getAccountEntitlement(userId);

      // Strictly validate package price & minimum purchase floor against protected billing config at order creation!
      const pricingCheck = validateCreditPackagePricing(
        {
          credits: dbPackage.credits,
          amountCents: dbPackage.priceCents,
          currency: dbPackage.currency,
        },
        snapshot.billingConfig,
      );
      if (!pricingCheck.ok) {
        logger.error(
          {
            component: 'billing-service',
            packCode: dbPackage.code,
            credits: dbPackage.credits,
            priceCents: dbPackage.priceCents,
            currency: dbPackage.currency,
            validationCode: pricingCheck.code,
          },
          'Blocked credit pack order creation due to pricing/exchange-rate validation mismatch',
        );
        return {
          ok: false,
          reason: 'INVALID_PACK_PRICING',
          userMessage:
            'This credit package failed server-side pricing validation and cannot be purchased right now. Please contact the administrator.',
        };
      }

      const pack = buildCreditPackFromRecord(dbPackage);
      const maxCreditPurchaseCents = snapshot.billingConfig.maxCreditPurchaseCents ?? null;
      if (maxCreditPurchaseCents !== null && pack.amountCents > maxCreditPurchaseCents) {
        return {
          ok: false,
          reason: 'EXCEEDS_MAXIMUM_AMOUNT',
          userMessage: `Maximum credit purchase is ${formatCurrencyCents(maxCreditPurchaseCents, pack.currency)}.`,
        };
      }

      if (snapshot.accessState === AccountAccessState.SUSPENDED) {
        return {
          ok: false,
          reason: 'ACCOUNT_SUSPENDED',
          userMessage:
            'Your account is currently suspended and cannot purchase credits until restored by an administrator.',
        };
      }
      if (snapshot.accessState === AccountAccessState.EXEMPT) {
        return {
          ok: false,
          reason: 'ALREADY_EXEMPT',
          userMessage:
            'Your account has complimentary exempt access and does not require credit purchases.',
        };
      }
      if (snapshot.accessState === AccountAccessState.PAYMENT_REQUIRED) {
        return {
          ok: false,
          reason: 'PAYMENT_REQUIRED',
          userMessage:
            'Lifetime access must be activated before purchasing additional credit packs. Lifetime access costs $500 as a one-time payment and includes 2,000 complimentary credits.',
        };
      }

      if (!heleketClient.isConfigured()) {
        return {
          ok: false,
          reason: 'PAYMENT_PROVIDER_UNCONFIGURED',
          userMessage:
            'Heleket payments are not configured on this bot instance yet. Please contact the administrator.',
        };
      }

      const orderNumber = generateOrderNumber('cr');
      const pendingOrder = await prisma.paymentOrder.create({
        data: {
          orderNumber,
          userId,
          telegramUserId: snapshot.telegramUserId,
          kind: PaymentOrderKind.CREDIT_PACK,
          invoiceType: InvoiceType.CREDIT_PURCHASE,
          provider: PaymentProvider.HELEKET,
          creditPackageId: dbPackage.id,
          packageCodeSnapshot: pack.id,
          packageNameSnapshot: pack.name,
          amountCents: pack.amountCents,
          currency: pack.currency,
          creditsToGrant: pack.credits,
          status: PaymentOrderStatus.PENDING,
          metadataJson: {
            product: 'credit_pack',
            packId: pack.id,
            creditPackageId: dbPackage.id,
            telegramUserId: snapshot.telegramUserId,
            creditsPerUsdSnapshot: snapshot.billingConfig.creditsPerUsd,
          },
        },
      });

      try {
        const invoice = await heleketClient.createInvoice({
          orderNumber,
          amountCents: pack.amountCents,
          currency: pack.currency,
          additionalData: JSON.stringify({
            userId,
            telegramUserId: snapshot.telegramUserId,
            kind: PaymentOrderKind.CREDIT_PACK,
            invoiceType: InvoiceType.CREDIT_PURCHASE,
            mode: 'preset_package',
            packId: pack.id,
          }),
        });

        const updatedOrder = await prisma.paymentOrder.update({
          where: { id: pendingOrder.id },
          data: {
            status: PaymentOrderStatus.AWAITING_PAYMENT,
            providerInvoiceId: invoice.providerInvoiceId,
            paymentUrl: invoice.paymentUrl,
            providerStatus: invoice.providerStatus,
            providerNetwork: invoice.network,
            expiresAt: invoice.expiresAt,
          },
        });

        return {
          ok: true,
          order: updatedOrder,
          pack,
          paymentUrl: invoice.paymentUrl,
          amountDisplay: formatCurrencyCents(pack.amountCents, pack.currency),
        };
      } catch (error) {
        await prisma.paymentOrder.update({
          where: { id: pendingOrder.id },
          data: {
            status: PaymentOrderStatus.FAILED,
            failedAt: new Date(),
            failureReason: sanitizeErrorForLog(error).message,
          },
        });
        logger.error(
          { component: 'billing-service', userId, orderNumber, err: sanitizeErrorForLog(error) },
          'Failed to create Heleket credit pack invoice',
        );
        return {
          ok: false,
          reason: 'PAYMENT_PROVIDER_ERROR',
          userMessage:
            'Could not create a Heleket credit pack invoice right now. Please try again in a moment.',
        };
      }
    },

    async initiateCustomCreditPurchase(
      userId: string,
      input: { readonly rawAmount: unknown; readonly currency?: string },
    ): Promise<CustomCreditPurchaseInitResult> {
      const snapshot = await entitlementService.getAccountEntitlement(userId);

      if (snapshot.accessState === AccountAccessState.SUSPENDED) {
        return {
          ok: false,
          reason: 'ACCOUNT_SUSPENDED',
          userMessage:
            'Your account is currently suspended and cannot purchase credits until restored by an administrator.',
        };
      }
      if (snapshot.accessState === AccountAccessState.EXEMPT) {
        return {
          ok: false,
          reason: 'ALREADY_EXEMPT',
          userMessage:
            'Your account has complimentary exempt access and does not require credit purchases.',
        };
      }
      if (snapshot.accessState === AccountAccessState.PAYMENT_REQUIRED) {
        return {
          ok: false,
          reason: 'PAYMENT_REQUIRED',
          userMessage:
            'Lifetime access must be activated before purchasing additional credits. Lifetime access costs $500 as a one-time payment and includes 2,000 complimentary credits.',
        };
      }

      // Server-side decimal-safe validation and authoritative credit calculation.
      // Never trusts any client-supplied credit quantity.
      const quote = await creditPurchaseCalculator.quoteCustomCreditPurchase({
        rawAmount: input.rawAmount,
        ...(input.currency !== undefined ? { currency: input.currency } : {}),
      });
      if (!quote.ok) {
        return {
          ok: false,
          reason: 'INVALID_AMOUNT',
          validationCode: quote.code,
          userMessage: quote.message,
        };
      }

      if (!heleketClient.isConfigured()) {
        return {
          ok: false,
          reason: 'PAYMENT_PROVIDER_UNCONFIGURED',
          userMessage:
            'Heleket payments are not configured on this bot instance yet. Please contact the administrator.',
        };
      }

      const orderNumber = generateOrderNumber('cr');
      const pendingOrder = await prisma.paymentOrder.create({
        data: {
          orderNumber,
          userId,
          telegramUserId: snapshot.telegramUserId,
          kind: PaymentOrderKind.CREDIT_PACK,
          invoiceType: InvoiceType.CREDIT_PURCHASE,
          provider: PaymentProvider.HELEKET,
          creditPackageId: null,
          packageCodeSnapshot: null,
          packageNameSnapshot: null,
          amountCents: quote.amountCents,
          currency: quote.currency,
          creditsToGrant: quote.credits,
          status: PaymentOrderStatus.PENDING,
          metadataJson: {
            product: 'custom_credit_purchase',
            mode: 'custom',
            telegramUserId: snapshot.telegramUserId,
            creditsPerUsdSnapshot: quote.creditsPerUsd,
          },
        },
      });

      try {
        const invoice = await heleketClient.createInvoice({
          orderNumber,
          amountCents: quote.amountCents,
          currency: quote.currency,
          additionalData: JSON.stringify({
            userId,
            telegramUserId: snapshot.telegramUserId,
            kind: PaymentOrderKind.CREDIT_PACK,
            invoiceType: InvoiceType.CREDIT_PURCHASE,
            mode: 'custom',
          }),
        });

        const updatedOrder = await prisma.paymentOrder.update({
          where: { id: pendingOrder.id },
          data: {
            status: PaymentOrderStatus.AWAITING_PAYMENT,
            providerInvoiceId: invoice.providerInvoiceId,
            paymentUrl: invoice.paymentUrl,
            providerStatus: invoice.providerStatus,
            providerNetwork: invoice.network,
            expiresAt: invoice.expiresAt,
          },
        });

        logger.info(
          {
            component: 'billing-service',
            userId,
            telegramUserId: snapshot.telegramUserId,
            orderId: updatedOrder.id,
            orderNumber: updatedOrder.orderNumber,
            amountCents: updatedOrder.amountCents,
            currency: updatedOrder.currency,
            creditsToGrant: updatedOrder.creditsToGrant,
          },
          'Created Heleket custom credit purchase invoice',
        );

        return {
          ok: true,
          order: updatedOrder,
          paymentUrl: invoice.paymentUrl,
          amountCents: quote.amountCents,
          amountDecimal: quote.amountDecimal,
          amountDisplay: quote.amountDisplay,
          currency: quote.currency,
          credits: quote.credits,
          creditsPerUsd: quote.creditsPerUsd,
        };
      } catch (error) {
        await prisma.paymentOrder.update({
          where: { id: pendingOrder.id },
          data: {
            status: PaymentOrderStatus.FAILED,
            failedAt: new Date(),
            failureReason: sanitizeErrorForLog(error).message,
          },
        });
        logger.error(
          { component: 'billing-service', userId, orderNumber, err: sanitizeErrorForLog(error) },
          'Failed to create Heleket custom credit purchase invoice',
        );
        return {
          ok: false,
          reason: 'PAYMENT_PROVIDER_ERROR',
          userMessage:
            'Could not create a Heleket payment invoice right now. Please try again in a moment.',
        };
      }
    },

    async processVerifiedHeleketWebhook(
      rawBody: string,
      options?: { readonly sourceIp?: string },
    ): Promise<PaymentSettlementResult> {
      const verification = heleketClient.verifyWebhook(rawBody, options?.sourceIp);
      if (!verification.ok) {
        logger.warn(
          {
            component: 'billing-service',
            reason: verification.reason,
            detail: verification.detail,
          },
          'Rejected unverified Heleket payment webhook',
        );
        const mappedReason =
          verification.reason === 'IP_NOT_ALLOWED'
            ? 'IP_NOT_ALLOWED'
            : verification.reason === 'INVALID_SIGNATURE' ||
                verification.reason === 'MISSING_SIGNATURE' ||
                verification.reason === 'HELEKET_NOT_CONFIGURED'
              ? 'INVALID_SIGNATURE'
              : 'INVALID_PAYLOAD';
        return {
          status: 'rejected',
          reason: mappedReason,
          detail: verification.detail,
        };
      }

      const payload = verification.payload;
      return settleVerifiedPaymentEvent({
        providerInvoiceId: payload.providerInvoiceId,
        orderNumber: payload.orderNumber,
        providerStatus: payload.providerStatus,
        normalizedStatus: payload.normalizedStatus,
        amount: payload.amount,
        currency: payload.currency,
        paymentAmount: payload.paymentAmount,
        paymentAmountUsd: payload.paymentAmountUsd,
        paymentCurrency: payload.paymentCurrency,
        network: payload.network,
        txHash: payload.txHash,
        payerAddress: payload.payerAddress,
        additionalData: payload.additionalData,
        expiresAt: payload.expiresAt,
        eventKey: payload.eventKey,
        isFinal: payload.isFinal,
        source: 'webhook',
        rawPayload: payload.rawPayload,
      });
    },

    async reverifyOrderWithProvider(
      orderNumber: string,
      source: 'api_reverification' | 'reconciliation' = 'api_reverification',
      options?: ReverifyOrderOptions,
    ): Promise<PaymentSettlementResult> {
      const order = await prisma.paymentOrder.findUnique({ where: { orderNumber } });
      if (!order) {
        throw new NotFoundError(
          `Payment order ${orderNumber} not found`,
          'PAYMENT_ORDER_NOT_FOUND',
        );
      }
      if (!order.providerInvoiceId && !order.orderNumber) {
        throw new ConflictError('Order has no provider reference', 'INVALID_PAYMENT_ORDER');
      }

      const info = await heleketClient.getPaymentInfo({
        ...(order.providerInvoiceId ? { providerInvoiceId: order.providerInvoiceId } : {}),
        orderNumber: order.orderNumber,
      });

      return settleVerifiedPaymentEvent({
        providerInvoiceId: info.providerInvoiceId,
        orderNumber: info.orderNumber,
        providerStatus: info.providerStatus,
        normalizedStatus: info.normalizedStatus,
        amount: info.amount,
        currency: info.currency,
        paymentAmount: info.paymentAmount,
        paymentAmountUsd: info.paymentAmountUsd,
        paymentCurrency: info.paymentCurrency,
        network: info.network,
        txHash: info.txHash,
        payerAddress: info.payerAddress,
        additionalData: info.additionalData,
        expiresAt: info.expiresAt,
        isFinal: info.isFinal,
        source,
        ...(options?.allowTerminalLatePaymentReconciliation
          ? { allowTerminalLatePaymentReconciliation: true }
          : {}),
      });
    },

    settleVerifiedPaymentEvent,

    async tracePaymentAudit(lookup: {
      readonly providerInvoiceId?: string;
      readonly orderNumber?: string;
      readonly orderId?: string;
    }): Promise<PaymentAuditTrace | null> {
      const where: Prisma.PaymentOrderWhereInput = lookup.orderId
        ? { id: lookup.orderId }
        : lookup.orderNumber
          ? { orderNumber: lookup.orderNumber }
          : lookup.providerInvoiceId
            ? { providerInvoiceId: lookup.providerInvoiceId }
            : { id: '__none__' };

      const order = await prisma.paymentOrder.findFirst({ where });
      if (!order) {
        return null;
      }

      const [webhookEvents, creditTransactions] = await Promise.all([
        prisma.paymentWebhookEvent.findMany({
          where: {
            OR: [
              { paymentOrderId: order.id },
              { orderNumber: order.orderNumber },
              ...(order.providerInvoiceId ? [{ providerInvoiceId: order.providerInvoiceId }] : []),
            ],
          },
          orderBy: { receivedAt: 'asc' },
        }),
        prisma.creditTransaction.findMany({
          where: { paymentOrderId: order.id },
          orderBy: { createdAt: 'asc' },
        }),
      ]);

      return {
        order,
        webhookEvents,
        creditTransactions,
      };
    },

    getOrderForUser(userId: string, orderId: string): Promise<PaymentOrder | null> {
      return prisma.paymentOrder.findFirst({
        where: { id: orderId, userId },
      });
    },

    getPendingOrdersForUser(userId: string, limit = 3): Promise<PaymentOrder[]> {
      const bounded = Math.max(1, Math.min(limit, 10));
      const now = new Date();
      return prisma.paymentOrder.findMany({
        where: {
          userId,
          status: { in: [...OPEN_PAYMENT_ORDER_STATUSES] },
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        },
        orderBy: { createdAt: 'desc' },
        take: bounded,
      });
    },

    async getUserInvoicesPage(
      userId: string,
      options?: PaymentHistoryPageOptions,
    ): Promise<PaginatedPaymentHistory> {
      const pageSize = Math.max(
        1,
        Math.min(
          options?.pageSize ?? DEFAULT_PAYMENT_HISTORY_PAGE_SIZE,
          MAX_PAYMENT_HISTORY_PAGE_SIZE,
        ),
      );
      const requestedPage = Math.max(1, Math.floor(options?.page ?? 1));
      const where: Prisma.PaymentOrderWhereInput = { userId };
      const totalItems = await prisma.paymentOrder.count({ where });
      const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
      const safePage = Math.min(requestedPage, totalPages);
      const skip = (safePage - 1) * pageSize;

      const items = await prisma.paymentOrder.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: pageSize,
      });

      return {
        items,
        page: safePage,
        pageSize,
        totalItems,
        totalPages,
        hasPreviousPage: safePage > 1,
        hasNextPage: safePage < totalPages,
      };
    },

    listPaymentHistory(userId: string, limit = 10): Promise<PaymentOrder[]> {
      const bounded = Math.max(1, Math.min(limit, 50));
      return prisma.paymentOrder.findMany({
        where: {
          userId,
          status: { in: [...PAID_INVOICE_STATUSES] },
        },
        orderBy: [{ paidAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
        take: bounded,
      });
    },

    async getPaymentHistoryPage(
      userId: string,
      options?: PaymentHistoryPageOptions,
    ): Promise<PaginatedPaymentHistory> {
      const pageSize = Math.max(
        1,
        Math.min(
          options?.pageSize ?? DEFAULT_PAYMENT_HISTORY_PAGE_SIZE,
          MAX_PAYMENT_HISTORY_PAGE_SIZE,
        ),
      );
      const requestedPage = Math.max(1, Math.floor(options?.page ?? 1));
      const where: Prisma.PaymentOrderWhereInput = {
        userId,
        status: { in: [...PAID_INVOICE_STATUSES] },
      };
      const totalItems = await prisma.paymentOrder.count({ where });
      const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
      const safePage = Math.min(requestedPage, totalPages);
      const skip = (safePage - 1) * pageSize;

      const items = await prisma.paymentOrder.findMany({
        where,
        orderBy: [{ paidAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: pageSize,
      });

      return {
        items,
        page: safePage,
        pageSize,
        totalItems,
        totalPages,
        hasPreviousPage: safePage > 1,
        hasNextPage: safePage < totalPages,
      };
    },

    listCreditTransactions(userId: string, limit = 15): Promise<CreditTransaction[]> {
      const bounded = Math.max(1, Math.min(limit, 50));
      return prisma.creditTransaction.findMany({
        where: { userId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: bounded,
      });
    },

    async getCreditHistoryPage(
      userId: string,
      options?: CreditHistoryPageOptions,
    ): Promise<PaginatedCreditHistory> {
      // Expire any due administrative grants before reading balances and ledger totals!
      const snapshot = await entitlementService.getAccountEntitlement(userId);
      const pageSize = Math.max(
        1,
        Math.min(
          options?.pageSize ?? DEFAULT_CREDIT_HISTORY_PAGE_SIZE,
          MAX_CREDIT_HISTORY_PAGE_SIZE,
        ),
      );
      const requestedPage = Math.max(1, Math.floor(options?.page ?? 1));

      const [groupedSums, totalItems] = await Promise.all([
        prisma.creditTransaction.groupBy({
          by: ['type'],
          where: { userId },
          _sum: { amount: true },
        }),
        prisma.creditTransaction.count({ where: { userId } }),
      ]);

      const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
      const safePage = Math.min(requestedPage, totalPages);
      const skip = (safePage - 1) * pageSize;

      const items = await prisma.creditTransaction.findMany({
        where: { userId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: pageSize,
      });

      const sumByType = new Map<CreditTransactionType, number>();
      for (const row of groupedSums) {
        sumByType.set(row.type, row._sum.amount ?? 0);
      }

      const lifetimeComplimentaryCreditsReceived = Math.max(
        0,
        sumByType.get(CreditTransactionType.LIFETIME_BONUS) ?? 0,
      );
      const adminComplimentaryCreditsReceived = Math.max(
        0,
        sumByType.get(CreditTransactionType.ADMIN_GRANT) ?? 0,
      );
      const purchasedCreditsReceived = Math.max(
        0,
        sumByType.get(CreditTransactionType.PURCHASED_CREDITS) ?? 0,
      );
      const creditsConsumed = Math.abs(
        Math.min(0, sumByType.get(CreditTransactionType.DELIVERY_DEBIT) ?? 0),
      );
      const adminCreditsRevoked = Math.abs(
        Math.min(0, sumByType.get(CreditTransactionType.ADMIN_REVOCATION) ?? 0),
      );

      const summary: CreditWalletSummary = {
        totalAvailableCredits: snapshot.availableCreditBalance,
        totalRecordedCredits: snapshot.creditBalance,
        reservedCredits: snapshot.reservedCreditBalance,
        complimentaryLifetimeCreditsRemaining: snapshot.complimentaryCreditBalance,
        adminComplimentaryCreditsRemaining: snapshot.adminComplimentaryCreditBalance,
        purchasedCreditsRemaining: snapshot.purchasedCreditBalance,
        lifetimeComplimentaryCreditsReceived,
        adminComplimentaryCreditsReceived,
        totalComplimentaryCreditsReceived:
          lifetimeComplimentaryCreditsReceived + adminComplimentaryCreditsReceived,
        purchasedCreditsReceived,
        creditsConsumed,
        adminCreditsRevoked,
      };

      return {
        snapshot,
        summary,
        items,
        page: safePage,
        pageSize,
        totalItems,
        totalPages,
        hasPreviousPage: safePage > 1,
        hasNextPage: safePage < totalPages,
      };
    },
  };
}
