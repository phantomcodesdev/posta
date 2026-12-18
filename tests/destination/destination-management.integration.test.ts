import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import { Telegraf, Telegram, TelegramError as TelegrafApiError } from 'telegraf';
import type { ChatFromGetChat, ChatMember, Update, UserFromGetMe } from 'telegraf/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeApplication, type RuntimeApplication } from '../../src/app.js';
import type { BotContext } from '../../src/bot/index.js';
import {
  buildDestinationCallbackData,
  buildFlowConfirmCallbackData,
  buildFlowLanguageCallbackData,
  buildMenuCallbackData,
} from '../../src/bot/validation/input.schemas.js';
import { createLogger } from '../../src/config/logger.js';
import { DestinationStatus } from '../../src/generated/prisma/client.js';

dotenv.config({ quiet: true });

const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'] || 'redis://127.0.0.1:6379';
const TEST_RUN_ID = randomUUID().slice(0, 8);
const RUN_SEED = Number.parseInt(TEST_RUN_ID, 16) % 100_000;
const SESSION_PREFIX = `posta-test-p8-${TEST_RUN_ID}`;

const USER_A_TG_NUM = 7_200_000_000 + RUN_SEED * 10 + 1;
const USER_B_TG_NUM = 7_200_000_000 + RUN_SEED * 10 + 2;
const USER_A_TG_ID = String(USER_A_TG_NUM);
const USER_B_TG_ID = String(USER_B_TG_NUM);

function makeChannelNum(offset: number): number {
  return -100 * 10_000_000_000 - (6_000_000_000 + RUN_SEED * 10 + offset);
}

const CHANNELS = {
  aPt: { num: makeChannelNum(1), title: 'User A Portuguese', username: `a_pt_${TEST_RUN_ID}` },
  aEs: { num: makeChannelNum(2), title: 'User A Spanish', username: `a_es_${TEST_RUN_ID}` },
  aDe: { num: makeChannelNum(3), title: 'User A German', username: `a_de_${TEST_RUN_ID}` },
  bFr: { num: makeChannelNum(4), title: 'User B French', username: `b_fr_${TEST_RUN_ID}` },
  bEn: { num: makeChannelNum(5), title: 'User B English', username: `b_en_${TEST_RUN_ID}` },
  noPost: {
    num: makeChannelNum(6),
    title: 'Read Only Admin Channel',
    username: `ro_${TEST_RUN_ID}`,
  },
} as const;

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 888_666_555,
  is_bot: true,
  first_name: 'Posta Dest Test Bot',
  username: 'posta_p8_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

let seqUpdateId = 80_000;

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

function makeCallbackUpdate(userNum: number, data: string, firstName: string): Update {
  const id = seqUpdateId++;
  return {
    update_id: id,
    callback_query: {
      id: `cb_p8_${id}`,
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

describe('Phase 8: Multi-user destination channel management & language configuration', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
  const sentMessages: Array<{ chatId: number | string; text: string }> = [];

  let aPtCanPost = true;
  let bot: Telegraf<BotContext>;
  let runtime: RuntimeApplication | undefined;

  const installTelegramSpies = (): void => {
    vi.spyOn(bot.telegram, 'getMe').mockResolvedValue(MOCK_BOT_INFO);
    vi.spyOn(bot.telegram, 'deleteWebhook').mockResolvedValue(true);

    vi.spyOn(bot.telegram, 'getChat').mockImplementation((chatId: number | string) => {
      const normalized = String(chatId);
      for (const entry of Object.values(CHANNELS)) {
        if (normalized === String(entry.num) || normalized === `@${entry.username}`) {
          return Promise.resolve({
            id: entry.num,
            type: 'channel',
            title: entry.title,
            username: entry.username,
          } as ChatFromGetChat);
        }
      }

      return Promise.reject(
        new TelegrafApiError({ error_code: 400, description: 'Bad Request: chat not found' }),
      );
    });

    vi.spyOn(bot.telegram, 'getChatMember').mockImplementation((chatId: number | string) => {
      const normalized = String(chatId);
      const canPost =
        normalized === String(CHANNELS.noPost.num)
          ? false
          : normalized === String(CHANNELS.aPt.num)
            ? aPtCanPost
            : true;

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
        can_post_messages: canPost,
      } as ChatMember);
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

  async function addDestinationViaBot(
    userNum: number,
    userTgId: string,
    firstName: string,
    channelInput: string,
    languageCode: string,
  ): Promise<void> {
    if (!runtime) {
      throw new Error('Runtime not initialized');
    }

    await bot.handleUpdate(
      makeCallbackUpdate(userNum, buildMenuCallbackData('add_dst'), firstName),
    );
    await bot.handleUpdate(makeTextUpdate(userNum, channelInput, firstName));

    const langSession = await runtime.botService.sessionStore.get(userTgId);
    expect(langSession?.step).toBe('add_destination:awaiting_language');

    await bot.handleUpdate(
      makeCallbackUpdate(
        userNum,
        buildFlowLanguageCallbackData(langSession?.flowId ?? '', languageCode),
        firstName,
      ),
    );

    const confirmSession = await runtime.botService.sessionStore.get(userTgId);
    expect(confirmSession?.step).toBe('add_destination:awaiting_confirmation');

    await bot.handleUpdate(
      makeCallbackUpdate(
        userNum,
        buildFlowConfirmCallbackData(confirmSession?.flowId ?? '', 'yes'),
        firstName,
      ),
    );
  }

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
      await runtime.stop('phase8-test-complete');
    }
  }, 30_000);

  it('registers independent multi-language destinations for two users, blocks missing post rights, and prevents duplicates', async () => {
    if (!runtime) {
      throw new Error('Runtime not initialized');
    }

    // User A adds 3 destinations: Portuguese, Spanish, German
    await addDestinationViaBot(
      USER_A_TG_NUM,
      USER_A_TG_ID,
      'Alice',
      `@${CHANNELS.aPt.username}`,
      'pt',
    );
    await addDestinationViaBot(
      USER_A_TG_NUM,
      USER_A_TG_ID,
      'Alice',
      `@${CHANNELS.aEs.username}`,
      'es',
    );
    await addDestinationViaBot(
      USER_A_TG_NUM,
      USER_A_TG_ID,
      'Alice',
      String(CHANNELS.aDe.num),
      'de',
    );

    // User B adds 2 destinations: French, English
    await addDestinationViaBot(
      USER_B_TG_NUM,
      USER_B_TG_ID,
      'Bob',
      `@${CHANNELS.bFr.username}`,
      'fr',
    );
    await addDestinationViaBot(
      USER_B_TG_NUM,
      USER_B_TG_ID,
      'Bob',
      `@${CHANNELS.bEn.username}`,
      'en',
    );

    // Missing Post Messages permission is blocked before saving
    await bot.handleUpdate(
      makeCallbackUpdate(USER_A_TG_NUM, buildMenuCallbackData('add_dst'), 'Alice'),
    );
    await bot.handleUpdate(makeTextUpdate(USER_A_TG_NUM, `@${CHANNELS.noPost.username}`, 'Alice'));
    expect(sentMessages.at(-1)?.text).toContain('Destination verification failed');
    expect(sentMessages.at(-1)?.text).toContain('Post Messages');

    // Duplicate destination for User A is blocked
    await bot.handleUpdate(makeTextUpdate(USER_A_TG_NUM, `@${CHANNELS.aPt.username}`, 'Alice'));
    expect(sentMessages.at(-1)?.text).toContain('already registered');
    await bot.handleUpdate(makeTextUpdate(USER_A_TG_NUM, '/cancel', 'Alice'));

    // Verify exact independent lists in Neon PostgreSQL
    const userA = await runtime.repositories.users.findByTelegramUserId(USER_A_TG_ID);
    const userB = await runtime.repositories.users.findByTelegramUserId(USER_B_TG_ID);
    expect(userA).not.toBeNull();
    expect(userB).not.toBeNull();

    const destsA = await runtime.destinationService.listDestinations(userA?.id ?? '');
    const destsB = await runtime.destinationService.listDestinations(userB?.id ?? '');

    expect(destsA.map((d) => `${d.title}:${d.targetLanguage}`)).toEqual([
      'User A Portuguese:pt',
      'User A Spanish:es',
      'User A German:de',
    ]);
    expect(destsB.map((d) => `${d.title}:${d.targetLanguage}`)).toEqual([
      'User B French:fr',
      'User B English:en',
    ]);

    // Verify /destinations output never mixes User A and User B
    await bot.handleUpdate(makeTextUpdate(USER_A_TG_NUM, '/destinations', 'Alice'));
    const listMsgA = sentMessages.at(-1)?.text ?? '';
    expect(listMsgA).toContain('User A Portuguese');
    expect(listMsgA).not.toContain('User B French');

    await bot.handleUpdate(makeTextUpdate(USER_B_TG_NUM, '/destinations', 'Bob'));
    const listMsgB = sentMessages.at(-1)?.text ?? '';
    expect(listMsgB).toContain('User B French');
    expect(listMsgB).not.toContain('User A Portuguese');
  }, 30_000);

  it('supports viewing, language changes, pause/resume, permission rechecks, removal, and strict cross-user isolation', async () => {
    if (!runtime) {
      throw new Error('Runtime not initialized');
    }

    const userA = await runtime.repositories.users.findByTelegramUserId(USER_A_TG_ID);
    const userB = await runtime.repositories.users.findByTelegramUserId(USER_B_TG_ID);
    const destsA = await runtime.destinationService.listDestinations(userA?.id ?? '');
    const destAPt = destsA.find((d) => d.telegramChannelId === String(CHANNELS.aPt.num));
    expect(destAPt).toBeDefined();
    const destId = destAPt?.id ?? '';

    // Cross-user isolation: User B cannot view, pause, recheck, change language, or remove User A's destination
    for (const action of [
      'view',
      'pause',
      'resume',
      'recheck',
      'change_language',
      'remove',
    ] as const) {
      await bot.handleUpdate(
        makeCallbackUpdate(USER_B_TG_NUM, buildDestinationCallbackData(action, destId), 'Bob'),
      );
      expect(sentMessages.at(-1)?.text).toContain('not found in your account');
    }

    // View details as owner (User A)
    await bot.handleUpdate(
      makeCallbackUpdate(USER_A_TG_NUM, buildDestinationCallbackData('view', destId), 'Alice'),
    );
    expect(sentMessages.at(-1)?.text).toContain('Destination Channel Details');
    expect(sentMessages.at(-1)?.text).toContain('Portuguese (pt)');

    // Change language to regional BCP-47 variant pt-BR via text input
    await bot.handleUpdate(
      makeCallbackUpdate(
        USER_A_TG_NUM,
        buildDestinationCallbackData('change_language', destId),
        'Alice',
      ),
    );
    await bot.handleUpdate(makeTextUpdate(USER_A_TG_NUM, 'pt-BR', 'Alice'));
    expect(sentMessages.at(-1)?.text).toContain('Destination Language Updated');
    expect(sentMessages.at(-1)?.text).toContain('Portuguese (Brazil) (pt-BR)');

    // Pause destination
    await bot.handleUpdate(
      makeCallbackUpdate(USER_A_TG_NUM, buildDestinationCallbackData('pause', destId), 'Alice'),
    );
    expect(sentMessages.at(-1)?.text).toContain('has been paused');
    expect(
      (await runtime.destinationService.getDestinationForUser(destId, userA?.id ?? '')).status,
    ).toBe(DestinationStatus.PAUSED);

    // Recheck permissions while paused preserves PAUSED state when bot still has rights
    await bot.handleUpdate(
      makeCallbackUpdate(USER_A_TG_NUM, buildDestinationCallbackData('recheck', destId), 'Alice'),
    );
    expect(sentMessages.at(-1)?.text).toContain('Destination Permissions Verified Successfully');
    expect(
      (await runtime.destinationService.getDestinationForUser(destId, userA?.id ?? '')).status,
    ).toBe(DestinationStatus.PAUSED);

    // Revoke Post Messages -> resume fails and marks PERMISSION_ERROR
    aPtCanPost = false;
    await bot.handleUpdate(
      makeCallbackUpdate(USER_A_TG_NUM, buildDestinationCallbackData('resume', destId), 'Alice'),
    );
    expect(sentMessages.at(-1)?.text).toContain('Unable to resume');
    expect(sentMessages.at(-1)?.text).toContain('Post Messages');
    const errored = await runtime.destinationService.getDestinationForUser(destId, userA?.id ?? '');
    expect(errored.status).toBe(DestinationStatus.PERMISSION_ERROR);
    expect(errored.botCanPost).toBe(false);

    // Restore Post Messages -> resume succeeds and returns to ACTIVE
    aPtCanPost = true;
    await bot.handleUpdate(
      makeCallbackUpdate(USER_A_TG_NUM, buildDestinationCallbackData('resume', destId), 'Alice'),
    );
    expect(sentMessages.at(-1)?.text).toContain('has been resumed');
    const resumed = await runtime.destinationService.getDestinationForUser(destId, userA?.id ?? '');
    expect(resumed.status).toBe(DestinationStatus.ACTIVE);
    expect(resumed.botCanPost).toBe(true);

    // Remove destination with confirmation -> User A drops to 2 destinations; User B stays at 2
    await bot.handleUpdate(
      makeCallbackUpdate(USER_A_TG_NUM, buildDestinationCallbackData('remove', destId), 'Alice'),
    );
    const removeSession = await runtime.botService.sessionStore.get(USER_A_TG_ID);
    expect(removeSession?.step).toBe('remove_destination:awaiting_confirmation');

    await bot.handleUpdate(
      makeCallbackUpdate(
        USER_A_TG_NUM,
        buildFlowConfirmCallbackData(removeSession?.flowId ?? '', 'yes'),
        'Alice',
      ),
    );
    expect(sentMessages.at(-1)?.text).toContain('Destination Channel Removed');
    expect(await runtime.destinationService.listDestinations(userA?.id ?? '')).toHaveLength(2);
    expect(await runtime.destinationService.listDestinations(userB?.id ?? '')).toHaveLength(2);
  }, 30_000);
});
