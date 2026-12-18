import { Telegraf, Telegram } from 'telegraf';
import type { InlineKeyboardMarkup, Update, UserFromGetMe } from 'telegraf/types';
import { describe, expect, it, vi } from 'vitest';
import { BOT_COMMANDS, createBotService, type BotContext } from '../../src/bot/index.js';
import { createInMemorySessionStore } from '../../src/bot/session/session.store.js';
import {
  buildFlowConfirmCallbackData,
  buildFlowLanguageCallbackData,
  buildMenuCallbackData,
  parseCallbackData,
  parseChannelIdentifier,
} from '../../src/bot/validation/input.schemas.js';
import { parseEnv } from '../../src/config/env.js';
import { createLogger } from '../../src/config/logger.js';
import {
  DestinationStatus,
  SourceStatus,
  UserStatus,
  type Destination,
  type Source,
  type User,
} from '../../src/generated/prisma/client.js';
import type { UpsertUserInput, UserRepository } from '../../src/repositories/user.repository.js';
import type {
  AddDestinationInput,
  DestinationService,
} from '../../src/services/destination/destination.service.js';
import type { SourceService } from '../../src/services/source/source.service.js';
import type { UserDashboardService } from '../../src/services/user/dashboard.service.js';
import { createUserService } from '../../src/services/user/user.service.js';

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 999_111_222,
  is_bot: true,
  first_name: 'Posta Interface Bot',
  username: 'posta_ui_test_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

interface CapturedMessage {
  readonly chatId: number | string;
  readonly text: string;
  readonly replyMarkup?: InlineKeyboardMarkup;
}

function createHarness(
  dashboardOverrides: Partial<UserDashboardService> = {},
  sourceOverrides: Partial<SourceService> = {},
  destinationOverrides: Partial<DestinationService> = {},
) {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
  const env = parseEnv({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/posta',
    REDIS_URL: 'redis://localhost:6379',
    BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
  });

  const usersByTelegramId = new Map<string, User>();
  let userSeq = 1;

  const upsertSpy = vi.fn((input: UpsertUserInput) => {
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
      id: `usr_${userSeq++}`,
      telegramUserId: input.telegramUserId,
      username: input.username ?? null,
      firstName: input.firstName ?? null,
      status: UserStatus.ACTIVE,
      createdAt: now,
      updatedAt: now,
    };
    usersByTelegramId.set(input.telegramUserId, created);
    return Promise.resolve(created);
  });

  const userRepo: UserRepository = {
    upsertByTelegramUserId: upsertSpy,
    findById: vi.fn((userId: string) => {
      const found = [...usersByTelegramId.values()].find((user) => user.id === userId);
      return Promise.resolve(found ? { ...found, settings: null } : null);
    }),
    findByTelegramUserId: vi.fn((telegramUserId: string) => {
      const found = usersByTelegramId.get(telegramUserId);
      return Promise.resolve(found ? { ...found, settings: null } : null);
    }),
    updateStatus: vi.fn(() => Promise.reject(new Error('not used'))),
    upsertSettings: vi.fn(() => Promise.reject(new Error('not used'))),
    getSettings: vi.fn(() => Promise.resolve(null)),
  };

  const dashboardService: UserDashboardService = {
    getActiveSource: vi.fn(() => Promise.resolve(null)),
    listDestinations: vi.fn(() => Promise.resolve([])),
    getLanguageSettings: vi.fn(() => Promise.resolve({ settings: null, destinations: [] })),
    getDistributionStatus: vi.fn(() =>
      Promise.resolve({
        activeSource: null,
        totalDestinations: 0,
        activeDestinations: 0,
        pausedDestinations: 0,
        permissionErrorDestinations: 0,
        recentDeliveriesCount: 0,
        recentDeliveredCount: 0,
        recentFailedCount: 0,
      }),
    ),
    getDeliveryHistory: vi.fn(() => Promise.resolve([])),
    pauseDistribution: vi.fn(() => Promise.resolve({ updatedCount: 0, totalDestinations: 0 })),
    resumeDistribution: vi.fn(() => Promise.resolve({ updatedCount: 0, totalDestinations: 0 })),
    ...dashboardOverrides,
  };

  const sessionStore = createInMemorySessionStore();
  const bot = new Telegraf<BotContext>(env.BOT_TOKEN);
  const sentMessages: CapturedMessage[] = [];
  const answeredCallbacks: Array<{ callbackQueryId: string; text?: string }> = [];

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
      const markup = payload['reply_markup'] as InlineKeyboardMarkup | undefined;
      sentMessages.push({
        chatId: payload['chat_id'] as number | string,
        text: payload['text'] as string,
        ...(markup ? { replyMarkup: markup } : {}),
      });
      return Promise.resolve({
        message_id: sentMessages.length,
        date: Math.floor(Date.now() / 1000),
        chat: { id: payload['chat_id'], type: 'private' },
        text: payload['text'],
      });
    }

    if (method === 'answerCallbackQuery') {
      const text = typeof payload['text'] === 'string' ? payload['text'] : undefined;
      answeredCallbacks.push({
        callbackQueryId: String(payload['callback_query_id']),
        ...(text !== undefined ? { text } : {}),
      });
      return Promise.resolve(true);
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

  const sourceService: SourceService = {
    getCurrentSource: (userId: string) => dashboardService.getActiveSource(userId),
    verifyCandidateSource: vi.fn(async (userId: string, identifier: string) => {
      const existingSource = await dashboardService.getActiveSource(userId);
      return {
        ok: true as const,
        channel: {
          telegramChannelId: '-1001112229999',
          title: `Verified ${identifier}`,
          username: identifier.startsWith('@') ? identifier.slice(1) : null,
          isPrivate: !identifier.startsWith('@'),
          botStatus: 'administrator' as const,
          botCanPostMessages: false,
          verifiedAt: new Date(),
        },
        existingSource,
        isSameAsCurrent: false,
      };
    }),
    connectOrReplaceSource: vi.fn(() =>
      Promise.reject(new Error('not used in interface unit test')),
    ),
    removeCurrentSource: vi.fn(() => Promise.resolve(null)),
    reverifyCurrentSource: vi.fn(() =>
      Promise.reject(new Error('not used in interface unit test')),
    ),
    ...sourceOverrides,
  };

  const destinationService: DestinationService = {
    listDestinations: (userId: string) => dashboardService.listDestinations(userId),
    getDestinationForUser: vi.fn(() =>
      Promise.reject(new Error('not used in interface unit test')),
    ),
    verifyCandidateDestination: vi.fn((_userId: string, identifier: string) =>
      Promise.resolve({
        ok: true as const,
        channel: {
          telegramChannelId: identifier.startsWith('-100') ? identifier : '-1009998887776',
          title: `Destination ${identifier}`,
          username: identifier.startsWith('@') ? identifier.slice(1) : null,
          isPrivate: !identifier.startsWith('@'),
          botStatus: 'administrator' as const,
          botCanPostMessages: true,
          verifiedAt: new Date(),
        },
      }),
    ),
    addVerifiedDestination: vi.fn((input: AddDestinationInput) =>
      Promise.resolve({
        id: 'dest_new_1',
        userId: input.userId,
        telegramChannelId: input.telegramChannelId,
        title: `Destination ${input.telegramChannelId}`,
        username: null,
        targetLanguage: input.targetLanguage,
        status: DestinationStatus.ACTIVE,
        botCanPost: true,
        lastVerifiedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    ),
    changeLanguage: vi.fn(() => Promise.reject(new Error('not used'))),
    pauseDestination: vi.fn(() => Promise.reject(new Error('not used'))),
    resumeDestination: vi.fn(() => Promise.reject(new Error('not used'))),
    removeDestination: vi.fn(() => Promise.reject(new Error('not used'))),
    recheckPermissions: vi.fn(() => Promise.reject(new Error('not used'))),
    ...destinationOverrides,
  };

  const userService = createUserService(userRepo);
  const botService = createBotService({
    env,
    logger,
    userService,
    dashboardService,
    sourceService,
    destinationService,
    sessionStore,
    botInstance: bot,
  });

  return {
    bot,
    botService,
    sessionStore,
    dashboardService,
    usersByTelegramId,
    upsertSpy,
    sentMessages,
    answeredCallbacks,
  };
}

let nextUpdateId = 1000;

function makeTextUpdate(
  userId: number,
  text: string,
  profile: { firstName?: string; username?: string } = {},
): Update {
  const id = nextUpdateId++;
  const firstName = profile.firstName ?? 'Alice';
  const isCommand = text.startsWith('/');
  const commandToken = isCommand ? (text.split(' ')[0] ?? text) : '';

  return {
    update_id: id,
    message: {
      message_id: id,
      date: Math.floor(Date.now() / 1000),
      chat: { id: userId, type: 'private', first_name: firstName },
      from: {
        id: userId,
        is_bot: false,
        first_name: firstName,
        ...(profile.username !== undefined ? { username: profile.username } : {}),
      },
      text,
      ...(isCommand
        ? { entities: [{ offset: 0, length: commandToken.length, type: 'bot_command' }] }
        : {}),
    },
  };
}

function makePhotoUpdate(userId: number): Update {
  const id = nextUpdateId++;
  return {
    update_id: id,
    message: {
      message_id: id,
      date: Math.floor(Date.now() / 1000),
      chat: { id: userId, type: 'private', first_name: 'Alice' },
      from: { id: userId, is_bot: false, first_name: 'Alice', username: 'alice' },
      photo: [{ file_id: 'file_1', file_unique_id: 'uniq_1', width: 100, height: 100 }],
    },
  };
}

function makeCallbackUpdate(
  userId: number,
  data: string,
  profile: { firstName?: string; username?: string } = {},
): Update {
  const id = nextUpdateId++;
  const firstName = profile.firstName ?? 'Alice';

  return {
    update_id: id,
    callback_query: {
      id: `cb_${id}`,
      from: {
        id: userId,
        is_bot: false,
        first_name: firstName,
        ...(profile.username !== undefined ? { username: profile.username } : {}),
      },
      chat_instance: `inst_${userId}`,
      data,
      message: {
        message_id: id,
        date: Math.floor(Date.now() / 1000),
        chat: { id: userId, type: 'private', first_name: firstName },
        text: 'Menu',
      },
    },
  };
}

describe('Phase 6: User registration, validation & Telegram bot interface', () => {
  it('validates channel identifiers and compact callback payloads', () => {
    expect(parseChannelIdentifier('@valid_channel_1')).toEqual({
      ok: true,
      channel: {
        rawInput: '@valid_channel_1',
        kind: 'username',
        normalizedValue: '@valid_channel_1',
      },
    });
    expect(parseChannelIdentifier('https://t.me/news_source_2026/')).toEqual({
      ok: true,
      channel: {
        rawInput: 'https://t.me/news_source_2026/',
        kind: 'username',
        normalizedValue: '@news_source_2026',
      },
    });
    expect(parseChannelIdentifier('-1001234567890')).toEqual({
      ok: true,
      channel: {
        rawInput: '-1001234567890',
        kind: 'channel_id',
        normalizedValue: '-1001234567890',
      },
    });
    expect(parseChannelIdentifier('-123456789')).toEqual({
      ok: true,
      channel: {
        rawInput: '-123456789',
        kind: 'channel_id',
        normalizedValue: '-123456789',
      },
    });

    expect(parseChannelIdentifier('ab').ok).toBe(false);
    expect(parseChannelIdentifier('12345').ok).toBe(false);
    expect(parseChannelIdentifier('-10012').ok).toBe(false);
    expect(parseChannelIdentifier('@bad').ok).toBe(false);
    expect(parseChannelIdentifier('https://t.me/+AbCdEf123').ok).toBe(false);
    expect(parseChannelIdentifier('https://t.me/c/1234567890/42').ok).toBe(false);

    expect(parseCallbackData(buildMenuCallbackData('status'))).toEqual({
      type: 'menu',
      action: 'status',
    });
    expect(parseCallbackData(buildFlowLanguageCallbackData('a1b2c3d4', 'fr'))).toEqual({
      type: 'flow_language',
      flowId: 'a1b2c3d4',
      languageCode: 'fr',
    });
    expect(parseCallbackData(buildFlowConfirmCallbackData('a1b2c3d4', 'yes'))).toEqual({
      type: 'flow_confirm',
      flowId: 'a1b2c3d4',
      decision: 'yes',
    });
    expect(parseCallbackData('forged:payload:attempt')).toBeNull();
  });

  it('registers new users, skips redundant writes on existing login, and updates changed usernames without duplicates', async () => {
    const { bot, botService, usersByTelegramId, upsertSpy, sentMessages } = createHarness();
    await botService.start();

    try {
      // 1. New user registration
      await bot.handleUpdate(
        makeTextUpdate(601_001, '/start', { firstName: 'Alice', username: 'alice_v1' }),
      );
      expect(usersByTelegramId.size).toBe(1);
      expect(upsertSpy).toHaveBeenCalledTimes(1);
      expect(usersByTelegramId.get('601001')?.username).toBe('alice_v1');
      expect(sentMessages[0]?.text).toContain('account has been created');

      // 2. Existing user login with identical profile skips unnecessary DB write
      await bot.handleUpdate(
        makeTextUpdate(601_001, '/menu', { firstName: 'Alice', username: 'alice_v1' }),
      );
      expect(usersByTelegramId.size).toBe(1);
      expect(upsertSpy).toHaveBeenCalledTimes(1);

      // 3. Same Telegram ID changes username -> profile updated in place, still 1 user
      await bot.handleUpdate(
        makeTextUpdate(601_001, '/start', { firstName: 'Alice', username: 'alice_renamed' }),
      );
      expect(usersByTelegramId.size).toBe(1);
      expect(upsertSpy).toHaveBeenCalledTimes(2);
      expect(usersByTelegramId.get('601001')?.username).toBe('alice_renamed');
      expect(sentMessages[2]?.text).toContain('configuration workspace is ready');
    } finally {
      await botService.stop();
    }
  });

  it('renders all 10 main menu buttons, handles all 10 commands, and acknowledges every callback query', async () => {
    const { bot, botService, sentMessages, answeredCallbacks } = createHarness();
    await botService.start();

    try {
      expect(BOT_COMMANDS).toHaveLength(15);

      await bot.handleUpdate(makeTextUpdate(601_002, '/menu'));
      const menuMessage = sentMessages[0];
      const buttonLabels =
        menuMessage?.replyMarkup?.inline_keyboard.flat().map((btn) => btn.text) ?? [];

      expect(buttonLabels).toEqual([
        'My Account',
        'Credit Balance',
        'Purchase Lifetime Access',
        'Buy Credits',
        'Source Channel',
        'Destination Channels',
        'Distribution Settings',
        'Delivery History',
        'Payment History',
        'Credit Transaction History',
        'Help and Support',
      ]);

      // Exercise remaining commands
      for (const command of [
        '/source',
        '/destinations',
        '/status',
        '/stats',
        '/history',
        '/pause',
        '/resume',
        '/help',
        '/cancel',
      ]) {
        await bot.handleUpdate(makeTextUpdate(601_002, command));
      }

      // Exercise menu callbacks and confirm every callback query is acknowledged
      const callbackActions = [
        'manage_src',
        'my_dsts',
        'langs',
        'status',
        'stats',
        'history',
        'help',
      ] as const;
      for (const action of callbackActions) {
        await bot.handleUpdate(makeCallbackUpdate(601_002, buildMenuCallbackData(action)));
      }

      // Invalid callback data is still acknowledged gracefully
      await bot.handleUpdate(makeCallbackUpdate(601_002, 'unknown:action'));

      expect(answeredCallbacks).toHaveLength(callbackActions.length + 1);
      expect(sentMessages.at(-1)?.text).toContain('not recognized');
    } finally {
      await botService.stop();
    }
  });

  it('guides destination conversation flow with input validation, language picker, confirmation, and duplicate notice', async () => {
    const existingDest: Destination = {
      id: 'dest_1',
      userId: 'usr_1',
      telegramChannelId: '-1005556667778',
      title: 'Existing French',
      username: 'existing_fr',
      targetLanguage: 'fr',
      status: DestinationStatus.ACTIVE,
      botCanPost: true,
      lastVerifiedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const { bot, botService, sessionStore, sentMessages, answeredCallbacks } = createHarness({
      listDestinations: vi.fn(() => Promise.resolve([existingDest])),
    });
    await botService.start();

    try {
      // Start Add Destination flow via menu button
      await bot.handleUpdate(makeCallbackUpdate(601_003, buildMenuCallbackData('add_dst')));
      expect(sentMessages.at(-1)?.text).toContain('Add Destination Channel — Step 1 of 3');

      // Invalid channel input keeps flow alive and displays clear validation message
      await bot.handleUpdate(makeTextUpdate(601_003, 'not-a-valid-channel'));
      expect(sentMessages.at(-1)?.text).toContain('Invalid channel information');

      // Unexpected non-text message (photo) handled safely
      await bot.handleUpdate(makePhotoUpdate(601_003));
      expect(sentMessages.at(-1)?.text).toContain('Please send a channel @username');

      // Valid channel ID moves to language selection step
      await bot.handleUpdate(makeTextUpdate(601_003, '-1009998887776'));
      expect(sentMessages.at(-1)?.text).toContain('Step 2 of 3 (Select Target Language)');

      const sessionAfterChannel = await sessionStore.get('601003');
      expect(sessionAfterChannel?.step).toBe('add_destination:awaiting_language');
      const flowId = sessionAfterChannel?.flowId ?? '';

      // Invalid language text keeps language step active
      await bot.handleUpdate(makeTextUpdate(601_003, 'klingon'));
      expect(sentMessages.at(-1)?.text).toContain('Unsupported language code');

      // Select language via inline keyboard button
      await bot.handleUpdate(
        makeCallbackUpdate(601_003, buildFlowLanguageCallbackData(flowId, 'es')),
      );
      expect(sentMessages.at(-1)?.text).toContain('Step 3 of 3 (Confirm)');
      expect(sentMessages.at(-1)?.text).toContain('Spanish (es)');

      // Confirm destination save
      await bot.handleUpdate(
        makeCallbackUpdate(601_003, buildFlowConfirmCallbackData(flowId, 'yes')),
      );
      expect(sentMessages.at(-1)?.text).toContain('Destination Channel Added Successfully');
      expect(await sessionStore.get('601003')).toBeNull();

      // Re-clicking stale confirm button after completion is rejected cleanly
      await bot.handleUpdate(
        makeCallbackUpdate(601_003, buildFlowConfirmCallbackData(flowId, 'yes')),
      );
      expect(sentMessages.at(-1)?.text).toContain('expired or is no longer active');
      expect(answeredCallbacks.length).toBeGreaterThanOrEqual(4);
    } finally {
      await botService.stop();
    }
  });

  it('supports conversation cancellation via /cancel and isolates conversation states across users', async () => {
    const activeSourceForA: Source = {
      id: 'src_a',
      userId: 'usr_1',
      activeOwnerUserId: 'usr_1',
      telegramChannelId: '-1001112223334',
      title: 'Alice Source',
      username: 'alice_source',
      status: SourceStatus.ACTIVE,
      verifiedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const { bot, botService, sessionStore, sentMessages } = createHarness({
      getActiveSource: vi.fn((userId: string) =>
        Promise.resolve(userId === 'usr_1' ? activeSourceForA : null),
      ),
    });
    await botService.start();

    try {
      // User A starts Connect Source flow and enters a valid channel
      await bot.handleUpdate(
        makeCallbackUpdate(601_010, buildMenuCallbackData('connect_src'), { firstName: 'Alice' }),
      );
      expect(sentMessages.at(-1)?.text).toContain('Existing Configuration Notice');

      await bot.handleUpdate(makeTextUpdate(601_010, '@new_source_chan', { firstName: 'Alice' }));
      const sessionA = await sessionStore.get('601010');
      expect(sessionA?.step).toBe('connect_source:awaiting_confirmation');
      const flowIdA = sessionA?.flowId ?? '';

      // User B starts a completely independent flow — must NOT overwrite or see User A's session
      await bot.handleUpdate(
        makeCallbackUpdate(601_020, buildMenuCallbackData('add_dst'), { firstName: 'Bob' }),
      );
      const sessionB = await sessionStore.get('601020');
      expect(sessionB?.step).toBe('add_destination:awaiting_channel');
      expect((await sessionStore.get('601010'))?.flowId).toBe(flowIdA);

      // User B attempts to forge/confirm User A's flowId -> rejected as stale/unauthorized!
      await bot.handleUpdate(
        makeCallbackUpdate(601_020, buildFlowConfirmCallbackData(flowIdA, 'yes'), {
          firstName: 'Bob',
        }),
      );
      expect(sentMessages.at(-1)?.text).toContain('expired or is no longer active');
      // User A's session must remain intact
      expect((await sessionStore.get('601010'))?.flowId).toBe(flowIdA);

      // User A cancels cleanly via /cancel
      await bot.handleUpdate(makeTextUpdate(601_010, '/cancel', { firstName: 'Alice' }));
      expect(await sessionStore.get('601010')).toBeNull();
      expect(sentMessages.at(-1)?.text).toContain('Operation cancelled');

      // User B's session is still unaffected by User A's /cancel
      expect((await sessionStore.get('601020'))?.step).toBe('add_destination:awaiting_channel');
    } finally {
      await botService.stop();
    }
  });

  it('requires confirmation before pausing or resuming active destinations via dashboard service', async () => {
    const pauseSpy = vi.fn(() => Promise.resolve({ updatedCount: 2, totalDestinations: 2 }));

    const { bot, botService, sessionStore, sentMessages } = createHarness({
      getDistributionStatus: vi.fn(() =>
        Promise.resolve({
          activeSource: null,
          totalDestinations: 2,
          activeDestinations: 2,
          pausedDestinations: 0,
          permissionErrorDestinations: 0,
          recentDeliveriesCount: 0,
          recentDeliveredCount: 0,
          recentFailedCount: 0,
        }),
      ),
      pauseDistribution: pauseSpy,
    });
    await botService.start();

    try {
      await bot.handleUpdate(makeTextUpdate(601_030, '/pause'));
      expect(pauseSpy).not.toHaveBeenCalled();
      expect(sentMessages.at(-1)?.text).toContain('Pause Distribution — Confirm');

      const session = await sessionStore.get('601030');
      expect(session?.step).toBe('pause_distribution:awaiting_confirmation');

      await bot.handleUpdate(
        makeCallbackUpdate(601_030, buildFlowConfirmCallbackData(session?.flowId ?? '', 'yes')),
      );
      expect(pauseSpy).toHaveBeenCalledTimes(1);
      expect(sentMessages.at(-1)?.text).toContain('Distribution paused for 2 destination channels');
    } finally {
      await botService.stop();
    }
  });
});
