import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRuntimeApplication, type RuntimeApplication } from '../../src/app.js';
import { createLogger } from '../../src/config/logger.js';
import {
  AccountAccessState,
  AdminAuditAction,
  CreditCategory,
  CreditReservationStatus,
  CreditTransactionType,
  DeliveryAttemptStatus,
  DeliveryStatus,
  EditSyncStatus,
  IncomingMessageStatus,
  IncomingMessageType,
  InvoiceType,
  MediaGroupStatus,
  OutboxQueue,
  OutboxStatus,
  PaymentOrderKind,
  PaymentOrderStatus,
  PaymentProvider,
  TranslationStatus,
} from '../../src/generated/prisma/client.js';
import {
  createMessageRetentionService,
  createRedisRetentionLock,
} from '../../src/reliability/index.js';
import { buildTranslationRedisCacheKey } from '../../src/translation/cache.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'] || 'redis://127.0.0.1:6379';
const HAS_LIVE_DEPS = Boolean(DATABASE_URL);

const HOUR_MS = 60 * 60 * 1_000;
const RUN_ID = randomUUID().slice(0, 8);
const RUN_SEED = parseInt(RUN_ID, 16) % 100_000;
const LOCK_KEY = `posta:test:retention:${RUN_ID}:lock`;
const TRANSLATION_CACHE_PREFIX = `posta:test:retention:${RUN_ID}:tr-cache:`;
const PROVIDER_TAG = `openai:retention-test-${RUN_ID}`;

describe.skipIf(!HAS_LIVE_DEPS)(
  'Automatic 24-Hour Message Content Retention (Live Neon PostgreSQL + Redis Integration)',
  () => {
    const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
    let app: RuntimeApplication;
    const createdUserIds: string[] = [];

    beforeAll(async () => {
      app = createRuntimeApplication({
        envSource: {
          NODE_ENV: 'test',
          LOG_LEVEL: 'silent',
          DATABASE_URL: DATABASE_URL ?? '',
          REDIS_URL,
          BOT_TOKEN: '123456789:retention_integration_test_token_12345',
        },
        logger,
        enableProcessingPipeline: false,
        enableAlertMonitor: false,
        enableHealthServer: false,
        enablePaymentReconciliation: false,
        enableMessageRetention: false,
      });
      await app.db.ping();
      await app.redis.ping();
    }, 30_000);

    afterAll(async () => {
      try {
        if (createdUserIds.length > 0) {
          await app.db.prisma.deadLetterJob.deleteMany({
            where: { userId: { in: createdUserIds } },
          });
          await app.db.prisma.outboxEvent.deleteMany({
            where: { userId: { in: createdUserIds } },
          });
          await app.db.prisma.translation.deleteMany({
            where: { provider: PROVIDER_TAG },
          });
          await app.db.prisma.adminAuditLog.deleteMany({
            where: { targetUserId: { in: createdUserIds } },
          });
          await app.db.prisma.user.deleteMany({
            where: { id: { in: createdUserIds } },
          });
        }

        const redis = app.redis.getQueueConnection();
        let cursor = '0';
        do {
          const [nextCursor, keys] = await redis.scan(
            cursor,
            'MATCH',
            `posta:test:retention:${RUN_ID}:*`,
            'COUNT',
            200,
          );
          cursor = nextCursor;
          if (keys.length > 0) {
            await redis.del(...keys);
          }
        } while (cursor !== '0');
      } finally {
        await app.db.disconnect();
        await app.redis.close();
      }
    }, 30_000);

    it('verifies 24h boundary rules, translation + Redis deletion, financial & delivery history preservation, FK safety, active vs abandoned jobs, multi-replica lock, idempotency, restart, and idle scheduling', async () => {
      const prisma = app.db.prisma;
      const redis = app.redis.getQueueConnection();

      // Anchor controllable UTC clock far enough in the past/present for deterministic boundary testing
      const now = new Date('2026-11-27T18:00:00.000Z');
      const age23h59m = new Date(now.getTime() - 24 * HOUR_MS + 60_000);
      const ageExact24h = new Date(now.getTime() - 24 * HOUR_MS);
      const age26h = new Date(now.getTime() - 26 * HOUR_MS);
      const age30h = new Date(now.getTime() - 30 * HOUR_MS);

      // --- Setup User, Settings, Source, Destination, Financial & Audit Records ---
      const user = await app.repositories.users.upsertByTelegramUserId({
        telegramUserId: String(960_000_000 + RUN_SEED),
        username: `ret_user_${RUN_ID}`,
        firstName: 'RetentionTester',
      });
      createdUserIds.push(user.id);

      await app.repositories.users.upsertSettings(user.id, {
        defaultSourceLanguage: 'en',
        translationTone: 'formal',
        preserveFormatting: true,
      });

      const source = await app.repositories.sources.registerActiveForUser({
        userId: user.id,
        telegramChannelId: String(-1009601000000 - RUN_SEED),
        title: 'Retention Source Channel',
        username: `ret_src_${RUN_ID}`,
        verifiedAt: age30h,
      });

      const destination = await app.repositories.destinations.createForUser({
        userId: user.id,
        telegramChannelId: String(-1009602000000 - RUN_SEED),
        title: 'Retention Spanish Dest',
        targetLanguage: 'es',
        botCanPost: true,
        lastVerifiedAt: age30h,
      });

      // Financial records (older than 24h — MUST ALL BE PRESERVED!)
      const paymentOrder = await prisma.paymentOrder.create({
        data: {
          orderNumber: `RET-ORD-${RUN_ID}`,
          userId: user.id,
          telegramUserId: user.telegramUserId,
          kind: PaymentOrderKind.LIFETIME_ACCESS,
          invoiceType: InvoiceType.LIFETIME_PURCHASE,
          provider: PaymentProvider.HELEKET,
          amountCents: 50_000,
          currency: 'USD',
          creditsToGrant: 2_000,
          status: PaymentOrderStatus.PAID,
          paidAt: age30h,
          settledAt: age30h,
          createdAt: age30h,
        },
      });

      const webhookEvent = await prisma.paymentWebhookEvent.create({
        data: {
          provider: PaymentProvider.HELEKET,
          eventKey: `ret-wh-${RUN_ID}`,
          paymentOrderId: paymentOrder.id,
          providerInvoiceId: `inv-${RUN_ID}`,
          orderNumber: paymentOrder.orderNumber,
          providerStatus: 'paid',
          amount: '500.00',
          currency: 'USD',
          isFinal: true,
          outcome: 'settled',
          receivedAt: age30h,
        },
      });

      const bonusTx = await prisma.creditTransaction.create({
        data: {
          userId: user.id,
          type: CreditTransactionType.LIFETIME_BONUS,
          category: CreditCategory.LIFETIME_COMPLIMENTARY,
          amount: 2_000,
          balanceAfter: 2_000,
          complimentaryBalanceAfter: 2_000,
          purchasedBalanceAfter: 0,
          idempotencyKey: `ret-bonus-${RUN_ID}`,
          paymentOrderId: paymentOrder.id,
          description: 'Lifetime complimentary credits',
          createdAt: age30h,
        },
      });

      const entitlement = await prisma.userEntitlement.create({
        data: {
          userId: user.id,
          accessState: AccountAccessState.LIFETIME_ACTIVE,
          lifetimeActive: true,
          lifetimePurchasedAt: age30h,
          lifetimePaymentOrderId: paymentOrder.id,
          lifetimePaymentAmountCents: 50_000,
          lifetimePaymentCurrency: 'USD',
          lifetimePaymentProvider: PaymentProvider.HELEKET,
          lifetimeBonusGrantTxId: bonusTx.id,
          lifetimeBonusCreditsGranted: 2_000,
          creditBalance: 2_000,
          complimentaryCreditBalance: 2_000,
          reservedCreditBalance: 1,
          createdAt: age30h,
        },
      });

      const adminAudit = await prisma.adminAuditLog.create({
        data: {
          adminTelegramUserId: '10001',
          action: AdminAuditAction.CREDITS_GRANTED,
          targetUserId: user.id,
          targetTelegramUserId: user.telegramUserId,
          paymentOrderId: paymentOrder.id,
          reason: 'Retention preservation test audit entry',
          createdAt: age30h,
        },
      });

      // --- Test Case 1: Message YOUNGER than 24h (23h 59m old) -> MUST NOT BE DELETED ---
      const freshMsg = await prisma.incomingMessage.create({
        data: {
          userId: user.id,
          sourceId: source.id,
          telegramChannelId: source.telegramChannelId,
          telegramMessageId: '1001',
          messageType: IncomingMessageType.TEXT,
          textContent: `Fresh message content ${RUN_ID}`,
          contentFingerprint: `fp-fresh-${RUN_ID}`,
          payloadJson: { entities: [{ type: 'bold', offset: 0, length: 5 }], media: null },
          status: IncomingMessageStatus.PROCESSED,
          receivedAt: age23h59m,
          processedAt: age23h59m,
        },
      });
      const freshTranslation = await prisma.translation.create({
        data: {
          sourceIncomingMessageId: freshMsg.id,
          contentFingerprint: `fp-fresh-${RUN_ID}`,
          configFingerprint: 'default',
          sourceLanguage: 'en',
          targetLanguage: 'es',
          translatedContent: `Mensaje fresco ${RUN_ID}`,
          provider: PROVIDER_TAG,
          status: TranslationStatus.COMPLETED,
          durationMs: 110,
          createdAt: age23h59m,
        },
      });
      const freshDelivery = await prisma.delivery.create({
        data: {
          userId: user.id,
          incomingMessageId: freshMsg.id,
          destinationId: destination.id,
          translationId: freshTranslation.id,
          idempotencyKey: `ret-del-fresh-${RUN_ID}`,
          telegramDestinationMessageId: '5001',
          status: DeliveryStatus.DELIVERED,
          attemptCount: 1,
          translationDurationMs: 110,
          createdAt: age23h59m,
          deliveredAt: age23h59m,
        },
      });

      // --- Test Case 2: Message EXACTLY 24 hours old -> ELIGIBLE FOR DELETION ---
      const exact24hMsg = await prisma.incomingMessage.create({
        data: {
          userId: user.id,
          sourceId: source.id,
          telegramChannelId: source.telegramChannelId,
          telegramMessageId: '1002',
          messageType: IncomingMessageType.PHOTO,
          captionContent: `Exact 24h photo caption ${RUN_ID}`,
          contentFingerprint: `fp-exact24-${RUN_ID}`,
          payloadJson: {
            captionEntities: [],
            media: { kind: 'photo', fileId: `AgAC_EXACT24_${RUN_ID}`, fileUniqueId: 'u_exact24' },
          },
          status: IncomingMessageStatus.PROCESSED,
          receivedAt: ageExact24h,
          processedAt: ageExact24h,
        },
      });
      // Translation created 2 minutes AFTER source message -> STILL deleted alongside source message!
      const exact24hTranslation = await prisma.translation.create({
        data: {
          sourceIncomingMessageId: exact24hMsg.id,
          contentFingerprint: `fp-exact24-${RUN_ID}`,
          configFingerprint: 'default',
          sourceLanguage: 'en',
          targetLanguage: 'es',
          translatedContent: `Subtitulo exacto 24h ${RUN_ID}`,
          provider: PROVIDER_TAG,
          status: TranslationStatus.COMPLETED,
          durationMs: 140,
          createdAt: new Date(ageExact24h.getTime() + 120_000),
        },
      });
      const exact24hRedisKey = buildTranslationRedisCacheKey(TRANSLATION_CACHE_PREFIX, {
        contentFingerprint: exact24hTranslation.contentFingerprint,
        configFingerprint: exact24hTranslation.configFingerprint,
        targetLanguage: exact24hTranslation.targetLanguage,
        provider: exact24hTranslation.provider,
      });
      await redis.set(
        exact24hRedisKey,
        JSON.stringify({
          translatedContent: exact24hTranslation.translatedContent,
          sourceLanguage: 'en',
          sameLanguageBypass: false,
        }),
        'EX',
        3_600,
      );

      // --- Test Case 3 & 6: Message OLDER than 24h (26h old) with delivered history, attempt, sync mapping, album, outbox, DLQ ---
      const oldMediaGroup = await prisma.incomingMediaGroup.create({
        data: {
          userId: user.id,
          sourceId: source.id,
          telegramChannelId: source.telegramChannelId,
          telegramMediaGroupId: `mg-old-${RUN_ID}`,
          status: MediaGroupStatus.PROCESSED,
          itemCount: 1,
          firstReceivedAt: age26h,
          lastItemReceivedAt: age26h,
          readyAt: age26h,
          processedAt: age26h,
          createdAt: age26h,
        },
      });

      const oldMsg = await prisma.incomingMessage.create({
        data: {
          userId: user.id,
          sourceId: source.id,
          incomingMediaGroupId: oldMediaGroup.id,
          mediaGroupId: `mg-old-${RUN_ID}`,
          telegramChannelId: source.telegramChannelId,
          telegramMessageId: '1003',
          messageType: IncomingMessageType.PHOTO,
          textContent: `Old secret text ${RUN_ID}`,
          captionContent: `Old secret caption ${RUN_ID}`,
          contentFingerprint: `fp-old-${RUN_ID}`,
          editFingerprint: `efp-old-${RUN_ID}`,
          payloadJson: {
            media: { kind: 'photo', fileId: `AgAC_OLD_${RUN_ID}`, fileUniqueId: 'u_old' },
            authorSignature: 'Editor',
          },
          status: IncomingMessageStatus.PROCESSED,
          receivedAt: age26h,
          processedAt: age26h,
        },
      });

      const oldTranslation = await prisma.translation.create({
        data: {
          sourceIncomingMessageId: oldMsg.id,
          contentFingerprint: `fp-old-${RUN_ID}`,
          configFingerprint: 'default',
          sourceLanguage: 'en',
          targetLanguage: 'es',
          translatedContent: `Traduccion secreta vieja ${RUN_ID}`,
          provider: PROVIDER_TAG,
          status: TranslationStatus.COMPLETED,
          durationMs: 220,
          createdAt: age26h,
        },
      });

      const oldDelivery = await prisma.delivery.create({
        data: {
          userId: user.id,
          incomingMessageId: oldMsg.id,
          incomingMediaGroupId: oldMediaGroup.id,
          destinationId: destination.id,
          translationId: oldTranslation.id,
          idempotencyKey: `ret-del-old-${RUN_ID}`,
          telegramDestinationMessageId: '5003',
          telegramDestinationMessageIds: ['5003'],
          status: DeliveryStatus.DELIVERED,
          attemptCount: 1,
          translationDurationMs: 220,
          deliveryDurationMs: 90,
          totalLatencyMs: 310,
          createdAt: age26h,
          deliveredAt: age26h,
        },
      });

      const oldAttempt = await prisma.deliveryAttempt.create({
        data: {
          deliveryId: oldDelivery.id,
          userId: user.id,
          destinationId: destination.id,
          attemptNumber: 1,
          status: DeliveryAttemptStatus.SUCCEEDED,
          telegramMessageId: '5003',
          durationMs: 90,
          startedAt: age26h,
          completedAt: age26h,
        },
      });

      const oldSyncMapping = await prisma.messageSyncMapping.create({
        data: {
          userId: user.id,
          sourceId: source.id,
          incomingMessageId: oldMsg.id,
          deliveryId: oldDelivery.id,
          destinationId: destination.id,
          sourceTelegramChannelId: source.telegramChannelId,
          sourceTelegramMessageId: oldMsg.telegramMessageId,
          destinationTelegramChannelId: destination.telegramChannelId,
          destinationTelegramMessageId: '5003',
          originalMessageType: IncomingMessageType.PHOTO,
          lastSyncedEditFingerprint: `efp-old-${RUN_ID}`,
          deliveredAt: age26h,
          createdAt: age26h,
        },
      });

      const oldOutbox = await prisma.outboxEvent.create({
        data: {
          queue: OutboxQueue.DELIVERIES,
          jobName: 'deliver-post',
          jobId: `ret-obx-old-${RUN_ID}`,
          dedupeKey: `ret-obx-old:${RUN_ID}`,
          aggregateType: 'Delivery',
          aggregateId: oldDelivery.id,
          userId: user.id,
          payloadJson: { deliveryRecordId: oldDelivery.id, tempPayload: 'old' },
          status: OutboxStatus.DISPATCHED,
          dispatchedAt: age26h,
          createdAt: age26h,
        },
      });

      const oldDlq = await prisma.deadLetterJob.create({
        data: {
          queue: OutboxQueue.TRANSLATIONS,
          jobName: 'translate-post',
          jobId: `ret-dlq-old-${RUN_ID}`,
          userId: user.id,
          aggregateType: 'Translation',
          aggregateId: oldTranslation.id,
          payloadJson: { incomingPostId: oldMsg.id },
          errorMessage: 'Simulated expired failure',
          errorCode: 'TEST_ERR',
          attemptsMade: 5,
          maxAttempts: 5,
          failedAt: age26h,
        },
      });

      // --- Test Case 7: Active in-flight job on a >=24h message -> MUST BE PROTECTED while active ---
      const activeMsg = await prisma.incomingMessage.create({
        data: {
          userId: user.id,
          sourceId: source.id,
          telegramChannelId: source.telegramChannelId,
          telegramMessageId: '1004',
          messageType: IncomingMessageType.TEXT,
          textContent: `In-flight active content ${RUN_ID}`,
          contentFingerprint: `fp-active-${RUN_ID}`,
          payloadJson: { entities: [] },
          status: IncomingMessageStatus.PROCESSED,
          receivedAt: age26h,
          processedAt: age26h,
        },
      });
      const activeTranslation = await prisma.translation.create({
        data: {
          sourceIncomingMessageId: activeMsg.id,
          contentFingerprint: `fp-active-${RUN_ID}`,
          configFingerprint: 'default',
          sourceLanguage: 'en',
          targetLanguage: 'es',
          translatedContent: `Contenido activo en vuelo ${RUN_ID}`,
          provider: PROVIDER_TAG,
          status: TranslationStatus.COMPLETED,
          createdAt: age26h,
        },
      });
      const activeDelivery = await prisma.delivery.create({
        data: {
          userId: user.id,
          incomingMessageId: activeMsg.id,
          destinationId: destination.id,
          translationId: activeTranslation.id,
          idempotencyKey: `ret-del-active-${RUN_ID}`,
          status: DeliveryStatus.DELIVERING,
          attemptCount: 1,
          // Claimed 10 seconds ago -> live worker actively sending right now!
          claimedAt: new Date(now.getTime() - 10_000),
          createdAt: age26h,
        },
      });

      // --- Test Case 8: Stuck/abandoned job + failed delivery older than 24h -> EXPIRED, CANCELLED, CREDIT RELEASED, CONTENT PURGED ---
      const abandonedMsg = await prisma.incomingMessage.create({
        data: {
          userId: user.id,
          sourceId: source.id,
          telegramChannelId: source.telegramChannelId,
          telegramMessageId: '1005',
          messageType: IncomingMessageType.TEXT,
          textContent: `Abandoned retrying message ${RUN_ID}`,
          contentFingerprint: `fp-abandoned-${RUN_ID}`,
          payloadJson: { entities: [] },
          status: IncomingMessageStatus.QUEUED,
          receivedAt: age26h,
        },
      });
      const abandonedDelivery = await prisma.delivery.create({
        data: {
          userId: user.id,
          incomingMessageId: abandonedMsg.id,
          destinationId: destination.id,
          idempotencyKey: `ret-del-abandoned-${RUN_ID}`,
          status: DeliveryStatus.RETRYING,
          attemptCount: 4,
          // Even if updated recently by a retry, immutable receivedAt (26h) enforces 24h retention!
          claimedAt: age26h,
          createdAt: age26h,
        },
      });
      await prisma.creditReservation.create({
        data: {
          userId: user.id,
          deliveryId: abandonedDelivery.id,
          amount: 1,
          status: CreditReservationStatus.HELD,
          createdAt: age26h,
        },
      });

      // Also an abandoned FAILED delivery (26h old) to verify manual retry is blocked after purge
      const failedOldMsg = await prisma.incomingMessage.create({
        data: {
          userId: user.id,
          sourceId: source.id,
          telegramChannelId: source.telegramChannelId,
          telegramMessageId: '1006',
          messageType: IncomingMessageType.TEXT,
          textContent: `Old failed post ${RUN_ID}`,
          contentFingerprint: `fp-failed-old-${RUN_ID}`,
          payloadJson: { entities: [] },
          status: IncomingMessageStatus.PROCESSED,
          receivedAt: age26h,
          processedAt: age26h,
        },
      });
      const failedOldDelivery = await prisma.delivery.create({
        data: {
          userId: user.id,
          incomingMessageId: failedOldMsg.id,
          destinationId: destination.id,
          idempotencyKey: `ret-del-failed-old-${RUN_ID}`,
          status: DeliveryStatus.FAILED,
          attemptCount: 3,
          lastError: 'Simulated 26h-old failure',
          createdAt: age26h,
        },
      });
      const abandonedEditSync = await prisma.deliveryEditSync.create({
        data: {
          userId: user.id,
          incomingMessageId: oldMsg.id,
          deliveryId: oldDelivery.id,
          mappingId: oldSyncMapping.id,
          destinationId: destination.id,
          editFingerprint: `efp-stuck-${RUN_ID}`,
          editVersion: 2,
          status: EditSyncStatus.RETRYING,
          createdAt: age26h,
        },
      });

      // --- Execute Retention Cleanup with Controllable Clock + Real Redis Distributed Lock ---
      const retentionService = createMessageRetentionService({
        prisma,
        redisManager: app.redis,
        logger,
        entitlementService: app.entitlementService,
        lockKey: LOCK_KEY,
        translationCachePrefix: TRANSLATION_CACHE_PREFIX,
        batchSize: 50,
        now: () => now,
      });

      const run1 = await retentionService.runCleanupOnce();
      expect(run1.skippedDueToLock).toBe(false);
      expect(run1.failedDeletionCount).toBe(0);
      expect(run1.activeProtectedCount).toBeGreaterThanOrEqual(2); // activeMsg + activeTranslation
      expect(run1.breakdown.incomingMessagesPurged).toBeGreaterThanOrEqual(4); // exact24h, old, abandoned, failedOld
      expect(run1.breakdown.translationsDeleted).toBeGreaterThanOrEqual(2); // exact24hTranslation + oldTranslation
      expect(run1.breakdown.redisTranslationKeysDeleted).toBeGreaterThanOrEqual(1);
      expect(run1.breakdown.outboxEventsDeleted).toBeGreaterThanOrEqual(1);
      expect(run1.breakdown.deadLetterJobsDeleted).toBeGreaterThanOrEqual(1);
      expect(run1.breakdown.incomingMediaGroupsDeleted).toBeGreaterThanOrEqual(1);
      expect(run1.stuckJobsExpired.deliveriesCancelled).toBeGreaterThanOrEqual(1);
      expect(run1.stuckJobsExpired.editSyncsFailed).toBeGreaterThanOrEqual(1);
      expect(run1.stuckJobsExpired.creditReservationsReleased).toBeGreaterThanOrEqual(1);

      // 1. Fresh (<24h) message & translation are UNTOUCHED
      const freshMsgAfter = await prisma.incomingMessage.findUniqueOrThrow({
        where: { id: freshMsg.id },
      });
      expect(freshMsgAfter.textContent).toBe(`Fresh message content ${RUN_ID}`);
      expect(freshMsgAfter.payloadJson).not.toBeNull();
      expect(freshMsgAfter.contentPurgedAt).toBeNull();
      expect(await prisma.translation.findUnique({ where: { id: freshTranslation.id } })).not.toBeNull();

      // 2 & 4. Exact 24h message content, caption, media file_id, translation & Redis cache key are PERMANENTLY DELETED
      const exact24hAfter = await prisma.incomingMessage.findUniqueOrThrow({
        where: { id: exact24hMsg.id },
      });
      expect(exact24hAfter.textContent).toBeNull();
      expect(exact24hAfter.captionContent).toBeNull();
      expect(exact24hAfter.payloadJson).toBeNull();
      expect(exact24hAfter.contentFingerprint).toBeNull();
      expect(exact24hAfter.contentPurgedAt).toEqual(now);
      expect(await prisma.translation.findUnique({ where: { id: exact24hTranslation.id } })).toBeNull();
      expect(await redis.get(exact24hRedisKey)).toBeNull();

      // 3. Old (>24h) message content, translation, outbox, DLQ, and media group are PERMANENTLY DELETED
      const oldMsgAfter = await prisma.incomingMessage.findUniqueOrThrow({
        where: { id: oldMsg.id },
      });
      expect(oldMsgAfter.textContent).toBeNull();
      expect(oldMsgAfter.captionContent).toBeNull();
      expect(oldMsgAfter.payloadJson).toBeNull();
      expect(oldMsgAfter.contentPurgedAt).toEqual(now);
      expect(await prisma.translation.findUnique({ where: { id: oldTranslation.id } })).toBeNull();
      expect(await prisma.outboxEvent.findUnique({ where: { id: oldOutbox.id } })).toBeNull();
      expect(await prisma.deadLetterJob.findUnique({ where: { id: oldDlq.id } })).toBeNull();
      expect(
        await prisma.incomingMediaGroup.findUnique({ where: { id: oldMediaGroup.id } }),
      ).toBeNull();

      // 5. Financial records, wallet balances, orders, webhooks, audit logs & channel configs remain UNTOUCHED
      const entitlementAfter = await prisma.userEntitlement.findUniqueOrThrow({
        where: { id: entitlement.id },
      });
      expect(entitlementAfter.lifetimeActive).toBe(true);
      expect(entitlementAfter.creditBalance).toBe(2_000);
      // Credit reservation for the abandoned delivery was released cleanly (1 -> 0)!
      expect(entitlementAfter.reservedCreditBalance).toBe(0);
      expect(await prisma.paymentOrder.findUnique({ where: { id: paymentOrder.id } })).not.toBeNull();
      expect(
        await prisma.paymentWebhookEvent.findUnique({ where: { id: webhookEvent.id } }),
      ).not.toBeNull();
      expect(await prisma.creditTransaction.findUnique({ where: { id: bonusTx.id } })).not.toBeNull();
      expect(await prisma.adminAuditLog.findUnique({ where: { id: adminAudit.id } })).not.toBeNull();
      expect(await prisma.source.findUnique({ where: { id: source.id } })).not.toBeNull();
      expect(await prisma.destination.findUnique({ where: { id: destination.id } })).not.toBeNull();

      // 6. Delivery history metadata, attempts, sync mappings & statistics remain AVAILABLE (with ZERO message content!)
      const oldDeliveryAfter = await prisma.delivery.findUniqueOrThrow({
        where: { id: oldDelivery.id },
      });
      expect(oldDeliveryAfter.status).toBe(DeliveryStatus.DELIVERED);
      expect(oldDeliveryAfter.telegramDestinationMessageId).toBe('5003');
      expect(oldDeliveryAfter.translationId).toBeNull(); // detached via ON DELETE SET NULL
      expect(oldDeliveryAfter.translationDurationMs).toBe(220);
      expect(await prisma.deliveryAttempt.findUnique({ where: { id: oldAttempt.id } })).not.toBeNull();
      const mappingAfter = await prisma.messageSyncMapping.findUniqueOrThrow({
        where: { id: oldSyncMapping.id },
      });
      expect(mappingAfter.destinationTelegramMessageId).toBe('5003');
      expect(mappingAfter.sourceTelegramMessageId).toBe('1003');

      const historyPage = await app.repositories.deliveries.listPaginatedHistoryForUser({
        userId: user.id,
        page: 1,
        pageSize: 10,
      });
      expect(historyPage.items.some((item) => item.id === oldDelivery.id)).toBe(true);
      expect(historyPage.items.some((item) => item.id === freshDelivery.id)).toBe(true);

      const userStats = await app.repositories.deliveries.getUserStatistics(user.id);
      expect(userStats.successfulDeliveries).toBe(2);
      // Counts freshDelivery (live translation), oldDelivery (purged translation preserved via
      // translationDurationMs), AND protected activeDelivery (live translation still in flight).
      expect(userStats.translationsPerformed).toBe(3);

      // Manual retry on 26h-old FAILED delivery is strictly rejected with CONTENT_EXPIRED!
      const retryExpired = await app.repositories.deliveries.prepareManualRetryForUser({
        deliveryId: failedOldDelivery.id,
        userId: user.id,
      });
      expect(retryExpired).toEqual({ ok: false, reason: 'CONTENT_EXPIRED' });

      // Hardened FK (ON DELETE NO ACTION) prevents accidental cascade deletion of Delivery history!
      await expect(prisma.incomingMessage.delete({ where: { id: oldMsg.id } })).rejects.toThrow();

      // 7. Active in-flight delivery & its content/translation were PROTECTED during active execution
      const activeMsgMidRun = await prisma.incomingMessage.findUniqueOrThrow({
        where: { id: activeMsg.id },
      });
      expect(activeMsgMidRun.textContent).toBe(`In-flight active content ${RUN_ID}`);
      expect(activeMsgMidRun.contentPurgedAt).toBeNull();
      expect(
        await prisma.translation.findUnique({ where: { id: activeTranslation.id } }),
      ).not.toBeNull();

      // Once the active delivery finishes (DELIVERED), the next cleanup sweep immediately purges it!
      await prisma.delivery.update({
        where: { id: activeDelivery.id },
        data: {
          status: DeliveryStatus.DELIVERED,
          deliveredAt: now,
          telegramDestinationMessageId: '5004',
          translationDurationMs: 150,
        },
      });
      const runAfterActiveFinished = await retentionService.runCleanupOnce();
      expect(runAfterActiveFinished.failedDeletionCount).toBe(0);
      const activeMsgPurged = await prisma.incomingMessage.findUniqueOrThrow({
        where: { id: activeMsg.id },
      });
      expect(activeMsgPurged.textContent).toBeNull();
      expect(activeMsgPurged.contentPurgedAt).toEqual(now);
      expect(await prisma.translation.findUnique({ where: { id: activeTranslation.id } })).toBeNull();
      const userStatsAfterActivePurge = await app.repositories.deliveries.getUserStatistics(user.id);
      expect(userStatsAfterActivePurge.successfulDeliveries).toBe(3);
      expect(userStatsAfterActivePurge.translationsPerformed).toBe(3);

      // 8. Abandoned job was cleanly cancelled/failed and its content purged
      const abandonedDeliveryAfter = await prisma.delivery.findUniqueOrThrow({
        where: { id: abandonedDelivery.id },
      });
      expect(abandonedDeliveryAfter.status).toBe(DeliveryStatus.CANCELLED);
      const abandonedMsgAfter = await prisma.incomingMessage.findUniqueOrThrow({
        where: { id: abandonedMsg.id },
      });
      expect(abandonedMsgAfter.status).toBe(IncomingMessageStatus.FAILED);
      expect(abandonedMsgAfter.textContent).toBeNull();
      expect(abandonedMsgAfter.contentPurgedAt).toEqual(now);
      const abandonedEditAfter = await prisma.deliveryEditSync.findUniqueOrThrow({
        where: { id: abandonedEditSync.id },
      });
      expect(abandonedEditAfter.status).toBe(EditSyncStatus.FAILED);
      expect(abandonedEditAfter.errorCode).toBe('RETENTION_EXPIRED');

      // 9. Multi-replica real Redis distributed lock test: holding the Redis lock prevents second replica from running
      const replicaLock = createRedisRetentionLock({
        redisManager: app.redis,
        lockKey: LOCK_KEY,
        logger,
      });
      const heldToken = await replicaLock.acquire(30_000);
      expect(heldToken).not.toBeNull();
      try {
        const secondReplica = createMessageRetentionService({
          prisma,
          redisManager: app.redis,
          logger,
          lockKey: LOCK_KEY,
          now: () => now,
        });
        const blockedRun = await secondReplica.runCleanupOnce();
        expect(blockedRun.skippedDueToLock).toBe(true);
        expect(blockedRun.failedDeletionCount).toBe(0);
      } finally {
        if (heldToken) {
          await replicaLock.release(heldToken);
        }
      }

      // 10. Running cleanup repeatedly is idempotent and produces zero errors
      const idempotentRun1 = await retentionService.runCleanupOnce();
      const idempotentRun2 = await retentionService.runCleanupOnce();
      expect(idempotentRun1.failedDeletionCount).toBe(0);
      expect(idempotentRun2.failedDeletionCount).toBe(0);
      expect(idempotentRun2.recordsDeleted).toBe(0);

      // 11 & 12. Cleanup works after restart AND while idle (no new Telegram messages)
      // Advance clock by 2 minutes so `freshMsg` (23h59m at `now`) crosses the 24h boundary!
      const restartedNow = new Date(now.getTime() + 2 * 60_000);
      const restartedService = createMessageRetentionService({
        prisma,
        redisManager: app.redis,
        logger,
        lockKey: LOCK_KEY,
        translationCachePrefix: TRANSLATION_CACHE_PREFIX,
        intervalMs: 250,
        initialDelayMs: 0,
        now: () => restartedNow,
      });

      await restartedService.start();
      try {
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          if (restartedService.getStatus().lastSuccessfulCleanupAt !== null) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(restartedService.getStatus().lastSuccessfulCleanupAt).not.toBeNull();

        const freshMsgNowPurged = await prisma.incomingMessage.findUniqueOrThrow({
          where: { id: freshMsg.id },
        });
        expect(freshMsgNowPurged.textContent).toBeNull();
        expect(freshMsgNowPurged.payloadJson).toBeNull();
        expect(freshMsgNowPurged.contentPurgedAt).not.toBeNull();
        expect(
          await prisma.translation.findUnique({ where: { id: freshTranslation.id } }),
        ).toBeNull();
      } finally {
        await restartedService.stop();
      }
    }, 120_000);
  },
);
