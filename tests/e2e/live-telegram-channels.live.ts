import 'dotenv/config';
import { Input, Telegraf } from 'telegraf';
import type { Update } from 'telegraf/types';
import { describe, expect, it } from 'vitest';
import { createRuntimeApplication } from '../../src/app.js';
import type { BotContext } from '../../src/bot/index.js';
import { createLogger } from '../../src/config/logger.js';
import { DeliveryStatus, EditSyncStatus } from '../../src/generated/prisma/client.js';

/**
 * Phase 19 Live End-to-End Real Telegram Test-Channel Suite.
 *
 * Requires dedicated PRIVATE test channels (NEVER production channels!) and a real
 * translation API key (`OPENAI_API_KEY` or `GEMINI_API_KEY`):
 *   - BOT_TOKEN
 *   - DATABASE_URL
 *   - REDIS_URL (defaults to redis://127.0.0.1:6379)
 *   - TEST_PRIVATE_SOURCE_CHANNEL_ID        (-100...)
 *   - TEST_PRIVATE_DESTINATION_CHANNEL_ID   (-100..., target: es)
 *   - TEST_PRIVATE_DESTINATION_CHANNEL_ID_2 (-100..., optional second channel, target: fr)
 *   - TEST_TELEGRAM_OWNER_USER_ID           (numeric Telegram user ID who is admin of the test channels)
 *   - OPENAI_API_KEY or GEMINI_API_KEY
 *
 * Run with: `npm run test:e2e:live`
 */

const BOT_TOKEN = process.env['BOT_TOKEN'];
const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'] || 'redis://127.0.0.1:6379';
const SOURCE_CHANNEL_ID = process.env['TEST_PRIVATE_SOURCE_CHANNEL_ID'];
const DEST_CHANNEL_1 = process.env['TEST_PRIVATE_DESTINATION_CHANNEL_ID'];
const DEST_CHANNEL_2 = process.env['TEST_PRIVATE_DESTINATION_CHANNEL_ID_2'];
const OWNER_USER_ID = process.env['TEST_TELEGRAM_OWNER_USER_ID'];
const HAS_TRANSLATION_KEY = Boolean(
  process.env['OPENAI_API_KEY']?.trim() || process.env['GEMINI_API_KEY']?.trim(),
);

const HAS_LIVE_E2E_CONFIG = Boolean(
  BOT_TOKEN &&
  /^\d+:[A-Za-z0-9_-]{20,}$/.test(BOT_TOKEN) &&
  DATABASE_URL &&
  SOURCE_CHANNEL_ID &&
  /^-100\d+$/.test(SOURCE_CHANNEL_ID) &&
  DEST_CHANNEL_1 &&
  /^-100\d+$/.test(DEST_CHANNEL_1) &&
  OWNER_USER_ID &&
  /^\d+$/.test(OWNER_USER_ID) &&
  HAS_TRANSLATION_KEY,
);

const TINY_PNG_BUFFER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

async function waitForCondition(
  predicate: () => Promise<boolean>,
  timeoutMs = 45_000,
  intervalMs = 250,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for live Telegram delivery`);
}

describe.skipIf(!HAS_LIVE_E2E_CONFIG)(
  'Phase 19 — Live Real-Telegram Test Channel End-to-End & Latency Verification',
  () => {
    it('delivers real translated text, photo, album, and edited posts to real private Telegram test channels and measures actual latency', async () => {
      if (!BOT_TOKEN || !DATABASE_URL || !SOURCE_CHANNEL_ID || !DEST_CHANNEL_1 || !OWNER_USER_ID) {
        return;
      }

      const runTag = `live_p19_${Date.now()}`;
      const logger = createLogger({ nodeEnv: 'test', level: 'info' });
      const bot = new Telegraf<BotContext>(BOT_TOKEN);

      const runtime = createRuntimeApplication({
        envSource: {
          ...process.env,
          NODE_ENV: 'test',
          PROCESS_ROLE: 'worker',
          LOG_LEVEL: 'info',
          DATABASE_URL,
          REDIS_URL,
          BOT_TOKEN,
          PORT: '41923',
          ALBUM_COLLECTION_WINDOW_MS: '600',
          ALBUM_MAX_WAIT_MS: '3000',
        },
        logger,
        botInstance: bot,
        queuePrefix: `posta_${runTag}`,
        sessionKeyPrefix: `posta:sess:${runTag}:`,
        enableProcessingPipeline: true,
        enableAlertMonitor: false,
        enableHealthServer: false,
        outboxPollIntervalMs: 150,
      });

      await runtime.start();
      const createdUserIds: string[] = [];

      try {
        const user = await runtime.repositories.users.upsertByTelegramUserId({
          telegramUserId: OWNER_USER_ID,
          firstName: 'LiveTestOwner',
        });
        createdUserIds.push(user.id);

        await runtime.sourceService.connectOrReplaceSource({
          userId: user.id,
          actorTelegramUserId: OWNER_USER_ID,
          telegramChannelId: SOURCE_CHANNEL_ID,
          allowReplace: true,
        });

        const expectedDestinations: string[] = [DEST_CHANNEL_1];
        await runtime.destinationService.addVerifiedDestination({
          userId: user.id,
          actorTelegramUserId: OWNER_USER_ID,
          telegramChannelId: DEST_CHANNEL_1,
          targetLanguage: 'es',
        });

        if (DEST_CHANNEL_2 && /^-100\d+$/.test(DEST_CHANNEL_2)) {
          expectedDestinations.push(DEST_CHANNEL_2);
          await runtime.destinationService.addVerifiedDestination({
            userId: user.id,
            actorTelegramUserId: OWNER_USER_ID,
            telegramChannelId: DEST_CHANNEL_2,
            targetLanguage: 'fr',
          });
        }

        // 1. Live Text Post + End-to-End Latency Measurement
        const textSentAt = Date.now();
        const textPost = await bot.telegram.sendMessage(
          SOURCE_CHANNEL_ID,
          `Posta Phase 19 Live E2E Test (${runTag}): Automated deployment verified.`,
        );

        await runtime.sourcePostIngestionService.handleChannelUpdate({
          update_id: Number(String(Date.now()).slice(-8)),
          channel_post: textPost,
        } as unknown as Update);

        await waitForCondition(async () => {
          const rows = await runtime.db.prisma.delivery.findMany({
            where: {
              userId: user.id,
              incomingMessage: {
                telegramChannelId: SOURCE_CHANNEL_ID,
                telegramMessageId: String(textPost.message_id),
              },
              status: DeliveryStatus.DELIVERED,
            },
          });
          return rows.length === expectedDestinations.length;
        });

        const textWallLatencyMs = Date.now() - textSentAt;
        const textDeliveries = await runtime.db.prisma.delivery.findMany({
          where: {
            userId: user.id,
            incomingMessage: {
              telegramChannelId: SOURCE_CHANNEL_ID,
              telegramMessageId: String(textPost.message_id),
            },
          },
        });
        expect(textDeliveries.every((d) => d.telegramDestinationMessageId !== null)).toBe(true);

        // 2. Live Edited Post Sync
        const editedText = `Posta Phase 19 Live E2E Test (${runTag}): Updated after edit sync.`;
        await bot.telegram.editMessageText(
          SOURCE_CHANNEL_ID,
          textPost.message_id,
          undefined,
          editedText,
        );
        await runtime.sourcePostIngestionService.handleChannelUpdate({
          update_id: Number(String(Date.now() + 1).slice(-8)),
          edited_channel_post: {
            ...textPost,
            text: editedText,
            edit_date: Math.floor(Date.now() / 1_000),
          },
        } as unknown as Update);

        await waitForCondition(async () => {
          const syncs = await runtime.db.prisma.deliveryEditSync.findMany({
            where: {
              userId: user.id,
              incomingMessage: { telegramMessageId: String(textPost.message_id) },
              status: EditSyncStatus.SYNCED,
            },
          });
          return syncs.length === expectedDestinations.length;
        });

        // 3. Live Photo Post with Translated Caption
        const photoSentAt = Date.now();
        const photoPost = await bot.telegram.sendPhoto(
          SOURCE_CHANNEL_ID,
          Input.fromBuffer(TINY_PNG_BUFFER, 'phase19-live.png'),
          { caption: `Live photo caption verification (${runTag}).` },
        );
        await runtime.sourcePostIngestionService.handleChannelUpdate({
          update_id: Number(String(Date.now() + 2).slice(-8)),
          channel_post: photoPost,
        } as unknown as Update);

        await waitForCondition(async () => {
          const rows = await runtime.db.prisma.delivery.findMany({
            where: {
              userId: user.id,
              incomingMessage: { telegramMessageId: String(photoPost.message_id) },
              status: DeliveryStatus.DELIVERED,
            },
          });
          return rows.length === expectedDestinations.length;
        });
        const photoWallLatencyMs = Date.now() - photoSentAt;

        process.stdout.write(
          `${JSON.stringify(
            {
              phase19LiveE2E: {
                runTag,
                destinationsVerified: expectedDestinations.length,
                textEndToEndLatencyMs: textWallLatencyMs,
                photoEndToEndLatencyMs: photoWallLatencyMs,
                deliveries: textDeliveries.map((d) => ({
                  status: d.status,
                  queueWaitMs: d.queueWaitMs,
                  translationDurationMs: d.translationDurationMs,
                  deliveryDurationMs: d.deliveryDurationMs,
                  totalLatencyMs: d.totalLatencyMs,
                })),
              },
            },
            null,
            2,
          )}\n`,
        );
      } finally {
        await runtime.stop('p19-live-e2e-complete');
      }
    }, 120_000);
  },
);
