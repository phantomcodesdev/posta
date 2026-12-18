import {
  DeliveryStatus,
  DestinationStatus,
  type Destination,
  type Source,
  type UserSettings,
} from '../../generated/prisma/client.js';
import type {
  DeliveryHistoryItem,
  DeliveryRepository,
} from '../../repositories/delivery.repository.js';
import {
  paginateDestinationList,
  type DestinationListPageQuery,
  type DestinationRepository,
  type PaginatedDestinations,
} from '../../repositories/destination.repository.js';
import type { SourceRepository } from '../../repositories/source.repository.js';
import type { UserRepository } from '../../repositories/user.repository.js';
import type { TelegramPermissionVerifier } from '../../telegram/permissions.js';
import type { TelegramId } from '../../types/index.js';
import type { AccessControlService } from '../billing/access-control.service.js';
import type { EntitlementService } from '../billing/entitlement.service.js';

export interface DistributionStatusSummary {
  readonly activeSource: Source | null;
  readonly totalDestinations: number;
  readonly activeDestinations: number;
  readonly pausedDestinations: number;
  readonly permissionErrorDestinations: number;
  readonly recentDeliveriesCount: number;
  readonly recentDeliveredCount: number;
  readonly recentFailedCount: number;
}

export interface LanguageSettingsOverview {
  readonly settings: UserSettings | null;
  readonly destinations: readonly Destination[];
}

export interface PaginatedLanguageSettingsOverview {
  readonly settings: UserSettings | null;
  readonly destinations: PaginatedDestinations;
}

export interface BulkDestinationStatusResult {
  readonly updatedCount: number;
  readonly totalDestinations: number;
}

export interface UserDashboardService {
  getActiveSource(userId: string): Promise<Source | null>;
  listDestinations(userId: string): Promise<Destination[]>;
  listDestinationsPage?(
    userId: string,
    query?: DestinationListPageQuery,
  ): Promise<PaginatedDestinations>;
  getLanguageSettings(userId: string): Promise<LanguageSettingsOverview>;
  getLanguageSettingsPage?(
    userId: string,
    query?: DestinationListPageQuery,
  ): Promise<PaginatedLanguageSettingsOverview>;
  getDistributionStatus(userId: string): Promise<DistributionStatusSummary>;
  getActiveDestinationCount?(userId: string): Promise<number>;
  getDeliveryHistory(userId: string, limit?: number): Promise<DeliveryHistoryItem[]>;
  pauseDistribution(userId: string): Promise<BulkDestinationStatusResult>;
  resumeDistribution(
    userId: string,
    actorTelegramUserId?: TelegramId,
  ): Promise<BulkDestinationStatusResult>;
}

export interface DashboardServiceDependencies {
  readonly users: UserRepository;
  readonly sources: SourceRepository;
  readonly destinations: DestinationRepository;
  readonly deliveries: DeliveryRepository;
  readonly permissionVerifier?: TelegramPermissionVerifier;
  readonly accessControlService?: AccessControlService;
  readonly entitlementService?: EntitlementService;
}

export function createUserDashboardService(
  deps: DashboardServiceDependencies,
): UserDashboardService {
  return {
    async getActiveSource(userId: string): Promise<Source | null> {
      await deps.accessControlService?.assertBotFeatureAccess(userId, 'dashboard_source');
      return deps.sources.findActiveByUserId(userId);
    },

    async listDestinations(userId: string): Promise<Destination[]> {
      await deps.accessControlService?.assertBotFeatureAccess(userId, 'dashboard_destinations');
      return deps.destinations.listByUserId(userId);
    },

    async listDestinationsPage(
      userId: string,
      query?: DestinationListPageQuery,
    ): Promise<PaginatedDestinations> {
      await deps.accessControlService?.assertBotFeatureAccess(userId, 'dashboard_destinations');
      if (deps.destinations.listPageByUserId) {
        return deps.destinations.listPageByUserId(userId, query);
      }
      const all = await deps.destinations.listByUserId(userId);
      return paginateDestinationList(all, query);
    },

    async getLanguageSettings(userId: string): Promise<LanguageSettingsOverview> {
      await deps.accessControlService?.assertBotFeatureAccess(userId, 'dashboard_languages');
      const [settings, destinations] = await Promise.all([
        deps.users.getSettings(userId),
        deps.destinations.listByUserId(userId),
      ]);
      return { settings, destinations };
    },

    async getLanguageSettingsPage(
      userId: string,
      query?: DestinationListPageQuery,
    ): Promise<PaginatedLanguageSettingsOverview> {
      await deps.accessControlService?.assertBotFeatureAccess(userId, 'dashboard_languages');
      const [settings, destinations] = await Promise.all([
        deps.users.getSettings(userId),
        deps.destinations.listPageByUserId
          ? deps.destinations.listPageByUserId(userId, query)
          : deps.destinations
              .listByUserId(userId)
              .then((all) => paginateDestinationList(all, query)),
      ]);
      return { settings, destinations };
    },

    async getDistributionStatus(userId: string): Promise<DistributionStatusSummary> {
      await deps.accessControlService?.assertBotFeatureAccess(userId, 'dashboard_status');
      const [activeSource, destinations, recentDeliveries] = await Promise.all([
        deps.sources.findActiveByUserId(userId),
        deps.destinations.listByUserId(userId),
        deps.deliveries.listHistoryForUser(userId, 20),
      ]);

      let activeDestinations = 0;
      let pausedDestinations = 0;
      let permissionErrorDestinations = 0;

      for (const destination of destinations) {
        if (destination.status === DestinationStatus.ACTIVE) {
          activeDestinations += 1;
        } else if (destination.status === DestinationStatus.PAUSED) {
          pausedDestinations += 1;
        } else if (destination.status === DestinationStatus.PERMISSION_ERROR) {
          permissionErrorDestinations += 1;
        }
      }

      let recentDeliveredCount = 0;
      let recentFailedCount = 0;

      for (const delivery of recentDeliveries) {
        if (delivery.status === DeliveryStatus.DELIVERED) {
          recentDeliveredCount += 1;
        } else if (delivery.status === DeliveryStatus.FAILED) {
          recentFailedCount += 1;
        }
      }

      return {
        activeSource,
        totalDestinations: destinations.length,
        activeDestinations,
        pausedDestinations,
        permissionErrorDestinations,
        recentDeliveriesCount: recentDeliveries.length,
        recentDeliveredCount,
        recentFailedCount,
      };
    },

    async getActiveDestinationCount(userId: string): Promise<number> {
      const destinations = await deps.destinations.listByUserId(userId);
      return destinations.filter((destination) => destination.status === DestinationStatus.ACTIVE)
        .length;
    },

    async getDeliveryHistory(userId: string, limit = 10): Promise<DeliveryHistoryItem[]> {
      await deps.accessControlService?.assertBotFeatureAccess(userId, 'dashboard_history');
      return deps.deliveries.listHistoryForUser(userId, limit);
    },

    async pauseDistribution(userId: string): Promise<BulkDestinationStatusResult> {
      await deps.accessControlService?.assertBotFeatureAccess(userId, 'dashboard_pause');
      const destinations = await deps.destinations.listByUserId(userId);
      const activeDestinations = destinations.filter(
        (destination) => destination.status === DestinationStatus.ACTIVE,
      );

      for (const destination of activeDestinations) {
        await deps.destinations.updateStatusForUser(
          destination.id,
          userId,
          DestinationStatus.PAUSED,
        );
        if (deps.deliveries.cancelPendingForDestinationReturningIds) {
          const cancelledIds = await deps.deliveries.cancelPendingForDestinationReturningIds(
            destination.id,
            userId,
            'Distribution paused by user',
          );
          const entitlementService = deps.entitlementService;
          if (entitlementService && cancelledIds.length > 0) {
            await Promise.all(
              cancelledIds.map((deliveryId) =>
                entitlementService
                  .releaseDeliveryCreditReservation({
                    userId,
                    deliveryId,
                    reason: 'DISTRIBUTION_PAUSED_BY_USER',
                  })
                  .catch(() => undefined),
              ),
            );
          }
        } else {
          await deps.deliveries.cancelPendingForDestination(
            destination.id,
            userId,
            'Distribution paused by user',
          );
        }
      }

      return {
        updatedCount: activeDestinations.length,
        totalDestinations: destinations.length,
      };
    },

    async resumeDistribution(
      userId: string,
      actorTelegramUserId?: TelegramId,
    ): Promise<BulkDestinationStatusResult> {
      await deps.accessControlService?.assertBotFeatureAccess(userId, 'dashboard_resume');
      const destinations = await deps.destinations.listByUserId(userId);
      const pausedDestinations = destinations.filter(
        (destination) => destination.status === DestinationStatus.PAUSED,
      );

      let resumedCount = 0;

      for (const destination of pausedDestinations) {
        if (deps.permissionVerifier) {
          const verification = await deps.permissionVerifier.verifyDestinationChannelAccess(
            destination.telegramChannelId,
            actorTelegramUserId ? { actorTelegramUserId } : undefined,
          );
          if (!verification.ok) {
            if (
              verification.reason === 'BOT_NOT_ADDED' ||
              verification.reason === 'INSUFFICIENT_PERMISSIONS' ||
              verification.reason === 'POST_PERMISSION_MISSING' ||
              verification.reason === 'SOURCE_UPDATES_INACCESSIBLE' ||
              verification.reason === 'PRIVATE_CHANNEL_INACCESSIBLE' ||
              verification.reason === 'CHANNEL_NOT_FOUND'
            ) {
              await deps.destinations.updateVerificationForUser({
                destinationId: destination.id,
                userId,
                status: DestinationStatus.PERMISSION_ERROR,
                botCanPost: false,
              });
            }
            continue;
          }

          await deps.destinations.updateVerificationForUser({
            destinationId: destination.id,
            userId,
            status: DestinationStatus.ACTIVE,
            botCanPost: true,
            title: verification.channel.title,
            username: verification.channel.username,
            lastVerifiedAt: verification.channel.verifiedAt,
          });
          resumedCount += 1;
          continue;
        }

        // Without live verifier (e.g. isolated unit tests), still refuse to activate unverified destinations.
        if (!destination.botCanPost) {
          continue;
        }

        await deps.destinations.updateStatusForUser(
          destination.id,
          userId,
          DestinationStatus.ACTIVE,
        );
        resumedCount += 1;
      }

      return {
        updatedCount: resumedCount,
        totalDestinations: destinations.length,
      };
    },
  };
}
