import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { Telegraf, Telegram, TelegramError as TelegrafApiError } from 'telegraf';
import type { InlineKeyboardMarkup, Update, UserFromGetMe } from 'telegraf/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRuntimeApplication, type RuntimeApplication } from '../../src/app.js';
import type { BotContext } from '../../src/bot/index.js';
import {
  buildDeliveryDetailCallbackData,
  buildDeliveryRetryCallbackData,
  buildHistoryPageCallbackData,
} from '../../src/bot/validation/input.schemas.js';
import { createLogger } from '../../src/config/logger.js';
import {
  DeliveryStatus,
  DestinationStatus,
  IncomingMessageStatus,
  IncomingMessageType,
  TranslationStatus,
} from '../../src/generated/prisma/client.js';
import { createOpenAITranslationProvider, type FetchLike } from '../../src/translation/index.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'] || 'redis://127.0.0.1:6379';
const HAS_LIVE_DEPS = Boolean(DATABASE_URL);

const RUN_ID = randomUUID().slice(0, 8);
const RUN_SEED = parseInt(RUN_ID, 16) % 100_000;
const QUEUE_PREFIX = `posta-p17-rep-${RUN_ID}`;
const SESSION_PREFIX = `posta:p17:session:${RUN_ID}:`;
const MOCK_OPENAI_MODEL = `gpt-4o-mini-p17-${RUN_ID}`;

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 877_111_222,
  is_bot: true,
  first_name: 'Posta Reporting Integration Bot',
  username: 'posta_p17_rep_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(check: () => Promise<boolean>, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await sleep(80);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for reporting integration condition`);
}

describe.skipIf(!HAS_LIVE_DEPS)(
  'Phase 17 — Delivery History, Statistics, Isolation & Manual Retry (Live Neon + Redis + BullMQ)',
  () => {
    let runtime: RuntimeApplication;
    let bot: Telegraf<BotContext>;
    const createdUserIds: string[] = [];

    const privateRepliesByUser = new Map<
      string,
      Array<{ text: string; markup?: InlineKeyboardMarkup }>
    >();
    const channelSendsByChat = new Map<string, string[]>();
    const failOnceForChat = new Set<string>();
    const revokedPermissionChats = new Set<string>();
    let nextDestMsgId = 980_000;
    let nextUpdateId = 970_000;

    function makePrivateCommand(telegramUserId: number, command: string): Update {
      const id = nextUpdateId++;
      return {
        update_id: id,
        message: {
          message_id: id,
          date: Math.floor(Date.now() / 1_000),
          chat: { id: telegramUserId, type: 'private', first_name: `User${telegramUserId}` },
          from: {
            id: telegramUserId,
            is_bot: false,
            first_name: `User${telegramUserId}`,
          },
          text: command,
          entities: [{ offset: 0, length: command.length, type: 'bot_command' }],
        },
      };
    }

    function makePrivateCallback(telegramUserId: number, data: string): Update {
      const id = nextUpdateId++;
      return {
        update_id: id,
        callback_query: {
          id: `cb_p17_${id}`,
          from: {
            id: telegramUserId,
            is_bot: false,
            first_name: `User${telegramUserId}`,
          },
          chat_instance: `ci_${telegramUserId}`,
          data,
          message: {
            message_id: id,
            date: Math.floor(Date.now() / 1_000),
            chat: { id: telegramUserId, type: 'private', first_name: `User${telegramUserId}` },
            text: 'Report',
          },
        },
      };
    }

    beforeAll(async () => {
      const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
      bot = new Telegraf<BotContext>('123456789:p17_reporting_test_token_placeholder_12345');

      bot.telegram.getMe = () => Promise.resolve(MOCK_BOT_INFO);
      bot.telegram.deleteWebhook = () => Promise.resolve(true);
      // Telegraf creates a fresh `new Telegram(...)` per handleUpdate(), and Vitest's
      // `restoreMocks: true` resets vi.spyOn spies between tests. Shadowing callApi directly
      // on Telegram.prototype (and deleting it in afterAll) intercepts every Telegram instance
      // reliably across the full runtime lifecycle.
      Telegram.prototype.callApi = ((
        method: string,
        payload: Record<string, unknown>,
        extra?: { signal?: AbortSignal },
      ) => {
        if (method === 'getUpdates') {
          if (payload['timeout'] === 0 || !extra?.signal) {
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
        }

        if (method === 'getChat') {
          const rawChatId = payload['chat_id'];
          const chatIdStr =
            typeof rawChatId === 'string' || typeof rawChatId === 'number'
              ? String(rawChatId)
              : '0';
          return Promise.resolve({
            id: Number(chatIdStr),
            type: 'channel',
            title: `Channel ${chatIdStr}`,
          });
        }

        if (method === 'getChatMember') {
          const rawChatId = payload['chat_id'];
          const chatIdStr =
            typeof rawChatId === 'string' || typeof rawChatId === 'number'
              ? String(rawChatId)
              : '0';
          const canPost = !revokedPermissionChats.has(chatIdStr);
          return Promise.resolve({
            status: 'administrator',
            user: MOCK_BOT_INFO,
            can_be_edited: false,
            is_anonymous: false,
            can_manage_chat: true,
            can_delete_messages: false,
            can_manage_video_chats: false,
            can_restrict_members: false,
            can_promote_members: false,
            can_change_info: false,
            can_invite_users: false,
            can_post_messages: canPost,
          });
        }

        if (method === 'sendMessage') {
          const rawChatId = payload['chat_id'];
          const chatIdStr =
            typeof rawChatId === 'string' || typeof rawChatId === 'number'
              ? String(rawChatId)
              : '0';
          const text = typeof payload['text'] === 'string' ? payload['text'] : '';

          // Channel delivery vs private user bot reply
          if (chatIdStr.startsWith('-100')) {
            if (failOnceForChat.has(chatIdStr)) {
              failOnceForChat.delete(chatIdStr);
              return Promise.reject(
                new TelegrafApiError({
                  error_code: 400,
                  description: 'Bad Request: simulated permanent error before manual retry',
                }),
              );
            }
            const list = channelSendsByChat.get(chatIdStr) ?? [];
            list.push(text);
            channelSendsByChat.set(chatIdStr, list);
            return Promise.resolve({
              message_id: nextDestMsgId++,
              date: Math.floor(Date.now() / 1_000),
              chat: { id: Number(chatIdStr), type: 'channel' },
            });
          }

          const markup = payload['reply_markup'] as InlineKeyboardMarkup | undefined;
          const replies = privateRepliesByUser.get(chatIdStr) ?? [];
          replies.push({ text, ...(markup ? { markup } : {}) });
          privateRepliesByUser.set(chatIdStr, replies);
          return Promise.resolve({
            message_id: nextDestMsgId++,
            date: Math.floor(Date.now() / 1_000),
            chat: { id: Number(chatIdStr), type: 'private' },
            text,
          });
        }

        return Promise.resolve(true);
      }) as typeof Telegram.prototype.callApi;

      const mockOpenAiFetch: FetchLike = (_input, init) => {
        const rawBody = typeof init?.body === 'string' ? init.body : '';
        const parsed = JSON.parse(rawBody) as {
          messages: Array<{ role: string; content: string }>;
        };
        const systemPrompt = parsed.messages[0]?.content ?? '';
        const userContent = parsed.messages[1]?.content ?? '';
        const tagMatch = systemPrompt.match(/BCP-47 tag:\s*([A-Za-z0-9-]+)/);
        const targetTag = tagMatch?.[1] ?? 'es';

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
              usage: { prompt_tokens: 20, completion_tokens: 20 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
      };

      const translationProvider = createOpenAITranslationProvider({
        apiKey: 'sk-p17-rep-key',
        model: MOCK_OPENAI_MODEL,
        fetchImpl: mockOpenAiFetch,
      });

      runtime = createRuntimeApplication({
        envSource: {
          NODE_ENV: 'test',
          LOG_LEVEL: 'silent',
          DATABASE_URL: DATABASE_URL ?? '',
          REDIS_URL,
          BOT_TOKEN: '123456789:p17_reporting_test_token_placeholder_12345',
          TELEGRAM_MODE: 'polling',
          TRANSLATION_PROVIDER: 'openai',
          OPENAI_API_KEY: 'sk-p17-rep-key',
          OPENAI_MODEL: MOCK_OPENAI_MODEL,
          TELEGRAM_PER_CHAT_MIN_INTERVAL_MS: '20',
          TELEGRAM_SEND_TIMEOUT_MS: '10000',
        },
        logger,
        botInstance: bot,
        queuePrefix: QUEUE_PREFIX,
        sessionKeyPrefix: SESSION_PREFIX,
        enableProcessingPipeline: true,
        enableAlertMonitor: false,
        outboxPollIntervalMs: 100,
        outboxReconcileIntervalMs: 60_000,
        translationProvider,
      });

      await runtime.start();
    }, 30_000);

    afterAll(async () => {
      try {
        await runtime.stop('phase17-reporting-cleanup');
      } finally {
        Reflect.deleteProperty(Telegram.prototype, 'callApi');
      }

      if (!DATABASE_URL) return;
      const cleanupLogger = createLogger({ nodeEnv: 'test', level: 'silent' });
      const cleanupApp = createRuntimeApplication({
        envSource: {
          NODE_ENV: 'test',
          DATABASE_URL,
          REDIS_URL,
          BOT_TOKEN: '123456789:p17_reporting_test_token_placeholder_12345',
        },
        logger: cleanupLogger,
        enableProcessingPipeline: false,
        enableAlertMonitor: false,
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
          where: { provider: { contains: RUN_ID.toLowerCase() } },
        });
        await cleanupApp.db.prisma.user.deleteMany({
          where: { id: { in: createdUserIds } },
        });
      }

      const redisClient = cleanupApp.redis.getQueueConnection();
      for (const pattern of [`${QUEUE_PREFIX}:*`, `${SESSION_PREFIX}*`]) {
        let cursor = '0';
        do {
          const [nextCursor, keys] = await redisClient.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
          cursor = nextCursor;
          if (keys.length > 0) {
            await redisClient.del(...keys);
          }
        } while (cursor !== '0');
      }

      await cleanupApp.db.disconnect();
      await cleanupApp.redis.close();
    }, 30_000);

    it('handles empty history and zero-activity /stats cleanly for a brand-new user', async () => {
      const emptyTgId = 971_000_000 + RUN_SEED;
      await bot.handleUpdate(makePrivateCommand(emptyTgId, '/history'));
      const userRecord = await runtime.repositories.users.findByTelegramUserId(String(emptyTgId));
      if (userRecord) createdUserIds.push(userRecord.id);

      const histReply = privateRepliesByUser.get(String(emptyTgId))?.at(-1);
      expect(histReply?.text).toContain('Delivery History — Page 1 of 1 (0 total)');
      expect(histReply?.text).toContain('No deliveries have been recorded');

      await bot.handleUpdate(makePrivateCommand(emptyTgId, '/stats'));
      const statsReply = privateRepliesByUser.get(String(emptyTgId))?.at(-1);
      expect(statsReply?.text).toContain('Distribution Statistics & Report');
      expect(statsReply?.text).toContain('Total Posts Processed: 0 (of 0 received)');
      expect(statsReply?.text).toContain('Successful Deliveries: 0');
      expect(statsReply?.text).toContain('Failed Deliveries: 0');
      expect(statsReply?.text).toContain('Active Destinations: 0 of 0');
      expect(statsReply?.text).toContain('Translations Performed: 0');
      expect(statsReply?.text).toContain('Most Recent Successful Delivery: None recorded yet');
    }, 30_000);

    it('enforces strict user isolation, displays accurate /stats & failed deliveries, rejects unauthorized record access, and safely retries failed deliveries end-to-end without duplicating delivered posts', async () => {
      const prisma = runtime.db.prisma;
      const aliceTgId = 972_000_000 + RUN_SEED;
      const bobTgId = 973_000_000 + RUN_SEED;

      const [alice, bob] = await Promise.all([
        runtime.repositories.users.upsertByTelegramUserId({
          telegramUserId: String(aliceTgId),
          firstName: 'AliceRep',
        }),
        runtime.repositories.users.upsertByTelegramUserId({
          telegramUserId: String(bobTgId),
          firstName: 'BobRep',
        }),
      ]);
      createdUserIds.push(alice.id, bob.id);

      const sharedSrcId = String(-1009720000000 - RUN_SEED);
      const aliceDestEsId = String(-1009721000000 - RUN_SEED);
      const aliceDestDeId = String(-1009722000000 - RUN_SEED);
      const bobDestFrId = String(-1009731000000 - RUN_SEED);

      await Promise.all([
        runtime.repositories.sources.registerActiveForUser({
          userId: alice.id,
          telegramChannelId: sharedSrcId,
          title: 'Alice Wire',
          username: 'alice_wire_pub',
          verifiedAt: new Date(),
        }),
        runtime.repositories.sources.registerActiveForUser({
          userId: bob.id,
          telegramChannelId: sharedSrcId,
          title: 'Bob Wire',
          verifiedAt: new Date(),
        }),
        runtime.repositories.destinations.createForUser({
          userId: alice.id,
          telegramChannelId: aliceDestEsId,
          title: 'Alice Spanish',
          targetLanguage: 'es',
          botCanPost: true,
          lastVerifiedAt: new Date(),
        }),
        runtime.repositories.destinations.createForUser({
          userId: alice.id,
          telegramChannelId: aliceDestDeId,
          title: 'Alice German',
          targetLanguage: 'de',
          botCanPost: true,
          lastVerifiedAt: new Date(),
        }),
        runtime.repositories.destinations.createForUser({
          userId: bob.id,
          telegramChannelId: bobDestFrId,
          title: 'Bob French',
          targetLanguage: 'fr',
          botCanPost: true,
          lastVerifiedAt: new Date(),
        }),
      ]);

      // Force Alice's German destination to fail on first attempt while Alice ES & Bob FR succeed.
      failOnceForChat.add(aliceDestDeId);

      await bot.handleUpdate({
        update_id: nextUpdateId++,
        channel_post: {
          message_id: 77_001,
          date: Math.floor(Date.now() / 1_000),
          chat: { id: Number(sharedSrcId), type: 'channel', title: 'Shared Wire' },
          text: `Phase 17 report verification broadcast run=${RUN_ID}`,
        },
      });

      await waitForCondition(async () => {
        const [aliceDel, bobDel] = await Promise.all([
          prisma.delivery.findMany({
            where: { userId: alice.id, incomingMessage: { telegramMessageId: '77001' } },
          }),
          prisma.delivery.findMany({
            where: { userId: bob.id, incomingMessage: { telegramMessageId: '77001' } },
          }),
        ]);
        const aliceReady =
          aliceDel.length === 2 &&
          aliceDel.some((d) => d.status === DeliveryStatus.DELIVERED) &&
          aliceDel.some((d) => d.status === DeliveryStatus.FAILED);
        const bobReady = bobDel.length === 1 && bobDel[0]?.status === DeliveryStatus.DELIVERED;
        return aliceReady && bobReady;
      });

      const aliceDeliveries = await prisma.delivery.findMany({
        where: { userId: alice.id, incomingMessage: { telegramMessageId: '77001' } },
        include: { destination: true },
      });
      const aliceFailed = aliceDeliveries.find((d) => d.status === DeliveryStatus.FAILED);
      const aliceDelivered = aliceDeliveries.find((d) => d.status === DeliveryStatus.DELIVERED);
      expect(aliceFailed).toBeDefined();
      expect(aliceDelivered).toBeDefined();

      // 1. Check /stats for Alice vs Bob (strictly isolated accurate counts)
      const aliceStats = await runtime.reportingService.getUserStatistics(alice.id);
      expect(aliceStats.totalPostsProcessed).toBe(1);
      expect(aliceStats.successfulDeliveries).toBe(1);
      expect(aliceStats.failedDeliveries).toBe(1);
      expect(aliceStats.activeDestinations).toBe(2);
      expect(aliceStats.translationsPerformed).toBe(2);
      expect(aliceStats.distributionState).toBe('ACTIVE');
      expect(aliceStats.mostRecentSuccessfulDelivery?.destinationTitle).toBe('Alice Spanish');

      const bobStats = await runtime.reportingService.getUserStatistics(bob.id);
      expect(bobStats.totalPostsProcessed).toBe(1);
      expect(bobStats.successfulDeliveries).toBe(1);
      expect(bobStats.failedDeliveries).toBe(0);
      expect(bobStats.activeDestinations).toBe(1);
      expect(bobStats.translationsPerformed).toBe(1);
      expect(bobStats.mostRecentSuccessfulDelivery?.destinationTitle).toBe('Bob French');

      // 2. Unauthorized access check: Bob attempts to view & retry Alice's failed delivery via callback
      await bot.handleUpdate(
        makePrivateCallback(
          bobTgId,
          buildDeliveryDetailCallbackData('all', 1, aliceFailed?.id ?? ''),
        ),
      );
      expect(privateRepliesByUser.get(String(bobTgId))?.at(-1)?.text).toContain(
        'not found in your account',
      );

      await bot.handleUpdate(
        makePrivateCallback(
          bobTgId,
          buildDeliveryRetryCallbackData('failed', 1, aliceFailed?.id ?? ''),
        ),
      );
      expect(privateRepliesByUser.get(String(bobTgId))?.at(-1)?.text).toContain(
        'not found in your account',
      );

      // 3. Alice views Failed Deliveries filter & inspects her failed delivery details
      await bot.handleUpdate(
        makePrivateCallback(aliceTgId, buildHistoryPageCallbackData('failed', 1)),
      );
      const failedListReply = privateRepliesByUser.get(String(aliceTgId))?.at(-1);
      expect(failedListReply?.text).toContain('Failed Deliveries — Page 1 of 1 (1 failed)');
      expect(failedListReply?.text).toContain('Alice German');
      expect(failedListReply?.text).not.toContain('Bob French');

      await bot.handleUpdate(
        makePrivateCallback(
          aliceTgId,
          buildDeliveryDetailCallbackData('failed', 1, aliceFailed?.id ?? ''),
        ),
      );
      const detailReply = privateRepliesByUser.get(String(aliceTgId))?.at(-1);
      expect(detailReply?.text).toContain('Delivery Details');
      expect(detailReply?.text).toContain('https://t.me/alice_wire_pub/77001');
      expect(detailReply?.text).toContain('Alice German');
      expect(detailReply?.text).toContain('simulated permanent error');
      const detailButtons = detailReply?.markup?.inline_keyboard.flat().map((b) => b.text) ?? [];
      expect(detailButtons).toContain('↻ Retry Delivery');

      // 4. Attempting to retry Alice's ALREADY DELIVERED post must be blocked (no duplicate!)
      const deliveredRetryAttempt = await runtime.reportingService.retryFailedDelivery(
        alice.id,
        aliceDelivered?.id ?? '',
      );
      expect(deliveredRetryAttempt).toMatchObject({ ok: false, reason: 'ALREADY_DELIVERED' });
      expect(channelSendsByChat.get(aliceDestEsId)).toHaveLength(1);

      // 5. Revoked permission check blocks manual retry when Telegram reports missing Post Messages
      revokedPermissionChats.add(aliceDestDeId);
      const blockedByPerm = await runtime.reportingService.retryFailedDelivery(
        alice.id,
        aliceFailed?.id ?? '',
      );
      expect(blockedByPerm).toMatchObject({ ok: false, reason: 'PERMISSION_CHECK_FAILED' });

      // Restore posting permission in Telegram & DB, then trigger manual retry via Telegram button!
      revokedPermissionChats.delete(aliceDestDeId);
      await runtime.repositories.destinations.updateStatusForUser(
        aliceFailed?.destinationId ?? '',
        alice.id,
        DestinationStatus.ACTIVE,
        true,
      );

      await bot.handleUpdate(
        makePrivateCallback(
          aliceTgId,
          buildDeliveryRetryCallbackData('failed', 1, aliceFailed?.id ?? ''),
        ),
      );
      const retryReply = privateRepliesByUser.get(String(aliceTgId))?.at(-1);
      expect(retryReply?.text).toContain('Manual Retry Queued');

      // Wait for background pipeline to deliver the manually retried record cleanly!
      await waitForCondition(async () => {
        const refreshed = await prisma.delivery.findUnique({
          where: { id: aliceFailed?.id ?? '' },
        });
        return refreshed?.status === DeliveryStatus.DELIVERED;
      });

      expect(channelSendsByChat.get(aliceDestDeId)).toHaveLength(1);

      // Re-clicking Retry after delivery completed must refuse duplication!
      const secondRetryAttempt = await runtime.reportingService.retryFailedDelivery(
        alice.id,
        aliceFailed?.id ?? '',
      );
      expect(secondRetryAttempt).toMatchObject({ ok: false, reason: 'ALREADY_DELIVERED' });
      expect(channelSendsByChat.get(aliceDestDeId)).toHaveLength(1);

      // Updated Alice /stats now shows 2 successful, 0 failed!
      const aliceStatsAfter = await runtime.reportingService.getUserStatistics(alice.id);
      expect(aliceStatsAfter.successfulDeliveries).toBe(2);
      expect(aliceStatsAfter.failedDeliveries).toBe(0);
    }, 60_000);

    it('paginates a large delivery history (65 records across 13 pages) efficiently without loading unlimited rows', async () => {
      const prisma = runtime.db.prisma;
      const largeTgId = 974_000_000 + RUN_SEED;

      const user = await runtime.repositories.users.upsertByTelegramUserId({
        telegramUserId: String(largeTgId),
        firstName: 'LargeHistoryUser',
      });
      createdUserIds.push(user.id);

      const src = await runtime.repositories.sources.registerActiveForUser({
        userId: user.id,
        telegramChannelId: String(-1009740000000 - RUN_SEED),
        title: 'High Volume Source',
        verifiedAt: new Date(),
      });
      const dest = await runtime.repositories.destinations.createForUser({
        userId: user.id,
        telegramChannelId: String(-1009741000000 - RUN_SEED),
        title: 'High Volume PT',
        targetLanguage: 'pt',
        botCanPost: true,
        lastVerifiedAt: new Date(),
      });

      // Bulk-create 65 processed incoming messages + 65 deliveries (50 DELIVERED, 15 FAILED)
      const baseTime = Date.now() - 120_000;
      const msgRows = Array.from({ length: 65 }, (_, i) => ({
        id: `im_lg_${RUN_ID}_${i}`,
        userId: user.id,
        sourceId: src.id,
        telegramChannelId: src.telegramChannelId,
        telegramMessageId: String(80_000 + i),
        messageType: IncomingMessageType.TEXT,
        textContent: `Bulk post #${i}`,
        status: IncomingMessageStatus.PROCESSED,
        receivedAt: new Date(baseTime + i * 1_000),
        processedAt: new Date(baseTime + i * 1_000 + 200),
      }));
      await prisma.incomingMessage.createMany({ data: msgRows });

      const translation = await prisma.translation.create({
        data: {
          sourceIncomingMessageId: msgRows[0]?.id ?? null,
          contentFingerprint: `fp_lg_${RUN_ID}`,
          configFingerprint: 'default',
          targetLanguage: 'pt',
          translatedContent: 'Texto traduzido',
          provider: `openai:${MOCK_OPENAI_MODEL}`,
          status: TranslationStatus.COMPLETED,
        },
      });

      const deliveryRows = msgRows.map((m, i) => {
        const isFailed = i < 15;
        return {
          id: `dl_lg_${RUN_ID}_${i}`,
          userId: user.id,
          incomingMessageId: m.id,
          destinationId: dest.id,
          translationId: translation.id,
          idempotencyKey: `delivery:${user.id}:${m.id}:${dest.id}`,
          status: isFailed ? DeliveryStatus.FAILED : DeliveryStatus.DELIVERED,
          attemptCount: isFailed ? 3 : 1,
          telegramDestinationMessageId: isFailed ? null : String(900_000 + i),
          lastError: isFailed ? `Bulk failure #${i}` : null,
          createdAt: new Date(baseTime + i * 1_000 + 500),
          deliveredAt: isFailed ? null : new Date(baseTime + i * 1_000 + 800),
        };
      });
      await prisma.delivery.createMany({ data: deliveryRows });

      // Page 1: returns ONLY 5 items (most recent first: #64..#60)
      const page1 = await runtime.reportingService.getDeliveryHistoryPage(user.id, {
        page: 1,
        pageSize: 5,
        filter: 'all',
      });
      expect(page1.items).toHaveLength(5);
      expect(page1.totalCount).toBe(65);
      expect(page1.totalPages).toBe(13);
      expect(page1.hasPreviousPage).toBe(false);
      expect(page1.hasNextPage).toBe(true);
      expect(page1.failedCount).toBe(15);
      expect(page1.items[0]?.incomingMessage.telegramMessageId).toBe('80064');

      // Page 2 via Telegram inline callback navigation
      await bot.handleUpdate(
        makePrivateCallback(largeTgId, buildHistoryPageCallbackData('all', 2)),
      );
      const page2Reply = privateRepliesByUser.get(String(largeTgId))?.at(-1);
      expect(page2Reply?.text).toContain('Delivery History — Page 2 of 13 (65 total)');
      const page2BtnLabels = page2Reply?.markup?.inline_keyboard.flat().map((b) => b.text) ?? [];
      expect(page2BtnLabels).toContain('« Previous');
      expect(page2BtnLabels).toContain('Next »');

      // Out-of-range page (99) clamps safely to page 13
      const lastPage = await runtime.reportingService.getDeliveryHistoryPage(user.id, {
        page: 99,
        pageSize: 5,
        filter: 'all',
      });
      expect(lastPage.page).toBe(13);
      expect(lastPage.items).toHaveLength(5);
      expect(lastPage.hasNextPage).toBe(false);
      expect(lastPage.hasPreviousPage).toBe(true);

      // Failed filter paginates 15 failed records across 3 pages cleanly
      const failedPage1 = await runtime.reportingService.getDeliveryHistoryPage(user.id, {
        page: 1,
        pageSize: 5,
        filter: 'failed',
      });
      expect(failedPage1.totalCount).toBe(15);
      expect(failedPage1.totalPages).toBe(3);
      expect(failedPage1.items).toHaveLength(5);
      expect(failedPage1.items.every((item) => item.status === DeliveryStatus.FAILED)).toBe(true);

      // /stats aggregates all 65 cleanly via indexed SQL queries
      const stats = await runtime.reportingService.getUserStatistics(user.id);
      expect(stats.totalPostsProcessed).toBe(65);
      expect(stats.totalDeliveries).toBe(65);
      expect(stats.successfulDeliveries).toBe(50);
      expect(stats.failedDeliveries).toBe(15);
      expect(stats.translationsPerformed).toBe(1);
      expect(stats.mostRecentSuccessfulDelivery?.sourceMessageId).toBe('80064');
    }, 45_000);
  },
);
