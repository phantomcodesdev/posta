import type { Logger } from 'pino';
import {
  DeliveryStatus,
  DestinationStatus,
  SourceStatus,
  type Source,
} from '../../generated/prisma/client.js';
import type {
  DeliveryDetailRecord,
  DeliveryHistoryFilter,
  DeliveryReportItem,
  DeliveryRepository,
  ManualRetryRejectionReason,
  MostRecentSuccessfulDelivery,
} from '../../repositories/delivery.repository.js';
import type { DestinationRepository } from '../../repositories/destination.repository.js';
import type { SourceRepository } from '../../repositories/source.repository.js';
import type { AbuseGuard } from '../../security/abuse-guard.js';
import type { TelegramPermissionVerifier } from '../../telegram/permissions.js';
import type { TelegramId } from '../../types/index.js';
import type { AccessControlService } from '../billing/access-control.service.js';
import type { EntitlementService } from '../billing/entitlement.service.js';
import type { DeliveryReceiptStore } from '../distribution/delivery-receipt.store.js';

export type UserDistributionState =
  | 'ACTIVE'
  | 'NO_SOURCE'
  | 'SOURCE_PERMISSION_ERROR'
  | 'NO_DESTINATIONS'
  | 'PAUSED'
  | 'PERMISSION_ERROR';

export interface RetryEligibility {
  readonly eligible: boolean;
  readonly reason?: ManualRetryRejectionReason | 'PERMISSION_CHECK_FAILED' | 'TELEGRAM_UNAVAILABLE';
  readonly userMessage?: string;
}

export interface DeliveryHistoryEntry extends DeliveryReportItem {
  readonly retryEligibility: RetryEligibility;
}

export interface PaginatedDeliveryHistory {
  readonly items: readonly DeliveryHistoryEntry[];
  readonly page: number;
  readonly pageSize: number;
  readonly totalCount: number;
  readonly totalPages: number;
  readonly hasPreviousPage: boolean;
  readonly hasNextPage: boolean;
  readonly filter: DeliveryHistoryFilter;
  readonly failedCount: number;
  readonly allCount: number;
}

export interface DeliveryDetailView extends DeliveryDetailRecord {
  readonly retryEligibility: RetryEligibility;
}

export interface UserDistributionStatistics {
  readonly activeSource: Source | null;
  readonly distributionState: UserDistributionState;
  readonly distributionStatusLabel: string;
  readonly totalPostsReceived: number;
  readonly totalPostsProcessed: number;
  readonly totalDeliveries: number;
  readonly successfulDeliveries: number;
  readonly failedDeliveries: number;
  readonly inProgressDeliveries: number;
  readonly uncertainDeliveries: number;
  readonly skippedOrCancelledDeliveries: number;
  readonly successRate: number | null;
  readonly totalDestinations: number;
  readonly activeDestinations: number;
  readonly pausedDestinations: number;
  readonly permissionErrorDestinations: number;
  readonly translationsPerformed: number;
  readonly mostRecentSuccessfulDelivery: MostRecentSuccessfulDelivery | null;
}

export type ManualRetryResult =
  | {
      readonly ok: true;
      readonly deliveryId: string;
      readonly queuedStage: 'delivery' | 'translation';
      readonly destinationTitle: string;
      readonly targetLanguage: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        | ManualRetryRejectionReason
        | 'PERMISSION_CHECK_FAILED'
        | 'USER_NOT_CHANNEL_ADMIN'
        | 'TELEGRAM_UNAVAILABLE'
        | 'CACHED_RECEIPT_EXISTS'
        | 'RATE_LIMIT_EXCEEDED'
        | 'ACCOUNT_SUSPENDED'
        | 'PAYMENT_REQUIRED'
        | 'INSUFFICIENT_CREDITS';
      readonly userMessage: string;
    };

export interface RetryFailedDeliveryOptions {
  readonly actorTelegramUserId?: TelegramId;
}

export interface UserReportingService {
  getDeliveryHistoryPage(
    userId: string,
    options?: {
      readonly page?: number;
      readonly pageSize?: number;
      readonly filter?: DeliveryHistoryFilter;
    },
  ): Promise<PaginatedDeliveryHistory>;
  getUserStatistics(userId: string): Promise<UserDistributionStatistics>;
  getDeliveryDetails(userId: string, deliveryId: string): Promise<DeliveryDetailView | null>;
  retryFailedDelivery(
    userId: string,
    deliveryId: string,
    options?: RetryFailedDeliveryOptions,
  ): Promise<ManualRetryResult>;
}

export interface CreateUserReportingServiceDeps {
  readonly deliveries: DeliveryRepository;
  readonly sources: SourceRepository;
  readonly destinations: DestinationRepository;
  readonly permissionVerifier?: TelegramPermissionVerifier;
  readonly deliveryReceiptStore?: DeliveryReceiptStore;
  readonly entitlementService?: EntitlementService;
  readonly accessControlService?: AccessControlService;
  readonly abuseGuard?: AbuseGuard;
  readonly onOutboxEnqueued?: () => void;
  readonly logger: Logger;
}

const DEFAULT_HISTORY_PAGE_SIZE = 5;

export function evaluateDeliveryRetryEligibility(
  item: Pick<DeliveryReportItem, 'status' | 'telegramDestinationMessageId' | 'destination'> & {
    readonly incomingMessage?: Pick<DeliveryReportItem['incomingMessage'], 'contentPurgedAt'>;
  },
): RetryEligibility {
  if (item.status === DeliveryStatus.DELIVERED || item.telegramDestinationMessageId !== null) {
    return {
      eligible: false,
      reason: 'ALREADY_DELIVERED',
      userMessage:
        'This post was already delivered to the destination channel and will not be sent again.',
    };
  }

  if (item.status === DeliveryStatus.UNCERTAIN) {
    return {
      eligible: false,
      reason: 'DELIVERY_UNCERTAIN',
      userMessage:
        'This delivery ended in an uncertain state after send started. Manual retry is disabled to prevent duplicate posting.',
    };
  }

  if (
    item.status === DeliveryStatus.PENDING ||
    item.status === DeliveryStatus.QUEUED ||
    item.status === DeliveryStatus.DELIVERING ||
    item.status === DeliveryStatus.RETRYING
  ) {
    return {
      eligible: false,
      reason: 'ALREADY_IN_PROGRESS',
      userMessage: 'This delivery is already queued or currently in progress.',
    };
  }

  if (item.status !== DeliveryStatus.FAILED) {
    return {
      eligible: false,
      reason: 'NOT_RETRYABLE_STATUS',
      userMessage: `Deliveries with status ${item.status} cannot be retried.`,
    };
  }

  if (item.incomingMessage?.contentPurgedAt) {
    return {
      eligible: false,
      reason: 'CONTENT_EXPIRED',
      userMessage:
        'This message exceeded the 24-hour data retention period and its temporary content has been permanently deleted.',
    };
  }

  if (item.destination.status === DestinationStatus.PAUSED) {
    return {
      eligible: false,
      reason: 'DESTINATION_PAUSED',
      userMessage:
        'This destination channel is currently paused. Resume it in My Destinations before retrying.',
    };
  }

  if (item.destination.status === DestinationStatus.REMOVED) {
    return {
      eligible: false,
      reason: 'DESTINATION_INACTIVE',
      userMessage: 'This destination channel has been removed and can no longer receive posts.',
    };
  }

  if (item.destination.status !== DestinationStatus.ACTIVE || !item.destination.botCanPost) {
    return {
      eligible: false,
      reason: 'PERMISSION_MISSING',
      userMessage:
        'Bot posting permissions are missing or unverified for this destination. Restore "Post Messages" access and recheck permissions first.',
    };
  }

  return { eligible: true };
}

function mapRejectionReasonToMessage(reason: ManualRetryRejectionReason): string {
  switch (reason) {
    case 'NOT_FOUND':
      return 'That delivery record was not found in your account.';
    case 'USER_INACTIVE':
      return 'Your account is currently inactive. Distribution retries are disabled.';
    case 'ALREADY_DELIVERED':
    case 'DUPLICATE_MAPPING_EXISTS':
      return 'This post was already delivered to the destination channel and will not be sent again.';
    case 'DELIVERY_UNCERTAIN':
      return 'This delivery ended in an uncertain state after send started. Manual retry is blocked to prevent duplicate posting.';
    case 'ALREADY_IN_PROGRESS':
      return 'This delivery is already queued or currently being processed.';
    case 'NOT_RETRYABLE_STATUS':
      return 'This delivery is not eligible for manual retry.';
    case 'DESTINATION_PAUSED':
      return 'This destination channel is currently paused. Resume it before retrying.';
    case 'DESTINATION_INACTIVE':
      return 'This destination channel is no longer active in your account.';
    case 'PERMISSION_MISSING':
      return 'This bot does not have verified posting permissions in the destination channel. Restore "Post Messages" permission and recheck permissions first.';
    case 'CONTENT_EXPIRED':
      return 'This message exceeded the 24-hour data retention period and its temporary content has been permanently deleted.';
  }
}

function resolveDistributionState(params: {
  readonly activeSource: Source | null;
  readonly totalDestinations: number;
  readonly activeDestinations: number;
  readonly pausedDestinations: number;
  readonly permissionErrorDestinations: number;
}): { readonly state: UserDistributionState; readonly label: string } {
  if (!params.activeSource) {
    return { state: 'NO_SOURCE', label: 'Inactive (no source channel connected)' };
  }

  if (params.activeSource.status === SourceStatus.PERMISSION_ERROR) {
    return {
      state: 'SOURCE_PERMISSION_ERROR',
      label: 'Action Required (source channel permission error)',
    };
  }

  if (params.totalDestinations === 0) {
    return { state: 'NO_DESTINATIONS', label: 'Waiting (no destination channels added)' };
  }

  if (params.activeDestinations > 0) {
    return {
      state: 'ACTIVE',
      label: `Active (${params.activeDestinations} destination${params.activeDestinations === 1 ? '' : 's'} receiving posts)`,
    };
  }

  if (params.pausedDestinations > 0 && params.permissionErrorDestinations === 0) {
    return { state: 'PAUSED', label: 'Paused (all destinations paused)' };
  }

  if (params.permissionErrorDestinations > 0) {
    return {
      state: 'PERMISSION_ERROR',
      label: 'Action Required (destination permission error)',
    };
  }

  return { state: 'PAUSED', label: 'Inactive (no active destinations)' };
}

export function createUserReportingService(
  deps: CreateUserReportingServiceDeps,
): UserReportingService {
  const {
    deliveries,
    sources,
    destinations,
    permissionVerifier,
    deliveryReceiptStore,
    entitlementService,
    accessControlService,
    abuseGuard,
    onOutboxEnqueued,
    logger,
  } = deps;

  return {
    async getDeliveryHistoryPage(
      userId: string,
      options: {
        readonly page?: number;
        readonly pageSize?: number;
        readonly filter?: DeliveryHistoryFilter;
      } = {},
    ): Promise<PaginatedDeliveryHistory> {
      await accessControlService?.assertBotFeatureAccess(userId, 'reporting_delivery_history');
      const pageResult = await deliveries.listPaginatedHistoryForUser({
        userId,
        page: options.page ?? 1,
        pageSize: options.pageSize ?? DEFAULT_HISTORY_PAGE_SIZE,
        filter: options.filter ?? 'all',
      });

      return {
        ...pageResult,
        items: pageResult.items.map((item) => ({
          ...item,
          retryEligibility: evaluateDeliveryRetryEligibility(item),
        })),
      };
    },

    async getUserStatistics(userId: string): Promise<UserDistributionStatistics> {
      await accessControlService?.assertBotFeatureAccess(userId, 'reporting_statistics');
      const [activeSource, userDestinations, rawStats] = await Promise.all([
        sources.findActiveByUserId(userId),
        destinations.listByUserId(userId),
        deliveries.getUserStatistics(userId),
      ]);

      let activeDestinations = 0;
      let pausedDestinations = 0;
      let permissionErrorDestinations = 0;

      for (const dest of userDestinations) {
        if (dest.status === DestinationStatus.ACTIVE) {
          activeDestinations += 1;
        } else if (dest.status === DestinationStatus.PAUSED) {
          pausedDestinations += 1;
        } else if (dest.status === DestinationStatus.PERMISSION_ERROR) {
          permissionErrorDestinations += 1;
        }
      }

      const { state, label } = resolveDistributionState({
        activeSource,
        totalDestinations: userDestinations.length,
        activeDestinations,
        pausedDestinations,
        permissionErrorDestinations,
      });

      const finalizedCount = rawStats.successfulDeliveries + rawStats.failedDeliveries;
      const successRate =
        finalizedCount > 0
          ? Math.round((rawStats.successfulDeliveries / finalizedCount) * 10_000) / 10_000
          : null;

      return {
        activeSource,
        distributionState: state,
        distributionStatusLabel: label,
        totalPostsReceived: rawStats.totalPostsReceived,
        totalPostsProcessed: rawStats.totalPostsProcessed,
        totalDeliveries: rawStats.totalDeliveries,
        successfulDeliveries: rawStats.successfulDeliveries,
        failedDeliveries: rawStats.failedDeliveries,
        inProgressDeliveries: rawStats.inProgressDeliveries,
        uncertainDeliveries: rawStats.uncertainDeliveries,
        skippedOrCancelledDeliveries: rawStats.skippedOrCancelledDeliveries,
        successRate,
        totalDestinations: userDestinations.length,
        activeDestinations,
        pausedDestinations,
        permissionErrorDestinations,
        translationsPerformed: rawStats.translationsPerformed,
        mostRecentSuccessfulDelivery: rawStats.mostRecentSuccessfulDelivery,
      };
    },

    async getDeliveryDetails(
      userId: string,
      deliveryId: string,
    ): Promise<DeliveryDetailView | null> {
      await accessControlService?.assertBotFeatureAccess(userId, 'reporting_delivery_details');
      const record = await deliveries.findDetailedDeliveryForUser(deliveryId, userId);
      if (!record) {
        return null;
      }

      return {
        ...record,
        retryEligibility: evaluateDeliveryRetryEligibility(record),
      };
    },

    async retryFailedDelivery(
      userId: string,
      deliveryId: string,
      options?: RetryFailedDeliveryOptions,
    ): Promise<ManualRetryResult> {
      // 0. Centralized mandatory payment / suspension gate before rate-limit or record lookups.
      if (accessControlService) {
        const access = await accessControlService.evaluateBotAccess(userId);
        if (!access.allowed) {
          return {
            ok: false,
            reason:
              access.reason === 'ACCOUNT_SUSPENDED' ? 'ACCOUNT_SUSPENDED' : 'PAYMENT_REQUIRED',
            userMessage: access.userMessage,
          };
        }
      }

      // 0b. Per-user abuse rate limit on manual retries before touching Telegram API or queue.
      if (abuseGuard) {
        const limitDecision = await abuseGuard.checkManualRetryLimit(userId);
        if (!limitDecision.allowed) {
          const waitSec = Math.max(1, Math.ceil(limitDecision.retryAfterMs / 1_000));
          logger.warn(
            { component: 'user-reporting', userId, retryAfterMs: limitDecision.retryAfterMs },
            'Blocked excessive manual retry requests for user',
          );
          return {
            ok: false,
            reason: 'RATE_LIMIT_EXCEEDED',
            userMessage: `Too many manual retry requests. Please wait ${waitSec} seconds before retrying again.`,
          };
        }
      }

      // 1. Strictly verify ownership and read current delivery + destination state.
      const detail = await deliveries.findDetailedDeliveryForUser(deliveryId, userId);
      if (!detail) {
        return {
          ok: false,
          reason: 'NOT_FOUND',
          userMessage: mapRejectionReasonToMessage('NOT_FOUND'),
        };
      }

      // 1b. Centralized entitlement & credit verification (cannot be bypassed by forging retry callbacks).
      if (entitlementService) {
        const eligibilityCheck = await entitlementService.checkDistributionEligibility({
          userId,
          destinationId: detail.destination.id,
          deliveryId: detail.id,
        });
        if (!eligibilityCheck.eligible) {
          const mappedReason =
            eligibilityCheck.reason === 'ACCOUNT_SUSPENDED'
              ? 'ACCOUNT_SUSPENDED'
              : eligibilityCheck.reason === 'PAYMENT_REQUIRED'
                ? 'PAYMENT_REQUIRED'
                : eligibilityCheck.reason === 'INSUFFICIENT_CREDITS'
                  ? 'INSUFFICIENT_CREDITS'
                  : eligibilityCheck.reason === 'DESTINATION_NOT_OWNED'
                    ? 'NOT_FOUND'
                    : 'DESTINATION_INACTIVE';
          return {
            ok: false,
            reason: mappedReason,
            userMessage: eligibilityCheck.userMessage,
          };
        }
      }

      // 2. Verify eligibility & anti-duplication preconditions.
      const eligibility = evaluateDeliveryRetryEligibility(detail);
      if (!eligibility.eligible) {
        const reason = eligibility.reason ?? 'NOT_RETRYABLE_STATUS';
        return {
          ok: false,
          reason,
          userMessage:
            eligibility.userMessage ??
            (reason === 'PERMISSION_CHECK_FAILED' || reason === 'TELEGRAM_UNAVAILABLE'
              ? 'Unable to verify destination permissions right now.'
              : mapRejectionReasonToMessage(reason)),
        };
      }

      // 3. Check Redis post-send receipt store to guarantee we never re-send a post that succeeded right before a crash.
      if (deliveryReceiptStore) {
        const cachedReceipt = await deliveryReceiptStore.get(detail.id).catch(() => null);
        if (cachedReceipt) {
          logger.warn(
            { component: 'user-reporting', userId, deliveryId: detail.id },
            'Blocked manual retry because a post-send Telegram receipt is cached in Redis',
          );
          return {
            ok: false,
            reason: 'CACHED_RECEIPT_EXISTS',
            userMessage:
              'A recent delivery receipt already exists for this post. It is being reconciled automatically and will not be sent again.',
          };
        }
      }

      // 4. Live Telegram permission & caller admin verification on the destination before enqueuing retry.
      if (permissionVerifier) {
        const verification = await permissionVerifier.verifyDestinationChannelAccess(
          detail.destination.telegramChannelId,
          options?.actorTelegramUserId
            ? { actorTelegramUserId: options.actorTelegramUserId }
            : undefined,
        );

        if (!verification.ok) {
          if (verification.reason === 'TELEGRAM_UNAVAILABLE') {
            return {
              ok: false,
              reason: 'TELEGRAM_UNAVAILABLE',
              userMessage: verification.userMessage,
            };
          }

          if (verification.reason === 'USER_NOT_CHANNEL_ADMIN') {
            return {
              ok: false,
              reason: 'USER_NOT_CHANNEL_ADMIN',
              userMessage: verification.userMessage,
            };
          }

          // Permissions were revoked or bot was removed -> persist accurate destination status.
          await destinations
            .updateStatusForUser(
              detail.destination.id,
              userId,
              DestinationStatus.PERMISSION_ERROR,
              false,
            )
            .catch(() => undefined);

          logger.warn(
            {
              component: 'user-reporting',
              userId,
              deliveryId: detail.id,
              destinationId: detail.destination.id,
              reason: verification.reason,
            },
            'Blocked manual retry after live destination permission verification failed',
          );

          return {
            ok: false,
            reason: 'PERMISSION_CHECK_FAILED',
            userMessage: verification.userMessage,
          };
        }
      }

      // 5. Atomically reserve 1 delivery credit BEFORE re-queuing manual retry (Phase 9 Section 2/4).
      let acquiredNewReservation = false;
      if (entitlementService) {
        const reservation = await entitlementService.reserveDeliveryCredit({
          userId,
          deliveryId: detail.id,
        });
        if (!reservation.ok) {
          return {
            ok: false,
            reason: reservation.reason,
            userMessage: reservation.userMessage,
          };
        }
        acquiredNewReservation = !reservation.exempted && !reservation.alreadyReserved;
      }

      // 6. Atomically row-lock, re-verify state + mapping absence, reset FAILED -> PENDING, and write OutboxEvent.
      const prepared = await deliveries.prepareManualRetryForUser({
        deliveryId: detail.id,
        userId,
      });

      if (!prepared.ok) {
        if (acquiredNewReservation && entitlementService) {
          await entitlementService
            .releaseDeliveryCreditReservation({
              userId,
              deliveryId: detail.id,
              reason: `MANUAL_RETRY_REJECTED_${prepared.reason}`,
              notifyUser: false,
            })
            .catch(() => undefined);
        }
        return {
          ok: false,
          reason: prepared.reason,
          userMessage: mapRejectionReasonToMessage(prepared.reason),
        };
      }

      try {
        onOutboxEnqueued?.();
      } catch {
        // Best-effort nudge; outbox polling guarantees eventual dispatch.
      }

      logger.info(
        {
          component: 'user-reporting',
          userId,
          deliveryId: prepared.deliveryId,
          queuedStage: prepared.queuedStage,
          targetLanguage: prepared.targetLanguage,
        },
        'Queued user-initiated manual retry for failed delivery',
      );

      return prepared;
    },
  };
}
