import { DelayedError, type RateLimiterOptions } from 'bullmq';
import type { Logger } from 'pino';
import type { EditFailureFallbackPolicy, TranslationFailurePolicy } from '../../config/env.js';
import type { EditSyncStageExecutor, TelegramRateLimiter } from '../../distribution/index.js';
import {
  EditSyncStatus,
  IncomingMessageStatus,
  MediaGroupStatus,
  OutboxQueue,
  TranslationStatus,
  type PrismaClient,
} from '../../generated/prisma/client.js';
import type { RedisConnectionManager } from '../../queue/connection.js';
import {
  QUEUE_NAMES,
  deliveryJobDataSchema,
  incomingPostJobDataSchema,
  translationJobDataSchema,
  userDistributionJobDataSchema,
  type DeliveryJobData,
  type DeliveryJobResult,
  type IncomingPostJobData,
  type IncomingPostJobResult,
  type QueueName,
  type TranslationJobData,
  type TranslationJobResult,
  type UserDistributionJobData,
  type UserDistributionJobResult,
} from '../../queue/jobs/job-types.js';
import {
  createOutboxDispatcher,
  type OutboxDispatcher,
} from '../../queue/outbox/outbox-dispatcher.js';
import {
  createQueueRegistry,
  type QueueDepthSnapshot,
  type QueueRegistry,
} from '../../queue/queues/index.js';
import { QUEUE_POLICIES } from '../../queue/queues/queue-config.js';
import type { PerformanceMetricsCollector } from '../../performance/metrics.js';
import type { EntitlementService } from '../../services/billing/entitlement.service.js';
import type { OutboxMetricsSnapshot, Repositories } from '../../repositories/index.js';
import {
  TranslationRateLimitedSignal,
  createDeliveryRecoveryService,
  createProviderCooldownCoordinator,
  type DeliveryRecoveryService,
  type OperationalAlertMonitor,
  type ProviderCooldownCoordinator,
} from '../../reliability/index.js';
import {
  createRedisDeliveryReceiptStore,
  type DeliveryReceiptStore,
} from '../../services/distribution/delivery-receipt.store.js';
import {
  DeliveryRateLimitedSignal,
  createPipelineStageService,
  type DeliveryStageExecutor,
  type PipelineStageService,
  type TranslationStageExecutor,
} from '../../services/distribution/pipeline-stages.service.js';
import type { TranslationMetricsSnapshot, TranslationService } from '../../translation/index.js';
import type { LifecycleService } from '../../types/index.js';
import { sanitizeErrorForLog } from '../../utils/redact.js';
import {
  createManagedWorker,
  createWorkerRegistry,
  type TerminalJobFailureInfo,
  type WorkerOperationalStats,
  type WorkerRegistry,
} from '../index.js';

export interface PipelineConcurrencyConfig {
  readonly incomingPosts?: number;
  readonly userDistribution?: number;
  readonly translations?: number;
  readonly deliveries?: number;
}

export interface PipelineOperationalSnapshot {
  readonly queues: Record<QueueName, QueueDepthSnapshot>;
  readonly workers: readonly WorkerOperationalStats[];
  readonly outbox: OutboxMetricsSnapshot;
  readonly unresolvedDeadLetters: Record<OutboxQueue, number>;
  readonly translationMetrics?: TranslationMetricsSnapshot;
}

export interface PipelineOrchestrator extends LifecycleService {
  readonly queueRegistry: QueueRegistry;
  readonly workerRegistry: WorkerRegistry;
  readonly outboxDispatcher: OutboxDispatcher;
  readonly stages: PipelineStageService;
  readonly deliveryReceiptStore: DeliveryReceiptStore;
  readonly recoveryService: DeliveryRecoveryService;
  readonly providerCooldown: ProviderCooldownCoordinator;
  getOperationalSnapshot(): Promise<PipelineOperationalSnapshot>;
}

export interface CreatePipelineOrchestratorOptions {
  readonly prisma: PrismaClient;
  readonly repositories: Repositories;
  readonly redisManager: RedisConnectionManager;
  readonly logger: Logger;
  readonly queuePrefix?: string;
  readonly concurrency?: PipelineConcurrencyConfig;
  readonly outboxPollIntervalMs?: number;
  readonly outboxBatchSize?: number;
  readonly outboxDispatchConcurrency?: number;
  readonly outboxLeaseDurationMs?: number;
  readonly outboxReconcileIntervalMs?: number;
  readonly staleDeliveryThresholdMs?: number;
  readonly translationService?: TranslationService;
  readonly translationExecutor?: TranslationStageExecutor;
  readonly translationFailurePolicy?: TranslationFailurePolicy;
  readonly deliveryExecutor?: DeliveryStageExecutor;
  readonly editExecutor?: EditSyncStageExecutor;
  readonly editFailureFallbackPolicy?: EditFailureFallbackPolicy;
  readonly editResendAfterFailureEnabled?: boolean;
  readonly editDeleteResendMaxAgeHours?: number;
  readonly deliveryReceiptStore?: DeliveryReceiptStore;
  readonly rateLimiter?: TelegramRateLimiter;
  readonly providerCooldown?: ProviderCooldownCoordinator;
  readonly alertMonitor?: Pick<
    OperationalAlertMonitor,
    'recordTranslationOutcome' | 'recordDeliveryOutcome'
  >;
  readonly performanceMetrics?: PerformanceMetricsCollector;
  readonly entitlementService?: EntitlementService;
  readonly deliveryGlobalLimiter?: RateLimiterOptions;
  readonly maxRateLimitAttempts?: number;
}

function mapQueueNameToOutboxQueue(queueName: string): OutboxQueue {
  switch (queueName) {
    case QUEUE_NAMES.INCOMING_POSTS:
      return OutboxQueue.INCOMING_POSTS;
    case QUEUE_NAMES.USER_DISTRIBUTION:
      return OutboxQueue.USER_DISTRIBUTION;
    case QUEUE_NAMES.TRANSLATIONS:
      return OutboxQueue.TRANSLATIONS;
    default:
      return OutboxQueue.DELIVERIES;
  }
}

export function createPipelineOrchestrator(
  options: CreatePipelineOrchestratorOptions,
): PipelineOrchestrator {
  const { prisma, repositories, redisManager, logger } = options;

  const queueRegistry = createQueueRegistry(redisManager, logger, {
    ...(options.queuePrefix ? { prefix: options.queuePrefix } : {}),
  });

  const deliveryReceiptStore =
    options.deliveryReceiptStore ??
    createRedisDeliveryReceiptStore(redisManager, logger, {
      ...(options.queuePrefix ? { prefix: `${options.queuePrefix}:delivery-receipt:` } : {}),
    });

  const providerCooldown =
    options.providerCooldown ??
    createProviderCooldownCoordinator({
      redisManager,
      logger,
      ...(options.queuePrefix ? { prefix: `${options.queuePrefix}:provider-cooldown:` } : {}),
    });

  const outboxDispatcherRef: { current: OutboxDispatcher | undefined } = { current: undefined };

  const recoveryService = createDeliveryRecoveryService({
    prisma,
    repositories,
    deliveryReceiptStore,
    ...(options.entitlementService ? { entitlementService: options.entitlementService } : {}),
    logger,
    ...(options.staleDeliveryThresholdMs !== undefined
      ? { staleThresholdMs: options.staleDeliveryThresholdMs }
      : {}),
    ...(options.outboxLeaseDurationMs !== undefined
      ? { outboxLeaseDurationMs: options.outboxLeaseDurationMs }
      : {}),
    onOutboxEnqueued: () => {
      outboxDispatcherRef.current?.nudge();
    },
  });

  const outboxDispatcher = createOutboxDispatcher({
    outboxRepository: repositories.outbox,
    deadLetterRepository: repositories.deadLetters,
    incomingMessageRepository: repositories.incomingMessages,
    deliveryRepository: repositories.deliveries,
    messageSyncRepository: repositories.messageSyncs,
    recoveryService,
    deliveryReceiptStore,
    queueRegistry,
    logger,
    ...(options.outboxPollIntervalMs !== undefined
      ? { pollIntervalMs: options.outboxPollIntervalMs }
      : {}),
    ...(options.outboxBatchSize !== undefined ? { batchSize: options.outboxBatchSize } : {}),
    ...(options.outboxDispatchConcurrency !== undefined
      ? { dispatchConcurrency: options.outboxDispatchConcurrency }
      : {}),
    ...(options.outboxLeaseDurationMs !== undefined
      ? { leaseDurationMs: options.outboxLeaseDurationMs }
      : {}),
    ...(options.outboxReconcileIntervalMs !== undefined
      ? { reconcileIntervalMs: options.outboxReconcileIntervalMs }
      : {}),
    ...(options.staleDeliveryThresholdMs !== undefined
      ? { staleDeliveryThresholdMs: options.staleDeliveryThresholdMs }
      : {}),
  });
  outboxDispatcherRef.current = outboxDispatcher;

  const effectiveTranslationExecutor = options.translationExecutor ?? options.translationService;

  const stages = createPipelineStageService({
    prisma,
    repositories,
    deliveryReceiptStore,
    logger,
    providerCooldown,
    ...(options.alertMonitor ? { alertMonitor: options.alertMonitor } : {}),
    ...(options.performanceMetrics ? { performanceMetrics: options.performanceMetrics } : {}),
    ...(options.entitlementService ? { entitlementService: options.entitlementService } : {}),
    ...(effectiveTranslationExecutor ? { translationExecutor: effectiveTranslationExecutor } : {}),
    ...(options.translationFailurePolicy
      ? { translationFailurePolicy: options.translationFailurePolicy }
      : {}),
    ...(options.deliveryExecutor ? { deliveryExecutor: options.deliveryExecutor } : {}),
    ...(options.editExecutor ? { editExecutor: options.editExecutor } : {}),
    ...(options.editFailureFallbackPolicy
      ? { editFailureFallbackPolicy: options.editFailureFallbackPolicy }
      : {}),
    ...(options.editResendAfterFailureEnabled !== undefined
      ? { editResendAfterFailureEnabled: options.editResendAfterFailureEnabled }
      : {}),
    ...(options.editDeleteResendMaxAgeHours !== undefined
      ? { editDeleteResendMaxAgeHours: options.editDeleteResendMaxAgeHours }
      : {}),
    ...(options.rateLimiter ? { rateLimiter: options.rateLimiter } : {}),
    ...(options.maxRateLimitAttempts !== undefined
      ? { maxRateLimitAttempts: options.maxRateLimitAttempts }
      : {}),
    onOutboxEnqueued: () => {
      outboxDispatcher.nudge();
    },
  });

  const recordTerminalDeadLetter = async <TData extends object>(
    info: TerminalJobFailureInfo<TData>,
    meta: {
      readonly userId?: string | null;
      readonly aggregateType?: string;
      readonly aggregateId?: string;
    },
  ): Promise<void> => {
    const sanitized = sanitizeErrorForLog(info.error);
    await repositories.deadLetters.recordExhaustedJob({
      queue: mapQueueNameToOutboxQueue(info.queueName),
      jobName: info.jobName,
      jobId: info.jobId,
      userId: meta.userId ?? null,
      aggregateType: meta.aggregateType ?? null,
      aggregateId: meta.aggregateId ?? null,
      payloadJson: info.data,
      errorMessage: sanitized.message,
      errorCode: sanitized.name,
      attemptsMade: info.attemptsMade,
      maxAttempts: info.maxAttempts,
    });
  };

  const workerRegistry = createWorkerRegistry(logger);
  let workersRegistered = false;

  const ensureWorkersRegistered = (): void => {
    if (workersRegistered) {
      return;
    }
    workersRegistered = true;

    const incomingPolicy = QUEUE_POLICIES[QUEUE_NAMES.INCOMING_POSTS];
    const incomingWorker = createManagedWorker<IncomingPostJobData, IncomingPostJobResult>({
      queueName: QUEUE_NAMES.INCOMING_POSTS,
      workerName: 'incoming-posts-worker',
      connectionManager: redisManager,
      logger,
      payloadSchema: incomingPostJobDataSchema,
      concurrency: options.concurrency?.incomingPosts ?? incomingPolicy.defaultWorkerConcurrency,
      lockDurationMs: incomingPolicy.lockDurationMs,
      stalledIntervalMs: incomingPolicy.stalledIntervalMs,
      maxStalledCount: incomingPolicy.maxStalledCount,
      removeOnComplete: incomingPolicy.removeOnCompletePolicy,
      removeOnFail: incomingPolicy.removeOnFailPolicy,
      autorun: false,
      ...(options.queuePrefix ? { prefix: options.queuePrefix } : {}),
      ...(options.performanceMetrics
        ? {
            onJobTelemetry: (telemetry) => {
              options.performanceMetrics?.recordJobProcessed(telemetry);
            },
          }
        : {}),
      processor: (job) => stages.processIncomingPost(job.data),
      onTerminalFailure: async (info) => {
        await recordTerminalDeadLetter(info, {
          userId: info.data.userId ?? null,
          aggregateType: info.data.incomingMediaGroupId ? 'IncomingMediaGroup' : 'IncomingMessage',
          aggregateId: info.data.incomingMediaGroupId ?? info.data.incomingPostId,
        });
        if (info.data.incomingMediaGroupId) {
          await prisma.incomingMediaGroup
            .updateMany({
              where: {
                id: info.data.incomingMediaGroupId,
                ...(info.data.userId ? { userId: info.data.userId } : {}),
              },
              data: { status: MediaGroupStatus.FAILED },
            })
            .catch(() => undefined);
        } else if (info.data.userId) {
          await repositories.incomingMessages
            .updateStatusForUser(
              info.data.incomingPostId,
              info.data.userId,
              IncomingMessageStatus.FAILED,
            )
            .catch(() => undefined);
        }
      },
    });

    const distributionPolicy = QUEUE_POLICIES[QUEUE_NAMES.USER_DISTRIBUTION];
    const distributionWorker = createManagedWorker<
      UserDistributionJobData,
      UserDistributionJobResult
    >({
      queueName: QUEUE_NAMES.USER_DISTRIBUTION,
      workerName: 'user-distribution-worker',
      connectionManager: redisManager,
      logger,
      payloadSchema: userDistributionJobDataSchema,
      concurrency:
        options.concurrency?.userDistribution ?? distributionPolicy.defaultWorkerConcurrency,
      lockDurationMs: distributionPolicy.lockDurationMs,
      stalledIntervalMs: distributionPolicy.stalledIntervalMs,
      maxStalledCount: distributionPolicy.maxStalledCount,
      removeOnComplete: distributionPolicy.removeOnCompletePolicy,
      removeOnFail: distributionPolicy.removeOnFailPolicy,
      autorun: false,
      ...(options.queuePrefix ? { prefix: options.queuePrefix } : {}),
      ...(options.performanceMetrics
        ? {
            onJobTelemetry: (telemetry) => {
              options.performanceMetrics?.recordJobProcessed(telemetry);
            },
          }
        : {}),
      processor: (job) => stages.prepareUserDistribution(job.data),
      onTerminalFailure: async (info) => {
        await recordTerminalDeadLetter(info, {
          userId: info.data.userId,
          aggregateType: info.data.incomingMediaGroupId ? 'IncomingMediaGroup' : 'IncomingMessage',
          aggregateId: info.data.incomingMediaGroupId ?? info.data.incomingPostId,
        });
        if (info.data.incomingMediaGroupId) {
          await prisma.incomingMediaGroup
            .updateMany({
              where: { id: info.data.incomingMediaGroupId, userId: info.data.userId },
              data: { status: MediaGroupStatus.FAILED },
            })
            .catch(() => undefined);
        }
        await repositories.incomingMessages
          .updateStatusForUser(
            info.data.incomingPostId,
            info.data.userId,
            IncomingMessageStatus.FAILED,
          )
          .catch(() => undefined);
      },
    });

    const translationPolicy = QUEUE_POLICIES[QUEUE_NAMES.TRANSLATIONS];
    const translationWorker = createManagedWorker<TranslationJobData, TranslationJobResult>({
      queueName: QUEUE_NAMES.TRANSLATIONS,
      workerName: 'translations-worker',
      connectionManager: redisManager,
      logger,
      payloadSchema: translationJobDataSchema,
      concurrency: options.concurrency?.translations ?? translationPolicy.defaultWorkerConcurrency,
      lockDurationMs: translationPolicy.lockDurationMs,
      stalledIntervalMs: translationPolicy.stalledIntervalMs,
      maxStalledCount: translationPolicy.maxStalledCount,
      removeOnComplete: translationPolicy.removeOnCompletePolicy,
      removeOnFail: translationPolicy.removeOnFailPolicy,
      autorun: false,
      ...(options.queuePrefix ? { prefix: options.queuePrefix } : {}),
      ...(options.performanceMetrics
        ? {
            onJobTelemetry: (telemetry) => {
              options.performanceMetrics?.recordJobProcessed(telemetry);
            },
          }
        : {}),
      processor: async (job, token) => {
        try {
          return await stages.executeTranslation(job.data, {
            ...(job.id !== undefined ? { jobId: job.id } : {}),
            attemptsMade: job.attemptsMade,
            maxAttempts: job.opts.attempts ?? 1,
            ...(typeof job.timestamp === 'number' ? { jobTimestamp: job.timestamp } : {}),
          });
        } catch (error) {
          if (error instanceof TranslationRateLimitedSignal && token) {
            await job.moveToDelayed(Date.now() + error.delayMs, token);
            throw new DelayedError();
          }
          throw error;
        }
      },
      onTerminalFailure: async (info) => {
        await recordTerminalDeadLetter(info, {
          userId: null,
          aggregateType: 'Translation',
          aggregateId: info.data.translationId ?? info.data.incomingPostId,
        });
        if (info.data.translationId) {
          const sanitized = sanitizeErrorForLog(info.error);
          await prisma.translation
            .update({
              where: { id: info.data.translationId },
              data: {
                status: TranslationStatus.FAILED,
                errorCode: sanitized.code ?? sanitized.name,
                errorMessage: sanitized.message.slice(0, 1_000),
              },
            })
            .catch(() => undefined);
        }
      },
    });

    const deliveryPolicy = QUEUE_POLICIES[QUEUE_NAMES.DELIVERIES];
    const deliveryWorker = createManagedWorker<DeliveryJobData, DeliveryJobResult>({
      queueName: QUEUE_NAMES.DELIVERIES,
      workerName: 'deliveries-worker',
      connectionManager: redisManager,
      logger,
      payloadSchema: deliveryJobDataSchema,
      concurrency: options.concurrency?.deliveries ?? deliveryPolicy.defaultWorkerConcurrency,
      limiter: options.deliveryGlobalLimiter ?? { max: 25, duration: 1_000 },
      lockDurationMs: deliveryPolicy.lockDurationMs,
      stalledIntervalMs: deliveryPolicy.stalledIntervalMs,
      maxStalledCount: deliveryPolicy.maxStalledCount,
      removeOnComplete: deliveryPolicy.removeOnCompletePolicy,
      removeOnFail: deliveryPolicy.removeOnFailPolicy,
      autorun: false,
      ...(options.queuePrefix ? { prefix: options.queuePrefix } : {}),
      ...(options.performanceMetrics
        ? {
            onJobTelemetry: (telemetry) => {
              options.performanceMetrics?.recordJobProcessed(telemetry);
            },
          }
        : {}),
      processor: async (job, token) => {
        const attemptMeta = {
          ...(job.id !== undefined ? { jobId: job.id } : {}),
          attemptsMade: job.attemptsMade,
          maxAttempts: job.opts.attempts ?? 1,
          ...(typeof job.timestamp === 'number' ? { jobTimestamp: job.timestamp } : {}),
        };
        try {
          if (job.data.editSyncRecordId) {
            return await stages.executeEditSync(job.data, attemptMeta);
          }
          return await stages.executeDelivery(job.data, attemptMeta);
        } catch (error) {
          if (error instanceof DeliveryRateLimitedSignal && token) {
            await job.moveToDelayed(Date.now() + error.delayMs, token);
            throw new DelayedError();
          }
          throw error;
        }
      },
      onTerminalFailure: async (info) => {
        if (info.data.editSyncRecordId) {
          await recordTerminalDeadLetter(info, {
            userId: info.data.userId,
            aggregateType: 'DeliveryEditSync',
            aggregateId: info.data.editSyncRecordId,
          });
          const sanitized = sanitizeErrorForLog(info.error);
          await repositories.messageSyncs
            .markEditSyncResultForUser({
              editSyncId: info.data.editSyncRecordId,
              userId: info.data.userId,
              status: EditSyncStatus.FAILED,
              errorCode: sanitized.code ?? sanitized.name,
              lastError: sanitized.message,
            })
            .catch(() => undefined);
          return;
        }

        await recordTerminalDeadLetter(info, {
          userId: info.data.userId,
          aggregateType: 'Delivery',
          aggregateId: info.data.deliveryRecordId,
        });
        const sanitized = sanitizeErrorForLog(info.error);
        await repositories.deliveries
          .markFailureForUser({
            deliveryId: info.data.deliveryRecordId,
            userId: info.data.userId,
            status: 'FAILED',
            lastError: sanitized.message,
          })
          .catch(() => undefined);
      },
    });

    workerRegistry.register(incomingWorker);
    workerRegistry.register(distributionWorker);
    workerRegistry.register(translationWorker);
    workerRegistry.register(deliveryWorker);
  };

  return {
    name: 'processing-pipeline',
    queueRegistry,
    workerRegistry,
    outboxDispatcher,
    stages,
    deliveryReceiptStore,
    recoveryService,
    providerCooldown,

    async getOperationalSnapshot(): Promise<PipelineOperationalSnapshot> {
      const [queues, outbox, unresolvedDeadLetters] = await Promise.all([
        queueRegistry.getQueueCounts(),
        repositories.outbox.getMetrics(),
        repositories.deadLetters.countUnresolvedByQueue(),
      ]);

      return {
        queues,
        workers: workerRegistry.getStats(),
        outbox,
        unresolvedDeadLetters,
        ...(options.translationService
          ? { translationMetrics: options.translationService.getMetrics() }
          : {}),
      };
    },

    async start(): Promise<void> {
      ensureWorkersRegistered();
      await workerRegistry.start();
      await outboxDispatcher.start();
      logger.info(
        {
          component: 'processing-pipeline',
          workers: workerRegistry.list(),
          ...(options.queuePrefix ? { queuePrefix: options.queuePrefix } : {}),
        },
        'Processing pipeline started (workers + durable outbox dispatcher)',
      );
    },

    async stop(): Promise<void> {
      logger.info({ component: 'processing-pipeline' }, 'Stopping processing pipeline gracefully');
      await outboxDispatcher.stop();
      await workerRegistry.stop();
      await queueRegistry.close();
      logger.info({ component: 'processing-pipeline' }, 'Processing pipeline stopped cleanly');
    },
  };
}
