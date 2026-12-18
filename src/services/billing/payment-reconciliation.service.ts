import type { Logger } from 'pino';
import type { PaymentProviderAdapter } from '../../billing/payment-provider.js';
import { PaymentOrderStatus, type PrismaClient } from '../../generated/prisma/client.js';
import type { LifecycleService } from '../../types/index.js';
import { ConflictError, NotFoundError } from '../../utils/errors.js';
import { sanitizeErrorForLog } from '../../utils/redact.js';
import {
  OPEN_PAYMENT_ORDER_STATUSES,
  type BillingService,
  type PaymentSettlementResult,
  type ReverifyOrderOptions,
} from './billing.service.js';

export interface PaymentReconciliationSummary {
  readonly checked: number;
  readonly settled: number;
  readonly updatedNonPaid: number;
  readonly expiredLocally: number;
  readonly flaggedForReview: number;
  readonly duplicatesIgnored: number;
  readonly rejected: number;
  readonly errors: number;
}

export interface PaymentReconciliationQueueStatus {
  readonly awaitingReconciliation: number;
  readonly pendingCount: number;
  readonly awaitingPaymentCount: number;
  readonly verifyingCount: number;
  readonly underpaidCount: number;
  readonly overdueOpenCount: number;
  readonly reviewRequiredCount: number;
  readonly recentRejectedOrFlaggedWebhookEvents: number;
}

export interface PaymentReconciliationService extends LifecycleService {
  isRunning(): boolean;
  reconcilePendingOrdersOnce(): Promise<PaymentReconciliationSummary>;
  reconcileOrder(
    orderNumber: string,
    options?: ReverifyOrderOptions,
  ): Promise<PaymentSettlementResult>;
  requestWebhookResend(orderNumber: string): Promise<void>;
  getReconciliationQueueStatus(): Promise<PaymentReconciliationQueueStatus>;
}

export interface CreatePaymentReconciliationServiceDeps {
  readonly prisma: PrismaClient;
  readonly billingService: BillingService;
  readonly paymentProvider: PaymentProviderAdapter;
  readonly logger: Logger;
  readonly enabled?: boolean;
  readonly intervalMs?: number;
  readonly batchSize?: number;
  readonly requestDelayMs?: number;
  readonly maxOrderAgeHours?: number;
  readonly now?: () => Date;
}

const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_REQUEST_DELAY_MS = 250;
const DEFAULT_MAX_ORDER_AGE_HOURS = 48;

async function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) {
    return;
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

/**
 * Controlled background payment reconciler that polls pending Heleket invoices via
 * `POST /v1/payment/info` to recover missed webhook notifications, expire stale
 * unpaid orders, and keep local records accurate while respecting provider rate limits.
 *
 * All settlements delegate strictly to `billingService.reverifyOrderWithProvider(..., 'reconciliation')`,
 * preserving atomic idempotency (never double-granting lifetime access or credits).
 */
export function createPaymentReconciliationService(
  deps: CreatePaymentReconciliationServiceDeps,
): PaymentReconciliationService {
  const { prisma, billingService, paymentProvider, logger } = deps;
  const enabled = deps.enabled ?? true;
  const intervalMs = Math.max(5_000, deps.intervalMs ?? DEFAULT_INTERVAL_MS);
  const batchSize = Math.min(100, Math.max(1, Math.floor(deps.batchSize ?? DEFAULT_BATCH_SIZE)));
  const requestDelayMs = Math.max(0, deps.requestDelayMs ?? DEFAULT_REQUEST_DELAY_MS);
  const maxOrderAgeMs =
    Math.max(1, deps.maxOrderAgeHours ?? DEFAULT_MAX_ORDER_AGE_HOURS) * 3_600_000;
  const nowFn = deps.now ?? (() => new Date());

  let running = false;
  let inFlight = false;
  let pollTimer: NodeJS.Timeout | null = null;

  const reconcilePendingOrdersOnce = async (): Promise<PaymentReconciliationSummary> => {
    if (inFlight) {
      return {
        checked: 0,
        settled: 0,
        updatedNonPaid: 0,
        expiredLocally: 0,
        flaggedForReview: 0,
        duplicatesIgnored: 0,
        rejected: 0,
        errors: 0,
      };
    }

    inFlight = true;
    let checked = 0;
    let settled = 0;
    let updatedNonPaid = 0;
    let expiredLocally = 0;
    let flaggedForReview = 0;
    let duplicatesIgnored = 0;
    let rejected = 0;
    let errors = 0;

    try {
      const now = nowFn();
      const lookbackSince = new Date(now.getTime() - maxOrderAgeMs);

      const candidates = await prisma.paymentOrder.findMany({
        where: {
          status: { in: [...OPEN_PAYMENT_ORDER_STATUSES] },
          createdAt: { gte: lookbackSince },
        },
        orderBy: [{ lastReconciledAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }],
        take: batchSize,
      });

      for (let i = 0; i < candidates.length; i += 1) {
        const order = candidates[i];
        if (!order) continue;

        // If an invoice was never created on the provider (no providerInvoiceId) and has timed out,
        // expire it locally without spending a provider API request.
        if (!order.providerInvoiceId) {
          const isPastExpiry =
            (order.expiresAt && now.getTime() >= order.expiresAt.getTime()) ||
            now.getTime() - order.createdAt.getTime() >= 3_600_000;
          if (isPastExpiry) {
            await prisma.paymentOrder.updateMany({
              where: {
                id: order.id,
                status: { in: [...OPEN_PAYMENT_ORDER_STATUSES] },
              },
              data: {
                status: PaymentOrderStatus.EXPIRED,
                expiredAt: now,
                lastReconciledAt: now,
                failureReason: 'Invoice expired before provider invoice reference was assigned',
              },
            });
            expiredLocally += 1;
          }
          continue;
        }

        if (!paymentProvider.isConfigured()) {
          continue;
        }

        checked += 1;
        try {
          const outcome = await billingService.reverifyOrderWithProvider(
            order.orderNumber,
            'reconciliation',
          );

          switch (outcome.status) {
            case 'settled':
              settled += 1;
              break;
            case 'updated_non_paid':
              updatedNonPaid += 1;
              break;
            case 'flagged_for_review':
              flaggedForReview += 1;
              break;
            case 'duplicate_ignored':
              duplicatesIgnored += 1;
              break;
            case 'rejected':
              rejected += 1;
              logger.warn(
                {
                  component: 'payment-reconciliation',
                  orderNumber: order.orderNumber,
                  reason: outcome.reason,
                  detail: outcome.detail,
                },
                'Payment reconciliation response failed order verification',
              );
              break;
          }
        } catch (error) {
          errors += 1;
          await prisma.paymentOrder
            .update({
              where: { id: order.id },
              data: { lastReconciledAt: now },
            })
            .catch(() => undefined);
          logger.warn(
            {
              component: 'payment-reconciliation',
              orderNumber: order.orderNumber,
              err: sanitizeErrorForLog(error),
            },
            'Failed to reconcile pending payment order with Heleket',
          );
        }

        if (i < candidates.length - 1 && requestDelayMs > 0) {
          await sleepMs(requestDelayMs);
        }
      }

      if (checked > 0 || expiredLocally > 0) {
        logger.info(
          {
            component: 'payment-reconciliation',
            checked,
            settled,
            updatedNonPaid,
            expiredLocally,
            flaggedForReview,
            duplicatesIgnored,
            rejected,
            errors,
          },
          'Completed pending payment reconciliation sweep',
        );
      }

      return {
        checked,
        settled,
        updatedNonPaid,
        expiredLocally,
        flaggedForReview,
        duplicatesIgnored,
        rejected,
        errors,
      };
    } finally {
      inFlight = false;
    }
  };

  const scheduleNext = (): void => {
    if (!running) {
      return;
    }
    pollTimer = setTimeout(() => {
      void reconcilePendingOrdersOnce()
        .catch((error: unknown) => {
          logger.error(
            { component: 'payment-reconciliation', err: sanitizeErrorForLog(error) },
            'Unhandled error in background payment reconciliation sweep',
          );
        })
        .finally(() => {
          scheduleNext();
        });
    }, intervalMs);
    pollTimer.unref();
  };

  return {
    name: 'payment-reconciliation',

    isRunning(): boolean {
      return running;
    },

    reconcilePendingOrdersOnce,

    reconcileOrder(
      orderNumber: string,
      options?: ReverifyOrderOptions,
    ): Promise<PaymentSettlementResult> {
      return billingService.reverifyOrderWithProvider(orderNumber, 'reconciliation', options);
    },

    async requestWebhookResend(orderNumber: string): Promise<void> {
      const order = await prisma.paymentOrder.findUnique({ where: { orderNumber } });
      if (!order) {
        throw new NotFoundError(
          `Payment order ${orderNumber} not found`,
          'PAYMENT_ORDER_NOT_FOUND',
        );
      }
      if (!order.providerInvoiceId) {
        throw new ConflictError(
          `Payment order ${orderNumber} has no Heleket invoice UUID yet`,
          'INVALID_PAYMENT_ORDER',
        );
      }
      await paymentProvider.resendWebhook({
        providerInvoiceId: order.providerInvoiceId,
        orderNumber: order.orderNumber,
      });
      logger.info(
        {
          component: 'payment-reconciliation',
          orderId: order.id,
          orderNumber: order.orderNumber,
          providerInvoiceId: order.providerInvoiceId,
        },
        'Requested Heleket webhook redelivery via POST /v1/payment/resend',
      );
    },

    async getReconciliationQueueStatus(): Promise<PaymentReconciliationQueueStatus> {
      const now = nowFn();
      const lookbackSince = new Date(now.getTime() - maxOrderAgeMs);

      const [groupedOpen, overdueOpenCount, reviewRequiredCount, recentRejectedOrFlagged] =
        await Promise.all([
          prisma.paymentOrder.groupBy({
            by: ['status'],
            where: {
              status: { in: [...OPEN_PAYMENT_ORDER_STATUSES] },
              createdAt: { gte: lookbackSince },
            },
            _count: { _all: true },
          }),
          prisma.paymentOrder.count({
            where: {
              status: { in: [...OPEN_PAYMENT_ORDER_STATUSES] },
              expiresAt: { lte: now },
            },
          }),
          prisma.paymentOrder.count({
            where: {
              OR: [{ status: PaymentOrderStatus.REVIEW_REQUIRED }, { requiresReview: true }],
            },
          }),
          prisma.paymentWebhookEvent.count({
            where: {
              receivedAt: { gte: lookbackSince },
              OR: [
                { outcome: { startsWith: 'rejected_' } },
                { outcome: { startsWith: 'flagged_' } },
              ],
            },
          }),
        ]);

      const counts = new Map<PaymentOrderStatus, number>();
      for (const row of groupedOpen) {
        counts.set(row.status, row._count._all);
      }
      const pendingCount = counts.get(PaymentOrderStatus.PENDING) ?? 0;
      const awaitingPaymentCount = counts.get(PaymentOrderStatus.AWAITING_PAYMENT) ?? 0;
      const verifyingCount = counts.get(PaymentOrderStatus.VERIFYING) ?? 0;
      const underpaidCount = counts.get(PaymentOrderStatus.UNDERPAID) ?? 0;

      return {
        awaitingReconciliation:
          pendingCount + awaitingPaymentCount + verifyingCount + underpaidCount,
        pendingCount,
        awaitingPaymentCount,
        verifyingCount,
        underpaidCount,
        overdueOpenCount,
        reviewRequiredCount,
        recentRejectedOrFlaggedWebhookEvents: recentRejectedOrFlagged,
      };
    },

    start(): Promise<void> {
      if (running) {
        return Promise.resolve();
      }
      if (!enabled) {
        logger.info(
          { component: 'payment-reconciliation' },
          'Background payment reconciliation is disabled by configuration',
        );
        return Promise.resolve();
      }
      running = true;
      logger.info(
        {
          component: 'payment-reconciliation',
          intervalMs,
          batchSize,
          requestDelayMs,
          providerConfigured: paymentProvider.isConfigured(),
        },
        'Started background Heleket payment reconciliation service',
      );
      scheduleNext();
      return Promise.resolve();
    },

    stop(): Promise<void> {
      running = false;
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      return Promise.resolve();
    },
  };
}
