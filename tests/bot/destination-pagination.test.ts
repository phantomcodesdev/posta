import { Telegraf, Telegram } from 'telegraf';
import type { InlineKeyboardMarkup, Update, UserFromGetMe } from 'telegraf/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBotService, type BotContext } from '../../src/bot/index.js';
import {
  buildDestinationDetailKeyboard,
  buildDestinationsListKeyboard,
  buildLanguageSettingsKeyboard,
} from '../../src/bot/keyboards/index.js';
import {
  buildDestinationsOverviewMessage,
  buildLanguageSettingsMessage,
} from '../../src/bot/messages.js';
import { createInMemorySessionStore } from '../../src/bot/session/session.store.js';
import {
  buildDestinationCallbackData,
  buildDestinationsPageCallbackData,
  buildFlowConfirmCallbackData,
  buildLanguageSettingsPageCallbackData,
  buildMenuCallbackData,
  parseCallbackData,
} from '../../src/bot/validation/input.schemas.js';
import { parseEnv } from '../../src/config/env.js';
import { createLogger } from '../../src/config/logger.js';
import {
  DestinationStatus,
  UserStatus,
  type Destination,
  type PrismaClient,
  type User,
} from '../../src/generated/prisma/client.js';
import {
  DEFAULT_DESTINATIONS_PAGE_SIZE,
  createDestinationRepository,
  paginateDestinationList,
  type DestinationListPageQuery,
} from '../../src/repositories/destination.repository.js';
import type { UpsertUserInput, UserRepository } from '../../src/repositories/user.repository.js';
import type { DestinationService } from '../../src/services/destination/destination.service.js';
import type { UserDashboardService } from '../../src/services/user/dashboard.service.js';
import { createUserService } from '../../src/services/user/user.service.js';
import { NotFoundError } from '../../src/utils/errors.js';

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 999_222_333,
  is_bot: true,
  first_name: 'Posta Pagination Bot',
  username: 'posta_pagination_test_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

interface CapturedMessage {
  readonly chatId: number | string;
  readonly text: string;
  readonly replyMarkup?: InlineKeyboardMarkup;
}

function makeDestinations(
  count: number,
  options?: { readonly longTitles?: boolean },
): Destination[] {
  const langs = ['es', 'fr', 'de', 'pt-br', 'ar', 'ja', 'ko', 'it', 'tr', 'zh'];
  const baseTime = new Date('2026-11-01T00:00:00.000Z').getTime();

  return Array.from({ length: count }, (_, idx) => {
    const num = idx + 1;
    const padded = String(num).padStart(3, '0');
    const title = options?.longTitles
      ? `Destination Channel ${padded} ${'LongTitleSegment '.repeat(7)}End`.slice(0, 128)
      : `Channel ${padded}`;
    const createdAt = new Date(baseTime + idx * 1_000);
    return {
      id: `dst_test_${padded}`,
      userId: 'usr_1',
      telegramChannelId: `-1002000000${padded}`,
      title,
      username: idx % 2 === 0 ? `channel_${padded}` : null,
      targetLanguage: langs[idx % langs.length] ?? 'es',
      status: idx % 7 === 0 ? DestinationStatus.PAUSED : DestinationStatus.ACTIVE,
      botCanPost: true,
      lastVerifiedAt: createdAt,
      createdAt,
      updatedAt: createdAt,
    };
  });
}

function extractCallbackButtons(
  markup: InlineKeyboardMarkup | undefined,
): Array<{ text: string; data: string }> {
  if (!markup) {
    return [];
  }
  const out: Array<{ text: string; data: string }> = [];
  for (const row of markup.inline_keyboard) {
    for (const button of row) {
      if ('callback_data' in button) {
        out.push({ text: button.text, data: button.callback_data });
      }
    }
  }
  return out;
}

let nextUpdateId = 80_000;

function makeCommandUpdate(userId: number, command: string): Update {
  const id = nextUpdateId++;
  return {
    update_id: id,
    message: {
      message_id: id,
      date: Math.floor(Date.now() / 1000),
      chat: { id: userId, type: 'private', first_name: 'Alice' },
      from: { id: userId, is_bot: false, first_name: 'Alice', username: 'alice' },
      text: command,
      entities: [{ offset: 0, length: command.length, type: 'bot_command' }],
    },
  };
}

function makeCallbackUpdate(userId: number, data: string): Update {
  const id = nextUpdateId++;
  return {
    update_id: id,
    callback_query: {
      id: `cb_pg_${id}`,
      from: { id: userId, is_bot: false, first_name: 'Alice', username: 'alice' },
      chat_instance: `ci_${userId}`,
      data,
      message: {
        message_id: id,
        date: Math.floor(Date.now() / 1000),
        chat: { id: userId, type: 'private', first_name: 'Alice' },
        text: 'Menu',
      },
    },
  };
}

function createPaginationBotHarness(initialDestinations: Destination[]) {
  const destinations = [...initialDestinations];
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
  const env = parseEnv({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/posta',
    REDIS_URL: 'redis://localhost:6379',
    BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
  });

  const usersByTelegramId = new Map<string, User>();
  const userRepo: UserRepository = {
    upsertByTelegramUserId: vi.fn((input: UpsertUserInput) => {
      const existing = usersByTelegramId.get(input.telegramUserId);
      if (existing) {
        return Promise.resolve(existing);
      }
      const now = new Date();
      const created: User = {
        id: 'usr_1',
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
    findById: vi.fn((userId: string) => {
      const found = [...usersByTelegramId.values()].find((u) => u.id === userId);
      return Promise.resolve(found ? { ...found, settings: null } : null);
    }),
    findByTelegramUserId: vi.fn((tgId: string) => {
      const found = usersByTelegramId.get(tgId);
      return Promise.resolve(found ? { ...found, settings: null } : null);
    }),
    updateStatus: vi.fn(() => Promise.reject(new Error('not used'))),
    upsertSettings: vi.fn(() => Promise.reject(new Error('not used'))),
    getSettings: vi.fn(() => Promise.resolve(null)),
  };

  const dashboardService: UserDashboardService = {
    getActiveSource: vi.fn(() => Promise.resolve(null)),
    listDestinations: vi.fn(() => Promise.resolve([...destinations])),
    listDestinationsPage: vi.fn((_userId: string, query?: DestinationListPageQuery) =>
      Promise.resolve(paginateDestinationList(destinations, query)),
    ),
    getLanguageSettings: vi.fn(() =>
      Promise.resolve({ settings: null, destinations: [...destinations] }),
    ),
    getLanguageSettingsPage: vi.fn((_userId: string, query?: DestinationListPageQuery) =>
      Promise.resolve({
        settings: null,
        destinations: paginateDestinationList(destinations, query),
      }),
    ),
    getDistributionStatus: vi.fn(() =>
      Promise.resolve({
        activeSource: null,
        totalDestinations: destinations.length,
        activeDestinations: destinations.filter((d) => d.status === DestinationStatus.ACTIVE)
          .length,
        pausedDestinations: destinations.filter((d) => d.status === DestinationStatus.PAUSED)
          .length,
        permissionErrorDestinations: 0,
        recentDeliveriesCount: 0,
        recentDeliveredCount: 0,
        recentFailedCount: 0,
      }),
    ),
    getDeliveryHistory: vi.fn(() => Promise.resolve([])),
    pauseDistribution: vi.fn(() => Promise.resolve({ updatedCount: 0, totalDestinations: 0 })),
    resumeDistribution: vi.fn(() => Promise.resolve({ updatedCount: 0, totalDestinations: 0 })),
  };

  const destinationService: DestinationService = {
    listDestinations: vi.fn(() => Promise.resolve([...destinations])),
    listDestinationsPage: vi.fn((_userId: string, query?: DestinationListPageQuery) =>
      Promise.resolve(paginateDestinationList(destinations, query)),
    ),
    getDestinationForUser: vi.fn((destinationId: string) => {
      const found = destinations.find((d) => d.id === destinationId);
      if (!found) {
        return Promise.reject(new NotFoundError('Destination not found', 'DESTINATION_NOT_FOUND'));
      }
      return Promise.resolve(found);
    }),
    verifyCandidateDestination: vi.fn(() => Promise.reject(new Error('not used'))),
    addVerifiedDestination: vi.fn(() => Promise.reject(new Error('not used'))),
    changeLanguage: vi.fn((destinationId: string, _userId: string, targetLanguage: string) => {
      const idx = destinations.findIndex((d) => d.id === destinationId);
      if (idx === -1) {
        return Promise.reject(new NotFoundError('Destination not found', 'DESTINATION_NOT_FOUND'));
      }
      const existing = destinations[idx];
      if (!existing) {
        return Promise.reject(new NotFoundError('Destination not found', 'DESTINATION_NOT_FOUND'));
      }
      const updated: Destination = { ...existing, targetLanguage };
      destinations[idx] = updated;
      return Promise.resolve(updated);
    }),
    pauseDestination: vi.fn((destinationId: string) => {
      const idx = destinations.findIndex((d) => d.id === destinationId);
      if (idx === -1 || !destinations[idx]) {
        return Promise.reject(new NotFoundError('Destination not found', 'DESTINATION_NOT_FOUND'));
      }
      const updated: Destination = { ...destinations[idx], status: DestinationStatus.PAUSED };
      destinations[idx] = updated;
      return Promise.resolve(updated);
    }),
    resumeDestination: vi.fn(() => Promise.reject(new Error('not used'))),
    removeDestination: vi.fn((destinationId: string) => {
      const idx = destinations.findIndex((d) => d.id === destinationId);
      if (idx === -1) {
        return Promise.reject(new NotFoundError('Destination not found', 'DESTINATION_NOT_FOUND'));
      }
      const [removed] = destinations.splice(idx, 1);
      if (!removed) {
        return Promise.reject(new NotFoundError('Destination not found', 'DESTINATION_NOT_FOUND'));
      }
      return Promise.resolve(removed);
    }),
    recheckPermissions: vi.fn(() => Promise.reject(new Error('not used'))),
  };

  const sessionStore = createInMemorySessionStore();
  const bot = new Telegraf<BotContext>(env.BOT_TOKEN);
  const sentMessages: CapturedMessage[] = [];

  vi.spyOn(bot.telegram, 'getMe').mockResolvedValue(MOCK_BOT_INFO);
  vi.spyOn(bot.telegram, 'deleteWebhook').mockResolvedValue(true);
  vi.spyOn(Telegram.prototype, 'callApi').mockImplementation(((
    method: string,
    payload: Record<string, unknown>,
  ) => {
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
    return Promise.resolve(true);
  }) as typeof Telegram.prototype.callApi);

  const userService = createUserService(userRepo);
  const botService = createBotService({
    env,
    logger,
    userService,
    dashboardService,
    destinationService,
    sessionStore,
    botInstance: bot,
  });

  return {
    bot,
    botService,
    sessionStore,
    sentMessages,
    destinations,
    dashboardService,
    destinationService,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Destination & language settings pagination', () => {
  it('encodes, parses, and validates pagination and returnPage callbacks within Telegram 64-byte limits', () => {
    expect(buildDestinationsPageCallbackData(1)).toBe('ds:1');
    expect(buildDestinationsPageCallbackData(20)).toBe('ds:20');
    expect(buildDestinationsPageCallbackData(0)).toBe('ds:1');
    expect(buildDestinationsPageCallbackData(-5)).toBe('ds:1');
    expect(buildDestinationsPageCallbackData(50_000)).toBe('ds:9999');

    expect(buildLanguageSettingsPageCallbackData(1)).toBe('lg:1');
    expect(buildLanguageSettingsPageCallbackData(15)).toBe('lg:15');
    expect(buildLanguageSettingsPageCallbackData(0)).toBe('lg:1');

    expect(parseCallbackData('ds:7')).toEqual({ type: 'destinations_page', page: 7 });
    expect(parseCallbackData('lg:3')).toEqual({ type: 'language_settings_page', page: 3 });

    // Backward-compatible 2-part format when returnPage is omitted or 1
    expect(buildDestinationCallbackData('view', 'dst_test_001')).toBe('dv:dst_test_001');
    expect(buildDestinationCallbackData('view', 'dst_test_001', 1)).toBe('dv:dst_test_001');
    expect(parseCallbackData('dv:dst_test_001')).toEqual({
      type: 'destination',
      action: 'view',
      destinationId: 'dst_test_001',
    });

    // 3-part format when returnPage > 1
    const withPage = buildDestinationCallbackData('view', 'dst_test_115', 12);
    expect(withPage).toBe('dv:dst_test_115:12');
    expect(Buffer.byteLength(withPage, 'utf8')).toBeLessThanOrEqual(64);
    expect(parseCallbackData(withPage)).toEqual({
      type: 'destination',
      action: 'view',
      destinationId: 'dst_test_115',
      returnPage: 12,
    });

    // Rejects malformed / out-of-range payloads
    expect(parseCallbackData('ds:0')).toBeNull();
    expect(parseCallbackData('ds:-2')).toBeNull();
    expect(parseCallbackData('ds:abc')).toBeNull();
    expect(parseCallbackData('ds:10000')).toBeNull();
    expect(parseCallbackData('ds:1:2')).toBeNull();
    expect(parseCallbackData('lg:0')).toBeNull();
    expect(parseCallbackData('lg:abc')).toBeNull();
    expect(parseCallbackData('dv:dst_test_001:0')).toBeNull();
    expect(parseCallbackData('dv:dst_test_001:bad')).toBeNull();
    expect(parseCallbackData('dv:dst_test_001:1:extra')).toBeNull();
  });

  it('paginates lists cleanly, clamps out-of-range pages, and queries DB via skip/take', async () => {
    const empty = paginateDestinationList([], { page: 5 });
    expect(empty).toEqual({
      items: [],
      totalCount: 0,
      page: 1,
      pageSize: DEFAULT_DESTINATIONS_PAGE_SIZE,
      totalPages: 1,
      hasPreviousPage: false,
      hasNextPage: false,
    });

    const list200 = makeDestinations(200);
    const page1 = paginateDestinationList(list200, { page: 1 });
    expect(page1.items).toHaveLength(10);
    expect(page1.totalCount).toBe(200);
    expect(page1.totalPages).toBe(20);
    expect(page1.hasPreviousPage).toBe(false);
    expect(page1.hasNextPage).toBe(true);

    const clampedHigh = paginateDestinationList(list200, { page: 999 });
    expect(clampedHigh.page).toBe(20);
    expect(clampedHigh.items[0]?.id).toBe('dst_test_191');
    expect(clampedHigh.items[9]?.id).toBe('dst_test_200');
    expect(clampedHigh.hasPreviousPage).toBe(true);
    expect(clampedHigh.hasNextPage).toBe(false);

    // Repository uses Prisma count + findMany(skip, take)
    const countSpy = vi.fn(() => Promise.resolve(200));
    const findManySpy = vi.fn(() => Promise.resolve(list200.slice(20, 30)));
    const mockPrisma = {
      destination: {
        count: countSpy,
        findMany: findManySpy,
      },
    } as unknown as PrismaClient;

    const repo = createDestinationRepository(mockPrisma);
    const dbPage = await repo.listPageByUserId?.('usr_1', { page: 3, pageSize: 10 });
    expect(dbPage?.page).toBe(3);
    expect(dbPage?.totalPages).toBe(20);
    expect(dbPage?.items).toHaveLength(10);
    expect(countSpy).toHaveBeenCalledWith({ where: { userId: 'usr_1' } });
    expect(findManySpy).toHaveBeenCalledWith({
      where: { userId: 'usr_1' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      skip: 20,
      take: 10,
    });
  });

  it('bounds message length (< 4096 chars) and keyboard buttons (<= 16) for 200 destinations with long titles', async () => {
    const destinations200 = makeDestinations(200, { longTitles: true });

    // Even passing a raw 200-item array directly to builders stays bounded to 1 page
    const rawMsg = buildDestinationsOverviewMessage(destinations200);
    const rawKb = buildDestinationsListKeyboard(destinations200);
    expect(rawMsg.length).toBeLessThan(4096);
    expect(rawMsg).toContain('Page 1 of 20 (200 total)');
    expect(extractCallbackButtons(rawKb.reply_markup).length).toBeLessThanOrEqual(16);

    const rawLangMsg = buildLanguageSettingsMessage({
      settings: null,
      destinations: destinations200,
    });
    const rawLangKb = buildLanguageSettingsKeyboard(destinations200);
    expect(rawLangMsg.length).toBeLessThan(4096);
    expect(rawLangMsg).toContain('Page 1 of 20, 200 total');
    expect(extractCallbackButtons(rawLangKb.reply_markup).length).toBeLessThanOrEqual(16);

    const h = createPaginationBotHarness(destinations200);

    // Check /destinations page 1, page 10 (middle), page 20 (last), and out-of-range page 500
    await h.bot.handleUpdate(makeCommandUpdate(701_100, '/destinations'));
    const p1Msg = h.sentMessages.at(-1);
    expect(p1Msg?.text.length).toBeLessThan(4096);
    expect(p1Msg?.text).toContain('My Destination Channels — Page 1 of 20 (200 total)');
    expect(p1Msg?.text).toContain('1. Destination Channel 001');
    expect(p1Msg?.text).toContain('10. Destination Channel 010');
    expect(p1Msg?.text).not.toContain('11. Destination Channel 011');
    const p1Buttons = extractCallbackButtons(p1Msg?.replyMarkup);
    expect(p1Buttons.length).toBeLessThanOrEqual(16);
    expect(p1Buttons.every((b) => Buffer.byteLength(b.data, 'utf8') <= 64)).toBe(true);
    expect(p1Buttons.some((b) => b.data === 'ds:2' && b.text === 'Next »')).toBe(true);
    expect(p1Buttons.some((b) => b.data === 'ds:20' && b.text === 'Last (Page 20) »')).toBe(true);
    expect(p1Buttons.some((b) => b.text === '« Previous')).toBe(false);

    // Middle page 10
    await h.bot.handleUpdate(makeCallbackUpdate(701_100, buildDestinationsPageCallbackData(10)));
    const p10Msg = h.sentMessages.at(-1);
    expect(p10Msg?.text.length).toBeLessThan(4096);
    expect(p10Msg?.text).toContain('Page 10 of 20 (200 total)');
    expect(p10Msg?.text).toContain('91. Destination Channel 091');
    expect(p10Msg?.text).toContain('100. Destination Channel 100');
    const p10Buttons = extractCallbackButtons(p10Msg?.replyMarkup);
    expect(p10Buttons.length).toBeLessThanOrEqual(16);
    expect(p10Buttons.some((b) => b.data === 'ds:9' && b.text === '« Previous')).toBe(true);
    expect(p10Buttons.some((b) => b.data === 'ds:11' && b.text === 'Next »')).toBe(true);
    expect(p10Buttons.some((b) => b.data === 'ds:1' && b.text === '« First (Page 1)')).toBe(true);
    expect(p10Buttons.some((b) => b.data === 'ds:20' && b.text === 'Last (Page 20) »')).toBe(true);

    // Out-of-range page 500 clamps cleanly to page 20
    await h.bot.handleUpdate(makeCallbackUpdate(701_100, buildDestinationsPageCallbackData(500)));
    const p20Msg = h.sentMessages.at(-1);
    expect(p20Msg?.text.length).toBeLessThan(4096);
    expect(p20Msg?.text).toContain('Page 20 of 20 (200 total)');
    expect(p20Msg?.text).toContain('191. Destination Channel 191');
    expect(p20Msg?.text).toContain('200. Destination Channel 200');
    const p20Buttons = extractCallbackButtons(p20Msg?.replyMarkup);
    expect(p20Buttons.some((b) => b.data === 'ds:19' && b.text === '« Previous')).toBe(true);
    expect(p20Buttons.some((b) => b.data === 'ds:1' && b.text === '« First (Page 1)')).toBe(true);
    expect(p20Buttons.some((b) => b.text === 'Next »')).toBe(false);

    // Language settings pagination across 200 destinations
    await h.bot.handleUpdate(makeCallbackUpdate(701_100, buildMenuCallbackData('langs')));
    const langP1 = h.sentMessages.at(-1);
    expect(langP1?.text.length).toBeLessThan(4096);
    expect(langP1?.text).toContain('Per-destination target languages (Page 1 of 20, 200 total):');
    const langP1Buttons = extractCallbackButtons(langP1?.replyMarkup);
    expect(langP1Buttons.length).toBeLessThanOrEqual(16);
    expect(langP1Buttons.some((b) => b.data === 'lg:2' && b.text === 'Next »')).toBe(true);
    expect(langP1Buttons.some((b) => b.data === 'lg:20' && b.text === 'Last (Page 20) »')).toBe(
      true,
    );

    await h.bot.handleUpdate(
      makeCallbackUpdate(701_100, buildLanguageSettingsPageCallbackData(15)),
    );
    const langP15 = h.sentMessages.at(-1);
    expect(langP15?.text.length).toBeLessThan(4096);
    expect(langP15?.text).toContain('Per-destination target languages (Page 15 of 20, 200 total):');
    expect(langP15?.text).toContain('141. Destination Channel 141');
    expect(langP15?.text).toContain('150. Destination Channel 150');
    const langP15Buttons = extractCallbackButtons(langP15?.replyMarkup);
    expect(langP15Buttons.length).toBeLessThanOrEqual(16);
    expect(langP15Buttons.some((b) => b.data === 'lg:14' && b.text === '« Previous')).toBe(true);
    expect(langP15Buttons.some((b) => b.data === 'lg:16' && b.text === 'Next »')).toBe(true);
  });

  it('preserves returnPage through destination view/pause/remove and clamps after removing the last item on the last page', async () => {
    const destinations21 = makeDestinations(21);
    const h = createPaginationBotHarness(destinations21);

    // Go to page 3 (has only 1 item: #21)
    await h.bot.handleUpdate(makeCallbackUpdate(701_200, buildDestinationsPageCallbackData(3)));
    const p3 = h.sentMessages.at(-1);
    expect(p3?.text).toContain('Page 3 of 3 (21 total)');
    expect(p3?.text).toContain('21. Channel 021');
    const p3Buttons = extractCallbackButtons(p3?.replyMarkup);
    const viewBtn = p3Buttons.find((b) => b.data.startsWith('dv:'));
    expect(viewBtn?.data).toBe('dv:dst_test_021:3');

    // View destination #21 -> back button returns to page 3 (ds:3)
    await h.bot.handleUpdate(makeCallbackUpdate(701_200, viewBtn?.data ?? ''));
    const detailMsg = h.sentMessages.at(-1);
    const detailButtons = extractCallbackButtons(detailMsg?.replyMarkup);
    expect(detailButtons.some((b) => b.data === 'ds:3' && b.text === '« My Destinations')).toBe(
      true,
    );
    expect(detailButtons.some((b) => b.data === 'dx:dst_test_021:3')).toBe(true);

    // Pause destination #21 -> still keeps returnPage 3 on detail keyboard
    await h.bot.handleUpdate(
      makeCallbackUpdate(701_200, buildDestinationCallbackData('pause', 'dst_test_021', 3)),
    );
    const pausedButtons = extractCallbackButtons(h.sentMessages.at(-1)?.replyMarkup);
    expect(pausedButtons.some((b) => b.data === 'ds:3' && b.text === '« My Destinations')).toBe(
      true,
    );

    // Verify page 1 detail keyboard uses m:my_dsts cleanly
    const p1DetailKb = buildDestinationDetailKeyboard(destinations21[0] as Destination, 1);
    expect(
      extractCallbackButtons(p1DetailKb.reply_markup).some((b) => b.data === 'm:my_dsts'),
    ).toBe(true);

    // Start remove flow for destination #21 from page 3
    await h.bot.handleUpdate(
      makeCallbackUpdate(701_200, buildDestinationCallbackData('remove', 'dst_test_021', 3)),
    );
    const session = await h.sessionStore.get('701200');
    expect(session?.step).toBe('remove_destination:awaiting_confirmation');
    if (session?.step === 'remove_destination:awaiting_confirmation') {
      expect(session.returnPage).toBe(3);
    }

    // Confirm removal -> 20 destinations remain (2 pages), so keyboard clamps to page 2 (10 items + nav + footer)
    await h.bot.handleUpdate(
      makeCallbackUpdate(701_200, buildFlowConfirmCallbackData(session?.flowId ?? '', 'yes')),
    );
    const afterRemove = h.sentMessages.at(-1);
    expect(afterRemove?.text).toContain('Destination Channel Removed');
    const afterRemoveButtons = extractCallbackButtons(afterRemove?.replyMarkup);
    expect(afterRemoveButtons.length).toBeLessThanOrEqual(16);
    // Clamped to page 2 -> shows items 11..20 and "« Previous" pointing to ds:1
    expect(afterRemoveButtons.some((b) => b.data === 'dv:dst_test_011:2')).toBe(true);
    expect(afterRemoveButtons.some((b) => b.data === 'dv:dst_test_020:2')).toBe(true);
    expect(afterRemoveButtons.some((b) => b.data === 'ds:1' && b.text === '« Previous')).toBe(true);
    expect(afterRemoveButtons.some((b) => b.text === 'Next »')).toBe(false);
  });
});
