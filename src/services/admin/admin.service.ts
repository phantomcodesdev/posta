import type { Logger } from 'pino';
import type { CreditPackDefinition } from '../../billing/credit-packs.js';
import {
  AccountAccessState,
  AdminAuditAction,
  CreditTransactionType,
  DeliveryStatus,
  DestinationStatus,
  InvoiceType,
  PaymentOrderKind,
  PaymentOrderStatus,
  PaymentProvider,
  SourceStatus,
  UserStatus,
  type AdminAuditLog,
  type CreditTransaction,
  type Delivery,
  type Destination,
  type PaymentOrder,
  type PaymentWebhookEvent,
  type PrismaClient,
  type Source,
  type User,
} from '../../generated/prisma/client.js';
import {
  createInvoiceRepository,
  type AdminInvoiceDetailRecord,
  type AdminInvoiceListItem,
  type AdminInvoiceOverviewMetrics,
  type AdminInvoiceStatusFilter,
  type AdminInvoiceTypeFilter,
} from '../../repositories/invoice.repository.js';
import type { BillingService, PaymentSettlementResult } from '../billing/billing.service.js';
import type {
  AccountEntitlementSnapshot,
  EntitlementService,
  GrantAdminCreditsResult,
  RecordCreditCorrectionResult,
  ResolvedBillingConfig,
  RevokeAdminCreditsResult,
} from '../billing/entitlement.service.js';
import { AppError, ConflictError, NotFoundError } from '../../utils/errors.js';
import type { AdminActorInput, AdminAuthService } from './admin-auth.service.js';

const NUMERIC_TELEGRAM_USER_ID_PATTERN = /^\d{4,20}$/;
const TELEGRAM_USERNAME_PATTERN = /^@?([A-Za-z][A-Za-z0-9_]{2,31})$/;
const ISO_DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const COMPACT_DATE_RANGE_PATTERN = /^(\d{4})(\d{2})(\d{2})-(\d{4})(\d{2})(\d{2})$/;
const MIN_MANUAL_RECONCILIATION_REASON_LENGTH = 8;

export interface ResolvedAdminTargetUser {
  readonly user: User;
  readonly entitlement: AccountEntitlementSnapshot;
  readonly resolvedBy: 'telegram_user_id' | 'username';
}

export type ResolveTargetUserResult =
  | {
      readonly ok: true;
      readonly target: ResolvedAdminTargetUser;
    }
  | {
      readonly ok: false;
      readonly reason:
        'INVALID_IDENTIFIER' | 'USERNAME_NOT_FOUND' | 'AMBIGUOUS_USERNAME' | 'USER_NOT_FOUND';
      readonly userMessage: string;
    };

export interface AdminUserSummary {
  readonly userId: string;
  readonly telegramUserId: string;
  readonly username: string | null;
  readonly firstName: string | null;
  readonly status: UserStatus;
  readonly accessState: AccountAccessState;
  readonly lifetimeActive: boolean;
  readonly isExempt: boolean;
  readonly isSuspended: boolean;
  readonly flaggedForReview: boolean;
  readonly creditBalance: number;
  readonly availableCreditBalance: number;
  readonly exemptReason: string | null;
  readonly exemptGrantedAt: Date | null;
  readonly suspensionReason: string | null;
  readonly suspendedAt: Date | null;
  readonly createdAt: Date;
}

export interface AdminUserDeliveryItem {
  readonly id: string;
  readonly status: DeliveryStatus;
  readonly destinationTitle: string;
  readonly targetLanguage: string;
  readonly deliveredAt: Date | null;
  readonly createdAt: Date;
  readonly lastError: string | null;
}

export interface AdminUserFullDetails {
  readonly user: User;
  readonly entitlement: AccountEntitlementSnapshot;
  readonly sources: readonly Source[];
  readonly destinations: readonly Destination[];
  readonly recentPayments: readonly PaymentOrder[];
  readonly recentCreditTransactions: readonly CreditTransaction[];
  readonly deliveryStats: {
    readonly total: number;
    readonly delivered: number;
    readonly failed: number;
    readonly pending: number;
  };
  readonly recentDeliveries: readonly AdminUserDeliveryItem[];
}

export interface AdminPaginatedWalletInspection {
  readonly user: User;
  readonly entitlement: AccountEntitlementSnapshot;
  readonly page: number;
  readonly pageSize: number;
  readonly totalItems: number;
  readonly totalPages: number;
  readonly hasPreviousPage: boolean;
  readonly hasNextPage: boolean;
  readonly transactions: readonly CreditTransaction[];
}

export interface AdminEntitlementMutationResult {
  readonly user: User;
  readonly before: AccountEntitlementSnapshot;
  readonly after: AccountEntitlementSnapshot;
}

export type AdminPaymentFilter = 'all' | 'pending' | 'paid' | 'failed' | 'expired' | 'review';

export interface AdminPaymentSummaryItem {
  readonly order: PaymentOrder;
  readonly userTelegramId: string;
  readonly userUsername: string | null;
  readonly userFirstName: string | null;
  readonly packageCode: string | null;
}

export interface AdminFlaggedAccountItem {
  readonly userId: string;
  readonly telegramUserId: string;
  readonly username: string | null;
  readonly firstName: string | null;
  readonly accessState: AccountAccessState;
  readonly reviewReason: string | null;
  readonly reviewFlaggedAt: Date | null;
}

export interface AdminPaymentsOverview {
  readonly filter: AdminPaymentFilter;
  readonly targetUserId: string | null;
  readonly page: number;
  readonly pageSize: number;
  readonly totalItems: number;
  readonly totalPages: number;
  readonly hasPreviousPage: boolean;
  readonly hasNextPage: boolean;
  readonly counts: {
    readonly all: number;
    readonly pending: number;
    readonly paid: number;
    readonly failed: number;
    readonly expired: number;
    readonly review: number;
  };
  readonly recentOrders: readonly AdminPaymentSummaryItem[];
  readonly flaggedAccounts: readonly AdminFlaggedAccountItem[];
}

export interface AdminPlatformStatistics {
  readonly users: {
    readonly total: number;
    readonly active: number;
    readonly suspended: number;
    readonly paymentRequired: number;
    readonly lifetimeActive: number;
    readonly exempt: number;
    readonly flaggedForReview: number;
  };
  readonly channels: {
    readonly activeSources: number;
    readonly activeDestinations: number;
    readonly pausedDestinations: number;
    readonly totalDestinations: number;
  };
  readonly deliveries: {
    readonly total: number;
    readonly delivered: number;
    readonly failed: number;
    readonly pending: number;
  };
  readonly payments: {
    readonly paidLifetimeCount: number;
    readonly paidCreditPackCount: number;
    readonly settledRevenueCents: number;
    readonly pendingCount: number;
    readonly disputedOrReversedCount: number;
    readonly failedOrExpiredCount: number;
  };
  readonly credits: {
    readonly totalBalance: number;
    readonly complimentaryBalance: number;
    readonly adminComplimentaryBalance: number;
    readonly purchasedBalance: number;
    readonly reservedBalance: number;
  };
  readonly packages: {
    readonly active: number;
    readonly total: number;
  };
  readonly auditLogsTotal: number;
}

export interface AdminPaginatedAuditLogs {
  readonly page: number;
  readonly pageSize: number;
  readonly totalItems: number;
  readonly totalPages: number;
  readonly hasPreviousPage: boolean;
  readonly hasNextPage: boolean;
  readonly items: readonly AdminAuditLog[];
}

export type AdminInvoiceDatePreset = 'all' | 'today' | '7d' | '30d' | 'custom';

export type AdminInvoiceSummary = AdminInvoiceOverviewMetrics;

export interface AdminInvoiceManagementOptions {
  readonly statusFilter?: AdminInvoiceStatusFilter;
  readonly invoiceType?: AdminInvoiceTypeFilter;
  readonly datePreset?: AdminInvoiceDatePreset;
  readonly createdFrom?: Date | null;
  readonly createdTo?: Date | null;
  readonly invoiceQuery?: string;
  readonly telegramUserId?: string;
  readonly userId?: string;
  readonly page?: number;
  readonly pageSize?: number;
}

export interface AdminInvoiceManagementView {
  readonly summary: AdminInvoiceSummary;
  readonly statusFilter: AdminInvoiceStatusFilter;
  readonly invoiceType: AdminInvoiceTypeFilter;
  readonly datePreset: AdminInvoiceDatePreset;
  readonly createdFrom: Date | null;
  readonly createdTo: Date | null;
  readonly invoiceQuery: string | null;
  readonly telegramUserId: string | null;
  readonly userId: string | null;
  readonly items: readonly AdminInvoiceListItem[];
  readonly page: number;
  readonly pageSize: number;
  readonly totalItems: number;
  readonly totalPages: number;
  readonly hasPreviousPage: boolean;
  readonly hasNextPage: boolean;
}

export interface AdminInvoiceDetails {
  readonly order: PaymentOrder;
  readonly invoiceId: string;
  readonly orderNumber: string;
  readonly user: {
    readonly userId: string;
    readonly telegramUserId: string;
    readonly username: string | null;
    readonly firstName: string | null;
  };
  readonly invoiceType: InvoiceType;
  readonly kind: PaymentOrderKind;
  readonly purchaseMode: 'lifetime' | 'preset_package' | 'custom_amount';
  readonly packageCode: string | null;
  readonly packageName: string | null;
  readonly expectedAmountCents: number;
  readonly currency: string;
  readonly expectedCredits: number;
  readonly actualVerifiedPayment: {
    readonly verified: boolean;
    readonly verifiedAt: Date | null;
    readonly paidAt: Date | null;
    readonly settledAt: Date | null;
    readonly providerStatus: string | null;
    readonly paidAmount: string | null;
    readonly paidCurrency: string | null;
    readonly paidAmountUsd: string | null;
    readonly network: string | null;
    readonly txHash: string | null;
    readonly payerAddress: string | null;
  };
  readonly provider: PaymentProvider;
  readonly heleketReference: {
    readonly providerInvoiceId: string | null;
    readonly paymentUrl: string | null;
    readonly lastWebhookEventRef: string | null;
    readonly lastReconciledAt: Date | null;
  };
  readonly status: PaymentOrderStatus;
  readonly requiresReview: boolean;
  readonly reviewNote: string | null;
  readonly failureReason: string | null;
  readonly createdAt: Date;
  readonly expiresAt: Date | null;
  readonly expiredAt: Date | null;
  readonly failedAt: Date | null;
  readonly cancelledAt: Date | null;
  readonly disputedAt: Date | null;
  readonly walletTransactions: readonly CreditTransaction[];
  readonly lifetimeAccessTransaction: {
    readonly applicable: boolean;
    readonly activatedByThisInvoice: boolean;
    readonly lifetimeActive: boolean;
    readonly lifetimePurchasedAt: Date | null;
    readonly lifetimePaymentOrderId: string | null;
    readonly lifetimePaymentAmountCents: number | null;
    readonly lifetimePaymentCurrency: string | null;
    readonly lifetimeBonusCreditsGranted: number;
    readonly bonusCreditTransaction: CreditTransaction | null;
  };
  readonly webhookEvents: readonly PaymentWebhookEvent[];
  readonly auditLogs: readonly AdminAuditLog[];
  readonly reconciliationEligibility: {
    readonly canReverifyWithHeleket: boolean;
    readonly canRunExceptionalManualReconciliation: boolean;
    readonly blockReason: string | null;
  };
}

export interface AdminInvoiceReconciliationResult {
  readonly before: AdminInvoiceDetails;
  readonly after: AdminInvoiceDetails;
  readonly settlement: PaymentSettlementResult;
}

export type ParsedAdminDateRangeResult =
  | {
      readonly ok: true;
      readonly createdFrom: Date;
      readonly createdTo: Date;
      readonly label: string;
      readonly compactRange: string;
    }
  | {
      readonly ok: false;
      readonly userMessage: string;
    };

function buildUtcCalendarDate(
  year: number,
  month: number,
  day: number,
  endOfDay: boolean,
): Date | null {
  if (year < 2020 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const date = endOfDay
    ? new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999))
    : new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

function formatCompactUtcDate(date: Date): string {
  const y = String(date.getUTCFullYear());
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

export function parseAdminInvoiceDateRange(raw: string): ParsedAdminDateRangeResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      userMessage:
        'Enter a UTC date (YYYY-MM-DD) or date range (YYYY-MM-DD..YYYY-MM-DD, e.g. 2026-11-01..2026-11-27).',
    };
  }

  const compactMatch = COMPACT_DATE_RANGE_PATTERN.exec(trimmed);
  if (compactMatch) {
    const from = buildUtcCalendarDate(
      Number.parseInt(compactMatch[1] ?? '0', 10),
      Number.parseInt(compactMatch[2] ?? '0', 10),
      Number.parseInt(compactMatch[3] ?? '0', 10),
      false,
    );
    const to = buildUtcCalendarDate(
      Number.parseInt(compactMatch[4] ?? '0', 10),
      Number.parseInt(compactMatch[5] ?? '0', 10),
      Number.parseInt(compactMatch[6] ?? '0', 10),
      true,
    );
    if (!from || !to || from.getTime() > to.getTime()) {
      return {
        ok: false,
        userMessage:
          'Invalid date range. Ensure dates exist and the start date is not after the end date.',
      };
    }
    const fromIso = from.toISOString().slice(0, 10);
    const toIso = to.toISOString().slice(0, 10);
    return {
      ok: true,
      createdFrom: from,
      createdTo: to,
      label: fromIso === toIso ? `${fromIso} UTC` : `${fromIso} to ${toIso} UTC`,
      compactRange: `${formatCompactUtcDate(from)}-${formatCompactUtcDate(to)}`,
    };
  }

  const singleMatch = ISO_DATE_ONLY_PATTERN.exec(trimmed);
  if (singleMatch) {
    const year = Number.parseInt(singleMatch[1] ?? '0', 10);
    const month = Number.parseInt(singleMatch[2] ?? '0', 10);
    const day = Number.parseInt(singleMatch[3] ?? '0', 10);
    const from = buildUtcCalendarDate(year, month, day, false);
    const to = buildUtcCalendarDate(year, month, day, true);
    if (!from || !to) {
      return {
        ok: false,
        userMessage: `Invalid calendar date "${trimmed}". Use YYYY-MM-DD format (for example: 2026-11-27).`,
      };
    }
    const iso = from.toISOString().slice(0, 10);
    return {
      ok: true,
      createdFrom: from,
      createdTo: to,
      label: `${iso} UTC`,
      compactRange: `${formatCompactUtcDate(from)}-${formatCompactUtcDate(to)}`,
    };
  }

  const rangeParts = trimmed
    .split(/\s*(?:\.\.|\bto\b)\s*/i)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (rangeParts.length === 2 && rangeParts[0] && rangeParts[1]) {
    const startMatch = ISO_DATE_ONLY_PATTERN.exec(rangeParts[0]);
    const endMatch = ISO_DATE_ONLY_PATTERN.exec(rangeParts[1]);
    if (startMatch && endMatch) {
      const from = buildUtcCalendarDate(
        Number.parseInt(startMatch[1] ?? '0', 10),
        Number.parseInt(startMatch[2] ?? '0', 10),
        Number.parseInt(startMatch[3] ?? '0', 10),
        false,
      );
      const to = buildUtcCalendarDate(
        Number.parseInt(endMatch[1] ?? '0', 10),
        Number.parseInt(endMatch[2] ?? '0', 10),
        Number.parseInt(endMatch[3] ?? '0', 10),
        true,
      );
      if (!from || !to) {
        return {
          ok: false,
          userMessage:
            'One or both dates are not valid calendar dates. Use YYYY-MM-DD..YYYY-MM-DD (for example: 2026-11-01..2026-11-27).',
        };
      }
      if (from.getTime() > to.getTime()) {
        return {
          ok: false,
          userMessage: 'Start date cannot be later than end date. Use YYYY-MM-DD..YYYY-MM-DD.',
        };
      }
      const fromIso = from.toISOString().slice(0, 10);
      const toIso = to.toISOString().slice(0, 10);
      return {
        ok: true,
        createdFrom: from,
        createdTo: to,
        label: fromIso === toIso ? `${fromIso} UTC` : `${fromIso} to ${toIso} UTC`,
        compactRange: `${formatCompactUtcDate(from)}-${formatCompactUtcDate(to)}`,
      };
    }
  }

  return {
    ok: false,
    userMessage:
      'Unrecognized date format. Enter a single UTC date (YYYY-MM-DD) or range (YYYY-MM-DD..YYYY-MM-DD, e.g. 2026-11-01..2026-11-27).',
  };
}

export interface AdminService {
  resolveTargetUser(
    actor: AdminActorInput,
    rawIdentifier: string,
  ): Promise<ResolveTargetUserResult>;
  searchUsers(
    actor: AdminActorInput,
    query?: string,
    limit?: number,
  ): Promise<readonly AdminUserSummary[]>;
  getUserFullDetails(actor: AdminActorInput, targetUserId: string): Promise<AdminUserFullDetails>;
  listExemptUsers(actor: AdminActorInput, limit?: number): Promise<readonly AdminUserSummary[]>;
  addExemption(
    actor: AdminActorInput,
    input: { readonly targetUserId: string; readonly reason: string },
  ): Promise<AdminEntitlementMutationResult>;
  removeExemption(
    actor: AdminActorInput,
    input: { readonly targetUserId: string; readonly reason: string },
  ): Promise<AdminEntitlementMutationResult>;
  grantCredits(
    actor: AdminActorInput,
    input: {
      readonly targetUserId: string;
      readonly credits: number;
      readonly reason: string;
      readonly expiresAt?: Date | null;
      readonly idempotencyKey?: string;
    },
  ): Promise<GrantAdminCreditsResult & { readonly before: AccountEntitlementSnapshot }>;
  revokeCredits(
    actor: AdminActorInput,
    input: {
      readonly targetUserId: string;
      readonly credits: number;
      readonly reason: string;
      readonly grantId?: string;
      readonly idempotencyKey?: string;
    },
  ): Promise<RevokeAdminCreditsResult & { readonly before: AccountEntitlementSnapshot }>;
  recordCreditCorrection(
    actor: AdminActorInput,
    input: {
      readonly targetUserId: string;
      readonly amount: number;
      readonly category: 'LIFETIME_COMPLIMENTARY' | 'ADMIN_COMPLIMENTARY' | 'PURCHASED';
      readonly reason: string;
      readonly paymentOrderId?: string | null;
      readonly idempotencyKey: string;
    },
  ): Promise<RecordCreditCorrectionResult & { readonly before: AccountEntitlementSnapshot }>;
  inspectUserWallet(
    actor: AdminActorInput,
    targetUserId: string,
    page?: number,
    pageSize?: number,
  ): Promise<AdminPaginatedWalletInspection>;
  listSuspendedUsers(actor: AdminActorInput, limit?: number): Promise<readonly AdminUserSummary[]>;
  suspendUser(
    actor: AdminActorInput,
    input: { readonly targetUserId: string; readonly reason: string },
  ): Promise<AdminEntitlementMutationResult>;
  restoreUser(
    actor: AdminActorInput,
    input: { readonly targetUserId: string; readonly reason: string },
  ): Promise<AdminEntitlementMutationResult>;
  getPricingAndPackages(actor: AdminActorInput): Promise<{
    readonly billingConfig: ResolvedBillingConfig;
    readonly packages: readonly CreditPackDefinition[];
  }>;
  updateLifetimePrice(
    actor: AdminActorInput,
    input: {
      readonly lifetimePriceCents: number;
      readonly reason: string;
      readonly ownerConfirmed: boolean;
    },
  ): Promise<{
    readonly before: ResolvedBillingConfig;
    readonly after: ResolvedBillingConfig;
  }>;
  updateMaxCreditPurchaseAmount(
    actor: AdminActorInput,
    input: {
      readonly maxCreditPurchaseCents: number | null;
      readonly reason: string;
    },
  ): Promise<{
    readonly before: ResolvedBillingConfig;
    readonly after: ResolvedBillingConfig;
  }>;
  setCreditPackageActive(
    actor: AdminActorInput,
    input: {
      readonly code: string;
      readonly isActive: boolean;
      readonly reason?: string;
    },
  ): Promise<{
    readonly before: CreditPackDefinition;
    readonly after: CreditPackDefinition;
  }>;
  setCreditPackageDisplayOrder(
    actor: AdminActorInput,
    input: {
      readonly code: string;
      readonly displayOrder: number;
      readonly reason?: string;
    },
  ): Promise<{
    readonly before: CreditPackDefinition;
    readonly after: CreditPackDefinition;
  }>;
  listPaymentsOverview(
    actor: AdminActorInput,
    options?: {
      readonly filter?: AdminPaymentFilter;
      readonly targetUserId?: string;
      readonly page?: number;
      readonly pageSize?: number;
      readonly limit?: number;
    },
  ): Promise<AdminPaymentsOverview>;
  getInvoiceManagementOverview(
    actor: AdminActorInput,
    options?: AdminInvoiceManagementOptions,
  ): Promise<AdminInvoiceManagementView>;
  searchInvoicesById(
    actor: AdminActorInput,
    rawQuery: string,
    options?: { readonly page?: number; readonly pageSize?: number },
  ): Promise<AdminInvoiceManagementView>;
  getInvoiceDetails(
    actor: AdminActorInput,
    invoiceIdOrOrderNumber: string,
  ): Promise<AdminInvoiceDetails>;
  reverifyInvoiceWithHeleket(
    actor: AdminActorInput,
    invoiceIdOrOrderNumber: string,
  ): Promise<AdminInvoiceReconciliationResult>;
  reconcileInvoiceExceptionally(
    actor: AdminActorInput,
    input: {
      readonly invoiceId: string;
      readonly reason: string;
      readonly expectedProviderInvoiceId?: string;
      readonly confirmed: boolean;
    },
  ): Promise<AdminInvoiceReconciliationResult>;
  clearPaymentReviewFlag(
    actor: AdminActorInput,
    input: {
      readonly targetUserId: string;
      readonly resolutionNote: string;
      readonly paymentOrderId?: string | null;
    },
  ): Promise<AdminEntitlementMutationResult>;
  getPlatformStatistics(actor: AdminActorInput): Promise<AdminPlatformStatistics>;
  listAuditLogs(
    actor: AdminActorInput,
    options?: {
      readonly page?: number;
      readonly pageSize?: number;
      readonly action?: AdminAuditAction;
      readonly targetUserId?: string;
    },
  ): Promise<AdminPaginatedAuditLogs>;
}

export interface CreateAdminServiceDeps {
  readonly prisma: PrismaClient;
  readonly entitlementService: EntitlementService;
  readonly adminAuthService: AdminAuthService;
  readonly billingService?: BillingService;
  readonly logger: Logger;
  readonly now?: () => Date;
}

function summarizeEntitlementForAudit(
  snapshot: AccountEntitlementSnapshot,
): Record<string, unknown> {
  return {
    accessState: snapshot.accessState,
    lifetimeActive: snapshot.lifetimeActive,
    isExempt: snapshot.isExempt,
    exemptReason: snapshot.exemptReason,
    isSuspended: snapshot.isSuspended,
    suspensionReason: snapshot.suspensionReason,
    flaggedForReview: snapshot.flaggedForReview,
    reviewReason: snapshot.reviewReason,
    creditBalance: snapshot.creditBalance,
    availableCreditBalance: snapshot.availableCreditBalance,
    complimentaryCreditBalance: snapshot.complimentaryCreditBalance,
    adminComplimentaryCreditBalance: snapshot.adminComplimentaryCreditBalance,
    purchasedCreditBalance: snapshot.purchasedCreditBalance,
    reservedCreditBalance: snapshot.reservedCreditBalance,
  };
}

function toUserSummary(
  user: User & {
    readonly entitlement?: {
      readonly accessState: AccountAccessState;
      readonly lifetimeActive: boolean;
      readonly isExempt: boolean;
      readonly isSuspended: boolean;
      readonly flaggedForReview: boolean;
      readonly creditBalance: number;
      readonly reservedCreditBalance: number;
      readonly exemptReason: string | null;
      readonly exemptGrantedAt: Date | null;
      readonly suspensionReason: string | null;
      readonly suspendedAt: Date | null;
    } | null;
  },
): AdminUserSummary {
  const ent = user.entitlement;
  const isSuspended =
    user.status === UserStatus.SUSPENDED ||
    user.status === UserStatus.DEACTIVATED ||
    Boolean(ent?.isSuspended);
  const accessState = isSuspended
    ? AccountAccessState.SUSPENDED
    : (ent?.accessState ?? AccountAccessState.PAYMENT_REQUIRED);
  const creditBalance = ent?.creditBalance ?? 0;
  const reserved = ent?.reservedCreditBalance ?? 0;

  return {
    userId: user.id,
    telegramUserId: user.telegramUserId,
    username: user.username,
    firstName: user.firstName,
    status: user.status,
    accessState,
    lifetimeActive: Boolean(ent?.lifetimeActive),
    isExempt: Boolean(ent?.isExempt),
    isSuspended,
    flaggedForReview: Boolean(ent?.flaggedForReview),
    creditBalance,
    availableCreditBalance: Math.max(0, creditBalance - reserved),
    exemptReason: ent?.exemptReason ?? null,
    exemptGrantedAt: ent?.exemptGrantedAt ?? null,
    suspensionReason: ent?.suspensionReason ?? null,
    suspendedAt: ent?.suspendedAt ?? null,
    createdAt: user.createdAt,
  };
}

function extractPaidAmountUsd(record: AdminInvoiceDetailRecord): string | null {
  for (let i = record.webhookEvents.length - 1; i >= 0; i -= 1) {
    const evt = record.webhookEvents[i];
    if (evt?.paymentAmountUsd && evt.paymentAmountUsd.trim().length > 0) {
      return evt.paymentAmountUsd.trim();
    }
  }
  if (
    record.metadataJson &&
    typeof record.metadataJson === 'object' &&
    !Array.isArray(record.metadataJson)
  ) {
    const meta = record.metadataJson as Record<string, unknown>;
    if (
      typeof meta['paymentAmountUsd'] === 'string' &&
      meta['paymentAmountUsd'].trim().length > 0
    ) {
      return meta['paymentAmountUsd'].trim();
    }
    if (
      typeof meta['latePaymentAmountUsd'] === 'string' &&
      meta['latePaymentAmountUsd'].trim().length > 0
    ) {
      return meta['latePaymentAmountUsd'].trim();
    }
  }
  return null;
}

function isInvoiceAlreadySettledRecord(record: AdminInvoiceDetailRecord): boolean {
  if (
    record.status === PaymentOrderStatus.PAID ||
    record.status === PaymentOrderStatus.OVERPAID ||
    record.settledAt !== null
  ) {
    return true;
  }
  return record.creditTransactions.some(
    (tx) =>
      tx.type === CreditTransactionType.PURCHASED_CREDITS ||
      tx.type === CreditTransactionType.LIFETIME_BONUS,
  );
}

function toAdminInvoiceDetails(
  record: AdminInvoiceDetailRecord,
  hasBillingService: boolean,
): AdminInvoiceDetails {
  const isSettled = isInvoiceAlreadySettledRecord(record);
  const isDisputedOrReversed =
    record.status === PaymentOrderStatus.DISPUTED || record.status === PaymentOrderStatus.REVERSED;
  const hasProviderRef = Boolean(
    record.providerInvoiceId && record.providerInvoiceId.trim().length > 0,
  );

  let blockReason: string | null = null;
  if (isSettled) {
    blockReason = 'Invoice is already settled and financially immutable.';
  } else if (isDisputedOrReversed) {
    blockReason = 'Disputed or reversed invoices cannot be reconciled to paid.';
  } else if (!hasProviderRef) {
    blockReason = 'No traceable Heleket payment reference exists on this invoice.';
  } else if (!hasBillingService) {
    blockReason = 'Heleket verification service is unavailable in this process.';
  }

  const canReverifyWithHeleket =
    !isSettled &&
    !isDisputedOrReversed &&
    hasProviderRef &&
    hasBillingService &&
    (record.status === PaymentOrderStatus.PENDING ||
      record.status === PaymentOrderStatus.AWAITING_PAYMENT ||
      record.status === PaymentOrderStatus.VERIFYING ||
      record.status === PaymentOrderStatus.UNDERPAID);
  const canRunExceptionalManualReconciliation =
    !isSettled && !isDisputedOrReversed && hasProviderRef && hasBillingService;

  const lifetimeEnt = record.lifetimeEntitlement ?? record.user.entitlement;
  const lifetimeBonusTx =
    record.creditTransactions.find((tx) => tx.type === CreditTransactionType.LIFETIME_BONUS) ??
    (lifetimeEnt?.lifetimePaymentOrderId === record.id
      ? (lifetimeEnt.lifetimeBonusGrantTx ?? null)
      : null);

  const purchaseMode: AdminInvoiceDetails['purchaseMode'] =
    record.invoiceType === InvoiceType.LIFETIME_PURCHASE
      ? 'lifetime'
      : record.creditPackageId || record.packageCodeSnapshot
        ? 'preset_package'
        : 'custom_amount';

  const verified = Boolean(
    record.verifiedAt ||
    record.paidAt ||
    record.status === PaymentOrderStatus.PAID ||
    record.status === PaymentOrderStatus.OVERPAID,
  );

  return {
    order: record,
    invoiceId: record.id,
    orderNumber: record.orderNumber,
    user: {
      userId: record.user.id,
      telegramUserId: record.telegramUserId ?? record.user.telegramUserId,
      username: record.user.username,
      firstName: record.user.firstName,
    },
    invoiceType: record.invoiceType,
    kind: record.kind,
    purchaseMode,
    packageCode: record.creditPackage?.code ?? record.packageCodeSnapshot,
    packageName: record.creditPackage?.name ?? record.packageNameSnapshot,
    expectedAmountCents: record.amountCents,
    currency: record.currency,
    expectedCredits: record.creditsToGrant,
    actualVerifiedPayment: {
      verified,
      verifiedAt: record.verifiedAt,
      paidAt: record.paidAt,
      settledAt: record.settledAt,
      providerStatus: record.providerStatus,
      paidAmount: record.providerPaidAmount,
      paidCurrency: record.providerPaidCurrency,
      paidAmountUsd: extractPaidAmountUsd(record),
      network: record.providerNetwork,
      txHash: record.providerTxHash,
      payerAddress: record.providerPayerAddress,
    },
    provider: record.provider,
    heleketReference: {
      providerInvoiceId: record.providerInvoiceId,
      paymentUrl: record.paymentUrl,
      lastWebhookEventRef: record.lastWebhookEventRef,
      lastReconciledAt: record.lastReconciledAt,
    },
    status: record.status,
    requiresReview: record.requiresReview,
    reviewNote: record.reviewNote,
    failureReason: record.failureReason,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    expiredAt: record.expiredAt,
    failedAt: record.failedAt,
    cancelledAt: record.cancelledAt,
    disputedAt: record.disputedAt,
    walletTransactions: record.creditTransactions,
    lifetimeAccessTransaction: {
      applicable: record.invoiceType === InvoiceType.LIFETIME_PURCHASE,
      activatedByThisInvoice: Boolean(
        lifetimeEnt?.lifetimeActive && lifetimeEnt.lifetimePaymentOrderId === record.id,
      ),
      lifetimeActive: Boolean(lifetimeEnt?.lifetimeActive),
      lifetimePurchasedAt: lifetimeEnt?.lifetimePurchasedAt ?? null,
      lifetimePaymentOrderId: lifetimeEnt?.lifetimePaymentOrderId ?? null,
      lifetimePaymentAmountCents: lifetimeEnt?.lifetimePaymentAmountCents ?? null,
      lifetimePaymentCurrency: lifetimeEnt?.lifetimePaymentCurrency ?? null,
      lifetimeBonusCreditsGranted: lifetimeEnt?.lifetimeBonusCreditsGranted ?? 0,
      bonusCreditTransaction: lifetimeBonusTx,
    },
    webhookEvents: record.webhookEvents,
    auditLogs: record.adminAuditLogs,
    reconciliationEligibility: {
      canReverifyWithHeleket,
      canRunExceptionalManualReconciliation,
      blockReason,
    },
  };
}

function summarizeInvoiceForAudit(detail: AdminInvoiceDetails): Record<string, unknown> {
  return {
    invoiceId: detail.invoiceId,
    orderNumber: detail.orderNumber,
    invoiceType: detail.invoiceType,
    status: detail.status,
    expectedAmountCents: detail.expectedAmountCents,
    currency: detail.currency,
    expectedCredits: detail.expectedCredits,
    provider: detail.provider,
    providerInvoiceId: detail.heleketReference.providerInvoiceId,
    providerStatus: detail.actualVerifiedPayment.providerStatus,
    providerTxHash: detail.actualVerifiedPayment.txHash,
    paidAmount: detail.actualVerifiedPayment.paidAmount,
    paidAmountUsd: detail.actualVerifiedPayment.paidAmountUsd,
    requiresReview: detail.requiresReview,
    paidAt: detail.actualVerifiedPayment.paidAt?.toISOString() ?? null,
    settledAt: detail.actualVerifiedPayment.settledAt?.toISOString() ?? null,
    walletTransactionIds: detail.walletTransactions.map((tx) => tx.id),
    lifetimeActivatedByInvoice: detail.lifetimeAccessTransaction.activatedByThisInvoice,
  };
}

function resolveDatePresetBounds(
  preset: AdminInvoiceDatePreset,
  now: Date,
  explicitFrom?: Date | null,
  explicitTo?: Date | null,
): {
  readonly createdFrom: Date | null;
  readonly createdTo: Date | null;
  readonly preset: AdminInvoiceDatePreset;
} {
  if (explicitFrom || explicitTo) {
    return {
      createdFrom: explicitFrom ?? null,
      createdTo: explicitTo ?? null,
      preset: preset === 'all' ? 'custom' : preset,
    };
  }

  if (preset === 'today') {
    const from = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0),
    );
    const to = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 23, 59, 59, 999),
    );
    return { createdFrom: from, createdTo: to, preset: 'today' };
  }

  if (preset === '7d') {
    return {
      createdFrom: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1_000),
      createdTo: now,
      preset: '7d',
    };
  }

  if (preset === '30d') {
    return {
      createdFrom: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1_000),
      createdTo: now,
      preset: '30d',
    };
  }

  return { createdFrom: null, createdTo: null, preset: 'all' };
}

/**
 * Administrative domain service.
 *
 * CRITICAL INVARIANT:
 * Every single method on this service verifies an active password-authenticated
 * admin session via `adminAuthService.assertAuthorized(actor)` BEFORE executing
 * any query or mutation. Direct handler or service calls without authentication
 * are always rejected.
 */
export function createAdminService(deps: CreateAdminServiceDeps): AdminService {
  const { prisma, entitlementService, adminAuthService, billingService, logger } = deps;
  const nowFn = deps.now ?? (() => new Date());
  const invoiceRepository = createInvoiceRepository(prisma);

  return {
    async resolveTargetUser(
      actor: AdminActorInput,
      rawIdentifier: string,
    ): Promise<ResolveTargetUserResult> {
      await adminAuthService.assertAuthorized(actor);

      const trimmed = rawIdentifier.trim();
      if (!trimmed) {
        return {
          ok: false,
          reason: 'INVALID_IDENTIFIER',
          userMessage:
            'Provide a Telegram @username or numeric Telegram user ID (for example: @alice or 123456789).',
        };
      }

      if (NUMERIC_TELEGRAM_USER_ID_PATTERN.test(trimmed)) {
        const user = await prisma.user.findUnique({ where: { telegramUserId: trimmed } });
        if (!user) {
          return {
            ok: false,
            reason: 'USER_NOT_FOUND',
            userMessage: `No registered user found with numeric Telegram user ID ${trimmed}. Ask the user to send /start to the bot first.`,
          };
        }
        const entitlement = await entitlementService.getAccountEntitlement(user.id);
        return {
          ok: true,
          target: { user, entitlement, resolvedBy: 'telegram_user_id' },
        };
      }

      const usernameMatch = TELEGRAM_USERNAME_PATTERN.exec(trimmed);
      if (usernameMatch?.[1]) {
        const normalizedUsername = usernameMatch[1];
        const matches = await prisma.user.findMany({
          where: {
            username: {
              equals: normalizedUsername,
              mode: 'insensitive',
            },
          },
          take: 5,
        });

        if (matches.length === 0) {
          return {
            ok: false,
            reason: 'USERNAME_NOT_FOUND',
            userMessage: `Could not reliably resolve @${normalizedUsername} to a registered user. Ask the user to send /start to the bot first, or enter their numeric Telegram user ID instead.`,
          };
        }

        if (matches.length > 1) {
          return {
            ok: false,
            reason: 'AMBIGUOUS_USERNAME',
            userMessage: `Multiple user records matched @${normalizedUsername}. To avoid modifying the wrong account, please enter the user's numeric Telegram user ID instead.`,
          };
        }

        const matchedUser = matches[0];
        if (!matchedUser) {
          return {
            ok: false,
            reason: 'USERNAME_NOT_FOUND',
            userMessage: `Could not reliably resolve @${normalizedUsername}. Please enter the user's numeric Telegram user ID instead.`,
          };
        }

        const entitlement = await entitlementService.getAccountEntitlement(matchedUser.id);
        return {
          ok: true,
          target: { user: matchedUser, entitlement, resolvedBy: 'username' },
        };
      }

      return {
        ok: false,
        reason: 'INVALID_IDENTIFIER',
        userMessage:
          'Unrecognized user identifier. Enter a numeric Telegram user ID (e.g. 123456789) or a valid @username (e.g. @username).',
      };
    },

    async searchUsers(
      actor: AdminActorInput,
      query?: string,
      limit = 15,
    ): Promise<readonly AdminUserSummary[]> {
      await adminAuthService.assertAuthorized(actor);
      const safeLimit = Math.min(50, Math.max(1, Math.floor(limit)));
      const trimmed = query?.trim() ?? '';

      if (!trimmed) {
        const users = await prisma.user.findMany({
          include: { entitlement: true },
          orderBy: { updatedAt: 'desc' },
          take: safeLimit,
        });
        return users.map(toUserSummary);
      }

      const strippedAt = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;
      const users = await prisma.user.findMany({
        where: {
          OR: [
            { telegramUserId: trimmed },
            { id: trimmed },
            { username: { contains: strippedAt, mode: 'insensitive' } },
            { firstName: { contains: trimmed, mode: 'insensitive' } },
          ],
        },
        include: { entitlement: true },
        orderBy: { updatedAt: 'desc' },
        take: safeLimit,
      });
      return users.map(toUserSummary);
    },

    async getUserFullDetails(
      actor: AdminActorInput,
      targetUserId: string,
    ): Promise<AdminUserFullDetails> {
      await adminAuthService.assertAuthorized(actor);

      const user = await prisma.user.findUnique({ where: { id: targetUserId } });
      if (!user) {
        throw new NotFoundError('Target user not found', 'USER_NOT_FOUND');
      }

      const [
        entitlement,
        sources,
        destinations,
        recentPayments,
        recentCreditTransactions,
        totalDeliveries,
        deliveredCount,
        failedCount,
        pendingCount,
        recentDeliveriesRaw,
      ] = await Promise.all([
        entitlementService.getAccountEntitlement(targetUserId),
        prisma.source.findMany({
          where: { userId: targetUserId },
          orderBy: [{ status: 'asc' }, { updatedAt: 'desc' }],
          take: 10,
        }),
        prisma.destination.findMany({
          where: { userId: targetUserId },
          orderBy: [{ status: 'asc' }, { createdAt: 'asc' }],
          take: 25,
        }),
        prisma.paymentOrder.findMany({
          where: { userId: targetUserId },
          orderBy: { createdAt: 'desc' },
          take: 10,
        }),
        prisma.creditTransaction.findMany({
          where: { userId: targetUserId },
          orderBy: { createdAt: 'desc' },
          take: 10,
        }),
        prisma.delivery.count({ where: { userId: targetUserId } }),
        prisma.delivery.count({
          where: { userId: targetUserId, status: DeliveryStatus.DELIVERED },
        }),
        prisma.delivery.count({
          where: {
            userId: targetUserId,
            status: DeliveryStatus.FAILED,
          },
        }),
        prisma.delivery.count({
          where: {
            userId: targetUserId,
            status: {
              in: [
                DeliveryStatus.PENDING,
                DeliveryStatus.QUEUED,
                DeliveryStatus.DELIVERING,
                DeliveryStatus.RETRYING,
              ],
            },
          },
        }),
        prisma.delivery.findMany({
          where: { userId: targetUserId },
          include: {
            destination: {
              select: {
                title: true,
                targetLanguage: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
          take: 10,
        }),
      ]);

      const recentDeliveries: AdminUserDeliveryItem[] = recentDeliveriesRaw.map(
        (
          row: Delivery & {
            readonly destination: { readonly title: string; readonly targetLanguage: string };
          },
        ) => ({
          id: row.id,
          status: row.status,
          destinationTitle: row.destination.title,
          targetLanguage: row.destination.targetLanguage,
          deliveredAt: row.deliveredAt,
          createdAt: row.createdAt,
          lastError: row.lastError,
        }),
      );

      return {
        user,
        entitlement,
        sources,
        destinations,
        recentPayments,
        recentCreditTransactions,
        deliveryStats: {
          total: totalDeliveries,
          delivered: deliveredCount,
          failed: failedCount,
          pending: pendingCount,
        },
        recentDeliveries,
      };
    },

    async listExemptUsers(
      actor: AdminActorInput,
      limit = 25,
    ): Promise<readonly AdminUserSummary[]> {
      await adminAuthService.assertAuthorized(actor);
      const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));
      const rows = await prisma.user.findMany({
        where: {
          entitlement: {
            is: {
              isExempt: true,
            },
          },
        },
        include: { entitlement: true },
        orderBy: { updatedAt: 'desc' },
        take: safeLimit,
      });
      return rows.map(toUserSummary);
    },

    async addExemption(
      actor: AdminActorInput,
      input: { readonly targetUserId: string; readonly reason: string },
    ): Promise<AdminEntitlementMutationResult> {
      const session = await adminAuthService.assertAuthorized(actor);
      const trimmedReason = input.reason.trim();
      if (!trimmedReason) {
        throw new AppError('Exemption reason is required.', 'INVALID_REASON');
      }

      const user = await prisma.user.findUnique({ where: { id: input.targetUserId } });
      if (!user) {
        throw new NotFoundError('Target user not found', 'USER_NOT_FOUND');
      }

      const before = await entitlementService.getAccountEntitlement(user.id);
      const after = await entitlementService.grantExemption({
        targetUserId: user.id,
        adminActorId: session.telegramUserId,
        reason: trimmedReason,
      });

      await adminAuthService.recordAuditLog({
        adminTelegramUserId: session.telegramUserId,
        action: AdminAuditAction.EXEMPTION_ADDED,
        targetUserId: user.id,
        targetTelegramUserId: user.telegramUserId,
        previousValue: summarizeEntitlementForAudit(before),
        newValue: summarizeEntitlementForAudit(after),
        reason: trimmedReason,
      });

      logger.info(
        {
          component: 'admin-service',
          adminTelegramUserId: session.telegramUserId,
          targetUserId: user.id,
          targetTelegramUserId: user.telegramUserId,
        },
        'Administrator granted full account exemption',
      );

      return { user, before, after };
    },

    async removeExemption(
      actor: AdminActorInput,
      input: { readonly targetUserId: string; readonly reason: string },
    ): Promise<AdminEntitlementMutationResult> {
      const session = await adminAuthService.assertAuthorized(actor);
      const trimmedReason = input.reason.trim();
      if (!trimmedReason) {
        throw new AppError('Reason for removing exemption is required.', 'INVALID_REASON');
      }

      const user = await prisma.user.findUnique({ where: { id: input.targetUserId } });
      if (!user) {
        throw new NotFoundError('Target user not found', 'USER_NOT_FOUND');
      }

      const before = await entitlementService.getAccountEntitlement(user.id);
      const after = await entitlementService.revokeExemption({
        targetUserId: user.id,
        adminActorId: session.telegramUserId,
      });

      await adminAuthService.recordAuditLog({
        adminTelegramUserId: session.telegramUserId,
        action: AdminAuditAction.EXEMPTION_REMOVED,
        targetUserId: user.id,
        targetTelegramUserId: user.telegramUserId,
        previousValue: summarizeEntitlementForAudit(before),
        newValue: summarizeEntitlementForAudit(after),
        reason: trimmedReason,
      });

      logger.info(
        {
          component: 'admin-service',
          adminTelegramUserId: session.telegramUserId,
          targetUserId: user.id,
          targetTelegramUserId: user.telegramUserId,
          resultingState: after.accessState,
        },
        'Administrator removed account exemption while preserving history and balances',
      );

      return { user, before, after };
    },

    async grantCredits(
      actor: AdminActorInput,
      input: {
        readonly targetUserId: string;
        readonly credits: number;
        readonly reason: string;
        readonly expiresAt?: Date | null;
        readonly idempotencyKey?: string;
      },
    ): Promise<GrantAdminCreditsResult & { readonly before: AccountEntitlementSnapshot }> {
      const session = await adminAuthService.assertAuthorized(actor);
      const trimmedReason = input.reason.trim();
      if (!trimmedReason) {
        throw new AppError('Credit grant reason is required.', 'INVALID_REASON');
      }

      const before = await entitlementService.getAccountEntitlement(input.targetUserId);
      const result = await entitlementService.grantAdminCredits({
        targetUserId: input.targetUserId,
        adminActorId: session.telegramUserId,
        credits: input.credits,
        reason: trimmedReason,
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
      });

      await adminAuthService.recordAuditLog({
        adminTelegramUserId: session.telegramUserId,
        action: AdminAuditAction.CREDITS_GRANTED,
        targetUserId: input.targetUserId,
        targetTelegramUserId: result.snapshot.telegramUserId,
        previousValue: summarizeEntitlementForAudit(before),
        newValue: summarizeEntitlementForAudit(result.snapshot),
        reason: trimmedReason,
        metadata: {
          credits: input.credits,
          grantId: result.grantId,
          transactionId: result.transaction.id,
          expiresAt: input.expiresAt?.toISOString() ?? null,
        },
      });

      return { ...result, before };
    },

    async revokeCredits(
      actor: AdminActorInput,
      input: {
        readonly targetUserId: string;
        readonly credits: number;
        readonly reason: string;
        readonly grantId?: string;
        readonly idempotencyKey?: string;
      },
    ): Promise<RevokeAdminCreditsResult & { readonly before: AccountEntitlementSnapshot }> {
      const session = await adminAuthService.assertAuthorized(actor);
      const trimmedReason = input.reason.trim();
      if (!trimmedReason) {
        throw new AppError('Credit revocation reason is required.', 'INVALID_REASON');
      }

      const before = await entitlementService.getAccountEntitlement(input.targetUserId);
      const result = await entitlementService.revokeAdminCredits({
        targetUserId: input.targetUserId,
        adminActorId: session.telegramUserId,
        credits: input.credits,
        reason: trimmedReason,
        ...(input.grantId !== undefined ? { grantId: input.grantId } : {}),
        ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
      });

      await adminAuthService.recordAuditLog({
        adminTelegramUserId: session.telegramUserId,
        action: AdminAuditAction.CREDITS_REVOKED,
        targetUserId: input.targetUserId,
        targetTelegramUserId: result.snapshot.telegramUserId,
        previousValue: summarizeEntitlementForAudit(before),
        newValue: summarizeEntitlementForAudit(result.snapshot),
        reason: trimmedReason,
        metadata: {
          requestedCredits: input.credits,
          revokedCredits: result.revokedCredits,
          transactionId: result.transaction.id,
          grantId: input.grantId ?? null,
        },
      });

      return { ...result, before };
    },

    async recordCreditCorrection(
      actor: AdminActorInput,
      input: {
        readonly targetUserId: string;
        readonly amount: number;
        readonly category: 'LIFETIME_COMPLIMENTARY' | 'ADMIN_COMPLIMENTARY' | 'PURCHASED';
        readonly reason: string;
        readonly paymentOrderId?: string | null;
        readonly idempotencyKey: string;
      },
    ): Promise<RecordCreditCorrectionResult & { readonly before: AccountEntitlementSnapshot }> {
      const session = await adminAuthService.assertAuthorized(actor);
      const trimmedReason = input.reason.trim();
      if (!trimmedReason) {
        throw new AppError('Credit correction reason is required.', 'INVALID_REASON');
      }

      const before = await entitlementService.getAccountEntitlement(input.targetUserId);
      const result = await entitlementService.recordCreditCorrection({
        targetUserId: input.targetUserId,
        adminActorId: session.telegramUserId,
        amount: input.amount,
        category: input.category,
        reason: trimmedReason,
        ...(input.paymentOrderId ? { paymentOrderId: input.paymentOrderId } : {}),
        idempotencyKey: input.idempotencyKey,
      });

      await adminAuthService.recordAuditLog({
        adminTelegramUserId: session.telegramUserId,
        action: AdminAuditAction.CREDIT_CORRECTION,
        targetUserId: input.targetUserId,
        targetTelegramUserId: result.snapshot.telegramUserId,
        paymentOrderId: input.paymentOrderId ?? null,
        previousValue: summarizeEntitlementForAudit(before),
        newValue: summarizeEntitlementForAudit(result.snapshot),
        reason: trimmedReason,
        metadata: {
          amount: input.amount,
          category: input.category,
          transactionId: result.transaction.id,
        },
      });

      return { ...result, before };
    },

    async inspectUserWallet(
      actor: AdminActorInput,
      targetUserId: string,
      page = 1,
      pageSize = 10,
    ): Promise<AdminPaginatedWalletInspection> {
      await adminAuthService.assertAuthorized(actor);
      const user = await prisma.user.findUnique({ where: { id: targetUserId } });
      if (!user) {
        throw new NotFoundError('Target user not found', 'USER_NOT_FOUND');
      }

      const safePage = Math.max(1, Math.floor(page));
      const safePageSize = Math.min(25, Math.max(1, Math.floor(pageSize)));
      const [entitlement, totalItems, transactions] = await Promise.all([
        entitlementService.getAccountEntitlement(targetUserId),
        prisma.creditTransaction.count({ where: { userId: targetUserId } }),
        prisma.creditTransaction.findMany({
          where: { userId: targetUserId },
          orderBy: { createdAt: 'desc' },
          skip: (safePage - 1) * safePageSize,
          take: safePageSize,
        }),
      ]);

      const totalPages = Math.max(1, Math.ceil(totalItems / safePageSize));
      const boundedPage = Math.min(safePage, totalPages);

      return {
        user,
        entitlement,
        page: boundedPage,
        pageSize: safePageSize,
        totalItems,
        totalPages,
        hasPreviousPage: boundedPage > 1,
        hasNextPage: boundedPage < totalPages,
        transactions,
      };
    },

    async listSuspendedUsers(
      actor: AdminActorInput,
      limit = 25,
    ): Promise<readonly AdminUserSummary[]> {
      await adminAuthService.assertAuthorized(actor);
      const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));
      const users = await prisma.user.findMany({
        where: {
          OR: [
            { status: UserStatus.SUSPENDED },
            { status: UserStatus.DEACTIVATED },
            { entitlement: { is: { isSuspended: true } } },
          ],
        },
        include: { entitlement: true },
        orderBy: { updatedAt: 'desc' },
        take: safeLimit,
      });
      return users.map(toUserSummary);
    },

    async suspendUser(
      actor: AdminActorInput,
      input: { readonly targetUserId: string; readonly reason: string },
    ): Promise<AdminEntitlementMutationResult> {
      const session = await adminAuthService.assertAuthorized(actor);
      const trimmedReason = input.reason.trim();
      if (!trimmedReason) {
        throw new AppError('Suspension reason is required.', 'INVALID_REASON');
      }

      const user = await prisma.user.findUnique({ where: { id: input.targetUserId } });
      if (!user) {
        throw new NotFoundError('Target user not found', 'USER_NOT_FOUND');
      }

      const before = await entitlementService.getAccountEntitlement(user.id);
      const after = await entitlementService.suspendAccount({
        targetUserId: user.id,
        adminActorId: session.telegramUserId,
        reason: trimmedReason,
      });

      await adminAuthService.recordAuditLog({
        adminTelegramUserId: session.telegramUserId,
        action: AdminAuditAction.USER_SUSPENDED,
        targetUserId: user.id,
        targetTelegramUserId: user.telegramUserId,
        previousValue: summarizeEntitlementForAudit(before),
        newValue: summarizeEntitlementForAudit(after),
        reason: trimmedReason,
      });

      return { user, before, after };
    },

    async restoreUser(
      actor: AdminActorInput,
      input: { readonly targetUserId: string; readonly reason: string },
    ): Promise<AdminEntitlementMutationResult> {
      const session = await adminAuthService.assertAuthorized(actor);
      const trimmedReason = input.reason.trim();
      if (!trimmedReason) {
        throw new AppError('Restoration reason is required.', 'INVALID_REASON');
      }

      const user = await prisma.user.findUnique({ where: { id: input.targetUserId } });
      if (!user) {
        throw new NotFoundError('Target user not found', 'USER_NOT_FOUND');
      }

      const before = await entitlementService.getAccountEntitlement(user.id);
      const after = await entitlementService.restoreSuspendedAccount({
        targetUserId: user.id,
        adminActorId: session.telegramUserId,
      });

      await adminAuthService.recordAuditLog({
        adminTelegramUserId: session.telegramUserId,
        action: AdminAuditAction.USER_RESTORED,
        targetUserId: user.id,
        targetTelegramUserId: user.telegramUserId,
        previousValue: summarizeEntitlementForAudit(before),
        newValue: summarizeEntitlementForAudit(after),
        reason: trimmedReason,
      });

      return { user, before, after };
    },

    async getPricingAndPackages(actor: AdminActorInput): Promise<{
      readonly billingConfig: ResolvedBillingConfig;
      readonly packages: readonly CreditPackDefinition[];
    }> {
      await adminAuthService.assertAuthorized(actor);
      const [billingConfig, packages] = await Promise.all([
        entitlementService.getBillingConfig(),
        entitlementService.listCreditPackages({ includeInactive: true }),
      ]);
      return { billingConfig, packages };
    },

    async updateLifetimePrice(
      actor: AdminActorInput,
      input: {
        readonly lifetimePriceCents: number;
        readonly reason: string;
        readonly ownerConfirmed: boolean;
      },
    ): Promise<{
      readonly before: ResolvedBillingConfig;
      readonly after: ResolvedBillingConfig;
    }> {
      const session = await adminAuthService.assertAuthorized(actor);
      if (!input.ownerConfirmed) {
        throw new AppError(
          'Explicit business-owner confirmation is required before changing the lifetime access price.',
          'OWNER_CONFIRMATION_REQUIRED',
        );
      }
      if (
        !Number.isInteger(input.lifetimePriceCents) ||
        input.lifetimePriceCents < 100 ||
        input.lifetimePriceCents > 100_000_000
      ) {
        throw new AppError(
          'Lifetime price must be a whole number of cents between $1.00 and $1,000,000.00.',
          'INVALID_PRICE',
        );
      }
      const trimmedReason = input.reason.trim();
      if (!trimmedReason) {
        throw new AppError('Reason for lifetime price update is required.', 'INVALID_REASON');
      }

      const before = await entitlementService.getBillingConfig();
      const after = await entitlementService.updateBillingConfig({
        adminActorId: session.telegramUserId,
        lifetimePriceCents: input.lifetimePriceCents,
      });

      await adminAuthService.recordAuditLog({
        adminTelegramUserId: session.telegramUserId,
        action: AdminAuditAction.LIFETIME_PRICE_CHANGED,
        previousValue: {
          lifetimePriceCents: before.lifetimePriceCents,
          lifetimeCurrency: before.lifetimeCurrency,
          lifetimeBonusCredits: before.lifetimeBonusCredits,
        },
        newValue: {
          lifetimePriceCents: after.lifetimePriceCents,
          lifetimeCurrency: after.lifetimeCurrency,
          lifetimeBonusCredits: after.lifetimeBonusCredits,
        },
        reason: trimmedReason,
        metadata: {
          ownerConfirmed: true,
        },
      });

      return { before, after };
    },

    async updateMaxCreditPurchaseAmount(
      actor: AdminActorInput,
      input: {
        readonly maxCreditPurchaseCents: number | null;
        readonly reason: string;
      },
    ): Promise<{
      readonly before: ResolvedBillingConfig;
      readonly after: ResolvedBillingConfig;
    }> {
      const session = await adminAuthService.assertAuthorized(actor);
      const trimmedReason = input.reason.trim();
      if (!trimmedReason) {
        throw new AppError(
          'Reason for updating maximum credit purchase limit is required.',
          'INVALID_REASON',
        );
      }

      const before = await entitlementService.getBillingConfig();
      const after = await entitlementService.updateBillingConfig({
        adminActorId: session.telegramUserId,
        maxCreditPurchaseCents: input.maxCreditPurchaseCents,
      });

      await adminAuthService.recordAuditLog({
        adminTelegramUserId: session.telegramUserId,
        action: AdminAuditAction.BILLING_CONFIG_UPDATED,
        previousValue: {
          maxCreditPurchaseCents: before.maxCreditPurchaseCents ?? null,
          minCreditPurchaseCents: before.minCreditPurchaseCents,
        },
        newValue: {
          maxCreditPurchaseCents: after.maxCreditPurchaseCents ?? null,
          minCreditPurchaseCents: after.minCreditPurchaseCents,
        },
        reason: trimmedReason,
      });

      return { before, after };
    },

    async setCreditPackageActive(
      actor: AdminActorInput,
      input: {
        readonly code: string;
        readonly isActive: boolean;
        readonly reason?: string;
      },
    ): Promise<{
      readonly before: CreditPackDefinition;
      readonly after: CreditPackDefinition;
    }> {
      const session = await adminAuthService.assertAuthorized(actor);
      const packages = await entitlementService.listCreditPackages({ includeInactive: true });
      const normalizedCode = input.code.trim().toLowerCase();
      const before = packages.find((pkg) => pkg.id === normalizedCode);
      if (!before) {
        throw new NotFoundError(
          `Credit package ${normalizedCode} not found`,
          'CREDIT_PACKAGE_NOT_FOUND',
        );
      }

      const after = await entitlementService.setCreditPackageActive({
        adminActorId: session.telegramUserId,
        code: normalizedCode,
        isActive: input.isActive,
      });

      await adminAuthService.recordAuditLog({
        adminTelegramUserId: session.telegramUserId,
        action: AdminAuditAction.CREDIT_PACKAGE_UPDATED,
        previousValue: {
          code: before.id,
          credits: before.credits,
          amountCents: before.amountCents,
          isActive: before.isActive,
          displayOrder: before.displayOrder,
        },
        newValue: {
          code: after.id,
          credits: after.credits,
          amountCents: after.amountCents,
          isActive: after.isActive,
          displayOrder: after.displayOrder,
        },
        reason:
          input.reason?.trim() ||
          `${input.isActive ? 'Activated' : 'Deactivated'} credit package ${normalizedCode}`,
      });

      return { before, after };
    },

    async setCreditPackageDisplayOrder(
      actor: AdminActorInput,
      input: {
        readonly code: string;
        readonly displayOrder: number;
        readonly reason?: string;
      },
    ): Promise<{
      readonly before: CreditPackDefinition;
      readonly after: CreditPackDefinition;
    }> {
      const session = await adminAuthService.assertAuthorized(actor);
      const packages = await entitlementService.listCreditPackages({ includeInactive: true });
      const normalizedCode = input.code.trim().toLowerCase();
      const before = packages.find((pkg) => pkg.id === normalizedCode);
      if (!before) {
        throw new NotFoundError(
          `Credit package ${normalizedCode} not found`,
          'CREDIT_PACKAGE_NOT_FOUND',
        );
      }

      const after = await entitlementService.setCreditPackageDisplayOrder({
        adminActorId: session.telegramUserId,
        code: normalizedCode,
        displayOrder: input.displayOrder,
      });

      await adminAuthService.recordAuditLog({
        adminTelegramUserId: session.telegramUserId,
        action: AdminAuditAction.CREDIT_PACKAGE_UPDATED,
        previousValue: {
          code: before.id,
          isActive: before.isActive,
          displayOrder: before.displayOrder,
        },
        newValue: {
          code: after.id,
          isActive: after.isActive,
          displayOrder: after.displayOrder,
        },
        reason:
          input.reason?.trim() ||
          `Updated display order for credit package ${normalizedCode} to ${input.displayOrder}`,
      });

      return { before, after };
    },

    async listPaymentsOverview(
      actor: AdminActorInput,
      options?: {
        readonly filter?: AdminPaymentFilter;
        readonly targetUserId?: string;
        readonly page?: number;
        readonly pageSize?: number;
        readonly limit?: number;
      },
    ): Promise<AdminPaymentsOverview> {
      await adminAuthService.assertAuthorized(actor);
      const filter: AdminPaymentFilter = options?.filter ?? 'all';
      const pageSize = Math.min(
        50,
        Math.max(1, Math.floor(options?.pageSize ?? options?.limit ?? 8)),
      );
      const requestedPage = Math.max(1, Math.floor(options?.page ?? 1));
      const baseUserWhere = options?.targetUserId ? { userId: options.targetUserId } : {};

      const pendingWhere = {
        ...baseUserWhere,
        status: {
          in: [
            PaymentOrderStatus.PENDING,
            PaymentOrderStatus.AWAITING_PAYMENT,
            PaymentOrderStatus.VERIFYING,
          ],
        },
      };
      const paidWhere = {
        ...baseUserWhere,
        status: {
          in: [PaymentOrderStatus.PAID, PaymentOrderStatus.OVERPAID],
        },
      };
      const failedWhere = {
        ...baseUserWhere,
        status: {
          in: [PaymentOrderStatus.FAILED, PaymentOrderStatus.CANCELLED],
        },
      };
      const expiredWhere = {
        ...baseUserWhere,
        status: PaymentOrderStatus.EXPIRED,
      };
      const reviewWhere = {
        ...baseUserWhere,
        OR: [
          { requiresReview: true },
          {
            status: {
              in: [
                PaymentOrderStatus.UNDERPAID,
                PaymentOrderStatus.OVERPAID,
                PaymentOrderStatus.REVIEW_REQUIRED,
                PaymentOrderStatus.DISPUTED,
                PaymentOrderStatus.REVERSED,
              ],
            },
          },
        ],
      };

      const activeWhere =
        filter === 'pending'
          ? pendingWhere
          : filter === 'paid'
            ? paidWhere
            : filter === 'failed'
              ? failedWhere
              : filter === 'expired'
                ? expiredWhere
                : filter === 'review'
                  ? reviewWhere
                  : baseUserWhere;

      const [
        allCount,
        pendingCount,
        paidCount,
        failedCount,
        expiredCount,
        reviewCount,
        flaggedEntitlements,
      ] = await Promise.all([
        prisma.paymentOrder.count({ where: baseUserWhere }),
        prisma.paymentOrder.count({ where: pendingWhere }),
        prisma.paymentOrder.count({ where: paidWhere }),
        prisma.paymentOrder.count({ where: failedWhere }),
        prisma.paymentOrder.count({ where: expiredWhere }),
        prisma.paymentOrder.count({ where: reviewWhere }),
        prisma.userEntitlement.findMany({
          where: {
            flaggedForReview: true,
            ...(options?.targetUserId ? { userId: options.targetUserId } : {}),
          },
          include: {
            user: {
              select: {
                id: true,
                telegramUserId: true,
                username: true,
                firstName: true,
              },
            },
          },
          orderBy: { reviewFlaggedAt: 'desc' },
          take: 20,
        }),
      ]);

      const totalItems =
        filter === 'pending'
          ? pendingCount
          : filter === 'paid'
            ? paidCount
            : filter === 'failed'
              ? failedCount
              : filter === 'expired'
                ? expiredCount
                : filter === 'review'
                  ? reviewCount
                  : allCount;
      const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
      const boundedPage = Math.min(requestedPage, totalPages);

      const orders = await prisma.paymentOrder.findMany({
        where: activeWhere,
        include: {
          user: {
            select: {
              telegramUserId: true,
              username: true,
              firstName: true,
            },
          },
          creditPackage: {
            select: {
              code: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: (boundedPage - 1) * pageSize,
        take: pageSize,
      });

      return {
        filter,
        targetUserId: options?.targetUserId ?? null,
        page: boundedPage,
        pageSize,
        totalItems,
        totalPages,
        hasPreviousPage: boundedPage > 1,
        hasNextPage: boundedPage < totalPages,
        counts: {
          all: allCount,
          pending: pendingCount,
          paid: paidCount,
          failed: failedCount,
          expired: expiredCount,
          review: reviewCount,
        },
        recentOrders: orders.map((order) => ({
          order,
          userTelegramId: order.user.telegramUserId,
          userUsername: order.user.username,
          userFirstName: order.user.firstName,
          packageCode: order.creditPackage?.code ?? null,
        })),
        flaggedAccounts: flaggedEntitlements.map((entry) => ({
          userId: entry.user.id,
          telegramUserId: entry.user.telegramUserId,
          username: entry.user.username,
          firstName: entry.user.firstName,
          accessState: entry.accessState,
          reviewReason: entry.reviewReason,
          reviewFlaggedAt: entry.reviewFlaggedAt,
        })),
      };
    },

    async getInvoiceManagementOverview(
      actor: AdminActorInput,
      options?: AdminInvoiceManagementOptions,
    ): Promise<AdminInvoiceManagementView> {
      await adminAuthService.assertAuthorized(actor);

      const statusFilter: AdminInvoiceStatusFilter = options?.statusFilter ?? 'all';
      const invoiceType: AdminInvoiceTypeFilter = options?.invoiceType ?? 'all';
      const requestedPreset: AdminInvoiceDatePreset = options?.datePreset ?? 'all';
      const { createdFrom, createdTo, preset } = resolveDatePresetBounds(
        requestedPreset,
        nowFn(),
        options?.createdFrom,
        options?.createdTo,
      );

      const invoiceQuery = options?.invoiceQuery?.trim() || null;
      const telegramUserId = options?.telegramUserId?.trim() || null;
      const userId = options?.userId?.trim() || null;

      const scope = {
        ...(userId ? { userId } : {}),
        ...(telegramUserId ? { telegramUserId } : {}),
        ...(invoiceType !== 'all' ? { invoiceType } : {}),
        ...(createdFrom ? { createdFrom } : {}),
        ...(createdTo ? { createdTo } : {}),
        ...(invoiceQuery ? { invoiceQuery } : {}),
      };

      const [summary, pageResult] = await Promise.all([
        invoiceRepository.getAdminInvoiceOverviewMetrics(scope),
        invoiceRepository.searchAdminInvoices({
          ...scope,
          statusFilter,
          ...(options?.page !== undefined ? { page: options.page } : {}),
          ...(options?.pageSize !== undefined ? { pageSize: options.pageSize } : {}),
        }),
      ]);

      return {
        summary,
        statusFilter,
        invoiceType,
        datePreset: preset,
        createdFrom,
        createdTo,
        invoiceQuery,
        telegramUserId,
        userId,
        items: pageResult.items,
        page: pageResult.page,
        pageSize: pageResult.pageSize,
        totalItems: pageResult.totalItems,
        totalPages: pageResult.totalPages,
        hasPreviousPage: pageResult.hasPreviousPage,
        hasNextPage: pageResult.hasNextPage,
      };
    },

    async searchInvoicesById(
      actor: AdminActorInput,
      rawQuery: string,
      options?: { readonly page?: number; readonly pageSize?: number },
    ): Promise<AdminInvoiceManagementView> {
      await adminAuthService.assertAuthorized(actor);
      const trimmed = rawQuery.trim();
      if (!trimmed) {
        throw new AppError(
          'Enter an internal invoice ID, order number, or Heleket payment UUID to search.',
          'INVALID_INVOICE_QUERY',
        );
      }

      const [summary, pageResult] = await Promise.all([
        invoiceRepository.getAdminInvoiceOverviewMetrics({ invoiceQuery: trimmed }),
        invoiceRepository.searchAdminInvoices({
          invoiceQuery: trimmed,
          ...(options?.page !== undefined ? { page: options.page } : {}),
          ...(options?.pageSize !== undefined ? { pageSize: options.pageSize } : {}),
        }),
      ]);

      return {
        summary,
        statusFilter: 'all',
        invoiceType: 'all',
        datePreset: 'all',
        createdFrom: null,
        createdTo: null,
        invoiceQuery: trimmed,
        telegramUserId: null,
        userId: null,
        items: pageResult.items,
        page: pageResult.page,
        pageSize: pageResult.pageSize,
        totalItems: pageResult.totalItems,
        totalPages: pageResult.totalPages,
        hasPreviousPage: pageResult.hasPreviousPage,
        hasNextPage: pageResult.hasNextPage,
      };
    },

    async getInvoiceDetails(
      actor: AdminActorInput,
      invoiceIdOrOrderNumber: string,
    ): Promise<AdminInvoiceDetails> {
      await adminAuthService.assertAuthorized(actor);
      const trimmed = invoiceIdOrOrderNumber.trim();
      if (!trimmed) {
        throw new AppError('Invoice identifier is required.', 'INVALID_INVOICE_ID');
      }

      const record = await invoiceRepository.findAdminInvoiceDetails({ identifier: trimmed });
      if (!record) {
        throw new NotFoundError(`No invoice found matching "${trimmed}".`, 'INVOICE_NOT_FOUND');
      }

      return toAdminInvoiceDetails(record, Boolean(billingService));
    },

    async reverifyInvoiceWithHeleket(
      actor: AdminActorInput,
      invoiceIdOrOrderNumber: string,
    ): Promise<AdminInvoiceReconciliationResult> {
      const session = await adminAuthService.assertAuthorized(actor);
      if (!billingService) {
        throw new AppError(
          'Heleket verification service is not configured on this server process.',
          'BILLING_SERVICE_UNAVAILABLE',
        );
      }

      const beforeRecord = await invoiceRepository.findAdminInvoiceDetails({
        identifier: invoiceIdOrOrderNumber.trim(),
      });
      if (!beforeRecord) {
        throw new NotFoundError('Invoice not found.', 'INVOICE_NOT_FOUND');
      }
      const before = toAdminInvoiceDetails(beforeRecord, true);

      if (isInvoiceAlreadySettledRecord(beforeRecord)) {
        throw new ConflictError(
          `Invoice ${before.orderNumber} is already settled (${before.status}) and financially immutable.`,
          'INVOICE_ALREADY_SETTLED',
        );
      }

      if (
        before.status === PaymentOrderStatus.DISPUTED ||
        before.status === PaymentOrderStatus.REVERSED
      ) {
        throw new ConflictError(
          `Invoice ${before.orderNumber} is ${before.status} and cannot be settled via verification.`,
          'INVOICE_DISPUTED_OR_REVERSED',
        );
      }

      if (!before.heleketReference.providerInvoiceId) {
        throw new ConflictError(
          `Invoice ${before.orderNumber} has no Heleket payment identifier to verify.`,
          'MISSING_PROVIDER_REFERENCE',
        );
      }

      const settlement = await billingService.reverifyOrderWithProvider(
        before.orderNumber,
        'api_reverification',
      );
      const afterRecord = await invoiceRepository.findAdminInvoiceDetails({
        invoiceId: before.invoiceId,
      });
      const after = afterRecord ? toAdminInvoiceDetails(afterRecord, true) : before;

      await adminAuthService.recordAuditLog({
        adminTelegramUserId: session.telegramUserId,
        action: AdminAuditAction.PAYMENT_REVIEWED,
        targetUserId: before.user.userId,
        targetTelegramUserId: before.user.telegramUserId,
        paymentOrderId: before.invoiceId,
        previousValue: summarizeInvoiceForAudit(before),
        newValue: {
          ...summarizeInvoiceForAudit(after),
          settlementOutcome: settlement.status,
        },
        reason: 'Administrator initiated Heleket API status verification',
        metadata: {
          operation: 'heleket_reverify',
          provider: PaymentProvider.HELEKET,
          orderNumber: before.orderNumber,
          providerInvoiceId: before.heleketReference.providerInvoiceId,
          settlementStatus: settlement.status,
        },
      });

      logger.info(
        {
          component: 'admin-service',
          adminTelegramUserId: session.telegramUserId,
          invoiceId: before.invoiceId,
          orderNumber: before.orderNumber,
          providerInvoiceId: before.heleketReference.providerInvoiceId,
          settlementStatus: settlement.status,
          resultingStatus: after.status,
        },
        'Administrator verified invoice status with Heleket API',
      );

      return { before, after, settlement };
    },

    async reconcileInvoiceExceptionally(
      actor: AdminActorInput,
      input: {
        readonly invoiceId: string;
        readonly reason: string;
        readonly expectedProviderInvoiceId?: string;
        readonly confirmed: boolean;
      },
    ): Promise<AdminInvoiceReconciliationResult> {
      const session = await adminAuthService.assertAuthorized(actor);

      if (!input.confirmed) {
        throw new AppError(
          'Explicit administrator confirmation is required before running exceptional manual reconciliation.',
          'CONFIRMATION_REQUIRED',
        );
      }

      const trimmedReason = input.reason.trim();
      if (trimmedReason.length < MIN_MANUAL_RECONCILIATION_REASON_LENGTH) {
        throw new AppError(
          `A documented reason of at least ${MIN_MANUAL_RECONCILIATION_REASON_LENGTH} characters is required for exceptional manual reconciliation.`,
          'INVALID_REASON',
        );
      }

      if (!billingService) {
        throw new AppError(
          'Heleket verification service is not configured on this server process. Manual reconciliation cannot bypass Heleket payment verification.',
          'BILLING_SERVICE_UNAVAILABLE',
        );
      }

      const beforeRecord = await invoiceRepository.findAdminInvoiceDetails({
        identifier: input.invoiceId.trim(),
      });
      if (!beforeRecord) {
        throw new NotFoundError('Invoice not found.', 'INVOICE_NOT_FOUND');
      }
      const before = toAdminInvoiceDetails(beforeRecord, true);

      // Financial protection: settled invoices are strictly immutable and protected against duplicate processing.
      if (isInvoiceAlreadySettledRecord(beforeRecord)) {
        throw new ConflictError(
          `Invoice ${before.orderNumber} is already settled (${before.status}). Paid invoice amounts, references, and awarded credits cannot be modified or re-processed.`,
          'INVOICE_ALREADY_SETTLED',
        );
      }

      if (
        before.status === PaymentOrderStatus.DISPUTED ||
        before.status === PaymentOrderStatus.REVERSED
      ) {
        throw new ConflictError(
          `Invoice ${before.orderNumber} is in ${before.status} status and cannot be settled via manual reconciliation.`,
          'INVOICE_DISPUTED_OR_REVERSED',
        );
      }

      // Traceable relationship to the original Heleket payment is mandatory.
      const providerInvoiceId = before.heleketReference.providerInvoiceId?.trim() ?? '';
      if (!providerInvoiceId) {
        throw new ConflictError(
          `Invoice ${before.orderNumber} has no traceable Heleket payment reference and cannot be reconciled.`,
          'MISSING_PROVIDER_REFERENCE',
        );
      }

      if (
        input.expectedProviderInvoiceId !== undefined &&
        input.expectedProviderInvoiceId.trim() !== providerInvoiceId
      ) {
        throw new ConflictError(
          `Expected Heleket reference does not match invoice ${before.orderNumber}.`,
          'PROVIDER_REFERENCE_MISMATCH',
        );
      }

      // Manual reconciliation NEVER replaces Heleket verification:
      // it requires authoritative Heleket POST /v1/payment/info verification (`is_final` + `txHash`
      // + exact amount/currency/order matching + atomic DB row locking & unique idempotency keys).
      const settlement = await billingService.reverifyOrderWithProvider(
        before.orderNumber,
        'reconciliation',
        { allowTerminalLatePaymentReconciliation: true },
      );

      const afterRecord = await invoiceRepository.findAdminInvoiceDetails({
        invoiceId: before.invoiceId,
      });
      const after = afterRecord ? toAdminInvoiceDetails(afterRecord, true) : before;

      await adminAuthService.recordAuditLog({
        adminTelegramUserId: session.telegramUserId,
        action: AdminAuditAction.PAYMENT_REVIEWED,
        targetUserId: before.user.userId,
        targetTelegramUserId: before.user.telegramUserId,
        paymentOrderId: before.invoiceId,
        previousValue: summarizeInvoiceForAudit(before),
        newValue: {
          ...summarizeInvoiceForAudit(after),
          settlementOutcome: settlement.status,
          ...(settlement.status === 'settled'
            ? {
                creditsGranted: settlement.creditsGranted,
                creditTransactionId: settlement.creditTransactionId,
                lifetimeActivated: settlement.lifetimeActivated,
                overpaid: settlement.overpaid,
              }
            : {}),
        },
        reason: trimmedReason,
        metadata: {
          operation: 'exceptional_manual_reconciliation',
          provider: PaymentProvider.HELEKET,
          orderNumber: before.orderNumber,
          providerInvoiceId,
          providerTxHash: after.actualVerifiedPayment.txHash,
          verifiedViaHeleketApi: true,
          confirmed: true,
          settlementStatus: settlement.status,
        },
      });

      logger.info(
        {
          component: 'admin-service',
          adminTelegramUserId: session.telegramUserId,
          invoiceId: before.invoiceId,
          orderNumber: before.orderNumber,
          providerInvoiceId,
          providerTxHash: after.actualVerifiedPayment.txHash,
          settlementStatus: settlement.status,
          resultingStatus: after.status,
        },
        'Administrator completed exceptional Heleket-verified invoice reconciliation',
      );

      return { before, after, settlement };
    },

    async clearPaymentReviewFlag(
      actor: AdminActorInput,
      input: {
        readonly targetUserId: string;
        readonly resolutionNote: string;
        readonly paymentOrderId?: string | null;
      },
    ): Promise<AdminEntitlementMutationResult> {
      const session = await adminAuthService.assertAuthorized(actor);
      const trimmedNote = input.resolutionNote.trim();
      if (!trimmedNote) {
        throw new AppError('Payment review resolution note is required.', 'INVALID_REASON');
      }

      const user = await prisma.user.findUnique({ where: { id: input.targetUserId } });
      if (!user) {
        throw new NotFoundError('Target user not found', 'USER_NOT_FOUND');
      }

      const before = await entitlementService.getAccountEntitlement(user.id);
      await prisma.userEntitlement.updateMany({
        where: { userId: user.id },
        data: {
          flaggedForReview: false,
          reviewReason: null,
          reviewFlaggedAt: null,
        },
      });
      const after = await entitlementService.getAccountEntitlement(user.id);

      await adminAuthService.recordAuditLog({
        adminTelegramUserId: session.telegramUserId,
        action: AdminAuditAction.PAYMENT_REVIEWED,
        targetUserId: user.id,
        targetTelegramUserId: user.telegramUserId,
        paymentOrderId: input.paymentOrderId ?? null,
        previousValue: {
          flaggedForReview: before.flaggedForReview,
          reviewReason: before.reviewReason,
          reviewFlaggedAt: before.reviewFlaggedAt?.toISOString() ?? null,
        },
        newValue: {
          flaggedForReview: after.flaggedForReview,
          reviewReason: after.reviewReason,
          reviewFlaggedAt: after.reviewFlaggedAt?.toISOString() ?? null,
        },
        reason: trimmedNote,
      });

      return { user, before, after };
    },

    async getPlatformStatistics(actor: AdminActorInput): Promise<AdminPlatformStatistics> {
      await adminAuthService.assertAuthorized(actor);

      const [
        totalUsers,
        activeUsers,
        suspendedUsers,
        lifetimeActiveCount,
        exemptCount,
        flaggedCount,
        activeSources,
        activeDestinations,
        pausedDestinations,
        totalDestinations,
        totalDeliveries,
        deliveredCount,
        failedCount,
        pendingDeliveries,
        paidLifetimeCount,
        paidCreditPackCount,
        settledRevenueAgg,
        pendingPayments,
        disputedPayments,
        failedPayments,
        creditAgg,
        activePackages,
        totalPackages,
        auditLogsTotal,
      ] = await Promise.all([
        prisma.user.count(),
        prisma.user.count({ where: { status: UserStatus.ACTIVE } }),
        prisma.user.count({
          where: {
            OR: [
              { status: UserStatus.SUSPENDED },
              { status: UserStatus.DEACTIVATED },
              { entitlement: { is: { isSuspended: true } } },
            ],
          },
        }),
        prisma.userEntitlement.count({
          where: { accessState: AccountAccessState.LIFETIME_ACTIVE },
        }),
        prisma.userEntitlement.count({ where: { accessState: AccountAccessState.EXEMPT } }),
        prisma.userEntitlement.count({ where: { flaggedForReview: true } }),
        prisma.source.count({ where: { status: SourceStatus.ACTIVE } }),
        prisma.destination.count({ where: { status: DestinationStatus.ACTIVE } }),
        prisma.destination.count({ where: { status: DestinationStatus.PAUSED } }),
        prisma.destination.count(),
        prisma.delivery.count(),
        prisma.delivery.count({ where: { status: DeliveryStatus.DELIVERED } }),
        prisma.delivery.count({
          where: { status: DeliveryStatus.FAILED },
        }),
        prisma.delivery.count({
          where: {
            status: {
              in: [
                DeliveryStatus.PENDING,
                DeliveryStatus.QUEUED,
                DeliveryStatus.DELIVERING,
                DeliveryStatus.RETRYING,
              ],
            },
          },
        }),
        prisma.paymentOrder.count({
          where: {
            kind: PaymentOrderKind.LIFETIME_ACCESS,
            status: { in: [PaymentOrderStatus.PAID, PaymentOrderStatus.OVERPAID] },
          },
        }),
        prisma.paymentOrder.count({
          where: {
            kind: PaymentOrderKind.CREDIT_PACK,
            status: { in: [PaymentOrderStatus.PAID, PaymentOrderStatus.OVERPAID] },
          },
        }),
        prisma.paymentOrder.aggregate({
          where: { status: { in: [PaymentOrderStatus.PAID, PaymentOrderStatus.OVERPAID] } },
          _sum: { amountCents: true },
        }),
        prisma.paymentOrder.count({
          where: {
            status: {
              in: [
                PaymentOrderStatus.PENDING,
                PaymentOrderStatus.AWAITING_PAYMENT,
                PaymentOrderStatus.VERIFYING,
              ],
            },
          },
        }),
        prisma.paymentOrder.count({
          where: {
            OR: [
              { requiresReview: true },
              {
                status: {
                  in: [
                    PaymentOrderStatus.UNDERPAID,
                    PaymentOrderStatus.REVIEW_REQUIRED,
                    PaymentOrderStatus.DISPUTED,
                    PaymentOrderStatus.REVERSED,
                  ],
                },
              },
            ],
          },
        }),
        prisma.paymentOrder.count({
          where: {
            status: {
              in: [
                PaymentOrderStatus.FAILED,
                PaymentOrderStatus.EXPIRED,
                PaymentOrderStatus.CANCELLED,
              ],
            },
          },
        }),
        prisma.userEntitlement.aggregate({
          _sum: {
            creditBalance: true,
            complimentaryCreditBalance: true,
            adminComplimentaryCreditBalance: true,
            purchasedCreditBalance: true,
            reservedCreditBalance: true,
          },
        }),
        prisma.creditPackage.count({ where: { isActive: true } }),
        prisma.creditPackage.count(),
        prisma.adminAuditLog.count(),
      ]);

      const paymentRequired = Math.max(
        0,
        totalUsers - suspendedUsers - lifetimeActiveCount - exemptCount,
      );

      return {
        users: {
          total: totalUsers,
          active: activeUsers,
          suspended: suspendedUsers,
          paymentRequired,
          lifetimeActive: lifetimeActiveCount,
          exempt: exemptCount,
          flaggedForReview: flaggedCount,
        },
        channels: {
          activeSources,
          activeDestinations,
          pausedDestinations,
          totalDestinations,
        },
        deliveries: {
          total: totalDeliveries,
          delivered: deliveredCount,
          failed: failedCount,
          pending: pendingDeliveries,
        },
        payments: {
          paidLifetimeCount,
          paidCreditPackCount,
          settledRevenueCents: settledRevenueAgg._sum.amountCents ?? 0,
          pendingCount: pendingPayments,
          disputedOrReversedCount: disputedPayments,
          failedOrExpiredCount: failedPayments,
        },
        credits: {
          totalBalance: creditAgg._sum.creditBalance ?? 0,
          complimentaryBalance: creditAgg._sum.complimentaryCreditBalance ?? 0,
          adminComplimentaryBalance: creditAgg._sum.adminComplimentaryCreditBalance ?? 0,
          purchasedBalance: creditAgg._sum.purchasedCreditBalance ?? 0,
          reservedBalance: creditAgg._sum.reservedCreditBalance ?? 0,
        },
        packages: {
          active: activePackages,
          total: totalPackages,
        },
        auditLogsTotal,
      };
    },

    async listAuditLogs(
      actor: AdminActorInput,
      options?: {
        readonly page?: number;
        readonly pageSize?: number;
        readonly action?: AdminAuditAction;
        readonly targetUserId?: string;
      },
    ): Promise<AdminPaginatedAuditLogs> {
      await adminAuthService.assertAuthorized(actor);
      const safePage = Math.max(1, Math.floor(options?.page ?? 1));
      const safePageSize = Math.min(25, Math.max(1, Math.floor(options?.pageSize ?? 10)));

      const where = {
        ...(options?.action ? { action: options.action } : {}),
        ...(options?.targetUserId ? { targetUserId: options.targetUserId } : {}),
      };

      const [totalItems, items] = await Promise.all([
        prisma.adminAuditLog.count({ where }),
        prisma.adminAuditLog.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip: (safePage - 1) * safePageSize,
          take: safePageSize,
        }),
      ]);

      const totalPages = Math.max(1, Math.ceil(totalItems / safePageSize));
      const boundedPage = Math.min(safePage, totalPages);

      return {
        page: boundedPage,
        pageSize: safePageSize,
        totalItems,
        totalPages,
        hasPreviousPage: boundedPage > 1,
        hasNextPage: boundedPage < totalPages,
        items,
      };
    },
  };
}
