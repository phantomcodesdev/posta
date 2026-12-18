import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { TempMediaManager } from '../distribution/media-temp-storage.js';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import type { RedisConnectionManager } from '../queue/connection.js';
import {
  buildDeliveryJobId,
  buildIncomingPostJobId,
  type QueueRegistry,
} from '../queue/index.js';
import type { EntitlementService } from '../services/billing/entitlement.service.js';
import { buildTranslationRedisCacheKey } from '../translation/cache.js';
import type { LifecycleService } from '../types/index.js';
import { sanitizeErrorForLog } from '../utils/redact.js';
import type { OperationalAlertMonitor } from './alert-monitor.js';

/**
 * Strict 24-hour UTC maximum retention period for temporary message content.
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
const PG_FALLBACK_LOCK_NAMESPACE = 'posta:message-retention-cleanup';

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

export interface RetentionDistributedLock {
  acquire(ttlMs: number): Promise<string | null>;
  renew(token: string, ttlMs: number): Promise<boolean>;
  release(token: string): Promise<void>;
}

export interface ActiveQueueJobSnapshot {
  readonly incomingMessageIds: ReadonlySet<string>;
  readonly translationIds: ReadonlySet<string>;
  readonly deliveryIds: ReadonlySet<string>;
}

export interface MessageRetentionCleanupBreakdown {
  readonly incomingMessagesPurged: number;
  readonly translationsDeleted: number;
  readonly outboxEventsDeleted: number;
  readonly deadLetterJobsDeleted: number;
  readonly incomingMediaGroupsDeleted: number;
  readonly tempMediaFilesDeleted: number;
  readonly redisTranslationKeysDeleted: number;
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
    incomingMessagesPurged: 0,
    translationsDeleted: 0,
    outboxEventsDeleted: 0,
    deadLetterJobsDeleted: 0,
    incomingMediaGroupsDeleted: 0,
    tempMediaFilesDeleted: 0,
    redisTranslationKeysDeleted: 0,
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
  const translationIds = new Set<string>();
  const deliveryIds = new Set<string>();

  if (!queueRegistry) {
    return { incomingMessageIds, translationIds, deliveryIds };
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
    }
    for (const job of distActive) {
      if (job.data.incomingPostId) {
        incomingMessageIds.add(job.data.incomingPostId);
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
      if (job.data.translationId) {
        translationIds.add(job.data.translationId);
      }
      if (job.data.deliveryRecordId) {
        deliveryIds.add(job.data.deliveryRecordId);
      }
    }
  } catch (error) {
    logger.debug(
      { component: 'message-retention', err: sanitizeErrorForLog(error) },
      'Unable to inspect active BullMQ jobs; relying on database active-job leases',
    );
  }

  return { incomingMessageIds, translationIds, deliveryIds };
}

async function removeWaitingOrDelayedBullMqJobBestEffort(
  queue:
    | QueueRegistry['deliveries']
    | QueueRegistry['incomingPosts']
    | QueueRegistry['translations'],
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

async function acquirePgBatchLock(tx: Prisma.TransactionClient): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ readonly acquired: boolean }>>`
    SELECT pg_try_advisory_xact_lock(hashtext(${PG_FALLBACK_LOCK_NAMESPACE})) AS acquired
  `;
  return Boolean(rows[0]?.acquired);
}

/**
 * Automated 24-Hour UTC Message Content Data-Retention Service.
 *
 * Permanently deletes temporary message content (`IncomingMessage` text/captions/payloadJson/file_id
 * metadata, `Translation` rows + Redis cache entries, `OutboxEvent`, `DeadLetterJob`, completed
 * `IncomingMediaGroup` rows, and stale local temp media files) once content reaches 24 hours old,
 * while strictly preserving all user/channel configs, financial/billing/credit records, admin audit
 * logs, delivery history metadata, and source-to-destination `MessageSyncMapping` records.
 *
 * Guarantees:
 * - Strict 24-hour UTC cutoff (never silently extended to 48h or 72h).
 * - Runs automatically at least once every hour (and shortly after restart) even when idle.
 * - Controlled batches + indexed queries + `FOR UPDATE SKIP LOCKED` (never loads full DB in RAM).
 * - Multi-replica coordination via Redis `SET NX PX` + Lua lock with PostgreSQL advisory fallback.
 * - Active-job protection + explicit max processing deadline expiration for stuck/abandoned jobs.
 * - Privacy-safe structured logging (never logs message text/captions/payloads) + failure alerting.
 * - Never triggers Telegram message deletion in source or destination channels.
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
  const batchSize = Math.min(2_000, Math.max(1, Math.floor(options.batchSize ?? DEFAULT_BATCH_SIZE)));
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
      const removed = await redis.del(...keys);
      return removed;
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
    let usePgFallbackLock = false;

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
        usePgFallbackLock = true;
        logger.warn(
          {
            component: 'message-retention',
            err: sanitizeErrorForLog(lockError),
          },
          'Redis distributed lock unavailable for retention cleanup; falling back to PostgreSQL transaction advisory lock',
        );
      }
    } else {
      usePgFallbackLock = true;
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

    let incomingMessagesPurged = 0;
    let translationsDeleted = 0;
    let outboxEventsDeleted = 0;
    let deadLetterJobsDeleted = 0;
    let incomingMediaGroupsDeleted = 0;
    let tempMediaFilesDeleted = 0;
    let redisTranslationKeysDeleted = 0;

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
          phase,
          executedAt,
          retentionCutoffAt,
          err: sanitized,
        },
        'Message retention cleanup phase failed; will retry on next scheduled run',
      );
    };

    try {
      const activeBullMq = await readActiveBullMqJobsBestEffort(queueRegistry, logger);

      // -----------------------------------------------------------------------
      // Phase 1: Expire & cancel stuck/abandoned non-terminal jobs past deadline
      // so expired message content can never be retained indefinitely.
      // -----------------------------------------------------------------------
      try {
        for (let batch = 0; batch < maxBatchesPerRun; batch += 1) {
          await renewLockBestEffort();
          const txResult = await prisma.$transaction(async (tx) => {
            if (usePgFallbackLock && !(await acquirePgBatchLock(tx))) {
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
              WHERE im.received_at <= ${retentionCutoff}
                AND d.status IN (
                  'PENDING'::"DeliveryStatus",
                  'QUEUED'::"DeliveryStatus",
                  'RETRYING'::"DeliveryStatus",
                  'DELIVERING'::"DeliveryStatus"
                )
                AND NOT (
                  d.status = 'DELIVERING'::"DeliveryStatus"
                  AND d.claimed_at IS NOT NULL
                  AND d.claimed_at > ${activeLeaseCutoff}
                )
              ORDER BY d.created_at ASC
              LIMIT ${batchSize}
              FOR UPDATE OF d SKIP LOCKED
            `;

            const cancellable: Array<{ readonly id: string; readonly userId: string }> = [];
            const uncertain: Array<{ readonly id: string; readonly userId: string }> = [];

            for (const row of stuckDeliveries) {
              if (activeBullMq.deliveryIds.has(row.id)) {
                continue;
              }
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
                    reconciliation_note = 'Cancelled: message exceeded 24-hour content retention deadline',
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
                    reconciliation_note = 'Marked UNCERTAIN: post-send delivery stalled past 24-hour content retention deadline',
                    last_error = COALESCE(last_error, 'Post-send delivery stalled past 24-hour retention deadline'),
                    updated_at = ${now}
                WHERE id = ANY(${ids}::text[])
                  AND status = 'DELIVERING'::"DeliveryStatus"
              `;
            }

            return {
              lockedOut: false as const,
              fetched: stuckDeliveries.length,
              cancellable,
              uncertain,
            };
          });

          if (txResult.lockedOut) {
            skippedDueToPgLock = true;
            break;
          }

          deliveriesCancelled += txResult.cancellable.length;
          deliveriesMarkedUncertain += txResult.uncertain.length;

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

          if (queueRegistry && txResult.cancellable.length > 0) {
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
          }

          if (txResult.fetched < batchSize) {
            break;
          }
        }

        // Expire stuck/abandoned edit syncs, media groups, and incoming messages past deadline.
        if (!skippedDueToPgLock) {
          for (let batch = 0; batch < maxBatchesPerRun; batch += 1) {
            await renewLockBestEffort();
            const activeIncomingList = [...activeBullMq.incomingMessageIds];
            const expiredBatch = await prisma.$transaction(async (tx) => {
              if (usePgFallbackLock && !(await acquirePgBatchLock(tx))) {
                return { lockedOut: true as const };
              }

              const expiredEdits = await tx.$queryRaw<Array<{ readonly id: string }>>`
                WITH victims AS (
                  SELECT id
                  FROM delivery_edit_syncs
                  WHERE status IN (
                    'PENDING'::"EditSyncStatus",
                    'QUEUED'::"EditSyncStatus",
                    'RETRYING'::"EditSyncStatus",
                    'SYNCING'::"EditSyncStatus"
                  )
                    AND created_at <= ${maxDeadlineCutoff}
                    AND NOT (
                      status = 'SYNCING'::"EditSyncStatus"
                      AND updated_at > ${activeLeaseCutoff}
                    )
                  ORDER BY created_at ASC
                  LIMIT ${batchSize}
                  FOR UPDATE SKIP LOCKED
                )
                UPDATE delivery_edit_syncs
                SET status = 'FAILED'::"EditSyncStatus",
                    error_code = 'RETENTION_EXPIRED',
                    last_error = COALESCE(last_error, 'Expired: edit sync exceeded maximum processing deadline'),
                    updated_at = ${now}
                WHERE id IN (SELECT id FROM victims)
                RETURNING id
              `;

              const expiredGroups = await tx.$queryRaw<Array<{ readonly id: string }>>`
                WITH victims AS (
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
                  ORDER BY created_at ASC
                  LIMIT ${batchSize}
                  FOR UPDATE SKIP LOCKED
                )
                UPDATE incoming_media_groups
                SET status = 'FAILED'::"MediaGroupStatus",
                    processed_at = COALESCE(processed_at, ${now}),
                    updated_at = ${now}
                WHERE id IN (SELECT id FROM victims)
                RETURNING id
              `;

              const expiredIncoming = await tx.$queryRaw<Array<{ readonly id: string }>>`
                WITH victims AS (
                  SELECT id
                  FROM incoming_messages
                  WHERE received_at <= ${retentionCutoff}
                    AND status IN (
                      'RECEIVED'::"IncomingMessageStatus",
                      'QUEUED'::"IncomingMessageStatus",
                      'PROCESSING'::"IncomingMessageStatus"
                    )
                    AND NOT (
                      status = 'PROCESSING'::"IncomingMessageStatus"
                      AND updated_at > ${activeLeaseCutoff}
                    )
                    AND NOT (id = ANY(${activeIncomingList}::text[]))
                  ORDER BY received_at ASC
                  LIMIT ${batchSize}
                  FOR UPDATE SKIP LOCKED
                )
                UPDATE incoming_messages
                SET status = 'FAILED'::"IncomingMessageStatus",
                    processed_at = COALESCE(processed_at, ${now})
                WHERE id IN (SELECT id FROM victims)
                RETURNING id
              `;

              return {
                lockedOut: false as const,
                edits: expiredEdits.length,
                groups: expiredGroups.length,
                incomingIds: expiredIncoming.map((r) => r.id),
              };
            });

            if (expiredBatch.lockedOut) {
              skippedDueToPgLock = true;
              break;
            }

            editSyncsFailed += expiredBatch.edits;
            mediaGroupsFailed += expiredBatch.groups;
            incomingMessagesFailed += expiredBatch.incomingIds.length;

            if (queueRegistry && expiredBatch.incomingIds.length > 0) {
              for (const id of expiredBatch.incomingIds) {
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
              expiredBatch.edits < batchSize &&
              expiredBatch.groups < batchSize &&
              expiredBatch.incomingIds.length < batchSize
            ) {
              break;
            }
          }
        }
      } catch (error) {
        recordPhaseFailure('expire_stuck_jobs', error);
      }

      // -----------------------------------------------------------------------
      // Phase 2: Permanently purge temporary content on expired IncomingMessages
      // (textContent, captionContent, payloadJson, contentFingerprint -> NULL)
      // while preserving lightweight metadata needed by Delivery & MessageSyncMapping.
      // -----------------------------------------------------------------------
      if (!skippedDueToPgLock) {
        try {
          const protectedIncomingIds: string[] = [];

          for (let batch = 0; batch < maxBatchesPerRun; batch += 1) {
            await renewLockBestEffort();
            const batchOutcome = await prisma.$transaction(async (tx) => {
              if (usePgFallbackLock && !(await acquirePgBatchLock(tx))) {
                return { lockedOut: true as const };
              }

              const candidates = await tx.$queryRaw<
                Array<{ readonly id: string; readonly hasActiveDbJob: boolean }>
              >`
                SELECT
                  im.id,
                  (
                    EXISTS (
                      SELECT 1
                      FROM deliveries d
                      WHERE d.incoming_message_id = im.id
                        AND d.user_id = im.user_id
                        AND d.status = 'DELIVERING'::"DeliveryStatus"
                        AND d.claimed_at IS NOT NULL
                        AND d.claimed_at > ${activeLeaseCutoff}
                    )
                    OR EXISTS (
                      SELECT 1
                      FROM delivery_media_items dmi
                      INNER JOIN deliveries d
                        ON d.id = dmi.delivery_id AND d.user_id = dmi.user_id
                      WHERE dmi.incoming_message_id = im.id
                        AND dmi.user_id = im.user_id
                        AND d.status = 'DELIVERING'::"DeliveryStatus"
                        AND d.claimed_at IS NOT NULL
                        AND d.claimed_at > ${activeLeaseCutoff}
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
                        AND des.created_at > ${maxDeadlineCutoff}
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
                  ) AS "hasActiveDbJob"
                FROM incoming_messages im
                WHERE im.content_purged_at IS NULL
                  AND im.received_at <= ${retentionCutoff}
                  AND NOT (im.id = ANY(${protectedIncomingIds}::text[]))
                ORDER BY im.received_at ASC
                LIMIT ${batchSize}
                FOR UPDATE OF im SKIP LOCKED
              `;

              if (candidates.length === 0) {
                return {
                  lockedOut: false as const,
                  fetched: 0,
                  purged: 0,
                  newlyProtected: [] as string[],
                };
              }

              const eligibleIds: string[] = [];
              const newlyProtected: string[] = [];

              for (const candidate of candidates) {
                if (candidate.hasActiveDbJob || activeBullMq.incomingMessageIds.has(candidate.id)) {
                  newlyProtected.push(candidate.id);
                } else {
                  eligibleIds.push(candidate.id);
                }
              }

              let purged = 0;
              if (eligibleIds.length > 0) {
                purged = await tx.$executeRaw`
                  UPDATE incoming_messages
                  SET text_content = NULL,
                      caption_content = NULL,
                      payload_json = NULL,
                      content_fingerprint = NULL,
                      content_purged_at = ${now}
                  WHERE id = ANY(${eligibleIds}::text[])
                    AND content_purged_at IS NULL
                `;
              }

              return {
                lockedOut: false as const,
                fetched: candidates.length,
                purged,
                newlyProtected,
              };
            });

            if (batchOutcome.lockedOut) {
              skippedDueToPgLock = true;
              break;
            }

            expiredRecordsFound += batchOutcome.fetched;
            incomingMessagesPurged += batchOutcome.purged;
            activeProtectedCount += batchOutcome.newlyProtected.length;
            protectedIncomingIds.push(...batchOutcome.newlyProtected);

            if (batchOutcome.fetched < batchSize) {
              break;
            }
          }
        } catch (error) {
          recordPhaseFailure('purge_incoming_messages', error);
        }
      }

      // -----------------------------------------------------------------------
      // Phase 3: Permanently delete expired Translation rows (including translations
      // originated by expired IncomingMessages) + clear Redis cache keys.
      // Deliveries/MediaItems/EditSyncs preserve metadata via ON DELETE SET NULL.
      // -----------------------------------------------------------------------
      if (!skippedDueToPgLock) {
        try {
          const protectedTranslationIds: string[] = [];

          for (let batch = 0; batch < maxBatchesPerRun; batch += 1) {
            await renewLockBestEffort();
            const batchOutcome = await prisma.$transaction(async (tx) => {
              if (usePgFallbackLock && !(await acquirePgBatchLock(tx))) {
                return { lockedOut: true as const };
              }

              const candidates = await tx.$queryRaw<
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
                          im.received_at > ${retentionCutoff}
                          OR (
                            d.status = 'DELIVERING'::"DeliveryStatus"
                            AND d.claimed_at IS NOT NULL
                            AND d.claimed_at > ${activeLeaseCutoff}
                          )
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
                          im.received_at > ${retentionCutoff}
                          OR (
                            d.status = 'DELIVERING'::"DeliveryStatus"
                            AND d.claimed_at IS NOT NULL
                            AND d.claimed_at > ${activeLeaseCutoff}
                          )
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
                        AND des.created_at > ${maxDeadlineCutoff}
                    )
                  ) AS "hasActiveReference"
                FROM translations t
                WHERE (
                  t.created_at <= ${retentionCutoff}
                  OR EXISTS (
                    SELECT 1
                    FROM incoming_messages im
                    WHERE im.id = t.source_incoming_message_id
                      AND im.received_at <= ${retentionCutoff}
                  )
                )
                  AND NOT (t.id = ANY(${protectedTranslationIds}::text[]))
                ORDER BY t.created_at ASC
                LIMIT ${batchSize}
                FOR UPDATE OF t SKIP LOCKED
              `;

              if (candidates.length === 0) {
                return {
                  lockedOut: false as const,
                  fetched: 0,
                  deletedRows: [] as Array<{
                    readonly contentFingerprint: string;
                    readonly configFingerprint: string;
                    readonly targetLanguage: string;
                    readonly provider: string;
                  }>,
                  newlyProtected: [] as string[],
                };
              }

              const eligible: typeof candidates = [];
              const newlyProtected: string[] = [];

              for (const candidate of candidates) {
                if (
                  candidate.hasActiveReference ||
                  activeBullMq.translationIds.has(candidate.id)
                ) {
                  newlyProtected.push(candidate.id);
                } else {
                  eligible.push(candidate);
                }
              }

              let deletedRows: Array<{
                readonly contentFingerprint: string;
                readonly configFingerprint: string;
                readonly targetLanguage: string;
                readonly provider: string;
              }> = [];

              if (eligible.length > 0) {
                const eligibleIds = eligible.map((row) => row.id);
                deletedRows = await tx.$queryRaw<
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

              return {
                lockedOut: false as const,
                fetched: candidates.length,
                deletedRows,
                newlyProtected,
              };
            });

            if (batchOutcome.lockedOut) {
              skippedDueToPgLock = true;
              break;
            }

            expiredRecordsFound += batchOutcome.fetched;
            translationsDeleted += batchOutcome.deletedRows.length;
            activeProtectedCount += batchOutcome.newlyProtected.length;
            protectedTranslationIds.push(...batchOutcome.newlyProtected);

            if (batchOutcome.deletedRows.length > 0) {
              redisTranslationKeysDeleted += await deleteRedisTranslationKeysBestEffort(
                batchOutcome.deletedRows,
              );
            }

            if (batchOutcome.fetched < batchSize) {
              break;
            }
          }
        } catch (error) {
          recordPhaseFailure('delete_translations', error);
        }
      }

      // -----------------------------------------------------------------------
      // Phase 4: Delete expired OutboxEvent temporary processing payloads (batched)
      // -----------------------------------------------------------------------
      if (!skippedDueToPgLock) {
        try {
          for (let batch = 0; batch < maxBatchesPerRun; batch += 1) {
            await renewLockBestEffort();
            const deletedCount = await prisma.$transaction(async (tx) => {
              if (usePgFallbackLock && !(await acquirePgBatchLock(tx))) {
                return -1;
              }
              const deleted = await tx.$queryRaw<Array<{ readonly id: string }>>`
                WITH victims AS (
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
                )
                DELETE FROM outbox_events
                WHERE id IN (SELECT id FROM victims)
                RETURNING id
              `;
              return deleted.length;
            });

            if (deletedCount < 0) {
              skippedDueToPgLock = true;
              break;
            }

            expiredRecordsFound += deletedCount;
            outboxEventsDeleted += deletedCount;

            if (deletedCount < batchSize) {
              break;
            }
          }
        } catch (error) {
          recordPhaseFailure('delete_outbox_events', error);
        }
      }

      // -----------------------------------------------------------------------
      // Phase 5: Delete expired DeadLetterJob payloads (batched)
      // -----------------------------------------------------------------------
      if (!skippedDueToPgLock) {
        try {
          for (let batch = 0; batch < maxBatchesPerRun; batch += 1) {
            await renewLockBestEffort();
            const deletedCount = await prisma.$transaction(async (tx) => {
              if (usePgFallbackLock && !(await acquirePgBatchLock(tx))) {
                return -1;
              }
              const deleted = await tx.$queryRaw<Array<{ readonly id: string }>>`
                WITH victims AS (
                  SELECT id
                  FROM dead_letter_jobs
                  WHERE failed_at <= ${retentionCutoff}
                  ORDER BY failed_at ASC
                  LIMIT ${batchSize}
                  FOR UPDATE SKIP LOCKED
                )
                DELETE FROM dead_letter_jobs
                WHERE id IN (SELECT id FROM victims)
                RETURNING id
              `;
              return deleted.length;
            });

            if (deletedCount < 0) {
              skippedDueToPgLock = true;
              break;
            }

            expiredRecordsFound += deletedCount;
            deadLetterJobsDeleted += deletedCount;

            if (deletedCount < batchSize) {
              break;
            }
          }
        } catch (error) {
          recordPhaseFailure('delete_dead_letter_jobs', error);
        }
      }

      // -----------------------------------------------------------------------
      // Phase 6: Delete expired finalized IncomingMediaGroup assembly rows (batched)
      // -----------------------------------------------------------------------
      if (!skippedDueToPgLock) {
        try {
          for (let batch = 0; batch < maxBatchesPerRun; batch += 1) {
            await renewLockBestEffort();
            const deletedCount = await prisma.$transaction(async (tx) => {
              if (usePgFallbackLock && !(await acquirePgBatchLock(tx))) {
                return -1;
              }
              const deleted = await tx.$queryRaw<Array<{ readonly id: string }>>`
                WITH victims AS (
                  SELECT id
                  FROM incoming_media_groups
                  WHERE created_at <= ${retentionCutoff}
                    AND status IN (
                      'PROCESSED'::"MediaGroupStatus",
                      'SKIPPED'::"MediaGroupStatus",
                      'FAILED'::"MediaGroupStatus"
                    )
                  ORDER BY created_at ASC
                  LIMIT ${batchSize}
                  FOR UPDATE SKIP LOCKED
                )
                DELETE FROM incoming_media_groups
                WHERE id IN (SELECT id FROM victims)
                RETURNING id
              `;
              return deleted.length;
            });

            if (deletedCount < 0) {
              skippedDueToPgLock = true;
              break;
            }

            expiredRecordsFound += deletedCount;
            incomingMediaGroupsDeleted += deletedCount;

            if (deletedCount < batchSize) {
              break;
            }
          }
        } catch (error) {
          recordPhaseFailure('delete_incoming_media_groups', error);
        }
      }

      // -----------------------------------------------------------------------
      // Phase 7: Sweep stale local temporary media files (never touches Telegram)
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
    const recordsDeleted =
      incomingMessagesPurged +
      translationsDeleted +
      outboxEventsDeleted +
      deadLetterJobsDeleted +
      incomingMediaGroupsDeleted;

    const breakdown: MessageRetentionCleanupBreakdown = {
      incomingMessagesPurged,
      translationsDeleted,
      outboxEventsDeleted,
      deadLetterJobsDeleted,
      incomingMediaGroupsDeleted,
      tempMediaFilesDeleted,
      redisTranslationKeysDeleted,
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
            '24-hour message retention cleanup repeatedly failed; triggering operational alert',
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
          failedDeletionCount: result.failedDeletionCount,
          activeProtectedCount: result.activeProtectedCount,
          lastSuccessfulCleanupAt: result.lastSuccessfulCleanupAt,
          consecutiveFailures: result.consecutiveFailures,
          breakdown: result.breakdown,
          stuckJobsExpired: result.stuckJobsExpired,
        },
        result.failedDeletionCount > 0
          ? 'Completed 24-hour message retention cleanup run with partial failures'
          : 'Completed 24-hour message retention cleanup run',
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
            'Unhandled error in scheduled 24-hour message retention cleanup run',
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
          'Automatic 24-hour message retention cleanup scheduler is disabled by configuration',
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
        'Started automatic 24-hour message retention cleanup scheduler',
      );

      if (initialDelayMs === 0) {
        void runCleanupOnce()
          .catch((error: unknown) => {
            logger.error(
              { component: 'message-retention', err: sanitizeErrorForLog(error) },
              'Unhandled error in startup 24-hour message retention cleanup run',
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
                'Unhandled error in initial 24-hour message retention cleanup run',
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
        'Stopped automatic 24-hour message retention cleanup scheduler',
      );
    },
  };
}
