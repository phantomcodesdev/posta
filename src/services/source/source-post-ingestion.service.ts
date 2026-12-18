import type { Logger } from 'pino';
import type { Update } from 'telegraf/types';
import type { Prisma } from '../../generated/prisma/client.js';
import { mapWithConcurrency } from '../../performance/concurrency.js';
import type { PerformanceMetricsCollector } from '../../performance/metrics.js';
import type { IncomingMessageRepository } from '../../repositories/incoming-message.repository.js';
import type {
  ActiveSourceIngestionBinding,
  SourceRepository,
} from '../../repositories/source.repository.js';
import type { AbuseGuard } from '../../security/abuse-guard.js';
import type { EntitlementService } from '../billing/entitlement.service.js';
import {
  parseChannelPostUpdate,
  type ChannelUpdateKind,
} from '../../telegram/updates/channel-post.parser.js';
import type { TelegramId } from '../../types/index.js';
import { DurableReceiptError } from '../../utils/errors.js';
import { sanitizeErrorForLog } from '../../utils/redact.js';

export interface UserPostProcessingContext {
  readonly userId: string;
  readonly telegramUserId: TelegramId;
  readonly sourceId: string;
  readonly incomingMessageId: string;
  readonly outcome: 'created' | 'duplicate' | 'edited_updated';
  readonly activeDestinationCount: number;
}

export type SourcePostDetectionResult =
  | {
      readonly status: 'ignored';
      readonly reason:
        | 'NOT_A_CHANNEL_POST_UPDATE'
        | 'INVALID_CHAT_TYPE'
        | 'SERVICE_MESSAGE_IGNORED'
        | 'UNREGISTERED_SOURCE'
        | 'ENTITLEMENT_INELIGIBLE'
        | 'RATE_LIMITED';
      readonly telegramUpdateId: TelegramId;
      readonly telegramChannelId?: TelegramId;
    }
  | {
      readonly status: 'accepted';
      readonly updateKind: ChannelUpdateKind;
      readonly telegramUpdateId: TelegramId;
      readonly telegramChannelId: TelegramId;
      readonly telegramMessageId: TelegramId;
      readonly registeredUserCount: number;
      readonly contexts: readonly UserPostProcessingContext[];
    };

export interface SourcePostIngestionService {
  handleChannelUpdate(update: Update): Promise<SourcePostDetectionResult>;
}

export interface CreateSourcePostIngestionServiceDeps {
  readonly sourceRepository: SourceRepository;
  readonly incomingMessageRepository: IncomingMessageRepository;
  readonly logger: Logger;
  readonly getBotId?: () => string | undefined;
  readonly onDurableWorkEnqueued?: () => void;
  readonly performanceMetrics?: PerformanceMetricsCollector;
  readonly abuseGuard?: AbuseGuard;
  readonly entitlementService?: EntitlementService;
  readonly fanoutConcurrency?: number;
}

const DEFAULT_INGESTION_FANOUT_CONCURRENCY = 8;

function isJsonObjectRecord(value: unknown): value is Prisma.InputJsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createSourcePostIngestionService(
  deps: CreateSourcePostIngestionServiceDeps,
): SourcePostIngestionService {
  const {
    sourceRepository,
    incomingMessageRepository,
    logger,
    getBotId,
    onDurableWorkEnqueued,
    performanceMetrics,
    abuseGuard,
    entitlementService,
  } = deps;
  const fanoutConcurrency = Math.max(
    1,
    deps.fanoutConcurrency ?? DEFAULT_INGESTION_FANOUT_CONCURRENCY,
  );

  return {
    async handleChannelUpdate(update: Update): Promise<SourcePostDetectionResult> {
      const receptionStartMs = performance.now();
      const parsedResult = parseChannelPostUpdate(update);

      if (!parsedResult.ok) {
        logger.debug(
          {
            component: 'source-post-ingestion',
            reason: parsedResult.reason,
            updateId: parsedResult.telegramUpdateId,
            ...(parsedResult.telegramChannelId
              ? { telegramChannelId: parsedResult.telegramChannelId }
              : {}),
            ...(parsedResult.telegramMessageId
              ? { telegramMessageId: parsedResult.telegramMessageId }
              : {}),
          },
          'Ignored non-distributable or invalid channel update',
        );

        return {
          status: 'ignored',
          reason: parsedResult.reason,
          telegramUpdateId: parsedResult.telegramUpdateId,
          ...(parsedResult.telegramChannelId
            ? { telegramChannelId: parsedResult.telegramChannelId }
            : {}),
        };
      }

      const { post } = parsedResult;

      // Privacy-safe structured log: never expose raw message text/caption content in logs.
      const baseLog = {
        component: 'source-post-ingestion',
        updateKind: post.updateKind,
        updateId: post.telegramUpdateId,
        telegramChannelId: post.telegramChannelId,
        telegramMessageId: post.telegramMessageId,
        messageType: post.messageType,
        hasText: post.textContent !== null,
        hasCaption: post.captionContent !== null,
        hasMedia: post.media !== null,
        ...(post.mediaGroupId ? { mediaGroupId: post.mediaGroupId } : {}),
      };

      logger.info(baseLog, 'Received channel post update');

      const dbLookupStartMs = performance.now();
      let activeBindings: ActiveSourceIngestionBinding[];
      try {
        activeBindings = await sourceRepository.findActiveIngestionBindingsByTelegramChannelId(
          post.telegramChannelId,
        );
      } catch (error) {
        logger.error(
          { ...baseLog, err: sanitizeErrorForLog(error) },
          'Database lookup failed while identifying registered sources for channel post',
        );
        throw new DurableReceiptError(
          `Database error while looking up source registrations for channel ${post.telegramChannelId}`,
          { cause: error },
        );
      }
      const dbLookupMs = performance.now() - dbLookupStartMs;

      if (activeBindings.length === 0) {
        logger.info(
          { ...baseLog, registeredUserCount: 0 },
          'Ignored channel post from unregistered source channel',
        );
        return {
          status: 'ignored',
          reason: 'UNREGISTERED_SOURCE',
          telegramUpdateId: post.telegramUpdateId,
          telegramChannelId: post.telegramChannelId,
        };
      }

      if (entitlementService) {
        const eligibleBindings: ActiveSourceIngestionBinding[] = [];
        const checks = await mapWithConcurrency(
          activeBindings,
          fanoutConcurrency,
          async (binding) => {
            const requiredCredits = post.isEdited ? 0 : Math.max(1, binding.activeDestinationCount);
            const eligibility = await entitlementService.checkDistributionEligibility({
              userId: binding.userId,
              requiredCredits,
            });
            return { binding, eligibility };
          },
        );

        for (const { binding, eligibility } of checks) {
          if (eligibility.eligible) {
            eligibleBindings.push(binding);
          } else {
            if (eligibility.reason === 'INSUFFICIENT_CREDITS') {
              await entitlementService
                .notifyCreditEventIfNeeded({
                  userId: binding.userId,
                  trigger:
                    eligibility.availableCreditBalance > 0
                      ? 'insufficient_credits_for_destinations'
                      : 'distribution_blocked',
                  requiredCredits: eligibility.requiredCredits,
                  availableCredits: eligibility.availableCreditBalance,
                  ...(binding.activeDestinationCount > 0
                    ? { activeDestinations: binding.activeDestinationCount }
                    : {}),
                })
                .catch(() => undefined);
            }
            logger.info(
              {
                ...baseLog,
                userId: binding.userId,
                sourceId: binding.id,
                accessState: eligibility.accessState,
                ineligibleReason: eligibility.reason,
                requiredCredits: eligibility.requiredCredits,
                availableCreditBalance: eligibility.availableCreditBalance,
              },
              'Skipped source post ingestion for user due to account entitlement check',
            );
          }
        }

        activeBindings = eligibleBindings;
        if (activeBindings.length === 0) {
          return {
            status: 'ignored',
            reason: 'ENTITLEMENT_INELIGIBLE',
            telegramUpdateId: post.telegramUpdateId,
            telegramChannelId: post.telegramChannelId,
          };
        }
      }

      if (abuseGuard) {
        const ingestDecision = await abuseGuard.checkSourceIngestionLimit(post.telegramChannelId);
        if (!ingestDecision.allowed) {
          logger.warn(
            {
              ...baseLog,
              registeredUserCount: activeBindings.length,
              limit: ingestDecision.limit,
              retryAfterMs: ingestDecision.retryAfterMs,
            },
            'Dropped excessive channel post burst to protect queues from flooding',
          );
          return {
            status: 'ignored',
            reason: 'RATE_LIMITED',
            telegramUpdateId: post.telegramUpdateId,
            telegramChannelId: post.telegramChannelId,
          };
        }
      }

      logger.info(
        { ...baseLog, registeredUserCount: activeBindings.length },
        'Identified registered source channel owners',
      );

      const receivedByBotId = getBotId?.();
      const persistedPayloadJson: Prisma.InputJsonValue =
        receivedByBotId && isJsonObjectRecord(post.payloadJson)
          ? { ...post.payloadJson, receivedByBotId }
          : post.payloadJson;

      const durableStartMs = performance.now();
      let contexts: UserPostProcessingContext[];

      if (!post.isEdited && !post.mediaGroupId) {
        // Fast O(1)-RTT atomic CTE batch path for standard non-album posts across 1..N owners.
        try {
          const batchInputs = activeBindings.map((binding) => ({
            userId: binding.userId,
            sourceId: binding.id,
            telegramChannelId: post.telegramChannelId,
            telegramMessageId: post.telegramMessageId,
            telegramUpdateId: post.telegramUpdateId,
            mediaGroupId: null,
            messageType: post.messageType,
            textContent: post.textContent,
            captionContent: post.captionContent,
            contentFingerprint: post.contentFingerprint,
            editFingerprint: post.editFingerprint,
            payloadJson: persistedPayloadJson,
            sourcePublishedAt: post.sourcePublishedAt,
            sourceEditedAt: post.sourceEditedAt,
          }));

          const batchResults = await incomingMessageRepository.recordBatchIdempotently(batchInputs);
          const bindingBySourceId = new Map(activeBindings.map((binding) => [binding.id, binding]));

          contexts = batchResults.map((result) => {
            const binding = bindingBySourceId.get(result.sourceId);
            const outcome: 'created' | 'duplicate' = result.created ? 'created' : 'duplicate';
            const activeDestinationCount = binding?.activeDestinationCount ?? 0;

            if (outcome === 'duplicate') {
              logger.info(
                {
                  ...baseLog,
                  userId: result.userId,
                  sourceId: result.sourceId,
                  incomingMessageId: result.incomingMessageId,
                  outcome,
                },
                'Duplicate channel update detected; skipped duplicate persistence',
              );
            } else {
              logger.info(
                {
                  ...baseLog,
                  userId: result.userId,
                  sourceId: result.sourceId,
                  incomingMessageId: result.incomingMessageId,
                  outcome,
                  activeDestinationCount,
                },
                'Persisted durable incoming message for user source context',
              );
            }

            return {
              userId: result.userId,
              telegramUserId: binding?.telegramUserId ?? '0',
              sourceId: result.sourceId,
              incomingMessageId: result.incomingMessageId,
              outcome,
              activeDestinationCount,
            };
          });
        } catch (error) {
          logger.error(
            {
              ...baseLog,
              registeredUserCount: activeBindings.length,
              err: sanitizeErrorForLog(error),
            },
            'Failed to durably batch-persist incoming channel post',
          );
          throw new DurableReceiptError(
            `Failed to durably persist incoming post ${post.telegramMessageId} for channel ${post.telegramChannelId}`,
            { cause: error },
          );
        }
      } else {
        // Album & edit paths: persist per-owner with bounded concurrency (never unlimited Promise.all).
        contexts = await mapWithConcurrency(activeBindings, fanoutConcurrency, async (binding) => {
          try {
            const input = {
              userId: binding.userId,
              sourceId: binding.id,
              telegramChannelId: post.telegramChannelId,
              telegramMessageId: post.telegramMessageId,
              telegramUpdateId: post.telegramUpdateId,
              mediaGroupId: post.mediaGroupId,
              messageType: post.messageType,
              textContent: post.textContent,
              captionContent: post.captionContent,
              contentFingerprint: post.contentFingerprint,
              editFingerprint: post.editFingerprint,
              payloadJson: persistedPayloadJson,
              sourcePublishedAt: post.sourcePublishedAt,
              sourceEditedAt: post.sourceEditedAt,
            };

            let incomingMessageId: string;
            let outcome: 'created' | 'duplicate' | 'edited_updated';

            if (post.isEdited) {
              const editedResult = await incomingMessageRepository.recordEditedIdempotently(input);
              incomingMessageId = editedResult.message.id;
              outcome = editedResult.outcome;
            } else {
              const recorded = await incomingMessageRepository.recordIdempotently(input);
              incomingMessageId = recorded.message.id;
              outcome = recorded.created ? 'created' : 'duplicate';
            }

            if (outcome === 'duplicate') {
              logger.info(
                {
                  ...baseLog,
                  userId: binding.userId,
                  sourceId: binding.id,
                  incomingMessageId,
                  outcome,
                },
                'Duplicate channel update detected; skipped duplicate persistence',
              );
            } else {
              logger.info(
                {
                  ...baseLog,
                  userId: binding.userId,
                  sourceId: binding.id,
                  incomingMessageId,
                  outcome,
                  activeDestinationCount: binding.activeDestinationCount,
                },
                'Persisted durable incoming message for user source context',
              );
            }

            return {
              userId: binding.userId,
              telegramUserId: binding.telegramUserId,
              sourceId: binding.id,
              incomingMessageId,
              outcome,
              activeDestinationCount: binding.activeDestinationCount,
            };
          } catch (error) {
            logger.error(
              {
                ...baseLog,
                userId: binding.userId,
                sourceId: binding.id,
                err: sanitizeErrorForLog(error),
              },
              'Failed to durably persist incoming channel post for user',
            );
            throw new DurableReceiptError(
              `Failed to durably persist incoming post ${post.telegramMessageId} for source ${binding.id}`,
              { cause: error },
            );
          }
        });
      }

      const durableRecordMs = performance.now() - durableStartMs;
      const receptionMs = performance.now() - receptionStartMs;
      performanceMetrics?.recordPostReceived({
        receptionMs,
        dbLookupMs,
        durableRecordMs,
      });

      const hasNewDurableWork = contexts.some((ctx) => ctx.outcome !== 'duplicate');
      if (hasNewDurableWork && onDurableWorkEnqueued) {
        try {
          onDurableWorkEnqueued();
        } catch {
          // Best-effort nudge; outbox polling guarantees eventual dispatch even if Redis is offline.
        }
      }

      return {
        status: 'accepted',
        updateKind: post.updateKind,
        telegramUpdateId: post.telegramUpdateId,
        telegramChannelId: post.telegramChannelId,
        telegramMessageId: post.telegramMessageId,
        registeredUserCount: activeBindings.length,
        contexts,
      };
    },
  };
}
