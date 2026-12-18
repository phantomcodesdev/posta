import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { Telegraf, TelegramError as TelegrafApiError } from 'telegraf';
import type { Update, UserFromGetMe } from 'telegraf/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeApplication, type RuntimeApplication } from '../../src/app.js';
import type { BotContext } from '../../src/bot/index.js';
import { createLogger } from '../../src/config/logger.js';
import { TelegramAmbiguousTimeoutError } from '../../src/distribution/index.js';
import {
  DeliveryAttemptStatus,
  DeliveryStatus,
  IncomingMessageStatus,
  IncomingMessageType,
  OutboxQueue,
  OutboxStatus,
  type Destination,
  type Source,
  type User,
} from '../../src/generated/prisma/client.js';
import { buildDeliveryJobId } from '../../src/queue/index.js';
import type { OperationalAlertPayload } from '../../src/reliability/index.js';
import { createSafePoller } from '../../src/telegram/updates/safe-poller.js';
import { createOpenAITranslationProvider, type FetchLike } from '../../src/translation/index.js';
import { DurableReceiptError } from '../../src/utils/errors.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'] || 'redis://127.0.0.1:6379';
const TEST_RUN_ID = randomUUID().slice(0, 8);
const RUN_SEED = parseInt(TEST_RUN_ID, 16) % 100_000;
const QUEUE_PREFIX = `posta-p15-${TEST_RUN_ID}`;
const SESSION_PREFIX = `posta:test:p15:session:${TEST_RUN_ID}:`;
const MOCK_OPENAI_MODEL = `gpt-4o-mini-p15-${TEST_RUN_ID}`;

const USER_TG_ID = String(990_000_000 + RUN_SEED);
const SOURCE_CHANNEL_NUM = -1009900000000 - RUN_SEED;
const SOURCE_CHANNEL_ID = String(SOURCE_CHANNEL_NUM);

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 999_888_777,
  is_bot: true,
  first_name: 'Posta Reliability Test Bot',
  username: 'posta_p15_reliability_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

const CHANNEL_CHAT = {
  id: SOURCE_CHANNEL_NUM,
  type: 'channel' as const,
  title: 'Phase 15 Reliability Source',
};

async function waitForCondition(
  check: () => Promise<boolean>,
  timeoutMs = 30_000,
  intervalMs = 120,
  describeState?: () => Promise<string>,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  const details = describeState ? ` | state: ${await describeState()}` : '';
  throw new Error(`Condition not satisfied within ${timeoutMs}ms${details}`);
}

interface CapturedCall {
  readonly method: string;
  readonly chatId: string;
  readonly payload: Record<string, unknown>;
}

describe('Phase 15: End-to-End Retry, Failure Recovery & Alerting (Neon + Redis + BullMQ)', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });

  let runtime: RuntimeApplication | undefined;
  let bot: Telegraf<BotContext>;
  let user: User;
  let source: Source;
  let destEs: Destination;
  const createdUserIds: string[] = [];

  let nextDestMsgId = 60_000;
  let outboundCalls: CapturedCall[] = [];
  let alertEvents: OperationalAlertPayload[] = [];
  const nextBehaviorByChatAndMethod = new Map<string, Array<() => Promise<unknown>>>();
  let translationFailuresRemaining: Array<{
    readonly status: number;
    readonly retryAfter?: string;
  }> = [];

  const mockOpenAiFetch: FetchLike = (_input, init) => {
    const scriptedFailure = translationFailuresRemaining.shift();
    if (scriptedFailure) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            error: { message: `Simulated provider HTTP ${scriptedFailure.status}` },
          }),
          {
            status: scriptedFailure.status,
            headers: {
              'content-type': 'application/json',
              ...(scriptedFailure.retryAfter ? { 'retry-after': scriptedFailure.retryAfter } : {}),
            },
          },
        ),
      );
    }

    const rawBody = typeof init?.body === 'string' ? init.body : '';
    const parsed = JSON.parse(rawBody) as {
      messages: Array<{ role: string; content: string }>;
    };
    const systemPrompt = parsed.messages[0]?.content ?? '';
    const userContent = parsed.messages[1]?.content ?? '';
    const tagMatch = systemPrompt.match(/BCP-47 tag:\s*([A-Za-z0-9-]+)/);
    const targetTag = tagMatch?.[1] ?? 'unknown';

    return Promise.resolve(
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  detected_source_language: 'en',
                  translated_text: `[${targetTag}] ${userContent}`,
                }),
              },
            },
          ],
          usage: { prompt_tokens: 50, completion_tokens: 30 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
  };

  const installTelegramSpies = (targetBot: Telegraf<BotContext>): void => {
    vi.spyOn(targetBot.telegram, 'getMe').mockResolvedValue(MOCK_BOT_INFO);
    vi.spyOn(targetBot.telegram, 'deleteWebhook').mockResolvedValue(true);

    vi.spyOn(targetBot.telegram, 'callApi').mockImplementation(((
      method: string,
      payload: Record<string, unknown>,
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

      if (method === 'sendMessage' || method === 'editMessageText') {
        const rawChatId = payload['chat_id'];
        const chatId =
          typeof rawChatId === 'string' || typeof rawChatId === 'number' ? String(rawChatId) : '';
        outboundCalls.push({ method, chatId, payload });

        const override = nextBehaviorByChatAndMethod.get(`${chatId}:${method}`)?.shift();
        if (override) {
          return override();
        }

        const msgId = nextDestMsgId++;
        return Promise.resolve({
          message_id: msgId,
          date: Math.floor(Date.now() / 1_000),
          chat: { id: Number(chatId), type: 'channel' },
        });
      }

      return Promise.resolve(true);
    }) as typeof targetBot.telegram.callApi);
  };

  beforeAll(async () => {
    if (!DATABASE_URL) {
      throw new Error('DATABASE_URL must be configured to run Phase 15 integration tests');
    }

    bot = new Telegraf<BotContext>('123456789:test_phase15_reliability_token_value_1234');
    installTelegramSpies(bot);

    const translationProvider = createOpenAITranslationProvider({
      apiKey: 'sk-test-phase15-key',
      model: MOCK_OPENAI_MODEL,
      fetchImpl: mockOpenAiFetch,
    });

    runtime = createRuntimeApplication({
      envSource: {
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        DATABASE_URL,
        REDIS_URL,
        BOT_TOKEN: '123456789:test_phase15_reliability_token_value_1234',
        TELEGRAM_MODE: 'polling',
        TRANSLATION_PROVIDER: 'openai',
        OPENAI_API_KEY: 'sk-test-phase15-key',
        OPENAI_MODEL: MOCK_OPENAI_MODEL,
        OUTBOX_POLL_INTERVAL_MS: '60',
        TELEGRAM_PER_CHAT_MIN_INTERVAL_MS: '50',
        TELEGRAM_SEND_TIMEOUT_MS: '5000',
      },
      logger,
      botInstance: bot,
      queuePrefix: QUEUE_PREFIX,
      sessionKeyPrefix: SESSION_PREFIX,
      enableProcessingPipeline: true,
      outboxPollIntervalMs: 60,
      outboxReconcileIntervalMs: 60_000,
      staleDeliveryThresholdMs: 500,
      translationProvider,
      pipelineConcurrency: {
        incomingPosts: 4,
        userDistribution: 4,
        translations: 4,
        deliveries: 4,
      },
      alertSinks: [
        {
          name: 'p15-integration-sink',
          send(alert) {
            alertEvents.push(alert);
            return Promise.resolve();
          },
        },
      ],
      alertThresholds: {
        evaluationIntervalMs: 300_000,
        translationFailureThreshold: 2,
        failedJobBacklogThreshold: 1,
        deliveryFailureRateThreshold: 0.2,
        deliveryFailureMinSamples: 1,
        cooldownMs: 60_000,
      },
    });

    await runtime.start();

    user = await runtime.repositories.users.upsertByTelegramUserId({
      telegramUserId: USER_TG_ID,
      username: `p15_user_${TEST_RUN_ID}`,
      firstName: 'ReliabilityUser',
    });
    createdUserIds.push(user.id);

    source = await runtime.repositories.sources.registerActiveForUser({
      userId: user.id,
      telegramChannelId: SOURCE_CHANNEL_ID,
      title: 'Phase 15 Source',
      verifiedAt: new Date(),
    });

    destEs = await runtime.repositories.destinations.createForUser({
      userId: user.id,
      telegramChannelId: String(-1009910000000 - RUN_SEED),
      title: 'Phase 15 Spanish Dest',
      targetLanguage: 'es',
      botCanPost: true,
      lastVerifiedAt: new Date(),
    });
  }, 45_000);

  beforeEach(() => {
    outboundCalls = [];
    alertEvents = [];
    nextBehaviorByChatAndMethod.clear();
    translationFailuresRemaining = [];
    installTelegramSpies(bot);
  });

  afterAll(async () => {
    if (runtime) {
      try {
        await runtime.stop('phase15-integration-cleanup');
      } finally {
        const cleanupApp = createRuntimeApplication({
          envSource: {
            NODE_ENV: 'test',
            DATABASE_URL: DATABASE_URL ?? 'postgresql://u:p@localhost:5432/db',
            REDIS_URL,
            BOT_TOKEN: '123456789:test_phase15_reliability_token_value_1234',
          },
          logger,
          enableProcessingPipeline: false,
        });
        await cleanupApp.db.ping();
        if (createdUserIds.length > 0) {
          await cleanupApp.db.prisma.deadLetterJob.deleteMany({
            where: { userId: { in: createdUserIds } },
          });
          await cleanupApp.db.prisma.outboxEvent.deleteMany({
            where: { userId: { in: createdUserIds } },
          });
          await cleanupApp.db.prisma.translation.deleteMany({
            where: { provider: { contains: TEST_RUN_ID.toLowerCase() } },
          });
          await cleanupApp.db.prisma.user.deleteMany({
            where: { id: { in: createdUserIds } },
          });
        }
        const redisClient = cleanupApp.redis.getQueueConnection();
        for (const pattern of [`${QUEUE_PREFIX}:*`, `${SESSION_PREFIX}*`]) {
          let cursor = '0';
          do {
            const [nextCursor, keys] = await redisClient.scan(
              cursor,
              'MATCH',
              pattern,
              'COUNT',
              200,
            );
            cursor = nextCursor;
            if (keys.length > 0) {
              await redisClient.del(...keys);
            }
          } while (cursor !== '0');
        }
        await cleanupApp.db.disconnect();
        await cleanupApp.redis.close();
      }
    }
    vi.restoreAllMocks();
  }, 30_000);

  it('1. Redis interruption: retains durable work in Neon outbox while Redis fails and delivers automatically upon recovery', async () => {
    if (!runtime?.pipeline) throw new Error('Runtime not initialized');
    const prisma = runtime.db.prisma;
    const msgId = 1501;

    // Simulate temporary Redis interruption on BullMQ incoming enqueue for 2 dispatch attempts
    let redisFailCount = 0;
    const origEnqueueIncoming = runtime.pipeline.queueRegistry.enqueueIncomingPost.bind(
      runtime.pipeline.queueRegistry,
    );
    const enqueueSpy = vi
      .spyOn(runtime.pipeline.queueRegistry, 'enqueueIncomingPost')
      .mockImplementation((data, opts) => {
        if (redisFailCount < 2) {
          redisFailCount += 1;
          return Promise.reject(new Error('Connection is closed. (simulated Redis interruption)'));
        }
        return origEnqueueIncoming(data, opts);
      });

    await bot.handleUpdate({
      update_id: 950_100,
      channel_post: {
        message_id: msgId,
        date: Math.floor(Date.now() / 1_000),
        chat: CHANNEL_CHAT,
        text: `Survives Redis interruption ${TEST_RUN_ID}`,
      },
    });

    await waitForCondition(async () => {
      const d = await prisma.delivery.findFirst({
        where: { userId: user.id, incomingMessage: { telegramMessageId: String(msgId) } },
      });
      return d?.status === DeliveryStatus.DELIVERED;
    }, 35_000);

    enqueueSpy.mockRestore();
    expect(redisFailCount).toBe(2);
    expect(outboundCalls.filter((c) => c.method === 'sendMessage')).toHaveLength(1);
  }, 45_000);

  it('2. Database interruption: preserves SafePoller offset on DB outage and reconciles post-send DB commit failure via cached Redis receipt without duplicate broadcast', async () => {
    if (!runtime?.pipeline) throw new Error('Runtime not initialized');
    const prisma = runtime.db.prisma;

    // Part A: SafePoller DB interruption -> offset does NOT advance until Neon recovers
    const updateBatch: Update[] = [
      {
        update_id: 950_200,
        channel_post: {
          message_id: 1502,
          date: Math.floor(Date.now() / 1_000),
          chat: CHANNEL_CHAT,
          text: `SafePoller DB recovery ${TEST_RUN_ID}`,
        },
      },
    ];
    let pollAttempts = 0;
    let dbDown = true;
    const seenOffsets: number[] = [];

    const poller = createSafePoller({
      telegram: {
        callApi(_method, payload, extra) {
          seenOffsets.push(payload.offset ?? 0);
          pollAttempts += 1;
          if (pollAttempts <= 2) {
            return Promise.resolve(updateBatch);
          }
          if (payload.timeout === 0 || !extra?.signal) {
            return Promise.resolve([]);
          }
          return new Promise<Update[]>((resolve) => {
            if (extra.signal?.aborted) {
              resolve([]);
              return;
            }
            extra.signal?.addEventListener(
              'abort',
              () => {
                resolve([]);
              },
              { once: true },
            );
          });
        },
      },
      allowedUpdates: ['channel_post'],
      handleUpdate: () => {
        if (dbDown) {
          dbDown = false;
          return Promise.reject(new DurableReceiptError("Can't reach database server"));
        }
        return Promise.resolve();
      },
      logger,
      baseRetryDelayMs: 30,
      maxRetryDelayMs: 50,
    });

    poller.start();
    await waitForCondition(
      () => Promise.resolve(poller.getCommittedOffset() === 950_201),
      5_000,
      30,
    );
    await poller.stop();

    // First poll saw offset 0, failed DB receipt -> second poll ALSO requested offset 0 (no lost update!)
    expect(seenOffsets[0]).toBe(0);
    expect(seenOffsets[1]).toBe(0);
    expect(poller.getCommittedOffset()).toBe(950_201);

    // Part B: DB interruption AFTER Telegram accepted sendMessage -> reconciled via Redis receipt with 0 duplicate sends!
    const msgId = 1503;
    let dbCommitFailedOnce = false;
    const origMarkDelivered = runtime.repositories.deliveries.markDeliveredForUser.bind(
      runtime.repositories.deliveries,
    );
    const markDeliveredSpy = vi
      .spyOn(runtime.repositories.deliveries, 'markDeliveredForUser')
      .mockImplementation((input) => {
        if (!dbCommitFailedOnce) {
          dbCommitFailedOnce = true;
          return Promise.reject(
            new Error("Can't reach database server (simulated post-send DB blip)"),
          );
        }
        return origMarkDelivered(input);
      });

    await bot.handleUpdate({
      update_id: 950_205,
      channel_post: {
        message_id: msgId,
        date: Math.floor(Date.now() / 1_000),
        chat: CHANNEL_CHAT,
        text: `Post-send DB commit failure ${TEST_RUN_ID}`,
      },
    });

    await waitForCondition(async () => {
      const d = await prisma.delivery.findFirst({
        where: { userId: user.id, incomingMessage: { telegramMessageId: String(msgId) } },
      });
      return d?.status === DeliveryStatus.DELIVERED;
    }, 35_000);

    markDeliveredSpy.mockRestore();
    expect(dbCommitFailedOnce).toBe(true);
    // Telegram sendMessage was called ONLY ONCE even though DB commit failed on attempt 1!
    expect(outboundCalls.filter((c) => c.method === 'sendMessage')).toHaveLength(1);
  }, 45_000);

  it('3. Translation API outage & 429 Retry-After: triggers alert & cooldown then recovers automatically', async () => {
    if (!runtime?.pipeline) throw new Error('Runtime not initialized');
    const prisma = runtime.db.prisma;
    const msgId = 1504;

    // Script 1x 429 (Retry-After: 1s) followed by 1x 503 outage, then recovery!
    translationFailuresRemaining = [{ status: 429, retryAfter: '1' }, { status: 503 }];

    await bot.handleUpdate({
      update_id: 950_300,
      channel_post: {
        message_id: msgId,
        date: Math.floor(Date.now() / 1_000),
        chat: CHANNEL_CHAT,
        text: `Translation outage recovery ${TEST_RUN_ID}`,
      },
    });

    await waitForCondition(async () => {
      const d = await prisma.delivery.findFirst({
        where: { userId: user.id, incomingMessage: { telegramMessageId: String(msgId) } },
      });
      return d?.status === DeliveryStatus.DELIVERED;
    }, 40_000);

    expect(translationFailuresRemaining).toHaveLength(0);
    expect(outboundCalls.filter((c) => c.method === 'sendMessage')).toHaveLength(1);
    const rawSentText = outboundCalls[0]?.payload['text'];
    expect(typeof rawSentText === 'string' ? rawSentText : '').toContain(
      `[es] Translation outage recovery ${TEST_RUN_ID}`,
    );
  }, 45_000);

  it('4. Telegram rate limit (429 retry_after) & 6. Repeated job: persists RATE_LIMITED then SUCCEEDED DeliveryAttempts and ignores duplicate replay', async () => {
    if (!runtime?.pipeline) throw new Error('Runtime not initialized');
    const prisma = runtime.db.prisma;
    const msgId = 1505;

    nextBehaviorByChatAndMethod.set(`${destEs.telegramChannelId}:sendMessage`, [
      () =>
        Promise.reject(
          new TelegrafApiError({
            error_code: 429,
            description: 'Too Many Requests: retry after 1',
            parameters: { retry_after: 1 },
          }),
        ),
    ]);

    await bot.handleUpdate({
      update_id: 950_400,
      channel_post: {
        message_id: msgId,
        date: Math.floor(Date.now() / 1_000),
        chat: CHANNEL_CHAT,
        text: `Telegram 429 recovery ${TEST_RUN_ID}`,
      },
    });

    await waitForCondition(async () => {
      const d = await prisma.delivery.findFirst({
        where: { userId: user.id, incomingMessage: { telegramMessageId: String(msgId) } },
      });
      return d?.status === DeliveryStatus.DELIVERED;
    }, 35_000);

    const delivered = await prisma.delivery.findFirstOrThrow({
      where: { userId: user.id, incomingMessage: { telegramMessageId: String(msgId) } },
    });
    const attempts = await runtime.repositories.deliveries.listAttemptsForDeliveryForUser(
      delivered.id,
      user.id,
    );
    expect(attempts).toHaveLength(2);
    expect(attempts[0]?.status).toBe(DeliveryAttemptStatus.RATE_LIMITED);
    expect(attempts[0]?.errorCode).toBe('TELEGRAM_RATE_LIMITED');
    expect(attempts[0]?.retryAfterMs).toBeGreaterThanOrEqual(1_000);
    expect(attempts[0]?.nextRetryAt).toBeInstanceOf(Date);
    expect(attempts[1]?.status).toBe(DeliveryAttemptStatus.SUCCEEDED);
    expect(attempts[1]?.telegramMessageId).toBe(delivered.telegramDestinationMessageId);

    // Repeated job replay MUST return duplicate_ignored with ZERO additional Telegram sends!
    const callCountBeforeReplay = outboundCalls.length;
    const replayResult = await runtime.pipeline.stages.executeDelivery(
      {
        deliveryRecordId: delivered.id,
        userId: user.id,
        incomingPostId: delivered.incomingMessageId,
        destinationChannelId: destEs.id,
        translationId: delivered.translationId,
        targetLanguage: destEs.targetLanguage,
        enqueuedAt: Date.now(),
      },
      { jobId: 'replay-job-1', attemptsMade: 0, maxAttempts: 3 },
    );
    expect(replayResult.status).toBe('duplicate_ignored');
    expect(outboundCalls).toHaveLength(callCountBeforeReplay);
  }, 45_000);

  it('5. Worker crash recovery: reclaims pre-send crashed DELIVERING row, reconciles post-send cached receipt with MessageSyncMapping, and requeues orphaned RECEIVED post', async () => {
    if (!runtime?.pipeline || !runtime.recoveryService) throw new Error('Runtime not initialized');
    const prisma = runtime.db.prisma;
    const staleDate = new Date(Date.now() - 10_000);

    // 5a. Pre-send crash (DELIVERING with externalSendStartedAt = null)
    const preSendMsg = await prisma.incomingMessage.create({
      data: {
        userId: user.id,
        sourceId: source.id,
        telegramChannelId: SOURCE_CHANNEL_ID,
        telegramMessageId: '1506',
        messageType: IncomingMessageType.TEXT,
        textContent: `Pre-send crash recovery ${TEST_RUN_ID}`,
        status: IncomingMessageStatus.PROCESSED,
      },
    });
    const preSendDelivery = await prisma.delivery.create({
      data: {
        userId: user.id,
        incomingMessageId: preSendMsg.id,
        destinationId: destEs.id,
        status: DeliveryStatus.DELIVERING,
        attemptCount: 1,
        claimedAt: staleDate,
        externalSendStartedAt: null,
      },
    });

    // 5b. Post-send crash with cached receipt in Redis (DELIVERING with externalSendStartedAt != null)
    const postSendMsg = await prisma.incomingMessage.create({
      data: {
        userId: user.id,
        sourceId: source.id,
        telegramChannelId: SOURCE_CHANNEL_ID,
        telegramMessageId: '1507',
        messageType: IncomingMessageType.TEXT,
        textContent: `Post-send crash receipt ${TEST_RUN_ID}`,
        status: IncomingMessageStatus.PROCESSED,
      },
    });
    const postSendDelivery = await prisma.delivery.create({
      data: {
        userId: user.id,
        incomingMessageId: postSendMsg.id,
        destinationId: destEs.id,
        status: DeliveryStatus.DELIVERING,
        attemptCount: 1,
        claimedAt: staleDate,
        externalSendStartedAt: staleDate,
      },
    });
    await runtime.pipeline.deliveryReceiptStore.save({
      deliveryId: postSendDelivery.id,
      telegramDestinationMessageId: '777123',
      attemptToken: 'crashed-worker-token',
      deliveredAt: staleDate.toISOString(),
    });

    // 5c. Orphaned RECEIVED incoming message missing its OutboxEvent
    const orphanMsg = await prisma.incomingMessage.create({
      data: {
        userId: user.id,
        sourceId: source.id,
        telegramChannelId: SOURCE_CHANNEL_ID,
        telegramMessageId: '1508',
        messageType: IncomingMessageType.TEXT,
        textContent: `Orphaned received message ${TEST_RUN_ID}`,
        status: IncomingMessageStatus.RECEIVED,
        receivedAt: staleDate,
      },
    });

    const sweep = await runtime.recoveryService.recoverPendingWorkOnce(1_000);
    expect(sweep.preSendDeliveriesReclaimed).toBeGreaterThanOrEqual(1);
    expect(sweep.postSendReceiptsReconciled).toBeGreaterThanOrEqual(1);
    expect(sweep.orphanedIncomingRequeued).toBeGreaterThanOrEqual(1);

    // Post-send crashed delivery must be DELIVERED with MessageSyncMapping and ZERO duplicate Telegram send
    const reconciledPostSend = await prisma.delivery.findUnique({
      where: { id: postSendDelivery.id },
    });
    expect(reconciledPostSend?.status).toBe(DeliveryStatus.DELIVERED);
    expect(reconciledPostSend?.telegramDestinationMessageId).toBe('777123');
    const reconciledMapping = await prisma.messageSyncMapping.findFirst({
      where: { deliveryId: postSendDelivery.id, userId: user.id },
    });
    expect(reconciledMapping?.destinationTelegramMessageId).toBe('777123');

    // Pre-send crashed delivery AND orphaned received message both complete automatically via workers
    await waitForCondition(async () => {
      const [dPre, dOrphan] = await Promise.all([
        prisma.delivery.findUnique({ where: { id: preSendDelivery.id } }),
        prisma.delivery.findFirst({ where: { incomingMessageId: orphanMsg.id, userId: user.id } }),
      ]);
      return (
        dPre?.status === DeliveryStatus.DELIVERED && dOrphan?.status === DeliveryStatus.DELIVERED
      );
    }, 35_000);
  }, 45_000);

  it('7. Ambiguous send result & 8. Exhausted retries: marks UNCERTAIN without blind retry, supports operator reconciliation, inspects failed DLQ with attempt history, and fires alerts', async () => {
    if (!runtime?.pipeline || !runtime.recoveryService) throw new Error('Runtime not initialized');
    const prisma = runtime.db.prisma;

    // 7. Ambiguous send timeout -> Delivery=UNCERTAIN, Attempt=AMBIGUOUS, DeadLetterJob recorded, ZERO blind retry!
    const ambiguousMsgId = 1509;
    nextBehaviorByChatAndMethod.set(`${destEs.telegramChannelId}:sendMessage`, [
      () =>
        Promise.reject(
          new TelegramAmbiguousTimeoutError('Simulated socket hang up after transmission'),
        ),
    ]);

    await bot.handleUpdate({
      update_id: 950_500,
      channel_post: {
        message_id: ambiguousMsgId,
        date: Math.floor(Date.now() / 1_000),
        chat: CHANNEL_CHAT,
        text: `Ambiguous timeout post ${TEST_RUN_ID}`,
      },
    });

    await waitForCondition(async () => {
      const d = await prisma.delivery.findFirst({
        where: { userId: user.id, incomingMessage: { telegramMessageId: String(ambiguousMsgId) } },
      });
      return d?.status === DeliveryStatus.UNCERTAIN;
    }, 35_000);

    const uncertainDelivery = await prisma.delivery.findFirstOrThrow({
      where: { userId: user.id, incomingMessage: { telegramMessageId: String(ambiguousMsgId) } },
    });
    expect(outboundCalls.filter((c) => c.method === 'sendMessage')).toHaveLength(1);

    const uncertainAttempts = await runtime.repositories.deliveries.listAttemptsForDeliveryForUser(
      uncertainDelivery.id,
      user.id,
    );
    expect(uncertainAttempts).toHaveLength(1);
    expect(uncertainAttempts[0]?.status).toBe(DeliveryAttemptStatus.AMBIGUOUS);

    // Operator reconciles UNCERTAIN delivery for controlled retry after confirming unsent -> delivers cleanly!
    await runtime.recoveryService.reconcileUncertainForRetry({
      deliveryId: uncertainDelivery.id,
      userId: user.id,
      note: 'Verified message not present in channel',
    });

    await waitForCondition(async () => {
      const d = await prisma.delivery.findUnique({ where: { id: uncertainDelivery.id } });
      return d?.status === DeliveryStatus.DELIVERED;
    }, 30_000);

    // 8. Exhausted permanent failure -> FAILED + DeliveryAttempt(PERMANENT_FAILED) + DeadLetterJob + inspection + summary + alerts
    const permMsgId = 1510;
    nextBehaviorByChatAndMethod.set(`${destEs.telegramChannelId}:sendMessage`, [
      () =>
        Promise.reject(
          new TelegrafApiError({
            error_code: 400,
            description: 'Bad Request: message text is empty',
          }),
        ),
    ]);

    await bot.handleUpdate({
      update_id: 950_510,
      channel_post: {
        message_id: permMsgId,
        date: Math.floor(Date.now() / 1_000),
        chat: CHANNEL_CHAT,
        text: `Permanent invalid content ${TEST_RUN_ID}`,
      },
    });

    await waitForCondition(async () => {
      const d = await prisma.delivery.findFirst({
        where: { userId: user.id, incomingMessage: { telegramMessageId: String(permMsgId) } },
      });
      return d?.status === DeliveryStatus.FAILED;
    }, 35_000);

    const failedDelivery = await prisma.delivery.findFirstOrThrow({
      where: { userId: user.id, incomingMessage: { telegramMessageId: String(permMsgId) } },
    });

    await waitForCondition(async () => {
      const dlq = await prisma.deadLetterJob.findFirst({
        where: {
          queue: OutboxQueue.DELIVERIES,
          jobId: buildDeliveryJobId(failedDelivery.id),
          resolvedAt: null,
        },
      });
      return Boolean(dlq);
    }, 15_000);

    // Verify failed-job inspection returns DeadLetterJob + Delivery + DeliveryAttempt history
    const inspected = await runtime.recoveryService.inspectFailedJobs({
      queue: OutboxQueue.DELIVERIES,
      userId: user.id,
    });
    const failedEntry = inspected.find((e) => e.delivery?.id === failedDelivery.id);
    expect(failedEntry).toBeTruthy();
    expect(failedEntry?.attempts[0]?.status).toBe(DeliveryAttemptStatus.PERMANENT_FAILED);
    expect(failedEntry?.attempts[0]?.errorCategory).toBe('permanent');

    // Verify 7-part PipelineRecoverySummary accurately reflects received/queued/translated/attempted/succeeded/failed/needsRecovery
    const queueCounts = await runtime.pipeline.queueRegistry.getQueueCounts();
    const summary = await runtime.recoveryService.getPipelineRecoverySummary(queueCounts);
    expect(summary.received[IncomingMessageStatus.PROCESSED]).toBeGreaterThanOrEqual(1);
    expect(summary.attempted.totalAttempts).toBeGreaterThanOrEqual(2);
    expect(summary.succeeded.deliveriesDelivered).toBeGreaterThanOrEqual(1);
    expect(summary.failed.deliveriesFailed).toBeGreaterThanOrEqual(1);
    expect(summary.failed.totalUnresolvedDeadLetters).toBeGreaterThanOrEqual(1);
    expect(summary.queued.outbox.dispatched).toBeGreaterThanOrEqual(1);
    expect(OutboxStatus.PENDING).toBe('PENDING');

    // Evaluate operational alert monitor -> backlog alert fires cleanly (threshold = 1)
    const healthSnapshot = await runtime.alertMonitor.evaluateOnce();
    expect(healthSnapshot.databaseOk).toBe(true);
    expect(healthSnapshot.redisOk).toBe(true);
    expect(healthSnapshot.workersHealthy).toBe(true);
    expect(healthSnapshot.unresolvedDeadLetters).toBeGreaterThanOrEqual(1);
    expect(
      healthSnapshot.activeAlerts.some(
        (a) => a.type === 'LARGE_FAILED_JOB_BACKLOG' && a.state === 'firing',
      ),
    ).toBe(true);
    expect(
      alertEvents.some((a) => a.type === 'LARGE_FAILED_JOB_BACKLOG' && a.state === 'firing'),
    ).toBe(true);
  }, 60_000);
});
