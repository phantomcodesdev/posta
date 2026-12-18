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
  EditSyncStatus,
  OutboxQueue,
  type Destination,
  type User,
} from '../../src/generated/prisma/client.js';
import { createOpenAITranslationProvider, type FetchLike } from '../../src/translation/index.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'] || 'redis://127.0.0.1:6379';
const TEST_RUN_ID = randomUUID().slice(0, 8);
const RUN_SEED = parseInt(TEST_RUN_ID, 16) % 100_000;
const QUEUE_PREFIX = `posta-p14-${TEST_RUN_ID}`;
const SESSION_PREFIX = `posta:test:p14:session:${TEST_RUN_ID}:`;
const MOCK_OPENAI_MODEL = `gpt-4o-mini-p14-${TEST_RUN_ID}`;

const USER_A_TG_ID = String(970_000_000 + RUN_SEED);
const USER_B_TG_ID = String(980_000_000 + RUN_SEED);
const SOURCE_CHANNEL_NUM = -1009700000000 - RUN_SEED;
const SOURCE_CHANNEL_ID = String(SOURCE_CHANNEL_NUM);

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 888_777_666,
  is_bot: true,
  first_name: 'Posta Edit Sync Test Bot',
  username: 'posta_p14_edit_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

const CHANNEL_CHAT = {
  id: SOURCE_CHANNEL_NUM,
  type: 'channel' as const,
  title: 'Phase 14 Shared Source',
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

describe('Phase 14: End-to-End Edited Posts & Message Synchronization (Neon + Redis + BullMQ)', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });

  let runtime: RuntimeApplication | undefined;
  let bot: Telegraf<BotContext>;
  let userA: User;
  let userB: User;
  let destAEs: Destination;
  let destADe: Destination;
  let destBFr: Destination;
  const createdUserIds: string[] = [];

  let nextDestMsgId = 40_000;
  let translationApiCalls = 0;
  let outboundCalls: CapturedCall[] = [];
  const nextBehaviorByChatAndMethod = new Map<string, Array<() => Promise<unknown>>>();

  const mockOpenAiFetch: FetchLike = (_input, init) => {
    translationApiCalls += 1;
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
          usage: { prompt_tokens: 60, completion_tokens: 40 },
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

      if (
        method === 'sendMessage' ||
        method === 'sendPhoto' ||
        method === 'sendVideo' ||
        method === 'sendDocument' ||
        method === 'sendMediaGroup' ||
        method === 'editMessageText' ||
        method === 'editMessageCaption' ||
        method === 'editMessageMedia' ||
        method === 'deleteMessage'
      ) {
        const rawChatId = payload['chat_id'];
        const chatId =
          typeof rawChatId === 'string' || typeof rawChatId === 'number' ? String(rawChatId) : '';
        outboundCalls.push({ method, chatId, payload });

        const overrideKey = `${chatId}:${method}`;
        const queue = nextBehaviorByChatAndMethod.get(overrideKey);
        const override = queue?.shift();
        if (override) {
          return override();
        }

        if (method === 'deleteMessage') {
          return Promise.resolve(true);
        }

        if (method === 'sendMediaGroup') {
          const mediaArr = Array.isArray(payload['media']) ? payload['media'] : [];
          const destMediaGroupId = `dest_mg_p14_${TEST_RUN_ID}_${nextDestMsgId}`;
          return Promise.resolve(
            mediaArr.map(() => ({
              message_id: nextDestMsgId++,
              date: Math.floor(Date.now() / 1_000),
              chat: { id: Number(chatId), type: 'channel' },
              media_group_id: destMediaGroupId,
            })),
          );
        }

        if (
          method === 'editMessageText' ||
          method === 'editMessageCaption' ||
          method === 'editMessageMedia'
        ) {
          const messageId = Number(payload['message_id'] ?? 0);
          return Promise.resolve({
            message_id: messageId,
            date: Math.floor(Date.now() / 1_000),
            chat: { id: Number(chatId), type: 'channel' },
          });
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
      throw new Error('DATABASE_URL must be configured to run Phase 14 integration tests');
    }

    bot = new Telegraf<BotContext>('123456789:test_phase14_edit_sync_token_value_1234');
    installTelegramSpies(bot);

    const translationProvider = createOpenAITranslationProvider({
      apiKey: 'sk-test-phase14-key',
      model: MOCK_OPENAI_MODEL,
      fetchImpl: mockOpenAiFetch,
    });

    runtime = createRuntimeApplication({
      envSource: {
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        DATABASE_URL,
        REDIS_URL,
        BOT_TOKEN: '123456789:test_phase14_edit_sync_token_value_1234',
        TELEGRAM_MODE: 'polling',
        TRANSLATION_PROVIDER: 'openai',
        OPENAI_API_KEY: 'sk-test-phase14-key',
        OPENAI_MODEL: MOCK_OPENAI_MODEL,
        ALBUM_COLLECTION_WINDOW_MS: '600',
        ALBUM_MAX_WAIT_MS: '2500',
        OUTBOX_POLL_INTERVAL_MS: '60',
        TELEGRAM_PER_CHAT_MIN_INTERVAL_MS: '50',
        TELEGRAM_SEND_TIMEOUT_MS: '5000',
        EDIT_FAILURE_FALLBACK_POLICY: 'record_only',
        EDIT_RESEND_AFTER_FAILURE_ENABLED: 'true',
      },
      logger,
      botInstance: bot,
      queuePrefix: QUEUE_PREFIX,
      sessionKeyPrefix: SESSION_PREFIX,
      enableProcessingPipeline: true,
      outboxPollIntervalMs: 60,
      translationProvider,
      pipelineConcurrency: {
        incomingPosts: 4,
        userDistribution: 4,
        translations: 4,
        deliveries: 6,
      },
    });

    await runtime.start();

    userA = await runtime.repositories.users.upsertByTelegramUserId({
      telegramUserId: USER_A_TG_ID,
      username: `p14_user_a_${TEST_RUN_ID}`,
      firstName: 'UserA',
    });
    userB = await runtime.repositories.users.upsertByTelegramUserId({
      telegramUserId: USER_B_TG_ID,
      username: `p14_user_b_${TEST_RUN_ID}`,
      firstName: 'UserB',
    });
    createdUserIds.push(userA.id, userB.id);

    await runtime.repositories.sources.registerActiveForUser({
      userId: userA.id,
      telegramChannelId: SOURCE_CHANNEL_ID,
      title: 'Shared Source A',
      verifiedAt: new Date(),
    });
    await runtime.repositories.sources.registerActiveForUser({
      userId: userB.id,
      telegramChannelId: SOURCE_CHANNEL_ID,
      title: 'Shared Source B',
      verifiedAt: new Date(),
    });

    destAEs = await runtime.repositories.destinations.createForUser({
      userId: userA.id,
      telegramChannelId: String(-1009710000000 - RUN_SEED),
      title: 'UserA Spanish Dest',
      targetLanguage: 'es',
      botCanPost: true,
      lastVerifiedAt: new Date(),
    });
    destADe = await runtime.repositories.destinations.createForUser({
      userId: userA.id,
      telegramChannelId: String(-1009720000000 - RUN_SEED),
      title: 'UserA German Dest',
      targetLanguage: 'de',
      botCanPost: true,
      lastVerifiedAt: new Date(),
    });
    destBFr = await runtime.repositories.destinations.createForUser({
      userId: userB.id,
      telegramChannelId: String(-1009730000000 - RUN_SEED),
      title: 'UserB French Dest',
      targetLanguage: 'fr',
      botCanPost: true,
      lastVerifiedAt: new Date(),
    });
  }, 45_000);

  beforeEach(() => {
    outboundCalls = [];
    translationApiCalls = 0;
    nextBehaviorByChatAndMethod.clear();
    installTelegramSpies(bot);
  });

  afterAll(async () => {
    if (runtime) {
      try {
        await runtime.stop('phase14-integration-cleanup');
      } finally {
        const cleanupApp = createRuntimeApplication({
          envSource: {
            NODE_ENV: 'test',
            DATABASE_URL: DATABASE_URL ?? 'postgresql://u:p@localhost:5432/db',
            REDIS_URL,
            BOT_TOKEN: '123456789:test_phase14_edit_sync_token_value_1234',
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

  it('synchronizes text edits across multiple destinations and multiple users sharing a source, and deduplicates repeated identical edits', async () => {
    if (!runtime) throw new Error('Runtime not initialized');
    const prisma = runtime.db.prisma;
    const sourceMsgId = 1401;

    // 1. Initial text post -> fans out independently to User A (es, de) and User B (fr)
    const initialUpdate: Update = {
      update_id: 940_100,
      channel_post: {
        message_id: sourceMsgId,
        date: Math.floor(Date.now() / 1_000),
        chat: CHANNEL_CHAT,
        text: `Original release notice ${TEST_RUN_ID}`,
      },
    };
    await bot.handleUpdate(initialUpdate);

    await waitForCondition(async () => {
      const mappings = await prisma.messageSyncMapping.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          sourceTelegramMessageId: String(sourceMsgId),
        },
      });
      return mappings.length === 3;
    });

    const initialMappings = await prisma.messageSyncMapping.findMany({
      where: {
        userId: { in: [userA.id, userB.id] },
        sourceTelegramMessageId: String(sourceMsgId),
      },
    });
    const mapAEs = initialMappings.find((m) => m.destinationId === destAEs.id);
    const mapADe = initialMappings.find((m) => m.destinationId === destADe.id);
    const mapBFr = initialMappings.find((m) => m.destinationId === destBFr.id);
    expect(mapAEs && mapADe && mapBFr).toBeTruthy();

    // Verify destination message IDs are distinct from source message ID and strictly isolated per user
    expect(mapAEs?.userId).toBe(userA.id);
    expect(mapADe?.userId).toBe(userA.id);
    expect(mapBFr?.userId).toBe(userB.id);
    expect(mapAEs?.destinationTelegramMessageId).not.toBe(String(sourceMsgId));
    expect(mapADe?.destinationTelegramMessageId).not.toBe(mapAEs?.destinationTelegramMessageId);
    expect(mapBFr?.destinationTelegramMessageId).not.toBe(mapAEs?.destinationTelegramMessageId);

    // 2. Edit the source post text -> must edit all 3 mapped destination messages via editMessageText
    outboundCalls = [];
    translationApiCalls = 0;

    const editUpdate: Update = {
      update_id: 940_101,
      edited_channel_post: {
        message_id: sourceMsgId,
        date: Math.floor(Date.now() / 1_000) - 5,
        edit_date: Math.floor(Date.now() / 1_000),
        chat: CHANNEL_CHAT,
        text: `Corrected release notice ${TEST_RUN_ID}`,
      },
    };
    await bot.handleUpdate(editUpdate);

    await waitForCondition(async () => {
      const syncs = await prisma.deliveryEditSync.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          incomingMessage: { telegramMessageId: String(sourceMsgId) },
          status: EditSyncStatus.SYNCED,
        },
      });
      return syncs.length === 3;
    });

    const editCalls = outboundCalls.filter((c) => c.method === 'editMessageText');
    expect(editCalls).toHaveLength(3);

    const esEdit = editCalls.find((c) => c.chatId === destAEs.telegramChannelId);
    const deEdit = editCalls.find((c) => c.chatId === destADe.telegramChannelId);
    const frEdit = editCalls.find((c) => c.chatId === destBFr.telegramChannelId);

    expect(String(esEdit?.payload['message_id'])).toBe(mapAEs?.destinationTelegramMessageId);
    expect(String(esEdit?.payload['text'])).toContain(
      `[es] Corrected release notice ${TEST_RUN_ID}`,
    );
    expect(String(deEdit?.payload['message_id'])).toBe(mapADe?.destinationTelegramMessageId);
    expect(String(deEdit?.payload['text'])).toContain(
      `[de] Corrected release notice ${TEST_RUN_ID}`,
    );
    expect(String(frEdit?.payload['message_id'])).toBe(mapBFr?.destinationTelegramMessageId);
    expect(String(frEdit?.payload['text'])).toContain(
      `[fr] Corrected release notice ${TEST_RUN_ID}`,
    );

    // Confirm translations were executed once per distinct language (es, de, fr = 3)
    expect(translationApiCalls).toBe(3);

    // 3. Repeated identical edit update (new update_id, identical content) -> MUST NOT trigger repeated edits!
    outboundCalls = [];
    translationApiCalls = 0;

    const repeatedEditUpdate: Update = {
      update_id: 940_102,
      edited_channel_post: {
        message_id: sourceMsgId,
        date: Math.floor(Date.now() / 1_000) - 5,
        edit_date: Math.floor(Date.now() / 1_000) + 10,
        chat: CHANNEL_CHAT,
        text: `Corrected release notice ${TEST_RUN_ID}`,
      },
    };
    const ingestionSummary =
      await runtime.sourcePostIngestionService.handleChannelUpdate(repeatedEditUpdate);
    expect(ingestionSummary.status).toBe('accepted');
    if (ingestionSummary.status === 'accepted') {
      expect(ingestionSummary.contexts).toHaveLength(2);
      expect(ingestionSummary.contexts.every((c) => c.outcome === 'duplicate')).toBe(true);
    }

    // Brief wait to prove zero background edit jobs fire
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(outboundCalls).toHaveLength(0);
    expect(translationApiCalls).toBe(0);
  }, 45_000);

  it('synchronizes caption edits via editMessageCaption and media replacements via editMessageMedia', async () => {
    if (!runtime) throw new Error('Runtime not initialized');
    const prisma = runtime.db.prisma;
    const sourceMsgId = 1402;

    // 1. Initial photo post with caption
    await bot.handleUpdate({
      update_id: 940_200,
      channel_post: {
        message_id: sourceMsgId,
        date: Math.floor(Date.now() / 1_000),
        chat: CHANNEL_CHAT,
        photo: [
          { file_id: 'p14_photo_v1', file_unique_id: 'u_p14_photo_v1', width: 800, height: 600 },
        ],
        caption: `Photo caption v1 ${TEST_RUN_ID}`,
      },
    });

    await waitForCondition(async () => {
      const mappings = await prisma.messageSyncMapping.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          sourceTelegramMessageId: String(sourceMsgId),
        },
      });
      return mappings.length === 3;
    });

    // 2. Caption-only edit (same file_unique_id) -> editMessageCaption ONLY
    outboundCalls = [];
    await bot.handleUpdate({
      update_id: 940_201,
      edited_channel_post: {
        message_id: sourceMsgId,
        date: Math.floor(Date.now() / 1_000) - 5,
        edit_date: Math.floor(Date.now() / 1_000),
        chat: CHANNEL_CHAT,
        photo: [
          { file_id: 'p14_photo_v1', file_unique_id: 'u_p14_photo_v1', width: 800, height: 600 },
        ],
        caption: `Photo caption v2 ${TEST_RUN_ID}`,
      },
    });

    await waitForCondition(async () => {
      const syncs = await prisma.deliveryEditSync.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          incomingMessage: { telegramMessageId: String(sourceMsgId) },
          editVersion: 1,
          status: EditSyncStatus.SYNCED,
        },
      });
      return syncs.length === 3;
    });

    expect(outboundCalls.filter((c) => c.method === 'editMessageCaption')).toHaveLength(3);
    expect(outboundCalls.filter((c) => c.method === 'editMessageMedia')).toHaveLength(0);

    // 3. Media replacement edit (new file_id + new file_unique_id) -> editMessageMedia
    outboundCalls = [];
    await bot.handleUpdate({
      update_id: 940_202,
      edited_channel_post: {
        message_id: sourceMsgId,
        date: Math.floor(Date.now() / 1_000) - 10,
        edit_date: Math.floor(Date.now() / 1_000) + 5,
        chat: CHANNEL_CHAT,
        photo: [
          { file_id: 'p14_photo_v2', file_unique_id: 'u_p14_photo_v2', width: 1200, height: 900 },
        ],
        caption: `Photo media replaced v3 ${TEST_RUN_ID}`,
      },
    });

    await waitForCondition(async () => {
      const syncs = await prisma.deliveryEditSync.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          incomingMessage: { telegramMessageId: String(sourceMsgId) },
          editVersion: 2,
          status: EditSyncStatus.SYNCED,
        },
      });
      return syncs.length === 3;
    });

    const mediaEditCalls = outboundCalls.filter((c) => c.method === 'editMessageMedia');
    expect(mediaEditCalls).toHaveLength(3);
    for (const call of mediaEditCalls) {
      const mediaObj = call.payload['media'] as { type?: string; media?: string; caption?: string };
      expect(mediaObj.type).toBe('photo');
      expect(mediaObj.media).toBe('p14_photo_v2');
      expect(mediaObj.caption).toContain(`Photo media replaced v3 ${TEST_RUN_ID}`);
    }

    const refreshedMappings = await prisma.messageSyncMapping.findMany({
      where: {
        userId: { in: [userA.id, userB.id] },
        sourceTelegramMessageId: String(sourceMsgId),
      },
    });
    for (const m of refreshedMappings) {
      expect(m.lastSyncedMediaFileUniqueId).toBe('u_p14_photo_v2');
      expect(m.lastSyncedEditVersion).toBe(2);
    }
  }, 75_000);

  it('isolates failed destination edits under record_only without revoking posting rights or impacting other destinations', async () => {
    if (!runtime) throw new Error('Runtime not initialized');
    const prisma = runtime.db.prisma;
    const sourceMsgId = 1403;

    await bot.handleUpdate({
      update_id: 940_300,
      channel_post: {
        message_id: sourceMsgId,
        date: Math.floor(Date.now() / 1_000),
        chat: CHANNEL_CHAT,
        text: `Post before edit failure ${TEST_RUN_ID}`,
      },
    });

    await waitForCondition(async () => {
      const mappings = await prisma.messageSyncMapping.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          sourceTelegramMessageId: String(sourceMsgId),
        },
      });
      return mappings.length === 3;
    });

    // Inject permanent Telegram "message can't be edited" ONLY on User A's German destination
    nextBehaviorByChatAndMethod.set(`${destADe.telegramChannelId}:editMessageText`, [
      () =>
        Promise.reject(
          new TelegrafApiError({
            error_code: 400,
            description: "Bad Request: message can't be edited",
          }),
        ),
    ]);

    outboundCalls = [];
    await bot.handleUpdate({
      update_id: 940_301,
      edited_channel_post: {
        message_id: sourceMsgId,
        date: Math.floor(Date.now() / 1_000) - 5,
        edit_date: Math.floor(Date.now() / 1_000),
        chat: CHANNEL_CHAT,
        text: `Post edit with partial failure ${TEST_RUN_ID}`,
      },
    });

    await waitForCondition(async () => {
      const syncs = await prisma.deliveryEditSync.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          incomingMessage: { telegramMessageId: String(sourceMsgId) },
          status: { in: [EditSyncStatus.SYNCED, EditSyncStatus.FAILED] },
        },
      });
      return syncs.length === 3;
    });

    const syncs = await prisma.deliveryEditSync.findMany({
      where: {
        userId: { in: [userA.id, userB.id] },
        incomingMessage: { telegramMessageId: String(sourceMsgId) },
      },
    });
    const syncAEs = syncs.find((s) => s.destinationId === destAEs.id);
    const syncADe = syncs.find((s) => s.destinationId === destADe.id);
    const syncBFr = syncs.find((s) => s.destinationId === destBFr.id);

    expect(syncAEs?.status).toBe(EditSyncStatus.SYNCED);
    expect(syncBFr?.status).toBe(EditSyncStatus.SYNCED);
    expect(syncADe?.status).toBe(EditSyncStatus.FAILED);
    expect(syncADe?.errorCode).toBe('TELEGRAM_EDIT_NOT_ALLOWED');

    // Under default `record_only`, deleteMessage MUST NOT have been called
    expect(outboundCalls.filter((c) => c.method === 'deleteMessage')).toHaveLength(0);

    // Destination posting permission must remain ACTIVE + botCanPost (edit error != channel kick!)
    const freshDestADe = await prisma.destination.findUnique({ where: { id: destADe.id } });
    expect(freshDestADe?.status).toBe(DestinationStatus.ACTIVE);
    expect(freshDestADe?.botCanPost).toBe(true);

    // DeadLetterJob recorded for operator visibility
    await waitForCondition(async () => {
      const dlq = await prisma.deadLetterJob.findFirst({
        where: {
          queue: OutboxQueue.DELIVERIES,
          aggregateType: 'DeliveryEditSync',
          aggregateId: syncADe?.id ?? '',
        },
      });
      return Boolean(dlq);
    });
  }, 45_000);

  it('recovers a destination after a prior initial delivery failure when the source post is edited, then edits in place on subsequent edits', async () => {
    if (!runtime) throw new Error('Runtime not initialized');
    const prisma = runtime.db.prisma;
    const sourceMsgId = 1404;

    // Make initial sendMessage fail permanently with non-permission 400 Invalid Content on destADe ONLY
    nextBehaviorByChatAndMethod.set(`${destADe.telegramChannelId}:sendMessage`, [
      () =>
        Promise.reject(
          new TelegrafApiError({
            error_code: 400,
            description: 'Bad Request: message text is empty',
          }),
        ),
    ]);

    await bot.handleUpdate({
      update_id: 940_400,
      channel_post: {
        message_id: sourceMsgId,
        date: Math.floor(Date.now() / 1_000),
        chat: CHANNEL_CHAT,
        text: `Initial broken post ${TEST_RUN_ID}`,
      },
    });

    await waitForCondition(async () => {
      const deliveries = await prisma.delivery.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          incomingMessage: { telegramMessageId: String(sourceMsgId) },
          status: { in: [DeliveryStatus.DELIVERED, DeliveryStatus.FAILED] },
        },
      });
      return deliveries.length === 3;
    });

    const initialDeliveries = await prisma.delivery.findMany({
      where: {
        userId: { in: [userA.id, userB.id] },
        incomingMessage: { telegramMessageId: String(sourceMsgId) },
      },
    });
    expect(initialDeliveries.find((d) => d.destinationId === destAEs.id)?.status).toBe(
      DeliveryStatus.DELIVERED,
    );
    expect(initialDeliveries.find((d) => d.destinationId === destBFr.id)?.status).toBe(
      DeliveryStatus.DELIVERED,
    );
    expect(initialDeliveries.find((d) => d.destinationId === destADe.id)?.status).toBe(
      DeliveryStatus.FAILED,
    );

    // No mapping exists for destADe yet
    const preEditMappings = await prisma.messageSyncMapping.findMany({
      where: {
        userId: { in: [userA.id, userB.id] },
        sourceTelegramMessageId: String(sourceMsgId),
      },
    });
    expect(preEditMappings).toHaveLength(2);

    // Now edit the source post -> destAEs & destBFr edit in place; destADe recovers via sendMessage & creates mapping!
    outboundCalls = [];
    await bot.handleUpdate({
      update_id: 940_401,
      edited_channel_post: {
        message_id: sourceMsgId,
        date: Math.floor(Date.now() / 1_000) - 5,
        edit_date: Math.floor(Date.now() / 1_000),
        chat: CHANNEL_CHAT,
        text: `Fixed post after delivery failure ${TEST_RUN_ID}`,
      },
    });

    await waitForCondition(async () => {
      const syncs = await prisma.deliveryEditSync.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          incomingMessage: { telegramMessageId: String(sourceMsgId) },
          editVersion: 1,
          status: EditSyncStatus.SYNCED,
        },
      });
      return syncs.length === 3;
    });

    const editCalls = outboundCalls.filter((c) => c.method === 'editMessageText');
    const sendCalls = outboundCalls.filter((c) => c.method === 'sendMessage');
    expect(editCalls).toHaveLength(2);
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]?.chatId).toBe(destADe.telegramChannelId);

    // Confirm destADe now has a durable MessageSyncMapping created from the recovery send
    const postRecoveryMapping = await prisma.messageSyncMapping.findFirst({
      where: {
        userId: userA.id,
        destinationId: destADe.id,
        sourceTelegramMessageId: String(sourceMsgId),
      },
    });
    expect(postRecoveryMapping).toBeTruthy();

    // Subsequent edit (#2) now updates ALL THREE destinations in place via editMessageText!
    outboundCalls = [];
    await bot.handleUpdate({
      update_id: 940_402,
      edited_channel_post: {
        message_id: sourceMsgId,
        date: Math.floor(Date.now() / 1_000) - 10,
        edit_date: Math.floor(Date.now() / 1_000) + 5,
        chat: CHANNEL_CHAT,
        text: `Follow-up edit after recovery ${TEST_RUN_ID}`,
      },
    });

    await waitForCondition(async () => {
      const syncs = await prisma.deliveryEditSync.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          incomingMessage: { telegramMessageId: String(sourceMsgId) },
          editVersion: 2,
          status: EditSyncStatus.SYNCED,
        },
      });
      return syncs.length === 3;
    });

    expect(outboundCalls.filter((c) => c.method === 'editMessageText')).toHaveLength(3);
    expect(outboundCalls.filter((c) => c.method === 'sendMessage')).toHaveLength(0);
  }, 75_000);

  it('tracks individual album item MessageSyncMappings and edits an individual album item caption in place', async () => {
    if (!runtime) throw new Error('Runtime not initialized');
    const prisma = runtime.db.prisma;
    const albumMsg1 = 1410;
    const albumMsg2 = 1411;
    const mediaGroupId = `mg_p14_${TEST_RUN_ID}`;
    const nowSec = Math.floor(Date.now() / 1_000);

    await Promise.all([
      bot.handleUpdate({
        update_id: 940_500,
        channel_post: {
          message_id: albumMsg1,
          date: nowSec,
          chat: CHANNEL_CHAT,
          media_group_id: mediaGroupId,
          photo: [{ file_id: 'alb_p14_1', file_unique_id: 'u_alb_p14_1', width: 800, height: 600 }],
          caption: `Album item 1 original ${TEST_RUN_ID}`,
        },
      }),
      bot.handleUpdate({
        update_id: 940_501,
        channel_post: {
          message_id: albumMsg2,
          date: nowSec,
          chat: CHANNEL_CHAT,
          media_group_id: mediaGroupId,
          photo: [{ file_id: 'alb_p14_2', file_unique_id: 'u_alb_p14_2', width: 800, height: 600 }],
        },
      }),
    ]);

    // 2 album items x 3 destinations = 6 distinct MessageSyncMappings with destinationMediaGroupId populated
    await waitForCondition(async () => {
      const mappings = await prisma.messageSyncMapping.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          sourceMediaGroupId: mediaGroupId,
        },
      });
      return mappings.length === 6;
    });

    const item1Mappings = await prisma.messageSyncMapping.findMany({
      where: {
        userId: { in: [userA.id, userB.id] },
        sourceTelegramMessageId: String(albumMsg1),
      },
    });
    expect(item1Mappings).toHaveLength(3);
    for (const m of item1Mappings) {
      expect(m.destinationMediaGroupId).toBeTruthy();
    }

    // Edit ONLY album item #1's caption
    outboundCalls = [];
    await bot.handleUpdate({
      update_id: 940_502,
      edited_channel_post: {
        message_id: albumMsg1,
        date: nowSec,
        edit_date: nowSec + 5,
        chat: CHANNEL_CHAT,
        media_group_id: mediaGroupId,
        photo: [{ file_id: 'alb_p14_1', file_unique_id: 'u_alb_p14_1', width: 800, height: 600 }],
        caption: `Album item 1 edited ${TEST_RUN_ID}`,
      },
    });

    await waitForCondition(async () => {
      const syncs = await prisma.deliveryEditSync.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          incomingMessage: { telegramMessageId: String(albumMsg1) },
          status: EditSyncStatus.SYNCED,
        },
      });
      return syncs.length === 3;
    });

    const captionEdits = outboundCalls.filter((c) => c.method === 'editMessageCaption');
    expect(captionEdits).toHaveLength(3);
    for (const m of item1Mappings) {
      const call = captionEdits.find(
        (c) =>
          c.chatId === m.destinationTelegramChannelId &&
          String(c.payload['message_id']) === m.destinationTelegramMessageId,
      );
      expect(call).toBeTruthy();
      expect(String(call?.payload['caption'])).toContain(`Album item 1 edited ${TEST_RUN_ID}`);
    }
  }, 45_000);
});
