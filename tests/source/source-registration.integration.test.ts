import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import { Telegraf, Telegram, TelegramError as TelegrafApiError } from 'telegraf';
import type { ChatFromGetChat, ChatMember, Update, UserFromGetMe } from 'telegraf/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeApplication, type RuntimeApplication } from '../../src/app.js';
import type { BotContext } from '../../src/bot/index.js';
import {
  buildFlowConfirmCallbackData,
  buildMenuCallbackData,
} from '../../src/bot/validation/input.schemas.js';
import { createLogger } from '../../src/config/logger.js';
import { SourceStatus } from '../../src/generated/prisma/client.js';

dotenv.config({ quiet: true });

const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'] || 'redis://127.0.0.1:6379';
const TEST_RUN_ID = randomUUID().slice(0, 8);
const RUN_SEED = Number.parseInt(TEST_RUN_ID, 16) % 100_000;
const SESSION_PREFIX = `posta-test-p7-${TEST_RUN_ID}`;

const USER_A_TG_NUM = 7_100_000_000 + RUN_SEED * 10 + 1;
const USER_B_TG_NUM = 7_100_000_000 + RUN_SEED * 10 + 2;
const USER_A_TG_ID = String(USER_A_TG_NUM);
const USER_B_TG_ID = String(USER_B_TG_NUM);

const SHARED_CHAN_NUM = -100 * 10_000_000_000 - (5_000_000_000 + RUN_SEED * 10 + 1);
const PRIVATE_CHAN_NUM = -100 * 10_000_000_000 - (5_000_000_000 + RUN_SEED * 10 + 2);
const UNAUTH_CHAN_NUM = -100 * 10_000_000_000 - (5_000_000_000 + RUN_SEED * 10 + 3);
const SHARED_CHAN_ID = String(SHARED_CHAN_NUM);
const PRIVATE_CHAN_ID = String(PRIVATE_CHAN_NUM);
const SHARED_CHAN_USERNAME = `shared_src_${TEST_RUN_ID}`;

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 888_777_666,
  is_bot: true,
  first_name: 'Posta Source Test Bot',
  username: 'posta_p7_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

let seqUpdateId = 50_000;

function makeTextUpdate(userNum: number, text: string, firstName: string): Update {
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

function makeForwardedChannelUpdate(
  userNum: number,
  channelNum: number,
  channelTitle: string,
  firstName: string,
): Update {
  const id = seqUpdateId++;
  return {
    update_id: id,
    message: {
      message_id: id,
      date: Math.floor(Date.now() / 1000),
      chat: { id: userNum, type: 'private', first_name: firstName },
      from: { id: userNum, is_bot: false, first_name: firstName },
      text: 'Forwarded channel post',
      forward_origin: {
        type: 'channel',
        chat: {
          id: channelNum,
          type: 'channel',
          title: channelTitle,
        },
        message_id: 77,
      },
    },
  };
}

function makeCallbackUpdate(userNum: number, data: string, firstName: string): Update {
  const id = seqUpdateId++;
  return {
    update_id: id,
    callback_query: {
      id: `cb_p7_${id}`,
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

describe('Phase 7: Source channel registration, verification, replacement & isolation', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
  const sentMessages: Array<{ chatId: number | string; text: string }> = [];

  let botAdminInSharedChannel = true;
  let bot: Telegraf<BotContext>;
  let runtime: RuntimeApplication | undefined;

  const installTelegramSpies = (): void => {
    vi.spyOn(bot.telegram, 'getMe').mockResolvedValue(MOCK_BOT_INFO);
    vi.spyOn(bot.telegram, 'deleteWebhook').mockResolvedValue(true);

    vi.spyOn(bot.telegram, 'getChat').mockImplementation((chatId: number | string) => {
      const normalized = String(chatId);
      if (normalized === `@${SHARED_CHAN_USERNAME}` || normalized === SHARED_CHAN_ID) {
        return Promise.resolve({
          id: SHARED_CHAN_NUM,
          type: 'channel',
          title: 'Global Tech Wire',
          username: SHARED_CHAN_USERNAME,
        } as ChatFromGetChat);
      }
      if (normalized === PRIVATE_CHAN_ID) {
        return Promise.resolve({
          id: PRIVATE_CHAN_NUM,
          type: 'channel',
          title: 'Private Alpha Feed',
        } as ChatFromGetChat);
      }
      if (normalized === String(UNAUTH_CHAN_NUM) || normalized === '@unauth_channel') {
        return Promise.resolve({
          id: UNAUTH_CHAN_NUM,
          type: 'channel',
          title: 'Unauthorized Channel',
          username: 'unauth_channel',
        } as ChatFromGetChat);
      }
      return Promise.reject(
        new TelegrafApiError({ error_code: 400, description: 'Bad Request: chat not found' }),
      );
    });

    vi.spyOn(bot.telegram, 'getChatMember').mockImplementation((chatId: number | string) => {
      const normalized = String(chatId);
      if (normalized === SHARED_CHAN_ID) {
        if (!botAdminInSharedChannel) {
          return Promise.resolve({
            status: 'kicked',
            user: MOCK_BOT_INFO,
            until_date: 0,
          } as ChatMember);
        }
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
          can_post_messages: false,
        } as ChatMember);
      }

      if (normalized === PRIVATE_CHAN_ID) {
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
          can_post_messages: false,
        } as ChatMember);
      }

      return Promise.reject(
        new TelegrafApiError({
          error_code: 400,
          description: 'Bad Request: member list is inaccessible',
        }),
      );
    });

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
  }, 30_000);

  beforeEach(() => {
    installTelegramSpies();
  });

  afterAll(async () => {
    if (runtime) {
      await runtime.botService.sessionStore.clear(USER_A_TG_ID);
      await runtime.botService.sessionStore.clear(USER_B_TG_ID);
      await runtime.db.prisma.user.deleteMany({
        where: { telegramUserId: { in: [USER_A_TG_ID, USER_B_TG_ID] } },
      });
      await runtime.stop('phase7-test-complete');
    }
  }, 30_000);

  it('allows two separate users to register the same verified source independently and blocks unauthorized channels', async () => {
    if (!runtime) {
      throw new Error('Runtime not initialized');
    }

    // User A opens Connect Source Channel
    await bot.handleUpdate(
      makeCallbackUpdate(USER_A_TG_NUM, buildMenuCallbackData('connect_src'), 'Alice'),
    );
    expect(sentMessages.at(-1)?.text).toContain('How to add this bot to your source channel');

    // User A tries an unauthorized channel where bot lacks admin rights -> refused, NOT saved
    await bot.handleUpdate(makeTextUpdate(USER_A_TG_NUM, '@unauth_channel', 'Alice'));
    expect(sentMessages.at(-1)?.text).toContain('Channel verification failed');
    expect(sentMessages.at(-1)?.text).toContain('Channel Administrator');

    const userARecord = await runtime.repositories.users.findByTelegramUserId(USER_A_TG_ID);
    expect(userARecord).not.toBeNull();
    expect(await runtime.repositories.sources.findActiveByUserId(userARecord?.id ?? '')).toBeNull();

    // User A submits verified public shared channel -> sees detected info -> confirms
    await bot.handleUpdate(makeTextUpdate(USER_A_TG_NUM, `@${SHARED_CHAN_USERNAME}`, 'Alice'));
    expect(sentMessages.at(-1)?.text).toContain('Global Tech Wire');
    expect(sentMessages.at(-1)?.text).toContain(SHARED_CHAN_ID);

    const sessionA = await runtime.botService.sessionStore.get(USER_A_TG_ID);
    expect(sessionA?.step).toBe('connect_source:awaiting_confirmation');

    await bot.handleUpdate(
      makeCallbackUpdate(
        USER_A_TG_NUM,
        buildFlowConfirmCallbackData(sessionA?.flowId ?? '', 'yes'),
        'Alice',
      ),
    );
    expect(sentMessages.at(-1)?.text).toContain('Source Channel Connected Successfully');

    // Duplicate request by User A for the exact same active source -> handled cleanly
    await bot.handleUpdate(
      makeCallbackUpdate(USER_A_TG_NUM, buildMenuCallbackData('connect_src'), 'Alice'),
    );
    await bot.handleUpdate(makeTextUpdate(USER_A_TG_NUM, `@${SHARED_CHAN_USERNAME}`, 'Alice'));
    expect(sentMessages.at(-1)?.text).toContain('Already Connected');

    // User B registers the EXACT SAME source channel using a forwarded post from the channel
    await bot.handleUpdate(
      makeCallbackUpdate(USER_B_TG_NUM, buildMenuCallbackData('connect_src'), 'Bob'),
    );
    await bot.handleUpdate(
      makeForwardedChannelUpdate(USER_B_TG_NUM, SHARED_CHAN_NUM, 'Global Tech Wire', 'Bob'),
    );
    expect(sentMessages.at(-1)?.text).toContain('Global Tech Wire');

    const sessionB = await runtime.botService.sessionStore.get(USER_B_TG_ID);
    expect(sessionB?.step).toBe('connect_source:awaiting_confirmation');

    await bot.handleUpdate(
      makeCallbackUpdate(
        USER_B_TG_NUM,
        buildFlowConfirmCallbackData(sessionB?.flowId ?? '', 'yes'),
        'Bob',
      ),
    );
    expect(sentMessages.at(-1)?.text).toContain('Source Channel Connected Successfully');

    // Verify TWO independent active source rows exist in Neon for the same Telegram channel
    const activeBindings =
      await runtime.repositories.sources.findActiveByTelegramChannelId(SHARED_CHAN_ID);
    expect(activeBindings).toHaveLength(2);
    expect(activeBindings[0]?.id).not.toBe(activeBindings[1]?.id);
  }, 30_000);

  it('replaces User A source transactionally with confirmation without affecting User B, and verifies re-check & removal', async () => {
    if (!runtime) {
      throw new Error('Runtime not initialized');
    }

    const userA = await runtime.repositories.users.findByTelegramUserId(USER_A_TG_ID);
    const userB = await runtime.repositories.users.findByTelegramUserId(USER_B_TG_ID);
    expect(userA).not.toBeNull();
    expect(userB).not.toBeNull();

    // User A initiates Replace Source -> provides private channel ID -> confirms replacement
    await bot.handleUpdate(
      makeCallbackUpdate(USER_A_TG_NUM, buildMenuCallbackData('src_replace'), 'Alice'),
    );
    await bot.handleUpdate(makeTextUpdate(USER_A_TG_NUM, PRIVATE_CHAN_ID, 'Alice'));
    expect(sentMessages.at(-1)?.text).toContain('Private Alpha Feed');
    expect(sentMessages.at(-1)?.text).toContain('Replacement Warning');

    const replaceSessionA = await runtime.botService.sessionStore.get(USER_A_TG_ID);
    expect(replaceSessionA?.step).toBe('connect_source:awaiting_confirmation');

    // Unauthorized cross-user attempt: User B cannot confirm User A's replacement flow!
    await bot.handleUpdate(
      makeCallbackUpdate(
        USER_B_TG_NUM,
        buildFlowConfirmCallbackData(replaceSessionA?.flowId ?? '', 'yes'),
        'Bob',
      ),
    );
    expect(sentMessages.at(-1)?.text).toContain('expired or is no longer active');

    // User A confirms replacement
    await bot.handleUpdate(
      makeCallbackUpdate(
        USER_A_TG_NUM,
        buildFlowConfirmCallbackData(replaceSessionA?.flowId ?? '', 'yes'),
        'Alice',
      ),
    );
    expect(sentMessages.at(-1)?.text).toContain('Source Channel Replaced Successfully');

    const newSourceA = await runtime.repositories.sources.findActiveByUserId(userA?.id ?? '');
    const intactSourceB = await runtime.repositories.sources.findActiveByUserId(userB?.id ?? '');
    expect(newSourceA?.telegramChannelId).toBe(PRIVATE_CHAN_ID);
    expect(newSourceA?.status).toBe(SourceStatus.ACTIVE);
    expect(intactSourceB?.telegramChannelId).toBe(SHARED_CHAN_ID);
    expect(intactSourceB?.status).toBe(SourceStatus.ACTIVE);

    // Re-verify User B's source when bot loses access -> updates status to PERMISSION_ERROR
    botAdminInSharedChannel = false;
    await bot.handleUpdate(
      makeCallbackUpdate(USER_B_TG_NUM, buildMenuCallbackData('src_reverify'), 'Bob'),
    );
    expect(sentMessages.at(-1)?.text).toContain('Source Access Verification Failed');
    const erroredSourceB = await runtime.repositories.sources.findActiveByUserId(userB?.id ?? '');
    expect(erroredSourceB?.status).toBe(SourceStatus.PERMISSION_ERROR);

    // Restore admin access -> Re-verify flips User B's source cleanly back to ACTIVE
    botAdminInSharedChannel = true;
    await bot.handleUpdate(
      makeCallbackUpdate(USER_B_TG_NUM, buildMenuCallbackData('src_reverify'), 'Bob'),
    );
    expect(sentMessages.at(-1)?.text).toContain('Source Access Verified Successfully');
    const recoveredSourceB = await runtime.repositories.sources.findActiveByUserId(userB?.id ?? '');
    expect(recoveredSourceB?.status).toBe(SourceStatus.ACTIVE);

    // User A removes their source -> confirms removal -> User B remains unaffected
    await bot.handleUpdate(
      makeCallbackUpdate(USER_A_TG_NUM, buildMenuCallbackData('src_remove'), 'Alice'),
    );
    const removeSessionA = await runtime.botService.sessionStore.get(USER_A_TG_ID);
    expect(removeSessionA?.step).toBe('remove_source:awaiting_confirmation');

    await bot.handleUpdate(
      makeCallbackUpdate(
        USER_A_TG_NUM,
        buildFlowConfirmCallbackData(removeSessionA?.flowId ?? '', 'yes'),
        'Alice',
      ),
    );
    expect(sentMessages.at(-1)?.text).toContain('Source Channel Removed');
    expect(await runtime.repositories.sources.findActiveByUserId(userA?.id ?? '')).toBeNull();
    expect((await runtime.repositories.sources.findActiveByUserId(userB?.id ?? ''))?.status).toBe(
      SourceStatus.ACTIVE,
    );
  }, 30_000);
});
