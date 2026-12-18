import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../src/config/logger.js';
import { createDatabaseClient, type DatabaseClient } from '../../src/database/prisma.js';
import { TelegramDeliveryError } from '../../src/distribution/delivery-errors.js';
import {
  AccountAccessState,
  DeliveryStatus,
  IncomingMessageStatus,
  IncomingMessageType,
  OutboxQueue,
  OutboxStatus,
  PaymentOrderStatus,
  TranslationStatus,
} from '../../src/generated/prisma/client.js';
import { createDeliveryRecoveryService } from '../../src/reliability/recovery.service.js';
import { createRepositories, type Repositories } from '../../src/repositories/index.js';
import {
  createAdminAuthService,
  createAdminService,
  type AdminActorInput,
  type AdminAuthService,
  type AdminService,
} from '../../src/services/admin/index.js';
import {
  computeHeleketSignature,
  createBillingService,
  createEntitlementService,
  createHeleketClient,
  createPaymentReconciliationService,
  type BillingService,
  type EntitlementService,
  type HeleketClient,
} from '../../src/services/billing/index.js';
import type {
  DeliveryReceipt,
  DeliveryReceiptStore,
} from '../../src/services/distribution/delivery-receipt.store.js';
import {
  createPipelineStageService,
  type DeliveryStageExecutor,
  type TranslationStageExecutor,
} from '../../src/services/distribution/pipeline-stages.service.js';
import { createSourcePostIngestionService } from '../../src/services/source/source-post-ingestion.service.js';
import { TranslationError } from '../../src/translation/errors.js';
import { AdminAuthorizationError } from '../../src/utils/errors.js';

dotenv.config({ quiet: true });

const DATABASE_URL = process.env['DATABASE_URL'];
const TEST_RUN_ID = randomUUID().slice(0, 8);
const RUN_SEED = Number.parseInt(TEST_RUN_ID, 16) % 100_000;
const HELEKET_MERCHANT_ID = '77777777-8888-9999-aaaa-bbbbbbbbbbbb';
const HELEKET_API_KEY = `hk_phase7_audit_${TEST_RUN_ID}`;
const ADMIN_PASSWORD = `Phase7AuditSecret#${TEST_RUN_ID}!99`;
const ADMIN_TG_ID = String(9_770_000_000 + RUN_SEED);

function makeTgUserId(offset: number): string {
  return String(9_700_000_000 + RUN_SEED * 100 + offset);
}

function makeChannelId(offset: number): string {
  return `-100${9_800_000_000 + RUN_SEED * 100 + offset}`;
}

function makeSignedHeleketWebhook(payload: Record<string, unknown>): string {
  const sign = computeHeleketSignature(JSON.stringify(payload), HELEKET_API_KEY);
  return JSON.stringify({ ...payload, sign });
}

function createInMemoryReceiptStore(options?: {
  readonly shouldFail?: () => boolean;
}): DeliveryReceiptStore {
  const store = new Map<string, DeliveryReceipt>();
  return {
    save(receipt) {
      if (options?.shouldFail?.()) {
        return Promise.resolve(); // Real Redis receipt store swallows errors best-effort.
      }
      store.set(receipt.deliveryId, receipt);
      return Promise.resolve();
    },
    get(deliveryId) {
      if (options?.shouldFail?.()) {
        return Promise.resolve(null); // Real Redis receipt store returns null when Redis is unreachable.
      }
      return Promise.resolve(store.get(deliveryId) ?? null);
    },
    clear(deliveryId) {
      if (options?.shouldFail?.()) {
        return Promise.resolve();
      }
      store.delete(deliveryId);
      return Promise.resolve();
    },
  };
}

describe('Phase 7: Final Production Audit — Multi-User Isolation, Media Billing, Reconnection & Failure Recovery (Live Neon)', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
  const createdUserIds: string[] = [];
  const notifications: Array<{ telegramUserId: string; text: string }> = [];

  let db: DatabaseClient | undefined;
  let repos: Repositories;
  let entitlementService: EntitlementService;
  let billingService: BillingService;
  let heleketClient: HeleketClient;
  let adminAuthService: AdminAuthService;
  let adminService: AdminService;
  let invoiceSeq = 1;
  let heleketMode: 'ok' | 'fail_503' = 'ok';
  const infoStatusByOrder = new Map<
    string,
    {
      status: string;
      amount: string;
      currency: string;
      txid: string;
      uuid: string;
      isFinal: boolean;
    }
  >();

  function buildHeleketFetch(): typeof fetch {
    return vi.fn<typeof fetch>((input, init) => {
      if (heleketMode === 'fail_503') {
        return Promise.resolve(new Response('Service Unavailable', { status: 503 }));
      }
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const bodyStr = typeof init?.body === 'string' ? init.body : '{}';
      const reqBody = JSON.parse(bodyStr) as { order_id?: string; uuid?: string };

      if (url.endsWith('/v1/payment/info')) {
        const key = reqBody.order_id ?? '';
        const info = infoStatusByOrder.get(key);
        if (!info) {
          return Promise.resolve(new Response('Not found', { status: 404 }));
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              state: 0,
              result: {
                uuid: info.uuid,
                order_id: key,
                payment_status: info.status,
                status: info.status,
                amount: info.amount,
                currency: info.currency,
                payment_amount: info.amount,
                payment_amount_usd: info.amount,
                payer_currency: 'USDT',
                network: 'tron',
                txid: info.txid,
                is_final: info.isFinal,
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
      }

      const invUuid = `hk_p7_${TEST_RUN_ID}_${invoiceSeq++}`;
      return Promise.resolve(
        new Response(
          JSON.stringify({
            state: 0,
            result: {
              uuid: invUuid,
              order_id: reqBody.order_id ?? 'unknown',
              url: `https://pay.heleket.com/pay/${invUuid}`,
              status: 'check',
              expired_at: Math.floor(Date.now() / 1000) + 3600,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    });
  }

  beforeAll(async () => {
    if (!DATABASE_URL) {
      throw new Error('DATABASE_URL is required for Phase 7 live Neon integration audit');
    }

    db = createDatabaseClient(DATABASE_URL, logger);
    await db.ping();
    repos = createRepositories(db.prisma, {
      albumCollectionWindowMs: 50,
      albumMaxWaitMs: 100,
    });

    heleketClient = createHeleketClient({
      merchantId: HELEKET_MERCHANT_ID,
      paymentApiKey: HELEKET_API_KEY,
      fetchImpl: buildHeleketFetch(),
      logger,
    });

    entitlementService = createEntitlementService({
      prisma: db.prisma,
      logger,
      defaultBillingConfig: {
        lifetimePriceCents: 50_000,
        lifetimeCurrency: 'USD',
        lifetimeBonusCredits: 2_000,
        creditsPerDelivery: 1,
        creditsPerUsd: 100,
      },
      adminTelegramUserIds: [ADMIN_TG_ID],
    });

    billingService = createBillingService({
      prisma: db.prisma,
      entitlementService,
      heleketClient,
      notifyUser: (telegramUserId, text) => {
        notifications.push({ telegramUserId, text });
        return Promise.resolve();
      },
      logger,
    });

    adminAuthService = createAdminAuthService({
      adminPassword: ADMIN_PASSWORD,
      prisma: db.prisma,
      logger,
    });
    adminService = createAdminService({
      prisma: db.prisma,
      entitlementService,
      adminAuthService,
      logger,
    });
  }, 30_000);

  afterAll(async () => {
    if (!DATABASE_URL) {
      return;
    }
    const cleanupDb = createDatabaseClient(DATABASE_URL, logger);
    try {
      await cleanupDb.prisma.adminAuditLog
        .deleteMany({ where: { adminTelegramUserId: ADMIN_TG_ID } })
        .catch(() => undefined);
      if (createdUserIds.length > 0) {
        await cleanupDb.prisma.paymentWebhookEvent
          .deleteMany({
            where: {
              paymentOrder: { userId: { in: createdUserIds } },
            },
          })
          .catch(() => undefined);
        await cleanupDb.prisma.creditReservation.deleteMany({
          where: { userId: { in: createdUserIds } },
        });
        await cleanupDb.prisma.adminCreditGrant.deleteMany({
          where: { userId: { in: createdUserIds } },
        });
        await cleanupDb.prisma.creditTransaction.deleteMany({
          where: { userId: { in: createdUserIds } },
        });
        await cleanupDb.prisma.paymentOrder.deleteMany({
          where: { userId: { in: createdUserIds } },
        });
        await cleanupDb.prisma.user.deleteMany({
          where: { id: { in: createdUserIds } },
        });
      }
    } finally {
      await cleanupDb.disconnect();
      if (db) {
        await db.disconnect().catch(() => undefined);
      }
    }
  }, 30_000);

  async function drainOutboxForUsers(
    prisma: DatabaseClient['prisma'],
    stages: ReturnType<typeof createPipelineStageService>,
    userIds: readonly string[],
  ): Promise<void> {
    for (let pass = 0; pass < 12; pass += 1) {
      const linkedTranslations = await prisma.translation.findMany({
        where: {
          OR: [
            { deliveries: { some: { userId: { in: [...userIds] } } } },
            { deliveryMediaItems: { some: { delivery: { userId: { in: [...userIds] } } } } },
          ],
        },
        select: { id: true },
      });
      const translationIds = linkedTranslations.map((t) => t.id);

      const pending = await prisma.outboxEvent.findMany({
        where: {
          status: OutboxStatus.PENDING,
          OR: [
            { userId: { in: [...userIds] } },
            ...(translationIds.length > 0
              ? [{ queue: OutboxQueue.TRANSLATIONS, aggregateId: { in: translationIds } }]
              : []),
          ],
        },
        orderBy: { createdAt: 'asc' },
      });
      if (pending.length === 0) {
        break;
      }

      await Promise.all(
        pending.map(async (evt) => {
          const payload = evt.payloadJson as Record<string, unknown>;
          if (evt.queue === OutboxQueue.INCOMING_POSTS) {
            await stages.processIncomingPost(payload as never);
          } else if (evt.queue === OutboxQueue.USER_DISTRIBUTION) {
            await stages.prepareUserDistribution(payload as never);
          } else if (evt.queue === OutboxQueue.TRANSLATIONS) {
            await stages.executeTranslation(payload as never, {
              jobId: evt.jobId,
              attemptsMade: 0,
              maxAttempts: 5,
            });
          } else {
            await stages.executeDelivery(payload as never, {
              jobId: evt.jobId,
              attemptsMade: 0,
              maxAttempts: 5,
            });
          }
          await prisma.outboxEvent.update({
            where: { id: evt.id },
            data: { status: OutboxStatus.DISPATCHED, dispatchedAt: new Date() },
          });
        }),
      );
    }
  }

  it('1, 2, 4 & 8. Enforces multi-user A/B/C isolation on the same shared source channel, bills 1 credit per destination across text/photo/video/document/album, and preserves lifetime durability across DB reconnection & restart', async () => {
    if (!db) throw new Error('DB not initialized');
    const prisma = db.prisma;

    // Create 3 distinct users sharing the EXACT SAME source channel
    const userA = await repos.users.upsertByTelegramUserId({
      telegramUserId: makeTgUserId(1),
      username: `audit_user_a_${TEST_RUN_ID}`,
      firstName: 'UserA',
    });
    const userB = await repos.users.upsertByTelegramUserId({
      telegramUserId: makeTgUserId(2),
      username: `audit_user_b_${TEST_RUN_ID}`,
      firstName: 'UserB',
    });
    const userC = await repos.users.upsertByTelegramUserId({
      telegramUserId: makeTgUserId(3),
      username: `audit_user_c_${TEST_RUN_ID}`,
      firstName: 'UserC',
    });
    createdUserIds.push(userA.id, userB.id, userC.id);

    // USER A: Purchase $500 lifetime (+2,000 bonus credits) + $10 credit pack (+1,000 purchased credits) = 3,000 credits
    const ltInit = await billingService.initiateLifetimePurchase(userA.id);
    expect(ltInit.ok).toBe(true);
    if (!ltInit.ok) throw new Error('Expected lifetime init ok');
    const ltWebhook = makeSignedHeleketWebhook({
      uuid: ltInit.order.providerInvoiceId,
      order_id: ltInit.order.orderNumber,
      status: 'paid',
      amount: '500.00',
      currency: 'USD',
      payment_amount: '500.00',
      payment_amount_usd: '500.00',
      payer_currency: 'USDT',
      network: 'tron',
      txid: `0xlt_p7_${TEST_RUN_ID}`,
      is_final: true,
    });
    const ltSettled = await billingService.processVerifiedHeleketWebhook(ltWebhook);
    expect(ltSettled.status).toBe('settled');

    const packInit = await billingService.initiateCreditPackPurchase(userA.id, 'pack_1000');
    expect(packInit.ok).toBe(true);
    if (!packInit.ok) throw new Error('Expected pack init ok');
    const packWebhook = makeSignedHeleketWebhook({
      uuid: packInit.order.providerInvoiceId,
      order_id: packInit.order.orderNumber,
      status: 'paid',
      amount: '10.00',
      currency: 'USD',
      payment_amount: '10.00',
      payment_amount_usd: '10.00',
      payer_currency: 'USDT',
      network: 'tron',
      txid: `0xcr_p7_${TEST_RUN_ID}`,
      is_final: true,
    });
    const packSettled = await billingService.processVerifiedHeleketWebhook(packWebhook);
    expect(packSettled.status).toBe('settled');

    // USER C: Grant administrator exemption via password-authenticated AdminService
    const adminAuth = await adminAuthService.authenticate({
      telegramUserId: ADMIN_TG_ID,
      chatType: 'private',
      password: ADMIN_PASSWORD,
    });
    expect(adminAuth.ok).toBe(true);
    if (!adminAuth.ok) throw new Error('Expected admin auth ok');
    const adminActor: AdminActorInput = {
      telegramUserId: ADMIN_TG_ID,
      chatType: 'private',
      sessionId: adminAuth.session.sessionId,
    };
    await adminService.addExemption(adminActor, {
      targetUserId: userC.id,
      reason: 'Phase 7 audit partner exemption',
    });

    // Register the EXACT SAME shared source channel for Users A, B, and C!
    const sharedSourceChannelId = makeChannelId(1);
    await repos.sources.registerActiveForUser({
      userId: userA.id,
      telegramChannelId: sharedSourceChannelId,
      title: 'Shared Global Source',
      username: 'shared_global_src',
    });
    await repos.sources.registerActiveForUser({
      userId: userB.id,
      telegramChannelId: sharedSourceChannelId,
      title: 'Shared Global Source',
      username: 'shared_global_src',
    });
    await repos.sources.registerActiveForUser({
      userId: userC.id,
      telegramChannelId: sharedSourceChannelId,
      title: 'Shared Global Source',
      username: 'shared_global_src',
    });

    // User A: 2 destinations (ES & FR); User B: 1 destination (ES); User C: 1 destination (DE)
    const destA1 = await repos.destinations.createForUser({
      userId: userA.id,
      telegramChannelId: makeChannelId(11),
      title: 'UserA Spanish',
      targetLanguage: 'es',
      botCanPost: true,
    });
    const destA2 = await repos.destinations.createForUser({
      userId: userA.id,
      telegramChannelId: makeChannelId(12),
      title: 'UserA French',
      targetLanguage: 'fr',
      botCanPost: true,
    });
    const destB1 = await repos.destinations.createForUser({
      userId: userB.id,
      telegramChannelId: makeChannelId(21),
      title: 'UserB Spanish',
      targetLanguage: 'es',
      botCanPost: true,
    });
    const destC1 = await repos.destinations.createForUser({
      userId: userC.id,
      telegramChannelId: makeChannelId(31),
      title: 'UserC German',
      targetLanguage: 'de',
      botCanPost: true,
    });

    // Cross-user isolation checks BEFORE distribution
    expect(await billingService.getOrderForUser(userB.id, ltInit.order.id)).toBeNull();
    expect(await billingService.getOrderForUser(userC.id, ltInit.order.id)).toBeNull();
    expect(await billingService.getOrderForUser(userA.id, ltInit.order.id)).not.toBeNull();
    expect(await repos.destinations.findByIdForUser(destA1.id, userB.id)).toBeNull();
    expect(await repos.destinations.findByIdForUser(destB1.id, userA.id)).toBeNull();
    expect(await repos.destinations.findByIdForUser(destC1.id, userB.id)).toBeNull();

    // Wire real ingestion & pipeline stages with mocked Telegram/Translation executors
    const deliveredRecords: Array<{
      userId: string;
      destChannelId: string;
      type: IncomingMessageType;
    }> = [];
    let sentMsgId = 90_000;
    const translationExecutor: TranslationStageExecutor = {
      provider: `p7-mock-${TEST_RUN_ID}`,
      translate(req) {
        return Promise.resolve({
          translatedContent: `[${req.targetLanguage.toUpperCase()}] ${req.content}`,
          detectedSourceLanguage: 'en',
        });
      },
    };
    const deliveryExecutor: DeliveryStageExecutor = {
      deliver(req) {
        deliveredRecords.push({
          userId: req.delivery.userId,
          destChannelId: req.destination.telegramChannelId,
          type: req.incomingMessage.messageType,
        });
        const baseId = sentMsgId++;
        if (req.albumItems && req.albumItems.length > 0) {
          return Promise.resolve({
            telegramDestinationMessageId: String(baseId),
            telegramDestinationMessageIds: req.albumItems.map((_, idx) => String(baseId + idx)),
            destinationMediaGroupId: `mg_p7_${baseId}`,
            deliveredItems: req.albumItems.map((item, idx) => ({
              incomingMessageId: item.incomingMessage.id,
              sourceTelegramMessageId: item.incomingMessage.telegramMessageId,
              destinationTelegramMessageId: String(baseId + idx),
              destinationMediaGroupId: `mg_p7_${baseId}`,
              itemOrder: item.itemOrder,
            })),
          });
        }
        return Promise.resolve({ telegramDestinationMessageId: String(baseId) });
      },
    };

    const ingestionService = createSourcePostIngestionService({
      sourceRepository: repos.sources,
      incomingMessageRepository: repos.incomingMessages,
      entitlementService,
      logger,
    });
    const stages = createPipelineStageService({
      prisma,
      repositories: repos,
      deliveryReceiptStore: createInMemoryReceiptStore(),
      logger,
      translationExecutor,
      deliveryExecutor,
      entitlementService,
    });

    const baseUpdate = 550_000 + RUN_SEED * 10;
    const chatObj = {
      id: Number(sharedSourceChannelId),
      type: 'channel' as const,
      title: 'Shared Global Source',
    };

    // 1) TEXT post
    await ingestionService.handleChannelUpdate({
      update_id: baseUpdate + 1,
      channel_post: {
        message_id: 101,
        date: Math.floor(Date.now() / 1000),
        chat: chatObj,
        text: 'Hello text update from shared source',
      },
    });
    // 2) PHOTO post
    await ingestionService.handleChannelUpdate({
      update_id: baseUpdate + 2,
      channel_post: {
        message_id: 102,
        date: Math.floor(Date.now() / 1000),
        chat: chatObj,
        caption: 'Breaking chart photo',
        photo: [
          {
            file_id: 'AgAC_photo_p7_1',
            file_unique_id: 'uniq_photo_p7_1',
            width: 800,
            height: 600,
          },
        ],
      },
    });
    // 3) VIDEO post
    await ingestionService.handleChannelUpdate({
      update_id: baseUpdate + 3,
      channel_post: {
        message_id: 103,
        date: Math.floor(Date.now() / 1000),
        chat: chatObj,
        caption: 'Market recap video',
        video: {
          file_id: 'BAAC_video_p7_1',
          file_unique_id: 'uniq_video_p7_1',
          width: 1280,
          height: 720,
          duration: 30,
        },
      },
    });
    // 4) DOCUMENT post
    await ingestionService.handleChannelUpdate({
      update_id: baseUpdate + 4,
      channel_post: {
        message_id: 104,
        date: Math.floor(Date.now() / 1000),
        chat: chatObj,
        caption: 'Quarterly PDF report',
        document: {
          file_id: 'BQAC_doc_p7_1',
          file_unique_id: 'uniq_doc_p7_1',
          file_name: 'report.pdf',
        },
      },
    });
    // 5) 3-photo MEDIA ALBUM
    const albumGroupId = `mg_p7_${TEST_RUN_ID}`;
    for (let idx = 0; idx < 3; idx += 1) {
      await ingestionService.handleChannelUpdate({
        update_id: baseUpdate + 5 + idx,
        channel_post: {
          message_id: 105 + idx,
          date: Math.floor(Date.now() / 1000),
          chat: chatObj,
          media_group_id: albumGroupId,
          ...(idx === 0 ? { caption: '3-photo album caption' } : {}),
          photo: [
            {
              file_id: `AgAC_album_${TEST_RUN_ID}_${idx}`,
              file_unique_id: `uniq_album_${TEST_RUN_ID}_${idx}`,
              width: 800,
              height: 600,
            },
          ],
        },
      });
    }

    // Allow short album collection window (50ms) to elapse, then drain all outbox stages
    await new Promise((resolve) => setTimeout(resolve, 120));
    await drainOutboxForUsers(prisma, stages, [userA.id, userB.id, userC.id]);

    // Verify exact isolated delivery counts & billing!
    const userADeliveries = deliveredRecords.filter((d) => d.userId === userA.id);
    const userBDeliveries = deliveredRecords.filter((d) => d.userId === userB.id);
    const userCDeliveries = deliveredRecords.filter((d) => d.userId === userC.id);

    // User A: 5 logical posts (text, photo, video, document, 3-photo album) x 2 destinations = 10 deliveries!
    expect(userADeliveries).toHaveLength(10);
    expect(
      userADeliveries.every(
        (d) =>
          d.destChannelId === destA1.telegramChannelId ||
          d.destChannelId === destA2.telegramChannelId,
      ),
    ).toBe(true);

    // User B: PAYMENT_REQUIRED -> 0 deliveries! Cannot ride on User C's exemption!
    expect(userBDeliveries).toHaveLength(0);

    // User C: EXEMPT -> 5 logical posts x 1 destination = 5 deliveries, 0 credit deductions!
    expect(userCDeliveries).toHaveLength(5);
    expect(userCDeliveries.every((d) => d.destChannelId === destC1.telegramChannelId)).toBe(true);

    // Check exact credit balances in PostgreSQL:
    // User A started with 3,000 (2,000 lifetime complimentary + 1,000 purchased).
    // 10 deliveries deducted EXACTLY 10 credits from lifetime complimentary -> 1,990 complimentary + 1,000 purchased = 2,990!
    const snapA = await entitlementService.getAccountEntitlement(userA.id);
    expect(snapA.accessState).toBe(AccountAccessState.LIFETIME_ACTIVE);
    expect(snapA.creditBalance).toBe(2_990);
    expect(snapA.complimentaryCreditBalance).toBe(1_990);
    expect(snapA.purchasedCreditBalance).toBe(1_000);
    expect(snapA.reservedCreditBalance).toBe(0);

    const snapB = await entitlementService.getAccountEntitlement(userB.id);
    expect(snapB.accessState).toBe(AccountAccessState.PAYMENT_REQUIRED);
    expect(snapB.creditBalance).toBe(0);

    const snapC = await entitlementService.getAccountEntitlement(userC.id);
    expect(snapC.accessState).toBe(AccountAccessState.EXEMPT);
    expect(snapC.creditBalance).toBe(0);
    const userCTxs = await billingService.listCreditTransactions(userC.id, 10);
    expect(userCTxs).toHaveLength(0);

    // SIMULATE FULL APPLICATION RESTART & DATABASE RECONNECTION!
    if (!DATABASE_URL) throw new Error('DATABASE_URL is required');
    await db.disconnect();
    db = createDatabaseClient(DATABASE_URL, logger);
    await db.ping();
    repos = createRepositories(db.prisma);

    const restartedEntitlement = createEntitlementService({
      prisma: db.prisma,
      logger,
      defaultBillingConfig: {
        lifetimePriceCents: 50_000,
        lifetimeCurrency: 'USD',
        lifetimeBonusCredits: 2_000,
        creditsPerDelivery: 1,
        creditsPerUsd: 100,
      },
      adminTelegramUserIds: [ADMIN_TG_ID],
    });
    const restartedBilling = createBillingService({
      prisma: db.prisma,
      entitlementService: restartedEntitlement,
      heleketClient,
      notifyUser: (telegramUserId, text) => {
        notifications.push({ telegramUserId, text });
        return Promise.resolve();
      },
      logger,
    });
    const restartedAdminAuth = createAdminAuthService({
      adminPassword: ADMIN_PASSWORD,
      prisma: db.prisma,
      logger,
    });

    // Lifetime access & exact credit balance survive DB reconnection & restart!
    const postRestartSnapA = await restartedEntitlement.getAccountEntitlement(userA.id);
    expect(postRestartSnapA.accessState).toBe(AccountAccessState.LIFETIME_ACTIVE);
    expect(postRestartSnapA.lifetimeActive).toBe(true);
    expect(postRestartSnapA.lifetimePurchasedAt).not.toBeNull();
    expect(postRestartSnapA.creditBalance).toBe(2_990);

    // Replaying lifetime webhook AFTER restart grants 0 extra bonus credits & 0 extra notifications!
    const notifCountBeforeReplay = notifications.length;
    const replayed = await restartedBilling.processVerifiedHeleketWebhook(ltWebhook);
    expect(replayed.status).toBe('duplicate_ignored');
    expect((await restartedEntitlement.getAccountEntitlement(userA.id)).creditBalance).toBe(2_990);
    expect(notifications).toHaveLength(notifCountBeforeReplay);

    // Existing lifetime user attempting another lifetime purchase after restart is blocked!
    const secondLt = await restartedBilling.initiateLifetimePurchase(userA.id);
    expect(secondLt.ok).toBe(false);
    if (!secondLt.ok) {
      expect(secondLt.reason).toBe('ALREADY_LIFETIME_ACTIVE');
    }

    // Previous administrator session from BEFORE restart is invalidated!
    await expect(restartedAdminAuth.assertAuthorized(adminActor)).rejects.toThrow(
      AdminAuthorizationError,
    );

    // Rebind module-level handles to the reconnected DB for test 2
    entitlementService = restartedEntitlement;
    billingService = restartedBilling;
    adminAuthService = restartedAdminAuth;
    adminService = createAdminService({
      prisma: db.prisma,
      entitlementService,
      adminAuthService,
      logger,
    });
  }, 120_000);

  it('9. Recovers safely from PostgreSQL blip, Redis outage, worker crash (pre/post-send), Heleket API 503, delayed webhook, Telegram 500, and translation outage with ZERO double-charges or duplicate grants', async () => {
    if (!db) throw new Error('DB not initialized');
    const prisma = db.prisma;

    const user = await repos.users.upsertByTelegramUserId({
      telegramUserId: makeTgUserId(40),
      username: `audit_recovery_${TEST_RUN_ID}`,
      firstName: 'RecoveryUser',
    });
    createdUserIds.push(user.id);

    // Activate lifetime access (+2,000 credits)
    const ltInit = await billingService.initiateLifetimePurchase(user.id);
    if (!ltInit.ok) throw new Error('Lifetime init failed');
    const ltSettled = await billingService.processVerifiedHeleketWebhook(
      makeSignedHeleketWebhook({
        uuid: ltInit.order.providerInvoiceId,
        order_id: ltInit.order.orderNumber,
        status: 'paid',
        amount: '500.00',
        currency: 'USD',
        payment_amount: '500.00',
        payment_amount_usd: '500.00',
        payer_currency: 'USDT',
        txid: `0xrec_lt_${TEST_RUN_ID}`,
        is_final: true,
      }),
    );
    expect(ltSettled.status).toBe('settled');

    const src = await repos.sources.registerActiveForUser({
      userId: user.id,
      telegramChannelId: makeChannelId(40),
      title: 'Recovery Source',
    });
    const dest = await repos.destinations.createForUser({
      userId: user.id,
      telegramChannelId: makeChannelId(41),
      title: 'Recovery Dest',
      targetLanguage: 'es',
      botCanPost: true,
    });

    // --- 9A. Heleket API interruption (503) during invoice creation -> fails safely, 0 credits granted ---
    heleketMode = 'fail_503';
    const failedPackInit = await billingService.initiateCreditPackPurchase(user.id, 'pack_1000');
    expect(failedPackInit.ok).toBe(false);
    if (!failedPackInit.ok) {
      expect(failedPackInit.reason).toBe('PAYMENT_PROVIDER_ERROR');
    }
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(2_000);

    // --- 9B. Heleket API 503 during reconciliation + Webhook delay -> recovers cleanly once API returns, then late webhook is duplicate_ignored ---
    heleketMode = 'ok';
    const delayedPackInit = await billingService.initiateCreditPackPurchase(user.id, 'pack_1000');
    expect(delayedPackInit.ok).toBe(true);
    if (!delayedPackInit.ok) throw new Error('Expected delayed pack init ok');

    const reconciler = createPaymentReconciliationService({
      prisma,
      billingService,
      paymentProvider: heleketClient,
      logger,
      requestDelayMs: 0,
    });

    // First sweep hits Heleket 503 -> error logged, durable pending order preserved!
    heleketMode = 'fail_503';
    const sweepDuringOutage = await reconciler.reconcilePendingOrdersOnce();
    expect(sweepDuringOutage.errors).toBeGreaterThanOrEqual(1);
    const stillPending = await billingService.getOrderForUser(user.id, delayedPackInit.order.id);
    expect(stillPending?.status).toBe(PaymentOrderStatus.AWAITING_PAYMENT);

    // Heleket recovers and reports `paid` on /v1/payment/info while webhook is still delayed
    heleketMode = 'ok';
    infoStatusByOrder.set(delayedPackInit.order.orderNumber, {
      uuid: delayedPackInit.order.providerInvoiceId ?? 'inv_delayed',
      status: 'paid',
      amount: '10.00',
      currency: 'USD',
      txid: `0xdelayed_${TEST_RUN_ID}`,
      isFinal: true,
    });
    const notifsBeforeSweep = notifications.length;
    const sweepRecovered = await reconciler.reconcilePendingOrdersOnce();
    expect(sweepRecovered.settled).toBe(1);
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(3_000);
    expect(notifications.length).toBe(notifsBeforeSweep + 1);

    // Delayed webhook arrives AFTER reconciliation already settled -> strictly duplicate_ignored, 0 extra credits, 0 extra notifications!
    const lateWebhookOutcome = await billingService.processVerifiedHeleketWebhook(
      makeSignedHeleketWebhook({
        uuid: delayedPackInit.order.providerInvoiceId,
        order_id: delayedPackInit.order.orderNumber,
        status: 'paid',
        amount: '10.00',
        currency: 'USD',
        payment_amount: '10.00',
        payment_amount_usd: '10.00',
        payer_currency: 'USDT',
        network: 'tron',
        txid: `0xdelayed_${TEST_RUN_ID}`,
        is_final: true,
      }),
    );
    expect(lateWebhookOutcome.status).toBe('duplicate_ignored');
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(3_000);
    expect(notifications.length).toBe(notifsBeforeSweep + 1);

    // Helper to create a ready delivery row for failure simulations
    let msgSeq = 500;
    async function createPendingDelivery(label: string) {
      const mId = String(msgSeq++);
      const incoming = await prisma.incomingMessage.create({
        data: {
          userId: user.id,
          sourceId: src.id,
          telegramChannelId: src.telegramChannelId,
          telegramMessageId: mId,
          messageType: IncomingMessageType.TEXT,
          textContent: label,
          status: IncomingMessageStatus.PROCESSING,
          payloadJson: { text: label },
        },
      });
      const translation = await prisma.translation.create({
        data: {
          sourceIncomingMessageId: incoming.id,
          contentFingerprint: `fp_${randomUUID().slice(0, 12)}`,
          configFingerprint: 'default',
          sourceLanguage: 'en',
          targetLanguage: 'es',
          translatedContent: `[ES] ${label}`,
          provider: `p7-recovery-${TEST_RUN_ID}`,
          status: TranslationStatus.COMPLETED,
        },
      });
      const delivery = await prisma.delivery.create({
        data: {
          userId: user.id,
          incomingMessageId: incoming.id,
          destinationId: dest.id,
          translationId: translation.id,
          status: DeliveryStatus.PENDING,
        },
      });
      return { incoming, translation, delivery };
    }

    // --- 9C. Translation provider interruption -> 0 credits charged on failure, 1 credit after retry ---
    let failTranslationOnce = true;
    const flakyTranslation: TranslationStageExecutor = {
      provider: `p7-flaky-tr-${TEST_RUN_ID}`,
      translate(req) {
        if (failTranslationOnce) {
          failTranslationOnce = false;
          return Promise.reject(
            new TranslationError('Simulated 503 translation outage', 'TRANSLATION_ERROR', {
              retryable: true,
            }),
          );
        }
        return Promise.resolve({
          translatedContent: `[ES] ${req.content}`,
          detectedSourceLanguage: 'en',
        });
      },
    };
    const trIncoming = await prisma.incomingMessage.create({
      data: {
        userId: user.id,
        sourceId: src.id,
        telegramChannelId: src.telegramChannelId,
        telegramMessageId: String(msgSeq++),
        messageType: IncomingMessageType.TEXT,
        textContent: 'Translation outage test',
        status: IncomingMessageStatus.PROCESSING,
        payloadJson: { text: 'Translation outage test' },
      },
    });
    const trFingerprint = `fp_tr_${randomUUID().slice(0, 12)}`;
    const pendingTranslation = await prisma.translation.create({
      data: {
        sourceIncomingMessageId: trIncoming.id,
        contentFingerprint: trFingerprint,
        configFingerprint: 'default',
        targetLanguage: 'es',
        provider: flakyTranslation.provider,
        status: TranslationStatus.PENDING,
      },
    });
    const trDelivery = await prisma.delivery.create({
      data: {
        userId: user.id,
        incomingMessageId: trIncoming.id,
        destinationId: dest.id,
        translationId: pendingTranslation.id,
        status: DeliveryStatus.PENDING,
      },
    });
    let tgCalls = 0;
    const okDeliveryExecutor: DeliveryStageExecutor = {
      deliver() {
        tgCalls += 1;
        return Promise.resolve({ telegramDestinationMessageId: String(70_000 + tgCalls) });
      },
    };
    let redisDown = false;
    const receiptStore = createInMemoryReceiptStore({ shouldFail: () => redisDown });
    const stages = createPipelineStageService({
      prisma,
      repositories: repos,
      deliveryReceiptStore: receiptStore,
      logger,
      translationExecutor: flakyTranslation,
      deliveryExecutor: okDeliveryExecutor,
      entitlementService,
    });

    await expect(
      stages.executeTranslation(
        {
          translationId: pendingTranslation.id,
          incomingPostId: trIncoming.id,
          targetLanguage: 'es',
          contentFingerprint: trFingerprint,
          profileHash: 'default',
          provider: flakyTranslation.provider,
          enqueuedAt: Date.now(),
        },
        { attemptsMade: 0, maxAttempts: 3 },
      ),
    ).rejects.toThrow(/translation outage/i);
    // 0 credits reserved or deducted during translation failure!
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(3_000);
    expect((await entitlementService.getAccountEntitlement(user.id)).reservedCreditBalance).toBe(0);

    // Retry translation -> succeeds -> deliver -> exact 1 credit deducted (3,000 -> 2,999)!
    await stages.executeTranslation(
      {
        translationId: pendingTranslation.id,
        incomingPostId: trIncoming.id,
        targetLanguage: 'es',
        contentFingerprint: trFingerprint,
        profileHash: 'default',
        provider: flakyTranslation.provider,
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 1, maxAttempts: 3 },
    );
    const trResult = await stages.executeDelivery(
      {
        deliveryRecordId: trDelivery.id,
        userId: user.id,
        incomingPostId: trIncoming.id,
        destinationChannelId: dest.id,
        translationId: pendingTranslation.id,
        targetLanguage: 'es',
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 0, maxAttempts: 5 },
    );
    expect(trResult.status).toBe('delivered');
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(2_999);

    // --- 9D. Telegram API interruption (transient 500) -> reservation released (0 charged), retry succeeds (1 charged: 2,999 -> 2,998) ---
    let failTelegramOnce = true;
    const flakyTelegramStages = createPipelineStageService({
      prisma,
      repositories: repos,
      deliveryReceiptStore: receiptStore,
      logger,
      translationExecutor: flakyTranslation,
      deliveryExecutor: {
        deliver() {
          if (failTelegramOnce) {
            failTelegramOnce = false;
            return Promise.reject(
              new TelegramDeliveryError('Simulated Telegram 500', 'TELEGRAM_SERVER_ERROR', {
                retryable: true,
                httpStatus: 500,
              }),
            );
          }
          tgCalls += 1;
          return Promise.resolve({ telegramDestinationMessageId: String(70_000 + tgCalls) });
        },
      },
      entitlementService,
    });
    const tgOutageCase = await createPendingDelivery('Telegram outage test');
    await expect(
      flakyTelegramStages.executeDelivery(
        {
          deliveryRecordId: tgOutageCase.delivery.id,
          userId: user.id,
          incomingPostId: tgOutageCase.incoming.id,
          destinationChannelId: dest.id,
          translationId: tgOutageCase.translation.id,
          targetLanguage: 'es',
          enqueuedAt: Date.now(),
        },
        { attemptsMade: 0, maxAttempts: 5 },
      ),
    ).rejects.toThrow(/Simulated Telegram 500/);
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(2_999);
    // Phase 9 Section 5: automatic retry keeps the existing HELD reservation so retry reuses it.
    expect((await entitlementService.getAccountEntitlement(user.id)).reservedCreditBalance).toBe(1);

    const tgRetryRes = await flakyTelegramStages.executeDelivery(
      {
        deliveryRecordId: tgOutageCase.delivery.id,
        userId: user.id,
        incomingPostId: tgOutageCase.incoming.id,
        destinationChannelId: dest.id,
        translationId: tgOutageCase.translation.id,
        targetLanguage: 'es',
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 1, maxAttempts: 5 },
    );
    expect(tgRetryRes.status).toBe('delivered');
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(2_998);

    // --- 9E. Redis interruption -> delivery succeeds cleanly via authoritative PostgreSQL (2,998 -> 2,997) ---
    redisDown = true;
    const redisCase = await createPendingDelivery('Redis outage test');
    const redisRes = await stages.executeDelivery(
      {
        deliveryRecordId: redisCase.delivery.id,
        userId: user.id,
        incomingPostId: redisCase.incoming.id,
        destinationChannelId: dest.id,
        translationId: redisCase.translation.id,
        targetLanguage: 'es',
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 0, maxAttempts: 5 },
    );
    redisDown = false;
    expect(redisRes.status).toBe('delivered');
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(2_997);

    // --- 9F. PostgreSQL interruption AFTER Telegram send succeeds (Redis receipt cached) -> retry reconciles with ZERO duplicate send & ZERO double-charge (2,997 -> 2,996)! ---
    const pgCase = await createPendingDelivery('PostgreSQL post-send blip test');
    let failMarkDeliveredOnce = true;
    const wrappedRepos: Repositories = {
      ...repos,
      deliveries: {
        ...repos.deliveries,
        markDeliveredForUser(input) {
          if (failMarkDeliveredOnce && input.deliveryId === pgCase.delivery.id) {
            failMarkDeliveredOnce = false;
            return Promise.reject(new Error('Simulated transient PostgreSQL disconnect'));
          }
          return repos.deliveries.markDeliveredForUser(input);
        },
      },
    };
    const pgBlipStages = createPipelineStageService({
      prisma,
      repositories: wrappedRepos,
      deliveryReceiptStore: receiptStore,
      logger,
      translationExecutor: flakyTranslation,
      deliveryExecutor: okDeliveryExecutor,
      entitlementService,
    });
    const tgCallsBeforePgBlip = tgCalls;
    await expect(
      pgBlipStages.executeDelivery(
        {
          deliveryRecordId: pgCase.delivery.id,
          userId: user.id,
          incomingPostId: pgCase.incoming.id,
          destinationChannelId: dest.id,
          translationId: pgCase.translation.id,
          targetLanguage: 'es',
          enqueuedAt: Date.now(),
        },
        { attemptsMade: 0, maxAttempts: 5 },
      ),
    ).rejects.toThrow(/Simulated transient PostgreSQL disconnect/);
    // Telegram was called ONCE and credit was already captured ONCE before markDeliveredForUser threw!
    expect(tgCalls).toBe(tgCallsBeforePgBlip + 1);
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(2_996);

    // Retry reconciles from cached Redis receipt -> ZERO duplicate Telegram send & ZERO double-charge!
    const reconciledRes = await pgBlipStages.executeDelivery(
      {
        deliveryRecordId: pgCase.delivery.id,
        userId: user.id,
        incomingPostId: pgCase.incoming.id,
        destinationChannelId: dest.id,
        translationId: pgCase.translation.id,
        targetLanguage: 'es',
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 1, maxAttempts: 5 },
    );
    expect(reconciledRes.status).toBe('reconciled');
    expect(tgCalls).toBe(tgCallsBeforePgBlip + 1);
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(2_996);

    // --- 9G. Worker crash simulations: (i) pre-send crash reclaimed & delivered (2,996 -> 2,995); (ii) post-send crash without receipt -> UNCERTAIN, reservation released, 0 charge, no blind resend! ---
    const recoveryService = createDeliveryRecoveryService({
      prisma,
      repositories: repos,
      deliveryReceiptStore: receiptStore,
      entitlementService,
      logger,
    });

    // (i) Pre-send worker crash
    const preCrashCase = await createPendingDelivery('Worker pre-send crash');
    await entitlementService.reserveDeliveryCredit({
      userId: user.id,
      deliveryId: preCrashCase.delivery.id,
    });
    await prisma.delivery.update({
      where: { id: preCrashCase.delivery.id },
      data: {
        status: DeliveryStatus.DELIVERING,
        claimedAt: new Date(Date.now() - 120_000),
        externalSendStartedAt: null,
      },
    });
    const preRecovery = await recoveryService.recoverPendingWorkOnce(1_000);
    expect(preRecovery.preSendDeliveriesReclaimed).toBeGreaterThanOrEqual(1);
    // Phase 9 Section 5: pre-send reclaim keeps the HELD reservation so automatic retry reuses it.
    expect((await entitlementService.getAccountEntitlement(user.id)).reservedCreditBalance).toBe(1);
    // Reclaimed delivery now succeeds and charges 1 credit (2,996 -> 2,995)
    const afterPreCrash = await stages.executeDelivery(
      {
        deliveryRecordId: preCrashCase.delivery.id,
        userId: user.id,
        incomingPostId: preCrashCase.incoming.id,
        destinationChannelId: dest.id,
        translationId: preCrashCase.translation.id,
        targetLanguage: 'es',
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 1, maxAttempts: 5 },
    );
    expect(afterPreCrash.status).toBe('delivered');
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(2_995);

    // (ii) Post-send worker crash without cached receipt -> UNCERTAIN, reservation released, 0 charge!
    const postCrashCase = await createPendingDelivery('Worker post-send uncertain crash');
    await entitlementService.reserveDeliveryCredit({
      userId: user.id,
      deliveryId: postCrashCase.delivery.id,
    });
    await prisma.delivery.update({
      where: { id: postCrashCase.delivery.id },
      data: {
        status: DeliveryStatus.DELIVERING,
        claimedAt: new Date(Date.now() - 120_000),
        externalSendStartedAt: new Date(Date.now() - 115_000),
        attemptCount: 1,
      },
    });
    const tgCallsBeforeUncertain = tgCalls;
    const postRecovery = await recoveryService.recoverPendingWorkOnce(1_000);
    expect(postRecovery.postSendDeliveriesMarkedUncertain).toBeGreaterThanOrEqual(1);
    const uncertainRow = await repos.deliveries.findByIdForUser(postCrashCase.delivery.id, user.id);
    expect(uncertainRow?.status).toBe(DeliveryStatus.UNCERTAIN);
    // Phase 9 Section 6: UNCERTAIN keeps reservation HELD (0 credits deducted, no blind resend) until reconciliation.
    const finalSnap = await entitlementService.getAccountEntitlement(user.id);
    expect(finalSnap.creditBalance).toBe(2_995);
    expect(finalSnap.reservedCreditBalance).toBe(1);
    expect(tgCalls).toBe(tgCallsBeforeUncertain);

    // Operator confirms unsent -> reconciles UNCERTAIN as FAILED and cleanly releases the HELD reservation.
    await recoveryService.reconcileUncertainAsFailed({
      deliveryId: postCrashCase.delivery.id,
      userId: user.id,
      note: 'Verified message was not delivered to destination channel',
    });
    const afterReconcileSnap = await entitlementService.getAccountEntitlement(user.id);
    expect(afterReconcileSnap.creditBalance).toBe(2_995);
    expect(afterReconcileSnap.reservedCreditBalance).toBe(0);
  }, 120_000);
});
