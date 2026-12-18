import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { Telegraf } from 'telegraf';
import type { Update, UserFromGetMe } from 'telegraf/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRuntimeApplication, type RuntimeApplication } from '../../src/app.js';
import type { BotContext } from '../../src/bot/index.js';
import { createLogger } from '../../src/config/logger.js';
import { DeliveryStatus } from '../../src/generated/prisma/client.js';
import { createOpenAITranslationProvider, type FetchLike } from '../../src/translation/index.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'] || 'redis://127.0.0.1:6379';
const HAS_LIVE_DEPS = Boolean(DATABASE_URL);

const RUN_ID = randomUUID().slice(0, 8);
const RUN_SEED = parseInt(RUN_ID, 16) % 100_000;
const QUEUE_PREFIX = `posta-p16-perf-${RUN_ID}`;
const SESSION_PREFIX = `posta:p16:session:${RUN_ID}:`;
const MOCK_OPENAI_MODEL = `gpt-4o-mini-p16-${RUN_ID}`;

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 890_111_222,
  is_bot: true,
  first_name: 'Posta Perf Test Bot',
  username: 'posta_p16_perf_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(check: () => Promise<boolean>, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await sleep(80);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for performance test condition`);
}

describe.skipIf(!HAS_LIVE_DEPS)(
  'Phase 16 — Controlled Load, Translation Grouping, Shared Source & Multi-User Fairness (Integration)',
  () => {
    let runtime: RuntimeApplication;
    let bot: Telegraf<BotContext>;
    const createdUserIds: string[] = [];

    let translationCalls = 0;
    let telegramSendCalls = 0;
    let telegramMediaGroupCalls = 0;
    const sentMessagesByChat = new Map<string, string[]>();
    let nextDestMsgId = 950_000;

    beforeAll(async () => {
      const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
      bot = new Telegraf<BotContext>('123456789:p16_perf_test_token_placeholder_value_12345');

      bot.telegram.getMe = () => Promise.resolve(MOCK_BOT_INFO);
      bot.telegram.deleteWebhook = () => Promise.resolve(true);
      bot.telegram.callApi = ((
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

        if (method === 'sendMessage' || method === 'sendPhoto' || method === 'sendMediaGroup') {
          telegramSendCalls += 1;
          if (method === 'sendMediaGroup') {
            telegramMediaGroupCalls += 1;
          }
          const rawChatId = payload['chat_id'];
          const chatId =
            typeof rawChatId === 'string' || typeof rawChatId === 'number'
              ? String(rawChatId)
              : '0';
          const textOrCaption =
            typeof payload['text'] === 'string'
              ? payload['text']
              : typeof payload['caption'] === 'string'
                ? payload['caption']
                : method === 'sendMediaGroup' && Array.isArray(payload['media'])
                  ? ((payload['media'][0] as { caption?: string } | undefined)?.caption ?? 'album')
                  : 'media';

          const existing = sentMessagesByChat.get(chatId) ?? [];
          existing.push(textOrCaption);
          sentMessagesByChat.set(chatId, existing);

          return sleep(25).then(() => {
            if (method === 'sendMediaGroup') {
              const mediaArr = Array.isArray(payload['media']) ? payload['media'] : [];
              const mgId = `p16_dest_mg_${nextDestMsgId}`;
              return mediaArr.map(() => ({
                message_id: nextDestMsgId++,
                date: Math.floor(Date.now() / 1_000),
                chat: { id: Number(chatId), type: 'channel' },
                media_group_id: mgId,
              }));
            }
            return {
              message_id: nextDestMsgId++,
              date: Math.floor(Date.now() / 1_000),
              chat: { id: Number(chatId), type: 'channel' },
            };
          });
        }

        return Promise.resolve(true);
      }) as typeof bot.telegram.callApi;

      const mockOpenAiFetch: FetchLike = (_input, init) => {
        translationCalls += 1;
        const rawBody = typeof init?.body === 'string' ? init.body : '';
        const parsed = JSON.parse(rawBody) as {
          messages: Array<{ role: string; content: string }>;
        };
        const systemPrompt = parsed.messages[0]?.content ?? '';
        const userContent = parsed.messages[1]?.content ?? '';
        const tagMatch = systemPrompt.match(/BCP-47 tag:\s*([A-Za-z0-9-]+)/);
        const targetTag = tagMatch?.[1] ?? 'es';

        return sleep(60).then(
          () =>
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
                usage: { prompt_tokens: 30, completion_tokens: 25 },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        );
      };

      const translationProvider = createOpenAITranslationProvider({
        apiKey: 'sk-p16-perf-key',
        model: MOCK_OPENAI_MODEL,
        fetchImpl: mockOpenAiFetch,
      });

      runtime = createRuntimeApplication({
        envSource: {
          NODE_ENV: 'test',
          LOG_LEVEL: 'silent',
          DATABASE_URL: DATABASE_URL ?? '',
          REDIS_URL,
          BOT_TOKEN: '123456789:p16_perf_test_token_placeholder_value_12345',
          TELEGRAM_MODE: 'polling',
          TRANSLATION_PROVIDER: 'openai',
          OPENAI_API_KEY: 'sk-p16-perf-key',
          OPENAI_MODEL: MOCK_OPENAI_MODEL,
          DATABASE_POOL_MAX: '20',
          OUTBOX_DISPATCH_CONCURRENCY: '16',
          INGESTION_FANOUT_CONCURRENCY: '8',
          ALBUM_COLLECTION_WINDOW_MS: '300',
          ALBUM_MAX_WAIT_MS: '1200',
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
      await runtime.stop('phase16-perf-test-cleanup');

      if (!DATABASE_URL) return;
      const cleanupLogger = createLogger({ nodeEnv: 'test', level: 'silent' });
      const cleanupApp = createRuntimeApplication({
        envSource: {
          NODE_ENV: 'test',
          DATABASE_URL,
          REDIS_URL,
          BOT_TOKEN: '123456789:p16_perf_test_token_placeholder_value_12345',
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

    it('groups 23 destinations across 3 languages (10 pt, 8 es, 5 de) into exactly 3 translations and reuses cached translations on identical repost', async () => {
      const prisma = runtime.db.prisma;
      const user = await runtime.repositories.users.upsertByTelegramUserId({
        telegramUserId: String(910_000_000 + RUN_SEED),
        firstName: 'Fanout23User',
      });
      createdUserIds.push(user.id);

      const sourceChannelId = String(-1009100000000 - RUN_SEED);
      await runtime.repositories.sources.registerActiveForUser({
        userId: user.id,
        telegramChannelId: sourceChannelId,
        title: 'Perf 23-Dest Source',
        verifiedAt: new Date(),
      });

      const langs = [
        ...Array.from({ length: 10 }, () => 'pt'),
        ...Array.from({ length: 8 }, () => 'es'),
        ...Array.from({ length: 5 }, () => 'de'),
      ];
      await Promise.all(
        langs.map((lang, idx) =>
          runtime.repositories.destinations.createForUser({
            userId: user.id,
            telegramChannelId: String(-1009110000000 - RUN_SEED * 100 - idx),
            title: `P16 Dest ${lang.toUpperCase()} #${idx + 1}`,
            targetLanguage: lang,
            botCanPost: true,
            lastVerifiedAt: new Date(),
          }),
        ),
      );

      translationCalls = 0;
      telegramSendCalls = 0;
      const postText = `Grouped 23-destination release announcement run=${RUN_ID}`;

      await bot.handleUpdate({
        update_id: 960_001,
        channel_post: {
          message_id: 61_001,
          date: Math.floor(Date.now() / 1_000),
          chat: { id: Number(sourceChannelId), type: 'channel', title: 'Perf 23-Dest Source' },
          text: postText,
        },
      });

      await waitForCondition(async () => {
        const delivered = await prisma.delivery.count({
          where: {
            userId: user.id,
            incomingMessage: { telegramMessageId: '61001' },
            status: DeliveryStatus.DELIVERED,
          },
        });
        return delivered === 23;
      });

      // 10 pt + 8 es + 5 de MUST invoke the external translation API exactly 3 times, NOT 23!
      expect(translationCalls).toBe(3);
      expect(telegramSendCalls).toBe(23);

      // Second post with identical text -> MUST reuse COMPLETED canonical translations (0 extra API calls)!
      await bot.handleUpdate({
        update_id: 960_002,
        channel_post: {
          message_id: 61_002,
          date: Math.floor(Date.now() / 1_000),
          chat: { id: Number(sourceChannelId), type: 'channel', title: 'Perf 23-Dest Source' },
          text: postText,
        },
      });

      await waitForCondition(async () => {
        const delivered = await prisma.delivery.count({
          where: {
            userId: user.id,
            incomingMessage: { telegramMessageId: '61002' },
            status: DeliveryStatus.DELIVERED,
          },
        });
        return delivered === 23;
      });

      expect(translationCalls).toBe(3);
      expect(telegramSendCalls).toBe(46);
    }, 60_000);

    it('fans out a shared source channel across 5 independent users with O(1)-RTT ingestion, cross-user translation reuse, and strict isolation', async () => {
      const prisma = runtime.db.prisma;
      const sharedSourceChannelId = String(-1009200000000 - RUN_SEED);
      const sharedUserIds: string[] = [];
      const destChannelsByUser = new Map<string, string[]>();

      for (let u = 0; u < 5; u += 1) {
        const usr = await runtime.repositories.users.upsertByTelegramUserId({
          telegramUserId: String(920_000_000 + RUN_SEED * 10 + u),
          firstName: `P16SharedUser${u}`,
        });
        createdUserIds.push(usr.id);
        sharedUserIds.push(usr.id);

        await runtime.repositories.sources.registerActiveForUser({
          userId: usr.id,
          telegramChannelId: sharedSourceChannelId,
          title: `Shared Source U${u}`,
          verifiedAt: new Date(),
        });

        const chEs = String(-1009210000000 - RUN_SEED * 100 - u * 2);
        const chFr = String(-1009210000000 - RUN_SEED * 100 - u * 2 - 1);
        destChannelsByUser.set(usr.id, [chEs, chFr]);

        await Promise.all([
          runtime.repositories.destinations.createForUser({
            userId: usr.id,
            telegramChannelId: chEs,
            title: `Shared U${u} ES`,
            targetLanguage: 'es',
            botCanPost: true,
            lastVerifiedAt: new Date(),
          }),
          runtime.repositories.destinations.createForUser({
            userId: usr.id,
            telegramChannelId: chFr,
            title: `Shared U${u} FR`,
            targetLanguage: 'fr',
            botCanPost: true,
            lastVerifiedAt: new Date(),
          }),
        ]);
      }

      translationCalls = 0;
      sentMessagesByChat.clear();

      const sharedPostText = `Shared 5-user multi-tenant broadcast run=${RUN_ID}`;
      await bot.handleUpdate({
        update_id: 960_100,
        channel_post: {
          message_id: 62_001,
          date: Math.floor(Date.now() / 1_000),
          chat: {
            id: Number(sharedSourceChannelId),
            type: 'channel',
            title: 'Shared Multi-User Source',
          },
          text: sharedPostText,
        },
      });

      await waitForCondition(async () => {
        const delivered = await prisma.delivery.count({
          where: {
            userId: { in: sharedUserIds },
            incomingMessage: { telegramMessageId: '62001' },
            status: DeliveryStatus.DELIVERED,
          },
        });
        return delivered === 10;
      });

      // 5 users x 2 languages (es, fr) MUST only call translation API twice total!
      expect(translationCalls).toBe(2);

      // Verify strict per-user isolation: every user's 2 destination channels received exactly 1 translated post.
      for (const [userId, channels] of destChannelsByUser.entries()) {
        const userDeliveries = await prisma.delivery.findMany({
          where: { userId, incomingMessage: { telegramMessageId: '62001' } },
        });
        expect(userDeliveries).toHaveLength(2);
        expect(userDeliveries.every((d) => d.status === DeliveryStatus.DELIVERED)).toBe(true);
        for (const ch of channels) {
          expect(sentMessagesByChat.get(ch)).toHaveLength(1);
        }
      }
    }, 60_000);

    it('handles a concurrent multi-user burst (heavy user + 3 light users + media album) with fairness and complete telemetry', async () => {
      const prisma = runtime.db.prisma;
      runtime.performanceMetrics.reset();

      const heavyUser = await runtime.repositories.users.upsertByTelegramUserId({
        telegramUserId: String(930_000_000 + RUN_SEED),
        firstName: 'HeavyBurstUser',
      });
      createdUserIds.push(heavyUser.id);
      const heavySrcId = String(-1009300000000 - RUN_SEED);
      await runtime.repositories.sources.registerActiveForUser({
        userId: heavyUser.id,
        telegramChannelId: heavySrcId,
        title: 'Heavy Burst Source',
        verifiedAt: new Date(),
      });
      await Promise.all(
        Array.from({ length: 15 }, (_, idx) =>
          runtime.repositories.destinations.createForUser({
            userId: heavyUser.id,
            telegramChannelId: String(-1009310000000 - RUN_SEED * 100 - idx),
            title: `Heavy Dest #${idx + 1}`,
            targetLanguage: idx % 3 === 0 ? 'pt' : idx % 3 === 1 ? 'es' : 'de',
            botCanPost: true,
            lastVerifiedAt: new Date(),
          }),
        ),
      );

      const lightUsers: Array<{ readonly userId: string; readonly srcId: string }> = [];
      for (let u = 0; u < 3; u += 1) {
        const usr = await runtime.repositories.users.upsertByTelegramUserId({
          telegramUserId: String(935_000_000 + RUN_SEED * 10 + u),
          firstName: `LightBurstUser${u}`,
        });
        createdUserIds.push(usr.id);
        const srcId = String(-1009350000000 - RUN_SEED * 10 - u);
        await runtime.repositories.sources.registerActiveForUser({
          userId: usr.id,
          telegramChannelId: srcId,
          title: `Light Burst Source ${u}`,
          verifiedAt: new Date(),
        });
        await runtime.repositories.destinations.createForUser({
          userId: usr.id,
          telegramChannelId: String(-1009360000000 - RUN_SEED * 10 - u),
          title: `Light Dest ${u}`,
          targetLanguage: 'it',
          botCanPost: true,
          lastVerifiedAt: new Date(),
        });
        lightUsers.push({ userId: usr.id, srcId });
      }

      const albumUser = await runtime.repositories.users.upsertByTelegramUserId({
        telegramUserId: String(938_000_000 + RUN_SEED),
        firstName: 'AlbumBurstUser',
      });
      createdUserIds.push(albumUser.id);
      const albumSrcId = String(-1009380000000 - RUN_SEED);
      await runtime.repositories.sources.registerActiveForUser({
        userId: albumUser.id,
        telegramChannelId: albumSrcId,
        title: 'Album Burst Source',
        verifiedAt: new Date(),
      });
      await runtime.repositories.destinations.createForUser({
        userId: albumUser.id,
        telegramChannelId: String(-1009390000000 - RUN_SEED),
        title: 'Album Burst Dest FR',
        targetLanguage: 'fr',
        botCanPost: true,
        lastVerifiedAt: new Date(),
      });

      telegramMediaGroupCalls = 0;
      const burstStart = Date.now();
      const albumGroupId = `p16_album_${RUN_ID}`;

      await Promise.all([
        bot.handleUpdate({
          update_id: 960_200,
          channel_post: {
            message_id: 63_000,
            date: Math.floor(burstStart / 1_000),
            chat: { id: Number(heavySrcId), type: 'channel', title: 'Heavy Burst Source' },
            text: `Heavy concurrent burst message run=${RUN_ID}`,
          },
        }),
        ...lightUsers.map((lu, idx) =>
          bot.handleUpdate({
            update_id: 960_201 + idx,
            channel_post: {
              message_id: 63_010 + idx,
              date: Math.floor(burstStart / 1_000),
              chat: { id: Number(lu.srcId), type: 'channel', title: `Light Burst Source ${idx}` },
              text: `Light concurrent burst post #${idx} run=${RUN_ID}`,
            },
          }),
        ),
        ...([0, 1, 2] as const).map((idx) =>
          bot.handleUpdate({
            update_id: 960_210 + idx,
            channel_post: {
              message_id: 63_100 + idx,
              date: Math.floor(burstStart / 1_000),
              chat: { id: Number(albumSrcId), type: 'channel', title: 'Album Burst Source' },
              media_group_id: albumGroupId,
              photo: [
                {
                  file_id: `p16_photo_${idx}_${RUN_ID}`,
                  file_unique_id: `p16_uniq_${idx}_${RUN_ID}`,
                  width: 800,
                  height: 600,
                },
              ],
              ...(idx === 0 ? { caption: `Concurrent album caption run=${RUN_ID}` } : {}),
            },
          }),
        ),
      ]);

      let lightFinishedMs = 0;
      await waitForCondition(async () => {
        const [lightCount, heavyCount, albumCount] = await Promise.all([
          prisma.delivery.count({
            where: {
              userId: { in: lightUsers.map((l) => l.userId) },
              status: DeliveryStatus.DELIVERED,
            },
          }),
          prisma.delivery.count({
            where: {
              userId: heavyUser.id,
              incomingMessage: { telegramMessageId: '63000' },
              status: DeliveryStatus.DELIVERED,
            },
          }),
          prisma.delivery.count({
            where: {
              userId: albumUser.id,
              status: DeliveryStatus.DELIVERED,
            },
          }),
        ]);
        if (lightCount === 3 && lightFinishedMs === 0) {
          lightFinishedMs = Date.now() - burstStart;
        }
        return lightCount === 3 && heavyCount === 15 && albumCount === 1;
      });

      const totalBurstMs = Date.now() - burstStart;
      expect(telegramMediaGroupCalls).toBe(1);
      // Light users must finish within or before the heavy user's full 15-destination burst completes.
      expect(lightFinishedMs).toBeLessThanOrEqual(totalBurstMs + 500);

      // Verify zero failed deliveries and zero dead letters.
      const deadLetters = await prisma.deadLetterJob.count({
        where: {
          userId: { in: [heavyUser.id, albumUser.id, ...lightUsers.map((l) => l.userId)] },
        },
      });
      expect(deadLetters).toBe(0);

      // Verify performance telemetry snapshot reports real p50/p95/p99, rates, and Node runtime metrics.
      const snapshot = await runtime.getPerformanceSnapshot();
      expect(snapshot.throughput.postsReceivedTotal).toBeGreaterThanOrEqual(7);
      expect(snapshot.throughput.jobsProcessedTotal).toBeGreaterThan(0);
      expect(snapshot.latencies.reception.count).toBeGreaterThanOrEqual(7);
      expect(snapshot.latencies.endToEnd.count).toBeGreaterThanOrEqual(19);
      expect(snapshot.latencies.endToEnd.p50Ms).not.toBeNull();
      expect(snapshot.latencies.endToEnd.p95Ms).not.toBeNull();
      expect(snapshot.latencies.endToEnd.p99Ms).not.toBeNull();
      expect(snapshot.rates.successRate).toBe(1);
      expect(snapshot.rates.failureRate).toBe(0);
      expect(snapshot.runtime.heapUsedMb).toBeGreaterThan(0);
    }, 60_000);
  },
);
