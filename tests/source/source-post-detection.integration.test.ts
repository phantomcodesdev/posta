import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import dotenv from 'dotenv';
import { Telegraf, Telegram } from 'telegraf';
import type { Update, UserFromGetMe } from 'telegraf/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeApplication, type RuntimeApplication } from '../../src/app.js';
import { createBotService, type BotContext } from '../../src/bot/index.js';
import { parseEnv } from '../../src/config/env.js';
import { createLogger } from '../../src/config/logger.js';
import {
  IncomingMessageStatus,
  IncomingMessageType,
  type Source,
  type User,
} from '../../src/generated/prisma/client.js';
import { DurableReceiptError } from '../../src/utils/errors.js';

dotenv.config({ quiet: true });

const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'] || 'redis://127.0.0.1:6379';
const TEST_RUN_ID = randomUUID().slice(0, 8);
const RUN_SEED = Number.parseInt(TEST_RUN_ID, 16) % 100_000;
const SESSION_PREFIX = `posta-test-p9-${TEST_RUN_ID}`;

const USER_A_TG_ID = String(7_300_000_000 + RUN_SEED * 10 + 1);
const USER_B_TG_ID = String(7_300_000_000 + RUN_SEED * 10 + 2);

const REGISTERED_CHANNEL_NUM = -100 * 10_000_000_000 - (7_000_000_000 + RUN_SEED * 10 + 1);
const UNKNOWN_CHANNEL_NUM = -100 * 10_000_000_000 - (7_000_000_000 + RUN_SEED * 10 + 9);
const REGISTERED_CHANNEL_ID = String(REGISTERED_CHANNEL_NUM);
const UNKNOWN_CHANNEL_ID = String(UNKNOWN_CHANNEL_NUM);

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 888_555_444,
  is_bot: true,
  first_name: 'Posta Detection Bot',
  username: 'posta_p9_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

describe('Phase 9: Telegram source post detection & durable multi-user receipt', () => {
  const logChunks: string[] = [];
  const logStream = new Writable({
    write(chunk, _encoding, callback) {
      logChunks.push(String(chunk));
      callback();
    },
  });
  const logger = createLogger({ nodeEnv: 'production', level: 'info', destination: logStream });

  let bot: Telegraf<BotContext>;
  let runtime: RuntimeApplication | undefined;
  let userA: User;
  let userB: User;
  let sourceA: Source;
  let sourceB: Source;

  const installTelegramSpies = (): void => {
    vi.spyOn(bot.telegram, 'getMe').mockResolvedValue(MOCK_BOT_INFO);
    vi.spyOn(bot.telegram, 'deleteWebhook').mockResolvedValue(true);
    vi.spyOn(Telegram.prototype, 'callApi').mockImplementation(((
      method: string,
      _payload: Record<string, unknown>,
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
      return Promise.resolve(true);
    }) as typeof Telegram.prototype.callApi);
  };

  beforeAll(async () => {
    if (!DATABASE_URL) {
      throw new Error('DATABASE_URL must be configured in .env');
    }

    bot = new Telegraf<BotContext>('123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345');
    installTelegramSpies();

    runtime = createRuntimeApplication({
      envSource: {
        NODE_ENV: 'test',
        DATABASE_URL,
        REDIS_URL,
        BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
      },
      logger,
      sessionKeyPrefix: SESSION_PREFIX,
      enableProcessingPipeline: false,
      botInstance: bot,
    });

    await runtime.start();

    // Register two independent users sharing the exact same Telegram source channel,
    // each with separate destination channels to prove contexts remain isolated.
    userA = await runtime.repositories.users.upsertByTelegramUserId({
      telegramUserId: USER_A_TG_ID,
      firstName: 'Alice',
      username: `alice_p9_${TEST_RUN_ID}`,
    });
    userB = await runtime.repositories.users.upsertByTelegramUserId({
      telegramUserId: USER_B_TG_ID,
      firstName: 'Bob',
      username: `bob_p9_${TEST_RUN_ID}`,
    });

    sourceA = await runtime.repositories.sources.registerActiveForUser({
      userId: userA.id,
      telegramChannelId: REGISTERED_CHANNEL_ID,
      title: 'Shared Global Wire',
      username: `global_wire_${TEST_RUN_ID}`,
    });
    sourceB = await runtime.repositories.sources.registerActiveForUser({
      userId: userB.id,
      telegramChannelId: REGISTERED_CHANNEL_ID,
      title: 'Shared Global Wire',
      username: `global_wire_${TEST_RUN_ID}`,
    });

    await runtime.repositories.destinations.createForUser({
      userId: userA.id,
      telegramChannelId: String(REGISTERED_CHANNEL_NUM - 10),
      title: 'Alice Spanish',
      targetLanguage: 'es',
      botCanPost: true,
    });
    await runtime.repositories.destinations.createForUser({
      userId: userB.id,
      telegramChannelId: String(REGISTERED_CHANNEL_NUM - 20),
      title: 'Bob French',
      targetLanguage: 'fr',
      botCanPost: true,
    });
    await runtime.repositories.destinations.createForUser({
      userId: userB.id,
      telegramChannelId: String(REGISTERED_CHANNEL_NUM - 21),
      title: 'Bob German',
      targetLanguage: 'de',
      botCanPost: true,
    });
  }, 30_000);

  beforeEach(() => {
    installTelegramSpies();
  });

  afterAll(async () => {
    if (runtime) {
      await runtime.db.prisma.user.deleteMany({
        where: { telegramUserId: { in: [USER_A_TG_ID, USER_B_TG_ID] } },
      });
      await runtime.stop('phase9-test-complete');
    }
  }, 30_000);

  it('detects and durably persists text, photo, video, document, and edited posts independently for both users while handling duplicates and unknown sources', async () => {
    if (!runtime) {
      throw new Error('Runtime not initialized');
    }

    const secretTextBody = `PRIVATE_CHANNEL_POST_CONTENT_${TEST_RUN_ID}`;
    const sharedChat = {
      id: REGISTERED_CHANNEL_NUM,
      type: 'channel' as const,
      title: 'Shared Global Wire',
      username: `global_wire_${TEST_RUN_ID}`,
    };

    // 1. Normal text post -> persisted independently for User A and User B
    const textUpdate: Update = {
      update_id: 900_001,
      channel_post: {
        message_id: 501,
        date: 1_760_001_000,
        chat: sharedChat,
        text: secretTextBody,
      },
    };
    await bot.handleUpdate(textUpdate);

    // 2. Duplicate text post update -> idempotent, zero duplicate rows
    await bot.handleUpdate(textUpdate);

    // 3. Photo post with media_group_id and caption
    await bot.handleUpdate({
      update_id: 900_002,
      channel_post: {
        message_id: 502,
        date: 1_760_001_010,
        chat: sharedChat,
        media_group_id: `mg_${TEST_RUN_ID}`,
        caption: 'Photo announcement',
        photo: [
          { file_id: 'ph_small', file_unique_id: 'u_ph_s', width: 100, height: 100 },
          { file_id: 'ph_large', file_unique_id: 'u_ph_l', width: 1080, height: 720 },
        ],
      },
    });

    // 4. Video post
    await bot.handleUpdate({
      update_id: 900_003,
      channel_post: {
        message_id: 503,
        date: 1_760_001_020,
        chat: sharedChat,
        caption: 'Video briefing',
        video: {
          file_id: 'vid_p9',
          file_unique_id: 'u_vid_p9',
          width: 1920,
          height: 1080,
          duration: 45,
          mime_type: 'video/mp4',
        },
      },
    });

    // 5. Document post
    await bot.handleUpdate({
      update_id: 900_004,
      channel_post: {
        message_id: 504,
        date: 1_760_001_030,
        chat: sharedChat,
        caption: 'Quarterly brief PDF',
        document: {
          file_id: 'doc_p9',
          file_unique_id: 'u_doc_p9',
          file_name: 'brief.pdf',
          mime_type: 'application/pdf',
        },
      },
    });

    // 6. Edited post updating message 501 (and duplicate redelivery of the exact same edit)
    const editedUpdate: Update = {
      update_id: 900_005,
      edited_channel_post: {
        message_id: 501,
        date: 1_760_001_000,
        edit_date: 1_760_001_090,
        chat: sharedChat,
        text: `${secretTextBody}_EDITED`,
      },
    };
    await bot.handleUpdate(editedUpdate);
    await bot.handleUpdate(editedUpdate);

    // 7. Unknown unregistered source channel -> safely ignored, zero rows persisted
    await bot.handleUpdate({
      update_id: 900_006,
      channel_post: {
        message_id: 999,
        date: 1_760_001_100,
        chat: {
          id: UNKNOWN_CHANNEL_NUM,
          type: 'channel',
          title: 'Unregistered Random Channel',
        },
        text: 'Should never be persisted',
      },
    });

    // Verify exact durable rows in Neon for User A and User B independently
    const messagesA = await runtime.db.prisma.incomingMessage.findMany({
      where: { userId: userA.id },
      orderBy: { telegramMessageId: 'asc' },
    });
    const messagesB = await runtime.db.prisma.incomingMessage.findMany({
      where: { userId: userB.id },
      orderBy: { telegramMessageId: 'asc' },
    });

    expect(messagesA).toHaveLength(4);
    expect(messagesB).toHaveLength(4);
    expect(messagesA.every((msg) => msg.sourceId === sourceA.id)).toBe(true);
    expect(messagesB.every((msg) => msg.sourceId === sourceB.id)).toBe(true);
    expect(messagesA.every((msg) => msg.status === IncomingMessageStatus.RECEIVED)).toBe(true);

    // Verify each message type and updated edited content
    expect(messagesA[0]?.messageType).toBe(IncomingMessageType.TEXT);
    expect(messagesA[0]?.textContent).toBe(`${secretTextBody}_EDITED`);
    expect(messagesA[1]?.messageType).toBe(IncomingMessageType.PHOTO);
    expect(messagesA[1]?.mediaGroupId).toBe(`mg_${TEST_RUN_ID}`);
    expect(messagesA[2]?.messageType).toBe(IncomingMessageType.VIDEO);
    expect(messagesA[3]?.messageType).toBe(IncomingMessageType.DOCUMENT);

    // Verify unknown source wrote zero rows
    const unknownRows = await runtime.db.prisma.incomingMessage.findMany({
      where: { telegramChannelId: UNKNOWN_CHANNEL_ID },
    });
    expect(unknownRows).toHaveLength(0);

    // Verify Phase 9 strictly does NOT create translations or deliveries
    const deliveries = await runtime.db.prisma.delivery.findMany({
      where: { userId: { in: [userA.id, userB.id] } },
    });
    expect(deliveries).toHaveLength(0);

    // Privacy verification: structured logs must NEVER leak raw message text content
    const combinedLogs = logChunks.join('');
    expect(combinedLogs).toContain('Received channel post update');
    expect(combinedLogs).toContain('Identified registered source channel owners');
    expect(combinedLogs).toContain('Duplicate channel update detected');
    expect(combinedLogs).toContain('Ignored channel post from unregistered source channel');
    expect(combinedLogs).not.toContain(secretTextBody);
  }, 30_000);

  it('propagates DurableReceiptError on database failure and returns HTTP 500 in webhook mode until receipt succeeds', async () => {
    if (!runtime) {
      throw new Error('Runtime not initialized');
    }

    const dbErrorSpy = vi
      .spyOn(runtime.repositories.incomingMessages, 'recordBatchIdempotently')
      .mockRejectedValueOnce(new Error('Neon connection reset during receipt'));

    const failingUpdate: Update = {
      update_id: 900_050,
      channel_post: {
        message_id: 550,
        date: 1_760_002_000,
        chat: {
          id: REGISTERED_CHANNEL_NUM,
          type: 'channel',
          title: 'Shared Global Wire',
        },
        text: 'Must trigger retry on DB outage',
      },
    };

    // Direct handleUpdate MUST reject with DurableReceiptError (not swallow it)
    await expect(bot.handleUpdate(failingUpdate)).rejects.toThrow(DurableReceiptError);
    dbErrorSpy.mockRestore();

    // Verify webhook HTTP status semantics: 403 invalid secret, 500 DB receipt error, 200 after durable receipt
    const webhookBot = new Telegraf<BotContext>('123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345');
    vi.spyOn(webhookBot.telegram, 'getMe').mockResolvedValue(MOCK_BOT_INFO);
    vi.spyOn(webhookBot.telegram, 'setWebhook').mockResolvedValue(true);

    const webhookPort = 39_500 + (RUN_SEED % 500);
    const webhookSecret = 'phase9_webhook_secret_token_2026';
    const webhookEnv = parseEnv({
      NODE_ENV: 'test',
      PORT: String(webhookPort),
      DATABASE_URL: DATABASE_URL ?? 'postgresql://u:p@localhost:5432/db',
      REDIS_URL,
      BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
      TELEGRAM_MODE: 'webhook',
      WEBHOOK_DOMAIN: 'https://bot.example.com',
      WEBHOOK_PATH: '/telegram/webhook',
      WEBHOOK_SECRET: webhookSecret,
    });

    const webhookService = createBotService({
      env: webhookEnv,
      logger,
      userService: runtime.userService,
      dashboardService: runtime.dashboardService,
      sourcePostIngestionService: runtime.sourcePostIngestionService,
      botInstance: webhookBot,
    });

    await webhookService.start();
    const baseUrl = `http://127.0.0.1:${webhookPort}/telegram/webhook`;

    try {
      // Invalid webhook secret -> 403
      const forbiddenRes = await fetch(baseUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-telegram-bot-api-secret-token': 'wrong_secret_token',
        },
        body: JSON.stringify(failingUpdate),
      });
      expect(forbiddenRes.status).toBe(403);

      // Simulated DB failure during webhook receipt -> 500 so Telegram retries
      const failOnceSpy = vi
        .spyOn(runtime.repositories.incomingMessages, 'recordBatchIdempotently')
        .mockRejectedValueOnce(new Error('Transient Neon outage'));
      const errRes = await fetch(baseUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-telegram-bot-api-secret-token': webhookSecret,
        },
        body: JSON.stringify(failingUpdate),
      });
      expect(errRes.status).toBe(500);
      failOnceSpy.mockRestore();

      // Retry after DB recovers -> 200 OK strictly after durable Neon persistence
      const okRes = await fetch(baseUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-telegram-bot-api-secret-token': webhookSecret,
        },
        body: JSON.stringify(failingUpdate),
      });
      expect(okRes.status).toBe(200);

      const persisted550 = await runtime.db.prisma.incomingMessage.findMany({
        where: {
          telegramChannelId: REGISTERED_CHANNEL_ID,
          telegramMessageId: '550',
        },
      });
      expect(persisted550).toHaveLength(2);
    } finally {
      await webhookService.stop();
    }
  }, 30_000);
});
