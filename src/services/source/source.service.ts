import type { Logger } from 'pino';
import { SourceStatus, type Source } from '../../generated/prisma/client.js';
import type { SourceRepository } from '../../repositories/source.repository.js';
import type { AbuseGuard } from '../../security/abuse-guard.js';
import type {
  ChannelVerificationFailureReason,
  ChannelVerificationResult,
  TelegramPermissionVerifier,
  VerifiedChannelInfo,
} from '../../telegram/permissions.js';
import type { TelegramId } from '../../types/index.js';
import { ConflictError, NotFoundError } from '../../utils/errors.js';
import type { AccessControlService } from '../billing/access-control.service.js';

export type SourceCandidateFailureReason =
  ChannelVerificationFailureReason | 'RATE_LIMIT_EXCEEDED' | 'ACCESS_DENIED';

export type VerifyCandidateSourceResult =
  | {
      readonly ok: true;
      readonly channel: VerifiedChannelInfo;
      readonly existingSource: Source | null;
      readonly isSameAsCurrent: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: SourceCandidateFailureReason;
      readonly userMessage: string;
    };

export interface ConnectSourceInput {
  readonly userId: string;
  readonly actorTelegramUserId?: TelegramId;
  readonly telegramChannelId: string;
  readonly allowReplace: boolean;
}

export interface ConnectSourceResult {
  readonly source: Source;
  readonly replacedSource: Source | null;
  readonly alreadyConnected: boolean;
}

export interface ReverifySourceResult {
  readonly source: Source;
  readonly verification: ChannelVerificationResult;
}

export interface SourceService {
  getCurrentSource(userId: string): Promise<Source | null>;
  verifyCandidateSource(
    userId: string,
    channelIdentifier: string,
    actorTelegramUserId?: TelegramId,
  ): Promise<VerifyCandidateSourceResult>;
  connectOrReplaceSource(input: ConnectSourceInput): Promise<ConnectSourceResult>;
  removeCurrentSource(userId: string): Promise<Source | null>;
  reverifyCurrentSource(userId: string): Promise<ReverifySourceResult>;
}

export interface CreateSourceServiceDeps {
  readonly sourceRepository: SourceRepository;
  readonly permissionVerifier: TelegramPermissionVerifier;
  readonly accessControlService?: AccessControlService;
  readonly abuseGuard?: AbuseGuard;
  readonly logger: Logger;
}

export function createSourceService(deps: CreateSourceServiceDeps): SourceService {
  const { sourceRepository, permissionVerifier, accessControlService, abuseGuard, logger } = deps;

  return {
    async getCurrentSource(userId: string): Promise<Source | null> {
      await accessControlService?.assertBotFeatureAccess(userId, 'source_get');
      return sourceRepository.findActiveByUserId(userId);
    },

    async verifyCandidateSource(
      userId: string,
      channelIdentifier: string,
      actorTelegramUserId?: TelegramId,
    ): Promise<VerifyCandidateSourceResult> {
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
            { component: 'source-service', userId, retryAfterMs: decision.retryAfterMs },
            'Blocked repeated source channel verification attempt due to abuse rate limit',
          );
          return {
            ok: false,
            reason: 'RATE_LIMIT_EXCEEDED',
            userMessage: `Too many channel verification attempts. Please wait ${waitSec} seconds before trying again.`,
          };
        }
      }

      const verification = await permissionVerifier.verifySourceChannelAccess(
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

      const existingSource = await sourceRepository.findActiveByUserId(userId);
      const isSameAsCurrent =
        existingSource !== null &&
        existingSource.telegramChannelId === verification.channel.telegramChannelId &&
        existingSource.status === SourceStatus.ACTIVE;

      return {
        ok: true,
        channel: verification.channel,
        existingSource,
        isSameAsCurrent,
      };
    },

    async connectOrReplaceSource(input: ConnectSourceInput): Promise<ConnectSourceResult> {
      await accessControlService?.assertBotFeatureAccess(input.userId, 'source_connect');

      // Re-verify live Telegram permissions (and caller admin ownership on private channels) prior to commit.
      const verification = await permissionVerifier.verifySourceChannelAccess(
        input.telegramChannelId,
        input.actorTelegramUserId ? { actorTelegramUserId: input.actorTelegramUserId } : undefined,
      );
      if (!verification.ok) {
        throw new ConflictError(verification.userMessage, verification.reason);
      }

      const verified = verification.channel;
      const existingSource = await sourceRepository.findActiveByUserId(input.userId);

      if (existingSource && existingSource.telegramChannelId === verified.telegramChannelId) {
        const refreshed = await sourceRepository.updateVerificationForUser({
          sourceId: existingSource.id,
          userId: input.userId,
          status: 'ACTIVE',
          title: verified.title,
          username: verified.username,
          verifiedAt: verified.verifiedAt,
        });

        logger.info(
          {
            component: 'source-service',
            userId: input.userId,
            sourceId: refreshed.id,
            telegramChannelId: refreshed.telegramChannelId,
          },
          'Refreshed existing source channel registration',
        );

        return {
          source: refreshed,
          replacedSource: null,
          alreadyConnected: existingSource.status === SourceStatus.ACTIVE,
        };
      }

      if (existingSource && !input.allowReplace) {
        throw new ConflictError(
          'You already have an active source channel registered. Please confirm source replacement to switch channels.',
          'ACTIVE_SOURCE_ALREADY_EXISTS',
        );
      }

      if (existingSource && input.allowReplace) {
        const { previousSource, newSource } = await sourceRepository.replaceActiveForUser({
          userId: input.userId,
          telegramChannelId: verified.telegramChannelId,
          title: verified.title,
          username: verified.username,
          verifiedAt: verified.verifiedAt,
        });

        logger.info(
          {
            component: 'source-service',
            userId: input.userId,
            previousSourceId: previousSource?.id,
            newSourceId: newSource.id,
            telegramChannelId: newSource.telegramChannelId,
          },
          'Replaced user active source channel transactionally',
        );

        return {
          source: newSource,
          replacedSource: previousSource,
          alreadyConnected: false,
        };
      }

      const created = await sourceRepository.registerActiveForUser({
        userId: input.userId,
        telegramChannelId: verified.telegramChannelId,
        title: verified.title,
        username: verified.username,
        verifiedAt: verified.verifiedAt,
      });

      logger.info(
        {
          component: 'source-service',
          userId: input.userId,
          sourceId: created.id,
          telegramChannelId: created.telegramChannelId,
        },
        'Registered new active source channel for user',
      );

      return {
        source: created,
        replacedSource: null,
        alreadyConnected: false,
      };
    },

    async removeCurrentSource(userId: string): Promise<Source | null> {
      await accessControlService?.assertBotFeatureAccess(userId, 'source_remove');
      const removed = await sourceRepository.deactivateActiveForUser(userId);
      if (removed) {
        logger.info(
          {
            component: 'source-service',
            userId,
            sourceId: removed.id,
            telegramChannelId: removed.telegramChannelId,
          },
          'Removed user source channel registration',
        );
      }
      return removed;
    },

    async reverifyCurrentSource(userId: string): Promise<ReverifySourceResult> {
      await accessControlService?.assertBotFeatureAccess(userId, 'source_reverify');
      const current = await sourceRepository.findActiveByUserId(userId);
      if (!current) {
        throw new NotFoundError('No source channel is currently connected', 'SOURCE_NOT_FOUND');
      }

      const verification = await permissionVerifier.verifySourceChannelAccess(
        current.telegramChannelId,
      );

      if (verification.ok) {
        const updated = await sourceRepository.updateVerificationForUser({
          sourceId: current.id,
          userId,
          status: 'ACTIVE',
          title: verification.channel.title,
          username: verification.channel.username,
          verifiedAt: verification.channel.verifiedAt,
        });
        return { source: updated, verification };
      }

      const shouldMarkPermissionError =
        verification.reason === 'BOT_NOT_ADDED' ||
        verification.reason === 'INSUFFICIENT_PERMISSIONS' ||
        verification.reason === 'SOURCE_UPDATES_INACCESSIBLE' ||
        verification.reason === 'PRIVATE_CHANNEL_INACCESSIBLE' ||
        verification.reason === 'CHANNEL_NOT_FOUND';

      const updated = shouldMarkPermissionError
        ? await sourceRepository.updateVerificationForUser({
            sourceId: current.id,
            userId,
            status: 'PERMISSION_ERROR',
          })
        : current;

      return { source: updated, verification };
    },
  };
}
