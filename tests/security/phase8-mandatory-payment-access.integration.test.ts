import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../src/config/logger.js';
import { createDatabaseClient, type DatabaseClient } from '../../src/database/prisma.js';
import {
  AccountAccessState,
  CreditTransactionType,
  DeliveryStatus,
  DestinationStatus,
  IncomingMessageStatus,
  IncomingMessageType,
  PaymentOrderStatus,
} from '../../src/generated/prisma/client.js';
import { createRepositories, type Repositories } from '../../src/repositories/index.js';
import {
  createAdminAuthService,
  createAdminService,
  type AdminAuthService,
  type AdminService,
} from '../../src/services/admin/index.js';
import {
  computeHeleketSignature,
  createAccessControlService,
  createBillingService,
  createEntitlementService,
  createHeleketClient,
  type AccessControlService,
  type BillingService,
  type EntitlementService,
  type HeleketClient,
} from '../../src/services/billing/index.js';
import { createDestinationService } from '../../src/services/destination/destination.service.js';
import { createPipelineStageService } from '../../src/services/distribution/pipeline-stages.service.js';
import { createUserReportingService } from '../../src/services/reporting/reporting.service.js';
import { createSourceService } from '../../src/services/source/source.service.js';
import type { TelegramPermissionVerifier } from '../../src/telegram/permissions.js';
import { AccessDeniedError } from '../../src/utils/errors.js';

dotenv.config({ quiet: true });

const DATABASE_URL = process.env['DATABASE_URL'];
const TEST_RUN_ID = randomUUID().slice(0, 8);
const RUN_SEED = Number.parseInt(TEST_RUN_ID, 16) % 100_000;
const HELEKET_MERCHANT_ID = '88888888-1111-2222-3333-444444444444';
const HELEKET_API_KEY = `hk_phase8_neon_${TEST_RUN_ID}`;
const ADMIN_PASSWORD = `Phase8NeonAdmin#${TEST_RUN_ID}!77`;
const ADMIN_TG_ID = String(9_880_000_000 + RUN_SEED);

function makeTgId(offset: number): string {
  return String(9_810_000_000 + RUN_SEED * 100 + offset);
}

function makeChannelId(offset: number): string {
  return `-100${9_850_000_000 + RUN_SEED * 100 + offset}`;
}

function makeSignedHeleketWebhook(payload: Record<string, unknown>): string {
  const sign = computeHeleketSignature(JSON.stringify(payload), HELEKET_API_KEY);
  return JSON.stringify({ ...payload, sign });
}

describe('Phase 8: Mandatory $500 Lifetime Access Enforcement (Live Neon PostgreSQL)', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
  const createdUserIds: string[] = [];
  const notifications: Array<{ telegramUserId: string; text: string }> = [];

  let db: DatabaseClient | undefined;
  let repos: Repositories;
  let entitlementService: EntitlementService;
  let accessControlService: AccessControlService;
  let heleketClient: HeleketClient;
  let billingService: BillingService;
  let adminAuthService: AdminAuthService;
  let adminService: AdminService;
  let invoiceSeq = 1;

  const permissionVerifier: TelegramPermissionVerifier = {
    verifySourceChannelAccess: vi.fn((channelId: string) =>
      Promise.resolve({
        ok: true as const,
        channel: {
          telegramChannelId: channelId,
          title: `Source ${channelId}`,
          username: null,
          isPrivate: true,
          chatType: 'channel' as const,
          botStatus: 'administrator' as const,
          botCanPostMessages: true,
          verifiedAt: new Date(),
        },
      }),
    ),
    verifyDestinationChannelAccess: vi.fn((channelId: string) =>
      Promise.resolve({
        ok: true as const,
        channel: {
          telegramChannelId: channelId,
          title: `Dest ${channelId}`,
          username: null,
          isPrivate: true,
          chatType: 'channel' as const,
          botStatus: 'administrator' as const,
          botCanPostMessages: true,
          verifiedAt: new Date(),
        },
      }),
    ),
  };

  beforeAll(async () => {
    if (!DATABASE_URL) {
      throw new Error('DATABASE_URL is required for Phase 8 Neon integration tests');
    }
    db = createDatabaseClient(DATABASE_URL, logger, { maxPoolSize: 5 });
    await db.ping();

    repos = createRepositories(db.prisma);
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
    });
    accessControlService = createAccessControlService({ entitlementService, logger });

    heleketClient = createHeleketClient({
      merchantId: HELEKET_MERCHANT_ID,
      paymentApiKey: HELEKET_API_KEY,
      logger,
      fetchImpl: (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const rawBody = typeof init?.body === 'string' ? init.body : '{}';
        const body = JSON.parse(rawBody) as Record<string, string>;
        if (url.endsWith('/v1/payment')) {
          const uuid = `hk_p8_${TEST_RUN_ID}_${invoiceSeq++}`;
          return Promise.resolve(
            new Response(
              JSON.stringify({
                state: 0,
                result: {
                  uuid,
                  order_id: body['order_id'],
                  amount: body['amount'],
                  currency: body['currency'],
                  status: 'check',
                  url: `https://pay.heleket.com/pay/${uuid}`,
                  expired_at: Math.floor(Date.now() / 1000) + 3600,
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          );
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      },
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
  });

  afterAll(async () => {
    if (!db) return;
    if (createdUserIds.length > 0) {
      await db.prisma.adminAuditLog.deleteMany({
        where: {
          OR: [{ adminTelegramUserId: ADMIN_TG_ID }, { targetUserId: { in: createdUserIds } }],
        },
      });
      await db.prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    await db.disconnect();
  });

  it('enforces mandatory $500 lifetime activation, Heleket verification, admin exemption lifecycle from an unpaid admin account, suspension priority, and worker rejection while preserving history', async () => {
    if (!db) throw new Error('DB not initialized');

    const sourceService = createSourceService({
      sourceRepository: repos.sources,
      permissionVerifier,
      accessControlService,
      logger,
    });
    const destinationService = createDestinationService({
      destinationRepository: repos.destinations,
      sourceRepository: repos.sources,
      deliveryRepository: repos.deliveries,
      permissionVerifier,
      accessControlService,
      logger,
    });
    const reportingService = createUserReportingService({
      deliveries: repos.deliveries,
      sources: repos.sources,
      destinations: repos.destinations,
      permissionVerifier,
      entitlementService,
      accessControlService,
      logger,
    });

    // 1. Register users: personal admin (unpaid!), User A (will pay $500), User B (will be exempted then revoked)
    const adminPersonalUser = await repos.users.upsertByTelegramUserId({
      telegramUserId: ADMIN_TG_ID,
      username: `p8_admin_${TEST_RUN_ID}`,
      firstName: 'UnpaidAdmin',
    });
    const userA = await repos.users.upsertByTelegramUserId({
      telegramUserId: makeTgId(1),
      username: `p8_user_a_${TEST_RUN_ID}`,
      firstName: 'Alice',
    });
    const userB = await repos.users.upsertByTelegramUserId({
      telegramUserId: makeTgId(2),
      username: `p8_user_b_${TEST_RUN_ID}`,
      firstName: 'Bob',
    });
    createdUserIds.push(adminPersonalUser.id, userA.id, userB.id);

    // Default state for every new user is strictly PAYMENT_REQUIRED with 0 credits
    const snapA0 = await entitlementService.getAccountEntitlement(userA.id);
    expect(snapA0.accessState).toBe(AccountAccessState.PAYMENT_REQUIRED);
    expect(snapA0.lifetimeActive).toBe(false);
    expect(snapA0.isExempt).toBe(false);
    expect(snapA0.creditBalance).toBe(0);

    // Direct source/destination/reporting calls blocked before payment
    expect((await sourceService.verifyCandidateSource(userA.id, makeChannelId(1))).ok).toBe(false);
    await expect(
      sourceService.connectOrReplaceSource({
        userId: userA.id,
        telegramChannelId: makeChannelId(1),
        allowReplace: false,
      }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      destinationService.addVerifiedDestination({
        userId: userA.id,
        telegramChannelId: makeChannelId(2),
        targetLanguage: 'es',
      }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(reportingService.getDeliveryHistoryPage(userA.id)).rejects.toBeInstanceOf(
      AccessDeniedError,
    );

    // 2. Create Heleket $500 lifetime invoice -> still PAYMENT_REQUIRED
    const inv = await billingService.initiateLifetimePurchase(userA.id);
    expect(inv.ok).toBe(true);
    if (!inv.ok) throw new Error('invoice failed');
    expect(inv.order.amountCents).toBe(50_000);
    expect(inv.order.creditsToGrant).toBe(2_000);
    expect((await accessControlService.evaluateBotAccess(userA.id)).allowed).toBe(false);

    // Forged signature, pending status, and failed status NEVER grant access
    const forgedOutcome = await billingService.processVerifiedHeleketWebhook(
      JSON.stringify({
        order_id: inv.order.orderNumber,
        uuid: inv.order.providerInvoiceId,
        status: 'paid',
        amount: '500.00',
        currency: 'USD',
        sign: '00000000000000000000000000000000',
      }),
    );
    expect(forgedOutcome.status).toBe('rejected');
    expect((await accessControlService.evaluateBotAccess(userA.id)).allowed).toBe(false);

    await billingService.processVerifiedHeleketWebhook(
      makeSignedHeleketWebhook({
        order_id: inv.order.orderNumber,
        uuid: inv.order.providerInvoiceId,
        status: 'process',
        amount: '500.00',
        currency: 'USD',
      }),
    );
    expect((await accessControlService.evaluateBotAccess(userA.id)).allowed).toBe(false);

    // Separate failed invoice stays PAYMENT_REQUIRED
    const invB = await billingService.initiateLifetimePurchase(userB.id);
    expect(invB.ok).toBe(true);
    if (!invB.ok) throw new Error('invB failed');
    await billingService.processVerifiedHeleketWebhook(
      makeSignedHeleketWebhook({
        order_id: invB.order.orderNumber,
        uuid: invB.order.providerInvoiceId,
        status: 'cancel',
        amount: '500.00',
        currency: 'USD',
      }),
    );
    const updatedOrderB = await db.prisma.paymentOrder.findUniqueOrThrow({
      where: { id: invB.order.id },
    });
    expect(updatedOrderB.status).toBe(PaymentOrderStatus.CANCELLED);
    expect((await accessControlService.evaluateBotAccess(userB.id)).allowed).toBe(false);

    // 3. Verified $500 Heleket webhook activates LIFETIME_ACTIVE + 2,000 complimentary credits; duplicate webhook is idempotent!
    const paidPayload = makeSignedHeleketWebhook({
      order_id: inv.order.orderNumber,
      uuid: inv.order.providerInvoiceId,
      status: 'paid',
      amount: '500.00',
      currency: 'USD',
      payer_amount: '500.00',
      payer_currency: 'USDT',
      network: 'TRON',
      txid: `tx_p8_${TEST_RUN_ID}`,
    });
    const firstSettle = await billingService.processVerifiedHeleketWebhook(paidPayload);
    expect(firstSettle.status).toBe('settled');
    const duplicateSettle = await billingService.processVerifiedHeleketWebhook(paidPayload);
    expect(duplicateSettle.status).toBe('duplicate_ignored');

    const snapAPaid = await entitlementService.getAccountEntitlement(userA.id);
    expect(snapAPaid.accessState).toBe(AccountAccessState.LIFETIME_ACTIVE);
    expect(snapAPaid.lifetimeActive).toBe(true);
    expect(snapAPaid.creditBalance).toBe(2_000);
    expect(snapAPaid.lifetimeBonusCreditsGranted).toBe(2_000);

    const bonusTxCount = await db.prisma.creditTransaction.count({
      where: { userId: userA.id, type: CreditTransactionType.LIFETIME_BONUS },
    });
    expect(bonusTxCount).toBe(1);
    expect(notifications.filter((n) => n.telegramUserId === userA.telegramUserId)).toHaveLength(1);

    // User A can now register source & destination
    await sourceService.connectOrReplaceSource({
      userId: userA.id,
      telegramChannelId: makeChannelId(1),
      allowReplace: false,
    });
    await destinationService.addVerifiedDestination({
      userId: userA.id,
      telegramChannelId: makeChannelId(2),
      targetLanguage: 'es',
    });

    // 4. CRITICAL Item #19: Admin with personal account in PAYMENT_REQUIRED authenticates via ADMIN_PASSWORD!
    expect((await accessControlService.evaluateBotAccess(adminPersonalUser.id)).accessState).toBe(
      AccountAccessState.PAYMENT_REQUIRED,
    );
    const adminActor = { telegramUserId: ADMIN_TG_ID, chatType: 'private' as const };
    const adminLogin = await adminAuthService.authenticate({
      telegramUserId: ADMIN_TG_ID,
      chatType: 'private',
      password: ADMIN_PASSWORD,
    });
    expect(adminLogin.ok).toBe(true);

    // Admin grants exemption to non-paying User B -> User B gets full access without payment
    await adminService.addExemption(adminActor, {
      targetUserId: userB.id,
      reason: 'Phase 8 live neon test exemption',
    });
    expect((await accessControlService.evaluateBotAccess(userB.id)).accessState).toBe(
      AccountAccessState.EXEMPT,
    );

    const srcB = await sourceService.connectOrReplaceSource({
      userId: userB.id,
      telegramChannelId: makeChannelId(3),
      allowReplace: false,
    });
    const dstB = await destinationService.addVerifiedDestination({
      userId: userB.id,
      telegramChannelId: makeChannelId(4),
      targetLanguage: 'fr',
    });

    // Create a pre-queued delivery for User B while still EXEMPT
    const incomingB = await db.prisma.incomingMessage.create({
      data: {
        userId: userB.id,
        sourceId: srcB.source.id,
        telegramChannelId: srcB.source.telegramChannelId,
        telegramMessageId: '9001',
        telegramUpdateId: String(900_000_000 + RUN_SEED),
        messageType: IncomingMessageType.TEXT,
        textContent: 'Pre-queued while exempt',
        status: IncomingMessageStatus.RECEIVED,
      },
    });
    const queuedDeliveryB = await db.prisma.delivery.create({
      data: {
        userId: userB.id,
        incomingMessageId: incomingB.id,
        destinationId: dstB.id,
        status: DeliveryStatus.QUEUED,
      },
    });

    // 5. Admin revokes exemption from non-paying User B -> immediately reverts to PAYMENT_REQUIRED
    await adminService.removeExemption(adminActor, {
      targetUserId: userB.id,
      reason: 'Exemption ended',
    });
    expect((await accessControlService.evaluateBotAccess(userB.id)).accessState).toBe(
      AccountAccessState.PAYMENT_REQUIRED,
    );

    // Worker executeDelivery rejects pre-queued delivery with 0 Telegram sends and PRESERVES historical delivery row!
    const deliverSpy = vi.fn();
    const pipelineStages = createPipelineStageService({
      prisma: db.prisma,
      repositories: repos,
      logger,
      deliveryReceiptStore: {
        save: vi.fn(() => Promise.resolve()),
        get: vi.fn(() => Promise.resolve(null)),
        clear: vi.fn(() => Promise.resolve()),
      },
      entitlementService,
      deliveryExecutor: { deliver: deliverSpy },
    });

    const execResult = await pipelineStages.executeDelivery(
      {
        deliveryRecordId: queuedDeliveryB.id,
        userId: userB.id,
        incomingPostId: incomingB.id,
        destinationChannelId: dstB.id,
        targetLanguage: 'fr',
        enqueuedAt: Date.now(),
      },
      { jobId: `job_p8_neon_${TEST_RUN_ID}`, attemptsMade: 0, maxAttempts: 5 },
    );
    expect(execResult.status).toBe('skipped');
    expect(deliverSpy).not.toHaveBeenCalled();

    const preservedDelivery = await db.prisma.delivery.findUnique({
      where: { id: queuedDeliveryB.id },
    });
    expect(preservedDelivery).not.toBeNull();
    expect(preservedDelivery?.status).toBe(DeliveryStatus.SKIPPED);

    // 6. Lifetime User A granted exemption then revoked -> retains LIFETIME_ACTIVE & 2,000 credits!
    await adminService.addExemption(adminActor, {
      targetUserId: userA.id,
      reason: 'Temp VIP',
    });
    expect((await accessControlService.evaluateBotAccess(userA.id)).accessState).toBe(
      AccountAccessState.EXEMPT,
    );
    await adminService.removeExemption(adminActor, {
      targetUserId: userA.id,
      reason: 'Temp VIP ended',
    });
    const snapAAfterRevoke = await entitlementService.getAccountEntitlement(userA.id);
    expect(snapAAfterRevoke.accessState).toBe(AccountAccessState.LIFETIME_ACTIVE);
    expect(snapAAfterRevoke.creditBalance).toBe(2_000);

    // 7. Suspension overrides LIFETIME_ACTIVE and EXEMPT in DB
    await adminService.suspendUser(adminActor, {
      targetUserId: userA.id,
      reason: 'Compliance hold',
    });
    const suspendedDecision = await accessControlService.evaluateBotAccess(userA.id);
    expect(suspendedDecision.allowed).toBe(false);
    expect(suspendedDecision.accessState).toBe(AccountAccessState.SUSPENDED);
    await expect(destinationService.listDestinations(userA.id)).rejects.toBeInstanceOf(
      AccessDeniedError,
    );

    // Payment history & credit balance remain preserved while suspended
    const preservedOrdersA = await db.prisma.paymentOrder.count({ where: { userId: userA.id } });
    expect(preservedOrdersA).toBe(1);
    expect(suspendedDecision.snapshot.creditBalance).toBe(2_000);

    // Destination record is untouched (still present in DB, not deleted)
    const preservedDestA = await db.prisma.destination.findFirst({
      where: { userId: userA.id, status: DestinationStatus.ACTIVE },
    });
    expect(preservedDestA).not.toBeNull();
  }, 90_000);
});
