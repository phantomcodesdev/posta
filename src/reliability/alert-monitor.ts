import type { Logger } from 'pino';
import type { Telegram } from 'telegraf';
import type { LifecycleService } from '../types/index.js';
import { redactSecrets, sanitizeErrorForLog } from '../utils/redact.js';
import type { WorkerOperationalStats } from '../workers/worker-factory.js';

export type OperationalAlertType =
  | 'REPEATED_TRANSLATION_FAILURES'
  | 'LARGE_FAILED_JOB_BACKLOG'
  | 'REDIS_UNAVAILABLE'
  | 'DATABASE_UNAVAILABLE'
  | 'WORKER_UNAVAILABLE'
  | 'HIGH_DELIVERY_FAILURE_RATE'
  | 'REPEATED_RETENTION_CLEANUP_FAILURES';

export type AlertSeverity = 'warning' | 'critical';
export type AlertState = 'firing' | 'resolved';

export interface OperationalAlertPayload {
  readonly type: OperationalAlertType;
  readonly severity: AlertSeverity;
  readonly state: AlertState;
  readonly summary: string;
  readonly metrics: Readonly<Record<string, number | string | boolean>>;
  readonly triggeredAt: string;
  readonly resolvedAt?: string;
}

export interface AlertSink {
  readonly name: string;
  send(alert: OperationalAlertPayload): Promise<void>;
}

export interface OperationalHealthSnapshot {
  readonly checkedAt: string;
  readonly healthy: boolean;
  readonly databaseOk: boolean;
  readonly redisOk: boolean;
  readonly workersHealthy: boolean;
  readonly unavailableWorkers: readonly string[];
  readonly unresolvedDeadLetters: number;
  readonly deadLetterOutboxEvents: number;
  readonly consecutiveTranslationFailures: number;
  readonly consecutiveRetentionCleanupFailures?: number;
  readonly lastSuccessfulRetentionCleanupAt?: string | null;
  readonly recentDeliveryTotal: number;
  readonly recentDeliveryFailed: number;
  readonly recentDeliveryFailureRate: number;
  readonly activeAlerts: readonly OperationalAlertPayload[];
}

export interface RetentionCleanupOutcomeDetails {
  readonly consecutiveFailures?: number;
  readonly lastError?: string | null;
  readonly lastSuccessfulCleanupAt?: string | null;
}

export interface OperationalAlertMonitor extends LifecycleService {
  recordTranslationOutcome(succeeded: boolean): void;
  recordDeliveryOutcome(succeeded: boolean): void;
  recordRetentionCleanupOutcome(succeeded: boolean, details?: RetentionCleanupOutcomeDetails): void;
  evaluateOnce(): Promise<OperationalHealthSnapshot>;
  getActiveAlerts(): readonly OperationalAlertPayload[];
  getLastHealthSnapshot(): OperationalHealthSnapshot | null;
}

export interface AlertMonitorThresholds {
  readonly translationFailureThreshold?: number;
  readonly failedJobBacklogThreshold?: number;
  readonly deliveryFailureRateThreshold?: number;
  readonly deliveryFailureMinSamples?: number;
  readonly deliveryWindowMs?: number;
  readonly retentionCleanupFailureThreshold?: number;
  readonly cooldownMs?: number;
  readonly evaluationIntervalMs?: number;
}

export interface CreateOperationalAlertMonitorOptions {
  readonly logger: Logger;
  readonly checkDatabaseHealth: () => Promise<boolean>;
  readonly checkRedisHealth: () => Promise<boolean>;
  readonly getWorkerStats: () => readonly WorkerOperationalStats[];
  readonly getFailedJobBacklogCounts: () => Promise<{
    readonly unresolvedDeadLetters: number;
    readonly deadLetterOutboxEvents: number;
  }>;
  readonly getRecentDeliveryOutcomes?: (since: Date) => Promise<{
    readonly delivered: number;
    readonly failed: number;
  }>;
  readonly sinks?: readonly AlertSink[];
  readonly thresholds?: AlertMonitorThresholds;
}

const DEFAULT_TRANSLATION_FAILURE_THRESHOLD = 5;
const DEFAULT_FAILED_JOB_BACKLOG_THRESHOLD = 20;
const DEFAULT_DELIVERY_FAILURE_RATE_THRESHOLD = 0.25;
const DEFAULT_DELIVERY_FAILURE_MIN_SAMPLES = 10;
const DEFAULT_DELIVERY_WINDOW_MS = 15 * 60 * 1_000;
const DEFAULT_RETENTION_CLEANUP_FAILURE_THRESHOLD = 3;
const DEFAULT_COOLDOWN_MS = 300_000;
const DEFAULT_EVALUATION_INTERVAL_MS = 30_000;

export function createLoggerAlertSink(logger: Logger): AlertSink {
  return {
    name: 'structured-logger',
    send(alert: OperationalAlertPayload): Promise<void> {
      const payload = {
        component: 'operational-alert',
        event: 'operational_alert',
        alertType: alert.type,
        severity: alert.severity,
        state: alert.state,
        metrics: alert.metrics,
        triggeredAt: alert.triggeredAt,
        ...(alert.resolvedAt ? { resolvedAt: alert.resolvedAt } : {}),
      };

      if (alert.state === 'resolved') {
        logger.info(payload, `[RESOLVED] ${alert.type}: ${alert.summary}`);
      } else if (alert.severity === 'critical') {
        logger.fatal(payload, `[ALERT:CRITICAL] ${alert.type}: ${alert.summary}`);
      } else {
        logger.error(payload, `[ALERT:WARNING] ${alert.type}: ${alert.summary}`);
      }
      return Promise.resolve();
    },
  };
}

export interface WebhookAlertSinkOptions {
  readonly url: string;
  readonly logger: Logger;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export function createWebhookAlertSink(options: WebhookAlertSinkOptions): AlertSink {
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = Math.max(500, options.timeoutMs ?? 5_000);

  return {
    name: 'webhook',
    async send(alert: OperationalAlertPayload): Promise<void> {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort();
      }, timeoutMs);
      timer.unref();

      try {
        const response = await fetchFn(options.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            service: 'posta-telegram-distribution-bot',
            ...alert,
            summary: redactSecrets(alert.summary),
          }),
          signal: controller.signal,
        });

        if (!response.ok) {
          options.logger.warn(
            {
              component: 'alert-webhook-sink',
              alertType: alert.type,
              httpStatus: response.status,
            },
            'Operational alert webhook returned non-2xx status',
          );
        }
      } catch (error) {
        options.logger.warn(
          {
            component: 'alert-webhook-sink',
            alertType: alert.type,
            err: sanitizeErrorForLog(error),
          },
          'Failed to deliver operational alert to webhook sink',
        );
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export interface TelegramAdminAlertSinkOptions {
  readonly telegram: Pick<Telegram, 'sendMessage'>;
  readonly chatId: string;
  readonly logger: Logger;
}

export function createTelegramAdminAlertSink(options: TelegramAdminAlertSinkOptions): AlertSink {
  return {
    name: 'telegram-admin',
    async send(alert: OperationalAlertPayload): Promise<void> {
      const prefix =
        alert.state === 'resolved'
          ? 'RESOLVED'
          : alert.severity === 'critical'
            ? 'CRITICAL ALERT'
            : 'WARNING ALERT';
      const text = `[${prefix}] ${alert.type}\n${redactSecrets(alert.summary)}`;
      try {
        await options.telegram.sendMessage(options.chatId, text);
      } catch (error) {
        options.logger.warn(
          {
            component: 'alert-telegram-sink',
            alertType: alert.type,
            err: sanitizeErrorForLog(error),
          },
          'Failed to send operational alert to Telegram admin chat',
        );
      }
    },
  };
}

/**
 * Operational Alert Monitor evaluating all 6 critical reliability health conditions:
 * 1. Repeated translation failures
 * 2. Large failed-job backlog (DeadLetterJob + OutboxEvent DEAD_LETTER)
 * 3. Redis unavailable
 * 4. Neon PostgreSQL unavailable
 * 5. Worker unavailable
 * 6. High delivery failure rate
 *
 * Works independently of database/Redis availability so outage alerts ALWAYS fire via
 * structured logging and configured webhook/operator notification sinks, with cooldown
 * deduplication and automatic `resolved` notifications on recovery.
 */
export function createOperationalAlertMonitor(
  options: CreateOperationalAlertMonitorOptions,
): OperationalAlertMonitor {
  const {
    logger,
    checkDatabaseHealth,
    checkRedisHealth,
    getWorkerStats,
    getFailedJobBacklogCounts,
    getRecentDeliveryOutcomes,
  } = options;

  const sinks: readonly AlertSink[] =
    options.sinks && options.sinks.length > 0 ? options.sinks : [createLoggerAlertSink(logger)];

  const translationFailureThreshold = Math.max(
    1,
    options.thresholds?.translationFailureThreshold ?? DEFAULT_TRANSLATION_FAILURE_THRESHOLD,
  );
  const failedJobBacklogThreshold = Math.max(
    1,
    options.thresholds?.failedJobBacklogThreshold ?? DEFAULT_FAILED_JOB_BACKLOG_THRESHOLD,
  );
  const deliveryFailureRateThreshold = Math.min(
    1,
    Math.max(
      0.01,
      options.thresholds?.deliveryFailureRateThreshold ?? DEFAULT_DELIVERY_FAILURE_RATE_THRESHOLD,
    ),
  );
  const deliveryFailureMinSamples = Math.max(
    1,
    options.thresholds?.deliveryFailureMinSamples ?? DEFAULT_DELIVERY_FAILURE_MIN_SAMPLES,
  );
  const deliveryWindowMs = Math.max(
    1_000,
    options.thresholds?.deliveryWindowMs ?? DEFAULT_DELIVERY_WINDOW_MS,
  );
  const retentionCleanupFailureThreshold = Math.max(
    1,
    options.thresholds?.retentionCleanupFailureThreshold ??
      DEFAULT_RETENTION_CLEANUP_FAILURE_THRESHOLD,
  );
  const cooldownMs = Math.max(1_000, options.thresholds?.cooldownMs ?? DEFAULT_COOLDOWN_MS);
  const evaluationIntervalMs = Math.max(
    250,
    options.thresholds?.evaluationIntervalMs ?? DEFAULT_EVALUATION_INTERVAL_MS,
  );

  let consecutiveTranslationFailures = 0;
  let consecutiveRetentionCleanupFailures = 0;
  let lastRetentionCleanupError: string | null = null;
  let lastSuccessfulRetentionCleanupAt: string | null = null;
  const MAX_IN_MEMORY_DELIVERY_OUTCOMES = 10_000;
  const inMemoryDeliveryOutcomes: Array<{ readonly ts: number; readonly succeeded: boolean }> = [];
  const activeAlerts = new Map<OperationalAlertType, OperationalAlertPayload>();
  const lastDispatchedAt = new Map<OperationalAlertType, number>();
  let lastSnapshot: OperationalHealthSnapshot | null = null;

  let running = false;
  let timer: NodeJS.Timeout | null = null;
  let activeEvaluationPromise: Promise<OperationalHealthSnapshot> | null = null;

  const pruneDeliveryWindow = (nowMs: number): void => {
    const cutoff = nowMs - deliveryWindowMs;
    let firstValidIndex = 0;
    while (firstValidIndex < inMemoryDeliveryOutcomes.length) {
      const entry = inMemoryDeliveryOutcomes[firstValidIndex];
      if (!entry || entry.ts >= cutoff) {
        break;
      }
      firstValidIndex += 1;
    }
    const overflowCount =
      inMemoryDeliveryOutcomes.length - firstValidIndex - MAX_IN_MEMORY_DELIVERY_OUTCOMES;
    const dropCount = firstValidIndex + Math.max(0, overflowCount);
    if (dropCount > 0) {
      inMemoryDeliveryOutcomes.splice(0, dropCount);
    }
  };

  const dispatchToSinks = async (alert: OperationalAlertPayload): Promise<void> => {
    await Promise.allSettled(
      sinks.map(async (sink) => {
        try {
          await sink.send(alert);
        } catch (error) {
          logger.warn(
            {
              component: 'operational-alert-monitor',
              sink: sink.name,
              alertType: alert.type,
              err: sanitizeErrorForLog(error),
            },
            'Alert sink threw an unexpected error',
          );
        }
      }),
    );
  };

  const reconcileAlertCondition = async (params: {
    readonly type: OperationalAlertType;
    readonly active: boolean;
    readonly severity: AlertSeverity;
    readonly summary: string;
    readonly resolvedSummary: string;
    readonly metrics: Readonly<Record<string, number | string | boolean>>;
    readonly nowMs: number;
  }): Promise<void> => {
    const existing = activeAlerts.get(params.type);

    if (params.active) {
      const lastSent = lastDispatchedAt.get(params.type) ?? 0;
      const shouldDispatch = !existing || params.nowMs - lastSent >= cooldownMs;
      const alertPayload: OperationalAlertPayload = {
        type: params.type,
        severity: params.severity,
        state: 'firing',
        summary: params.summary,
        metrics: params.metrics,
        triggeredAt: existing?.triggeredAt ?? new Date(params.nowMs).toISOString(),
      };
      activeAlerts.set(params.type, alertPayload);

      if (shouldDispatch) {
        lastDispatchedAt.set(params.type, params.nowMs);
        await dispatchToSinks(alertPayload);
      }
      return;
    }

    if (existing) {
      activeAlerts.delete(params.type);
      lastDispatchedAt.delete(params.type);
      const resolvedPayload: OperationalAlertPayload = {
        type: params.type,
        severity: params.severity,
        state: 'resolved',
        summary: params.resolvedSummary,
        metrics: params.metrics,
        triggeredAt: existing.triggeredAt,
        resolvedAt: new Date(params.nowMs).toISOString(),
      };
      await dispatchToSinks(resolvedPayload);
    }
  };

  const runEvaluation = async (): Promise<OperationalHealthSnapshot> => {
    const nowMs = Date.now();
    pruneDeliveryWindow(nowMs);

    const [databaseOk, redisOk] = await Promise.all([
      checkDatabaseHealth().catch(() => false),
      checkRedisHealth().catch(() => false),
    ]);

    const workerStats = getWorkerStats();
    const unavailableWorkers = workerStats
      .filter((worker) => !worker.running)
      .map((worker) => worker.workerName);
    const workersHealthy = unavailableWorkers.length === 0;

    let unresolvedDeadLetters = 0;
    let deadLetterOutboxEvents = 0;
    if (databaseOk) {
      try {
        const backlog = await getFailedJobBacklogCounts();
        unresolvedDeadLetters = backlog.unresolvedDeadLetters;
        deadLetterOutboxEvents = backlog.deadLetterOutboxEvents;
      } catch (error) {
        logger.debug(
          { component: 'operational-alert-monitor', err: sanitizeErrorForLog(error) },
          'Failed to read failed-job backlog counts during alert evaluation',
        );
      }
    }

    let recentDelivered = 0;
    let recentFailed = 0;
    if (databaseOk && getRecentDeliveryOutcomes) {
      try {
        const dbCounts = await getRecentDeliveryOutcomes(new Date(nowMs - deliveryWindowMs));
        recentDelivered = dbCounts.delivered;
        recentFailed = dbCounts.failed;
      } catch {
        // Fallback to in-memory sliding window below.
      }
    }

    if (recentDelivered + recentFailed === 0 && inMemoryDeliveryOutcomes.length > 0) {
      for (const sample of inMemoryDeliveryOutcomes) {
        if (sample.succeeded) {
          recentDelivered += 1;
        } else {
          recentFailed += 1;
        }
      }
    }

    const recentDeliveryTotal = recentDelivered + recentFailed;
    const recentDeliveryFailureRate =
      recentDeliveryTotal > 0 ? Number((recentFailed / recentDeliveryTotal).toFixed(4)) : 0;
    const totalFailedBacklog = unresolvedDeadLetters + deadLetterOutboxEvents;

    await Promise.all([
      reconcileAlertCondition({
        type: 'DATABASE_UNAVAILABLE',
        active: !databaseOk,
        severity: 'critical',
        summary: 'Neon PostgreSQL health probe failed; durable persistence is unavailable',
        resolvedSummary: 'Neon PostgreSQL connectivity recovered',
        metrics: { databaseOk },
        nowMs,
      }),
      reconcileAlertCondition({
        type: 'REDIS_UNAVAILABLE',
        active: !redisOk,
        severity: 'critical',
        summary: 'Redis health probe failed; BullMQ dispatch and rate coordination degraded',
        resolvedSummary: 'Redis connectivity recovered',
        metrics: { redisOk },
        nowMs,
      }),
      reconcileAlertCondition({
        type: 'WORKER_UNAVAILABLE',
        active: !workersHealthy,
        severity: 'critical',
        summary: `BullMQ worker(s) unavailable: ${unavailableWorkers.join(', ')}`,
        resolvedSummary: 'All registered BullMQ workers are running',
        metrics: {
          totalWorkers: workerStats.length,
          unavailableCount: unavailableWorkers.length,
          unavailableWorkers: unavailableWorkers.join(','),
        },
        nowMs,
      }),
      reconcileAlertCondition({
        type: 'REPEATED_TRANSLATION_FAILURES',
        active: consecutiveTranslationFailures >= translationFailureThreshold,
        severity: 'warning',
        summary: `Translation provider recorded ${consecutiveTranslationFailures} consecutive failures (threshold ${translationFailureThreshold})`,
        resolvedSummary: 'Translation provider recovered after consecutive failures',
        metrics: {
          consecutiveTranslationFailures,
          threshold: translationFailureThreshold,
        },
        nowMs,
      }),
      reconcileAlertCondition({
        type: 'LARGE_FAILED_JOB_BACKLOG',
        active: databaseOk && totalFailedBacklog >= failedJobBacklogThreshold,
        severity: 'warning',
        summary: `Failed-job backlog reached ${totalFailedBacklog} (deadLetters=${unresolvedDeadLetters}, outboxDeadLetters=${deadLetterOutboxEvents}, threshold=${failedJobBacklogThreshold})`,
        resolvedSummary: `Failed-job backlog dropped below threshold (${totalFailedBacklog}/${failedJobBacklogThreshold})`,
        metrics: {
          unresolvedDeadLetters,
          deadLetterOutboxEvents,
          totalFailedBacklog,
          threshold: failedJobBacklogThreshold,
        },
        nowMs,
      }),
      reconcileAlertCondition({
        type: 'HIGH_DELIVERY_FAILURE_RATE',
        active:
          recentDeliveryTotal >= deliveryFailureMinSamples &&
          recentDeliveryFailureRate >= deliveryFailureRateThreshold,
        severity: 'critical',
        summary: `Delivery failure rate is ${(recentDeliveryFailureRate * 100).toFixed(1)}% (${recentFailed}/${recentDeliveryTotal}, threshold ${(deliveryFailureRateThreshold * 100).toFixed(1)}%)`,
        resolvedSummary: `Delivery failure rate returned within threshold (${(recentDeliveryFailureRate * 100).toFixed(1)}%)`,
        metrics: {
          recentDeliveryTotal,
          recentDeliveryFailed: recentFailed,
          recentDeliveryFailureRate,
          threshold: deliveryFailureRateThreshold,
          minSamples: deliveryFailureMinSamples,
        },
        nowMs,
      }),
      reconcileAlertCondition({
        type: 'REPEATED_RETENTION_CLEANUP_FAILURES',
        active: consecutiveRetentionCleanupFailures >= retentionCleanupFailureThreshold,
        severity: 'critical',
        summary: lastRetentionCleanupError
          ? `24-hour message retention cleanup failed ${consecutiveRetentionCleanupFailures} consecutive time(s) (threshold ${retentionCleanupFailureThreshold}): ${lastRetentionCleanupError}`
          : `24-hour message retention cleanup failed ${consecutiveRetentionCleanupFailures} consecutive time(s) (threshold ${retentionCleanupFailureThreshold})`,
        resolvedSummary: '24-hour message retention cleanup succeeded and recovered',
        metrics: {
          consecutiveRetentionCleanupFailures,
          threshold: retentionCleanupFailureThreshold,
          lastSuccessfulCleanupAt: lastSuccessfulRetentionCleanupAt ?? 'never',
        },
        nowMs,
      }),
    ]);

    const currentAlerts = [...activeAlerts.values()];
    const snapshot: OperationalHealthSnapshot = {
      checkedAt: new Date(nowMs).toISOString(),
      healthy: databaseOk && redisOk && workersHealthy && currentAlerts.length === 0,
      databaseOk,
      redisOk,
      workersHealthy,
      unavailableWorkers,
      unresolvedDeadLetters,
      deadLetterOutboxEvents,
      consecutiveTranslationFailures,
      consecutiveRetentionCleanupFailures,
      lastSuccessfulRetentionCleanupAt,
      recentDeliveryTotal,
      recentDeliveryFailed: recentFailed,
      recentDeliveryFailureRate,
      activeAlerts: currentAlerts,
    };

    lastSnapshot = snapshot;
    return snapshot;
  };

  const evaluateOnce = async (): Promise<OperationalHealthSnapshot> => {
    if (activeEvaluationPromise) {
      return activeEvaluationPromise;
    }
    const promise = runEvaluation();
    activeEvaluationPromise = promise;
    try {
      return await promise;
    } finally {
      activeEvaluationPromise = null;
    }
  };

  const scheduleNext = (): void => {
    if (!running) {
      return;
    }
    timer = setTimeout(() => {
      void evaluateOnce().finally(() => {
        scheduleNext();
      });
    }, evaluationIntervalMs);
    timer.unref();
  };

  return {
    name: 'operational-alert-monitor',

    recordTranslationOutcome(succeeded: boolean): void {
      if (succeeded) {
        consecutiveTranslationFailures = 0;
      } else {
        consecutiveTranslationFailures += 1;
      }
    },

    recordDeliveryOutcome(succeeded: boolean): void {
      const nowMs = Date.now();
      inMemoryDeliveryOutcomes.push({ ts: nowMs, succeeded });
      pruneDeliveryWindow(nowMs);
    },

    recordRetentionCleanupOutcome(
      succeeded: boolean,
      details?: RetentionCleanupOutcomeDetails,
    ): void {
      if (succeeded) {
        consecutiveRetentionCleanupFailures = 0;
        lastRetentionCleanupError = null;
        lastSuccessfulRetentionCleanupAt =
          details?.lastSuccessfulCleanupAt ?? new Date().toISOString();
      } else {
        consecutiveRetentionCleanupFailures =
          details?.consecutiveFailures !== undefined
            ? Math.max(1, details.consecutiveFailures)
            : consecutiveRetentionCleanupFailures + 1;
        if (details?.lastError !== undefined) {
          lastRetentionCleanupError = details.lastError;
        }
        if (details?.lastSuccessfulCleanupAt !== undefined) {
          lastSuccessfulRetentionCleanupAt = details.lastSuccessfulCleanupAt;
        }
      }
    },

    evaluateOnce,

    getActiveAlerts(): readonly OperationalAlertPayload[] {
      return [...activeAlerts.values()];
    },

    getLastHealthSnapshot(): OperationalHealthSnapshot | null {
      return lastSnapshot;
    },

    start(): Promise<void> {
      if (running) {
        return Promise.resolve();
      }
      running = true;
      logger.info(
        {
          component: 'operational-alert-monitor',
          evaluationIntervalMs,
          cooldownMs,
          sinks: sinks.map((sink) => sink.name),
        },
        'Started operational health & alert monitor',
      );
      scheduleNext();
      return Promise.resolve();
    },

    async stop(): Promise<void> {
      if (!running) {
        return;
      }
      running = false;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (activeEvaluationPromise) {
        await Promise.allSettled([activeEvaluationPromise]);
      }
      logger.info(
        { component: 'operational-alert-monitor' },
        'Stopped operational health & alert monitor',
      );
    },
  };
}
