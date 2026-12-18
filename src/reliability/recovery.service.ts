import type { Logger } from 'pino';
import { extractIncomingPayloadMetadata } from '../distribution/telegram-formatter.js';
import {
  DeliveryAttemptStatus,
  DeliveryStatus,
  EditSyncStatus,
  IncomingMessageStatus,
  OutboxQueue,
  OutboxStatus,
  TranslationStatus,
  type DeadLetterJob,
  type Delivery,
  type DeliveryAttempt,
  type PrismaClient,
} from '../generated/prisma/client.js';
import {
  JOB_NAMES,
  buildDeliveryJobId,
  buildEditSyncJobId,
  buildIncomingPostJobId,
  type QueueName,
} from '../queue/jobs/job-types.js';
import type { QueueDepthSnapshot } from '../queue/queues/index.js';
import type {
  EnqueueOutboxEventInput,
  OutboxMetricsSnapshot,
  Repositories,
} from '../repositories/index.js';
import type { EntitlementService } from '../services/billing/entitlement.service.js';
import type { DeliveryReceiptStore } from '../services/distribution/delivery-receipt.store.js';
import type { TelegramId } from '../types/index.js';
import { NotFoundError } from '../utils/errors.js';
import { sanitizeErrorForLog } from '../utils/redact.js';

export interface RecoverySweepResult {
  readonly orphanedIncomingRequeued: number;
  readonly completedTranslationDeliveriesEnqueued: number;
  readonly completedTranslationEditSyncsEnqueued: number;
  readonly preSendDeliveriesReclaimed: number;
  readonly postSendReceiptsReconciled: number;
  readonly postSendDeliveriesMarkedUncertain: number;
  readonly staleSyncingEditsReclaimed: number;
}

export interface PipelineRecoverySummary {
  readonly capturedAt: string;
  readonly received: Readonly<Record<IncomingMessageStatus, number>>;
  readonly queued: {
    readonly outbox: OutboxMetricsSnapshot;
    readonly queues?: Readonly<Record<QueueName, QueueDepthSnapshot>>;
  };
  readonly translated: Readonly<Record<TranslationStatus, number>>;
  readonly attempted: {
    readonly totalAttempts: number;
    readonly byStatus: Readonly<Record<DeliveryAttemptStatus, number>>;
  };
  readonly succeeded: {
    readonly deliveriesDelivered: number;
    readonly editSyncsCompleted: number;
  };
  readonly failed: {
    readonly deliveriesFailed: number;
    readonly editSyncsFailed: number;
    readonly unresolvedDeadLetters: Readonly<Record<OutboxQueue, number>>;
    readonly totalUnresolvedDeadLetters: number;
  };
  readonly needsRecovery: {
    readonly staleReceivedMessages: number;
    readonly pendingOutboxEvents: number;
    readonly staleDispatchingOutboxEvents: number;
    readonly strandedPendingDeliveries: number;
    readonly stalePreSendDeliveries: number;
    readonly stalePostSendDeliveries: number;
    readonly uncertainDeliveries: number;
    readonly staleSyncingEdits: number;
    readonly unresolvedDeadLetters: number;
  };
}

export interface FailedJobInspectionEntry {
  readonly deadLetter: DeadLetterJob;
  readonly delivery: Delivery | null;
  readonly attempts: readonly DeliveryAttempt[];
}

export interface InspectFailedJobsOptions {
  readonly queue?: OutboxQueue;
  readonly userId?: string;
  readonly limit?: number;
}

export interface ReconcileUncertainAsDeliveredInput {
  readonly deliveryId: string;
  readonly userId: string;
  readonly telegramDestinationMessageId: TelegramId;
  readonly note: string;
}

export interface ReconcileUncertainForRetryInput {
  readonly deliveryId: string;
  readonly userId: string;
  readonly note: string;
}

export interface ReconcileUncertainAsFailedInput {
  readonly deliveryId: string;
  readonly userId: string;
  readonly note: string;
}

export interface DeliveryRecoveryService {
  getPipelineRecoverySummary(
    queueCounts?: Readonly<Record<QueueName, QueueDepthSnapshot>>,
  ): Promise<PipelineRecoverySummary>;
  inspectFailedJobs(options?: InspectFailedJobsOptions): Promise<FailedJobInspectionEntry[]>;
  recoverPendingWorkOnce(staleThresholdMsOverride?: number): Promise<RecoverySweepResult>;
  reconcileUncertainAsDelivered(input: ReconcileUncertainAsDeliveredInput): Promise<Delivery>;
  reconcileUncertainForRetry(input: ReconcileUncertainForRetryInput): Promise<Delivery>;
  reconcileUncertainAsFailed(input: ReconcileUncertainAsFailedInput): Promise<Delivery>;
}

export interface CreateDeliveryRecoveryServiceOptions {
  readonly prisma: PrismaClient;
  readonly repositories: Repositories;
  readonly deliveryReceiptStore: DeliveryReceiptStore;
  readonly entitlementService?: EntitlementService;
  readonly logger: Logger;
  readonly staleThresholdMs?: number;
  readonly outboxLeaseDurationMs?: number;
  readonly onOutboxEnqueued?: () => void;
}

const DEFAULT_STALE_THRESHOLD_MS = 60_000;
const DEFAULT_OUTBOX_LEASE_MS = 30_000;

/**
 * Authoritative PostgreSQL-backed Delivery Recovery & Reconciliation Service.
 *
 * Provides:
 * 1. Complete 7-state pipeline observability (received, queued, translated, attempted,
 *    succeeded, failed, needsRecovery).
 * 2. Automatic startup and periodic recovery of orphaned incoming posts, stranded
 *    post-translation deliveries/edits, pre-send crashed deliveries, post-send cached
 *    receipt reconciliation (with MessageSyncMapping persistence), and stale syncing edits.
 * 3. Failed-job (DLQ) inspection joined with full DeliveryAttempt history.
 * 4. Explicit, tenant-scoped operator reconciliation workflows for UNCERTAIN deliveries.
 */
export function createDeliveryRecoveryService(
  options: CreateDeliveryRecoveryServiceOptions,
): DeliveryRecoveryService {
  const { prisma, repositories, deliveryReceiptStore, entitlementService, logger } = options;
  const defaultStaleThresholdMs = Math.max(
    500,
    options.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS,
  );
  const outboxLeaseDurationMs = Math.max(
    1_000,
    options.outboxLeaseDurationMs ?? DEFAULT_OUTBOX_LEASE_MS,
  );

  const notifyOutbox = (): void => {
    try {
      options.onOutboxEnqueued?.();
    } catch {
      // Best-effort nudge; outbox polling guarantees eventual dispatch.
    }
  };

  return {
    async getPipelineRecoverySummary(
      queueCounts?: Readonly<Record<QueueName, QueueDepthSnapshot>>,
    ): Promise<PipelineRecoverySummary> {
      const now = Date.now();
      const staleBefore = new Date(now - defaultStaleThresholdMs);
      const staleLeaseBefore = new Date(now - outboxLeaseDurationMs);

      const [
        incomingGroups,
        translationGroups,
        deliveryGroups,
        attemptGroups,
        editSyncGroups,
        outboxMetrics,
        unresolvedDeadLetters,
        staleReceivedMessages,
        staleDispatchingOutboxEvents,
        strandedPendingDeliveries,
        stalePreSendDeliveries,
        stalePostSendDeliveries,
        staleSyncingEdits,
      ] = await Promise.all([
        prisma.incomingMessage.groupBy({ by: ['status'], _count: { _all: true } }),
        prisma.translation.groupBy({ by: ['status'], _count: { _all: true } }),
        prisma.delivery.groupBy({ by: ['status'], _count: { _all: true } }),
        prisma.deliveryAttempt.groupBy({ by: ['status'], _count: { _all: true } }),
        prisma.deliveryEditSync.groupBy({ by: ['status'], _count: { _all: true } }),
        repositories.outbox.getMetrics(),
        repositories.deadLetters.countUnresolvedByQueue(),
        prisma.incomingMessage.count({
          where: {
            status: IncomingMessageStatus.RECEIVED,
            contentPurgedAt: null,
            receivedAt: { lte: staleBefore },
          },
        }),
        prisma.outboxEvent.count({
          where: {
            status: OutboxStatus.DISPATCHING,
            lockedAt: { lte: staleLeaseBefore },
          },
        }),
        prisma.delivery.count({
          where: {
            status: DeliveryStatus.PENDING,
            createdAt: { lte: staleBefore },
            incomingMessage: { contentPurgedAt: null },
            translation: { status: TranslationStatus.COMPLETED },
          },
        }),
        prisma.delivery.count({
          where: {
            status: DeliveryStatus.DELIVERING,
            externalSendStartedAt: null,
            claimedAt: { lte: staleBefore },
          },
        }),
        prisma.delivery.count({
          where: {
            status: DeliveryStatus.DELIVERING,
            externalSendStartedAt: { not: null },
            claimedAt: { lte: staleBefore },
          },
        }),
        prisma.deliveryEditSync.count({
          where: {
            status: EditSyncStatus.SYNCING,
            updatedAt: { lte: staleBefore },
          },
        }),
      ]);

      const received: Record<IncomingMessageStatus, number> = {
        [IncomingMessageStatus.RECEIVED]: 0,
        [IncomingMessageStatus.QUEUED]: 0,
        [IncomingMessageStatus.PROCESSING]: 0,
        [IncomingMessageStatus.PROCESSED]: 0,
        [IncomingMessageStatus.SKIPPED]: 0,
        [IncomingMessageStatus.FAILED]: 0,
      };
      for (const row of incomingGroups) {
        received[row.status] = row._count._all;
      }

      const translated: Record<TranslationStatus, number> = {
        [TranslationStatus.PENDING]: 0,
        [TranslationStatus.COMPLETED]: 0,
        [TranslationStatus.FAILED]: 0,
      };
      for (const row of translationGroups) {
        translated[row.status] = row._count._all;
      }

      const deliveryCounts: Record<DeliveryStatus, number> = {
        [DeliveryStatus.PENDING]: 0,
        [DeliveryStatus.QUEUED]: 0,
        [DeliveryStatus.DELIVERING]: 0,
        [DeliveryStatus.DELIVERED]: 0,
        [DeliveryStatus.RETRYING]: 0,
        [DeliveryStatus.FAILED]: 0,
        [DeliveryStatus.SKIPPED]: 0,
        [DeliveryStatus.CANCELLED]: 0,
        [DeliveryStatus.UNCERTAIN]: 0,
      };
      for (const row of deliveryGroups) {
        deliveryCounts[row.status] = row._count._all;
      }

      const attemptByStatus: Record<DeliveryAttemptStatus, number> = {
        [DeliveryAttemptStatus.STARTED]: 0,
        [DeliveryAttemptStatus.SUCCEEDED]: 0,
        [DeliveryAttemptStatus.RATE_LIMITED]: 0,
        [DeliveryAttemptStatus.RETRYABLE_FAILED]: 0,
        [DeliveryAttemptStatus.PERMANENT_FAILED]: 0,
        [DeliveryAttemptStatus.AMBIGUOUS]: 0,
      };
      let totalAttempts = 0;
      for (const row of attemptGroups) {
        attemptByStatus[row.status] = row._count._all;
        totalAttempts += row._count._all;
      }

      let editSyncsCompleted = 0;
      let editSyncsFailed = 0;
      for (const row of editSyncGroups) {
        if (
          row.status === EditSyncStatus.SYNCED ||
          row.status === EditSyncStatus.UNCHANGED ||
          row.status === EditSyncStatus.FALLBACK_APPLIED
        ) {
          editSyncsCompleted += row._count._all;
        } else if (row.status === EditSyncStatus.FAILED) {
          editSyncsFailed += row._count._all;
        }
      }

      const totalUnresolvedDeadLetters = Object.values(unresolvedDeadLetters).reduce(
        (sum, count) => sum + count,
        0,
      );

      return {
        capturedAt: new Date(now).toISOString(),
        received,
        queued: {
          outbox: outboxMetrics,
          ...(queueCounts ? { queues: queueCounts } : {}),
        },
        translated,
        attempted: {
          totalAttempts,
          byStatus: attemptByStatus,
        },
        succeeded: {
          deliveriesDelivered: deliveryCounts[DeliveryStatus.DELIVERED],
          editSyncsCompleted,
        },
        failed: {
          deliveriesFailed: deliveryCounts[DeliveryStatus.FAILED],
          editSyncsFailed,
          unresolvedDeadLetters,
          totalUnresolvedDeadLetters,
        },
        needsRecovery: {
          staleReceivedMessages,
          pendingOutboxEvents: outboxMetrics.pending,
          staleDispatchingOutboxEvents,
          strandedPendingDeliveries,
          stalePreSendDeliveries,
          stalePostSendDeliveries,
          uncertainDeliveries: deliveryCounts[DeliveryStatus.UNCERTAIN],
          staleSyncingEdits,
          unresolvedDeadLetters: totalUnresolvedDeadLetters,
        },
      };
    },

    async inspectFailedJobs(
      inspectOptions: InspectFailedJobsOptions = {},
    ): Promise<FailedJobInspectionEntry[]> {
      const deadLetters = await prisma.deadLetterJob.findMany({
        where: {
          resolvedAt: null,
          ...(inspectOptions.queue ? { queue: inspectOptions.queue } : {}),
          ...(inspectOptions.userId ? { userId: inspectOptions.userId } : {}),
        },
        orderBy: { failedAt: 'desc' },
        take: Math.max(1, inspectOptions.limit ?? 50),
      });

      const entries: FailedJobInspectionEntry[] = [];
      for (const deadLetter of deadLetters) {
        let delivery: Delivery | null = null;
        let attempts: DeliveryAttempt[] = [];

        if (
          deadLetter.aggregateType === 'Delivery' &&
          deadLetter.aggregateId &&
          deadLetter.userId
        ) {
          delivery = await repositories.deliveries.findByIdForUser(
            deadLetter.aggregateId,
            deadLetter.userId,
          );
          if (delivery) {
            attempts = await repositories.deliveries.listAttemptsForDeliveryForUser(
              delivery.id,
              deadLetter.userId,
            );
          }
        }

        entries.push({ deadLetter, delivery, attempts });
      }

      return entries;
    },

    async recoverPendingWorkOnce(staleThresholdMsOverride?: number): Promise<RecoverySweepResult> {
      const effectiveThresholdMs = Math.max(
        100,
        staleThresholdMsOverride ?? defaultStaleThresholdMs,
      );
      const staleBefore = new Date(Date.now() - effectiveThresholdMs);

      let orphanedIncomingRequeued = 0;
      let completedTranslationDeliveriesEnqueued = 0;
      let completedTranslationEditSyncsEnqueued = 0;
      let preSendDeliveriesReclaimed = 0;
      let postSendReceiptsReconciled = 0;
      let postSendDeliveriesMarkedUncertain = 0;
      let staleSyncingEditsReclaimed = 0;

      try {
        // 1. Recover orphaned RECEIVED IncomingMessages missing an OutboxEvent (non-album).
        const staleReceived = await repositories.incomingMessages.findRecoverable(staleBefore, 50);
        const orphanEvents: EnqueueOutboxEventInput[] = [];
        for (const msg of staleReceived) {
          if (msg.incomingMediaGroupId) {
            continue;
          }
          const dedupeKey = `incoming-post:${msg.id}`;
          const existing = await repositories.outbox.findByDedupeKey(dedupeKey);
          if (!existing) {
            orphanEvents.push({
              queue: OutboxQueue.INCOMING_POSTS,
              jobName: JOB_NAMES.PROCESS_INCOMING_POST,
              jobId: buildIncomingPostJobId(msg.id),
              dedupeKey,
              aggregateType: 'IncomingMessage',
              aggregateId: msg.id,
              userId: msg.userId,
              payloadJson: {
                incomingPostId: msg.id,
                userId: msg.userId,
                sourceId: msg.sourceId,
                telegramChatId: msg.telegramChannelId,
                telegramMessageId: msg.telegramMessageId,
                ...(msg.telegramUpdateId ? { telegramUpdateId: msg.telegramUpdateId } : {}),
                isEdited: false,
                receivedAt: msg.receivedAt.toISOString(),
                enqueuedAt: Date.now(),
              },
            });
          }
        }
        if (orphanEvents.length > 0) {
          orphanedIncomingRequeued = await repositories.outbox.enqueueMany(orphanEvents);
        }

        // 2. Repair stranded PENDING deliveries whose translation already completed.
        const strandedDeliveries =
          await repositories.deliveries.findPendingWithCompletedTranslation(staleBefore);
        if (strandedDeliveries.length > 0) {
          completedTranslationDeliveriesEnqueued = await repositories.outbox.enqueueMany(
            strandedDeliveries.map((delivery) => ({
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
                translationId: delivery.translationId,
                targetLanguage: delivery.destination.targetLanguage,
                enqueuedAt: Date.now(),
              },
            })),
          );
        }

        // 3. Repair stranded PENDING DeliveryEditSync rows whose translation already completed.
        const strandedEdits =
          await repositories.messageSyncs.findPendingEditSyncsWithCompletedTranslation(staleBefore);
        if (strandedEdits.length > 0) {
          completedTranslationEditSyncsEnqueued = await repositories.outbox.enqueueMany(
            strandedEdits.map((sync) => ({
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
                incomingPostId: sync.incomingMessageId,
                destinationChannelId: sync.destinationId,
                translationId: sync.translationId,
                targetLanguage: sync.destination.targetLanguage,
                enqueuedAt: Date.now(),
              },
            })),
          );
        }

        // 4. Reclaim DELIVERING rows where worker crashed STRICTLY BEFORE external send started.
        // Phase 9 Section 5: keep the existing HELD credit reservation so the automatic retry reuses it.
        const reclaimedPreSend =
          await repositories.deliveries.reclaimStaleBeforeExternalSend(staleBefore);
        if (reclaimedPreSend.length > 0) {
          preSendDeliveriesReclaimed = reclaimedPreSend.length;
          await repositories.outbox.enqueueMany(
            reclaimedPreSend.map((delivery) => ({
              queue: OutboxQueue.DELIVERIES,
              jobName: JOB_NAMES.DELIVER_POST,
              jobId: `${buildDeliveryJobId(delivery.id)}__r${delivery.attemptCount}`,
              dedupeKey: `delivery-reclaim:${delivery.id}:${delivery.attemptCount}`,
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
                enqueuedAt: Date.now(),
              },
            })),
          );
        }

        // 5. Reconcile DELIVERING rows where worker crashed AFTER external send started.
        const stalePostSend = await repositories.deliveries.findStaleAfterExternalSend(staleBefore);
        for (const delivery of stalePostSend) {
          const cachedReceipt = await deliveryReceiptStore.get(delivery.id);
          if (cachedReceipt) {
            const deliveredAt = new Date(cachedReceipt.deliveredAt);
            // Commit idempotent credit capture BEFORE flipping delivery status to DELIVERED.
            const consumeOutcome = entitlementService
              ? await entitlementService.consumeDeliveryCredits({
                  userId: delivery.userId,
                  deliveryId: delivery.id,
                  description: `Reconciled confirmed delivery (${delivery.id})`,
                })
              : null;

            await repositories.deliveries.markDeliveredForUser({
              deliveryId: delivery.id,
              userId: delivery.userId,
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
              exemptAtDelivery: consumeOutcome?.ok
                ? consumeOutcome.exempted
                : delivery.exemptAtDelivery,
              deliveredAt,
            });

            // Also persist MessageSyncMapping so future edits continue working seamlessly.
            const [dest, incoming] = await Promise.all([
              repositories.destinations.findByIdForUser(delivery.destinationId, delivery.userId),
              repositories.incomingMessages.findByIdForUser(
                delivery.incomingMessageId,
                delivery.userId,
              ),
            ]);
            if (dest && incoming) {
              const meta = extractIncomingPayloadMetadata(incoming.payloadJson);
              const overflowIds =
                cachedReceipt.telegramDestinationMessageIds &&
                cachedReceipt.telegramDestinationMessageIds.length > 1
                  ? cachedReceipt.telegramDestinationMessageIds.slice(1)
                  : [];
              await repositories.messageSyncs.upsertMapping({
                userId: delivery.userId,
                sourceId: incoming.sourceId,
                incomingMessageId: incoming.id,
                deliveryId: delivery.id,
                destinationId: dest.id,
                sourceTelegramChannelId: incoming.telegramChannelId,
                sourceTelegramMessageId: incoming.telegramMessageId,
                sourceMediaGroupId: incoming.mediaGroupId,
                destinationTelegramChannelId: dest.telegramChannelId,
                destinationTelegramMessageId: cachedReceipt.telegramDestinationMessageId,
                destinationOverflowMessageIds: overflowIds,
                destinationMediaGroupId: cachedReceipt.destinationMediaGroupId ?? null,
                originalMessageType: incoming.messageType,
                lastSyncedMediaFileUniqueId: meta.media?.fileUniqueId ?? null,
                lastSyncedEditFingerprint: incoming.editFingerprint,
                lastSyncedEditVersion: incoming.editVersion,
                deliveredAt,
              });
            }

            await deliveryReceiptStore.clear(delivery.id);
            postSendReceiptsReconciled += 1;
            logger.info(
              {
                component: 'delivery-recovery',
                deliveryId: delivery.id,
                userId: delivery.userId,
                destinationId: delivery.destinationId,
                telegramDestinationMessageId: cachedReceipt.telegramDestinationMessageId,
                finalStatus: DeliveryStatus.DELIVERED,
              },
              'Reconciled crashed post-send delivery from cached Redis receipt without re-sending',
            );
            continue;
          }

          // Check existing MessageSyncMapping for safe reconciliation before escalating to UNCERTAIN.
          const existingMappings = await repositories.messageSyncs
            .listMappingsForIncomingMessage(delivery.incomingMessageId, delivery.userId)
            .catch(() => []);
          const existingMapping = existingMappings.find(
            (m) => m.destinationId === delivery.destinationId,
          );
          if (existingMapping) {
            const deliveredAt = existingMapping.deliveredAt;
            const mapConsumeOutcome = entitlementService
              ? await entitlementService.consumeDeliveryCredits({
                  userId: delivery.userId,
                  deliveryId: delivery.id,
                  description: `Reconciled confirmed delivery from sync mapping (${delivery.id})`,
                })
              : null;
            await repositories.deliveries.markDeliveredForUser({
              deliveryId: delivery.id,
              userId: delivery.userId,
              telegramDestinationMessageId: existingMapping.destinationTelegramMessageId,
              exemptAtDelivery: mapConsumeOutcome?.ok
                ? mapConsumeOutcome.exempted
                : delivery.exemptAtDelivery,
              deliveredAt,
            });
            postSendReceiptsReconciled += 1;
            continue;
          }

          // No receipt or sync mapping exists -> irreducible Telegram API uncertainty window.
          // Phase 9 Section 6: DO NOT release the HELD reservation immediately, DO NOT blindly resend,
          // and DO NOT charge a second credit. Hold until safe or operator reconciliation.
          await entitlementService
            ?.markDeliveryReservationUncertain({
              userId: delivery.userId,
              deliveryId: delivery.id,
              reason: 'CRASH_AFTER_EXTERNAL_SEND_STARTED_UNCERTAIN',
            })
            .catch(() => undefined);
          const reason =
            'Worker crashed after external Telegram send started and before a destination message_id was persisted; marked UNCERTAIN to prevent blind duplicate posting.';
          await repositories.deliveries.markUncertainForUser(delivery.id, delivery.userId, reason);
          const attempt = await repositories.deliveries.recordAttemptStarted({
            deliveryId: delivery.id,
            userId: delivery.userId,
            destinationId: delivery.destinationId,
            attemptNumber: Math.max(1, delivery.attemptCount),
            jobId: buildDeliveryJobId(delivery.id),
            attemptToken: delivery.attemptToken,
          });
          await repositories.deliveries.completeAttempt({
            attemptId: attempt.id,
            userId: delivery.userId,
            status: DeliveryAttemptStatus.AMBIGUOUS,
            errorCategory: 'ambiguous',
            errorCode: 'CRASH_AFTER_EXTERNAL_SEND_STARTED',
            errorMessage: reason,
          });
          await repositories.deadLetters.recordExhaustedJob({
            queue: OutboxQueue.DELIVERIES,
            jobName: JOB_NAMES.DELIVER_POST,
            jobId: buildDeliveryJobId(delivery.id),
            userId: delivery.userId,
            aggregateType: 'Delivery',
            aggregateId: delivery.id,
            payloadJson: {
              deliveryRecordId: delivery.id,
              userId: delivery.userId,
              incomingPostId: delivery.incomingMessageId,
              destinationChannelId: delivery.destinationId,
              externalSendStartedAt: delivery.externalSendStartedAt?.toISOString() ?? null,
            },
            errorMessage: reason,
            errorCode: 'CRASH_AFTER_EXTERNAL_SEND_STARTED',
            attemptsMade: delivery.attemptCount,
            maxAttempts: delivery.attemptCount,
          });
          postSendDeliveriesMarkedUncertain += 1;
          logger.error(
            {
              component: 'delivery-recovery',
              deliveryId: delivery.id,
              userId: delivery.userId,
              destinationId: delivery.destinationId,
              errorType: 'CRASH_AFTER_EXTERNAL_SEND_STARTED',
              errorCategory: 'ambiguous',
              finalStatus: DeliveryStatus.UNCERTAIN,
            },
            'Marked crashed post-send delivery UNCERTAIN for operator reconciliation',
          );
        }

        // 6. Reclaim orphaned SYNCING edit-sync jobs (safe to retry due to edit idempotency).
        const reclaimedEdits =
          await repositories.messageSyncs.reclaimStaleSyncingEdits(staleBefore);
        if (reclaimedEdits.length > 0) {
          staleSyncingEditsReclaimed = reclaimedEdits.length;
          await repositories.outbox.enqueueMany(
            reclaimedEdits.map((sync) => ({
              queue: OutboxQueue.DELIVERIES,
              jobName: JOB_NAMES.SYNC_EDITED_POST,
              jobId: `${buildEditSyncJobId(sync.id)}__r${sync.attemptCount}`,
              dedupeKey: `edit-sync-reclaim:${sync.id}:${sync.attemptCount}`,
              aggregateType: 'DeliveryEditSync',
              aggregateId: sync.id,
              userId: sync.userId,
              payloadJson: {
                deliveryRecordId: sync.deliveryId ?? sync.id,
                editSyncRecordId: sync.id,
                userId: sync.userId,
                incomingPostId: sync.incomingMessageId,
                destinationChannelId: sync.destinationId,
                translationId: sync.translationId,
                targetLanguage: sync.destination.targetLanguage,
                enqueuedAt: Date.now(),
              },
            })),
          );
        }

        const enqueuedWork =
          orphanedIncomingRequeued +
          completedTranslationDeliveriesEnqueued +
          completedTranslationEditSyncsEnqueued +
          preSendDeliveriesReclaimed +
          staleSyncingEditsReclaimed;

        if (enqueuedWork > 0) {
          notifyOutbox();
        }
      } catch (error) {
        logger.error(
          { component: 'delivery-recovery', err: sanitizeErrorForLog(error) },
          'Error during automatic pending-work recovery sweep',
        );
      }

      return {
        orphanedIncomingRequeued,
        completedTranslationDeliveriesEnqueued,
        completedTranslationEditSyncsEnqueued,
        preSendDeliveriesReclaimed,
        postSendReceiptsReconciled,
        postSendDeliveriesMarkedUncertain,
        staleSyncingEditsReclaimed,
      };
    },

    async reconcileUncertainAsDelivered(
      input: ReconcileUncertainAsDeliveredInput,
    ): Promise<Delivery> {
      const existing = await repositories.deliveries.findByIdForUser(
        input.deliveryId,
        input.userId,
      );
      if (!existing || existing.status !== DeliveryStatus.UNCERTAIN) {
        throw new NotFoundError(
          'Delivery is not in UNCERTAIN state for this user',
          'DELIVERY_NOT_UNCERTAIN',
        );
      }

      const deliveredAt = new Date();
      // Commit idempotent credit capture BEFORE flipping status to DELIVERED.
      const consumeOutcome = entitlementService
        ? await entitlementService.consumeDeliveryCredits({
            userId: input.userId,
            deliveryId: existing.id,
            description: `Operator-reconciled confirmed delivery (${existing.id})`,
          })
        : null;

      const updated = await repositories.deliveries.markDeliveredForUser({
        deliveryId: existing.id,
        userId: input.userId,
        telegramDestinationMessageId: input.telegramDestinationMessageId,
        exemptAtDelivery: consumeOutcome?.ok ? consumeOutcome.exempted : existing.exemptAtDelivery,
        deliveredAt,
      });

      const [dest, incoming] = await Promise.all([
        repositories.destinations.findByIdForUser(existing.destinationId, input.userId),
        repositories.incomingMessages.findByIdForUser(existing.incomingMessageId, input.userId),
      ]);

      if (dest && incoming) {
        const meta = extractIncomingPayloadMetadata(incoming.payloadJson);
        await repositories.messageSyncs.upsertMapping({
          userId: input.userId,
          sourceId: incoming.sourceId,
          incomingMessageId: incoming.id,
          deliveryId: existing.id,
          destinationId: dest.id,
          sourceTelegramChannelId: incoming.telegramChannelId,
          sourceTelegramMessageId: incoming.telegramMessageId,
          sourceMediaGroupId: incoming.mediaGroupId,
          destinationTelegramChannelId: dest.telegramChannelId,
          destinationTelegramMessageId: input.telegramDestinationMessageId,
          destinationOverflowMessageIds: [],
          destinationMediaGroupId: null,
          originalMessageType: incoming.messageType,
          lastSyncedMediaFileUniqueId: meta.media?.fileUniqueId ?? null,
          lastSyncedEditFingerprint: incoming.editFingerprint,
          lastSyncedEditVersion: incoming.editVersion,
          deliveredAt,
        });
      }

      await prisma.deadLetterJob.updateMany({
        where: {
          aggregateType: 'Delivery',
          aggregateId: existing.id,
          userId: input.userId,
          resolvedAt: null,
        },
        data: {
          resolvedAt: deliveredAt,
          resolutionNote:
            `Operator reconciled as DELIVERED (msg=${input.telegramDestinationMessageId}): ${input.note}`.slice(
              0,
              1_000,
            ),
        },
      });

      await deliveryReceiptStore.clear(existing.id);

      logger.info(
        {
          component: 'delivery-recovery',
          deliveryId: existing.id,
          userId: input.userId,
          destinationId: existing.destinationId,
          telegramMessageId: input.telegramDestinationMessageId,
          finalStatus: DeliveryStatus.DELIVERED,
        },
        'Operator reconciled UNCERTAIN delivery as DELIVERED',
      );

      return updated;
    },

    async reconcileUncertainAsFailed(input: ReconcileUncertainAsFailedInput): Promise<Delivery> {
      const existing = await repositories.deliveries.findByIdForUser(
        input.deliveryId,
        input.userId,
      );
      if (!existing || existing.status !== DeliveryStatus.UNCERTAIN) {
        throw new NotFoundError(
          'Delivery is not in UNCERTAIN state for this user',
          'DELIVERY_NOT_UNCERTAIN',
        );
      }

      const resolvedAt = new Date();
      const updated = await repositories.deliveries.markFailureForUser({
        deliveryId: existing.id,
        userId: input.userId,
        status: 'FAILED',
        lastError: `Operator confirmed unsent and closed as FAILED: ${input.note}`.slice(0, 1_000),
      });

      await entitlementService?.releaseDeliveryCreditReservation({
        userId: input.userId,
        deliveryId: existing.id,
        reason: `OPERATOR_RECONCILED_FAILED: ${input.note}`.slice(0, 250),
      });

      await prisma.deadLetterJob.updateMany({
        where: {
          aggregateType: 'Delivery',
          aggregateId: existing.id,
          userId: input.userId,
          resolvedAt: null,
        },
        data: {
          resolvedAt,
          resolutionNote:
            `Operator reconciled UNCERTAIN -> FAILED (reservation released): ${input.note}`.slice(
              0,
              1_000,
            ),
        },
      });

      await deliveryReceiptStore.clear(existing.id);

      logger.info(
        {
          component: 'delivery-recovery',
          deliveryId: existing.id,
          userId: input.userId,
          destinationId: existing.destinationId,
          finalStatus: DeliveryStatus.FAILED,
        },
        'Operator reconciled UNCERTAIN delivery as FAILED and released credit reservation',
      );

      return updated;
    },

    async reconcileUncertainForRetry(input: ReconcileUncertainForRetryInput): Promise<Delivery> {
      const updated = await repositories.deliveries.reconcileUncertainToPendingForUser(
        input.deliveryId,
        input.userId,
        `Operator verified unsent and requested retry: ${input.note}`,
      );

      const dest = await repositories.destinations.findByIdForUser(
        updated.destinationId,
        input.userId,
      );
      if (!dest) {
        throw new NotFoundError('Destination not found for user', 'DESTINATION_NOT_FOUND');
      }

      const retrySeq = Date.now();
      await repositories.outbox.enqueueMany([
        {
          queue: OutboxQueue.DELIVERIES,
          jobName: JOB_NAMES.DELIVER_POST,
          jobId: `${buildDeliveryJobId(updated.id)}__op_${retrySeq}`,
          dedupeKey: `delivery-op-retry:${updated.id}:${retrySeq}`,
          aggregateType: 'Delivery',
          aggregateId: updated.id,
          userId: updated.userId,
          payloadJson: {
            deliveryRecordId: updated.id,
            userId: updated.userId,
            incomingPostId: updated.incomingMessageId,
            ...(updated.incomingMediaGroupId
              ? { incomingMediaGroupId: updated.incomingMediaGroupId }
              : {}),
            destinationChannelId: updated.destinationId,
            translationId: updated.translationId,
            targetLanguage: dest.targetLanguage,
            enqueuedAt: retrySeq,
          },
        },
      ]);

      await prisma.deadLetterJob.updateMany({
        where: {
          aggregateType: 'Delivery',
          aggregateId: updated.id,
          userId: input.userId,
          resolvedAt: null,
        },
        data: {
          resolvedAt: new Date(),
          resolutionNote: `Operator reconciled UNCERTAIN -> retry: ${input.note}`.slice(0, 1_000),
        },
      });

      notifyOutbox();

      logger.info(
        {
          component: 'delivery-recovery',
          deliveryId: updated.id,
          userId: input.userId,
          destinationId: updated.destinationId,
          finalStatus: DeliveryStatus.PENDING,
        },
        'Operator reconciled UNCERTAIN delivery for controlled retry',
      );

      return updated;
    },
  };
}
