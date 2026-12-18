import 'dotenv/config';
import { Telegraf, Telegram, TelegramError as TelegrafApiError } from 'telegraf';
import type { UserFromGetMe } from 'telegraf/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRuntimeApplication, type RuntimeApplication } from '../../src/app.js';
import type { BotContext } from '../../src/bot/index.js';
import { createLogger } from '../../src/config/logger.js';
import { createDatabaseClient, type DatabaseClient } from '../../src/database/prisma.js';
import { DeliveryStatus } from '../../src/generated/prisma/client.js';
import { createRedisConnectionManager } from '../../src/queue/connection.js';
import { createOpenAITranslationProvider, type FetchLike } from '../../src/translation/index.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'] || 'redis://127.0.0.1:6379';
const HAS_DATABASE = Boolean(DATABASE_URL && DATABASE_URL.trim().length > 0);

const RUN_TAG = `${Date.now()}${Math.floor(Math.random() * 1_000)}`;
const QUEUE_PREFIX = `posta_p20_acc_${RUN_TAG}`;
const SESSION_PREFIX = `posta:p20:sess:${RUN_TAG}:`;
const WEBHOOK_SECRET = `p20_acc_webhook_secret_${RUN_TAG}`;
const MOCK_OPENAI_MODEL = `gpt-4o-mini-p20-${RUN_TAG}`;

const SIMULATED_TRANSLATION_MS = 180;
const SIMULATED_TELEGRAM_SEND_MS = 40;

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 992_000_920,
  is_bot: true,
  first_name: 'Posta Acceptance Bot',
  username: 'posta_p20_acc_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

interface SentItem {
  readonly method: string;
  readonly chatId: string;
  readonly messageId: number;
  readonly text: string;
  readonly mediaCount?: number;
}

function toSafeId(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

function average(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return Math.round(values.reduce((acc, v) => acc + v, 0) / values.length);
}

async function waitForCondition(
  predicate: () => Promise<boolean>,
  timeoutMs = 45_000,
  intervalMs = 150,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for Phase 20 acceptance condition`);
}

describe.skipIf(!HAS_DATABASE)(
  'Phase 20 — Final Production Acceptance & Performance Audit (Live Neon + Redis + BullMQ)',
  () => {
    const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
    let db!: DatabaseClient;
    let runtime!: RuntimeApplication;
    let bot!: Telegraf<BotContext>;

    const baseNum = Number(RUN_TAG.slice(-6));
    const userATgNum = 810_000_000 + baseNum;
    const userBTgNum = 820_000_000 + baseNum;
    const userCTgNum = 830_000_000 + baseNum;
    const userDTgNum = 840_000_000 + baseNum;

    const userATgId = String(userATgNum);
    const userBTgId = String(userBTgNum);
    const userCTgId = String(userCTgNum);
    const userDTgId = String(userDTgNum);

    const sourceXChanId = `-1008200${String(baseNum).padStart(6, '0')}`;
    const destAPtChanId = `-1008201${String(baseNum).padStart(6, '0')}`;
    const destAEsChanId = `-1008202${String(baseNum).padStart(6, '0')}`;
    const destADeChanId = `-1008203${String(baseNum).padStart(6, '0')}`;
    const destBFrChanId = `-1008204${String(baseNum).padStart(6, '0')}`;
    const destBEnChanId = `-1008205${String(baseNum).padStart(6, '0')}`;
    const destCPtDefaultChanId = `-1008206${String(baseNum).padStart(6, '0')}`;
    const destDPtCustomChanId = `-1008207${String(baseNum).padStart(6, '0')}`;

    const channelAdmins = new Map<string, Set<number>>([
      [sourceXChanId, new Set([userATgNum, userBTgNum, userCTgNum, userDTgNum])],
      [destAPtChanId, new Set([userATgNum])],
      [destAEsChanId, new Set([userATgNum])],
      [destADeChanId, new Set([userATgNum])],
      [destBFrChanId, new Set([userBTgNum])],
      [destBEnChanId, new Set([userBTgNum])],
      [destCPtDefaultChanId, new Set([userCTgNum])],
      [destDPtCustomChanId, new Set([userDTgNum])],
    ]);

    const createdUserIds: string[] = [];
    const sentItems: SentItem[] = [];
    const translationCallsByLang = new Map<string, number>();
    let simulateExternalLatency = false;
    let nextMessageId = 70_000;
    let nextUpdateId = 950_000;
    let originalCallApiDescriptor: PropertyDescriptor | undefined;

    const mockOpenAiFetch: FetchLike = async (_input, init) => {
      if (simulateExternalLatency) {
        await sleep(SIMULATED_TRANSLATION_MS);
      }
      const rawBody = typeof init?.body === 'string' ? init.body : '';
      const parsed = JSON.parse(rawBody) as {
        messages: Array<{ role: string; content: string }>;
      };
      const systemPrompt = parsed.messages[0]?.content ?? '';
      const userContent = parsed.messages[1]?.content ?? '';
      const tagMatch = systemPrompt.match(/BCP-47 tag:\s*([A-Za-z0-9-]+)/);
      const targetTag = tagMatch?.[1] ?? 'pt';
      const toneMatch = systemPrompt.match(/Requested translation tone:\s*([^.\n]+)/);
      const toneTag = toneMatch?.[1]?.trim() ?? 'default';

      translationCallsByLang.set(
        `${targetTag}:${toneTag}`,
        (translationCallsByLang.get(`${targetTag}:${toneTag}`) ?? 0) + 1,
      );

      const prefix = toneTag === 'default' ? `[${targetTag}]` : `[${targetTag}:${toneTag}]`;

      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  detected_source_language: 'it',
                  translated_text: `${prefix} ${userContent}`,
                }),
              },
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 20 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    beforeAll(async () => {
      db = createDatabaseClient(DATABASE_URL ?? '', logger, { maxPoolSize: 10 });
      originalCallApiDescriptor = Object.getOwnPropertyDescriptor(Telegram.prototype, 'callApi');

      Telegram.prototype.callApi = (async (
        method: string,
        rawPayload?: Record<string, unknown>,
      ): Promise<unknown> => {
        const payload = rawPayload ?? {};

        if (method === 'getMe') return MOCK_BOT_INFO;
        if (
          method === 'setWebhook' ||
          method === 'deleteWebhook' ||
          method === 'setMyCommands' ||
          method === 'answerCallbackQuery'
        ) {
          return true;
        }

        if (method === 'getChat') {
          const chatId = toSafeId(payload['chat_id']);
          if (channelAdmins.has(chatId)) {
            return {
              id: Number(chatId),
              type: 'channel',
              title: `Channel ${chatId}`,
            };
          }
          throw new TelegrafApiError({
            error_code: 400,
            description: 'Bad Request: chat not found',
          });
        }

        if (method === 'getChatMember') {
          const chatId = toSafeId(payload['chat_id']);
          const userIdNum = Number(payload['user_id'] ?? 0);
          if (userIdNum === MOCK_BOT_INFO.id) {
            return {
              status: 'administrator',
              user: MOCK_BOT_INFO,
              can_be_edited: false,
              is_anonymous: false,
              can_manage_chat: true,
              can_delete_messages: true,
              can_manage_video_chats: false,
              can_restrict_members: false,
              can_promote_members: false,
              can_change_info: false,
              can_invite_users: false,
              can_post_messages: true,
              can_edit_messages: true,
            };
          }
          if (channelAdmins.get(chatId)?.has(userIdNum)) {
            return {
              status: 'creator',
              user: { id: userIdNum, is_bot: false, first_name: `Owner${userIdNum}` },
              is_anonymous: false,
            };
          }
          return {
            status: 'member',
            user: { id: userIdNum, is_bot: false, first_name: `Member${userIdNum}` },
          };
        }

        if (method === 'sendMessage' || method === 'sendPhoto' || method === 'sendVideo') {
          if (simulateExternalLatency) {
            await sleep(SIMULATED_TELEGRAM_SEND_MS);
          }
          const chatId = toSafeId(payload['chat_id']);
          const text =
            typeof payload['text'] === 'string'
              ? payload['text']
              : typeof payload['caption'] === 'string'
                ? payload['caption']
                : '';
          const messageId = nextMessageId++;
          if (chatId.startsWith('-100')) {
            sentItems.push({ method, chatId, messageId, text });
          }
          return {
            message_id: messageId,
            date: Math.floor(Date.now() / 1_000),
            chat: { id: Number(chatId), type: 'channel', title: `Channel ${chatId}` },
            text,
          };
        }

        if (method === 'sendMediaGroup') {
          if (simulateExternalLatency) {
            await sleep(SIMULATED_TELEGRAM_SEND_MS);
          }
          const chatId = toSafeId(payload['chat_id']);
          const mediaItems = Array.isArray(payload['media'])
            ? (payload['media'] as Array<Record<string, unknown>>)
            : [];
          const firstCaption =
            typeof mediaItems[0]?.['caption'] === 'string' ? mediaItems[0]['caption'] : '';
          const groupId = `dest_mg_p20_${nextMessageId}`;
          const sentMessages = mediaItems.map((item, idx) => ({
            message_id: nextMessageId++,
            media_group_id: groupId,
            date: Math.floor(Date.now() / 1_000),
            chat: { id: Number(chatId), type: 'channel', title: `Channel ${chatId}` },
            caption: idx === 0 && typeof item['caption'] === 'string' ? item['caption'] : '',
          }));
          sentItems.push({
            method,
            chatId,
            messageId: sentMessages[0]?.message_id ?? 0,
            text: firstCaption,
            mediaCount: sentMessages.length,
          });
          return sentMessages;
        }

        return true;
      }) as typeof Telegram.prototype.callApi;

      bot = new Telegraf<BotContext>('123456789:p20_acceptance_bot_token_1234567890');
      const translationProvider = createOpenAITranslationProvider({
        apiKey: 'sk-p20-acc-key',
        model: MOCK_OPENAI_MODEL,
        fetchImpl: mockOpenAiFetch,
      });

      runtime = createRuntimeApplication({
        envSource: {
          NODE_ENV: 'test',
          PROCESS_ROLE: 'all',
          LOG_LEVEL: 'silent',
          DATABASE_URL: DATABASE_URL ?? '',
          REDIS_URL,
          BOT_TOKEN: '123456789:p20_acceptance_bot_token_1234567890',
          TELEGRAM_MODE: 'webhook',
          PORT: '41941',
          WEBHOOK_DOMAIN: 'https://bot.example.com',
          WEBHOOK_PATH: '/telegram/webhook',
          WEBHOOK_SECRET,
          DATABASE_POOL_MAX: '20',
          TRANSLATION_PROVIDER: 'openai',
          OPENAI_API_KEY: 'sk-p20-acc-key',
          OPENAI_MODEL: MOCK_OPENAI_MODEL,
          TELEGRAM_GLOBAL_RATE_LIMIT_MAX: '25',
          TELEGRAM_PER_CHAT_MIN_INTERVAL_MS: '20',
          TELEGRAM_SEND_TIMEOUT_MS: '10000',
          ALBUM_COLLECTION_WINDOW_MS: '250',
          ALBUM_MAX_WAIT_MS: '1500',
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
        await runtime.stop('p20-acceptance-cleanup');
      } finally {
        if (originalCallApiDescriptor) {
          Object.defineProperty(Telegram.prototype, 'callApi', originalCallApiDescriptor);
        } else {
          Reflect.deleteProperty(Telegram.prototype, 'callApi');
        }

        try {
          if (createdUserIds.length > 0) {
            await db.prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
          }
          await db.prisma.outboxEvent.deleteMany({
            where: {
              OR: [
                { dedupeKey: { contains: sourceXChanId } },
                { payloadJson: { path: ['telegramChatId'], equals: sourceXChanId } },
              ],
            },
          });
          await db.prisma.translation.deleteMany({
            where: { provider: `openai:${MOCK_OPENAI_MODEL}` },
          });
        } finally {
          await db.disconnect();
        }

        const cleanupRedis = createRedisConnectionManager(REDIS_URL, logger);
        try {
          const client = cleanupRedis.getQueueConnection();
          for (const pattern of [`${QUEUE_PREFIX}*`, `${SESSION_PREFIX}*`]) {
            const keys = await client.keys(pattern);
            if (keys.length > 0) {
              await client.del(...keys);
            }
          }
        } finally {
          await cleanupRedis.close();
        }
      }
    }, 30_000);

    const postWebhook = async (update: Record<string, unknown>): Promise<Response> => {
      const port = runtime.botService.getWebhookPort();
      if (!port) throw new Error('Webhook port not bound');
      return fetch(`http://127.0.0.1:${port}/telegram/webhook`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-telegram-bot-api-secret-token': WEBHOOK_SECRET,
        },
        body: JSON.stringify(update),
      });
    };

    it('passes Section 3 realistic multi-user E2E acceptance (User A: pt/es/de, User B: fr/en, shared Source X, context-matched translation reuse, media, albums, and bidirectional isolation)', async () => {
      const prisma = db.prisma;

      // Register User A, User B, User C (default pt context reuse check), User D (custom formal pt isolation check)
      const [regA, regB, regC, regD] = await Promise.all([
        runtime.userService.registerOrSync({ telegramUserId: userATgId, firstName: 'UserA' }),
        runtime.userService.registerOrSync({ telegramUserId: userBTgId, firstName: 'UserB' }),
        runtime.userService.registerOrSync({ telegramUserId: userCTgId, firstName: 'UserC' }),
        runtime.userService.registerOrSync({ telegramUserId: userDTgId, firstName: 'UserD' }),
      ]);
      const userA = regA.user;
      const userB = regB.user;
      const userC = regC.user;
      const userD = regD.user;
      createdUserIds.push(userA.id, userB.id, userC.id, userD.id);

      // Give User D a distinct translation context (custom tone) to prove context-isolated translation caching.
      await prisma.userSettings.upsert({
        where: { userId: userD.id },
        create: { userId: userD.id, translationTone: 'formal', preserveFormatting: true },
        update: { translationTone: 'formal', preserveFormatting: true },
      });

      // All 4 users connect the SAME Source Channel X
      for (const [uid, tgId] of [
        [userA.id, userATgId],
        [userB.id, userBTgId],
        [userC.id, userCTgId],
        [userD.id, userDTgId],
      ] as const) {
        await runtime.sourceService.connectOrReplaceSource({
          userId: uid,
          actorTelegramUserId: tgId,
          telegramChannelId: sourceXChanId,
          allowReplace: true,
        });
      }

      // User A: Portuguese, Spanish, German
      const destAPt = await runtime.destinationService.addVerifiedDestination({
        userId: userA.id,
        actorTelegramUserId: userATgId,
        telegramChannelId: destAPtChanId,
        targetLanguage: 'pt',
      });
      await runtime.destinationService.addVerifiedDestination({
        userId: userA.id,
        actorTelegramUserId: userATgId,
        telegramChannelId: destAEsChanId,
        targetLanguage: 'es',
      });
      await runtime.destinationService.addVerifiedDestination({
        userId: userA.id,
        actorTelegramUserId: userATgId,
        telegramChannelId: destADeChanId,
        targetLanguage: 'de',
      });

      // User B: French, English
      const destBFr = await runtime.destinationService.addVerifiedDestination({
        userId: userB.id,
        actorTelegramUserId: userBTgId,
        telegramChannelId: destBFrChanId,
        targetLanguage: 'fr',
      });
      await runtime.destinationService.addVerifiedDestination({
        userId: userB.id,
        actorTelegramUserId: userBTgId,
        telegramChannelId: destBEnChanId,
        targetLanguage: 'en',
      });

      // User C (default pt -> MUST reuse User A's pt translation) & User D (formal pt -> MUST NOT reuse)
      await runtime.destinationService.addVerifiedDestination({
        userId: userC.id,
        actorTelegramUserId: userCTgId,
        telegramChannelId: destCPtDefaultChanId,
        targetLanguage: 'pt',
      });
      await runtime.destinationService.addVerifiedDestination({
        userId: userD.id,
        actorTelegramUserId: userDTgId,
        telegramChannelId: destDPtCustomChanId,
        targetLanguage: 'pt',
      });

      // 1. Text post published in Source Channel X (Italian source text so all 5 languages translate cleanly!)
      const textMsgId = 99_001;
      expect(
        (
          await postWebhook({
            update_id: nextUpdateId++,
            channel_post: {
              message_id: textMsgId,
              date: Math.floor(Date.now() / 1_000),
              chat: { id: Number(sourceXChanId), type: 'channel', title: 'Source Channel X' },
              text: 'Aggiornamento di mercato: il volume settimanale raggiunge un nuovo massimo.',
            },
          })
        ).status,
      ).toBe(200);

      // Expect 7 independent deliveries: User A (3) + User B (2) + User C (1) + User D (1)
      await waitForCondition(async () => {
        const rows = await prisma.delivery.findMany({
          where: {
            incomingMessage: {
              telegramChannelId: sourceXChanId,
              telegramMessageId: String(textMsgId),
            },
            status: DeliveryStatus.DELIVERED,
          },
        });
        return rows.length === 7;
      });

      // Verify exact per-language deliveries for User A & User B
      expect(sentItems.find((i) => i.chatId === destAPtChanId)?.text).toContain('[pt]');
      expect(sentItems.find((i) => i.chatId === destAEsChanId)?.text).toContain('[es]');
      expect(sentItems.find((i) => i.chatId === destADeChanId)?.text).toContain('[de]');
      expect(sentItems.find((i) => i.chatId === destBFrChanId)?.text).toContain('[fr]');
      expect(sentItems.find((i) => i.chatId === destBEnChanId)?.text).toContain('[en]');

      // Verify Assertion 6: Identical context (User A & User C default pt) REUSED the same Translation row & 1 API call;
      // Distinct context (User D formal pt) created a SEPARATE Translation row & distinct output!
      const ptDeliveries = await prisma.delivery.findMany({
        where: {
          userId: { in: [userA.id, userC.id, userD.id] },
          destination: { targetLanguage: 'pt' },
          incomingMessage: { telegramMessageId: String(textMsgId) },
        },
      });
      const delA = ptDeliveries.find((d) => d.userId === userA.id);
      const delC = ptDeliveries.find((d) => d.userId === userC.id);
      const delD = ptDeliveries.find((d) => d.userId === userD.id);
      expect(delA?.translationId).toBeTruthy();
      expect(delA?.translationId).toBe(delC?.translationId);
      expect(delD?.translationId).not.toBe(delA?.translationId);
      expect(translationCallsByLang.get('pt:default')).toBe(1);
      expect(translationCallsByLang.get('pt:formal')).toBe(1);
      expect(sentItems.find((i) => i.chatId === destDPtCustomChanId)?.text).toContain(
        '[pt:formal]',
      );

      // Pause User C & User D so subsequent media/album/perf steps run strictly for User A (3) & User B (2) = 5 destinations
      await runtime.sourceService.removeCurrentSource(userC.id);
      await runtime.sourceService.removeCurrentSource(userD.id);

      // 2. Media (Photo with caption) published in Source Channel X -> 5 independent deliveries
      const photoMsgId = 99_002;
      expect(
        (
          await postWebhook({
            update_id: nextUpdateId++,
            channel_post: {
              message_id: photoMsgId,
              date: Math.floor(Date.now() / 1_000),
              chat: { id: Number(sourceXChanId), type: 'channel', title: 'Source Channel X' },
              photo: [
                {
                  file_id: `p20_photo_${RUN_TAG}`,
                  file_unique_id: `p20_photo_u_${RUN_TAG}`,
                  width: 800,
                  height: 600,
                },
              ],
              caption: 'Grafico giornaliero confermato.',
            },
          })
        ).status,
      ).toBe(200);

      await waitForCondition(() =>
        Promise.resolve(sentItems.filter((i) => i.method === 'sendPhoto').length === 5),
      );
      expect(
        sentItems.find((i) => i.method === 'sendPhoto' && i.chatId === destAPtChanId)?.text,
      ).toContain('[pt]');
      expect(
        sentItems.find((i) => i.method === 'sendPhoto' && i.chatId === destBFrChanId)?.text,
      ).toContain('[fr]');

      // 3. Album (2-photo media_group_id with caption) published in Source Channel X -> 5 independent sendMediaGroup deliveries
      const albumGroupId = `mg_p20_${RUN_TAG}`;
      for (const [offset, caption] of [
        [0, 'Analisi completa del portafoglio.'],
        [1, undefined],
      ] as const) {
        expect(
          (
            await postWebhook({
              update_id: nextUpdateId++,
              channel_post: {
                message_id: 99_010 + offset,
                media_group_id: albumGroupId,
                date: Math.floor(Date.now() / 1_000),
                chat: { id: Number(sourceXChanId), type: 'channel', title: 'Source Channel X' },
                photo: [
                  {
                    file_id: `p20_alb_${offset}_${RUN_TAG}`,
                    file_unique_id: `p20_alb_u_${offset}_${RUN_TAG}`,
                    width: 640,
                    height: 480,
                  },
                ],
                ...(caption ? { caption } : {}),
              },
            })
          ).status,
        ).toBe(200);
      }

      await waitForCondition(() =>
        Promise.resolve(sentItems.filter((i) => i.method === 'sendMediaGroup').length === 5),
      );
      expect(
        sentItems.find((i) => i.method === 'sendMediaGroup' && i.chatId === destADeChanId)
          ?.mediaCount,
      ).toBe(2);
      expect(
        sentItems.find((i) => i.method === 'sendMediaGroup' && i.chatId === destBEnChanId)?.text,
      ).toContain('[en]');

      // 4. Assertions 9 & 10: Bidirectional Tenant Isolation (User A <-> User B)
      const histA = await runtime.reportingService.getDeliveryHistoryPage(userA.id, {
        filter: 'all',
        page: 1,
        pageSize: 50,
      });
      const histB = await runtime.reportingService.getDeliveryHistoryPage(userB.id, {
        filter: 'all',
        page: 1,
        pageSize: 50,
      });
      const destIdsA = new Set(
        (await runtime.destinationService.listDestinations(userA.id)).map((d) => d.id),
      );
      const destIdsB = new Set(
        (await runtime.destinationService.listDestinations(userB.id)).map((d) => d.id),
      );

      expect(histA.items.length).toBe(9); // 3 posts x 3 destinations
      expect(histB.items.length).toBe(6); // 3 posts x 2 destinations
      expect(histA.items.every((item) => destIdsA.has(item.destination.id))).toBe(true);
      expect(histB.items.every((item) => destIdsB.has(item.destination.id))).toBe(true);

      const sampleDeliveryB = histB.items[0];
      const sampleDeliveryA = histA.items[0];
      expect(sampleDeliveryA).toBeDefined();
      expect(sampleDeliveryB).toBeDefined();

      // User A cannot view or modify User B's destinations or deliveries
      await expect(
        runtime.destinationService.getDestinationForUser(destBFr.id, userA.id),
      ).rejects.toThrow();
      await expect(
        runtime.destinationService.changeLanguage(destBFr.id, userA.id, 'es'),
      ).rejects.toThrow();
      if (sampleDeliveryB) {
        expect(
          await runtime.reportingService.getDeliveryDetails(userA.id, sampleDeliveryB.id),
        ).toBeNull();
      }

      // User B cannot view or modify User A's destinations or deliveries
      await expect(
        runtime.destinationService.getDestinationForUser(destAPt.id, userB.id),
      ).rejects.toThrow();
      await expect(
        runtime.destinationService.removeDestination(destAPt.id, userB.id),
      ).rejects.toThrow();
      if (sampleDeliveryA) {
        expect(
          await runtime.reportingService.getDeliveryDetails(userB.id, sampleDeliveryA.id),
        ).toBeNull();
      }
    }, 90_000);

    it('passes Section 5 measured performance acceptance (10 posts x 5 destinations = 50 live deliveries across Neon + Redis + BullMQ with realistic simulated API timings)', async () => {
      const prisma = db.prisma;
      simulateExternalLatency = true;
      const beforeSentCount = sentItems.length;

      const userA = await prisma.user.findUniqueOrThrow({ where: { telegramUserId: userATgId } });
      const userB = await prisma.user.findUniqueOrThrow({ where: { telegramUserId: userBTgId } });

      const postCount = 10;
      const expectedDeliveries = postCount * 5; // 50 deliveries
      const perfMsgIds: string[] = [];

      // Publish 10 realistic posts spaced slightly like a real active channel (300ms apart)
      for (let i = 0; i < postCount; i += 1) {
        const msgId = 99_500 + i;
        perfMsgIds.push(String(msgId));
        const res = await postWebhook({
          update_id: nextUpdateId++,
          channel_post: {
            message_id: msgId,
            date: Math.floor(Date.now() / 1_000),
            chat: { id: Number(sourceXChanId), type: 'channel', title: 'Source Channel X' },
            text: `Bollettino operativo #${i + 1}: liquidita BTC/USDT stabile sopra 98500.`,
          },
        });
        expect(res.status).toBe(200);
        await sleep(300);
      }

      await waitForCondition(async () => {
        const count = await prisma.delivery.count({
          where: {
            userId: { in: [userA.id, userB.id] },
            incomingMessage: { telegramMessageId: { in: perfMsgIds } },
            status: DeliveryStatus.DELIVERED,
          },
        });
        return count === expectedDeliveries;
      }, 90_000);

      const perfDeliveries = await prisma.delivery.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          incomingMessage: { telegramMessageId: { in: perfMsgIds } },
        },
        include: { translation: true },
      });

      const delivered = perfDeliveries.filter((d) => d.status === DeliveryStatus.DELIVERED);
      const failed = perfDeliveries.filter((d) => d.status === DeliveryStatus.FAILED);
      const newSends = sentItems.slice(beforeSentCount);
      const duplicateDeliveries = Math.max(0, newSends.length - expectedDeliveries);

      const e2eMs = delivered.map((d) => d.totalLatencyMs ?? 0).filter((v) => v > 0);
      const queueWaitMs = delivered.map((d) => d.queueWaitMs ?? 0).filter((v) => v >= 0);
      const deliveryMs = delivered.map((d) => d.deliveryDurationMs ?? 0).filter((v) => v > 0);
      const translationMs = delivered
        .map((d) => d.translationDurationMs ?? d.translation?.durationMs ?? 0)
        .filter((v) => v > 0);

      const perfSummary = {
        sampleSizeDeliveries: delivered.length,
        sourcePosts: postCount,
        destinationsPerPost: 5,
        simulatedExternalApiMs: {
          translationHttpMs: SIMULATED_TRANSLATION_MS,
          telegramSendMs: SIMULATED_TELEGRAM_SEND_MS,
        },
        endToEndLatencyMs: {
          p50: percentile(e2eMs, 50),
          p95: percentile(e2eMs, 95),
          p99: percentile(e2eMs, 99),
          avg: average(e2eMs),
          max: Math.max(...e2eMs),
        },
        translationDurationMs: {
          p50: percentile(translationMs, 50),
          p95: percentile(translationMs, 95),
          avg: average(translationMs),
        },
        queueWaitingTimeMs: {
          p50: percentile(queueWaitMs, 50),
          p95: percentile(queueWaitMs, 95),
          avg: average(queueWaitMs),
        },
        deliveryDurationMs: {
          p50: percentile(deliveryMs, 50),
          p95: percentile(deliveryMs, 95),
          avg: average(deliveryMs),
        },
        successfulDeliveryRatePct: Number(
          ((delivered.length / perfDeliveries.length) * 100).toFixed(2),
        ),
        failedDeliveryRatePct: Number(((failed.length / perfDeliveries.length) * 100).toFixed(2)),
        duplicateDeliveryIncidents: duplicateDeliveries,
      };

      process.stdout.write(`\n[PHASE20_PERF_SUMMARY] ${JSON.stringify(perfSummary, null, 2)}\n`);

      expect(delivered.length).toBe(expectedDeliveries);
      expect(failed.length).toBe(0);
      expect(duplicateDeliveries).toBe(0);
      expect(perfSummary.endToEndLatencyMs.p50).toBeGreaterThan(0);
    }, 120_000);
  },
);
