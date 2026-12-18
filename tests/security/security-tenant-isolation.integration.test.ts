import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { Telegraf, Telegram, TelegramError as TelegrafApiError } from 'telegraf';
import type { ChatFromGetChat, ChatMember, Update, UserFromGetMe } from 'telegraf/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRuntimeApplication, type RuntimeApplication } from '../../src/app.js';
import type { BotContext } from '../../src/bot/index.js';
import {
  buildDeliveryDetailCallbackData,
  buildDeliveryRetryCallbackData,
  buildDestinationCallbackData,
  buildFlowConfirmCallbackData,
  buildMenuCallbackData,
} from '../../src/bot/validation/input.schemas.js';
import { createLogger } from '../../src/config/logger.js';
import {
  DeliveryStatus,
  DestinationStatus,
  IncomingMessageType,
  SourceStatus,
  UserStatus,
} from '../../src/generated/prisma/client.js';
import { createOpenAITranslationProvider, type FetchLike } from '../../src/translation/index.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'] || 'redis://127.0.0.1:6379';
const HAS_LIVE_DEPS = Boolean(DATABASE_URL);

const RUN_ID = randomUUID().slice(0, 8);
const RUN_SEED = parseInt(RUN_ID, 16) % 100_000;
const QUEUE_PREFIX = `posta-p18-sec-${RUN_ID}`;
const SESSION_PREFIX = `posta:p18:session:${RUN_ID}:`;
const MOCK_OPENAI_MODEL = `gpt-4o-mini-p18-${RUN_ID}`;
const WEBHOOK_SECRET = `p18_webhook_secret_${RUN_ID}_abcdef123456`;

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 878_222_333,
  is_bot: true,
  first_name: 'Posta Security Audit Bot',
  username: 'posta_p18_sec_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(check: () => Promise<boolean>, timeoutMs = 40_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await sleep(80);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for security integration condition`);
}

describe.skipIf(!HAS_LIVE_DEPS)(
  'Phase 18 — Multi-Tenant Isolation, Access Control, Webhook Security & Abuse Protection (Live Neon + Redis + BullMQ)',
  () => {
    let runtime: RuntimeApplication;
    let bot: Telegraf<BotContext>;
    const createdUserIds: string[] = [];

    const attackerTgNum = 981_000_000 + RUN_SEED;
    const victimTgNum = 982_000_000 + RUN_SEED;
    const abuseTgNum = 983_000_000 + RUN_SEED;
    const attackerTgId = String(attackerTgNum);
    const victimTgId = String(victimTgNum);
    const abuseTgId = String(abuseTgNum);

    const srcAChanId = String(-1009811000000 - RUN_SEED);
    const srcBPrivateChanId = String(-1009821000000 - RUN_SEED);
    const destAChanId = String(-1009812000000 - RUN_SEED);
    const destBChanId = String(-1009822000000 - RUN_SEED);
    const destBFailChanId = String(-1009823000000 - RUN_SEED);
    const abuseDest1ChanId = String(-1009831000000 - RUN_SEED);
    const abuseDest2ChanId = String(-1009832000000 - RUN_SEED);
    const abuseDest3ChanId = String(-1009833000000 - RUN_SEED);
    const abuseSrcChanId = String(-1009834000000 - RUN_SEED);

    const privateRepliesByUser = new Map<string, string[]>();
    const channelSendsByChat = new Map<string, string[]>();
    const failForeverChats = new Set<string>([destBFailChanId]);
    let nextMsgId = 990_000;
    let nextUpdateId = 980_000;

    // Channel admin map: which Telegram users are creators/admins of each channel.
    const channelAdmins = new Map<string, Set<number>>([
      [srcAChanId, new Set([attackerTgNum])],
      [destAChanId, new Set([attackerTgNum])],
      [srcBPrivateChanId, new Set([victimTgNum])],
      [destBChanId, new Set([victimTgNum])],
      [destBFailChanId, new Set([victimTgNum])],
      [abuseDest1ChanId, new Set([abuseTgNum])],
      [abuseDest2ChanId, new Set([abuseTgNum])],
      [abuseDest3ChanId, new Set([abuseTgNum])],
      [abuseSrcChanId, new Set([abuseTgNum])],
    ]);

    function makePrivateMessage(telegramUserId: number, text: string): Update {
      const id = nextUpdateId++;
      const isCommand = text.startsWith('/');
      return {
        update_id: id,
        message: {
          message_id: id,
          date: Math.floor(Date.now() / 1_000),
          chat: { id: telegramUserId, type: 'private', first_name: `U${telegramUserId}` },
          from: { id: telegramUserId, is_bot: false, first_name: `U${telegramUserId}` },
          text,
          ...(isCommand
            ? { entities: [{ offset: 0, length: text.length, type: 'bot_command' }] }
            : {}),
        },
      };
    }

    function makePrivateCallback(telegramUserId: number, data: string): Update {
      const id = nextUpdateId++;
      return {
        update_id: id,
        callback_query: {
          id: `cb_p18_${id}`,
          from: { id: telegramUserId, is_bot: false, first_name: `U${telegramUserId}` },
          chat_instance: `ci_${telegramUserId}`,
          data,
          message: {
            message_id: id,
            date: Math.floor(Date.now() / 1_000),
            chat: { id: telegramUserId, type: 'private', first_name: `U${telegramUserId}` },
            text: 'Menu',
          },
        },
      };
    }

    beforeAll(async () => {
      const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
      bot = new Telegraf<BotContext>('123456789:p18_security_audit_token_placeholder_12345');

      bot.telegram.getMe = () => Promise.resolve(MOCK_BOT_INFO);
      bot.telegram.deleteWebhook = () => Promise.resolve(true);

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

        if (method === 'setWebhook') {
          return Promise.resolve(true);
        }

        const toSafeIdString = (value: unknown): string =>
          typeof value === 'string' || typeof value === 'number' ? String(value) : '';

        if (method === 'getChat') {
          const rawChatId = toSafeIdString(payload['chat_id']);
          if (rawChatId === '@victim_dest_pub' || rawChatId === destBChanId) {
            return Promise.resolve({
              id: Number(destBChanId),
              type: 'channel',
              title: 'Victim French Destination',
              username: 'victim_dest_pub',
            } as ChatFromGetChat);
          }
          if (rawChatId === srcBPrivateChanId) {
            return Promise.resolve({
              id: Number(srcBPrivateChanId),
              type: 'channel',
              title: 'Victim Private Source',
            } as ChatFromGetChat);
          }
          if (channelAdmins.has(rawChatId)) {
            return Promise.resolve({
              id: Number(rawChatId),
              type: 'channel',
              title: `Channel ${rawChatId}`,
            } as ChatFromGetChat);
          }
          return Promise.reject(
            new TelegrafApiError({ error_code: 400, description: 'Bad Request: chat not found' }),
          );
        }

        if (method === 'getChatMember') {
          const chatIdStr = toSafeIdString(payload['chat_id']);
          const userIdNum = Number(payload['user_id'] ?? 0);

          // Bot is administrator with posting rights in all test channels
          if (userIdNum === MOCK_BOT_INFO.id) {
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
              can_post_messages: true,
            } as ChatMember);
          }

          const admins = channelAdmins.get(chatIdStr);
          if (admins?.has(userIdNum)) {
            return Promise.resolve({
              status: 'creator',
              user: { id: userIdNum, is_bot: false, first_name: `Owner${userIdNum}` },
              is_anonymous: false,
            } as ChatMember);
          }

          // Any non-owner is only a regular subscriber ('member')
          return Promise.resolve({
            status: 'member',
            user: { id: userIdNum, is_bot: false, first_name: `Member${userIdNum}` },
          } as ChatMember);
        }

        if (method === 'sendMessage') {
          const chatIdStr = toSafeIdString(payload['chat_id']);
          const text = typeof payload['text'] === 'string' ? payload['text'] : '';

          if (chatIdStr.startsWith('-100')) {
            if (failForeverChats.has(chatIdStr)) {
              return Promise.reject(
                new TelegrafApiError({
                  error_code: 400,
                  description: 'Bad Request: simulated permanent delivery failure',
                }),
              );
            }
            const list = channelSendsByChat.get(chatIdStr) ?? [];
            list.push(text);
            channelSendsByChat.set(chatIdStr, list);
            return Promise.resolve({
              message_id: nextMsgId++,
              date: Math.floor(Date.now() / 1_000),
              chat: { id: Number(chatIdStr), type: 'channel' },
            });
          }

          const replies = privateRepliesByUser.get(chatIdStr) ?? [];
          replies.push(text);
          privateRepliesByUser.set(chatIdStr, replies);
          return Promise.resolve({
            message_id: nextMsgId++,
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
        const targetTag = tagMatch?.[1] ?? 'fr';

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
              usage: { prompt_tokens: 15, completion_tokens: 15 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
      };

      const translationProvider = createOpenAITranslationProvider({
        apiKey: 'sk-p18-sec-key',
        model: MOCK_OPENAI_MODEL,
        fetchImpl: mockOpenAiFetch,
      });

      runtime = createRuntimeApplication({
        envSource: {
          NODE_ENV: 'test',
          LOG_LEVEL: 'silent',
          DATABASE_URL: DATABASE_URL ?? '',
          REDIS_URL,
          BOT_TOKEN: '123456789:p18_security_audit_token_placeholder_12345',
          TELEGRAM_MODE: 'webhook',
          PORT: '41891',
          WEBHOOK_DOMAIN: 'https://bot.example.com',
          WEBHOOK_PATH: '/telegram/webhook',
          WEBHOOK_SECRET,
          TRANSLATION_PROVIDER: 'openai',
          OPENAI_API_KEY: 'sk-p18-sec-key',
          OPENAI_MODEL: MOCK_OPENAI_MODEL,
          TELEGRAM_PER_CHAT_MIN_INTERVAL_MS: '20',
          TELEGRAM_SEND_TIMEOUT_MS: '10000',
          ABUSE_MAX_DESTINATIONS_PER_USER: '2',
          ABUSE_COMMAND_RATE_LIMIT_MAX: '50',
          ABUSE_REGISTRATION_RATE_LIMIT_MAX: '50',
          ABUSE_MANUAL_RETRY_RATE_LIMIT_MAX: '2',
          ABUSE_SOURCE_INGESTION_RATE_LIMIT_MAX: '2',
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
        await runtime.stop('phase18-security-cleanup');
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
          BOT_TOKEN: '123456789:p18_security_audit_token_placeholder_12345',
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

    it('blocks every unauthorized cross-tenant attempt by User A against User B (destinations, source, language, history, retry, channel hijacking, pipeline forgery, DB composite FKs, and group bypass)', async () => {
      const prisma = runtime.db.prisma;

      const [userA, userB] = await Promise.all([
        runtime.repositories.users.upsertByTelegramUserId({
          telegramUserId: attackerTgId,
          firstName: 'AttackerA',
        }),
        runtime.repositories.users.upsertByTelegramUserId({
          telegramUserId: victimTgId,
          firstName: 'VictimB',
        }),
      ]);
      createdUserIds.push(userA.id, userB.id);

      const [srcA, srcB, destA, destB, destBFail] = await Promise.all([
        runtime.repositories.sources.registerActiveForUser({
          userId: userA.id,
          telegramChannelId: srcAChanId,
          title: 'Attacker Source',
          verifiedAt: new Date(),
        }),
        runtime.repositories.sources.registerActiveForUser({
          userId: userB.id,
          telegramChannelId: srcBPrivateChanId,
          title: 'Victim Private Source',
          verifiedAt: new Date(),
        }),
        runtime.repositories.destinations.createForUser({
          userId: userA.id,
          telegramChannelId: destAChanId,
          title: 'Attacker Spanish',
          targetLanguage: 'es',
          botCanPost: true,
          lastVerifiedAt: new Date(),
        }),
        runtime.repositories.destinations.createForUser({
          userId: userB.id,
          telegramChannelId: destBChanId,
          title: 'Victim French',
          username: 'victim_dest_pub',
          targetLanguage: 'fr',
          botCanPost: true,
          lastVerifiedAt: new Date(),
        }),
        runtime.repositories.destinations.createForUser({
          userId: userB.id,
          telegramChannelId: destBFailChanId,
          title: 'Victim Failing Dest',
          targetLanguage: 'de',
          botCanPost: true,
          lastVerifiedAt: new Date(),
        }),
      ]);
      expect(srcA.id).toBeTruthy();
      expect(destA.id).toBeTruthy();

      // Publish a post in Victim's private source -> produces 1 DELIVERED + 1 FAILED delivery for User B.
      await bot.handleUpdate({
        update_id: nextUpdateId++,
        channel_post: {
          message_id: 91_001,
          date: Math.floor(Date.now() / 1_000),
          chat: { id: Number(srcBPrivateChanId), type: 'channel', title: 'Victim Private Source' },
          text: `Confidential victim update run=${RUN_ID}`,
        },
      });

      await waitForCondition(async () => {
        const bDeliveries = await prisma.delivery.findMany({
          where: { userId: userB.id, incomingMessage: { telegramMessageId: '91001' } },
        });
        return (
          bDeliveries.length === 2 &&
          bDeliveries.some((d) => d.status === DeliveryStatus.DELIVERED) &&
          bDeliveries.some((d) => d.status === DeliveryStatus.FAILED)
        );
      });

      const victimDeliveries = await prisma.delivery.findMany({
        where: { userId: userB.id, incomingMessage: { telegramMessageId: '91001' } },
      });
      const victimDelivered = victimDeliveries.find((d) => d.status === DeliveryStatus.DELIVERED);
      const victimFailed = victimDeliveries.find((d) => d.status === DeliveryStatus.FAILED);
      expect(victimDelivered).toBeDefined();
      expect(victimFailed).toBeDefined();

      // --- 1. User A attempts to VIEW User B's destinations ---
      await bot.handleUpdate(makePrivateMessage(attackerTgNum, '/destinations'));
      expect(privateRepliesByUser.get(attackerTgId)?.at(-1)).not.toContain('Victim French');

      await bot.handleUpdate(
        makePrivateCallback(attackerTgNum, buildDestinationCallbackData('view', destB.id)),
      );
      expect(privateRepliesByUser.get(attackerTgId)?.at(-1)).toContain('not found in your account');
      await expect(
        runtime.destinationService.getDestinationForUser(destB.id, userA.id),
      ).rejects.toThrow('Destination channel not found for user');

      // --- 2. User A attempts to REMOVE User B's source (and hijack User B's private source) ---
      await bot.handleUpdate(makePrivateCallback(victimTgNum, buildMenuCallbackData('src_remove')));
      const victimRemoveSession = await runtime.botService.sessionStore.get(victimTgId);
      expect(victimRemoveSession?.step).toBe('remove_source:awaiting_confirmation');

      // Attacker steals/guesses Victim's flowId and sends confirmation callback
      await bot.handleUpdate(
        makePrivateCallback(
          attackerTgNum,
          buildFlowConfirmCallbackData(victimRemoveSession?.flowId ?? '', 'yes'),
        ),
      );
      expect(privateRepliesByUser.get(attackerTgId)?.at(-1)).toContain(
        'expired or is no longer active',
      );
      await runtime.botService.sessionStore.clear(victimTgId);

      await expect(
        runtime.repositories.sources.updateStatusForUser(srcB.id, userA.id, SourceStatus.REMOVED),
      ).rejects.toThrow('Source channel not found for user');

      // Attacker tries to register Victim's private source channel -> BLOCKED by caller admin check!
      const hijackSrc = await runtime.sourceService.verifyCandidateSource(
        userA.id,
        srcBPrivateChanId,
        attackerTgId,
      );
      expect(hijackSrc).toMatchObject({ ok: false, reason: 'USER_NOT_CHANNEL_ADMIN' });
      expect((await runtime.repositories.sources.findActiveByUserId(userB.id))?.id).toBe(srcB.id);

      // --- 3. User A attempts to CHANGE User B's destination language ---
      await bot.handleUpdate(
        makePrivateCallback(
          attackerTgNum,
          buildDestinationCallbackData('change_language', destB.id),
        ),
      );
      expect(privateRepliesByUser.get(attackerTgId)?.at(-1)).toContain('not found in your account');
      await expect(
        runtime.destinationService.changeLanguage(destB.id, userA.id, 'de'),
      ).rejects.toThrow('Destination channel not found for user');
      expect(
        (await runtime.destinationService.getDestinationForUser(destB.id, userB.id)).targetLanguage,
      ).toBe('fr');

      // --- 4. User A attempts to VIEW User B's delivery history, stats, & delivery details ---
      await bot.handleUpdate(makePrivateMessage(attackerTgNum, '/history'));
      expect(privateRepliesByUser.get(attackerTgId)?.at(-1)).toContain('0 total');
      expect(privateRepliesByUser.get(attackerTgId)?.at(-1)).not.toContain('Victim French');

      await bot.handleUpdate(
        makePrivateCallback(
          attackerTgNum,
          buildDeliveryDetailCallbackData('all', 1, victimDelivered?.id ?? ''),
        ),
      );
      expect(privateRepliesByUser.get(attackerTgId)?.at(-1)).toContain('not found in your account');
      expect(
        await runtime.reportingService.getDeliveryDetails(userA.id, victimDelivered?.id ?? ''),
      ).toBeNull();

      // --- 5. User A attempts to RETRY User B's failed delivery ---
      await bot.handleUpdate(
        makePrivateCallback(
          attackerTgNum,
          buildDeliveryRetryCallbackData('failed', 1, victimFailed?.id ?? ''),
        ),
      );
      expect(privateRepliesByUser.get(attackerTgId)?.at(-1)).toContain('not found in your account');
      const forgedRetry = await runtime.reportingService.retryFailedDelivery(
        userA.id,
        victimFailed?.id ?? '',
        { actorTelegramUserId: attackerTgId },
      );
      expect(forgedRetry).toMatchObject({ ok: false, reason: 'NOT_FOUND' });
      expect(
        (await prisma.delivery.findUnique({ where: { id: victimFailed?.id ?? '' } }))?.status,
      ).toBe(DeliveryStatus.FAILED);

      // --- 6. User A attempts to TRIGGER PROCESSING / DISTRIBUTION against User B's configuration ---
      // 6a. Destination hijacking via bot flow: User A tries to add Victim's @victim_dest_pub
      const hijackDest = await runtime.destinationService.verifyCandidateDestination(
        userA.id,
        '@victim_dest_pub',
        attackerTgId,
      );
      expect(hijackDest).toMatchObject({ ok: false, reason: 'USER_NOT_CHANNEL_ADMIN' });
      await expect(
        runtime.destinationService.addVerifiedDestination({
          userId: userA.id,
          actorTelegramUserId: attackerTgId,
          telegramChannelId: destBChanId,
          targetLanguage: 'es',
        }),
      ).rejects.toThrow(/Administrator|Owner/);

      // 6b. Cross-tenant edit tampering on Victim's incoming message rejected
      await expect(
        runtime.repositories.incomingMessages.recordEditedIdempotently({
          userId: userA.id,
          sourceId: srcB.id,
          telegramChannelId: srcBPrivateChanId,
          telegramMessageId: '91001',
          messageType: IncomingMessageType.TEXT,
          textContent: 'Tampered edit',
          editFingerprint: 'tampered_fp',
        }),
      ).rejects.toThrow('Cross-tenant incoming message ownership mismatch');

      // 6c. Forged pipeline stage jobs pairing User A's userId with User B's records fail closed
      const victimIncoming = await prisma.incomingMessage.findFirst({
        where: { userId: userB.id, telegramMessageId: '91001' },
      });
      expect(victimIncoming).not.toBeNull();
      if (runtime.pipeline && victimIncoming && victimDelivered) {
        await expect(
          runtime.pipeline.stages.prepareUserDistribution({
            incomingPostId: victimIncoming.id,
            userId: userA.id,
            sourceId: srcB.id,
            telegramChatId: srcBPrivateChanId,
            telegramMessageId: '91001',
            enqueuedAt: Date.now(),
          }),
        ).rejects.toThrow();

        await expect(
          runtime.pipeline.stages.executeDelivery(
            {
              deliveryRecordId: victimDelivered.id,
              userId: userA.id,
              incomingPostId: victimIncoming.id,
              destinationChannelId: destB.id,
              targetLanguage: 'fr',
              enqueuedAt: Date.now(),
            },
            { attemptsMade: 0, maxAttempts: 1 },
          ),
        ).rejects.toThrow();
      }

      // 6d. PostgreSQL composite FK rejects cross-tenant DeliveryAttempt insert at schema level!
      await expect(
        prisma.deliveryAttempt.create({
          data: {
            deliveryId: victimDelivered?.id ?? '',
            userId: userA.id, // Cross-tenant mismatch!
            destinationId: destA.id,
            attemptNumber: 99,
          },
        }),
      ).rejects.toThrow();

      // 6e. Group-chat bypass attempt is silently ignored without touching private config
      const repliesBeforeGroup = privateRepliesByUser.get(attackerTgId)?.length ?? 0;
      await bot.handleUpdate({
        update_id: nextUpdateId++,
        message: {
          message_id: nextUpdateId,
          date: Math.floor(Date.now() / 1_000),
          chat: { id: -100555444333, type: 'supergroup', title: 'Public Group' },
          from: { id: attackerTgNum, is_bot: false, first_name: 'AttackerA' },
          text: '/destinations',
          entities: [{ offset: 0, length: 13, type: 'bot_command' }],
        },
      });
      expect(privateRepliesByUser.get(attackerTgId)?.length ?? 0).toBe(repliesBeforeGroup);

      // 6f. Suspending User A stops source ingestion and manual retries immediately
      await runtime.repositories.users.updateStatus(userA.id, UserStatus.SUSPENDED);
      const suspendedIngest = await runtime.sourcePostIngestionService.handleChannelUpdate({
        update_id: nextUpdateId++,
        channel_post: {
          message_id: 92_001,
          date: Math.floor(Date.now() / 1_000),
          chat: { id: Number(srcAChanId), type: 'channel', title: 'Attacker Source' },
          text: 'Should not ingest for suspended user',
        },
      });
      expect(suspendedIngest).toMatchObject({ status: 'ignored', reason: 'UNREGISTERED_SOURCE' });
      expect(channelSendsByChat.get(destBChanId)).toHaveLength(1);
      expect(destBFail.status).toBe(DestinationStatus.ACTIVE);
    }, 60_000);

    it('enforces live webhook secret authentication, security headers, and Redis-backed abuse protections', async () => {
      const port = runtime.botService.getWebhookPort();
      expect(port).toBeDefined();
      const webhookUrl = `http://127.0.0.1:${port}/telegram/webhook`;

      // 1. Missing or wrong webhook secret -> 403 Forbidden + hardened headers
      const noSecretRes = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ update_id: 1 }),
      });
      expect(noSecretRes.status).toBe(403);
      expect(noSecretRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(noSecretRes.headers.get('cache-control')).toBe('no-store');

      const badSecretRes = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-telegram-bot-api-secret-token': 'wrong-secret-token',
        },
        body: JSON.stringify({ update_id: 1 }),
      });
      expect(badSecretRes.status).toBe(403);

      // Wrong Content-Type -> 415
      const badContentTypeRes = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'text/plain',
          'x-telegram-bot-api-secret-token': WEBHOOK_SECRET,
        },
        body: '{}',
      });
      expect(badContentTypeRes.status).toBe(415);

      // Invalid Telegram update payloads -> 400 (negative update_id or missing payload object)
      const badUpdateRes = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-telegram-bot-api-secret-token': WEBHOOK_SECRET,
        },
        body: JSON.stringify({ update_id: -99 }),
      });
      expect(badUpdateRes.status).toBe(400);

      const emptyUpdateRes = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-telegram-bot-api-secret-token': WEBHOOK_SECRET,
        },
        body: JSON.stringify({ update_id: nextUpdateId++ }),
      });
      expect(emptyUpdateRes.status).toBe(400);

      // Valid secret + valid Telegram update -> 200 OK
      const validRes = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-telegram-bot-api-secret-token': WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: nextUpdateId++,
          message: {
            message_id: nextUpdateId,
            date: Math.floor(Date.now() / 1_000),
            chat: { id: -100555444333, type: 'supergroup', title: 'Webhook Smoke Group' },
            text: 'hello',
          },
        }),
      });
      expect(validRes.status).toBe(200);

      // 2. Live Redis-backed abuse limits: max destinations per user (= 2 in this runtime)
      const abuseUser = await runtime.repositories.users.upsertByTelegramUserId({
        telegramUserId: abuseTgId,
        firstName: 'AbuseTester',
      });
      createdUserIds.push(abuseUser.id);

      await runtime.destinationService.addVerifiedDestination({
        userId: abuseUser.id,
        actorTelegramUserId: abuseTgId,
        telegramChannelId: abuseDest1ChanId,
        targetLanguage: 'es',
      });
      await runtime.destinationService.addVerifiedDestination({
        userId: abuseUser.id,
        actorTelegramUserId: abuseTgId,
        telegramChannelId: abuseDest2ChanId,
        targetLanguage: 'fr',
      });

      const overQuotaVerify = await runtime.destinationService.verifyCandidateDestination(
        abuseUser.id,
        abuseDest3ChanId,
        abuseTgId,
      );
      expect(overQuotaVerify).toMatchObject({ ok: false, reason: 'MAX_DESTINATIONS_EXCEEDED' });
      await expect(
        runtime.destinationService.addVerifiedDestination({
          userId: abuseUser.id,
          actorTelegramUserId: abuseTgId,
          telegramChannelId: abuseDest3ChanId,
          targetLanguage: 'de',
        }),
      ).rejects.toThrow(/maximum limit of 2 destination/);

      // 3. Live Redis-backed manual retry rate limit (= 2 in this runtime)
      const r1 = await runtime.reportingService.retryFailedDelivery(abuseUser.id, 'nonexistent_1');
      const r2 = await runtime.reportingService.retryFailedDelivery(abuseUser.id, 'nonexistent_2');
      const r3 = await runtime.reportingService.retryFailedDelivery(abuseUser.id, 'nonexistent_3');
      expect(r1).toMatchObject({ ok: false, reason: 'NOT_FOUND' });
      expect(r2).toMatchObject({ ok: false, reason: 'NOT_FOUND' });
      expect(r3).toMatchObject({ ok: false, reason: 'RATE_LIMIT_EXCEEDED' });

      // 4. Live Redis-backed source ingestion burst protection (= 2 posts per window in this runtime)
      await runtime.repositories.sources.registerActiveForUser({
        userId: abuseUser.id,
        telegramChannelId: abuseSrcChanId,
        title: 'Flood Source',
        verifiedAt: new Date(),
      });

      const p1 = await runtime.sourcePostIngestionService.handleChannelUpdate({
        update_id: nextUpdateId++,
        channel_post: {
          message_id: 93_001,
          date: Math.floor(Date.now() / 1_000),
          chat: { id: Number(abuseSrcChanId), type: 'channel', title: 'Flood Source' },
          text: 'Burst 1',
        },
      });
      const p2 = await runtime.sourcePostIngestionService.handleChannelUpdate({
        update_id: nextUpdateId++,
        channel_post: {
          message_id: 93_002,
          date: Math.floor(Date.now() / 1_000),
          chat: { id: Number(abuseSrcChanId), type: 'channel', title: 'Flood Source' },
          text: 'Burst 2',
        },
      });
      const p3 = await runtime.sourcePostIngestionService.handleChannelUpdate({
        update_id: nextUpdateId++,
        channel_post: {
          message_id: 93_003,
          date: Math.floor(Date.now() / 1_000),
          chat: { id: Number(abuseSrcChanId), type: 'channel', title: 'Flood Source' },
          text: 'Burst 3 should be rate limited',
        },
      });
      expect(p1.status).toBe('accepted');
      expect(p2.status).toBe('accepted');
      expect(p3).toMatchObject({ status: 'ignored', reason: 'RATE_LIMITED' });
    }, 45_000);
  },
);
