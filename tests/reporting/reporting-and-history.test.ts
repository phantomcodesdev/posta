import { Telegraf, Telegram } from 'telegraf';
import type { InlineKeyboardMarkup, Update, UserFromGetMe } from 'telegraf/types';
import { describe, expect, it, vi } from 'vitest';
import { createBotService, type BotContext } from '../../src/bot/index.js';
import {
  buildDeliveryDetailKeyboard,
  buildDeliveryHistoryKeyboard,
  buildUserStatsKeyboard,
} from '../../src/bot/keyboards/index.js';
import {
  buildDeliveryDetailMessage,
  buildManualRetryResultMessage,
  buildPaginatedDeliveryHistoryMessage,
  buildUserStatisticsMessage,
} from '../../src/bot/messages.js';
import { createInMemorySessionStore } from '../../src/bot/session/session.store.js';
import {
  buildDeliveryDetailCallbackData,
  buildDeliveryRetryCallbackData,
  buildHistoryPageCallbackData,
  parseCallbackData,
} from '../../src/bot/validation/input.schemas.js';
import { parseEnv } from '../../src/config/env.js';
import { createLogger } from '../../src/config/logger.js';
import {
  DeliveryAttemptStatus,
  DeliveryStatus,
  DestinationStatus,
  IncomingMessageType,
  SourceStatus,
  TranslationStatus,
  UserStatus,
  type User,
} from '../../src/generated/prisma/client.js';
import type { DeliveryRepository } from '../../src/repositories/delivery.repository.js';
import type { DestinationRepository } from '../../src/repositories/destination.repository.js';
import type { SourceRepository } from '../../src/repositories/source.repository.js';
import type { UpsertUserInput, UserRepository } from '../../src/repositories/user.repository.js';
import { createInMemoryDeliveryReceiptStore } from '../../src/services/distribution/delivery-receipt.store.js';
import {
  createUserReportingService,
  evaluateDeliveryRetryEligibility,
  type DeliveryDetailView,
  type PaginatedDeliveryHistory,
  type UserDistributionStatistics,
  type UserReportingService,
} from '../../src/services/reporting/reporting.service.js';
import { createUserService } from '../../src/services/user/user.service.js';
import type { TelegramPermissionVerifier } from '../../src/telegram/permissions.js';

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 888_777_666,
  is_bot: true,
  first_name: 'Posta Reporting Test Bot',
  username: 'posta_report_test_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

function makeSampleDetail(overrides: Partial<DeliveryDetailView> = {}): DeliveryDetailView {
  const base: DeliveryDetailView = {
    id: 'dl_sample_0001',
    userId: 'usr_owner',
    status: DeliveryStatus.FAILED,
    attemptCount: 3,
    lastError: 'Telegram API temporary outage (502)',
    reconciliationNote: null,
    telegramDestinationMessageId: null,
    telegramDestinationMessageIds: null,
    incomingMediaGroupId: null,
    queueWaitMs: 12,
    translationDurationMs: 210,
    deliveryDurationMs: null,
    totalLatencyMs: null,
    createdAt: new Date('2026-11-22T08:00:00.000Z'),
    deliveredAt: null,
    updatedAt: new Date('2026-11-22T08:01:00.000Z'),
    destination: {
      id: 'dest_es_1',
      title: 'Spanish Wire',
      username: 'spanish_wire',
      telegramChannelId: '-1005001001',
      targetLanguage: 'es',
      status: DestinationStatus.ACTIVE,
      botCanPost: true,
    },
    incomingMessage: {
      id: 'im_1',
      telegramChannelId: '-1004001001',
      telegramMessageId: '42',
      messageType: IncomingMessageType.TEXT,
      mediaGroupId: null,
      receivedAt: new Date('2026-11-22T07:59:55.000Z'),
      processedAt: new Date('2026-11-22T08:00:00.000Z'),
      source: {
        id: 'src_1',
        title: 'Global News Source',
        username: 'global_news_src',
        telegramChannelId: '-1004001001',
      },
    },
    translation: {
      id: 'tr_1',
      targetLanguage: 'es',
      provider: 'openai',
      status: TranslationStatus.COMPLETED,
      sameLanguageBypass: false,
      durationMs: 210,
      errorCode: null,
      errorMessage: null,
    },
    attempts: [
      {
        id: 'att_3',
        attemptNumber: 3,
        status: DeliveryAttemptStatus.RETRYABLE_FAILED,
        errorCategory: 'temporary',
        errorCode: 'TELEGRAM_5XX',
        errorMessage: 'Telegram API temporary outage (502)',
        durationMs: 95,
        startedAt: new Date('2026-11-22T08:01:00.000Z'),
        completedAt: new Date('2026-11-22T08:01:01.000Z'),
      },
    ],
    retryEligibility: { eligible: true },
  };
  return { ...base, ...overrides };
}

describe('Phase 17 — Delivery History, Statistics & Manual Retry (Unit)', () => {
  describe('Callback encoding & validation (<= 64 bytes)', () => {
    it('round-trips history pagination, delivery details, and manual retry callbacks safely', () => {
      const pageCb = buildHistoryPageCallbackData('all', 3);
      expect(pageCb).toBe('hp:a:3');
      expect(parseCallbackData(pageCb)).toEqual({ type: 'history_page', filter: 'all', page: 3 });

      const failedPageCb = buildHistoryPageCallbackData('failed', 1);
      expect(failedPageCb).toBe('hp:f:1');
      expect(parseCallbackData(failedPageCb)).toEqual({
        type: 'history_page',
        filter: 'failed',
        page: 1,
      });

      const longDeliveryId = 'dl_6104881cfa764dd1b7a7f7b00a48eb75';
      const detailCb = buildDeliveryDetailCallbackData('all', 12, longDeliveryId);
      expect(detailCb.length).toBeLessThanOrEqual(64);
      expect(parseCallbackData(detailCb)).toEqual({
        type: 'delivery_detail',
        filter: 'all',
        page: 12,
        deliveryId: longDeliveryId,
      });

      const retryCb = buildDeliveryRetryCallbackData('failed', 2, longDeliveryId);
      expect(retryCb.length).toBeLessThanOrEqual(64);
      expect(parseCallbackData(retryCb)).toEqual({
        type: 'delivery_retry',
        filter: 'failed',
        page: 2,
        deliveryId: longDeliveryId,
      });

      // Invalid / forged callback formats are rejected cleanly.
      expect(parseCallbackData('hp:x:1')).toBeNull();
      expect(parseCallbackData('hp:a:0')).toBeNull();
      expect(parseCallbackData('hd:a:1:bad;sql')).toBeNull();
      expect(parseCallbackData('hr:f:-1:dl_12345')).toBeNull();
    });
  });

  describe('Retry eligibility state machine', () => {
    it('allows retry ONLY for FAILED records on ACTIVE posting-verified destinations with no delivered ID', () => {
      const sample = makeSampleDetail();

      expect(evaluateDeliveryRetryEligibility(sample).eligible).toBe(true);

      // Already delivered -> strictly blocked!
      expect(
        evaluateDeliveryRetryEligibility({
          ...sample,
          status: DeliveryStatus.DELIVERED,
          telegramDestinationMessageId: '777',
        }),
      ).toMatchObject({ eligible: false, reason: 'ALREADY_DELIVERED' });

      // FAILED row that somehow already has a telegramDestinationMessageId -> blocked!
      expect(
        evaluateDeliveryRetryEligibility({
          ...sample,
          status: DeliveryStatus.FAILED,
          telegramDestinationMessageId: '777',
        }),
      ).toMatchObject({ eligible: false, reason: 'ALREADY_DELIVERED' });

      // UNCERTAIN -> strictly blocked to prevent duplicate posting!
      expect(
        evaluateDeliveryRetryEligibility({
          ...sample,
          status: DeliveryStatus.UNCERTAIN,
        }),
      ).toMatchObject({ eligible: false, reason: 'DELIVERY_UNCERTAIN' });

      // In progress -> blocked!
      for (const status of [
        DeliveryStatus.PENDING,
        DeliveryStatus.QUEUED,
        DeliveryStatus.DELIVERING,
        DeliveryStatus.RETRYING,
      ]) {
        expect(evaluateDeliveryRetryEligibility({ ...sample, status })).toMatchObject({
          eligible: false,
          reason: 'ALREADY_IN_PROGRESS',
        });
      }

      // Paused destination -> blocked!
      expect(
        evaluateDeliveryRetryEligibility({
          ...sample,
          destination: { ...sample.destination, status: DestinationStatus.PAUSED },
        }),
      ).toMatchObject({ eligible: false, reason: 'DESTINATION_PAUSED' });

      // Removed destination -> blocked!
      expect(
        evaluateDeliveryRetryEligibility({
          ...sample,
          destination: { ...sample.destination, status: DestinationStatus.REMOVED },
        }),
      ).toMatchObject({ eligible: false, reason: 'DESTINATION_INACTIVE' });

      // Missing posting permissions -> blocked!
      expect(
        evaluateDeliveryRetryEligibility({
          ...sample,
          destination: { ...sample.destination, botCanPost: false },
        }),
      ).toMatchObject({ eligible: false, reason: 'PERMISSION_MISSING' });
    });
  });

  describe('UserReportingService guards & formatting', () => {
    it('blocks manual retry if cached Redis receipt exists or live Telegram permission check fails', async () => {
      const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
      const sample = makeSampleDetail();

      const updateStatusSpy = vi.fn(() => Promise.resolve({} as never));
      const prepareRetrySpy = vi.fn(() =>
        Promise.resolve({
          ok: true as const,
          deliveryId: sample.id,
          queuedStage: 'delivery' as const,
          destinationTitle: sample.destination.title,
          targetLanguage: sample.destination.targetLanguage,
        }),
      );

      const deliveriesMock = {
        findDetailedDeliveryForUser: vi.fn((id: string, userId: string) =>
          Promise.resolve(id === sample.id && userId === 'usr_owner' ? sample : null),
        ),
        prepareManualRetryForUser: prepareRetrySpy,
      } as unknown as DeliveryRepository;

      const destinationsMock = {
        updateStatusForUser: updateStatusSpy,
      } as unknown as DestinationRepository;

      const sourcesMock = {} as unknown as SourceRepository;

      // Case 1: Unauthorized user cannot inspect or retry another user's delivery
      const receiptStore = createInMemoryDeliveryReceiptStore();
      const verifierMock: TelegramPermissionVerifier = {
        verifySourceChannelAccess: vi.fn(),
        verifyDestinationChannelAccess: vi.fn(() =>
          Promise.resolve({
            ok: false as const,
            reason: 'POST_PERMISSION_MISSING' as const,
            userMessage: 'Post Messages is disabled in Telegram.',
            technicalDetail: 'can_post_messages=false',
          }),
        ),
      };

      const service = createUserReportingService({
        deliveries: deliveriesMock,
        sources: sourcesMock,
        destinations: destinationsMock,
        permissionVerifier: verifierMock,
        deliveryReceiptStore: receiptStore,
        logger,
      });

      expect(await service.getDeliveryDetails('usr_other', sample.id)).toBeNull();
      const unauthorizedRetry = await service.retryFailedDelivery('usr_other', sample.id);
      expect(unauthorizedRetry).toMatchObject({ ok: false, reason: 'NOT_FOUND' });
      expect(prepareRetrySpy).not.toHaveBeenCalled();

      // Case 2: Cached post-send receipt blocks blind manual retry
      await receiptStore.save({
        deliveryId: sample.id,
        telegramDestinationMessageId: '99999',
        attemptToken: 'tok_1',
        deliveredAt: new Date().toISOString(),
      });
      const receiptBlocked = await service.retryFailedDelivery('usr_owner', sample.id);
      expect(receiptBlocked).toMatchObject({ ok: false, reason: 'CACHED_RECEIPT_EXISTS' });
      expect(prepareRetrySpy).not.toHaveBeenCalled();
      await receiptStore.clear(sample.id);

      // Case 3: Live Telegram permission failure revokes destination status and blocks retry
      const permBlocked = await service.retryFailedDelivery('usr_owner', sample.id);
      expect(permBlocked).toMatchObject({ ok: false, reason: 'PERMISSION_CHECK_FAILED' });
      expect(updateStatusSpy).toHaveBeenCalledWith(
        sample.destination.id,
        'usr_owner',
        DestinationStatus.PERMISSION_ERROR,
        false,
      );
      expect(prepareRetrySpy).not.toHaveBeenCalled();
    });

    it('renders clean empty history, paginated history, details, retry results, and statistics views', () => {
      const emptyHistory: PaginatedDeliveryHistory = {
        items: [],
        page: 1,
        pageSize: 5,
        totalCount: 0,
        totalPages: 1,
        hasPreviousPage: false,
        hasNextPage: false,
        filter: 'all',
        failedCount: 0,
        allCount: 0,
      };
      expect(buildPaginatedDeliveryHistoryMessage(emptyHistory)).toContain(
        'No deliveries have been recorded',
      );
      const emptyKb = buildDeliveryHistoryKeyboard(emptyHistory);
      const emptyLabels = emptyKb.reply_markup.inline_keyboard.flat().map((b) => b.text);
      expect(emptyLabels).not.toContain('Next »');
      expect(emptyLabels).not.toContain('« Previous');
      expect(emptyLabels).toContain('« Main Menu');

      const detail = makeSampleDetail();
      const pagedHistory: PaginatedDeliveryHistory = {
        items: [detail],
        page: 2,
        pageSize: 5,
        totalCount: 15,
        totalPages: 3,
        hasPreviousPage: true,
        hasNextPage: true,
        filter: 'all',
        failedCount: 4,
        allCount: 15,
      };
      const pagedMsg = buildPaginatedDeliveryHistoryMessage(pagedHistory);
      expect(pagedMsg).toContain('Page 2 of 3 (15 total)');
      expect(pagedMsg).toContain('Global News Source');
      expect(pagedMsg).toContain('Spanish Wire');
      expect(pagedMsg).toContain('Attempts: 3');

      const pagedLabels = buildDeliveryHistoryKeyboard(pagedHistory)
        .reply_markup.inline_keyboard.flat()
        .map((b) => b.text);
      expect(pagedLabels).toContain('« Previous');
      expect(pagedLabels).toContain('Next »');
      expect(pagedLabels.some((l) => l.includes('#6 Details:'))).toBe(true);

      const detailMsg = buildDeliveryDetailMessage(detail);
      expect(detailMsg).toContain('https://t.me/global_news_src/42');
      expect(detailMsg).toContain('Spanish Wire');
      expect(detailMsg).toContain('Attempts: 3');
      expect(detailMsg).toContain('Telegram API temporary outage');

      const detailButtonsEligible = buildDeliveryDetailKeyboard(detail, 'failed', 2)
        .reply_markup.inline_keyboard.flat()
        .map((b) => b.text);
      expect(detailButtonsEligible).toContain('↻ Retry Delivery');

      const nonRetryDetail = makeSampleDetail({
        status: DeliveryStatus.DELIVERED,
        telegramDestinationMessageId: '501',
        deliveredAt: new Date('2026-11-22T08:02:00.000Z'),
        retryEligibility: { eligible: false, reason: 'ALREADY_DELIVERED' },
      });
      const detailButtonsDelivered = buildDeliveryDetailKeyboard(nonRetryDetail, 'all', 1)
        .reply_markup.inline_keyboard.flat()
        .map((b) => b.text);
      expect(detailButtonsDelivered).not.toContain('↻ Retry Delivery');

      const stats: UserDistributionStatistics = {
        activeSource: {
          id: 'src_1',
          userId: 'usr_owner',
          activeOwnerUserId: 'usr_owner',
          telegramChannelId: '-1004001001',
          title: 'Global News Source',
          username: 'global_news_src',
          status: SourceStatus.ACTIVE,
          verifiedAt: new Date(),
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        distributionState: 'ACTIVE',
        distributionStatusLabel: 'Active (3 destinations receiving posts)',
        totalPostsReceived: 20,
        totalPostsProcessed: 18,
        totalDeliveries: 54,
        successfulDeliveries: 50,
        failedDeliveries: 4,
        inProgressDeliveries: 0,
        uncertainDeliveries: 0,
        skippedOrCancelledDeliveries: 0,
        successRate: 0.9259,
        totalDestinations: 3,
        activeDestinations: 3,
        pausedDestinations: 0,
        permissionErrorDestinations: 0,
        translationsPerformed: 36,
        mostRecentSuccessfulDelivery: {
          deliveryId: 'dl_latest',
          deliveredAt: new Date('2026-11-22T08:15:00.000Z'),
          destinationTitle: 'Spanish Wire',
          targetLanguage: 'es',
          sourceTitle: 'Global News Source',
          sourceMessageId: '99',
        },
      };
      const statsMsg = buildUserStatisticsMessage(stats);
      expect(statsMsg).toContain('Total Posts Processed: 18 (of 20 received)');
      expect(statsMsg).toContain('Successful Deliveries: 50');
      expect(statsMsg).toContain('Failed Deliveries: 4');
      expect(statsMsg).toContain('Active Destinations: 3 of 3');
      expect(statsMsg).toContain('Translations Performed: 36');
      expect(statsMsg).toContain('92.6%');
      expect(statsMsg).toContain('Global News Source #99');

      const statsButtons = buildUserStatsKeyboard(stats)
        .reply_markup.inline_keyboard.flat()
        .map((b) => b.text);
      expect(statsButtons).toContain('Failed Deliveries (4)');

      expect(
        buildManualRetryResultMessage({
          ok: true,
          deliveryId: 'dl_sample_0001',
          queuedStage: 'delivery',
          destinationTitle: 'Spanish Wire',
          targetLanguage: 'es',
        }),
      ).toContain('Manual Retry Queued');
    });

    it('handles /stats, /history, pagination, details, and unauthorized callback denial via Telegram bot', async () => {
      const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
      const env = parseEnv({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/posta',
        REDIS_URL: 'redis://localhost:6379',
        BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
      });

      const users = new Map<string, User>();
      let seq = 1;
      const userRepo: UserRepository = {
        upsertByTelegramUserId: vi.fn((input: UpsertUserInput) => {
          const existing = users.get(input.telegramUserId);
          if (existing) return Promise.resolve(existing);
          const created: User = {
            id: `usr_${seq++}`,
            telegramUserId: input.telegramUserId,
            username: input.username ?? null,
            firstName: input.firstName ?? null,
            status: UserStatus.ACTIVE,
            createdAt: new Date(),
            updatedAt: new Date(),
          };
          users.set(input.telegramUserId, created);
          return Promise.resolve(created);
        }),
        findById: vi.fn(() => Promise.resolve(null)),
        findByTelegramUserId: vi.fn((tgId: string) => {
          const found = users.get(tgId);
          return Promise.resolve(found ? { ...found, settings: null } : null);
        }),
        updateStatus: vi.fn(() => Promise.reject(new Error('unused'))),
        upsertSettings: vi.fn(() => Promise.reject(new Error('unused'))),
        getSettings: vi.fn(() => Promise.resolve(null)),
      };

      const ownerDetail = makeSampleDetail({ id: 'dl_alice_01', userId: 'usr_1' });
      const reportingService: UserReportingService = {
        getDeliveryHistoryPage: vi.fn(
          (
            _userId: string,
            opts?: {
              readonly page?: number;
              readonly pageSize?: number;
              readonly filter?: 'all' | 'failed';
            },
          ) =>
            Promise.resolve({
              items: [ownerDetail],
              page: opts?.page ?? 1,
              pageSize: 5,
              totalCount: 6,
              totalPages: 2,
              hasPreviousPage: (opts?.page ?? 1) > 1,
              hasNextPage: (opts?.page ?? 1) < 2,
              filter: opts?.filter ?? 'all',
              failedCount: 1,
              allCount: 6,
            }),
        ),
        getUserStatistics: vi.fn(() =>
          Promise.resolve({
            activeSource: null,
            distributionState: 'NO_SOURCE' as const,
            distributionStatusLabel: 'Inactive (no source channel connected)',
            totalPostsReceived: 0,
            totalPostsProcessed: 0,
            totalDeliveries: 0,
            successfulDeliveries: 0,
            failedDeliveries: 0,
            inProgressDeliveries: 0,
            uncertainDeliveries: 0,
            skippedOrCancelledDeliveries: 0,
            successRate: null,
            totalDestinations: 0,
            activeDestinations: 0,
            pausedDestinations: 0,
            permissionErrorDestinations: 0,
            translationsPerformed: 0,
            mostRecentSuccessfulDelivery: null,
          }),
        ),
        getDeliveryDetails: vi.fn((userId: string, deliveryId: string) =>
          Promise.resolve(userId === 'usr_1' && deliveryId === 'dl_alice_01' ? ownerDetail : null),
        ),
        retryFailedDelivery: vi.fn((userId: string, deliveryId: string) =>
          Promise.resolve(
            userId === 'usr_1' && deliveryId === 'dl_alice_01'
              ? {
                  ok: true as const,
                  deliveryId,
                  queuedStage: 'delivery' as const,
                  destinationTitle: 'Spanish Wire',
                  targetLanguage: 'es',
                }
              : {
                  ok: false as const,
                  reason: 'NOT_FOUND' as const,
                  userMessage: 'That delivery record was not found in your account.',
                },
          ),
        ),
      };

      const bot = new Telegraf<BotContext>(env.BOT_TOKEN);
      const sent: Array<{ chatId: number | string; text: string; markup?: InlineKeyboardMarkup }> =
        [];

      vi.spyOn(bot.telegram, 'getMe').mockResolvedValue(MOCK_BOT_INFO);
      vi.spyOn(bot.telegram, 'deleteWebhook').mockResolvedValue(true);
      vi.spyOn(Telegram.prototype, 'callApi').mockImplementation(((
        method: string,
        payload: Record<string, unknown>,
      ) => {
        if (method === 'getUpdates') return Promise.resolve([]);
        if (method === 'sendMessage') {
          const markup = payload['reply_markup'] as InlineKeyboardMarkup | undefined;
          sent.push({
            chatId: payload['chat_id'] as number | string,
            text: payload['text'] as string,
            ...(markup ? { markup } : {}),
          });
          return Promise.resolve({
            message_id: sent.length,
            date: Math.floor(Date.now() / 1000),
            chat: { id: payload['chat_id'], type: 'private' },
            text: payload['text'],
          });
        }
        return Promise.resolve(true);
      }) as typeof Telegram.prototype.callApi);

      const botService = createBotService({
        env,
        logger,
        userService: createUserService(userRepo),
        reportingService,
        sessionStore: createInMemorySessionStore(),
        botInstance: bot,
      });

      let uid = 5000;
      const sendCmd = (tgId: number, cmd: string): Update => ({
        update_id: uid++,
        message: {
          message_id: uid,
          date: Math.floor(Date.now() / 1000),
          chat: { id: tgId, type: 'private', first_name: 'User' },
          from: { id: tgId, is_bot: false, first_name: 'User' },
          text: cmd,
          entities: [{ offset: 0, length: cmd.length, type: 'bot_command' }],
        },
      });
      const sendCb = (tgId: number, data: string): Update => ({
        update_id: uid++,
        callback_query: {
          id: `cb_${uid}`,
          from: { id: tgId, is_bot: false, first_name: 'User' },
          chat_instance: `ci_${tgId}`,
          data,
          message: {
            message_id: uid,
            date: Math.floor(Date.now() / 1000),
            chat: { id: tgId, type: 'private', first_name: 'User' },
            text: 'Menu',
          },
        },
      });

      // Alice uses /stats and /history, navigates page 2, views details, and triggers manual retry
      await bot.handleUpdate(sendCmd(700_001, '/stats'));
      expect(sent.at(-1)?.text).toContain('Distribution Statistics & Report');

      await bot.handleUpdate(sendCmd(700_001, '/history'));
      expect(sent.at(-1)?.text).toContain('Delivery History — Page 1 of 2');

      await bot.handleUpdate(sendCb(700_001, buildHistoryPageCallbackData('all', 2)));
      expect(sent.at(-1)?.text).toContain('Delivery History — Page 2 of 2');

      await bot.handleUpdate(
        sendCb(700_001, buildDeliveryDetailCallbackData('all', 1, 'dl_alice_01')),
      );
      expect(sent.at(-1)?.text).toContain('Delivery Details');
      expect(sent.at(-1)?.text).toContain('dl_alice_01');

      // Bob tries to access Alice's delivery details & retry button -> strictly rejected!
      await bot.handleUpdate(
        sendCb(700_002, buildDeliveryDetailCallbackData('all', 1, 'dl_alice_01')),
      );
      expect(sent.at(-1)?.text).toContain('not found in your account');

      await bot.handleUpdate(
        sendCb(700_002, buildDeliveryRetryCallbackData('failed', 1, 'dl_alice_01')),
      );
      expect(sent.at(-1)?.text).toContain('not found in your account');

      // Alice retries her own delivery -> succeeds!
      await bot.handleUpdate(
        sendCb(700_001, buildDeliveryRetryCallbackData('failed', 1, 'dl_alice_01')),
      );
      expect(sent.at(-1)?.text).toContain('Manual Retry Queued');

      expect(botService.isRunning()).toBe(false);
    });
  });
});
