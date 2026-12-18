import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import { Telegraf, Telegram } from 'telegraf';
import type { Update, UserFromGetMe } from 'telegraf/types';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createRuntimeApplication } from '../../src/app.js';
import type { BotContext } from '../../src/bot/index.js';
import { createLogger } from '../../src/config/logger.js';

dotenv.config({ quiet: true });

const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'] || 'redis://127.0.0.1:6379';
const TEST_RUN_ID = randomUUID().slice(0, 8);
const SESSION_PREFIX = `posta-test-${TEST_RUN_ID}`;
const TEST_TG_USER_NUM = 8_500_000_000 + (Number.parseInt(TEST_RUN_ID, 16) % 100_000);
const TEST_TG_USER_ID = String(TEST_TG_USER_NUM);
const SECOND_TG_USER_NUM = TEST_TG_USER_NUM + 1;
const SECOND_TG_USER_ID = String(SECOND_TG_USER_NUM);

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 999_777_666,
  is_bot: true,
  first_name: 'Posta Integration Bot',
  username: 'posta_int_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

function createMockedTelegraf(): {
  bot: Telegraf<BotContext>;
  sentMessages: Array<{ chatId: number | string; text: string }>;
} {
  const bot = new Telegraf<BotContext>('123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345');
  const sentMessages: Array<{ chatId: number | string; text: string }> = [];

  vi.spyOn(bot.telegram, 'getMe').mockResolvedValue(MOCK_BOT_INFO);
  vi.spyOn(bot.telegram, 'deleteWebhook').mockResolvedValue(true);
  vi.spyOn(Telegram.prototype, 'callApi').mockImplementation(((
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
    if (method === 'sendMessage') {
      sentMessages.push({
        chatId: payload['chat_id'] as number | string,
        text: payload['text'] as string,
      });
      return Promise.resolve({
        message_id: sentMessages.length,
        date: Math.floor(Date.now() / 1000),
        chat: { id: payload['chat_id'], type: 'private' },
        text: payload['text'],
      });
    }
    return Promise.resolve(true);
  }) as typeof Telegram.prototype.callApi);

  vi.spyOn(bot, 'launch').mockImplementation(
    (config?: Telegraf.LaunchOptions | (() => void), onLaunch?: () => void) => {
      if (typeof config === 'function') {
        config();
      } else {
        onLaunch?.();
      }
      return new Promise<void>(() => undefined);
    },
  );

  vi.spyOn(bot, 'stop').mockImplementation(() => undefined);

  return { bot, sentMessages };
}

describe('Phase 5 runtime integration (Bot + Neon PostgreSQL + Redis)', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
  const createdTelegramUserIds: string[] = [];

  afterAll(async () => {
    if (DATABASE_URL && createdTelegramUserIds.length > 0) {
      const cleanupApp = createRuntimeApplication({
        envSource: {
          NODE_ENV: 'test',
          DATABASE_URL,
          REDIS_URL,
          BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
        },
        logger,
        enableProcessingPipeline: false,
      });

      try {
        await cleanupApp.db.prisma.user.deleteMany({
          where: { telegramUserId: { in: createdTelegramUserIds } },
        });
        const redis = cleanupApp.redis.getQueueConnection();
        const testQueueKeys = await redis.keys(`posta-p5-*-${TEST_RUN_ID}*`);
        if (testQueueKeys.length > 0) {
          await redis.del(...testQueueKeys);
        }
      } finally {
        await cleanupApp.db.disconnect();
        await cleanupApp.redis.close();
      }
    }
  }, 30_000);

  it('starts runtime, persists user on /start in Neon without duplicates, responds to /help, and shuts down cleanly', async () => {
    if (!DATABASE_URL) {
      throw new Error('DATABASE_URL must be set in .env');
    }

    const { bot, sentMessages } = createMockedTelegraf();
    const runtime = createRuntimeApplication({
      envSource: {
        NODE_ENV: 'test',
        DATABASE_URL,
        REDIS_URL,
        BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
      },
      logger,
      sessionKeyPrefix: SESSION_PREFIX,
      queuePrefix: `posta-p5-q-${TEST_RUN_ID}`,
      botInstance: bot,
    });

    await runtime.start();
    expect(runtime.isRunning()).toBe(true);
    expect(runtime.botService.isRunning()).toBe(true);
    // 1 shared non-blocking Redis connection + 4 dedicated BullMQ stage worker connections.
    expect(runtime.redis.getActiveConnectionCount()).toBe(5);
    expect(runtime.pipeline?.workerRegistry.list()).toHaveLength(4);

    createdTelegramUserIds.push(TEST_TG_USER_ID, SECOND_TG_USER_ID);

    try {
      const startUpdate1: Update = {
        update_id: 101,
        message: {
          message_id: 101,
          date: Math.floor(Date.now() / 1000),
          chat: { id: TEST_TG_USER_NUM, type: 'private', first_name: 'Nadia' },
          from: {
            id: TEST_TG_USER_NUM,
            is_bot: false,
            first_name: 'Nadia',
            username: `nadia_${TEST_RUN_ID}`,
          },
          text: '/start',
          entities: [{ offset: 0, length: 6, type: 'bot_command' }],
        },
      };

      // Simulate user changing their Telegram username on subsequent /start
      const startUpdate2: Update = {
        ...startUpdate1,
        update_id: 102,
        message: {
          ...startUpdate1.message,
          message_id: 102,
          from: {
            ...startUpdate1.message.from,
            username: `nadia_updated_${TEST_RUN_ID}`,
          },
        },
      };

      const helpUpdate: Update = {
        update_id: 103,
        message: {
          message_id: 103,
          date: Math.floor(Date.now() / 1000),
          chat: { id: TEST_TG_USER_NUM, type: 'private', first_name: 'Nadia' },
          from: {
            id: TEST_TG_USER_NUM,
            is_bot: false,
            first_name: 'Nadia',
            username: `nadia_updated_${TEST_RUN_ID}`,
          },
          text: '/help',
          entities: [{ offset: 0, length: 5, type: 'bot_command' }],
        },
      };

      await bot.handleUpdate(startUpdate1);
      await bot.handleUpdate(startUpdate2);
      await bot.handleUpdate(helpUpdate);

      // Verify Redis-backed per-user session isolation & TTL
      await bot.handleUpdate({
        update_id: 104,
        callback_query: {
          id: 'cb_int_1',
          from: {
            id: TEST_TG_USER_NUM,
            is_bot: false,
            first_name: 'Nadia',
            username: `nadia_updated_${TEST_RUN_ID}`,
          },
          chat_instance: 'ci_1',
          data: 'm:connect_src',
          message: {
            message_id: 104,
            date: Math.floor(Date.now() / 1000),
            chat: { id: TEST_TG_USER_NUM, type: 'private', first_name: 'Nadia' },
            text: 'Menu',
          },
        },
      });

      const sessionUser1 = await runtime.botService.sessionStore.get(TEST_TG_USER_ID);
      const sessionUser2 = await runtime.botService.sessionStore.get(SECOND_TG_USER_ID);
      expect(sessionUser1?.step).toBe('connect_source:awaiting_channel');
      expect(sessionUser2).toBeNull();

      await runtime.botService.sessionStore.clear(TEST_TG_USER_ID);

      // Verify exactly ONE Neon user record was created and username change was synced cleanly.
      const matchingUsers = await runtime.db.prisma.user.findMany({
        where: { telegramUserId: TEST_TG_USER_ID },
      });
      expect(matchingUsers).toHaveLength(1);
      expect(matchingUsers[0]?.telegramUserId).toBe(TEST_TG_USER_ID);
      expect(matchingUsers[0]?.firstName).toBe('Nadia');
      expect(matchingUsers[0]?.username).toBe(`nadia_updated_${TEST_RUN_ID}`);

      expect(sentMessages.length).toBeGreaterThanOrEqual(4);
      expect(sentMessages[0]?.text).toContain('Welcome, Nadia!');
      expect(sentMessages[2]?.text).toContain('/help');
    } finally {
      await runtime.stop('integration-test-complete');
    }

    expect(runtime.isRunning()).toBe(false);
    expect(runtime.botService.isRunning()).toBe(false);
    expect(runtime.redis.getActiveConnectionCount()).toBe(0);
  }, 30_000);

  it('rolls back database and Redis connections cleanly if Telegram bot startup fails', async () => {
    if (!DATABASE_URL) {
      throw new Error('DATABASE_URL must be set in .env');
    }

    const { bot } = createMockedTelegraf();
    vi.spyOn(bot.telegram, 'getMe').mockRejectedValueOnce(new Error('network unreachable'));

    const runtime = createRuntimeApplication({
      envSource: {
        NODE_ENV: 'test',
        DATABASE_URL,
        REDIS_URL,
        BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
      },
      logger,
      queuePrefix: `posta-p5-rb-${TEST_RUN_ID}`,
      botInstance: bot,
    });

    await expect(runtime.start()).rejects.toThrow('Failed to connect to Telegram Bot API');
    expect(runtime.isRunning()).toBe(false);
    expect(runtime.botService.isRunning()).toBe(false);
    expect(runtime.redis.getActiveConnectionCount()).toBe(0);
  }, 30_000);
});
