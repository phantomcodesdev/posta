import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../src/config/logger.js';
import { createDatabaseClient, type DatabaseClient } from '../../src/database/prisma.js';
import {
  TelegramAmbiguousTimeoutError,
  TelegramDeliveryError,
  TelegramRateLimitError,
} from '../../src/distribution/delivery-errors.js';
import {
  CreditCategory,
  CreditReservationStatus,
  CreditTransactionType,
  DeliveryStatus,
  IncomingMessageStatus,
  IncomingMessageType,
  MediaGroupStatus,
  PaymentOrderStatus,
} from '../../src/generated/prisma/client.js';
import { createDeliveryRecoveryService } from '../../src/reliability/recovery.service.js';
import { createRepositories, type Repositories } from '../../src/repositories/index.js';
import {
  computeHeleketSignature,
  createBillingService,
  createEntitlementService,
  createHeleketClient,
  type BillingService,
  type CreditNotificationEvent,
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
import { createUserReportingService } from '../../src/services/reporting/reporting.service.js';

dotenv.config({ quiet: true });

const DATABASE_URL = process.env['DATABASE_URL'];
const TEST_RUN_ID = randomUUID().slice(0, 8);
const RUN_SEED = Number.parseInt(TEST_RUN_ID, 16) % 100_000;
const HELEKET_MERCHANT_ID = '99999999-8888-7777-6666-555555555555';
const HELEKET_API_KEY = `hk_phase9_secret_${TEST_RUN_ID}`;
const ADMIN_ACTOR_ID = '999888777';

const EXACT_ZERO_CREDIT_MESSAGE =
  'You have insufficient distribution credits. Your messages cannot be delivered until you purchase additional credits.';

function makeTgUserId(offset: number): string {
  return String(9_200_000_000 + RUN_SEED * 100 + offset);
}

function makeChannelId(offset: number): string {
  return `-100${9_900_000_000 + RUN_SEED * 100 + offset}`;
}

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be present`);
  }
  return value;
}

function makeSignedHeleketWebhook(payload: Record<string, unknown>): string {
  const sign = computeHeleketSignature(JSON.stringify(payload), HELEKET_API_KEY);
  return JSON.stringify({ ...payload, sign });
}

function createToggleableReceiptStore(isRedisDown: () => boolean): DeliveryReceiptStore {
  const store = new Map<string, DeliveryReceipt>();
  return {
    save(receipt) {
      if (isRedisDown()) {
        // Matches production fail-open Redis receipt store semantics
        return Promise.resolve();
      }
      store.set(receipt.deliveryId, receipt);
      return Promise.resolve();
    },
    get(deliveryId) {
      if (isRedisDown()) {
        return Promise.resolve(null);
      }
      return Promise.resolve(store.get(deliveryId) ?? null);
    },
    clear(deliveryId) {
      if (isRedisDown()) {
        return Promise.resolve();
      }
      store.delete(deliveryId);
      return Promise.resolve();
    },
  };
}

describe('Phase 9: Strict credit enforcement, all-or-nothing batch reservation, retries, UNCERTAIN & concurrency (live Neon PostgreSQL)', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
  const createdUserIds: string[] = [];
  const creditAlerts: CreditNotificationEvent[] = [];
  const paymentNotifications: Array<{ telegramUserId: string; text: string }> = [];

  let db: DatabaseClient | undefined;
  let repos: Repositories;
  let heleketClient: HeleketClient;
  let entitlementService: EntitlementService;
  let billingService: BillingService;
  let invoiceSeq = 1;
  let msgSeq = 10_000;

  beforeAll(async () => {
    if (!DATABASE_URL) {
      throw new Error('DATABASE_URL is required for Phase 9 Neon PostgreSQL integration tests');
    }

    db = createDatabaseClient(DATABASE_URL, logger);
    await db.ping();
    repos = createRepositories(db.prisma);

    const mockFetch: typeof fetch = vi.fn<typeof fetch>((_input, init) => {
      const bodyStr = typeof init?.body === 'string' ? init.body : '{}';
      const reqBody = JSON.parse(bodyStr) as { order_id?: string };
      const invUuid = `hk_p9_${TEST_RUN_ID}_${invoiceSeq++}`;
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
        minCreditPurchaseCredits: 1_000,
        minCreditPurchaseCents: 1_000,
      },
      adminTelegramUserIds: [ADMIN_ACTOR_ID],
      onCreditNotification: (event) => {
        creditAlerts.push(event);
        return Promise.resolve();
      },
    });

    billingService = createBillingService({
      prisma: db.prisma,
      entitlementService,
      heleketClient,
      logger,
      notifyUser: (telegramUserId: string, text: string) => {
        paymentNotifications.push({ telegramUserId, text });
        return Promise.resolve();
      },
    });
  }, 30_000);

  afterAll(async () => {
    if (db && createdUserIds.length > 0) {
      await db.prisma.user
        .deleteMany({ where: { id: { in: createdUserIds } } })
        .catch(() => undefined);
    }
    await db?.disconnect();
  }, 30_000);

  async function createAccountWithChannels(
    offset: number,
    destinationCount: number,
    mode: 'payment_required' | 'lifetime' | 'exempt',
    desiredCredits?: number,
  ) {
    if (!db) throw new Error('DB not initialized');
    const user = await repos.users.upsertByTelegramUserId({
      telegramUserId: makeTgUserId(offset),
      username: `p9_user_${offset}_${TEST_RUN_ID}`,
      firstName: `Phase9_${offset}`,
    });
    createdUserIds.push(user.id);

    const source = await repos.sources.registerActiveForUser({
      userId: user.id,
      telegramChannelId: makeChannelId(offset * 20),
      title: `Source ${offset}`,
      username: null,
    });

    const langs = ['es', 'fr', 'de', 'pt', 'it', 'ar', 'ru', 'ja', 'ko', 'tr'];
    const destinations = [];
    for (let i = 0; i < destinationCount; i += 1) {
      const dest = await repos.destinations.createForUser({
        userId: user.id,
        telegramChannelId: makeChannelId(offset * 20 + i + 1),
        title: `Dest ${offset}-${i + 1}`,
        username: null,
        targetLanguage: langs[i % langs.length] ?? 'es',
        botCanPost: true,
      });
      destinations.push(dest);
    }

    if (mode === 'lifetime') {
      const init = await billingService.initiateLifetimePurchase(user.id);
      if (!init.ok) throw new Error(`Failed lifetime init: ${init.reason}`);
      const payload = {
        type: 'payment',
        uuid: must(init.order.providerInvoiceId, 'lifetime invoice id'),
        order_id: init.order.orderNumber,
        amount: '500.00',
        payment_amount: '500.00',
        payment_amount_usd: '500.00',
        merchant_amount: '495.00',
        currency: 'USD',
        payer_currency: 'USDT',
        network: 'tron',
        status: 'paid',
        is_final: true,
        txid: `tx_life_${offset}_${TEST_RUN_ID}`,
      };
      const wh = await billingService.processVerifiedHeleketWebhook(
        makeSignedHeleketWebhook(payload),
      );
      expect(wh.status).toBe('settled');

      if (desiredCredits !== undefined && desiredCredits !== 2_000) {
        const diff = desiredCredits - 2_000;
        await db.prisma.userEntitlement.update({
          where: { userId: user.id },
          data: {
            creditBalance: desiredCredits,
            complimentaryCreditBalance: Math.max(0, desiredCredits),
            reservedCreditBalance: 0,
            zeroCreditNotifiedAt: null,
            lastCreditAlertKey: null,
            lastCreditAlertAt: null,
          },
        });
        await db.prisma.creditTransaction.create({
          data: {
            userId: user.id,
            type: CreditTransactionType.REVERSAL_CORRECTION,
            category: CreditCategory.SYSTEM,
            amount: diff,
            balanceAfter: desiredCredits,
            complimentaryBalanceAfter: Math.max(0, desiredCredits),
            adminComplimentaryBalanceAfter: 0,
            purchasedBalanceAfter: 0,
            idempotencyKey: `test-seed:${user.id}:${randomUUID()}`,
            description: `Test fixture seed to ${desiredCredits} credits`,
          },
        });
      }
    } else if (mode === 'exempt') {
      await entitlementService.grantExemption({
        targetUserId: user.id,
        adminActorId: ADMIN_ACTOR_ID,
        reason: 'Phase 9 exempt testing',
      });
    }

    return { user, source, destinations };
  }

  function createStagesForTest(
    deliveryImpl?: (req: Parameters<DeliveryStageExecutor['deliver']>[0]) => Promise<{
      readonly telegramDestinationMessageId: string;
    }>,
    options?: {
      readonly receiptStore?: DeliveryReceiptStore;
      readonly repositoriesOverride?: Repositories;
    },
  ) {
    if (!db) throw new Error('DB not initialized');
    let sentCounter = 0;
    const sentDeliveryIds: string[] = [];
    const translationExecutor: TranslationStageExecutor = {
      provider: 'phase9-mock',
      translate(req) {
        return Promise.resolve({
          translatedContent: `[${req.targetLanguage}] ${req.content}`,
          detectedSourceLanguage: 'en',
          sameLanguageBypass: false,
        });
      },
    };
    const deliveryExecutor: DeliveryStageExecutor = {
      async deliver(req) {
        sentDeliveryIds.push(req.delivery.id);
        if (deliveryImpl) {
          return deliveryImpl(req);
        }
        sentCounter += 1;
        return { telegramDestinationMessageId: String(80_000 + sentCounter) };
      },
    };
    const receiptStore = options?.receiptStore ?? createToggleableReceiptStore(() => false);
    const stages = createPipelineStageService({
      prisma: db.prisma,
      repositories: options?.repositoriesOverride ?? repos,
      deliveryReceiptStore: receiptStore,
      logger,
      translationExecutor,
      deliveryExecutor,
      entitlementService,
    });
    return { stages, receiptStore, sentDeliveryIds };
  }

  async function seedIncomingPost(
    userId: string,
    sourceId: string,
    channelId: string,
    text: string,
  ) {
    if (!db) throw new Error('DB not initialized');
    const id = ++msgSeq;
    return db.prisma.incomingMessage.create({
      data: {
        userId,
        sourceId,
        telegramChannelId: channelId,
        telegramMessageId: String(id),
        telegramUpdateId: String(id),
        messageType: IncomingMessageType.TEXT,
        textContent: text,
        contentFingerprint: `fp_${id}_${TEST_RUN_ID}`,
        payloadJson: { entities: [], captionEntities: [] },
        status: IncomingMessageStatus.PROCESSING,
      },
    });
  }

  it('1. ZERO BALANCE, PAYMENT_REQUIRED, EXEMPT (exemptAtDelivery=true) & SUSPENDED EXEMPT enforcement', async () => {
    if (!db) throw new Error('DB missing');

    // A. Lifetime user with 0 credits cannot distribute via Stage 2, Stage 4, or manual retry.
    const {
      user: zeroUser,
      source: zeroSrc,
      destinations: zeroDests,
    } = await createAccountWithChannels(1, 2, 'lifetime', 0);
    const { stages, sentDeliveryIds } = createStagesForTest();

    const zeroElig = await entitlementService.checkDistributionEligibility({
      userId: zeroUser.id,
      requiredCredits: 1,
    });
    expect(zeroElig.eligible).toBe(false);
    if (!zeroElig.eligible) {
      expect(zeroElig.reason).toBe('INSUFFICIENT_CREDITS');
      expect(zeroElig.userMessage).toBe(EXACT_ZERO_CREDIT_MESSAGE);
    }

    const alertsBeforeZero = creditAlerts.filter((a) => a.userId === zeroUser.id).length;
    const postZero = await seedIncomingPost(
      zeroUser.id,
      zeroSrc.id,
      zeroSrc.telegramChannelId,
      'Zero balance post must be blocked',
    );
    const prepZero = await stages.prepareUserDistribution({
      incomingPostId: postZero.id,
      userId: zeroUser.id,
      sourceId: zeroSrc.id,
      telegramChatId: zeroSrc.telegramChannelId,
      telegramMessageId: postZero.telegramMessageId,
      enqueuedAt: Date.now(),
    });
    expect(prepZero.status).toBe('skipped');
    expect(prepZero.deliveriesQueued).toBe(0);
    // Source message history is preserved (SKIPPED, never deleted!)
    const storedZeroPost = await db.prisma.incomingMessage.findUnique({
      where: { id: postZero.id },
    });
    expect(storedZeroPost?.status).toBe(IncomingMessageStatus.SKIPPED);
    expect(
      await db.prisma.delivery.count({
        where: { userId: zeroUser.id, incomingMessageId: postZero.id },
      }),
    ).toBe(0);

    // Repeating another zero-balance post must NOT send duplicate spam alerts (deduplicated!).
    const postZero2 = await seedIncomingPost(
      zeroUser.id,
      zeroSrc.id,
      zeroSrc.telegramChannelId,
      'Second zero balance post',
    );
    await stages.prepareUserDistribution({
      incomingPostId: postZero2.id,
      userId: zeroUser.id,
      sourceId: zeroSrc.id,
      telegramChatId: zeroSrc.telegramChannelId,
      telegramMessageId: postZero2.telegramMessageId,
      enqueuedAt: Date.now(),
    });
    const zeroUserAlerts = creditAlerts.filter((a) => a.userId === zeroUser.id);
    expect(zeroUserAlerts.length - alertsBeforeZero).toBe(1);
    expect(zeroUserAlerts[0]?.trigger).toBe('distribution_blocked');

    // Manual retry at 0 credits is also blocked and never queues or sends.
    const historicalFailedDelivery = await repos.deliveries.createForUser({
      userId: zeroUser.id,
      incomingMessageId: postZero.id,
      destinationId: must(zeroDests[0], 'zero destination').id,
      status: DeliveryStatus.FAILED,
    });
    const reporting = createUserReportingService({
      deliveries: repos.deliveries,
      destinations: repos.destinations,
      sources: repos.sources,
      entitlementService,
      logger,
    });
    const manualRetryBlocked = await reporting.retryFailedDelivery(
      zeroUser.id,
      historicalFailedDelivery.id,
    );
    expect(manualRetryBlocked).toEqual({
      ok: false,
      reason: 'INSUFFICIENT_CREDITS',
      userMessage: EXACT_ZERO_CREDIT_MESSAGE,
    });
    expect(sentDeliveryIds).toHaveLength(0);

    // B. PAYMENT_REQUIRED user cannot distribute.
    const { user: unpaidUser, source: unpaidSrc } = await createAccountWithChannels(
      2,
      1,
      'payment_required',
    );
    const unpaidPost = await seedIncomingPost(
      unpaidUser.id,
      unpaidSrc.id,
      unpaidSrc.telegramChannelId,
      'Unpaid blocked post',
    );
    const unpaidPrep = await stages.prepareUserDistribution({
      incomingPostId: unpaidPost.id,
      userId: unpaidUser.id,
      sourceId: unpaidSrc.id,
      telegramChatId: unpaidSrc.telegramChannelId,
      telegramMessageId: unpaidPost.telegramMessageId,
      enqueuedAt: Date.now(),
    });
    expect(unpaidPrep.status).toBe('skipped');
    expect(await db.prisma.delivery.count({ where: { userId: unpaidUser.id } })).toBe(0);

    // C. EXEMPT user distributes with 0 credits & records Delivery.exemptAtDelivery === true!
    const {
      user: exemptUser,
      source: exemptSrc,
      destinations: exemptDests,
    } = await createAccountWithChannels(3, 2, 'exempt');
    const exemptPost = await seedIncomingPost(
      exemptUser.id,
      exemptSrc.id,
      exemptSrc.telegramChannelId,
      'Exempt user post with 0 credits',
    );
    const exemptPrep = await stages.prepareUserDistribution({
      incomingPostId: exemptPost.id,
      userId: exemptUser.id,
      sourceId: exemptSrc.id,
      telegramChatId: exemptSrc.telegramChannelId,
      telegramMessageId: exemptPost.telegramMessageId,
      enqueuedAt: Date.now(),
    });
    expect(exemptPrep.status).toBe('prepared');
    expect(exemptPrep.destinationsMatched).toBe(2);

    const exemptDeliveries = await db.prisma.delivery.findMany({
      where: { userId: exemptUser.id, incomingMessageId: exemptPost.id },
    });
    expect(exemptDeliveries).toHaveLength(2);
    for (const deliv of exemptDeliveries) {
      expect(deliv.exemptAtDelivery).toBe(true);
      await db.prisma.translation.update({
        where: { id: must(deliv.translationId, 'delivery translationId') },
        data: { status: 'COMPLETED', translatedContent: 'Translated exempt text' },
      });
      const exec = await stages.executeDelivery(
        {
          deliveryRecordId: deliv.id,
          userId: exemptUser.id,
          incomingPostId: exemptPost.id,
          destinationChannelId: deliv.destinationId,
          translationId: deliv.translationId,
          targetLanguage: 'es',
          enqueuedAt: Date.now(),
        },
        { attemptsMade: 0, maxAttempts: 5 },
      );
      expect(exec.status).toBe('delivered');
      const finalRow = await db.prisma.delivery.findUnique({ where: { id: deliv.id } });
      expect(finalRow?.status).toBe(DeliveryStatus.DELIVERED);
      expect(finalRow?.exemptAtDelivery).toBe(true);
    }
    expect(await db.prisma.creditReservation.count({ where: { userId: exemptUser.id } })).toBe(0);
    expect(await db.prisma.creditTransaction.count({ where: { userId: exemptUser.id } })).toBe(0);

    // D. Suspended EXEMPT user CANNOT distribute!
    await entitlementService.suspendAccount({
      targetUserId: exemptUser.id,
      adminActorId: ADMIN_ACTOR_ID,
      reason: 'Abuse investigation',
    });
    const suspendedPost = await seedIncomingPost(
      exemptUser.id,
      exemptSrc.id,
      exemptSrc.telegramChannelId,
      'Suspended exempt post must be blocked',
    );
    const suspendedPrep = await stages.prepareUserDistribution({
      incomingPostId: suspendedPost.id,
      userId: exemptUser.id,
      sourceId: exemptSrc.id,
      telegramChatId: exemptSrc.telegramChannelId,
      telegramMessageId: suspendedPost.telegramMessageId,
      enqueuedAt: Date.now(),
    });
    expect(suspendedPrep.status).toBe('skipped');
    expect(
      await db.prisma.delivery.count({
        where: { userId: exemptUser.id, incomingMessageId: suspendedPost.id },
      }),
    ).toBe(0);
    expect(exemptDests).toHaveLength(2);
  }, 150_000);

  it('2. INSUFFICIENT BALANCE all-or-nothing (3 vs 5, 4 vs 5, exact 5 vs 5) & 4-photo album to 5 destinations = 5 credits', async () => {
    if (!db) throw new Error('DB missing');

    // A. 3 credits vs 5 destinations -> 0 deliveries, 0 reservations, exact 5-vs-3 alert once.
    const { user, source, destinations } = await createAccountWithChannels(4, 5, 'lifetime', 3);
    const { stages } = createStagesForTest();

    const post3 = await seedIncomingPost(
      user.id,
      source.id,
      source.telegramChannelId,
      'Post with 3 credits vs 5 destinations',
    );
    const prep3 = await stages.prepareUserDistribution({
      incomingPostId: post3.id,
      userId: user.id,
      sourceId: source.id,
      telegramChatId: source.telegramChannelId,
      telegramMessageId: post3.telegramMessageId,
      enqueuedAt: Date.now(),
    });
    expect(prep3.status).toBe('skipped');
    expect(prep3.deliveriesQueued).toBe(0);
    expect(await db.prisma.delivery.count({ where: { userId: user.id } })).toBe(0);
    const snapAfter3 = await entitlementService.getAccountEntitlement(user.id);
    expect(snapAfter3.creditBalance).toBe(3);
    expect(snapAfter3.reservedCreditBalance).toBe(0);

    const insufficientAlerts = creditAlerts.filter(
      (a) => a.userId === user.id && a.trigger === 'insufficient_credits_for_destinations',
    );
    expect(insufficientAlerts).toHaveLength(1);
    expect(insufficientAlerts[0]).toMatchObject({
      requiredCredits: 5,
      availableCredits: 3,
      activeDestinations: 5,
    });

    // B. 4 credits vs 5 destinations -> STILL 0 deliveries, 0 reservations!
    await db.prisma.userEntitlement.update({
      where: { userId: user.id },
      data: { creditBalance: 4, complimentaryCreditBalance: 4 },
    });
    const post4 = await seedIncomingPost(
      user.id,
      source.id,
      source.telegramChannelId,
      'Post with 4 credits vs 5 destinations',
    );
    const prep4 = await stages.prepareUserDistribution({
      incomingPostId: post4.id,
      userId: user.id,
      sourceId: source.id,
      telegramChatId: source.telegramChannelId,
      telegramMessageId: post4.telegramMessageId,
      enqueuedAt: Date.now(),
    });
    expect(prep4.status).toBe('skipped');
    expect(await db.prisma.delivery.count({ where: { userId: user.id } })).toBe(0);
    expect((await entitlementService.getAccountEntitlement(user.id)).reservedCreditBalance).toBe(0);

    // C. Exact 5 credits vs 5 destinations -> ALL 5 reserved atomically, ALL 5 delivered, balance 5 -> 0, zero-credit alert sent once!
    await db.prisma.userEntitlement.update({
      where: { userId: user.id },
      data: {
        creditBalance: 5,
        complimentaryCreditBalance: 5,
        zeroCreditNotifiedAt: null,
        lastCreditAlertKey: null,
        lastCreditAlertAt: null,
      },
    });
    const post5 = await seedIncomingPost(
      user.id,
      source.id,
      source.telegramChannelId,
      'Post with exact 5 credits vs 5 destinations',
    );
    const prep5 = await stages.prepareUserDistribution({
      incomingPostId: post5.id,
      userId: user.id,
      sourceId: source.id,
      telegramChatId: source.telegramChannelId,
      telegramMessageId: post5.telegramMessageId,
      enqueuedAt: Date.now(),
    });
    expect(prep5.status).toBe('prepared');
    expect(prep5.destinationsMatched).toBe(5);

    // All 5 credits atomically reserved upfront; available = 0 while reserved = 5!
    const snapReserved = await entitlementService.getAccountEntitlement(user.id);
    expect(snapReserved.creditBalance).toBe(5);
    expect(snapReserved.reservedCreditBalance).toBe(5);
    expect(snapReserved.availableCreditBalance).toBe(0);

    const deliveries5 = await db.prisma.delivery.findMany({
      where: { userId: user.id, incomingMessageId: post5.id },
    });
    expect(deliveries5).toHaveLength(5);

    // Mark translations completed & deliver all 5 (even with unreserved available=0, existing HELD reservations execute cleanly!)
    for (const deliv of deliveries5) {
      await db.prisma.translation.update({
        where: { id: must(deliv.translationId, 'delivery translationId') },
        data: { status: 'COMPLETED', translatedContent: `Translated for ${deliv.destinationId}` },
      });
      const res = await stages.executeDelivery(
        {
          deliveryRecordId: deliv.id,
          userId: user.id,
          incomingPostId: post5.id,
          destinationChannelId: deliv.destinationId,
          translationId: deliv.translationId,
          targetLanguage: 'es',
          enqueuedAt: Date.now(),
        },
        { attemptsMade: 0, maxAttempts: 5 },
      );
      expect(res.status).toBe('delivered');
    }

    const snapAfter5 = await entitlementService.getAccountEntitlement(user.id);
    expect(snapAfter5.creditBalance).toBe(0);
    expect(snapAfter5.reservedCreditBalance).toBe(0);
    expect(snapAfter5.availableCreditBalance).toBe(0);

    // Ledger contains 5 CREDIT_RESERVATION rows AND 5 DELIVERY_DEBIT rows!
    const reserveTxs = await db.prisma.creditTransaction.findMany({
      where: { userId: user.id, type: CreditTransactionType.CREDIT_RESERVATION },
    });
    const debitTxs = await db.prisma.creditTransaction.findMany({
      where: { userId: user.id, type: CreditTransactionType.DELIVERY_DEBIT },
    });
    expect(reserveTxs).toHaveLength(5);
    expect(debitTxs).toHaveLength(5);
    expect(
      creditAlerts.some((a) => a.userId === user.id && a.trigger === 'delivery_depleted'),
    ).toBe(true);

    // D. 4-photo Media Album to 5 destinations = EXACTLY 5 credits (NOT 20!)
    await db.prisma.userEntitlement.update({
      where: { userId: user.id },
      data: {
        creditBalance: 5,
        complimentaryCreditBalance: 5,
        reservedCreditBalance: 0,
        zeroCreditNotifiedAt: null,
        lastCreditAlertKey: null,
        lastCreditAlertAt: null,
      },
    });
    const albumGroup = await db.prisma.incomingMediaGroup.create({
      data: {
        userId: user.id,
        sourceId: source.id,
        telegramChannelId: source.telegramChannelId,
        telegramMediaGroupId: `mg_p9_${TEST_RUN_ID}`,
        status: MediaGroupStatus.PROCESSING,
        readyAt: new Date(Date.now() - 5_000),
      },
    });
    const albumItems = [];
    for (let idx = 0; idx < 4; idx += 1) {
      const mId = ++msgSeq;
      const item = await db.prisma.incomingMessage.create({
        data: {
          userId: user.id,
          sourceId: source.id,
          incomingMediaGroupId: albumGroup.id,
          mediaGroupId: albumGroup.telegramMediaGroupId,
          telegramChannelId: source.telegramChannelId,
          telegramMessageId: String(mId),
          telegramUpdateId: String(mId),
          messageType: IncomingMessageType.PHOTO,
          captionContent: idx === 0 ? 'Four-photo album caption' : null,
          payloadJson: {
            entities: [],
            captionEntities: [],
            media: { kind: 'photo', fileId: `file_p9_${idx}`, fileUniqueId: `u_p9_${idx}` },
          },
          status: IncomingMessageStatus.PROCESSING,
        },
      });
      albumItems.push(item);
    }

    const anchorAlbumItem = must(albumItems[0], 'album anchor item');
    const albumPrep = await stages.prepareUserDistribution({
      incomingPostId: anchorAlbumItem.id,
      incomingMediaGroupId: albumGroup.id,
      mediaGroupId: albumGroup.telegramMediaGroupId,
      userId: user.id,
      sourceId: source.id,
      telegramChatId: source.telegramChannelId,
      telegramMessageId: anchorAlbumItem.telegramMessageId,
      enqueuedAt: Date.now(),
    });
    expect(albumPrep.status).toBe('prepared');
    expect(albumPrep.destinationsMatched).toBe(5);
    expect((await entitlementService.getAccountEntitlement(user.id)).reservedCreditBalance).toBe(5);

    const albumDeliveries = await db.prisma.delivery.findMany({
      where: { userId: user.id, incomingMediaGroupId: albumGroup.id },
    });
    expect(albumDeliveries).toHaveLength(5);
    for (const deliv of albumDeliveries) {
      if (deliv.translationId) {
        await db.prisma.translation.update({
          where: { id: deliv.translationId },
          data: { status: 'COMPLETED', translatedContent: 'Translated album caption' },
        });
      }
      const exec = await stages.executeDelivery(
        {
          deliveryRecordId: deliv.id,
          userId: user.id,
          incomingPostId: anchorAlbumItem.id,
          incomingMediaGroupId: albumGroup.id,
          destinationChannelId: deliv.destinationId,
          translationId: deliv.translationId,
          targetLanguage: 'es',
          enqueuedAt: Date.now(),
        },
        { attemptsMade: 0, maxAttempts: 5 },
      );
      expect(exec.status).toBe('delivered');
    }
    const afterAlbumSnap = await entitlementService.getAccountEntitlement(user.id);
    expect(afterAlbumSnap.creditBalance).toBe(0);
    expect(afterAlbumSnap.reservedCreditBalance).toBe(0);
    expect(destinations).toHaveLength(5);
  }, 150_000);

  it('3. Retry reuses HELD reservation, permanent failure releases + alerts, UNCERTAIN holds & reconciles safely, unreserved job blocked at 0', async () => {
    if (!db) throw new Error('DB missing');

    const { user, source, destinations } = await createAccountWithChannels(5, 1, 'lifetime', 10);
    const dest = must(destinations[0], 'primary destination');
    const receiptStore = createToggleableReceiptStore(() => false);
    const recoveryService = createDeliveryRecoveryService({
      prisma: db.prisma,
      repositories: repos,
      deliveryReceiptStore: receiptStore,
      entitlementService,
      logger,
    });

    const createReservedDelivery = async (label: string) => {
      const post = await seedIncomingPost(user.id, source.id, source.telegramChannelId, label);
      const deliv = await repos.deliveries.createForUser({
        userId: user.id,
        incomingMessageId: post.id,
        destinationId: dest.id,
        status: DeliveryStatus.PENDING,
      });
      const res = await entitlementService.reserveDeliveryCredit({
        userId: user.id,
        deliveryId: deliv.id,
      });
      expect(res.ok).toBe(true);
      return { post, deliv };
    };

    // A. Permanent Telegram failure -> releases reservation + writes CREDIT_RESERVATION_RELEASE + sends reservation_released alert!
    const permCase = await createReservedDelivery('Permanent failure test');
    const permStages = createStagesForTest(() =>
      Promise.reject(
        new TelegramDeliveryError(
          'Bot was kicked from channel',
          'TELEGRAM_DESTINATION_ACCESS_DENIED',
          {
            retryable: false,
            httpStatus: 403,
          },
        ),
      ),
    ).stages;

    await expect(
      permStages.executeDelivery(
        {
          deliveryRecordId: permCase.deliv.id,
          userId: user.id,
          incomingPostId: permCase.post.id,
          destinationChannelId: dest.id,
          translationId: null,
          targetLanguage: 'es',
          enqueuedAt: Date.now(),
        },
        { attemptsMade: 0, maxAttempts: 5 },
      ),
    ).rejects.toThrow(/TELEGRAM_DESTINATION_ACCESS_DENIED/);

    const afterPermSnap = await entitlementService.getAccountEntitlement(user.id);
    expect(afterPermSnap.creditBalance).toBe(10);
    expect(afterPermSnap.reservedCreditBalance).toBe(0);
    const permReleaseTxs = await db.prisma.creditTransaction.findMany({
      where: {
        userId: user.id,
        deliveryId: permCase.deliv.id,
        type: CreditTransactionType.CREDIT_RESERVATION_RELEASE,
      },
    });
    expect(permReleaseTxs).toHaveLength(1);
    expect(
      creditAlerts.some(
        (a) =>
          a.userId === user.id &&
          a.trigger === 'reservation_released' &&
          a.deliveryId === permCase.deliv.id,
      ),
    ).toBe(true);

    // B. Automatic retry (429 rate-limit + 500 transient error) -> REUSES existing HELD reservation (zero release/re-reserve) and charges ONCE on success!
    const retryCase = await createReservedDelivery('Retry reuse reservation test');
    let retryAttempt = 0;
    const retryStages = createStagesForTest(() => {
      retryAttempt += 1;
      if (retryAttempt === 1) {
        return Promise.reject(new TelegramRateLimitError(1_000, 'Too Many Requests'));
      }
      if (retryAttempt === 2) {
        return Promise.reject(
          new TelegramDeliveryError('Telegram 500 internal error', 'TELEGRAM_SERVER_ERROR', {
            retryable: true,
            httpStatus: 500,
          }),
        );
      }
      return Promise.resolve({ telegramDestinationMessageId: '88001' });
    }).stages;

    await expect(
      retryStages.executeDelivery(
        {
          deliveryRecordId: retryCase.deliv.id,
          userId: user.id,
          incomingPostId: retryCase.post.id,
          destinationChannelId: dest.id,
          translationId: null,
          targetLanguage: 'es',
          enqueuedAt: Date.now(),
        },
        { attemptsMade: 0, maxAttempts: 5 },
      ),
    ).rejects.toThrow();
    // Reservation MUST still be HELD (1), NOT released!
    expect((await entitlementService.getAccountEntitlement(user.id)).reservedCreditBalance).toBe(1);

    await expect(
      retryStages.executeDelivery(
        {
          deliveryRecordId: retryCase.deliv.id,
          userId: user.id,
          incomingPostId: retryCase.post.id,
          destinationChannelId: dest.id,
          translationId: null,
          targetLanguage: 'es',
          enqueuedAt: Date.now(),
        },
        { attemptsMade: 1, maxAttempts: 5 },
      ),
    ).rejects.toThrow(/Telegram 500/);
    expect((await entitlementService.getAccountEntitlement(user.id)).reservedCreditBalance).toBe(1);

    const retryOk = await retryStages.executeDelivery(
      {
        deliveryRecordId: retryCase.deliv.id,
        userId: user.id,
        incomingPostId: retryCase.post.id,
        destinationChannelId: dest.id,
        translationId: null,
        targetLanguage: 'es',
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 2, maxAttempts: 5 },
    );
    expect(retryOk.status).toBe('delivered');
    // Exactly 1 CREDIT_RESERVATION, 0 releases, 1 DELIVERY_DEBIT -> balance 10 -> 9!
    expect(
      await db.prisma.creditTransaction.count({
        where: {
          userId: user.id,
          deliveryId: retryCase.deliv.id,
          type: CreditTransactionType.CREDIT_RESERVATION,
        },
      }),
    ).toBe(1);
    expect(
      await db.prisma.creditTransaction.count({
        where: {
          userId: user.id,
          deliveryId: retryCase.deliv.id,
          type: CreditTransactionType.CREDIT_RESERVATION_RELEASE,
        },
      }),
    ).toBe(0);
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(9);
    expect((await entitlementService.getAccountEntitlement(user.id)).reservedCreditBalance).toBe(0);

    // Duplicate invocation of an already-delivered delivery -> duplicate_ignored, 0 double charge!
    const dupRes = await retryStages.executeDelivery(
      {
        deliveryRecordId: retryCase.deliv.id,
        userId: user.id,
        incomingPostId: retryCase.post.id,
        destinationChannelId: dest.id,
        translationId: null,
        targetLanguage: 'es',
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 3, maxAttempts: 5 },
    );
    expect(dupRes.status).toBe('duplicate_ignored');
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(9);

    // C. UNCERTAIN Telegram ambiguous timeout -> keeps HELD, NO blind resend, reconciles via reconcileUncertainAsDelivered (9 -> 8)
    const uncDeliverCase = await createReservedDelivery('Uncertain then reconciled delivered');
    const timeoutStages = createStagesForTest(() =>
      Promise.reject(new TelegramAmbiguousTimeoutError('Socket timed out awaiting Telegram send')),
    ).stages;
    const uncRes = await timeoutStages.executeDelivery(
      {
        deliveryRecordId: uncDeliverCase.deliv.id,
        userId: user.id,
        incomingPostId: uncDeliverCase.post.id,
        destinationChannelId: dest.id,
        translationId: null,
        targetLanguage: 'es',
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 0, maxAttempts: 5 },
    );
    expect(uncRes.status).toBe('uncertain');
    const uncSnap = await entitlementService.getAccountEntitlement(user.id);
    expect(uncSnap.creditBalance).toBe(9);
    expect(uncSnap.reservedCreditBalance).toBe(1);
    const uncResRow = await db.prisma.creditReservation.findUnique({
      where: { deliveryId: uncDeliverCase.deliv.id },
    });
    expect(uncResRow?.status).toBe(CreditReservationStatus.HELD);

    // Operator reconciles as DELIVERED -> captures held credit (9 -> 8, reserved 1 -> 0)!
    await recoveryService.reconcileUncertainAsDelivered({
      deliveryId: uncDeliverCase.deliv.id,
      userId: user.id,
      telegramDestinationMessageId: '99123',
      note: 'Confirmed visible in destination channel',
    });
    const afterUncDelivSnap = await entitlementService.getAccountEntitlement(user.id);
    expect(afterUncDelivSnap.creditBalance).toBe(8);
    expect(afterUncDelivSnap.reservedCreditBalance).toBe(0);

    // D. UNCERTAIN post-send crash without receipt -> keeps HELD -> operator reconciles as FAILED -> releases cleanly (8 stays 8, reserved 1 -> 0)!
    const uncFailCase = await createReservedDelivery('Uncertain then reconciled failed');
    await db.prisma.delivery.update({
      where: { id: uncFailCase.deliv.id },
      data: {
        status: DeliveryStatus.DELIVERING,
        claimedAt: new Date(Date.now() - 120_000),
        externalSendStartedAt: new Date(Date.now() - 115_000),
        attemptCount: 1,
      },
    });
    await recoveryService.recoverPendingWorkOnce(1_000);
    expect((await entitlementService.getAccountEntitlement(user.id)).reservedCreditBalance).toBe(1);
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(8);

    await recoveryService.reconcileUncertainAsFailed({
      deliveryId: uncFailCase.deliv.id,
      userId: user.id,
      note: 'Verified unsent in channel',
    });
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(8);
    expect((await entitlementService.getAccountEntitlement(user.id)).reservedCreditBalance).toBe(0);

    // E. Pending unreserved job blocked at 0 available credits while existing HELD job still completes (Section 10)!
    await db.prisma.userEntitlement.update({
      where: { userId: user.id },
      data: { creditBalance: 1, complimentaryCreditBalance: 1, reservedCreditBalance: 0 },
    });
    const heldJob = await createReservedDelivery('Already reserved job before 0 balance');
    // Now creditBalance=1, reserved=1, available=0!
    const unreservedPost = await seedIncomingPost(
      user.id,
      source.id,
      source.telegramChannelId,
      'Unreserved legacy pending job',
    );
    const unreservedJob = await repos.deliveries.createForUser({
      userId: user.id,
      incomingMessageId: unreservedPost.id,
      destinationId: dest.id,
      status: DeliveryStatus.PENDING,
    });
    const { stages: okStages, sentDeliveryIds } = createStagesForTest();
    const unreservedOutcome = await okStages.executeDelivery(
      {
        deliveryRecordId: unreservedJob.id,
        userId: user.id,
        incomingPostId: unreservedPost.id,
        destinationChannelId: dest.id,
        translationId: null,
        targetLanguage: 'es',
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 0, maxAttempts: 5 },
    );
    expect(unreservedOutcome.status).toBe('skipped');
    expect(sentDeliveryIds).not.toContain(unreservedJob.id);

    // Meanwhile the already-HELD job completes cleanly and consumes its 1 reserved credit!
    const heldOutcome = await okStages.executeDelivery(
      {
        deliveryRecordId: heldJob.deliv.id,
        userId: user.id,
        incomingPostId: heldJob.post.id,
        destinationChannelId: dest.id,
        translationId: null,
        targetLanguage: 'es',
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 0, maxAttempts: 5 },
    );
    expect(heldOutcome.status).toBe('delivered');
    expect(sentDeliveryIds).toContain(heldJob.deliv.id);
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(0);
    expect((await entitlementService.getAccountEntitlement(user.id)).reservedCreditBalance).toBe(0);
  }, 150_000);

  it('4. Heleket credit payments: pending/failed never grant credits; verified paid restores distribution once; duplicate webhook idempotent', async () => {
    if (!db) throw new Error('DB missing');

    const { user, source } = await createAccountWithChannels(6, 1, 'lifetime', 0);
    const { stages } = createStagesForTest();

    // 1. Initiate USD 10 / 1,000 credits invoice (PENDING) -> balance still 0!
    const init = await billingService.initiateCreditPackPurchase(user.id, 'pack_1000');
    if (!init.ok) throw new Error(`Credit pack init failed: ${init.reason}`);
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(0);

    // 2. Non-final webhook ("process" / pending) does NOT increase balance!
    const pendingWh = await billingService.processVerifiedHeleketWebhook(
      makeSignedHeleketWebhook({
        type: 'payment',
        uuid: must(init.order.providerInvoiceId, 'lifetime invoice id'),
        order_id: init.order.orderNumber,
        amount: '10.00',
        currency: 'USD',
        status: 'process',
        is_final: false,
      }),
    );
    expect(pendingWh.status).toBe('updated_non_paid');
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(0);

    // 3. Separate failed invoice does NOT increase balance!
    const failedInit = await billingService.initiateCreditPackPurchase(user.id, 'pack_1000');
    if (!failedInit.ok) throw new Error(`Second pack init failed: ${failedInit.reason}`);
    const failedWh = await billingService.processVerifiedHeleketWebhook(
      makeSignedHeleketWebhook({
        type: 'payment',
        uuid: must(failedInit.order.providerInvoiceId, 'failed invoice id'),
        order_id: failedInit.order.orderNumber,
        amount: '10.00',
        currency: 'USD',
        status: 'fail',
        is_final: true,
      }),
    );
    expect(failedWh.status).toBe('updated_non_paid');
    if (failedWh.status === 'updated_non_paid') {
      expect(failedWh.orderStatus).toBe(PaymentOrderStatus.FAILED);
    }
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(0);

    // 4. Verified paid webhook grants 1,000 credits ONCE and restores distribution!
    const paidPayload = {
      type: 'payment',
      uuid: must(init.order.providerInvoiceId, 'paid invoice id'),
      order_id: init.order.orderNumber,
      amount: '10.00',
      payment_amount: '10.00',
      payment_amount_usd: '10.00',
      merchant_amount: '9.90',
      currency: 'USD',
      payer_currency: 'USDT',
      network: 'tron',
      status: 'paid',
      is_final: true,
      txid: `tx_pack_${TEST_RUN_ID}`,
    };
    const paidWh1 = await billingService.processVerifiedHeleketWebhook(
      makeSignedHeleketWebhook(paidPayload),
    );
    expect(paidWh1.status).toBe('settled');
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(1_000);

    // 5. Duplicate webhook delivery does NOT grant duplicate credits!
    const paidWh2 = await billingService.processVerifiedHeleketWebhook(
      makeSignedHeleketWebhook(paidPayload),
    );
    expect(paidWh2.status).toBe('duplicate_ignored');
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(1_000);

    // 6. Distribution now succeeds cleanly!
    const postAfterTopup = await seedIncomingPost(
      user.id,
      source.id,
      source.telegramChannelId,
      'Post after Heleket credit top-up',
    );
    const prepAfterTopup = await stages.prepareUserDistribution({
      incomingPostId: postAfterTopup.id,
      userId: user.id,
      sourceId: source.id,
      telegramChatId: source.telegramChannelId,
      telegramMessageId: postAfterTopup.telegramMessageId,
      enqueuedAt: Date.now(),
    });
    expect(prepAfterTopup.status).toBe('prepared');
    expect(prepAfterTopup.destinationsMatched).toBe(1);
    expect((await entitlementService.getAccountEntitlement(user.id)).reservedCreditBalance).toBe(1);
    expect(paymentNotifications.some((n) => n.telegramUserId === user.telegramUserId)).toBe(true);
  }, 150_000);

  it('5. Concurrency & interruptions: simultaneous source posts, concurrent deliveries, concurrent purchase + delivery, Redis & PG blips', async () => {
    if (!db) throw new Error('DB missing');

    // A. Two simultaneous source posts x 5 destinations with EXACTLY 5 credits -> atomic all-or-nothing serialization!
    const { user: raceUser, source: raceSrc } = await createAccountWithChannels(
      7,
      5,
      'lifetime',
      5,
    );
    const { stages: raceStages } = createStagesForTest();
    const [racePostA, racePostB] = await Promise.all([
      seedIncomingPost(raceUser.id, raceSrc.id, raceSrc.telegramChannelId, 'Simultaneous post A'),
      seedIncomingPost(raceUser.id, raceSrc.id, raceSrc.telegramChannelId, 'Simultaneous post B'),
    ]);

    const [resA, resB] = await Promise.all([
      raceStages.prepareUserDistribution({
        incomingPostId: racePostA.id,
        userId: raceUser.id,
        sourceId: raceSrc.id,
        telegramChatId: raceSrc.telegramChannelId,
        telegramMessageId: racePostA.telegramMessageId,
        enqueuedAt: Date.now(),
      }),
      raceStages.prepareUserDistribution({
        incomingPostId: racePostB.id,
        userId: raceUser.id,
        sourceId: raceSrc.id,
        telegramChatId: raceSrc.telegramChannelId,
        telegramMessageId: racePostB.telegramMessageId,
        enqueuedAt: Date.now(),
      }),
    ]);

    const statuses = [resA.status, resB.status].sort();
    expect(statuses).toEqual(['prepared', 'skipped']);
    const totalDeliveriesCreated = await db.prisma.delivery.count({
      where: { userId: raceUser.id },
    });
    expect(totalDeliveriesCreated).toBe(5);
    const raceSnap = await entitlementService.getAccountEntitlement(raceUser.id);
    expect(raceSnap.creditBalance).toBe(5);
    expect(raceSnap.reservedCreditBalance).toBe(5);
    expect(raceSnap.availableCreditBalance).toBe(0);

    // B. 8 simultaneous unreserved deliveries racing for 3 credits -> exactly 3 succeed, 5 skipped, balance = 0 (never negative!)
    const {
      user: destRaceUser,
      source: destRaceSrc,
      destinations: destRaceDests,
    } = await createAccountWithChannels(8, 8, 'lifetime', 3);
    const { stages: destRaceStages, sentDeliveryIds: destRaceSent } = createStagesForTest();
    const destRacePost = await seedIncomingPost(
      destRaceUser.id,
      destRaceSrc.id,
      destRaceSrc.telegramChannelId,
      'Concurrent destinations race',
    );
    const legacyDeliveries = await Promise.all(
      destRaceDests.map((d) =>
        repos.deliveries.createForUser({
          userId: destRaceUser.id,
          incomingMessageId: destRacePost.id,
          destinationId: d.id,
          status: DeliveryStatus.PENDING,
        }),
      ),
    );
    const destOutcomes = await Promise.all(
      legacyDeliveries.map((deliv) =>
        destRaceStages.executeDelivery(
          {
            deliveryRecordId: deliv.id,
            userId: destRaceUser.id,
            incomingPostId: destRacePost.id,
            destinationChannelId: deliv.destinationId,
            translationId: null,
            targetLanguage: 'es',
            enqueuedAt: Date.now(),
          },
          { attemptsMade: 0, maxAttempts: 5 },
        ),
      ),
    );
    expect(destOutcomes.filter((o) => o.status === 'delivered')).toHaveLength(3);
    expect(destOutcomes.filter((o) => o.status === 'skipped')).toHaveLength(5);
    expect(destRaceSent).toHaveLength(3);
    const destRaceSnap = await entitlementService.getAccountEntitlement(destRaceUser.id);
    expect(destRaceSnap.creditBalance).toBe(0);
    expect(destRaceSnap.reservedCreditBalance).toBe(0);

    // C. Concurrent Heleket credit purchase (+1,000) + 5 active deliveries (-5) -> exact arithmetic (5 + 1000 - 5 = 1000)!
    const {
      user: mixUser,
      source: mixSrc,
      destinations: mixDests,
    } = await createAccountWithChannels(9, 5, 'lifetime', 5);
    const mixPackInit = await billingService.initiateCreditPackPurchase(mixUser.id, 'pack_1000');
    if (!mixPackInit.ok) throw new Error(`Mix pack init failed: ${mixPackInit.reason}`);
    const mixPost = await seedIncomingPost(
      mixUser.id,
      mixSrc.id,
      mixSrc.telegramChannelId,
      'Concurrent purchase + deliveries',
    );
    const { stages: mixStages } = createStagesForTest();
    const mixPrep = await mixStages.prepareUserDistribution({
      incomingPostId: mixPost.id,
      userId: mixUser.id,
      sourceId: mixSrc.id,
      telegramChatId: mixSrc.telegramChannelId,
      telegramMessageId: mixPost.telegramMessageId,
      enqueuedAt: Date.now(),
    });
    expect(mixPrep.status).toBe('prepared');
    const mixDeliveries = await db.prisma.delivery.findMany({
      where: { userId: mixUser.id, incomingMessageId: mixPost.id },
    });
    for (const deliv of mixDeliveries) {
      await db.prisma.translation.update({
        where: { id: must(deliv.translationId, 'delivery translationId') },
        data: { status: 'COMPLETED', translatedContent: 'Translated concurrent text' },
      });
    }

    const mixWebhookBody = makeSignedHeleketWebhook({
      type: 'payment',
      uuid: must(mixPackInit.order.providerInvoiceId, 'mix pack invoice id'),
      order_id: mixPackInit.order.orderNumber,
      amount: '10.00',
      payment_amount: '10.00',
      payment_amount_usd: '10.00',
      merchant_amount: '9.90',
      currency: 'USD',
      payer_currency: 'USDT',
      network: 'tron',
      status: 'paid',
      is_final: true,
      txid: `tx_mix_${TEST_RUN_ID}`,
    });

    await Promise.all([
      billingService.processVerifiedHeleketWebhook(mixWebhookBody),
      ...mixDeliveries.map((deliv) =>
        mixStages.executeDelivery(
          {
            deliveryRecordId: deliv.id,
            userId: mixUser.id,
            incomingPostId: mixPost.id,
            destinationChannelId: deliv.destinationId,
            translationId: deliv.translationId,
            targetLanguage: 'es',
            enqueuedAt: Date.now(),
          },
          { attemptsMade: 0, maxAttempts: 5 },
        ),
      ),
    ]);
    const mixSnap = await entitlementService.getAccountEntitlement(mixUser.id);
    expect(mixSnap.creditBalance).toBe(1_000);
    expect(mixSnap.reservedCreditBalance).toBe(0);
    expect(mixDests).toHaveLength(5);

    // D. Redis interruption + PostgreSQL interruption post-send -> zero double send & zero double charge!
    let redisDown = true;
    const outageStore = createToggleableReceiptStore(() => redisDown);
    const { stages: redisStages } = createStagesForTest(undefined, { receiptStore: outageStore });
    const redisPost = await seedIncomingPost(
      mixUser.id,
      mixSrc.id,
      mixSrc.telegramChannelId,
      'Redis outage delivery',
    );
    const mixPrimaryDest = must(mixDests[0], 'mix primary destination');
    const redisDeliv = await repos.deliveries.createForUser({
      userId: mixUser.id,
      incomingMessageId: redisPost.id,
      destinationId: mixPrimaryDest.id,
      status: DeliveryStatus.PENDING,
    });
    const redisOut = await redisStages.executeDelivery(
      {
        deliveryRecordId: redisDeliv.id,
        userId: mixUser.id,
        incomingPostId: redisPost.id,
        destinationChannelId: mixPrimaryDest.id,
        translationId: null,
        targetLanguage: 'es',
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 0, maxAttempts: 5 },
    );
    redisDown = false;
    expect(redisOut.status).toBe('delivered');
    expect((await entitlementService.getAccountEntitlement(mixUser.id)).creditBalance).toBe(999);

    // PostgreSQL transient failure after Telegram send + Redis receipt save -> retry reconciles with 0 duplicate send & 0 double charge!
    const pgPost = await seedIncomingPost(
      mixUser.id,
      mixSrc.id,
      mixSrc.telegramChannelId,
      'PostgreSQL post-send blip',
    );
    const pgDeliv = await repos.deliveries.createForUser({
      userId: mixUser.id,
      incomingMessageId: pgPost.id,
      destinationId: mixPrimaryDest.id,
      status: DeliveryStatus.PENDING,
    });
    let failPgOnce = true;
    let pgTgCalls = 0;
    const pgBlipRepos: Repositories = {
      ...repos,
      deliveries: {
        ...repos.deliveries,
        markDeliveredForUser(input) {
          if (failPgOnce && input.deliveryId === pgDeliv.id) {
            failPgOnce = false;
            return Promise.reject(new Error('Simulated transient PG blip'));
          }
          return repos.deliveries.markDeliveredForUser(input);
        },
      },
    };
    const { stages: pgStages } = createStagesForTest(
      () => {
        pgTgCalls += 1;
        return Promise.resolve({ telegramDestinationMessageId: `95${pgTgCalls}` });
      },
      { receiptStore: outageStore, repositoriesOverride: pgBlipRepos },
    );

    await expect(
      pgStages.executeDelivery(
        {
          deliveryRecordId: pgDeliv.id,
          userId: mixUser.id,
          incomingPostId: pgPost.id,
          destinationChannelId: mixPrimaryDest.id,
          translationId: null,
          targetLanguage: 'es',
          enqueuedAt: Date.now(),
        },
        { attemptsMade: 0, maxAttempts: 5 },
      ),
    ).rejects.toThrow(/Simulated transient PG blip/);
    expect(pgTgCalls).toBe(1);
    expect((await entitlementService.getAccountEntitlement(mixUser.id)).creditBalance).toBe(998);

    const pgReconciled = await pgStages.executeDelivery(
      {
        deliveryRecordId: pgDeliv.id,
        userId: mixUser.id,
        incomingPostId: pgPost.id,
        destinationChannelId: mixPrimaryDest.id,
        translationId: null,
        targetLanguage: 'es',
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 1, maxAttempts: 5 },
    );
    expect(pgReconciled.status).toBe('reconciled');
    expect(pgTgCalls).toBe(1);
    expect((await entitlementService.getAccountEntitlement(mixUser.id)).creditBalance).toBe(998);
  }, 150_000);
});
