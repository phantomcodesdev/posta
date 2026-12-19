import {
  EditSyncStatus,
  TranslationStatus,
  type DeliveryEditSync,
  type Destination,
  type IncomingMessage,
  type IncomingMessageType,
  type MessageSyncMapping,
  type Prisma,
  type PrismaClient,
  type Translation,
} from '../generated/prisma/client.js';
import { computeRetentionCutoffUtc } from '../reliability/message-retention.service.js';
import type { TelegramId } from '../types/index.js';
import { NotFoundError } from '../utils/errors.js';

export type MessageSyncDbClient = PrismaClient | Prisma.TransactionClient;

export interface UpsertMessageSyncMappingInput {
  readonly userId: string;
  readonly sourceId: string;
  readonly incomingMessageId: string;
  readonly deliveryId: string;
  readonly destinationId: string;
  readonly sourceTelegramChannelId: TelegramId;
  readonly sourceTelegramMessageId: TelegramId;
  readonly sourceMediaGroupId?: string | null;
  readonly destinationTelegramChannelId: TelegramId;
  readonly destinationTelegramMessageId: TelegramId;
  readonly destinationOverflowMessageIds?: readonly TelegramId[];
  readonly destinationMediaGroupId?: string | null;
  readonly originalMessageType: IncomingMessageType;
  readonly lastSyncedMediaFileUniqueId?: string | null;
  readonly lastSyncedEditFingerprint?: string | null;
  readonly lastSyncedEditVersion?: number;
  readonly deliveredAt?: Date;
}

export interface MarkMappingSyncedInput {
  readonly mappingId: string;
  readonly userId: string;
  readonly editFingerprint: string;
  readonly editVersion: number;
  readonly editedAt?: Date;
  readonly destinationTelegramMessageId?: TelegramId;
  readonly destinationOverflowMessageIds?: readonly TelegramId[];
  readonly originalMessageType?: IncomingMessageType;
  readonly lastSyncedMediaFileUniqueId?: string | null;
}

export interface CreateDeliveryEditSyncInput {
  readonly userId: string;
  readonly incomingMessageId: string;
  readonly deliveryId?: string | null;
  readonly mappingId?: string | null;
  readonly destinationId: string;
  readonly translationId?: string | null;
  readonly editFingerprint: string;
  readonly editVersion: number;
  readonly sourceEditedAt?: Date | null;
  readonly fallbackPolicy: string;
  readonly status?: EditSyncStatus;
}

export interface MarkEditSyncResultInput {
  readonly editSyncId: string;
  readonly userId: string;
  readonly status: EditSyncStatus;
  readonly editOperation?: string | null;
  readonly resultingDestinationMessageId?: TelegramId | null;
  readonly errorCode?: string | null;
  readonly lastError?: string | null;
  readonly syncedAt?: Date | null;
}

export interface MessageSyncMappingWithDestination extends MessageSyncMapping {
  readonly destination: Destination;
}

export interface DeliveryEditSyncWithDetails extends DeliveryEditSync {
  readonly incomingMessage: IncomingMessage;
  readonly destination: Destination;
  readonly mapping: MessageSyncMapping | null;
  readonly translation: Translation | null;
}

export interface PendingEditSyncWithDestination extends DeliveryEditSync {
  readonly destination: Pick<Destination, 'id' | 'telegramChannelId' | 'targetLanguage'>;
}

export interface MessageSyncRepository {
  upsertMapping(
    input: UpsertMessageSyncMappingInput,
    db?: MessageSyncDbClient,
  ): Promise<MessageSyncMapping>;
  upsertManyMappings(
    inputs: readonly UpsertMessageSyncMappingInput[],
    db?: MessageSyncDbClient,
  ): Promise<number>;
  findMappingByIdForUser(mappingId: string, userId: string): Promise<MessageSyncMapping | null>;
  listMappingsForIncomingMessage(
    incomingMessageId: string,
    userId: string,
  ): Promise<MessageSyncMappingWithDestination[]>;
  markMappingSyncedForUser(input: MarkMappingSyncedInput): Promise<MessageSyncMapping>;
  ensureEditSyncsForUser(
    inputs: readonly CreateDeliveryEditSyncInput[],
    db?: MessageSyncDbClient,
  ): Promise<DeliveryEditSync[]>;
  findEditSyncByIdForUser(editSyncId: string, userId: string): Promise<DeliveryEditSync | null>;
  findEditSyncWithDetailsForUser(
    editSyncId: string,
    userId: string,
  ): Promise<DeliveryEditSyncWithDetails | null>;
  listEditSyncsForIncomingMessage(
    incomingMessageId: string,
    userId: string,
  ): Promise<DeliveryEditSync[]>;
  markEditSyncQueuedBatch(editSyncIds: readonly string[]): Promise<number>;
  claimEditSync(editSyncId: string, userId: string): Promise<boolean>;
  releaseEditSyncClaimForRateLimit(
    editSyncId: string,
    userId: string,
    reason: string,
  ): Promise<boolean>;
  markEditSyncResultForUser(input: MarkEditSyncResultInput): Promise<DeliveryEditSync>;
  findPendingEditSyncsWithCompletedTranslation(
    staleBefore: Date,
    limit?: number,
  ): Promise<PendingEditSyncWithDestination[]>;
  reclaimStaleSyncingEdits(
    staleBefore: Date,
    limit?: number,
  ): Promise<PendingEditSyncWithDestination[]>;
}

export function createMessageSyncRepository(prisma: PrismaClient): MessageSyncRepository {
  return {
    async upsertMapping(
      input: UpsertMessageSyncMappingInput,
      db: MessageSyncDbClient = prisma,
    ): Promise<MessageSyncMapping> {
      const overflowJson: Prisma.InputJsonValue = input.destinationOverflowMessageIds
        ? [...input.destinationOverflowMessageIds]
        : [];

      return db.messageSyncMapping.upsert({
        where: {
          userId_incomingMessageId_destinationId: {
            userId: input.userId,
            incomingMessageId: input.incomingMessageId,
            destinationId: input.destinationId,
          },
        },
        create: {
          userId: input.userId,
          sourceId: input.sourceId,
          incomingMessageId: input.incomingMessageId,
          deliveryId: input.deliveryId,
          destinationId: input.destinationId,
          sourceTelegramChannelId: input.sourceTelegramChannelId,
          sourceTelegramMessageId: input.sourceTelegramMessageId,
          sourceMediaGroupId: input.sourceMediaGroupId ?? null,
          destinationTelegramChannelId: input.destinationTelegramChannelId,
          destinationTelegramMessageId: input.destinationTelegramMessageId,
          destinationOverflowMessageIds: overflowJson,
          destinationMediaGroupId: input.destinationMediaGroupId ?? null,
          originalMessageType: input.originalMessageType,
          lastSyncedMediaFileUniqueId: input.lastSyncedMediaFileUniqueId ?? null,
          lastSyncedEditFingerprint: input.lastSyncedEditFingerprint ?? null,
          lastSyncedEditVersion: input.lastSyncedEditVersion ?? 0,
          deliveredAt: input.deliveredAt ?? new Date(),
        },
        update: {
          deliveryId: input.deliveryId,
          destinationTelegramMessageId: input.destinationTelegramMessageId,
          destinationOverflowMessageIds: overflowJson,
          ...(input.destinationMediaGroupId !== undefined
            ? { destinationMediaGroupId: input.destinationMediaGroupId }
            : {}),
          originalMessageType: input.originalMessageType,
          ...(input.lastSyncedMediaFileUniqueId !== undefined
            ? { lastSyncedMediaFileUniqueId: input.lastSyncedMediaFileUniqueId }
            : {}),
          ...(input.lastSyncedEditFingerprint !== undefined
            ? { lastSyncedEditFingerprint: input.lastSyncedEditFingerprint }
            : {}),
          ...(input.lastSyncedEditVersion !== undefined
            ? { lastSyncedEditVersion: input.lastSyncedEditVersion }
            : {}),
          ...(input.deliveredAt !== undefined ? { deliveredAt: input.deliveredAt } : {}),
        },
      });
    },

    async upsertManyMappings(
      inputs: readonly UpsertMessageSyncMappingInput[],
      db: MessageSyncDbClient = prisma,
    ): Promise<number> {
      if (inputs.length === 0) {
        return 0;
      }

      const result = await db.messageSyncMapping.createMany({
        data: inputs.map((input) => ({
          userId: input.userId,
          sourceId: input.sourceId,
          incomingMessageId: input.incomingMessageId,
          deliveryId: input.deliveryId,
          destinationId: input.destinationId,
          sourceTelegramChannelId: input.sourceTelegramChannelId,
          sourceTelegramMessageId: input.sourceTelegramMessageId,
          sourceMediaGroupId: input.sourceMediaGroupId ?? null,
          destinationTelegramChannelId: input.destinationTelegramChannelId,
          destinationTelegramMessageId: input.destinationTelegramMessageId,
          destinationOverflowMessageIds: input.destinationOverflowMessageIds
            ? [...input.destinationOverflowMessageIds]
            : [],
          destinationMediaGroupId: input.destinationMediaGroupId ?? null,
          originalMessageType: input.originalMessageType,
          lastSyncedMediaFileUniqueId: input.lastSyncedMediaFileUniqueId ?? null,
          lastSyncedEditFingerprint: input.lastSyncedEditFingerprint ?? null,
          lastSyncedEditVersion: input.lastSyncedEditVersion ?? 0,
          deliveredAt: input.deliveredAt ?? new Date(),
        })),
        skipDuplicates: true,
      });

      return result.count;
    },

    findMappingByIdForUser(mappingId: string, userId: string): Promise<MessageSyncMapping | null> {
      return prisma.messageSyncMapping.findFirst({
        where: { id: mappingId, userId },
      });
    },

    listMappingsForIncomingMessage(
      incomingMessageId: string,
      userId: string,
    ): Promise<MessageSyncMappingWithDestination[]> {
      return prisma.messageSyncMapping.findMany({
        where: { incomingMessageId, userId },
        include: { destination: true },
        orderBy: { createdAt: 'asc' },
      });
    },

    async markMappingSyncedForUser(input: MarkMappingSyncedInput): Promise<MessageSyncMapping> {
      const updated = await prisma.messageSyncMapping.updateMany({
        where: { id: input.mappingId, userId: input.userId },
        data: {
          lastSyncedEditFingerprint: input.editFingerprint,
          lastSyncedEditVersion: input.editVersion,
          lastEditedAt: input.editedAt ?? new Date(),
          ...(input.destinationTelegramMessageId !== undefined
            ? { destinationTelegramMessageId: input.destinationTelegramMessageId }
            : {}),
          ...(input.destinationOverflowMessageIds !== undefined
            ? { destinationOverflowMessageIds: [...input.destinationOverflowMessageIds] }
            : {}),
          ...(input.originalMessageType !== undefined
            ? { originalMessageType: input.originalMessageType }
            : {}),
          ...(input.lastSyncedMediaFileUniqueId !== undefined
            ? { lastSyncedMediaFileUniqueId: input.lastSyncedMediaFileUniqueId }
            : {}),
        },
      });

      if (updated.count === 0) {
        throw new NotFoundError(
          'Message sync mapping not found for user',
          'SYNC_MAPPING_NOT_FOUND',
        );
      }

      const row = await prisma.messageSyncMapping.findFirst({
        where: { id: input.mappingId, userId: input.userId },
      });

      if (!row) {
        throw new NotFoundError(
          'Message sync mapping not found for user',
          'SYNC_MAPPING_NOT_FOUND',
        );
      }

      return row;
    },

    async ensureEditSyncsForUser(
      inputs: readonly CreateDeliveryEditSyncInput[],
      db: MessageSyncDbClient = prisma,
    ): Promise<DeliveryEditSync[]> {
      if (inputs.length === 0) {
        return [];
      }

      await db.deliveryEditSync.createMany({
        data: inputs.map((input) => ({
          userId: input.userId,
          incomingMessageId: input.incomingMessageId,
          deliveryId: input.deliveryId ?? null,
          mappingId: input.mappingId ?? null,
          destinationId: input.destinationId,
          translationId: input.translationId ?? null,
          editFingerprint: input.editFingerprint,
          editVersion: input.editVersion,
          sourceEditedAt: input.sourceEditedAt ?? null,
          fallbackPolicy: input.fallbackPolicy,
          status: input.status ?? EditSyncStatus.PENDING,
        })),
        skipDuplicates: true,
      });

      const first = inputs[0];
      if (!first) {
        return [];
      }

      return db.deliveryEditSync.findMany({
        where: {
          userId: first.userId,
          incomingMessageId: first.incomingMessageId,
          editFingerprint: first.editFingerprint,
          destinationId: { in: inputs.map((input) => input.destinationId) },
        },
      });
    },

    findEditSyncByIdForUser(editSyncId: string, userId: string): Promise<DeliveryEditSync | null> {
      return prisma.deliveryEditSync.findFirst({
        where: { id: editSyncId, userId },
      });
    },

    findEditSyncWithDetailsForUser(
      editSyncId: string,
      userId: string,
    ): Promise<DeliveryEditSyncWithDetails | null> {
      return prisma.deliveryEditSync.findFirst({
        where: { id: editSyncId, userId },
        include: {
          incomingMessage: true,
          destination: true,
          mapping: true,
          translation: true,
        },
      });
    },

    listEditSyncsForIncomingMessage(
      incomingMessageId: string,
      userId: string,
    ): Promise<DeliveryEditSync[]> {
      return prisma.deliveryEditSync.findMany({
        where: { incomingMessageId, userId },
        orderBy: [{ editVersion: 'asc' }, { createdAt: 'asc' }],
      });
    },

    async markEditSyncQueuedBatch(editSyncIds: readonly string[]): Promise<number> {
      if (editSyncIds.length === 0) {
        return 0;
      }
      const result = await prisma.deliveryEditSync.updateMany({
        where: {
          id: { in: [...editSyncIds] },
          status: EditSyncStatus.PENDING,
        },
        data: { status: EditSyncStatus.QUEUED },
      });
      return result.count;
    },

    async claimEditSync(editSyncId: string, userId: string): Promise<boolean> {
      const result = await prisma.deliveryEditSync.updateMany({
        where: {
          id: editSyncId,
          userId,
          status: {
            in: [EditSyncStatus.PENDING, EditSyncStatus.QUEUED, EditSyncStatus.RETRYING],
          },
        },
        data: {
          status: EditSyncStatus.SYNCING,
          attemptCount: { increment: 1 },
        },
      });
      return result.count === 1;
    },

    async releaseEditSyncClaimForRateLimit(
      editSyncId: string,
      userId: string,
      reason: string,
    ): Promise<boolean> {
      const result = await prisma.deliveryEditSync.updateMany({
        where: {
          id: editSyncId,
          userId,
          status: EditSyncStatus.SYNCING,
        },
        data: {
          status: EditSyncStatus.RETRYING,
          attemptCount: { decrement: 1 },
          lastError: reason.slice(0, 1_000),
        },
      });
      return result.count === 1;
    },

    async markEditSyncResultForUser(input: MarkEditSyncResultInput): Promise<DeliveryEditSync> {
      const existing = await prisma.deliveryEditSync.findFirst({
        where: { id: input.editSyncId, userId: input.userId },
      });

      if (!existing) {
        throw new NotFoundError(
          'Delivery edit sync record not found for user',
          'EDIT_SYNC_NOT_FOUND',
        );
      }

      // Never overwrite an already-finalized success/unchanged/fallback/uncertain/failed edit sync
      // (preserves specific domain errorCode like TELEGRAM_EDIT_NOT_ALLOWED over generic worker terminal hooks).
      if (
        existing.status === EditSyncStatus.SYNCED ||
        existing.status === EditSyncStatus.UNCHANGED ||
        existing.status === EditSyncStatus.FALLBACK_APPLIED ||
        existing.status === EditSyncStatus.UNCERTAIN ||
        (existing.status === EditSyncStatus.FAILED && input.status === EditSyncStatus.FAILED)
      ) {
        return existing;
      }

      await prisma.deliveryEditSync.updateMany({
        where: { id: input.editSyncId, userId: input.userId },
        data: {
          status: input.status,
          ...(input.editOperation !== undefined ? { editOperation: input.editOperation } : {}),
          ...(input.resultingDestinationMessageId !== undefined
            ? { resultingDestinationMessageId: input.resultingDestinationMessageId }
            : {}),
          ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
          ...(input.lastError !== undefined
            ? { lastError: input.lastError ? input.lastError.slice(0, 1_000) : null }
            : {}),
          ...(input.syncedAt !== undefined ? { syncedAt: input.syncedAt } : {}),
        },
      });

      const updated = await prisma.deliveryEditSync.findFirst({
        where: { id: input.editSyncId, userId: input.userId },
      });

      if (!updated) {
        throw new NotFoundError(
          'Delivery edit sync record not found for user',
          'EDIT_SYNC_NOT_FOUND',
        );
      }

      return updated;
    },

    findPendingEditSyncsWithCompletedTranslation(
      staleBefore: Date,
      limit = 100,
    ): Promise<PendingEditSyncWithDestination[]> {
      const retentionCutoff = computeRetentionCutoffUtc();
      return prisma.deliveryEditSync.findMany({
        where: {
          status: EditSyncStatus.PENDING,
          createdAt: { lte: staleBefore, gt: retentionCutoff },
          incomingMessage: {
            contentPurgedAt: null,
            createdAt: { gt: retentionCutoff },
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

    async reclaimStaleSyncingEdits(
      staleBefore: Date,
      limit = 100,
    ): Promise<PendingEditSyncWithDestination[]> {
      const retentionCutoff = computeRetentionCutoffUtc();
      const stale = await prisma.deliveryEditSync.findMany({
        where: {
          status: EditSyncStatus.SYNCING,
          createdAt: { gt: retentionCutoff },
          updatedAt: { lte: staleBefore },
          incomingMessage: {
            contentPurgedAt: null,
            createdAt: { gt: retentionCutoff },
          },
        },
        orderBy: { updatedAt: 'asc' },
        take: limit,
      });

      if (stale.length === 0) {
        return [];
      }

      const ids = stale.map((row) => row.id);
      await prisma.deliveryEditSync.updateMany({
        where: {
          id: { in: ids },
          status: EditSyncStatus.SYNCING,
        },
        data: {
          status: EditSyncStatus.RETRYING,
          lastError: 'Reclaimed edit sync after worker stalled or restarted mid-flight',
        },
      });

      return prisma.deliveryEditSync.findMany({
        where: { id: { in: ids }, status: EditSyncStatus.RETRYING },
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
  };
}
