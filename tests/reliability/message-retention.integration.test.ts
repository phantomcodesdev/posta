import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { UnrecoverableError, Worker } from 'bullmq';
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
import { createQueueRegistry, type QueueRegistry } from '../../src/queue/index.js';
import {
  createMessageRetentionService,
  createRedisRetentionLock,
} from '../../src/reliability/index.js';
import {
  createInMemoryDeliveryReceiptStore,
  createRedisDeliveryReceiptStore,
} from '../../src/services/distribution/delivery-receipt.store.js';
import { createPipelineStageService } from '../../src/services/distribution/pipeline-stages.service.js';
import { buildTranslationRedisCacheKey } from '../../src/translation/cache.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'] || 'redis://127.0.0.1:6379';
const HAS_LIVE_DB = Boolean(DATABASE_URL);

const HOUR_MS = 60 * 60 * 1_000;
const RUN_ID = randomUUID().slice(0, 8);
const RUN_SEED = parseInt(RUN_ID, 16) % 100_000;
const QUEUE_PREFIX = `posta-test-ret-${RUN_ID}`;
const LOCK_KEY = `posta:test:retention:${RUN_ID}:lock`;
const TRANSLATION_CACHE_PREFIX = `posta:test:retention:${RUN_ID}:tr-cache:`;
const RECEIPT_PREFIX = `posta:test:retention:${RUN_ID}:receipt:`;
const PROVIDER_TAG = `openai:retention-test-${RUN_ID}`;

describe.skipIf(!HAS_LIVE_DB)(
  'Comprehensive 24-Hour Database & Redis Cleanup System (Live PostgreSQL + Optional Redis/BullMQ Integration)',
  () => {
    const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
    let app: RuntimeApplication;
    let redisAvailable = false;
    let queueRegistry: QueueRegistry | undefined;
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

      try {
        const pong = await app.redis.ping(2_000);
        redisAvailable = pong === 'PONG';
      } catch {
        redisAvailable = false;
      }

      if (redisAvailable) {
        queueRegistry = createQueueRegistry(app.redis, logger, { prefix: QUEUE_PREFIX });
      }
    }, 30_000);

    afterAll(async () => {
      try {
        if (queueRegistry) {
          await queueRegistry.close().catch(() => undefined);
        }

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

        if (redisAvailable) {
          const redis = app.redis.getQueueConnection();
          for (const pattern of [`posta:test:retention:${RUN_ID}:*`, `${QUEUE_PREFIX}:*`]) {
            let cursor = '0';
            do {
              const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
              cursor = nextCursor;
              if (keys.length > 0) {
                await redis.del(...keys);
              }
            } while (cursor !== '0');
          }
        }
      } finally {
        await app.db.disconnect().catch(() => undefined);
        if (redisAvailable) {
          await app.redis.close().catch(() => undefined);
        } else {
          // Disconnect lazy ioredis socket cleanly without waiting for QUIT timeout.
          try {
            app.redis.getQueueConnection().disconnect();
          } catch {
            // Already closed.
          }
        }
      }
    }, 30_000);

    it('verifies PostgreSQL 24h deletion of incoming messages, deliveries (delivered/failed/abandoned), and sub-records; preserves <24h data, active jobs, financial records, and configs; enforces PG advisory lock, idempotency, worker guards, restart, and idle scheduling', async () => {
      const prisma = app.db.prisma;

      // Deterministic controllable UTC clock (no waiting 24 real hours!)
      const baseNowMs = Date.now();
      const now = new Date(baseNowMs);
      const age30m = new Date(baseNowMs - 30 * 60_000);
      const age23h59m = new Date(baseNowMs - 24 * HOUR_MS + 60_000);
      const ageExact24h = new Date(baseNowMs - 24 * HOUR_MS);
      const age26h = new Date(baseNowMs - 26 * HOUR_MS);
      const age30h = new Date(baseNowMs - 30 * HOUR_MS);

      // --- 1. Permanent Business, Channel, Financial & Security Records (30h old — MUST NEVER BE DELETED) ---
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

      const adminGrant = await prisma.adminCreditGrant.create({
        data: {
          userId: user.id,
          initialCredits: 100,
          remainingCredits: 100,
          grantedBy: '10001',
          reason: 'Retention test grant',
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

      // --- 2. Fresh (<24h) IncomingMessage, Delivery (DELIVERED + PENDING), Attempt, Translation -> MUST REMAIN ---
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
          createdAt: age23h59m,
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
      const freshAttempt = await prisma.deliveryAttempt.create({
        data: {
          deliveryId: freshDelivery.id,
          userId: user.id,
          destinationId: destination.id,
          attemptNumber: 1,
          status: DeliveryAttemptStatus.SUCCEEDED,
          telegramMessageId: '5001',
          startedAt: age23h59m,
          completedAt: age23h59m,
          createdAt: age23h59m,
        },
      });

      const freshPendingMsg = await prisma.incomingMessage.create({
        data: {
          userId: user.id,
          sourceId: source.id,
          telegramChannelId: source.telegramChannelId,
          telegramMessageId: '10011',
          messageType: IncomingMessageType.TEXT,
          textContent: `Recent pending message ${RUN_ID}`,
          contentFingerprint: `fp-fresh-pend-${RUN_ID}`,
          status: IncomingMessageStatus.PROCESSING,
          receivedAt: age30m,
          createdAt: age30m,
        },
      });
      const freshPendingDelivery = await prisma.delivery.create({
        data: {
          userId: user.id,
          incomingMessageId: freshPendingMsg.id,
          destinationId: destination.id,
          idempotencyKey: `ret-del-fresh-pend-${RUN_ID}`,
          status: DeliveryStatus.PENDING,
          createdAt: age30m,
        },
      });

      // --- 3. Exactly 24h Old IncomingMessage + Translation -> PERMANENTLY DELETED ---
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
          createdAt: ageExact24h,
          processedAt: ageExact24h,
        },
      });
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

      // --- 4. Older than 24h (26h) Successful DELIVERED Delivery + ALL Sub-records + Credit Debit Ledger ---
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
          createdAt: age26h,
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
      const oldDeliveredDelivery = await prisma.delivery.create({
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
      // Financial ledger debit referencing the old deliveryId — MUST BE PRESERVED after Delivery is deleted!
      const oldDeliveryDebitTx = await prisma.creditTransaction.create({
        data: {
          userId: user.id,
          type: CreditTransactionType.DELIVERY_DEBIT,
          category: CreditCategory.LIFETIME_COMPLIMENTARY,
          amount: -1,
          balanceAfter: 1_999,
          complimentaryBalanceAfter: 1_999,
          purchasedBalanceAfter: 0,
          idempotencyKey: `delivery-debit:${oldDeliveredDelivery.id}`,
          deliveryId: oldDeliveredDelivery.id,
          description: `Successful delivery debit (${oldDeliveredDelivery.id})`,
          createdAt: age26h,
        },
      });
      const oldAttempt = await prisma.deliveryAttempt.create({
        data: {
          deliveryId: oldDeliveredDelivery.id,
          userId: user.id,
          destinationId: destination.id,
          attemptNumber: 1,
          status: DeliveryAttemptStatus.SUCCEEDED,
          telegramMessageId: '5003',
          durationMs: 90,
          startedAt: age26h,
          completedAt: age26h,
          createdAt: age26h,
        },
      });
      const oldMediaItem = await prisma.deliveryMediaItem.create({
        data: {
          deliveryId: oldDeliveredDelivery.id,
          userId: user.id,
          incomingMessageId: oldMsg.id,
          itemOrder: 0,
          mediaKind: 'photo',
          sourceTelegramMessageId: '1003',
          destinationTelegramMessageId: '5003',
          translationId: oldTranslation.id,
          createdAt: age26h,
        },
      });
      const oldSyncMapping = await prisma.messageSyncMapping.create({
        data: {
          userId: user.id,
          sourceId: source.id,
          incomingMessageId: oldMsg.id,
          deliveryId: oldDeliveredDelivery.id,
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
      const oldEditSync = await prisma.deliveryEditSync.create({
        data: {
          userId: user.id,
          incomingMessageId: oldMsg.id,
          deliveryId: oldDeliveredDelivery.id,
          mappingId: oldSyncMapping.id,
          destinationId: destination.id,
          editFingerprint: `efp-stuck-${RUN_ID}`,
          editVersion: 2,
          status: EditSyncStatus.RETRYING,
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
          aggregateId: oldDeliveredDelivery.id,
          userId: user.id,
          payloadJson: { deliveryRecordId: oldDeliveredDelivery.id },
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
          createdAt: age26h,
        },
      });

      // --- 5. Older than 24h FAILED Delivery + Abandoned RETRYING Delivery (with HELD CreditReservation) ---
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
          createdAt: age26h,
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
          createdAt: age26h,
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
          claimedAt: age26h,
          createdAt: age26h,
        },
      });
      const abandonedReservation = await prisma.creditReservation.create({
        data: {
          userId: user.id,
          deliveryId: abandonedDelivery.id,
          amount: 1,
          status: CreditReservationStatus.HELD,
          createdAt: age26h,
        },
      });

      // --- 6. Active In-Flight Delivery (claimed 10s ago on a 26h message) -> MUST BE PROTECTED WHILE ACTIVE ---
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
          createdAt: age26h,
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
          claimedAt: new Date(baseNowMs - 10_000),
          createdAt: age26h,
        },
      });

      // --- Execute Retention Cleanup Run #1 at `now` (using PostgreSQL advisory lock) ---
      const retentionService = createMessageRetentionService({
        prisma,
        logger,
        entitlementService: app.entitlementService,
        pgLockNamespace: LOCK_KEY,
        batchSize: 50,
        now: () => now,
      });

      const run1 = await retentionService.runCleanupOnce();
      expect(run1.skippedDueToLock).toBe(false);
      expect(run1.failedDeletionCount).toBe(0);
      expect(run1.incomingMessagesDeleted).toBeGreaterThanOrEqual(4); // exact24h, old, failedOld, abandoned
      expect(run1.deliveriesDeleted).toBeGreaterThanOrEqual(3); // oldDelivered, failedOld, abandoned
      expect(run1.temporaryRecordsDeleted).toBeGreaterThanOrEqual(7); // translations, attempt, mediaItem, syncMapping, editSync, outbox, dlq, mediaGroup
      expect(run1.activeProtectedCount).toBeGreaterThanOrEqual(3); // activeDelivery + activeTranslation + activeMsg
      expect(run1.stuckJobsExpired.deliveriesCancelled).toBeGreaterThanOrEqual(1);
      expect(run1.stuckJobsExpired.creditReservationsReleased).toBeGreaterThanOrEqual(1);

      // 1 & 3. Fresh (<24h) incoming messages, deliveries, attempts, and translations REMAIN intact
      expect(
        await prisma.incomingMessage.findUnique({ where: { id: freshMsg.id } }),
      ).not.toBeNull();
      expect(
        await prisma.translation.findUnique({ where: { id: freshTranslation.id } }),
      ).not.toBeNull();
      expect(await prisma.delivery.findUnique({ where: { id: freshDelivery.id } })).not.toBeNull();
      expect(
        await prisma.deliveryAttempt.findUnique({ where: { id: freshAttempt.id } }),
      ).not.toBeNull();
      expect(
        await prisma.incomingMessage.findUnique({ where: { id: freshPendingMsg.id } }),
      ).not.toBeNull();
      const freshPendAfter = await prisma.delivery.findUniqueOrThrow({
        where: { id: freshPendingDelivery.id },
      });
      expect(freshPendAfter.status).toBe(DeliveryStatus.PENDING);

      // 2, 4, 5, 6. >=24h incoming messages, DELIVERED/FAILED/abandoned deliveries, sub-records PERMANENTLY DELETED
      expect(await prisma.incomingMessage.findUnique({ where: { id: exact24hMsg.id } })).toBeNull();
      expect(
        await prisma.translation.findUnique({ where: { id: exact24hTranslation.id } }),
      ).toBeNull();

      expect(await prisma.incomingMessage.findUnique({ where: { id: oldMsg.id } })).toBeNull();
      expect(await prisma.translation.findUnique({ where: { id: oldTranslation.id } })).toBeNull();
      expect(
        await prisma.delivery.findUnique({ where: { id: oldDeliveredDelivery.id } }),
      ).toBeNull();
      expect(await prisma.deliveryAttempt.findUnique({ where: { id: oldAttempt.id } })).toBeNull();
      expect(
        await prisma.deliveryMediaItem.findUnique({ where: { id: oldMediaItem.id } }),
      ).toBeNull();
      expect(
        await prisma.messageSyncMapping.findUnique({ where: { id: oldSyncMapping.id } }),
      ).toBeNull();
      expect(
        await prisma.deliveryEditSync.findUnique({ where: { id: oldEditSync.id } }),
      ).toBeNull();
      expect(
        await prisma.incomingMediaGroup.findUnique({ where: { id: oldMediaGroup.id } }),
      ).toBeNull();
      expect(await prisma.outboxEvent.findUnique({ where: { id: oldOutbox.id } })).toBeNull();
      expect(await prisma.deadLetterJob.findUnique({ where: { id: oldDlq.id } })).toBeNull();

      expect(
        await prisma.incomingMessage.findUnique({ where: { id: failedOldMsg.id } }),
      ).toBeNull();
      expect(await prisma.delivery.findUnique({ where: { id: failedOldDelivery.id } })).toBeNull();

      expect(
        await prisma.incomingMessage.findUnique({ where: { id: abandonedMsg.id } }),
      ).toBeNull();
      expect(await prisma.delivery.findUnique({ where: { id: abandonedDelivery.id } })).toBeNull();

      // Worker guard: attempting to execute a delivery whose DB record was permanently deleted fails cleanly as UnrecoverableError
      const stages = createPipelineStageService({
        prisma,
        repositories: app.repositories,
        deliveryReceiptStore: createInMemoryDeliveryReceiptStore(),
        entitlementService: app.entitlementService,
        logger,
      });
      await expect(
        stages.executeDelivery(
          {
            deliveryRecordId: failedOldDelivery.id,
            userId: user.id,
            incomingPostId: failedOldMsg.id,
            destinationChannelId: destination.id,
            targetLanguage: 'es',
            enqueuedAt: baseNowMs,
          },
          { jobId: `delivery__${failedOldDelivery.id}`, attemptsMade: 0, maxAttempts: 5 },
        ),
      ).rejects.toThrow(UnrecoverableError);

      // 8. Active in-flight DB delivery, translation & incomingMessage are PROTECTED during active execution!
      expect(await prisma.delivery.findUnique({ where: { id: activeDelivery.id } })).not.toBeNull();
      expect(
        await prisma.incomingMessage.findUnique({ where: { id: activeMsg.id } }),
      ).not.toBeNull();
      expect(
        await prisma.translation.findUnique({ where: { id: activeTranslation.id } }),
      ).not.toBeNull();

      // Once the active delivery finishes (DELIVERED), the next cleanup sweep permanently deletes all 3!
      await prisma.delivery.update({
        where: { id: activeDelivery.id },
        data: {
          status: DeliveryStatus.DELIVERED,
          deliveredAt: now,
          telegramDestinationMessageId: '5004',
        },
      });
      const runAfterActiveDone = await retentionService.runCleanupOnce();
      expect(runAfterActiveDone.failedDeletionCount).toBe(0);
      expect(await prisma.delivery.findUnique({ where: { id: activeDelivery.id } })).toBeNull();
      expect(await prisma.incomingMessage.findUnique({ where: { id: activeMsg.id } })).toBeNull();
      expect(
        await prisma.translation.findUnique({ where: { id: activeTranslation.id } }),
      ).toBeNull();

      // 9 & 10. ALL Financial, Credit, Payment, Audit, User & Channel Config Records REMAIN 100% UNTOUCHED!
      const entitlementAfter = await prisma.userEntitlement.findUniqueOrThrow({
        where: { id: entitlement.id },
      });
      expect(entitlementAfter.lifetimeActive).toBe(true);
      expect(entitlementAfter.creditBalance).toBe(2_000);
      expect(entitlementAfter.reservedCreditBalance).toBe(0); // cleanly released from abandonedDelivery!
      const abandonedResAfter = await prisma.creditReservation.findUniqueOrThrow({
        where: { id: abandonedReservation.id },
      });
      expect(abandonedResAfter.status).toBe(CreditReservationStatus.RELEASED);
      expect(
        await prisma.paymentOrder.findUnique({ where: { id: paymentOrder.id } }),
      ).not.toBeNull();
      expect(
        await prisma.paymentWebhookEvent.findUnique({ where: { id: webhookEvent.id } }),
      ).not.toBeNull();
      expect(
        await prisma.creditTransaction.findUnique({ where: { id: bonusTx.id } }),
      ).not.toBeNull();
      expect(
        await prisma.creditTransaction.findUnique({ where: { id: oldDeliveryDebitTx.id } }),
      ).not.toBeNull();
      expect(
        await prisma.adminCreditGrant.findUnique({ where: { id: adminGrant.id } }),
      ).not.toBeNull();
      expect(
        await prisma.adminAuditLog.findUnique({ where: { id: adminAudit.id } }),
      ).not.toBeNull();
      expect(await prisma.user.findUnique({ where: { id: user.id } })).not.toBeNull();
      expect(await prisma.userSettings.findUnique({ where: { userId: user.id } })).not.toBeNull();
      expect(await prisma.source.findUnique({ where: { id: source.id } })).not.toBeNull();
      expect(await prisma.destination.findUnique({ where: { id: destination.id } })).not.toBeNull();

      // 11. Duplicate cleanup executions are idempotent and produce zero errors
      const idempotent1 = await retentionService.runCleanupOnce();
      const idempotent2 = await retentionService.runCleanupOnce();
      expect(idempotent1.failedDeletionCount).toBe(0);
      expect(idempotent2.failedDeletionCount).toBe(0);
      expect(idempotent2.recordsDeleted).toBe(0);

      // 12. Multi-replica PostgreSQL transaction advisory lock prevents conflicting runs across replicas!
      const pgOnlyLockKey = `posta:test:pg-advisory:${RUN_ID}`;
      let releasePgLock!: () => void;
      const pgLockHold = new Promise<void>((resolve) => {
        releasePgLock = resolve;
      });
      let notifyPgLockAcquired!: () => void;
      const pgLockAcquiredPromise = new Promise<void>((resolve) => {
        notifyPgLockAcquired = resolve;
      });

      const pgHolderPromise = prisma.$transaction(
        async (tx) => {
          const res = await tx.$queryRaw<Array<{ readonly acquired: boolean }>>`
            SELECT pg_try_advisory_xact_lock(hashtext(${pgOnlyLockKey})) AS acquired
          `;
          expect(res[0]?.acquired).toBe(true);
          notifyPgLockAcquired();
          await pgLockHold;
        },
        { maxWait: 10_000, timeout: 25_000 },
      );

      await pgLockAcquiredPromise;
      try {
        const pgReplica2 = createMessageRetentionService({
          prisma,
          logger,
          pgLockNamespace: pgOnlyLockKey,
          now: () => now,
        });
        const pgBlocked = await pgReplica2.runCleanupOnce();
        expect(pgBlocked.skippedDueToLock).toBe(true);
        expect(pgBlocked.failedDeletionCount).toBe(0);
      } finally {
        releasePgLock();
        await pgHolderPromise;
      }

      // 13 & 14. Cleanup continues after application restart AND works without incoming Telegram traffic!
      // Advance controllable clock by 2 minutes so `freshMsg` + `freshDelivery` (23h59m at `now`) cross 24h!
      const restartedNow = new Date(baseNowMs + 2 * 60_000);
      const restartedService = createMessageRetentionService({
        prisma,
        logger,
        pgLockNamespace: LOCK_KEY,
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
        expect(await prisma.delivery.findUnique({ where: { id: freshDelivery.id } })).toBeNull();
        expect(
          await prisma.deliveryAttempt.findUnique({ where: { id: freshAttempt.id } }),
        ).toBeNull();
        expect(await prisma.incomingMessage.findUnique({ where: { id: freshMsg.id } })).toBeNull();
        expect(
          await prisma.translation.findUnique({ where: { id: freshTranslation.id } }),
        ).toBeNull();
      } finally {
        await restartedService.stop();
      }
    }, 120_000);

    it('verifies live Redis + BullMQ completed/failed job cleanup, active job protection, Redis cache/receipt cleanup, and Redis replica lock when Redis is reachable', async () => {
      if (!redisAvailable || !queueRegistry) {
        return;
      }

      const prisma = app.db.prisma;
      const redis = app.redis.getQueueConnection();
      const receiptStore = createRedisDeliveryReceiptStore(app.redis, logger, {
        prefix: RECEIPT_PREFIX,
      });
      const baseNowMs = Date.now();
      const age26h = new Date(baseNowMs - 26 * HOUR_MS);

      const user = await app.repositories.users.upsertByTelegramUserId({
        telegramUserId: String(961_000_000 + RUN_SEED),
        username: `ret_redis_user_${RUN_ID}`,
        firstName: 'RedisRetentionTester',
      });
      createdUserIds.push(user.id);

      const source = await app.repositories.sources.registerActiveForUser({
        userId: user.id,
        telegramChannelId: String(-1009611000000 - RUN_SEED),
        title: 'Redis Retention Source',
        verifiedAt: age26h,
      });
      const destination = await app.repositories.destinations.createForUser({
        userId: user.id,
        telegramChannelId: String(-1009612000000 - RUN_SEED),
        title: 'Redis Retention Dest',
        targetLanguage: 'es',
        botCanPost: true,
        lastVerifiedAt: age26h,
      });

      const oldMsg = await prisma.incomingMessage.create({
        data: {
          userId: user.id,
          sourceId: source.id,
          telegramChannelId: source.telegramChannelId,
          telegramMessageId: '3001',
          messageType: IncomingMessageType.TEXT,
          textContent: `Redis old text ${RUN_ID}`,
          contentFingerprint: `fp-redis-old-${RUN_ID}`,
          status: IncomingMessageStatus.PROCESSED,
          receivedAt: age26h,
          createdAt: age26h,
        },
      });
      const oldTr = await prisma.translation.create({
        data: {
          sourceIncomingMessageId: oldMsg.id,
          contentFingerprint: `fp-redis-old-${RUN_ID}`,
          configFingerprint: 'default',
          targetLanguage: 'es',
          translatedContent: `Texto viejo ${RUN_ID}`,
          provider: PROVIDER_TAG,
          status: TranslationStatus.COMPLETED,
          createdAt: age26h,
        },
      });
      const oldDel = await prisma.delivery.create({
        data: {
          userId: user.id,
          incomingMessageId: oldMsg.id,
          destinationId: destination.id,
          translationId: oldTr.id,
          idempotencyKey: `ret-redis-del-${RUN_ID}`,
          status: DeliveryStatus.DELIVERED,
          telegramDestinationMessageId: '7001',
          createdAt: age26h,
          deliveredAt: age26h,
        },
      });
      const trRedisKey = buildTranslationRedisCacheKey(TRANSLATION_CACHE_PREFIX, {
        contentFingerprint: oldTr.contentFingerprint,
        configFingerprint: oldTr.configFingerprint,
        targetLanguage: oldTr.targetLanguage,
        provider: oldTr.provider,
      });
      await redis.set(
        trRedisKey,
        JSON.stringify({
          translatedContent: 'cached',
          sourceLanguage: 'en',
          sameLanguageBypass: false,
        }),
        'EX',
        3_600,
      );
      await receiptStore.save({
        deliveryId: oldDel.id,
        telegramDestinationMessageId: '7001',
        attemptToken: 'tok-r',
        deliveredAt: age26h.toISOString(),
      });

      let releaseActiveJob!: () => void;
      const activeJobHold = new Promise<void>((resolve) => {
        releaseActiveJob = resolve;
      });
      let notifyActiveJobStarted!: () => void;
      const activeJobStarted = new Promise<void>((resolve) => {
        notifyActiveJobStarted = resolve;
      });

      const workerConn = app.redis.createWorkerConnection(`ret-test-${RUN_ID}`);
      const testWorker = new Worker(
        queueRegistry.deliveries.name,
        async (job) => {
          if (job.id === `ret-active-job-${RUN_ID}`) {
            notifyActiveJobStarted();
            await activeJobHold;
            return { ok: true };
          }
          if (job.id === `ret-fail-job-${RUN_ID}`) {
            throw new Error('Simulated permanent failure');
          }
          return { ok: true };
        },
        { connection: workerConn, prefix: QUEUE_PREFIX, concurrency: 3 },
      );

      try {
        await testWorker.waitUntilReady();

        const completedJob = await queueRegistry.enqueueDelivery(
          {
            deliveryRecordId: `bull-done-${RUN_ID}`,
            userId: user.id,
            incomingPostId: oldMsg.id,
            destinationChannelId: destination.id,
            targetLanguage: 'es',
            enqueuedAt: baseNowMs,
          },
          { jobId: `ret-done-job-${RUN_ID}`, attempts: 1 },
        );
        const failedJob = await queueRegistry.enqueueDelivery(
          {
            deliveryRecordId: `bull-fail-${RUN_ID}`,
            userId: user.id,
            incomingPostId: oldMsg.id,
            destinationChannelId: destination.id,
            targetLanguage: 'es',
            enqueuedAt: baseNowMs,
          },
          { jobId: `ret-fail-job-${RUN_ID}`, attempts: 1 },
        );
        const activeJob = await queueRegistry.enqueueDelivery(
          {
            deliveryRecordId: `bull-active-${RUN_ID}`,
            userId: user.id,
            incomingPostId: `active-im-${RUN_ID}`,
            destinationChannelId: destination.id,
            targetLanguage: 'es',
            enqueuedAt: baseNowMs,
          },
          { jobId: `ret-active-job-${RUN_ID}`, attempts: 1 },
        );

        const completedJobId = completedJob.id ?? `ret-done-job-${RUN_ID}`;
        const failedJobId = failedJob.id ?? `ret-fail-job-${RUN_ID}`;
        const activeJobId = activeJob.id ?? `ret-active-job-${RUN_ID}`;

        await activeJobStarted;
        const waitDeadline = Date.now() + 10_000;
        while (Date.now() < waitDeadline) {
          const [cState, fState] = await Promise.all([
            queueRegistry.deliveries.getJob(completedJobId).then((j) => j?.getState()),
            queueRegistry.deliveries.getJob(failedJobId).then((j) => j?.getState()),
          ]);
          if (cState === 'completed' && fState === 'failed') break;
          await new Promise((r) => setTimeout(r, 50));
        }

        const service = createMessageRetentionService({
          prisma,
          redisManager: app.redis,
          queueRegistry,
          logger,
          lockKey: LOCK_KEY,
          translationCachePrefix: TRANSLATION_CACHE_PREFIX,
          deliveryReceiptPrefix: RECEIPT_PREFIX,
          now: () => new Date(baseNowMs + 25 * HOUR_MS),
        });

        const res = await service.runCleanupOnce();
        expect(res.failedDeletionCount).toBe(0);
        expect(res.breakdown.redisTranslationKeysDeleted).toBeGreaterThanOrEqual(1);
        expect(res.breakdown.redisDeliveryReceiptsDeleted).toBeGreaterThanOrEqual(1);
        expect(res.breakdown.redisCompletedJobsRemoved).toBeGreaterThanOrEqual(1);
        expect(res.breakdown.redisFailedJobsRemoved).toBeGreaterThanOrEqual(1);
        expect(await redis.get(trRedisKey)).toBeNull();
        expect(await receiptStore.get(oldDel.id)).toBeNull();
        expect(await queueRegistry.deliveries.getJob(completedJobId)).toBeNull();
        expect(await queueRegistry.deliveries.getJob(failedJobId)).toBeNull();
        // Active BullMQ job is NEVER prematurely removed!
        const activeAfter = await queueRegistry.deliveries.getJob(activeJobId);
        expect(activeAfter).not.toBeNull();
        expect(await activeAfter?.getState()).toBe('active');

        // Multi-replica Redis lock contention test
        const replicaLock = createRedisRetentionLock({
          redisManager: app.redis,
          lockKey: LOCK_KEY,
          logger,
        });
        const heldToken = await replicaLock.acquire(30_000);
        expect(heldToken).not.toBeNull();
        try {
          const blocked = await service.runCleanupOnce();
          expect(blocked.skippedDueToLock).toBe(true);
          expect(blocked.failedDeletionCount).toBe(0);
        } finally {
          if (heldToken) await replicaLock.release(heldToken);
        }
      } finally {
        releaseActiveJob();
        await testWorker.close().catch(() => undefined);
        await app.redis.releaseConnection(workerConn).catch(() => undefined);
      }
    }, 60_000);
  },
);
