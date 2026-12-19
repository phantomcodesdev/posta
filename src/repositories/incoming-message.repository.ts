import { randomUUID } from 'node:crypto';
import { isPrismaUniqueConstraintError } from '../database/prisma.js';
import {
  IncomingMessageStatus,
  MediaGroupStatus,
  OutboxQueue,
  OutboxStatus,
  type IncomingMessage,
  type IncomingMessageType,
  type Prisma,
  type PrismaClient,
} from '../generated/prisma/client.js';
import {
  JOB_NAMES,
  buildIncomingMediaGroupJobId,
  buildIncomingPostJobId,
} from '../queue/jobs/job-types.js';
import { computeRetentionCutoffUtc } from '../reliability/message-retention.service.js';
import type { TelegramId } from '../types/index.js';
import { AppError, NotFoundError } from '../utils/errors.js';

export interface RecordIncomingMessageInput {
  readonly userId: string;
  readonly sourceId: string;
  readonly telegramChannelId: TelegramId;
  readonly telegramMessageId: TelegramId;
  readonly telegramUpdateId?: TelegramId | null;
  readonly mediaGroupId?: string | null;
  readonly messageType: IncomingMessageType;
  readonly textContent?: string | null;
  readonly captionContent?: string | null;
  readonly contentFingerprint?: string | null;
  readonly editFingerprint?: string | null;
  readonly payloadJson?: Prisma.InputJsonValue;
  readonly sourcePublishedAt?: Date | null;
  readonly sourceEditedAt?: Date | null;
}

export interface RecordIncomingMessageResult {
  readonly message: IncomingMessage;
  readonly created: boolean;
}

export interface RecordIncomingBatchItemResult {
  readonly incomingMessageId: string;
  readonly userId: string;
  readonly sourceId: string;
  readonly created: boolean;
}

export interface RecordEditedMessageResult {
  readonly message: IncomingMessage;
  readonly outcome: 'created' | 'duplicate' | 'edited_updated';
}

export interface CreateIncomingMessageRepositoryOptions {
  readonly albumCollectionWindowMs?: number;
  readonly albumMaxWaitMs?: number;
}

export interface IncomingMessageRepository {
  recordIdempotently(input: RecordIncomingMessageInput): Promise<RecordIncomingMessageResult>;
  recordBatchIdempotently(
    inputs: readonly RecordIncomingMessageInput[],
  ): Promise<RecordIncomingBatchItemResult[]>;
  recordEditedIdempotently(input: RecordIncomingMessageInput): Promise<RecordEditedMessageResult>;
  findById(incomingMessageId: string): Promise<IncomingMessage | null>;
  findByIdForUser(incomingMessageId: string, userId: string): Promise<IncomingMessage | null>;
  listByMediaGroupForUser(incomingMediaGroupId: string, userId: string): Promise<IncomingMessage[]>;
  markQueuedIfReceived(incomingMessageId: string, userId: string): Promise<boolean>;
  markQueuedBatchIfReceived(incomingMessageIds: readonly string[]): Promise<number>;
  updateStatusForUser(
    incomingMessageId: string,
    userId: string,
    status: IncomingMessageStatus,
    processedAt?: Date,
  ): Promise<IncomingMessage>;
  findRecoverable(staleBefore: Date, limit?: number): Promise<IncomingMessage[]>;
}

const DEFAULT_ALBUM_COLLECTION_WINDOW_MS = 1_500;
const DEFAULT_ALBUM_MAX_WAIT_MS = 6_000;

function buildIncomingOutboxPayload(
  message: IncomingMessage,
  isEdited: boolean,
  mediaGroupContext?: {
    readonly incomingMediaGroupId: string;
    readonly mediaGroupId: string;
  },
): Prisma.InputJsonObject {
  return {
    incomingPostId: message.id,
    userId: message.userId,
    sourceId: message.sourceId,
    telegramChatId: message.telegramChannelId,
    telegramMessageId: message.telegramMessageId,
    ...(mediaGroupContext
      ? {
          incomingMediaGroupId: mediaGroupContext.incomingMediaGroupId,
          mediaGroupId: mediaGroupContext.mediaGroupId,
        }
      : {}),
    ...(message.telegramUpdateId ? { telegramUpdateId: message.telegramUpdateId } : {}),
    isEdited,
    ...(isEdited && message.editFingerprint ? { editFingerprint: message.editFingerprint } : {}),
    ...(isEdited ? { editVersion: message.editVersion } : {}),
    receivedAt: message.receivedAt.toISOString(),
    enqueuedAt: Date.now(),
  };
}

export function sortIncomingMessagesByTelegramOrder(
  messages: readonly IncomingMessage[],
): IncomingMessage[] {
  return [...messages].sort((a, b) => {
    try {
      const idA = BigInt(a.telegramMessageId);
      const idB = BigInt(b.telegramMessageId);
      if (idA !== idB) {
        return idA < idB ? -1 : 1;
      }
    } catch {
      // Fallback to receivedAt if non-numeric test IDs exist.
    }
    return a.receivedAt.getTime() - b.receivedAt.getTime();
  });
}

export function createIncomingMessageRepository(
  prisma: PrismaClient,
  options: CreateIncomingMessageRepositoryOptions = {},
): IncomingMessageRepository {
  const albumCollectionWindowMs = Math.max(
    50,
    options.albumCollectionWindowMs ?? DEFAULT_ALBUM_COLLECTION_WINDOW_MS,
  );
  const albumMaxWaitMs = Math.max(
    albumCollectionWindowMs,
    options.albumMaxWaitMs ?? DEFAULT_ALBUM_MAX_WAIT_MS,
  );

  /**
   * Atomically persists the durable IncomingMessage AND its OutboxEvent inside a single
   * PostgreSQL transaction.
   *
   * For album items (`mediaGroupId` present):
   * - Upserts + row-locks `IncomingMediaGroup` (`FOR UPDATE`) so concurrent album updates serialize.
   * - Slides `readyAt` (`min(now + windowMs, firstReceivedAt + maxWaitMs)`) and maintains ONE
   *   delayed `OutboxEvent` (`dedupeKey = media-group:<groupId>`) while the group is `COLLECTING`.
   * - If an album item arrives LATE (after the group has already sealed into `PROCESSING`/`PROCESSED`),
   *   still preserves the `incomingMediaGroupId` lineage AND enqueues a standalone fallback job so
   *   delayed items are never dropped.
   */
  const recordIdempotently = async (
    input: RecordIncomingMessageInput,
  ): Promise<RecordIncomingMessageResult> => {
    const trimmedMediaGroupId = input.mediaGroupId?.trim() || null;

    try {
      const message = await prisma.$transaction(async (tx) => {
        const now = new Date();

        if (!trimmedMediaGroupId) {
          const created = await tx.incomingMessage.create({
            data: {
              userId: input.userId,
              sourceId: input.sourceId,
              telegramChannelId: input.telegramChannelId,
              telegramMessageId: input.telegramMessageId,
              telegramUpdateId: input.telegramUpdateId ?? null,
              mediaGroupId: null,
              messageType: input.messageType,
              textContent: input.textContent ?? null,
              captionContent: input.captionContent ?? null,
              contentFingerprint: input.contentFingerprint ?? null,
              editFingerprint: input.editFingerprint ?? null,
              ...(input.payloadJson !== undefined ? { payloadJson: input.payloadJson } : {}),
              sourcePublishedAt: input.sourcePublishedAt ?? null,
              sourceEditedAt: input.sourceEditedAt ?? null,
              status: IncomingMessageStatus.RECEIVED,
              receivedAt: now,
              createdAt: now,
            },
          });

          await tx.outboxEvent.create({
            data: {
              queue: OutboxQueue.INCOMING_POSTS,
              jobName: JOB_NAMES.PROCESS_INCOMING_POST,
              jobId: buildIncomingPostJobId(created.id),
              dedupeKey: `incoming-post:${created.id}`,
              aggregateType: 'IncomingMessage',
              aggregateId: created.id,
              userId: created.userId,
              payloadJson: buildIncomingOutboxPayload(created, false),
              status: OutboxStatus.PENDING,
              nextAttemptAt: now,
            },
          });

          return created;
        }

        // Album path: atomic PostgreSQL INSERT ... ON CONFLICT DO UPDATE both creates/finds
        // the IncomingMediaGroup and acquires a row-level lock in 1 round-trip with zero race.
        const initialReadyAt = new Date(now.getTime() + albumCollectionWindowMs);
        const generatedGroupId = `mg_${randomUUID().replaceAll('-', '')}`;
        const lockedGroups = await tx.$queryRaw<
          Array<{ id: string; status: MediaGroupStatus; first_received_at: Date }>
        >`
          INSERT INTO incoming_media_groups (
            id,
            user_id,
            source_id,
            telegram_channel_id,
            telegram_media_group_id,
            status,
            item_count,
            first_received_at,
            last_item_received_at,
            ready_at,
            created_at,
            updated_at
          )
          VALUES (
            ${generatedGroupId},
            ${input.userId},
            ${input.sourceId},
            ${input.telegramChannelId},
            ${trimmedMediaGroupId},
            'COLLECTING'::"MediaGroupStatus",
            0,
            ${now},
            ${now},
            ${initialReadyAt},
            ${now},
            ${now}
          )
          ON CONFLICT (source_id, telegram_channel_id, telegram_media_group_id)
          DO UPDATE SET updated_at = EXCLUDED.updated_at
          RETURNING id, status, first_received_at
        `;
        const lockedGroup = lockedGroups[0];
        if (!lockedGroup) {
          throw new Error(`Failed to upsert IncomingMediaGroup for ${trimmedMediaGroupId}`);
        }
        const group = { id: lockedGroup.id };
        const groupStatus = lockedGroup.status;
        const firstReceivedAt = lockedGroup.first_received_at;

        const created = await tx.incomingMessage.create({
          data: {
            userId: input.userId,
            sourceId: input.sourceId,
            incomingMediaGroupId: group.id,
            telegramChannelId: input.telegramChannelId,
            telegramMessageId: input.telegramMessageId,
            telegramUpdateId: input.telegramUpdateId ?? null,
            mediaGroupId: trimmedMediaGroupId,
            messageType: input.messageType,
            textContent: input.textContent ?? null,
            captionContent: input.captionContent ?? null,
            contentFingerprint: input.contentFingerprint ?? null,
            editFingerprint: input.editFingerprint ?? null,
            ...(input.payloadJson !== undefined ? { payloadJson: input.payloadJson } : {}),
            sourcePublishedAt: input.sourcePublishedAt ?? null,
            sourceEditedAt: input.sourceEditedAt ?? null,
            status: IncomingMessageStatus.RECEIVED,
            receivedAt: now,
            createdAt: now,
          },
        });

        if (groupStatus === MediaGroupStatus.COLLECTING) {
          // Capture clock AFTER acquiring the row lock so lock-wait latency never shortens the debounce window.
          const postLockNow = new Date();
          const slidingReadyAt = new Date(
            Math.min(
              postLockNow.getTime() + albumCollectionWindowMs,
              firstReceivedAt.getTime() + albumMaxWaitMs,
            ),
          );

          await tx.incomingMediaGroup.update({
            where: { id: group.id },
            data: {
              itemCount: { increment: 1 },
              lastItemReceivedAt: postLockNow,
              readyAt: slidingReadyAt,
            },
          });

          const groupDedupeKey = `media-group:${group.id}`;
          const existingOutbox = await tx.outboxEvent.findUnique({
            where: { dedupeKey: groupDedupeKey },
          });

          if (!existingOutbox) {
            await tx.outboxEvent.create({
              data: {
                queue: OutboxQueue.INCOMING_POSTS,
                jobName: JOB_NAMES.PROCESS_INCOMING_POST,
                jobId: buildIncomingMediaGroupJobId(group.id),
                dedupeKey: groupDedupeKey,
                aggregateType: 'IncomingMediaGroup',
                aggregateId: group.id,
                userId: created.userId,
                payloadJson: buildIncomingOutboxPayload(created, false, {
                  incomingMediaGroupId: group.id,
                  mediaGroupId: trimmedMediaGroupId,
                }),
                status: OutboxStatus.PENDING,
                nextAttemptAt: slidingReadyAt,
              },
            });
          } else if (existingOutbox.status === OutboxStatus.PENDING) {
            await tx.outboxEvent.update({
              where: { id: existingOutbox.id },
              data: { nextAttemptAt: slidingReadyAt },
            });
          }
          // Note: if existingOutbox is already DISPATCHING/DISPATCHED while groupStatus is still
          // COLLECTING, Stage 1 will acquire the same `incoming_media_groups FOR UPDATE` lock AFTER
          // this transaction commits and include this item in `sealedItems`—do NOT emit a duplicate
          // standalone outbox event.
        } else {
          // Delayed album item arrived AFTER the album already sealed into PROCESSING/PROCESSED.
          // Preserve group lineage AND deliver independently so late items are never lost.
          const postLockNow = new Date();
          await tx.incomingMediaGroup.update({
            where: { id: group.id },
            data: {
              itemCount: { increment: 1 },
              lastItemReceivedAt: postLockNow,
            },
          });

          await tx.outboxEvent.create({
            data: {
              queue: OutboxQueue.INCOMING_POSTS,
              jobName: JOB_NAMES.PROCESS_INCOMING_POST,
              jobId: buildIncomingPostJobId(created.id),
              dedupeKey: `incoming-post:${created.id}`,
              aggregateType: 'IncomingMessage',
              aggregateId: created.id,
              userId: created.userId,
              payloadJson: buildIncomingOutboxPayload(created, false),
              status: OutboxStatus.PENDING,
              nextAttemptAt: postLockNow,
            },
          });
        }

        return created;
      });

      return { message, created: true };
    } catch (error) {
      if (isPrismaUniqueConstraintError(error)) {
        const existing = await prisma.incomingMessage.findUnique({
          where: {
            sourceId_telegramChannelId_telegramMessageId: {
              sourceId: input.sourceId,
              telegramChannelId: input.telegramChannelId,
              telegramMessageId: input.telegramMessageId,
            },
          },
        });

        if (existing) {
          return { message: existing, created: false };
        }
      }
      throw error;
    }
  };

  /**
   * Single-RTT atomic batch persistence for non-album incoming posts across 1..N users sharing a source.
   * Executes ONE PostgreSQL data-modifying CTE (zero explicit BEGIN/COMMIT network round-trips)
   * inserting all IncomingMessage rows and their corresponding OutboxEvent rows atomically.
   */
  const recordBatchIdempotently = async (
    inputs: readonly RecordIncomingMessageInput[],
  ): Promise<RecordIncomingBatchItemResult[]> => {
    if (inputs.length === 0) {
      return [];
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const nowMs = now.getTime();

    const ids: string[] = [];
    const outboxIds: string[] = [];
    const userIds: string[] = [];
    const sourceIds: string[] = [];
    const channelIds: string[] = [];
    const messageIds: string[] = [];
    const updateIds: Array<string | null> = [];
    const messageTypes: string[] = [];
    const textContents: Array<string | null> = [];
    const captionContents: Array<string | null> = [];
    const contentFingerprints: Array<string | null> = [];
    const editFingerprints: Array<string | null> = [];
    const payloadJsons: Array<string | null> = [];
    const sourcePublishedAts: Array<Date | null> = [];
    const sourceEditedAts: Array<Date | null> = [];
    const jobIds: string[] = [];
    const dedupeKeys: string[] = [];
    const outboxPayloads: string[] = [];

    for (const input of inputs) {
      const msgId = `im_${randomUUID().replaceAll('-', '')}`;
      const outboxId = `ob_${randomUUID().replaceAll('-', '')}`;
      ids.push(msgId);
      outboxIds.push(outboxId);
      userIds.push(input.userId);
      sourceIds.push(input.sourceId);
      channelIds.push(input.telegramChannelId);
      messageIds.push(input.telegramMessageId);
      updateIds.push(input.telegramUpdateId ?? null);
      messageTypes.push(input.messageType);
      textContents.push(input.textContent ?? null);
      captionContents.push(input.captionContent ?? null);
      contentFingerprints.push(input.contentFingerprint ?? null);
      editFingerprints.push(input.editFingerprint ?? null);
      payloadJsons.push(input.payloadJson !== undefined ? JSON.stringify(input.payloadJson) : null);
      sourcePublishedAts.push(input.sourcePublishedAt ?? null);
      sourceEditedAts.push(input.sourceEditedAt ?? null);
      jobIds.push(buildIncomingPostJobId(msgId));
      dedupeKeys.push(`incoming-post:${msgId}`);
      outboxPayloads.push(
        JSON.stringify({
          incomingPostId: msgId,
          userId: input.userId,
          sourceId: input.sourceId,
          telegramChatId: input.telegramChannelId,
          telegramMessageId: input.telegramMessageId,
          ...(input.telegramUpdateId ? { telegramUpdateId: input.telegramUpdateId } : {}),
          isEdited: false,
          receivedAt: nowIso,
          enqueuedAt: nowMs,
        }),
      );
    }

    const inserted = await prisma.$queryRaw<
      Array<{ id: string; userId: string; sourceId: string }>
    >`
      WITH rows_in AS (
        SELECT *
        FROM UNNEST(
          ${ids}::text[],
          ${outboxIds}::text[],
          ${userIds}::text[],
          ${sourceIds}::text[],
          ${channelIds}::text[],
          ${messageIds}::text[],
          ${updateIds}::text[],
          ${messageTypes}::text[],
          ${textContents}::text[],
          ${captionContents}::text[],
          ${contentFingerprints}::text[],
          ${editFingerprints}::text[],
          ${payloadJsons}::jsonb[],
          ${sourcePublishedAts}::timestamp(3)[],
          ${sourceEditedAts}::timestamp(3)[],
          ${jobIds}::text[],
          ${dedupeKeys}::text[],
          ${outboxPayloads}::jsonb[]
        ) AS t(
          msg_id,
          outbox_id,
          user_id,
          source_id,
          telegram_channel_id,
          telegram_message_id,
          telegram_update_id,
          message_type,
          text_content,
          caption_content,
          content_fingerprint,
          edit_fingerprint,
          payload_json,
          source_published_at,
          source_edited_at,
          job_id,
          dedupe_key,
          outbox_payload
        )
      ),
      inserted_messages AS (
        INSERT INTO incoming_messages (
          id,
          user_id,
          source_id,
          telegram_channel_id,
          telegram_message_id,
          telegram_update_id,
          media_group_id,
          message_type,
          text_content,
          caption_content,
          content_fingerprint,
          edit_fingerprint,
          payload_json,
          status,
          source_published_at,
          source_edited_at,
          received_at,
          created_at,
          updated_at
        )
        SELECT
          r.msg_id,
          r.user_id,
          r.source_id,
          r.telegram_channel_id,
          r.telegram_message_id,
          r.telegram_update_id,
          NULL,
          r.message_type::"IncomingMessageType",
          r.text_content,
          r.caption_content,
          r.content_fingerprint,
          r.edit_fingerprint,
          r.payload_json,
          'RECEIVED'::"IncomingMessageStatus",
          r.source_published_at,
          r.source_edited_at,
          ${now},
          ${now},
          ${now}
        FROM rows_in r
        ON CONFLICT (source_id, telegram_channel_id, telegram_message_id) DO NOTHING
        RETURNING id, user_id, source_id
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
          r.outbox_id,
          'INCOMING_POSTS'::"OutboxQueue",
          ${JOB_NAMES.PROCESS_INCOMING_POST},
          r.job_id,
          r.dedupe_key,
          'IncomingMessage',
          im.id,
          im.user_id,
          r.outbox_payload,
          'PENDING'::"OutboxStatus",
          0,
          10,
          ${now},
          ${now},
          ${now}
        FROM inserted_messages im
        INNER JOIN rows_in r ON r.msg_id = im.id
        ON CONFLICT (dedupe_key) DO NOTHING
        RETURNING id
      )
      SELECT
        im.id,
        im.user_id AS "userId",
        im.source_id AS "sourceId"
      FROM inserted_messages im
    `;

    const insertedBySourceId = new Map(inserted.map((row) => [row.sourceId, row]));

    // Fast path (normal non-duplicate post): all rows inserted in 1 single RTT!
    if (inserted.length === inputs.length) {
      return inputs.map((input) => {
        const row = insertedBySourceId.get(input.sourceId);
        return {
          incomingMessageId: row?.id ?? '',
          userId: input.userId,
          sourceId: input.sourceId,
          created: true,
        };
      });
    }

    // Duplicate replay path: fetch existing message IDs only for conflicting sources.
    const missingInputs = inputs.filter((input) => !insertedBySourceId.has(input.sourceId));
    const first = missingInputs[0];
    const existingRows = first
      ? await prisma.incomingMessage.findMany({
          where: {
            sourceId: { in: missingInputs.map((i) => i.sourceId) },
            telegramChannelId: first.telegramChannelId,
            telegramMessageId: first.telegramMessageId,
          },
          select: {
            id: true,
            userId: true,
            sourceId: true,
          },
        })
      : [];
    const existingBySourceId = new Map(existingRows.map((row) => [row.sourceId, row]));

    return inputs.map((input) => {
      const createdRow = insertedBySourceId.get(input.sourceId);
      if (createdRow) {
        return {
          incomingMessageId: createdRow.id,
          userId: input.userId,
          sourceId: input.sourceId,
          created: true,
        };
      }
      const existingRow = existingBySourceId.get(input.sourceId);
      if (!existingRow) {
        throw new Error(
          `IncomingMessage neither inserted nor found for source ${input.sourceId} message ${input.telegramMessageId}`,
        );
      }
      return {
        incomingMessageId: existingRow.id,
        userId: existingRow.userId,
        sourceId: existingRow.sourceId,
        created: false,
      };
    });
  };

  return {
    recordIdempotently,
    recordBatchIdempotently,

    async recordEditedIdempotently(
      input: RecordIncomingMessageInput,
    ): Promise<RecordEditedMessageResult> {
      const existing = await prisma.incomingMessage.findUnique({
        where: {
          sourceId_telegramChannelId_telegramMessageId: {
            sourceId: input.sourceId,
            telegramChannelId: input.telegramChannelId,
            telegramMessageId: input.telegramMessageId,
          },
        },
      });

      if (!existing) {
        const recorded = await recordIdempotently(input);
        return {
          message: recorded.message,
          outcome: recorded.created ? 'created' : 'duplicate',
        };
      }

      if (existing.userId !== input.userId) {
        throw new AppError(
          'Cross-tenant incoming message ownership mismatch',
          'TENANT_OWNERSHIP_MISMATCH',
        );
      }

      // Idempotency checks: ignore exact duplicate update_id OR identical semantic edit fingerprint.
      if (input.telegramUpdateId && existing.telegramUpdateId === input.telegramUpdateId) {
        return { message: existing, outcome: 'duplicate' };
      }

      if (input.editFingerprint && existing.editFingerprint === input.editFingerprint) {
        return { message: existing, outcome: 'duplicate' };
      }

      const editRevision =
        input.editFingerprint?.slice(0, 24) ??
        input.telegramUpdateId ??
        input.contentFingerprint?.slice(0, 16) ??
        String(Date.now());
      const dedupeKey = `incoming-post:${existing.id}:edit:${editRevision}`;

      const updated = await prisma.$transaction(async (tx) => {
        const saved = await tx.incomingMessage.update({
          where: { id_userId: { id: existing.id, userId: input.userId } },
          data: {
            telegramUpdateId: input.telegramUpdateId ?? existing.telegramUpdateId,
            messageType: input.messageType,
            textContent: input.textContent ?? null,
            captionContent: input.captionContent ?? null,
            contentFingerprint: input.contentFingerprint ?? null,
            editFingerprint: input.editFingerprint ?? existing.editFingerprint,
            editVersion: { increment: 1 },
            sourceEditedAt: input.sourceEditedAt ?? new Date(),
            // Clear prior contentPurgedAt so temporary edited content is also purged once synced.
            contentPurgedAt: null,
            ...(input.payloadJson !== undefined ? { payloadJson: input.payloadJson } : {}),
          },
        });

        const existingOutbox = await tx.outboxEvent.findUnique({
          where: { dedupeKey },
        });
        if (!existingOutbox) {
          await tx.outboxEvent.create({
            data: {
              queue: OutboxQueue.INCOMING_POSTS,
              jobName: JOB_NAMES.PROCESS_INCOMING_POST,
              jobId: buildIncomingPostJobId(saved.id, editRevision),
              dedupeKey,
              aggregateType: 'IncomingMessage',
              aggregateId: saved.id,
              userId: saved.userId,
              payloadJson: buildIncomingOutboxPayload(saved, true),
              status: OutboxStatus.PENDING,
              nextAttemptAt: new Date(),
            },
          });
        }

        return saved;
      });

      return { message: updated, outcome: 'edited_updated' };
    },

    findById(incomingMessageId: string): Promise<IncomingMessage | null> {
      return prisma.incomingMessage.findUnique({
        where: { id: incomingMessageId },
      });
    },

    findByIdForUser(incomingMessageId: string, userId: string): Promise<IncomingMessage | null> {
      return prisma.incomingMessage.findFirst({
        where: { id: incomingMessageId, userId },
      });
    },

    async listByMediaGroupForUser(
      incomingMediaGroupId: string,
      userId: string,
    ): Promise<IncomingMessage[]> {
      const items = await prisma.incomingMessage.findMany({
        where: { incomingMediaGroupId, userId },
      });
      return sortIncomingMessagesByTelegramOrder(items);
    },

    async markQueuedIfReceived(incomingMessageId: string, userId: string): Promise<boolean> {
      const result = await prisma.incomingMessage.updateMany({
        where: {
          id: incomingMessageId,
          userId,
          status: IncomingMessageStatus.RECEIVED,
        },
        data: { status: IncomingMessageStatus.QUEUED },
      });
      return result.count === 1;
    },

    async markQueuedBatchIfReceived(incomingMessageIds: readonly string[]): Promise<number> {
      if (incomingMessageIds.length === 0) {
        return 0;
      }
      const result = await prisma.incomingMessage.updateMany({
        where: {
          id: { in: [...incomingMessageIds] },
          status: IncomingMessageStatus.RECEIVED,
        },
        data: { status: IncomingMessageStatus.QUEUED },
      });
      return result.count;
    },

    async updateStatusForUser(
      incomingMessageId: string,
      userId: string,
      status: IncomingMessageStatus,
      processedAt?: Date,
    ): Promise<IncomingMessage> {
      const updated = await prisma.incomingMessage.updateMany({
        where: { id: incomingMessageId, userId },
        data: {
          status,
          ...(processedAt !== undefined ? { processedAt } : {}),
        },
      });

      if (updated.count === 0) {
        throw new NotFoundError(
          'Incoming message not found for user',
          'INCOMING_MESSAGE_NOT_FOUND',
        );
      }

      const message = await prisma.incomingMessage.findFirst({
        where: { id: incomingMessageId, userId },
      });

      if (!message) {
        throw new NotFoundError(
          'Incoming message not found for user',
          'INCOMING_MESSAGE_NOT_FOUND',
        );
      }

      return message;
    },

    findRecoverable(staleBefore: Date, limit = 100): Promise<IncomingMessage[]> {
      const retentionCutoff = computeRetentionCutoffUtc();
      return prisma.incomingMessage.findMany({
        where: {
          status: IncomingMessageStatus.RECEIVED,
          contentPurgedAt: null,
          createdAt: {
            gt: retentionCutoff,
          },
          receivedAt: {
            lte: staleBefore,
            gt: retentionCutoff,
          },
        },
        orderBy: { receivedAt: 'asc' },
        take: limit,
      });
    },
  };
}
