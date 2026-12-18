import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import { OutboxQueue, type OutboxEvent } from '../../generated/prisma/client.js';
import { interleaveByKey, mapWithConcurrency } from '../../performance/concurrency.js';
import type { DeadLetterRepository } from '../../repositories/dead-letter.repository.js';
import type { DeliveryRepository } from '../../repositories/delivery.repository.js';
import type { IncomingMessageRepository } from '../../repositories/incoming-message.repository.js';
import type { MessageSyncRepository } from '../../repositories/message-sync.repository.js';
import type { OutboxRepository } from '../../repositories/outbox.repository.js';
import { classifyFailure } from '../../reliability/error-classifier.js';
import type { DeliveryRecoveryService } from '../../reliability/recovery.service.js';
import type { DeliveryReceiptStore } from '../../services/distribution/delivery-receipt.store.js';
import type { LifecycleService } from '../../types/index.js';
import { sanitizeErrorForLog } from '../../utils/redact.js';
import {
  JOB_NAMES,
  buildDeliveryJobId,
  deliveryJobDataSchema,
  incomingPostJobDataSchema,
  translationJobDataSchema,
  userDistributionJobDataSchema,
} from '../jobs/job-types.js';
import type { QueueRegistry } from '../queues/index.js';

export interface OutboxDispatchCycleResult {
  readonly claimed: number;
  readonly dispatched: number;
  readonly failed: number;
  readonly deadLettered: number;
}

export interface OutboxReconcileResult {
  readonly completedTranslationDeliveriesEnqueued: number;
  readonly preSendDeliveriesReclaimed: number;
  readonly postSendReceiptsReconciled: number;
  readonly postSendDeliveriesMarkedUncertain: number;
}

export interface OutboxDispatcher extends LifecycleService {
  readonly workerId: string;
  nudge(): void;
  dispatchPendingOnce(): Promise<OutboxDispatchCycleResult>;
  reconcileOnce(): Promise<OutboxReconcileResult>;
}

export interface CreateOutboxDispatcherOptions {
  readonly outboxRepository: OutboxRepository;
  readonly deadLetterRepository: DeadLetterRepository;
  readonly incomingMessageRepository: IncomingMessageRepository;
  readonly deliveryRepository: DeliveryRepository;
  readonly messageSyncRepository?: MessageSyncRepository;
  readonly recoveryService?: DeliveryRecoveryService;
  readonly deliveryReceiptStore: DeliveryReceiptStore;
  readonly queueRegistry: QueueRegistry;
  readonly logger: Logger;
  readonly workerId?: string;
  readonly pollIntervalMs?: number;
  readonly batchSize?: number;
  readonly dispatchConcurrency?: number;
  readonly leaseDurationMs?: number;
  readonly reconcileIntervalMs?: number;
  readonly staleDeliveryThresholdMs?: number;
  readonly baseRetryDelayMs?: number;
  readonly maxRetryDelayMs?: number;
}

const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_BATCH_SIZE = 50;
const DEFAULT_DISPATCH_CONCURRENCY = 16;
const DEFAULT_LEASE_DURATION_MS = 30_000;
const DEFAULT_RECONCILE_INTERVAL_MS = 15_000;
const DEFAULT_STALE_DELIVERY_THRESHOLD_MS = 60_000;
const DEFAULT_BASE_RETRY_DELAY_MS = 500;
const DEFAULT_MAX_RETRY_DELAY_MS = 30_000;

export function computeOutboxBackoffMs(
  attemptNumber: number,
  baseDelayMs = DEFAULT_BASE_RETRY_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_RETRY_DELAY_MS,
  randomValue = Math.random(),
): number {
  const exponent = Math.min(Math.max(attemptNumber - 1, 0), 8);
  const exponential = Math.min(baseDelayMs * 2 ** exponent, maxDelayMs);
  // +/- 25% jitter spreads out simultaneous retries when Redis recovers.
  const jitterFactor = 0.75 + Math.min(Math.max(randomValue, 0), 1) * 0.5;
  return Math.max(50, Math.round(exponential * jitterFactor));
}

/**
 * Durable Transactional Outbox Dispatcher.
 *
 * PostgreSQL commit and Redis queue insertion are NOT a distributed atomic transaction.
 * Instead, domain state + OutboxEvent rows commit together in PostgreSQL; this dispatcher
 * claims pending rows via `FOR UPDATE SKIP LOCKED`, publishes them to BullMQ with
 * deterministic job IDs, and marks them DISPATCHED ONLY AFTER Redis publication succeeds.
 */
export function createOutboxDispatcher(options: CreateOutboxDispatcherOptions): OutboxDispatcher {
  const {
    outboxRepository,
    deadLetterRepository,
    incomingMessageRepository,
    deliveryRepository,
    messageSyncRepository,
    recoveryService,
    deliveryReceiptStore,
    queueRegistry,
    logger,
  } = options;

  const workerId = options.workerId ?? `outbox-${randomUUID().slice(0, 8)}`;
  const pollIntervalMs = Math.max(25, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);
  const dispatchConcurrency = Math.max(
    1,
    options.dispatchConcurrency ?? DEFAULT_DISPATCH_CONCURRENCY,
  );
  const leaseDurationMs = Math.max(1_000, options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS);
  const reconcileIntervalMs = Math.max(
    100,
    options.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS,
  );
  const staleDeliveryThresholdMs = Math.max(
    500,
    options.staleDeliveryThresholdMs ?? DEFAULT_STALE_DELIVERY_THRESHOLD_MS,
  );
  const baseRetryDelayMs = options.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;

  let running = false;
  let pollTimer: NodeJS.Timeout | null = null;
  let reconcileTimer: NodeJS.Timeout | null = null;
  let activeDispatchPromise: Promise<OutboxDispatchCycleResult> | null = null;
  let activeReconcilePromise: Promise<OutboxReconcileResult> | null = null;
  let pendingNudge = false;

  const publishEventToBullMQ = async (event: OutboxEvent): Promise<void> => {
    switch (event.queue) {
      case OutboxQueue.INCOMING_POSTS: {
        const parsed = incomingPostJobDataSchema.parse(event.payloadJson);
        await queueRegistry.enqueueIncomingPost(
          {
            incomingPostId: parsed.incomingPostId,
            telegramChatId: parsed.telegramChatId,
            telegramMessageId: parsed.telegramMessageId,
            isEdited: parsed.isEdited,
            receivedAt: parsed.receivedAt,
            enqueuedAt: parsed.enqueuedAt,
            ...(parsed.incomingMediaGroupId
              ? { incomingMediaGroupId: parsed.incomingMediaGroupId }
              : {}),
            ...(parsed.mediaGroupId ? { mediaGroupId: parsed.mediaGroupId } : {}),
            ...(parsed.userId ? { userId: parsed.userId } : {}),
            ...(parsed.sourceId ? { sourceId: parsed.sourceId } : {}),
            ...(parsed.telegramUpdateId ? { telegramUpdateId: parsed.telegramUpdateId } : {}),
            ...(parsed.editFingerprint ? { editFingerprint: parsed.editFingerprint } : {}),
            ...(parsed.editVersion !== undefined ? { editVersion: parsed.editVersion } : {}),
          },
          { jobId: event.jobId },
        );
        return;
      }

      case OutboxQueue.USER_DISTRIBUTION: {
        const parsed = userDistributionJobDataSchema.parse(event.payloadJson);
        await queueRegistry.enqueueUserDistribution(
          {
            incomingPostId: parsed.incomingPostId,
            userId: parsed.userId,
            sourceId: parsed.sourceId,
            telegramChatId: parsed.telegramChatId,
            telegramMessageId: parsed.telegramMessageId,
            isEdited: parsed.isEdited,
            enqueuedAt: parsed.enqueuedAt,
            ...(parsed.incomingMediaGroupId
              ? { incomingMediaGroupId: parsed.incomingMediaGroupId }
              : {}),
            ...(parsed.mediaGroupId ? { mediaGroupId: parsed.mediaGroupId } : {}),
            ...(parsed.telegramUpdateId ? { telegramUpdateId: parsed.telegramUpdateId } : {}),
            ...(parsed.editFingerprint ? { editFingerprint: parsed.editFingerprint } : {}),
            ...(parsed.editVersion !== undefined ? { editVersion: parsed.editVersion } : {}),
          },
          { jobId: event.jobId },
        );
        return;
      }

      case OutboxQueue.TRANSLATIONS: {
        const parsed = translationJobDataSchema.parse(event.payloadJson);
        await queueRegistry.enqueueTranslation(
          {
            incomingPostId: parsed.incomingPostId,
            targetLanguage: parsed.targetLanguage,
            profileHash: parsed.profileHash,
            provider: parsed.provider,
            enqueuedAt: parsed.enqueuedAt,
            ...(parsed.translationId ? { translationId: parsed.translationId } : {}),
            ...(parsed.contentFingerprint ? { contentFingerprint: parsed.contentFingerprint } : {}),
          },
          { jobId: event.jobId },
        );
        return;
      }

      case OutboxQueue.DELIVERIES: {
        const parsed = deliveryJobDataSchema.parse(event.payloadJson);
        await queueRegistry.enqueueDelivery(
          {
            deliveryRecordId: parsed.deliveryRecordId,
            userId: parsed.userId,
            incomingPostId: parsed.incomingPostId,
            destinationChannelId: parsed.destinationChannelId,
            targetLanguage: parsed.targetLanguage,
            enqueuedAt: parsed.enqueuedAt,
            ...(parsed.editSyncRecordId ? { editSyncRecordId: parsed.editSyncRecordId } : {}),
            ...(parsed.incomingMediaGroupId
              ? { incomingMediaGroupId: parsed.incomingMediaGroupId }
              : {}),
            ...(parsed.translationId !== undefined ? { translationId: parsed.translationId } : {}),
          },
          { jobId: event.jobId },
        );
      }
    }
  };

  const markAggregatesQueuedBatchBestEffort = async (
    dispatchedEvents: readonly OutboxEvent[],
  ): Promise<void> => {
    const incomingIds: string[] = [];
    const deliveryIds: string[] = [];
    const editSyncIds: string[] = [];

    for (const event of dispatchedEvents) {
      if (event.queue === OutboxQueue.INCOMING_POSTS && event.aggregateType === 'IncomingMessage') {
        incomingIds.push(event.aggregateId);
      } else if (event.queue === OutboxQueue.DELIVERIES) {
        if (event.aggregateType === 'DeliveryEditSync') {
          editSyncIds.push(event.aggregateId);
        } else {
          deliveryIds.push(event.aggregateId);
        }
      }
    }

    try {
      await Promise.all([
        incomingIds.length > 0
          ? incomingMessageRepository.markQueuedBatchIfReceived(incomingIds)
          : Promise.resolve(0),
        deliveryIds.length > 0
          ? deliveryRepository.markQueuedBatchIfPending(deliveryIds)
          : Promise.resolve(0),
        editSyncIds.length > 0 && messageSyncRepository
          ? messageSyncRepository.markEditSyncQueuedBatch(editSyncIds)
          : Promise.resolve(0),
      ]);
    } catch (error) {
      logger.debug(
        {
          component: 'outbox-dispatcher',
          workerId,
          err: sanitizeErrorForLog(error),
        },
        'Non-fatal error updating aggregate QUEUED state after outbox dispatch',
      );
    }
  };

  const runDispatchCycle = async (): Promise<OutboxDispatchCycleResult> => {
    let claimed: OutboxEvent[];
    try {
      claimed = await outboxRepository.claimBatch({
        workerId,
        batchSize,
        leaseDurationMs,
      });
    } catch (error) {
      logger.error(
        { component: 'outbox-dispatcher', workerId, err: sanitizeErrorForLog(error) },
        'Failed to claim outbox batch from PostgreSQL; will retry on next poll',
      );
      return { claimed: 0, dispatched: 0, failed: 0, deadLettered: 0 };
    }

    if (claimed.length === 0) {
      return { claimed: 0, dispatched: 0, failed: 0, deadLettered: 0 };
    }

    const fairOrdered = interleaveByKey(claimed, (event) => event.userId);
    const publishedEvents: OutboxEvent[] = [];
    let failed = 0;
    let deadLettered = 0;

    await mapWithConcurrency(fairOrdered, dispatchConcurrency, async (event) => {
      try {
        // Publish to Redis/BullMQ FIRST; mark DISPATCHED ONLY AFTER publication succeeds.
        await publishEventToBullMQ(event);
        publishedEvents.push(event);
      } catch (error) {
        failed += 1;
        const sanitized = sanitizeErrorForLog(error);
        const classified = classifyFailure(error, 'redis');
        const backoffMs = computeOutboxBackoffMs(event.attempts, baseRetryDelayMs, maxRetryDelayMs);
        const nextAttemptAt = new Date(Date.now() + backoffMs);

        logger.warn(
          {
            component: 'outbox-dispatcher',
            workerId,
            eventId: event.id,
            queue: event.queue,
            jobId: event.jobId,
            attemptNumber: event.attempts,
            attempts: event.attempts,
            maxAttempts: event.maxAttempts,
            errorType: classified.errorType,
            errorCategory: classified.category,
            retryDelayMs: backoffMs,
            nextRetryAt: nextAttemptAt.toISOString(),
            finalStatus:
              !classified.retryable || event.attempts >= event.maxAttempts
                ? 'DEAD_LETTER'
                : 'PENDING',
            err: sanitized,
          },
          'Failed to publish outbox event to BullMQ; scheduling jittered retry',
        );

        try {
          const failureResult = await outboxRepository.markAttemptFailed({
            eventId: event.id,
            errorMessage: sanitized.message,
            nextAttemptAt,
            ...(classified.retryable ? {} : { forceDeadLetter: true }),
          });

          if (failureResult.deadLettered) {
            deadLettered += 1;
            await deadLetterRepository.recordExhaustedJob({
              queue: event.queue,
              jobName: event.jobName,
              jobId: event.jobId,
              userId: event.userId,
              aggregateType: event.aggregateType,
              aggregateId: event.aggregateId,
              payloadJson: event.payloadJson as object,
              errorMessage: `Outbox dispatch exhausted: ${sanitized.message}`,
              errorCode: 'OUTBOX_DISPATCH_EXHAUSTED',
              attemptsMade: event.attempts,
              maxAttempts: event.maxAttempts,
            });
          }
        } catch (markError) {
          logger.error(
            {
              component: 'outbox-dispatcher',
              workerId,
              eventId: event.id,
              err: sanitizeErrorForLog(markError),
            },
            'Failed to persist outbox failure backoff; lease expiry will recover event',
          );
        }
      }
    });

    let dispatched = 0;
    if (publishedEvents.length > 0) {
      await Promise.all([
        outboxRepository.markDispatchedBatch(publishedEvents.map((event) => event.id)),
        markAggregatesQueuedBatchBestEffort(publishedEvents),
      ]);
      dispatched = publishedEvents.length;
    }

    logger.debug(
      { component: 'outbox-dispatcher', workerId, claimed: claimed.length, dispatched, failed },
      'Completed outbox dispatch cycle',
    );

    return { claimed: claimed.length, dispatched, failed, deadLettered };
  };

  const dispatchPendingOnce = async (): Promise<OutboxDispatchCycleResult> => {
    if (activeDispatchPromise) {
      pendingNudge = true;
      return activeDispatchPromise;
    }

    const promise = (async () => {
      let totalClaimed = 0;
      let totalDispatched = 0;
      let totalFailed = 0;
      let totalDeadLettered = 0;

      do {
        pendingNudge = false;
        const cycle = await runDispatchCycle();
        totalClaimed += cycle.claimed;
        totalDispatched += cycle.dispatched;
        totalFailed += cycle.failed;
        totalDeadLettered += cycle.deadLettered;

        // If a full batch succeeded cleanly, immediately drain any remaining queued rows.
        if (cycle.claimed >= batchSize && cycle.failed === 0 && running) {
          pendingNudge = true;
        }
      } while (pendingNudge && running);

      return {
        claimed: totalClaimed,
        dispatched: totalDispatched,
        failed: totalFailed,
        deadLettered: totalDeadLettered,
      };
    })();

    activeDispatchPromise = promise;
    try {
      return await promise;
    } finally {
      activeDispatchPromise = null;
    }
  };

  const runReconcileCycle = async (): Promise<OutboxReconcileResult> => {
    if (recoveryService) {
      const sweep = await recoveryService.recoverPendingWorkOnce(staleDeliveryThresholdMs);
      return {
        completedTranslationDeliveriesEnqueued: sweep.completedTranslationDeliveriesEnqueued,
        preSendDeliveriesReclaimed: sweep.preSendDeliveriesReclaimed,
        postSendReceiptsReconciled: sweep.postSendReceiptsReconciled,
        postSendDeliveriesMarkedUncertain: sweep.postSendDeliveriesMarkedUncertain,
      };
    }

    const staleBefore = new Date(Date.now() - staleDeliveryThresholdMs);
    let completedTranslationDeliveriesEnqueued = 0;
    let preSendDeliveriesReclaimed = 0;
    let postSendReceiptsReconciled = 0;
    let postSendDeliveriesMarkedUncertain = 0;

    try {
      // 1. Repair any stale PENDING deliveries whose translation already completed.
      const strandedDeliveries =
        await deliveryRepository.findPendingWithCompletedTranslation(staleBefore);
      if (strandedDeliveries.length > 0) {
        completedTranslationDeliveriesEnqueued = await outboxRepository.enqueueMany(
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

      // 2. Reclaim DELIVERING rows where worker crashed BEFORE external send started (safe retry).
      const reclaimedPreSend = await deliveryRepository.reclaimStaleBeforeExternalSend(staleBefore);
      if (reclaimedPreSend.length > 0) {
        preSendDeliveriesReclaimed = reclaimedPreSend.length;
        await outboxRepository.enqueueMany(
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

      // 3. Reconcile DELIVERING rows where worker crashed AFTER external send started.
      const stalePostSend = await deliveryRepository.findStaleAfterExternalSend(staleBefore);
      for (const delivery of stalePostSend) {
        const cachedReceipt = await deliveryReceiptStore.get(delivery.id);
        if (cachedReceipt) {
          await deliveryRepository.markDeliveredForUser({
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
            deliveredAt: new Date(cachedReceipt.deliveredAt),
          });
          await deliveryReceiptStore.clear(delivery.id);
          postSendReceiptsReconciled += 1;
          logger.info(
            {
              component: 'outbox-dispatcher',
              workerId,
              deliveryId: delivery.id,
              telegramDestinationMessageId: cachedReceipt.telegramDestinationMessageId,
            },
            'Reconciled crashed post-send delivery from cached receipt without re-sending',
          );
          continue;
        }

        // No receipt exists anywhere -> irreducible Telegram API uncertainty window.
        const reason =
          'Worker crashed after external Telegram send started and before a destination message_id was persisted; marked UNCERTAIN to prevent blind duplicate posting.';
        await deliveryRepository.markUncertainForUser(delivery.id, delivery.userId, reason);
        await deadLetterRepository.recordExhaustedJob({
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
            component: 'outbox-dispatcher',
            workerId,
            deliveryId: delivery.id,
            userId: delivery.userId,
          },
          'Marked crashed in-flight delivery as UNCERTAIN for operator reconciliation',
        );
      }
    } catch (error) {
      logger.error(
        { component: 'outbox-dispatcher', workerId, err: sanitizeErrorForLog(error) },
        'Error during outbox/delivery crash reconciliation sweep',
      );
    }

    return {
      completedTranslationDeliveriesEnqueued,
      preSendDeliveriesReclaimed,
      postSendReceiptsReconciled,
      postSendDeliveriesMarkedUncertain,
    };
  };

  const reconcileOnce = async (): Promise<OutboxReconcileResult> => {
    if (activeReconcilePromise) {
      return activeReconcilePromise;
    }

    const promise = runReconcileCycle();
    activeReconcilePromise = promise;
    try {
      return await promise;
    } finally {
      activeReconcilePromise = null;
    }
  };

  const scheduleNextPoll = (): void => {
    if (!running) {
      return;
    }
    pollTimer = setTimeout(() => {
      void dispatchPendingOnce().finally(() => {
        scheduleNextPoll();
      });
    }, pollIntervalMs);
    pollTimer.unref();
  };

  const scheduleNextReconcile = (): void => {
    if (!running) {
      return;
    }
    reconcileTimer = setTimeout(() => {
      void reconcileOnce().finally(() => {
        scheduleNextReconcile();
      });
    }, reconcileIntervalMs);
    reconcileTimer.unref();
  };

  return {
    name: 'outbox-dispatcher',
    workerId,

    nudge(): void {
      if (!running) {
        return;
      }
      void dispatchPendingOnce();
    },

    dispatchPendingOnce,
    reconcileOnce,

    start(): Promise<void> {
      if (running) {
        return Promise.resolve();
      }
      running = true;
      logger.info(
        { component: 'outbox-dispatcher', workerId, pollIntervalMs, batchSize, leaseDurationMs },
        'Starting durable outbox dispatcher',
      );
      // Kick off an immediate crash-recovery drain and stale-work reconciliation on startup
      // without blocking startup if Redis or DB temporarily blips.
      void dispatchPendingOnce();
      void reconcileOnce();
      scheduleNextPoll();
      scheduleNextReconcile();
      return Promise.resolve();
    },

    async stop(): Promise<void> {
      if (!running) {
        return;
      }
      running = false;
      pendingNudge = false;

      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      if (reconcileTimer) {
        clearTimeout(reconcileTimer);
        reconcileTimer = null;
      }

      await Promise.allSettled([
        activeDispatchPromise ?? Promise.resolve(),
        activeReconcilePromise ?? Promise.resolve(),
      ]);

      logger.info(
        { component: 'outbox-dispatcher', workerId },
        'Stopped durable outbox dispatcher',
      );
    },
  };
}
