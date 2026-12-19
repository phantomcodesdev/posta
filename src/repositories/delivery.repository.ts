import { randomUUID } from 'node:crypto';
import { isPrismaUniqueConstraintError } from '../database/prisma.js';
import { assertValidDeliveryTransition } from '../distribution/delivery-state-machine.js';
import {
  DeliveryAttemptStatus,
  DeliveryStatus,
  DestinationStatus,
  OutboxQueue,
  OutboxStatus,
  TranslationStatus,
  UserStatus,
  type Delivery,
  type DeliveryAttempt,
  type DeliveryMediaItem,
  type Destination,
  type IncomingMessage,
  type IncomingMessageType,
  type Prisma,
  type PrismaClient,
  type Source,
  type Translation,
} from '../generated/prisma/client.js';
import { mapWithConcurrency } from '../performance/concurrency.js';
import { JOB_NAMES, buildDeliveryJobId, buildTranslationJobId } from '../queue/jobs/job-types.js';
import {
  computeRetentionCutoffUtc,
  isMessageContentExpired,
} from '../reliability/message-retention.service.js';
import type { TelegramId } from '../types/index.js';
import { ConflictError, NotFoundError } from '../utils/errors.js';

export type DeliveryDbClient = PrismaClient | Prisma.TransactionClient;

export interface CreateDeliveryInput {
  readonly id?: string;
  readonly userId: string;
  readonly incomingMessageId: string;
  readonly incomingMediaGroupId?: string | null;
  readonly destinationId: string;
  readonly translationId?: string | null;
  readonly status?: DeliveryStatus;
  readonly exemptAtDelivery?: boolean;
}

export interface EnsureDeliveryResult {
  readonly delivery: Delivery;
  readonly created: boolean;
}

export interface CreateDeliveryMediaItemInput {
  readonly deliveryId: string;
  readonly userId: string;
  readonly incomingMessageId: string;
  readonly itemOrder: number;
  readonly mediaKind: string;
  readonly sourceTelegramMessageId: TelegramId;
  readonly translationId?: string | null;
}

export interface DeliveredMediaItemReceiptInput {
  readonly incomingMessageId: string;
  readonly destinationTelegramMessageId: TelegramId;
  readonly destinationMediaGroupId?: string | null;
}

export interface DeliveryMediaItemWithDetails extends DeliveryMediaItem {
  readonly incomingMessage: IncomingMessage;
  readonly translation: Translation | null;
}

export interface MarkDeliveryDeliveredInput {
  readonly deliveryId: string;
  readonly userId: string;
  readonly telegramDestinationMessageId: TelegramId;
  readonly telegramDestinationMessageIds?: readonly TelegramId[];
  readonly destinationMediaGroupId?: string | null;
  readonly deliveredItems?: readonly DeliveredMediaItemReceiptInput[];
  readonly exemptAtDelivery?: boolean;
  readonly queueWaitMs?: number;
  readonly translationDurationMs?: number;
  readonly deliveryDurationMs?: number;
  readonly totalLatencyMs?: number;
  readonly deliveredAt?: Date;
}

export interface RecordPartialAlbumReceiptsInput {
  readonly deliveryId: string;
  readonly userId: string;
  readonly reason: string;
  readonly telegramDestinationMessageIds: readonly TelegramId[];
  readonly destinationMediaGroupId?: string | null;
  readonly sentItems: readonly DeliveredMediaItemReceiptInput[];
}

export interface MarkDeliveryFailureInput {
  readonly deliveryId: string;
  readonly userId: string;
  readonly status: 'RETRYING' | 'FAILED';
  readonly lastError: string;
}

export interface DeliveryHistoryItem extends Delivery {
  readonly destination: Pick<Destination, 'id' | 'telegramChannelId' | 'title' | 'targetLanguage'>;
  readonly translation: Pick<Translation, 'id' | 'targetLanguage' | 'provider' | 'status'> | null;
}

export interface PendingDeliveryWithDestination extends Delivery {
  readonly destination: Pick<Destination, 'id' | 'telegramChannelId' | 'targetLanguage'>;
}

export interface RecordDeliveryAttemptStartInput {
  readonly deliveryId: string;
  readonly userId: string;
  readonly destinationId: string;
  readonly attemptNumber: number;
  readonly jobId?: string | null;
  readonly attemptToken?: string | null;
  readonly startedAt?: Date;
}

export interface CompleteDeliveryAttemptInput {
  readonly attemptId: string;
  readonly userId: string;
  readonly status: Exclude<DeliveryAttemptStatus, 'STARTED'>;
  readonly errorCategory?: string | null;
  readonly errorCode?: string | null;
  readonly errorMessage?: string | null;
  readonly retryAfterMs?: number | null;
  readonly nextRetryAt?: Date | null;
  readonly telegramMessageId?: TelegramId | null;
  readonly durationMs?: number | null;
  readonly completedAt?: Date;
}

export interface RecentDeliveryOutcomeCounts {
  readonly delivered: number;
  readonly failed: number;
}

export interface DeliveryExecutionContext {
  readonly delivery: Delivery;
  readonly destination: Destination | null;
  readonly incomingMessage: IncomingMessage | null;
  readonly translation: Translation | null;
  readonly preserveFormatting: boolean;
  readonly userStatus: UserStatus;
}

export interface ClaimAndStartAttemptInput {
  readonly deliveryId: string;
  readonly userId: string;
  readonly destinationId: string;
  readonly attemptToken: string;
  readonly jobId?: string | null;
  readonly startedAt?: Date;
}

export interface ClaimAndStartAttemptResult {
  readonly attemptId: string;
  readonly attemptNumber: number;
}

export type DeliveryHistoryFilter = 'all' | 'failed';

export interface PaginatedDeliveryHistoryQuery {
  readonly userId: string;
  readonly page: number;
  readonly pageSize?: number;
  readonly filter?: DeliveryHistoryFilter;
}

export interface DeliveryReportItem {
  readonly id: string;
  readonly userId: string;
  readonly status: DeliveryStatus;
  readonly attemptCount: number;
  readonly lastError: string | null;
  readonly reconciliationNote: string | null;
  readonly telegramDestinationMessageId: string | null;
  readonly incomingMediaGroupId: string | null;
  readonly createdAt: Date;
  readonly deliveredAt: Date | null;
  readonly updatedAt: Date;
  readonly destination: Pick<
    Destination,
    'id' | 'title' | 'username' | 'telegramChannelId' | 'targetLanguage' | 'status' | 'botCanPost'
  >;
  readonly incomingMessage: {
    readonly id: string;
    readonly telegramChannelId: TelegramId;
    readonly telegramMessageId: TelegramId;
    readonly messageType: IncomingMessageType;
    readonly mediaGroupId: string | null;
    readonly receivedAt: Date;
    readonly processedAt: Date | null;
    readonly contentPurgedAt?: Date | null;
    readonly source: Pick<Source, 'id' | 'title' | 'username' | 'telegramChannelId'>;
  };
  readonly translation: Pick<
    Translation,
    'id' | 'targetLanguage' | 'provider' | 'status' | 'sameLanguageBypass' | 'durationMs'
  > | null;
}

export interface PaginatedDeliveryHistoryResult {
  readonly items: readonly DeliveryReportItem[];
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

export interface DeliveryDetailAttemptSummary {
  readonly id: string;
  readonly attemptNumber: number;
  readonly status: DeliveryAttemptStatus;
  readonly errorCategory: string | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly durationMs: number | null;
  readonly startedAt: Date;
  readonly completedAt: Date | null;
}

export interface DeliveryDetailRecord extends DeliveryReportItem {
  readonly telegramDestinationMessageIds: Prisma.JsonValue | null;
  readonly queueWaitMs: number | null;
  readonly translationDurationMs: number | null;
  readonly deliveryDurationMs: number | null;
  readonly totalLatencyMs: number | null;
  readonly translation:
    | (Pick<
        Translation,
        | 'id'
        | 'targetLanguage'
        | 'provider'
        | 'status'
        | 'sameLanguageBypass'
        | 'durationMs'
        | 'errorCode'
        | 'errorMessage'
      > & {})
    | null;
  readonly attempts: readonly DeliveryDetailAttemptSummary[];
}

export interface MostRecentSuccessfulDelivery {
  readonly deliveryId: string;
  readonly deliveredAt: Date;
  readonly destinationTitle: string;
  readonly targetLanguage: string;
  readonly sourceTitle: string;
  readonly sourceMessageId: TelegramId;
}

export interface UserDeliveryStatisticsRaw {
  readonly totalPostsReceived: number;
  readonly totalPostsProcessed: number;
  readonly totalDeliveries: number;
  readonly successfulDeliveries: number;
  readonly failedDeliveries: number;
  readonly inProgressDeliveries: number;
  readonly uncertainDeliveries: number;
  readonly skippedOrCancelledDeliveries: number;
  readonly translationsPerformed: number;
  readonly mostRecentSuccessfulDelivery: MostRecentSuccessfulDelivery | null;
}

export type ManualRetryRejectionReason =
  | 'NOT_FOUND'
  | 'USER_INACTIVE'
  | 'ALREADY_DELIVERED'
  | 'ALREADY_IN_PROGRESS'
  | 'DELIVERY_UNCERTAIN'
  | 'NOT_RETRYABLE_STATUS'
  | 'DESTINATION_INACTIVE'
  | 'DESTINATION_PAUSED'
  | 'PERMISSION_MISSING'
  | 'DUPLICATE_MAPPING_EXISTS'
  | 'CONTENT_EXPIRED';

export type PrepareManualRetryDbResult =
  | {
      readonly ok: true;
      readonly deliveryId: string;
      readonly queuedStage: 'delivery' | 'translation';
      readonly destinationTitle: string;
      readonly targetLanguage: string;
    }
  | {
      readonly ok: false;
      readonly reason: ManualRetryRejectionReason;
    };

export interface PrepareManualRetryInput {
  readonly deliveryId: string;
  readonly userId: string;
}

export interface DeliveryRepository {
  createForUser(input: CreateDeliveryInput): Promise<Delivery>;
  ensureForUser(input: CreateDeliveryInput, db?: DeliveryDbClient): Promise<EnsureDeliveryResult>;
  ensureManyForUser(
    inputs: readonly CreateDeliveryInput[],
    db?: DeliveryDbClient,
  ): Promise<Delivery[]>;
  findByIdForUser(deliveryId: string, userId: string): Promise<Delivery | null>;
  findExecutionContextForUser(
    deliveryId: string,
    userId: string,
  ): Promise<DeliveryExecutionContext | null>;
  claimAndStartExternalSendAttempt(
    input: ClaimAndStartAttemptInput,
  ): Promise<ClaimAndStartAttemptResult | null>;
  listHistoryForUser(userId: string, limit?: number): Promise<DeliveryHistoryItem[]>;
  listPaginatedHistoryForUser(
    input: PaginatedDeliveryHistoryQuery,
  ): Promise<PaginatedDeliveryHistoryResult>;
  findDetailedDeliveryForUser(
    deliveryId: string,
    userId: string,
  ): Promise<DeliveryDetailRecord | null>;
  getUserStatistics(userId: string): Promise<UserDeliveryStatisticsRaw>;
  prepareManualRetryForUser(input: PrepareManualRetryInput): Promise<PrepareManualRetryDbResult>;
  markQueuedIfPending(deliveryId: string, userId: string): Promise<boolean>;
  markQueuedBatchIfPending(deliveryIds: readonly string[]): Promise<number>;
  claimForDelivery(deliveryId: string, userId: string, attemptToken?: string): Promise<boolean>;
  markExternalSendStarted(
    deliveryId: string,
    userId: string,
    attemptToken: string,
    startedAt?: Date,
  ): Promise<boolean>;
  markExternalSendCompleted(
    deliveryId: string,
    userId: string,
    attemptToken: string,
    completedAt?: Date,
  ): Promise<boolean>;
  markDeliveredForUser(input: MarkDeliveryDeliveredInput): Promise<Delivery>;
  recordPartialAlbumReceiptsForUser(input: RecordPartialAlbumReceiptsInput): Promise<Delivery>;
  ensureMediaItems(
    items: readonly CreateDeliveryMediaItemInput[],
    db?: DeliveryDbClient,
  ): Promise<number>;
  listMediaItemsWithDetailsForUser(
    deliveryId: string,
    userId: string,
  ): Promise<DeliveryMediaItemWithDetails[]>;
  markFailureForUser(input: MarkDeliveryFailureInput): Promise<Delivery>;
  markSkippedForUser(deliveryId: string, userId: string, reason: string): Promise<Delivery>;
  markCancelledForUser(deliveryId: string, userId: string, reason: string): Promise<Delivery>;
  markUncertainForUser(deliveryId: string, userId: string, reason: string): Promise<Delivery>;
  cancelPendingForDestination(
    destinationId: string,
    userId: string,
    reason: string,
  ): Promise<number>;
  cancelPendingForDestinationReturningIds?(
    destinationId: string,
    userId: string,
    reason: string,
  ): Promise<string[]>;
  releaseClaimForRateLimit(
    deliveryId: string,
    userId: string,
    attemptToken: string,
    reason: string,
  ): Promise<boolean>;
  reclaimSingleBeforeExternalSend(deliveryId: string, userId: string): Promise<boolean>;
  reclaimStaleBeforeExternalSend(
    staleBefore: Date,
    limit?: number,
  ): Promise<PendingDeliveryWithDestination[]>;
  findStaleAfterExternalSend(staleBefore: Date, limit?: number): Promise<Delivery[]>;
  findPendingWithCompletedTranslation(
    staleBefore: Date,
    limit?: number,
  ): Promise<PendingDeliveryWithDestination[]>;
  findRecoverable(staleBefore: Date, limit?: number): Promise<Delivery[]>;
  recordAttemptStarted(input: RecordDeliveryAttemptStartInput): Promise<DeliveryAttempt>;
  completeAttempt(input: CompleteDeliveryAttemptInput): Promise<void>;
  listAttemptsForDeliveryForUser(deliveryId: string, userId: string): Promise<DeliveryAttempt[]>;
  countRecentOutcomes(since: Date): Promise<RecentDeliveryOutcomeCounts>;
  reconcileUncertainToPendingForUser(
    deliveryId: string,
    userId: string,
    note: string,
  ): Promise<Delivery>;
}

export function buildDeliveryIdempotencyKey(
  userId: string,
  incomingMessageId: string,
  destinationId: string,
): string {
  return `delivery:${userId}:${incomingMessageId}:${destinationId}`;
}

function hydrateUtcDate(value: unknown): Date {
  if (value instanceof Date) {
    return value;
  }
  if (typeof value === 'string') {
    const hasZone = /[Zz]|[+-]\d{2}:?\d{2}$/.test(value);
    return new Date(hasZone ? value : `${value}Z`);
  }
  return new Date();
}

function hydrateNullableUtcDate(value: unknown): Date | null {
  if (value === null || value === undefined) {
    return null;
  }
  return hydrateUtcDate(value);
}

interface RawExecutionContextRow {
  readonly delivery: Record<string, unknown>;
  readonly destination: Record<string, unknown> | null;
  readonly incomingMessage: Record<string, unknown> | null;
  readonly translation: Record<string, unknown> | null;
  readonly preserveFormatting: boolean;
  readonly userStatus: UserStatus;
}

function asString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  return '';
}

function asNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  return null;
}

function hydrateDeliveryJson(raw: Record<string, unknown>): Delivery {
  return {
    id: asString(raw['id']),
    userId: asString(raw['userId']),
    incomingMessageId: asString(raw['incomingMessageId']),
    incomingMediaGroupId: asNullableString(raw['incomingMediaGroupId']),
    destinationId: asString(raw['destinationId']),
    translationId: asNullableString(raw['translationId']),
    idempotencyKey: asNullableString(raw['idempotencyKey']),
    telegramDestinationMessageId: asNullableString(raw['telegramDestinationMessageId']),
    telegramDestinationMessageIds:
      (raw['telegramDestinationMessageIds'] as Prisma.JsonValue | undefined) ?? null,
    destinationMediaGroupId: asNullableString(raw['destinationMediaGroupId']),
    status: raw['status'] as DeliveryStatus,
    attemptCount: Number(raw['attemptCount'] ?? 0),
    attemptToken: asNullableString(raw['attemptToken']),
    claimedAt: hydrateNullableUtcDate(raw['claimedAt']),
    externalSendStartedAt: hydrateNullableUtcDate(raw['externalSendStartedAt']),
    externalSendCompletedAt: hydrateNullableUtcDate(raw['externalSendCompletedAt']),
    reconciliationNote: asNullableString(raw['reconciliationNote']),
    lastError: asNullableString(raw['lastError']),
    exemptAtDelivery: Boolean(raw['exemptAtDelivery']),
    queueWaitMs:
      raw['queueWaitMs'] === null || raw['queueWaitMs'] === undefined
        ? null
        : Number(raw['queueWaitMs']),
    translationDurationMs:
      raw['translationDurationMs'] === null || raw['translationDurationMs'] === undefined
        ? null
        : Number(raw['translationDurationMs']),
    deliveryDurationMs:
      raw['deliveryDurationMs'] === null || raw['deliveryDurationMs'] === undefined
        ? null
        : Number(raw['deliveryDurationMs']),
    totalLatencyMs:
      raw['totalLatencyMs'] === null || raw['totalLatencyMs'] === undefined
        ? null
        : Number(raw['totalLatencyMs']),
    createdAt: hydrateUtcDate(raw['createdAt']),
    deliveredAt: hydrateNullableUtcDate(raw['deliveredAt']),
    updatedAt: hydrateUtcDate(raw['updatedAt']),
  };
}

function hydrateDestinationJson(raw: Record<string, unknown>): Destination {
  return {
    id: asString(raw['id']),
    userId: asString(raw['userId']),
    telegramChannelId: asString(raw['telegramChannelId']),
    title: asString(raw['title']),
    username: asNullableString(raw['username']),
    targetLanguage: asString(raw['targetLanguage']),
    status: raw['status'] as Destination['status'],
    botCanPost: Boolean(raw['botCanPost']),
    lastVerifiedAt: hydrateNullableUtcDate(raw['lastVerifiedAt']),
    createdAt: hydrateUtcDate(raw['createdAt']),
    updatedAt: hydrateUtcDate(raw['updatedAt']),
  };
}

function hydrateIncomingMessageJson(raw: Record<string, unknown>): IncomingMessage {
  return {
    id: asString(raw['id']),
    userId: asString(raw['userId']),
    sourceId: asString(raw['sourceId']),
    incomingMediaGroupId: asNullableString(raw['incomingMediaGroupId']),
    telegramChannelId: asString(raw['telegramChannelId']),
    telegramMessageId: asString(raw['telegramMessageId']),
    telegramUpdateId: asNullableString(raw['telegramUpdateId']),
    mediaGroupId: asNullableString(raw['mediaGroupId']),
    messageType: raw['messageType'] as IncomingMessage['messageType'],
    textContent: asNullableString(raw['textContent']),
    captionContent: asNullableString(raw['captionContent']),
    contentFingerprint: asNullableString(raw['contentFingerprint']),
    editFingerprint: asNullableString(raw['editFingerprint']),
    editVersion: Number(raw['editVersion'] ?? 0),
    payloadJson: (raw['payloadJson'] as Prisma.JsonValue | undefined) ?? null,
    status: raw['status'] as IncomingMessage['status'],
    sourcePublishedAt: hydrateNullableUtcDate(raw['sourcePublishedAt']),
    sourceEditedAt: hydrateNullableUtcDate(raw['sourceEditedAt']),
    receivedAt: hydrateUtcDate(raw['receivedAt']),
    processedAt: hydrateNullableUtcDate(raw['processedAt']),
    contentPurgedAt: hydrateNullableUtcDate(raw['contentPurgedAt']),
    createdAt: hydrateUtcDate(raw['createdAt'] ?? raw['receivedAt']),
    updatedAt: hydrateUtcDate(raw['updatedAt']),
  };
}

function hydrateTranslationJson(raw: Record<string, unknown>): Translation {
  return {
    id: asString(raw['id']),
    sourceIncomingMessageId: asNullableString(raw['sourceIncomingMessageId']),
    contentFingerprint: asString(raw['contentFingerprint']),
    configFingerprint: asString(raw['configFingerprint']),
    sourceLanguage: asNullableString(raw['sourceLanguage']),
    targetLanguage: asString(raw['targetLanguage']),
    translatedContent: asNullableString(raw['translatedContent']),
    provider: asString(raw['provider']),
    status: raw['status'] as TranslationStatus,
    sameLanguageBypass: Boolean(raw['sameLanguageBypass']),
    errorCode: asNullableString(raw['errorCode']),
    errorMessage: asNullableString(raw['errorMessage']),
    durationMs:
      raw['durationMs'] === null || raw['durationMs'] === undefined
        ? null
        : Number(raw['durationMs']),
    createdAt: hydrateUtcDate(raw['createdAt']),
    updatedAt: hydrateUtcDate(raw['updatedAt']),
  };
}

export function createDeliveryRepository(prisma: PrismaClient): DeliveryRepository {
  return {
    async createForUser(input: CreateDeliveryInput): Promise<Delivery> {
      const idempotencyKey = buildDeliveryIdempotencyKey(
        input.userId,
        input.incomingMessageId,
        input.destinationId,
      );

      try {
        return await prisma.delivery.create({
          data: {
            ...(input.id ? { id: input.id } : {}),
            userId: input.userId,
            incomingMessageId: input.incomingMessageId,
            incomingMediaGroupId: input.incomingMediaGroupId ?? null,
            destinationId: input.destinationId,
            translationId: input.translationId ?? null,
            idempotencyKey,
            status: input.status ?? DeliveryStatus.PENDING,
            exemptAtDelivery: input.exemptAtDelivery ?? false,
          },
        });
      } catch (error) {
        if (isPrismaUniqueConstraintError(error)) {
          throw new ConflictError(
            'A delivery record already exists for this user, incoming message, and destination',
            'DUPLICATE_DELIVERY',
            { cause: error },
          );
        }
        throw error;
      }
    },

    async ensureForUser(
      input: CreateDeliveryInput,
      db: DeliveryDbClient = prisma,
    ): Promise<EnsureDeliveryResult> {
      const existing = await db.delivery.findUnique({
        where: {
          userId_incomingMessageId_destinationId: {
            userId: input.userId,
            incomingMessageId: input.incomingMessageId,
            destinationId: input.destinationId,
          },
        },
      });

      if (existing) {
        if (
          input.translationId &&
          existing.translationId !== input.translationId &&
          existing.status === DeliveryStatus.PENDING
        ) {
          const updated = await db.delivery.update({
            where: { id: existing.id },
            data: { translationId: input.translationId },
          });
          return { delivery: updated, created: false };
        }
        return { delivery: existing, created: false };
      }

      const idempotencyKey = buildDeliveryIdempotencyKey(
        input.userId,
        input.incomingMessageId,
        input.destinationId,
      );

      const created = await db.delivery.create({
        data: {
          ...(input.id ? { id: input.id } : {}),
          userId: input.userId,
          incomingMessageId: input.incomingMessageId,
          incomingMediaGroupId: input.incomingMediaGroupId ?? null,
          destinationId: input.destinationId,
          translationId: input.translationId ?? null,
          idempotencyKey,
          status: input.status ?? DeliveryStatus.PENDING,
          exemptAtDelivery: input.exemptAtDelivery ?? false,
        },
      });

      return { delivery: created, created: true };
    },

    async ensureManyForUser(
      inputs: readonly CreateDeliveryInput[],
      db: DeliveryDbClient = prisma,
    ): Promise<Delivery[]> {
      if (inputs.length === 0) {
        return [];
      }

      await db.delivery.createMany({
        data: inputs.map((input) => ({
          ...(input.id ? { id: input.id } : {}),
          userId: input.userId,
          incomingMessageId: input.incomingMessageId,
          incomingMediaGroupId: input.incomingMediaGroupId ?? null,
          destinationId: input.destinationId,
          translationId: input.translationId ?? null,
          idempotencyKey: buildDeliveryIdempotencyKey(
            input.userId,
            input.incomingMessageId,
            input.destinationId,
          ),
          status: input.status ?? DeliveryStatus.PENDING,
          exemptAtDelivery: input.exemptAtDelivery ?? false,
        })),
        skipDuplicates: true,
      });

      const first = inputs[0];
      if (!first) {
        return [];
      }

      return db.delivery.findMany({
        where: {
          userId: first.userId,
          incomingMessageId: first.incomingMessageId,
          destinationId: { in: inputs.map((input) => input.destinationId) },
        },
      });
    },

    findByIdForUser(deliveryId: string, userId: string): Promise<Delivery | null> {
      return prisma.delivery.findFirst({
        where: { id: deliveryId, userId },
      });
    },

    async findExecutionContextForUser(
      deliveryId: string,
      userId: string,
    ): Promise<DeliveryExecutionContext | null> {
      // Single SQL JOIN (1 RTT, 1 pool connection) loading delivery + destination + incoming + translation + settings.
      const rows = await prisma.$queryRaw<RawExecutionContextRow[]>`
        SELECT
          jsonb_build_object(
            'id', d.id,
            'userId', d.user_id,
            'incomingMessageId', d.incoming_message_id,
            'incomingMediaGroupId', d.incoming_media_group_id,
            'destinationId', d.destination_id,
            'translationId', d.translation_id,
            'idempotencyKey', d.idempotency_key,
            'telegramDestinationMessageId', d.telegram_destination_message_id,
            'telegramDestinationMessageIds', d.telegram_destination_message_ids,
            'destinationMediaGroupId', d.destination_media_group_id,
            'status', d.status,
            'attemptCount', d.attempt_count,
            'attemptToken', d.attempt_token,
            'claimedAt', d.claimed_at AT TIME ZONE 'UTC',
            'externalSendStartedAt', d.external_send_started_at AT TIME ZONE 'UTC',
            'externalSendCompletedAt', d.external_send_completed_at AT TIME ZONE 'UTC',
            'reconciliationNote', d.reconciliation_note,
            'lastError', d.last_error,
            'exemptAtDelivery', d.exempt_at_delivery,
            'queueWaitMs', d.queue_wait_ms,
            'translationDurationMs', d.translation_duration_ms,
            'deliveryDurationMs', d.delivery_duration_ms,
            'totalLatencyMs', d.total_latency_ms,
            'createdAt', d.created_at AT TIME ZONE 'UTC',
            'deliveredAt', d.delivered_at AT TIME ZONE 'UTC',
            'updatedAt', d.updated_at AT TIME ZONE 'UTC'
          ) AS delivery,
          CASE
            WHEN dest.id IS NULL THEN NULL
            ELSE jsonb_build_object(
              'id', dest.id,
              'userId', dest.user_id,
              'telegramChannelId', dest.telegram_channel_id,
              'title', dest.title,
              'username', dest.username,
              'targetLanguage', dest.target_language,
              'status', dest.status,
              'botCanPost', dest.bot_can_post,
              'lastVerifiedAt', dest.last_verified_at AT TIME ZONE 'UTC',
              'createdAt', dest.created_at AT TIME ZONE 'UTC',
              'updatedAt', dest.updated_at AT TIME ZONE 'UTC'
            )
          END AS destination,
          CASE
            WHEN im.id IS NULL THEN NULL
            ELSE jsonb_build_object(
              'id', im.id,
              'userId', im.user_id,
              'sourceId', im.source_id,
              'incomingMediaGroupId', im.incoming_media_group_id,
              'telegramChannelId', im.telegram_channel_id,
              'telegramMessageId', im.telegram_message_id,
              'telegramUpdateId', im.telegram_update_id,
              'mediaGroupId', im.media_group_id,
              'messageType', im.message_type,
              'textContent', im.text_content,
              'captionContent', im.caption_content,
              'contentFingerprint', im.content_fingerprint,
              'editFingerprint', im.edit_fingerprint,
              'editVersion', im.edit_version,
              'payloadJson', im.payload_json,
              'status', im.status,
              'sourcePublishedAt', im.source_published_at AT TIME ZONE 'UTC',
              'sourceEditedAt', im.source_edited_at AT TIME ZONE 'UTC',
              'receivedAt', im.received_at AT TIME ZONE 'UTC',
              'processedAt', im.processed_at AT TIME ZONE 'UTC',
              'contentPurgedAt', im.content_purged_at AT TIME ZONE 'UTC',
              'createdAt', im.created_at AT TIME ZONE 'UTC',
              'updatedAt', im.updated_at AT TIME ZONE 'UTC'
            )
          END AS "incomingMessage",
          CASE
            WHEN t.id IS NULL THEN NULL
            ELSE jsonb_build_object(
              'id', t.id,
              'sourceIncomingMessageId', t.source_incoming_message_id,
              'contentFingerprint', t.content_fingerprint,
              'configFingerprint', t.config_fingerprint,
              'sourceLanguage', t.source_language,
              'targetLanguage', t.target_language,
              'translatedContent', t.translated_content,
              'provider', t.provider,
              'status', t.status,
              'sameLanguageBypass', t.same_language_bypass,
              'errorCode', t.error_code,
              'errorMessage', t.error_message,
              'durationMs', t.duration_ms,
              'createdAt', t.created_at AT TIME ZONE 'UTC',
              'updatedAt', t.updated_at AT TIME ZONE 'UTC'
            )
          END AS translation,
          COALESCE(us.preserve_formatting, true) AS "preserveFormatting",
          u.status AS "userStatus"
        FROM deliveries d
        INNER JOIN users u ON u.id = d.user_id
        LEFT JOIN destinations dest ON dest.id = d.destination_id AND dest.user_id = d.user_id
        LEFT JOIN incoming_messages im ON im.id = d.incoming_message_id AND im.user_id = d.user_id
        LEFT JOIN translations t ON t.id = d.translation_id
        LEFT JOIN user_settings us ON us.user_id = d.user_id
        WHERE d.id = ${deliveryId}
          AND d.user_id = ${userId}
        LIMIT 1
      `;

      const row = rows[0];
      if (!row) {
        return null;
      }

      return {
        delivery: hydrateDeliveryJson(row.delivery),
        destination: row.destination ? hydrateDestinationJson(row.destination) : null,
        incomingMessage: row.incomingMessage
          ? hydrateIncomingMessageJson(row.incomingMessage)
          : null,
        translation: row.translation ? hydrateTranslationJson(row.translation) : null,
        preserveFormatting: row.preserveFormatting,
        userStatus: row.userStatus,
      };
    },

    async claimAndStartExternalSendAttempt(
      input: ClaimAndStartAttemptInput,
    ): Promise<ClaimAndStartAttemptResult | null> {
      const now = input.startedAt ?? new Date();
      const attemptId = `da_${randomUUID().replaceAll('-', '')}`;
      // Single atomic SQL CTE combining claimForDelivery + markExternalSendStarted + recordAttemptStarted.
      const rows = await prisma.$queryRaw<ClaimAndStartAttemptResult[]>`
        WITH claimed AS (
          UPDATE deliveries
          SET status = 'DELIVERING'::"DeliveryStatus",
              attempt_count = attempt_count + 1,
              attempt_token = ${input.attemptToken},
              claimed_at = ${now},
              external_send_started_at = ${now},
              external_send_completed_at = NULL,
              updated_at = ${now}
          WHERE id = ${input.deliveryId}
            AND user_id = ${input.userId}
            AND status IN (
              'PENDING'::"DeliveryStatus",
              'QUEUED'::"DeliveryStatus",
              'RETRYING'::"DeliveryStatus"
            )
          RETURNING id, attempt_count
        ),
        inserted_attempt AS (
          INSERT INTO delivery_attempts (
            id,
            delivery_id,
            user_id,
            destination_id,
            attempt_number,
            job_id,
            attempt_token,
            status,
            started_at,
            created_at
          )
          SELECT
            ${attemptId},
            c.id,
            ${input.userId},
            ${input.destinationId},
            c.attempt_count,
            ${input.jobId ?? null},
            ${input.attemptToken},
            'STARTED'::"DeliveryAttemptStatus",
            ${now},
            ${now}
          FROM claimed c
          RETURNING id, attempt_number
        )
        SELECT
          id AS "attemptId",
          attempt_number AS "attemptNumber"
        FROM inserted_attempt
      `;

      return rows[0] ?? null;
    },

    listHistoryForUser(userId: string, limit = 50): Promise<DeliveryHistoryItem[]> {
      return prisma.delivery.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: limit,
        include: {
          destination: {
            select: {
              id: true,
              telegramChannelId: true,
              title: true,
              targetLanguage: true,
            },
          },
          translation: {
            select: {
              id: true,
              targetLanguage: true,
              provider: true,
              status: true,
            },
          },
        },
      });
    },

    async markQueuedIfPending(deliveryId: string, userId: string): Promise<boolean> {
      const result = await prisma.delivery.updateMany({
        where: {
          id: deliveryId,
          userId,
          status: DeliveryStatus.PENDING,
        },
        data: { status: DeliveryStatus.QUEUED },
      });
      return result.count === 1;
    },

    async markQueuedBatchIfPending(deliveryIds: readonly string[]): Promise<number> {
      if (deliveryIds.length === 0) {
        return 0;
      }
      const result = await prisma.delivery.updateMany({
        where: {
          id: { in: [...deliveryIds] },
          status: DeliveryStatus.PENDING,
        },
        data: { status: DeliveryStatus.QUEUED },
      });
      return result.count;
    },

    async claimForDelivery(
      deliveryId: string,
      userId: string,
      attemptToken = randomUUID(),
    ): Promise<boolean> {
      // Atomic idempotency guard: only transitions eligible rows to DELIVERING.
      const result = await prisma.delivery.updateMany({
        where: {
          id: deliveryId,
          userId,
          status: {
            in: [DeliveryStatus.PENDING, DeliveryStatus.QUEUED, DeliveryStatus.RETRYING],
          },
        },
        data: {
          status: DeliveryStatus.DELIVERING,
          attemptCount: { increment: 1 },
          attemptToken,
          claimedAt: new Date(),
          externalSendStartedAt: null,
          externalSendCompletedAt: null,
        },
      });

      return result.count === 1;
    },

    async markExternalSendStarted(
      deliveryId: string,
      userId: string,
      attemptToken: string,
      startedAt = new Date(),
    ): Promise<boolean> {
      const result = await prisma.delivery.updateMany({
        where: {
          id: deliveryId,
          userId,
          status: DeliveryStatus.DELIVERING,
          attemptToken,
        },
        data: {
          externalSendStartedAt: startedAt,
        },
      });
      return result.count === 1;
    },

    async markExternalSendCompleted(
      deliveryId: string,
      userId: string,
      attemptToken: string,
      completedAt = new Date(),
    ): Promise<boolean> {
      const result = await prisma.delivery.updateMany({
        where: {
          id: deliveryId,
          userId,
          status: DeliveryStatus.DELIVERING,
          attemptToken,
        },
        data: {
          externalSendCompletedAt: completedAt,
        },
      });
      return result.count === 1;
    },

    async markDeliveredForUser(input: MarkDeliveryDeliveredInput): Promise<Delivery> {
      const deliveredAt = input.deliveredAt ?? new Date();
      const messageIdsJson = JSON.stringify(
        input.telegramDestinationMessageIds && input.telegramDestinationMessageIds.length > 0
          ? [...input.telegramDestinationMessageIds]
          : [input.telegramDestinationMessageId],
      );
      const hasDestMediaGroupId = input.destinationMediaGroupId !== undefined;
      const destMediaGroupId = input.destinationMediaGroupId ?? null;
      const hasExemptAtDelivery = input.exemptAtDelivery !== undefined;
      const exemptAtDelivery = input.exemptAtDelivery ?? false;
      const hasQueueWaitMs = input.queueWaitMs !== undefined;
      const queueWaitMs = input.queueWaitMs ?? null;
      const hasTranslationDurationMs = input.translationDurationMs !== undefined;
      const translationDurationMs = input.translationDurationMs ?? null;
      const hasDeliveryDurationMs = input.deliveryDurationMs !== undefined;
      const deliveryDurationMs = input.deliveryDurationMs ?? null;
      const hasTotalLatencyMs = input.totalLatencyMs !== undefined;
      const totalLatencyMs = input.totalLatencyMs ?? null;

      // Single SQL UPDATE ... RETURNING eliminates the trailing findFirst round-trip.
      const rows = await prisma.$queryRaw<Delivery[]>`
        UPDATE deliveries
        SET status = 'DELIVERED'::"DeliveryStatus",
            telegram_destination_message_id = ${input.telegramDestinationMessageId},
            telegram_destination_message_ids = ${messageIdsJson}::jsonb,
            destination_media_group_id = CASE
              WHEN ${hasDestMediaGroupId} THEN ${destMediaGroupId}
              ELSE destination_media_group_id
            END,
            exempt_at_delivery = CASE
              WHEN ${hasExemptAtDelivery} THEN ${exemptAtDelivery}
              ELSE exempt_at_delivery
            END,
            last_error = NULL,
            reconciliation_note = NULL,
            delivered_at = ${deliveredAt},
            external_send_completed_at = ${deliveredAt},
            queue_wait_ms = CASE WHEN ${hasQueueWaitMs} THEN ${queueWaitMs}::int ELSE queue_wait_ms END,
            translation_duration_ms = CASE
              WHEN ${hasTranslationDurationMs} THEN ${translationDurationMs}::int
              ELSE translation_duration_ms
            END,
            delivery_duration_ms = CASE
              WHEN ${hasDeliveryDurationMs} THEN ${deliveryDurationMs}::int
              ELSE delivery_duration_ms
            END,
            total_latency_ms = CASE
              WHEN ${hasTotalLatencyMs} THEN ${totalLatencyMs}::int
              ELSE total_latency_ms
            END,
            updated_at = ${deliveredAt}
        WHERE id = ${input.deliveryId}
          AND user_id = ${input.userId}
        RETURNING
          id,
          user_id AS "userId",
          incoming_message_id AS "incomingMessageId",
          incoming_media_group_id AS "incomingMediaGroupId",
          destination_id AS "destinationId",
          translation_id AS "translationId",
          idempotency_key AS "idempotencyKey",
          telegram_destination_message_id AS "telegramDestinationMessageId",
          telegram_destination_message_ids AS "telegramDestinationMessageIds",
          destination_media_group_id AS "destinationMediaGroupId",
          status,
          attempt_count AS "attemptCount",
          attempt_token AS "attemptToken",
          claimed_at AS "claimedAt",
          external_send_started_at AS "externalSendStartedAt",
          external_send_completed_at AS "externalSendCompletedAt",
          reconciliation_note AS "reconciliationNote",
          last_error AS "lastError",
          exempt_at_delivery AS "exemptAtDelivery",
          queue_wait_ms AS "queueWaitMs",
          translation_duration_ms AS "translationDurationMs",
          delivery_duration_ms AS "deliveryDurationMs",
          total_latency_ms AS "totalLatencyMs",
          created_at AS "createdAt",
          delivered_at AS "deliveredAt",
          updated_at AS "updatedAt"
      `;

      const delivery = rows[0];
      if (!delivery) {
        throw new NotFoundError('Delivery record not found for user', 'DELIVERY_NOT_FOUND');
      }

      if (input.deliveredItems && input.deliveredItems.length > 0) {
        await mapWithConcurrency(input.deliveredItems, 5, (item) =>
          prisma.deliveryMediaItem.updateMany({
            where: {
              deliveryId: input.deliveryId,
              userId: input.userId,
              incomingMessageId: item.incomingMessageId,
            },
            data: {
              destinationTelegramMessageId: item.destinationTelegramMessageId,
              ...(item.destinationMediaGroupId !== undefined
                ? { destinationMediaGroupId: item.destinationMediaGroupId }
                : {}),
            },
          }),
        );
      }

      return delivery;
    },

    async recordPartialAlbumReceiptsForUser(
      input: RecordPartialAlbumReceiptsInput,
    ): Promise<Delivery> {
      const note = input.reason.slice(0, 1_000);
      const primaryId = input.telegramDestinationMessageIds[0] ?? null;

      await prisma.delivery.updateMany({
        where: {
          id: input.deliveryId,
          userId: input.userId,
          status: {
            notIn: [DeliveryStatus.DELIVERED, DeliveryStatus.SKIPPED, DeliveryStatus.CANCELLED],
          },
        },
        data: {
          status: DeliveryStatus.UNCERTAIN,
          ...(primaryId ? { telegramDestinationMessageId: primaryId } : {}),
          telegramDestinationMessageIds: [...input.telegramDestinationMessageIds],
          ...(input.destinationMediaGroupId !== undefined
            ? { destinationMediaGroupId: input.destinationMediaGroupId }
            : {}),
          reconciliationNote: note,
          lastError: note,
        },
      });

      if (input.sentItems.length > 0) {
        await mapWithConcurrency(input.sentItems, 5, (item) =>
          prisma.deliveryMediaItem.updateMany({
            where: {
              deliveryId: input.deliveryId,
              userId: input.userId,
              incomingMessageId: item.incomingMessageId,
            },
            data: {
              destinationTelegramMessageId: item.destinationTelegramMessageId,
              ...(item.destinationMediaGroupId !== undefined
                ? { destinationMediaGroupId: item.destinationMediaGroupId }
                : {}),
            },
          }),
        );
      }

      const delivery = await prisma.delivery.findFirst({
        where: { id: input.deliveryId, userId: input.userId },
      });

      if (!delivery) {
        throw new NotFoundError('Delivery record not found for user', 'DELIVERY_NOT_FOUND');
      }

      return delivery;
    },

    async ensureMediaItems(
      items: readonly CreateDeliveryMediaItemInput[],
      db: DeliveryDbClient = prisma,
    ): Promise<number> {
      if (items.length === 0) {
        return 0;
      }

      const result = await db.deliveryMediaItem.createMany({
        data: items.map((item) => ({
          deliveryId: item.deliveryId,
          userId: item.userId,
          incomingMessageId: item.incomingMessageId,
          itemOrder: item.itemOrder,
          mediaKind: item.mediaKind,
          sourceTelegramMessageId: item.sourceTelegramMessageId,
          translationId: item.translationId ?? null,
        })),
        skipDuplicates: true,
      });

      return result.count;
    },

    listMediaItemsWithDetailsForUser(
      deliveryId: string,
      userId: string,
    ): Promise<DeliveryMediaItemWithDetails[]> {
      return prisma.deliveryMediaItem.findMany({
        where: { deliveryId, userId },
        orderBy: { itemOrder: 'asc' },
        include: {
          incomingMessage: true,
          translation: true,
        },
      });
    },

    async markFailureForUser(input: MarkDeliveryFailureInput): Promise<Delivery> {
      const existing = await prisma.delivery.findFirst({
        where: { id: input.deliveryId, userId: input.userId },
      });

      if (!existing) {
        throw new NotFoundError('Delivery record not found for user', 'DELIVERY_NOT_FOUND');
      }

      // Never overwrite finalized non-failure or uncertain states.
      if (
        existing.status === DeliveryStatus.DELIVERED ||
        existing.status === DeliveryStatus.SKIPPED ||
        existing.status === DeliveryStatus.CANCELLED ||
        existing.status === DeliveryStatus.UNCERTAIN
      ) {
        return existing;
      }

      const targetStatus =
        input.status === 'RETRYING' ? DeliveryStatus.RETRYING : DeliveryStatus.FAILED;

      if (existing.status === DeliveryStatus.FAILED && targetStatus === DeliveryStatus.FAILED) {
        return existing;
      }

      if (existing.status !== targetStatus) {
        assertValidDeliveryTransition(existing.status, targetStatus);
      }

      await prisma.delivery.updateMany({
        where: { id: input.deliveryId, userId: input.userId, status: existing.status },
        data: {
          status: targetStatus,
          lastError: input.lastError.slice(0, 1_000),
        },
      });

      const delivery = await prisma.delivery.findFirst({
        where: { id: input.deliveryId, userId: input.userId },
      });

      if (!delivery) {
        throw new NotFoundError('Delivery record not found for user', 'DELIVERY_NOT_FOUND');
      }

      return delivery;
    },

    async markSkippedForUser(
      deliveryId: string,
      userId: string,
      reason: string,
    ): Promise<Delivery> {
      const updated = await prisma.delivery.updateMany({
        where: {
          id: deliveryId,
          userId,
          status: {
            notIn: [DeliveryStatus.DELIVERED, DeliveryStatus.FAILED, DeliveryStatus.CANCELLED],
          },
        },
        data: {
          status: DeliveryStatus.SKIPPED,
          reconciliationNote: reason.slice(0, 1_000),
          attemptToken: null,
        },
      });

      const delivery = await prisma.delivery.findFirst({
        where: { id: deliveryId, userId },
      });

      if (!delivery || (updated.count === 0 && delivery.status !== DeliveryStatus.SKIPPED)) {
        throw new NotFoundError('Delivery record not found for user', 'DELIVERY_NOT_FOUND');
      }

      return delivery;
    },

    async markCancelledForUser(
      deliveryId: string,
      userId: string,
      reason: string,
    ): Promise<Delivery> {
      const existing = await prisma.delivery.findFirst({
        where: { id: deliveryId, userId },
      });

      if (!existing) {
        throw new NotFoundError('Delivery record not found for user', 'DELIVERY_NOT_FOUND');
      }

      if (existing.status === DeliveryStatus.CANCELLED) {
        return existing;
      }

      assertValidDeliveryTransition(existing.status, DeliveryStatus.CANCELLED);

      await prisma.delivery.updateMany({
        where: { id: deliveryId, userId, status: existing.status },
        data: {
          status: DeliveryStatus.CANCELLED,
          reconciliationNote: reason.slice(0, 1_000),
          attemptToken: null,
        },
      });

      const delivery = await prisma.delivery.findFirst({
        where: { id: deliveryId, userId },
      });

      if (!delivery) {
        throw new NotFoundError('Delivery record not found for user', 'DELIVERY_NOT_FOUND');
      }

      return delivery;
    },

    async markUncertainForUser(
      deliveryId: string,
      userId: string,
      reason: string,
    ): Promise<Delivery> {
      const note = reason.slice(0, 1_000);
      const updated = await prisma.delivery.updateMany({
        where: {
          id: deliveryId,
          userId,
          status: {
            notIn: [
              DeliveryStatus.DELIVERED,
              DeliveryStatus.FAILED,
              DeliveryStatus.SKIPPED,
              DeliveryStatus.CANCELLED,
            ],
          },
        },
        data: {
          status: DeliveryStatus.UNCERTAIN,
          reconciliationNote: note,
          lastError: note,
        },
      });

      const delivery = await prisma.delivery.findFirst({
        where: { id: deliveryId, userId },
      });

      if (!delivery || (updated.count === 0 && delivery.status !== DeliveryStatus.UNCERTAIN)) {
        throw new NotFoundError('Delivery record not found for user', 'DELIVERY_NOT_FOUND');
      }

      return delivery;
    },

    async cancelPendingForDestinationReturningIds(
      destinationId: string,
      userId: string,
      reason: string,
    ): Promise<string[]> {
      const now = new Date();
      const note = reason.slice(0, 1_000);
      const rows = await prisma.$queryRaw<Array<{ readonly id: string }>>`
        UPDATE deliveries
        SET status = 'CANCELLED'::"DeliveryStatus",
            reconciliation_note = ${note},
            attempt_token = NULL,
            updated_at = ${now}
        WHERE destination_id = ${destinationId}
          AND user_id = ${userId}
          AND status IN (
            'PENDING'::"DeliveryStatus",
            'QUEUED'::"DeliveryStatus",
            'RETRYING'::"DeliveryStatus"
          )
        RETURNING id
      `;
      return rows.map((r) => r.id);
    },

    async cancelPendingForDestination(
      destinationId: string,
      userId: string,
      reason: string,
    ): Promise<number> {
      const result = await prisma.delivery.updateMany({
        where: {
          destinationId,
          userId,
          status: {
            in: [DeliveryStatus.PENDING, DeliveryStatus.QUEUED, DeliveryStatus.RETRYING],
          },
        },
        data: {
          status: DeliveryStatus.CANCELLED,
          reconciliationNote: reason.slice(0, 1_000),
          attemptToken: null,
        },
      });
      return result.count;
    },

    async releaseClaimForRateLimit(
      deliveryId: string,
      userId: string,
      attemptToken: string,
      reason: string,
    ): Promise<boolean> {
      const result = await prisma.delivery.updateMany({
        where: {
          id: deliveryId,
          userId,
          status: DeliveryStatus.DELIVERING,
          attemptToken,
          externalSendStartedAt: null,
        },
        data: {
          status: DeliveryStatus.RETRYING,
          attemptCount: { decrement: 1 },
          attemptToken: null,
          claimedAt: null,
          lastError: reason.slice(0, 1_000),
        },
      });
      return result.count === 1;
    },

    async reclaimSingleBeforeExternalSend(deliveryId: string, userId: string): Promise<boolean> {
      const result = await prisma.delivery.updateMany({
        where: {
          id: deliveryId,
          userId,
          status: DeliveryStatus.DELIVERING,
          externalSendStartedAt: null,
        },
        data: {
          status: DeliveryStatus.RETRYING,
          attemptToken: null,
          claimedAt: null,
        },
      });
      return result.count === 1;
    },

    async reclaimStaleBeforeExternalSend(
      staleBefore: Date,
      limit = 100,
    ): Promise<PendingDeliveryWithDestination[]> {
      const retentionCutoff = computeRetentionCutoffUtc();
      const stale = await prisma.delivery.findMany({
        where: {
          status: DeliveryStatus.DELIVERING,
          externalSendStartedAt: null,
          claimedAt: { lte: staleBefore },
          createdAt: { gt: retentionCutoff },
          incomingMessage: {
            contentPurgedAt: null,
            createdAt: { gt: retentionCutoff },
            receivedAt: { gt: retentionCutoff },
          },
        },
        orderBy: { claimedAt: 'asc' },
        take: limit,
      });

      if (stale.length === 0) {
        return [];
      }

      const ids = stale.map((row) => row.id);
      await prisma.delivery.updateMany({
        where: {
          id: { in: ids },
          status: DeliveryStatus.DELIVERING,
          externalSendStartedAt: null,
        },
        data: {
          status: DeliveryStatus.RETRYING,
          attemptToken: null,
          claimedAt: null,
          lastError: 'Reclaimed after worker stalled prior to external send',
        },
      });

      return prisma.delivery.findMany({
        where: { id: { in: ids }, status: DeliveryStatus.RETRYING },
        include: {
          destination: {
            select: {
              id: true,
              telegramChannelId: true,
              targetLanguage: true,
            },
          },
        },
      });
    },

    findStaleAfterExternalSend(staleBefore: Date, limit = 100): Promise<Delivery[]> {
      return prisma.delivery.findMany({
        where: {
          status: DeliveryStatus.DELIVERING,
          externalSendStartedAt: { not: null },
          claimedAt: { lte: staleBefore },
        },
        orderBy: { claimedAt: 'asc' },
        take: limit,
      });
    },

    findPendingWithCompletedTranslation(
      staleBefore: Date,
      limit = 100,
    ): Promise<PendingDeliveryWithDestination[]> {
      const retentionCutoff = computeRetentionCutoffUtc();
      return prisma.delivery.findMany({
        where: {
          status: DeliveryStatus.PENDING,
          createdAt: { lte: staleBefore, gt: retentionCutoff },
          incomingMessage: {
            contentPurgedAt: null,
            createdAt: { gt: retentionCutoff },
            receivedAt: { gt: retentionCutoff },
          },
          translation: {
            status: TranslationStatus.COMPLETED,
          },
        },
        include: {
          destination: {
            select: {
              id: true,
              telegramChannelId: true,
              targetLanguage: true,
            },
          },
        },
        orderBy: { createdAt: 'asc' },
        take: limit,
      });
    },

    findRecoverable(staleBefore: Date, limit = 100): Promise<Delivery[]> {
      const retentionCutoff = computeRetentionCutoffUtc();
      return prisma.delivery.findMany({
        where: {
          status: { in: [DeliveryStatus.PENDING, DeliveryStatus.RETRYING] },
          createdAt: { lte: staleBefore, gt: retentionCutoff },
          incomingMessage: {
            contentPurgedAt: null,
            createdAt: { gt: retentionCutoff },
            receivedAt: { gt: retentionCutoff },
          },
        },
        orderBy: { createdAt: 'asc' },
        take: limit,
      });
    },

    recordAttemptStarted(input: RecordDeliveryAttemptStartInput): Promise<DeliveryAttempt> {
      return prisma.deliveryAttempt.create({
        data: {
          deliveryId: input.deliveryId,
          userId: input.userId,
          destinationId: input.destinationId,
          attemptNumber: Math.max(1, input.attemptNumber),
          jobId: input.jobId ?? null,
          attemptToken: input.attemptToken ?? null,
          status: DeliveryAttemptStatus.STARTED,
          startedAt: input.startedAt ?? new Date(),
        },
      });
    },

    async completeAttempt(input: CompleteDeliveryAttemptInput): Promise<void> {
      await prisma.deliveryAttempt.updateMany({
        where: {
          id: input.attemptId,
          userId: input.userId,
        },
        data: {
          status: input.status,
          ...(input.errorCategory !== undefined ? { errorCategory: input.errorCategory } : {}),
          ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
          ...(input.errorMessage !== undefined
            ? { errorMessage: input.errorMessage ? input.errorMessage.slice(0, 1_000) : null }
            : {}),
          ...(input.retryAfterMs !== undefined ? { retryAfterMs: input.retryAfterMs } : {}),
          ...(input.nextRetryAt !== undefined ? { nextRetryAt: input.nextRetryAt } : {}),
          ...(input.telegramMessageId !== undefined
            ? { telegramMessageId: input.telegramMessageId }
            : {}),
          ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
          completedAt: input.completedAt ?? new Date(),
        },
      });
    },

    listAttemptsForDeliveryForUser(deliveryId: string, userId: string): Promise<DeliveryAttempt[]> {
      return prisma.deliveryAttempt.findMany({
        where: { deliveryId, userId },
        orderBy: [{ attemptNumber: 'asc' }, { startedAt: 'asc' }],
      });
    },

    async countRecentOutcomes(since: Date): Promise<RecentDeliveryOutcomeCounts> {
      const grouped = await prisma.delivery.groupBy({
        by: ['status'],
        where: {
          updatedAt: { gte: since },
          status: { in: [DeliveryStatus.DELIVERED, DeliveryStatus.FAILED] },
        },
        _count: { _all: true },
      });

      let delivered = 0;
      let failed = 0;
      for (const row of grouped) {
        if (row.status === DeliveryStatus.DELIVERED) {
          delivered = row._count._all;
        } else if (row.status === DeliveryStatus.FAILED) {
          failed = row._count._all;
        }
      }

      return { delivered, failed };
    },

    async reconcileUncertainToPendingForUser(
      deliveryId: string,
      userId: string,
      note: string,
    ): Promise<Delivery> {
      const updated = await prisma.delivery.updateMany({
        where: {
          id: deliveryId,
          userId,
          status: DeliveryStatus.UNCERTAIN,
        },
        data: {
          status: DeliveryStatus.PENDING,
          attemptToken: null,
          claimedAt: null,
          externalSendStartedAt: null,
          externalSendCompletedAt: null,
          reconciliationNote: note.slice(0, 1_000),
        },
      });

      if (updated.count === 0) {
        throw new NotFoundError(
          'Delivery is not in UNCERTAIN state for this user',
          'DELIVERY_NOT_UNCERTAIN',
        );
      }

      const row = await prisma.delivery.findFirst({
        where: { id: deliveryId, userId },
      });
      if (!row) {
        throw new NotFoundError('Delivery record not found for user', 'DELIVERY_NOT_FOUND');
      }
      return row;
    },

    async listPaginatedHistoryForUser(
      input: PaginatedDeliveryHistoryQuery,
    ): Promise<PaginatedDeliveryHistoryResult> {
      const filter: DeliveryHistoryFilter = input.filter ?? 'all';
      const pageSize = Math.min(10, Math.max(1, Math.floor(input.pageSize ?? 5)));
      const requestedPage = Math.max(1, Math.floor(input.page));

      // Indexed count queries scoped strictly to userId — never scans or loads unlimited history.
      const [allCount, failedCount] = await Promise.all([
        prisma.delivery.count({ where: { userId: input.userId } }),
        prisma.delivery.count({
          where: { userId: input.userId, status: DeliveryStatus.FAILED },
        }),
      ]);

      const totalCount = filter === 'failed' ? failedCount : allCount;
      const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
      const page = Math.min(requestedPage, totalPages);

      if (totalCount === 0) {
        return {
          items: [],
          page: 1,
          pageSize,
          totalCount: 0,
          totalPages: 1,
          hasPreviousPage: false,
          hasNextPage: false,
          filter,
          failedCount,
          allCount,
        };
      }

      const rows = await prisma.delivery.findMany({
        where: {
          userId: input.userId,
          ...(filter === 'failed' ? { status: DeliveryStatus.FAILED } : {}),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          id: true,
          userId: true,
          status: true,
          attemptCount: true,
          lastError: true,
          reconciliationNote: true,
          telegramDestinationMessageId: true,
          incomingMediaGroupId: true,
          createdAt: true,
          deliveredAt: true,
          updatedAt: true,
          destination: {
            select: {
              id: true,
              title: true,
              username: true,
              telegramChannelId: true,
              targetLanguage: true,
              status: true,
              botCanPost: true,
            },
          },
          incomingMessage: {
            select: {
              id: true,
              telegramChannelId: true,
              telegramMessageId: true,
              messageType: true,
              mediaGroupId: true,
              receivedAt: true,
              processedAt: true,
              contentPurgedAt: true,
              source: {
                select: {
                  id: true,
                  title: true,
                  username: true,
                  telegramChannelId: true,
                },
              },
            },
          },
          translation: {
            select: {
              id: true,
              targetLanguage: true,
              provider: true,
              status: true,
              sameLanguageBypass: true,
              durationMs: true,
            },
          },
        },
      });

      return {
        items: rows,
        page,
        pageSize,
        totalCount,
        totalPages,
        hasPreviousPage: page > 1,
        hasNextPage: page < totalPages,
        filter,
        failedCount,
        allCount,
      };
    },

    findDetailedDeliveryForUser(
      deliveryId: string,
      userId: string,
    ): Promise<DeliveryDetailRecord | null> {
      // Strictly enforce userId ownership at the query level; never reveal another user's record.
      return prisma.delivery.findFirst({
        where: { id: deliveryId, userId },
        select: {
          id: true,
          userId: true,
          status: true,
          attemptCount: true,
          lastError: true,
          reconciliationNote: true,
          telegramDestinationMessageId: true,
          telegramDestinationMessageIds: true,
          incomingMediaGroupId: true,
          queueWaitMs: true,
          translationDurationMs: true,
          deliveryDurationMs: true,
          totalLatencyMs: true,
          createdAt: true,
          deliveredAt: true,
          updatedAt: true,
          destination: {
            select: {
              id: true,
              title: true,
              username: true,
              telegramChannelId: true,
              targetLanguage: true,
              status: true,
              botCanPost: true,
            },
          },
          incomingMessage: {
            select: {
              id: true,
              telegramChannelId: true,
              telegramMessageId: true,
              messageType: true,
              mediaGroupId: true,
              receivedAt: true,
              processedAt: true,
              contentPurgedAt: true,
              source: {
                select: {
                  id: true,
                  title: true,
                  username: true,
                  telegramChannelId: true,
                },
              },
            },
          },
          translation: {
            select: {
              id: true,
              targetLanguage: true,
              provider: true,
              status: true,
              sameLanguageBypass: true,
              durationMs: true,
              errorCode: true,
              errorMessage: true,
            },
          },
          attempts: {
            orderBy: [{ attemptNumber: 'desc' }, { startedAt: 'desc' }],
            take: 5,
            select: {
              id: true,
              attemptNumber: true,
              status: true,
              errorCategory: true,
              errorCode: true,
              errorMessage: true,
              durationMs: true,
              startedAt: true,
              completedAt: true,
            },
          },
        },
      });
    },

    async getUserStatistics(userId: string): Promise<UserDeliveryStatisticsRaw> {
      // Execute 3 indexed, user-scoped aggregate queries in parallel — avoids full-table scans.
      const [postAggRows, deliveryAggRows, latestDelivered] = await Promise.all([
        prisma.$queryRaw<
          Array<{
            readonly totalPostsReceived: number;
            readonly totalPostsProcessed: number;
          }>
        >`
          SELECT
            COUNT(*)::int AS "totalPostsReceived",
            COUNT(*) FILTER (WHERE status = 'PROCESSED'::"IncomingMessageStatus")::int AS "totalPostsProcessed"
          FROM incoming_messages
          WHERE user_id = ${userId}
        `,
        prisma.$queryRaw<
          Array<{
            readonly totalDeliveries: number;
            readonly successfulDeliveries: number;
            readonly failedDeliveries: number;
            readonly inProgressDeliveries: number;
            readonly uncertainDeliveries: number;
            readonly skippedOrCancelledDeliveries: number;
            readonly translationsPerformed: number;
          }>
        >`
          SELECT
            COUNT(*)::int AS "totalDeliveries",
            COUNT(*) FILTER (WHERE d.status = 'DELIVERED'::"DeliveryStatus")::int AS "successfulDeliveries",
            COUNT(*) FILTER (WHERE d.status = 'FAILED'::"DeliveryStatus")::int AS "failedDeliveries",
            COUNT(*) FILTER (
              WHERE d.status IN (
                'PENDING'::"DeliveryStatus",
                'QUEUED'::"DeliveryStatus",
                'DELIVERING'::"DeliveryStatus",
                'RETRYING'::"DeliveryStatus"
              )
            )::int AS "inProgressDeliveries",
            COUNT(*) FILTER (WHERE d.status = 'UNCERTAIN'::"DeliveryStatus")::int AS "uncertainDeliveries",
            COUNT(*) FILTER (
              WHERE d.status IN ('SKIPPED'::"DeliveryStatus", 'CANCELLED'::"DeliveryStatus")
            )::int AS "skippedOrCancelledDeliveries",
            (
              COUNT(DISTINCT d.translation_id) FILTER (
                WHERE d.translation_id IS NOT NULL
                  AND t.status = 'COMPLETED'::"TranslationStatus"
              ) +
              COUNT(*) FILTER (
                WHERE d.translation_id IS NULL
                  AND d.translation_duration_ms IS NOT NULL
              )
            )::int AS "translationsPerformed"
          FROM deliveries d
          LEFT JOIN translations t ON t.id = d.translation_id
          WHERE d.user_id = ${userId}
        `,
        prisma.delivery.findFirst({
          where: {
            userId,
            status: DeliveryStatus.DELIVERED,
          },
          orderBy: [{ deliveredAt: 'desc' }, { createdAt: 'desc' }],
          select: {
            id: true,
            deliveredAt: true,
            createdAt: true,
            destination: {
              select: {
                title: true,
                targetLanguage: true,
              },
            },
            incomingMessage: {
              select: {
                telegramMessageId: true,
                source: {
                  select: {
                    title: true,
                  },
                },
              },
            },
          },
        }),
      ]);

      const postAgg = postAggRows[0];
      const deliveryAgg = deliveryAggRows[0];

      return {
        totalPostsReceived: postAgg?.totalPostsReceived ?? 0,
        totalPostsProcessed: postAgg?.totalPostsProcessed ?? 0,
        totalDeliveries: deliveryAgg?.totalDeliveries ?? 0,
        successfulDeliveries: deliveryAgg?.successfulDeliveries ?? 0,
        failedDeliveries: deliveryAgg?.failedDeliveries ?? 0,
        inProgressDeliveries: deliveryAgg?.inProgressDeliveries ?? 0,
        uncertainDeliveries: deliveryAgg?.uncertainDeliveries ?? 0,
        skippedOrCancelledDeliveries: deliveryAgg?.skippedOrCancelledDeliveries ?? 0,
        translationsPerformed: deliveryAgg?.translationsPerformed ?? 0,
        mostRecentSuccessfulDelivery: latestDelivered
          ? {
              deliveryId: latestDelivered.id,
              deliveredAt: latestDelivered.deliveredAt ?? latestDelivered.createdAt,
              destinationTitle: latestDelivered.destination.title,
              targetLanguage: latestDelivered.destination.targetLanguage,
              sourceTitle: latestDelivered.incomingMessage.source.title,
              sourceMessageId: latestDelivered.incomingMessage.telegramMessageId,
            }
          : null,
      };
    },

    async prepareManualRetryForUser(
      input: PrepareManualRetryInput,
    ): Promise<PrepareManualRetryDbResult> {
      return prisma.$transaction(async (tx) => {
        // Row-lock the delivery record FOR UPDATE to prevent double-click manual retry races.
        const locked = await tx.$queryRaw<Array<{ readonly id: string }>>`
          SELECT id
          FROM deliveries
          WHERE id = ${input.deliveryId}
            AND user_id = ${input.userId}
          FOR UPDATE
        `;
        if (locked.length === 0) {
          return { ok: false, reason: 'NOT_FOUND' };
        }

        const delivery = await tx.delivery.findFirst({
          where: { id: input.deliveryId, userId: input.userId },
          include: {
            user: { select: { status: true } },
            incomingMessage: {
              select: { createdAt: true, receivedAt: true, contentPurgedAt: true },
            },
            destination: true,
            translation: true,
            mediaItems: {
              include: {
                translation: true,
              },
            },
          },
        });

        if (!delivery) {
          return { ok: false, reason: 'NOT_FOUND' };
        }

        if (delivery.user.status !== UserStatus.ACTIVE) {
          return { ok: false, reason: 'USER_INACTIVE' };
        }

        // Strict anti-duplication guards: ONLY FAILED records with zero delivered Telegram message IDs may retry.
        if (
          delivery.status === DeliveryStatus.DELIVERED ||
          delivery.telegramDestinationMessageId !== null
        ) {
          return { ok: false, reason: 'ALREADY_DELIVERED' };
        }

        if (delivery.status === DeliveryStatus.UNCERTAIN) {
          return { ok: false, reason: 'DELIVERY_UNCERTAIN' };
        }

        if (
          delivery.status === DeliveryStatus.PENDING ||
          delivery.status === DeliveryStatus.QUEUED ||
          delivery.status === DeliveryStatus.DELIVERING ||
          delivery.status === DeliveryStatus.RETRYING
        ) {
          return { ok: false, reason: 'ALREADY_IN_PROGRESS' };
        }

        if (delivery.status !== DeliveryStatus.FAILED) {
          return { ok: false, reason: 'NOT_RETRYABLE_STATUS' };
        }

        // Strict 24-hour retention guard: never allow retries to bypass content expiry.
        if (
          delivery.incomingMessage.contentPurgedAt !== null ||
          isMessageContentExpired(delivery.createdAt) ||
          isMessageContentExpired(delivery.incomingMessage.createdAt) ||
          isMessageContentExpired(delivery.incomingMessage.receivedAt)
        ) {
          return { ok: false, reason: 'CONTENT_EXPIRED' };
        }

        const existingMapping = await tx.messageSyncMapping.findFirst({
          where: {
            userId: input.userId,
            incomingMessageId: delivery.incomingMessageId,
            destinationId: delivery.destinationId,
          },
          select: { id: true },
        });
        if (existingMapping) {
          return { ok: false, reason: 'DUPLICATE_MAPPING_EXISTS' };
        }

        // Verify destination ownership, active status, and posting permission.
        if (delivery.destination.userId !== input.userId) {
          return { ok: false, reason: 'NOT_FOUND' };
        }
        if (delivery.destination.status === DestinationStatus.PAUSED) {
          return { ok: false, reason: 'DESTINATION_PAUSED' };
        }
        if (delivery.destination.status === DestinationStatus.REMOVED) {
          return { ok: false, reason: 'DESTINATION_INACTIVE' };
        }
        if (
          delivery.destination.status !== DestinationStatus.ACTIVE ||
          !delivery.destination.botCanPost
        ) {
          return { ok: false, reason: 'PERMISSION_MISSING' };
        }

        const now = new Date();
        const retryToken = randomUUID().replaceAll('-', '').slice(0, 10);

        // Transition FAILED -> PENDING and clear stale execution markers cleanly.
        await tx.delivery.update({
          where: { id: delivery.id },
          data: {
            status: DeliveryStatus.PENDING,
            attemptToken: null,
            claimedAt: null,
            externalSendStartedAt: null,
            externalSendCompletedAt: null,
            lastError: null,
            reconciliationNote: `Manual retry requested by user at ${now.toISOString()}`,
          },
        });

        // Collect any FAILED or non-COMPLETED translations needed before delivery can execute.
        const translationsNeedingRetry = new Map<
          string,
          {
            readonly id: string;
            readonly incomingMessageId: string;
            readonly contentFingerprint: string;
            readonly targetLanguage: string;
            readonly configFingerprint: string;
            readonly provider: string;
            readonly status: TranslationStatus;
          }
        >();

        if (delivery.translation && delivery.translation.status !== TranslationStatus.COMPLETED) {
          translationsNeedingRetry.set(delivery.translation.id, {
            id: delivery.translation.id,
            incomingMessageId:
              delivery.translation.sourceIncomingMessageId ?? delivery.incomingMessageId,
            contentFingerprint: delivery.translation.contentFingerprint,
            targetLanguage: delivery.translation.targetLanguage,
            configFingerprint: delivery.translation.configFingerprint,
            provider: delivery.translation.provider,
            status: delivery.translation.status,
          });
        }

        for (const item of delivery.mediaItems) {
          if (item.translation && item.translation.status !== TranslationStatus.COMPLETED) {
            translationsNeedingRetry.set(item.translation.id, {
              id: item.translation.id,
              incomingMessageId: item.translation.sourceIncomingMessageId ?? item.incomingMessageId,
              contentFingerprint: item.translation.contentFingerprint,
              targetLanguage: item.translation.targetLanguage,
              configFingerprint: item.translation.configFingerprint,
              provider: item.translation.provider,
              status: item.translation.status,
            });
          }
        }

        if (translationsNeedingRetry.size > 0) {
          const failedTranslationIds = [...translationsNeedingRetry.values()]
            .filter((t) => t.status === TranslationStatus.FAILED)
            .map((t) => t.id);

          if (failedTranslationIds.length > 0) {
            await tx.translation.updateMany({
              where: { id: { in: failedTranslationIds } },
              data: {
                status: TranslationStatus.PENDING,
                errorCode: null,
                errorMessage: null,
              },
            });
          }

          await tx.outboxEvent.createMany({
            data: [...translationsNeedingRetry.values()].map((tr) => ({
              queue: OutboxQueue.TRANSLATIONS,
              jobName: JOB_NAMES.TRANSLATE_POST,
              jobId: `${buildTranslationJobId(tr.id, tr.targetLanguage, tr.configFingerprint)}__mr${retryToken}`,
              dedupeKey: `translation-manual-retry:${tr.id}:${retryToken}`,
              aggregateType: 'Translation',
              aggregateId: tr.id,
              userId: null,
              payloadJson: {
                translationId: tr.id,
                incomingPostId: tr.incomingMessageId,
                contentFingerprint: tr.contentFingerprint,
                targetLanguage: tr.targetLanguage,
                profileHash: tr.configFingerprint,
                provider: tr.provider,
                enqueuedAt: now.getTime(),
              },
              status: OutboxStatus.PENDING,
              nextAttemptAt: now,
            })),
            skipDuplicates: true,
          });

          return {
            ok: true,
            deliveryId: delivery.id,
            queuedStage: 'translation',
            destinationTitle: delivery.destination.title,
            targetLanguage: delivery.destination.targetLanguage,
          };
        }

        await tx.outboxEvent.create({
          data: {
            queue: OutboxQueue.DELIVERIES,
            jobName: JOB_NAMES.DELIVER_POST,
            jobId: `${buildDeliveryJobId(delivery.id)}__mr${retryToken}`,
            dedupeKey: `delivery-manual-retry:${delivery.id}:${retryToken}`,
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
              translationId: delivery.translationId,
              targetLanguage: delivery.destination.targetLanguage,
              enqueuedAt: now.getTime(),
            },
            status: OutboxStatus.PENDING,
            nextAttemptAt: now,
          },
        });

        return {
          ok: true,
          deliveryId: delivery.id,
          queuedStage: 'delivery',
          destinationTitle: delivery.destination.title,
          targetLanguage: delivery.destination.targetLanguage,
        };
      });
    },
  };
}
