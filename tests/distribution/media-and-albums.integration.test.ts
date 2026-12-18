import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { Telegraf, TelegramError as TelegrafApiError } from 'telegraf';
import type { Update, UserFromGetMe } from 'telegraf/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeApplication, type RuntimeApplication } from '../../src/app.js';
import type { BotContext } from '../../src/bot/index.js';
import { createLogger } from '../../src/config/logger.js';
import { TELEGRAM_MAX_CAPTION_LENGTH } from '../../src/distribution/index.js';
import {
  DeliveryStatus,
  MediaGroupStatus,
  OutboxQueue,
  type Destination,
  type User,
} from '../../src/generated/prisma/client.js';
import { createOpenAITranslationProvider, type FetchLike } from '../../src/translation/index.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'] || 'redis://127.0.0.1:6379';
const TEST_RUN_ID = randomUUID().slice(0, 8);
const RUN_SEED = parseInt(TEST_RUN_ID, 16) % 100_000;
const QUEUE_PREFIX = `posta-p13-${TEST_RUN_ID}`;
const SESSION_PREFIX = `posta:test:p13:session:${TEST_RUN_ID}:`;
const MOCK_OPENAI_MODEL = `gpt-4o-mini-p13-${TEST_RUN_ID}`;

const USER_A_TG_ID = String(950_000_000 + RUN_SEED);
const USER_B_TG_ID = String(960_000_000 + RUN_SEED);
const SOURCE_CHANNEL_NUM = -1009500000000 - RUN_SEED;
const SOURCE_CHANNEL_ID = String(SOURCE_CHANNEL_NUM);

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 777_666_555,
  is_bot: true,
  first_name: 'Posta Media Test Bot',
  username: 'posta_p13_media_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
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

const CHANNEL_CHAT = {
  id: SOURCE_CHANNEL_NUM,
  type: 'channel' as const,
  title: 'Phase 13 Media Source',
};

describe('Phase 13: End-to-End Media & Album Distribution Engine (Neon + Redis + BullMQ)', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });

  let runtime: RuntimeApplication | undefined;
  let bot: Telegraf<BotContext>;
  let userA: User;
  let userB: User;
  let destAEs: Destination;
  let destBFr: Destination;
  const createdUserIds: string[] = [];

  let nextDestMsgId = 20_000;
  let nextDestGroupSeq = 1;
  let outboundCalls: CapturedCall[] = [];
  const nextBehaviorByChatAndMethod = new Map<string, Array<() => Promise<unknown>>>();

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
        method === 'sendVoice' ||
        method === 'sendVideoNote' ||
        method === 'sendSticker' ||
        method === 'sendMediaGroup'
      ) {
        const rawChatId = payload['chat_id'];
        const chatId =
          typeof rawChatId === 'string' || typeof rawChatId === 'number' ? String(rawChatId) : '';
        outboundCalls.push({ method, chatId, payload });

        const overrideKey = `${chatId}:${method}`;
        const override = nextBehaviorByChatAndMethod.get(overrideKey)?.shift();
        if (override) {
          return override();
        }

        if (method === 'sendMediaGroup') {
          const mediaArr = Array.isArray(payload['media']) ? payload['media'] : [];
          const destMediaGroupId = `dest_mg_${TEST_RUN_ID}_${nextDestGroupSeq++}`;
          return Promise.resolve(
            mediaArr.map(() => ({
              message_id: (nextDestMsgId += 1),
              date: Math.floor(Date.now() / 1000),
              chat: { id: Number(chatId), type: 'channel', title: 'Mock Dest' },
              media_group_id: destMediaGroupId,
            })),
          );
        }

        return Promise.resolve({
          message_id: (nextDestMsgId += 1),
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
      apiKey: 'sk-test-phase13-integration-key-1234567890',
      model: MOCK_OPENAI_MODEL,
      fetchImpl: mockOpenAiFetch,
    });

    runtime = createRuntimeApplication({
      envSource: {
        NODE_ENV: 'test',
        DATABASE_URL,
        REDIS_URL,
        BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
        ALBUM_COLLECTION_WINDOW_MS: '2500',
        ALBUM_MAX_WAIT_MS: '10000',
        TELEGRAM_PER_CHAT_MIN_INTERVAL_MS: '100',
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
      firstName: 'MediaAlice',
    });
    userB = await runtime.repositories.users.upsertByTelegramUserId({
      telegramUserId: USER_B_TG_ID,
      firstName: 'MediaBob',
    });
    createdUserIds.push(userA.id, userB.id);

    await runtime.repositories.sources.registerActiveForUser({
      userId: userA.id,
      telegramChannelId: SOURCE_CHANNEL_ID,
      title: 'Phase 13 Media Source',
      verifiedAt: new Date(),
    });
    await runtime.repositories.sources.registerActiveForUser({
      userId: userB.id,
      telegramChannelId: SOURCE_CHANNEL_ID,
      title: 'Phase 13 Media Source',
      verifiedAt: new Date(),
    });

    destAEs = await runtime.repositories.destinations.createForUser({
      userId: userA.id,
      telegramChannelId: String(-1009510000000 - RUN_SEED),
      title: 'Alice ES Media Channel',
      targetLanguage: 'es',
      botCanPost: true,
      lastVerifiedAt: new Date(),
    });
    destBFr = await runtime.repositories.destinations.createForUser({
      userId: userB.id,
      telegramChannelId: String(-1009610000000 - RUN_SEED),
      title: 'Bob FR Media Channel',
      targetLanguage: 'fr',
      botCanPost: true,
      lastVerifiedAt: new Date(),
    });
  }, 30_000);

  beforeEach(() => {
    outboundCalls = [];
    nextBehaviorByChatAndMethod.clear();
    installTelegramSpies();
  });

  afterAll(async () => {
    if (runtime) {
      try {
        await runtime.stop('phase13-tests-complete');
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

  it('distributes single photo, photo with caption, video, document, audio, animation, video_note, and sticker preserving metadata & translations', async () => {
    const app = runtime;
    if (!app) throw new Error('Runtime not initialized');

    const baseMsgId = 700_000 + RUN_SEED;
    const baseUpdId = 800_000 + RUN_SEED;
    const nowSec = Math.floor(Date.now() / 1000);

    const updates: Update[] = [
      // 1. Single photo (no caption)
      {
        update_id: baseUpdId + 1,
        channel_post: {
          message_id: baseMsgId + 1,
          date: nowSec,
          chat: CHANNEL_CHAT,
          photo: [
            { file_id: 'single_photo_nocap', file_unique_id: 'u_sp1', width: 800, height: 600 },
          ],
        },
      },
      // 2. Photo with caption
      {
        update_id: baseUpdId + 2,
        channel_post: {
          message_id: baseMsgId + 2,
          date: nowSec,
          chat: CHANNEL_CHAT,
          photo: [
            { file_id: 'single_photo_cap', file_unique_id: 'u_sp2', width: 1280, height: 720 },
          ],
          caption: 'Breaking visual update',
        },
      },
      // 3. Video
      {
        update_id: baseUpdId + 3,
        channel_post: {
          message_id: baseMsgId + 3,
          date: nowSec,
          chat: CHANNEL_CHAT,
          video: {
            file_id: 'single_vid_1',
            file_unique_id: 'u_sv1',
            width: 1920,
            height: 1080,
            duration: 24,
            mime_type: 'video/mp4',
            file_name: 'demo.mp4',
          },
          caption: 'Product demo clip',
        },
      },
      // 4. Document
      {
        update_id: baseUpdId + 4,
        channel_post: {
          message_id: baseMsgId + 4,
          date: nowSec,
          chat: CHANNEL_CHAT,
          document: {
            file_id: 'single_doc_1',
            file_unique_id: 'u_sd1',
            file_name: 'quarterly-report.pdf',
            mime_type: 'application/pdf',
          },
          caption: 'Q4 summary attached',
        },
      },
      // 5. Audio
      {
        update_id: baseUpdId + 5,
        channel_post: {
          message_id: baseMsgId + 5,
          date: nowSec,
          chat: CHANNEL_CHAT,
          audio: {
            file_id: 'single_aud_1',
            file_unique_id: 'u_sa1',
            duration: 185,
            title: 'Weekly Brief',
            performer: 'Host',
          },
          caption: 'Episode 12 audio',
        },
      },
      // 6. Animation (Telegram attaches both animation & document on GIF posts)
      {
        update_id: baseUpdId + 6,
        channel_post: {
          message_id: baseMsgId + 6,
          date: nowSec,
          chat: CHANNEL_CHAT,
          animation: {
            file_id: 'single_anim_1',
            file_unique_id: 'u_sanim1',
            width: 480,
            height: 270,
            duration: 4,
          },
          document: {
            file_id: 'single_anim_1',
            file_unique_id: 'u_sanim1',
            file_name: 'celebrate.mp4',
            mime_type: 'video/mp4',
          },
          caption: 'Release celebration',
        },
      },
      // 7. Video Note (no caption supported)
      {
        update_id: baseUpdId + 7,
        channel_post: {
          message_id: baseMsgId + 7,
          date: nowSec,
          chat: CHANNEL_CHAT,
          video_note: {
            file_id: 'single_vnote_1',
            file_unique_id: 'u_svn1',
            length: 240,
            duration: 12,
          },
        },
      },
      // 8. Sticker
      {
        update_id: baseUpdId + 8,
        channel_post: {
          message_id: baseMsgId + 8,
          date: nowSec,
          chat: CHANNEL_CHAT,
          sticker: {
            file_id: 'single_stk_1',
            file_unique_id: 'u_sstk1',
            type: 'regular',
            width: 512,
            height: 512,
            is_animated: false,
            is_video: false,
            emoji: '🚀',
          },
        },
      },
    ];

    for (const update of updates) {
      await app.sourcePostIngestionService.handleChannelUpdate(update);
    }

    const expectedMsgIds = Array.from({ length: 8 }, (_, idx) => String(baseMsgId + 1 + idx));

    await waitForCondition(async () => {
      const deliveries = await app.db.prisma.delivery.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          incomingMessage: { telegramMessageId: { in: expectedMsgIds } },
        },
      });
      return (
        deliveries.length === 16 && deliveries.every((d) => d.status === DeliveryStatus.DELIVERED)
      );
    }, 45_000);

    // Verify native methods & metadata on User A's ES channel.
    const aliceCalls = outboundCalls.filter((c) => c.chatId === destAEs.telegramChannelId);
    expect(aliceCalls.filter((c) => c.method === 'sendPhoto')).toHaveLength(2);
    expect(
      aliceCalls.find((c) => c.method === 'sendPhoto' && c.payload['photo'] === 'single_photo_cap')
        ?.payload['caption'],
    ).toBe('[es] Breaking visual update');
    expect(aliceCalls.find((c) => c.method === 'sendVideo')?.payload).toMatchObject({
      video: 'single_vid_1',
      width: 1920,
      height: 1080,
      duration: 24,
      supports_streaming: true,
      caption: '[es] Product demo clip',
    });
    expect(aliceCalls.find((c) => c.method === 'sendDocument')?.payload).toMatchObject({
      document: 'single_doc_1',
      caption: '[es] Q4 summary attached',
    });
    expect(aliceCalls.find((c) => c.method === 'sendAudio')?.payload).toMatchObject({
      audio: 'single_aud_1',
      duration: 185,
      title: 'Weekly Brief',
      performer: 'Host',
      caption: '[es] Episode 12 audio',
    });
    expect(aliceCalls.find((c) => c.method === 'sendAnimation')?.payload).toMatchObject({
      animation: 'single_anim_1',
      caption: '[es] Release celebration',
    });
    expect(aliceCalls.find((c) => c.method === 'sendVideoNote')?.payload).toMatchObject({
      video_note: 'single_vnote_1',
      length: 240,
      duration: 12,
    });
    expect(aliceCalls.find((c) => c.method === 'sendSticker')?.payload).toMatchObject({
      sticker: 'single_stk_1',
      emoji: '🚀',
    });
  }, 55_000);

  it('groups out-of-order multi-photo album, deduplicates duplicate updates, chains >1024-char translated caption, and persists full album/item lineage', async () => {
    const app = runtime;
    if (!app) throw new Error('Runtime not initialized');

    const mgId = `album_photos_${TEST_RUN_ID}`;
    const baseMsgId = 710_000 + RUN_SEED;
    const baseUpdId = 810_000 + RUN_SEED;
    const nowSec = Math.floor(Date.now() / 1000);
    const longCaption = `Full album announcement: ${'Detailed engineering update with important launch milestones. '.repeat(22)}`;
    expect(longCaption.length).toBeGreaterThan(TELEGRAM_MAX_CAPTION_LENGTH);

    // Deliver OUT OF ORDER (#3, #1 with long caption, DUPLICATE #3, #2)
    const item3: Update = {
      update_id: baseUpdId + 1,
      channel_post: {
        message_id: baseMsgId + 3,
        date: nowSec,
        chat: CHANNEL_CHAT,
        media_group_id: mgId,
        photo: [{ file_id: 'alb_photo_3', file_unique_id: 'u_ap3', width: 1000, height: 800 }],
      },
    };
    const item1: Update = {
      update_id: baseUpdId + 2,
      channel_post: {
        message_id: baseMsgId + 1,
        date: nowSec,
        chat: CHANNEL_CHAT,
        media_group_id: mgId,
        caption: longCaption,
        photo: [{ file_id: 'alb_photo_1', file_unique_id: 'u_ap1', width: 1000, height: 800 }],
      },
    };
    const item3Duplicate: Update = {
      update_id: baseUpdId + 3,
      channel_post: {
        message_id: baseMsgId + 3,
        date: nowSec,
        chat: CHANNEL_CHAT,
        media_group_id: mgId,
        photo: [{ file_id: 'alb_photo_3', file_unique_id: 'u_ap3', width: 1000, height: 800 }],
      },
    };
    const item2: Update = {
      update_id: baseUpdId + 4,
      channel_post: {
        message_id: baseMsgId + 2,
        date: nowSec,
        chat: CHANNEL_CHAT,
        media_group_id: mgId,
        photo: [{ file_id: 'alb_photo_2', file_unique_id: 'u_ap2', width: 1000, height: 800 }],
      },
    };

    // Deliver OUT OF ORDER concurrently (#3, #1 with long caption, #2) + duplicate #3!
    await Promise.all([
      app.sourcePostIngestionService.handleChannelUpdate(item3),
      app.sourcePostIngestionService.handleChannelUpdate(item1),
      app.sourcePostIngestionService.handleChannelUpdate(item2),
    ]);
    const dupRes = await app.sourcePostIngestionService.handleChannelUpdate(item3Duplicate);
    expect(dupRes.status).toBe('accepted');
    if (dupRes.status === 'accepted') {
      expect(dupRes.contexts.every((c) => c.outcome === 'duplicate')).toBe(true);
    }

    // Wait for sliding window + translation + unified sendMediaGroup delivery for both users.
    await waitForCondition(
      async () => {
        const deliveries = await app.db.prisma.delivery.findMany({
          where: {
            userId: { in: [userA.id, userB.id] },
            incomingMediaGroup: { telegramMediaGroupId: mgId },
          },
          include: { mediaItems: { orderBy: { itemOrder: 'asc' } } },
        });
        return (
          deliveries.length === 2 && deliveries.every((d) => d.status === DeliveryStatus.DELIVERED)
        );
      },
      35_000,
      120,
      async () => {
        const [groups, items, deliveries, outbox, dlq, translations] = await Promise.all([
          app.db.prisma.incomingMediaGroup.findMany({ where: { telegramMediaGroupId: mgId } }),
          app.db.prisma.incomingMessage.findMany({ where: { mediaGroupId: mgId } }),
          app.db.prisma.delivery.findMany({ where: { userId: { in: [userA.id, userB.id] } } }),
          app.db.prisma.outboxEvent.findMany({ where: { userId: { in: [userA.id, userB.id] } } }),
          app.db.prisma.deadLetterJob.findMany({ where: { userId: { in: [userA.id, userB.id] } } }),
          app.db.prisma.translation.findMany({
            where: { provider: { contains: TEST_RUN_ID.toLowerCase() } },
          }),
        ]);
        return JSON.stringify({
          groups: groups.map((g) => ({
            id: g.id,
            status: g.status,
            itemCount: g.itemCount,
            readyAt: g.readyAt,
          })),
          items: items.map((i) => ({
            id: i.id,
            msgId: i.telegramMessageId,
            status: i.status,
            groupId: i.incomingMediaGroupId,
          })),
          translations: translations.map((t) => ({
            id: t.id,
            lang: t.targetLanguage,
            status: t.status,
            err: t.errorMessage,
          })),
          deliveries: deliveries.map((d) => ({
            id: d.id,
            mgId: d.incomingMediaGroupId,
            status: d.status,
            attempts: d.attemptCount,
            err: d.lastError,
          })),
          outbox: outbox.map((o) => ({
            q: o.queue,
            agg: o.aggregateType,
            status: o.status,
            next: o.nextAttemptAt,
            err: o.lastError,
          })),
          dlq: dlq.map((j) => ({ q: j.queue, code: j.errorCode, msg: j.errorMessage })),
          outboundCalls: outboundCalls.map((c) => ({ m: c.method, c: c.chatId })),
        });
      },
    );

    // Exactly ONE IncomingMediaGroup per user with itemCount === 3 (duplicate ignored).
    const groups = await app.db.prisma.incomingMediaGroup.findMany({
      where: { userId: { in: [userA.id, userB.id] }, telegramMediaGroupId: mgId },
    });
    expect(groups).toHaveLength(2);
    for (const g of groups) {
      expect(g.itemCount).toBe(3);
      expect(g.status).toBe(MediaGroupStatus.PROCESSED);
    }

    // Exactly ONE sendMediaGroup per destination (NOT 3 separate sendPhoto calls!) in strict order.
    expect(outboundCalls.filter((c) => c.method === 'sendPhoto')).toHaveLength(0);
    const mediaGroupCalls = outboundCalls.filter((c) => c.method === 'sendMediaGroup');
    expect(mediaGroupCalls).toHaveLength(2);

    const aliceGroupCall = mediaGroupCalls.find((c) => c.chatId === destAEs.telegramChannelId);
    const sentMedia = aliceGroupCall?.payload['media'] as Array<Record<string, unknown>>;
    expect(sentMedia.map((m) => m['media'])).toEqual(['alb_photo_1', 'alb_photo_2', 'alb_photo_3']);
    // Long translated caption omitted from InputMedia and delivered via chained sendMessage!
    expect(sentMedia[0]?.['caption']).toBeUndefined();

    const aliceOverflowCalls = outboundCalls.filter(
      (c) => c.method === 'sendMessage' && c.chatId === destAEs.telegramChannelId,
    );
    expect(aliceOverflowCalls.length).toBeGreaterThanOrEqual(1);
    expect(String(aliceOverflowCalls[0]?.payload['text'])).toContain(
      '[es] Full album announcement:',
    );

    // Verify full relational tracking in Neon: Delivery + DeliveryMediaItem rows!
    const aliceDelivery = await app.db.prisma.delivery.findFirst({
      where: { userId: userA.id, incomingMediaGroup: { telegramMediaGroupId: mgId } },
      include: { mediaItems: { orderBy: { itemOrder: 'asc' } } },
    });
    expect(aliceDelivery?.destinationMediaGroupId).toContain(`dest_mg_${TEST_RUN_ID}_`);
    const destIds = aliceDelivery?.telegramDestinationMessageIds as string[];
    expect(destIds.length).toBeGreaterThanOrEqual(4); // 3 photos + >=1 overflow caption message
    expect(aliceDelivery?.mediaItems).toHaveLength(3);
    expect(aliceDelivery?.mediaItems.map((m) => m.sourceTelegramMessageId)).toEqual([
      String(baseMsgId + 1),
      String(baseMsgId + 2),
      String(baseMsgId + 3),
    ]);
    for (const mi of aliceDelivery?.mediaItems ?? []) {
      expect(mi.destinationTelegramMessageId).toMatch(/^\d+$/);
      expect(mi.destinationMediaGroupId).toBe(aliceDelivery?.destinationMediaGroupId);
    }
  }, 45_000);

  it('distributes mixed media album (photo + video with multiple captions) and recovers delayed late album items cleanly', async () => {
    const app = runtime;
    if (!app) throw new Error('Runtime not initialized');

    const mgId = `album_mixed_${TEST_RUN_ID}`;
    const baseMsgId = 720_000 + RUN_SEED;
    const baseUpdId = 820_000 + RUN_SEED;
    const nowSec = Math.floor(Date.now() / 1000);

    await Promise.all([
      app.sourcePostIngestionService.handleChannelUpdate({
        update_id: baseUpdId + 1,
        channel_post: {
          message_id: baseMsgId + 1,
          date: nowSec,
          chat: CHANNEL_CHAT,
          media_group_id: mgId,
          caption: 'First item photo caption',
          photo: [{ file_id: 'mixed_photo_1', file_unique_id: 'u_mp1', width: 1024, height: 768 }],
        },
      }),
      app.sourcePostIngestionService.handleChannelUpdate({
        update_id: baseUpdId + 2,
        channel_post: {
          message_id: baseMsgId + 2,
          date: nowSec,
          chat: CHANNEL_CHAT,
          media_group_id: mgId,
          caption: 'Second item video caption',
          video: {
            file_id: 'mixed_video_2',
            file_unique_id: 'u_mv2',
            width: 1280,
            height: 720,
            duration: 11,
          },
        },
      }),
    ]);

    await waitForCondition(async () => {
      const deliveries = await app.db.prisma.delivery.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          incomingMediaGroup: { telegramMediaGroupId: mgId },
        },
      });
      return (
        deliveries.length === 2 && deliveries.every((d) => d.status === DeliveryStatus.DELIVERED)
      );
    }, 35_000);

    const mixedCalls = outboundCalls.filter((c) => c.method === 'sendMediaGroup');
    expect(mixedCalls).toHaveLength(2);
    const bobCall = mixedCalls.find((c) => c.chatId === destBFr.telegramChannelId);
    const bobMedia = bobCall?.payload['media'] as Array<Record<string, unknown>>;
    expect(bobMedia).toHaveLength(2);
    expect(bobMedia[0]).toMatchObject({
      type: 'photo',
      media: 'mixed_photo_1',
      caption: '[fr] First item photo caption',
    });
    expect(bobMedia[1]).toMatchObject({
      type: 'video',
      media: 'mixed_video_2',
      caption: '[fr] Second item video caption',
    });

    // Now send a DELAYED late item for the ALREADY-PROCESSED media_group_id -> must NOT be dropped!
    outboundCalls = [];
    const lateMsgId = String(baseMsgId + 9);
    await app.sourcePostIngestionService.handleChannelUpdate({
      update_id: baseUpdId + 9,
      channel_post: {
        message_id: Number(lateMsgId),
        date: nowSec + 10,
        chat: CHANNEL_CHAT,
        media_group_id: mgId,
        caption: 'Delayed bonus photo',
        photo: [{ file_id: 'mixed_late_photo', file_unique_id: 'u_mlp', width: 800, height: 600 }],
      },
    });

    await waitForCondition(async () => {
      const lateDeliveries = await app.db.prisma.delivery.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          incomingMessage: { telegramMessageId: lateMsgId },
        },
      });
      return (
        lateDeliveries.length === 2 &&
        lateDeliveries.every((d) => d.status === DeliveryStatus.DELIVERED)
      );
    }, 30_000);

    expect(outboundCalls.filter((c) => c.method === 'sendPhoto')).toHaveLength(2);
  }, 55_000);

  it('handles failed media upload permanently and protects partial album failures without double-posting already-sent batches', async () => {
    const app = runtime;
    if (!app) throw new Error('Runtime not initialized');

    const baseMsgId = 730_000 + RUN_SEED;
    const baseUpdId = 830_000 + RUN_SEED;
    const nowSec = Math.floor(Date.now() / 1000);

    // Part A: Failed media upload on Alice's channel (400 wrong file identifier -> permanent FAILED, 0 retries)
    nextBehaviorByChatAndMethod.set(`${destAEs.telegramChannelId}:sendPhoto`, [
      () =>
        Promise.reject(
          new TelegrafApiError({
            error_code: 400,
            description: 'Bad Request: wrong file identifier/HTTP URL specified',
          }),
        ),
    ]);

    const badPhotoId = String(baseMsgId + 1);
    await app.sourcePostIngestionService.handleChannelUpdate({
      update_id: baseUpdId + 1,
      channel_post: {
        message_id: Number(badPhotoId),
        date: nowSec,
        chat: CHANNEL_CHAT,
        photo: [
          { file_id: 'corrupt_file_id', file_unique_id: 'u_corrupt', width: 100, height: 100 },
        ],
      },
    });

    await waitForCondition(async () => {
      const deliveries = await app.db.prisma.delivery.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          incomingMessage: { telegramMessageId: badPhotoId },
        },
      });
      const byUser = new Map(deliveries.map((d) => [d.userId, d]));
      return (
        byUser.get(userA.id)?.status === DeliveryStatus.FAILED &&
        byUser.get(userB.id)?.status === DeliveryStatus.DELIVERED
      );
    }, 30_000);

    const failedPhotoDeliv = await app.db.prisma.delivery.findFirst({
      where: { userId: userA.id, incomingMessage: { telegramMessageId: badPhotoId } },
    });
    expect(failedPhotoDeliv?.attemptCount).toBe(1);

    // Part B: Partial album failure on a 2-photo + 2-document album for Alice (batch 1 succeeds, batch 2 fails 503).
    // Must persist batch 1's 2 sent message IDs, mark UNCERTAIN, record DLQ, and NEVER blindly retry batch 1!
    outboundCalls = [];
    const partialMgId = `album_partial_${TEST_RUN_ID}`;
    let aliceMediaGroupAttempt = 0;
    nextBehaviorByChatAndMethod.set(`${destAEs.telegramChannelId}:sendMediaGroup`, [
      () => {
        aliceMediaGroupAttempt += 1;
        return Promise.resolve([
          {
            message_id: (nextDestMsgId += 1),
            date: nowSec,
            chat: { id: Number(destAEs.telegramChannelId), type: 'channel', title: 'Mock' },
            media_group_id: `dest_partial_mg_${TEST_RUN_ID}`,
          },
          {
            message_id: (nextDestMsgId += 1),
            date: nowSec,
            chat: { id: Number(destAEs.telegramChannelId), type: 'channel', title: 'Mock' },
            media_group_id: `dest_partial_mg_${TEST_RUN_ID}`,
          },
        ]);
      },
      () => {
        aliceMediaGroupAttempt += 1;
        return Promise.reject(
          new TelegrafApiError({ error_code: 503, description: 'Service Unavailable' }),
        );
      },
    ]);

    const partialUpdates: Update[] = [
      {
        update_id: baseUpdId + 11,
        channel_post: {
          message_id: baseMsgId + 11,
          date: nowSec,
          chat: CHANNEL_CHAT,
          media_group_id: partialMgId,
          photo: [{ file_id: 'part_p1', file_unique_id: 'u_pp1', width: 640, height: 480 }],
        },
      },
      {
        update_id: baseUpdId + 12,
        channel_post: {
          message_id: baseMsgId + 12,
          date: nowSec,
          chat: CHANNEL_CHAT,
          media_group_id: partialMgId,
          photo: [{ file_id: 'part_p2', file_unique_id: 'u_pp2', width: 640, height: 480 }],
        },
      },
      {
        update_id: baseUpdId + 13,
        channel_post: {
          message_id: baseMsgId + 13,
          date: nowSec,
          chat: CHANNEL_CHAT,
          media_group_id: partialMgId,
          document: { file_id: 'part_d1', file_unique_id: 'u_pd1', file_name: 'a.pdf' },
        },
      },
      {
        update_id: baseUpdId + 14,
        channel_post: {
          message_id: baseMsgId + 14,
          date: nowSec,
          chat: CHANNEL_CHAT,
          media_group_id: partialMgId,
          document: { file_id: 'part_d2', file_unique_id: 'u_pd2', file_name: 'b.pdf' },
        },
      },
    ];

    await Promise.all(
      partialUpdates.map((upd) => app.sourcePostIngestionService.handleChannelUpdate(upd)),
    );

    await waitForCondition(async () => {
      const deliveries = await app.db.prisma.delivery.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          incomingMediaGroup: { telegramMediaGroupId: partialMgId },
        },
      });
      const byUser = new Map(deliveries.map((d) => [d.userId, d]));
      return (
        byUser.get(userA.id)?.status === DeliveryStatus.UNCERTAIN &&
        byUser.get(userB.id)?.status === DeliveryStatus.DELIVERED
      );
    }, 35_000);

    const partialDelivery = await app.db.prisma.delivery.findFirst({
      where: { userId: userA.id, incomingMediaGroup: { telegramMediaGroupId: partialMgId } },
      include: { mediaItems: { orderBy: { itemOrder: 'asc' } } },
    });
    expect(partialDelivery?.attemptCount).toBe(1);
    expect(aliceMediaGroupAttempt).toBe(2); // Batch 1 succeeded + Batch 2 failed; ZERO blind retry!
    expect(partialDelivery?.mediaItems).toHaveLength(4);
    expect(partialDelivery?.mediaItems[0]?.destinationTelegramMessageId).toMatch(/^\d+$/);
    expect(partialDelivery?.mediaItems[1]?.destinationTelegramMessageId).toMatch(/^\d+$/);
    expect(partialDelivery?.mediaItems[2]?.destinationTelegramMessageId).toBeNull();
    expect(partialDelivery?.mediaItems[3]?.destinationTelegramMessageId).toBeNull();

    // The worker records the dead-letter entry immediately after marking UNCERTAIN and completing the attempt.
    await waitForCondition(async () => {
      const existingDlq = await app.db.prisma.deadLetterJob.findFirst({
        where: {
          queue: OutboxQueue.DELIVERIES,
          aggregateId: partialDelivery?.id ?? '',
          errorCode: 'TELEGRAM_PARTIAL_ALBUM_DELIVERY',
        },
      });
      return existingDlq !== null;
    }, 10_000);

    const dlq = await app.db.prisma.deadLetterJob.findFirst({
      where: {
        queue: OutboxQueue.DELIVERIES,
        aggregateId: partialDelivery?.id ?? '',
        errorCode: 'TELEGRAM_PARTIAL_ALBUM_DELIVERY',
      },
    });
    expect(dlq).not.toBeNull();
  }, 55_000);
});
