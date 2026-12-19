import { randomUUID } from 'node:crypto';
import { UnrecoverableError } from 'bullmq';
import type { Logger } from 'pino';
import type { EditFailureFallbackPolicy, TranslationFailurePolicy } from '../../config/env.js';
import {
  TelegramAmbiguousTimeoutError,
  TelegramDeliveryError,
  TelegramEditNotAllowedError,
  TelegramEditUnsupportedError,
  TelegramMessageNotModifiedError,
  TelegramPartialAlbumDeliveryError,
  TelegramRateLimitError,
} from '../../distribution/delivery-errors.js';
import type { AlbumDeliverySourceItem } from '../../distribution/media-album.planner.js';
import type { TelegramRateLimiter } from '../../distribution/rate-limiter.js';
import type { EditSyncStageExecutor } from '../../distribution/telegram-editor.js';
import { extractIncomingPayloadMetadata } from '../../distribution/telegram-formatter.js';
import {
  DeliveryAttemptStatus,
  DeliveryStatus,
  DestinationStatus,
  EditSyncStatus,
  IncomingMessageStatus,
  MediaGroupStatus,
  OutboxQueue,
  SourceStatus,
  TranslationStatus,
  UserStatus,
  type Delivery,
  type Destination,
  type IncomingMessage,
  type MessageSyncMapping,
  type Prisma,
  type PrismaClient,
  type Translation,
} from '../../generated/prisma/client.js';
import {
  JOB_NAMES,
  buildDeliveryJobId,
  buildEditSyncJobId,
  buildTranslationJobId,
  buildUserDistributionJobId,
  type DeliveryJobData,
  type DeliveryJobResult,
  type IncomingPostJobData,
  type IncomingPostJobResult,
  type TranslationJobData,
  type TranslationJobResult,
  type UserDistributionJobData,
  type UserDistributionJobResult,
} from '../../queue/jobs/job-types.js';
import {
  buildDeliveryIdempotencyKey,
  computeContentFingerprint,
  computeTranslationConfigFingerprint,
  sortIncomingMessagesByTelegramOrder,
  type EnqueueOutboxEventInput,
  type Repositories,
  type TranslationConfigProfile,
  type UpsertMessageSyncMappingInput,
} from '../../repositories/index.js';
import type { PerformanceMetricsCollector } from '../../performance/metrics.js';
import {
  PROVIDER_RETRY_POLICIES,
  TranslationRateLimitedSignal,
  classifyFailure,
  computeNextRetryAt,
  computeRetentionCutoffUtc,
  computeRetryDelayMs,
  isMessageContentExpired,
  logDeliveryOperation,
  logEditSyncOperation,
  logTranslationOperation,
  resolveProviderRetryPolicy,
  type OperationalAlertMonitor,
  type ProviderCooldownCoordinator,
} from '../../reliability/index.js';
import {
  TranslationError,
  TranslationProviderOutageError,
  TranslationRateLimitError,
  isRetryableTranslationError,
} from '../../translation/errors.js';
import type { TelegramId } from '../../types/index.js';
import { sanitizeErrorForLog } from '../../utils/redact.js';
import type { EntitlementService } from '../billing/entitlement.service.js';
import type { DeliveryReceiptStore } from './delivery-receipt.store.js';

export const DEFAULT_ORCHESTRATION_TRANSLATION_PROVIDER = 'orchestration-noop';

export interface TranslationExecutionRequest {
  readonly translationId: string;
  readonly content: string;
  readonly contentFingerprint: string;
  readonly configFingerprint: string;
  readonly targetLanguage: string;
  readonly provider: string;
  readonly sourceLanguage?: string | null;
  readonly profile?: TranslationConfigProfile | null;
  readonly queueWaitMs?: number;
  readonly skipDatabaseCacheLookup?: boolean;
}

export interface TranslationExecutionResponse {
  readonly translatedContent: string;
  readonly detectedSourceLanguage?: string | null;
  readonly cached?: boolean;
  readonly sameLanguageBypass?: boolean;
  readonly durationMs?: number;
}

/**
 * Pluggable translation executor contract.
 * Phase 10 ships a safe non-API orchestration executor; Phase 11 plugs in real LLM/translation providers.
 */
export interface TranslationStageExecutor {
  readonly provider: string;
  translate(request: TranslationExecutionRequest): Promise<TranslationExecutionResponse>;
}

export interface DeliveredAlbumItemReceipt {
  readonly incomingMessageId: string;
  readonly sourceTelegramMessageId: TelegramId;
  readonly destinationTelegramMessageId: TelegramId;
  readonly destinationMediaGroupId?: string | null;
  readonly itemOrder: number;
}

export interface DeliveryExecutionRequest {
  readonly delivery: Delivery;
  readonly incomingMessage: IncomingMessage;
  readonly destination: Destination;
  readonly translation: Translation | null;
  readonly attemptToken: string;
  readonly preserveFormatting?: boolean;
  readonly albumItems?: readonly AlbumDeliverySourceItem[];
}

export class DeliveryRateLimitedSignal extends Error {
  public readonly delayMs: number;
  public readonly telegramChannelId: TelegramId;
  public readonly reason: 'cooldown' | 'per_chat_pace' | 'telegram_429';

  public constructor(
    delayMs: number,
    telegramChannelId: TelegramId,
    reason: 'cooldown' | 'per_chat_pace' | 'telegram_429',
  ) {
    super(`Delivery delayed ${delayMs}ms for destination ${telegramChannelId} (${reason})`);
    this.name = 'DeliveryRateLimitedSignal';
    this.delayMs = Math.max(50, Math.round(delayMs));
    this.telegramChannelId = telegramChannelId;
    this.reason = reason;
  }
}

export interface DeliveryExecutionResponse {
  readonly telegramDestinationMessageId: TelegramId;
  readonly telegramDestinationMessageIds?: readonly TelegramId[];
  readonly destinationMediaGroupId?: string | null;
  readonly deliveredItems?: readonly DeliveredAlbumItemReceipt[];
}

/**
 * Pluggable destination delivery executor contract.
 * Phase 10 ships a safe non-sending orchestration executor; Phase 12 plugs in real Telegram Bot API posting.
 */
export interface DeliveryStageExecutor {
  deliver(request: DeliveryExecutionRequest): Promise<DeliveryExecutionResponse>;
}

export interface JobAttemptMeta {
  readonly jobId?: string | undefined;
  readonly attemptsMade: number;
  readonly maxAttempts: number;
  readonly jobTimestamp?: number;
}

export interface PipelineStageService {
  processIncomingPost(data: IncomingPostJobData): Promise<IncomingPostJobResult>;
  prepareUserDistribution(data: UserDistributionJobData): Promise<UserDistributionJobResult>;
  executeTranslation(
    data: TranslationJobData,
    attemptMeta?: JobAttemptMeta,
  ): Promise<TranslationJobResult>;
  executeDelivery(data: DeliveryJobData, attemptMeta: JobAttemptMeta): Promise<DeliveryJobResult>;
  executeEditSync(data: DeliveryJobData, attemptMeta: JobAttemptMeta): Promise<DeliveryJobResult>;
}

export interface CreatePipelineStageServiceOptions {
  readonly prisma: PrismaClient;
  readonly repositories: Repositories;
  readonly deliveryReceiptStore: DeliveryReceiptStore;
  readonly logger: Logger;
  readonly translationExecutor?: TranslationStageExecutor;
  readonly translationFailurePolicy?: TranslationFailurePolicy;
  readonly deliveryExecutor?: DeliveryStageExecutor;
  readonly editExecutor?: EditSyncStageExecutor;
  readonly editFailureFallbackPolicy?: EditFailureFallbackPolicy;
  readonly editResendAfterFailureEnabled?: boolean;
  readonly editDeleteResendMaxAgeHours?: number;
  readonly rateLimiter?: TelegramRateLimiter;
  readonly providerCooldown?: ProviderCooldownCoordinator;
  readonly alertMonitor?: Pick<
    OperationalAlertMonitor,
    'recordTranslationOutcome' | 'recordDeliveryOutcome'
  >;
  readonly performanceMetrics?: PerformanceMetricsCollector;
  readonly entitlementService?: EntitlementService;
  readonly maxRateLimitAttempts?: number;
  readonly onOutboxEnqueued?: () => void;
}

export function createOrchestrationNoopTranslationExecutor(
  provider = DEFAULT_ORCHESTRATION_TRANSLATION_PROVIDER,
): TranslationStageExecutor {
  return {
    provider,
    translate(request: TranslationExecutionRequest): Promise<TranslationExecutionResponse> {
      return Promise.resolve({
        translatedContent: request.content,
        detectedSourceLanguage: request.sourceLanguage ?? null,
      });
    },
  };
}

export function createOrchestrationDryRunDeliveryExecutor(): DeliveryStageExecutor {
  let syntheticSeq = 1;
  return {
    deliver(request: DeliveryExecutionRequest): Promise<DeliveryExecutionResponse> {
      const syntheticId = String(Date.now() * 100 + (syntheticSeq++ % 100));
      return Promise.resolve({
        telegramDestinationMessageId: syntheticId || request.incomingMessage.telegramMessageId,
      });
    },
  };
}

const PIPELINE_TX_OPTIONS = {
  maxWait: 10_000,
  timeout: 20_000,
} as const;

const DEFAULT_MAX_RATE_LIMIT_ATTEMPTS = 10;

function isRecordRetentionExpired(record: {
  readonly contentPurgedAt?: Date | null;
  readonly createdAt?: Date | null;
  readonly receivedAt?: Date | null;
}): boolean {
  if (record.contentPurgedAt != null) {
    return true;
  }
  if (record.createdAt instanceof Date && isMessageContentExpired(record.createdAt)) {
    return true;
  }
  if (record.receivedAt instanceof Date && isMessageContentExpired(record.receivedAt)) {
    return true;
  }
  return false;
}

export function createPipelineStageService(
  options: CreatePipelineStageServiceOptions,
): PipelineStageService {
  const { prisma, repositories, deliveryReceiptStore, logger } = options;
  const translationExecutor =
    options.translationExecutor ?? createOrchestrationNoopTranslationExecutor();
  const translationFailurePolicy: TranslationFailurePolicy =
    options.translationFailurePolicy ?? 'retry';
  const deliveryExecutor = options.deliveryExecutor ?? createOrchestrationDryRunDeliveryExecutor();
  const editExecutor = options.editExecutor;
  const editFailureFallbackPolicy: EditFailureFallbackPolicy =
    options.editFailureFallbackPolicy ?? 'record_only';
  const editResendAfterFailureEnabled = options.editResendAfterFailureEnabled ?? true;
  const editDeleteResendMaxAgeHours = Math.min(
    48,
    Math.max(1, options.editDeleteResendMaxAgeHours ?? 48),
  );
  const rateLimiter = options.rateLimiter;
  const providerCooldown = options.providerCooldown;
  const alertMonitor = options.alertMonitor;
  const performanceMetrics = options.performanceMetrics;
  const entitlementService = options.entitlementService;
  const maxRateLimitAttempts = Math.max(
    1,
    options.maxRateLimitAttempts ?? DEFAULT_MAX_RATE_LIMIT_ATTEMPTS,
  );
  const MAX_TRANSLATION_RATE_LIMIT_ENTRIES = 2_000;
  const translationRateLimitAttempts = new Map<string, number>();

  const incrementTranslationRateLimitAttempts = (translationId: string): number => {
    const next = (translationRateLimitAttempts.get(translationId) ?? 0) + 1;
    if (
      !translationRateLimitAttempts.has(translationId) &&
      translationRateLimitAttempts.size >= MAX_TRANSLATION_RATE_LIMIT_ENTRIES
    ) {
      const oldest = translationRateLimitAttempts.keys().next();
      if (!oldest.done) {
        translationRateLimitAttempts.delete(oldest.value);
      }
    }
    translationRateLimitAttempts.set(translationId, next);
    return next;
  };

  const notifyOutbox = (): void => {
    try {
      options.onOutboxEnqueued?.();
    } catch {
      // Best-effort nudge; durable polling guarantees eventual dispatch.
    }
  };

  const persistMessageSyncMappingsForDelivery = async (params: {
    readonly delivery: Delivery;
    readonly incomingMessage: IncomingMessage;
    readonly destination: Destination;
    readonly deliveredAt: Date;
    readonly telegramDestinationMessageId: TelegramId;
    readonly telegramDestinationMessageIds?: readonly TelegramId[];
    readonly destinationMediaGroupId?: string | null;
    readonly deliveredItems?: readonly {
      readonly incomingMessageId: string;
      readonly destinationTelegramMessageId: TelegramId;
      readonly destinationMediaGroupId?: string | null;
    }[];
    readonly mediaItems?: readonly { readonly incomingMessage: IncomingMessage }[];
  }): Promise<void> => {
    const {
      delivery,
      incomingMessage,
      destination,
      deliveredAt,
      telegramDestinationMessageId,
      telegramDestinationMessageIds,
      destinationMediaGroupId,
      deliveredItems,
      mediaItems,
    } = params;

    if (deliveredItems && deliveredItems.length > 0) {
      const itemByIncomingId = new Map<string, IncomingMessage>(
        (mediaItems ?? []).map((item) => [item.incomingMessage.id, item.incomingMessage]),
      );
      itemByIncomingId.set(incomingMessage.id, incomingMessage);

      const albumMsgIdSet = new Set(deliveredItems.map((i) => i.destinationTelegramMessageId));
      const overflowIds = (telegramDestinationMessageIds ?? []).filter(
        (id) => !albumMsgIdSet.has(id),
      );
      const firstCaptionedItem = deliveredItems.find((receipt) => {
        const msg = itemByIncomingId.get(receipt.incomingMessageId);
        return Boolean(msg?.captionContent?.trim());
      });
      const overflowOwnerIncomingId =
        firstCaptionedItem?.incomingMessageId ?? deliveredItems[0]?.incomingMessageId;

      const mappingInputs: UpsertMessageSyncMappingInput[] = [];
      for (const receipt of deliveredItems) {
        const itemMsg = itemByIncomingId.get(receipt.incomingMessageId);
        if (!itemMsg) {
          continue;
        }
        const meta = extractIncomingPayloadMetadata(itemMsg.payloadJson);
        mappingInputs.push({
          userId: delivery.userId,
          sourceId: itemMsg.sourceId,
          incomingMessageId: itemMsg.id,
          deliveryId: delivery.id,
          destinationId: destination.id,
          sourceTelegramChannelId: itemMsg.telegramChannelId,
          sourceTelegramMessageId: itemMsg.telegramMessageId,
          sourceMediaGroupId: itemMsg.mediaGroupId,
          destinationTelegramChannelId: destination.telegramChannelId,
          destinationTelegramMessageId: receipt.destinationTelegramMessageId,
          destinationOverflowMessageIds:
            receipt.incomingMessageId === overflowOwnerIncomingId ? overflowIds : [],
          destinationMediaGroupId:
            receipt.destinationMediaGroupId ?? destinationMediaGroupId ?? null,
          originalMessageType: itemMsg.messageType,
          lastSyncedMediaFileUniqueId: meta.media?.fileUniqueId ?? null,
          lastSyncedEditFingerprint: itemMsg.editFingerprint,
          lastSyncedEditVersion: itemMsg.editVersion,
          deliveredAt,
        });
      }

      await repositories.messageSyncs.upsertManyMappings(mappingInputs);
      return;
    }

    const meta = extractIncomingPayloadMetadata(incomingMessage.payloadJson);
    const overflowIds =
      telegramDestinationMessageIds && telegramDestinationMessageIds.length > 1
        ? telegramDestinationMessageIds.slice(1)
        : [];

    await repositories.messageSyncs.upsertMapping({
      userId: delivery.userId,
      sourceId: incomingMessage.sourceId,
      incomingMessageId: incomingMessage.id,
      deliveryId: delivery.id,
      destinationId: destination.id,
      sourceTelegramChannelId: incomingMessage.telegramChannelId,
      sourceTelegramMessageId: incomingMessage.telegramMessageId,
      sourceMediaGroupId: incomingMessage.mediaGroupId,
      destinationTelegramChannelId: destination.telegramChannelId,
      destinationTelegramMessageId: telegramDestinationMessageId,
      destinationOverflowMessageIds: overflowIds,
      destinationMediaGroupId: destinationMediaGroupId ?? null,
      originalMessageType: incomingMessage.messageType,
      lastSyncedMediaFileUniqueId: meta.media?.fileUniqueId ?? null,
      lastSyncedEditFingerprint: incomingMessage.editFingerprint,
      lastSyncedEditVersion: incomingMessage.editVersion,
      deliveredAt,
    });
  };

  return {
    /**
     * Stage 1: Incoming Post Processing
     * Validates the persisted IncomingMessage (or sealed IncomingMediaGroup album), verifies User
     * and Source ownership/activity, and atomically writes the per-user distribution OutboxEvent.
     */
    async processIncomingPost(data: IncomingPostJobData): Promise<IncomingPostJobResult> {
      if (data.incomingMediaGroupId) {
        const group = await prisma.incomingMediaGroup.findFirst({
          where: {
            id: data.incomingMediaGroupId,
            ...(data.userId ? { userId: data.userId } : {}),
          },
          include: {
            user: true,
            source: true,
            items: true,
          },
        });

        if (!group) {
          throw new UnrecoverableError(
            `IncomingMediaGroup ${data.incomingMediaGroupId} no longer exists; skipping permanently`,
          );
        }

        const sortedItems = sortIncomingMessagesByTelegramOrder(group.items);
        const anchorItem = sortedItems[0];

        if (
          isRecordRetentionExpired(group) ||
          (anchorItem && isRecordRetentionExpired(anchorItem))
        ) {
          const now = new Date();
          await prisma.$transaction(async (tx) => {
            await tx.incomingMediaGroup.update({
              where: { id: group.id },
              data: { status: MediaGroupStatus.FAILED, processedAt: now },
            });
            if (sortedItems.length > 0) {
              await tx.incomingMessage.updateMany({
                where: { id: { in: sortedItems.map((i) => i.id) }, userId: group.userId },
                data: { status: IncomingMessageStatus.FAILED, processedAt: now },
              });
            }
          }, PIPELINE_TX_OPTIONS);
          logger.info(
            {
              component: 'pipeline-incoming',
              incomingMediaGroupId: group.id,
              userId: group.userId,
              reason: 'RETENTION_EXPIRED',
            },
            'Skipped incoming media album because it exceeded 24-hour retention period',
          );
          return {
            incomingPostId: anchorItem?.id ?? data.incomingPostId,
            userId: group.userId,
            status: 'skipped',
            userDistributionsQueued: 0,
          };
        }

        const albumEligibility = entitlementService
          ? await entitlementService.checkDistributionEligibility({ userId: group.userId })
          : { eligible: true as const };

        if (
          !anchorItem ||
          group.user.status !== UserStatus.ACTIVE ||
          group.source.status !== SourceStatus.ACTIVE ||
          !albumEligibility.eligible
        ) {
          if (!albumEligibility.eligible && albumEligibility.reason === 'INSUFFICIENT_CREDITS') {
            await entitlementService
              ?.notifyCreditEventIfNeeded({
                userId: group.userId,
                trigger:
                  albumEligibility.availableCreditBalance > 0
                    ? 'insufficient_credits_for_destinations'
                    : 'distribution_blocked',
                requiredCredits: albumEligibility.requiredCredits,
                availableCredits: albumEligibility.availableCreditBalance,
              })
              .catch(() => undefined);
          }
          const now = new Date();
          await prisma.$transaction(async (tx) => {
            await tx.incomingMediaGroup.update({
              where: { id: group.id },
              data: { status: MediaGroupStatus.SKIPPED, processedAt: now },
            });
            if (sortedItems.length > 0) {
              await tx.incomingMessage.updateMany({
                where: { id: { in: sortedItems.map((i) => i.id) }, userId: group.userId },
                data: { status: IncomingMessageStatus.SKIPPED, processedAt: now },
              });
            }
          }, PIPELINE_TX_OPTIONS);

          return {
            incomingPostId: anchorItem?.id ?? data.incomingPostId,
            userId: group.userId,
            status: 'skipped',
            userDistributionsQueued: 0,
          };
        }

        // If a recently arriving item slid `readyAt` slightly past now, wait out the bounded
        // remainder before sealing so all in-flight album items coalesce cleanly.
        for (let waitRound = 0; waitRound < 3; waitRound += 1) {
          const latestGroup =
            waitRound === 0
              ? group
              : await prisma.incomingMediaGroup.findUnique({ where: { id: group.id } });
          if (!latestGroup || latestGroup.status !== MediaGroupStatus.COLLECTING) {
            break;
          }
          const remainingMs = latestGroup.readyAt.getTime() - Date.now();
          if (remainingMs <= 0) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, Math.min(remainingMs, 5_000)));
        }

        const distJobId = buildUserDistributionJobId(group.userId, group.id);
        const dedupeKey = `user-dist:mg:${group.userId}:${group.id}`;

        const queuedCount = await prisma.$transaction(async (tx) => {
          // Serialize album sealing against any concurrently arriving late album item.
          await tx.$queryRaw`
            SELECT id FROM incoming_media_groups WHERE id = ${group.id} FOR UPDATE
          `;

          if (group.status === MediaGroupStatus.COLLECTING) {
            await tx.incomingMediaGroup.update({
              where: { id: group.id },
              data: { status: MediaGroupStatus.PROCESSING },
            });
          }

          const latestItems = await tx.incomingMessage.findMany({
            where: { incomingMediaGroupId: group.id, userId: group.userId },
          });
          const sealedItems = sortIncomingMessagesByTelegramOrder(latestItems);
          const sealedAnchor = sealedItems[0] ?? anchorItem;

          await tx.incomingMessage.updateMany({
            where: {
              id: { in: sealedItems.map((item) => item.id) },
              userId: group.userId,
              status: { in: [IncomingMessageStatus.RECEIVED, IncomingMessageStatus.QUEUED] },
            },
            data: { status: IncomingMessageStatus.PROCESSING },
          });

          return repositories.outbox.enqueueMany(
            [
              {
                queue: OutboxQueue.USER_DISTRIBUTION,
                jobName: JOB_NAMES.PREPARE_USER_DISTRIBUTION,
                jobId: distJobId,
                dedupeKey,
                aggregateType: 'IncomingMediaGroup',
                aggregateId: group.id,
                userId: group.userId,
                payloadJson: {
                  incomingPostId: sealedAnchor.id,
                  incomingMediaGroupId: group.id,
                  mediaGroupId: group.telegramMediaGroupId,
                  userId: group.userId,
                  sourceId: group.sourceId,
                  telegramChatId: group.telegramChannelId,
                  telegramMessageId: sealedAnchor.telegramMessageId,
                  ...(sealedAnchor.telegramUpdateId
                    ? { telegramUpdateId: sealedAnchor.telegramUpdateId }
                    : {}),
                  isEdited: false,
                  enqueuedAt: Date.now(),
                },
              },
            ],
            tx,
          );
        }, PIPELINE_TX_OPTIONS);

        notifyOutbox();

        logger.info(
          {
            component: 'pipeline-incoming',
            incomingMediaGroupId: group.id,
            mediaGroupId: group.telegramMediaGroupId,
            userId: group.userId,
            itemCount: sortedItems.length,
            userDistributionsQueued: queuedCount,
          },
          'Sealed incoming media album and dispatched user distribution job',
        );

        return {
          incomingPostId: anchorItem.id,
          userId: group.userId,
          status: 'dispatched',
          userDistributionsQueued: queuedCount,
        };
      }

      // Fast single-RTT atomic CTE for standard non-album, non-edited incoming posts.
      if (!data.isEdited) {
        if (entitlementService && data.userId) {
          const incomingEligibility = await entitlementService.checkDistributionEligibility({
            userId: data.userId,
          });
          if (!incomingEligibility.eligible) {
            if (incomingEligibility.reason === 'INSUFFICIENT_CREDITS') {
              await entitlementService
                .notifyCreditEventIfNeeded({
                  userId: data.userId,
                  trigger:
                    incomingEligibility.availableCreditBalance > 0
                      ? 'insufficient_credits_for_destinations'
                      : 'distribution_blocked',
                  requiredCredits: incomingEligibility.requiredCredits,
                  availableCredits: incomingEligibility.availableCreditBalance,
                })
                .catch(() => undefined);
            }
            await repositories.incomingMessages
              .updateStatusForUser(
                data.incomingPostId,
                data.userId,
                IncomingMessageStatus.SKIPPED,
                new Date(),
              )
              .catch(() => undefined);
            logger.info(
              {
                component: 'pipeline-incoming',
                incomingPostId: data.incomingPostId,
                userId: data.userId,
                accessState: incomingEligibility.accessState,
                reason: incomingEligibility.reason,
              },
              'Skipped incoming post processing due to account entitlement check',
            );
            return {
              incomingPostId: data.incomingPostId,
              userId: data.userId,
              status: 'skipped',
              userDistributionsQueued: 0,
            };
          }
        }

        const now = new Date();
        const retentionCutoff = computeRetentionCutoffUtc(now);
        const enqueuedAtMs = now.getTime();
        const outboxId = `ob_${randomUUID().replaceAll('-', '')}`;
        const userFilter = data.userId ?? null;

        const fastRows = await prisma.$queryRaw<
          Array<{
            readonly id: string;
            readonly userId: string;
            readonly sourceId: string;
            readonly userStatus: UserStatus;
            readonly sourceStatus: SourceStatus;
            readonly retentionExpired: boolean;
            readonly queuedCount: number;
          }>
        >`
          WITH target AS (
            SELECT
              im.id,
              im.user_id,
              im.source_id,
              im.telegram_channel_id,
              im.telegram_message_id,
              im.telegram_update_id,
              im.status AS incoming_status,
              (
                im.content_purged_at IS NOT NULL
                OR im.created_at <= ${retentionCutoff}
                OR im.received_at <= ${retentionCutoff}
              ) AS retention_expired,
              u.status AS user_status,
              s.status AS source_status
            FROM incoming_messages im
            INNER JOIN users u ON u.id = im.user_id
            INNER JOIN sources s ON s.id = im.source_id
            WHERE im.id = ${data.incomingPostId}
              AND (${userFilter}::text IS NULL OR im.user_id = ${userFilter})
            LIMIT 1
          ),
          updated_incoming AS (
            UPDATE incoming_messages im
            SET status = CASE
                  WHEN t.retention_expired
                    THEN 'FAILED'::"IncomingMessageStatus"
                  WHEN t.user_status <> 'ACTIVE'::"UserStatus" OR t.source_status <> 'ACTIVE'::"SourceStatus"
                    THEN 'SKIPPED'::"IncomingMessageStatus"
                  WHEN t.incoming_status IN (
                    'RECEIVED'::"IncomingMessageStatus",
                    'QUEUED'::"IncomingMessageStatus"
                  )
                    THEN 'PROCESSING'::"IncomingMessageStatus"
                  ELSE im.status
                END,
                processed_at = CASE
                  WHEN t.retention_expired
                    OR t.user_status <> 'ACTIVE'::"UserStatus"
                    OR t.source_status <> 'ACTIVE'::"SourceStatus"
                    THEN ${now}
                  ELSE im.processed_at
                END,
                updated_at = ${now}
            FROM target t
            WHERE im.id = t.id
              AND (
                t.retention_expired
                OR t.user_status <> 'ACTIVE'::"UserStatus"
                OR t.source_status <> 'ACTIVE'::"SourceStatus"
                OR t.incoming_status IN (
                  'RECEIVED'::"IncomingMessageStatus",
                  'QUEUED'::"IncomingMessageStatus"
                )
              )
            RETURNING im.id
          ),
          inserted_outbox AS (
            INSERT INTO outbox_events (
              id,
              queue,
              job_name,
              job_id,
              dedupe_key,
              aggregate_type,
              aggregate_id,
              user_id,
              payload_json,
              status,
              attempts,
              max_attempts,
              next_attempt_at,
              created_at,
              updated_at
            )
            SELECT
              ${outboxId},
              'USER_DISTRIBUTION'::"OutboxQueue",
              ${JOB_NAMES.PREPARE_USER_DISTRIBUTION},
              'user-dist__' || replace(t.user_id, ':', '_') || '__' || replace(t.id, ':', '_'),
              'user-dist:' || t.user_id || ':' || t.id,
              'IncomingMessage',
              t.id,
              t.user_id,
              jsonb_strip_nulls(jsonb_build_object(
                'incomingPostId', t.id,
                'userId', t.user_id,
                'sourceId', t.source_id,
                'telegramChatId', t.telegram_channel_id,
                'telegramMessageId', t.telegram_message_id,
                'telegramUpdateId', t.telegram_update_id,
                'isEdited', false,
                'enqueuedAt', ${enqueuedAtMs}::bigint
              )),
              'PENDING'::"OutboxStatus",
              0,
              10,
              ${now},
              ${now},
              ${now}
            FROM target t
            WHERE NOT t.retention_expired
              AND t.user_status = 'ACTIVE'::"UserStatus"
              AND t.source_status = 'ACTIVE'::"SourceStatus"
            ON CONFLICT (dedupe_key) DO NOTHING
            RETURNING id
          )
          SELECT
            t.id,
            t.user_id AS "userId",
            t.source_id AS "sourceId",
            t.user_status AS "userStatus",
            t.source_status AS "sourceStatus",
            t.retention_expired AS "retentionExpired",
            (SELECT COUNT(*)::int FROM inserted_outbox) AS "queuedCount"
          FROM target t
        `;

        const row = fastRows[0];
        if (!row) {
          throw new UnrecoverableError(
            `IncomingMessage ${data.incomingPostId} no longer exists; skipping permanently`,
          );
        }

        if (row.retentionExpired) {
          logger.info(
            {
              component: 'pipeline-incoming',
              incomingMessageId: row.id,
              userId: row.userId,
              reason: 'RETENTION_EXPIRED',
            },
            'Skipped incoming post because it exceeded 24-hour retention period',
          );
          return {
            incomingPostId: row.id,
            userId: row.userId,
            status: 'skipped',
            userDistributionsQueued: 0,
          };
        }

        if (row.userStatus !== UserStatus.ACTIVE) {
          logger.info(
            {
              component: 'pipeline-incoming',
              incomingMessageId: row.id,
              userId: row.userId,
              reason: 'USER_INACTIVE',
            },
            'Skipped incoming post because user account is not active',
          );
          return {
            incomingPostId: row.id,
            userId: row.userId,
            status: 'skipped',
            userDistributionsQueued: 0,
          };
        }

        if (row.sourceStatus !== SourceStatus.ACTIVE) {
          logger.info(
            {
              component: 'pipeline-incoming',
              incomingMessageId: row.id,
              userId: row.userId,
              sourceId: row.sourceId,
              reason: 'SOURCE_INACTIVE',
            },
            'Skipped incoming post because source registration is no longer active',
          );
          return {
            incomingPostId: row.id,
            userId: row.userId,
            status: 'skipped',
            userDistributionsQueued: 0,
          };
        }

        notifyOutbox();

        return {
          incomingPostId: row.id,
          userId: row.userId,
          status: 'dispatched',
          userDistributionsQueued: row.queuedCount,
        };
      }

      const incoming = await prisma.incomingMessage.findFirst({
        where: {
          id: data.incomingPostId,
          ...(data.userId ? { userId: data.userId } : {}),
        },
        include: {
          user: true,
          source: true,
        },
      });

      if (!incoming) {
        throw new UnrecoverableError(
          `IncomingMessage ${data.incomingPostId} no longer exists; skipping permanently`,
        );
      }

      if (isRecordRetentionExpired(incoming)) {
        await repositories.incomingMessages
          .updateStatusForUser(
            incoming.id,
            incoming.userId,
            IncomingMessageStatus.FAILED,
            new Date(),
          )
          .catch(() => undefined);
        logger.info(
          {
            component: 'pipeline-incoming',
            incomingMessageId: incoming.id,
            userId: incoming.userId,
            reason: 'RETENTION_EXPIRED',
          },
          'Skipped edited incoming post because it exceeded 24-hour retention period',
        );
        return {
          incomingPostId: incoming.id,
          userId: incoming.userId,
          status: 'skipped',
          userDistributionsQueued: 0,
        };
      }

      if (incoming.user.status !== UserStatus.ACTIVE) {
        await repositories.incomingMessages.updateStatusForUser(
          incoming.id,
          incoming.userId,
          IncomingMessageStatus.SKIPPED,
          new Date(),
        );
        logger.info(
          {
            component: 'pipeline-incoming',
            incomingMessageId: incoming.id,
            userId: incoming.userId,
            reason: 'USER_INACTIVE',
          },
          'Skipped incoming post because user account is not active',
        );
        return {
          incomingPostId: incoming.id,
          userId: incoming.userId,
          status: 'skipped',
          userDistributionsQueued: 0,
        };
      }

      if (entitlementService) {
        const eligibility = await entitlementService.checkDistributionEligibility({
          userId: incoming.userId,
          requiredCredits: 0,
        });
        if (!eligibility.eligible) {
          if (eligibility.reason === 'INSUFFICIENT_CREDITS') {
            await entitlementService
              .notifyCreditEventIfNeeded({
                userId: incoming.userId,
                trigger:
                  eligibility.availableCreditBalance > 0
                    ? 'insufficient_credits_for_destinations'
                    : 'distribution_blocked',
                requiredCredits: eligibility.requiredCredits,
                availableCredits: eligibility.availableCreditBalance,
              })
              .catch(() => undefined);
          }
          await repositories.incomingMessages.updateStatusForUser(
            incoming.id,
            incoming.userId,
            IncomingMessageStatus.SKIPPED,
            new Date(),
          );
          logger.info(
            {
              component: 'pipeline-incoming',
              incomingMessageId: incoming.id,
              userId: incoming.userId,
              reason: eligibility.reason,
              accessState: eligibility.accessState,
              isEdited: data.isEdited ?? false,
            },
            'Skipped incoming post edit because user lacks active distribution access',
          );
          return {
            incomingPostId: incoming.id,
            userId: incoming.userId,
            status: 'skipped',
            userDistributionsQueued: 0,
          };
        }
      }

      if (incoming.source.status !== SourceStatus.ACTIVE) {
        await repositories.incomingMessages.updateStatusForUser(
          incoming.id,
          incoming.userId,
          IncomingMessageStatus.SKIPPED,
          new Date(),
        );
        logger.info(
          {
            component: 'pipeline-incoming',
            incomingMessageId: incoming.id,
            userId: incoming.userId,
            sourceId: incoming.sourceId,
            reason: 'SOURCE_INACTIVE',
          },
          'Skipped incoming post because source registration is no longer active',
        );
        return {
          incomingPostId: incoming.id,
          userId: incoming.userId,
          status: 'skipped',
          userDistributionsQueued: 0,
        };
      }

      const editFingerprint = data.editFingerprint ?? incoming.editFingerprint ?? undefined;
      const editVersion = data.editVersion ?? incoming.editVersion;
      const editRevision =
        editFingerprint?.slice(0, 24) ??
        data.telegramUpdateId ??
        incoming.telegramUpdateId ??
        String(editVersion);
      const distJobId = buildUserDistributionJobId(incoming.userId, incoming.id, editRevision);
      const dedupeKey = `user-dist:${incoming.userId}:${incoming.id}:edit:${editRevision}`;

      const queuedCount = await prisma.$transaction(async (tx) => {
        if (
          incoming.status === IncomingMessageStatus.RECEIVED ||
          incoming.status === IncomingMessageStatus.QUEUED
        ) {
          await tx.incomingMessage.update({
            where: { id: incoming.id },
            data: { status: IncomingMessageStatus.PROCESSING },
          });
        }

        return repositories.outbox.enqueueMany(
          [
            {
              queue: OutboxQueue.USER_DISTRIBUTION,
              jobName: JOB_NAMES.PREPARE_USER_DISTRIBUTION,
              jobId: distJobId,
              dedupeKey,
              aggregateType: 'IncomingMessage',
              aggregateId: incoming.id,
              userId: incoming.userId,
              payloadJson: {
                incomingPostId: incoming.id,
                userId: incoming.userId,
                sourceId: incoming.sourceId,
                telegramChatId: incoming.telegramChannelId,
                telegramMessageId: incoming.telegramMessageId,
                ...(incoming.telegramUpdateId
                  ? { telegramUpdateId: incoming.telegramUpdateId }
                  : {}),
                isEdited: true,
                ...(editFingerprint ? { editFingerprint } : {}),
                editVersion,
                enqueuedAt: Date.now(),
              },
            },
          ],
          tx,
        );
      }, PIPELINE_TX_OPTIONS);

      notifyOutbox();

      return {
        incomingPostId: incoming.id,
        userId: incoming.userId,
        status: 'dispatched',
        userDistributionsQueued: queuedCount,
      };
    },

    /**
     * Stage 2: Per-User Distribution Preparation
     * Looks up the user's active posting-verified destinations, groups them by targetLanguage,
     * creates durable Delivery (and DeliveryMediaItem for albums) rows, deduplicates canonical
     * Translations (with row-level lock serialization), and writes transactional OutboxEvents.
     */
    async prepareUserDistribution(
      data: UserDistributionJobData,
    ): Promise<UserDistributionJobResult> {
      if (data.incomingMediaGroupId) {
        const [group, user, activeDestinations] = await Promise.all([
          prisma.incomingMediaGroup.findFirst({
            where: { id: data.incomingMediaGroupId, userId: data.userId },
            include: { items: true },
          }),
          repositories.users.findById(data.userId),
          repositories.destinations.listActiveByUserId(data.userId),
        ]);

        if (!group) {
          throw new UnrecoverableError(
            `IncomingMediaGroup ${data.incomingMediaGroupId} not found for user ${data.userId}`,
          );
        }

        const sortedItems = sortIncomingMessagesByTelegramOrder(group.items);
        const anchorItem = sortedItems[0];

        if (
          isRecordRetentionExpired(group) ||
          (anchorItem && isRecordRetentionExpired(anchorItem))
        ) {
          const now = new Date();
          await prisma.$transaction(async (tx) => {
            await tx.incomingMediaGroup.update({
              where: { id: group.id },
              data: { status: MediaGroupStatus.FAILED, processedAt: now },
            });
            if (sortedItems.length > 0) {
              await tx.incomingMessage.updateMany({
                where: { id: { in: sortedItems.map((i) => i.id) }, userId: data.userId },
                data: { status: IncomingMessageStatus.FAILED, processedAt: now },
              });
            }
          }, PIPELINE_TX_OPTIONS);
          return {
            incomingPostId: anchorItem?.id ?? data.incomingPostId,
            userId: data.userId,
            status: 'skipped',
            destinationsMatched: 0,
            uniqueLanguages: 0,
            translationsQueued: 0,
            deliveriesQueued: 0,
          };
        }

        const eligibleDestinations = activeDestinations.filter((dest) => dest.botCanPost);
        const albumRequiredCredits = Math.max(1, eligibleDestinations.length);
        const albumDistEligibility =
          entitlementService && eligibleDestinations.length > 0
            ? await entitlementService.checkDistributionEligibility({
                userId: data.userId,
                requiredCredits: albumRequiredCredits,
              })
            : { eligible: true as const };

        if (
          !anchorItem ||
          !user ||
          user.status !== UserStatus.ACTIVE ||
          eligibleDestinations.length === 0 ||
          !albumDistEligibility.eligible
        ) {
          if (
            !albumDistEligibility.eligible &&
            albumDistEligibility.reason === 'INSUFFICIENT_CREDITS'
          ) {
            await entitlementService
              ?.notifyCreditEventIfNeeded({
                userId: data.userId,
                trigger:
                  albumDistEligibility.availableCreditBalance > 0
                    ? 'insufficient_credits_for_destinations'
                    : 'distribution_blocked',
                requiredCredits: albumDistEligibility.requiredCredits,
                availableCredits: albumDistEligibility.availableCreditBalance,
                ...(eligibleDestinations.length > 0
                  ? { activeDestinations: eligibleDestinations.length }
                  : {}),
              })
              .catch(() => undefined);
          }
          const now = new Date();
          await prisma.$transaction(async (tx) => {
            await tx.incomingMediaGroup.update({
              where: { id: group.id },
              data: { status: MediaGroupStatus.SKIPPED, processedAt: now },
            });
            if (sortedItems.length > 0) {
              await tx.incomingMessage.updateMany({
                where: { id: { in: sortedItems.map((i) => i.id) }, userId: data.userId },
                data: { status: IncomingMessageStatus.SKIPPED, processedAt: now },
              });
            }
          }, PIPELINE_TX_OPTIONS);

          return {
            incomingPostId: anchorItem?.id ?? data.incomingPostId,
            userId: data.userId,
            status: 'skipped',
            destinationsMatched: 0,
            uniqueLanguages: 0,
            translationsQueued: 0,
            deliveriesQueued: 0,
          };
        }

        const destinationsByLanguage = new Map<string, Destination[]>();
        for (const destination of eligibleDestinations) {
          const lang = destination.targetLanguage.trim().toLowerCase();
          const bucket = destinationsByLanguage.get(lang);
          if (bucket) {
            bucket.push(destination);
          } else {
            destinationsByLanguage.set(lang, [destination]);
          }
        }
        const sortedLanguages = [...destinationsByLanguage.keys()].sort();

        // Map each captioned album item to its content fingerprint.
        const itemFingerprints = new Map<string, string>();
        const sampleItemByFingerprint = new Map<string, IncomingMessage>();
        for (const item of sortedItems) {
          const rawCaption = (item.captionContent ?? '').trim();
          if (rawCaption.length > 0) {
            const fp = item.contentFingerprint ?? computeContentFingerprint(rawCaption);
            itemFingerprints.set(item.id, fp);
            if (!sampleItemByFingerprint.has(fp)) {
              sampleItemByFingerprint.set(fp, item);
            }
          }
        }
        const sortedFingerprints = [...sampleItemByFingerprint.keys()].sort();
        const configFingerprint = computeTranslationConfigFingerprint(user.settings);
        const provider = translationExecutor.provider.trim().toLowerCase();

        const txResult = await prisma.$transaction(async (tx) => {
          // Phase 9 all-or-nothing atomic batch credit reservation (1 credit per destination for the whole album).
          const existingDeliveries = await tx.delivery.findMany({
            where: {
              userId: data.userId,
              incomingMessageId: anchorItem.id,
              destinationId: { in: eligibleDestinations.map((dest) => dest.id) },
            },
            select: { id: true, destinationId: true, status: true },
          });
          const existingByDestId = new Map(
            existingDeliveries.map((row) => [row.destinationId, row]),
          );
          const deliveryIdByDestId = new Map<string, string>();
          const targetDeliveryIds: string[] = [];
          for (const dest of eligibleDestinations) {
            const existingRow = existingByDestId.get(dest.id);
            if (existingRow) {
              deliveryIdByDestId.set(dest.id, existingRow.id);
              if (existingRow.status === DeliveryStatus.PENDING) {
                targetDeliveryIds.push(existingRow.id);
              }
            } else {
              const newId = `dl_${randomUUID().replaceAll('-', '')}`;
              deliveryIdByDestId.set(dest.id, newId);
              targetDeliveryIds.push(newId);
            }
          }

          const batchReservation = entitlementService
            ? await entitlementService.reserveBatchDeliveryCredits({
                userId: data.userId,
                deliveryIds: targetDeliveryIds,
                tx,
              })
            : {
                ok: true as const,
                exempted: false,
                reservedCredits: 0,
                newlyReservedCount: 0,
                alreadyReservedCount: 0,
                remainingBalance: 0,
                availableBalance: 0,
              };

          if (!batchReservation.ok) {
            const skippedAt = new Date();
            await tx.incomingMediaGroup.update({
              where: { id: group.id },
              data: { status: MediaGroupStatus.SKIPPED, processedAt: skippedAt },
            });
            if (sortedItems.length > 0) {
              await tx.incomingMessage.updateMany({
                where: { id: { in: sortedItems.map((i) => i.id) }, userId: data.userId },
                data: { status: IncomingMessageStatus.SKIPPED, processedAt: skippedAt },
              });
            }
            return {
              skipped: true as const,
              batchReservation,
              translationsQueued: 0,
              deliveriesQueued: 0,
            };
          }

          const outboxToEnqueue: EnqueueOutboxEventInput[] = [];

          for (const targetLanguage of sortedLanguages) {
            const groupDestinations = destinationsByLanguage.get(targetLanguage) ?? [];
            const translationByFingerprint = new Map<
              string,
              {
                readonly id: string;
                readonly status: TranslationStatus;
                readonly sampleIncomingId: string;
              }
            >();

            for (const fp of sortedFingerprints) {
              const sampleItem = sampleItemByFingerprint.get(fp);
              if (!sampleItem) continue;

              const translation = await tx.translation.upsert({
                where: {
                  contentFingerprint_configFingerprint_targetLanguage_provider: {
                    contentFingerprint: fp,
                    configFingerprint,
                    targetLanguage,
                    provider,
                  },
                },
                create: {
                  sourceIncomingMessageId: sampleItem.id,
                  contentFingerprint: fp,
                  configFingerprint,
                  sourceLanguage: user.settings?.defaultSourceLanguage ?? null,
                  targetLanguage,
                  provider,
                  status: TranslationStatus.PENDING,
                },
                update: {},
              });

              const lockedRows = await tx.$queryRaw<
                Array<{ id: string; status: TranslationStatus }>
              >`
                SELECT id, status FROM translations WHERE id = ${translation.id} FOR UPDATE
              `;
              let lockedStatus = lockedRows[0]?.status ?? translation.status;

              if (lockedStatus === TranslationStatus.FAILED) {
                await tx.translation.update({
                  where: { id: translation.id },
                  data: { status: TranslationStatus.PENDING, errorCode: null, errorMessage: null },
                });
                lockedStatus = TranslationStatus.PENDING;
              }

              translationByFingerprint.set(fp, {
                id: translation.id,
                status: lockedStatus,
                sampleIncomingId: sampleItem.id,
              });
            }

            const firstCaptionedItem = sortedItems.find((item) => itemFingerprints.has(item.id));
            const firstFp = firstCaptionedItem
              ? itemFingerprints.get(firstCaptionedItem.id)
              : undefined;
            const primaryTranslationId = firstFp
              ? (translationByFingerprint.get(firstFp)?.id ?? null)
              : null;

            const allTranslationsCompleted =
              sortedFingerprints.length === 0 ||
              [...translationByFingerprint.values()].every(
                (entry) => entry.status === TranslationStatus.COMPLETED,
              );

            const groupDeliveries = await repositories.deliveries.ensureManyForUser(
              groupDestinations.map((destination) => {
                const allocatedId = deliveryIdByDestId.get(destination.id);
                return {
                  ...(allocatedId ? { id: allocatedId } : {}),
                  userId: data.userId,
                  incomingMessageId: anchorItem.id,
                  incomingMediaGroupId: group.id,
                  destinationId: destination.id,
                  translationId: primaryTranslationId,
                  status: DeliveryStatus.PENDING,
                  exemptAtDelivery: batchReservation.exempted,
                };
              }),
              tx,
            );

            // Persist exact ordered item-to-delivery relationships for every album item.
            const mediaItemInputs = groupDeliveries.flatMap((delivery) =>
              sortedItems.map((item, idx) => {
                const meta = extractIncomingPayloadMetadata(item.payloadJson);
                const fp = itemFingerprints.get(item.id);
                const itemTranslationId = fp
                  ? (translationByFingerprint.get(fp)?.id ?? null)
                  : null;
                return {
                  deliveryId: delivery.id,
                  userId: data.userId,
                  incomingMessageId: item.id,
                  itemOrder: idx,
                  mediaKind: meta.media?.kind ?? item.messageType.toLowerCase(),
                  sourceTelegramMessageId: item.telegramMessageId,
                  translationId: itemTranslationId,
                };
              }),
            );
            await repositories.deliveries.ensureMediaItems(mediaItemInputs, tx);

            if (allTranslationsCompleted) {
              for (const delivery of groupDeliveries) {
                if (delivery.status === DeliveryStatus.PENDING) {
                  outboxToEnqueue.push({
                    queue: OutboxQueue.DELIVERIES,
                    jobName: JOB_NAMES.DELIVER_POST,
                    jobId: buildDeliveryJobId(delivery.id),
                    dedupeKey: `delivery:${delivery.id}`,
                    aggregateType: 'Delivery',
                    aggregateId: delivery.id,
                    userId: delivery.userId,
                    payloadJson: {
                      deliveryRecordId: delivery.id,
                      userId: delivery.userId,
                      incomingPostId: anchorItem.id,
                      incomingMediaGroupId: group.id,
                      destinationChannelId: delivery.destinationId,
                      translationId: primaryTranslationId,
                      targetLanguage,
                      enqueuedAt: Date.now(),
                    },
                  });
                }
              }
            } else {
              for (const [fp, entry] of translationByFingerprint.entries()) {
                if (entry.status !== TranslationStatus.COMPLETED) {
                  outboxToEnqueue.push({
                    queue: OutboxQueue.TRANSLATIONS,
                    jobName: JOB_NAMES.TRANSLATE_POST,
                    jobId: buildTranslationJobId(entry.id, targetLanguage, configFingerprint),
                    dedupeKey: `translation:${entry.id}`,
                    aggregateType: 'Translation',
                    aggregateId: entry.id,
                    userId: null,
                    payloadJson: {
                      translationId: entry.id,
                      incomingPostId: entry.sampleIncomingId,
                      contentFingerprint: fp,
                      targetLanguage,
                      profileHash: configFingerprint,
                      provider,
                      enqueuedAt: Date.now(),
                    },
                  });
                }
              }
            }
          }

          const translationInputs = outboxToEnqueue.filter(
            (entry) => entry.queue === OutboxQueue.TRANSLATIONS,
          );
          const deliveryInputs = outboxToEnqueue.filter(
            (entry) => entry.queue === OutboxQueue.DELIVERIES,
          );

          const [translationsQueued, deliveriesQueued] = await Promise.all([
            repositories.outbox.enqueueMany(translationInputs, tx),
            repositories.outbox.enqueueMany(deliveryInputs, tx),
          ]);

          const processedAt = new Date();
          await tx.incomingMediaGroup.update({
            where: { id: group.id },
            data: { status: MediaGroupStatus.PROCESSED, processedAt },
          });
          await tx.incomingMessage.updateMany({
            where: { id: { in: sortedItems.map((i) => i.id) }, userId: data.userId },
            data: { status: IncomingMessageStatus.PROCESSED, processedAt },
          });

          return { skipped: false as const, translationsQueued, deliveriesQueued };
        }, PIPELINE_TX_OPTIONS);

        if (txResult.skipped) {
          if (txResult.batchReservation.reason === 'INSUFFICIENT_CREDITS') {
            await entitlementService
              ?.notifyCreditEventIfNeeded({
                userId: data.userId,
                trigger:
                  txResult.batchReservation.availableBalance > 0
                    ? 'insufficient_credits_for_destinations'
                    : 'distribution_blocked',
                requiredCredits: txResult.batchReservation.requiredCredits,
                availableCredits: txResult.batchReservation.availableBalance,
                activeDestinations: eligibleDestinations.length,
              })
              .catch(() => undefined);
          }
          logger.info(
            {
              component: 'pipeline-distribution',
              incomingMediaGroupId: group.id,
              userId: data.userId,
              reason: txResult.batchReservation.reason,
              requiredCredits: txResult.batchReservation.requiredCredits,
              availableBalance: txResult.batchReservation.availableBalance,
            },
            'Skipped album distribution because atomic all-or-nothing batch credit reservation failed',
          );
          return {
            incomingPostId: anchorItem.id,
            userId: data.userId,
            status: 'skipped',
            destinationsMatched: 0,
            uniqueLanguages: 0,
            translationsQueued: 0,
            deliveriesQueued: 0,
          };
        }

        notifyOutbox();

        logger.info(
          {
            component: 'pipeline-distribution',
            incomingMediaGroupId: group.id,
            mediaGroupId: group.telegramMediaGroupId,
            userId: data.userId,
            itemCount: sortedItems.length,
            destinationsMatched: eligibleDestinations.length,
            uniqueLanguages: sortedLanguages.length,
            translationsQueued: txResult.translationsQueued,
            deliveriesQueued: txResult.deliveriesQueued,
          },
          'Prepared per-user media album distribution plan and enqueued downstream outbox events',
        );

        return {
          incomingPostId: anchorItem.id,
          userId: data.userId,
          status: 'prepared',
          destinationsMatched: eligibleDestinations.length,
          uniqueLanguages: sortedLanguages.length,
          translationsQueued: txResult.translationsQueued,
          deliveriesQueued: txResult.deliveriesQueued,
        };
      }

      if (data.isEdited) {
        const [incoming, user, activeDestinations, existingMappings, existingDeliveries] =
          await Promise.all([
            repositories.incomingMessages.findByIdForUser(data.incomingPostId, data.userId),
            repositories.users.findById(data.userId),
            repositories.destinations.listActiveByUserId(data.userId),
            repositories.messageSyncs.listMappingsForIncomingMessage(
              data.incomingPostId,
              data.userId,
            ),
            prisma.delivery.findMany({
              where: {
                userId: data.userId,
                incomingMessageId: data.incomingPostId,
              },
            }),
          ]);

        if (!incoming) {
          throw new UnrecoverableError(
            `Edited IncomingMessage ${data.incomingPostId} not found for user ${data.userId}`,
          );
        }

        if (
          incoming.contentPurgedAt !== null ||
          isMessageContentExpired(incoming.createdAt) ||
          isMessageContentExpired(incoming.receivedAt)
        ) {
          return {
            incomingPostId: incoming.id,
            userId: data.userId,
            status: 'skipped',
            destinationsMatched: 0,
            uniqueLanguages: 0,
            translationsQueued: 0,
            deliveriesQueued: 0,
          };
        }

        const editEligibility = entitlementService
          ? await entitlementService.checkDistributionEligibility({
              userId: data.userId,
              requiredCredits: 0,
            })
          : { eligible: true as const };

        if (!user || user.status !== UserStatus.ACTIVE || !editEligibility.eligible) {
          return {
            incomingPostId: incoming.id,
            userId: data.userId,
            status: 'skipped',
            destinationsMatched: 0,
            uniqueLanguages: 0,
            translationsQueued: 0,
            deliveriesQueued: 0,
          };
        }

        const editVersion = data.editVersion ?? incoming.editVersion;
        if (incoming.editVersion > editVersion) {
          logger.debug(
            {
              component: 'pipeline-edit-sync',
              incomingMessageId: incoming.id,
              userId: data.userId,
              jobEditVersion: editVersion,
              currentEditVersion: incoming.editVersion,
            },
            'Skipping superseded edit distribution job',
          );
          return {
            incomingPostId: incoming.id,
            userId: data.userId,
            status: 'skipped',
            destinationsMatched: 0,
            uniqueLanguages: 0,
            translationsQueued: 0,
            deliveriesQueued: 0,
          };
        }

        const translatableText = (incoming.textContent ?? incoming.captionContent ?? '').trim();
        const editFingerprint =
          data.editFingerprint ??
          incoming.editFingerprint ??
          computeContentFingerprint(`${incoming.messageType}:${translatableText}:${editVersion}`);

        const activeDestById = new Map(
          activeDestinations.filter((dest) => dest.botCanPost).map((dest) => [dest.id, dest]),
        );

        interface EditSyncTarget {
          readonly destination: Destination;
          readonly mapping: MessageSyncMapping | null;
          readonly deliveryId: string | null;
        }

        const targets: EditSyncTarget[] = [];
        const mappedDestinationIds = new Set<string>();

        for (const mapping of existingMappings) {
          mappedDestinationIds.add(mapping.destinationId);
          const activeDest = activeDestById.get(mapping.destinationId);
          if (!activeDest) {
            continue;
          }
          // Idempotency: skip destinations already synced to this exact edit fingerprint.
          if (mapping.lastSyncedEditFingerprint === editFingerprint) {
            continue;
          }
          targets.push({
            destination: activeDest,
            mapping,
            deliveryId: mapping.deliveryId,
          });
        }

        if (editResendAfterFailureEnabled) {
          for (const priorDelivery of existingDeliveries) {
            if (mappedDestinationIds.has(priorDelivery.destinationId)) {
              continue;
            }
            // Only recover standalone FAILED deliveries; never auto-resend UNCERTAIN/DELIVERED/album rows.
            if (
              priorDelivery.status !== DeliveryStatus.FAILED ||
              priorDelivery.incomingMediaGroupId !== null
            ) {
              continue;
            }
            const activeDest = activeDestById.get(priorDelivery.destinationId);
            if (!activeDest) {
              continue;
            }
            targets.push({
              destination: activeDest,
              mapping: null,
              deliveryId: priorDelivery.id,
            });
          }
        }

        if (targets.length === 0) {
          return {
            incomingPostId: incoming.id,
            userId: data.userId,
            status: 'skipped',
            destinationsMatched: 0,
            uniqueLanguages: 0,
            translationsQueued: 0,
            deliveriesQueued: 0,
          };
        }

        const targetsByLanguage = new Map<string, EditSyncTarget[]>();
        for (const target of targets) {
          const lang = target.destination.targetLanguage.trim().toLowerCase();
          const bucket = targetsByLanguage.get(lang);
          if (bucket) {
            bucket.push(target);
          } else {
            targetsByLanguage.set(lang, [target]);
          }
        }
        const sortedLanguages = [...targetsByLanguage.keys()].sort();

        const hasTranslatableText = translatableText.length > 0;
        const contentFingerprint = hasTranslatableText
          ? (incoming.contentFingerprint ?? computeContentFingerprint(translatableText))
          : null;
        const configFingerprint = computeTranslationConfigFingerprint(user.settings);
        const provider = translationExecutor.provider.trim().toLowerCase();

        const txResult = await prisma.$transaction(async (tx) => {
          const outboxToEnqueue: EnqueueOutboxEventInput[] = [];
          const destById = new Map(targets.map((t) => [t.destination.id, t.destination]));

          if (!hasTranslatableText || !contentFingerprint) {
            const syncRows = await repositories.messageSyncs.ensureEditSyncsForUser(
              targets.map((target) => ({
                userId: data.userId,
                incomingMessageId: incoming.id,
                deliveryId: target.deliveryId,
                mappingId: target.mapping?.id ?? null,
                destinationId: target.destination.id,
                translationId: null,
                editFingerprint,
                editVersion,
                sourceEditedAt: incoming.sourceEditedAt,
                fallbackPolicy: editFailureFallbackPolicy,
                status: EditSyncStatus.PENDING,
              })),
              tx,
            );

            for (const sync of syncRows) {
              const dest = destById.get(sync.destinationId);
              if (sync.status === EditSyncStatus.PENDING && dest) {
                outboxToEnqueue.push({
                  queue: OutboxQueue.DELIVERIES,
                  jobName: JOB_NAMES.SYNC_EDITED_POST,
                  jobId: buildEditSyncJobId(sync.id),
                  dedupeKey: `edit-sync:${sync.id}`,
                  aggregateType: 'DeliveryEditSync',
                  aggregateId: sync.id,
                  userId: sync.userId,
                  payloadJson: {
                    deliveryRecordId: sync.deliveryId ?? sync.id,
                    editSyncRecordId: sync.id,
                    userId: sync.userId,
                    incomingPostId: incoming.id,
                    destinationChannelId: dest.id,
                    translationId: null,
                    targetLanguage: dest.targetLanguage.trim().toLowerCase(),
                    enqueuedAt: Date.now(),
                  },
                });
              }
            }
          } else {
            for (const targetLanguage of sortedLanguages) {
              const groupTargets = targetsByLanguage.get(targetLanguage) ?? [];

              const translation = await tx.translation.upsert({
                where: {
                  contentFingerprint_configFingerprint_targetLanguage_provider: {
                    contentFingerprint,
                    configFingerprint,
                    targetLanguage,
                    provider,
                  },
                },
                create: {
                  sourceIncomingMessageId: incoming.id,
                  contentFingerprint,
                  configFingerprint,
                  sourceLanguage: user.settings?.defaultSourceLanguage ?? null,
                  targetLanguage,
                  provider,
                  status: TranslationStatus.PENDING,
                },
                update: {},
              });

              const lockedRows = await tx.$queryRaw<
                Array<{ id: string; status: TranslationStatus }>
              >`
                SELECT id, status FROM translations WHERE id = ${translation.id} FOR UPDATE
              `;
              const lockedStatus = lockedRows[0]?.status ?? translation.status;

              const syncRows = await repositories.messageSyncs.ensureEditSyncsForUser(
                groupTargets.map((target) => ({
                  userId: data.userId,
                  incomingMessageId: incoming.id,
                  deliveryId: target.deliveryId,
                  mappingId: target.mapping?.id ?? null,
                  destinationId: target.destination.id,
                  translationId: translation.id,
                  editFingerprint,
                  editVersion,
                  sourceEditedAt: incoming.sourceEditedAt,
                  fallbackPolicy: editFailureFallbackPolicy,
                  status: EditSyncStatus.PENDING,
                })),
                tx,
              );

              if (lockedStatus === TranslationStatus.COMPLETED) {
                for (const sync of syncRows) {
                  if (sync.status === EditSyncStatus.PENDING) {
                    outboxToEnqueue.push({
                      queue: OutboxQueue.DELIVERIES,
                      jobName: JOB_NAMES.SYNC_EDITED_POST,
                      jobId: buildEditSyncJobId(sync.id),
                      dedupeKey: `edit-sync:${sync.id}`,
                      aggregateType: 'DeliveryEditSync',
                      aggregateId: sync.id,
                      userId: sync.userId,
                      payloadJson: {
                        deliveryRecordId: sync.deliveryId ?? sync.id,
                        editSyncRecordId: sync.id,
                        userId: sync.userId,
                        incomingPostId: incoming.id,
                        destinationChannelId: sync.destinationId,
                        translationId: translation.id,
                        targetLanguage,
                        enqueuedAt: Date.now(),
                      },
                    });
                  }
                }
              } else {
                const isResetFromFailed = lockedStatus === TranslationStatus.FAILED;
                if (isResetFromFailed) {
                  await tx.translation.update({
                    where: { id: translation.id },
                    data: {
                      status: TranslationStatus.PENDING,
                      errorCode: null,
                      errorMessage: null,
                    },
                  });
                }

                const baseTranslationJobId = buildTranslationJobId(
                  translation.id,
                  targetLanguage,
                  configFingerprint,
                );
                const retryToken = isResetFromFailed ? String(Date.now()) : undefined;
                outboxToEnqueue.push({
                  queue: OutboxQueue.TRANSLATIONS,
                  jobName: JOB_NAMES.TRANSLATE_POST,
                  jobId: retryToken
                    ? `${baseTranslationJobId}__r${retryToken}`
                    : baseTranslationJobId,
                  dedupeKey: retryToken
                    ? `translation:${translation.id}:r:${retryToken}`
                    : `translation:${translation.id}`,
                  aggregateType: 'Translation',
                  aggregateId: translation.id,
                  userId: null,
                  payloadJson: {
                    translationId: translation.id,
                    incomingPostId: incoming.id,
                    contentFingerprint,
                    targetLanguage,
                    profileHash: configFingerprint,
                    provider,
                    enqueuedAt: Date.now(),
                  },
                });
              }
            }
          }

          const translationInputs = outboxToEnqueue.filter(
            (entry) => entry.queue === OutboxQueue.TRANSLATIONS,
          );
          const deliveryInputs = outboxToEnqueue.filter(
            (entry) => entry.queue === OutboxQueue.DELIVERIES,
          );

          const [translationsQueued, deliveriesQueued] = await Promise.all([
            repositories.outbox.enqueueMany(translationInputs, tx),
            repositories.outbox.enqueueMany(deliveryInputs, tx),
          ]);

          return { translationsQueued, deliveriesQueued };
        }, PIPELINE_TX_OPTIONS);

        notifyOutbox();

        logger.info(
          {
            component: 'pipeline-edit-sync',
            incomingMessageId: incoming.id,
            userId: data.userId,
            editVersion,
            destinationsMatched: targets.length,
            uniqueLanguages: sortedLanguages.length,
            translationsQueued: txResult.translationsQueued,
            deliveriesQueued: txResult.deliveriesQueued,
          },
          'Prepared per-user edited post synchronization plan',
        );

        return {
          incomingPostId: incoming.id,
          userId: data.userId,
          status: 'prepared',
          destinationsMatched: targets.length,
          uniqueLanguages: sortedLanguages.length,
          translationsQueued: txResult.translationsQueued,
          deliveriesQueued: txResult.deliveriesQueued,
        };
      }

      const [incoming, userMetaRows, activeDestinations] = await Promise.all([
        repositories.incomingMessages.findByIdForUser(data.incomingPostId, data.userId),
        prisma.$queryRaw<
          Array<{
            readonly id: string;
            readonly status: UserStatus;
            readonly defaultSourceLanguage: string | null;
            readonly translationTone: string | null;
            readonly translationInstructions: string | null;
            readonly preserveFormatting: boolean | null;
          }>
        >`
          SELECT
            u.id,
            u.status,
            us.default_source_language AS "defaultSourceLanguage",
            us.translation_tone AS "translationTone",
            us.translation_instructions AS "translationInstructions",
            us.preserve_formatting AS "preserveFormatting"
          FROM users u
          LEFT JOIN user_settings us ON us.user_id = u.id
          WHERE u.id = ${data.userId}
          LIMIT 1
        `,
        repositories.destinations.listActiveByUserId(data.userId),
      ]);

      const userMeta = userMetaRows[0] ?? null;
      const userSettingsProfile: TranslationConfigProfile | null =
        userMeta && userMeta.translationTone !== null
          ? {
              translationTone: userMeta.translationTone,
              translationInstructions: userMeta.translationInstructions,
              preserveFormatting: userMeta.preserveFormatting ?? true,
            }
          : null;

      if (!incoming) {
        throw new UnrecoverableError(
          `IncomingMessage ${data.incomingPostId} not found for user ${data.userId}`,
        );
      }

      if (isRecordRetentionExpired(incoming)) {
        await repositories.incomingMessages
          .updateStatusForUser(
            incoming.id,
            incoming.userId,
            IncomingMessageStatus.FAILED,
            new Date(),
          )
          .catch(() => undefined);
        logger.info(
          {
            component: 'pipeline-distribution',
            incomingMessageId: incoming.id,
            userId: data.userId,
            reason: 'RETENTION_EXPIRED',
          },
          'Skipped distribution preparation because message exceeded 24-hour retention period',
        );
        return {
          incomingPostId: incoming.id,
          userId: data.userId,
          status: 'skipped',
          destinationsMatched: 0,
          uniqueLanguages: 0,
          translationsQueued: 0,
          deliveriesQueued: 0,
        };
      }

      const eligibleDestinations = activeDestinations.filter((dest) => dest.botCanPost);
      const requiredPostCredits = Math.max(1, eligibleDestinations.length);
      const distEligibility =
        entitlementService && eligibleDestinations.length > 0
          ? await entitlementService.checkDistributionEligibility({
              userId: data.userId,
              requiredCredits: requiredPostCredits,
            })
          : { eligible: true as const };

      if (
        !userMeta ||
        userMeta.status !== UserStatus.ACTIVE ||
        eligibleDestinations.length === 0 ||
        !distEligibility.eligible
      ) {
        if (!distEligibility.eligible && distEligibility.reason === 'INSUFFICIENT_CREDITS') {
          await entitlementService
            ?.notifyCreditEventIfNeeded({
              userId: data.userId,
              trigger:
                distEligibility.availableCreditBalance > 0
                  ? 'insufficient_credits_for_destinations'
                  : 'distribution_blocked',
              requiredCredits: distEligibility.requiredCredits,
              availableCredits: distEligibility.availableCreditBalance,
              ...(eligibleDestinations.length > 0
                ? { activeDestinations: eligibleDestinations.length }
                : {}),
            })
            .catch(() => undefined);
        }
        await repositories.incomingMessages.updateStatusForUser(
          incoming.id,
          incoming.userId,
          IncomingMessageStatus.SKIPPED,
          new Date(),
        );
        logger.info(
          {
            component: 'pipeline-distribution',
            incomingMessageId: incoming.id,
            userId: data.userId,
            eligibleDestinations: eligibleDestinations.length,
          },
          'Skipped distribution preparation: user inactive, insufficient credits, or no active verified destinations',
        );
        return {
          incomingPostId: incoming.id,
          userId: data.userId,
          status: 'skipped',
          destinationsMatched: 0,
          uniqueLanguages: 0,
          translationsQueued: 0,
          deliveriesQueued: 0,
        };
      }

      // Group destinations by normalized target language, sorted alphabetically to guarantee
      // deterministic lock acquisition order across concurrent transactions.
      const destinationsByLanguage = new Map<string, Destination[]>();
      for (const destination of eligibleDestinations) {
        const lang = destination.targetLanguage.trim().toLowerCase();
        const group = destinationsByLanguage.get(lang);
        if (group) {
          group.push(destination);
        } else {
          destinationsByLanguage.set(lang, [destination]);
        }
      }
      const sortedLanguages = [...destinationsByLanguage.keys()].sort();

      const translatableText = (incoming.textContent ?? incoming.captionContent ?? '').trim();
      const hasTranslatableText = translatableText.length > 0;
      const contentFingerprint = hasTranslatableText
        ? (incoming.contentFingerprint ?? computeContentFingerprint(translatableText))
        : null;
      const configFingerprint = computeTranslationConfigFingerprint(userSettingsProfile);
      const provider = translationExecutor.provider.trim().toLowerCase();
      const now = new Date();
      const enqueuedAtMs = now.getTime();

      let translationsQueued = 0;
      let deliveriesQueued = 0;
      let batchSkippedReservation: {
        readonly reason: 'ACCOUNT_SUSPENDED' | 'PAYMENT_REQUIRED' | 'INSUFFICIENT_CREDITS';
        readonly requiredCredits: number;
        readonly availableBalance: number;
      } | null = null;

      if (!hasTranslatableText || !contentFingerprint) {
        // Pure media post without text/caption: atomic transaction combines all-or-nothing
        // batch credit reservation + delivery creation + outbox + PROCESSED.
        const destIds = eligibleDestinations.map((dest) => dest.id);
        const destLangs = eligibleDestinations.map((dest) =>
          dest.targetLanguage.trim().toLowerCase(),
        );
        const idempotencyKeys = eligibleDestinations.map((dest) =>
          buildDeliveryIdempotencyKey(data.userId, incoming.id, dest.id),
        );

        const mediaPlanResult = await prisma.$transaction(async (tx) => {
          const existingDeliveries = await tx.delivery.findMany({
            where: {
              userId: data.userId,
              incomingMessageId: incoming.id,
              destinationId: { in: destIds },
            },
            select: { id: true, destinationId: true, status: true },
          });
          const existingByDestId = new Map(
            existingDeliveries.map((row) => [row.destinationId, row]),
          );
          const deliveryIds: string[] = [];
          const targetDeliveryIds: string[] = [];
          for (const dest of eligibleDestinations) {
            const existingRow = existingByDestId.get(dest.id);
            if (existingRow) {
              deliveryIds.push(existingRow.id);
              if (existingRow.status === DeliveryStatus.PENDING) {
                targetDeliveryIds.push(existingRow.id);
              }
            } else {
              const newId = `dl_${randomUUID().replaceAll('-', '')}`;
              deliveryIds.push(newId);
              targetDeliveryIds.push(newId);
            }
          }

          const batchReservation = entitlementService
            ? await entitlementService.reserveBatchDeliveryCredits({
                userId: data.userId,
                deliveryIds: targetDeliveryIds,
                tx,
              })
            : {
                ok: true as const,
                exempted: false,
                reservedCredits: 0,
                newlyReservedCount: 0,
                alreadyReservedCount: 0,
                remainingBalance: 0,
                availableBalance: 0,
              };

          if (!batchReservation.ok) {
            await tx.incomingMessage.updateMany({
              where: { id: incoming.id, userId: incoming.userId },
              data: { status: IncomingMessageStatus.SKIPPED, processedAt: now },
            });
            return {
              skipped: true as const,
              batchReservation,
              deliveriesQueued: 0,
            };
          }

          const exemptAtDelivery = batchReservation.exempted;
          const mediaPlanRows = await tx.$queryRaw<Array<{ readonly deliveriesQueued: number }>>`
            WITH dest_rows AS (
              SELECT *
              FROM UNNEST(
                ${deliveryIds}::text[],
                ${destIds}::text[],
                ${destLangs}::text[],
                ${idempotencyKeys}::text[]
              ) AS d(delivery_id, destination_id, target_language, idempotency_key)
            ),
            ins_deliveries AS (
              INSERT INTO deliveries (
                id,
                user_id,
                incoming_message_id,
                incoming_media_group_id,
                destination_id,
                translation_id,
                idempotency_key,
                status,
                exempt_at_delivery,
                created_at,
                updated_at
              )
              SELECT
                d.delivery_id,
                ${data.userId},
                ${incoming.id},
                NULL,
                d.destination_id,
                NULL,
                d.idempotency_key,
                'PENDING'::"DeliveryStatus",
                ${exemptAtDelivery},
                ${now},
                ${now}
              FROM dest_rows d
              ON CONFLICT (user_id, incoming_message_id, destination_id)
              DO UPDATE SET updated_at = deliveries.updated_at
              RETURNING id, user_id, destination_id, status
            ),
            ins_outbox AS (
              INSERT INTO outbox_events (
                id,
                queue,
                job_name,
                job_id,
                dedupe_key,
                aggregate_type,
                aggregate_id,
                user_id,
                payload_json,
                status,
                attempts,
                max_attempts,
                next_attempt_at,
                created_at,
                updated_at
              )
              SELECT
                'ob_' || replace(gen_random_uuid()::text, '-', ''),
                'DELIVERIES'::"OutboxQueue",
                ${JOB_NAMES.DELIVER_POST},
                'delivery__' || replace(idel.id, ':', '_'),
                'delivery:' || idel.id,
                'Delivery',
                idel.id,
                idel.user_id,
                jsonb_build_object(
                  'deliveryRecordId', idel.id,
                  'userId', idel.user_id,
                  'incomingPostId', ${incoming.id}::text,
                  'destinationChannelId', idel.destination_id,
                  'translationId', NULL::text,
                  'targetLanguage', d.target_language,
                  'enqueuedAt', ${enqueuedAtMs}::bigint
                ),
                'PENDING'::"OutboxStatus",
                0,
                10,
                ${now},
                ${now},
                ${now}
              FROM ins_deliveries idel
              INNER JOIN dest_rows d ON d.destination_id = idel.destination_id
              WHERE idel.status = 'PENDING'::"DeliveryStatus"
              ON CONFLICT (dedupe_key) DO NOTHING
              RETURNING id
            ),
            upd_incoming AS (
              UPDATE incoming_messages
              SET status = 'PROCESSED'::"IncomingMessageStatus",
                  processed_at = ${now},
                  updated_at = ${now}
              WHERE id = ${incoming.id}
              RETURNING id
            )
            SELECT (SELECT COUNT(*)::int FROM ins_outbox) AS "deliveriesQueued"
          `;

          return {
            skipped: false as const,
            deliveriesQueued: mediaPlanRows[0]?.deliveriesQueued ?? 0,
          };
        }, PIPELINE_TX_OPTIONS);

        if (mediaPlanResult.skipped) {
          batchSkippedReservation = mediaPlanResult.batchReservation;
        } else {
          deliveriesQueued = mediaPlanResult.deliveriesQueued;
        }
      } else {
        // Step 2a (1 RTT autocommit): ensure canonical Translation rows exist for ALL grouped languages
        // in one batch and reset any FAILED rows back to PENDING without holding locks across RTTs.
        const newTranslationIds = sortedLanguages.map(
          () => `tr_${randomUUID().replaceAll('-', '')}`,
        );
        const defaultSourceLanguage = userMeta.defaultSourceLanguage ?? null;

        await prisma.$queryRaw`
          WITH ins AS (
            INSERT INTO translations (
              id,
              source_incoming_message_id,
              content_fingerprint,
              config_fingerprint,
              source_language,
              target_language,
              provider,
              status,
              created_at,
              updated_at
            )
            SELECT
              r.id,
              ${incoming.id},
              ${contentFingerprint},
              ${configFingerprint},
              ${defaultSourceLanguage},
              r.lang,
              ${provider},
              'PENDING'::"TranslationStatus",
              ${now},
              ${now}
            FROM UNNEST(${newTranslationIds}::text[], ${sortedLanguages}::text[]) AS r(id, lang)
            ON CONFLICT (content_fingerprint, config_fingerprint, target_language, provider) DO NOTHING
            RETURNING id
          ),
          reset_failed AS (
            UPDATE translations
            SET status = 'PENDING'::"TranslationStatus",
                error_code = NULL,
                error_message = NULL,
                updated_at = ${now}
            WHERE content_fingerprint = ${contentFingerprint}
              AND config_fingerprint = ${configFingerprint}
              AND provider = ${provider}
              AND target_language = ANY(${sortedLanguages}::text[])
              AND status = 'FAILED'::"TranslationStatus"
            RETURNING id
          )
          SELECT (SELECT COUNT(*)::int FROM ins) AS "insertedCount"
        `;

        // Step 2b (atomic transaction): atomically lock user_entitlements FOR UPDATE & reserve
        // ALL N credits (all-or-nothing), then acquire PostgreSQL FOR SHARE locks on all translation
        // rows, create all Deliveries, enqueue Translation or Delivery outbox events, and mark PROCESSED.
        const destIds = eligibleDestinations.map((dest) => dest.id);
        const destLangs = eligibleDestinations.map((dest) =>
          dest.targetLanguage.trim().toLowerCase(),
        );
        const idempotencyKeys = eligibleDestinations.map((dest) =>
          buildDeliveryIdempotencyKey(data.userId, incoming.id, dest.id),
        );
        const sanitizedConfigFp = configFingerprint.trim().replaceAll(':', '_');

        const textPlanResult = await prisma.$transaction(async (tx) => {
          const existingDeliveries = await tx.delivery.findMany({
            where: {
              userId: data.userId,
              incomingMessageId: incoming.id,
              destinationId: { in: destIds },
            },
            select: { id: true, destinationId: true, status: true },
          });
          const existingByDestId = new Map(
            existingDeliveries.map((row) => [row.destinationId, row]),
          );
          const deliveryIds: string[] = [];
          const targetDeliveryIds: string[] = [];
          for (const dest of eligibleDestinations) {
            const existingRow = existingByDestId.get(dest.id);
            if (existingRow) {
              deliveryIds.push(existingRow.id);
              if (existingRow.status === DeliveryStatus.PENDING) {
                targetDeliveryIds.push(existingRow.id);
              }
            } else {
              const newId = `dl_${randomUUID().replaceAll('-', '')}`;
              deliveryIds.push(newId);
              targetDeliveryIds.push(newId);
            }
          }

          const batchReservation = entitlementService
            ? await entitlementService.reserveBatchDeliveryCredits({
                userId: data.userId,
                deliveryIds: targetDeliveryIds,
                tx,
              })
            : {
                ok: true as const,
                exempted: false,
                reservedCredits: 0,
                newlyReservedCount: 0,
                alreadyReservedCount: 0,
                remainingBalance: 0,
                availableBalance: 0,
              };

          if (!batchReservation.ok) {
            await tx.incomingMessage.updateMany({
              where: { id: incoming.id, userId: incoming.userId },
              data: { status: IncomingMessageStatus.SKIPPED, processedAt: now },
            });
            return {
              skipped: true as const,
              batchReservation,
              translationsQueued: 0,
              deliveriesQueued: 0,
            };
          }

          const exemptAtDelivery = batchReservation.exempted;
          const planRows = await tx.$queryRaw<
            Array<{ readonly translationsQueued: number; readonly deliveriesQueued: number }>
          >`
            WITH dest_rows AS (
              SELECT *
              FROM UNNEST(
                ${deliveryIds}::text[],
                ${destIds}::text[],
                ${destLangs}::text[],
                ${idempotencyKeys}::text[]
              ) AS d(delivery_id, destination_id, target_language, idempotency_key)
            ),
            locked_translations AS (
              SELECT id, target_language, status
              FROM translations
              WHERE content_fingerprint = ${contentFingerprint}
                AND config_fingerprint = ${configFingerprint}
                AND provider = ${provider}
                AND target_language = ANY(${sortedLanguages}::text[])
              ORDER BY target_language ASC
              FOR SHARE
            ),
            ins_deliveries AS (
              INSERT INTO deliveries (
                id,
                user_id,
                incoming_message_id,
                incoming_media_group_id,
                destination_id,
                translation_id,
                idempotency_key,
                status,
                exempt_at_delivery,
                created_at,
                updated_at
              )
              SELECT
                d.delivery_id,
                ${data.userId},
                ${incoming.id},
                NULL,
                d.destination_id,
                lt.id,
                d.idempotency_key,
                'PENDING'::"DeliveryStatus",
                ${exemptAtDelivery},
                ${now},
                ${now}
              FROM dest_rows d
              INNER JOIN locked_translations lt ON lt.target_language = d.target_language
              ON CONFLICT (user_id, incoming_message_id, destination_id)
              DO UPDATE SET updated_at = deliveries.updated_at
              RETURNING id, user_id, destination_id, translation_id, status
            ),
            ins_delivery_outbox AS (
              INSERT INTO outbox_events (
                id,
                queue,
                job_name,
                job_id,
                dedupe_key,
                aggregate_type,
                aggregate_id,
                user_id,
                payload_json,
                status,
                attempts,
                max_attempts,
                next_attempt_at,
                created_at,
                updated_at
              )
              SELECT
                'ob_' || replace(gen_random_uuid()::text, '-', ''),
                'DELIVERIES'::"OutboxQueue",
                ${JOB_NAMES.DELIVER_POST},
                'delivery__' || replace(idel.id, ':', '_'),
                'delivery:' || idel.id,
                'Delivery',
                idel.id,
                idel.user_id,
                jsonb_build_object(
                  'deliveryRecordId', idel.id,
                  'userId', idel.user_id,
                  'incomingPostId', ${incoming.id}::text,
                  'destinationChannelId', idel.destination_id,
                  'translationId', lt.id,
                  'targetLanguage', lt.target_language,
                  'enqueuedAt', ${enqueuedAtMs}::bigint
                ),
                'PENDING'::"OutboxStatus",
                0,
                10,
                ${now},
                ${now},
                ${now}
              FROM ins_deliveries idel
              INNER JOIN locked_translations lt ON lt.id = idel.translation_id
              WHERE lt.status = 'COMPLETED'::"TranslationStatus"
                AND idel.status = 'PENDING'::"DeliveryStatus"
              ON CONFLICT (dedupe_key) DO NOTHING
              RETURNING id
            ),
            ins_translation_outbox AS (
              INSERT INTO outbox_events (
                id,
                queue,
                job_name,
                job_id,
                dedupe_key,
                aggregate_type,
                aggregate_id,
                user_id,
                payload_json,
                status,
                attempts,
                max_attempts,
                next_attempt_at,
                created_at,
                updated_at
              )
              SELECT
                'ob_' || replace(gen_random_uuid()::text, '-', ''),
                'TRANSLATIONS'::"OutboxQueue",
                ${JOB_NAMES.TRANSLATE_POST},
                'translation__' || replace(lt.id, ':', '_') || '__' || replace(lt.target_language, ':', '_') || '__' || ${sanitizedConfigFp}::text,
                'translation:' || lt.id,
                'Translation',
                lt.id,
                NULL,
                jsonb_build_object(
                  'translationId', lt.id,
                  'incomingPostId', ${incoming.id}::text,
                  'contentFingerprint', ${contentFingerprint}::text,
                  'targetLanguage', lt.target_language,
                  'profileHash', ${configFingerprint}::text,
                  'provider', ${provider}::text,
                  'enqueuedAt', ${enqueuedAtMs}::bigint
                ),
                'PENDING'::"OutboxStatus",
                0,
                10,
                ${now},
                ${now},
                ${now}
              FROM locked_translations lt
              WHERE lt.status <> 'COMPLETED'::"TranslationStatus"
              ON CONFLICT (dedupe_key) DO NOTHING
              RETURNING id
            ),
            upd_incoming AS (
              UPDATE incoming_messages
              SET status = 'PROCESSED'::"IncomingMessageStatus",
                  processed_at = ${now},
                  updated_at = ${now}
              WHERE id = ${incoming.id}
              RETURNING id
            )
            SELECT
              (SELECT COUNT(*)::int FROM ins_translation_outbox) AS "translationsQueued",
              (SELECT COUNT(*)::int FROM ins_delivery_outbox) AS "deliveriesQueued"
          `;

          return {
            skipped: false as const,
            translationsQueued: planRows[0]?.translationsQueued ?? 0,
            deliveriesQueued: planRows[0]?.deliveriesQueued ?? 0,
          };
        }, PIPELINE_TX_OPTIONS);

        if (textPlanResult.skipped) {
          batchSkippedReservation = textPlanResult.batchReservation;
        } else {
          translationsQueued = textPlanResult.translationsQueued;
          deliveriesQueued = textPlanResult.deliveriesQueued;
        }
      }

      if (batchSkippedReservation) {
        if (batchSkippedReservation.reason === 'INSUFFICIENT_CREDITS') {
          await entitlementService
            ?.notifyCreditEventIfNeeded({
              userId: data.userId,
              trigger:
                batchSkippedReservation.availableBalance > 0
                  ? 'insufficient_credits_for_destinations'
                  : 'distribution_blocked',
              requiredCredits: batchSkippedReservation.requiredCredits,
              availableCredits: batchSkippedReservation.availableBalance,
              activeDestinations: eligibleDestinations.length,
            })
            .catch(() => undefined);
        }
        logger.info(
          {
            component: 'pipeline-distribution',
            incomingMessageId: incoming.id,
            userId: data.userId,
            reason: batchSkippedReservation.reason,
            requiredCredits: batchSkippedReservation.requiredCredits,
            availableBalance: batchSkippedReservation.availableBalance,
            eligibleDestinations: eligibleDestinations.length,
          },
          'Skipped distribution preparation because atomic all-or-nothing batch credit reservation failed',
        );
        return {
          incomingPostId: incoming.id,
          userId: data.userId,
          status: 'skipped',
          destinationsMatched: 0,
          uniqueLanguages: 0,
          translationsQueued: 0,
          deliveriesQueued: 0,
        };
      }

      notifyOutbox();

      logger.info(
        {
          component: 'pipeline-distribution',
          incomingMessageId: incoming.id,
          userId: data.userId,
          destinationsMatched: eligibleDestinations.length,
          uniqueLanguages: sortedLanguages.length,
          translationsQueued,
          deliveriesQueued,
        },
        'Prepared per-user distribution plan and enqueued downstream outbox events',
      );

      return {
        incomingPostId: incoming.id,
        userId: data.userId,
        status: 'prepared',
        destinationsMatched: eligibleDestinations.length,
        uniqueLanguages: sortedLanguages.length,
        translationsQueued,
        deliveriesQueued,
      };
    },

    /**
     * Stage 3: Translation Processing
     * Loads source text and user translation settings from PostgreSQL (never from Redis payload),
     * runs the pluggable translation executor outside any DB lock, applies the configured failure
     * policy (`retry` | `hold` | `skip`) without ever sending broken content, then atomically marks
     * Translation COMPLETED and enqueues DELIVERIES OutboxEvents for ALL waiting deliveries.
     */
    async executeTranslation(
      data: TranslationJobData,
      attemptMeta?: JobAttemptMeta,
    ): Promise<TranslationJobResult> {
      const startedAt = Date.now();
      const targetLanguage = data.targetLanguage.trim().toLowerCase();
      const profileHash = data.profileHash ?? 'default';
      const provider = (data.provider ?? translationExecutor.provider).trim().toLowerCase();
      const queueWaitMs =
        typeof attemptMeta?.jobTimestamp === 'number'
          ? Math.max(0, startedAt - attemptMeta.jobTimestamp)
          : undefined;

      const [translation, sourceMessageRows] = await Promise.all([
        data.translationId
          ? repositories.translations.findById(data.translationId)
          : data.contentFingerprint
            ? prisma.translation.findUnique({
                where: {
                  contentFingerprint_configFingerprint_targetLanguage_provider: {
                    contentFingerprint: data.contentFingerprint,
                    configFingerprint: profileHash,
                    targetLanguage,
                    provider,
                  },
                },
              })
            : Promise.resolve(null),
        prisma.$queryRaw<
          Array<{
            readonly id: string;
            readonly textContent: string | null;
            readonly captionContent: string | null;
            readonly contentFingerprint: string | null;
            readonly createdAt: Date;
            readonly receivedAt: Date;
            readonly contentPurgedAt: Date | null;
            readonly defaultSourceLanguage: string | null;
            readonly translationTone: string | null;
            readonly translationInstructions: string | null;
            readonly preserveFormatting: boolean | null;
          }>
        >`
          SELECT
            im.id,
            im.text_content AS "textContent",
            im.caption_content AS "captionContent",
            im.content_fingerprint AS "contentFingerprint",
            im.created_at AS "createdAt",
            im.received_at AS "receivedAt",
            im.content_purged_at AS "contentPurgedAt",
            us.default_source_language AS "defaultSourceLanguage",
            us.translation_tone AS "translationTone",
            us.translation_instructions AS "translationInstructions",
            us.preserve_formatting AS "preserveFormatting"
          FROM incoming_messages im
          LEFT JOIN user_settings us ON us.user_id = im.user_id
          WHERE im.id = ${data.incomingPostId}
          LIMIT 1
        `,
      ]);

      if (!translation) {
        throw new UnrecoverableError(
          `Translation record not found for job (incomingPostId=${data.incomingPostId}, targetLanguage=${targetLanguage})`,
        );
      }

      const enqueueReadyDeliveriesForTranslationInTx = async (
        tx: Prisma.TransactionClient,
        translationId: string,
      ): Promise<number> => {
        const now = new Date();
        const enqueuedAtMs = now.getTime();

        // Fast single-RTT CTE inside TX: atomically locks & enqueues ALL non-album PENDING deliveries
        // and ALL PENDING edit syncs, and checks whether any multi-caption album deliveries await this translation.
        const fastFanoutRows = await tx.$queryRaw<
          Array<{ readonly queuedCount: number; readonly hasPendingAlbums: boolean }>
        >`
          WITH locked_single_deliveries AS (
            SELECT
              d.id,
              d.user_id,
              d.incoming_message_id,
              d.destination_id,
              d.translation_id,
              dest.target_language
            FROM deliveries d
            INNER JOIN destinations dest ON dest.id = d.destination_id
            WHERE d.status = 'PENDING'::"DeliveryStatus"
              AND d.incoming_media_group_id IS NULL
              AND d.translation_id = ${translationId}
            ORDER BY d.id ASC
            FOR UPDATE OF d
          ),
          locked_edit_syncs AS (
            SELECT
              des.id,
              des.user_id,
              des.incoming_message_id,
              des.delivery_id,
              des.destination_id,
              des.translation_id,
              dest.target_language
            FROM delivery_edit_syncs des
            INNER JOIN destinations dest ON dest.id = des.destination_id
            WHERE des.status = 'PENDING'::"EditSyncStatus"
              AND des.translation_id = ${translationId}
            ORDER BY des.id ASC
            FOR UPDATE OF des
          ),
          ins_delivery_outbox AS (
            INSERT INTO outbox_events (
              id,
              queue,
              job_name,
              job_id,
              dedupe_key,
              aggregate_type,
              aggregate_id,
              user_id,
              payload_json,
              status,
              attempts,
              max_attempts,
              next_attempt_at,
              created_at,
              updated_at
            )
            SELECT
              'ob_' || replace(gen_random_uuid()::text, '-', ''),
              'DELIVERIES'::"OutboxQueue",
              ${JOB_NAMES.DELIVER_POST},
              'delivery__' || replace(ld.id, ':', '_'),
              'delivery:' || ld.id,
              'Delivery',
              ld.id,
              ld.user_id,
              jsonb_build_object(
                'deliveryRecordId', ld.id,
                'userId', ld.user_id,
                'incomingPostId', ld.incoming_message_id,
                'destinationChannelId', ld.destination_id,
                'translationId', COALESCE(ld.translation_id, ${translationId}::text),
                'targetLanguage', ld.target_language,
                'enqueuedAt', ${enqueuedAtMs}::bigint
              ),
              'PENDING'::"OutboxStatus",
              0,
              10,
              ${now},
              ${now},
              ${now}
            FROM locked_single_deliveries ld
            ON CONFLICT (dedupe_key) DO NOTHING
            RETURNING id
          ),
          ins_edit_outbox AS (
            INSERT INTO outbox_events (
              id,
              queue,
              job_name,
              job_id,
              dedupe_key,
              aggregate_type,
              aggregate_id,
              user_id,
              payload_json,
              status,
              attempts,
              max_attempts,
              next_attempt_at,
              created_at,
              updated_at
            )
            SELECT
              'ob_' || replace(gen_random_uuid()::text, '-', ''),
              'DELIVERIES'::"OutboxQueue",
              ${JOB_NAMES.SYNC_EDITED_POST},
              'edit-sync__' || replace(les.id, ':', '_'),
              'edit-sync:' || les.id,
              'DeliveryEditSync',
              les.id,
              les.user_id,
              jsonb_build_object(
                'deliveryRecordId', COALESCE(les.delivery_id, les.id),
                'editSyncRecordId', les.id,
                'userId', les.user_id,
                'incomingPostId', les.incoming_message_id,
                'destinationChannelId', les.destination_id,
                'translationId', COALESCE(les.translation_id, ${translationId}::text),
                'targetLanguage', les.target_language,
                'enqueuedAt', ${enqueuedAtMs}::bigint
              ),
              'PENDING'::"OutboxStatus",
              0,
              10,
              ${now},
              ${now},
              ${now}
            FROM locked_edit_syncs les
            ON CONFLICT (dedupe_key) DO NOTHING
            RETURNING id
          )
          SELECT
            (
              (SELECT COUNT(*)::int FROM ins_delivery_outbox) +
              (SELECT COUNT(*)::int FROM ins_edit_outbox)
            ) AS "queuedCount",
            EXISTS (
              SELECT 1
              FROM deliveries d
              WHERE d.status = 'PENDING'::"DeliveryStatus"
                AND d.incoming_media_group_id IS NOT NULL
                AND (
                  d.translation_id = ${translationId}
                  OR EXISTS (
                    SELECT 1
                    FROM delivery_media_items dmi
                    WHERE dmi.delivery_id = d.id
                      AND dmi.translation_id = ${translationId}
                  )
                )
            ) AS "hasPendingAlbums"
        `;

        const singleQueued = fastFanoutRows[0]?.queuedCount ?? 0;
        const hasPendingAlbums = Boolean(fastFanoutRows[0]?.hasPendingAlbums);

        if (!hasPendingAlbums) {
          return singleQueued;
        }

        // Multi-caption album path: lock album delivery rows FOR UPDATE in deterministic ID order,
        // then query a fresh READ COMMITTED snapshot so concurrent album caption completions serialize safely.
        const lockedAlbumIds = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT d.id
          FROM deliveries d
          WHERE d.status = 'PENDING'::"DeliveryStatus"
            AND d.incoming_media_group_id IS NOT NULL
            AND (
              d.translation_id = ${translationId}
              OR EXISTS (
                SELECT 1
                FROM delivery_media_items dmi
                WHERE dmi.delivery_id = d.id
                  AND dmi.translation_id = ${translationId}
              )
            )
          ORDER BY d.id ASC
          FOR UPDATE OF d
        `;

        if (lockedAlbumIds.length === 0) {
          return singleQueued;
        }

        const waitingAlbumDeliveries = await tx.delivery.findMany({
          where: {
            id: { in: lockedAlbumIds.map((row) => row.id) },
            status: DeliveryStatus.PENDING,
          },
          include: {
            destination: {
              select: {
                id: true,
                targetLanguage: true,
              },
            },
            mediaItems: {
              select: {
                translationId: true,
                translation: {
                  select: {
                    status: true,
                  },
                },
              },
            },
          },
        });

        const readyAlbumDeliveries = waitingAlbumDeliveries.filter((delivery) => {
          if (delivery.mediaItems.length === 0) {
            return true;
          }
          // Multi-caption album: wait until EVERY captioned item's translation is COMPLETED.
          return delivery.mediaItems.every(
            (item) =>
              item.translationId === null ||
              item.translationId === translationId ||
              item.translation?.status === TranslationStatus.COMPLETED,
          );
        });

        if (readyAlbumDeliveries.length === 0) {
          return singleQueued;
        }

        const albumQueued = await repositories.outbox.enqueueMany(
          readyAlbumDeliveries.map((delivery) => ({
            queue: OutboxQueue.DELIVERIES,
            jobName: JOB_NAMES.DELIVER_POST,
            jobId: buildDeliveryJobId(delivery.id),
            dedupeKey: `delivery:${delivery.id}`,
            aggregateType: 'Delivery',
            aggregateId: delivery.id,
            userId: delivery.userId,
            payloadJson: {
              deliveryRecordId: delivery.id,
              userId: delivery.userId,
              incomingPostId: delivery.incomingMessageId,
              ...(delivery.incomingMediaGroupId
                ? { incomingMediaGroupId: delivery.incomingMediaGroupId }
                : {}),
              destinationChannelId: delivery.destinationId,
              translationId: delivery.translationId ?? translationId,
              targetLanguage: delivery.destination.targetLanguage,
              enqueuedAt: Date.now(),
            },
          })),
          tx,
        );

        return singleQueued + albumQueued;
      };

      const enqueuePendingDeliveriesForTranslation = async (
        translationId: string,
      ): Promise<number> => {
        return prisma.$transaction(
          (tx) => enqueueReadyDeliveriesForTranslationInTx(tx, translationId),
          PIPELINE_TX_OPTIONS,
        );
      };

      // Idempotency shortcut: translation already completed -> ensure downstream delivery fan-out only.
      if (translation.status === TranslationStatus.COMPLETED) {
        const deliveriesQueued = await enqueuePendingDeliveriesForTranslation(translation.id);
        if (deliveriesQueued > 0) {
          notifyOutbox();
        }
        return {
          translationId: translation.id,
          incomingPostId: data.incomingPostId,
          targetLanguage: translation.targetLanguage,
          cached: true,
          deliveriesQueued,
          durationMs: Date.now() - startedAt,
        };
      }

      const sourceMessage = sourceMessageRows[0];
      if (!sourceMessage) {
        const orphanedDeliveries = await prisma
          .$transaction(async (tx) => {
            await tx.translation
              .update({
                where: { id: translation.id },
                data: {
                  status: TranslationStatus.FAILED,
                  errorCode: 'RETENTION_EXPIRED',
                  errorMessage: 'Source message no longer exists (deleted after retention period)',
                },
              })
              .catch(() => undefined);
            const pendingToCancel = await tx.delivery.findMany({
              where: {
                status: DeliveryStatus.PENDING,
                OR: [
                  { translationId: translation.id },
                  { mediaItems: { some: { translationId: translation.id } } },
                ],
              },
              select: { id: true, userId: true },
            });
            if (pendingToCancel.length > 0) {
              await tx.delivery.updateMany({
                where: { id: { in: pendingToCancel.map((d) => d.id) } },
                data: {
                  status: DeliveryStatus.CANCELLED,
                  reconciliationNote:
                    'Cancelled: source message was deleted after 24-hour retention period',
                  lastError: 'Source message deleted before translation completed',
                },
              });
            }
            return pendingToCancel;
          }, PIPELINE_TX_OPTIONS)
          .catch(() => []);

        if (entitlementService && orphanedDeliveries.length > 0) {
          await Promise.all(
            orphanedDeliveries.map((d) =>
              entitlementService
                .releaseDeliveryCreditReservation({
                  userId: d.userId,
                  deliveryId: d.id,
                  reason: 'RETENTION_DEADLINE_EXPIRED',
                  notifyUser: false,
                })
                .catch(() => undefined),
            ),
          );
        }

        throw new UnrecoverableError(
          `Sample IncomingMessage ${data.incomingPostId} not found for translation ${translation.id}`,
        );
      }

      if (isRecordRetentionExpired(sourceMessage) || isRecordRetentionExpired(translation)) {
        const cancelledDeliveries = await prisma.$transaction(async (tx) => {
          await tx.translation.update({
            where: { id: translation.id },
            data: {
              status: TranslationStatus.FAILED,
              errorCode: 'RETENTION_EXPIRED',
              errorMessage: 'Source message content expired after 24-hour retention period',
            },
          });
          const pendingToCancel = await tx.delivery.findMany({
            where: {
              status: DeliveryStatus.PENDING,
              OR: [
                { translationId: translation.id },
                { mediaItems: { some: { translationId: translation.id } } },
              ],
            },
            select: { id: true, userId: true },
          });
          if (pendingToCancel.length > 0) {
            await tx.delivery.updateMany({
              where: { id: { in: pendingToCancel.map((d) => d.id) } },
              data: {
                status: DeliveryStatus.CANCELLED,
                reconciliationNote:
                  'Cancelled: message exceeded 24-hour content retention deadline',
                lastError: 'Expired before translation completed (24-hour retention limit)',
              },
            });
          }
          await tx.deliveryEditSync.updateMany({
            where: {
              status: EditSyncStatus.PENDING,
              translationId: translation.id,
            },
            data: {
              status: EditSyncStatus.FAILED,
              errorCode: 'RETENTION_EXPIRED',
              lastError: 'Source message content expired after 24-hour retention period',
            },
          });
          return pendingToCancel;
        }, PIPELINE_TX_OPTIONS);

        if (entitlementService && cancelledDeliveries.length > 0) {
          await Promise.all(
            cancelledDeliveries.map((d) =>
              entitlementService
                .releaseDeliveryCreditReservation({
                  userId: d.userId,
                  deliveryId: d.id,
                  reason: 'RETENTION_DEADLINE_EXPIRED',
                  notifyUser: false,
                })
                .catch(() => undefined),
            ),
          );
        }

        return {
          translationId: translation.id,
          incomingPostId: data.incomingPostId,
          targetLanguage: translation.targetLanguage,
          cached: false,
          deliveriesQueued: 0,
          durationMs: Date.now() - startedAt,
        };
      }

      const rawContent = sourceMessage.textContent ?? sourceMessage.captionContent ?? '';
      // Guard against translating newer text under an older edit's contentFingerprint if a rapid
      // subsequent edit already updated IncomingMessage before this translation job ran.
      if (
        sourceMessage.contentFingerprint &&
        sourceMessage.contentFingerprint !== translation.contentFingerprint &&
        computeContentFingerprint(rawContent) !== translation.contentFingerprint &&
        computeContentFingerprint(rawContent.trim()) !== translation.contentFingerprint
      ) {
        await prisma.$transaction(async (tx) => {
          await tx.deliveryEditSync.updateMany({
            where: {
              status: EditSyncStatus.PENDING,
              translationId: translation.id,
            },
            data: {
              status: EditSyncStatus.SKIPPED,
              errorCode: 'SUPERSEDED_BY_NEWER_EDIT',
              lastError: 'Source message was edited again before this translation executed',
            },
          });
        }, PIPELINE_TX_OPTIONS);

        return {
          translationId: translation.id,
          incomingPostId: data.incomingPostId,
          targetLanguage: translation.targetLanguage,
          cached: false,
          deliveriesQueued: 0,
          durationMs: Date.now() - startedAt,
        };
      }

      const userSettings: TranslationConfigProfile | null =
        sourceMessage.translationTone !== null
          ? {
              translationTone: sourceMessage.translationTone,
              translationInstructions: sourceMessage.translationInstructions,
              preserveFormatting: sourceMessage.preserveFormatting ?? true,
            }
          : null;
      const attemptNumber = (attemptMeta?.attemptsMade ?? 0) + 1;
      const maxAttempts = attemptMeta?.maxAttempts ?? 1;

      // Respect shared per-provider cooldown (e.g. active 429 Retry-After) BEFORE calling external API.
      if (providerCooldown) {
        const remainingCooldownMs = await providerCooldown.getRemainingCooldownMs(
          translation.provider,
        );
        if (remainingCooldownMs > 0) {
          const jitteredDelayMs = computeRetryDelayMs(
            resolveProviderRetryPolicy(translation.provider),
            attemptNumber,
            { retryAfterMs: remainingCooldownMs, retryAfterJitterCeilingMs: 300 },
          );
          logTranslationOperation(logger, {
            event: 'translation_rate_limited',
            jobId: attemptMeta?.jobId,
            translationId: translation.id,
            provider: translation.provider,
            targetLanguage: translation.targetLanguage,
            attemptNumber,
            maxAttempts,
            errorType: 'TRANSLATION_PROVIDER_COOLDOWN',
            errorCategory: 'temporary',
            retryDelayMs: jitteredDelayMs,
            nextRetryAt: computeNextRetryAt(jitteredDelayMs),
            finalStatus: 'RETRYING',
          });
          throw new TranslationRateLimitedSignal(jitteredDelayMs, translation.provider, 'cooldown');
        }
      }

      const translationExecStart = Date.now();
      let executionResult: TranslationExecutionResponse;

      try {
        executionResult = await translationExecutor.translate({
          translationId: translation.id,
          content: rawContent,
          contentFingerprint: translation.contentFingerprint,
          configFingerprint: translation.configFingerprint,
          targetLanguage: translation.targetLanguage,
          provider: translation.provider,
          sourceLanguage: translation.sourceLanguage ?? sourceMessage.defaultSourceLanguage ?? null,
          profile: userSettings,
          skipDatabaseCacheLookup: true,
          ...(queueWaitMs !== undefined ? { queueWaitMs } : {}),
        });
      } catch (error) {
        const failureDurationMs = Math.max(0, Date.now() - translationExecStart);
        const sanitized = sanitizeErrorForLog(error);
        const classified = classifyFailure(error, 'translation');
        const errorCode = error instanceof TranslationError ? error.code : classified.errorType;
        const safeErrorMessage = sanitized.message.slice(0, 1_000);
        const retryable =
          error instanceof TranslationError
            ? isRetryableTranslationError(error)
            : classified.retryable;
        const isFinalAttempt =
          attemptMeta !== undefined && attemptMeta.attemptsMade + 1 >= attemptMeta.maxAttempts;

        alertMonitor?.recordTranslationOutcome(false);

        // Policy 'skip': mark translation FAILED and skip all waiting deliveries cleanly (never send broken content).
        if (translationFailurePolicy === 'skip') {
          translationRateLimitAttempts.delete(translation.id);
          const skippedDeliveries = await prisma.$transaction(async (tx) => {
            await tx.translation.update({
              where: { id: translation.id },
              data: {
                status: TranslationStatus.FAILED,
                errorCode,
                errorMessage: safeErrorMessage,
                durationMs: failureDurationMs,
              },
            });
            const pendingToSkip = await tx.delivery.findMany({
              where: {
                status: DeliveryStatus.PENDING,
                OR: [
                  { translationId: translation.id },
                  { mediaItems: { some: { translationId: translation.id } } },
                ],
              },
              select: { id: true, userId: true },
            });
            if (pendingToSkip.length > 0) {
              await tx.delivery.updateMany({
                where: { id: { in: pendingToSkip.map((d) => d.id) } },
                data: {
                  status: DeliveryStatus.SKIPPED,
                  reconciliationNote: `Skipped under translationFailurePolicy=skip (${errorCode}): ${safeErrorMessage}`,
                  lastError: safeErrorMessage,
                },
              });
            }
            await tx.deliveryEditSync.updateMany({
              where: {
                status: EditSyncStatus.PENDING,
                translationId: translation.id,
              },
              data: {
                status: EditSyncStatus.SKIPPED,
                errorCode,
                lastError: `Skipped under translationFailurePolicy=skip (${errorCode}): ${safeErrorMessage}`,
              },
            });
            return pendingToSkip;
          }, PIPELINE_TX_OPTIONS);

          if (entitlementService && skippedDeliveries.length > 0) {
            await Promise.all(
              skippedDeliveries.map((d) =>
                entitlementService
                  .releaseDeliveryCreditReservation({
                    userId: d.userId,
                    deliveryId: d.id,
                    reason: `TRANSLATION_SKIPPED_${errorCode}`,
                  })
                  .catch(() => undefined),
              ),
            );
          }

          logTranslationOperation(logger, {
            event: 'translation_skipped',
            jobId: attemptMeta?.jobId,
            translationId: translation.id,
            provider: translation.provider,
            targetLanguage: translation.targetLanguage,
            attemptNumber,
            maxAttempts,
            errorType: errorCode,
            errorCategory: classified.category,
            finalStatus: 'SKIPPED',
            durationMs: failureDurationMs,
            error,
          });

          return {
            translationId: translation.id,
            incomingPostId: data.incomingPostId,
            targetLanguage: translation.targetLanguage,
            cached: false,
            deliveriesQueued: 0,
            durationMs: Date.now() - startedAt,
          };
        }

        // Policy 'hold': mark translation FAILED, hold waiting deliveries in PENDING for operator review, stop retrying.
        if (translationFailurePolicy === 'hold') {
          translationRateLimitAttempts.delete(translation.id);
          await prisma.translation.update({
            where: { id: translation.id },
            data: {
              status: TranslationStatus.FAILED,
              errorCode,
              errorMessage: safeErrorMessage,
              durationMs: failureDurationMs,
            },
          });
          logTranslationOperation(logger, {
            event: 'translation_held',
            jobId: attemptMeta?.jobId,
            translationId: translation.id,
            provider: translation.provider,
            targetLanguage: translation.targetLanguage,
            attemptNumber,
            maxAttempts,
            errorType: errorCode,
            errorCategory: classified.category,
            finalStatus: 'HELD',
            durationMs: failureDurationMs,
            error,
          });
          throw new UnrecoverableError(
            `Translation held for review (${errorCode}): ${safeErrorMessage}`,
          );
        }

        // Provider-specific 429 Retry-After handling: activate shared provider cooldown & defer with jitter.
        if (error instanceof TranslationRateLimitError) {
          const rlAttemptCount = incrementTranslationRateLimitAttempts(translation.id);

          const effectiveDelayMs = providerCooldown
            ? await providerCooldown.recordProviderBackoff(translation.provider, {
                reason: 'provider_429',
                ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
              })
            : computeRetryDelayMs(
                resolveProviderRetryPolicy(translation.provider),
                rlAttemptCount,
                {
                  ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
                },
              );

          if (rlAttemptCount < maxRateLimitAttempts) {
            await prisma.translation.update({
              where: { id: translation.id },
              data: {
                errorCode,
                errorMessage: safeErrorMessage,
                durationMs: failureDurationMs,
              },
            });
            logTranslationOperation(logger, {
              event: 'translation_rate_limited',
              jobId: attemptMeta?.jobId,
              translationId: translation.id,
              provider: translation.provider,
              targetLanguage: translation.targetLanguage,
              attemptNumber: rlAttemptCount,
              maxAttempts: maxRateLimitAttempts,
              errorType: errorCode,
              errorCategory: 'temporary',
              retryDelayMs: effectiveDelayMs,
              nextRetryAt: computeNextRetryAt(effectiveDelayMs),
              finalStatus: 'RETRYING',
              durationMs: failureDurationMs,
              error,
            });
            throw new TranslationRateLimitedSignal(
              effectiveDelayMs,
              translation.provider,
              'provider_429',
            );
          }
          // Budget exhausted -> fall through to terminal failure block below.
        }

        // Record short shared backoff signal on provider outages so parallel workers don't stampede.
        if (
          error instanceof TranslationProviderOutageError &&
          providerCooldown &&
          !isFinalAttempt
        ) {
          await providerCooldown.recordProviderBackoff(translation.provider, {
            reason: 'provider_outage',
            retryAfterMs: 500,
          });
        }

        // Policy 'retry' (default): stop immediately on non-retryable errors; let BullMQ retry transient failures.
        const rateLimitBudgetExhausted =
          error instanceof TranslationRateLimitError &&
          (translationRateLimitAttempts.get(translation.id) ?? 0) >= maxRateLimitAttempts;

        if (!retryable || isFinalAttempt || rateLimitBudgetExhausted) {
          translationRateLimitAttempts.delete(translation.id);
          const failedDeliveries = await prisma.$transaction(async (tx) => {
            await tx.translation.update({
              where: { id: translation.id },
              data: {
                status: TranslationStatus.FAILED,
                errorCode,
                errorMessage: safeErrorMessage,
                durationMs: failureDurationMs,
              },
            });
            const pendingToFail = await tx.delivery.findMany({
              where: {
                status: DeliveryStatus.PENDING,
                OR: [
                  { translationId: translation.id },
                  { mediaItems: { some: { translationId: translation.id } } },
                ],
              },
              select: { id: true, userId: true },
            });
            if (pendingToFail.length > 0) {
              await tx.delivery.updateMany({
                where: { id: { in: pendingToFail.map((d) => d.id) } },
                data: {
                  status: DeliveryStatus.FAILED,
                  lastError: `Translation failed (${errorCode}): ${safeErrorMessage}`,
                },
              });
            }
            await tx.deliveryEditSync.updateMany({
              where: {
                status: EditSyncStatus.PENDING,
                translationId: translation.id,
              },
              data: {
                status: EditSyncStatus.FAILED,
                errorCode,
                lastError: `Translation failed (${errorCode}): ${safeErrorMessage}`,
              },
            });
            return pendingToFail;
          }, PIPELINE_TX_OPTIONS);

          if (entitlementService && failedDeliveries.length > 0) {
            await Promise.all(
              failedDeliveries.map((d) =>
                entitlementService
                  .releaseDeliveryCreditReservation({
                    userId: d.userId,
                    deliveryId: d.id,
                    reason: `TRANSLATION_FAILED_${errorCode}`,
                  })
                  .catch(() => undefined),
              ),
            );
          }

          logTranslationOperation(logger, {
            event: 'translation_failed',
            jobId: attemptMeta?.jobId,
            translationId: translation.id,
            provider: translation.provider,
            targetLanguage: translation.targetLanguage,
            attemptNumber,
            maxAttempts,
            errorType: errorCode,
            errorCategory: classified.category,
            finalStatus: 'FAILED',
            durationMs: failureDurationMs,
            error,
          });

          if (!retryable || rateLimitBudgetExhausted) {
            throw new UnrecoverableError(`${errorCode}: ${safeErrorMessage}`);
          }
          throw error;
        }

        const estRetryDelayMs = computeRetryDelayMs(
          resolveProviderRetryPolicy(translation.provider),
          attemptNumber,
        );
        await prisma.translation.update({
          where: { id: translation.id },
          data: {
            errorCode,
            errorMessage: safeErrorMessage,
            durationMs: failureDurationMs,
          },
        });
        logTranslationOperation(logger, {
          event: 'translation_retry_scheduled',
          jobId: attemptMeta?.jobId,
          translationId: translation.id,
          provider: translation.provider,
          targetLanguage: translation.targetLanguage,
          attemptNumber,
          maxAttempts,
          errorType: errorCode,
          errorCategory: classified.category,
          retryDelayMs: estRetryDelayMs,
          nextRetryAt: computeNextRetryAt(estRetryDelayMs),
          finalStatus: 'RETRYING',
          durationMs: failureDurationMs,
          error,
        });
        throw error;
      }

      translationRateLimitAttempts.delete(translation.id);
      await providerCooldown?.recordSuccess(translation.provider);
      alertMonitor?.recordTranslationOutcome(true);

      const translationDurationMs =
        executionResult.durationMs ?? Math.max(0, Date.now() - translationExecStart);
      performanceMetrics?.recordTranslationDuration(
        translationDurationMs,
        Boolean(executionResult.cached),
      );

      // Atomically commit Translation COMPLETED (acquiring row lock) + enqueue all waiting Delivery outbox events.
      const deliveriesQueued = await prisma.$transaction(async (tx) => {
        await tx.translation.update({
          where: { id: translation.id },
          data: {
            sourceIncomingMessageId: translation.sourceIncomingMessageId ?? sourceMessage.id,
            status: TranslationStatus.COMPLETED,
            translatedContent: executionResult.translatedContent,
            sameLanguageBypass: Boolean(executionResult.sameLanguageBypass),
            ...(executionResult.detectedSourceLanguage !== undefined
              ? { sourceLanguage: executionResult.detectedSourceLanguage }
              : {}),
            durationMs: translationDurationMs,
            errorCode: null,
            errorMessage: null,
          },
        });

        return enqueueReadyDeliveriesForTranslationInTx(tx, translation.id);
      }, PIPELINE_TX_OPTIONS);

      notifyOutbox();

      logTranslationOperation(logger, {
        event: 'translation_succeeded',
        jobId: attemptMeta?.jobId,
        translationId: translation.id,
        provider: translation.provider,
        targetLanguage: translation.targetLanguage,
        attemptNumber,
        maxAttempts,
        finalStatus: 'COMPLETED',
        durationMs: translationDurationMs,
      });

      return {
        translationId: translation.id,
        incomingPostId: data.incomingPostId,
        targetLanguage: translation.targetLanguage,
        cached: Boolean(executionResult.cached),
        deliveriesQueued,
        durationMs: Date.now() - startedAt,
      };
    },

    /**
     * Stage 4: Destination Delivery Execution
     * Enforces DB-backed idempotency, crash-after-send receipt reconciliation,
     * pre-send crash reclaim, and UNCERTAIN state protection for mid-flight crashes.
     */
    async executeDelivery(
      data: DeliveryJobData,
      attemptMeta: JobAttemptMeta,
    ): Promise<DeliveryJobResult> {
      const startedAt = Date.now();
      // Single-RTT SQL JOIN loads delivery + destination + incomingMessage + translation + settings together.
      const execContext = await repositories.deliveries.findExecutionContextForUser(
        data.deliveryRecordId,
        data.userId,
      );

      if (!execContext) {
        await entitlementService
          ?.releaseDeliveryCreditReservation({
            userId: data.userId,
            deliveryId: data.deliveryRecordId,
            reason: 'DELIVERY_RECORD_DELETED_OR_NOT_FOUND',
            notifyUser: false,
          })
          .catch(() => undefined);
        throw new UnrecoverableError(
          `Delivery ${data.deliveryRecordId} not found for user ${data.userId}`,
        );
      }

      const {
        delivery,
        destination,
        incomingMessage,
        translation,
        preserveFormatting,
        userStatus,
      } = execContext;

      if (userStatus !== UserStatus.ACTIVE) {
        await entitlementService
          ?.releaseDeliveryCreditReservation({
            userId: data.userId,
            deliveryId: delivery.id,
            reason: 'USER_INACTIVE',
            notifyUser: false,
          })
          .catch(() => undefined);
        await repositories.deliveries.markCancelledForUser(
          delivery.id,
          data.userId,
          'User account is not active',
        );
        return {
          deliveryRecordId: delivery.id,
          status: 'cancelled',
          durationMs: Date.now() - startedAt,
        };
      }

      // 1. Database-backed deduplication: never create a second logical delivery.
      if (delivery.status === DeliveryStatus.DELIVERED) {
        return {
          deliveryRecordId: delivery.id,
          status: 'duplicate_ignored',
          ...(delivery.telegramDestinationMessageId
            ? { telegramDeliveredMessageId: delivery.telegramDestinationMessageId }
            : {}),
          durationMs: Date.now() - startedAt,
        };
      }

      if (delivery.status === DeliveryStatus.SKIPPED) {
        return {
          deliveryRecordId: delivery.id,
          status: 'skipped',
          durationMs: Date.now() - startedAt,
        };
      }

      if (delivery.status === DeliveryStatus.CANCELLED) {
        return {
          deliveryRecordId: delivery.id,
          status: 'cancelled',
          durationMs: Date.now() - startedAt,
        };
      }

      if (delivery.status === DeliveryStatus.UNCERTAIN) {
        return {
          deliveryRecordId: delivery.id,
          status: 'uncertain',
          durationMs: Date.now() - startedAt,
        };
      }

      // 2. Crash-after-send reconciliation: if a prior worker succeeded against Telegram and
      // cached the receipt before crashing or hitting a DB error, commit DELIVERED without re-sending!
      const cachedReceipt = await deliveryReceiptStore.get(delivery.id);
      if (cachedReceipt) {
        const reconciledAt = new Date(cachedReceipt.deliveredAt);
        const reconciledMediaItems = delivery.incomingMediaGroupId
          ? await repositories.deliveries.listMediaItemsWithDetailsForUser(delivery.id, data.userId)
          : [];
        // Commit idempotent credit capture BEFORE flipping delivery status to DELIVERED so a
        // transient DB failure can never mark DELIVERED while leaving a reservation uncaptured.
        const cachedConsumeOutcome = entitlementService
          ? await entitlementService.consumeDeliveryCredits({
              userId: data.userId,
              deliveryId: delivery.id,
            })
          : null;
        const cachedExemptAtDelivery = cachedConsumeOutcome?.ok
          ? cachedConsumeOutcome.exempted
          : delivery.exemptAtDelivery;
        await Promise.all([
          repositories.deliveries.markDeliveredForUser({
            deliveryId: delivery.id,
            userId: data.userId,
            telegramDestinationMessageId: cachedReceipt.telegramDestinationMessageId,
            ...(cachedReceipt.telegramDestinationMessageIds
              ? { telegramDestinationMessageIds: cachedReceipt.telegramDestinationMessageIds }
              : {}),
            ...(cachedReceipt.destinationMediaGroupId !== undefined
              ? { destinationMediaGroupId: cachedReceipt.destinationMediaGroupId }
              : {}),
            ...(cachedReceipt.deliveredItems
              ? {
                  deliveredItems: cachedReceipt.deliveredItems.map((item) => ({
                    incomingMessageId: item.incomingMessageId,
                    destinationTelegramMessageId: item.destinationTelegramMessageId,
                    ...(item.destinationMediaGroupId !== undefined
                      ? { destinationMediaGroupId: item.destinationMediaGroupId }
                      : {}),
                  })),
                }
              : {}),
            exemptAtDelivery: cachedExemptAtDelivery,
            deliveredAt: reconciledAt,
            totalLatencyMs: Math.max(0, Date.now() - delivery.createdAt.getTime()),
          }),
          destination && incomingMessage
            ? persistMessageSyncMappingsForDelivery({
                delivery,
                incomingMessage,
                destination,
                deliveredAt: reconciledAt,
                telegramDestinationMessageId: cachedReceipt.telegramDestinationMessageId,
                ...(cachedReceipt.telegramDestinationMessageIds
                  ? { telegramDestinationMessageIds: cachedReceipt.telegramDestinationMessageIds }
                  : {}),
                ...(cachedReceipt.destinationMediaGroupId !== undefined
                  ? { destinationMediaGroupId: cachedReceipt.destinationMediaGroupId }
                  : {}),
                ...(cachedReceipt.deliveredItems
                  ? { deliveredItems: cachedReceipt.deliveredItems }
                  : {}),
                mediaItems: reconciledMediaItems,
              })
            : Promise.resolve(),
        ]);
        await deliveryReceiptStore.clear(delivery.id);
        alertMonitor?.recordDeliveryOutcome(true);
        logDeliveryOperation(logger, {
          event: 'delivery_reconciled',
          jobId: attemptMeta.jobId,
          deliveryId: delivery.id,
          userId: data.userId,
          destinationId: delivery.destinationId,
          ...(destination ? { destinationChannelId: destination.telegramChannelId } : {}),
          attemptNumber: Math.max(1, delivery.attemptCount),
          maxAttempts: attemptMeta.maxAttempts,
          finalStatus: DeliveryStatus.DELIVERED,
          telegramMessageId: cachedReceipt.telegramDestinationMessageId,
          durationMs: Date.now() - startedAt,
        });
        return {
          deliveryRecordId: delivery.id,
          status: 'reconciled',
          telegramDeliveredMessageId: cachedReceipt.telegramDestinationMessageId,
          durationMs: Date.now() - startedAt,
        };
      }

      // 3. Handle rows left in DELIVERING from a previously crashed/stalled worker.
      if (delivery.status === DeliveryStatus.DELIVERING) {
        if (delivery.externalSendStartedAt !== null) {
          // Phase 9 Section 6: attempt safe reconciliation from existing sync mappings first
          // before escalating to UNCERTAIN.
          const existingMappings = await repositories.messageSyncs
            .listMappingsForIncomingMessage(delivery.incomingMessageId, data.userId)
            .catch(() => []);
          const existingMapping = existingMappings.find(
            (m) => m.destinationId === delivery.destinationId,
          );
          if (existingMapping) {
            const reconciledAt = existingMapping.deliveredAt;
            const mapConsumeOutcome = entitlementService
              ? await entitlementService.consumeDeliveryCredits({
                  userId: data.userId,
                  deliveryId: delivery.id,
                  description: `Reconciled confirmed delivery from sync mapping (${delivery.id})`,
                })
              : null;
            await repositories.deliveries.markDeliveredForUser({
              deliveryId: delivery.id,
              userId: data.userId,
              telegramDestinationMessageId: existingMapping.destinationTelegramMessageId,
              exemptAtDelivery: mapConsumeOutcome?.ok
                ? mapConsumeOutcome.exempted
                : delivery.exemptAtDelivery,
              deliveredAt: reconciledAt,
              totalLatencyMs: Math.max(0, Date.now() - delivery.createdAt.getTime()),
            });
            alertMonitor?.recordDeliveryOutcome(true);
            return {
              deliveryRecordId: delivery.id,
              status: 'reconciled',
              telegramDeliveredMessageId: existingMapping.destinationTelegramMessageId,
              durationMs: Date.now() - startedAt,
            };
          }

          // Ambiguous post-send crash without receipt: DO NOT release credit reservation immediately,
          // DO NOT blindly resend, and DO NOT charge a second credit. Keep HELD pending reconciliation.
          const reason =
            'Previous delivery worker crashed after starting external Telegram send without persisting a receipt; marked UNCERTAIN instead of blindly double-posting.';
          await entitlementService
            ?.markDeliveryReservationUncertain({
              userId: data.userId,
              deliveryId: delivery.id,
              reason: 'CRASH_AFTER_EXTERNAL_SEND_STARTED_UNCERTAIN',
            })
            .catch(() => undefined);
          await repositories.deliveries.markUncertainForUser(delivery.id, data.userId, reason);
          await repositories.deadLetters.recordExhaustedJob({
            queue: OutboxQueue.DELIVERIES,
            jobName: JOB_NAMES.DELIVER_POST,
            jobId: buildDeliveryJobId(delivery.id),
            userId: data.userId,
            aggregateType: 'Delivery',
            aggregateId: delivery.id,
            payloadJson: {
              deliveryRecordId: delivery.id,
              userId: data.userId,
              incomingPostId: delivery.incomingMessageId,
              destinationChannelId: delivery.destinationId,
              externalSendStartedAt: delivery.externalSendStartedAt.toISOString(),
            },
            errorMessage: reason,
            errorCode: 'CRASH_AFTER_EXTERNAL_SEND_STARTED',
            attemptsMade: Math.max(delivery.attemptCount, attemptMeta.attemptsMade + 1),
            maxAttempts: attemptMeta.maxAttempts,
          });
          return {
            deliveryRecordId: delivery.id,
            status: 'uncertain',
            durationMs: Date.now() - startedAt,
          };
        }

        // Crashed strictly BEFORE external send started -> safe to reclaim and retry,
        // REUSING the existing HELD credit reservation (Phase 9 Section 5).
        await repositories.deliveries.reclaimSingleBeforeExternalSend(delivery.id, data.userId);
      }

      if (
        !destination ||
        destination.status === DestinationStatus.PAUSED ||
        destination.status === DestinationStatus.REMOVED
      ) {
        const reason = !destination
          ? 'Destination channel was removed before delivery'
          : `Destination channel is ${destination.status.toLowerCase()}`;
        await entitlementService
          ?.releaseDeliveryCreditReservation({
            userId: data.userId,
            deliveryId: delivery.id,
            reason,
          })
          .catch(() => undefined);
        await repositories.deliveries.markCancelledForUser(delivery.id, data.userId, reason);
        return {
          deliveryRecordId: delivery.id,
          status: 'cancelled',
          durationMs: Date.now() - startedAt,
        };
      }

      if (destination.status !== DestinationStatus.ACTIVE || !destination.botCanPost) {
        await entitlementService
          ?.releaseDeliveryCreditReservation({
            userId: data.userId,
            deliveryId: delivery.id,
            reason: 'DESTINATION_INACTIVE',
          })
          .catch(() => undefined);
        await repositories.deliveries.markSkippedForUser(
          delivery.id,
          data.userId,
          'Destination channel lacks verified posting permissions',
        );
        return {
          deliveryRecordId: delivery.id,
          status: 'skipped',
          durationMs: Date.now() - startedAt,
        };
      }

      if (entitlementService) {
        const deliveryEligibility = await entitlementService.checkDistributionEligibility({
          userId: data.userId,
          destinationId: destination.id,
          deliveryId: delivery.id,
        });
        if (!deliveryEligibility.eligible) {
          await entitlementService
            .releaseDeliveryCreditReservation({
              userId: data.userId,
              deliveryId: delivery.id,
              reason: deliveryEligibility.reason,
              notifyUser: deliveryEligibility.reason !== 'ACCOUNT_SUSPENDED',
            })
            .catch(() => undefined);
          if (deliveryEligibility.reason === 'INSUFFICIENT_CREDITS') {
            await entitlementService
              .notifyCreditEventIfNeeded({
                userId: data.userId,
                trigger: 'distribution_blocked',
                requiredCredits: deliveryEligibility.requiredCredits,
                availableCredits: deliveryEligibility.availableCreditBalance,
              })
              .catch(() => undefined);
          }
          const isCancel =
            deliveryEligibility.reason === 'ACCOUNT_SUSPENDED' ||
            deliveryEligibility.reason === 'DESTINATION_NOT_OWNED';
          if (isCancel) {
            await repositories.deliveries.markCancelledForUser(
              delivery.id,
              data.userId,
              deliveryEligibility.userMessage,
            );
          } else {
            await repositories.deliveries.markSkippedForUser(
              delivery.id,
              data.userId,
              deliveryEligibility.userMessage,
            );
          }
          logger.info(
            {
              component: 'pipeline-delivery',
              deliveryId: delivery.id,
              userId: data.userId,
              destinationId: destination.id,
              accessState: deliveryEligibility.accessState,
              reason: deliveryEligibility.reason,
            },
            'Blocked delivery execution due to centralized entitlement check',
          );
          return {
            deliveryRecordId: delivery.id,
            status: isCancel ? 'cancelled' : 'skipped',
            durationMs: Date.now() - startedAt,
          };
        }
      }

      if (!incomingMessage) {
        const errorMsg = `IncomingMessage ${delivery.incomingMessageId} not found for delivery ${delivery.id}`;
        await entitlementService
          ?.releaseDeliveryCreditReservation({
            userId: data.userId,
            deliveryId: delivery.id,
            reason: 'INCOMING_MESSAGE_NOT_FOUND',
          })
          .catch(() => undefined);
        await repositories.deliveries.markFailureForUser({
          deliveryId: delivery.id,
          userId: data.userId,
          status: 'FAILED',
          lastError: errorMsg,
        });
        throw new UnrecoverableError(errorMsg);
      }

      if (isRecordRetentionExpired(delivery) || isRecordRetentionExpired(incomingMessage)) {
        const reason = 'Cancelled: message exceeded 24-hour content retention deadline';
        await entitlementService
          ?.releaseDeliveryCreditReservation({
            userId: data.userId,
            deliveryId: delivery.id,
            reason: 'RETENTION_DEADLINE_EXPIRED',
            notifyUser: false,
          })
          .catch(() => undefined);
        await repositories.deliveries.markCancelledForUser(delivery.id, data.userId, reason);
        logger.info(
          {
            component: 'pipeline-delivery',
            deliveryId: delivery.id,
            userId: data.userId,
            incomingMessageId: incomingMessage.id,
            reason: 'RETENTION_EXPIRED',
          },
          'Cancelled delivery because temporary message content exceeded 24-hour retention period',
        );
        return {
          deliveryRecordId: delivery.id,
          status: 'cancelled',
          durationMs: Date.now() - startedAt,
        };
      }

      // 4. Respect per-destination cooldown & per-chat pacing in Redis BEFORE writing a DB claim.
      if (rateLimiter) {
        const slot = await rateLimiter.acquireChatSlot(destination.telegramChannelId);
        if (!slot.allowed) {
          const reason = slot.reason ?? 'per_chat_pace';
          logger.debug(
            {
              component: 'pipeline-delivery',
              deliveryId: delivery.id,
              userId: data.userId,
              destinationChannelId: destination.telegramChannelId,
              delayMs: slot.delayMs,
              reason,
            },
            'Delaying delivery to respect Telegram per-chat rate limit or cooldown',
          );
          throw new DeliveryRateLimitedSignal(slot.delayMs, destination.telegramChannelId, reason);
        }
      }

      // 4b. Atomically reserve (or idempotently reuse existing Stage 2 / retry HELD reservation for)
      // 1 delivery credit (FOR UPDATE) BEFORE sending to Telegram so unreserved or underfunded jobs
      // can NEVER send messages past available balance.
      let acquiredNewCreditReservation = false;
      let isExemptAtDelivery = delivery.exemptAtDelivery;
      if (entitlementService) {
        const reservation = await entitlementService.reserveDeliveryCredit({
          userId: data.userId,
          deliveryId: delivery.id,
        });
        if (!reservation.ok) {
          const isCancel = reservation.reason === 'ACCOUNT_SUSPENDED';
          if (isCancel) {
            await repositories.deliveries.markCancelledForUser(
              delivery.id,
              data.userId,
              reservation.userMessage,
            );
          } else {
            await repositories.deliveries.markSkippedForUser(
              delivery.id,
              data.userId,
              reservation.userMessage,
            );
          }
          logger.info(
            {
              component: 'pipeline-delivery',
              deliveryId: delivery.id,
              userId: data.userId,
              destinationId: destination.id,
              reason: reservation.reason,
              remainingBalance: reservation.remainingBalance,
              availableBalance: reservation.availableBalance,
            },
            'Blocked delivery execution because atomic credit reservation failed',
          );
          return {
            deliveryRecordId: delivery.id,
            status: isCancel ? 'cancelled' : 'skipped',
            durationMs: Date.now() - startedAt,
          };
        }
        acquiredNewCreditReservation = !reservation.exempted && !reservation.alreadyReserved;
        isExemptAtDelivery = reservation.exempted;
      }

      // 5. Single atomic 1-RTT CTE: claim DELIVERING + mark external_send_started_at + create DeliveryAttempt audit row.
      const attemptToken = randomUUID();
      const [claimResult, mediaItems] = await Promise.all([
        repositories.deliveries.claimAndStartExternalSendAttempt({
          deliveryId: delivery.id,
          userId: data.userId,
          destinationId: destination.id,
          attemptToken,
          jobId: attemptMeta.jobId ?? buildDeliveryJobId(delivery.id),
        }),
        delivery.incomingMediaGroupId
          ? repositories.deliveries.listMediaItemsWithDetailsForUser(delivery.id, data.userId)
          : Promise.resolve([]),
      ]);

      if (!claimResult) {
        if (acquiredNewCreditReservation && entitlementService) {
          await entitlementService
            .releaseDeliveryCreditReservation({
              userId: data.userId,
              deliveryId: delivery.id,
              reason: 'CLAIM_DUPLICATE_IGNORED',
              notifyUser: false,
            })
            .catch(() => undefined);
        }
        const latest = await repositories.deliveries.findByIdForUser(delivery.id, data.userId);
        return {
          deliveryRecordId: delivery.id,
          status: 'duplicate_ignored',
          ...(latest?.telegramDestinationMessageId
            ? { telegramDeliveredMessageId: latest.telegramDestinationMessageId }
            : {}),
          durationMs: Date.now() - startedAt,
        };
      }

      const attemptNumber = claimResult.attemptNumber;
      const attemptRecord = { id: claimResult.attemptId };

      const albumItems: AlbumDeliverySourceItem[] | undefined =
        mediaItems.length > 0
          ? mediaItems.map((item) => ({
              incomingMessage: item.incomingMessage,
              translation: item.translation,
              itemOrder: item.itemOrder,
            }))
          : undefined;

      const execStart = Date.now();
      let execResponse: DeliveryExecutionResponse;
      try {
        execResponse = await deliveryExecutor.deliver({
          delivery,
          incomingMessage,
          destination,
          translation,
          attemptToken,
          preserveFormatting,
          ...(albumItems ? { albumItems } : {}),
        });
      } catch (error) {
        const attemptDurationMs = Math.max(0, Date.now() - execStart);

        if (error instanceof TelegramPartialAlbumDeliveryError) {
          // Phase 9 Section 6: UNCERTAIN outcome keeps credit reservation HELD pending reconciliation
          // (no immediate release, no blind resend, no second credit charge).
          await entitlementService
            ?.markDeliveryReservationUncertain({
              userId: data.userId,
              deliveryId: delivery.id,
              reason: 'PARTIAL_ALBUM_UNCERTAIN_PENDING_RECONCILIATION',
            })
            .catch(() => undefined);
          const allSentIds: TelegramId[] = [
            ...error.sentItems.map((item) => item.destinationTelegramMessageId),
            ...error.extraSentMessageIds,
          ];
          await repositories.deliveries.recordPartialAlbumReceiptsForUser({
            deliveryId: delivery.id,
            userId: data.userId,
            reason: error.message,
            telegramDestinationMessageIds: allSentIds,
            destinationMediaGroupId: error.destinationMediaGroupId,
            sentItems: error.sentItems.map((item) => ({
              incomingMessageId: item.incomingMessageId,
              destinationTelegramMessageId: item.destinationTelegramMessageId,
              ...(item.destinationMediaGroupId !== undefined
                ? { destinationMediaGroupId: item.destinationMediaGroupId }
                : {}),
            })),
          });
          await repositories.deliveries.completeAttempt({
            attemptId: attemptRecord.id,
            userId: data.userId,
            status: DeliveryAttemptStatus.AMBIGUOUS,
            errorCategory: 'ambiguous',
            errorCode: error.code,
            errorMessage: error.message,
            durationMs: attemptDurationMs,
          });
          await repositories.deadLetters.recordExhaustedJob({
            queue: OutboxQueue.DELIVERIES,
            jobName: JOB_NAMES.DELIVER_POST,
            jobId: buildDeliveryJobId(delivery.id),
            userId: data.userId,
            aggregateType: 'Delivery',
            aggregateId: delivery.id,
            payloadJson: {
              deliveryRecordId: delivery.id,
              userId: data.userId,
              incomingPostId: delivery.incomingMessageId,
              incomingMediaGroupId: delivery.incomingMediaGroupId,
              destinationChannelId: delivery.destinationId,
              errorCode: error.code,
              sentItemCount: error.sentItems.length,
              sentMessageIds: allSentIds,
            },
            errorMessage: error.message,
            errorCode: error.code,
            attemptsMade: Math.max(attemptNumber, attemptMeta.attemptsMade + 1),
            maxAttempts: attemptMeta.maxAttempts,
          });
          alertMonitor?.recordDeliveryOutcome(false);
          logDeliveryOperation(logger, {
            event: 'delivery_uncertain',
            jobId: attemptMeta.jobId,
            deliveryId: delivery.id,
            userId: data.userId,
            destinationId: destination.id,
            destinationChannelId: destination.telegramChannelId,
            attemptNumber,
            maxAttempts: attemptMeta.maxAttempts,
            errorType: error.code,
            errorCategory: 'ambiguous',
            finalStatus: DeliveryStatus.UNCERTAIN,
            durationMs: attemptDurationMs,
            error,
          });
          return {
            deliveryRecordId: delivery.id,
            status: 'uncertain',
            durationMs: Date.now() - startedAt,
          };
        }

        if (error instanceof TelegramRateLimitError) {
          const effectiveDelayMs = rateLimiter
            ? await rateLimiter.recordRetryAfter(
                destination.telegramChannelId,
                error.retryAfterMs ?? 5_000,
              )
            : (error.retryAfterMs ?? 5_000);
          const nextRetryAt = computeNextRetryAt(effectiveDelayMs);

          if (attemptNumber >= maxRateLimitAttempts) {
            // Confirmed final failure: release the held credit reservation cleanly.
            await entitlementService
              ?.releaseDeliveryCreditReservation({
                userId: data.userId,
                deliveryId: delivery.id,
                reason: 'RATE_LIMIT_BUDGET_EXHAUSTED',
              })
              .catch(() => undefined);
            await repositories.deliveries.completeAttempt({
              attemptId: attemptRecord.id,
              userId: data.userId,
              status: DeliveryAttemptStatus.PERMANENT_FAILED,
              errorCategory: 'temporary',
              errorCode: error.code,
              errorMessage: `Exceeded rate-limit retry budget (${maxRateLimitAttempts}): ${error.message}`,
              retryAfterMs: effectiveDelayMs,
              durationMs: attemptDurationMs,
            });
            await repositories.deliveries.markFailureForUser({
              deliveryId: delivery.id,
              userId: data.userId,
              status: 'FAILED',
              lastError: `Exceeded rate-limit retry budget (${maxRateLimitAttempts}): ${error.message}`,
            });
            alertMonitor?.recordDeliveryOutcome(false);
            logDeliveryOperation(logger, {
              event: 'delivery_failed',
              jobId: attemptMeta.jobId,
              deliveryId: delivery.id,
              userId: data.userId,
              destinationId: destination.id,
              destinationChannelId: destination.telegramChannelId,
              attemptNumber,
              maxAttempts: maxRateLimitAttempts,
              errorType: error.code,
              errorCategory: 'temporary',
              retryDelayMs: effectiveDelayMs,
              finalStatus: DeliveryStatus.FAILED,
              durationMs: attemptDurationMs,
              error,
            });
            throw new UnrecoverableError(
              `Delivery ${delivery.id} exhausted ${maxRateLimitAttempts} Telegram 429 rate-limit attempts`,
            );
          }

          // Phase 9 Section 5: automatic retry reuses the existing HELD reservation (no release/re-reserve).
          await repositories.deliveries.completeAttempt({
            attemptId: attemptRecord.id,
            userId: data.userId,
            status: DeliveryAttemptStatus.RATE_LIMITED,
            errorCategory: 'temporary',
            errorCode: error.code,
            errorMessage: error.message,
            retryAfterMs: effectiveDelayMs,
            nextRetryAt,
            durationMs: attemptDurationMs,
          });
          await repositories.deliveries.markFailureForUser({
            deliveryId: delivery.id,
            userId: data.userId,
            status: 'RETRYING',
            lastError: error.message,
          });
          logDeliveryOperation(logger, {
            event: 'delivery_rate_limited',
            jobId: attemptMeta.jobId,
            deliveryId: delivery.id,
            userId: data.userId,
            destinationId: destination.id,
            destinationChannelId: destination.telegramChannelId,
            attemptNumber,
            maxAttempts: maxRateLimitAttempts,
            errorType: error.code,
            errorCategory: 'temporary',
            retryDelayMs: effectiveDelayMs,
            nextRetryAt,
            finalStatus: DeliveryStatus.RETRYING,
            durationMs: attemptDurationMs,
            error,
          });
          throw new DeliveryRateLimitedSignal(
            effectiveDelayMs,
            destination.telegramChannelId,
            'telegram_429',
          );
        }

        if (
          error instanceof TelegramAmbiguousTimeoutError ||
          (error instanceof TelegramDeliveryError && error.ambiguous)
        ) {
          // Phase 9 Section 6: attempt safe reconciliation from cached receipt or sync mapping first.
          const [postTimeoutReceipt, postTimeoutMappings] = await Promise.all([
            deliveryReceiptStore.get(delivery.id).catch(() => null),
            repositories.messageSyncs
              .listMappingsForIncomingMessage(delivery.incomingMessageId, data.userId)
              .catch(() => []),
          ]);
          const postTimeoutMapping = postTimeoutMappings.find(
            (m) => m.destinationId === delivery.destinationId,
          );
          const reconciledMsgId = postTimeoutReceipt
            ? postTimeoutReceipt.telegramDestinationMessageId
            : postTimeoutMapping?.destinationTelegramMessageId;
          const reconciledAt = postTimeoutReceipt
            ? new Date(postTimeoutReceipt.deliveredAt)
            : postTimeoutMapping?.deliveredAt;
          if (reconciledMsgId && reconciledAt) {
            const reconciledOutcome = entitlementService
              ? await entitlementService.consumeDeliveryCredits({
                  userId: data.userId,
                  deliveryId: delivery.id,
                  description: `Reconciled confirmed delivery after ambiguous timeout (${delivery.id})`,
                })
              : null;
            await Promise.all([
              repositories.deliveries.markDeliveredForUser({
                deliveryId: delivery.id,
                userId: data.userId,
                telegramDestinationMessageId: reconciledMsgId,
                exemptAtDelivery: reconciledOutcome?.ok
                  ? reconciledOutcome.exempted
                  : isExemptAtDelivery,
                deliveredAt: reconciledAt,
                totalLatencyMs: Math.max(0, Date.now() - delivery.createdAt.getTime()),
              }),
              repositories.deliveries.completeAttempt({
                attemptId: attemptRecord.id,
                userId: data.userId,
                status: DeliveryAttemptStatus.SUCCEEDED,
                telegramMessageId: reconciledMsgId,
                durationMs: attemptDurationMs,
                completedAt: reconciledAt,
              }),
            ]);
            if (postTimeoutReceipt) {
              await deliveryReceiptStore.clear(delivery.id);
            }
            alertMonitor?.recordDeliveryOutcome(true);
            return {
              deliveryRecordId: delivery.id,
              status: 'reconciled',
              telegramDeliveredMessageId: reconciledMsgId,
              durationMs: Date.now() - startedAt,
            };
          }

          // Unresolved ambiguous timeout: keep credit reservation HELD pending reconciliation
          // (no immediate release, no blind resend, no second credit charge).
          await entitlementService
            ?.markDeliveryReservationUncertain({
              userId: data.userId,
              deliveryId: delivery.id,
              reason: error.code || 'TELEGRAM_AMBIGUOUS_TIMEOUT_UNCERTAIN',
            })
            .catch(() => undefined);
          await repositories.deliveries.completeAttempt({
            attemptId: attemptRecord.id,
            userId: data.userId,
            status: DeliveryAttemptStatus.AMBIGUOUS,
            errorCategory: 'ambiguous',
            errorCode: error.code,
            errorMessage: error.message,
            durationMs: attemptDurationMs,
          });
          await repositories.deliveries.markUncertainForUser(
            delivery.id,
            data.userId,
            error.message,
          );
          await repositories.deadLetters.recordExhaustedJob({
            queue: OutboxQueue.DELIVERIES,
            jobName: JOB_NAMES.DELIVER_POST,
            jobId: buildDeliveryJobId(delivery.id),
            userId: data.userId,
            aggregateType: 'Delivery',
            aggregateId: delivery.id,
            payloadJson: {
              deliveryRecordId: delivery.id,
              userId: data.userId,
              incomingPostId: delivery.incomingMessageId,
              destinationChannelId: delivery.destinationId,
              errorCode: error.code,
            },
            errorMessage: error.message,
            errorCode: error.code,
            attemptsMade: Math.max(attemptNumber, attemptMeta.attemptsMade + 1),
            maxAttempts: attemptMeta.maxAttempts,
          });
          alertMonitor?.recordDeliveryOutcome(false);
          logDeliveryOperation(logger, {
            event: 'delivery_uncertain',
            jobId: attemptMeta.jobId,
            deliveryId: delivery.id,
            userId: data.userId,
            destinationId: destination.id,
            destinationChannelId: destination.telegramChannelId,
            attemptNumber,
            maxAttempts: attemptMeta.maxAttempts,
            errorType: error.code,
            errorCategory: 'ambiguous',
            finalStatus: DeliveryStatus.UNCERTAIN,
            durationMs: attemptDurationMs,
            error,
          });
          return {
            deliveryRecordId: delivery.id,
            status: 'uncertain',
            durationMs: Date.now() - startedAt,
          };
        }

        if (error instanceof TelegramDeliveryError && !error.retryable) {
          // Confirmed permanent failure: release the held credit reservation cleanly.
          await entitlementService
            ?.releaseDeliveryCreditReservation({
              userId: data.userId,
              deliveryId: delivery.id,
              reason: error.code,
            })
            .catch(() => undefined);
          await repositories.deliveries.completeAttempt({
            attemptId: attemptRecord.id,
            userId: data.userId,
            status: DeliveryAttemptStatus.PERMANENT_FAILED,
            errorCategory: 'permanent',
            errorCode: error.code,
            errorMessage: error.message,
            durationMs: attemptDurationMs,
          });
          await repositories.deliveries.markFailureForUser({
            deliveryId: delivery.id,
            userId: data.userId,
            status: 'FAILED',
            lastError: error.message,
          });
          alertMonitor?.recordDeliveryOutcome(false);

          if (error.revokeDestinationPermission) {
            await repositories.destinations
              .updateStatusForUser(
                destination.id,
                data.userId,
                DestinationStatus.PERMISSION_ERROR,
                false,
              )
              .catch(() => undefined);
          }

          logDeliveryOperation(logger, {
            event: 'delivery_failed',
            jobId: attemptMeta.jobId,
            deliveryId: delivery.id,
            userId: data.userId,
            destinationId: destination.id,
            destinationChannelId: destination.telegramChannelId,
            attemptNumber,
            maxAttempts: attemptMeta.maxAttempts,
            errorType: error.code,
            errorCategory: 'permanent',
            finalStatus: DeliveryStatus.FAILED,
            durationMs: attemptDurationMs,
            error,
          });

          throw new UnrecoverableError(`${error.code}: ${error.message}`);
        }

        const sanitized = sanitizeErrorForLog(error);
        const classified = classifyFailure(error, 'telegram');
        const isFinal =
          !classified.retryable ||
          error instanceof UnrecoverableError ||
          attemptMeta.attemptsMade + 1 >= attemptMeta.maxAttempts;
        const retryDelayMs = isFinal
          ? undefined
          : computeRetryDelayMs(PROVIDER_RETRY_POLICIES.telegram, attemptNumber);
        const nextRetryAt =
          retryDelayMs !== undefined ? computeNextRetryAt(retryDelayMs) : undefined;

        if (isFinal) {
          // Confirmed final failure: release the held credit reservation cleanly.
          await entitlementService
            ?.releaseDeliveryCreditReservation({
              userId: data.userId,
              deliveryId: delivery.id,
              reason: classified.errorType,
            })
            .catch(() => undefined);
        }
        // When !isFinal (RETRYING), Phase 9 Section 5 keeps the existing HELD reservation so
        // the automatic retry reuses it without releasing/re-reserving or double-charging.

        await repositories.deliveries.completeAttempt({
          attemptId: attemptRecord.id,
          userId: data.userId,
          status: isFinal
            ? DeliveryAttemptStatus.PERMANENT_FAILED
            : DeliveryAttemptStatus.RETRYABLE_FAILED,
          errorCategory: classified.category,
          errorCode: classified.errorType,
          errorMessage: sanitized.message,
          ...(retryDelayMs !== undefined ? { retryAfterMs: retryDelayMs } : {}),
          ...(nextRetryAt !== undefined ? { nextRetryAt } : {}),
          durationMs: attemptDurationMs,
        });
        await repositories.deliveries.markFailureForUser({
          deliveryId: delivery.id,
          userId: data.userId,
          status: isFinal ? 'FAILED' : 'RETRYING',
          lastError: sanitized.message,
        });
        if (isFinal) {
          alertMonitor?.recordDeliveryOutcome(false);
        }
        logDeliveryOperation(logger, {
          event: isFinal ? 'delivery_failed' : 'delivery_retry_scheduled',
          jobId: attemptMeta.jobId,
          deliveryId: delivery.id,
          userId: data.userId,
          destinationId: destination.id,
          destinationChannelId: destination.telegramChannelId,
          attemptNumber,
          maxAttempts: attemptMeta.maxAttempts,
          errorType: classified.errorType,
          errorCategory: classified.category,
          ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
          ...(nextRetryAt !== undefined ? { nextRetryAt } : {}),
          finalStatus: isFinal ? DeliveryStatus.FAILED : DeliveryStatus.RETRYING,
          durationMs: attemptDurationMs,
          error,
        });
        throw error;
      }

      const deliveredAt = new Date();
      const deliveryDurationMs = Math.max(0, Date.now() - execStart);

      // 6. Save post-send receipt to Redis immediately so any DB blip/crash before commit reconciles safely.
      await deliveryReceiptStore.save({
        deliveryId: delivery.id,
        telegramDestinationMessageId: execResponse.telegramDestinationMessageId,
        ...(execResponse.telegramDestinationMessageIds
          ? { telegramDestinationMessageIds: execResponse.telegramDestinationMessageIds }
          : {}),
        ...(execResponse.destinationMediaGroupId !== undefined
          ? { destinationMediaGroupId: execResponse.destinationMediaGroupId }
          : {}),
        ...(execResponse.deliveredItems ? { deliveredItems: execResponse.deliveredItems } : {}),
        attemptToken,
        deliveredAt: deliveredAt.toISOString(),
      });

      const queueWaitMs =
        typeof attemptMeta.jobTimestamp === 'number'
          ? Math.max(0, startedAt - attemptMeta.jobTimestamp)
          : undefined;
      const translationDurationMs = translation?.durationMs ?? undefined;
      const totalLatencyMs = Math.max(0, deliveredAt.getTime() - delivery.createdAt.getTime());

      // 7. Commit idempotent credit capture FIRST, then DELIVERED + DeliveryAttempt + MessageSyncMapping.
      // Because `consumeDeliveryCredits` is strictly idempotent by `deliveryId`, any transient DB
      // blip leaves the Redis receipt intact and retries safely in step (2) with ZERO duplicate
      // Telegram send, ZERO double charge, and ZERO uncaptured credit reservations.
      const finalConsumeOutcome = entitlementService
        ? await entitlementService.consumeDeliveryCredits({
            userId: data.userId,
            deliveryId: delivery.id,
            description: `Delivered ${delivery.incomingMediaGroupId ? 'media album' : 'post'} to ${destination.title} (${destination.targetLanguage.toUpperCase()})`,
          })
        : null;
      const finalExemptAtDelivery = finalConsumeOutcome?.ok
        ? finalConsumeOutcome.exempted
        : isExemptAtDelivery;

      await Promise.all([
        repositories.deliveries.markDeliveredForUser({
          deliveryId: delivery.id,
          userId: data.userId,
          telegramDestinationMessageId: execResponse.telegramDestinationMessageId,
          ...(execResponse.telegramDestinationMessageIds
            ? { telegramDestinationMessageIds: execResponse.telegramDestinationMessageIds }
            : {}),
          ...(execResponse.destinationMediaGroupId !== undefined
            ? { destinationMediaGroupId: execResponse.destinationMediaGroupId }
            : {}),
          ...(execResponse.deliveredItems
            ? {
                deliveredItems: execResponse.deliveredItems.map((item) => ({
                  incomingMessageId: item.incomingMessageId,
                  destinationTelegramMessageId: item.destinationTelegramMessageId,
                  ...(item.destinationMediaGroupId !== undefined
                    ? { destinationMediaGroupId: item.destinationMediaGroupId }
                    : {}),
                })),
              }
            : {}),
          exemptAtDelivery: finalExemptAtDelivery,
          deliveredAt,
          deliveryDurationMs,
          totalLatencyMs,
          ...(queueWaitMs !== undefined ? { queueWaitMs } : {}),
          ...(translationDurationMs !== undefined ? { translationDurationMs } : {}),
        }),
        repositories.deliveries.completeAttempt({
          attemptId: attemptRecord.id,
          userId: data.userId,
          status: DeliveryAttemptStatus.SUCCEEDED,
          telegramMessageId: execResponse.telegramDestinationMessageId,
          durationMs: deliveryDurationMs,
          completedAt: deliveredAt,
        }),
        persistMessageSyncMappingsForDelivery({
          delivery,
          incomingMessage,
          destination,
          deliveredAt,
          telegramDestinationMessageId: execResponse.telegramDestinationMessageId,
          ...(execResponse.telegramDestinationMessageIds
            ? { telegramDestinationMessageIds: execResponse.telegramDestinationMessageIds }
            : {}),
          ...(execResponse.destinationMediaGroupId !== undefined
            ? { destinationMediaGroupId: execResponse.destinationMediaGroupId }
            : {}),
          ...(execResponse.deliveredItems ? { deliveredItems: execResponse.deliveredItems } : {}),
          mediaItems,
        }),
      ]);

      await deliveryReceiptStore.clear(delivery.id);
      alertMonitor?.recordDeliveryOutcome(true);
      const trueEndToEndMs = Math.max(
        0,
        deliveredAt.getTime() - incomingMessage.receivedAt.getTime(),
      );
      performanceMetrics?.recordDeliveryOutcome({
        succeeded: true,
        retried: delivery.attemptCount > 0,
        deliveryDurationMs,
        endToEndDurationMs: trueEndToEndMs,
      });
      logDeliveryOperation(logger, {
        event: 'delivery_succeeded',
        jobId: attemptMeta.jobId,
        deliveryId: delivery.id,
        userId: data.userId,
        destinationId: destination.id,
        destinationChannelId: destination.telegramChannelId,
        attemptNumber,
        maxAttempts: attemptMeta.maxAttempts,
        finalStatus: DeliveryStatus.DELIVERED,
        telegramMessageId: execResponse.telegramDestinationMessageId,
        durationMs: deliveryDurationMs,
      });

      return {
        deliveryRecordId: delivery.id,
        status: 'delivered',
        telegramDeliveredMessageId: execResponse.telegramDestinationMessageId,
        durationMs: Date.now() - startedAt,
      };
    },

    /**
     * Stage 4b: Edited Post Synchronization Execution
     * Synchronizes an edited source message against a specific user's mapped destination message
     * (or recovers an eligible previously-FAILED standalone delivery), enforcing idempotency,
     * tenant isolation, per-chat rate limiting, Telegram Bot API edit constraints, and explicit
     * fallback policies.
     */
    async executeEditSync(
      data: DeliveryJobData,
      attemptMeta: JobAttemptMeta,
    ): Promise<DeliveryJobResult> {
      const startedAt = Date.now();
      const editSyncId = data.editSyncRecordId;

      if (!editSyncId) {
        throw new UnrecoverableError('Edit sync job is missing editSyncRecordId');
      }

      const editSync = await repositories.messageSyncs.findEditSyncWithDetailsForUser(
        editSyncId,
        data.userId,
      );

      if (!editSync) {
        throw new UnrecoverableError(
          `DeliveryEditSync ${editSyncId} not found for user ${data.userId}`,
        );
      }

      const baseDeliveryRecordId = editSync.deliveryId ?? editSync.id;

      // 1. Idempotent shortcuts for already-finalized edit synchronizations.
      if (editSync.status === EditSyncStatus.SYNCED) {
        return {
          deliveryRecordId: baseDeliveryRecordId,
          editSyncRecordId: editSync.id,
          status: 'duplicate_ignored',
          ...(editSync.resultingDestinationMessageId
            ? { telegramDeliveredMessageId: editSync.resultingDestinationMessageId }
            : {}),
          durationMs: Date.now() - startedAt,
        };
      }

      if (editSync.status === EditSyncStatus.UNCHANGED) {
        return {
          deliveryRecordId: baseDeliveryRecordId,
          editSyncRecordId: editSync.id,
          status: 'unchanged',
          durationMs: Date.now() - startedAt,
        };
      }

      if (editSync.status === EditSyncStatus.FALLBACK_APPLIED) {
        return {
          deliveryRecordId: baseDeliveryRecordId,
          editSyncRecordId: editSync.id,
          status: 'fallback_applied',
          ...(editSync.resultingDestinationMessageId
            ? { telegramDeliveredMessageId: editSync.resultingDestinationMessageId }
            : {}),
          durationMs: Date.now() - startedAt,
        };
      }

      if (editSync.status === EditSyncStatus.SKIPPED) {
        return {
          deliveryRecordId: baseDeliveryRecordId,
          editSyncRecordId: editSync.id,
          status: 'skipped',
          durationMs: Date.now() - startedAt,
        };
      }

      if (editSync.status === EditSyncStatus.UNCERTAIN) {
        return {
          deliveryRecordId: baseDeliveryRecordId,
          editSyncRecordId: editSync.id,
          status: 'uncertain',
          durationMs: Date.now() - startedAt,
        };
      }

      // 2. Skip stale edits superseded by a newer source edit version.
      if (editSync.incomingMessage.editVersion > editSync.editVersion) {
        await repositories.messageSyncs.markEditSyncResultForUser({
          editSyncId: editSync.id,
          userId: data.userId,
          status: EditSyncStatus.SKIPPED,
          errorCode: 'SUPERSEDED_BY_NEWER_EDIT',
          lastError: `Superseded by newer source edit version ${editSync.incomingMessage.editVersion}`,
        });
        return {
          deliveryRecordId: baseDeliveryRecordId,
          editSyncRecordId: editSync.id,
          status: 'skipped',
          durationMs: Date.now() - startedAt,
        };
      }

      if (
        isRecordRetentionExpired(editSync.incomingMessage) ||
        isRecordRetentionExpired(editSync)
      ) {
        await repositories.messageSyncs.markEditSyncResultForUser({
          editSyncId: editSync.id,
          userId: data.userId,
          status: EditSyncStatus.FAILED,
          errorCode: 'RETENTION_EXPIRED',
          lastError: 'Edited message content expired after 24-hour retention period',
        });
        return {
          deliveryRecordId: baseDeliveryRecordId,
          editSyncRecordId: editSync.id,
          status: 'skipped',
          durationMs: Date.now() - startedAt,
        };
      }

      if (entitlementService) {
        const editSyncEligibility = await entitlementService.checkDistributionEligibility({
          userId: data.userId,
          destinationId: editSync.destinationId,
          requiredCredits: 0,
        });
        if (!editSyncEligibility.eligible) {
          await repositories.messageSyncs.markEditSyncResultForUser({
            editSyncId: editSync.id,
            userId: data.userId,
            status: EditSyncStatus.SKIPPED,
            errorCode: editSyncEligibility.reason,
            lastError: editSyncEligibility.userMessage,
          });
          return {
            deliveryRecordId: baseDeliveryRecordId,
            editSyncRecordId: editSync.id,
            status: 'skipped',
            durationMs: Date.now() - startedAt,
          };
        }
      }

      // 3. Atomic claim transition (PENDING | QUEUED | RETRYING -> SYNCING).
      const claimed = await repositories.messageSyncs.claimEditSync(editSync.id, data.userId);
      if (!claimed) {
        return {
          deliveryRecordId: baseDeliveryRecordId,
          editSyncRecordId: editSync.id,
          status: 'duplicate_ignored',
          durationMs: Date.now() - startedAt,
        };
      }

      const { destination, incomingMessage, mapping, translation } = editSync;

      if (destination.status !== DestinationStatus.ACTIVE || !destination.botCanPost) {
        await repositories.messageSyncs.markEditSyncResultForUser({
          editSyncId: editSync.id,
          userId: data.userId,
          status: EditSyncStatus.SKIPPED,
          errorCode: 'DESTINATION_INACTIVE',
          lastError: 'Destination channel is inactive or lacks verified posting permissions',
        });
        return {
          deliveryRecordId: baseDeliveryRecordId,
          editSyncRecordId: editSync.id,
          status: 'skipped',
          durationMs: Date.now() - startedAt,
        };
      }

      // 4. Per-chat rate limiting before calling Telegram edit/send APIs.
      if (rateLimiter) {
        const slot = await rateLimiter.acquireChatSlot(destination.telegramChannelId);
        if (!slot.allowed) {
          const reason = slot.reason ?? 'per_chat_pace';
          await repositories.messageSyncs.releaseEditSyncClaimForRateLimit(
            editSync.id,
            data.userId,
            `Rescheduled edit sync by Telegram rate limiter (${reason}, delay ${slot.delayMs}ms)`,
          );
          throw new DeliveryRateLimitedSignal(slot.delayMs, destination.telegramChannelId, reason);
        }
      }

      const userSettings = await repositories.users.getSettings(data.userId);
      const preserveFormatting = userSettings?.preserveFormatting ?? true;

      try {
        // Branch A: Mapped destination message exists -> perform in-place Telegram edit sync.
        if (mapping) {
          if (!editExecutor) {
            throw new UnrecoverableError(
              'Edit sync executor is not configured for pipeline stage service',
            );
          }

          const response = await editExecutor.syncEdit({
            editSync,
            mapping,
            incomingMessage,
            destination,
            translation,
            preserveFormatting,
            fallbackPolicy: editFailureFallbackPolicy,
            deleteResendMaxAgeHours: editDeleteResendMaxAgeHours,
          });

          const syncedAt = new Date();
          await repositories.messageSyncs.markMappingSyncedForUser({
            mappingId: mapping.id,
            userId: data.userId,
            editFingerprint: editSync.editFingerprint,
            editVersion: editSync.editVersion,
            editedAt: syncedAt,
            ...(response.operation === 'fallbackDeleteAndResend'
              ? { destinationTelegramMessageId: response.destinationMessageId }
              : {}),
            ...(response.updatedOverflowMessageIds !== undefined
              ? { destinationOverflowMessageIds: response.updatedOverflowMessageIds }
              : {}),
            ...(response.updatedMessageType !== undefined
              ? { originalMessageType: response.updatedMessageType }
              : {}),
            ...(response.updatedMediaFileUniqueId !== undefined
              ? { lastSyncedMediaFileUniqueId: response.updatedMediaFileUniqueId }
              : {}),
          });

          const nextStatus =
            response.status === 'unchanged'
              ? EditSyncStatus.UNCHANGED
              : response.status === 'fallback_applied'
                ? EditSyncStatus.FALLBACK_APPLIED
                : EditSyncStatus.SYNCED;

          await repositories.messageSyncs.markEditSyncResultForUser({
            editSyncId: editSync.id,
            userId: data.userId,
            status: nextStatus,
            editOperation: response.operation,
            resultingDestinationMessageId: response.destinationMessageId,
            errorCode: null,
            lastError: response.note ?? null,
            syncedAt,
          });

          return {
            deliveryRecordId: baseDeliveryRecordId,
            editSyncRecordId: editSync.id,
            status: response.status,
            telegramDeliveredMessageId: response.destinationMessageId,
            durationMs: Date.now() - startedAt,
          };
        }

        // Branch B: No mapping -> recover eligible prior FAILED standalone delivery by sending latest version.
        if (!editResendAfterFailureEnabled || !editSync.deliveryId) {
          await repositories.messageSyncs.markEditSyncResultForUser({
            editSyncId: editSync.id,
            userId: data.userId,
            status: EditSyncStatus.SKIPPED,
            errorCode: 'NO_EDIT_MAPPING',
            lastError: 'No destination message mapping exists for this edited post',
          });
          return {
            deliveryRecordId: baseDeliveryRecordId,
            editSyncRecordId: editSync.id,
            status: 'skipped',
            durationMs: Date.now() - startedAt,
          };
        }

        const priorDelivery = await repositories.deliveries.findByIdForUser(
          editSync.deliveryId,
          data.userId,
        );
        if (
          !priorDelivery ||
          priorDelivery.status !== DeliveryStatus.FAILED ||
          priorDelivery.incomingMediaGroupId !== null
        ) {
          await repositories.messageSyncs.markEditSyncResultForUser({
            editSyncId: editSync.id,
            userId: data.userId,
            status: EditSyncStatus.SKIPPED,
            errorCode: 'PRIOR_DELIVERY_NOT_RECOVERABLE',
            lastError: `Prior delivery is not in recoverable FAILED standalone state (status=${priorDelivery?.status ?? 'missing'})`,
          });
          return {
            deliveryRecordId: baseDeliveryRecordId,
            editSyncRecordId: editSync.id,
            status: 'skipped',
            durationMs: Date.now() - startedAt,
          };
        }

        // Phase 10 security & credit audit: recovering a previously FAILED delivery by publishing a
        // fresh message MUST reserve & charge 1 credit (never allow 0-credit users to bypass via edits).
        if (entitlementService) {
          const resendReservation = await entitlementService.reserveDeliveryCredit({
            userId: data.userId,
            deliveryId: priorDelivery.id,
          });
          if (!resendReservation.ok) {
            await repositories.messageSyncs.markEditSyncResultForUser({
              editSyncId: editSync.id,
              userId: data.userId,
              status: EditSyncStatus.SKIPPED,
              errorCode: resendReservation.reason,
              lastError: resendReservation.userMessage,
            });
            return {
              deliveryRecordId: baseDeliveryRecordId,
              editSyncRecordId: editSync.id,
              status: 'skipped',
              durationMs: Date.now() - startedAt,
            };
          }
        }

        let freshDelivery: DeliveryExecutionResponse;
        try {
          freshDelivery = await deliveryExecutor.deliver({
            delivery: priorDelivery,
            incomingMessage,
            destination,
            translation,
            attemptToken: `edit-recovery:${editSync.id}`,
            preserveFormatting,
          });
        } catch (resendError) {
          if (entitlementService) {
            const isAmbiguous =
              resendError instanceof TelegramAmbiguousTimeoutError ||
              (resendError instanceof TelegramDeliveryError && resendError.ambiguous);
            if (isAmbiguous) {
              await entitlementService
                .markDeliveryReservationUncertain({
                  userId: data.userId,
                  deliveryId: priorDelivery.id,
                  reason: 'EDIT_RECOVERY_AMBIGUOUS_TIMEOUT',
                })
                .catch(() => undefined);
            } else {
              await entitlementService
                .releaseDeliveryCreditReservation({
                  userId: data.userId,
                  deliveryId: priorDelivery.id,
                  reason: 'EDIT_RECOVERY_DELIVERY_FAILED',
                })
                .catch(() => undefined);
            }
          }
          throw resendError;
        }

        if (entitlementService) {
          await entitlementService.consumeDeliveryCredits({
            userId: data.userId,
            deliveryId: priorDelivery.id,
            description: `Delivered edited post after prior failure to ${destination.title} (${destination.targetLanguage.toUpperCase()})`,
          });
        }

        const syncedAt = new Date();
        const meta = extractIncomingPayloadMetadata(incomingMessage.payloadJson);
        const overflowIds =
          freshDelivery.telegramDestinationMessageIds &&
          freshDelivery.telegramDestinationMessageIds.length > 1
            ? freshDelivery.telegramDestinationMessageIds.slice(1)
            : [];

        await repositories.messageSyncs.upsertMapping({
          userId: data.userId,
          sourceId: incomingMessage.sourceId,
          incomingMessageId: incomingMessage.id,
          deliveryId: priorDelivery.id,
          destinationId: destination.id,
          sourceTelegramChannelId: incomingMessage.telegramChannelId,
          sourceTelegramMessageId: incomingMessage.telegramMessageId,
          sourceMediaGroupId: incomingMessage.mediaGroupId,
          destinationTelegramChannelId: destination.telegramChannelId,
          destinationTelegramMessageId: freshDelivery.telegramDestinationMessageId,
          destinationOverflowMessageIds: overflowIds,
          destinationMediaGroupId: freshDelivery.destinationMediaGroupId ?? null,
          originalMessageType: incomingMessage.messageType,
          lastSyncedMediaFileUniqueId: meta.media?.fileUniqueId ?? null,
          lastSyncedEditFingerprint: editSync.editFingerprint,
          lastSyncedEditVersion: editSync.editVersion,
          deliveredAt: syncedAt,
        });

        await repositories.messageSyncs.markEditSyncResultForUser({
          editSyncId: editSync.id,
          userId: data.userId,
          status: EditSyncStatus.SYNCED,
          editOperation: 'sendNewAfterPriorFailure',
          resultingDestinationMessageId: freshDelivery.telegramDestinationMessageId,
          errorCode: null,
          lastError: null,
          syncedAt,
        });

        logger.info(
          {
            component: 'pipeline-edit-sync',
            editSyncId: editSync.id,
            userId: data.userId,
            destinationId: destination.id,
            priorDeliveryId: priorDelivery.id,
            newDestinationMessageId: freshDelivery.telegramDestinationMessageId,
          },
          'Published edited post cleanly after prior initial delivery failure and created sync mapping',
        );

        return {
          deliveryRecordId: baseDeliveryRecordId,
          editSyncRecordId: editSync.id,
          status: 'synced',
          telegramDeliveredMessageId: freshDelivery.telegramDestinationMessageId,
          durationMs: Date.now() - startedAt,
        };
      } catch (error) {
        if (error instanceof TelegramMessageNotModifiedError) {
          const syncedAt = new Date();
          if (mapping) {
            await repositories.messageSyncs.markMappingSyncedForUser({
              mappingId: mapping.id,
              userId: data.userId,
              editFingerprint: editSync.editFingerprint,
              editVersion: editSync.editVersion,
              editedAt: syncedAt,
            });
          }
          await repositories.messageSyncs.markEditSyncResultForUser({
            editSyncId: editSync.id,
            userId: data.userId,
            status: EditSyncStatus.UNCHANGED,
            editOperation: 'unchanged',
            errorCode: error.code,
            lastError: null,
            syncedAt,
          });
          return {
            deliveryRecordId: baseDeliveryRecordId,
            editSyncRecordId: editSync.id,
            status: 'unchanged',
            durationMs: Date.now() - startedAt,
          };
        }

        if (error instanceof TelegramRateLimitError) {
          const effectiveDelayMs = rateLimiter
            ? await rateLimiter.recordRetryAfter(
                destination.telegramChannelId,
                error.retryAfterMs ?? 5_000,
              )
            : (error.retryAfterMs ?? 5_000);

          const totalAttempts = editSync.attemptCount + 1;
          if (totalAttempts >= maxRateLimitAttempts) {
            await repositories.messageSyncs.markEditSyncResultForUser({
              editSyncId: editSync.id,
              userId: data.userId,
              status: EditSyncStatus.FAILED,
              errorCode: error.code,
              lastError: `Exceeded rate-limit retry budget (${maxRateLimitAttempts}): ${error.message}`,
            });
            throw new UnrecoverableError(
              `EditSync ${editSync.id} exhausted ${maxRateLimitAttempts} Telegram 429 attempts`,
            );
          }

          await repositories.messageSyncs.markEditSyncResultForUser({
            editSyncId: editSync.id,
            userId: data.userId,
            status: EditSyncStatus.RETRYING,
            errorCode: error.code,
            lastError: error.message,
          });
          throw new DeliveryRateLimitedSignal(
            effectiveDelayMs,
            destination.telegramChannelId,
            'telegram_429',
          );
        }

        if (
          error instanceof TelegramAmbiguousTimeoutError ||
          (error instanceof TelegramDeliveryError && error.ambiguous)
        ) {
          await repositories.messageSyncs.markEditSyncResultForUser({
            editSyncId: editSync.id,
            userId: data.userId,
            status: EditSyncStatus.UNCERTAIN,
            errorCode: error.code,
            lastError: error.message,
          });
          await repositories.deadLetters.recordExhaustedJob({
            queue: OutboxQueue.DELIVERIES,
            jobName: JOB_NAMES.SYNC_EDITED_POST,
            jobId: buildEditSyncJobId(editSync.id),
            userId: data.userId,
            aggregateType: 'DeliveryEditSync',
            aggregateId: editSync.id,
            payloadJson: {
              editSyncRecordId: editSync.id,
              deliveryRecordId: baseDeliveryRecordId,
              userId: data.userId,
              incomingPostId: editSync.incomingMessageId,
              destinationChannelId: editSync.destinationId,
              errorCode: error.code,
            },
            errorMessage: error.message,
            errorCode: error.code,
            attemptsMade: Math.max(editSync.attemptCount + 1, attemptMeta.attemptsMade + 1),
            maxAttempts: attemptMeta.maxAttempts,
          });
          return {
            deliveryRecordId: baseDeliveryRecordId,
            editSyncRecordId: editSync.id,
            status: 'uncertain',
            durationMs: Date.now() - startedAt,
          };
        }

        if (error instanceof TelegramEditUnsupportedError) {
          await repositories.messageSyncs.markEditSyncResultForUser({
            editSyncId: editSync.id,
            userId: data.userId,
            status: EditSyncStatus.SKIPPED,
            editOperation: 'unsupported',
            errorCode: error.code,
            lastError: error.message,
          });
          logger.info(
            {
              component: 'pipeline-edit-sync',
              editSyncId: editSync.id,
              userId: data.userId,
              destinationId: destination.id,
              errorCode: error.code,
            },
            'Skipped edit synchronization due to Telegram Bot API edit limitation',
          );
          return {
            deliveryRecordId: baseDeliveryRecordId,
            editSyncRecordId: editSync.id,
            status: 'skipped',
            durationMs: Date.now() - startedAt,
          };
        }

        if (error instanceof TelegramEditNotAllowedError) {
          await repositories.messageSyncs.markEditSyncResultForUser({
            editSyncId: editSync.id,
            userId: data.userId,
            status: EditSyncStatus.FAILED,
            errorCode: error.code,
            lastError: error.message,
          });
          throw new UnrecoverableError(`${error.code}: ${error.message}`);
        }

        if (error instanceof TelegramDeliveryError && !error.retryable) {
          await repositories.messageSyncs.markEditSyncResultForUser({
            editSyncId: editSync.id,
            userId: data.userId,
            status: EditSyncStatus.FAILED,
            errorCode: error.code,
            lastError: error.message,
          });

          if (error.revokeDestinationPermission) {
            await repositories.destinations
              .updateStatusForUser(
                destination.id,
                data.userId,
                DestinationStatus.PERMISSION_ERROR,
                false,
              )
              .catch(() => undefined);
            logger.warn(
              {
                component: 'pipeline-edit-sync',
                editSyncId: editSync.id,
                userId: data.userId,
                destinationId: destination.id,
                destinationChannelId: destination.telegramChannelId,
                errorCode: error.code,
              },
              'Marked user destination PERMISSION_ERROR after permanent Telegram edit denial',
            );
          }

          throw new UnrecoverableError(`${error.code}: ${error.message}`);
        }

        const sanitized = sanitizeErrorForLog(error);
        const classified = classifyFailure(error, 'telegram');
        const isFinal =
          !classified.retryable ||
          error instanceof UnrecoverableError ||
          attemptMeta.attemptsMade + 1 >= attemptMeta.maxAttempts;
        const retryDelayMs = isFinal
          ? undefined
          : computeRetryDelayMs(PROVIDER_RETRY_POLICIES.telegram, editSync.attemptCount + 1);

        await repositories.messageSyncs.markEditSyncResultForUser({
          editSyncId: editSync.id,
          userId: data.userId,
          status: isFinal ? EditSyncStatus.FAILED : EditSyncStatus.RETRYING,
          errorCode: classified.errorType,
          lastError: sanitized.message,
        });
        logEditSyncOperation(logger, {
          event: isFinal ? 'edit_sync_failed' : 'edit_sync_retry_scheduled',
          jobId: attemptMeta.jobId,
          editSyncId: editSync.id,
          deliveryId: editSync.deliveryId,
          userId: data.userId,
          destinationId: destination.id,
          destinationChannelId: destination.telegramChannelId,
          attemptNumber: editSync.attemptCount + 1,
          maxAttempts: attemptMeta.maxAttempts,
          errorType: classified.errorType,
          errorCategory: classified.category,
          ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
          ...(retryDelayMs !== undefined ? { nextRetryAt: computeNextRetryAt(retryDelayMs) } : {}),
          finalStatus: isFinal ? EditSyncStatus.FAILED : EditSyncStatus.RETRYING,
          error,
        });
        throw error;
      }
    },
  };
}
