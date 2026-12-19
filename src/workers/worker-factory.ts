import {
  UnrecoverableError,
  Worker,
  type Job,
  type KeepJobs,
  type RateLimiterOptions,
  type WorkerOptions,
} from 'bullmq';
import type { Logger } from 'pino';
import type { ZodType } from 'zod';
import type { RedisConnectionManager } from '../queue/connection.js';
import { classifyFailure } from '../reliability/error-classifier.js';
import {
  PROVIDER_RETRY_POLICIES,
  computeNextRetryAt,
  computeRetryDelayMs,
} from '../reliability/retry-policy.js';
import type { LifecycleService } from '../types/index.js';
import { sanitizeErrorForLog } from '../utils/redact.js';

export type ManagedJobProcessor<TData, TResult> = (
  job: Job<TData, TResult>,
  token?: string,
  signal?: AbortSignal,
) => Promise<TResult>;

export interface TerminalJobFailureInfo<TData> {
  readonly queueName: string;
  readonly workerName: string;
  readonly jobId: string;
  readonly jobName: string;
  readonly data: TData;
  readonly attemptsMade: number;
  readonly maxAttempts: number;
  readonly error: Error;
}

export interface WorkerOperationalStats {
  readonly workerName: string;
  readonly queueName: string;
  readonly concurrency: number;
  readonly running: boolean;
  readonly completed: number;
  readonly failed: number;
  readonly terminalFailures: number;
  readonly stalled: number;
}

export interface CreateManagedWorkerOptions<TData, TResult> {
  readonly queueName: string;
  readonly workerName?: string;
  readonly connectionManager: RedisConnectionManager;
  readonly logger: Logger;
  readonly processor: ManagedJobProcessor<TData, TResult>;
  readonly payloadSchema?: ZodType<TData>;
  readonly concurrency?: number;
  readonly limiter?: RateLimiterOptions;
  readonly lockDurationMs?: number;
  readonly stalledIntervalMs?: number;
  readonly maxStalledCount?: number;
  readonly removeOnComplete?: KeepJobs;
  readonly removeOnFail?: KeepJobs;
  readonly prefix?: string;
  readonly autorun?: boolean;
  readonly onTerminalFailure?: (info: TerminalJobFailureInfo<TData>) => Promise<void> | void;
  readonly onJobTelemetry?: (info: {
    readonly queueWaitMs?: number | undefined;
    readonly workerProcessingMs: number;
    readonly retried?: boolean | undefined;
  }) => void;
}

export interface ManagedWorker<TData, TResult> extends LifecycleService {
  readonly queueName: string;
  readonly worker: Worker<TData, TResult>;
  getStats(): WorkerOperationalStats;
  waitUntilReady(): Promise<void>;
  close(): Promise<void>;
}

const DEFAULT_CONCURRENCY = 5;
const DEFAULT_LOCK_DURATION_MS = 30_000;
const DEFAULT_STALLED_INTERVAL_MS = 30_000;
const DEFAULT_MAX_STALLED_COUNT = 2;

export function createManagedWorker<TData, TResult>(
  options: CreateManagedWorkerOptions<TData, TResult>,
): ManagedWorker<TData, TResult> {
  const workerLabel = options.workerName ?? options.queueName;
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
  const connection = options.connectionManager.createWorkerConnection(workerLabel);

  const workerOptions: WorkerOptions = {
    name: workerLabel,
    connection,
    concurrency,
    autorun: options.autorun ?? true,
    lockDuration: options.lockDurationMs ?? DEFAULT_LOCK_DURATION_MS,
    stalledInterval: options.stalledIntervalMs ?? DEFAULT_STALLED_INTERVAL_MS,
    maxStalledCount: options.maxStalledCount ?? DEFAULT_MAX_STALLED_COUNT,
  };

  if (options.limiter) {
    workerOptions.limiter = options.limiter;
  }

  if (options.removeOnComplete) {
    workerOptions.removeOnComplete = options.removeOnComplete;
  }

  if (options.removeOnFail) {
    workerOptions.removeOnFail = options.removeOnFail;
  }

  if (options.prefix) {
    workerOptions.prefix = options.prefix;
  }

  const wrappedProcessor = async (
    job: Job<TData, TResult>,
    token?: string,
    signal?: AbortSignal,
  ): Promise<TResult> => {
    if (options.payloadSchema) {
      const parsed = options.payloadSchema.safeParse(job.data);
      if (!parsed.success) {
        const issueSummary = parsed.error.issues
          .map((issue) => `${issue.path.join('.') || 'payload'}: ${issue.message}`)
          .join('; ');
        // Corrupt or schema-incompatible payloads cannot succeed on retry.
        throw new UnrecoverableError(
          `Invalid job payload for ${options.queueName}: ${issueSummary}`,
        );
      }
    }

    return options.processor(job, token, signal);
  };

  const worker = new Worker<TData, TResult>(options.queueName, wrappedProcessor, workerOptions);

  const baseLog = {
    component: 'bullmq-worker',
    worker: workerLabel,
    queue: options.queueName,
  };

  let completed = 0;
  let failed = 0;
  let terminalFailures = 0;
  let stalled = 0;

  worker.on('ready', () => {
    options.logger.info({ ...baseLog, concurrency }, 'Worker ready and listening for jobs');
  });

  worker.on('active', (job) => {
    const queueWaitMs =
      typeof job.timestamp === 'number' ? Math.max(0, Date.now() - job.timestamp) : undefined;
    options.logger.debug(
      {
        ...baseLog,
        jobId: job.id,
        jobName: job.name,
        attempt: job.attemptsMade + 1,
        queueWaitMs,
      },
      'Worker started processing job',
    );
  });

  worker.on('completed', (job) => {
    completed += 1;
    const queueWaitMs =
      typeof job.timestamp === 'number' && typeof job.processedOn === 'number'
        ? Math.max(0, job.processedOn - job.timestamp)
        : undefined;
    const processingDurationMs =
      typeof job.processedOn === 'number' && typeof job.finishedOn === 'number'
        ? Math.max(0, job.finishedOn - job.processedOn)
        : undefined;
    options.onJobTelemetry?.({
      queueWaitMs,
      workerProcessingMs: processingDurationMs ?? 0,
      retried: job.attemptsMade > 0,
    });
    options.logger.info(
      {
        ...baseLog,
        jobId: job.id,
        jobName: job.name,
        attemptsMade: job.attemptsMade,
        ...(queueWaitMs !== undefined ? { queueWaitMs } : {}),
        processingDurationMs,
      },
      'Worker completed job',
    );
  });

  worker.on('failed', (job, error) => {
    failed += 1;
    const maxAttempts = job?.opts.attempts ?? 1;
    const attemptsMade = job?.attemptsMade ?? 0;
    const classified = classifyFailure(error);
    const isTerminal =
      error instanceof UnrecoverableError || !classified.retryable || attemptsMade >= maxAttempts;

    const estimatedRetryDelayMs = isTerminal
      ? undefined
      : computeRetryDelayMs(PROVIDER_RETRY_POLICIES.default, attemptsMade + 1, {
          ...(classified.retryAfterMs !== undefined
            ? { retryAfterMs: classified.retryAfterMs }
            : {}),
        });
    const nextRetryAt =
      estimatedRetryDelayMs !== undefined
        ? computeNextRetryAt(estimatedRetryDelayMs).toISOString()
        : undefined;

    const logPayload = {
      ...baseLog,
      jobId: job?.id,
      jobName: job?.name,
      attemptNumber: attemptsMade,
      attemptsMade,
      maxAttempts,
      errorType: classified.errorType,
      errorCategory: classified.category,
      errorSubsystem: classified.subsystem,
      isTerminal,
      finalStatus: isTerminal ? 'FAILED' : 'RETRYING',
      ...(estimatedRetryDelayMs !== undefined ? { retryDelayMs: estimatedRetryDelayMs } : {}),
      ...(nextRetryAt ? { nextRetryAt } : {}),
      err: sanitizeErrorForLog(error),
    };

    if (isTerminal) {
      terminalFailures += 1;
      options.logger.error(logPayload, 'Job failed permanently after exhausting attempts');

      if (job && options.onTerminalFailure) {
        const info: TerminalJobFailureInfo<TData> = {
          queueName: options.queueName,
          workerName: workerLabel,
          jobId: job.id ?? 'unknown',
          jobName: job.name,
          data: job.data,
          attemptsMade,
          maxAttempts,
          error,
        };
        void Promise.resolve(options.onTerminalFailure(info)).catch((hookError: unknown) => {
          options.logger.error(
            { ...baseLog, jobId: job.id, err: sanitizeErrorForLog(hookError) },
            'Terminal failure dead-letter handler failed',
          );
        });
      }
    } else {
      options.logger.warn(logPayload, 'Job attempt failed; scheduled for retry');
    }
  });

  worker.on('stalled', (jobId) => {
    stalled += 1;
    options.logger.warn({ ...baseLog, jobId }, 'Detected stalled job; BullMQ will recover it');
  });

  worker.on('error', (error) => {
    options.logger.error({ ...baseLog, err: sanitizeErrorForLog(error) }, 'Worker runtime error');
  });

  let closed = false;

  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;

    options.logger.info(baseLog, 'Closing worker gracefully');
    try {
      await worker.close();
    } finally {
      await options.connectionManager.releaseConnection(connection);
    }
    options.logger.info(baseLog, 'Worker closed cleanly');
  };

  return {
    name: `worker:${workerLabel}`,
    queueName: options.queueName,
    worker,

    getStats(): WorkerOperationalStats {
      return {
        workerName: workerLabel,
        queueName: options.queueName,
        concurrency,
        running: worker.isRunning() && !closed,
        completed,
        failed,
        terminalFailures,
        stalled,
      };
    },

    async waitUntilReady(): Promise<void> {
      await worker.waitUntilReady();
    },

    async start(): Promise<void> {
      await worker.waitUntilReady();
      if (!worker.isRunning()) {
        // BullMQ's worker.run() is the long-running polling loop that resolves only on close().
        void worker.run().catch((error: unknown) => {
          if (!closed) {
            options.logger.error(
              { ...baseLog, err: sanitizeErrorForLog(error) },
              'BullMQ worker run loop exited unexpectedly',
            );
          }
        });
      }
    },

    async stop(): Promise<void> {
      await close();
    },

    close,
  };
}
