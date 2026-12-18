import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { Telegraf } from 'telegraf';
import type { Update, UserFromGetMe } from 'telegraf/types';
import { createRuntimeApplication } from '../src/app.js';
import type { BotContext } from '../src/bot/index.js';
import { createLogger } from '../src/config/logger.js';
import { DeliveryStatus } from '../src/generated/prisma/client.js';
import { computeNearestRankPercentile } from '../src/performance/index.js';
import { createOpenAITranslationProvider, type FetchLike } from '../src/translation/index.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'] || 'redis://127.0.0.1:6379';
const SIMULATED_TRANSLATION_MS = Number(process.env['BENCH_TRANSLATION_MS'] ?? '180');
const SIMULATED_TELEGRAM_MS = Number(process.env['BENCH_TELEGRAM_MS'] ?? '40');
const LABEL = process.env['BENCH_LABEL'] ?? 'run';

if (!DATABASE_URL) {
  throw new Error('DATABASE_URL must be configured in .env to run benchmark-pipeline.ts');
}

const RUN_ID = randomUUID().slice(0, 8);
const RUN_SEED = parseInt(RUN_ID, 16) % 100_000;
const QUEUE_PREFIX = `posta-bench-${RUN_ID}`;
const SESSION_PREFIX = `posta:bench:session:${RUN_ID}:`;
const MOCK_OPENAI_MODEL = `gpt-4o-mini-bench-${RUN_ID}`;

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 800_111_222,
  is_bot: true,
  first_name: 'Posta Perf Benchmark Bot',
  username: 'posta_perf_bench_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(80);
  }
  throw new Error(`Benchmark wait timed out after ${timeoutMs}ms`);
}

function summarize(values: readonly number[]) {
  if (values.length === 0) {
    return { count: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    avgMs: Math.round(sum / sorted.length),
    p50Ms: Math.round(computeNearestRankPercentile(sorted, 0.5)),
    p95Ms: Math.round(computeNearestRankPercentile(sorted, 0.95)),
    p99Ms: Math.round(computeNearestRankPercentile(sorted, 0.99)),
    maxMs: Math.round(sorted[sorted.length - 1] ?? 0),
  };
}

async function main(): Promise<void> {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
  const bot = new Telegraf<BotContext>('123456789:bench_perf_token_placeholder_value_12345');

  let nextDestMsgId = 900_000;
  let telegramSendCount = 0;
  let translationApiCount = 0;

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
      telegramSendCount += 1;
      const rawChatId = payload['chat_id'];
      const chatId =
        typeof rawChatId === 'string' || typeof rawChatId === 'number' ? String(rawChatId) : '0';
      return sleep(SIMULATED_TELEGRAM_MS).then(() => {
        if (method === 'sendMediaGroup') {
          const mediaArr = Array.isArray(payload['media']) ? payload['media'] : [];
          const mgId = `bench_dest_mg_${nextDestMsgId}`;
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
    translationApiCount += 1;
    const rawBody = typeof init?.body === 'string' ? init.body : '';
    const parsed = JSON.parse(rawBody) as { messages: Array<{ role: string; content: string }> };
    const systemPrompt = parsed.messages[0]?.content ?? '';
    const userContent = parsed.messages[1]?.content ?? '';
    const tagMatch = systemPrompt.match(/BCP-47 tag:\s*([A-Za-z0-9-]+)/);
    const targetTag = tagMatch?.[1] ?? 'es';

    return sleep(SIMULATED_TRANSLATION_MS).then(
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
            usage: { prompt_tokens: 40, completion_tokens: 30 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
  };

  const translationProvider = createOpenAITranslationProvider({
    apiKey: 'sk-bench-perf-key',
    model: MOCK_OPENAI_MODEL,
    fetchImpl: mockOpenAiFetch,
  });

  const runtime = createRuntimeApplication({
    envSource: {
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_URL,
      REDIS_URL,
      BOT_TOKEN: '123456789:bench_perf_token_placeholder_value_12345',
      TELEGRAM_MODE: 'polling',
      TRANSLATION_PROVIDER: 'openai',
      OPENAI_API_KEY: 'sk-bench-perf-key',
      OPENAI_MODEL: MOCK_OPENAI_MODEL,
      ALBUM_COLLECTION_WINDOW_MS: '400',
      ALBUM_MAX_WAIT_MS: '1500',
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

  const createdUserIds: string[] = [];
  const prisma = runtime.db.prisma;

  try {
    await runtime.start();

    // Measure raw Neon single-query RTT for context
    const rttSamples: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const t0 = performance.now();
      await prisma.$queryRaw`SELECT 1`;
      rttSamples.push(performance.now() - t0);
    }
    const neonRtt = summarize(rttSamples);

    // =========================================================================
    // WORKLOAD 1: Ordinary Text Posts (N = 8, 1 user -> 1 destination)
    // =========================================================================
    const w1User = await runtime.repositories.users.upsertByTelegramUserId({
      telegramUserId: String(810_000_000 + RUN_SEED),
      firstName: 'BenchSingle',
    });
    createdUserIds.push(w1User.id);
    const w1SrcId = String(-1008100000000 - RUN_SEED);
    await runtime.repositories.sources.registerActiveForUser({
      userId: w1User.id,
      telegramChannelId: w1SrcId,
      title: 'Bench Single Source',
      verifiedAt: new Date(),
    });
    await runtime.repositories.destinations.createForUser({
      userId: w1User.id,
      telegramChannelId: String(-1008110000000 - RUN_SEED),
      title: 'Bench Single Dest ES',
      targetLanguage: 'es',
      botCanPost: true,
      lastVerifiedAt: new Date(),
    });

    runtime.performanceMetrics.reset();
    translationApiCount = 0;
    telegramSendCount = 0;

    const w1E2E: number[] = [];
    const w1Count = 6;
    for (let i = 0; i < w1Count; i += 1) {
      const msgId = 10_000 + i;
      const t0 = Date.now();
      await bot.handleUpdate({
        update_id: 700_000 + i,
        channel_post: {
          message_id: msgId,
          date: Math.floor(t0 / 1_000),
          chat: { id: Number(w1SrcId), type: 'channel', title: 'Bench Single Source' },
          text: `Ordinary benchmark post #${i} run=${RUN_ID}`,
        },
      });
      await waitFor(async () => {
        const d = await prisma.delivery.findFirst({
          where: { userId: w1User.id, incomingMessage: { telegramMessageId: String(msgId) } },
        });
        return d?.status === DeliveryStatus.DELIVERED;
      });
      w1E2E.push(Date.now() - t0);
    }
    const w1Metrics = await runtime.getPerformanceSnapshot();

    // =========================================================================
    // WORKLOAD 2: Translation Grouping Fan-Out (1 user -> 23 destinations: 10 pt, 8 es, 5 de)
    // =========================================================================
    const w2User = await runtime.repositories.users.upsertByTelegramUserId({
      telegramUserId: String(820_000_000 + RUN_SEED),
      firstName: 'BenchFanout23',
    });
    createdUserIds.push(w2User.id);
    const w2SrcId = String(-1008200000000 - RUN_SEED);
    await runtime.repositories.sources.registerActiveForUser({
      userId: w2User.id,
      telegramChannelId: w2SrcId,
      title: 'Bench 23-Dest Source',
      verifiedAt: new Date(),
    });
    const fanoutLangs = [
      ...Array.from({ length: 10 }, () => 'pt'),
      ...Array.from({ length: 8 }, () => 'es'),
      ...Array.from({ length: 5 }, () => 'de'),
    ];
    for (let i = 0; i < fanoutLangs.length; i += 1) {
      const lang = fanoutLangs[i] ?? 'es';
      await runtime.repositories.destinations.createForUser({
        userId: w2User.id,
        telegramChannelId: String(-1008210000000 - RUN_SEED * 100 - i),
        title: `Fanout Dest ${lang.toUpperCase()} #${i + 1}`,
        targetLanguage: lang,
        botCanPost: true,
        lastVerifiedAt: new Date(),
      });
    }

    runtime.performanceMetrics.reset();
    translationApiCount = 0;
    telegramSendCount = 0;
    const w2Start = Date.now();
    await bot.handleUpdate({
      update_id: 710_000,
      channel_post: {
        message_id: 20_000,
        date: Math.floor(w2Start / 1_000),
        chat: { id: Number(w2SrcId), type: 'channel', title: 'Bench 23-Dest Source' },
        text: `Multi-destination grouped translation broadcast run=${RUN_ID}`,
      },
    });
    await waitFor(async () => {
      const delivered = await prisma.delivery.count({
        where: {
          userId: w2User.id,
          incomingMessage: { telegramMessageId: '20000' },
          status: DeliveryStatus.DELIVERED,
        },
      });
      return delivered === 23;
    });
    const w2TotalMs = Date.now() - w2Start;
    const w2Translations = translationApiCount;
    const w2Deliveries = telegramSendCount;
    const w2Metrics = await runtime.getPerformanceSnapshot();

    // =========================================================================
    // WORKLOAD 3: Shared Source Multi-User Fan-Out (5 users sharing 1 source, 2 dests each = 10 deliveries)
    // =========================================================================
    const w3SrcId = String(-1008300000000 - RUN_SEED);
    const w3Users: string[] = [];
    for (let u = 0; u < 5; u += 1) {
      const usr = await runtime.repositories.users.upsertByTelegramUserId({
        telegramUserId: String(830_000_000 + RUN_SEED * 10 + u),
        firstName: `SharedUser${u}`,
      });
      createdUserIds.push(usr.id);
      w3Users.push(usr.id);
      await runtime.repositories.sources.registerActiveForUser({
        userId: usr.id,
        telegramChannelId: w3SrcId,
        title: `Shared Source U${u}`,
        verifiedAt: new Date(),
      });
      await runtime.repositories.destinations.createForUser({
        userId: usr.id,
        telegramChannelId: String(-1008310000000 - RUN_SEED * 100 - u * 2),
        title: `Shared U${u} ES`,
        targetLanguage: 'es',
        botCanPost: true,
        lastVerifiedAt: new Date(),
      });
      await runtime.repositories.destinations.createForUser({
        userId: usr.id,
        telegramChannelId: String(-1008310000000 - RUN_SEED * 100 - u * 2 - 1),
        title: `Shared U${u} FR`,
        targetLanguage: 'fr',
        botCanPost: true,
        lastVerifiedAt: new Date(),
      });
    }

    runtime.performanceMetrics.reset();
    translationApiCount = 0;
    telegramSendCount = 0;
    const w3Start = Date.now();
    const w3IngestStart = performance.now();
    await bot.handleUpdate({
      update_id: 720_000,
      channel_post: {
        message_id: 30_000,
        date: Math.floor(w3Start / 1_000),
        chat: { id: Number(w3SrcId), type: 'channel', title: 'Shared Source' },
        text: `Shared source multi-user post run=${RUN_ID}`,
      },
    });
    const w3IngestMs = Math.round(performance.now() - w3IngestStart);
    await waitFor(async () => {
      const delivered = await prisma.delivery.count({
        where: {
          userId: { in: w3Users },
          incomingMessage: { telegramMessageId: '30000' },
          status: DeliveryStatus.DELIVERED,
        },
      });
      return delivered === 10;
    });
    const w3TotalMs = Date.now() - w3Start;
    const w3Translations = translationApiCount;
    const w3Metrics = await runtime.getPerformanceSnapshot();

    // =========================================================================
    // WORKLOAD 4: Multi-User Concurrent Burst + Fairness (Heavy user 23 dests + 3 light users 1 dest each)
    // =========================================================================
    const lightUsers: Array<{ readonly userId: string; readonly srcId: string }> = [];
    for (let u = 0; u < 3; u += 1) {
      const usr = await runtime.repositories.users.upsertByTelegramUserId({
        telegramUserId: String(840_000_000 + RUN_SEED * 10 + u),
        firstName: `LightUser${u}`,
      });
      createdUserIds.push(usr.id);
      const srcId = String(-1008400000000 - RUN_SEED * 10 - u);
      await runtime.repositories.sources.registerActiveForUser({
        userId: usr.id,
        telegramChannelId: srcId,
        title: `Light Source ${u}`,
        verifiedAt: new Date(),
      });
      await runtime.repositories.destinations.createForUser({
        userId: usr.id,
        telegramChannelId: String(-1008410000000 - RUN_SEED * 10 - u),
        title: `Light Dest ${u}`,
        targetLanguage: 'it',
        botCanPost: true,
        lastVerifiedAt: new Date(),
      });
      lightUsers.push({ userId: usr.id, srcId });
    }

    runtime.performanceMetrics.reset();
    const w4Start = Date.now();
    // Fire heavy user (23 destinations) + 3 light users simultaneously!
    await Promise.all([
      bot.handleUpdate({
        update_id: 730_000,
        channel_post: {
          message_id: 40_000,
          date: Math.floor(w4Start / 1_000),
          chat: { id: Number(w2SrcId), type: 'channel', title: 'Bench 23-Dest Source' },
          text: `Heavy burst broadcast run=${RUN_ID}`,
        },
      }),
      ...lightUsers.map((lu, idx) =>
        bot.handleUpdate({
          update_id: 730_001 + idx,
          channel_post: {
            message_id: 40_010 + idx,
            date: Math.floor(w4Start / 1_000),
            chat: { id: Number(lu.srcId), type: 'channel', title: `Light Source ${idx}` },
            text: `Light user concurrent post #${idx} run=${RUN_ID}`,
          },
        }),
      ),
    ]);

    let lightFinishedMs = 0;
    await waitFor(async () => {
      const lightDone = await prisma.delivery.count({
        where: {
          userId: { in: lightUsers.map((l) => l.userId) },
          status: DeliveryStatus.DELIVERED,
        },
      });
      if (lightDone === 3 && lightFinishedMs === 0) {
        lightFinishedMs = Date.now() - w4Start;
      }
      const heavyDone = await prisma.delivery.count({
        where: {
          userId: w2User.id,
          incomingMessage: { telegramMessageId: '40000' },
          status: DeliveryStatus.DELIVERED,
        },
      });
      return lightDone === 3 && heavyDone === 23;
    });
    const w4TotalMs = Date.now() - w4Start;
    const w4Metrics = await runtime.getPerformanceSnapshot();

    // =========================================================================
    // OUTPUT STRUCTURED BENCHMARK REPORT
    // =========================================================================
    const report = {
      label: LABEL,
      runId: RUN_ID,
      simulatedExternalLatencyMs: {
        translation: SIMULATED_TRANSLATION_MS,
        telegram: SIMULATED_TELEGRAM_MS,
      },
      neonSingleQueryRttMs: neonRtt,
      workload1_singlePostOrdinaryText: {
        postsCount: w1Count,
        wallClockE2E: summarize(w1E2E),
        stageLatencies: w1Metrics.latencies,
        throughput: w1Metrics.throughput,
        runtime: w1Metrics.runtime,
      },
      workload2_fanout23Destinations3Languages: {
        destinations: 23,
        languages: 3,
        translationApiCalls: w2Translations,
        telegramSendCalls: w2Deliveries,
        totalWallClockMs: w2TotalMs,
        stageLatencies: w2Metrics.latencies,
      },
      workload3_sharedSource5Users10Deliveries: {
        users: 5,
        totalDeliveries: 10,
        ingestionWallClockMs: w3IngestMs,
        translationApiCalls: w3Translations,
        totalWallClockMs: w3TotalMs,
        stageLatencies: w3Metrics.latencies,
      },
      workload4_multiUserConcurrentFairness: {
        heavyUserDestinations: 23,
        lightUsers: 3,
        lightUsersAllCompletedMs: lightFinishedMs,
        allCompletedMs: w4TotalMs,
        stageLatencies: w4Metrics.latencies,
        runtime: w4Metrics.runtime,
      },
    };

    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } finally {
    await runtime.stop('benchmark-complete');

    const cleanupApp = createRuntimeApplication({
      envSource: {
        NODE_ENV: 'test',
        DATABASE_URL,
        REDIS_URL,
        BOT_TOKEN: '123456789:bench_perf_token_placeholder_value_12345',
      },
      logger,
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
  }
}

void main();
