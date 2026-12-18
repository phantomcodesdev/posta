import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import { Telegraf, Telegram, TelegramError as TelegrafApiError } from 'telegraf';
import type { ChatFromGetChat, ChatMember, Update, UserFromGetMe } from 'telegraf/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRuntimeApplication, type RuntimeApplication } from '../../src/app.js';
import type { BotContext } from '../../src/bot/index.js';
import {
  buildFlowConfirmCallbackData,
  buildFlowLanguageCallbackData,
  buildMenuCallbackData,
} from '../../src/bot/validation/input.schemas.js';
import { createLogger } from '../../src/config/logger.js';
import {
  DeliveryStatus,
  DestinationStatus,
  EditSyncStatus,
  SourceStatus,
} from '../../src/generated/prisma/client.js';
import type { TranslationProvider } from '../../src/translation/index.js';

dotenv.config({ quiet: true });

const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'] || 'redis://127.0.0.1:6379';
const TEST_RUN_ID = randomUUID().slice(0, 8);
const RUN_SEED = Number.parseInt(TEST_RUN_ID, 16) % 100_000;
const SESSION_PREFIX = `posta-test-privgrp-${TEST_RUN_ID}`;
const QUEUE_PREFIX = `posta-q-privgrp-${TEST_RUN_ID}`;
const PROVIDER_NAME = `mock-privgrp-${TEST_RUN_ID}`;

const USER_A_TG_NUM = 7_910_000_000 + RUN_SEED * 10 + 1;
const USER_B_TG_NUM = 7_910_000_000 + RUN_SEED * 10 + 2;
const USER_A_TG_ID = String(USER_A_TG_NUM);
const USER_B_TG_ID = String(USER_B_TG_NUM);

function makeSuperChatNum(offset: number): number {
  return -100 * 10_000_000_000 - (8_100_000_000 + RUN_SEED * 10 + offset);
}

function makeBasicGroupNum(offset: number): number {
  return -(410_000_000 + RUN_SEED * 10 + offset);
}

const CHATS = {
  publicChannel: {
    id: makeSuperChatNum(1),
    type: 'channel' as const,
    title: 'Global Public Channel',
    username: `pub_chan_${TEST_RUN_ID}`,
  },
  privateChannel: {
    id: makeSuperChatNum(2),
    type: 'channel' as const,
    title: 'Shared Private Signal Channel',
    username: undefined,
  },
  publicSupergroup: {
    id: makeSuperChatNum(3),
    type: 'supergroup' as const,
    title: 'Public Builders Group',
    username: `pub_grp_${TEST_RUN_ID}`,
  },
  privateBasicGroup: {
    id: makeBasicGroupNum(1),
    type: 'group' as const,
    title: 'Private Core Team Group',
    username: undefined,
  },
  privateDestChanPt: {
    id: makeSuperChatNum(4),
    type: 'channel' as const,
    title: 'Private PT Destination Channel',
    username: undefined,
  },
  privateDestSupergroupEs: {
    id: makeSuperChatNum(5),
    type: 'supergroup' as const,
    title: 'Private ES Destination Supergroup',
    username: undefined,
  },
  privateDestBasicGroupFr: {
    id: makeBasicGroupNum(2),
    type: 'group' as const,
    title: 'Private FR Destination Basic Group',
    username: undefined,
  },
  privateDestUserBDe: {
    id: makeSuperChatNum(6),
    type: 'channel' as const,
    title: 'User B Private DE Channel',
    username: undefined,
  },
  noPostChannel: {
    id: makeSuperChatNum(7),
    type: 'channel' as const,
    title: 'Admin Without Post Rights',
    username: undefined,
  },
  mutedGroup: {
    id: makeBasicGroupNum(3),
    type: 'group' as const,
    title: 'Muted Members Group',
    username: undefined,
  },
  privacyBlockedGroup: {
    id: makeBasicGroupNum(4),
    type: 'group' as const,
    title: 'Non-Admin Source Group',
    username: undefined,
  },
  botNotAddedChannel: {
    id: makeSuperChatNum(8),
    type: 'channel' as const,
    title: 'Bot Not Added Private Channel',
    username: undefined,
  },
} as const;

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 888_999_444,
  is_bot: true,
  first_name: 'Posta Private & Group Test Bot',
  username: 'posta_privgrp_test_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

let seqUpdateId = 900_000;

function makePrivateTextUpdate(userNum: number, text: string, firstName: string): Update {
  const id = seqUpdateId++;
  const isCommand = text.startsWith('/');
  return {
    update_id: id,
    message: {
      message_id: id,
      date: Math.floor(Date.now() / 1000),
      chat: { id: userNum, type: 'private', first_name: firstName },
      from: { id: userNum, is_bot: false, first_name: firstName },
      text,
      ...(isCommand ? { entities: [{ offset: 0, length: text.length, type: 'bot_command' }] } : {}),
    },
  };
}

function makeCallbackUpdate(userNum: number, data: string, firstName: string): Update {
  const id = seqUpdateId++;
  return {
    update_id: id,
    callback_query: {
      id: `cb_pg_${id}`,
      from: { id: userNum, is_bot: false, first_name: firstName },
      chat_instance: `ci_${userNum}`,
      data,
      message: {
        message_id: id,
        date: Math.floor(Date.now() / 1000),
        chat: { id: userNum, type: 'private', first_name: firstName },
        text: 'Menu',
      },
    },
  };
}

function makeAdminMembership(
  userId: number,
  options: { canPostMessages?: boolean; includeChannelFields?: boolean } = {},
): ChatMember {
  const { canPostMessages = true, includeChannelFields = true } = options;
  return {
    status: 'administrator',
    user: { id: userId, is_bot: userId === MOCK_BOT_INFO.id, first_name: 'Admin' },
    can_be_edited: false,
    is_anonymous: false,
    can_manage_chat: true,
    can_delete_messages: false,
    can_manage_video_chats: false,
    can_restrict_members: false,
    can_promote_members: false,
    can_change_info: false,
    can_invite_users: false,
    ...(includeChannelFields ? { can_post_messages: canPostMessages } : {}),
  };
}

async function waitForCondition(
  predicate: () => Promise<boolean>,
  timeoutMs = 20_000,
  intervalMs = 150,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, intervalMs);
    });
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for expected integration state`);
}

function toSafeIdString(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

describe('Private Telegram channels and groups registration, verification & distribution integration', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
  const sentMessages: Array<{ chatId: string; text: string }> = [];
  const editedMessages: Array<{ chatId: string; messageId: number; text: string }> = [];
  let destMessageSeq = 5_000;

  let bot: Telegraf<BotContext>;
  let runtime: RuntimeApplication | undefined;

  const mockTranslationProvider: TranslationProvider = {
    name: PROVIDER_NAME,
    model: 'test-v1',
    providerIdentifier: PROVIDER_NAME,
    maxCharactersPerRequest: 12_000,
    isLanguageSupported: () => true,
    translate(request) {
      return Promise.resolve({
        translatedText: `[${request.targetLanguage.toUpperCase()}] ${request.text}`,
        detectedSourceLanguage: 'en',
        provider: PROVIDER_NAME,
        model: 'test-v1',
        durationMs: 1,
      });
    },
  };

  beforeAll(async () => {
    if (!DATABASE_URL) {
      throw new Error('DATABASE_URL is required for private channel & group integration tests');
    }

    bot = new Telegraf<BotContext>('123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345');

    Object.defineProperty(Telegram.prototype, 'callApi', {
      configurable: true,
      writable: true,
      value: (
        method: string,
        payload: Record<string, unknown>,
        extra?: { signal?: AbortSignal },
      ): Promise<unknown> => {
        if (method === 'getMe') {
          return Promise.resolve(MOCK_BOT_INFO);
        }

        if (method === 'deleteWebhook' || method === 'answerCallbackQuery') {
          return Promise.resolve(true);
        }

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

        if (method === 'getChat') {
          const normalized = toSafeIdString(payload['chat_id']);

          if (normalized === String(CHATS.botNotAddedChannel.id)) {
            return Promise.reject(
              new TelegrafApiError({ error_code: 400, description: 'Bad Request: chat not found' }),
            );
          }

          for (const entry of Object.values(CHATS)) {
            if (
              normalized === String(entry.id) ||
              (entry.username !== undefined && normalized === `@${entry.username}`)
            ) {
              const baseChat: Record<string, unknown> = {
                id: entry.id,
                type: entry.type,
                title: entry.title,
              };
              if (entry.username !== undefined) {
                baseChat['username'] = entry.username;
              }
              if (entry.id === CHATS.mutedGroup.id) {
                baseChat['permissions'] = { can_send_messages: false };
              }
              return Promise.resolve(baseChat as unknown as ChatFromGetChat);
            }
          }

          return Promise.reject(
            new TelegrafApiError({ error_code: 400, description: 'Bad Request: chat not found' }),
          );
        }

        if (method === 'getChatMember') {
          const normalized = toSafeIdString(payload['chat_id']);
          const userId = Number(payload['user_id'] ?? 0);

          // User B is NOT an admin of User A's private basic group or User A's PT destination
          if (
            userId === USER_B_TG_NUM &&
            (normalized === String(CHATS.privateBasicGroup.id) ||
              normalized === String(CHATS.privateDestChanPt.id))
          ) {
            return Promise.resolve({
              status: 'member',
              user: { id: userId, is_bot: false, first_name: 'Bob' },
            } as ChatMember);
          }

          // User A is NOT an admin of User B's DE destination
          if (userId === USER_A_TG_NUM && normalized === String(CHATS.privateDestUserBDe.id)) {
            return Promise.resolve({
              status: 'left',
              user: { id: userId, is_bot: false, first_name: 'Alice' },
            } as ChatMember);
          }

          // Bot lacks Post Messages permission in noPostChannel
          if (userId === MOCK_BOT_INFO.id && normalized === String(CHATS.noPostChannel.id)) {
            return Promise.resolve(
              makeAdminMembership(MOCK_BOT_INFO.id, {
                canPostMessages: false,
                includeChannelFields: true,
              }),
            );
          }

          // Bot is a regular member in mutedGroup & privacyBlockedGroup
          if (
            userId === MOCK_BOT_INFO.id &&
            (normalized === String(CHATS.mutedGroup.id) ||
              normalized === String(CHATS.privacyBlockedGroup.id))
          ) {
            return Promise.resolve({
              status: 'member',
              user: MOCK_BOT_INFO,
            } as ChatMember);
          }

          // Group / supergroup administrators do NOT carry channel-only `can_post_messages`
          const isGroupChat =
            normalized === String(CHATS.publicSupergroup.id) ||
            normalized === String(CHATS.privateBasicGroup.id) ||
            normalized === String(CHATS.privateDestSupergroupEs.id) ||
            normalized === String(CHATS.privateDestBasicGroupFr.id) ||
            normalized === String(CHATS.mutedGroup.id) ||
            normalized === String(CHATS.privacyBlockedGroup.id);

          if (isGroupChat) {
            return Promise.resolve(makeAdminMembership(userId, { includeChannelFields: false }));
          }

          return Promise.resolve(
            makeAdminMembership(userId, { canPostMessages: true, includeChannelFields: true }),
          );
        }

        if (method === 'sendMessage') {
          const chatId = toSafeIdString(payload['chat_id']);
          const text = typeof payload['text'] === 'string' ? payload['text'] : '';
          sentMessages.push({ chatId, text });
          return Promise.resolve({
            message_id: destMessageSeq++,
            date: Math.floor(Date.now() / 1000),
            chat: { id: Number(chatId), type: 'channel' },
            text,
          });
        }

        if (method === 'editMessageText') {
          const chatId = toSafeIdString(payload['chat_id']);
          const messageId = Number(payload['message_id']);
          const text = typeof payload['text'] === 'string' ? payload['text'] : '';
          editedMessages.push({ chatId, messageId, text });
          return Promise.resolve({
            message_id: messageId,
            date: Math.floor(Date.now() / 1000),
            chat: { id: Number(chatId), type: 'channel' },
            text,
          });
        }

        return Promise.resolve(true);
      },
    });

    runtime = createRuntimeApplication({
      envSource: {
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        DATABASE_URL,
        REDIS_URL,
        BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
        TELEGRAM_MODE: 'polling',
        TRANSLATION_PROVIDER: 'openai',
        OPENAI_API_KEY: 'sk-test-dummy-key',
        TELEGRAM_PER_CHAT_MIN_INTERVAL_MS: '20',
      },
      logger,
      botInstance: bot,
      sessionKeyPrefix: SESSION_PREFIX,
      queuePrefix: QUEUE_PREFIX,
      enableProcessingPipeline: true,
      enableAlertMonitor: false,
      outboxPollIntervalMs: 100,
      outboxReconcileIntervalMs: 60_000,
      translationProvider: mockTranslationProvider,
    });

    await runtime.start();
  }, 30_000);

  beforeEach(() => {
    sentMessages.length = 0;
    editedMessages.length = 0;
  });

  afterAll(async () => {
    try {
      await runtime?.stop('test_cleanup');
    } finally {
      Reflect.deleteProperty(Telegram.prototype, 'callApi');
    }

    if (!DATABASE_URL) {
      return;
    }

    const cleanupApp = createRuntimeApplication({
      envSource: {
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        DATABASE_URL,
        REDIS_URL,
        BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
      },
      logger,
      enableProcessingPipeline: false,
      enableAlertMonitor: false,
    });

    try {
      await cleanupApp.db.ping();
      const users = await cleanupApp.db.prisma.user.findMany({
        where: { telegramUserId: { in: [USER_A_TG_ID, USER_B_TG_ID] } },
        select: { id: true },
      });
      const userIds = users.map((u) => u.id);

      if (userIds.length > 0) {
        await cleanupApp.db.prisma.deadLetterJob.deleteMany({
          where: { userId: { in: userIds } },
        });
        await cleanupApp.db.prisma.outboxEvent.deleteMany({
          where: { userId: { in: userIds } },
        });
        await cleanupApp.db.prisma.user.deleteMany({
          where: { id: { in: userIds } },
        });
      }

      await cleanupApp.db.prisma.translation.deleteMany({
        where: { provider: PROVIDER_NAME },
      });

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
    } finally {
      await cleanupApp.db.disconnect();
      await cleanupApp.redis.close();
    }
  }, 30_000);

  it('registers public channels, private channels, public supergroups, and private basic groups via numeric IDs and distributes posts with strict user isolation', async () => {
    const activeRuntime = runtime;
    if (!activeRuntime) {
      throw new Error('Runtime not initialized');
    }

    // 1. User A initializes account and registers a PUBLIC channel via https://t.me/ link
    await bot.handleUpdate(makePrivateTextUpdate(USER_A_TG_NUM, '/start', 'Alice'));
    await bot.handleUpdate(
      makeCallbackUpdate(USER_A_TG_NUM, buildMenuCallbackData('connect_src'), 'Alice'),
    );
    await bot.handleUpdate(
      makePrivateTextUpdate(USER_A_TG_NUM, `https://t.me/${CHATS.publicChannel.username}`, 'Alice'),
    );
    const pubSession = await activeRuntime.botService.sessionStore.get(USER_A_TG_ID);
    expect(pubSession?.step).toBe('connect_source:awaiting_confirmation');
    await bot.handleUpdate(
      makeCallbackUpdate(
        USER_A_TG_NUM,
        buildFlowConfirmCallbackData(pubSession?.flowId ?? '', 'yes'),
        'Alice',
      ),
    );

    const userA = await activeRuntime.repositories.users.findByTelegramUserId(USER_A_TG_ID);
    if (!userA) {
      throw new Error('Expected User A to be registered');
    }
    const userAPubSource = await activeRuntime.repositories.sources.findActiveByUserId(userA.id);
    expect(userAPubSource?.telegramChannelId).toBe(String(CHATS.publicChannel.id));
    expect(userAPubSource?.username).toBe(CHATS.publicChannel.username);

    // 2. User A replaces source with a PUBLIC SUPERGROUP (@pub_grp_...)
    await bot.handleUpdate(
      makeCallbackUpdate(USER_A_TG_NUM, buildMenuCallbackData('src_replace'), 'Alice'),
    );
    await bot.handleUpdate(
      makePrivateTextUpdate(USER_A_TG_NUM, `@${CHATS.publicSupergroup.username}`, 'Alice'),
    );
    const pubGrpSession = await activeRuntime.botService.sessionStore.get(USER_A_TG_ID);
    expect(pubGrpSession?.step).toBe('connect_source:awaiting_confirmation');
    await bot.handleUpdate(
      makeCallbackUpdate(
        USER_A_TG_NUM,
        buildFlowConfirmCallbackData(pubGrpSession?.flowId ?? '', 'yes'),
        'Alice',
      ),
    );

    const userAPubGrpSource = await activeRuntime.repositories.sources.findActiveByUserId(userA.id);
    expect(userAPubGrpSource?.telegramChannelId).toBe(String(CHATS.publicSupergroup.id));
    expect(userAPubGrpSource?.username).toBe(CHATS.publicSupergroup.username);

    // 3. Reject invalid chat IDs, private invite links, bot-not-added, and group privacy mode failures cleanly
    await bot.handleUpdate(
      makeCallbackUpdate(USER_A_TG_NUM, buildMenuCallbackData('src_replace'), 'Alice'),
    );
    await bot.handleUpdate(
      makePrivateTextUpdate(USER_A_TG_NUM, 'https://t.me/+PrivateInviteToken', 'Alice'),
    );
    expect(sentMessages.at(-1)?.text).toContain('Private invite links');

    await bot.handleUpdate(
      makePrivateTextUpdate(USER_A_TG_NUM, String(CHATS.botNotAddedChannel.id), 'Alice'),
    );
    expect(sentMessages.at(-1)?.text).toContain('Channel verification failed');

    await bot.handleUpdate(
      makePrivateTextUpdate(USER_A_TG_NUM, String(CHATS.privacyBlockedGroup.id), 'Alice'),
    );
    expect(sentMessages.at(-1)?.text).toContain('Privacy Mode');

    // 4. User A registers a PRIVATE CHANNEL using numeric ID (-100...) with username === null
    await bot.handleUpdate(
      makePrivateTextUpdate(USER_A_TG_NUM, String(CHATS.privateChannel.id), 'Alice'),
    );
    const privChanSession = await activeRuntime.botService.sessionStore.get(USER_A_TG_ID);
    expect(privChanSession?.step).toBe('connect_source:awaiting_confirmation');
    await bot.handleUpdate(
      makeCallbackUpdate(
        USER_A_TG_NUM,
        buildFlowConfirmCallbackData(privChanSession?.flowId ?? '', 'yes'),
        'Alice',
      ),
    );

    const userAPrivSource = await activeRuntime.repositories.sources.findActiveByUserId(userA.id);
    expect(userAPrivSource?.telegramChannelId).toBe(String(CHATS.privateChannel.id));
    expect(userAPrivSource?.username).toBeNull();
    expect(userAPrivSource?.status).toBe(SourceStatus.ACTIVE);

    // 5. User B independently registers the EXACT SAME PRIVATE CHANNEL as their own active source
    await bot.handleUpdate(makePrivateTextUpdate(USER_B_TG_NUM, '/start', 'Bob'));
    await bot.handleUpdate(
      makeCallbackUpdate(USER_B_TG_NUM, buildMenuCallbackData('connect_src'), 'Bob'),
    );
    await bot.handleUpdate(
      makePrivateTextUpdate(USER_B_TG_NUM, String(CHATS.privateChannel.id), 'Bob'),
    );
    const userBSession = await activeRuntime.botService.sessionStore.get(USER_B_TG_ID);
    expect(userBSession?.step).toBe('connect_source:awaiting_confirmation');
    await bot.handleUpdate(
      makeCallbackUpdate(
        USER_B_TG_NUM,
        buildFlowConfirmCallbackData(userBSession?.flowId ?? '', 'yes'),
        'Bob',
      ),
    );

    const userB = await activeRuntime.repositories.users.findByTelegramUserId(USER_B_TG_ID);
    if (!userB) {
      throw new Error('Expected User B to be registered');
    }
    const userBPrivSource = await activeRuntime.repositories.sources.findActiveByUserId(userB.id);
    expect(userBPrivSource?.telegramChannelId).toBe(String(CHATS.privateChannel.id));
    expect(userBPrivSource?.username).toBeNull();
    expect(userBPrivSource?.id).not.toBe(userAPrivSource?.id);

    // Both users share the same private channel without any global uniqueness collision
    const sharedBindings =
      await activeRuntime.repositories.sources.findActiveIngestionBindingsByTelegramChannelId(
        String(CHATS.privateChannel.id),
      );
    expect(sharedBindings.map((b) => b.userId).sort()).toEqual([userA.id, userB.id].sort());

    // 6. Non-admin User B is BLOCKED from registering User A's private basic group
    const unauthorizedGroupCheck = await activeRuntime.sourceService.verifyCandidateSource(
      userB.id,
      String(CHATS.privateBasicGroup.id),
      USER_B_TG_ID,
    );
    expect(unauthorizedGroupCheck.ok).toBe(false);
    if (!unauthorizedGroupCheck.ok) {
      expect(unauthorizedGroupCheck.reason).toBe('USER_NOT_CHANNEL_ADMIN');
    }

    // 7. Missing posting permissions rejected for both channels and groups
    const noPostDestCheck = await activeRuntime.destinationService.verifyCandidateDestination(
      userA.id,
      String(CHATS.noPostChannel.id),
      USER_A_TG_ID,
    );
    expect(noPostDestCheck.ok).toBe(false);
    if (!noPostDestCheck.ok) {
      expect(noPostDestCheck.reason).toBe('POST_PERMISSION_MISSING');
    }

    const mutedGroupDestCheck = await activeRuntime.destinationService.verifyCandidateDestination(
      userA.id,
      String(CHATS.mutedGroup.id),
      USER_A_TG_ID,
    );
    expect(mutedGroupDestCheck.ok).toBe(false);
    if (!mutedGroupDestCheck.ok) {
      expect(mutedGroupDestCheck.reason).toBe('POST_PERMISSION_MISSING');
    }

    // 8. Register multiple private destinations (channel + supergroup + basic group) with distinct languages
    const addDestViaBot = async (
      userNum: number,
      userTgId: string,
      firstName: string,
      chatIdStr: string,
      lang: string,
    ): Promise<void> => {
      await bot.handleUpdate(
        makeCallbackUpdate(userNum, buildMenuCallbackData('add_dst'), firstName),
      );
      await bot.handleUpdate(makePrivateTextUpdate(userNum, chatIdStr, firstName));
      const langSession = await activeRuntime.botService.sessionStore.get(userTgId);
      expect(langSession?.step).toBe('add_destination:awaiting_language');
      await bot.handleUpdate(
        makeCallbackUpdate(
          userNum,
          buildFlowLanguageCallbackData(langSession?.flowId ?? '', lang),
          firstName,
        ),
      );
      const confirmSession = await activeRuntime.botService.sessionStore.get(userTgId);
      expect(confirmSession?.step).toBe('add_destination:awaiting_confirmation');
      await bot.handleUpdate(
        makeCallbackUpdate(
          userNum,
          buildFlowConfirmCallbackData(confirmSession?.flowId ?? '', 'yes'),
          firstName,
        ),
      );
    };

    await addDestViaBot(
      USER_A_TG_NUM,
      USER_A_TG_ID,
      'Alice',
      String(CHATS.privateDestChanPt.id),
      'pt',
    );
    await addDestViaBot(
      USER_A_TG_NUM,
      USER_A_TG_ID,
      'Alice',
      String(CHATS.privateDestSupergroupEs.id),
      'es',
    );
    await addDestViaBot(
      USER_A_TG_NUM,
      USER_A_TG_ID,
      'Alice',
      String(CHATS.privateDestBasicGroupFr.id),
      'fr',
    );
    await addDestViaBot(
      USER_B_TG_NUM,
      USER_B_TG_ID,
      'Bob',
      String(CHATS.privateDestUserBDe.id),
      'de',
    );

    // Cross-tenant destination hijacking & DB access blocked
    const userBStealPt = await activeRuntime.destinationService.verifyCandidateDestination(
      userB.id,
      String(CHATS.privateDestChanPt.id),
      USER_B_TG_ID,
    );
    expect(userBStealPt.ok).toBe(false);
    if (!userBStealPt.ok) {
      expect(userBStealPt.reason).toBe('USER_NOT_CHANNEL_ADMIN');
    }

    const userAStealDe = await activeRuntime.destinationService.verifyCandidateDestination(
      userA.id,
      String(CHATS.privateDestUserBDe.id),
      USER_A_TG_ID,
    );
    expect(userAStealDe.ok).toBe(false);
    if (!userAStealDe.ok) {
      expect(userAStealDe.reason).toBe('USER_NOT_CHANNEL_ADMIN');
    }

    const userADests = await activeRuntime.repositories.destinations.listByUserId(userA.id);
    const userBDests = await activeRuntime.repositories.destinations.listByUserId(userB.id);
    expect(userADests).toHaveLength(3);
    expect(userBDests).toHaveLength(1);
    expect(
      userADests.every((d) => d.username === null && d.status === DestinationStatus.ACTIVE),
    ).toBe(true);
    expect(userADests.map((d) => `${d.telegramChannelId}:${d.targetLanguage}`).sort()).toEqual(
      [
        `${CHATS.privateDestChanPt.id}:pt`,
        `${CHATS.privateDestSupergroupEs.id}:es`,
        `${CHATS.privateDestBasicGroupFr.id}:fr`,
      ].sort(),
    );

    const userBFirstDest = userBDests[0];
    if (!userBFirstDest) {
      throw new Error('Expected User B destination to exist');
    }
    await expect(
      activeRuntime.destinationService.getDestinationForUser(userBFirstDest.id, userA.id),
    ).rejects.toThrow();

    // 9. Post in shared private channel -> translated & delivered to BOTH User A (pt/es/fr) and User B (de)
    sentMessages.length = 0;
    await bot.handleUpdate({
      update_id: seqUpdateId++,
      channel_post: {
        message_id: 701,
        date: Math.floor(Date.now() / 1000),
        chat: {
          id: CHATS.privateChannel.id,
          type: 'channel',
          title: CHATS.privateChannel.title,
        },
        text: 'Private market update',
      },
    });

    await waitForCondition(async () => {
      const deliveredCount = await activeRuntime.db.prisma.delivery.count({
        where: {
          userId: { in: [userA.id, userB.id] },
          status: DeliveryStatus.DELIVERED,
        },
      });
      return deliveredCount >= 4;
    });

    expect(sentMessages).toEqual(
      expect.arrayContaining([
        { chatId: String(CHATS.privateDestChanPt.id), text: '[PT] Private market update' },
        { chatId: String(CHATS.privateDestSupergroupEs.id), text: '[ES] Private market update' },
        { chatId: String(CHATS.privateDestBasicGroupFr.id), text: '[FR] Private market update' },
        { chatId: String(CHATS.privateDestUserBDe.id), text: '[DE] Private market update' },
      ]),
    );

    // 10. User A switches active source to PRIVATE BASIC GROUP (-41...) while User B's shared private channel stays active
    await activeRuntime.sourceService.connectOrReplaceSource({
      userId: userA.id,
      actorTelegramUserId: USER_A_TG_ID,
      telegramChannelId: String(CHATS.privateBasicGroup.id),
      allowReplace: true,
    });

    const userBStillActive = await activeRuntime.repositories.sources.findActiveByUserId(userB.id);
    expect(userBStillActive?.telegramChannelId).toBe(String(CHATS.privateChannel.id));
    expect(userBStillActive?.status).toBe(SourceStatus.ACTIVE);

    // 11. Group `message` and `edited_message` in User A's private basic group distribute ONLY to User A's destinations
    sentMessages.length = 0;
    editedMessages.length = 0;
    await bot.handleUpdate({
      update_id: seqUpdateId++,
      message: {
        message_id: 801,
        date: Math.floor(Date.now() / 1000),
        chat: {
          id: CHATS.privateBasicGroup.id,
          type: 'group',
          title: CHATS.privateBasicGroup.title,
        },
        from: { id: USER_A_TG_NUM, is_bot: false, first_name: 'Alice' },
        text: 'Core group briefing',
      },
    });

    await waitForCondition(async () => {
      const count = await activeRuntime.db.prisma.delivery.count({
        where: {
          userId: userA.id,
          incomingMessage: {
            telegramChannelId: String(CHATS.privateBasicGroup.id),
            telegramMessageId: '801',
          },
          status: DeliveryStatus.DELIVERED,
        },
      });
      return count === 3;
    });

    expect(sentMessages).toEqual(
      expect.arrayContaining([
        { chatId: String(CHATS.privateDestChanPt.id), text: '[PT] Core group briefing' },
        { chatId: String(CHATS.privateDestSupergroupEs.id), text: '[ES] Core group briefing' },
        { chatId: String(CHATS.privateDestBasicGroupFr.id), text: '[FR] Core group briefing' },
      ]),
    );
    // User B MUST NOT receive User A's private group posts!
    expect(sentMessages.some((m) => m.chatId === String(CHATS.privateDestUserBDe.id))).toBe(false);

    // Group `edited_message` triggers live edit synchronization across User A's private destinations
    await bot.handleUpdate({
      update_id: seqUpdateId++,
      edited_message: {
        message_id: 801,
        date: Math.floor(Date.now() / 1000),
        edit_date: Math.floor(Date.now() / 1000) + 30,
        chat: {
          id: CHATS.privateBasicGroup.id,
          type: 'group',
          title: CHATS.privateBasicGroup.title,
        },
        from: { id: USER_A_TG_NUM, is_bot: false, first_name: 'Alice' },
        text: 'Core group briefing revised',
      },
    });

    await waitForCondition(async () => {
      const syncedCount = await activeRuntime.db.prisma.deliveryEditSync.count({
        where: {
          userId: userA.id,
          status: EditSyncStatus.SYNCED,
        },
      });
      return syncedCount === 3;
    });

    expect(editedMessages.map((e) => `${e.chatId}:${e.text}`).sort()).toEqual(
      [
        `${CHATS.privateDestChanPt.id}:[PT] Core group briefing revised`,
        `${CHATS.privateDestSupergroupEs.id}:[ES] Core group briefing revised`,
        `${CHATS.privateDestBasicGroupFr.id}:[FR] Core group briefing revised`,
      ].sort(),
    );

    // Private chat commands still work seamlessly after group message middleware!
    const repliesBeforeStatus = sentMessages.length;
    await bot.handleUpdate(makePrivateTextUpdate(USER_A_TG_NUM, '/status', 'Alice'));
    expect(sentMessages.length).toBeGreaterThan(repliesBeforeStatus);
    expect(sentMessages.at(-1)?.chatId).toBe(USER_A_TG_ID);
  }, 60_000);
});
