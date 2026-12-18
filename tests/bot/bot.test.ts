import { Telegraf, Telegram, TelegramError as TelegrafApiError } from 'telegraf';
import type { Update, UserFromGetMe } from 'telegraf/types';
import { describe, expect, it, vi } from 'vitest';
import { createBotService, type BotContext } from '../../src/bot/index.js';
import { parseEnv } from '../../src/config/env.js';
import { createLogger } from '../../src/config/logger.js';
import { UserStatus, type User } from '../../src/generated/prisma/client.js';
import { createUserService } from '../../src/services/user/user.service.js';
import type { UpsertUserInput, UserRepository } from '../../src/repositories/user.repository.js';
import type { SafePoller, SafePollerOptions } from '../../src/telegram/updates/safe-poller.js';
import { TelegramAuthError } from '../../src/utils/errors.js';
import { redactSecrets } from '../../src/utils/redact.js';

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 999_888_777,
  is_bot: true,
  first_name: 'Posta Distribution Bot',
  username: 'posta_dist_test_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

function createTestEnv(overrides: NodeJS.ProcessEnv = {}) {
  return parseEnv({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://user:secret_db_pass@localhost:5432/posta',
    REDIS_URL: 'redis://localhost:6379',
    BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
    ...overrides,
  });
}

function createInMemoryUserRepository(): {
  repo: UserRepository;
  usersByTelegramId: Map<string, User>;
} {
  const usersByTelegramId = new Map<string, User>();
  let seq = 1;

  const repo: UserRepository = {
    upsertByTelegramUserId: vi.fn((input: UpsertUserInput) => {
      const existing = usersByTelegramId.get(input.telegramUserId);
      const now = new Date();
      if (existing) {
        const updated: User = {
          ...existing,
          username: input.username !== undefined ? input.username : existing.username,
          firstName: input.firstName !== undefined ? input.firstName : existing.firstName,
          updatedAt: now,
        };
        usersByTelegramId.set(input.telegramUserId, updated);
        return Promise.resolve(updated);
      }

      const created: User = {
        id: `usr_${seq++}`,
        telegramUserId: input.telegramUserId,
        username: input.username ?? null,
        firstName: input.firstName ?? null,
        status: UserStatus.ACTIVE,
        createdAt: now,
        updatedAt: now,
      };
      usersByTelegramId.set(input.telegramUserId, created);
      return Promise.resolve(created);
    }),
    findById: vi.fn(() => Promise.resolve(null)),
    findByTelegramUserId: vi.fn((telegramUserId: string) => {
      const found = usersByTelegramId.get(telegramUserId);
      return Promise.resolve(found ? { ...found, settings: null } : null);
    }),
    updateStatus: vi.fn(() => Promise.reject(new Error('not implemented in unit mock'))),
    upsertSettings: vi.fn(() => Promise.reject(new Error('not implemented in unit mock'))),
    getSettings: vi.fn(() => Promise.resolve(null)),
  };

  return { repo, usersByTelegramId };
}

function createMockedBot() {
  const bot = new Telegraf<BotContext>('123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345');
  const sentMessages: Array<{ chatId: number | string; text: string }> = [];

  const getMeSpy = vi.spyOn(bot.telegram, 'getMe').mockResolvedValue(MOCK_BOT_INFO);
  const deleteWebhookSpy = vi.spyOn(bot.telegram, 'deleteWebhook').mockResolvedValue(true);
  vi.spyOn(Telegram.prototype, 'callApi').mockImplementation(((
    method: string,
    payload: Record<string, unknown>,
    extra?: { signal?: AbortSignal },
  ) => {
    if (method === 'getUpdates') {
      if (payload['timeout'] === 0) {
        return Promise.resolve([]);
      }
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

  const pollerStartSpy = vi.fn();
  const pollerStopSpy = vi.fn(() => Promise.resolve());
  const pollerFactory = vi.fn((_options: SafePollerOptions): SafePoller => ({
    getCommittedOffset: () => 0,
    start: pollerStartSpy,
    stop: pollerStopSpy,
  }));

  return {
    bot,
    sentMessages,
    getMeSpy,
    deleteWebhookSpy,
    pollerFactory,
    pollerStartSpy,
    pollerStopSpy,
  };
}

function makePrivateCommandUpdate(
  updateId: number,
  userId: number,
  command: string,
  firstName = 'Alice',
): Update {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: userId, type: 'private', first_name: firstName },
      from: { id: userId, is_bot: false, first_name: firstName, username: 'alice_tg' },
      text: command,
      entities: [{ offset: 0, length: command.length, type: 'bot_command' }],
    },
  };
}

describe('Telegram bot foundation', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });

  it('starts in polling mode, prevents duplicate starts, and shuts down cleanly', async () => {
    const env = createTestEnv();
    const { repo } = createInMemoryUserRepository();
    const userService = createUserService(repo);
    const { bot, getMeSpy, deleteWebhookSpy, pollerFactory, pollerStartSpy, pollerStopSpy } =
      createMockedBot();

    const botService = createBotService({
      env,
      logger,
      userService,
      botInstance: bot,
      pollerFactory,
    });

    await botService.start();
    expect(botService.isRunning()).toBe(true);
    expect(botService.getBotUsername()).toBe('posta_dist_test_bot');
    expect(getMeSpy).toHaveBeenCalledTimes(1);
    expect(deleteWebhookSpy).toHaveBeenCalledTimes(1);
    expect(pollerStartSpy).toHaveBeenCalledTimes(1);

    // Calling start again must not re-initialize or double-launch.
    await botService.start();
    expect(getMeSpy).toHaveBeenCalledTimes(1);
    expect(pollerStartSpy).toHaveBeenCalledTimes(1);

    await botService.stop();
    expect(botService.isRunning()).toBe(false);
    expect(pollerStopSpy).toHaveBeenCalledTimes(1);

    // Idempotent second stop does not throw.
    await botService.stop();
    expect(pollerStopSpy).toHaveBeenCalledTimes(1);
  });

  it('classifies invalid BOT_TOKEN (401) as TelegramAuthError without leaking token secrets', async () => {
    const env = createTestEnv();
    const { repo } = createInMemoryUserRepository();
    const userService = createUserService(repo);
    const { bot, getMeSpy } = createMockedBot();

    getMeSpy.mockRejectedValueOnce(
      new TelegrafApiError({ error_code: 401, description: 'Unauthorized' }),
    );

    const botService = createBotService({ env, logger, userService, botInstance: bot });
    await expect(botService.start()).rejects.toThrow(TelegramAuthError);
    expect(botService.isRunning()).toBe(false);

    // Verify secret redaction utility scrubs bot tokens and DB passwords.
    const raw =
      'FetchError: https://api.telegram.org/bot123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345/getMe postgresql://u:secret@host/db';
    const scrubbed = redactSecrets(raw);
    expect(scrubbed).not.toContain('ABCdefGHIjklMNOpqrSTUvwxYZ_012345');
    expect(scrubbed).not.toContain('u:secret@');
    expect(scrubbed).toContain('bot[REDACTED]');
  });

  it('handles /start and /help in private chats, creates user once, and avoids duplicates on repeated /start', async () => {
    const env = createTestEnv();
    const { repo, usersByTelegramId } = createInMemoryUserRepository();
    const userService = createUserService(repo);
    const { bot, sentMessages } = createMockedBot();

    const botService = createBotService({ env, logger, userService, botInstance: bot });
    await botService.start();

    try {
      await bot.handleUpdate(makePrivateCommandUpdate(1, 555_001, '/start', 'Alice'));
      await bot.handleUpdate(makePrivateCommandUpdate(2, 555_001, '/start', 'Alice'));
      await bot.handleUpdate(makePrivateCommandUpdate(3, 555_001, '/help', 'Alice'));

      expect(usersByTelegramId.size).toBe(1);
      expect(usersByTelegramId.get('555001')?.firstName).toBe('Alice');

      expect(sentMessages).toHaveLength(3);
      expect(sentMessages[0]?.text).toContain('Welcome, Alice!');
      expect(sentMessages[0]?.text).toContain('isolated account has been created');
      expect(sentMessages[1]?.text).toContain('configuration workspace is ready');
      expect(sentMessages[2]?.text).toContain('Help');
      expect(sentMessages[2]?.text).toContain('/start');
      expect(sentMessages[2]?.text).toContain('/help');
    } finally {
      await botService.stop();
    }
  });

  it('ignores unauthorized group chat command interactions without creating user records', async () => {
    const env = createTestEnv();
    const { repo, usersByTelegramId } = createInMemoryUserRepository();
    const userService = createUserService(repo);
    const { bot, sentMessages } = createMockedBot();

    const botService = createBotService({ env, logger, userService, botInstance: bot });
    await botService.start();

    try {
      const groupUpdate: Update = {
        update_id: 10,
        message: {
          message_id: 10,
          date: Math.floor(Date.now() / 1000),
          chat: { id: -1009999999, type: 'supergroup', title: 'Unauthorized Group' },
          from: { id: 777_001, is_bot: false, first_name: 'Mallory' },
          text: '/start',
          entities: [{ offset: 0, length: 6, type: 'bot_command' }],
        },
      };

      await bot.handleUpdate(groupUpdate);
      expect(usersByTelegramId.size).toBe(0);
      expect(sentMessages).toHaveLength(0);
    } finally {
      await botService.stop();
    }
  });

  it('handles database failure during /start gracefully without crashing the bot', async () => {
    const env = createTestEnv();
    const { repo } = createInMemoryUserRepository();
    vi.spyOn(repo, 'upsertByTelegramUserId').mockRejectedValueOnce(
      new Error('connection terminated unexpectedly'),
    );
    const userService = createUserService(repo);
    const { bot, sentMessages } = createMockedBot();

    const botService = createBotService({ env, logger, userService, botInstance: bot });
    await botService.start();

    try {
      await bot.handleUpdate(makePrivateCommandUpdate(20, 555_002, '/start', 'Bob'));
      expect(sentMessages).toHaveLength(1);
      expect(sentMessages[0]?.text).toContain('temporarily unavailable');
    } finally {
      await botService.stop();
    }
  });

  it('starts in webhook mode without mixing polling and stops HTTP server cleanly', async () => {
    const env = createTestEnv({
      TELEGRAM_MODE: 'webhook',
      PORT: '39481',
      WEBHOOK_DOMAIN: 'https://bot.example.com',
      WEBHOOK_PATH: '/telegram/webhook',
      WEBHOOK_SECRET: 'webhook_secret_token_for_test_1234',
    });
    const { repo } = createInMemoryUserRepository();
    const userService = createUserService(repo);
    const { bot, deleteWebhookSpy, pollerFactory, pollerStartSpy } = createMockedBot();
    const setWebhookSpy = vi.spyOn(bot.telegram, 'setWebhook').mockResolvedValue(true);

    const botService = createBotService({
      env,
      logger,
      userService,
      botInstance: bot,
      pollerFactory,
    });
    expect(botService.mode).toBe('webhook');

    await botService.start();
    try {
      expect(botService.isRunning()).toBe(true);
      expect(setWebhookSpy).toHaveBeenCalledTimes(1);
      expect(setWebhookSpy).toHaveBeenCalledWith(
        'https://bot.example.com/telegram/webhook',
        expect.objectContaining({
          secret_token: 'webhook_secret_token_for_test_1234',
        }),
      );
      expect(deleteWebhookSpy).not.toHaveBeenCalled();
      expect(pollerStartSpy).not.toHaveBeenCalled();
    } finally {
      await botService.stop();
    }

    expect(botService.isRunning()).toBe(false);
  });
});
