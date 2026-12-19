import { randomUUID } from 'node:crypto';
import type { Queue } from 'bullmq';
import type { Logger } from 'pino';
import type { TempMediaManager } from '../distribution/media-temp-storage.js';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import type { RedisConnectionManager } from '../queue/connection.js';
import {
  MAX_QUEUE_EVENT_STREAM_LENGTH,
  QUEUE_NAMES,
  buildDeliveryJobId,
  buildEditSyncJobId,
  buildIncomingPostJobId,
  resolveQueueRetentionMs,
  type QueueName,
  type QueueRegistry,
} from '../queue/index.js';
import type { EntitlementService } from '../services/billing/entitlement.service.js';
import { buildTranslationRedisCacheKey } from '../translation/cache.js';
import type { LifecycleService } from '../types/index.js';
import { sanitizeErrorForLog } from '../utils/redact.js';
import type { OperationalAlertMonitor } from './alert-monitor.js';

/**
 * Strict 24-hour UTC maximum retention period for operational incoming messages,
 * delivery records, and temporary processing data.
 * Never extended silently to 48 or 72 hours.
 */
export const STRICT_MESSAGE_RETENTION_HOURS = 24;
export const STRICT_MESSAGE_RETENTION_MS = STRICT_MESSAGE_RETENTION_HOURS * 60 * 60 * 1_000;

export const MAX_CLEANUP_INTERVAL_MS = 60 * 60 * 1_000; // Must run at least once every hour
const DEFAULT_CLEANUP_INTERVAL_MS = 30 * 60 * 1_000; // 30 minutes
const DEFAULT_INITIAL_DELAY_MS = 10_000;
const DEFAULT_BATCH_SIZE = 200;
const DEFAULT_MAX_BATCHES_PER_RUN = 50;
const DEFAULT_LOCK_TTL_MS = 120_000;
const DEFAULT_MAX_PROCESSING_DEADLINE_MS = 2 * 60 * 60 * 1_000; // 2 hours
const DEFAULT_ACTIVE_JOB_LEASE_MS = 2 * 60 * 1_000; // 2 minutes
const DEFAULT_FAILURE_ALERT_THRESHOLD = 3;
const DEFAULT_LOCK_KEY = 'posta:message-retention:lock';
const DEFAULT_TRANSLATION_CACHE_PREFIX = 'posta:translation-cache:';
const DEFAULT_DELIVERY_RECEIPT_PREFIX = 'posta:delivery-receipt:';
export const DEFAULT_PG_ADVISORY_LOCK_NAMESPACE = 'posta:message-retention-cleanup';
const DEFAULT_BULLMQ_CLEAN_LIMIT_PER_STATE = 2_000;
const CLEANUP_TX_OPTIONS = {
  maxWait: 10_000,
  timeout: 25_000,
} as const;

const REDIS_UNLOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
else
  return 0
end
`;

const REDIS_RENEW_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], ARGV[2])
else
  return 0
end
`;

export function computeRetentionCutoffUtc(now: Date = new Date()): Date {
  return new Date(now.getTime() - STRICT_MESSAGE_RETENTION_MS);
}

/**
 * Strict UTC 24-hour expiration check:
 * - age < 24h  -> false (not eligible)
 * - age === 24h -> true  (eligible)
 * - age > 24h  -> true  (eligible)
 */
export function isMessageContentExpired(createdAt: Date, now: Date = new Date()): boolean {
  return createdAt.getTime() <= now.getTime() - STRICT_MESSAGE_RETENTION_MS;
}

/**
 * Computes the BullMQ `queue.clean(grace, limit, state)` grace parameter so that
 * BullMQ cleans jobs with timestamp <= `now.getTime() - retentionMs`.
 * Works identically in production (`now = new Date()`) and under controllable test clocks.
 */
export function computeBullMqCleanGraceMs(
  now: Date,
  retentionMs: number,
  wallClockMs: number = Date.now(),
): number {
  const cutoffMs = now.getTime() - Math.max(0, retentionMs);
  return wallClockMs - cutoffMs;
}

export interface RetentionDistributedLock {
  acquire(ttlMs: number): Promise<string | null>;
  renew(token: string, ttlMs: number): Promise<boolean>;
  release(token: string): Promise<void>;
}

export interface ActiveQueueJobSnapshot {
  readonly incomingMessageIds: ReadonlySet<string>;
  readonly incomingMediaGroupIds: ReadonlySet<string>;
  readonly translationIds: ReadonlySet<string>;
  readonly deliveryIds: ReadonlySet<string>;
  readonly editSyncIds: ReadonlySet<string>;
}

export interface MessageRetentionCleanupBreakdown {
  readonly incomingMessagesDeleted: number;
  readonly incomingMessagesPurged: number;
  readonly deliveriesDeleted: number;
  readonly deliveryAttemptsDeleted: number;
  readonly deliveryMediaItemsDeleted: number;
  readonly messageSyncMappingsDeleted: number;
  readonly deliveryEditSyncsDeleted: number;
  readonly translationsDeleted: number;
  readonly outboxEventsDeleted: number;
  readonly deadLetterJobsDeleted: number;
  readonly incomingMediaGroupsDeleted: number;
  readonly temporaryRecordsDeleted: number;
  readonly tempMediaFilesDeleted: number;
  readonly redisTranslationKeysDeleted: number;
  readonly redisDeliveryReceiptsDeleted: number;
  readonly redisCompletedJobsRemoved: number;
  readonly redisFailedJobsRemoved: number;
  readonly redisAbandonedJobsRemoved: number;
  readonly redisJobsRemoved: number;
}

export interface StuckJobsExpiredSummary {
  readonly deliveriesCancelled: number;
  readonly deliveriesMarkedUncertain: number;
  readonly editSyncsFailed: number;
  readonly incomingMessagesFailed: number;
  readonly mediaGroupsFailed: number;
  readonly bullmqJobsRemoved: number;
  readonly creditReservationsReleased: number;
}

export interface MessageRetentionCleanupResult {
  readonly executedAt: string;
  readonly retentionCutoffAt: string;
  readonly durationMs: number;
  readonly skippedDueToLock: boolean;
  readonly expiredRecordsFound: number;
  readonly recordsDeleted: number;
  readonly incomingMessagesDeleted: number;
  readonly deliveriesDeleted: number;
  readonly temporaryRecordsDeleted: number;
  readonly redisJobsRemoved: number;
  readonly failedDeletionCount: number;
  readonly activeProtectedCount: number;
  readonly breakdown: MessageRetentionCleanupBreakdown;
  readonly stuckJobsExpired: StuckJobsExpiredSummary;
  readonly lastSuccessfulCleanupAt: string | null;
  readonly consecutiveFailures: number;
}

export interface MessageRetentionServiceStatus {
  readonly enabled: boolean;
  readonly running: boolean;
  readonly intervalMs: number;
  readonly retentionMs: number;
  readonly batchSize: number;
  readonly maxBatchesPerRun: number;
  readonly maxProcessingDeadlineMs: number;
  readonly activeJobLeaseMs: number;
  readonly totalRuns: number;
  readonly totalFailures: number;
  readonly consecutiveFailures: number;
  readonly lastExecutionAt: string | null;
  readonly lastSuccessfulCleanupAt: string | null;
  readonly lastDurationMs: number | null;
  readonly lastResult: MessageRetentionCleanupResult | null;
}

export interface RunCleanupOnceOptions {
  readonly now?: Date;
}

export interface MessageRetentionService extends LifecycleService {
  isRunning(): boolean;
  runCleanupOnce(options?: RunCleanupOnceOptions): Promise<MessageRetentionCleanupResult>;
  getStatus(): MessageRetentionServiceStatus;
}

export interface CreateMessageRetentionServiceOptions {
  readonly prisma: PrismaClient;
  readonly logger: Logger;
  readonly redisManager?: RedisConnectionManager;
  readonly distributedLock?: RetentionDistributedLock;
  readonly lockKey?: string;
  readonly pgLockNamespace?: string;
  readonly lockTtlMs?: number;
  readonly queueRegistry?: QueueRegistry;
  readonly entitlementService?: Pick<
    EntitlementService,
    'releaseDeliveryCreditReservation' | 'markDeliveryReservationUncertain'
  >;
  readonly tempMediaManager?: Pick<TempMediaManager, 'sweepStaleFiles'>;
  readonly alertMonitor?: Pick<
    OperationalAlertMonitor,
    'recordRetentionCleanupOutcome' | 'evaluateOnce'
  >;
  readonly translationCachePrefix?: string;
  readonly deliveryReceiptPrefix?: string;
  readonly completedJobRetentionMs?: number;
  readonly failedJobRetentionMs?: number;
  readonly bullmqCleanLimitPerState?: number;
  readonly enabled?: boolean;
  readonly intervalMs?: number;
  readonly initialDelayMs?: number;
  readonly batchSize?: number;
  readonly maxBatchesPerRun?: number;
  readonly maxProcessingDeadlineMs?: number;
  readonly activeJobLeaseMs?: number;
  readonly failureAlertThreshold?: number;
  readonly now?: () => Date;
}

export function createRedisRetentionLock(options: {
  readonly redisManager: RedisConnectionManager;
  readonly lockKey?: string;
  readonly logger: Logger;
}): RetentionDistributedLock {
  const lockKey = options.lockKey ?? DEFAULT_LOCK_KEY;
  const { redisManager, logger } = options;

  return {
    async acquire(ttlMs: number): Promise<string | null> {
      const token = `retention:${process.pid}:${randomUUID()}`;
      const redis = redisManager.getQueueConnection();
      const response = await redis.set(lockKey, token, 'PX', Math.max(1_000, ttlMs), 'NX');
      return response === 'OK' ? token : null;
    },

    async renew(token: string, ttlMs: number): Promise<boolean> {
      try {
        const redis = redisManager.getQueueConnection();
        const result = await redis.eval(REDIS_RENEW_LUA, 1, lockKey, token, Math.max(1_000, ttlMs));
        return Number(result) === 1;
      } catch (error) {
        logger.debug(
          { component: 'message-retention', err: sanitizeErrorForLog(error) },
          'Failed to renew Redis distributed cleanup lock',
        );
        return false;
      }
    },

    async release(token: string): Promise<void> {
      try {
        const redis = redisManager.getQueueConnection();
        await redis.eval(REDIS_UNLOCK_LUA, 1, lockKey, token);
      } catch (error) {
        logger.debug(
          { component: 'message-retention', err: sanitizeErrorForLog(error) },
          'Failed to release Redis distributed cleanup lock (TTL expiry will clean it up)',
        );
      }
    },
  };
}

function emptyBreakdown(): MessageRetentionCleanupBreakdown {
  return {
    incomingMessagesDeleted: 0,
    incomingMessagesPurged: 0,
    deliveriesDeleted: 0,
    deliveryAttemptsDeleted: 0,
    deliveryMediaItemsDeleted: 0,
    messageSyncMappingsDeleted: 0,
    deliveryEditSyncsDeleted: 0,
    translationsDeleted: 0,
    outboxEventsDeleted: 0,
    deadLetterJobsDeleted: 0,
    incomingMediaGroupsDeleted: 0,
    temporaryRecordsDeleted: 0,
    tempMediaFilesDeleted: 0,
    redisTranslationKeysDeleted: 0,
    redisDeliveryReceiptsDeleted: 0,
    redisCompletedJobsRemoved: 0,
    redisFailedJobsRemoved: 0,
    redisAbandonedJobsRemoved: 0,
    redisJobsRemoved: 0,
  };
}

function emptyStuckSummary(): StuckJobsExpiredSummary {
  return {
    deliveriesCancelled: 0,
    deliveriesMarkedUncertain: 0,
    editSyncsFailed: 0,
    incomingMessagesFailed: 0,
    mediaGroupsFailed: 0,
    bullmqJobsRemoved: 0,
    creditReservationsReleased: 0,
  };
}

async function readActiveBullMqJobsBestEffort(
  queueRegistry: QueueRegistry | undefined,
  logger: Logger,
): Promise<ActiveQueueJobSnapshot> {
  const incomingMessageIds = new Set<string>();
  const incomingMediaGroupIds = new Set<string>();
  const translationIds = new Set<string>();
  const deliveryIds = new Set<string>();
  const editSyncIds = new Set<string>();

  if (!queueRegistry) {
    return {
      incomingMessageIds,
      incomingMediaGroupIds,
      translationIds,
      deliveryIds,
      editSyncIds,
    };
  }

  try {
    const [incomingActive, distActive, transActive, delivActive] = await Promise.all([
      queueRegistry.incomingPosts.getJobs(['active'], 0, 500),
      queueRegistry.userDistributions.getJobs(['active'], 0, 500),
      queueRegistry.translations.getJobs(['active'], 0, 500),
      queueRegistry.deliveries.getJobs(['active'], 0, 500),
    ]);

    for (const job of incomingActive) {
      if (job.data.incomingPostId) {
        incomingMessageIds.add(job.data.incomingPostId);
      }
      if (job.data.incomingMediaGroupId) {
        incomingMediaGroupIds.add(job.data.incomingMediaGroupId);
      }
    }
    for (const job of distActive) {
      if (job.data.incomingPostId) {
        incomingMessageIds.add(job.data.incomingPostId);
      }
      if (job.data.incomingMediaGroupId) {
        incomingMediaGroupIds.add(job.data.incomingMediaGroupId);
      }
    }
    for (const job of transActive) {
      if (job.data.incomingPostId) {
        incomingMessageIds.add(job.data.incomingPostId);
      }
      if (job.data.translationId) {
        translationIds.add(job.data.translationId);
      }
    }
    for (const job of delivActive) {
      if (job.data.incomingPostId) {
        incomingMessageIds.add(job.data.incomingPostId);
      }
      if (job.data.incomingMediaGroupId) {
        incomingMediaGroupIds.add(job.data.incomingMediaGroupId);
      }
      if (job.data.translationId) {
        translationIds.add(job.data.translationId);
      }
      if (job.data.deliveryRecordId) {
        deliveryIds.add(job.data.deliveryRecordId);
      }
      if (job.data.editSyncRecordId) {
        editSyncIds.add(job.data.editSyncRecordId);
      }
    }
  } catch (error) {
    logger.debug(
      { component: 'message-retention', err: sanitizeErrorForLog(error) },
      'Unable to inspect active BullMQ jobs; relying on database active-job leases',
    );
  }

  return {
    incomingMessageIds,
    incomingMediaGroupIds,
    translationIds,
    deliveryIds,
    editSyncIds,
  };
}

async function removeWaitingOrDelayedBullMqJobBestEffort(
  queue:
    QueueRegistry['deliveries'] | QueueRegistry['incomingPosts'] | QueueRegistry['translations'],
  jobId: string,
): Promise<boolean> {
  try {
    const job = await queue.getJob(jobId);
    if (!job) {
      return false;
    }
    const state = await job.getState();
    if (state === 'waiting' || state === 'delayed' || state === 'prioritized') {
      await job.remove();
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function acquirePgBatchLock(
  tx: Prisma.TransactionClient,
  lockNamespace: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ readonly acquired: boolean }>>`
    SELECT pg_try_advisory_xact_lock(hashtext(${lockNamespace})) AS acquired
  `;
  return Boolean(rows[0]?.acquired);
}

/**
 * Comprehensive Automated 24-Hour UTC Database & Redis Cleanup Service.
 *
 * Permanently deletes all eligible operational records older than 24 hours (`createdAt <= UTC now - 24h`)
 * across PostgreSQL and Redis/BullMQ:
 * - Incoming messages (`IncomingMessage`, `IncomingMediaGroup`)
 * - Delivery & per-destination processing records (`Delivery`, `DeliveryAttempt`, `DeliveryMediaItem`,
 *   `MessageSyncMapping`, `DeliveryEditSync`)
 * - Temporary processing & translation records (`Translation`, `OutboxEvent`, `DeadLetterJob`)
 * - Temporary Redis data (expired completed/failed/abandoned BullMQ jobs, translation cache keys,
 *   delivery receipt keys, trimmed event streams) and stale local temp media files.
 *
 * Strictly preserves all business, configuration, financial, and security data:
 * - `User`, `UserSettings`, `Source`, `Destination`
 * - `UserEntitlement`, `CreditPackage`, `PaymentOrder`, `PaymentWebhookEvent`,
 *   `AdminCreditGrant`, `CreditReservation`, `CreditTransaction`, `BillingConfig`
 * - `AdminAuditLog`
 *
 * Guarantees:
 * - Strict 24-hour UTC cutoff (`created_at <= now - 24h`).
 * - Runs automatically at least once every hour (and shortly after restart) even when idle.
 * - Controlled batches + indexed `created_at` queries + `FOR UPDATE SKIP LOCKED` grouped into
 *   minimal round-trip Prisma transactions (safe for remote Neon PostgreSQL + PgBouncer).
 * - Dual multi-replica coordination: Redis `SET NX PX` + Lua lock AND PostgreSQL transaction
 *   advisory lock (`pg_try_advisory_xact_lock`, safe with PgBouncer transaction pooling).
 * - Active-job protection + explicit max processing deadline expiration for stuck/abandoned jobs
 *   (releasing held credit reservations cleanly before deleting expired deliveries).
 * - Privacy-safe structured logging (never logs message contents) + Railway-visible failure alerting.
 * - Never deletes messages from actual Telegram channels or groups.
 */
export function createMessageRetentionService(
  options: CreateMessageRetentionServiceOptions,
): MessageRetentionService {
  const {
    prisma,
    logger,
    redisManager,
    queueRegistry,
    entitlementService,
    tempMediaManager,
    alertMonitor,
  } = options;

  const enabled = options.enabled ?? true;
  const intervalMs = Math.min(
    MAX_CLEANUP_INTERVAL_MS,
    Math.max(100, options.intervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS),
  );
  const initialDelayMs = Math.max(0, options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS);
  const batchSize = Math.min(
    2_000,
    Math.max(1, Math.floor(options.batchSize ?? DEFAULT_BATCH_SIZE)),
  );
  const maxBatchesPerRun = Math.min(
    1_000,
    Math.max(1, Math.floor(options.maxBatchesPerRun ?? DEFAULT_MAX_BATCHES_PER_RUN)),
  );
  const lockTtlMs = Math.max(5_000, options.lockTtlMs ?? DEFAULT_LOCK_TTL_MS);
  const maxProcessingDeadlineMs = Math.min(
    STRICT_MESSAGE_RETENTION_MS - 60_000,
    Math.max(1_000, options.maxProcessingDeadlineMs ?? DEFAULT_MAX_PROCESSING_DEADLINE_MS),
  );
  const activeJobLeaseMs = Math.min(
    maxProcessingDeadlineMs,
    Math.max(1_000, options.activeJobLeaseMs ?? DEFAULT_ACTIVE_JOB_LEASE_MS),
  );
  const failureAlertThreshold = Math.max(
    1,
    options.failureAlertThreshold ?? DEFAULT_FAILURE_ALERT_THRESHOLD,
  );
  const translationCachePrefix = options.translationCachePrefix ?? DEFAULT_TRANSLATION_CACHE_PREFIX;
  const deliveryReceiptPrefix = options.deliveryReceiptPrefix ?? DEFAULT_DELIVERY_RECEIPT_PREFIX;
  const bullmqCleanLimitPerState = Math.min(
    10_000,
    Math.max(
      10,
      Math.floor(options.bullmqCleanLimitPerState ?? DEFAULT_BULLMQ_CLEAN_LIMIT_PER_STATE),
    ),
  );
  const pgLockNamespace =
    options.pgLockNamespace ?? options.lockKey ?? DEFAULT_PG_ADVISORY_LOCK_NAMESPACE;
  const nowFn = options.now ?? (() => new Date());

  const distributedLock: RetentionDistributedLock | undefined =
    options.distributedLock ??
    (redisManager
      ? createRedisRetentionLock({
          redisManager,
          lockKey: options.lockKey ?? DEFAULT_LOCK_KEY,
          logger,
        })
      : undefined);

  let running = false;
  let pollTimer: NodeJS.Timeout | null = null;
  let initialTimer: NodeJS.Timeout | null = null;
  let activeRunPromise: Promise<MessageRetentionCleanupResult> | null = null;

  let totalRuns = 0;
  let totalFailures = 0;
  let consecutiveFailures = 0;
  let lastExecutionAt: string | null = null;
  let lastSuccessfulCleanupAt: string | null = null;
  let lastDurationMs: number | null = null;
  let lastResult: MessageRetentionCleanupResult | null = null;

  const deleteRedisTranslationKeysBestEffort = async (
    deletedTranslations: ReadonlyArray<{
      readonly contentFingerprint: string;
      readonly configFingerprint: string;
      readonly targetLanguage: string;
      readonly provider: string;
    }>,
  ): Promise<number> => {
    if (!redisManager || deletedTranslations.length === 0) {
      return 0;
    }

    const keys = deletedTranslations.map((row) =>
      buildTranslationRedisCacheKey(translationCachePrefix, row),
    );
    try {
      const redis = redisManager.getQueueConnection();
      return await redis.del(...keys);
    } catch (error) {
      logger.debug(
        {
          component: 'message-retention',
          keyCount: keys.length,
          err: sanitizeErrorForLog(error),
        },
        'Non-fatal error clearing expired translation keys from Redis cache',
      );
      return 0;
    }
  };

  const deleteRedisDeliveryReceiptsBestEffort = async (
    deletedDeliveryIds: readonly string[],
  ): Promise<number> => {
    if (!redisManager || deletedDeliveryIds.length === 0) {
      return 0;
    }

    const keys = deletedDeliveryIds.map((deliveryId) => `${deliveryReceiptPrefix}${deliveryId}`);
    try {
      const redis = redisManager.getQueueConnection();
      return await redis.del(...keys);
    } catch (error) {
      logger.debug(
        {
          component: 'message-retention',
          keyCount: keys.length,
          err: sanitizeErrorForLog(error),
        },
        'Non-fatal error clearing expired delivery receipt keys from Redis',
      );
      return 0;
    }
  };

  const executeCleanup = async (
    runOptions?: RunCleanupOnceOptions,
  ): Promise<MessageRetentionCleanupResult> => {
    const wallStartMs = Date.now();
    const now = runOptions?.now ?? nowFn();
    const retentionCutoff = computeRetentionCutoffUtc(now);
    const activeLeaseCutoff = new Date(now.getTime() - activeJobLeaseMs);
    const maxDeadlineCutoff = new Date(now.getTime() - maxProcessingDeadlineMs);
    const executedAt = now.toISOString();
    const retentionCutoffAt = retentionCutoff.toISOString();

    let lockToken: string | null = null;

    if (distributedLock) {
      try {
        lockToken = await distributedLock.acquire(lockTtlMs);
        if (!lockToken) {
          const durationMs = Math.max(0, Date.now() - wallStartMs);
          const skippedResult: MessageRetentionCleanupResult = {
            executedAt,
            retentionCutoffAt,
            durationMs,
            skippedDueToLock: true,
            expiredRecordsFound: 0,
            recordsDeleted: 0,
            incomingMessagesDeleted: 0,
            deliveriesDeleted: 0,
            temporaryRecordsDeleted: 0,
            redisJobsRemoved: 0,
            failedDeletionCount: 0,
            activeProtectedCount: 0,
            breakdown: emptyBreakdown(),
            stuckJobsExpired: emptyStuckSummary(),
            lastSuccessfulCleanupAt,
            consecutiveFailures,
          };
          logger.debug(
            {
              component: 'message-retention',
              executedAt,
              retentionCutoffAt,
              skippedDueToLock: true,
            },
            'Skipped retention cleanup because another worker replica holds the distributed lock',
          );
          return skippedResult;
        }
      } catch (lockError) {
        logger.warn(
          {
            component: 'message-retention',
            err: sanitizeErrorForLog(lockError),
          },
          'Redis distributed lock unavailable for retention cleanup; relying on PostgreSQL transaction advisory lock',
        );
      }
    }

    const renewLockBestEffort = async (): Promise<void> => {
      if (distributedLock && lockToken) {
        await distributedLock.renew(lockToken, lockTtlMs);
      }
    };

    let expiredRecordsFound = 0;
    let failedDeletionCount = 0;
    let activeProtectedCount = 0;
    let skippedDueToPgLock = false;

    let incomingMessagesDeleted = 0;
    let incomingMessagesPurged = 0;
    let deliveriesDeleted = 0;
    let deliveryAttemptsDeleted = 0;
    let deliveryMediaItemsDeleted = 0;
    let messageSyncMappingsDeleted = 0;
    let deliveryEditSyncsDeleted = 0;
    let translationsDeleted = 0;
    let outboxEventsDeleted = 0;
    let deadLetterJobsDeleted = 0;
    let incomingMediaGroupsDeleted = 0;
    let tempMediaFilesDeleted = 0;
    let redisTranslationKeysDeleted = 0;
    let redisDeliveryReceiptsDeleted = 0;
    let redisCompletedJobsRemoved = 0;
    let redisFailedJobsRemoved = 0;
    let redisAbandonedJobsRemoved = 0;

    let deliveriesCancelled = 0;
    let deliveriesMarkedUncertain = 0;
    let editSyncsFailed = 0;
    let incomingMessagesFailed = 0;
    let mediaGroupsFailed = 0;
    let bullmqJobsRemoved = 0;
    let creditReservationsReleased = 0;

    let lastPhaseErrorMessage: string | null = null;

    const recordPhaseFailure = (phase: string, error: unknown): void => {
      failedDeletionCount += 1;
      const sanitized = sanitizeErrorForLog(error);
      lastPhaseErrorMessage = `${phase}: ${sanitized.message}`;
      logger.error(
        {
          component: 'message-retention',
          event: 'retention_cleanup_phase_failed',
          phase,
          executedAt,
          retentionCutoffAt,
          err: sanitized,
        },
        '24-hour database retention cleanup phase failed; will retry on next scheduled run',
      );
    };

    try {
      const activeBullMq = await readActiveBullMqJobsBestEffort(queueRegistry, logger);
      const activeIncomingList = [...activeBullMq.incomingMessageIds];
      const activeMediaGroupList = [...activeBullMq.incomingMediaGroupIds];
      const activeDeliveryList = [...activeBullMq.deliveryIds];
      const activeEditSyncList = [...activeBullMq.editSyncIds];

      // -----------------------------------------------------------------------
      // Batch Group 1: Expire & cancel stuck/abandoned non-terminal jobs past
      // deadline/24h cutoff in one bounded transaction per batch.
      // Releases held credit reservations cleanly before expired deliveries are deleted.
      // -----------------------------------------------------------------------
      try {
        for (let batch = 0; batch < maxBatchesPerRun; batch += 1) {
          await renewLockBestEffort();
          const txResult = await prisma.$transaction(async (tx) => {
            if (!(await acquirePgBatchLock(tx, pgLockNamespace))) {
              return { lockedOut: true as const };
            }

            const stuckDeliveries = await tx.$queryRaw<
              Array<{
                readonly id: string;
                readonly userId: string;
                readonly status: string;
                readonly externalSendStartedAt: Date | null;
              }>
            >`
              SELECT
                d.id,
                d.user_id AS "userId",
                d.status,
                d.external_send_started_at AS "externalSendStartedAt"
              FROM deliveries d
              INNER JOIN incoming_messages im
                ON im.id = d.incoming_message_id AND im.user_id = d.user_id
              WHERE d.status IN (
                  'PENDING'::"DeliveryStatus",
                  'QUEUED'::"DeliveryStatus",
                  'RETRYING'::"DeliveryStatus",
                  'DELIVERING'::"DeliveryStatus"
                )
                AND (
                  d.created_at <= ${retentionCutoff}
                  OR im.created_at <= ${retentionCutoff}
                  OR (
                    d.created_at <= ${maxDeadlineCutoff}
                    AND d.updated_at <= ${activeLeaseCutoff}
                  )
                )
                AND NOT (
                  d.status = 'DELIVERING'::"DeliveryStatus"
                  AND d.claimed_at IS NOT NULL
                  AND d.claimed_at > ${activeLeaseCutoff}
                )
                AND NOT (d.id = ANY(${activeDeliveryList}::text[]))
              ORDER BY d.created_at ASC
              LIMIT ${batchSize}
              FOR UPDATE OF d SKIP LOCKED
            `;

            const cancellable: Array<{ readonly id: string; readonly userId: string }> = [];
            const uncertain: Array<{ readonly id: string; readonly userId: string }> = [];

            for (const row of stuckDeliveries) {
              if (row.status === 'DELIVERING' && row.externalSendStartedAt !== null) {
                uncertain.push({ id: row.id, userId: row.userId });
              } else {
                cancellable.push({ id: row.id, userId: row.userId });
              }
            }

            if (cancellable.length > 0) {
              const ids = cancellable.map((r) => r.id);
              await tx.$executeRaw`
                UPDATE deliveries
                SET status = 'CANCELLED'::"DeliveryStatus",
                    attempt_token = NULL,
                    reconciliation_note = 'Cancelled: delivery exceeded processing deadline or 24-hour retention limit',
                    last_error = COALESCE(last_error, 'Expired before delivery completed (24-hour retention limit)'),
                    updated_at = ${now}
                WHERE id = ANY(${ids}::text[])
                  AND status IN (
                    'PENDING'::"DeliveryStatus",
                    'QUEUED'::"DeliveryStatus",
                    'RETRYING'::"DeliveryStatus",
                    'DELIVERING'::"DeliveryStatus"
                  )
              `;
            }

            if (uncertain.length > 0) {
              const ids = uncertain.map((r) => r.id);
              await tx.$executeRaw`
                UPDATE deliveries
                SET status = 'UNCERTAIN'::"DeliveryStatus",
                    reconciliation_note = 'Marked UNCERTAIN: post-send delivery stalled past processing deadline or 24-hour retention limit',
                    last_error = COALESCE(last_error, 'Post-send delivery stalled past 24-hour retention deadline'),
                    updated_at = ${now}
                WHERE id = ANY(${ids}::text[])
                  AND status = 'DELIVERING'::"DeliveryStatus"
              `;
            }

            const expiredOtherRows = await tx.$queryRaw<
              Array<{
                readonly editIds: string[];
                readonly groupCount: number;
                readonly incomingIds: string[];
              }>
            >`
              WITH edit_victims AS (
                SELECT id
                FROM delivery_edit_syncs
                WHERE status IN (
                  'PENDING'::"EditSyncStatus",
                  'QUEUED'::"EditSyncStatus",
                  'RETRYING'::"EditSyncStatus",
                  'SYNCING'::"EditSyncStatus"
                )
                  AND (
                    created_at <= ${retentionCutoff}
                    OR (created_at <= ${maxDeadlineCutoff} AND updated_at <= ${activeLeaseCutoff})
                  )
                  AND NOT (
                    status = 'SYNCING'::"EditSyncStatus"
                    AND updated_at > ${activeLeaseCutoff}
                  )
                  AND NOT (id = ANY(${activeEditSyncList}::text[]))
                ORDER BY created_at ASC
                LIMIT ${batchSize}
                FOR UPDATE SKIP LOCKED
              ),
              expired_edits AS (
                UPDATE delivery_edit_syncs
                SET status = 'FAILED'::"EditSyncStatus",
                    error_code = 'RETENTION_EXPIRED',
                    last_error = COALESCE(last_error, 'Expired: edit sync exceeded maximum processing deadline'),
                    updated_at = ${now}
                WHERE id IN (SELECT id FROM edit_victims)
                RETURNING id
              ),
              group_victims AS (
                SELECT id
                FROM incoming_media_groups
                WHERE status IN (
                  'COLLECTING'::"MediaGroupStatus",
                  'PROCESSING'::"MediaGroupStatus"
                )
                  AND (
                    created_at <= ${retentionCutoff}
                    OR (created_at <= ${maxDeadlineCutoff} AND updated_at <= ${activeLeaseCutoff})
                  )
                  AND NOT (id = ANY(${activeMediaGroupList}::text[]))
                ORDER BY created_at ASC
                LIMIT ${batchSize}
                FOR UPDATE SKIP LOCKED
              ),
              expired_groups AS (
                UPDATE incoming_media_groups
                SET status = 'FAILED'::"MediaGroupStatus",
                    processed_at = COALESCE(processed_at, ${now}),
                    updated_at = ${now}
                WHERE id IN (SELECT id FROM group_victims)
                RETURNING id
              ),
              incoming_victims AS (
                SELECT id
                FROM incoming_messages
                WHERE status IN (
                    'RECEIVED'::"IncomingMessageStatus",
                    'QUEUED'::"IncomingMessageStatus",
                    'PROCESSING'::"IncomingMessageStatus"
                  )
                  AND (
                    created_at <= ${retentionCutoff}
                    OR (created_at <= ${maxDeadlineCutoff} AND updated_at <= ${activeLeaseCutoff})
                  )
                  AND NOT (
                    status = 'PROCESSING'::"IncomingMessageStatus"
                    AND updated_at > ${activeLeaseCutoff}
                  )
                  AND NOT (id = ANY(${activeIncomingList}::text[]))
                ORDER BY created_at ASC
                LIMIT ${batchSize}
                FOR UPDATE SKIP LOCKED
              ),
              expired_incoming AS (
                UPDATE incoming_messages
                SET status = 'FAILED'::"IncomingMessageStatus",
                    processed_at = COALESCE(processed_at, ${now}),
                    updated_at = ${now}
                WHERE id IN (SELECT id FROM incoming_victims)
                RETURNING id
              )
              SELECT
                COALESCE((SELECT array_agg(id) FROM expired_edits), ARRAY[]::text[]) AS "editIds",
                (SELECT COUNT(*)::int FROM expired_groups) AS "groupCount",
                COALESCE((SELECT array_agg(id) FROM expired_incoming), ARRAY[]::text[]) AS "incomingIds"
            `;

            const otherSummary = expiredOtherRows[0];

            return {
              lockedOut: false as const,
              fetchedDeliveries: stuckDeliveries.length,
              cancellable,
              uncertain,
              editIds: otherSummary?.editIds ?? [],
              groups: otherSummary?.groupCount ?? 0,
              incomingIds: otherSummary?.incomingIds ?? [],
            };
          }, CLEANUP_TX_OPTIONS);

          if (txResult.lockedOut) {
            skippedDueToPgLock = true;
            break;
          }

          deliveriesCancelled += txResult.cancellable.length;
          deliveriesMarkedUncertain += txResult.uncertain.length;
          editSyncsFailed += txResult.editIds.length;
          mediaGroupsFailed += txResult.groups;
          incomingMessagesFailed += txResult.incomingIds.length;

          // Release held credit reservations cleanly outside the batch lock transaction.
          if (entitlementService && txResult.cancellable.length > 0) {
            for (const entry of txResult.cancellable) {
              try {
                const res = await entitlementService.releaseDeliveryCreditReservation({
                  userId: entry.userId,
                  deliveryId: entry.id,
                  reason: 'RETENTION_DEADLINE_EXPIRED',
                  notifyUser: false,
                });
                if (res.released) {
                  creditReservationsReleased += 1;
                }
              } catch (creditErr) {
                logger.warn(
                  {
                    component: 'message-retention',
                    deliveryId: entry.id,
                    err: sanitizeErrorForLog(creditErr),
                  },
                  'Non-fatal error releasing credit reservation for retention-expired delivery',
                );
              }
            }
          }

          if (entitlementService && txResult.uncertain.length > 0) {
            for (const entry of txResult.uncertain) {
              await entitlementService
                .markDeliveryReservationUncertain({
                  userId: entry.userId,
                  deliveryId: entry.id,
                  reason: 'RETENTION_DEADLINE_POST_SEND_STALLED',
                })
                .catch(() => undefined);
            }
          }

          if (queueRegistry) {
            for (const entry of txResult.cancellable) {
              if (
                await removeWaitingOrDelayedBullMqJobBestEffort(
                  queueRegistry.deliveries,
                  buildDeliveryJobId(entry.id),
                )
              ) {
                bullmqJobsRemoved += 1;
              }
            }
            for (const editSyncId of txResult.editIds) {
              if (
                await removeWaitingOrDelayedBullMqJobBestEffort(
                  queueRegistry.deliveries,
                  buildEditSyncJobId(editSyncId),
                )
              ) {
                bullmqJobsRemoved += 1;
              }
            }
            for (const id of txResult.incomingIds) {
              if (
                await removeWaitingOrDelayedBullMqJobBestEffort(
                  queueRegistry.incomingPosts,
                  buildIncomingPostJobId(id),
                )
              ) {
                bullmqJobsRemoved += 1;
              }
            }
          }

          if (
            txResult.fetchedDeliveries < batchSize &&
            txResult.editIds.length < batchSize &&
            txResult.groups < batchSize &&
            txResult.incomingIds.length < batchSize
          ) {
            break;
          }
        }
      } catch (error) {
        recordPhaseFailure('expire_stuck_jobs', error);
      }

      // -----------------------------------------------------------------------
      // Batch Group 2: Permanently delete expired delivery sub-records & Delivery
      // records in controlled child-to-parent batches inside one transaction per batch.
      // Never touches financial/credit/payment tables.
      // -----------------------------------------------------------------------
      if (!skippedDueToPgLock) {
        try {
          const protectedDeliveryIds: string[] = [];

          for (let batch = 0; batch < maxBatchesPerRun; batch += 1) {
            await renewLockBestEffort();
            const batchOutcome = await prisma.$transaction(async (tx) => {
              if (!(await acquirePgBatchLock(tx, pgLockNamespace))) {
                return { lockedOut: true as const };
              }

              // 2a. Delete expired DeliveryEditSync rows first (references MessageSyncMapping & Delivery)
              const deletedEditSyncs = await tx.$queryRaw<Array<{ readonly id: string }>>`
                WITH victims AS (
                  SELECT id
                  FROM delivery_edit_syncs
                  WHERE created_at <= ${retentionCutoff}
                    AND status IN (
                      'SYNCED'::"EditSyncStatus",
                      'UNCHANGED'::"EditSyncStatus",
                      'SKIPPED'::"EditSyncStatus",
                      'FALLBACK_APPLIED'::"EditSyncStatus",
                      'FAILED'::"EditSyncStatus",
                      'UNCERTAIN'::"EditSyncStatus"
                    )
                    AND NOT (id = ANY(${activeEditSyncList}::text[]))
                  ORDER BY created_at ASC
                  LIMIT ${batchSize}
                  FOR UPDATE SKIP LOCKED
                )
                DELETE FROM delivery_edit_syncs
                WHERE id IN (SELECT id FROM victims)
                RETURNING id
              `;

              // 2b/2c/2d. Delete expired DeliveryAttempt, DeliveryMediaItem, and MessageSyncMapping
              // (all 3 are mutually FK-independent after DeliveryEditSync deletion)
              const subCountsRows = await tx.$queryRaw<
                Array<{
                  readonly attemptsDeleted: number;
                  readonly mediaItemsDeleted: number;
                  readonly syncMappingsDeleted: number;
                }>
              >`
                WITH attempt_victims AS (
                  SELECT da.id
                  FROM delivery_attempts da
                  WHERE da.created_at <= ${retentionCutoff}
                    AND NOT EXISTS (
                      SELECT 1
                      FROM deliveries d
                      WHERE d.id = da.delivery_id
                        AND d.user_id = da.user_id
                        AND (
                          (
                            d.status = 'DELIVERING'::"DeliveryStatus"
                            AND d.claimed_at IS NOT NULL
                            AND d.claimed_at > ${activeLeaseCutoff}
                          )
                          OR d.id = ANY(${activeDeliveryList}::text[])
                        )
                    )
                  ORDER BY da.created_at ASC
                  LIMIT ${batchSize}
                  FOR UPDATE OF da SKIP LOCKED
                ),
                del_attempts AS (
                  DELETE FROM delivery_attempts
                  WHERE id IN (SELECT id FROM attempt_victims)
                  RETURNING id
                ),
                media_victims AS (
                  SELECT dmi.id
                  FROM delivery_media_items dmi
                  WHERE dmi.created_at <= ${retentionCutoff}
                    AND NOT EXISTS (
                      SELECT 1
                      FROM deliveries d
                      WHERE d.id = dmi.delivery_id
                        AND d.user_id = dmi.user_id
                        AND (
                          (
                            d.status = 'DELIVERING'::"DeliveryStatus"
                            AND d.claimed_at IS NOT NULL
                            AND d.claimed_at > ${activeLeaseCutoff}
                          )
                          OR d.id = ANY(${activeDeliveryList}::text[])
                        )
                    )
                  ORDER BY dmi.created_at ASC
                  LIMIT ${batchSize}
                  FOR UPDATE OF dmi SKIP LOCKED
                ),
                del_media AS (
                  DELETE FROM delivery_media_items
                  WHERE id IN (SELECT id FROM media_victims)
                  RETURNING id
                ),
                mapping_victims AS (
                  SELECT msm.id
                  FROM message_sync_mappings msm
                  WHERE msm.created_at <= ${retentionCutoff}
                    AND NOT EXISTS (
                      SELECT 1
                      FROM delivery_edit_syncs des
                      WHERE des.mapping_id = msm.id
                        AND des.status IN (
                          'PENDING'::"EditSyncStatus",
                          'QUEUED'::"EditSyncStatus",
                          'SYNCING'::"EditSyncStatus",
                          'RETRYING'::"EditSyncStatus"
                        )
                        AND (
                          des.created_at > ${maxDeadlineCutoff}
                          OR (
                            des.status = 'SYNCING'::"EditSyncStatus"
                            AND des.updated_at > ${activeLeaseCutoff}
                          )
                          OR des.id = ANY(${activeEditSyncList}::text[])
                        )
                    )
                    AND NOT EXISTS (
                      SELECT 1
                      FROM deliveries d
                      WHERE d.id = msm.delivery_id
                        AND d.user_id = msm.user_id
                        AND (
                          (
                            d.status = 'DELIVERING'::"DeliveryStatus"
                            AND d.claimed_at IS NOT NULL
                            AND d.claimed_at > ${activeLeaseCutoff}
                          )
                          OR d.id = ANY(${activeDeliveryList}::text[])
                        )
                    )
                  ORDER BY msm.created_at ASC
                  LIMIT ${batchSize}
                  FOR UPDATE OF msm SKIP LOCKED
                ),
                del_mappings AS (
                  DELETE FROM message_sync_mappings
                  WHERE id IN (SELECT id FROM mapping_victims)
                  RETURNING id
                )
                SELECT
                  (SELECT COUNT(*)::int FROM del_attempts) AS "attemptsDeleted",
                  (SELECT COUNT(*)::int FROM del_media) AS "mediaItemsDeleted",
                  (SELECT COUNT(*)::int FROM del_mappings) AS "syncMappingsDeleted"
              `;

              const subCounts = subCountsRows[0];

              // 2e. Delete expired Delivery records (DELIVERED, FAILED, SKIPPED, CANCELLED, UNCERTAIN)
              const candidates = await tx.$queryRaw<
                Array<{ readonly id: string; readonly hasActiveWork: boolean }>
              >`
                SELECT
                  d.id,
                  (
                    d.status IN (
                      'PENDING'::"DeliveryStatus",
                      'QUEUED'::"DeliveryStatus",
                      'RETRYING'::"DeliveryStatus",
                      'DELIVERING'::"DeliveryStatus"
                    )
                    OR EXISTS (
                      SELECT 1
                      FROM delivery_edit_syncs des
                      WHERE des.delivery_id = d.id
                        AND des.status IN (
                          'PENDING'::"EditSyncStatus",
                          'QUEUED'::"EditSyncStatus",
                          'SYNCING'::"EditSyncStatus",
                          'RETRYING'::"EditSyncStatus"
                        )
                        AND (
                          des.created_at > ${maxDeadlineCutoff}
                          OR (
                            des.status = 'SYNCING'::"EditSyncStatus"
                            AND des.updated_at > ${activeLeaseCutoff}
                          )
                          OR des.id = ANY(${activeEditSyncList}::text[])
                        )
                    )
                  ) AS "hasActiveWork"
                FROM deliveries d
                WHERE d.created_at <= ${retentionCutoff}
                  AND NOT (d.id = ANY(${protectedDeliveryIds}::text[]))
                ORDER BY d.created_at ASC
                LIMIT ${batchSize}
                FOR UPDATE OF d SKIP LOCKED
              `;

              const eligibleIds: string[] = [];
              const newlyProtected: string[] = [];

              for (const candidate of candidates) {
                if (candidate.hasActiveWork || activeBullMq.deliveryIds.has(candidate.id)) {
                  newlyProtected.push(candidate.id);
                } else {
                  eligibleIds.push(candidate.id);
                }
              }

              let deletedDeliveryIds: string[] = [];
              if (eligibleIds.length > 0) {
                const deleted = await tx.$queryRaw<Array<{ readonly id: string }>>`
                  DELETE FROM deliveries
                  WHERE id = ANY(${eligibleIds}::text[])
                    AND status IN (
                      'DELIVERED'::"DeliveryStatus",
                      'FAILED'::"DeliveryStatus",
                      'SKIPPED'::"DeliveryStatus",
                      'CANCELLED'::"DeliveryStatus",
                      'UNCERTAIN'::"DeliveryStatus"
                    )
                  RETURNING id
                `;
                deletedDeliveryIds = deleted.map((r) => r.id);
              }

              return {
                lockedOut: false as const,
                editSyncsDeleted: deletedEditSyncs.length,
                attemptsDeleted: subCounts?.attemptsDeleted ?? 0,
                mediaItemsDeleted: subCounts?.mediaItemsDeleted ?? 0,
                syncMappingsDeleted: subCounts?.syncMappingsDeleted ?? 0,
                fetchedDeliveries: candidates.length,
                deletedDeliveryIds,
                newlyProtected,
              };
            }, CLEANUP_TX_OPTIONS);

            if (batchOutcome.lockedOut) {
              skippedDueToPgLock = true;
              break;
            }

            deliveryEditSyncsDeleted += batchOutcome.editSyncsDeleted;
            deliveryAttemptsDeleted += batchOutcome.attemptsDeleted;
            deliveryMediaItemsDeleted += batchOutcome.mediaItemsDeleted;
            messageSyncMappingsDeleted += batchOutcome.syncMappingsDeleted;
            deliveriesDeleted += batchOutcome.deletedDeliveryIds.length;
            activeProtectedCount += batchOutcome.newlyProtected.length;
            protectedDeliveryIds.push(...batchOutcome.newlyProtected);
            expiredRecordsFound +=
              batchOutcome.editSyncsDeleted +
              batchOutcome.attemptsDeleted +
              batchOutcome.mediaItemsDeleted +
              batchOutcome.syncMappingsDeleted +
              batchOutcome.fetchedDeliveries;

            if (batchOutcome.deletedDeliveryIds.length > 0) {
              redisDeliveryReceiptsDeleted += await deleteRedisDeliveryReceiptsBestEffort(
                batchOutcome.deletedDeliveryIds,
              );
            }

            if (
              batchOutcome.editSyncsDeleted < batchSize &&
              batchOutcome.attemptsDeleted < batchSize &&
              batchOutcome.mediaItemsDeleted < batchSize &&
              batchOutcome.syncMappingsDeleted < batchSize &&
              batchOutcome.fetchedDeliveries < batchSize
            ) {
              break;
            }
          }
        } catch (error) {
          recordPhaseFailure('delete_deliveries_and_subrecords', error);
        }
      }

      // -----------------------------------------------------------------------
      // Batch Group 3: Permanently delete expired Translations (BEFORE IncomingMessage
      // so source_incoming_message_id linkage is intact) and expired IncomingMessages
      // inside one bounded transaction per batch.
      // -----------------------------------------------------------------------
      if (!skippedDueToPgLock) {
        try {
          const protectedTranslationIds: string[] = [];
          const protectedIncomingIds: string[] = [];

          for (let batch = 0; batch < maxBatchesPerRun; batch += 1) {
            await renewLockBestEffort();
            const batchOutcome = await prisma.$transaction(async (tx) => {
              if (!(await acquirePgBatchLock(tx, pgLockNamespace))) {
                return { lockedOut: true as const };
              }

              // 3a. Expired Translation rows
              const translationCandidates = await tx.$queryRaw<
                Array<{
                  readonly id: string;
                  readonly contentFingerprint: string;
                  readonly configFingerprint: string;
                  readonly targetLanguage: string;
                  readonly provider: string;
                  readonly hasActiveReference: boolean;
                }>
              >`
                SELECT
                  t.id,
                  t.content_fingerprint AS "contentFingerprint",
                  t.config_fingerprint AS "configFingerprint",
                  t.target_language AS "targetLanguage",
                  t.provider,
                  (
                    (
                      t.status = 'PENDING'::"TranslationStatus"
                      AND t.updated_at > ${activeLeaseCutoff}
                      AND t.created_at > ${maxDeadlineCutoff}
                    )
                    OR EXISTS (
                      SELECT 1
                      FROM deliveries d
                      INNER JOIN incoming_messages im
                        ON im.id = d.incoming_message_id AND im.user_id = d.user_id
                      WHERE d.translation_id = t.id
                        AND d.status IN (
                          'PENDING'::"DeliveryStatus",
                          'QUEUED'::"DeliveryStatus",
                          'DELIVERING'::"DeliveryStatus",
                          'RETRYING'::"DeliveryStatus"
                        )
                        AND (
                          im.created_at > ${retentionCutoff}
                          OR (
                            d.status = 'DELIVERING'::"DeliveryStatus"
                            AND d.claimed_at IS NOT NULL
                            AND d.claimed_at > ${activeLeaseCutoff}
                          )
                          OR d.id = ANY(${activeDeliveryList}::text[])
                        )
                    )
                    OR EXISTS (
                      SELECT 1
                      FROM delivery_media_items dmi
                      INNER JOIN deliveries d
                        ON d.id = dmi.delivery_id AND d.user_id = dmi.user_id
                      INNER JOIN incoming_messages im
                        ON im.id = d.incoming_message_id AND im.user_id = d.user_id
                      WHERE dmi.translation_id = t.id
                        AND d.status IN (
                          'PENDING'::"DeliveryStatus",
                          'QUEUED'::"DeliveryStatus",
                          'DELIVERING'::"DeliveryStatus",
                          'RETRYING'::"DeliveryStatus"
                        )
                        AND (
                          im.created_at > ${retentionCutoff}
                          OR (
                            d.status = 'DELIVERING'::"DeliveryStatus"
                            AND d.claimed_at IS NOT NULL
                            AND d.claimed_at > ${activeLeaseCutoff}
                          )
                          OR d.id = ANY(${activeDeliveryList}::text[])
                        )
                    )
                    OR EXISTS (
                      SELECT 1
                      FROM delivery_edit_syncs des
                      WHERE des.translation_id = t.id
                        AND des.status IN (
                          'PENDING'::"EditSyncStatus",
                          'QUEUED'::"EditSyncStatus",
                          'SYNCING'::"EditSyncStatus",
                          'RETRYING'::"EditSyncStatus"
                        )
                        AND (
                          des.created_at > ${maxDeadlineCutoff}
                          OR (
                            des.status = 'SYNCING'::"EditSyncStatus"
                            AND des.updated_at > ${activeLeaseCutoff}
                          )
                          OR des.id = ANY(${activeEditSyncList}::text[])
                        )
                    )
                  ) AS "hasActiveReference"
                FROM translations t
                WHERE (
                  t.created_at <= ${retentionCutoff}
                  OR EXISTS (
                    SELECT 1
                    FROM incoming_messages im
                    WHERE im.id = t.source_incoming_message_id
                      AND im.created_at <= ${retentionCutoff}
                  )
                )
                  AND NOT (t.id = ANY(${protectedTranslationIds}::text[]))
                ORDER BY t.created_at ASC
                LIMIT ${batchSize}
                FOR UPDATE OF t SKIP LOCKED
              `;

              const eligibleTranslations: typeof translationCandidates = [];
              const newlyProtectedTranslations: string[] = [];

              for (const candidate of translationCandidates) {
                if (candidate.hasActiveReference || activeBullMq.translationIds.has(candidate.id)) {
                  newlyProtectedTranslations.push(candidate.id);
                } else {
                  eligibleTranslations.push(candidate);
                }
              }

              let deletedTranslationRows: Array<{
                readonly contentFingerprint: string;
                readonly configFingerprint: string;
                readonly targetLanguage: string;
                readonly provider: string;
              }> = [];

              if (eligibleTranslations.length > 0) {
                const eligibleIds = eligibleTranslations.map((row) => row.id);
                deletedTranslationRows = await tx.$queryRaw<
                  Array<{
                    readonly contentFingerprint: string;
                    readonly configFingerprint: string;
                    readonly targetLanguage: string;
                    readonly provider: string;
                  }>
                >`
                  DELETE FROM translations
                  WHERE id = ANY(${eligibleIds}::text[])
                  RETURNING
                    content_fingerprint AS "contentFingerprint",
                    config_fingerprint AS "configFingerprint",
                    target_language AS "targetLanguage",
                    provider
                `;
              }

              // 3b. Expired IncomingMessage rows
              const incomingCandidates = await tx.$queryRaw<
                Array<{
                  readonly id: string;
                  readonly contentPurgedAt: Date | null;
                  readonly hasActiveDbJob: boolean;
                  readonly hasNonExpiredDelivery: boolean;
                }>
              >`
                SELECT
                  im.id,
                  im.content_purged_at AS "contentPurgedAt",
                  (
                    EXISTS (
                      SELECT 1
                      FROM deliveries d
                      WHERE d.incoming_message_id = im.id
                        AND d.user_id = im.user_id
                        AND (
                          d.status IN (
                            'PENDING'::"DeliveryStatus",
                            'QUEUED'::"DeliveryStatus",
                            'RETRYING'::"DeliveryStatus",
                            'DELIVERING'::"DeliveryStatus"
                          )
                          OR d.id = ANY(${activeDeliveryList}::text[])
                        )
                    )
                    OR EXISTS (
                      SELECT 1
                      FROM delivery_media_items dmi
                      INNER JOIN deliveries d
                        ON d.id = dmi.delivery_id AND d.user_id = dmi.user_id
                      WHERE dmi.incoming_message_id = im.id
                        AND dmi.user_id = im.user_id
                        AND (
                          d.status IN (
                            'PENDING'::"DeliveryStatus",
                            'QUEUED'::"DeliveryStatus",
                            'RETRYING'::"DeliveryStatus",
                            'DELIVERING'::"DeliveryStatus"
                          )
                          OR d.id = ANY(${activeDeliveryList}::text[])
                        )
                    )
                    OR EXISTS (
                      SELECT 1
                      FROM delivery_edit_syncs des
                      WHERE des.incoming_message_id = im.id
                        AND des.user_id = im.user_id
                        AND des.status IN (
                          'PENDING'::"EditSyncStatus",
                          'QUEUED'::"EditSyncStatus",
                          'SYNCING'::"EditSyncStatus",
                          'RETRYING'::"EditSyncStatus"
                        )
                        AND (
                          des.created_at > ${maxDeadlineCutoff}
                          OR (
                            des.status = 'SYNCING'::"EditSyncStatus"
                            AND des.updated_at > ${activeLeaseCutoff}
                          )
                          OR des.id = ANY(${activeEditSyncList}::text[])
                        )
                    )
                    OR EXISTS (
                      SELECT 1
                      FROM outbox_events oe
                      WHERE oe.aggregate_type = 'IncomingMessage'
                        AND oe.aggregate_id = im.id
                        AND oe.status IN ('PENDING'::"OutboxStatus", 'DISPATCHING'::"OutboxStatus")
                        AND oe.job_id LIKE '%__edit__%'
                        AND oe.created_at > ${activeLeaseCutoff}
                    )
                    OR EXISTS (
                      SELECT 1
                      FROM translations t
                      WHERE t.source_incoming_message_id = im.id
                        AND t.status = 'PENDING'::"TranslationStatus"
                        AND t.updated_at > ${activeLeaseCutoff}
                        AND t.created_at > ${maxDeadlineCutoff}
                    )
                    OR (
                      im.status = 'PROCESSING'::"IncomingMessageStatus"
                      AND im.updated_at > ${activeLeaseCutoff}
                    )
                  ) AS "hasActiveDbJob",
                  (
                    EXISTS (
                      SELECT 1
                      FROM deliveries d
                      WHERE d.incoming_message_id = im.id
                        AND d.user_id = im.user_id
                        AND d.created_at > ${retentionCutoff}
                    )
                    OR EXISTS (
                      SELECT 1
                      FROM delivery_media_items dmi
                      INNER JOIN deliveries d
                        ON d.id = dmi.delivery_id AND d.user_id = dmi.user_id
                      WHERE dmi.incoming_message_id = im.id
                        AND dmi.user_id = im.user_id
                        AND d.created_at > ${retentionCutoff}
                    )
                  ) AS "hasNonExpiredDelivery"
                FROM incoming_messages im
                WHERE im.created_at <= ${retentionCutoff}
                  AND NOT (im.id = ANY(${protectedIncomingIds}::text[]))
                ORDER BY im.created_at ASC
                LIMIT ${batchSize}
                FOR UPDATE OF im SKIP LOCKED
              `;

              const deletableIncomingIds: string[] = [];
              const purgeOnlyIncomingIds: string[] = [];
              const newlyProtectedIncoming: string[] = [];

              for (const candidate of incomingCandidates) {
                if (candidate.hasActiveDbJob || activeBullMq.incomingMessageIds.has(candidate.id)) {
                  newlyProtectedIncoming.push(candidate.id);
                } else if (candidate.hasNonExpiredDelivery) {
                  newlyProtectedIncoming.push(candidate.id);
                  if (candidate.contentPurgedAt === null) {
                    purgeOnlyIncomingIds.push(candidate.id);
                  }
                } else {
                  deletableIncomingIds.push(candidate.id);
                }
              }

              let purgedIncoming = 0;
              if (purgeOnlyIncomingIds.length > 0) {
                purgedIncoming = await tx.$executeRaw`
                  UPDATE incoming_messages
                  SET text_content = NULL,
                      caption_content = NULL,
                      payload_json = NULL,
                      content_fingerprint = NULL,
                      content_purged_at = ${now}
                  WHERE id = ANY(${purgeOnlyIncomingIds}::text[])
                    AND content_purged_at IS NULL
                `;
              }

              let deletedIncoming = 0;
              if (deletableIncomingIds.length > 0) {
                const deletedRows = await tx.$queryRaw<Array<{ readonly id: string }>>`
                  DELETE FROM incoming_messages
                  WHERE id = ANY(${deletableIncomingIds}::text[])
                  RETURNING id
                `;
                deletedIncoming = deletedRows.length;
              }

              return {
                lockedOut: false as const,
                fetchedTranslations: translationCandidates.length,
                deletedTranslationRows,
                newlyProtectedTranslations,
                fetchedIncoming: incomingCandidates.length,
                deletedIncoming,
                purgedIncoming,
                newlyProtectedIncoming,
              };
            }, CLEANUP_TX_OPTIONS);

            if (batchOutcome.lockedOut) {
              skippedDueToPgLock = true;
              break;
            }

            expiredRecordsFound += batchOutcome.fetchedTranslations + batchOutcome.fetchedIncoming;
            translationsDeleted += batchOutcome.deletedTranslationRows.length;
            incomingMessagesDeleted += batchOutcome.deletedIncoming;
            incomingMessagesPurged += batchOutcome.purgedIncoming;
            activeProtectedCount +=
              batchOutcome.newlyProtectedTranslations.length +
              batchOutcome.newlyProtectedIncoming.length;
            protectedTranslationIds.push(...batchOutcome.newlyProtectedTranslations);
            protectedIncomingIds.push(...batchOutcome.newlyProtectedIncoming);

            if (batchOutcome.deletedTranslationRows.length > 0) {
              redisTranslationKeysDeleted += await deleteRedisTranslationKeysBestEffort(
                batchOutcome.deletedTranslationRows,
              );
            }

            if (
              batchOutcome.fetchedTranslations < batchSize &&
              batchOutcome.fetchedIncoming < batchSize
            ) {
              break;
            }
          }
        } catch (error) {
          recordPhaseFailure('delete_translations_and_incoming_messages', error);
        }
      }

      // -----------------------------------------------------------------------
      // Batch Group 4: Delete expired finalized IncomingMediaGroup, OutboxEvent,
      // and DeadLetterJob records in a single multi-CTE statement per batch.
      // (All 3 tables are mutually FK-independent.)
      // -----------------------------------------------------------------------
      if (!skippedDueToPgLock) {
        try {
          for (let batch = 0; batch < maxBatchesPerRun; batch += 1) {
            await renewLockBestEffort();
            const batchOutcome = await prisma.$transaction(async (tx) => {
              if (!(await acquirePgBatchLock(tx, pgLockNamespace))) {
                return { lockedOut: true as const };
              }
              const countsRows = await tx.$queryRaw<
                Array<{
                  readonly mediaGroupsDeleted: number;
                  readonly outboxDeleted: number;
                  readonly dlqDeleted: number;
                }>
              >`
                WITH group_victims AS (
                  SELECT id
                  FROM incoming_media_groups
                  WHERE created_at <= ${retentionCutoff}
                    AND status IN (
                      'PROCESSED'::"MediaGroupStatus",
                      'SKIPPED'::"MediaGroupStatus",
                      'FAILED'::"MediaGroupStatus"
                    )
                    AND NOT (id = ANY(${activeMediaGroupList}::text[]))
                  ORDER BY created_at ASC
                  LIMIT ${batchSize}
                  FOR UPDATE SKIP LOCKED
                ),
                del_groups AS (
                  DELETE FROM incoming_media_groups
                  WHERE id IN (SELECT id FROM group_victims)
                  RETURNING id
                ),
                outbox_victims AS (
                  SELECT id
                  FROM outbox_events
                  WHERE created_at <= ${retentionCutoff}
                    AND NOT (
                      status = 'DISPATCHING'::"OutboxStatus"
                      AND locked_at IS NOT NULL
                      AND locked_at > ${activeLeaseCutoff}
                    )
                  ORDER BY created_at ASC
                  LIMIT ${batchSize}
                  FOR UPDATE SKIP LOCKED
                ),
                del_outbox AS (
                  DELETE FROM outbox_events
                  WHERE id IN (SELECT id FROM outbox_victims)
                  RETURNING id
                ),
                dlq_victims AS (
                  SELECT id
                  FROM dead_letter_jobs
                  WHERE created_at <= ${retentionCutoff}
                  ORDER BY created_at ASC
                  LIMIT ${batchSize}
                  FOR UPDATE SKIP LOCKED
                ),
                del_dlq AS (
                  DELETE FROM dead_letter_jobs
                  WHERE id IN (SELECT id FROM dlq_victims)
                  RETURNING id
                )
                SELECT
                  (SELECT COUNT(*)::int FROM del_groups) AS "mediaGroupsDeleted",
                  (SELECT COUNT(*)::int FROM del_outbox) AS "outboxDeleted",
                  (SELECT COUNT(*)::int FROM del_dlq) AS "dlqDeleted"
              `;

              const row = countsRows[0];
              return {
                lockedOut: false as const,
                mediaGroupsDeleted: row?.mediaGroupsDeleted ?? 0,
                outboxDeleted: row?.outboxDeleted ?? 0,
                dlqDeleted: row?.dlqDeleted ?? 0,
              };
            }, CLEANUP_TX_OPTIONS);

            if (batchOutcome.lockedOut) {
              skippedDueToPgLock = true;
              break;
            }

            incomingMediaGroupsDeleted += batchOutcome.mediaGroupsDeleted;
            outboxEventsDeleted += batchOutcome.outboxDeleted;
            deadLetterJobsDeleted += batchOutcome.dlqDeleted;
            expiredRecordsFound +=
              batchOutcome.mediaGroupsDeleted +
              batchOutcome.outboxDeleted +
              batchOutcome.dlqDeleted;

            if (
              batchOutcome.mediaGroupsDeleted < batchSize &&
              batchOutcome.outboxDeleted < batchSize &&
              batchOutcome.dlqDeleted < batchSize
            ) {
              break;
            }
          }
        } catch (error) {
          recordPhaseFailure('delete_operational_queue_tables', error);
        }
      }

      // -----------------------------------------------------------------------
      // Phase 8: Coordinated BullMQ & Redis Cleanup (runs even when idle!)
      // Removes expired completed, failed, and abandoned (wait/delayed/prioritized/paused)
      // jobs across all queues and trims event streams. NEVER removes active jobs.
      // -----------------------------------------------------------------------
      if (!skippedDueToPgLock && queueRegistry) {
        try {
          const queueEntries: ReadonlyArray<
            readonly [QueueName, Pick<Queue<unknown, unknown>, 'clean' | 'trimEvents'>]
          > = [
            [QUEUE_NAMES.INCOMING_POSTS, queueRegistry.incomingPosts],
            [QUEUE_NAMES.USER_DISTRIBUTION, queueRegistry.userDistributions],
            [QUEUE_NAMES.TRANSLATIONS, queueRegistry.translations],
            [QUEUE_NAMES.DELIVERIES, queueRegistry.deliveries],
          ];

          for (const [queueName, queue] of queueEntries) {
            await renewLockBestEffort();
            const policyRetention = resolveQueueRetentionMs(queueName);
            const completedRetentionMs = Math.min(
              STRICT_MESSAGE_RETENTION_MS,
              Math.max(
                1_000,
                options.completedJobRetentionMs ?? policyRetention.completedRetentionMs,
              ),
            );
            const failedRetentionMs = Math.min(
              STRICT_MESSAGE_RETENTION_MS,
              Math.max(1_000, options.failedJobRetentionMs ?? policyRetention.failedRetentionMs),
            );

            const wallNowMs = Date.now();
            const completedGraceMs = computeBullMqCleanGraceMs(
              now,
              completedRetentionMs,
              wallNowMs,
            );
            const failedGraceMs = computeBullMqCleanGraceMs(now, failedRetentionMs, wallNowMs);
            const abandonedGraceMs = computeBullMqCleanGraceMs(
              now,
              STRICT_MESSAGE_RETENTION_MS,
              wallNowMs,
            );

            const [
              cleanedCompleted,
              cleanedFailed,
              cleanedDelayed,
              cleanedPrioritized,
              cleanedWait,
              cleanedPaused,
            ] = await Promise.all([
              queue.clean(completedGraceMs, bullmqCleanLimitPerState, 'completed'),
              queue.clean(failedGraceMs, bullmqCleanLimitPerState, 'failed'),
              queue.clean(abandonedGraceMs, bullmqCleanLimitPerState, 'delayed'),
              queue.clean(abandonedGraceMs, bullmqCleanLimitPerState, 'prioritized'),
              queue.clean(abandonedGraceMs, bullmqCleanLimitPerState, 'wait'),
              queue.clean(abandonedGraceMs, bullmqCleanLimitPerState, 'paused'),
            ]);

            redisCompletedJobsRemoved += cleanedCompleted.length;
            redisFailedJobsRemoved += cleanedFailed.length;
            redisAbandonedJobsRemoved +=
              cleanedDelayed.length +
              cleanedPrioritized.length +
              cleanedWait.length +
              cleanedPaused.length;

            // Keep BullMQ Redis event stream bounded so Redis memory never grows unboundedly.
            await queue.trimEvents(MAX_QUEUE_EVENT_STREAM_LENGTH).catch(() => undefined);
          }
        } catch (error) {
          recordPhaseFailure('cleanup_bullmq_redis_queues', error);
        }
      }

      // -----------------------------------------------------------------------
      // Phase 9: Sweep stale local temporary media files (never touches Telegram)
      // -----------------------------------------------------------------------
      if (!skippedDueToPgLock && tempMediaManager) {
        try {
          tempMediaFilesDeleted = await tempMediaManager.sweepStaleFiles();
        } catch (error) {
          recordPhaseFailure('sweep_temp_media_files', error);
        }
      }
    } finally {
      if (distributedLock && lockToken) {
        await distributedLock.release(lockToken);
      }
    }

    const durationMs = Math.max(0, Date.now() - wallStartMs);
    const temporaryRecordsDeleted =
      deliveryAttemptsDeleted +
      deliveryMediaItemsDeleted +
      messageSyncMappingsDeleted +
      deliveryEditSyncsDeleted +
      translationsDeleted +
      outboxEventsDeleted +
      deadLetterJobsDeleted +
      incomingMediaGroupsDeleted;
    const recordsDeleted =
      incomingMessagesDeleted +
      incomingMessagesPurged +
      deliveriesDeleted +
      temporaryRecordsDeleted;
    const redisJobsRemoved =
      redisCompletedJobsRemoved +
      redisFailedJobsRemoved +
      redisAbandonedJobsRemoved +
      bullmqJobsRemoved;

    const breakdown: MessageRetentionCleanupBreakdown = {
      incomingMessagesDeleted,
      incomingMessagesPurged,
      deliveriesDeleted,
      deliveryAttemptsDeleted,
      deliveryMediaItemsDeleted,
      messageSyncMappingsDeleted,
      deliveryEditSyncsDeleted,
      translationsDeleted,
      outboxEventsDeleted,
      deadLetterJobsDeleted,
      incomingMediaGroupsDeleted,
      temporaryRecordsDeleted,
      tempMediaFilesDeleted,
      redisTranslationKeysDeleted,
      redisDeliveryReceiptsDeleted,
      redisCompletedJobsRemoved,
      redisFailedJobsRemoved,
      redisAbandonedJobsRemoved,
      redisJobsRemoved,
    };

    const stuckJobsExpired: StuckJobsExpiredSummary = {
      deliveriesCancelled,
      deliveriesMarkedUncertain,
      editSyncsFailed,
      incomingMessagesFailed,
      mediaGroupsFailed,
      bullmqJobsRemoved,
      creditReservationsReleased,
    };

    if (!skippedDueToPgLock) {
      totalRuns += 1;
      lastExecutionAt = executedAt;
      lastDurationMs = durationMs;

      if (failedDeletionCount > 0) {
        totalFailures += 1;
        consecutiveFailures += 1;
        alertMonitor?.recordRetentionCleanupOutcome(false, {
          consecutiveFailures,
          lastError: lastPhaseErrorMessage,
          lastSuccessfulCleanupAt,
        });

        if (consecutiveFailures >= failureAlertThreshold) {
          logger.error(
            {
              component: 'message-retention',
              event: 'retention_cleanup_repeated_failure',
              executedAt,
              retentionCutoffAt,
              consecutiveFailures,
              failureAlertThreshold,
              failedDeletionCount,
              lastSuccessfulCleanupAt,
              durationMs,
            },
            '24-hour database retention cleanup repeatedly failed; triggering operational alert',
          );
          if (alertMonitor) {
            await alertMonitor.evaluateOnce().catch(() => undefined);
          }
        }
      } else {
        const hadPriorFailure = consecutiveFailures > 0;
        consecutiveFailures = 0;
        lastSuccessfulCleanupAt = executedAt;
        alertMonitor?.recordRetentionCleanupOutcome(true, {
          lastSuccessfulCleanupAt,
        });
        if (hadPriorFailure && alertMonitor) {
          await alertMonitor.evaluateOnce().catch(() => undefined);
        }
      }
    }

    const result: MessageRetentionCleanupResult = {
      executedAt,
      retentionCutoffAt,
      durationMs,
      skippedDueToLock: skippedDueToPgLock,
      expiredRecordsFound,
      recordsDeleted,
      incomingMessagesDeleted,
      deliveriesDeleted,
      temporaryRecordsDeleted,
      redisJobsRemoved,
      failedDeletionCount,
      activeProtectedCount,
      breakdown,
      stuckJobsExpired,
      lastSuccessfulCleanupAt,
      consecutiveFailures,
    };

    lastResult = result;

    // Privacy-safe structured summary: logs metrics/counts ONLY, NEVER deleted message content.
    if (!skippedDueToPgLock) {
      logger.info(
        {
          component: 'message-retention',
          event: 'retention_cleanup_completed',
          executedAt: result.executedAt,
          retentionCutoffAt: result.retentionCutoffAt,
          durationMs: result.durationMs,
          expiredRecordsFound: result.expiredRecordsFound,
          recordsDeleted: result.recordsDeleted,
          incomingMessagesDeleted: result.incomingMessagesDeleted,
          deliveriesDeleted: result.deliveriesDeleted,
          temporaryRecordsDeleted: result.temporaryRecordsDeleted,
          redisJobsRemoved: result.redisJobsRemoved,
          failedDeletionCount: result.failedDeletionCount,
          activeProtectedCount: result.activeProtectedCount,
          lastSuccessfulCleanupAt: result.lastSuccessfulCleanupAt,
          consecutiveFailures: result.consecutiveFailures,
          breakdown: result.breakdown,
          stuckJobsExpired: result.stuckJobsExpired,
        },
        result.failedDeletionCount > 0
          ? 'Completed 24-hour database retention cleanup run with partial failures'
          : 'Completed 24-hour database retention cleanup run',
      );
    }

    return result;
  };

  const runCleanupOnce = async (
    runOptions?: RunCleanupOnceOptions,
  ): Promise<MessageRetentionCleanupResult> => {
    if (activeRunPromise) {
      const now = runOptions?.now ?? nowFn();
      return {
        executedAt: now.toISOString(),
        retentionCutoffAt: computeRetentionCutoffUtc(now).toISOString(),
        durationMs: 0,
        skippedDueToLock: true,
        expiredRecordsFound: 0,
        recordsDeleted: 0,
        incomingMessagesDeleted: 0,
        deliveriesDeleted: 0,
        temporaryRecordsDeleted: 0,
        redisJobsRemoved: 0,
        failedDeletionCount: 0,
        activeProtectedCount: 0,
        breakdown: emptyBreakdown(),
        stuckJobsExpired: emptyStuckSummary(),
        lastSuccessfulCleanupAt,
        consecutiveFailures,
      };
    }

    const promise = executeCleanup(runOptions);
    activeRunPromise = promise;
    try {
      return await promise;
    } finally {
      activeRunPromise = null;
    }
  };

  const scheduleNextRun = (): void => {
    if (!running) {
      return;
    }
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void runCleanupOnce()
        .catch((error: unknown) => {
          logger.error(
            { component: 'message-retention', err: sanitizeErrorForLog(error) },
            'Unhandled error in scheduled 24-hour database retention cleanup run',
          );
        })
        .finally(() => {
          scheduleNextRun();
        });
    }, intervalMs);
    pollTimer.unref();
  };

  return {
    name: 'message-retention-cleanup',

    isRunning(): boolean {
      return running;
    },

    runCleanupOnce,

    getStatus(): MessageRetentionServiceStatus {
      return {
        enabled,
        running,
        intervalMs,
        retentionMs: STRICT_MESSAGE_RETENTION_MS,
        batchSize,
        maxBatchesPerRun,
        maxProcessingDeadlineMs,
        activeJobLeaseMs,
        totalRuns,
        totalFailures,
        consecutiveFailures,
        lastExecutionAt,
        lastSuccessfulCleanupAt,
        lastDurationMs,
        lastResult,
      };
    },

    start(): Promise<void> {
      if (running) {
        return Promise.resolve();
      }
      if (!enabled) {
        logger.info(
          { component: 'message-retention' },
          'Automatic 24-hour database retention cleanup scheduler is disabled by configuration',
        );
        return Promise.resolve();
      }

      running = true;
      logger.info(
        {
          component: 'message-retention',
          retentionHours: STRICT_MESSAGE_RETENTION_HOURS,
          intervalMs,
          initialDelayMs,
          batchSize,
          maxBatchesPerRun,
          maxProcessingDeadlineMs,
          activeJobLeaseMs,
        },
        'Started automatic 24-hour database retention cleanup scheduler',
      );

      if (initialDelayMs === 0) {
        void runCleanupOnce()
          .catch((error: unknown) => {
            logger.error(
              { component: 'message-retention', err: sanitizeErrorForLog(error) },
              'Unhandled error in startup 24-hour database retention cleanup run',
            );
          })
          .finally(() => {
            scheduleNextRun();
          });
      } else {
        initialTimer = setTimeout(() => {
          initialTimer = null;
          void runCleanupOnce()
            .catch((error: unknown) => {
              logger.error(
                { component: 'message-retention', err: sanitizeErrorForLog(error) },
                'Unhandled error in initial 24-hour database retention cleanup run',
              );
            })
            .finally(() => {
              scheduleNextRun();
            });
        }, initialDelayMs);
        initialTimer.unref();
      }

      return Promise.resolve();
    },

    async stop(): Promise<void> {
      if (!running) {
        return;
      }
      running = false;
      if (initialTimer) {
        clearTimeout(initialTimer);
        initialTimer = null;
      }
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      if (activeRunPromise) {
        await Promise.allSettled([activeRunPromise]);
      }
      logger.info(
        { component: 'message-retention', totalRuns, lastSuccessfulCleanupAt },
        'Stopped automatic 24-hour database retention cleanup scheduler',
      );
    },
  };
}
