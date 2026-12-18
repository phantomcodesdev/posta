import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { Telegraf, Telegram } from 'telegraf';
import type { Update, UserFromGetMe } from 'telegraf/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeApplication, type RuntimeApplication } from '../../src/app.js';
import type { BotContext } from '../../src/bot/index.js';
import { createLogger } from '../../src/config/logger.js';
import {
  DeliveryStatus,
  OutboxQueue,
  TranslationStatus,
  type Destination,
  type Source,
  type User,
} from '../../src/generated/prisma/client.js';
import {
  createOpenAITranslationProvider,
  createTranslationService,
  type FetchLike,
} from '../../src/translation/index.js';
import {
  createPipelineStageService,
  type DeliveryExecutionRequest,
} from '../../src/services/distribution/pipeline-stages.service.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'] || 'redis://127.0.0.1:6379';
const TEST_RUN_ID = randomUUID().slice(0, 8);
const RUN_SEED = parseInt(TEST_RUN_ID, 16) % 100_000;
const QUEUE_PREFIX = `posta-p11-${TEST_RUN_ID}`;
const SESSION_PREFIX = `posta:test:p11:session:${TEST_RUN_ID}:`;
const MOCK_OPENAI_MODEL = `gpt-4o-mini-p11-${TEST_RUN_ID}`;
const PROVIDER_IDENTIFIER = `openai:${MOCK_OPENAI_MODEL.toLowerCase()}`;

const USER_A_TG_ID = String(810_000_000 + RUN_SEED);
const USER_B_TG_ID = String(820_000_000 + RUN_SEED);
const SOURCE_CHANNEL_NUM = -1008100000000 - RUN_SEED;
const SOURCE_CHANNEL_ID = String(SOURCE_CHANNEL_NUM);

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 999_888_777,
  is_bot: true,
  first_name: 'Posta Distribution Bot',
  username: 'posta_dist_p11_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

async function waitForCondition(
  check: () => Promise<boolean>,
  timeoutMs = 25_000,
  intervalMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Condition not satisfied within ${timeoutMs}ms`);
}

function makeChannelUpdate(updateId: number, messageId: number, text: string): Update {
  return {
    update_id: updateId,
    channel_post: {
      message_id: messageId,
      date: Math.floor(Date.now() / 1000),
      chat: {
        id: SOURCE_CHANNEL_NUM,
        type: 'channel',
        title: 'Global Trading Wire',
      },
      text,
    },
  };
}

describe('Phase 11: Real TranslationService + BullMQ + Neon integration (mocked provider HTTP)', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });

  let runtime: RuntimeApplication | undefined;
  let bot: Telegraf<BotContext>;
  let userA: User;
  let userB: User;
  const createdUserIds: string[] = [];
  let sourceA: Source;
  let destADe: Destination;

  let httpCallLog: Array<{ readonly targetPrompt: string; readonly userContent: string }> = [];
  let failOnceWith429 = false;
  let deliveredPayloads: Array<{
    readonly destinationId: string;
    readonly translatedContent: string | null;
  }> = [];

  const mockOpenAiFetch: FetchLike = (_input, init) => {
    const rawBody = typeof init?.body === 'string' ? init.body : '';
    const parsed = JSON.parse(rawBody) as {
      messages: Array<{ role: string; content: string }>;
    };
    const systemPrompt = parsed.messages[0]?.content ?? '';
    const userContent = parsed.messages[1]?.content ?? '';
    httpCallLog.push({ targetPrompt: systemPrompt, userContent });

    if (failOnceWith429) {
      failOnceWith429 = false;
      return Promise.resolve(
        new Response(JSON.stringify({ error: { message: 'Too Many Requests' } }), {
          status: 429,
          headers: { 'retry-after': '1' },
        }),
      );
    }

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
          usage: { prompt_tokens: 90, completion_tokens: 55 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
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

    const provider = createOpenAITranslationProvider({
      apiKey: 'sk-test-phase11-integration-key-1234567890',
      model: MOCK_OPENAI_MODEL,
      fetchImpl: mockOpenAiFetch,
    });

    runtime = createRuntimeApplication({
      envSource: {
        NODE_ENV: 'test',
        DATABASE_URL,
        REDIS_URL,
        BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
        TRANSLATION_PROVIDER: 'openai',
        TRANSLATION_FAILURE_POLICY: 'retry',
      },
      logger,
      sessionKeyPrefix: SESSION_PREFIX,
      queuePrefix: QUEUE_PREFIX,
      outboxPollIntervalMs: 80,
      outboxReconcileIntervalMs: 60_000,
      translationProvider: provider,
      deliveryExecutor: {
        deliver(req: DeliveryExecutionRequest) {
          deliveredPayloads.push({
            destinationId: req.destination.id,
            translatedContent: req.translation?.translatedContent ?? null,
          });
          return Promise.resolve({
            telegramDestinationMessageId: String(900_000 + deliveredPayloads.length),
          });
        },
      },
      botInstance: bot,
    });

    await runtime.start();

    userA = await runtime.repositories.users.upsertByTelegramUserId({
      telegramUserId: USER_A_TG_ID,
      firstName: 'TraderAlice',
    });
    userB = await runtime.repositories.users.upsertByTelegramUserId({
      telegramUserId: USER_B_TG_ID,
      firstName: 'TraderBob',
    });
    createdUserIds.push(userA.id, userB.id);

    sourceA = await runtime.repositories.sources.registerActiveForUser({
      userId: userA.id,
      telegramChannelId: SOURCE_CHANNEL_ID,
      title: 'Global Trading Wire',
    });
    await runtime.repositories.sources.registerActiveForUser({
      userId: userB.id,
      telegramChannelId: SOURCE_CHANNEL_ID,
      title: 'Global Trading Wire',
    });

    // 4 destinations requesting Portuguese ('pt') across 2 users + 1 German ('de') + 1 Spanish ('es')
    await runtime.repositories.destinations.createForUser({
      userId: userA.id,
      telegramChannelId: String(SOURCE_CHANNEL_NUM - 1),
      title: 'Alice PT 1',
      targetLanguage: 'pt',
      botCanPost: true,
    });
    await runtime.repositories.destinations.createForUser({
      userId: userA.id,
      telegramChannelId: String(SOURCE_CHANNEL_NUM - 2),
      title: 'Alice PT 2',
      targetLanguage: 'pt',
      botCanPost: true,
    });
    destADe = await runtime.repositories.destinations.createForUser({
      userId: userA.id,
      telegramChannelId: String(SOURCE_CHANNEL_NUM - 3),
      title: 'Alice DE',
      targetLanguage: 'de',
      botCanPost: true,
    });
    await runtime.repositories.destinations.createForUser({
      userId: userB.id,
      telegramChannelId: String(SOURCE_CHANNEL_NUM - 4),
      title: 'Bob PT 3',
      targetLanguage: 'pt',
      botCanPost: true,
    });
    await runtime.repositories.destinations.createForUser({
      userId: userB.id,
      telegramChannelId: String(SOURCE_CHANNEL_NUM - 5),
      title: 'Bob PT 4',
      targetLanguage: 'pt',
      botCanPost: true,
    });
    await runtime.repositories.destinations.createForUser({
      userId: userB.id,
      telegramChannelId: String(SOURCE_CHANNEL_NUM - 6),
      title: 'Bob ES',
      targetLanguage: 'es',
      botCanPost: true,
    });
  }, 30_000);

  beforeEach(() => {
    installTelegramSpies();
    httpCallLog = [];
    failOnceWith429 = false;
    deliveredPayloads = [];
  });

  afterAll(async () => {
    if (runtime) {
      await runtime.stop('phase11-test-complete');

      const cleanupApp = createRuntimeApplication({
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
        await cleanupApp.db.prisma.outboxEvent.deleteMany({
          where: {
            OR: [
              ...(createdUserIds.length > 0 ? [{ userId: { in: createdUserIds } }] : []),
              {
                queue: OutboxQueue.TRANSLATIONS,
                payloadJson: { path: ['provider'], equals: PROVIDER_IDENTIFIER },
              },
            ],
          },
        });
        await cleanupApp.db.prisma.deadLetterJob.deleteMany({
          where: {
            OR: [
              ...(createdUserIds.length > 0 ? [{ userId: { in: createdUserIds } }] : []),
              {
                queue: OutboxQueue.TRANSLATIONS,
                payloadJson: { path: ['provider'], equals: PROVIDER_IDENTIFIER },
              },
            ],
          },
        });
        await cleanupApp.db.prisma.translation.deleteMany({
          where: { provider: PROVIDER_IDENTIFIER },
        });
        await cleanupApp.db.prisma.user.deleteMany({
          where: { telegramUserId: { in: [USER_A_TG_ID, USER_B_TG_ID] } },
        });

        const redis = cleanupApp.redis.getQueueConnection();
        const keys = await redis.keys(`${QUEUE_PREFIX}*`);
        if (keys.length > 0) {
          await redis.del(...keys);
        }
      } finally {
        await cleanupApp.db.disconnect();
        await cleanupApp.redis.close();
      }
    }
  }, 30_000);

  it('translates once per unique language across 6 destinations (4 PT + 1 DE + 1 ES), preserves links/@mentions, persists history, and handles 429 retries', async () => {
    const app = runtime;
    const pipeline = app?.pipeline;
    if (!app || !pipeline) {
      throw new Error('Runtime pipeline not initialized');
    }

    // Trigger one 429 rate-limit retry to verify bounded retry recovery through BullMQ.
    failOnceWith429 = true;

    const sourcePost = `📈 BTC/USDT Long above $65,400!\nSL: $63,900 | TP: $69,000\nReport: https://signals.example.com/btc?run=${TEST_RUN_ID}\nChannel: @wire_official #BTC`;
    await bot.handleUpdate(makeChannelUpdate(500_001, 5001, sourcePost));

    await waitForCondition(async () => {
      const deliveries = await app.db.prisma.delivery.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          incomingMessage: { telegramMessageId: '5001' },
        },
      });
      return (
        deliveries.length === 6 && deliveries.every((d) => d.status === DeliveryStatus.DELIVERED)
      );
    }, 28_000);

    // 4 PT destinations + 1 DE + 1 ES = strictly 3 unique language translations (+1 failed 429 attempt = 4 HTTP calls total).
    expect(httpCallLog.length).toBe(4);

    // Verify protected tokens were sent as placeholders to OpenAI and restored cleanly in delivered output!
    expect(
      httpCallLog.every((call) => !call.userContent.includes('https://signals.example.com')),
    ).toBe(true);
    expect(httpCallLog.every((call) => !call.userContent.includes('@wire_official'))).toBe(true);
    expect(deliveredPayloads).toHaveLength(6);
    for (const payload of deliveredPayloads) {
      expect(payload.translatedContent).toContain(
        `https://signals.example.com/btc?run=${TEST_RUN_ID}`,
      );
      expect(payload.translatedContent).toContain('@wire_official');
      expect(payload.translatedContent).toContain('#BTC');
      expect(payload.translatedContent).toContain('📈 BTC/USDT');
      expect(payload.translatedContent).toContain('\n');
    }

    // Verify durable translation history records in Neon PostgreSQL
    const history = await app.db.prisma.translation.findMany({
      where: { provider: PROVIDER_IDENTIFIER },
    });
    expect(history).toHaveLength(3);
    expect(history.every((row) => row.status === TranslationStatus.COMPLETED)).toBe(true);
    expect(history.every((row) => row.sourceIncomingMessageId !== null)).toBe(true);
    expect(history.every((row) => typeof row.durationMs === 'number')).toBe(true);

    // Verify operational metrics snapshot tracks queue wait, provider calls, and failure rate.
    const snapshot = await pipeline.getOperationalSnapshot();
    expect(snapshot.translationMetrics?.providerCalls).toBeGreaterThanOrEqual(4);
    expect(snapshot.translationMetrics?.providerFailures).toBeGreaterThanOrEqual(1);
    expect(snapshot.translationMetrics?.averageQueueWaitMs).toBeGreaterThanOrEqual(0);
  }, 35_000);

  it('bypasses provider API for same-language Spanish posts and honors configurable skip & hold failure policies', async () => {
    const app = runtime;
    const pipeline = app?.pipeline;
    if (!app || !pipeline) {
      throw new Error('Runtime pipeline not initialized');
    }

    // 1. Publish a Spanish post -> Bob's ES destination must bypass OpenAI API (sameLanguageBypass = true),
    // while PT and DE destinations call OpenAI (strictly 2 HTTP calls, NOT 3!).
    const spanishPost = `El mercado está hoy más fuerte con este nuevo precio sobre la resistencia y también más volumen ${TEST_RUN_ID}`;
    await bot.handleUpdate(makeChannelUpdate(500_002, 5002, spanishPost));

    await waitForCondition(async () => {
      const deliveries = await app.db.prisma.delivery.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          incomingMessage: { telegramMessageId: '5002' },
        },
      });
      return (
        deliveries.length === 6 && deliveries.every((d) => d.status === DeliveryStatus.DELIVERED)
      );
    }, 25_000);

    // Strictly 2 external provider calls (PT + DE); ES bypassed!
    expect(httpCallLog).toHaveLength(2);
    const spanishTranslation = await app.db.prisma.translation.findFirst({
      where: {
        provider: PROVIDER_IDENTIFIER,
        targetLanguage: 'es',
        translatedContent: spanishPost,
      },
    });
    expect(spanishTranslation?.sameLanguageBypass).toBe(true);
    expect(spanishTranslation?.status).toBe(TranslationStatus.COMPLETED);

    // 2. Verify configurable 'skip' failure policy: marks Translation FAILED and skips waiting deliveries
    // instead of ever sending broken/untranslated content!
    const failingService = createTranslationService({
      provider: createOpenAITranslationProvider({
        apiKey: 'sk-test-phase11-skip-key-1234567890',
        model: MOCK_OPENAI_MODEL,
        fetchImpl: () => Promise.resolve(new Response('Upstream down', { status: 503 })),
      }),
      logger,
    });

    const skipStages = createPipelineStageService({
      prisma: app.db.prisma,
      repositories: app.repositories,
      deliveryReceiptStore: pipeline.deliveryReceiptStore,
      logger,
      translationExecutor: failingService,
      translationFailurePolicy: 'skip',
    });

    const skipIncoming = await app.db.prisma.incomingMessage.create({
      data: {
        userId: userA.id,
        sourceId: sourceA.id,
        telegramChannelId: SOURCE_CHANNEL_ID,
        telegramMessageId: '5003',
        messageType: 'TEXT',
        textContent: `Policy skip test ${TEST_RUN_ID}`,
        contentFingerprint: `fp-skip-${TEST_RUN_ID}`,
      },
    });
    const skipTranslation = await app.db.prisma.translation.create({
      data: {
        sourceIncomingMessageId: skipIncoming.id,
        contentFingerprint: `fp-skip-${TEST_RUN_ID}`,
        configFingerprint: 'default',
        targetLanguage: 'de',
        provider: PROVIDER_IDENTIFIER,
        status: TranslationStatus.PENDING,
      },
    });
    const skipDelivery = await app.repositories.deliveries.createForUser({
      userId: userA.id,
      incomingMessageId: skipIncoming.id,
      destinationId: destADe.id,
      translationId: skipTranslation.id,
      status: DeliveryStatus.PENDING,
    });

    const skipResult = await skipStages.executeTranslation({
      translationId: skipTranslation.id,
      incomingPostId: skipIncoming.id,
      targetLanguage: 'de',
      profileHash: 'default',
      provider: PROVIDER_IDENTIFIER,
      enqueuedAt: Date.now(),
    });
    expect(skipResult.deliveriesQueued).toBe(0);

    const updatedSkipTr = await app.repositories.translations.findById(skipTranslation.id);
    const updatedSkipDeliv = await app.repositories.deliveries.findByIdForUser(
      skipDelivery.id,
      userA.id,
    );
    expect(updatedSkipTr?.status).toBe(TranslationStatus.FAILED);
    expect(updatedSkipTr?.errorCode).toBe('TRANSLATION_PROVIDER_OUTAGE');
    expect(updatedSkipDeliv?.status).toBe(DeliveryStatus.SKIPPED);

    // 3. Verify configurable 'hold' failure policy: marks Translation FAILED, holds Delivery in PENDING!
    const holdStages = createPipelineStageService({
      prisma: app.db.prisma,
      repositories: app.repositories,
      deliveryReceiptStore: pipeline.deliveryReceiptStore,
      logger,
      translationExecutor: failingService,
      translationFailurePolicy: 'hold',
    });

    const holdIncoming = await app.db.prisma.incomingMessage.create({
      data: {
        userId: userA.id,
        sourceId: sourceA.id,
        telegramChannelId: SOURCE_CHANNEL_ID,
        telegramMessageId: '5004',
        messageType: 'TEXT',
        textContent: `Policy hold test ${TEST_RUN_ID}`,
        contentFingerprint: `fp-hold-${TEST_RUN_ID}`,
      },
    });
    const holdTranslation = await app.db.prisma.translation.create({
      data: {
        sourceIncomingMessageId: holdIncoming.id,
        contentFingerprint: `fp-hold-${TEST_RUN_ID}`,
        configFingerprint: 'default',
        targetLanguage: 'de',
        provider: PROVIDER_IDENTIFIER,
        status: TranslationStatus.PENDING,
      },
    });
    const holdDelivery = await app.repositories.deliveries.createForUser({
      userId: userA.id,
      incomingMessageId: holdIncoming.id,
      destinationId: destADe.id,
      translationId: holdTranslation.id,
      status: DeliveryStatus.PENDING,
    });

    await expect(
      holdStages.executeTranslation({
        translationId: holdTranslation.id,
        incomingPostId: holdIncoming.id,
        targetLanguage: 'de',
        profileHash: 'default',
        provider: PROVIDER_IDENTIFIER,
        enqueuedAt: Date.now(),
      }),
    ).rejects.toThrow('Translation held for review');

    const updatedHoldTr = await app.repositories.translations.findById(holdTranslation.id);
    const updatedHoldDeliv = await app.repositories.deliveries.findByIdForUser(
      holdDelivery.id,
      userA.id,
    );
    expect(updatedHoldTr?.status).toBe(TranslationStatus.FAILED);
    expect(updatedHoldTr?.errorCode).toBe('TRANSLATION_PROVIDER_OUTAGE');
    expect(updatedHoldDeliv?.status).toBe(DeliveryStatus.PENDING);
  }, 35_000);
});
