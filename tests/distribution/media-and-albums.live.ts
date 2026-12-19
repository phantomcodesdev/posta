import 'dotenv/config';
import { Input, Telegraf } from 'telegraf';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../../src/config/logger.js';
import {
  TELEGRAM_MAX_CAPTION_LENGTH,
  createTelegramDeliverySender,
} from '../../src/distribution/index.js';
import {
  DeliveryStatus,
  DestinationStatus,
  IncomingMessageStatus,
  IncomingMessageType,
  TranslationStatus,
  type IncomingMessage,
} from '../../src/generated/prisma/client.js';

const BOT_TOKEN = process.env['BOT_TOKEN'];
const TEST_PRIVATE_DESTINATION_CHANNEL_ID = process.env['TEST_PRIVATE_DESTINATION_CHANNEL_ID'];
const HAS_LIVE_CONFIG = Boolean(
  BOT_TOKEN &&
  /^\d+:[A-Za-z0-9_-]{20,}$/.test(BOT_TOKEN) &&
  TEST_PRIVATE_DESTINATION_CHANNEL_ID &&
  /^-100\d+$/.test(TEST_PRIVATE_DESTINATION_CHANNEL_ID),
);

// Minimal valid 1x1 PNG (68 bytes) for real Telegram upload & file_id seeding.
const TINY_PNG_BUFFER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

describe.skipIf(!HAS_LIVE_CONFIG)(
  'Phase 13: Live Real-Telegram Media & Album Smoke Test (private test channel)',
  () => {
    it('uploads seed media and distributes single photo, captioned photo, document, and multi-photo album with long caption overflow via real Telegram Bot API', async () => {
      if (!BOT_TOKEN || !TEST_PRIVATE_DESTINATION_CHANNEL_ID) {
        return;
      }

      const logger = createLogger({ nodeEnv: 'test', level: 'info' });
      const bot = new Telegraf(BOT_TOKEN);
      const me = await bot.telegram.getMe();
      const botId = String(me.id);

      // Seed real bot-scoped file_ids by uploading tiny valid files to the private test channel.
      const seedPhoto1 = await bot.telegram.sendPhoto(
        TEST_PRIVATE_DESTINATION_CHANNEL_ID,
        Input.fromBuffer(TINY_PNG_BUFFER, 'phase13-seed-1.png'),
        { caption: 'Phase 13 seed photo #1' },
      );
      const seedPhoto2 = await bot.telegram.sendPhoto(
        TEST_PRIVATE_DESTINATION_CHANNEL_ID,
        Input.fromBuffer(TINY_PNG_BUFFER, 'phase13-seed-2.png'),
        { caption: 'Phase 13 seed photo #2' },
      );
      const seedDoc = await bot.telegram.sendDocument(
        TEST_PRIVATE_DESTINATION_CHANNEL_ID,
        Input.fromBuffer(
          Buffer.from('Posta Phase 13 live document test\n', 'utf8'),
          'phase13-report.txt',
        ),
      );

      const photo1FileId = seedPhoto1.photo[seedPhoto1.photo.length - 1]?.file_id;
      const photo2FileId = seedPhoto2.photo[seedPhoto2.photo.length - 1]?.file_id;
      const docFileId = seedDoc.document.file_id;
      if (!photo1FileId || !photo2FileId || !docFileId) {
        throw new Error('Failed to obtain seed Telegram file_ids');
      }

      const sender = createTelegramDeliverySender({
        telegram: bot.telegram,
        getBotId: () => botId,
        logger,
        sendTimeoutMs: 20_000,
      });

      const now = new Date();
      const destination = {
        id: 'live_dest',
        userId: 'live_user',
        telegramChannelId: TEST_PRIVATE_DESTINATION_CHANNEL_ID,
        title: 'Private Test Channel',
        username: null,
        targetLanguage: 'en',
        status: DestinationStatus.ACTIVE,
        botCanPost: true,
        lastVerifiedAt: now,
        createdAt: now,
        updatedAt: now,
      };

      const makeBaseDelivery = (id: string) => ({
        id,
        userId: 'live_user',
        incomingMessageId: `inc_${id}`,
        incomingMediaGroupId: null,
        destinationId: 'live_dest',
        translationId: null,
        idempotencyKey: `live:${id}:${now.getTime()}`,
        telegramDestinationMessageId: null,
        telegramDestinationMessageIds: null,
        destinationMediaGroupId: null,
        status: DeliveryStatus.DELIVERING,
        attemptCount: 1,
        attemptToken: `tok_${id}`,
        claimedAt: now,
        externalSendStartedAt: now,
        externalSendCompletedAt: null,
        reconciliationNote: null,
        lastError: null,
        exemptAtDelivery: false,
        queueWaitMs: null,
        translationDurationMs: null,
        deliveryDurationMs: null,
        totalLatencyMs: null,
        deliveredAt: null,
        createdAt: now,
        updatedAt: now,
      });

      const makePhotoIncoming = (
        id: string,
        msgId: string,
        fileId: string,
        caption: string | null,
      ): IncomingMessage => ({
        id,
        userId: 'live_user',
        sourceId: 'live_src',
        incomingMediaGroupId: null,
        telegramChannelId: '-1000000000000',
        telegramMessageId: msgId,
        telegramUpdateId: msgId,
        mediaGroupId: null,
        messageType: IncomingMessageType.PHOTO,
        textContent: null,
        captionContent: caption,
        contentFingerprint: null,
        editFingerprint: null,
        editVersion: 0,
        payloadJson: {
          entities: [],
          captionEntities: [],
          hasMediaSpoiler: false,
          receivedByBotId: botId,
          media: { kind: 'photo', fileId, fileUniqueId: `u_${id}` },
        },
        status: IncomingMessageStatus.PROCESSED,
        sourcePublishedAt: now,
        sourceEditedAt: null,
        receivedAt: now,
        processedAt: now,
        contentPurgedAt: null,
        createdAt: now,
        updatedAt: now,
      });

      // 1. Single photo with translated caption via file_id reuse.
      const singlePhotoResult = await sender.deliver({
        delivery: makeBaseDelivery('photo_cap'),
        incomingMessage: makePhotoIncoming('inc_p1', '1', photo1FileId, 'Single captioned photo'),
        destination,
        translation: {
          id: 'tr_p1',
          sourceIncomingMessageId: 'inc_p1',
          contentFingerprint: 'fp1',
          configFingerprint: 'default',
          sourceLanguage: 'en',
          targetLanguage: 'en',
          provider: 'live-smoke',
          status: TranslationStatus.COMPLETED,
          translatedContent: '**Phase 13 Live**: Photo with HTML & <escaped> caption',
          sameLanguageBypass: false,
          durationMs: 0,
          errorCode: null,
          errorMessage: null,
          createdAt: now,
          updatedAt: now,
        },
        attemptToken: 'tok_p1',
        preserveFormatting: true,
      });
      expect(singlePhotoResult.telegramDestinationMessageId).toMatch(/^\d+$/);

      // 2. Document via file_id reuse.
      const docResult = await sender.deliver({
        delivery: makeBaseDelivery('doc'),
        incomingMessage: {
          ...makePhotoIncoming('inc_doc', '2', docFileId, 'Live document test'),
          messageType: IncomingMessageType.DOCUMENT,
          payloadJson: {
            entities: [],
            captionEntities: [],
            receivedByBotId: botId,
            media: {
              kind: 'document',
              fileId: docFileId,
              fileUniqueId: 'u_doc',
              fileName: 'phase13-report.txt',
            },
          },
        },
        destination,
        translation: null,
        attemptToken: 'tok_doc',
      });
      expect(docResult.telegramDestinationMessageId).toMatch(/^\d+$/);

      // 3. Multi-photo album via sendMediaGroup + >1,024 char overflow caption!
      const longCaption = `Phase 13 Live Album Overflow Caption (${now.toISOString()}): ${'Verified full album delivery without silent caption truncation. '.repeat(20)}`;
      expect(longCaption.length).toBeGreaterThan(TELEGRAM_MAX_CAPTION_LENGTH);

      const albumItem1 = makePhotoIncoming('inc_alb_1', '10', photo1FileId, 'Album item 1');
      const albumItem2 = makePhotoIncoming('inc_alb_2', '11', photo2FileId, null);

      const albumResult = await sender.deliver({
        delivery: { ...makeBaseDelivery('album'), incomingMediaGroupId: 'live_mg' },
        incomingMessage: albumItem1,
        destination,
        translation: null,
        attemptToken: 'tok_album',
        preserveFormatting: true,
        albumItems: [
          {
            incomingMessage: albumItem1,
            translation: {
              id: 'tr_alb',
              sourceIncomingMessageId: 'inc_alb_1',
              contentFingerprint: 'fp_alb',
              configFingerprint: 'default',
              sourceLanguage: 'en',
              targetLanguage: 'en',
              provider: 'live-smoke',
              status: TranslationStatus.COMPLETED,
              translatedContent: longCaption,
              sameLanguageBypass: false,
              durationMs: 0,
              errorCode: null,
              errorMessage: null,
              createdAt: now,
              updatedAt: now,
            },
            itemOrder: 0,
          },
          { incomingMessage: albumItem2, translation: null, itemOrder: 1 },
        ],
      });

      expect(albumResult.destinationMediaGroupId).toBeTruthy();
      expect(albumResult.deliveredItems).toHaveLength(2);
      // 2 album messages + 1 overflow caption reply message!
      expect(albumResult.telegramDestinationMessageIds?.length).toBeGreaterThanOrEqual(3);
    }, 60_000);
  },
);
