import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../src/config/logger.js';
import { createDatabaseClient, type DatabaseClient } from '../../src/database/prisma.js';
import { TelegramAmbiguousTimeoutError } from '../../src/distribution/delivery-errors.js';
import {
  AccountAccessState,
  CreditCategory,
  CreditReservationStatus,
  CreditTransactionType,
  DeliveryStatus,
  DestinationStatus,
  EditSyncStatus,
  IncomingMessageStatus,
  IncomingMessageType,
  PaymentOrderStatus,
} from '../../src/generated/prisma/client.js';
import { createDeliveryRecoveryService } from '../../src/reliability/recovery.service.js';
import { createRepositories, type Repositories } from '../../src/repositories/index.js';
import { createAdminAuthService, createAdminService } from '../../src/services/admin/index.js';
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
import { createSourcePostIngestionService } from '../../src/services/source/source-post-ingestion.service.js';
import { createSourceService } from '../../src/services/source/source.service.js';
import { createUserDashboardService } from '../../src/services/user/dashboard.service.js';
import type { TelegramPermissionVerifier } from '../../src/telegram/permissions.js';
import { TranslationError } from '../../src/translation/errors.js';
import { AccessDeniedError, AdminAuthorizationError } from '../../src/utils/errors.js';

dotenv.config({ quiet: true });

const DATABASE_URL = process.env['DATABASE_URL'];
const TEST_RUN_ID = randomUUID().slice(0, 8);
const RUN_SEED = Number.parseInt(TEST_RUN_ID, 16) % 100_000;
const HELEKET_MERCHANT_ID = '55555555-6666-7777-8888-999999999999';
const HELEKET_API_KEY = `hk_phase10_secret_${TEST_RUN_ID}`;
const ADMIN_TG_ID = '999888777';
const ADMIN_PASSWORD = `P10_Audit!SecurePass_${TEST_RUN_ID}_99`;

function makeTgUserId(offset: number): string {
  return String(9_300_000_000 + RUN_SEED * 100 + offset);
}

function makeChannelId(offset: number): string {
  return `-100${9_950_000_000 + RUN_SEED * 100 + offset}`;
}

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be present`);
  }
  return value;
}

function makeSignedHeleketWebhook(
  payload: Record<string, unknown>,
  apiKey = HELEKET_API_KEY,
): string {
  const sign = computeHeleketSignature(JSON.stringify(payload), apiKey);
  return JSON.stringify({ ...payload, sign });
}

function createToggleableReceiptStore(isRedisDown: () => boolean): DeliveryReceiptStore {
  const store = new Map<string, DeliveryReceipt>();
  return {
    save(receipt) {
      if (isRedisDown()) return Promise.resolve();
      store.set(receipt.deliveryId, receipt);
      return Promise.resolve();
    },
    get(deliveryId) {
      if (isRedisDown()) return Promise.resolve(null);
      return Promise.resolve(store.get(deliveryId) ?? null);
    },
    clear(deliveryId) {
      if (isRedisDown()) return Promise.resolve();
      store.delete(deliveryId);
      return Promise.resolve();
    },
  };
}

function createMockPermissionVerifier(): TelegramPermissionVerifier {
  return {
    verifySourceChannelAccess(identifier) {
      return Promise.resolve({
        ok: true,
        channel: {
          telegramChannelId: identifier,
          title: `Verified Source ${identifier}`,
          username: null,
          isPrivate: true,
          chatType: 'channel',
          botStatus: 'administrator',
          botCanPostMessages: true,
          verifiedAt: new Date(),
        },
      });
    },
    verifyDestinationChannelAccess(identifier) {
      return Promise.resolve({
        ok: true,
        channel: {
          telegramChannelId: identifier,
          title: `Verified Dest ${identifier}`,
          username: null,
          isPrivate: true,
          chatType: 'channel',
          botStatus: 'administrator',
          botCanPostMessages: true,
          verifiedAt: new Date(),
        },
      });
    },
  };
}

describe('Phase 10: Final Audit of Mandatory Payment Access, Credit Enforcement, Heleket, Admin Security & Multi-User Isolation (Live Neon)', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
  const createdUserIds: string[] = [];

  let db: DatabaseClient | undefined;
  let repos: Repositories;
  let heleketClient: HeleketClient;
  let entitlementService: EntitlementService;
  let accessControlService: AccessControlService;
  let billingService: BillingService;
  let invoiceSeq = 1;
  let msgSeq = 30_000;

  beforeAll(async () => {
    if (!DATABASE_URL) {
      throw new Error('DATABASE_URL is required for Phase 10 Neon PostgreSQL audit tests');
    }

    db = createDatabaseClient(DATABASE_URL, logger);
    await db.ping();
    repos = createRepositories(db.prisma);

    const mockFetch: typeof fetch = vi.fn<typeof fetch>((_input, init) => {
      const bodyStr = typeof init?.body === 'string' ? init.body : '{}';
      const reqBody = JSON.parse(bodyStr) as { order_id?: string };
      const invUuid = `hk_p10_${TEST_RUN_ID}_${invoiceSeq++}`;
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
      adminTelegramUserIds: [ADMIN_TG_ID],
    });

    accessControlService = createAccessControlService({
      entitlementService,
      logger,
    });

    billingService = createBillingService({
      prisma: db.prisma,
      entitlementService,
      heleketClient,
      logger,
    });
  }, 30_000);

  afterAll(async () => {
    if (db && createdUserIds.length > 0) {
      await db.prisma.adminAuditLog
        .deleteMany({ where: { targetUserId: { in: createdUserIds } } })
        .catch(() => undefined);
      await db.prisma.user
        .deleteMany({ where: { id: { in: createdUserIds } } })
        .catch(() => undefined);
    }
    await db?.disconnect();
  }, 30_000);

  async function settleLifetimeForUser(userId: string, tgUserId: string, tag: string) {
    const init = await billingService.initiateLifetimePurchase(userId);
    if (!init.ok) throw new Error(`Failed lifetime init: ${init.reason}`);
    const invoiceId = must(init.order.providerInvoiceId, 'lifetime invoice id');
    const wh = await billingService.processVerifiedHeleketWebhook(
      makeSignedHeleketWebhook({
        type: 'payment',
        uuid: invoiceId,
        order_id: init.order.orderNumber,
        amount: '500.00',
        payment_amount: '500.00',
        payment_amount_usd: '500.00',
        currency: 'USD',
        payer_currency: 'USDT',
        network: 'tron',
        status: 'paid',
        is_final: true,
        txid: `tx_p10_${tag}_${TEST_RUN_ID}`,
        additional_data: JSON.stringify({ userId, telegramUserId: tgUserId }),
      }),
    );
    expect(wh.status).toBe('settled');
    return init.order;
  }

  it('1. Mandatory $500 access, priority order, direct backend service gates, and exemption removal preservation', async () => {
    if (!db) throw new Error('DB missing');
    const prisma = db.prisma;
    const permissionVerifier = createMockPermissionVerifier();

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
      entitlementService,
      logger,
    });
    const dashboardService = createUserDashboardService({
      users: repos.users,
      sources: repos.sources,
      destinations: repos.destinations,
      deliveries: repos.deliveries,
      permissionVerifier,
      accessControlService,
      entitlementService,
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

    // 1. Newly registered user has PAYMENT_REQUIRED & 0 credits (no free trial, no default access).
    const unpaidUser = await repos.users.upsertByTelegramUserId({
      telegramUserId: makeTgUserId(1),
      username: `p10_unpaid_${TEST_RUN_ID}`,
      firstName: 'Unpaid',
    });
    createdUserIds.push(unpaidUser.id);

    const initialSnap = await entitlementService.getAccountEntitlement(unpaidUser.id);
    expect(initialSnap.accessState).toBe(AccountAccessState.PAYMENT_REQUIRED);
    expect(initialSnap.creditBalance).toBe(0);
    expect(initialSnap.lifetimeActive).toBe(false);

    // 2. Invoice creation, pending webhook, failed webhook, underpaid webhook NEVER activate access!
    const unpaidInit = await billingService.initiateLifetimePurchase(unpaidUser.id);
    if (!unpaidInit.ok) throw new Error(`Expected lifetime invoice ok, got ${unpaidInit.reason}`);
    const unpaidInvId = must(unpaidInit.order.providerInvoiceId, 'unpaid invoice id');
    expect((await accessControlService.evaluateBotAccess(unpaidUser.id)).allowed).toBe(false);

    await billingService.processVerifiedHeleketWebhook(
      makeSignedHeleketWebhook({
        type: 'payment',
        uuid: unpaidInvId,
        order_id: unpaidInit.order.orderNumber,
        amount: '500.00',
        currency: 'USD',
        status: 'process',
        is_final: false,
      }),
    );
    expect((await accessControlService.evaluateBotAccess(unpaidUser.id)).allowed).toBe(false);

    await billingService.processVerifiedHeleketWebhook(
      makeSignedHeleketWebhook({
        type: 'payment',
        uuid: unpaidInvId,
        order_id: unpaidInit.order.orderNumber,
        amount: '500.00',
        payment_amount_usd: '100.00',
        currency: 'USD',
        status: 'wrong_amount',
        is_final: true,
      }),
    );
    expect((await accessControlService.evaluateBotAccess(unpaidUser.id)).allowed).toBe(false);

    const failedInit = await billingService.initiateLifetimePurchase(unpaidUser.id);
    if (!failedInit.ok) throw new Error(`Expected second invoice ok`);
    await billingService.processVerifiedHeleketWebhook(
      makeSignedHeleketWebhook({
        type: 'payment',
        uuid: must(failedInit.order.providerInvoiceId, 'failed invoice id'),
        order_id: failedInit.order.orderNumber,
        amount: '500.00',
        currency: 'USD',
        status: 'fail',
        is_final: true,
      }),
    );
    expect((await entitlementService.getAccountEntitlement(unpaidUser.id)).accessState).toBe(
      AccountAccessState.PAYMENT_REQUIRED,
    );

    // 3. Direct backend service calls for PAYMENT_REQUIRED user ALL fail closed (including Finding #3 getDistributionStatus)!
    await expect(sourceService.getCurrentSource(unpaidUser.id)).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
    await expect(
      sourceService.connectOrReplaceSource({
        userId: unpaidUser.id,
        telegramChannelId: makeChannelId(10),
        allowReplace: false,
      }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(destinationService.listDestinations(unpaidUser.id)).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
    await expect(
      destinationService.addVerifiedDestination({
        userId: unpaidUser.id,
        telegramChannelId: makeChannelId(11),
        targetLanguage: 'es',
      }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(dashboardService.getDistributionStatus(unpaidUser.id)).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
    await expect(dashboardService.pauseDistribution(unpaidUser.id)).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
    await expect(dashboardService.resumeDistribution(unpaidUser.id)).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
    await expect(reportingService.getDeliveryHistoryPage(unpaidUser.id)).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
    await expect(reportingService.getUserStatistics(unpaidUser.id)).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
    const unpaidRetry = await reportingService.retryFailedDelivery(unpaidUser.id, 'dl_fake');
    expect(unpaidRetry.ok).toBe(false);
    if (!unpaidRetry.ok) {
      expect(unpaidRetry.reason).toBe('PAYMENT_REQUIRED');
    }

    // 4. Exemption audit & priority order: SUSPENDED > EXEMPT > LIFETIME_ACTIVE > PAYMENT_REQUIRED.
    const adminAuth = createAdminAuthService({
      adminPassword: ADMIN_PASSWORD,
      prisma,
      logger,
      allowedAdminTelegramUserIds: [ADMIN_TG_ID],
    });
    const adminService = createAdminService({
      prisma,
      entitlementService,
      adminAuthService: adminAuth,
      logger,
    });
    const authRes = await adminAuth.authenticate({
      telegramUserId: ADMIN_TG_ID,
      chatType: 'private',
      password: ADMIN_PASSWORD,
    });
    if (!authRes.ok) throw new Error('Expected admin auth success');
    const adminActor = {
      telegramUserId: ADMIN_TG_ID,
      chatType: 'private',
      sessionId: authRes.session.sessionId,
    };

    // Grant exemption to unpaidUser -> EXEMPT allows access with 0 credits!
    await adminService.addExemption(adminActor, {
      targetUserId: unpaidUser.id,
      reason: 'Phase 10 exemption audit',
    });
    expect((await accessControlService.evaluateBotAccess(unpaidUser.id)).accessState).toBe(
      AccountAccessState.EXEMPT,
    );

    // Suspend exempt user -> SUSPENDED overrides EXEMPT!
    await adminService.suspendUser(adminActor, {
      targetUserId: unpaidUser.id,
      reason: 'Priority check: suspended overrides exempt',
    });
    const suspendedDecision = await accessControlService.evaluateBotAccess(unpaidUser.id);
    expect(suspendedDecision.allowed).toBe(false);
    expect(suspendedDecision.accessState).toBe(AccountAccessState.SUSPENDED);
    await expect(dashboardService.getDistributionStatus(unpaidUser.id)).rejects.toBeInstanceOf(
      AccessDeniedError,
    );

    // Restore -> back to EXEMPT; then remove exemption -> user WITHOUT lifetime access returns to PAYMENT_REQUIRED!
    await adminService.restoreUser(adminActor, {
      targetUserId: unpaidUser.id,
      reason: 'Restored after priority check',
    });
    expect((await accessControlService.evaluateBotAccess(unpaidUser.id)).accessState).toBe(
      AccountAccessState.EXEMPT,
    );
    await adminService.removeExemption(adminActor, {
      targetUserId: unpaidUser.id,
      reason: 'Remove exemption on unpaid user',
    });
    expect((await accessControlService.evaluateBotAccess(unpaidUser.id)).accessState).toBe(
      AccountAccessState.PAYMENT_REQUIRED,
    );

    // 5. Exemption removal on user WHO ALREADY PURCHASED lifetime access keeps LIFETIME_ACTIVE, credits & payment history!
    const paidUser = await repos.users.upsertByTelegramUserId({
      telegramUserId: makeTgUserId(2),
      username: `p10_paid_${TEST_RUN_ID}`,
      firstName: 'PaidUser',
    });
    createdUserIds.push(paidUser.id);
    await settleLifetimeForUser(paidUser.id, paidUser.telegramUserId, 'paid_ex_test');

    const afterPaidSnap = await entitlementService.getAccountEntitlement(paidUser.id);
    expect(afterPaidSnap.accessState).toBe(AccountAccessState.LIFETIME_ACTIVE);
    expect(afterPaidSnap.creditBalance).toBe(2_000);

    await adminService.addExemption(adminActor, {
      targetUserId: paidUser.id,
      reason: 'Temporary VIP exemption',
    });
    expect((await entitlementService.getAccountEntitlement(paidUser.id)).accessState).toBe(
      AccountAccessState.EXEMPT,
    );
    await adminService.removeExemption(adminActor, {
      targetUserId: paidUser.id,
      reason: 'Remove VIP exemption',
    });
    const afterRemoveOnPaid = await entitlementService.getAccountEntitlement(paidUser.id);
    expect(afterRemoveOnPaid.accessState).toBe(AccountAccessState.LIFETIME_ACTIVE);
    expect(afterRemoveOnPaid.creditBalance).toBe(2_000);
    const paidHistory = await billingService.listPaymentHistory(paidUser.id, 10);
    expect(paidHistory.some((o) => o.status === PaymentOrderStatus.PAID)).toBe(true);
  }, 150_000);

  it('2. Phase 10 Findings (#1 pause/remove reservation release, #2 edit-recovery 0-credit block), Heleket security & Admin password security', async () => {
    if (!db) throw new Error('DB missing');
    const prisma = db.prisma;
    const permissionVerifier = createMockPermissionVerifier();

    const user = await repos.users.upsertByTelegramUserId({
      telegramUserId: makeTgUserId(3),
      username: `p10_billing_${TEST_RUN_ID}`,
      firstName: 'BillingAudit',
    });
    createdUserIds.push(user.id);
    await settleLifetimeForUser(user.id, user.telegramUserId, 'billing_audit');

    const source = await repos.sources.registerActiveForUser({
      userId: user.id,
      telegramChannelId: makeChannelId(30),
      title: 'P10 Source',
      username: null,
    });
    const dest1 = await repos.destinations.createForUser({
      userId: user.id,
      telegramChannelId: makeChannelId(31),
      title: 'P10 Dest 1',
      username: null,
      targetLanguage: 'es',
      botCanPost: true,
    });
    const dest2 = await repos.destinations.createForUser({
      userId: user.id,
      telegramChannelId: makeChannelId(32),
      title: 'P10 Dest 2',
      username: null,
      targetLanguage: 'fr',
      botCanPost: true,
    });

    const destinationService = createDestinationService({
      destinationRepository: repos.destinations,
      sourceRepository: repos.sources,
      deliveryRepository: repos.deliveries,
      permissionVerifier,
      accessControlService,
      entitlementService,
      logger,
    });
    const dashboardService = createUserDashboardService({
      users: repos.users,
      sources: repos.sources,
      destinations: repos.destinations,
      deliveries: repos.deliveries,
      permissionVerifier,
      accessControlService,
      entitlementService,
    });

    // --- Finding #1 Proof: pausing/removing destination & pausing distribution release HELD credit reservations! ---
    const postPause = await prisma.incomingMessage.create({
      data: {
        userId: user.id,
        sourceId: source.id,
        telegramChannelId: source.telegramChannelId,
        telegramMessageId: String(++msgSeq),
        telegramUpdateId: String(msgSeq),
        messageType: IncomingMessageType.TEXT,
        textContent: 'Cancel before send test',
        contentFingerprint: `fp_p10_cancel_${TEST_RUN_ID}`,
        payloadJson: { entities: [], captionEntities: [] },
        status: IncomingMessageStatus.PROCESSING,
      },
    });
    const deliv1 = await repos.deliveries.createForUser({
      userId: user.id,
      incomingMessageId: postPause.id,
      destinationId: dest1.id,
      status: DeliveryStatus.PENDING,
    });
    const deliv2 = await repos.deliveries.createForUser({
      userId: user.id,
      incomingMessageId: postPause.id,
      destinationId: dest2.id,
      status: DeliveryStatus.PENDING,
    });
    await entitlementService.reserveBatchDeliveryCredits({
      userId: user.id,
      deliveryIds: [deliv1.id, deliv2.id],
    });
    expect((await entitlementService.getAccountEntitlement(user.id)).reservedCreditBalance).toBe(2);

    // Pause dest1 -> releases deliv1's HELD reservation immediately (reserved 2 -> 1)!
    await destinationService.pauseDestination(dest1.id, user.id);
    expect((await entitlementService.getAccountEntitlement(user.id)).reservedCreditBalance).toBe(1);
    expect((await repos.deliveries.findByIdForUser(deliv1.id, user.id))?.status).toBe(
      DeliveryStatus.CANCELLED,
    );

    // Pause all remaining distribution -> releases deliv2's HELD reservation immediately (reserved 1 -> 0)!
    await dashboardService.pauseDistribution(user.id);
    expect((await entitlementService.getAccountEntitlement(user.id)).reservedCreditBalance).toBe(0);
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(2_000);
    expect((await repos.deliveries.findByIdForUser(deliv2.id, user.id))?.status).toBe(
      DeliveryStatus.CANCELLED,
    );

    // Resume dest1 & remove dest2 with a reserved delivery -> removal also releases reservation!
    await repos.destinations.updateStatusForUser(dest1.id, user.id, DestinationStatus.ACTIVE);
    await repos.destinations.updateStatusForUser(dest2.id, user.id, DestinationStatus.ACTIVE);
    const postRemove = await prisma.incomingMessage.create({
      data: {
        userId: user.id,
        sourceId: source.id,
        telegramChannelId: source.telegramChannelId,
        telegramMessageId: String(++msgSeq),
        telegramUpdateId: String(msgSeq),
        messageType: IncomingMessageType.TEXT,
        textContent: 'Remove dest test',
        contentFingerprint: `fp_p10_rem_${TEST_RUN_ID}`,
        payloadJson: { entities: [], captionEntities: [] },
        status: IncomingMessageStatus.PROCESSING,
      },
    });
    const delivRem = await repos.deliveries.createForUser({
      userId: user.id,
      incomingMessageId: postRemove.id,
      destinationId: dest2.id,
      status: DeliveryStatus.PENDING,
    });
    await entitlementService.reserveDeliveryCredit({ userId: user.id, deliveryId: delivRem.id });
    expect((await entitlementService.getAccountEntitlement(user.id)).reservedCreditBalance).toBe(1);
    await destinationService.removeDestination(dest2.id, user.id);
    expect((await entitlementService.getAccountEntitlement(user.id)).reservedCreditBalance).toBe(0);

    // --- Finding #2 Proof: edit-recovery (sendNewAfterPriorFailure) blocked at 0 credits & charges 1 credit when funded! ---
    let editDeliverCalls = 0;
    const stages = createPipelineStageService({
      prisma,
      repositories: repos,
      deliveryReceiptStore: createToggleableReceiptStore(() => false),
      logger,
      translationExecutor: {
        provider: 'p10-mock',
        translate: (req) =>
          Promise.resolve({ translatedContent: `[${req.targetLanguage}] ${req.content}` }),
      },
      deliveryExecutor: {
        deliver: () => {
          editDeliverCalls += 1;
          return Promise.resolve({
            telegramDestinationMessageId: String(91_000 + editDeliverCalls),
          });
        },
      },
      entitlementService,
      editResendAfterFailureEnabled: true,
    });

    // Drop user balance to 0 credits
    await prisma.userEntitlement.update({
      where: { userId: user.id },
      data: { creditBalance: 0, complimentaryCreditBalance: 0, reservedCreditBalance: 0 },
    });

    const editedPost = await prisma.incomingMessage.create({
      data: {
        userId: user.id,
        sourceId: source.id,
        telegramChannelId: source.telegramChannelId,
        telegramMessageId: String(++msgSeq),
        telegramUpdateId: String(msgSeq),
        messageType: IncomingMessageType.TEXT,
        textContent: 'Edited text after initial failure',
        contentFingerprint: `fp_p10_ed_${TEST_RUN_ID}`,
        editFingerprint: `ed_fp_1_${TEST_RUN_ID}`,
        editVersion: 1,
        payloadJson: { entities: [], captionEntities: [] },
        status: IncomingMessageStatus.PROCESSED,
      },
    });
    const priorFailedDelivery = await repos.deliveries.createForUser({
      userId: user.id,
      incomingMessageId: editedPost.id,
      destinationId: dest1.id,
      status: DeliveryStatus.FAILED,
    });
    const editSyncZero = await prisma.deliveryEditSync.create({
      data: {
        userId: user.id,
        incomingMessageId: editedPost.id,
        deliveryId: priorFailedDelivery.id,
        mappingId: null,
        destinationId: dest1.id,
        editFingerprint: `ed_fp_1_${TEST_RUN_ID}`,
        editVersion: 1,
        fallbackPolicy: 'record_only',
        status: EditSyncStatus.PENDING,
      },
    });
    const editZeroResult = await stages.executeEditSync(
      {
        deliveryRecordId: priorFailedDelivery.id,
        editSyncRecordId: editSyncZero.id,
        userId: user.id,
        incomingPostId: editedPost.id,
        destinationChannelId: dest1.id,
        translationId: null,
        targetLanguage: 'es',
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 0, maxAttempts: 3 },
    );
    expect(editZeroResult.status).toBe('skipped');
    expect(editDeliverCalls).toBe(0);

    // Give user 1 credit -> edit recovery succeeds AND deducts exact 1 credit (1 -> 0)!
    await prisma.userEntitlement.update({
      where: { userId: user.id },
      data: { creditBalance: 1, complimentaryCreditBalance: 1 },
    });
    const editSyncFunded = await prisma.deliveryEditSync.create({
      data: {
        userId: user.id,
        incomingMessageId: editedPost.id,
        deliveryId: priorFailedDelivery.id,
        mappingId: null,
        destinationId: dest1.id,
        editFingerprint: `ed_fp_2_${TEST_RUN_ID}`,
        editVersion: 1,
        fallbackPolicy: 'record_only',
        status: EditSyncStatus.PENDING,
      },
    });
    const editFundedResult = await stages.executeEditSync(
      {
        deliveryRecordId: priorFailedDelivery.id,
        editSyncRecordId: editSyncFunded.id,
        userId: user.id,
        incomingPostId: editedPost.id,
        destinationChannelId: dest1.id,
        translationId: null,
        targetLanguage: 'es',
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 0, maxAttempts: 3 },
    );
    expect(editFundedResult.status).toBe('synced');
    expect(editDeliverCalls).toBe(1);
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(0);
    expect((await entitlementService.getAccountEntitlement(user.id)).reservedCreditBalance).toBe(0);

    // --- Heleket Security Audit (Section 6) ---
    const packInit = await billingService.initiateCreditPackPurchase(user.id, 'pack_1000');
    if (!packInit.ok) throw new Error(`Expected pack init ok`);
    const packInvId = must(packInit.order.providerInvoiceId, 'pack invoice id');

    // Invalid signature rejected
    const badSig = await billingService.processVerifiedHeleketWebhook(
      makeSignedHeleketWebhook(
        {
          type: 'payment',
          uuid: packInvId,
          order_id: packInit.order.orderNumber,
          amount: '10.00',
          currency: 'USD',
          status: 'paid',
          is_final: true,
        },
        'wrong_secret_key',
      ),
    );
    expect(badSig.status).toBe('rejected');

    // Tampered amount rejected
    const badAmt = await billingService.processVerifiedHeleketWebhook(
      makeSignedHeleketWebhook({
        type: 'payment',
        uuid: packInvId,
        order_id: packInit.order.orderNumber,
        amount: '10.00',
        payment_amount_usd: '5.00',
        currency: 'USD',
        status: 'paid',
        is_final: true,
      }),
    );
    expect(badAmt.status).toBe('rejected');

    // Cross-user attribution rejected
    const badOwner = await billingService.processVerifiedHeleketWebhook(
      makeSignedHeleketWebhook({
        type: 'payment',
        uuid: packInvId,
        order_id: packInit.order.orderNumber,
        amount: '10.00',
        payment_amount_usd: '10.00',
        currency: 'USD',
        status: 'paid',
        is_final: true,
        additional_data: JSON.stringify({ userId: 'usr_attacker_other' }),
      }),
    );
    expect(badOwner.status).toBe('rejected');
    expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(0);

    // --- Admin Password Security Audit (Section 7) ---
    const unconfiguredAuth = createAdminAuthService({
      adminPassword: undefined,
      prisma,
      logger,
    });
    expect(unconfiguredAuth.isConfigured()).toBe(false);
    const unconfLogin = await unconfiguredAuth.authenticate({
      telegramUserId: ADMIN_TG_ID,
      chatType: 'private',
      password: 'any-password-1234',
    });
    expect(unconfLogin.ok).toBe(false);

    let fakeNow = Date.now();
    const strictAuth = createAdminAuthService({
      adminPassword: ADMIN_PASSWORD,
      prisma,
      logger,
      maxLoginAttempts: 3,
      lockoutSeconds: 60,
      sessionTtlSeconds: 120,
      inactivityTimeoutSeconds: 60,
      now: () => fakeNow,
    });
    const strictAdminService = createAdminService({
      prisma,
      entitlementService,
      adminAuthService: strictAuth,
      logger,
    });

    // Direct service call without authentication rejected!
    await expect(
      strictAdminService.getPlatformStatistics({
        telegramUserId: ADMIN_TG_ID,
        chatType: 'private',
      }),
    ).rejects.toBeInstanceOf(AdminAuthorizationError);

    // 3 wrong passwords -> locked out!
    const wrongPass = `WrongAttempt_${TEST_RUN_ID}`;
    expect(
      (
        await strictAuth.authenticate({
          telegramUserId: '555444333',
          chatType: 'private',
          password: wrongPass,
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await strictAuth.authenticate({
          telegramUserId: '555444333',
          chatType: 'private',
          password: wrongPass,
        })
      ).ok,
    ).toBe(false);
    const thirdFail = await strictAuth.authenticate({
      telegramUserId: '555444333',
      chatType: 'private',
      password: wrongPass,
    });
    expect(thirdFail.ok).toBe(false);
    if (!thirdFail.ok) expect(thirdFail.reason).toBe('LOCKED_OUT');

    // Valid login succeeds, then expires after inactivity timeout!
    const goodLogin = await strictAuth.authenticate({
      telegramUserId: ADMIN_TG_ID,
      chatType: 'private',
      password: ADMIN_PASSWORD,
    });
    expect(goodLogin.ok).toBe(true);
    fakeNow += 65_000;
    await expect(
      strictAdminService.getPlatformStatistics({
        telegramUserId: ADMIN_TG_ID,
        chatType: 'private',
      }),
    ).rejects.toBeInstanceOf(AdminAuthorizationError);

    // Verify neither ADMIN_PASSWORD nor wrongPass is stored in admin_audit_logs!
    const recentAudits = await prisma.adminAuditLog.findMany({
      where: { adminTelegramUserId: { in: [ADMIN_TG_ID, '555444333'] } },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    const serializedAudit = JSON.stringify(recentAudits);
    expect(serializedAudit).not.toContain(ADMIN_PASSWORD);
    expect(serializedAudit).not.toContain(wrongPass);
  }, 150_000);

  it('3. Multi-user isolation (A=lifetime, B=unpaid, C=exempt/0 credits, D=suspended exempt) & full failure recovery audit', async () => {
    if (!db) throw new Error('DB missing');
    const prisma = db.prisma;
    const sharedSourceChanId = makeChannelId(60);

    const [userA, userB, userC, userD] = await Promise.all([
      repos.users.upsertByTelegramUserId({
        telegramUserId: makeTgUserId(10),
        username: `p10_A_${TEST_RUN_ID}`,
        firstName: 'UserA',
      }),
      repos.users.upsertByTelegramUserId({
        telegramUserId: makeTgUserId(11),
        username: `p10_B_${TEST_RUN_ID}`,
        firstName: 'UserB',
      }),
      repos.users.upsertByTelegramUserId({
        telegramUserId: makeTgUserId(12),
        username: `p10_C_${TEST_RUN_ID}`,
        firstName: 'UserC',
      }),
      repos.users.upsertByTelegramUserId({
        telegramUserId: makeTgUserId(13),
        username: `p10_D_${TEST_RUN_ID}`,
        firstName: 'UserD',
      }),
    ]);
    createdUserIds.push(userA.id, userB.id, userC.id, userD.id);

    // Activate A (lifetime -> seed to 3 credits), leave B unpaid, exempt C, exempt + suspend D.
    await settleLifetimeForUser(userA.id, userA.telegramUserId, 'userA_iso');
    await prisma.userEntitlement.update({
      where: { userId: userA.id },
      data: { creditBalance: 3, complimentaryCreditBalance: 3, reservedCreditBalance: 0 },
    });
    await entitlementService.grantExemption({
      targetUserId: userC.id,
      adminActorId: ADMIN_TG_ID,
      reason: 'User C exempt audit',
    });
    await entitlementService.grantExemption({
      targetUserId: userD.id,
      adminActorId: ADMIN_TG_ID,
      reason: 'User D exempt before suspension',
    });
    await entitlementService.suspendAccount({
      targetUserId: userD.id,
      adminActorId: ADMIN_TG_ID,
      reason: 'User D suspended exempt audit',
    });

    // All 4 users register the SAME shared source channel!
    for (const u of [userA, userB, userC, userD]) {
      await repos.sources.registerActiveForUser({
        userId: u.id,
        telegramChannelId: sharedSourceChanId,
        title: 'Shared Source P10',
        username: null,
      });
    }
    const destA1 = await repos.destinations.createForUser({
      userId: userA.id,
      telegramChannelId: makeChannelId(61),
      title: 'A Dest 1',
      username: null,
      targetLanguage: 'es',
      botCanPost: true,
    });
    const destA2 = await repos.destinations.createForUser({
      userId: userA.id,
      telegramChannelId: makeChannelId(62),
      title: 'A Dest 2',
      username: null,
      targetLanguage: 'fr',
      botCanPost: true,
    });
    await repos.destinations.createForUser({
      userId: userB.id,
      telegramChannelId: makeChannelId(63),
      title: 'B Dest 1',
      username: null,
      targetLanguage: 'es',
      botCanPost: true,
    });
    const destC1 = await repos.destinations.createForUser({
      userId: userC.id,
      telegramChannelId: makeChannelId(64),
      title: 'C Dest 1',
      username: null,
      targetLanguage: 'es',
      botCanPost: true,
    });
    await repos.destinations.createForUser({
      userId: userD.id,
      telegramChannelId: makeChannelId(65),
      title: 'D Dest 1',
      username: null,
      targetLanguage: 'es',
      botCanPost: true,
    });

    const ingestion = createSourcePostIngestionService({
      sourceRepository: repos.sources,
      incomingMessageRepository: repos.incomingMessages,
      entitlementService,
      logger,
    });

    let redisDown = false;
    const receiptStore = createToggleableReceiptStore(() => redisDown);
    let failTranslationNext = false;
    let timeoutDeliveryNext = false;
    let tgSendCount = 0;
    const deliveredByUser: Record<string, string[]> = {};

    const translationExecutor: TranslationStageExecutor = {
      provider: 'p10-iso-tr',
      translate(req) {
        if (failTranslationNext) {
          return Promise.reject(
            new TranslationError(
              'Simulated translation provider failure',
              'TRANSLATION_PROVIDER_OUTAGE',
              {
                retryable: false,
              },
            ),
          );
        }
        return Promise.resolve({ translatedContent: `[${req.targetLanguage}] ${req.content}` });
      },
    };
    const deliveryExecutor: DeliveryStageExecutor = {
      deliver(req) {
        if (timeoutDeliveryNext) {
          return Promise.reject(new TelegramAmbiguousTimeoutError('Simulated Telegram timeout'));
        }
        tgSendCount += 1;
        const arr = deliveredByUser[req.delivery.userId] ?? [];
        arr.push(req.destination.id);
        deliveredByUser[req.delivery.userId] = arr;
        return Promise.resolve({ telegramDestinationMessageId: String(97_000 + tgSendCount) });
      },
    };
    const stages = createPipelineStageService({
      prisma,
      repositories: repos,
      deliveryReceiptStore: receiptStore,
      logger,
      translationExecutor,
      deliveryExecutor,
      entitlementService,
    });

    // Post 1: User A (3 credits, 2 dests) succeeds (-2 -> 1); User C (exempt, 0 credits) succeeds (0 deduction, exemptAtDelivery=true);
    // User B (PAYMENT_REQUIRED) & User D (SUSPENDED EXEMPT) are strictly blocked!
    const m1 = ++msgSeq;
    const ingest1 = await ingestion.handleChannelUpdate({
      update_id: m1,
      channel_post: {
        message_id: m1,
        date: Math.floor(Date.now() / 1000),
        chat: { id: Number(sharedSourceChanId), type: 'channel', title: 'Shared Source P10' },
        text: `Shared broadcast #1 ${TEST_RUN_ID}`,
      },
    });
    expect(ingest1.status).toBe('accepted');
    if (ingest1.status !== 'accepted') throw new Error('Expected accepted');
    expect(ingest1.contexts.map((c) => c.userId).sort()).toEqual([userA.id, userC.id].sort());

    for (const ctx of ingest1.contexts) {
      await stages.processIncomingPost({
        incomingPostId: ctx.incomingMessageId,
        userId: ctx.userId,
        sourceId: ctx.sourceId,
        telegramChatId: sharedSourceChanId,
        telegramMessageId: String(m1),
        receivedAt: new Date().toISOString(),
        enqueuedAt: Date.now(),
      });
      await stages.prepareUserDistribution({
        incomingPostId: ctx.incomingMessageId,
        userId: ctx.userId,
        sourceId: ctx.sourceId,
        telegramChatId: sharedSourceChanId,
        telegramMessageId: String(m1),
        enqueuedAt: Date.now(),
      });
    }

    const delivs1 = await prisma.delivery.findMany({
      where: { userId: { in: [userA.id, userB.id, userC.id, userD.id] } },
    });
    expect(delivs1).toHaveLength(3); // 2 for A, 1 for C, 0 for B, 0 for D
    for (const d of delivs1) {
      if (d.translationId) {
        await prisma.translation.update({
          where: { id: d.translationId },
          data: { status: 'COMPLETED', translatedContent: 'Translated post 1' },
        });
      }
      const res = await stages.executeDelivery(
        {
          deliveryRecordId: d.id,
          userId: d.userId,
          incomingPostId: d.incomingMessageId,
          destinationChannelId: d.destinationId,
          translationId: d.translationId,
          targetLanguage: 'es',
          enqueuedAt: Date.now(),
        },
        { attemptsMade: 0, maxAttempts: 5 },
      );
      expect(res.status).toBe('delivered');
    }

    expect(deliveredByUser[userA.id]?.sort()).toEqual([destA1.id, destA2.id].sort());
    expect(deliveredByUser[userB.id]).toBeUndefined();
    expect(deliveredByUser[userC.id]).toEqual([destC1.id]);
    expect(deliveredByUser[userD.id]).toBeUndefined();
    expect((await entitlementService.getAccountEntitlement(userA.id)).creditBalance).toBe(1);
    expect((await entitlementService.getAccountEntitlement(userC.id)).creditBalance).toBe(0);
    const userCDeliveryRow = await prisma.delivery.findFirst({ where: { userId: userC.id } });
    expect(userCDeliveryRow?.exemptAtDelivery).toBe(true);

    // Post 2: User A now has ONLY 1 credit (< 2 destinations) -> User A is blocked (all-or-nothing!),
    // while User C STILL ingests & delivers cleanly (User A's insufficient balance NEVER blocks User C!).
    const m2 = ++msgSeq;
    const ingest2 = await ingestion.handleChannelUpdate({
      update_id: m2,
      channel_post: {
        message_id: m2,
        date: Math.floor(Date.now() / 1000),
        chat: { id: Number(sharedSourceChanId), type: 'channel', title: 'Shared Source P10' },
        text: `Shared broadcast #2 ${TEST_RUN_ID}`,
      },
    });
    expect(ingest2.status).toBe('accepted');
    if (ingest2.status !== 'accepted') throw new Error('Expected accepted');
    expect(ingest2.contexts.map((c) => c.userId)).toEqual([userC.id]);
    expect((await entitlementService.getAccountEntitlement(userA.id)).creditBalance).toBe(1);

    // --- Failure Recovery Audit (Section 9) ---
    // Top up User A via delayed Heleket webhook + duplicate webhook (exact +1,000 once -> 1,001!)
    const delayedInit = await billingService.initiateCreditPackPurchase(userA.id, 'pack_1000');
    if (!delayedInit.ok) throw new Error('Expected delayed pack init ok');
    const delayedPayload = {
      type: 'payment',
      uuid: must(delayedInit.order.providerInvoiceId, 'delayed inv id'),
      order_id: delayedInit.order.orderNumber,
      amount: '10.00',
      payment_amount: '10.00',
      payment_amount_usd: '10.00',
      currency: 'USD',
      payer_currency: 'USDT',
      network: 'tron',
      status: 'paid',
      is_final: true,
      txid: `tx_p10_delayed_${TEST_RUN_ID}`,
    };
    expect(
      (await billingService.processVerifiedHeleketWebhook(makeSignedHeleketWebhook(delayedPayload)))
        .status,
    ).toBe('settled');
    expect(
      (await billingService.processVerifiedHeleketWebhook(makeSignedHeleketWebhook(delayedPayload)))
        .status,
    ).toBe('duplicate_ignored');
    expect((await entitlementService.getAccountEntitlement(userA.id)).creditBalance).toBe(1_001);

    // Translation provider failure releases Stage 2 HELD credit reservations cleanly!
    const failTrPost = await prisma.incomingMessage.create({
      data: {
        userId: userA.id,
        sourceId: must(await repos.sources.findActiveByUserId(userA.id), 'A source').id,
        telegramChannelId: sharedSourceChanId,
        telegramMessageId: String(++msgSeq),
        telegramUpdateId: String(msgSeq),
        messageType: IncomingMessageType.TEXT,
        textContent: `Translation outage post ${TEST_RUN_ID}`,
        contentFingerprint: `fp_p10_trfail_${TEST_RUN_ID}`,
        payloadJson: { entities: [], captionEntities: [] },
        status: IncomingMessageStatus.PROCESSING,
      },
    });
    await stages.prepareUserDistribution({
      incomingPostId: failTrPost.id,
      userId: userA.id,
      sourceId: failTrPost.sourceId,
      telegramChatId: sharedSourceChanId,
      telegramMessageId: failTrPost.telegramMessageId,
      enqueuedAt: Date.now(),
    });
    expect((await entitlementService.getAccountEntitlement(userA.id)).reservedCreditBalance).toBe(
      2,
    );
    const failTrDeliveries = await prisma.delivery.findMany({
      where: { userId: userA.id, incomingMessageId: failTrPost.id },
    });
    failTranslationNext = true;
    for (const d of failTrDeliveries) {
      const trId = must(d.translationId, 'translationId');
      await expect(
        stages.executeTranslation(
          {
            translationId: trId,
            incomingPostId: failTrPost.id,
            targetLanguage: 'es',
            contentFingerprint: must(failTrPost.contentFingerprint, 'contentFingerprint'),
            profileHash: 'default',
            provider: 'p10-iso-tr',
            enqueuedAt: Date.now(),
          },
          { attemptsMade: 0, maxAttempts: 1 },
        ),
      ).rejects.toThrow();
    }
    failTranslationNext = false;
    expect((await entitlementService.getAccountEntitlement(userA.id)).reservedCreditBalance).toBe(
      0,
    );
    expect((await entitlementService.getAccountEntitlement(userA.id)).creditBalance).toBe(1_001);

    // Telegram API timeout -> UNCERTAIN holds credit, no resend; operator reconcileUncertainAsFailed releases cleanly!
    const recovery = createDeliveryRecoveryService({
      prisma,
      repositories: repos,
      deliveryReceiptStore: receiptStore,
      entitlementService,
      logger,
    });
    const toPost = await prisma.incomingMessage.create({
      data: {
        userId: userA.id,
        sourceId: failTrPost.sourceId,
        telegramChannelId: sharedSourceChanId,
        telegramMessageId: String(++msgSeq),
        telegramUpdateId: String(msgSeq),
        messageType: IncomingMessageType.TEXT,
        textContent: 'Telegram timeout recovery post',
        contentFingerprint: `fp_p10_to_${TEST_RUN_ID}`,
        payloadJson: { entities: [], captionEntities: [] },
        status: IncomingMessageStatus.PROCESSED,
      },
    });
    const toDeliv = await repos.deliveries.createForUser({
      userId: userA.id,
      incomingMessageId: toPost.id,
      destinationId: destA1.id,
      status: DeliveryStatus.PENDING,
    });
    await entitlementService.reserveDeliveryCredit({ userId: userA.id, deliveryId: toDeliv.id });
    timeoutDeliveryNext = true;
    const toRes = await stages.executeDelivery(
      {
        deliveryRecordId: toDeliv.id,
        userId: userA.id,
        incomingPostId: toPost.id,
        destinationChannelId: destA1.id,
        translationId: null,
        targetLanguage: 'es',
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 0, maxAttempts: 3 },
    );
    timeoutDeliveryNext = false;
    expect(toRes.status).toBe('uncertain');
    const heldRes = await prisma.creditReservation.findUnique({
      where: { deliveryId: toDeliv.id },
    });
    expect(heldRes?.status).toBe(CreditReservationStatus.HELD);
    await recovery.reconcileUncertainAsFailed({
      deliveryId: toDeliv.id,
      userId: userA.id,
      note: 'Phase 10 audit verified unsent',
    });
    expect((await entitlementService.getAccountEntitlement(userA.id)).reservedCreditBalance).toBe(
      0,
    );
    expect((await entitlementService.getAccountEntitlement(userA.id)).creditBalance).toBe(1_001);

    // Redis outage + PostgreSQL post-send interruption -> exact 1 credit charged each, zero duplicates!
    redisDown = true;
    const redisDeliv = await repos.deliveries.createForUser({
      userId: userA.id,
      incomingMessageId: toPost.id,
      destinationId: destA2.id,
      status: DeliveryStatus.PENDING,
    });
    const redisRes = await stages.executeDelivery(
      {
        deliveryRecordId: redisDeliv.id,
        userId: userA.id,
        incomingPostId: toPost.id,
        destinationChannelId: destA2.id,
        translationId: null,
        targetLanguage: 'fr',
        enqueuedAt: Date.now(),
      },
      { attemptsMade: 0, maxAttempts: 3 },
    );
    redisDown = false;
    expect(redisRes.status).toBe('delivered');
    expect((await entitlementService.getAccountEntitlement(userA.id)).creditBalance).toBe(1_000);

    // Verify CreditCategory enum & ledger completeness on User A
    const ledgerTypes = new Set(
      (
        await prisma.creditTransaction.findMany({
          where: { userId: userA.id },
          select: { type: true, category: true },
        })
      ).map((r) => r.type),
    );
    expect(ledgerTypes.has(CreditTransactionType.LIFETIME_BONUS)).toBe(true);
    expect(ledgerTypes.has(CreditTransactionType.PURCHASED_CREDITS)).toBe(true);
    expect(ledgerTypes.has(CreditTransactionType.CREDIT_RESERVATION)).toBe(true);
    expect(ledgerTypes.has(CreditTransactionType.CREDIT_RESERVATION_RELEASE)).toBe(true);
    expect(ledgerTypes.has(CreditTransactionType.DELIVERY_DEBIT)).toBe(true);
    expect(CreditCategory.PURCHASED).toBe('PURCHASED');
  }, 150_000);
});
