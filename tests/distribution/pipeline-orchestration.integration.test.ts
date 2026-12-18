import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { UnrecoverableError } from 'bullmq';
import { Telegraf, Telegram } from 'telegraf';
import type { Update, UserFromGetMe } from 'telegraf/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeApplication, type RuntimeApplication } from '../../src/app.js';
import type { BotContext } from '../../src/bot/index.js';
import { createLogger } from '../../src/config/logger.js';
import {
  DeliveryStatus,
  IncomingMessageStatus,
  OutboxQueue,
  OutboxStatus,
  TranslationStatus,
  type Destination,
  type Source,
  type User,
} from '../../src/generated/prisma/client.js';
import {
  buildDeliveryJobId,
  createOutboxDispatcher,
  type QueueRegistry,
} from '../../src/queue/index.js';
import type {
  DeliveryExecutionRequest,
  DeliveryStageExecutor,
  TranslationExecutionRequest,
  TranslationStageExecutor,
} from '../../src/services/distribution/pipeline-stages.service.js';
import {
  createPipelineOrchestrator,
  type PipelineOrchestrator,
} from '../../src/workers/pipeline/index.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'] || 'redis://127.0.0.1:6379';
const TEST_RUN_ID = randomUUID().slice(0, 8);
const RUN_SEED = parseInt(TEST_RUN_ID, 16) % 100_000;
const QUEUE_PREFIX = `posta-p10-${TEST_RUN_ID}`;
const SESSION_PREFIX = `posta:test:p10:session:${TEST_RUN_ID}:`;
const TEST_PROVIDER = `p10-exec-${TEST_RUN_ID}`;

const USER_A_TG_ID = String(740_000_000 + RUN_SEED);
const USER_B_TG_ID = String(750_000_000 + RUN_SEED);
const USER_C_TG_ID = String(760_000_000 + RUN_SEED);
const SHARED_SOURCE_CHANNEL_NUM = -1007400000000 - RUN_SEED;
const SHARED_SOURCE_CHANNEL_ID = String(SHARED_SOURCE_CHANNEL_NUM);

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 999_888_777,
  is_bot: true,
  first_name: 'Posta Distribution Bot',
  username: 'posta_dist_p10_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

async function waitForCondition(
  check: () => Promise<boolean>,
  timeoutMs = 20_000,
  intervalMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Condition was not satisfied within ${timeoutMs}ms`);
}

function makeChannelPostUpdate(updateId: number, messageId: number, text: string): Update {
  return {
    update_id: updateId,
    channel_post: {
      message_id: messageId,
      date: Math.floor(Date.now() / 1000),
      chat: {
        id: SHARED_SOURCE_CHANNEL_NUM,
        type: 'channel',
        title: 'Global Breaking Feed',
        username: `global_feed_${TEST_RUN_ID}`,
      },
      text,
    },
  };
}

describe('Phase 10: Durable message processing & BullMQ orchestration (Neon + Redis)', () => {
  const logger = createLogger({
    nodeEnv: 'test',
    level: process.env['TEST_LOG_LEVEL'] === 'debug' ? 'debug' : 'silent',
  });

  let runtime: RuntimeApplication | undefined;
  let bot: Telegraf<BotContext>;
  let userA: User;
  let userB: User;
  let userC: User;
  const createdUserIds: string[] = [];
  let sourceA: Source;
  let destAEs1: Destination;
  let destAEs2: Destination;
  let destADe1: Destination;
  let destBEs1: Destination;
  let destBFr1: Destination;
  let destCEsFormal: Destination;

  // Controllable instrumentation for executors across scenarios.
  let translationDelayMs = 0;
  let failTranslationOnceKeys = new Set<string>();
  let failDeliveryOnceIds = new Set<string>();
  let permanentFailDeliveryIds = new Set<string>();
  let translationCalls: Array<{
    readonly targetLanguage: string;
    readonly configFingerprint: string;
    readonly content: string;
  }> = [];
  let deliveryCalls: Array<{
    readonly deliveryId: string;
    readonly userId: string;
    readonly destinationId: string;
    readonly targetLanguage: string;
  }> = [];
  let activeDeliveriesNow = 0;
  let peakConcurrentDeliveries = 0;
  let deliveryDelayMs = 0;

  const translationExecutor: TranslationStageExecutor = {
    provider: TEST_PROVIDER,
    async translate(request: TranslationExecutionRequest) {
      if (translationDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, translationDelayMs));
      }

      const failKey = `${request.targetLanguage}:${request.content}`;
      if (failTranslationOnceKeys.has(failKey)) {
        failTranslationOnceKeys.delete(failKey);
        throw new Error('Simulated transient translation provider 503');
      }

      translationCalls.push({
        targetLanguage: request.targetLanguage,
        configFingerprint: request.configFingerprint,
        content: request.content,
      });

      return {
        translatedContent: `[${request.targetLanguage}|${request.configFingerprint.slice(0, 6)}] ${request.content}`,
        detectedSourceLanguage: 'en',
      };
    },
  };

  const deliveryExecutor: DeliveryStageExecutor = {
    async deliver(request: DeliveryExecutionRequest) {
      activeDeliveriesNow += 1;
      peakConcurrentDeliveries = Math.max(peakConcurrentDeliveries, activeDeliveriesNow);

      try {
        if (deliveryDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, deliveryDelayMs));
        }

        if (permanentFailDeliveryIds.has(request.delivery.id)) {
          throw new UnrecoverableError('Simulated permanent Telegram 403 bot kicked from channel');
        }

        if (failDeliveryOnceIds.has(request.delivery.id)) {
          failDeliveryOnceIds.delete(request.delivery.id);
          throw new Error('Simulated transient Telegram 429 rate limit');
        }

        deliveryCalls.push({
          deliveryId: request.delivery.id,
          userId: request.delivery.userId,
          destinationId: request.destination.id,
          targetLanguage: request.destination.targetLanguage,
        });

        return {
          telegramDestinationMessageId: String(800_000 + deliveryCalls.length),
        };
      } finally {
        activeDeliveriesNow -= 1;
      }
    },
  };

  const installTelegramSpies = (): void => {
    vi.spyOn(bot.telegram, 'getMe').mockResolvedValue(MOCK_BOT_INFO);
    vi.spyOn(bot.telegram, 'deleteWebhook').mockResolvedValue(true);
    vi.spyOn(Telegram.prototype, 'callApi').mockImplementation(((
      method: string,
      _payload: Record<string, unknown>,
      extra?: { signal?: AbortSignal },
    ) => {
      if (method === 'getUpdates') {
        return new Promise<Update[]>((resolve) => {
          if (extra?.signal?.aborted) {
            resolve([]);
            return;
          }
          extra?.signal?.addEventListener(
            'abort',
            () => {
              resolve([]);
            },
            { once: true },
          );
        });
      }
      return Promise.resolve(true);
    }) as typeof Telegram.prototype.callApi);
  };

  beforeAll(async () => {
    if (!DATABASE_URL) {
      throw new Error('DATABASE_URL must be configured in .env');
    }

    bot = new Telegraf<BotContext>('123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345');
    installTelegramSpies();

    runtime = createRuntimeApplication({
      envSource: {
        NODE_ENV: 'test',
        DATABASE_URL,
        REDIS_URL,
        BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
      },
      logger,
      sessionKeyPrefix: SESSION_PREFIX,
      queuePrefix: QUEUE_PREFIX,
      outboxPollIntervalMs: 100,
      outboxReconcileIntervalMs: 60_000,
      staleDeliveryThresholdMs: 500,
      pipelineConcurrency: {
        incomingPosts: 4,
        userDistribution: 4,
        translations: 4,
        deliveries: 6,
      },
      translationExecutor,
      deliveryExecutor,
      botInstance: bot,
    });

    await runtime.start();

    // Create 3 independent users all connected to the SAME source channel:
    // - User A (default profile): ES #1, ES #2, DE #1
    // - User B (default profile): ES #3 (shares canonical ES translation with A!), FR #1
    // - User C (custom 'formal' profile): ES #4 (must get isolated translation!)
    userA = await runtime.repositories.users.upsertByTelegramUserId({
      telegramUserId: USER_A_TG_ID,
      firstName: 'Alice',
    });
    userB = await runtime.repositories.users.upsertByTelegramUserId({
      telegramUserId: USER_B_TG_ID,
      firstName: 'Bob',
    });
    userC = await runtime.repositories.users.upsertByTelegramUserId({
      telegramUserId: USER_C_TG_ID,
      firstName: 'Clara',
    });
    createdUserIds.push(userA.id, userB.id, userC.id);
    await runtime.repositories.users.upsertSettings(userC.id, {
      translationTone: 'formal',
      translationInstructions: 'Use executive register',
    });

    sourceA = await runtime.repositories.sources.registerActiveForUser({
      userId: userA.id,
      telegramChannelId: SHARED_SOURCE_CHANNEL_ID,
      title: 'Global Breaking Feed',
    });
    await runtime.repositories.sources.registerActiveForUser({
      userId: userB.id,
      telegramChannelId: SHARED_SOURCE_CHANNEL_ID,
      title: 'Global Breaking Feed',
    });
    await runtime.repositories.sources.registerActiveForUser({
      userId: userC.id,
      telegramChannelId: SHARED_SOURCE_CHANNEL_ID,
      title: 'Global Breaking Feed',
    });

    destAEs1 = await runtime.repositories.destinations.createForUser({
      userId: userA.id,
      telegramChannelId: String(SHARED_SOURCE_CHANNEL_NUM - 11),
      title: 'Alice ES 1',
      targetLanguage: 'es',
      botCanPost: true,
    });
    destAEs2 = await runtime.repositories.destinations.createForUser({
      userId: userA.id,
      telegramChannelId: String(SHARED_SOURCE_CHANNEL_NUM - 12),
      title: 'Alice ES 2',
      targetLanguage: 'es',
      botCanPost: true,
    });
    destADe1 = await runtime.repositories.destinations.createForUser({
      userId: userA.id,
      telegramChannelId: String(SHARED_SOURCE_CHANNEL_NUM - 13),
      title: 'Alice DE 1',
      targetLanguage: 'de',
      botCanPost: true,
    });
    destBEs1 = await runtime.repositories.destinations.createForUser({
      userId: userB.id,
      telegramChannelId: String(SHARED_SOURCE_CHANNEL_NUM - 21),
      title: 'Bob ES 1',
      targetLanguage: 'es',
      botCanPost: true,
    });
    destBFr1 = await runtime.repositories.destinations.createForUser({
      userId: userB.id,
      telegramChannelId: String(SHARED_SOURCE_CHANNEL_NUM - 22),
      title: 'Bob FR 1',
      targetLanguage: 'fr',
      botCanPost: true,
    });
    destCEsFormal = await runtime.repositories.destinations.createForUser({
      userId: userC.id,
      telegramChannelId: String(SHARED_SOURCE_CHANNEL_NUM - 31),
      title: 'Clara ES Formal',
      targetLanguage: 'es',
      botCanPost: true,
    });
  }, 30_000);

  beforeEach(() => {
    installTelegramSpies();
    translationDelayMs = 0;
    deliveryDelayMs = 0;
    failTranslationOnceKeys = new Set();
    failDeliveryOnceIds = new Set();
    permanentFailDeliveryIds = new Set();
    translationCalls = [];
    deliveryCalls = [];
    activeDeliveriesNow = 0;
    peakConcurrentDeliveries = 0;
  });

  afterAll(async () => {
    if (runtime) {
      // Obliterate isolated test queues before closing so Redis stays clean.
      const queueRegistry = runtime.pipeline?.queueRegistry;
      await runtime.stop('phase10-test-complete');

      // Re-open brief DB cleanup for shared translations & test users (cascade cleans deliveries/outbox/DLQ).
      const cleanupRuntime = createRuntimeApplication({
        envSource: {
          NODE_ENV: 'test',
          DATABASE_URL: DATABASE_URL ?? 'postgresql://u:p@localhost:5432/db',
          REDIS_URL,
          BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
        },
        logger,
        enableProcessingPipeline: false,
      });

      try {
        await cleanupRuntime.db.prisma.outboxEvent.deleteMany({
          where: {
            OR: [
              ...(createdUserIds.length > 0 ? [{ userId: { in: createdUserIds } }] : []),
              {
                queue: OutboxQueue.TRANSLATIONS,
                payloadJson: { path: ['provider'], equals: TEST_PROVIDER },
              },
            ],
          },
        });
        await cleanupRuntime.db.prisma.deadLetterJob.deleteMany({
          where: {
            OR: [
              ...(createdUserIds.length > 0 ? [{ userId: { in: createdUserIds } }] : []),
              {
                queue: OutboxQueue.TRANSLATIONS,
                payloadJson: { path: ['provider'], equals: TEST_PROVIDER },
              },
            ],
          },
        });
        await cleanupRuntime.db.prisma.translation.deleteMany({
          where: { provider: TEST_PROVIDER },
        });
        await cleanupRuntime.db.prisma.user.deleteMany({
          where: { telegramUserId: { in: [USER_A_TG_ID, USER_B_TG_ID, USER_C_TG_ID] } },
        });

        // Purge isolated test prefix keys in Redis.
        if (queueRegistry) {
          const redis = cleanupRuntime.redis.getQueueConnection();
          const keys = await redis.keys(`${QUEUE_PREFIX}*`);
          if (keys.length > 0) {
            await redis.del(...keys);
          }
        }
      } finally {
        await cleanupRuntime.db.disconnect();
        await cleanupRuntime.redis.close();
      }
    }
  }, 30_000);

  it('processes normal posts end-to-end across 3 users sharing 1 source, deduplicates translations, isolates custom profiles, and ignores duplicate updates', async () => {
    const app = runtime;
    const pipeline = app?.pipeline;
    if (!app || !pipeline) {
      throw new Error('Runtime pipeline not initialized');
    }

    const postText = `Breaking launch announcement ${TEST_RUN_ID}`;
    const update = makeChannelPostUpdate(100_001, 1001, postText);

    // Send the exact same Telegram update twice to verify end-to-end duplicate safety.
    await bot.handleUpdate(update);
    await bot.handleUpdate(update);

    await waitForCondition(async () => {
      const deliveries = await app.db.prisma.delivery.findMany({
        where: {
          userId: { in: [userA.id, userB.id, userC.id] },
          incomingMessage: { telegramMessageId: '1001' },
        },
      });
      return (
        deliveries.length === 6 &&
        deliveries.every((item) => item.status === DeliveryStatus.DELIVERED)
      );
    }, 25_000);

    // 1. All 3 users got isolated IncomingMessage records marked PROCESSED (no duplicates).
    const incomingRows = await app.db.prisma.incomingMessage.findMany({
      where: {
        userId: { in: [userA.id, userB.id, userC.id] },
        telegramMessageId: '1001',
      },
    });
    expect(incomingRows).toHaveLength(3);
    expect(incomingRows.every((row) => row.status === IncomingMessageStatus.PROCESSED)).toBe(true);

    // 2. Translation deduplication & tenant profile isolation:
    // 6 destinations across 3 users -> strictly 4 translations: default(es, de, fr) + formal(es).
    const translations = await app.db.prisma.translation.findMany({
      where: { provider: TEST_PROVIDER },
    });
    expect(translations).toHaveLength(4);
    expect(translations.every((tr) => tr.status === TranslationStatus.COMPLETED)).toBe(true);
    expect(translationCalls).toHaveLength(4);

    // Verify User A's 2 ES channels and User B's ES channel share the exact same default ES translation,
    // while User C's custom formal ES channel uses a DIFFERENT isolated Translation row!
    const allDeliveries = await app.db.prisma.delivery.findMany({
      where: {
        userId: { in: [userA.id, userB.id, userC.id] },
        incomingMessage: { telegramMessageId: '1001' },
      },
    });
    const byDest = new Map(allDeliveries.map((d) => [d.destinationId, d]));
    expect(byDest.get(destAEs1.id)?.translationId).toBe(byDest.get(destAEs2.id)?.translationId);
    expect(byDest.get(destAEs1.id)?.translationId).toBe(byDest.get(destBEs1.id)?.translationId);
    expect(byDest.get(destCEsFormal.id)?.translationId).not.toBe(
      byDest.get(destAEs1.id)?.translationId,
    );
    expect(byDest.get(destADe1.id)?.status).toBe(DeliveryStatus.DELIVERED);
    expect(byDest.get(destBFr1.id)?.status).toBe(DeliveryStatus.DELIVERED);
    expect(deliveryCalls).toHaveLength(6);

    // 3. Re-running a duplicate delivery job directly must NOT invoke deliveryExecutor a second time!
    const sampleDelivery = byDest.get(destAEs1.id);
    if (!sampleDelivery) {
      throw new Error('Expected Alice ES 1 delivery to exist');
    }
    const dupResult = await pipeline.stages.executeDelivery(
      {
        deliveryRecordId: sampleDelivery.id,
        userId: sampleDelivery.userId,
        incomingPostId: sampleDelivery.incomingMessageId,
        destinationChannelId: sampleDelivery.destinationId,
        translationId: sampleDelivery.translationId,
        targetLanguage: 'es',
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 0, maxAttempts: 6 },
    );
    expect(dupResult.status).toBe('duplicate_ignored');
    expect(deliveryCalls).toHaveLength(6);

    // 4. Operational visibility snapshot reflects live queues, workers, and outbox metrics.
    const snapshot = await pipeline.getOperationalSnapshot();
    expect(snapshot.workers).toHaveLength(4);
    expect(snapshot.workers.every((w) => w.running)).toBe(true);
    expect(snapshot.outbox.dispatched).toBeGreaterThanOrEqual(6);
  }, 30_000);

  it('recovers from temporary Redis outage, expired outbox leases, and worker restarts cleanly', async () => {
    const app = runtime;
    const pipeline = app?.pipeline;
    if (!app || !pipeline) {
      throw new Error('Runtime pipeline not initialized');
    }

    // 1. Simulate temporary Redis outage during outbox dispatch using a separate dispatcher
    // with a failing QueueRegistry, while ingestion still commits durably to Neon!
    const outageText = `Redis outage resilient post ${TEST_RUN_ID}`;
    const failingQueueRegistry = {
      enqueueIncomingPost: vi.fn(() => Promise.reject(new Error('ECONNREFUSED Redis down'))),
      enqueueUserDistribution: vi.fn(() => Promise.reject(new Error('ECONNREFUSED Redis down'))),
      enqueueTranslation: vi.fn(() => Promise.reject(new Error('ECONNREFUSED Redis down'))),
      enqueueDelivery: vi.fn(() => Promise.reject(new Error('ECONNREFUSED Redis down'))),
      getQueueCounts: vi.fn(),
      close: vi.fn(),
    } as unknown as QueueRegistry;

    // Pause the live outbox dispatcher temporarily so we can test failure + crash lease recovery deterministically.
    await pipeline.outboxDispatcher.stop();

    try {
      const recorded = await app.repositories.incomingMessages.recordIdempotently({
        userId: userA.id,
        sourceId: sourceA.id,
        telegramChannelId: SHARED_SOURCE_CHANNEL_ID,
        telegramMessageId: '2001',
        telegramUpdateId: '200001',
        messageType: 'TEXT',
        textContent: outageText,
      });
      expect(recorded.created).toBe(true);

      const outboxBefore = await app.repositories.outbox.findByDedupeKey(
        `incoming-post:${recorded.message.id}`,
      );
      if (!outboxBefore) {
        throw new Error('Expected outbox event to be atomically persisted');
      }
      expect(outboxBefore.status).toBe(OutboxStatus.PENDING);

      // Failing dispatcher attempts to publish while Redis is down -> stays PENDING with error & retry backoff!
      const outageDispatcher = createOutboxDispatcher({
        outboxRepository: app.repositories.outbox,
        deadLetterRepository: app.repositories.deadLetters,
        incomingMessageRepository: app.repositories.incomingMessages,
        deliveryRepository: app.repositories.deliveries,
        deliveryReceiptStore: pipeline.deliveryReceiptStore,
        queueRegistry: failingQueueRegistry,
        logger,
        baseRetryDelayMs: 50,
      });
      const outageCycle = await outageDispatcher.dispatchPendingOnce();
      expect(outageCycle.failed).toBeGreaterThanOrEqual(1);
      expect(outageCycle.dispatched).toBe(0);

      const afterOutage = await app.repositories.outbox.findByDedupeKey(
        `incoming-post:${recorded.message.id}`,
      );
      expect(afterOutage?.status).toBe(OutboxStatus.PENDING);
      expect(afterOutage?.attempts).toBe(1);
      expect(afterOutage?.lastError).toContain('ECONNREFUSED');

      // 2. Simulate an app crash that left the outbox row stuck in DISPATCHING with an expired lease!
      await app.db.prisma.outboxEvent.update({
        where: { id: outboxBefore.id },
        data: {
          status: OutboxStatus.DISPATCHING,
          lockedBy: 'crashed-pod-xyz',
          lockedAt: new Date(Date.now() - 120_000),
          nextAttemptAt: new Date(Date.now() - 1_000),
        },
      });

      // 3. Simulate a full worker + pipeline restart: spin up a fresh PipelineOrchestrator on the same prefix!
      await pipeline.workerRegistry.stop();
      const restartedPipeline: PipelineOrchestrator = createPipelineOrchestrator({
        prisma: app.db.prisma,
        repositories: app.repositories,
        redisManager: app.redis,
        logger,
        queuePrefix: `${QUEUE_PREFIX}-restart`,
        outboxPollIntervalMs: 80,
        outboxLeaseDurationMs: 5_000,
        translationExecutor,
        deliveryExecutor,
      });

      await restartedPipeline.start();
      try {
        await waitForCondition(async () => {
          const deliveries = await app.db.prisma.delivery.findMany({
            where: { incomingMessageId: recorded.message.id },
          });
          return (
            deliveries.length === 3 &&
            deliveries.every((d) => d.status === DeliveryStatus.DELIVERED)
          );
        }, 20_000);

        const recoveredOutbox = await app.repositories.outbox.findByDedupeKey(
          `incoming-post:${recorded.message.id}`,
        );
        expect(recoveredOutbox?.status).toBe(OutboxStatus.DISPATCHED);
      } finally {
        await restartedPipeline.stop();
        const redis = app.redis.getQueueConnection();
        const restartKeys = await redis.keys(`${QUEUE_PREFIX}-restart*`);
        if (restartKeys.length > 0) {
          await redis.del(...restartKeys);
        }
      }
    } finally {
      // Restart a fresh live runtime pipeline for subsequent tests if needed.
      await app.stop('reset-after-restart-test');
      bot = new Telegraf<BotContext>('123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345');
      installTelegramSpies();
      runtime = createRuntimeApplication({
        envSource: {
          NODE_ENV: 'test',
          DATABASE_URL: DATABASE_URL ?? 'postgresql://u:p@localhost:5432/db',
          REDIS_URL,
          BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
        },
        logger,
        sessionKeyPrefix: SESSION_PREFIX,
        queuePrefix: QUEUE_PREFIX,
        outboxPollIntervalMs: 80,
        outboxReconcileIntervalMs: 60_000,
        staleDeliveryThresholdMs: 500,
        pipelineConcurrency: {
          incomingPosts: 4,
          userDistribution: 4,
          translations: 4,
          deliveries: 6,
        },
        translationExecutor,
        deliveryExecutor,
        botInstance: bot,
      });
      await runtime.start();
    }
  }, 30_000);

  it('retries transient failures automatically and dead-letters permanent failures durably', async () => {
    const app = runtime;
    const pipeline = app?.pipeline;
    if (!app || !pipeline) {
      throw new Error('Runtime pipeline not initialized');
    }

    // 1. Transient translation failure on attempt 1 -> BullMQ retries and succeeds!
    const retryText = `Transient retry check ${TEST_RUN_ID}`;
    failTranslationOnceKeys.add(`de:${retryText}`);

    const recorded = await app.repositories.incomingMessages.recordIdempotently({
      userId: userA.id,
      sourceId: sourceA.id,
      telegramChannelId: SHARED_SOURCE_CHANNEL_ID,
      telegramMessageId: '3001',
      telegramUpdateId: '300001',
      messageType: 'TEXT',
      textContent: retryText,
    });
    pipeline.outboxDispatcher.nudge();

    await waitForCondition(async () => {
      const deliveries = await app.db.prisma.delivery.findMany({
        where: { incomingMessageId: recorded.message.id },
      });
      return (
        deliveries.length === 3 && deliveries.every((d) => d.status === DeliveryStatus.DELIVERED)
      );
    }, 25_000);

    // 2. Permanent (UnrecoverableError) delivery failure -> FAILED + durable DeadLetterJob!
    const dlqIncoming = await app.db.prisma.incomingMessage.create({
      data: {
        userId: userA.id,
        sourceId: sourceA.id,
        telegramChannelId: SHARED_SOURCE_CHANNEL_ID,
        telegramMessageId: '3002',
        messageType: 'TEXT',
        textContent: 'DLQ delivery test',
        status: IncomingMessageStatus.PROCESSED,
      },
    });
    const dlqDelivery = await app.repositories.deliveries.createForUser({
      userId: userA.id,
      incomingMessageId: dlqIncoming.id,
      destinationId: destADe1.id,
      status: DeliveryStatus.PENDING,
    });
    permanentFailDeliveryIds.add(dlqDelivery.id);

    await pipeline.queueRegistry.enqueueDelivery({
      deliveryRecordId: dlqDelivery.id,
      userId: userA.id,
      incomingPostId: dlqIncoming.id,
      destinationChannelId: destADe1.id,
      targetLanguage: 'de',
      enqueuedAt: Date.now(),
    });

    await waitForCondition(async () => {
      const d = await app.repositories.deliveries.findByIdForUser(dlqDelivery.id, userA.id);
      const dlqRows = await app.repositories.deadLetters.listUnresolved(OutboxQueue.DELIVERIES, 20);
      return (
        d?.status === DeliveryStatus.FAILED &&
        dlqRows.some((row) => row.jobId === buildDeliveryJobId(dlqDelivery.id))
      );
    }, 15_000);
  }, 35_000);

  it('reconciles crash-after-send via Redis receipt, marks mid-flight crash UNCERTAIN, and reclaims pre-send crashes', async () => {
    const app = runtime;
    const pipeline = app?.pipeline;
    if (!app || !pipeline) {
      throw new Error('Runtime pipeline not initialized');
    }

    const reconcileIncoming = await app.db.prisma.incomingMessage.create({
      data: {
        userId: userA.id,
        sourceId: sourceA.id,
        telegramChannelId: SHARED_SOURCE_CHANNEL_ID,
        telegramMessageId: '3003',
        messageType: 'TEXT',
        textContent: 'Crash reconciliation test',
        status: IncomingMessageStatus.PROCESSED,
      },
    });

    // 1. Crash AFTER external Telegram send returned message_id, BEFORE PostgreSQL commit (DB blip):
    // Redis receipt cache MUST reconcile PostgreSQL with ZERO second external delivery call!
    const receiptDelivery = await app.repositories.deliveries.createForUser({
      userId: userA.id,
      incomingMessageId: reconcileIncoming.id,
      destinationId: destAEs1.id,
      status: DeliveryStatus.PENDING,
    });
    const prevDeliveryCallCount = deliveryCalls.length;
    const dbFailureSpy = vi
      .spyOn(app.repositories.deliveries, 'markDeliveredForUser')
      .mockRejectedValueOnce(new Error('Simulated Neon PostgreSQL temporary blip after send'));

    await expect(
      pipeline.stages.executeDelivery(
        {
          deliveryRecordId: receiptDelivery.id,
          userId: userA.id,
          incomingPostId: reconcileIncoming.id,
          destinationChannelId: destAEs1.id,
          targetLanguage: 'es',
          enqueuedAt: Date.now(),
        },
        { attemptsMade: 0, maxAttempts: 6 },
      ),
    ).rejects.toThrow('Simulated Neon PostgreSQL temporary blip after send');
    dbFailureSpy.mockRestore();

    // External send ran ONCE, receipt was cached in Redis, DB is still DELIVERING.
    expect(deliveryCalls.length).toBe(prevDeliveryCallCount + 1);
    const cachedReceipt = await pipeline.deliveryReceiptStore.get(receiptDelivery.id);
    expect(cachedReceipt).not.toBeNull();

    // Retry after DB recovers -> reconciles from Redis receipt WITHOUT calling deliveryExecutor again!
    const reconciledResult = await pipeline.stages.executeDelivery(
      {
        deliveryRecordId: receiptDelivery.id,
        userId: userA.id,
        incomingPostId: reconcileIncoming.id,
        destinationChannelId: destAEs1.id,
        targetLanguage: 'es',
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 1, maxAttempts: 6 },
    );
    expect(reconciledResult.status).toBe('reconciled');
    expect(deliveryCalls.length).toBe(prevDeliveryCallCount + 1);

    const committedDelivery = await app.repositories.deliveries.findByIdForUser(
      receiptDelivery.id,
      userA.id,
    );
    expect(committedDelivery?.status).toBe(DeliveryStatus.DELIVERED);
    expect(committedDelivery?.telegramDestinationMessageId).toBe(
      cachedReceipt?.telegramDestinationMessageId,
    );

    // 2. Mid-flight crash AFTER externalSendStartedAt with NO receipt -> marked UNCERTAIN + DLQ!
    const uncertainDelivery = await app.repositories.deliveries.createForUser({
      userId: userA.id,
      incomingMessageId: reconcileIncoming.id,
      destinationId: destAEs2.id,
      status: DeliveryStatus.DELIVERING,
    });
    await app.db.prisma.delivery.update({
      where: { id: uncertainDelivery.id },
      data: {
        attemptCount: 1,
        attemptToken: 'crashed-mid-flight-token',
        claimedAt: new Date(Date.now() - 5_000),
        externalSendStartedAt: new Date(Date.now() - 4_000),
      },
    });

    // 3. Crash BEFORE externalSendStartedAt -> reclaimed safely and re-delivered automatically!
    const preSendDelivery = await app.repositories.deliveries.createForUser({
      userId: userA.id,
      incomingMessageId: reconcileIncoming.id,
      destinationId: destADe1.id,
      status: DeliveryStatus.DELIVERING,
    });
    await app.db.prisma.delivery.update({
      where: { id: preSendDelivery.id },
      data: {
        attemptCount: 1,
        attemptToken: 'crashed-pre-send-token',
        claimedAt: new Date(Date.now() - 5_000),
        externalSendStartedAt: null,
      },
    });

    const reconcileRes = await pipeline.outboxDispatcher.reconcileOnce();
    expect(reconcileRes.postSendDeliveriesMarkedUncertain).toBeGreaterThanOrEqual(1);
    expect(reconcileRes.preSendDeliveriesReclaimed).toBeGreaterThanOrEqual(1);
    pipeline.outboxDispatcher.nudge();

    const uncertainRow = await app.repositories.deliveries.findByIdForUser(
      uncertainDelivery.id,
      userA.id,
    );
    expect(uncertainRow?.status).toBe(DeliveryStatus.UNCERTAIN);
    expect(uncertainRow?.reconciliationNote).toContain('UNCERTAIN');

    await waitForCondition(async () => {
      const recovered = await app.repositories.deliveries.findByIdForUser(
        preSendDelivery.id,
        userA.id,
      );
      return recovered?.status === DeliveryStatus.DELIVERED;
    }, 20_000);
  }, 35_000);

  it('executes concurrent jobs in parallel and isolates slow translations from unrelated incoming/media posts', async () => {
    const app = runtime;
    if (!app?.pipeline) {
      throw new Error('Runtime pipeline not initialized');
    }

    // Slow down translations to 600ms and give deliveries 120ms to observe real parallel concurrency.
    translationDelayMs = 600;
    deliveryDelayMs = 120;

    // 1. Publish a slow text post that enters the `translations` queue.
    const slowTextStart = Date.now();
    await bot.handleUpdate(makeChannelPostUpdate(400_001, 4001, `Slow text post ${TEST_RUN_ID}`));

    // 2. Immediately publish a pure media post (no caption -> bypasses `translations` queue!).
    const mediaOnlyUpdate: Update = {
      update_id: 400_002,
      channel_post: {
        message_id: 4002,
        date: Math.floor(Date.now() / 1000),
        chat: {
          id: SHARED_SOURCE_CHANNEL_NUM,
          type: 'channel',
          title: 'Global Breaking Feed',
        },
        photo: [{ file_id: 'fast_photo_1', file_unique_id: 'u_fast_1', width: 800, height: 600 }],
      },
    };
    await bot.handleUpdate(mediaOnlyUpdate);

    // Wait for media-only post deliveries to complete (all 6 destinations across 3 users).
    let mediaDeliveredAt = 0;
    await waitForCondition(async () => {
      const deliveries = await app.db.prisma.delivery.findMany({
        where: {
          userId: { in: [userA.id, userB.id, userC.id] },
          incomingMessage: { telegramMessageId: '4002' },
        },
      });
      if (
        deliveries.length === 6 &&
        deliveries.every((d) => d.status === DeliveryStatus.DELIVERED)
      ) {
        mediaDeliveredAt = Date.now();
        return true;
      }
      return false;
    }, 20_000);

    // Also wait for the slow text post to complete across all 6 destinations.
    await waitForCondition(async () => {
      const deliveries = await app.db.prisma.delivery.findMany({
        where: {
          userId: { in: [userA.id, userB.id, userC.id] },
          incomingMessage: { telegramMessageId: '4001' },
        },
      });
      return (
        deliveries.length === 6 && deliveries.every((d) => d.status === DeliveryStatus.DELIVERED)
      );
    }, 25_000);

    // Prove concurrent execution ran > 1 delivery simultaneously across workers.
    expect(peakConcurrentDeliveries).toBeGreaterThan(1);
    expect(mediaDeliveredAt).toBeGreaterThan(slowTextStart);
  }, 45_000);
});
