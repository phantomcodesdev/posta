import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../src/config/logger.js';
import { createDatabaseClient, type DatabaseClient } from '../../src/database/prisma.js';
import {
  TelegramAmbiguousTimeoutError,
  TelegramDeliveryError,
} from '../../src/distribution/delivery-errors.js';
import {
  AccountAccessState,
  CreditCategory,
  CreditTransactionType,
  DeliveryStatus,
  DestinationStatus,
  PaymentOrderStatus,
} from '../../src/generated/prisma/client.js';
import { createDeliveryRecoveryService } from '../../src/reliability/recovery.service.js';
import { createRepositories, type Repositories } from '../../src/repositories/index.js';
import {
  CREDIT_PACKS,
  computeHeleketSignature,
  createBillingService,
  createEntitlementService,
  createHeleketClient,
  type BillingService,
  type EntitlementService,
  type HeleketClient,
  type ZeroCreditNotificationEvent,
} from '../../src/services/billing/index.js';
import type {
  DeliveryReceipt,
  DeliveryReceiptStore,
} from '../../src/services/distribution/delivery-receipt.store.js';
import {
  createPipelineStageService,
  type DeliveryExecutionRequest,
  type DeliveryStageExecutor,
  type TranslationStageExecutor,
} from '../../src/services/distribution/pipeline-stages.service.js';
import { createSourcePostIngestionService } from '../../src/services/source/source-post-ingestion.service.js';
import { TranslationError } from '../../src/translation/errors.js';

dotenv.config({ quiet: true });

const DATABASE_URL = process.env['DATABASE_URL'];
const TEST_RUN_ID = randomUUID().slice(0, 8);
const RUN_SEED = Number.parseInt(TEST_RUN_ID, 16) % 100_000;
const HELEKET_MERCHANT_ID = '22222222-3333-4444-5555-666666666666';
const HELEKET_API_KEY = `hk_phase3_secret_${TEST_RUN_ID}`;
const ADMIN_ACTOR_ID = '999888777';

function makeTgUserId(offset: number): string {
  return String(8_700_000_000 + RUN_SEED * 100 + offset);
}

function makeChannelId(offset: number): string {
  return `-100${9_600_000_000 + RUN_SEED * 100 + offset}`;
}

function makeSignedHeleketWebhook(payload: Record<string, unknown>): string {
  const sign = computeHeleketSignature(JSON.stringify(payload), HELEKET_API_KEY);
  return JSON.stringify({ ...payload, sign });
}

function createInMemoryReceiptStore(): DeliveryReceiptStore {
  const store = new Map<string, DeliveryReceipt>();
  return {
    save(receipt) {
      store.set(receipt.deliveryId, receipt);
      return Promise.resolve();
    },
    get(deliveryId) {
      return Promise.resolve(store.get(deliveryId) ?? null);
    },
    clear(deliveryId) {
      store.delete(deliveryId);
      return Promise.resolve();
    },
  };
}

describe('Phase 3: Credit wallet, fixed pricing, delivery billing, concurrency, recovery & pagination (Neon PostgreSQL)', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
  const createdUserIds: string[] = [];
  const createdCustomPackageCodes: string[] = [];
  const zeroCreditEvents: ZeroCreditNotificationEvent[] = [];
  const userNotifications: Array<{ telegramUserId: string; text: string }> = [];

  let db: DatabaseClient | undefined;
  let repos: Repositories | undefined;
  let heleketClient: HeleketClient;
  let entitlementService: EntitlementService;
  let billingService: BillingService;
  let invoiceSeq = 1;

  beforeAll(async () => {
    if (!DATABASE_URL) {
      throw new Error('DATABASE_URL is required for Phase 3 Neon PostgreSQL integration tests');
    }

    db = createDatabaseClient(DATABASE_URL, logger);
    await db.ping();
    repos = createRepositories(db.prisma);

    const mockFetch: typeof fetch = vi.fn<typeof fetch>((_input, init) => {
      const bodyStr = typeof init?.body === 'string' ? init.body : '{}';
      const reqBody = JSON.parse(bodyStr) as { order_id?: string };
      const invUuid = `hk_p3_${TEST_RUN_ID}_${invoiceSeq++}`;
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

    heleketClient = createHeleketClient({
      merchantId: HELEKET_MERCHANT_ID,
      paymentApiKey: HELEKET_API_KEY,
      fetchImpl: mockFetch,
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
      adminTelegramUserIds: [ADMIN_ACTOR_ID],
      onZeroCreditsReached: (event) => {
        zeroCreditEvents.push(event);
        return Promise.resolve();
      },
    });

    billingService = createBillingService({
      prisma: db.prisma,
      entitlementService,
      heleketClient,
      notifyUser: (telegramUserId, text) => {
        userNotifications.push({ telegramUserId, text });
        return Promise.resolve();
      },
      logger,
    });
  }, 30_000);

  afterAll(async () => {
    if (!db) {
      return;
    }
    try {
      // Restore default billingConfig rate and package state in case a test modified them
      await db.prisma.billingConfig
        .upsert({
          where: { id: 'default' },
          create: {
            id: 'default',
            lifetimePriceCents: 50_000,
            lifetimeCurrency: 'USD',
            lifetimeBonusCredits: 2_000,
            creditsPerDelivery: 1,
            creditsPerUsd: 100,
            minCreditPurchaseCredits: 1_000,
            minCreditPurchaseCents: 1_000,
          },
          update: {
            creditsPerUsd: 100,
            minCreditPurchaseCredits: 1_000,
            minCreditPurchaseCents: 1_000,
          },
        })
        .catch(() => undefined);

      for (const pack of CREDIT_PACKS) {
        await db.prisma.creditPackage
          .updateMany({
            where: { code: pack.id },
            data: {
              priceCents: pack.amountCents,
              credits: pack.credits,
              isActive: true,
              displayOrder: pack.displayOrder,
            },
          })
          .catch(() => undefined);
      }

      if (createdCustomPackageCodes.length > 0) {
        await db.prisma.creditPackage
          .deleteMany({ where: { code: { in: createdCustomPackageCodes } } })
          .catch(() => undefined);
      }

      if (createdUserIds.length > 0) {
        await db.prisma.creditReservation.deleteMany({
          where: { userId: { in: createdUserIds } },
        });
        await db.prisma.adminCreditGrant.deleteMany({
          where: { userId: { in: createdUserIds } },
        });
        await db.prisma.creditTransaction.deleteMany({
          where: { userId: { in: createdUserIds } },
        });
        await db.prisma.paymentOrder.deleteMany({
          where: { userId: { in: createdUserIds } },
        });
        await db.prisma.user.deleteMany({
          where: { id: { in: createdUserIds } },
        });
      }
    } finally {
      await db.disconnect();
    }
  }, 30_000);

  async function activateLifetimeViaHeleket(userId: string): Promise<string> {
    const init = await billingService.initiateLifetimePurchase(userId);
    if (!init.ok) {
      throw new Error(`Lifetime init failed: ${init.reason}`);
    }
    const webhook = makeSignedHeleketWebhook({
      uuid: init.order.providerInvoiceId,
      order_id: init.order.orderNumber,
      status: 'paid',
      amount: '500.00',
      currency: 'USD',
      payment_amount: '500.00',
      payer_currency: 'USDT',
      txid: `0xlt_${randomUUID().slice(0, 8)}`,
      is_final: true,
    });
    const res = await billingService.processVerifiedHeleketWebhook(webhook);
    expect(res.status).toBe('settled');
    return init.order.orderNumber;
  }

  async function purchaseAndSettlePack(userId: string, packCode: string, expectedUsd: string) {
    const init = await billingService.initiateCreditPackPurchase(userId, packCode);
    expect(init.ok).toBe(true);
    if (!init.ok) {
      throw new Error(`Pack ${packCode} init failed: ${init.reason}`);
    }
    const webhook = makeSignedHeleketWebhook({
      uuid: init.order.providerInvoiceId,
      order_id: init.order.orderNumber,
      status: 'paid',
      amount: expectedUsd,
      currency: 'USD',
      payment_amount: expectedUsd,
      payer_currency: 'USDT',
      txid: `0xpk_${randomUUID().slice(0, 8)}`,
      is_final: true,
    });
    const settled = await billingService.processVerifiedHeleketWebhook(webhook);
    expect(settled.status).toBe('settled');
    return init.order;
  }

  it('validates all 6 credit packages, minimum purchase floor, exchange-rate consistency, admin catalog controls, and completed order immutability', async () => {
    if (!db || !repos) throw new Error('DB not initialized');

    const buyer = await repos.users.upsertByTelegramUserId({
      telegramUserId: makeTgUserId(1),
      firstName: 'PackageBuyer',
    });
    createdUserIds.push(buyer.id);

    await activateLifetimeViaHeleket(buyer.id);

    // 1. All 6 seeded DB packages match the exact USD 10 = 1,000 credits table
    const packs = await billingService.getAvailableCreditPacks();
    expect(packs.map((p) => [p.id, p.credits, p.amountCents, p.currency])).toEqual([
      ['pack_1000', 1_000, 1_000, 'USD'],
      ['pack_5000', 5_000, 5_000, 'USD'],
      ['pack_10000', 10_000, 10_000, 'USD'],
      ['pack_20000', 20_000, 20_000, 'USD'],
      ['pack_50000', 50_000, 50_000, 'USD'],
      ['pack_100000', 100_000, 100_000, 'USD'],
    ]);

    // 2. Test purchasing & settling EVERY single one of the 6 packages at its exact price
    const packPriceMatrix: Array<[string, number, number, string]> = [
      ['pack_1000', 1_000, 1_000, '10.00'],
      ['pack_5000', 5_000, 5_000, '50.00'],
      ['pack_10000', 10_000, 10_000, '100.00'],
      ['pack_20000', 20_000, 20_000, '200.00'],
      ['pack_50000', 50_000, 50_000, '500.00'],
      ['pack_100000', 100_000, 100_000, '1000.00'],
    ];

    const settledOrderIds: string[] = [];
    let expectedPurchased = 0;

    for (const [code, credits, cents, usdStr] of packPriceMatrix) {
      const order = await purchaseAndSettlePack(buyer.id, code, usdStr);
      expect(order.creditsToGrant).toBe(credits);
      expect(order.amountCents).toBe(cents);
      expect(order.currency).toBe('USD');
      settledOrderIds.push(order.id);
      expectedPurchased += credits;
    }

    const afterAllSix = await entitlementService.getAccountEntitlement(buyer.id);
    expect(afterAllSix.complimentaryCreditBalance).toBe(2_000);
    expect(afterAllSix.purchasedCreditBalance).toBe(expectedPurchased); // 186,000
    expect(afterAllSix.creditBalance).toBe(2_000 + expectedPurchased);

    // 3. Ordinary users CANNOT submit arbitrary quantities or below-minimum packages
    for (const badCode of ['pack_500', 'pack_100', '999', 'custom_10_for_5000']) {
      const rejected = await billingService.initiateCreditPackPurchase(buyer.id, badCode);
      expect(rejected).toMatchObject({ ok: false, reason: 'INVALID_PACK' });
    }

    // 4. Admin CANNOT create a package below USD 10 / 1,000 credits or with an inconsistent exchange rate
    await expect(
      entitlementService.upsertCreditPackage({
        adminActorId: ADMIN_ACTOR_ID,
        code: `pack_bad_min_${TEST_RUN_ID}`,
        credits: 500,
        priceCents: 500,
      }),
    ).rejects.toThrow(/Minimum credit purchase/i);

    await expect(
      entitlementService.upsertCreditPackage({
        adminActorId: ADMIN_ACTOR_ID,
        code: `pack_bad_disc_${TEST_RUN_ID}`,
        credits: 5_000,
        priceCents: 4_500, // Unauthorized discount!
      }),
    ).rejects.toThrow(/exchange rate/i);

    // Unauthorized non-admin cannot mutate packages
    await expect(
      entitlementService.setCreditPackageActive({
        adminActorId: '111000222',
        code: 'pack_5000',
        isActive: false,
      }),
    ).rejects.toThrow(/not authorized/i);

    // 5. Admin activates/deactivates packages and controls display order
    await entitlementService.setCreditPackageActive({
      adminActorId: ADMIN_ACTOR_ID,
      code: 'pack_5000',
      isActive: false,
    });
    const inactiveCheckout = await billingService.initiateCreditPackPurchase(buyer.id, 'pack_5000');
    expect(inactiveCheckout).toMatchObject({ ok: false, reason: 'INVALID_PACK' });

    await entitlementService.setCreditPackageDisplayOrder({
      adminActorId: ADMIN_ACTOR_ID,
      code: 'pack_100000',
      displayOrder: 0,
    });
    const reordered = await billingService.getAvailableCreditPacks();
    expect(reordered[0]?.id).toBe('pack_100000');
    expect(reordered.some((p) => p.id === 'pack_5000')).toBe(false);

    // Restore pack_5000 active and original displayOrder
    await entitlementService.setCreditPackageActive({
      adminActorId: ADMIN_ACTOR_ID,
      code: 'pack_5000',
      isActive: true,
    });
    await entitlementService.setCreditPackageDisplayOrder({
      adminActorId: ADMIN_ACTOR_ID,
      code: 'pack_100000',
      displayOrder: 6,
    });

    // 6. Protected rate change updates active packages consistently while NEVER altering existing completed orders!
    const firstSettledOrderId = settledOrderIds[0];
    if (!firstSettledOrderId) {
      throw new Error('Expected at least one settled order');
    }
    const firstOrderBefore = await db.prisma.paymentOrder.findUnique({
      where: { id: firstSettledOrderId },
    });
    await entitlementService.updateBillingConfig({
      adminActorId: ADMIN_ACTOR_ID,
      creditsPerUsd: 50, // USD 1 = 50 credits -> 1,000 credits = USD 20
    });

    const repricedPacks = await billingService.getAvailableCreditPacks();
    const repriced1k = repricedPacks.find((p) => p.id === 'pack_1000');
    expect(repriced1k?.amountCents).toBe(2_000); // USD 20 at 50 credits/USD

    const firstOrderAfter = await db.prisma.paymentOrder.findUnique({
      where: { id: firstSettledOrderId },
    });
    expect(firstOrderAfter?.amountCents).toBe(firstOrderBefore?.amountCents); // Still 1,000 cents ($10)
    expect(firstOrderAfter?.creditsToGrant).toBe(firstOrderBefore?.creditsToGrant);
    expect(firstOrderAfter?.status).toBe(PaymentOrderStatus.PAID);

    // Restore canonical fixed rate USD 10 = 1,000 credits (100 credits/USD)
    await entitlementService.updateBillingConfig({
      adminActorId: ADMIN_ACTOR_ID,
      creditsPerUsd: 100,
    });
  }, 180_000);

  it('enforces 1 credit = 1 successful delivery across multi-destination fan-out, translation reuse (3 langs -> 10 dests = 10 credits), 4-photo albums (1 and 5 dests), duplicate updates, failures, retries, uncertain outcomes, and worker restart recovery', async () => {
    if (!db || !repos) throw new Error('DB not initialized');
    const prisma = db.prisma;
    const activeRepos = repos;

    const user = await activeRepos.users.upsertByTelegramUserId({
      telegramUserId: makeTgUserId(2),
      firstName: 'PipelineBillingUser',
    });
    createdUserIds.push(user.id);
    await activateLifetimeViaHeleket(user.id); // Starts with 2,000 lifetime complimentary credits

    const sourceChanId = makeChannelId(20);
    const source = await activeRepos.sources.registerActiveForUser({
      userId: user.id,
      telegramChannelId: sourceChanId,
      title: 'Billing Source Channel',
    });

    // Create 10 active destinations across ONLY 3 languages (4 ES, 3 FR, 3 DE) + 1 PAUSED + 1 DISABLED (botCanPost=false)
    const langs = ['es', 'es', 'es', 'es', 'fr', 'fr', 'fr', 'de', 'de', 'de'] as const;
    const activeDests = await Promise.all(
      langs.map((lang, idx) =>
        activeRepos.destinations.createForUser({
          userId: user.id,
          telegramChannelId: makeChannelId(21 + idx),
          title: `Dest ${idx + 1} (${lang.toUpperCase()})`,
          targetLanguage: lang,
          botCanPost: true,
        }),
      ),
    );
    const pausedDest = await repos.destinations.createForUser({
      userId: user.id,
      telegramChannelId: makeChannelId(35),
      title: 'Paused Dest',
      targetLanguage: 'es',
      botCanPost: true,
    });
    await repos.destinations.updateStatusForUser(pausedDest.id, user.id, DestinationStatus.PAUSED);

    await repos.destinations.createForUser({
      userId: user.id,
      telegramChannelId: makeChannelId(36),
      title: 'Disabled Perm Dest',
      targetLanguage: 'fr',
      botCanPost: false,
    });

    // Mock translation & delivery executors so we observe exact API call counts and simulate failures/restarts!
    let translationCalls = 0;
    let failNextTranslation = false;
    const translationExecutor: TranslationStageExecutor = {
      provider: `phase3-mock-${TEST_RUN_ID}`,
      translate(req) {
        translationCalls += 1;
        if (failNextTranslation) {
          return Promise.reject(
            new TranslationError('Simulated permanent translation failure', 'TRANSLATION_ERROR', {
              retryable: false,
            }),
          );
        }
        return Promise.resolve({
          translatedContent: `[${req.targetLanguage.toUpperCase()}] ${req.content}`,
          detectedSourceLanguage: 'en',
        });
      },
    };

    let deliveryMsgSeq = 1;
    let deliveryBehavior: (req: DeliveryExecutionRequest) => Promise<void> = () =>
      Promise.resolve();
    const deliveryExecutor: DeliveryStageExecutor = {
      async deliver(req) {
        await deliveryBehavior(req);
        const baseId = 5000 + deliveryMsgSeq++;
        if (req.albumItems && req.albumItems.length > 0) {
          return {
            telegramDestinationMessageId: String(baseId),
            telegramDestinationMessageIds: req.albumItems.map((_, idx) => String(baseId + idx)),
            destinationMediaGroupId: `mg_dest_${baseId}`,
            deliveredItems: req.albumItems.map((item, idx) => ({
              incomingMessageId: item.incomingMessage.id,
              sourceTelegramMessageId: item.incomingMessage.telegramMessageId,
              destinationTelegramMessageId: String(baseId + idx),
              destinationMediaGroupId: `mg_dest_${baseId}`,
              itemOrder: item.itemOrder,
            })),
          };
        }
        return { telegramDestinationMessageId: String(baseId) };
      },
    };

    const receiptStore = createInMemoryReceiptStore();
    const stages = createPipelineStageService({
      prisma,
      repositories: repos,
      deliveryReceiptStore: receiptStore,
      logger,
      translationExecutor,
      deliveryExecutor,
      entitlementService,
    });
    const recoveryService = createDeliveryRecoveryService({
      prisma,
      repositories: repos,
      deliveryReceiptStore: receiptStore,
      entitlementService,
      logger,
    });
    const ingestionService = createSourcePostIngestionService({
      sourceRepository: repos.sources,
      incomingMessageRepository: repos.incomingMessages,
      entitlementService,
      logger,
    });

    // Helper: run a single incoming post through Stages 1 -> 2 -> 3 -> 4 cleanly
    const runSinglePostThroughPipeline = async (
      messageId: number,
      text: string,
      updateId: number,
    ) => {
      const ingested = await ingestionService.handleChannelUpdate({
        update_id: updateId,
        channel_post: {
          message_id: messageId,
          date: Math.floor(Date.now() / 1000),
          chat: { id: Number(sourceChanId), type: 'channel', title: source.title },
          text,
        },
      });
      if (ingested.status !== 'accepted') {
        return { ingested, deliveries: [] };
      }
      const ctx = ingested.contexts[0];
      if (!ctx || ctx.outcome === 'duplicate') {
        return { ingested, deliveries: [] };
      }
      await stages.processIncomingPost({
        incomingPostId: ctx.incomingMessageId,
        userId: user.id,
        sourceId: source.id,
        telegramChatId: sourceChanId,
        telegramMessageId: String(messageId),
        isEdited: false,
        receivedAt: new Date().toISOString(),
        enqueuedAt: Date.now(),
      });
      await stages.prepareUserDistribution({
        incomingPostId: ctx.incomingMessageId,
        userId: user.id,
        sourceId: source.id,
        telegramChatId: sourceChanId,
        telegramMessageId: String(messageId),
        isEdited: false,
        enqueuedAt: Date.now(),
      });

      const pendingDeliveries = await prisma.delivery.findMany({
        where: { userId: user.id, incomingMessageId: ctx.incomingMessageId },
        include: { destination: true },
      });
      const uniqueTranslationIds = [
        ...new Set(
          pendingDeliveries.map((d) => d.translationId).filter((id): id is string => id !== null),
        ),
      ];
      await Promise.all(
        uniqueTranslationIds.map((translationId) => {
          const sample = pendingDeliveries.find((d) => d.translationId === translationId);
          return stages.executeTranslation(
            {
              translationId,
              incomingPostId: ctx.incomingMessageId,
              targetLanguage: sample?.destination.targetLanguage ?? 'es',
              contentFingerprint: 'fp',
              profileHash: 'default',
              provider: translationExecutor.provider,
              enqueuedAt: Date.now(),
            },
            { attemptsMade: 0, maxAttempts: 3 },
          );
        }),
      );
      await Promise.all(
        pendingDeliveries.map((del) =>
          stages.executeDelivery(
            {
              deliveryRecordId: del.id,
              userId: user.id,
              incomingPostId: ctx.incomingMessageId,
              destinationChannelId: del.destinationId,
              translationId: del.translationId,
              targetLanguage: del.destination.targetLanguage,
              enqueuedAt: Date.now(),
            },
            { attemptsMade: 0, maxAttempts: 3 },
          ),
        ),
      );
      return { ingested, deliveries: pendingDeliveries };
    };

    // 1. Translation Reuse: 1 post translated into 3 languages -> sent to 10 active destinations = EXACTLY 10 credits!
    // Paused & disabled destinations are skipped with 0 charge!
    const multiResult = await runSinglePostThroughPipeline(
      201,
      `Breaking multi-destination news ${TEST_RUN_ID}`,
      960_001,
    );
    expect(multiResult.deliveries).toHaveLength(10); // Only 10 active botCanPost=true destinations!
    expect(translationCalls).toBe(3); // Reused across 10 destinations (only ES, FR, DE translated once each!)
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(1_990); // 2000 - 10

    // 2. Duplicate update -> ZERO extra deliveries and ZERO extra credits!
    const dupRes = await runSinglePostThroughPipeline(
      201,
      `Breaking multi-destination news ${TEST_RUN_ID}`,
      960_002,
    );
    expect(dupRes.ingested.status).toBe('accepted');
    if (dupRes.ingested.status === 'accepted') {
      expect(dupRes.ingested.contexts[0]?.outcome).toBe('duplicate');
    }
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(1_990);

    // 3. Media Album (4 photos!) -> pause 5 destinations so 5 remain active -> 1 album to 5 destinations = EXACTLY 5 credits!
    for (const d of activeDests.slice(5)) {
      await repos.destinations.updateStatusForUser(d.id, user.id, DestinationStatus.PAUSED);
    }

    const albumMediaGroupId = `mg_p3_5dest_${TEST_RUN_ID}`;
    let albumGroupId: string | null = null;
    for (let i = 0; i < 4; i += 1) {
      const rec = await repos.incomingMessages.recordIdempotently({
        userId: user.id,
        sourceId: source.id,
        telegramChannelId: sourceChanId,
        telegramMessageId: String(300 + i),
        mediaGroupId: albumMediaGroupId,
        messageType: 'PHOTO',
        captionContent: i === 0 ? `Album 4 photos caption ${TEST_RUN_ID}` : null,
        payloadJson: {
          media: { kind: 'photo', fileId: `file_photo_${i}`, fileUniqueId: `u_${i}` },
        },
        sourcePublishedAt: new Date(),
      });
      albumGroupId = rec.message.incomingMediaGroupId;
    }
    expect(albumGroupId).not.toBeNull();
    if (!albumGroupId) throw new Error('Expected incomingMediaGroupId');

    // Make album ready immediately
    await prisma.incomingMediaGroup.update({
      where: { id: albumGroupId },
      data: { readyAt: new Date(Date.now() - 1_000) },
    });

    await stages.processIncomingPost({
      incomingPostId: 'anchor',
      incomingMediaGroupId: albumGroupId,
      userId: user.id,
      sourceId: source.id,
      telegramChatId: sourceChanId,
      telegramMessageId: '300',
      isEdited: false,
      receivedAt: new Date().toISOString(),
      enqueuedAt: Date.now(),
    });
    const albumPrep = await stages.prepareUserDistribution({
      incomingPostId: 'anchor',
      incomingMediaGroupId: albumGroupId,
      userId: user.id,
      sourceId: source.id,
      telegramChatId: sourceChanId,
      telegramMessageId: '300',
      isEdited: false,
      enqueuedAt: Date.now(),
    });
    expect(albumPrep.destinationsMatched).toBe(5);

    const albumDeliveries = await prisma.delivery.findMany({
      where: { userId: user.id, incomingMediaGroupId: albumGroupId },
      include: { destination: true },
    });
    expect(albumDeliveries).toHaveLength(5);

    const albumTransIds = [
      ...new Set(
        albumDeliveries.map((d) => d.translationId).filter((x): x is string => x !== null),
      ),
    ];
    await Promise.all(
      albumTransIds.map((tid) => {
        const sample = albumDeliveries.find((d) => d.translationId === tid);
        return stages.executeTranslation(
          {
            translationId: tid,
            incomingPostId: sample?.incomingMessageId ?? 'x',
            targetLanguage: sample?.destination.targetLanguage ?? 'es',
            contentFingerprint: 'fp',
            profileHash: 'default',
            provider: translationExecutor.provider,
            enqueuedAt: Date.now(),
          },
          { attemptsMade: 0, maxAttempts: 3 },
        );
      }),
    );
    await Promise.all(
      albumDeliveries.map((del) =>
        stages.executeDelivery(
          {
            deliveryRecordId: del.id,
            userId: user.id,
            incomingPostId: del.incomingMessageId,
            incomingMediaGroupId: albumGroupId,
            destinationChannelId: del.destinationId,
            translationId: del.translationId,
            targetLanguage: del.destination.targetLanguage,
            enqueuedAt: Date.now(),
          },
          { attemptsMade: 0, maxAttempts: 3 },
        ),
      ),
    );
    // 4-photo album sent to 5 destinations = EXACTLY 5 credits (NOT 20!)
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(1_985);

    // 4. Pause 4 more so ONLY 1 active destination remains -> 1 post to 1 dest = 1 credit AND 4-photo album to 1 dest = 1 credit!
    await Promise.all(
      activeDests
        .slice(1, 5)
        .map((d) =>
          activeRepos.destinations.updateStatusForUser(d.id, user.id, DestinationStatus.PAUSED),
        ),
    );
    const singleDest = activeDests[0];
    if (!singleDest) throw new Error('Expected singleDest');

    await runSinglePostThroughPipeline(401, `Single dest post ${TEST_RUN_ID}`, 960_003);
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(1_984);

    // 4-photo album to 1 active destination = EXACTLY 1 credit!
    const singleAlbumMgId = `mg_p3_1dest_${TEST_RUN_ID}`;
    let singleAlbumGroupId: string | null = null;
    for (let i = 0; i < 4; i += 1) {
      const rec = await activeRepos.incomingMessages.recordIdempotently({
        userId: user.id,
        sourceId: source.id,
        telegramChannelId: sourceChanId,
        telegramMessageId: String(350 + i),
        mediaGroupId: singleAlbumMgId,
        messageType: 'PHOTO',
        captionContent: null,
        payloadJson: {
          media: { kind: 'photo', fileId: `file_1d_photo_${i}`, fileUniqueId: `u1d_${i}` },
        },
        sourcePublishedAt: new Date(),
      });
      singleAlbumGroupId = rec.message.incomingMediaGroupId;
    }
    if (!singleAlbumGroupId) throw new Error('Expected singleAlbumGroupId');
    await prisma.incomingMediaGroup.update({
      where: { id: singleAlbumGroupId },
      data: { readyAt: new Date(Date.now() - 1_000) },
    });
    await stages.processIncomingPost({
      incomingPostId: 'anchor',
      incomingMediaGroupId: singleAlbumGroupId,
      userId: user.id,
      sourceId: source.id,
      telegramChatId: sourceChanId,
      telegramMessageId: '350',
      isEdited: false,
      receivedAt: new Date().toISOString(),
      enqueuedAt: Date.now(),
    });
    await stages.prepareUserDistribution({
      incomingPostId: 'anchor',
      incomingMediaGroupId: singleAlbumGroupId,
      userId: user.id,
      sourceId: source.id,
      telegramChatId: sourceChanId,
      telegramMessageId: '350',
      isEdited: false,
      enqueuedAt: Date.now(),
    });
    const singleAlbumDelivery = await prisma.delivery.findFirst({
      where: { userId: user.id, incomingMediaGroupId: singleAlbumGroupId },
    });
    if (!singleAlbumDelivery) throw new Error('Expected singleAlbumDelivery');
    await stages.executeDelivery(
      {
        deliveryRecordId: singleAlbumDelivery.id,
        userId: user.id,
        incomingPostId: singleAlbumDelivery.incomingMessageId,
        incomingMediaGroupId: singleAlbumGroupId,
        destinationChannelId: singleDest.id,
        translationId: null,
        targetLanguage: singleDest.targetLanguage,
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 0, maxAttempts: 3 },
    );
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(1_983);

    // 5. Failed translation -> ZERO credits deducted!
    failNextTranslation = true;
    const failedTransIngest = await ingestionService.handleChannelUpdate({
      update_id: 960_004,
      channel_post: {
        message_id: 402,
        date: Math.floor(Date.now() / 1000),
        chat: { id: Number(sourceChanId), type: 'channel', title: source.title },
        text: `Should fail translation ${TEST_RUN_ID}`,
      },
    });
    if (failedTransIngest.status !== 'accepted' || !failedTransIngest.contexts[0]) {
      throw new Error('Expected accepted');
    }
    const failedTransMsgId = failedTransIngest.contexts[0].incomingMessageId;
    await stages.processIncomingPost({
      incomingPostId: failedTransMsgId,
      userId: user.id,
      sourceId: source.id,
      telegramChatId: sourceChanId,
      telegramMessageId: '402',
      isEdited: false,
      receivedAt: new Date().toISOString(),
      enqueuedAt: Date.now(),
    });
    await stages.prepareUserDistribution({
      incomingPostId: failedTransMsgId,
      userId: user.id,
      sourceId: source.id,
      telegramChatId: sourceChanId,
      telegramMessageId: '402',
      isEdited: false,
      enqueuedAt: Date.now(),
    });
    const failedTransDelivery = await prisma.delivery.findFirst({
      where: { userId: user.id, incomingMessageId: failedTransMsgId },
    });
    if (!failedTransDelivery?.translationId) throw new Error('Expected translationId');
    await expect(
      stages.executeTranslation(
        {
          translationId: failedTransDelivery.translationId,
          incomingPostId: failedTransMsgId,
          targetLanguage: singleDest.targetLanguage,
          contentFingerprint: 'fp',
          profileHash: 'default',
          provider: translationExecutor.provider,
          enqueuedAt: Date.now(),
        },
        { attemptsMade: 0, maxAttempts: 1 },
      ),
    ).rejects.toThrow();
    failNextTranslation = false;
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(1_983);

    // 6. Failed Telegram delivery -> ZERO credits deducted (reservation released!); subsequent retry succeeds -> EXACTLY 1 credit!
    const retryMsg = await activeRepos.incomingMessages.recordIdempotently({
      userId: user.id,
      sourceId: source.id,
      telegramChannelId: sourceChanId,
      telegramMessageId: '403',
      messageType: 'TEXT',
      textContent: `Retry post ${TEST_RUN_ID}`,
      sourcePublishedAt: new Date(),
    });
    const retryDelivery = await prisma.delivery.create({
      data: {
        userId: user.id,
        incomingMessageId: retryMsg.message.id,
        destinationId: singleDest.id,
        idempotencyKey: `p3-retry:${retryMsg.message.id}:${singleDest.id}`,
        status: DeliveryStatus.PENDING,
      },
    });

    deliveryBehavior = () =>
      Promise.reject(
        new TelegramDeliveryError('Transient Telegram 502 error', 'TELEGRAM_SERVER_ERROR', {
          retryable: true,
        }),
      );
    await expect(
      stages.executeDelivery(
        {
          deliveryRecordId: retryDelivery.id,
          userId: user.id,
          incomingPostId: retryMsg.message.id,
          destinationChannelId: singleDest.id,
          translationId: null,
          targetLanguage: singleDest.targetLanguage,
          enqueuedAt: Date.now(),
        },
        { attemptsMade: 0, maxAttempts: 3 },
      ),
    ).rejects.toThrow(/Transient Telegram 502/);

    const afterFailedAttempt = await entitlementService.getAccountEntitlement(user.id);
    expect(afterFailedAttempt.creditBalance).toBe(1_983); // 0 deducted!
    // Phase 9 Section 5: automatic retry retains the HELD reservation so the retry reuses it.
    expect(afterFailedAttempt.reservedCreditBalance).toBe(1);

    // Now retry succeeds -> EXACTLY 1 credit deducted!
    deliveryBehavior = () => Promise.resolve();
    const retrySucceeded = await stages.executeDelivery(
      {
        deliveryRecordId: retryDelivery.id,
        userId: user.id,
        incomingPostId: retryMsg.message.id,
        destinationChannelId: singleDest.id,
        translationId: null,
        targetLanguage: singleDest.targetLanguage,
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 1, maxAttempts: 3 },
    );
    expect(retrySucceeded.status).toBe('delivered');
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(1_982);

    // Re-running the same delivered job -> duplicate_ignored, 0 extra charge!
    const retryReplay = await stages.executeDelivery(
      {
        deliveryRecordId: retryDelivery.id,
        userId: user.id,
        incomingPostId: retryMsg.message.id,
        destinationChannelId: singleDest.id,
        translationId: null,
        targetLanguage: singleDest.targetLanguage,
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 2, maxAttempts: 3 },
    );
    expect(retryReplay.status).toBe('duplicate_ignored');
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(1_982);

    // 7. Ambiguous network timeout -> UNCERTAIN state, reservation released (0 charged!), NOT resent; operator confirms DELIVERED -> 1 credit!
    const uncertainMsg = await activeRepos.incomingMessages.recordIdempotently({
      userId: user.id,
      sourceId: source.id,
      telegramChannelId: sourceChanId,
      telegramMessageId: '404',
      messageType: 'TEXT',
      textContent: `Ambiguous timeout post ${TEST_RUN_ID}`,
      sourcePublishedAt: new Date(),
    });
    const uncertainDelivery = await prisma.delivery.create({
      data: {
        userId: user.id,
        incomingMessageId: uncertainMsg.message.id,
        destinationId: singleDest.id,
        idempotencyKey: `p3-uncertain:${uncertainMsg.message.id}:${singleDest.id}`,
        status: DeliveryStatus.PENDING,
      },
    });
    deliveryBehavior = () =>
      Promise.reject(new TelegramAmbiguousTimeoutError('Network dropped after send request'));

    const uncertainRes = await stages.executeDelivery(
      {
        deliveryRecordId: uncertainDelivery.id,
        userId: user.id,
        incomingPostId: uncertainMsg.message.id,
        destinationChannelId: singleDest.id,
        translationId: null,
        targetLanguage: singleDest.targetLanguage,
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 0, maxAttempts: 3 },
    );
    expect(uncertainRes.status).toBe('uncertain');
    const afterUncertain = await entitlementService.getAccountEntitlement(user.id);
    expect(afterUncertain.creditBalance).toBe(1_982); // ZERO charged for uncertain!
    // Phase 9 Section 6: UNCERTAIN retains the HELD reservation pending operator reconciliation.
    expect(afterUncertain.reservedCreditBalance).toBe(1);

    // Calling executeDelivery again on UNCERTAIN does NOT resend or charge!
    deliveryBehavior = () => {
      throw new Error('MUST NOT RESEND UNCERTAIN DELIVERY!');
    };
    const uncertainAgain = await stages.executeDelivery(
      {
        deliveryRecordId: uncertainDelivery.id,
        userId: user.id,
        incomingPostId: uncertainMsg.message.id,
        destinationChannelId: singleDest.id,
        translationId: null,
        targetLanguage: singleDest.targetLanguage,
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 1, maxAttempts: 3 },
    );
    expect(uncertainAgain.status).toBe('uncertain');

    // Operator reconciles UNCERTAIN as DELIVERED -> charges EXACTLY 1 credit once!
    await recoveryService.reconcileUncertainAsDelivered({
      deliveryId: uncertainDelivery.id,
      userId: user.id,
      telegramDestinationMessageId: '99100',
      note: 'Verified present in channel',
    });
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(1_981);

    // 8. Worker restart after Telegram send + cached receipt (before DB commit): recovery reconciles DELIVERED and charges 1 credit ONCE!
    const crashMsg = await activeRepos.incomingMessages.recordIdempotently({
      userId: user.id,
      sourceId: source.id,
      telegramChannelId: sourceChanId,
      telegramMessageId: '405',
      messageType: 'TEXT',
      textContent: `Worker crash reconciliation post ${TEST_RUN_ID}`,
      sourcePublishedAt: new Date(),
    });
    const staleDate = new Date(Date.now() - 120_000);
    const crashDelivery = await prisma.delivery.create({
      data: {
        userId: user.id,
        incomingMessageId: crashMsg.message.id,
        destinationId: singleDest.id,
        idempotencyKey: `p3-crash:${crashMsg.message.id}:${singleDest.id}`,
        status: DeliveryStatus.DELIVERING,
        attemptCount: 1,
        claimedAt: staleDate,
        externalSendStartedAt: staleDate,
      },
    });
    await entitlementService.reserveDeliveryCredit({
      userId: user.id,
      deliveryId: crashDelivery.id,
    });
    await receiptStore.save({
      deliveryId: crashDelivery.id,
      telegramDestinationMessageId: '99200',
      attemptToken: 'tok_crash',
      deliveredAt: new Date().toISOString(),
    });

    const sweep = await recoveryService.recoverPendingWorkOnce(1_000);
    expect(sweep.postSendReceiptsReconciled).toBeGreaterThanOrEqual(1);

    const afterRecovery = await entitlementService.getAccountEntitlement(user.id);
    expect(afterRecovery.creditBalance).toBe(1_980); // Charged ONCE!
    expect(afterRecovery.reservedCreditBalance).toBe(0); // Reservation captured!
  }, 180_000);

  it('enforces 3-category spending priority (Lifetime -> Admin FEFO -> Purchased), admin grant expiration, revocation, correction, concurrent zero-overdraw, exempt users, zero-credit isolation/resume, suspended non-resume, and paginated credit history', async () => {
    if (!db || !repos) throw new Error('DB not initialized');
    const prisma = db.prisma;
    const activeRepos = repos;

    // Create 4 users: PriorityUser, ConcurrencyUser (zero-credit test), ExemptUser, SuspendedUser
    const [priorityUser, concUser, exemptUser, suspendedUser] = await Promise.all([
      repos.users.upsertByTelegramUserId({
        telegramUserId: makeTgUserId(10),
        firstName: 'PriorityUser',
      }),
      repos.users.upsertByTelegramUserId({
        telegramUserId: makeTgUserId(11),
        firstName: 'ConcurrentZeroUser',
      }),
      repos.users.upsertByTelegramUserId({
        telegramUserId: makeTgUserId(12),
        firstName: 'ExemptZeroUser',
      }),
      repos.users.upsertByTelegramUserId({
        telegramUserId: makeTgUserId(13),
        firstName: 'SuspendedTopUpUser',
      }),
    ]);
    createdUserIds.push(priorityUser.id, concUser.id, exemptUser.id, suspendedUser.id);

    // --- PART 1: 3-Category Spending Priority, Expiring Admin Grants, Revocation & Correction ---
    await activateLifetimeViaHeleket(priorityUser.id); // +2,000 lifetime complimentary
    // Bring lifetime complimentary down to 2 via official admin correction (never raw balance edit!)
    await entitlementService.recordCreditCorrection({
      targetUserId: priorityUser.id,
      adminActorId: ADMIN_ACTOR_ID,
      amount: -1_998,
      category: 'LIFETIME_COMPLIMENTARY',
      reason: 'Trim test lifetime balance to 2 credits',
      idempotencyKey: `trim-lt-${TEST_RUN_ID}`,
    });

    // Grant 3 admin credit lots:
    // Lot A: 5 credits that we immediately backdate as EXPIRED
    const expiredLot = await entitlementService.grantAdminCredits({
      targetUserId: priorityUser.id,
      adminActorId: ADMIN_ACTOR_ID,
      credits: 5,
      reason: 'Short promo grant',
      expiresAt: new Date(Date.now() + 60_000),
      idempotencyKey: `ag-exp-${TEST_RUN_ID}`,
    });
    // Lot B: 2 credits expiring in 2 days (soonest active!)
    const soonExpiringDate = new Date(Date.now() + 2 * 24 * 60 * 60 * 1_000);
    const soonLot = await entitlementService.grantAdminCredits({
      targetUserId: priorityUser.id,
      adminActorId: ADMIN_ACTOR_ID,
      credits: 2,
      reason: 'Expiring goodwill grant',
      expiresAt: soonExpiringDate,
      idempotencyKey: `ag-soon-${TEST_RUN_ID}`,
    });
    // Lot C: 2 non-expiring admin credits
    await entitlementService.grantAdminCredits({
      targetUserId: priorityUser.id,
      adminActorId: ADMIN_ACTOR_ID,
      credits: 2,
      reason: 'Permanent admin grant',
      expiresAt: null,
      idempotencyKey: `ag-perm-${TEST_RUN_ID}`,
    });

    // Purchase 1,000 non-expiring credits ($10)
    await purchaseAndSettlePack(priorityUser.id, 'pack_1000', '10.00');

    // Backdate Lot A's expiresAt into the past so automatic expiration enforces it!
    await prisma.adminCreditGrant.update({
      where: { id: expiredLot.grantId },
      data: { expiresAt: new Date(Date.now() - 5_000) },
    });

    const beforeSpending = await entitlementService.getAccountEntitlement(priorityUser.id);
    // Expired lot (5) MUST have been automatically expired & recorded in ledger!
    expect(beforeSpending.complimentaryCreditBalance).toBe(2);
    expect(beforeSpending.adminComplimentaryCreditBalance).toBe(4); // 2 soon-expiring + 2 permanent (expired 5 removed!)
    expect(beforeSpending.purchasedCreditBalance).toBe(1_000);
    expect(beforeSpending.creditBalance).toBe(1_006);
    expect(beforeSpending.activeExpiringAdminGrants).toHaveLength(1);
    expect(beforeSpending.activeExpiringAdminGrants[0]?.id).toBe(soonLot.grantId);

    // Spend 1 + 1 -> MUST spend Lifetime Complimentary FIRST!
    const d1 = await entitlementService.consumeDeliveryCredits({
      userId: priorityUser.id,
      deliveryId: `prio_dl_1_${TEST_RUN_ID}`,
    });
    const d2 = await entitlementService.consumeDeliveryCredits({
      userId: priorityUser.id,
      deliveryId: `prio_dl_2_${TEST_RUN_ID}`,
    });
    expect(d1.ok && d1.deductedFromComplimentary).toBe(1);
    expect(d2.ok && d2.deductedFromComplimentary).toBe(1);

    // Spend 3 + 4 -> MUST spend soon-expiring Admin Complimentary SECOND (FEFO)!
    const d3 = await entitlementService.consumeDeliveryCredits({
      userId: priorityUser.id,
      deliveryId: `prio_dl_3_${TEST_RUN_ID}`,
    });
    const d4 = await entitlementService.consumeDeliveryCredits({
      userId: priorityUser.id,
      deliveryId: `prio_dl_4_${TEST_RUN_ID}`,
    });
    expect(d3.ok && d3.deductedFromAdminComplimentary).toBe(1);
    expect(d4.ok && d4.deductedFromAdminComplimentary).toBe(1);

    // Soon-expiring lot is now exhausted (0 remaining), permanent lot still has 2!
    const afterSoon = await entitlementService.getAccountEntitlement(priorityUser.id);
    expect(afterSoon.activeExpiringAdminGrants).toHaveLength(0);
    expect(afterSoon.adminComplimentaryCreditBalance).toBe(2);

    // Spend 5 -> takes 1 from permanent admin lot (leaving 1)
    const d5 = await entitlementService.consumeDeliveryCredits({
      userId: priorityUser.id,
      deliveryId: `prio_dl_5_${TEST_RUN_ID}`,
    });
    expect(d5.ok && d5.deductedFromAdminComplimentary).toBe(1);

    // Admin revokes remaining 1 admin credit -> writes ADMIN_REVOCATION ledger entry!
    const revoked = await entitlementService.revokeAdminCredits({
      targetUserId: priorityUser.id,
      adminActorId: ADMIN_ACTOR_ID,
      credits: 1,
      reason: 'Unused admin credit cleanup',
      idempotencyKey: `revoke-1-${TEST_RUN_ID}`,
    });
    expect(revoked.revokedCredits).toBe(1);
    expect(revoked.snapshot.adminComplimentaryCreditBalance).toBe(0);

    // Spend 6 -> MUST now deduct from Purchased Credits THIRD!
    const d6 = await entitlementService.consumeDeliveryCredits({
      userId: priorityUser.id,
      deliveryId: `prio_dl_6_${TEST_RUN_ID}`,
    });
    expect(d6.ok && d6.deductedFromPurchased).toBe(1);
    expect(d6.ok && d6.purchasedRemaining).toBe(999);

    // Verify paginated credit history totals & pages!
    const page1 = await billingService.getCreditHistoryPage(priorityUser.id, {
      page: 1,
      pageSize: 4,
    });
    const page2 = await billingService.getCreditHistoryPage(priorityUser.id, {
      page: 2,
      pageSize: 4,
    });
    expect(page1.summary.totalAvailableCredits).toBe(999);
    expect(page1.summary.lifetimeComplimentaryCreditsReceived).toBe(2_000);
    expect(page1.summary.adminComplimentaryCreditsReceived).toBe(9);
    expect(page1.summary.totalComplimentaryCreditsReceived).toBe(2_009);
    expect(page1.summary.purchasedCreditsReceived).toBe(1_000);
    expect(page1.summary.creditsConsumed).toBe(6);
    expect(page1.totalPages).toBeGreaterThanOrEqual(3);
    expect(page1.hasNextPage).toBe(true);
    expect(page2.hasPreviousPage).toBe(true);
    expect(page1.items.map((t) => t.id)).not.toEqual(page2.items.map((t) => t.id));
    expect(page1.items.every((t) => t.description.length > 0 && t.createdAt instanceof Date)).toBe(
      true,
    );

    // --- PART 2: Simultaneous Deliveries & Concurrent Credit Deductions (ZERO Overdraw!) ---
    await activateLifetimeViaHeleket(concUser.id);
    // Trim concUser down to EXACTLY 3 credits!
    await entitlementService.recordCreditCorrection({
      targetUserId: concUser.id,
      adminActorId: ADMIN_ACTOR_ID,
      amount: -1_997,
      category: 'LIFETIME_COMPLIMENTARY',
      reason: 'Set exact 3-credit test balance',
      idempotencyKey: `trim-conc-${TEST_RUN_ID}`,
    });
    expect(
      (await entitlementService.getAccountEntitlement(concUser.id)).availableCreditBalance,
    ).toBe(3);

    const sharedSourceChanId = makeChannelId(50);
    const [concSource, exemptSource] = await Promise.all([
      repos.sources.registerActiveForUser({
        userId: concUser.id,
        telegramChannelId: sharedSourceChanId,
        title: 'Shared Zero-Credit Source',
      }),
      repos.sources.registerActiveForUser({
        userId: exemptUser.id,
        telegramChannelId: sharedSourceChanId,
        title: 'Shared Zero-Credit Source',
      }),
      repos.sources.registerActiveForUser({
        userId: priorityUser.id,
        telegramChannelId: sharedSourceChanId,
        title: 'Shared Zero-Credit Source',
      }),
    ]);

    const concDests = await Promise.all(
      Array.from({ length: 7 }, (_, i) =>
        activeRepos.destinations.createForUser({
          userId: concUser.id,
          telegramChannelId: makeChannelId(51 + i),
          title: `Conc Dest ${i + 1}`,
          targetLanguage: 'es',
          botCanPost: true,
        }),
      ),
    );
    const concMsg = await repos.incomingMessages.recordIdempotently({
      userId: concUser.id,
      sourceId: concSource.id,
      telegramChannelId: sharedSourceChanId,
      telegramMessageId: '701',
      messageType: 'TEXT',
      textContent: `Concurrent 7-way blast ${TEST_RUN_ID}`,
      sourcePublishedAt: new Date(),
    });
    const concDeliveries = await Promise.all(
      concDests.map((dest) =>
        prisma.delivery.create({
          data: {
            userId: concUser.id,
            incomingMessageId: concMsg.message.id,
            destinationId: dest.id,
            idempotencyKey: `conc:${concMsg.message.id}:${dest.id}`,
            status: DeliveryStatus.PENDING,
          },
        }),
      ),
    );

    let telegramSendCount = 0;
    const concStages = createPipelineStageService({
      prisma,
      repositories: repos,
      deliveryReceiptStore: createInMemoryReceiptStore(),
      logger,
      entitlementService,
      deliveryExecutor: {
        async deliver() {
          // Small async jitter so concurrent workers overlap in flight!
          await new Promise((resolve) => setTimeout(resolve, 25));
          telegramSendCount += 1;
          return { telegramDestinationMessageId: String(80_000 + telegramSendCount) };
        },
      },
    });

    const concurrentResults = await Promise.all(
      concDeliveries.map((del) =>
        concStages.executeDelivery(
          {
            deliveryRecordId: del.id,
            userId: concUser.id,
            incomingPostId: concMsg.message.id,
            destinationChannelId: del.destinationId,
            translationId: null,
            targetLanguage: 'es',
            enqueuedAt: Date.now(),
          },
          { attemptsMade: 0, maxAttempts: 3 },
        ),
      ),
    );

    const deliveredCount = concurrentResults.filter((r) => r.status === 'delivered').length;
    const skippedCount = concurrentResults.filter((r) => r.status === 'skipped').length;
    expect(deliveredCount).toBe(3); // EXACTLY 3 sent!
    expect(skippedCount).toBe(4); // EXACTLY 4 blocked BEFORE sending!
    expect(telegramSendCount).toBe(3);

    const concAfter = await entitlementService.getAccountEntitlement(concUser.id);
    expect(concAfter.creditBalance).toBe(0);
    expect(concAfter.reservedCreditBalance).toBe(0);
    expect(concAfter.availableCreditBalance).toBe(0);

    // Zero-credit user notification was triggered with 0 balance!
    const concZeroEvent = zeroCreditEvents.find((e) => e.userId === concUser.id);
    expect(concZeroEvent).toBeDefined();
    expect(concZeroEvent?.snapshot.availableCreditBalance).toBe(0);

    // Delivery history is preserved!
    const preservedConcDeliveries = await prisma.delivery.count({
      where: { userId: concUser.id, status: DeliveryStatus.DELIVERED },
    });
    expect(preservedConcDeliveries).toBe(3);

    // --- PART 3: Exempt User (0 Credits, No Deduction, Deliveries Recorded, Never Negative) ---
    await entitlementService.grantExemption({
      targetUserId: exemptUser.id,
      adminActorId: ADMIN_ACTOR_ID,
      reason: 'Founding VIP exempt user',
    });
    const exemptDest = await repos.destinations.createForUser({
      userId: exemptUser.id,
      telegramChannelId: makeChannelId(70),
      title: 'Exempt Dest',
      targetLanguage: 'fr',
      botCanPost: true,
    });
    const exemptMsg = await repos.incomingMessages.recordIdempotently({
      userId: exemptUser.id,
      sourceId: exemptSource.id,
      telegramChannelId: sharedSourceChanId,
      telegramMessageId: '702',
      messageType: 'TEXT',
      textContent: `Exempt post ${TEST_RUN_ID}`,
      sourcePublishedAt: new Date(),
    });
    const exemptDelivery = await prisma.delivery.create({
      data: {
        userId: exemptUser.id,
        incomingMessageId: exemptMsg.message.id,
        destinationId: exemptDest.id,
        idempotencyKey: `exempt:${exemptMsg.message.id}:${exemptDest.id}`,
        status: DeliveryStatus.PENDING,
      },
    });
    const exemptExec = await concStages.executeDelivery(
      {
        deliveryRecordId: exemptDelivery.id,
        userId: exemptUser.id,
        incomingPostId: exemptMsg.message.id,
        destinationChannelId: exemptDest.id,
        translationId: null,
        targetLanguage: 'fr',
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 0, maxAttempts: 3 },
    );
    expect(exemptExec.status).toBe('delivered');
    const exemptAfter = await entitlementService.getAccountEntitlement(exemptUser.id);
    expect(exemptAfter.creditBalance).toBe(0); // NEVER negative!
    expect(
      await prisma.delivery.count({
        where: { userId: exemptUser.id, status: DeliveryStatus.DELIVERED },
      }),
    ).toBe(1);

    // --- PART 4: Zero-Credit Isolation -> Purchase Resumes; Suspended User NEVER Auto-Resumes! ---
    const ingestionService = createSourcePostIngestionService({
      sourceRepository: repos.sources,
      incomingMessageRepository: repos.incomingMessages,
      entitlementService,
      logger,
    });

    // Shared source post arrives while concUser has 0 credits, priorityUser has 999 credits, exemptUser is EXEMPT:
    // concUser is stopped, priorityUser & exemptUser continue distributing unaffected!
    const isolatedIngest = await ingestionService.handleChannelUpdate({
      update_id: 970_001,
      channel_post: {
        message_id: 703,
        date: Math.floor(Date.now() / 1000),
        chat: {
          id: Number(sharedSourceChanId),
          type: 'channel',
          title: 'Shared Zero-Credit Source',
        },
        text: 'Zero-credit isolation test',
      },
    });
    expect(isolatedIngest.status).toBe('accepted');
    if (isolatedIngest.status === 'accepted') {
      const userIdsAccepted = isolatedIngest.contexts.map((c) => c.userId);
      expect(userIdsAccepted).not.toContain(concUser.id);
      expect(userIdsAccepted).toContain(priorityUser.id);
      expect(userIdsAccepted).toContain(exemptUser.id);
    }

    // concUser purchases minimum $10 / 1,000 credits -> distribution resumes immediately!
    await purchaseAndSettlePack(concUser.id, 'pack_1000', '10.00');
    const resumedIngest = await ingestionService.handleChannelUpdate({
      update_id: 970_002,
      channel_post: {
        message_id: 704,
        date: Math.floor(Date.now() / 1000),
        chat: {
          id: Number(sharedSourceChanId),
          type: 'channel',
          title: 'Shared Zero-Credit Source',
        },
        text: 'Resumed after credit top-up',
      },
    });
    expect(resumedIngest.status).toBe('accepted');
    if (resumedIngest.status === 'accepted') {
      expect(resumedIngest.contexts.map((c) => c.userId)).toContain(concUser.id);
    }

    // Suspended user: creates invoice while active, gets suspended BEFORE webhook arrives ->
    // Webhook settles credits, but account MUST remain SUSPENDED and NEVER auto-resume!
    await activateLifetimeViaHeleket(suspendedUser.id);
    const pendingPackForSuspended = await billingService.initiateCreditPackPurchase(
      suspendedUser.id,
      'pack_1000',
    );
    if (!pendingPackForSuspended.ok) {
      throw new Error('Expected pack init before suspension');
    }
    await entitlementService.suspendAccount({
      targetUserId: suspendedUser.id,
      adminActorId: ADMIN_ACTOR_ID,
      reason: 'Compliance suspension',
    });
    const lateWebhook = makeSignedHeleketWebhook({
      uuid: pendingPackForSuspended.order.providerInvoiceId,
      order_id: pendingPackForSuspended.order.orderNumber,
      status: 'paid',
      amount: '10.00',
      currency: 'USD',
      payment_amount: '10.00',
      payer_currency: 'USDT',
      txid: `0xsusp_${TEST_RUN_ID}`,
      is_final: true,
    });
    const lateSettled = await billingService.processVerifiedHeleketWebhook(lateWebhook);
    expect(lateSettled.status).toBe('settled');

    const suspendedAfterTopUp = await entitlementService.getAccountEntitlement(suspendedUser.id);
    expect(suspendedAfterTopUp.accessState).toBe(AccountAccessState.SUSPENDED);
    expect(suspendedAfterTopUp.isSuspended).toBe(true);
    expect(suspendedAfterTopUp.purchasedCreditBalance).toBe(1_000);

    const suspendedElig = await entitlementService.checkDistributionEligibility({
      userId: suspendedUser.id,
    });
    expect(suspendedElig.eligible).toBe(false);
    if (!suspendedElig.eligible) {
      expect(suspendedElig.reason).toBe('ACCOUNT_SUSPENDED');
    }

    // Concurrent idempotent consumeDeliveryCredits on identical deliveryId -> EXACTLY 1 debit!
    const sameDeliveryId = `same_dl_race_${TEST_RUN_ID}`;
    const raceResults = await Promise.all(
      Array.from({ length: 5 }, () =>
        entitlementService.consumeDeliveryCredits({
          userId: priorityUser.id,
          deliveryId: sameDeliveryId,
        }),
      ),
    );
    expect(raceResults.every((r) => r.ok)).toBe(true);
    const debitsForSame = await prisma.creditTransaction.findMany({
      where: {
        userId: priorityUser.id,
        deliveryId: sameDeliveryId,
        type: CreditTransactionType.DELIVERY_DEBIT,
      },
    });
    expect(debitsForSame).toHaveLength(1);
    expect(debitsForSame[0]?.category).toBe(CreditCategory.PURCHASED);
  }, 180_000);
});
