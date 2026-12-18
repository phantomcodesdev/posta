import { randomUUID } from 'node:crypto';
import {
  assertValidInvoiceTransition,
  isOpenInvoiceStatus,
  isPaidInvoiceStatus,
  mapInvoiceTypeToPaymentOrderKind,
  mapPaymentOrderKindToInvoiceType,
  type InvoiceRecord,
} from '../billing/invoice-state-machine.js';
import {
  InvoiceType,
  PaymentOrderStatus,
  PaymentProvider,
  type AdminAuditLog,
  type CreditPackage,
  type CreditTransaction,
  type PaymentOrderKind,
  type PaymentWebhookEvent,
  type Prisma,
  type PrismaClient,
  type User,
  type UserEntitlement,
} from '../generated/prisma/client.js';
import type { TelegramId } from '../types/index.js';
import { AppError, ConflictError, NotFoundError } from '../utils/errors.js';

export interface CreateInvoiceInput {
  readonly userId: string;
  readonly telegramUserId: TelegramId;
  readonly invoiceType: InvoiceType;
  readonly provider?: PaymentProvider;
  readonly amountCents: number;
  readonly currency?: string;
  readonly expectedCredits?: number;
  readonly creditPackageId?: string | null;
  readonly packageCodeSnapshot?: string | null;
  readonly packageNameSnapshot?: string | null;
  readonly expectedNetwork?: string | null;
  readonly expiresAt?: Date | null;
  readonly orderNumber?: string;
  readonly metadataJson?: Prisma.InputJsonValue;
}

export interface AttachProviderInvoiceReferenceInput {
  readonly invoiceId: string;
  readonly providerInvoiceId: string;
  readonly paymentUrl: string;
  readonly providerStatus?: string | null;
  readonly providerNetwork?: string | null;
  readonly expiresAt?: Date | null;
}

export interface TransitionInvoiceStatusInput {
  readonly invoiceId: string;
  readonly toStatus: PaymentOrderStatus;
  readonly allowSameState?: boolean;
  readonly providerInvoiceId?: string | null;
  readonly paymentUrl?: string | null;
  readonly providerStatus?: string | null;
  readonly providerPaidAmount?: string | null;
  readonly providerPaidCurrency?: string | null;
  readonly providerNetwork?: string | null;
  readonly providerTxHash?: string | null;
  readonly providerPayerAddress?: string | null;
  readonly verifiedAt?: Date | null;
  readonly paidAt?: Date | null;
  readonly settledAt?: Date | null;
  readonly expiredAt?: Date | null;
  readonly failedAt?: Date | null;
  readonly cancelledAt?: Date | null;
  readonly disputedAt?: Date | null;
  readonly expiresAt?: Date | null;
  readonly requiresReview?: boolean;
  readonly reviewNote?: string | null;
  readonly lastWebhookEventRef?: string | null;
  readonly lastReconciledAt?: Date | null;
  readonly failureReason?: string | null;
  readonly metadataJson?: Prisma.InputJsonValue;
}

export interface InvoiceWithFinancialLinks extends InvoiceRecord {
  readonly user: User;
  readonly creditPackage: CreditPackage | null;
  readonly creditTransactions: readonly CreditTransaction[];
  readonly webhookEvents: readonly PaymentWebhookEvent[];
  readonly lifetimeEntitlement: UserEntitlement | null;
  readonly adminAuditLogs: readonly AdminAuditLog[];
}

export type AdminInvoiceStatusFilter =
  | 'all'
  | 'paid'
  | 'settled'
  | 'pending'
  | 'expired'
  | 'failed'
  | 'cancelled'
  | 'underpaid'
  | 'overpaid'
  | 'review';

export type AdminInvoiceTypeFilter = 'all' | InvoiceType;

export interface AdminInvoiceOverviewScope {
  readonly userId?: string;
  readonly telegramUserId?: string;
  readonly invoiceType?: AdminInvoiceTypeFilter;
  readonly createdFrom?: Date | null;
  readonly createdTo?: Date | null;
  readonly invoiceQuery?: string;
}

export interface AdminInvoiceOverviewMetrics {
  readonly totalInvoices: number;
  readonly paidInvoices: number;
  readonly overpaidInvoices: number;
  readonly verifiedPaidInvoices: number;
  readonly pendingInvoices: number;
  readonly expiredInvoices: number;
  readonly failedInvoices: number;
  readonly cancelledInvoices: number;
  readonly underpaidInvoices: number;
  readonly reviewRequiredInvoices: number;
  readonly disputedOrReversedInvoices: number;
  readonly flaggedForReviewInvoices: number;
  readonly verifiedRevenue: {
    readonly creditPurchaseRevenueCents: number;
    readonly creditPurchaseCount: number;
    readonly lifetimePurchaseRevenueCents: number;
    readonly lifetimePurchaseCount: number;
    readonly totalVerifiedRevenueCents: number;
    readonly totalVerifiedCount: number;
    readonly currency: string;
  };
  readonly nonRevenueAmounts: {
    readonly pendingAmountCents: number;
    readonly underpaidExpectedAmountCents: number;
    readonly expiredAmountCents: number;
    readonly failedAmountCents: number;
    readonly cancelledAmountCents: number;
    readonly reviewOrDisputedAmountCents: number;
    readonly totalUnpaidNonRevenueAmountCents: number;
  };
}

export interface AdminInvoiceSearchQuery extends AdminInvoiceOverviewScope {
  readonly statusFilter?: AdminInvoiceStatusFilter;
  readonly page?: number;
  readonly pageSize?: number;
}

export interface AdminInvoiceListItem {
  readonly order: InvoiceRecord;
  readonly userId: string;
  readonly userTelegramId: string;
  readonly userUsername: string | null;
  readonly userFirstName: string | null;
  readonly packageCode: string | null;
  readonly packageName: string | null;
}

export interface AdminInvoiceSearchResult {
  readonly items: readonly AdminInvoiceListItem[];
  readonly page: number;
  readonly pageSize: number;
  readonly totalItems: number;
  readonly totalPages: number;
  readonly hasPreviousPage: boolean;
  readonly hasNextPage: boolean;
}

export type AdminInvoiceEntitlementWithBonusTx = UserEntitlement & {
  readonly lifetimeBonusGrantTx: CreditTransaction | null;
};

export interface AdminInvoiceDetailRecord extends InvoiceRecord {
  readonly user: User & {
    readonly entitlement: AdminInvoiceEntitlementWithBonusTx | null;
  };
  readonly creditPackage: CreditPackage | null;
  readonly creditTransactions: readonly CreditTransaction[];
  readonly webhookEvents: readonly PaymentWebhookEvent[];
  readonly lifetimeEntitlement: AdminInvoiceEntitlementWithBonusTx | null;
  readonly adminAuditLogs: readonly AdminAuditLog[];
}

export interface AdminInvoiceDetailLookup {
  readonly invoiceId?: string;
  readonly orderNumber?: string;
  readonly providerInvoiceId?: string;
  readonly identifier?: string;
}

export interface InvoiceRepository {
  createInvoice(input: CreateInvoiceInput, tx?: Prisma.TransactionClient): Promise<InvoiceRecord>;
  findById(invoiceId: string): Promise<InvoiceRecord | null>;
  findByIdForUser(invoiceId: string, userId: string): Promise<InvoiceRecord | null>;
  findByOrderNumber(orderNumber: string): Promise<InvoiceRecord | null>;
  findByProviderInvoiceId(providerInvoiceId: string): Promise<InvoiceRecord | null>;
  findByIdWithFinancialLinks(invoiceId: string): Promise<InvoiceWithFinancialLinks | null>;
  getAdminInvoiceOverviewMetrics(
    scope?: AdminInvoiceOverviewScope,
  ): Promise<AdminInvoiceOverviewMetrics>;
  searchAdminInvoices(query?: AdminInvoiceSearchQuery): Promise<AdminInvoiceSearchResult>;
  findAdminInvoiceDetails(
    lookup: AdminInvoiceDetailLookup,
  ): Promise<AdminInvoiceDetailRecord | null>;
  listByUserId(userId: string, limit?: number): Promise<InvoiceRecord[]>;
  listOpenByUserId(userId: string, limit?: number): Promise<InvoiceRecord[]>;
  attachProviderReference(input: AttachProviderInvoiceReferenceInput): Promise<InvoiceRecord>;
  transitionStatus(
    input: TransitionInvoiceStatusInput,
    tx?: Prisma.TransactionClient,
  ): Promise<InvoiceRecord>;
  cancelInvoiceForUser(invoiceId: string, userId: string, reason: string): Promise<InvoiceRecord>;
  expireOverduePendingInvoices(now?: Date, limit?: number): Promise<number>;
}

const OPEN_STATUS_LIST: readonly PaymentOrderStatus[] = [
  PaymentOrderStatus.PENDING,
  PaymentOrderStatus.AWAITING_PAYMENT,
  PaymentOrderStatus.VERIFYING,
  PaymentOrderStatus.UNDERPAID,
];

const PENDING_ONLY_STATUS_LIST: readonly PaymentOrderStatus[] = [
  PaymentOrderStatus.PENDING,
  PaymentOrderStatus.AWAITING_PAYMENT,
  PaymentOrderStatus.VERIFYING,
];

const REVIEW_OR_EXCEPTION_STATUS_LIST: readonly PaymentOrderStatus[] = [
  PaymentOrderStatus.UNDERPAID,
  PaymentOrderStatus.OVERPAID,
  PaymentOrderStatus.REVIEW_REQUIRED,
  PaymentOrderStatus.DISPUTED,
  PaymentOrderStatus.REVERSED,
];

function buildAdminInvoiceWhere(
  query?: AdminInvoiceSearchQuery,
  includeStatusFilter = true,
): Prisma.PaymentOrderWhereInput {
  if (!query) {
    return {};
  }

  const conditions: Prisma.PaymentOrderWhereInput[] = [];

  if (query.userId) {
    conditions.push({ userId: query.userId });
  }

  const trimmedTgId = query.telegramUserId?.trim();
  if (trimmedTgId) {
    conditions.push({
      OR: [{ telegramUserId: trimmedTgId }, { user: { telegramUserId: trimmedTgId } }],
    });
  }

  if (query.invoiceType && query.invoiceType !== 'all') {
    conditions.push({ invoiceType: query.invoiceType });
  }

  if (query.createdFrom || query.createdTo) {
    conditions.push({
      createdAt: {
        ...(query.createdFrom ? { gte: query.createdFrom } : {}),
        ...(query.createdTo ? { lte: query.createdTo } : {}),
      },
    });
  }

  const trimmedInvoiceQuery = query.invoiceQuery?.trim();
  if (trimmedInvoiceQuery) {
    conditions.push({
      OR: [
        { id: trimmedInvoiceQuery },
        { orderNumber: { contains: trimmedInvoiceQuery, mode: 'insensitive' } },
        { providerInvoiceId: { contains: trimmedInvoiceQuery, mode: 'insensitive' } },
        { providerTxHash: { contains: trimmedInvoiceQuery, mode: 'insensitive' } },
      ],
    });
  }

  if (includeStatusFilter && query.statusFilter && query.statusFilter !== 'all') {
    switch (query.statusFilter) {
      case 'paid':
        conditions.push({ status: PaymentOrderStatus.PAID });
        break;
      case 'settled':
        conditions.push({
          status: { in: [PaymentOrderStatus.PAID, PaymentOrderStatus.OVERPAID] },
        });
        break;
      case 'pending':
        conditions.push({ status: { in: [...PENDING_ONLY_STATUS_LIST] } });
        break;
      case 'expired':
        conditions.push({ status: PaymentOrderStatus.EXPIRED });
        break;
      case 'failed':
        conditions.push({ status: PaymentOrderStatus.FAILED });
        break;
      case 'cancelled':
        conditions.push({ status: PaymentOrderStatus.CANCELLED });
        break;
      case 'underpaid':
        conditions.push({ status: PaymentOrderStatus.UNDERPAID });
        break;
      case 'overpaid':
        conditions.push({ status: PaymentOrderStatus.OVERPAID });
        break;
      case 'review':
        conditions.push({
          OR: [{ requiresReview: true }, { status: { in: [...REVIEW_OR_EXCEPTION_STATUS_LIST] } }],
        });
        break;
    }
  }

  if (conditions.length === 0) {
    return {};
  }
  if (conditions.length === 1 && conditions[0]) {
    return conditions[0];
  }
  return { AND: conditions };
}

function generateInvoiceNumber(invoiceType: InvoiceType): string {
  const prefix = invoiceType === InvoiceType.LIFETIME_PURCHASE ? 'lt' : 'cr';
  return `ord_${prefix}_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
}

function buildStatusTimestampPatch(
  toStatus: PaymentOrderStatus,
  existing: InvoiceRecord,
  input: TransitionInvoiceStatusInput,
  now: Date,
): Prisma.PaymentOrderUpdateInput {
  const patch: Prisma.PaymentOrderUpdateInput = {};

  if (input.verifiedAt !== undefined) {
    patch.verifiedAt = input.verifiedAt;
  } else if (isPaidInvoiceStatus(toStatus) && !existing.verifiedAt) {
    patch.verifiedAt = now;
  }

  if (input.paidAt !== undefined) {
    patch.paidAt = input.paidAt;
  } else if (isPaidInvoiceStatus(toStatus) && !existing.paidAt) {
    patch.paidAt = now;
  }

  if (input.settledAt !== undefined) {
    patch.settledAt = input.settledAt;
  }

  if (input.expiredAt !== undefined) {
    patch.expiredAt = input.expiredAt;
  } else if (toStatus === PaymentOrderStatus.EXPIRED && !existing.expiredAt) {
    patch.expiredAt = now;
  }

  if (input.failedAt !== undefined) {
    patch.failedAt = input.failedAt;
  } else if (toStatus === PaymentOrderStatus.FAILED && !existing.failedAt) {
    patch.failedAt = now;
  }

  if (input.cancelledAt !== undefined) {
    patch.cancelledAt = input.cancelledAt;
  } else if (toStatus === PaymentOrderStatus.CANCELLED && !existing.cancelledAt) {
    patch.cancelledAt = now;
  }

  if (input.disputedAt !== undefined) {
    patch.disputedAt = input.disputedAt;
  } else if (
    (toStatus === PaymentOrderStatus.DISPUTED ||
      toStatus === PaymentOrderStatus.REVERSED ||
      toStatus === PaymentOrderStatus.REVIEW_REQUIRED) &&
    !existing.disputedAt
  ) {
    patch.disputedAt = now;
  }

  return patch;
}

export function createInvoiceRepository(prisma: PrismaClient): InvoiceRepository {
  const runTransitionInTx = async (
    tx: Prisma.TransactionClient,
    input: TransitionInvoiceStatusInput,
  ): Promise<InvoiceRecord> => {
    const locked = await tx.$queryRaw<Array<{ readonly id: string }>>`
      SELECT id FROM payment_orders WHERE id = ${input.invoiceId} FOR UPDATE
    `;
    if (locked.length === 0) {
      throw new NotFoundError(`Invoice ${input.invoiceId} not found`, 'INVOICE_NOT_FOUND');
    }

    const existing = await tx.paymentOrder.findUnique({ where: { id: input.invoiceId } });
    if (!existing) {
      throw new NotFoundError(`Invoice ${input.invoiceId} not found`, 'INVOICE_NOT_FOUND');
    }

    assertValidInvoiceTransition(existing.status, input.toStatus, {
      allowSameState: input.allowSameState ?? false,
    });

    const now = new Date();
    const timestamps = buildStatusTimestampPatch(input.toStatus, existing, input, now);

    return tx.paymentOrder.update({
      where: { id: existing.id },
      data: {
        status: input.toStatus,
        ...(input.providerInvoiceId !== undefined
          ? { providerInvoiceId: input.providerInvoiceId }
          : {}),
        ...(input.paymentUrl !== undefined ? { paymentUrl: input.paymentUrl } : {}),
        ...(input.providerStatus !== undefined ? { providerStatus: input.providerStatus } : {}),
        ...(input.providerPaidAmount !== undefined
          ? { providerPaidAmount: input.providerPaidAmount }
          : {}),
        ...(input.providerPaidCurrency !== undefined
          ? { providerPaidCurrency: input.providerPaidCurrency }
          : {}),
        ...(input.providerNetwork !== undefined ? { providerNetwork: input.providerNetwork } : {}),
        ...(input.providerTxHash !== undefined ? { providerTxHash: input.providerTxHash } : {}),
        ...(input.providerPayerAddress !== undefined
          ? { providerPayerAddress: input.providerPayerAddress }
          : {}),
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        ...(input.requiresReview !== undefined ? { requiresReview: input.requiresReview } : {}),
        ...(input.reviewNote !== undefined ? { reviewNote: input.reviewNote } : {}),
        ...(input.lastWebhookEventRef !== undefined
          ? { lastWebhookEventRef: input.lastWebhookEventRef }
          : {}),
        ...(input.lastReconciledAt !== undefined
          ? { lastReconciledAt: input.lastReconciledAt }
          : {}),
        ...(input.failureReason !== undefined ? { failureReason: input.failureReason } : {}),
        ...(input.metadataJson !== undefined ? { metadataJson: input.metadataJson } : {}),
        ...timestamps,
      },
    });
  };

  return {
    async createInvoice(
      input: CreateInvoiceInput,
      tx?: Prisma.TransactionClient,
    ): Promise<InvoiceRecord> {
      if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
        throw new AppError(
          'Invoice payment amount must be a positive integer in cents',
          'INVALID_INVOICE_AMOUNT',
        );
      }

      const expectedCredits = input.expectedCredits ?? 0;
      if (!Number.isInteger(expectedCredits) || expectedCredits < 0) {
        throw new AppError(
          'Invoice expected credit quantity must be a non-negative integer',
          'INVALID_INVOICE_CREDITS',
        );
      }

      const currency = (input.currency ?? 'USD').trim().toUpperCase();
      if (!currency) {
        throw new AppError('Invoice currency is required', 'INVALID_INVOICE_CURRENCY');
      }

      const kind: PaymentOrderKind = mapInvoiceTypeToPaymentOrderKind(input.invoiceType);
      const canonicalInvoiceType = mapPaymentOrderKindToInvoiceType(kind);
      const client = tx ?? prisma;

      return client.paymentOrder.create({
        data: {
          orderNumber: input.orderNumber ?? generateInvoiceNumber(canonicalInvoiceType),
          userId: input.userId,
          telegramUserId: input.telegramUserId,
          kind,
          invoiceType: canonicalInvoiceType,
          provider: input.provider ?? PaymentProvider.HELEKET,
          creditPackageId: input.creditPackageId ?? null,
          packageCodeSnapshot: input.packageCodeSnapshot ?? null,
          packageNameSnapshot: input.packageNameSnapshot ?? null,
          amountCents: input.amountCents,
          currency,
          expectedNetwork: input.expectedNetwork ?? null,
          creditsToGrant: expectedCredits,
          status: PaymentOrderStatus.PENDING,
          expiresAt: input.expiresAt ?? null,
          ...(input.metadataJson !== undefined ? { metadataJson: input.metadataJson } : {}),
        },
      });
    },

    findById(invoiceId: string): Promise<InvoiceRecord | null> {
      return prisma.paymentOrder.findUnique({ where: { id: invoiceId } });
    },

    findByIdForUser(invoiceId: string, userId: string): Promise<InvoiceRecord | null> {
      return prisma.paymentOrder.findFirst({ where: { id: invoiceId, userId } });
    },

    findByOrderNumber(orderNumber: string): Promise<InvoiceRecord | null> {
      return prisma.paymentOrder.findUnique({ where: { orderNumber } });
    },

    findByProviderInvoiceId(providerInvoiceId: string): Promise<InvoiceRecord | null> {
      return prisma.paymentOrder.findUnique({ where: { providerInvoiceId } });
    },

    findByIdWithFinancialLinks(invoiceId: string): Promise<InvoiceWithFinancialLinks | null> {
      return prisma.paymentOrder.findUnique({
        where: { id: invoiceId },
        include: {
          user: true,
          creditPackage: true,
          creditTransactions: { orderBy: { createdAt: 'asc' } },
          webhookEvents: { orderBy: { receivedAt: 'asc' } },
          lifetimeEntitlement: true,
          adminAuditLogs: { orderBy: { createdAt: 'asc' } },
        },
      });
    },

    async getAdminInvoiceOverviewMetrics(
      scope?: AdminInvoiceOverviewScope,
    ): Promise<AdminInvoiceOverviewMetrics> {
      const baseWhere = buildAdminInvoiceWhere(scope, false);
      const flaggedWhere: Prisma.PaymentOrderWhereInput =
        Object.keys(baseWhere).length === 0
          ? { requiresReview: true }
          : { AND: [baseWhere, { requiresReview: true }] };

      const [groupedRows, flaggedForReviewInvoices] = await Promise.all([
        prisma.paymentOrder.groupBy({
          by: ['status', 'invoiceType'],
          where: baseWhere,
          _count: { _all: true },
          _sum: { amountCents: true },
        }),
        prisma.paymentOrder.count({ where: flaggedWhere }),
      ]);

      let totalInvoices = 0;
      let paidInvoices = 0;
      let overpaidInvoices = 0;
      let pendingInvoices = 0;
      let expiredInvoices = 0;
      let failedInvoices = 0;
      let cancelledInvoices = 0;
      let underpaidInvoices = 0;
      let reviewRequiredInvoices = 0;
      let disputedOrReversedInvoices = 0;

      let creditPurchaseRevenueCents = 0;
      let creditPurchaseCount = 0;
      let lifetimePurchaseRevenueCents = 0;
      let lifetimePurchaseCount = 0;

      let pendingAmountCents = 0;
      let underpaidExpectedAmountCents = 0;
      let expiredAmountCents = 0;
      let failedAmountCents = 0;
      let cancelledAmountCents = 0;
      let reviewOrDisputedAmountCents = 0;

      for (const row of groupedRows) {
        const count = row._count._all;
        const amountCents = row._sum.amountCents ?? 0;
        totalInvoices += count;

        switch (row.status) {
          case PaymentOrderStatus.PAID:
            paidInvoices += count;
            if (row.invoiceType === InvoiceType.LIFETIME_PURCHASE) {
              lifetimePurchaseRevenueCents += amountCents;
              lifetimePurchaseCount += count;
            } else {
              creditPurchaseRevenueCents += amountCents;
              creditPurchaseCount += count;
            }
            break;
          case PaymentOrderStatus.OVERPAID:
            overpaidInvoices += count;
            if (row.invoiceType === InvoiceType.LIFETIME_PURCHASE) {
              lifetimePurchaseRevenueCents += amountCents;
              lifetimePurchaseCount += count;
            } else {
              creditPurchaseRevenueCents += amountCents;
              creditPurchaseCount += count;
            }
            break;
          case PaymentOrderStatus.PENDING:
          case PaymentOrderStatus.AWAITING_PAYMENT:
          case PaymentOrderStatus.VERIFYING:
            pendingInvoices += count;
            pendingAmountCents += amountCents;
            break;
          case PaymentOrderStatus.EXPIRED:
            expiredInvoices += count;
            expiredAmountCents += amountCents;
            break;
          case PaymentOrderStatus.FAILED:
            failedInvoices += count;
            failedAmountCents += amountCents;
            break;
          case PaymentOrderStatus.CANCELLED:
            cancelledInvoices += count;
            cancelledAmountCents += amountCents;
            break;
          case PaymentOrderStatus.UNDERPAID:
            underpaidInvoices += count;
            underpaidExpectedAmountCents += amountCents;
            break;
          case PaymentOrderStatus.REVIEW_REQUIRED:
            reviewRequiredInvoices += count;
            reviewOrDisputedAmountCents += amountCents;
            break;
          case PaymentOrderStatus.DISPUTED:
          case PaymentOrderStatus.REVERSED:
            disputedOrReversedInvoices += count;
            reviewOrDisputedAmountCents += amountCents;
            break;
        }
      }

      const verifiedPaidInvoices = paidInvoices + overpaidInvoices;
      const totalVerifiedRevenueCents = creditPurchaseRevenueCents + lifetimePurchaseRevenueCents;
      const totalVerifiedCount = creditPurchaseCount + lifetimePurchaseCount;
      const totalUnpaidNonRevenueAmountCents =
        pendingAmountCents +
        underpaidExpectedAmountCents +
        expiredAmountCents +
        failedAmountCents +
        cancelledAmountCents +
        reviewOrDisputedAmountCents;

      return {
        totalInvoices,
        paidInvoices,
        overpaidInvoices,
        verifiedPaidInvoices,
        pendingInvoices,
        expiredInvoices,
        failedInvoices,
        cancelledInvoices,
        underpaidInvoices,
        reviewRequiredInvoices,
        disputedOrReversedInvoices,
        flaggedForReviewInvoices,
        verifiedRevenue: {
          creditPurchaseRevenueCents,
          creditPurchaseCount,
          lifetimePurchaseRevenueCents,
          lifetimePurchaseCount,
          totalVerifiedRevenueCents,
          totalVerifiedCount,
          currency: 'USD',
        },
        nonRevenueAmounts: {
          pendingAmountCents,
          underpaidExpectedAmountCents,
          expiredAmountCents,
          failedAmountCents,
          cancelledAmountCents,
          reviewOrDisputedAmountCents,
          totalUnpaidNonRevenueAmountCents,
        },
      };
    },

    async searchAdminInvoices(query?: AdminInvoiceSearchQuery): Promise<AdminInvoiceSearchResult> {
      const pageSize = Math.min(25, Math.max(1, Math.floor(query?.pageSize ?? 6)));
      const requestedPage = Math.max(1, Math.floor(query?.page ?? 1));
      const where = buildAdminInvoiceWhere(query, true);

      const totalItems = await prisma.paymentOrder.count({ where });
      const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
      const boundedPage = Math.min(requestedPage, totalPages);

      const rows = await prisma.paymentOrder.findMany({
        where,
        include: {
          user: {
            select: {
              id: true,
              telegramUserId: true,
              username: true,
              firstName: true,
            },
          },
          creditPackage: {
            select: {
              code: true,
              name: true,
            },
          },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (boundedPage - 1) * pageSize,
        take: pageSize,
      });

      return {
        items: rows.map((row) => ({
          order: row,
          userId: row.user.id,
          userTelegramId: row.telegramUserId ?? row.user.telegramUserId,
          userUsername: row.user.username,
          userFirstName: row.user.firstName,
          packageCode: row.creditPackage?.code ?? row.packageCodeSnapshot,
          packageName: row.creditPackage?.name ?? row.packageNameSnapshot,
        })),
        page: boundedPage,
        pageSize,
        totalItems,
        totalPages,
        hasPreviousPage: boundedPage > 1,
        hasNextPage: boundedPage < totalPages,
      };
    },

    findAdminInvoiceDetails(
      lookup: AdminInvoiceDetailLookup,
    ): Promise<AdminInvoiceDetailRecord | null> {
      const where: Prisma.PaymentOrderWhereInput | null = lookup.invoiceId?.trim()
        ? { id: lookup.invoiceId.trim() }
        : lookup.orderNumber?.trim()
          ? { orderNumber: { equals: lookup.orderNumber.trim(), mode: 'insensitive' } }
          : lookup.providerInvoiceId?.trim()
            ? { providerInvoiceId: lookup.providerInvoiceId.trim() }
            : lookup.identifier?.trim()
              ? {
                  OR: [
                    { id: lookup.identifier.trim() },
                    { orderNumber: { equals: lookup.identifier.trim(), mode: 'insensitive' } },
                    { providerInvoiceId: lookup.identifier.trim() },
                  ],
                }
              : null;

      if (!where) {
        return Promise.resolve(null);
      }

      return prisma.paymentOrder.findFirst({
        where,
        include: {
          user: {
            include: {
              entitlement: {
                include: {
                  lifetimeBonusGrantTx: true,
                },
              },
            },
          },
          creditPackage: true,
          creditTransactions: { orderBy: { createdAt: 'asc' } },
          webhookEvents: { orderBy: { receivedAt: 'asc' } },
          lifetimeEntitlement: {
            include: {
              lifetimeBonusGrantTx: true,
            },
          },
          adminAuditLogs: { orderBy: { createdAt: 'desc' }, take: 20 },
        },
      });
    },

    listByUserId(userId: string, limit = 20): Promise<InvoiceRecord[]> {
      const bounded = Math.max(1, Math.min(limit, 100));
      return prisma.paymentOrder.findMany({
        where: { userId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: bounded,
      });
    },

    listOpenByUserId(userId: string, limit = 10): Promise<InvoiceRecord[]> {
      const bounded = Math.max(1, Math.min(limit, 50));
      return prisma.paymentOrder.findMany({
        where: {
          userId,
          status: { in: [...OPEN_STATUS_LIST] },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: bounded,
      });
    },

    attachProviderReference(input: AttachProviderInvoiceReferenceInput): Promise<InvoiceRecord> {
      return prisma.$transaction((tx) =>
        runTransitionInTx(tx, {
          invoiceId: input.invoiceId,
          toStatus: PaymentOrderStatus.AWAITING_PAYMENT,
          providerInvoiceId: input.providerInvoiceId,
          paymentUrl: input.paymentUrl,
          ...(input.providerStatus !== undefined ? { providerStatus: input.providerStatus } : {}),
          ...(input.providerNetwork !== undefined
            ? { providerNetwork: input.providerNetwork }
            : {}),
          ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        }),
      );
    },

    transitionStatus(
      input: TransitionInvoiceStatusInput,
      tx?: Prisma.TransactionClient,
    ): Promise<InvoiceRecord> {
      if (tx) {
        return runTransitionInTx(tx, input);
      }
      return prisma.$transaction((innerTx) => runTransitionInTx(innerTx, input));
    },

    cancelInvoiceForUser(
      invoiceId: string,
      userId: string,
      reason: string,
    ): Promise<InvoiceRecord> {
      return prisma.$transaction(async (tx) => {
        const existing = await tx.paymentOrder.findFirst({
          where: { id: invoiceId, userId },
        });
        if (!existing) {
          throw new NotFoundError(`Invoice ${invoiceId} not found`, 'INVOICE_NOT_FOUND');
        }
        if (!isOpenInvoiceStatus(existing.status)) {
          throw new ConflictError(
            `Invoice ${existing.orderNumber} in status ${existing.status} cannot be cancelled`,
            'INVOICE_NOT_CANCELLABLE',
          );
        }
        return runTransitionInTx(tx, {
          invoiceId: existing.id,
          toStatus: PaymentOrderStatus.CANCELLED,
          failureReason: reason.trim() || 'Cancelled by user',
        });
      });
    },

    async expireOverduePendingInvoices(now = new Date(), limit = 100): Promise<number> {
      const bounded = Math.max(1, Math.min(limit, 500));
      const overdue = await prisma.paymentOrder.findMany({
        where: {
          status: { in: [...OPEN_STATUS_LIST] },
          expiresAt: { lte: now },
        },
        select: { id: true },
        orderBy: { expiresAt: 'asc' },
        take: bounded,
      });

      let expiredCount = 0;
      for (const row of overdue) {
        const res = await prisma.paymentOrder.updateMany({
          where: {
            id: row.id,
            status: { in: [...OPEN_STATUS_LIST] },
            expiresAt: { lte: now },
          },
          data: {
            status: PaymentOrderStatus.EXPIRED,
            expiredAt: now,
            failureReason: 'Invoice expired past expiration timestamp',
          },
        });
        expiredCount += res.count;
      }
      return expiredCount;
    },
  };
}
