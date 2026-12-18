import type { Logger } from 'pino';
import { findSupportedLanguage } from '../../config/languages.js';
import { DestinationStatus, type Destination } from '../../generated/prisma/client.js';
import type { DeliveryRepository } from '../../repositories/delivery.repository.js';
import {
  paginateDestinationList,
  type DestinationListPageQuery,
  type DestinationRepository,
  type PaginatedDestinations,
} from '../../repositories/destination.repository.js';
import type { SourceRepository } from '../../repositories/source.repository.js';
import type { AbuseGuard } from '../../security/abuse-guard.js';
import type {
  ChannelVerificationFailureReason,
  ChannelVerificationResult,
  TelegramPermissionVerifier,
  VerifiedChannelInfo,
} from '../../telegram/permissions.js';
import type { TelegramId } from '../../types/index.js';
import { AppError, ConflictError, NotFoundError } from '../../utils/errors.js';
import type { AccessControlService } from '../billing/access-control.service.js';
import type { EntitlementService } from '../billing/entitlement.service.js';

export type DestinationCandidateFailureReason =
  | ChannelVerificationFailureReason
  | 'DUPLICATE_DESTINATION'
  | 'SAME_AS_SOURCE_CHANNEL'
  | 'MAX_DESTINATIONS_EXCEEDED'
  | 'RATE_LIMIT_EXCEEDED'
  | 'ACCESS_DENIED';

export type VerifyCandidateDestinationResult =
  | { readonly ok: true; readonly channel: VerifiedChannelInfo }
  | {
      readonly ok: false;
      readonly reason: DestinationCandidateFailureReason;
      readonly userMessage: string;
    };

export interface AddDestinationInput {
  readonly userId: string;
  readonly actorTelegramUserId?: TelegramId;
  readonly telegramChannelId: TelegramId;
  readonly targetLanguage: string;
}

export interface RecheckDestinationResult {
  readonly destination: Destination;
  readonly verification: ChannelVerificationResult;
}

export interface ResumeDestinationResult {
  readonly ok: true;
  readonly destination: Destination;
}

export interface ResumeDestinationFailure {
  readonly ok: false;
  readonly destination: Destination;
  readonly userMessage: string;
}

export interface DestinationService {
  listDestinations(userId: string): Promise<Destination[]>;
  listDestinationsPage?(
    userId: string,
    query?: DestinationListPageQuery,
  ): Promise<PaginatedDestinations>;
  getDestinationForUser(destinationId: string, userId: string): Promise<Destination>;
  verifyCandidateDestination(
    userId: string,
    channelIdentifier: string,
    actorTelegramUserId?: TelegramId,
  ): Promise<VerifyCandidateDestinationResult>;
  addVerifiedDestination(input: AddDestinationInput): Promise<Destination>;
  changeLanguage(
    destinationId: string,
    userId: string,
    targetLanguage: string,
  ): Promise<Destination>;
  pauseDestination(destinationId: string, userId: string): Promise<Destination>;
  resumeDestination(
    destinationId: string,
    userId: string,
    actorTelegramUserId?: TelegramId,
  ): Promise<ResumeDestinationResult | ResumeDestinationFailure>;
  removeDestination(destinationId: string, userId: string): Promise<Destination>;
  recheckPermissions(destinationId: string, userId: string): Promise<RecheckDestinationResult>;
}

export interface CreateDestinationServiceDeps {
  readonly destinationRepository: DestinationRepository;
  readonly sourceRepository?: SourceRepository;
  readonly deliveryRepository?: DeliveryRepository;
  readonly permissionVerifier: TelegramPermissionVerifier;
  readonly accessControlService?: AccessControlService;
  readonly entitlementService?: EntitlementService;
  readonly abuseGuard?: AbuseGuard;
  readonly maxDestinationsPerUser?: number;
  readonly logger: Logger;
}

function isPermanentPermissionLoss(reason: ChannelVerificationFailureReason): boolean {
  return (
    reason === 'BOT_NOT_ADDED' ||
    reason === 'INSUFFICIENT_PERMISSIONS' ||
    reason === 'POST_PERMISSION_MISSING' ||
    reason === 'SOURCE_UPDATES_INACCESSIBLE' ||
    reason === 'PRIVATE_CHANNEL_INACCESSIBLE' ||
    reason === 'CHANNEL_NOT_FOUND'
  );
}

export function createDestinationService(deps: CreateDestinationServiceDeps): DestinationService {
  const {
    destinationRepository,
    sourceRepository,
    deliveryRepository,
    permissionVerifier,
    accessControlService,
    entitlementService,
    abuseGuard,
    logger,
  } = deps;

  const cancelPendingAndReleaseCredits = async (
    destinationId: string,
    userId: string,
    reason: string,
    releaseCode: string,
  ): Promise<number> => {
    if (!deliveryRepository) {
      return 0;
    }
    if (deliveryRepository.cancelPendingForDestinationReturningIds) {
      const cancelledIds = await deliveryRepository.cancelPendingForDestinationReturningIds(
        destinationId,
        userId,
        reason,
      );
      if (entitlementService && cancelledIds.length > 0) {
        await Promise.all(
          cancelledIds.map((deliveryId) =>
            entitlementService
              .releaseDeliveryCreditReservation({
                userId,
                deliveryId,
                reason: releaseCode,
              })
              .catch(() => undefined),
          ),
        );
      }
      return cancelledIds.length;
    }
    return deliveryRepository.cancelPendingForDestination(destinationId, userId, reason);
  };
  const maxDestinationsPerUser = Math.max(
    1,
    deps.maxDestinationsPerUser ?? abuseGuard?.maxDestinationsPerUser ?? 20,
  );

  return {
    async listDestinations(userId: string): Promise<Destination[]> {
      await accessControlService?.assertBotFeatureAccess(userId, 'destination_list');
      return destinationRepository.listByUserId(userId);
    },

    async listDestinationsPage(
      userId: string,
      query?: DestinationListPageQuery,
    ): Promise<PaginatedDestinations> {
      await accessControlService?.assertBotFeatureAccess(userId, 'destination_list');
      if (destinationRepository.listPageByUserId) {
        return destinationRepository.listPageByUserId(userId, query);
      }
      const all = await destinationRepository.listByUserId(userId);
      return paginateDestinationList(all, query);
    },

    async getDestinationForUser(destinationId: string, userId: string): Promise<Destination> {
      await accessControlService?.assertBotFeatureAccess(userId, 'destination_get');
      const destination = await destinationRepository.findByIdForUser(destinationId, userId);
      if (!destination) {
        throw new NotFoundError('Destination channel not found for user', 'DESTINATION_NOT_FOUND');
      }
      return destination;
    },

    async verifyCandidateDestination(
      userId: string,
      channelIdentifier: string,
      actorTelegramUserId?: TelegramId,
    ): Promise<VerifyCandidateDestinationResult> {
      if (accessControlService) {
        const access = await accessControlService.evaluateBotAccess(userId);
        if (!access.allowed) {
          return {
            ok: false,
            reason: 'ACCESS_DENIED',
            userMessage: access.userMessage,
          };
        }
      }

      if (abuseGuard) {
        const decision = await abuseGuard.checkRegistrationLimit(userId);
        if (!decision.allowed) {
          const waitSec = Math.max(1, Math.ceil(decision.retryAfterMs / 1_000));
          logger.warn(
            { component: 'destination-service', userId, retryAfterMs: decision.retryAfterMs },
            'Blocked repeated destination verification attempt due to abuse rate limit',
          );
          return {
            ok: false,
            reason: 'RATE_LIMIT_EXCEEDED',
            userMessage: `Too many destination verification attempts. Please wait ${waitSec} seconds before trying again.`,
          };
        }
      }

      const existingDestinations = await destinationRepository.listByUserId(userId);
      if (existingDestinations.length >= maxDestinationsPerUser) {
        return {
          ok: false,
          reason: 'MAX_DESTINATIONS_EXCEEDED',
          userMessage: `You have reached the maximum limit of ${maxDestinationsPerUser} destination channels. Remove an unused destination before adding another.`,
        };
      }

      const verification = await permissionVerifier.verifyDestinationChannelAccess(
        channelIdentifier,
        actorTelegramUserId ? { actorTelegramUserId } : undefined,
      );
      if (!verification.ok) {
        return {
          ok: false,
          reason: verification.reason,
          userMessage: verification.userMessage,
        };
      }

      const verified = verification.channel;

      if (sourceRepository) {
        const activeSource = await sourceRepository.findActiveByUserId(userId);
        if (activeSource && activeSource.telegramChannelId === verified.telegramChannelId) {
          return {
            ok: false,
            reason: 'SAME_AS_SOURCE_CHANNEL',
            userMessage:
              'You cannot add your own active source channel as a destination channel because it would create a forwarding loop. Please choose a different destination channel.',
          };
        }
      }

      const duplicate = existingDestinations.find(
        (d) => d.telegramChannelId === verified.telegramChannelId,
      );
      if (duplicate) {
        return {
          ok: false,
          reason: 'DUPLICATE_DESTINATION',
          userMessage: `"${duplicate.title}" (${duplicate.telegramChannelId}) is already registered as one of your destinations. Manage it from "My Destinations" instead.`,
        };
      }

      return {
        ok: true,
        channel: verified,
      };
    },

    async addVerifiedDestination(input: AddDestinationInput): Promise<Destination> {
      await accessControlService?.assertBotFeatureAccess(input.userId, 'destination_add');

      const language = findSupportedLanguage(input.targetLanguage);
      if (!language) {
        throw new AppError(
          `Unsupported target language: ${input.targetLanguage}`,
          'UNSUPPORTED_LANGUAGE',
        );
      }

      const existingDestinations = await destinationRepository.listByUserId(input.userId);
      if (existingDestinations.length >= maxDestinationsPerUser) {
        throw new ConflictError(
          `You have reached the maximum limit of ${maxDestinationsPerUser} destination channels. Remove an unused destination before adding another.`,
          'MAX_DESTINATIONS_EXCEEDED',
        );
      }

      // Re-verify live Telegram access, bot posting rights, and caller channel admin ownership prior to save.
      const verification = await permissionVerifier.verifyDestinationChannelAccess(
        input.telegramChannelId,
        input.actorTelegramUserId ? { actorTelegramUserId: input.actorTelegramUserId } : undefined,
      );
      if (!verification.ok) {
        throw new ConflictError(verification.userMessage, verification.reason);
      }

      const verified = verification.channel;

      if (sourceRepository) {
        const activeSource = await sourceRepository.findActiveByUserId(input.userId);
        if (activeSource && activeSource.telegramChannelId === verified.telegramChannelId) {
          throw new ConflictError(
            'You cannot add your own active source channel as a destination channel.',
            'SAME_AS_SOURCE_CHANNEL',
          );
        }
      }

      const created = await destinationRepository.createForUser({
        userId: input.userId,
        telegramChannelId: verified.telegramChannelId,
        title: verified.title,
        username: verified.username,
        targetLanguage: language.code,
        botCanPost: verified.botCanPostMessages,
        lastVerifiedAt: verified.verifiedAt,
      });

      logger.info(
        {
          component: 'destination-service',
          userId: input.userId,
          destinationId: created.id,
          telegramChannelId: created.telegramChannelId,
          targetLanguage: created.targetLanguage,
        },
        'Registered verified destination channel for user',
      );

      return created;
    },

    async changeLanguage(
      destinationId: string,
      userId: string,
      targetLanguage: string,
    ): Promise<Destination> {
      await accessControlService?.assertBotFeatureAccess(userId, 'destination_change_language');

      const language = findSupportedLanguage(targetLanguage);
      if (!language) {
        throw new AppError(
          `Unsupported target language: ${targetLanguage}`,
          'UNSUPPORTED_LANGUAGE',
        );
      }

      const updated = await destinationRepository.updateLanguageForUser(
        destinationId,
        userId,
        language.code,
      );

      logger.info(
        {
          component: 'destination-service',
          userId,
          destinationId: updated.id,
          targetLanguage: updated.targetLanguage,
        },
        'Updated destination target language',
      );

      return updated;
    },

    async pauseDestination(destinationId: string, userId: string): Promise<Destination> {
      await accessControlService?.assertBotFeatureAccess(userId, 'destination_pause');

      const updated = await destinationRepository.updateStatusForUser(
        destinationId,
        userId,
        DestinationStatus.PAUSED,
      );

      const cancelledDeliveries = await cancelPendingAndReleaseCredits(
        updated.id,
        userId,
        'Destination channel paused by user',
        'DESTINATION_PAUSED_BY_USER',
      );

      logger.info(
        {
          component: 'destination-service',
          userId,
          destinationId: updated.id,
          cancelledDeliveries,
        },
        'Paused destination channel',
      );

      return updated;
    },

    async resumeDestination(
      destinationId: string,
      userId: string,
      actorTelegramUserId?: TelegramId,
    ): Promise<ResumeDestinationResult | ResumeDestinationFailure> {
      await accessControlService?.assertBotFeatureAccess(userId, 'destination_resume');

      const existing = await destinationRepository.findByIdForUser(destinationId, userId);
      if (!existing) {
        throw new NotFoundError('Destination channel not found for user', 'DESTINATION_NOT_FOUND');
      }

      // Verify bot posting rights and caller channel admin rights before resuming distribution.
      const verification = await permissionVerifier.verifyDestinationChannelAccess(
        existing.telegramChannelId,
        actorTelegramUserId ? { actorTelegramUserId } : undefined,
      );
      if (!verification.ok) {
        const updated = isPermanentPermissionLoss(verification.reason)
          ? await destinationRepository.updateVerificationForUser({
              destinationId: existing.id,
              userId,
              status: DestinationStatus.PERMISSION_ERROR,
              botCanPost: false,
            })
          : existing;

        return {
          ok: false,
          destination: updated,
          userMessage: verification.userMessage,
        };
      }

      const resumed = await destinationRepository.updateVerificationForUser({
        destinationId: existing.id,
        userId,
        status: DestinationStatus.ACTIVE,
        botCanPost: true,
        title: verification.channel.title,
        username: verification.channel.username,
        lastVerifiedAt: verification.channel.verifiedAt,
      });

      logger.info(
        { component: 'destination-service', userId, destinationId: resumed.id },
        'Resumed destination channel after verifying posting permissions',
      );

      return { ok: true, destination: resumed };
    },

    async removeDestination(destinationId: string, userId: string): Promise<Destination> {
      await accessControlService?.assertBotFeatureAccess(userId, 'destination_remove');

      const existing = await destinationRepository.findByIdForUser(destinationId, userId);
      if (!existing) {
        throw new NotFoundError('Destination channel not found for user', 'DESTINATION_NOT_FOUND');
      }

      await cancelPendingAndReleaseCredits(
        existing.id,
        userId,
        'Destination channel removed by user',
        'DESTINATION_REMOVED_BY_USER',
      );

      const deleted = await destinationRepository.deleteForUser(destinationId, userId);
      if (!deleted) {
        throw new NotFoundError('Destination channel not found for user', 'DESTINATION_NOT_FOUND');
      }

      logger.info(
        {
          component: 'destination-service',
          userId,
          destinationId: existing.id,
          telegramChannelId: existing.telegramChannelId,
        },
        'Removed destination channel for user',
      );

      return existing;
    },

    async recheckPermissions(
      destinationId: string,
      userId: string,
    ): Promise<RecheckDestinationResult> {
      await accessControlService?.assertBotFeatureAccess(userId, 'destination_recheck');

      const existing = await destinationRepository.findByIdForUser(destinationId, userId);
      if (!existing) {
        throw new NotFoundError('Destination channel not found for user', 'DESTINATION_NOT_FOUND');
      }

      const verification = await permissionVerifier.verifyDestinationChannelAccess(
        existing.telegramChannelId,
      );

      if (verification.ok) {
        // Preserve PAUSED status if the user explicitly paused this destination; recover PERMISSION_ERROR -> ACTIVE.
        const nextStatus =
          existing.status === DestinationStatus.PAUSED
            ? DestinationStatus.PAUSED
            : DestinationStatus.ACTIVE;

        const updated = await destinationRepository.updateVerificationForUser({
          destinationId: existing.id,
          userId,
          status: nextStatus,
          botCanPost: true,
          title: verification.channel.title,
          username: verification.channel.username,
          lastVerifiedAt: verification.channel.verifiedAt,
        });

        return { destination: updated, verification };
      }

      const updated = isPermanentPermissionLoss(verification.reason)
        ? await destinationRepository.updateVerificationForUser({
            destinationId: existing.id,
            userId,
            status: DestinationStatus.PERMISSION_ERROR,
            botCanPost: false,
          })
        : existing;

      return { destination: updated, verification };
    },
  };
}
