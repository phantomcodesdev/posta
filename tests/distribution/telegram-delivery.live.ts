import 'dotenv/config';
import { Telegraf } from 'telegraf';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../../src/config/logger.js';
import { createTelegramDeliverySender } from '../../src/distribution/index.js';
import {
  DeliveryStatus,
  DestinationStatus,
  IncomingMessageStatus,
  IncomingMessageType,
  TranslationStatus,
} from '../../src/generated/prisma/client.js';

const BOT_TOKEN = process.env['BOT_TOKEN'];
const TEST_PRIVATE_DESTINATION_CHANNEL_ID = process.env['TEST_PRIVATE_DESTINATION_CHANNEL_ID'];
const HAS_LIVE_CONFIG = Boolean(
  BOT_TOKEN &&
  /^\d+:[A-Za-z0-9_-]{20,}$/.test(BOT_TOKEN) &&
  TEST_PRIVATE_DESTINATION_CHANNEL_ID &&
  /^-100\d+$/.test(TEST_PRIVATE_DESTINATION_CHANNEL_ID),
);

describe.skipIf(!HAS_LIVE_CONFIG)(
  'Phase 12: Live Telegram Delivery Smoke Test (private test channel)',
  () => {
    it('sends a real HTML-formatted post to the configured private test destination channel', async () => {
      if (!BOT_TOKEN || !TEST_PRIVATE_DESTINATION_CHANNEL_ID) {
        return;
      }

      const logger = createLogger({ nodeEnv: 'test', level: 'info' });
      const bot = new Telegraf(BOT_TOKEN);
      const me = await bot.telegram.getMe();

      const sender = createTelegramDeliverySender({
        telegram: bot.telegram,
        getBotId: () => String(me.id),
        logger,
        sendTimeoutMs: 15_000,
      });

      const now = new Date();
      const result = await sender.deliver({
        delivery: {
          id: `live_smoke_${now.getTime()}`,
          userId: 'live_smoke_user',
          incomingMessageId: 'live_smoke_incoming',
          incomingMediaGroupId: null,
          destinationId: 'live_smoke_dest',
          translationId: 'live_smoke_tr',
          idempotencyKey: `live_smoke:${now.getTime()}`,
          status: DeliveryStatus.DELIVERING,
          attemptCount: 1,
          attemptToken: 'live_smoke_tok',
          claimedAt: now,
          externalSendStartedAt: now,
          externalSendCompletedAt: null,
          telegramDestinationMessageId: null,
          telegramDestinationMessageIds: null,
          destinationMediaGroupId: null,
          lastError: null,
          reconciliationNote: null,
          exemptAtDelivery: false,
          queueWaitMs: null,
          translationDurationMs: null,
          deliveryDurationMs: null,
          totalLatencyMs: null,
          deliveredAt: null,
          createdAt: now,
          updatedAt: now,
        },
        incomingMessage: {
          id: 'live_smoke_incoming',
          userId: 'live_smoke_user',
          sourceId: 'live_smoke_source',
          incomingMediaGroupId: null,
          telegramChannelId: '-1000000000000',
          telegramMessageId: '1',
          telegramUpdateId: '1',
          mediaGroupId: null,
          messageType: IncomingMessageType.TEXT,
          textContent: 'Live smoke test',
          captionContent: null,
          contentFingerprint: 'live_smoke_fp',
          editFingerprint: null,
          editVersion: 0,
          payloadJson: { entities: [], captionEntities: [], media: null, hasMediaSpoiler: false },
          status: IncomingMessageStatus.PROCESSED,
          sourcePublishedAt: now,
          sourceEditedAt: null,
          receivedAt: now,
          processedAt: now,
          contentPurgedAt: null,
          createdAt: now,
          updatedAt: now,
        },
        destination: {
          id: 'live_smoke_dest',
          userId: 'live_smoke_user',
          telegramChannelId: TEST_PRIVATE_DESTINATION_CHANNEL_ID,
          title: 'Private Smoke Test Channel',
          username: null,
          targetLanguage: 'en',
          status: DestinationStatus.ACTIVE,
          botCanPost: true,
          lastVerifiedAt: now,
          createdAt: now,
          updatedAt: now,
        },
        translation: {
          id: 'live_smoke_tr',
          sourceIncomingMessageId: 'live_smoke_incoming',
          contentFingerprint: 'live_smoke_fp',
          configFingerprint: 'default',
          sourceLanguage: 'en',
          targetLanguage: 'en',
          provider: 'live-smoke',
          status: TranslationStatus.COMPLETED,
          translatedContent: `**Posta Phase 12 Live Delivery Test**\nTimestamp: \`${now.toISOString()}\`\nHTML escape check: 2 < 3 & 4 > 1`,
          sameLanguageBypass: false,
          durationMs: 0,
          errorCode: null,
          errorMessage: null,
          createdAt: now,
          updatedAt: now,
        },
        attemptToken: 'live_smoke_tok',
        preserveFormatting: true,
      });

      expect(result.telegramDestinationMessageId).toMatch(/^\d+$/);
    }, 30_000);
  },
);
