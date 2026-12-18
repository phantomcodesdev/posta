import { randomUUID } from 'node:crypto';
import { Queue, QueueEvents } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createLogger } from '../../src/config/logger.js';
import {
  createQueueRegistry,
  createRedisConnectionManager,
  type QueueRegistry,
  type RedisConnectionManager,
} from '../../src/queue/index.js';
import { createManagedWorker, createWorkerRegistry } from '../../src/workers/index.js';

const REDIS_URL = process.env['REDIS_URL'] || 'redis://127.0.0.1:6379';
const TEST_PREFIX = `posta-test-${randomUUID().slice(0, 8)}`;

interface SampleJobData {
  readonly message: string;
  readonly correlationId: string;
}

interface SampleJobResult {
  readonly processedMessage: string;
  readonly attempt: number;
}

const sampleJobSchema = z.object({
  message: z.string().min(1),
  correlationId: z.string().min(1),
});

describe('Redis and BullMQ integration', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });

  let connectionManager: RedisConnectionManager | undefined;
  let queueRegistry: QueueRegistry | undefined;
  let sampleQueue: Queue<SampleJobData, SampleJobResult> | undefined;
  let sampleQueueEvents: QueueEvents | undefined;

  beforeAll(async () => {
    connectionManager = createRedisConnectionManager(REDIS_URL, logger);

    const pong = await connectionManager.ping();
    expect(pong).toBe('PONG');

    queueRegistry = createQueueRegistry(connectionManager, logger, { prefix: TEST_PREFIX });

    sampleQueue = new Queue<SampleJobData, SampleJobResult>('phase3-smoke', {
      connection: connectionManager.getQueueConnection(),
      prefix: TEST_PREFIX,
      defaultJobOptions: {
        attempts: 3,
        backoff: {
          type: 'fixed',
          delay: 50,
        },
        removeOnComplete: false,
        removeOnFail: false,
      },
    });

    sampleQueueEvents = new QueueEvents('phase3-smoke', {
      connection: connectionManager.createWorkerConnection('phase3-smoke-events'),
      prefix: TEST_PREFIX,
    });
    await sampleQueueEvents.waitUntilReady();
  });

  afterAll(async () => {
    const cleanupTasks: Promise<unknown>[] = [];

    if (sampleQueue) {
      cleanupTasks.push(sampleQueue.obliterate({ force: true }));
    }
    if (queueRegistry) {
      cleanupTasks.push(
        queueRegistry.incomingPosts.obliterate({ force: true }),
        queueRegistry.userDistributions.obliterate({ force: true }),
        queueRegistry.translations.obliterate({ force: true }),
        queueRegistry.deliveries.obliterate({ force: true }),
      );
    }

    await Promise.allSettled(cleanupTasks);

    const closeTasks: Promise<unknown>[] = [];
    if (sampleQueueEvents) {
      closeTasks.push(sampleQueueEvents.close());
    }
    if (sampleQueue) {
      closeTasks.push(sampleQueue.close());
    }
    if (queueRegistry) {
      closeTasks.push(queueRegistry.close());
    }

    await Promise.allSettled(closeTasks);

    if (connectionManager) {
      await connectionManager.close();
    }
  });

  it('verifies Redis health, noeviction policy, and shared queue connection reuse', async () => {
    if (!connectionManager) {
      throw new Error('Redis connection manager not initialized');
    }

    expect(await connectionManager.ping()).toBe('PONG');

    const eviction = await connectionManager.checkEvictionPolicy();
    expect(eviction).not.toBeNull();
    expect(eviction?.policy).toBe('noeviction');
    expect(eviction?.isSafeForBullMQ).toBe(true);

    // Multiple calls to getQueueConnection return the exact same Redis instance.
    const firstConn = connectionManager.getQueueConnection();
    const secondConn = connectionManager.getQueueConnection();
    expect(firstConn).toBe(secondConn);
  });

  it('adds a job, processes it with a managed worker, deduplicates identical jobIds, and shuts down cleanly', async () => {
    if (!connectionManager || !sampleQueue || !sampleQueueEvents) {
      throw new Error('Test fixtures not initialized');
    }

    const processedIds: string[] = [];

    const managedWorker = createManagedWorker<SampleJobData, SampleJobResult>({
      queueName: 'phase3-smoke',
      workerName: 'phase3-smoke-worker',
      connectionManager,
      logger,
      payloadSchema: sampleJobSchema,
      concurrency: 2,
      prefix: TEST_PREFIX,
      processor: (job) => {
        processedIds.push(job.data.correlationId);
        return Promise.resolve({
          processedMessage: job.data.message.toUpperCase(),
          attempt: job.attemptsMade + 1,
        });
      },
    });

    await managedWorker.waitUntilReady();

    try {
      const job = await sampleQueue.add(
        'echo-job',
        { message: 'hello-bullmq', correlationId: 'corr-1' },
        { jobId: 'phase3__corr-1' },
      );

      const result = await job.waitUntilFinished(sampleQueueEvents, 10_000);
      expect(result).toEqual({
        processedMessage: 'HELLO-BULLMQ',
        attempt: 1,
      });

      // Re-adding a job with the exact same retained jobId must not re-process it.
      await sampleQueue.add(
        'echo-job',
        { message: 'hello-bullmq', correlationId: 'corr-1' },
        { jobId: 'phase3__corr-1' },
      );

      expect(processedIds).toEqual(['corr-1']);
    } finally {
      await managedWorker.stop();
    }
  });

  it('retries transient failures automatically and succeeds on subsequent attempt', async () => {
    if (!connectionManager || !sampleQueue || !sampleQueueEvents) {
      throw new Error('Test fixtures not initialized');
    }

    let attempts = 0;

    const retryWorker = createManagedWorker<SampleJobData, SampleJobResult>({
      queueName: 'phase3-smoke',
      workerName: 'phase3-retry-worker',
      connectionManager,
      logger,
      payloadSchema: sampleJobSchema,
      concurrency: 1,
      prefix: TEST_PREFIX,
      processor: (job) => {
        attempts += 1;
        if (attempts === 1) {
          return Promise.reject(new Error('Simulated transient upstream timeout'));
        }
        return Promise.resolve({
          processedMessage: `recovered:${job.data.message}`,
          attempt: attempts,
        });
      },
    });

    await retryWorker.waitUntilReady();

    try {
      const job = await sampleQueue.add(
        'retry-job',
        { message: 'transient-test', correlationId: 'corr-retry' },
        { jobId: 'phase3__corr-retry' },
      );

      const result = await job.waitUntilFinished(sampleQueueEvents, 10_000);
      expect(attempts).toBe(2);
      expect(result).toEqual({
        processedMessage: 'recovered:transient-test',
        attempt: 2,
      });
    } finally {
      await retryWorker.stop();
    }
  });

  it('enqueues and processes typed jobs through QueueRegistry and WorkerRegistry', async () => {
    if (!connectionManager || !queueRegistry) {
      throw new Error('Test fixtures not initialized');
    }

    const deliveryEvents = new QueueEvents(queueRegistry.deliveries.name, {
      connection: connectionManager.createWorkerConnection('phase3-deliveries-events'),
      prefix: TEST_PREFIX,
    });
    await deliveryEvents.waitUntilReady();

    const workerRegistry = createWorkerRegistry(logger);
    const deliveryWorker = createManagedWorker({
      queueName: queueRegistry.deliveries.name,
      workerName: 'phase3-delivery-test',
      connectionManager,
      logger,
      concurrency: 2,
      prefix: TEST_PREFIX,
      processor: (job: { data: { deliveryRecordId: string } }) =>
        Promise.resolve({
          deliveryRecordId: job.data.deliveryRecordId,
          telegramDeliveredMessageId: '987654',
          durationMs: 12,
        }),
    });

    workerRegistry.register(deliveryWorker);
    await workerRegistry.start();

    try {
      const job = await queueRegistry.enqueueDelivery({
        deliveryRecordId: 'deliv-test-1',
        userId: 'user-1',
        incomingPostId: 'post-1',
        destinationChannelId: 'dest-1',
        targetLanguage: 'fr',
        enqueuedAt: Date.now(),
      });

      expect(job.id).toBe('delivery__deliv-test-1');
      const result = await job.waitUntilFinished(deliveryEvents, 10_000);
      expect(result).toEqual({
        deliveryRecordId: 'deliv-test-1',
        telegramDeliveredMessageId: '987654',
        durationMs: 12,
      });
    } finally {
      await workerRegistry.stop();
      await deliveryEvents.close();
    }
  });
});
