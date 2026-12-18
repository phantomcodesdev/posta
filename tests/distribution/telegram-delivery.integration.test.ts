import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { Telegraf, TelegramError as TelegrafApiError } from 'telegraf';
import type { Update, UserFromGetMe } from 'telegraf/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeApplication, type RuntimeApplication } from '../../src/app.js';
import type { BotContext } from '../../src/bot/index.js';
import { createLogger } from '../../src/config/logger.js';
import {
  DeliveryStatus,
  DestinationStatus,
  IncomingMessageType,
  OutboxQueue,
  type Destination,
  type Source,
  type User,
} from '../../src/generated/prisma/client.js';
import { createOpenAITranslationProvider, type FetchLike } from '../../src/translation/index.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'] || 'redis://127.0.0.1:6379';
const TEST_RUN_ID = randomUUID().slice(0, 8);
const RUN_SEED = parseInt(TEST_RUN_ID, 16) % 100_000;
const QUEUE_PREFIX = `posta-p12-${TEST_RUN_ID}`;
const SESSION_PREFIX = `posta:test:p12:session:${TEST_RUN_ID}:`;
const MOCK_OPENAI_MODEL = `gpt-4o-mini-p12-${TEST_RUN_ID}`;

const USER_A_TG_ID = String(910_000_000 + RUN_SEED);
const USER_B_TG_ID = String(920_000_000 + RUN_SEED);
const SOURCE_CHANNEL_NUM = -1009100000000 - RUN_SEED;
const SOURCE_CHANNEL_ID = String(SOURCE_CHANNEL_NUM);

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 888_777_666,
  is_bot: true,
  first_name: 'Posta Delivery Test Bot',
  username: 'posta_p12_delivery_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

async function waitForCondition(
  check: () => Promise<boolean>,
  timeoutMs = 25_000,
  intervalMs = 100,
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

function makeTextChannelUpdate(updateId: number, messageId: number, text: string): Update {
  return {
    update_id: updateId,
    channel_post: {
      message_id: messageId,
      date: Math.floor(Date.now() / 1000),
      chat: {
        id: SOURCE_CHANNEL_NUM,
        type: 'channel',
        title: 'Phase 12 Source Wire',
      },
      text,
    },
  };
}

function makePhotoChannelUpdate(
  updateId: number,
  messageId: number,
  fileId: string,
  caption: string,
): Update {
  return {
    update_id: updateId,
    channel_post: {
      message_id: messageId,
      date: Math.floor(Date.now() / 1000),
      chat: {
        id: SOURCE_CHANNEL_NUM,
        type: 'channel',
        title: 'Phase 12 Source Wire',
      },
      photo: [
        {
          file_id: `${fileId}_small`,
          file_unique_id: `${fileId}_u_small`,
          width: 320,
          height: 240,
          file_size: 12_000,
        },
        {
          file_id: fileId,
          file_unique_id: `${fileId}_u_large`,
          width: 1280,
          height: 720,
          file_size: 84_000,
        },
      ],
      caption,
      has_media_spoiler: true,
    },
  };
}

interface CapturedOutboundCall {
  readonly method: string;
  readonly chatId: string;
  readonly payload: Record<string, unknown>;
}

describe('Phase 12: End-to-End Telegram Post Distribution & Delivery Engine (Neon + Redis + BullMQ)', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });

  let runtime: RuntimeApplication | undefined;
  let bot: Telegraf<BotContext>;
  let userA: User;
  let userB: User;
  let sourceA: Source;
  let destADe: Destination;
  let destAEs: Destination;
  let destBFr: Destination;
  const createdUserIds: string[] = [];

  let outboundMessageSeq = 10_000;
  let outboundCalls: CapturedOutboundCall[] = [];
  const nextBehaviorByChat = new Map<string, Array<() => Promise<unknown>>>();

  const mockOpenAiFetch: FetchLike = (_input, init) => {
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
          usage: { prompt_tokens: 80, completion_tokens: 45 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
  };

  const installTelegramSpies = (): void => {
    vi.spyOn(bot.telegram, 'getMe').mockResolvedValue(MOCK_BOT_INFO);
    vi.spyOn(bot.telegram, 'deleteWebhook').mockResolvedValue(true);

    vi.spyOn(bot.telegram, 'callApi').mockImplementation(((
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

      if (
        method === 'sendMessage' ||
        method === 'sendPhoto' ||
        method === 'sendVideo' ||
        method === 'sendDocument' ||
        method === 'sendAudio' ||
        method === 'sendAnimation' ||
        method === 'sendVoice'
      ) {
        const rawChatId = payload['chat_id'];
        const chatId =
          typeof rawChatId === 'string' || typeof rawChatId === 'number' ? String(rawChatId) : '';
        outboundCalls.push({ method, chatId, payload });

        const queue = nextBehaviorByChat.get(chatId);
        const override = queue?.shift();
        if (override) {
          return override();
        }

        const messageId = (outboundMessageSeq += 1);
        return Promise.resolve({
          message_id: messageId,
          date: Math.floor(Date.now() / 1000),
          chat: { id: Number(chatId), type: 'channel', title: 'Mock Dest' },
        });
      }

      return Promise.resolve(true);
    }) as typeof bot.telegram.callApi);
  };

  beforeAll(async () => {
    if (!DATABASE_URL) {
      throw new Error('DATABASE_URL must be configured in .env');
    }

    bot = new Telegraf<BotContext>('123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345');
    installTelegramSpies();

    const translationProvider = createOpenAITranslationProvider({
      apiKey: 'sk-test-phase12-integration-key-1234567890',
      model: MOCK_OPENAI_MODEL,
      fetchImpl: mockOpenAiFetch,
    });

    runtime = createRuntimeApplication({
      envSource: {
        NODE_ENV: 'test',
        DATABASE_URL,
        REDIS_URL,
        BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
        TELEGRAM_PER_CHAT_MIN_INTERVAL_MS: '150',
        TELEGRAM_GLOBAL_RATE_LIMIT_MAX: '25',
        TELEGRAM_GLOBAL_RATE_LIMIT_WINDOW_MS: '1000',
        TELEGRAM_SEND_TIMEOUT_MS: '5000',
      },
      logger,
      sessionKeyPrefix: SESSION_PREFIX,
      queuePrefix: QUEUE_PREFIX,
      outboxPollIntervalMs: 80,
      outboxReconcileIntervalMs: 60_000,
      staleDeliveryThresholdMs: 5_000,
      pipelineConcurrency: {
        incomingPosts: 4,
        userDistribution: 4,
        translations: 4,
        deliveries: 6,
      },
      translationProvider,
      botInstance: bot,
    });

    await runtime.start();

    userA = await runtime.repositories.users.upsertByTelegramUserId({
      telegramUserId: USER_A_TG_ID,
      firstName: 'DeliveryAlice',
    });
    userB = await runtime.repositories.users.upsertByTelegramUserId({
      telegramUserId: USER_B_TG_ID,
      firstName: 'DeliveryBob',
    });
    createdUserIds.push(userA.id, userB.id);

    // Both users register the SAME source channel independently.
    sourceA = await runtime.repositories.sources.registerActiveForUser({
      userId: userA.id,
      telegramChannelId: SOURCE_CHANNEL_ID,
      title: 'Phase 12 Source Wire',
      verifiedAt: new Date(),
    });
    await runtime.repositories.sources.registerActiveForUser({
      userId: userB.id,
      telegramChannelId: SOURCE_CHANNEL_ID,
      title: 'Phase 12 Source Wire',
      verifiedAt: new Date(),
    });

    destADe = await runtime.repositories.destinations.createForUser({
      userId: userA.id,
      telegramChannelId: String(-1009110000000 - RUN_SEED),
      title: 'Alice DE Channel',
      targetLanguage: 'de',
      botCanPost: true,
      lastVerifiedAt: new Date(),
    });
    destAEs = await runtime.repositories.destinations.createForUser({
      userId: userA.id,
      telegramChannelId: String(-1009120000000 - RUN_SEED),
      title: 'Alice ES Channel',
      targetLanguage: 'es',
      botCanPost: true,
      lastVerifiedAt: new Date(),
    });
    destBFr = await runtime.repositories.destinations.createForUser({
      userId: userB.id,
      telegramChannelId: String(-1009210000000 - RUN_SEED),
      title: 'Bob FR Channel',
      targetLanguage: 'fr',
      botCanPost: true,
      lastVerifiedAt: new Date(),
    });
  }, 30_000);

  beforeEach(() => {
    outboundCalls = [];
    nextBehaviorByChat.clear();
    installTelegramSpies();
  });

  afterAll(async () => {
    if (runtime) {
      try {
        await runtime.stop('phase12-tests-complete');
      } finally {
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
        await cleanupApp.db.ping();
        if (createdUserIds.length > 0) {
          await cleanupApp.db.prisma.outboxEvent.deleteMany({
            where: { userId: { in: createdUserIds } },
          });
          await cleanupApp.db.prisma.deadLetterJob.deleteMany({
            where: { userId: { in: createdUserIds } },
          });
          await cleanupApp.db.prisma.translation.deleteMany({
            where: { provider: { contains: TEST_RUN_ID.toLowerCase() } },
          });
          await cleanupApp.db.prisma.user.deleteMany({
            where: { id: { in: createdUserIds } },
          });
        }
        await cleanupApp.db.disconnect();
        await cleanupApp.redis.close();
      }
    }
    vi.restoreAllMocks();
  }, 30_000);

  it('delivers translated text posts to isolated user destinations and persists destination message IDs', async () => {
    const app = runtime;
    if (!app) throw new Error('Runtime not initialized');

    const textMsgId = String(500_000 + RUN_SEED);
    const update1 = makeTextChannelUpdate(
      600_000 + RUN_SEED,
      Number(textMsgId),
      'Markets <up> & CPI steady at 2.1% 🚀',
    );
    const ingest1 = await app.sourcePostIngestionService.handleChannelUpdate(update1);
    expect(ingest1.status).toBe('accepted');

    await waitForCondition(
      async () => {
        const deliveries = await app.db.prisma.delivery.findMany({
          where: {
            userId: { in: [userA.id, userB.id] },
            incomingMessage: { telegramMessageId: textMsgId },
          },
        });
        return (
          deliveries.length === 3 && deliveries.every((d) => d.status === DeliveryStatus.DELIVERED)
        );
      },
      30_000,
      100,
      async () => {
        const [incomings, deliveries, outbox, dlq, translations] = await Promise.all([
          app.db.prisma.incomingMessage.findMany({
            where: { userId: { in: [userA.id, userB.id] } },
          }),
          app.db.prisma.delivery.findMany({ where: { userId: { in: [userA.id, userB.id] } } }),
          app.db.prisma.outboxEvent.findMany({ where: { userId: { in: [userA.id, userB.id] } } }),
          app.db.prisma.deadLetterJob.findMany({ where: { userId: { in: [userA.id, userB.id] } } }),
          app.db.prisma.translation.findMany({
            where: { provider: { contains: TEST_RUN_ID.toLowerCase() } },
          }),
        ]);
        return JSON.stringify({
          incomings: incomings.map((i) => ({ id: i.id, status: i.status })),
          translations: translations.map((t) => ({
            id: t.id,
            lang: t.targetLanguage,
            status: t.status,
            err: t.errorMessage,
          })),
          deliveries: deliveries.map((d) => ({
            id: d.id,
            status: d.status,
            attempts: d.attemptCount,
            err: d.lastError,
          })),
          outbox: outbox.map((o) => ({ q: o.queue, status: o.status, err: o.lastError })),
          dlq: dlq.map((j) => ({ q: j.queue, code: j.errorCode, msg: j.errorMessage })),
          outboundCalls: outboundCalls.length,
        });
      },
    );

    const textDeliveries = await app.db.prisma.delivery.findMany({
      where: {
        userId: { in: [userA.id, userB.id] },
        incomingMessage: { telegramMessageId: textMsgId },
      },
    });
    expect(textDeliveries).toHaveLength(3);
    for (const deliv of textDeliveries) {
      expect(deliv.telegramDestinationMessageId).toMatch(/^\d+$/);
      expect(deliv.deliveredAt).toBeInstanceOf(Date);
      expect(deliv.deliveryDurationMs).toBeGreaterThanOrEqual(0);
    }

    // Strict user isolation & HTML escaping verification.
    const sendMsgCalls = outboundCalls.filter((c) => c.method === 'sendMessage');
    expect(sendMsgCalls).toHaveLength(3);
    const sentToADe = sendMsgCalls.find((c) => c.chatId === destADe.telegramChannelId);
    const sentToAEs = sendMsgCalls.find((c) => c.chatId === destAEs.telegramChannelId);
    const sentToBFr = sendMsgCalls.find((c) => c.chatId === destBFr.telegramChannelId);

    expect(sentToADe?.payload['text']).toBe('[de] Markets &lt;up&gt; &amp; CPI steady at 2.1% 🚀');
    expect(sentToAEs?.payload['text']).toBe('[es] Markets &lt;up&gt; &amp; CPI steady at 2.1% 🚀');
    expect(sentToBFr?.payload['text']).toBe('[fr] Markets &lt;up&gt; &amp; CPI steady at 2.1% 🚀');
    expect(sentToADe?.payload['parse_mode']).toBe('HTML');
  }, 40_000);

  it('delivers native media posts reusing Telegram file_id directly with spoiler and bot-id tracking', async () => {
    const app = runtime;
    if (!app) throw new Error('Runtime not initialized');

    const photoMsgId = String(500_010 + RUN_SEED);
    const photoUpdate = makePhotoChannelUpdate(
      600_010 + RUN_SEED,
      Number(photoMsgId),
      'AgACAgIAAxkBAAI_p12_photo_file_id',
      'Weekly chart snapshot',
    );
    await app.sourcePostIngestionService.handleChannelUpdate(photoUpdate);

    await waitForCondition(async () => {
      const deliveries = await app.db.prisma.delivery.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          incomingMessage: { telegramMessageId: photoMsgId },
        },
      });
      return (
        deliveries.length === 3 && deliveries.every((d) => d.status === DeliveryStatus.DELIVERED)
      );
    }, 30_000);

    const photoCalls = outboundCalls.filter((c) => c.method === 'sendPhoto');
    expect(photoCalls).toHaveLength(3);
    for (const call of photoCalls) {
      expect(call.payload['photo']).toBe('AgACAgIAAxkBAAI_p12_photo_file_id');
      expect(call.payload['has_spoiler']).toBe(true);
      expect(call.payload['parse_mode']).toBe('HTML');
    }
    const photoToBFr = photoCalls.find((c) => c.chatId === destBFr.telegramChannelId);
    expect(photoToBFr?.payload['caption']).toBe('[fr] Weekly chart snapshot');

    // Verify receivedByBotId was recorded durably during ingestion.
    const storedIncoming = await app.db.prisma.incomingMessage.findFirst({
      where: { userId: userA.id, telegramMessageId: photoMsgId },
    });
    expect((storedIncoming?.payloadJson as Record<string, unknown>)['receivedByBotId']).toBe(
      String(MOCK_BOT_INFO.id),
    );
  }, 40_000);

  it('handles Telegram 429 retry_after rescheduling and temporary 503 retries automatically', async () => {
    const app = runtime;
    if (!app) throw new Error('Runtime not initialized');

    nextBehaviorByChat.set(destAEs.telegramChannelId, [
      () =>
        Promise.reject(
          new TelegrafApiError({
            error_code: 429,
            description: 'Too Many Requests: retry after 1',
            parameters: { retry_after: 1 },
          }),
        ),
    ]);
    nextBehaviorByChat.set(destADe.telegramChannelId, [
      () =>
        Promise.reject(
          new TelegrafApiError({
            error_code: 503,
            description: 'Service Unavailable',
          }),
        ),
    ]);

    const msgId = String(500_020 + RUN_SEED);
    await app.sourcePostIngestionService.handleChannelUpdate(
      makeTextChannelUpdate(
        600_020 + RUN_SEED,
        Number(msgId),
        'Rate limit and temporary error recovery test',
      ),
    );

    await waitForCondition(async () => {
      const deliveries = await app.db.prisma.delivery.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          incomingMessage: { telegramMessageId: msgId },
        },
      });
      return (
        deliveries.length === 3 && deliveries.every((d) => d.status === DeliveryStatus.DELIVERED)
      );
    }, 25_000);

    const esCalls = outboundCalls.filter(
      (c) => c.method === 'sendMessage' && c.chatId === destAEs.telegramChannelId,
    );
    const deCalls = outboundCalls.filter(
      (c) => c.method === 'sendMessage' && c.chatId === destADe.telegramChannelId,
    );
    expect(esCalls.length).toBeGreaterThanOrEqual(2);
    expect(deCalls.length).toBeGreaterThanOrEqual(2);
  }, 45_000);

  it('stops permanently on 403 bot-kicked errors, marks only that user destination PERMISSION_ERROR, and leaves other users unaffected', async () => {
    const app = runtime;
    if (!app) throw new Error('Runtime not initialized');

    nextBehaviorByChat.set(destADe.telegramChannelId, [
      () =>
        Promise.reject(
          new TelegrafApiError({
            error_code: 403,
            description: 'Forbidden: bot was kicked from the channel chat',
          }),
        ),
    ]);

    const msgId = String(500_030 + RUN_SEED);
    await app.sourcePostIngestionService.handleChannelUpdate(
      makeTextChannelUpdate(600_030 + RUN_SEED, Number(msgId), 'Permanent 403 isolation test'),
    );

    await waitForCondition(async () => {
      const deliveries = await app.db.prisma.delivery.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          incomingMessage: { telegramMessageId: msgId },
        },
      });
      const byDest = new Map(deliveries.map((d) => [d.destinationId, d]));
      return (
        byDest.get(destADe.id)?.status === DeliveryStatus.FAILED &&
        byDest.get(destAEs.id)?.status === DeliveryStatus.DELIVERED &&
        byDest.get(destBFr.id)?.status === DeliveryStatus.DELIVERED
      );
    });

    const failedDeliv = await app.db.prisma.delivery.findFirst({
      where: {
        userId: userA.id,
        destinationId: destADe.id,
        incomingMessage: { telegramMessageId: msgId },
      },
    });
    // Zero wasted retries on permanent 403!
    expect(failedDeliv?.attemptCount).toBe(1);

    // Tenant-scoped permission revocation: ONLY destADe becomes PERMISSION_ERROR!
    const refreshedADe = await app.repositories.destinations.findByIdForUser(destADe.id, userA.id);
    const refreshedAEs = await app.repositories.destinations.findByIdForUser(destAEs.id, userA.id);
    const refreshedBFr = await app.repositories.destinations.findByIdForUser(destBFr.id, userB.id);
    expect(refreshedADe?.status).toBe(DestinationStatus.PERMISSION_ERROR);
    expect(refreshedADe?.botCanPost).toBe(false);
    expect(refreshedAEs?.status).toBe(DestinationStatus.ACTIVE);
    expect(refreshedBFr?.status).toBe(DestinationStatus.ACTIVE);

    // Dead-letter job durably recorded for the failed delivery.
    await waitForCondition(async () => {
      const dlq = await app.db.prisma.deadLetterJob.findFirst({
        where: {
          queue: OutboxQueue.DELIVERIES,
          aggregateId: failedDeliv?.id ?? '',
        },
      });
      return dlq !== null;
    });

    // Restore destADe for subsequent tests.
    await app.repositories.destinations.updateStatusForUser(
      destADe.id,
      userA.id,
      DestinationStatus.ACTIVE,
      true,
    );
  }, 30_000);

  it('marks ambiguous mid-flight timeouts UNCERTAIN without blindly retrying to avoid duplicate channel broadcasts', async () => {
    const app = runtime;
    if (!app) throw new Error('Runtime not initialized');

    nextBehaviorByChat.set(destBFr.telegramChannelId, [
      () => Promise.reject(Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' })),
    ]);

    const msgId = String(500_040 + RUN_SEED);
    await app.sourcePostIngestionService.handleChannelUpdate(
      makeTextChannelUpdate(600_040 + RUN_SEED, Number(msgId), 'Ambiguous timeout safety test'),
    );

    await waitForCondition(async () => {
      const deliveries = await app.db.prisma.delivery.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          incomingMessage: { telegramMessageId: msgId },
        },
      });
      const byDest = new Map(deliveries.map((d) => [d.destinationId, d]));
      return (
        byDest.get(destADe.id)?.status === DeliveryStatus.DELIVERED &&
        byDest.get(destAEs.id)?.status === DeliveryStatus.DELIVERED &&
        byDest.get(destBFr.id)?.status === DeliveryStatus.UNCERTAIN
      );
    });

    const uncertainDeliv = await app.db.prisma.delivery.findFirst({
      where: {
        userId: userB.id,
        destinationId: destBFr.id,
        incomingMessage: { telegramMessageId: msgId },
      },
    });
    expect(uncertainDeliv?.attemptCount).toBe(1);

    const bFrCalls = outboundCalls.filter(
      (c) => c.method === 'sendMessage' && c.chatId === destBFr.telegramChannelId,
    );
    expect(bFrCalls).toHaveLength(1);

    const dlq = await app.db.prisma.deadLetterJob.findFirst({
      where: {
        queue: OutboxQueue.DELIVERIES,
        aggregateId: uncertainDeliv?.id ?? '',
        errorCode: 'TELEGRAM_AMBIGUOUS_TIMEOUT',
      },
    });
    expect(dlq).not.toBeNull();
  }, 30_000);

  it('ignores duplicate delivery executions cleanly and cancels pending deliveries when a destination is paused', async () => {
    const app = runtime;
    const pipeline = app?.pipeline;
    if (!app || !pipeline) throw new Error('Runtime/pipeline not initialized');

    // 1. Duplicate delivery guard on an already-DELIVERED record.
    const existingDelivered = await app.db.prisma.delivery.findFirst({
      where: { userId: userA.id, status: DeliveryStatus.DELIVERED },
    });
    if (!existingDelivered) throw new Error('Expected a DELIVERED record from prior test');

    outboundCalls = [];
    const dupResult = await pipeline.stages.executeDelivery(
      {
        deliveryRecordId: existingDelivered.id,
        userId: existingDelivered.userId,
        incomingPostId: existingDelivered.incomingMessageId,
        destinationChannelId: existingDelivered.destinationId,
        translationId: existingDelivered.translationId,
        targetLanguage: 'de',
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 0, maxAttempts: 5 },
    );
    expect(dupResult.status).toBe('duplicate_ignored');
    expect(outboundCalls).toHaveLength(0);

    // 2. Pausing a destination cancels its pending deliveries and prevents outbound sending.
    const incoming = await app.db.prisma.incomingMessage.create({
      data: {
        userId: userA.id,
        sourceId: sourceA.id,
        telegramChannelId: SOURCE_CHANNEL_ID,
        telegramMessageId: String(500_050 + RUN_SEED),
        telegramUpdateId: String(600_050 + RUN_SEED),
        messageType: IncomingMessageType.TEXT,
        textContent: 'Should be cancelled on pause',
        payloadJson: {},
      },
    });
    const pendingDeliv = await app.repositories.deliveries.createForUser({
      userId: userA.id,
      incomingMessageId: incoming.id,
      destinationId: destAEs.id,
      status: DeliveryStatus.PENDING,
    });

    await app.destinationService.pauseDestination(destAEs.id, userA.id);

    const cancelledRow = await app.repositories.deliveries.findByIdForUser(
      pendingDeliv.id,
      userA.id,
    );
    expect(cancelledRow?.status).toBe(DeliveryStatus.CANCELLED);

    const execResult = await pipeline.stages.executeDelivery(
      {
        deliveryRecordId: pendingDeliv.id,
        userId: userA.id,
        incomingPostId: incoming.id,
        destinationChannelId: destAEs.id,
        translationId: null,
        targetLanguage: 'es',
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 0, maxAttempts: 5 },
    );
    expect(execResult.status).toBe('cancelled');
    expect(outboundCalls).toHaveLength(0);
  }, 20_000);
});
