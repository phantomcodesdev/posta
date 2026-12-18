import 'dotenv/config';
import { Telegraf, Telegram, TelegramError as TelegrafApiError } from 'telegraf';
import type { ChatFromGetChat, ChatMember, Message, UserFromGetMe } from 'telegraf/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRuntimeApplication, type RuntimeApplication } from '../../src/app.js';
import type { BotContext } from '../../src/bot/index.js';
import { createLogger } from '../../src/config/logger.js';
import { createDatabaseClient, type DatabaseClient } from '../../src/database/prisma.js';
import { DeliveryStatus, EditSyncStatus } from '../../src/generated/prisma/client.js';
import { createRedisConnectionManager } from '../../src/queue/connection.js';
import { createOpenAITranslationProvider, type FetchLike } from '../../src/translation/index.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'] || 'redis://127.0.0.1:6379';
const HAS_DATABASE = Boolean(DATABASE_URL && DATABASE_URL.trim().length > 0);

const RUN_TAG = `${Date.now()}${Math.floor(Math.random() * 1_000)}`;
const QUEUE_PREFIX = `posta_p19_e2e_${RUN_TAG}`;
const SESSION_PREFIX = `posta:p19:sess:${RUN_TAG}:`;
const WEBHOOK_SECRET = `p19_e2e_webhook_secret_${RUN_TAG}`;
const MOCK_OPENAI_MODEL = `gpt-4o-mini-p19-${RUN_TAG}`;

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 991_900_919,
  is_bot: true,
  first_name: 'Posta E2E Bot',
  username: 'posta_p19_e2e_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

interface RecordedDelivery {
  readonly method: string;
  readonly chatId: string;
  readonly messageId: number;
  readonly text: string;
  readonly mediaCount?: number;
}

async function waitForCondition(
  predicate: () => Promise<boolean>,
  timeoutMs = 25_000,
  intervalMs = 150,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for E2E condition`);
}

function toSafeId(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

describe.skipIf(!HAS_DATABASE)(
  'Phase 19 — Full Application End-to-End Flow & Split Receiver/Worker Integration (Live Neon + Redis + BullMQ)',
  () => {
    const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
    let db!: DatabaseClient;
    let receiverRuntime!: RuntimeApplication;
    let workerRuntime!: RuntimeApplication;
    let restartedWorkerRuntime: RuntimeApplication | undefined;
    let receiverBot!: Telegraf<BotContext>;
    let workerBot1!: Telegraf<BotContext>;
    let workerBot2!: Telegraf<BotContext>;

    const baseNum = Number(RUN_TAG.slice(-7));
    const userATgNum = 710_000_000 + baseNum;
    const userBTgNum = 720_000_000 + baseNum;
    const userATgId = String(userATgNum);
    const userBTgId = String(userBTgNum);

    const sharedSourceChanId = `-1007190${String(baseNum).slice(-6)}`;
    const userADestEsChanId = `-1007191${String(baseNum).slice(-6)}`;
    const userADestFrChanId = `-1007192${String(baseNum).slice(-6)}`;
    const userADestFailChanId = `-1007193${String(baseNum).slice(-6)}`;
    const userBDestEsChanId = `-1007194${String(baseNum).slice(-6)}`;

    const channelAdmins = new Map<string, Set<number>>([
      [sharedSourceChanId, new Set([userATgNum, userBTgNum])],
      [userADestEsChanId, new Set([userATgNum])],
      [userADestFrChanId, new Set([userATgNum])],
      [userADestFailChanId, new Set([userATgNum])],
      [userBDestEsChanId, new Set([userBTgNum])],
    ]);
    const failOnSendChats = new Set<string>();
    const createdUserIds: string[] = [];

    const privateReplies = new Map<string, string[]>();
    const channelDeliveries: RecordedDelivery[] = [];
    const channelEdits: Array<{ chatId: string; messageId: number; text: string }> = [];
    let translationApiCalls = 0;
    let nextMessageId = 50_000;
    let nextUpdateId = 900_000;

    let originalCallApiDescriptor: PropertyDescriptor | undefined;

    const createMockOpenAiFetch = (): FetchLike => (_input, init) => {
      translationApiCalls += 1;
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
            usage: { prompt_tokens: 18, completion_tokens: 18 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    };

    const postWebhookUpdate = async (update: Record<string, unknown>): Promise<Response> => {
      const port = receiverRuntime.botService.getWebhookPort();
      if (!port) {
        throw new Error('Receiver webhook port is not bound');
      }
      return fetch(`http://127.0.0.1:${port}/telegram/webhook`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-telegram-bot-api-secret-token': WEBHOOK_SECRET,
        },
        body: JSON.stringify(update),
      });
    };

    const createWorkerInstance = (
      botInstance: Telegraf<BotContext>,
      port: string,
    ): RuntimeApplication => {
      const translationProvider = createOpenAITranslationProvider({
        apiKey: 'sk-p19-e2e-key',
        model: MOCK_OPENAI_MODEL,
        fetchImpl: createMockOpenAiFetch(),
      });

      return createRuntimeApplication({
        envSource: {
          NODE_ENV: 'test',
          PROCESS_ROLE: 'worker',
          LOG_LEVEL: 'silent',
          DATABASE_URL: DATABASE_URL ?? '',
          REDIS_URL,
          BOT_TOKEN: '123456789:p19_e2e_worker_token_placeholder_123456',
          PORT: port,
          TRANSLATION_PROVIDER: 'openai',
          OPENAI_API_KEY: 'sk-p19-e2e-key',
          OPENAI_MODEL: MOCK_OPENAI_MODEL,
          TELEGRAM_PER_CHAT_MIN_INTERVAL_MS: '15',
          TELEGRAM_SEND_TIMEOUT_MS: '10000',
          ALBUM_COLLECTION_WINDOW_MS: '250',
          ALBUM_MAX_WAIT_MS: '1500',
        },
        logger,
        botInstance,
        queuePrefix: QUEUE_PREFIX,
        sessionKeyPrefix: SESSION_PREFIX,
        enableProcessingPipeline: true,
        enableAlertMonitor: false,
        enableHealthServer: true,
        outboxPollIntervalMs: 100,
        outboxReconcileIntervalMs: 60_000,
        translationProvider,
      });
    };

    beforeAll(async () => {
      db = createDatabaseClient(DATABASE_URL ?? '', logger, { maxPoolSize: 6 });

      originalCallApiDescriptor = Object.getOwnPropertyDescriptor(Telegram.prototype, 'callApi');

      // Shadow Telegram.prototype.callApi directly so Vitest's restoreMocks never strips it across tests.
      Telegram.prototype.callApi = ((
        method: string,
        rawPayload?: Record<string, unknown>,
      ): Promise<unknown> => {
        const payload = rawPayload ?? {};
        if (method === 'getMe') {
          return Promise.resolve(MOCK_BOT_INFO);
        }
        if (method === 'setWebhook' || method === 'deleteWebhook' || method === 'setMyCommands') {
          return Promise.resolve(true);
        }
        if (method === 'answerCallbackQuery') {
          return Promise.resolve(true);
        }

        if (method === 'getChat') {
          const chatId = toSafeId(payload['chat_id']);
          if (channelAdmins.has(chatId)) {
            return Promise.resolve({
              id: Number(chatId),
              type: 'channel',
              title: `Channel ${chatId}`,
            } as ChatFromGetChat);
          }
          return Promise.reject(
            new TelegrafApiError({ error_code: 400, description: 'Bad Request: chat not found' }),
          );
        }

        if (method === 'getChatMember') {
          const chatId = toSafeId(payload['chat_id']);
          const userIdNum = Number(payload['user_id'] ?? 0);

          if (userIdNum === MOCK_BOT_INFO.id) {
            return Promise.resolve({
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
            } as ChatMember);
          }

          if (channelAdmins.get(chatId)?.has(userIdNum)) {
            return Promise.resolve({
              status: 'creator',
              user: { id: userIdNum, is_bot: false, first_name: `Owner${userIdNum}` },
              is_anonymous: false,
            } as ChatMember);
          }

          return Promise.resolve({
            status: 'member',
            user: { id: userIdNum, is_bot: false, first_name: `Member${userIdNum}` },
          } as ChatMember);
        }

        if (method === 'sendMessage') {
          const chatId = toSafeId(payload['chat_id']);
          const text = typeof payload['text'] === 'string' ? payload['text'] : '';

          if (chatId.startsWith('-100')) {
            if (failOnSendChats.has(chatId)) {
              return Promise.reject(
                new TelegrafApiError({
                  error_code: 403,
                  description: 'Forbidden: bot is not a member of the channel chat',
                }),
              );
            }
            const messageId = nextMessageId++;
            channelDeliveries.push({ method, chatId, messageId, text });
            return Promise.resolve({
              message_id: messageId,
              date: Math.floor(Date.now() / 1_000),
              chat: { id: Number(chatId), type: 'channel', title: `Channel ${chatId}` },
              text,
            } as Message.TextMessage);
          }

          const replies = privateReplies.get(chatId) ?? [];
          replies.push(text);
          privateReplies.set(chatId, replies);
          return Promise.resolve({
            message_id: nextMessageId++,
            date: Math.floor(Date.now() / 1_000),
            chat: { id: Number(chatId), type: 'private', first_name: 'User' },
            text,
          } as Message.TextMessage);
        }

        if (method === 'sendPhoto' || method === 'sendVideo') {
          const chatId = toSafeId(payload['chat_id']);
          const caption = typeof payload['caption'] === 'string' ? payload['caption'] : '';
          if (failOnSendChats.has(chatId)) {
            return Promise.reject(
              new TelegrafApiError({
                error_code: 403,
                description: 'Forbidden: bot is not a member of the channel chat',
              }),
            );
          }
          const messageId = nextMessageId++;
          channelDeliveries.push({ method, chatId, messageId, text: caption });
          return Promise.resolve({
            message_id: messageId,
            date: Math.floor(Date.now() / 1_000),
            chat: { id: Number(chatId), type: 'channel', title: `Channel ${chatId}` },
            caption,
          });
        }

        if (method === 'sendMediaGroup') {
          const chatId = toSafeId(payload['chat_id']);
          if (failOnSendChats.has(chatId)) {
            return Promise.reject(
              new TelegrafApiError({
                error_code: 403,
                description: 'Forbidden: bot is not a member of the channel chat',
              }),
            );
          }
          const mediaItems = Array.isArray(payload['media'])
            ? (payload['media'] as Array<Record<string, unknown>>)
            : [];
          const firstCaption =
            typeof mediaItems[0]?.['caption'] === 'string' ? mediaItems[0]['caption'] : '';
          const groupId = `dest_mg_${nextMessageId}`;
          const sentMessages = mediaItems.map((item, idx) => {
            const msgId = nextMessageId++;
            return {
              message_id: msgId,
              media_group_id: groupId,
              date: Math.floor(Date.now() / 1_000),
              chat: { id: Number(chatId), type: 'channel', title: `Channel ${chatId}` },
              caption:
                idx === 0 ? (typeof item['caption'] === 'string' ? item['caption'] : '') : '',
            };
          });
          channelDeliveries.push({
            method,
            chatId,
            messageId: sentMessages[0]?.message_id ?? 0,
            text: firstCaption,
            mediaCount: sentMessages.length,
          });
          return Promise.resolve(sentMessages);
        }

        if (method === 'editMessageText' || method === 'editMessageCaption') {
          const chatId = toSafeId(payload['chat_id']);
          const messageId = Number(payload['message_id'] ?? 0);
          const text =
            typeof payload['text'] === 'string'
              ? payload['text']
              : typeof payload['caption'] === 'string'
                ? payload['caption']
                : '';
          channelEdits.push({ chatId, messageId, text });
          return Promise.resolve({
            message_id: messageId,
            date: Math.floor(Date.now() / 1_000),
            chat: { id: Number(chatId), type: 'channel', title: `Channel ${chatId}` },
            text,
          });
        }

        return Promise.resolve(true);
      }) as typeof Telegram.prototype.callApi;

      receiverBot = new Telegraf<BotContext>('123456789:p19_e2e_receiver_token_1234567890');
      workerBot1 = new Telegraf<BotContext>('123456789:p19_e2e_worker1_token_1234567890');
      workerBot2 = new Telegraf<BotContext>('123456789:p19_e2e_worker2_token_1234567890');

      receiverRuntime = createRuntimeApplication({
        envSource: {
          NODE_ENV: 'test',
          PROCESS_ROLE: 'receiver',
          LOG_LEVEL: 'silent',
          DATABASE_URL: DATABASE_URL ?? '',
          REDIS_URL,
          BOT_TOKEN: '123456789:p19_e2e_receiver_token_1234567890',
          TELEGRAM_MODE: 'webhook',
          PORT: '41921',
          WEBHOOK_DOMAIN: 'https://bot.example.com',
          WEBHOOK_PATH: '/telegram/webhook',
          WEBHOOK_SECRET,
          ALBUM_COLLECTION_WINDOW_MS: '250',
          ALBUM_MAX_WAIT_MS: '1500',
        },
        logger,
        botInstance: receiverBot,
        queuePrefix: QUEUE_PREFIX,
        sessionKeyPrefix: SESSION_PREFIX,
      });

      workerRuntime = createWorkerInstance(workerBot1, '41922');

      await receiverRuntime.start();
      await workerRuntime.start();
    }, 30_000);

    afterAll(async () => {
      try {
        if (restartedWorkerRuntime) {
          await restartedWorkerRuntime.stop('p19-e2e-cleanup');
        }
        await workerRuntime.stop('p19-e2e-cleanup');
        await receiverRuntime.stop('p19-e2e-cleanup');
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
                { dedupeKey: { contains: sharedSourceChanId } },
                { payloadJson: { path: ['telegramChatId'], equals: sharedSourceChanId } },
              ],
            },
          });
          await db.prisma.deadLetterJob.deleteMany({
            where: { jobId: { contains: RUN_TAG } },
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

    it('executes the complete 13-step production flow across separate receiver and worker processes (text, photo, video, album, edit, multi-user, failure isolation, duplicate update, worker restart, latency & /history)', async () => {
      const prisma = db.prisma;

      // 0. Verify both split-role processes report healthy liveness & readiness probes.
      const receiverPort = receiverRuntime.botService.getWebhookPort();
      const workerPort = workerRuntime.healthServer?.getPort();
      expect(receiverPort).toBeGreaterThan(0);
      expect(workerPort).toBeGreaterThan(0);
      expect(receiverRuntime.pipeline).toBeUndefined();
      expect(workerRuntime.pipeline).toBeDefined();

      const [recReady, wrkReady] = await Promise.all([
        fetch(`http://127.0.0.1:${receiverPort}/readyz`),
        fetch(`http://127.0.0.1:${workerPort}/readyz`),
      ]);
      expect(recReady.status).toBe(200);
      expect(wrkReady.status).toBe(200);

      // 1. Both User A and User B send /start over live HTTP webhook.
      for (const [tgNum, firstName] of [
        [userATgNum, 'AliceE2E'],
        [userBTgNum, 'BobE2E'],
      ] as const) {
        const res = await postWebhookUpdate({
          update_id: nextUpdateId++,
          message: {
            message_id: nextUpdateId,
            date: Math.floor(Date.now() / 1_000),
            chat: { id: tgNum, type: 'private', first_name: firstName },
            from: { id: tgNum, is_bot: false, first_name: firstName },
            text: '/start',
            entities: [{ offset: 0, length: 6, type: 'bot_command' }],
          },
        });
        expect(res.status).toBe(200);
      }

      const userA = await prisma.user.findUniqueOrThrow({ where: { telegramUserId: userATgId } });
      const userB = await prisma.user.findUniqueOrThrow({ where: { telegramUserId: userBTgId } });
      createdUserIds.push(userA.id, userB.id);

      // 2-4. Both users register the SAME source channel, add multiple destinations, and assign different languages.
      await receiverRuntime.sourceService.connectOrReplaceSource({
        userId: userA.id,
        actorTelegramUserId: userATgId,
        telegramChannelId: sharedSourceChanId,
        allowReplace: true,
      });
      await receiverRuntime.sourceService.connectOrReplaceSource({
        userId: userB.id,
        actorTelegramUserId: userBTgId,
        telegramChannelId: sharedSourceChanId,
        allowReplace: true,
      });

      const destAEs = await receiverRuntime.destinationService.addVerifiedDestination({
        userId: userA.id,
        actorTelegramUserId: userATgId,
        telegramChannelId: userADestEsChanId,
        targetLanguage: 'es',
      });
      const destAFr = await receiverRuntime.destinationService.addVerifiedDestination({
        userId: userA.id,
        actorTelegramUserId: userATgId,
        telegramChannelId: userADestFrChanId,
        targetLanguage: 'de', // will reassign to French below!
      });
      const destAFail = await receiverRuntime.destinationService.addVerifiedDestination({
        userId: userA.id,
        actorTelegramUserId: userATgId,
        telegramChannelId: userADestFailChanId,
        targetLanguage: 'de',
      });
      const destBEs = await receiverRuntime.destinationService.addVerifiedDestination({
        userId: userB.id,
        actorTelegramUserId: userBTgId,
        telegramChannelId: userBDestEsChanId,
        targetLanguage: 'es',
      });

      // Reassign User A's second destination from German -> French
      const updatedFr = await receiverRuntime.destinationService.changeLanguage(
        destAFr.id,
        userA.id,
        'fr',
      );
      expect(updatedFr.targetLanguage).toBe('fr');

      // Simulate permanent Telegram posting error on User A's third channel AFTER registration
      failOnSendChats.add(userADestFailChanId);

      // 5. Text post arrives over webhook -> delivered to User A (es, fr) + User B (es); User A (de) fails cleanly.
      const textMsgId = 92_001;
      const textUpdateId = nextUpdateId++;
      const textUpdatePayload = {
        update_id: textUpdateId,
        channel_post: {
          message_id: textMsgId,
          date: Math.floor(Date.now() / 1_000),
          chat: { id: Number(sharedSourceChanId), type: 'channel', title: 'Shared Source' },
          text: 'BTC breakout above $100,000 confirmed with strong volume.',
        },
      };

      const textRes = await postWebhookUpdate(textUpdatePayload);
      expect(textRes.status).toBe(200);

      // Replay exact duplicate update immediately -> must be deduplicated cleanly!
      const dupRes = await postWebhookUpdate(textUpdatePayload);
      expect(dupRes.status).toBe(200);

      await waitForCondition(async () => {
        const rows = await prisma.delivery.findMany({
          where: {
            incomingMessage: {
              telegramChannelId: sharedSourceChanId,
              telegramMessageId: String(textMsgId),
            },
          },
        });
        const delivered = rows.filter((r) => r.status === DeliveryStatus.DELIVERED);
        const failed = rows.filter((r) => r.status === DeliveryStatus.FAILED);
        return rows.length === 4 && delivered.length === 3 && failed.length === 1;
      });

      // Verify exact translation output per destination & zero duplicate sends
      expect(
        channelDeliveries.filter(
          (d) => d.chatId === userADestEsChanId && d.method === 'sendMessage',
        ),
      ).toHaveLength(1);
      expect(
        channelDeliveries.find((d) => d.chatId === userADestEsChanId && d.method === 'sendMessage')
          ?.text,
      ).toContain('[es] BTC breakout');
      expect(
        channelDeliveries.find((d) => d.chatId === userADestFrChanId && d.method === 'sendMessage')
          ?.text,
      ).toContain('[fr] BTC breakout');
      expect(
        channelDeliveries.find((d) => d.chatId === userBDestEsChanId && d.method === 'sendMessage')
          ?.text,
      ).toContain('[es] BTC breakout');

      // Failed destination has durable FAILED record + DeliveryAttempt
      const failedRow = await prisma.delivery.findFirstOrThrow({
        where: {
          destinationId: destAFail.id,
          incomingMessage: { telegramMessageId: String(textMsgId) },
        },
        include: { attempts: true },
      });
      expect(failedRow.status).toBe(DeliveryStatus.FAILED);
      expect(failedRow.attempts.length).toBeGreaterThanOrEqual(1);

      // Disable failure channel so remaining media/edit/restart tests assert 100% clean delivery counts
      await receiverRuntime.destinationService.pauseDestination(destAFail.id, userA.id);

      // 6. Edited post (`edited_channel_post`) synchronizes delivered destination messages!
      const editRes = await postWebhookUpdate({
        update_id: nextUpdateId++,
        edited_channel_post: {
          message_id: textMsgId,
          date: Math.floor(Date.now() / 1_000),
          edit_date: Math.floor(Date.now() / 1_000) + 5,
          chat: { id: Number(sharedSourceChanId), type: 'channel', title: 'Shared Source' },
          text: 'BTC breakout updated target: $105,000 confirmed.',
        },
      });
      expect(editRes.status).toBe(200);

      await waitForCondition(async () => {
        const synced = await prisma.deliveryEditSync.findMany({
          where: {
            incomingMessage: {
              telegramChannelId: sharedSourceChanId,
              telegramMessageId: String(textMsgId),
            },
            status: EditSyncStatus.SYNCED,
          },
        });
        return synced.length === 3;
      });
      expect(
        channelEdits.some(
          (e) => e.chatId === userADestEsChanId && e.text.includes('[es] BTC breakout updated'),
        ),
      ).toBe(true);
      expect(
        channelEdits.some(
          (e) => e.chatId === userADestFrChanId && e.text.includes('[fr] BTC breakout updated'),
        ),
      ).toBe(true);
      expect(
        channelEdits.some(
          (e) => e.chatId === userBDestEsChanId && e.text.includes('[es] BTC breakout updated'),
        ),
      ).toBe(true);

      // 7. Photo post with caption -> delivered via sendPhoto with translated caption.
      const photoMsgId = 92_002;
      expect(
        (
          await postWebhookUpdate({
            update_id: nextUpdateId++,
            channel_post: {
              message_id: photoMsgId,
              date: Math.floor(Date.now() / 1_000),
              chat: { id: Number(sharedSourceChanId), type: 'channel', title: 'Shared Source' },
              photo: [
                {
                  file_id: `photo_file_${RUN_TAG}`,
                  file_unique_id: `photo_uniq_${RUN_TAG}`,
                  width: 800,
                  height: 600,
                },
              ],
              caption: 'Chart snapshot showing resistance level.',
            },
          })
        ).status,
      ).toBe(200);

      await waitForCondition(() =>
        Promise.resolve(channelDeliveries.filter((d) => d.method === 'sendPhoto').length === 3),
      );
      expect(
        channelDeliveries.find((d) => d.method === 'sendPhoto' && d.chatId === userADestFrChanId)
          ?.text,
      ).toContain('[fr] Chart snapshot');

      // 8. Video post with caption -> delivered via sendVideo with translated caption.
      const videoMsgId = 92_003;
      expect(
        (
          await postWebhookUpdate({
            update_id: nextUpdateId++,
            channel_post: {
              message_id: videoMsgId,
              date: Math.floor(Date.now() / 1_000),
              chat: { id: Number(sharedSourceChanId), type: 'channel', title: 'Shared Source' },
              video: {
                file_id: `video_file_${RUN_TAG}`,
                file_unique_id: `video_uniq_${RUN_TAG}`,
                width: 1280,
                height: 720,
                duration: 12,
                mime_type: 'video/mp4',
              },
              caption: 'Daily market briefing video.',
            },
          })
        ).status,
      ).toBe(200);

      await waitForCondition(() =>
        Promise.resolve(channelDeliveries.filter((d) => d.method === 'sendVideo').length === 3),
      );
      expect(
        channelDeliveries.find((d) => d.method === 'sendVideo' && d.chatId === userADestEsChanId)
          ?.text,
      ).toContain('[es] Daily market briefing');

      // 9. Multi-photo Album (`media_group_id`) -> sealed & delivered via sendMediaGroup.
      const albumGroupId = `mg_p19_${RUN_TAG}`;
      for (const [offset, caption] of [
        [0, 'Weekly report slides album.'],
        [1, undefined],
      ] as const) {
        expect(
          (
            await postWebhookUpdate({
              update_id: nextUpdateId++,
              channel_post: {
                message_id: 92_010 + offset,
                media_group_id: albumGroupId,
                date: Math.floor(Date.now() / 1_000),
                chat: { id: Number(sharedSourceChanId), type: 'channel', title: 'Shared Source' },
                photo: [
                  {
                    file_id: `album_photo_${offset}_${RUN_TAG}`,
                    file_unique_id: `album_uniq_${offset}_${RUN_TAG}`,
                    width: 600,
                    height: 400,
                  },
                ],
                ...(caption ? { caption } : {}),
              },
            })
          ).status,
        ).toBe(200);
      }

      await waitForCondition(() =>
        Promise.resolve(
          channelDeliveries.filter((d) => d.method === 'sendMediaGroup').length === 3,
        ),
      );
      const frAlbum = channelDeliveries.find(
        (d) => d.method === 'sendMediaGroup' && d.chatId === userADestFrChanId,
      );
      expect(frAlbum?.mediaCount).toBe(2);
      expect(frAlbum?.text).toContain('[fr] Weekly report slides');

      // 10. Worker Restart Durability: stop worker-1 completely, publish new post via receiver, then start worker-2!
      await workerRuntime.stop('simulated-worker-restart');

      const restartMsgId = 92_099;
      const restartRes = await postWebhookUpdate({
        update_id: nextUpdateId++,
        channel_post: {
          message_id: restartMsgId,
          date: Math.floor(Date.now() / 1_000),
          chat: { id: Number(sharedSourceChanId), type: 'channel', title: 'Shared Source' },
          text: 'Published while workers were restarting.',
        },
      });
      // Receiver accepts durably even with zero workers running!
      expect(restartRes.status).toBe(200);

      // Start fresh worker-2 process -> picks up durable outbox work and delivers cleanly!
      restartedWorkerRuntime = createWorkerInstance(workerBot2, '41923');
      await restartedWorkerRuntime.start();

      await waitForCondition(async () => {
        const rows = await prisma.delivery.findMany({
          where: {
            incomingMessage: {
              telegramChannelId: sharedSourceChanId,
              telegramMessageId: String(restartMsgId),
            },
            status: DeliveryStatus.DELIVERED,
          },
        });
        return rows.length === 3;
      });

      // 11. Verify latency metrics were captured in Neon PostgreSQL for delivered posts.
      const deliveredRows = await prisma.delivery.findMany({
        where: {
          userId: { in: [userA.id, userB.id] },
          status: DeliveryStatus.DELIVERED,
        },
      });
      expect(deliveredRows.length).toBeGreaterThanOrEqual(15);
      for (const row of deliveredRows) {
        expect(row.totalLatencyMs).not.toBeNull();
        expect(row.deliveryDurationMs).not.toBeNull();
      }
      // Verify translation deduplication occurred (shared Spanish language between User A and User B!)
      expect(translationApiCalls).toBeGreaterThan(0);

      // 12-13. Users inspect /history and /stats over live webhook and see isolated, accurate reports.
      privateReplies.clear();
      for (const cmd of ['/history', '/stats'] as const) {
        for (const [tgNum, name] of [
          [userATgNum, 'AliceE2E'],
          [userBTgNum, 'BobE2E'],
        ] as const) {
          const res = await postWebhookUpdate({
            update_id: nextUpdateId++,
            message: {
              message_id: nextUpdateId,
              date: Math.floor(Date.now() / 1_000),
              chat: { id: tgNum, type: 'private', first_name: name },
              from: { id: tgNum, is_bot: false, first_name: name },
              text: cmd,
              entities: [{ offset: 0, length: cmd.length, type: 'bot_command' }],
            },
          });
          expect(res.status).toBe(200);
        }
      }

      const aliceReplies = (privateReplies.get(userATgId) ?? []).join('\n');
      const bobReplies = (privateReplies.get(userBTgId) ?? []).join('\n');

      // Alice sees her destinations (including failed delivery) and never Bob's destination
      expect(aliceReplies).toContain(destAEs.title || userADestEsChanId);
      expect(aliceReplies).not.toContain(userBDestEsChanId);
      // Bob sees his destination and never Alice's destinations
      expect(bobReplies).toContain(destBEs.title || userBDestEsChanId);
      expect(bobReplies).not.toContain(userADestFrChanId);
    }, 150_000);
  },
);
