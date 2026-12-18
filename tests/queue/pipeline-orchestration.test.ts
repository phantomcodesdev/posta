import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../src/config/logger.js';
import { OutboxQueue, OutboxStatus, type OutboxEvent } from '../../src/generated/prisma/client.js';
import {
  JOB_NAMES,
  QUEUE_NAMES,
  QUEUE_POLICIES,
  buildDeliveryJobId,
  buildIncomingPostJobId,
  buildTranslationJobId,
  buildUserDistributionJobId,
  computeOutboxBackoffMs,
  createOutboxDispatcher,
  deliveryJobDataSchema,
  incomingPostJobDataSchema,
  translationJobDataSchema,
  userDistributionJobDataSchema,
  type QueueRegistry,
} from '../../src/queue/index.js';
import type { DeadLetterRepository } from '../../src/repositories/dead-letter.repository.js';
import type { DeliveryRepository } from '../../src/repositories/delivery.repository.js';
import type { IncomingMessageRepository } from '../../src/repositories/incoming-message.repository.js';
import type { OutboxRepository } from '../../src/repositories/outbox.repository.js';
import { createInMemoryDeliveryReceiptStore } from '../../src/services/distribution/delivery-receipt.store.js';

function createMockOutboxEvent(overrides: Partial<OutboxEvent> = {}): OutboxEvent {
  const now = new Date();
  return {
    id: 'obx_1',
    queue: OutboxQueue.INCOMING_POSTS,
    jobName: JOB_NAMES.PROCESS_INCOMING_POST,
    jobId: 'incoming-post__msg_1',
    dedupeKey: 'incoming-post:msg_1',
    aggregateType: 'IncomingMessage',
    aggregateId: 'msg_1',
    userId: 'usr_1',
    payloadJson: {
      incomingPostId: 'msg_1',
      userId: 'usr_1',
      sourceId: 'src_1',
      telegramChatId: '-1001234567890',
      telegramMessageId: '42',
      isEdited: false,
      receivedAt: now.toISOString(),
      enqueuedAt: Date.now(),
    },
    status: OutboxStatus.DISPATCHING,
    attempts: 1,
    maxAttempts: 3,
    nextAttemptAt: now,
    lockedAt: now,
    lockedBy: 'test-dispatcher',
    dispatchedAt: null,
    lastError: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('Phase 10 job design, backoff policies, and outbox resilience (unit)', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });

  it('validates all four stage job schemas and generates colon-free deterministic job IDs', () => {
    const now = Date.now();

    const incoming = incomingPostJobDataSchema.parse({
      incomingPostId: 'msg_1',
      userId: 'usr_1',
      sourceId: 'src_1',
      telegramChatId: '-1005555555',
      telegramMessageId: '101',
      telegramUpdateId: '999',
      isEdited: true,
      receivedAt: new Date(now).toISOString(),
      enqueuedAt: now,
    });
    expect(incoming.isEdited).toBe(true);

    const distribution = userDistributionJobDataSchema.parse({
      incomingPostId: 'msg_1',
      userId: 'usr_1',
      sourceId: 'src_1',
      telegramChatId: '-1005555555',
      telegramMessageId: '101',
      enqueuedAt: now,
    });
    expect(distribution.userId).toBe('usr_1');

    const translation = translationJobDataSchema.parse({
      translationId: 'tr_1',
      incomingPostId: 'msg_1',
      contentFingerprint: 'abc123',
      targetLanguage: 'pt-BR',
      profileHash: 'default',
      provider: 'orchestration-noop',
      enqueuedAt: now,
    });
    expect(translation.targetLanguage).toBe('pt-BR');

    const delivery = deliveryJobDataSchema.parse({
      deliveryRecordId: 'del_1',
      userId: 'usr_1',
      incomingPostId: 'msg_1',
      destinationChannelId: 'dst_1',
      translationId: 'tr_1',
      targetLanguage: 'pt-BR',
      enqueuedAt: now,
    });
    expect(delivery.translationId).toBe('tr_1');

    const ids = [
      buildIncomingPostJobId('msg:1', 'edit:9'),
      buildUserDistributionJobId('usr:1', 'msg:1', '9'),
      buildTranslationJobId('tr:1', 'pt-BR', 'default', 'noop'),
      buildDeliveryJobId('del:1'),
    ];
    for (const id of ids) {
      expect(id).not.toContain(':');
      expect(id.length).toBeGreaterThan(5);
    }

    // All 4 queues must have finite retry limits, exponential backoff, and jitter.
    expect(Object.values(QUEUE_NAMES)).toHaveLength(4);
    for (const queueName of Object.values(QUEUE_NAMES)) {
      const policy = QUEUE_POLICIES[queueName];
      expect(policy.defaultJobOptions.attempts).toBeGreaterThanOrEqual(3);
      expect(policy.defaultJobOptions.attempts).toBeLessThanOrEqual(10);
      expect(policy.maxStalledCount).toBeGreaterThanOrEqual(1);
    }
  });

  it('computes bounded exponential backoff with jitter for outbox retries', () => {
    const lowJitter = computeOutboxBackoffMs(1, 500, 10_000, 0);
    const highJitter = computeOutboxBackoffMs(1, 500, 10_000, 1);
    expect(lowJitter).toBe(375); // 500 * 0.75
    expect(highJitter).toBe(625); // 500 * 1.25

    const capped = computeOutboxBackoffMs(20, 500, 10_000, 0.5);
    expect(capped).toBe(10_000);
  });

  it('survives Redis unavailability without marking events DISPATCHED and dead-letters exhausted events', async () => {
    const event1 = createMockOutboxEvent({ id: 'obx_retry', attempts: 1, maxAttempts: 3 });
    const event2 = createMockOutboxEvent({ id: 'obx_exhausted', attempts: 3, maxAttempts: 3 });

    const markDispatched = vi.fn(() => Promise.resolve(null));
    const markDispatchedBatch = vi.fn(() => Promise.resolve(0));
    const markAttemptFailed = vi.fn(({ eventId }: { eventId: string }) =>
      Promise.resolve({
        event: eventId === 'obx_exhausted' ? event2 : event1,
        deadLettered: eventId === 'obx_exhausted',
      }),
    );

    const outboxRepository: OutboxRepository = {
      enqueue: vi.fn(),
      enqueueMany: vi.fn(),
      claimBatch: vi.fn(() => Promise.resolve([event1, event2])),
      markDispatched,
      markDispatchedBatch,
      markAttemptFailed,
      findByDedupeKey: vi.fn(),
      listByAggregate: vi.fn(),
      getMetrics: vi.fn(),
    };

    const recordExhaustedJob = vi.fn(() => Promise.resolve({} as never));
    const deadLetterRepository: DeadLetterRepository = {
      recordExhaustedJob,
      listUnresolved: vi.fn(),
      resolve: vi.fn(),
      countUnresolvedByQueue: vi.fn(),
    };

    const queueRegistry = {
      enqueueIncomingPost: vi.fn(() => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1'))),
      enqueueUserDistribution: vi.fn(),
      enqueueTranslation: vi.fn(),
      enqueueDelivery: vi.fn(),
      getQueueCounts: vi.fn(),
      close: vi.fn(),
    } as unknown as QueueRegistry;

    const dispatcher = createOutboxDispatcher({
      outboxRepository,
      deadLetterRepository,
      incomingMessageRepository: {
        markQueuedIfReceived: vi.fn(() => Promise.resolve(false)),
        markQueuedBatchIfReceived: vi.fn(() => Promise.resolve(0)),
      } as unknown as IncomingMessageRepository,
      deliveryRepository: {
        markQueuedIfPending: vi.fn(() => Promise.resolve(false)),
        markQueuedBatchIfPending: vi.fn(() => Promise.resolve(0)),
      } as unknown as DeliveryRepository,
      deliveryReceiptStore: createInMemoryDeliveryReceiptStore(),
      queueRegistry,
      logger,
    });

    const result = await dispatcher.dispatchPendingOnce();
    expect(result).toEqual({
      claimed: 2,
      dispatched: 0,
      failed: 2,
      deadLettered: 1,
    });
    expect(markDispatched).not.toHaveBeenCalled();
    expect(markDispatchedBatch).not.toHaveBeenCalled();
    expect(markAttemptFailed).toHaveBeenCalledTimes(2);
    expect(recordExhaustedJob).toHaveBeenCalledTimes(1);
    expect(recordExhaustedJob).toHaveBeenCalledWith(
      expect.objectContaining({
        errorCode: 'OUTBOX_DISPATCH_EXHAUSTED',
        jobId: event2.jobId,
      }),
    );
  });

  it('survives temporary PostgreSQL unavailability during outbox polling without throwing', async () => {
    const outboxRepository = {
      claimBatch: vi.fn(() => Promise.reject(new Error('Neon database temporarily unreachable'))),
    } as unknown as OutboxRepository;

    const dispatcher = createOutboxDispatcher({
      outboxRepository,
      deadLetterRepository: {} as DeadLetterRepository,
      incomingMessageRepository: {} as IncomingMessageRepository,
      deliveryRepository: {} as DeliveryRepository,
      deliveryReceiptStore: createInMemoryDeliveryReceiptStore(),
      queueRegistry: {} as QueueRegistry,
      logger,
    });

    const result = await dispatcher.dispatchPendingOnce();
    expect(result).toEqual({ claimed: 0, dispatched: 0, failed: 0, deadLettered: 0 });
  });
});
