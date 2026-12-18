import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { HeleketClient, HeleketPaymentInfoResult } from '../../src/billing/heleket.client.js';
import { loadEnv } from '../../src/config/env.js';
import { createDatabaseClient, type DatabaseClient } from '../../src/database/prisma.js';
import {
  AccountAccessState,
  AdminAuditAction,
  CreditCategory,
  CreditTransactionType,
  InvoiceType,
  PaymentOrderKind,
  PaymentOrderStatus,
  PaymentProvider,
  UserStatus,
} from '../../src/generated/prisma/client.js';
import {
  createAdminAuthService,
  createAdminService,
  type AdminActorInput,
  type AdminAuthService,
  type AdminService,
} from '../../src/services/admin/index.js';
import {
  createBillingService,
  createEntitlementService,
  type BillingService,
  type EntitlementService,
} from '../../src/services/billing/index.js';
import { AdminAuthorizationError } from '../../src/utils/errors.js';
import { clearRuntimeSecrets } from '../../src/utils/redact.js';

const env = loadEnv();
const runId = randomUUID().slice(0, 8);
const ADMIN_TG_ID = `999600${Math.floor(1000 + Math.random() * 8999)}`;
const TEST_ADMIN_PASSWORD = `NeonPhase6Admin!_${runId}_StrongPass99`;

describe.skipIf(!env.DATABASE_URL)(
  'Phase 6 Administrator Invoice Management Integration (Live Neon PostgreSQL)',
  () => {
    let db: DatabaseClient;
    let entitlementService: EntitlementService;
    let billingService: BillingService;
    let adminAuthService: AdminAuthService;
    let adminService: AdminService;
    let getPaymentInfoMock: ReturnType<
      typeof vi.fn<
        (lookup: {
          readonly providerInvoiceId?: string;
          readonly orderNumber?: string;
        }) => Promise<HeleketPaymentInfoResult>
      >
    >;

    const createdUserIds: string[] = [];
    let aliceUserId = '';
    let aliceTgId = '';
    let bobUserId = '';
    let bobTgId = '';

    let paidLifetimeOrderId = '';
    let paidLifetimeOrderNumber = '';
    let paidCreditOrderId = '';
    let paidCreditOrderNumber = '';
    let overpaidCreditOrderId = '';
    let pendingOrderId = '';
    let underpaidOrderId = '';
    let expiredLateOrderId = '';
    let expiredLateOrderNumber = '';
    let failedNoRefOrderId = '';
    let failedWithRefOrderId = '';
    let failedWithRefOrderNumber = '';
    let cancelledOrderId = '';

    let adminActor: AdminActorInput;

    beforeAll(async () => {
      const logger = pino({ level: 'silent' });
      db = createDatabaseClient(env.DATABASE_URL, logger);
      await db.ping();

      entitlementService = createEntitlementService({
        prisma: db.prisma,
        logger,
      });

      getPaymentInfoMock = vi.fn();
      const mockHeleketClient = {
        provider: PaymentProvider.HELEKET,
        isConfigured: () => true,
        createInvoice: vi.fn(),
        verifyWebhook: vi.fn(),
        getPaymentInfo: getPaymentInfoMock,
        resendWebhook: vi.fn(),
      } as unknown as HeleketClient;

      billingService = createBillingService({
        prisma: db.prisma,
        entitlementService,
        heleketClient: mockHeleketClient,
        logger,
      });

      adminAuthService = createAdminAuthService({
        adminPassword: TEST_ADMIN_PASSWORD,
        prisma: db.prisma,
        logger,
      });

      adminService = createAdminService({
        prisma: db.prisma,
        entitlementService,
        adminAuthService,
        billingService,
        logger,
      });

      // Seed 2 isolated users on Neon
      aliceTgId = `888610${Math.floor(1000 + Math.random() * 8999)}`;
      const alice = await db.prisma.user.create({
        data: {
          telegramUserId: aliceTgId,
          username: `p6_alice_${runId}`,
          firstName: 'Phase6Alice',
          status: UserStatus.ACTIVE,
        },
      });
      aliceUserId = alice.id;
      createdUserIds.push(alice.id);

      bobTgId = `888620${Math.floor(1000 + Math.random() * 8999)}`;
      const bob = await db.prisma.user.create({
        data: {
          telegramUserId: bobTgId,
          username: `p6_bob_${runId}`,
          firstName: 'Phase6Bob',
          status: UserStatus.ACTIVE,
        },
      });
      bobUserId = bob.id;
      createdUserIds.push(bob.id);

      const now = Date.now();
      const dayMs = 24 * 60 * 60 * 1_000;

      // 1. Paid Lifetime Access ($500.00, 2,000 bonus credits) — 20 days ago
      paidLifetimeOrderNumber = `ord_lt_p6_${runId}_01`;
      const paidLifetimeOrder = await db.prisma.paymentOrder.create({
        data: {
          orderNumber: paidLifetimeOrderNumber,
          userId: aliceUserId,
          telegramUserId: aliceTgId,
          kind: PaymentOrderKind.LIFETIME_ACCESS,
          invoiceType: InvoiceType.LIFETIME_PURCHASE,
          provider: PaymentProvider.HELEKET,
          amountCents: 50_000,
          currency: 'USD',
          creditsToGrant: 2_000,
          status: PaymentOrderStatus.PAID,
          providerInvoiceId: `hlk-p6-${runId}-lt01`,
          paymentUrl: `https://pay.heleket.com/pay/hlk-p6-${runId}-lt01`,
          providerStatus: 'paid',
          providerPaidAmount: '500.00',
          providerPaidCurrency: 'USDT',
          providerNetwork: 'TRON',
          providerTxHash: `0xp6tx_${runId}_lt01`,
          verifiedAt: new Date(now - 20 * dayMs),
          paidAt: new Date(now - 20 * dayMs),
          settledAt: new Date(now - 20 * dayMs),
          metadataJson: { paymentAmountUsd: '500.00' },
          createdAt: new Date(now - 20 * dayMs),
        },
      });
      paidLifetimeOrderId = paidLifetimeOrder.id;

      const ltBonusTx = await db.prisma.creditTransaction.create({
        data: {
          userId: aliceUserId,
          type: CreditTransactionType.LIFETIME_BONUS,
          category: CreditCategory.LIFETIME_COMPLIMENTARY,
          amount: 2_000,
          balanceAfter: 2_000,
          complimentaryBalanceAfter: 2_000,
          adminComplimentaryBalanceAfter: 0,
          purchasedBalanceAfter: 0,
          idempotencyKey: `lifetime-bonus:${aliceUserId}`,
          paymentOrderId: paidLifetimeOrderId,
          description: 'Lifetime bonus credits',
        },
      });

      // 2. Paid Custom Credit Purchase ($25.00 = 2,500 credits) — today
      paidCreditOrderNumber = `ord_cr_p6_${runId}_02`;
      const paidCreditOrder = await db.prisma.paymentOrder.create({
        data: {
          orderNumber: paidCreditOrderNumber,
          userId: aliceUserId,
          telegramUserId: aliceTgId,
          kind: PaymentOrderKind.CREDIT_PACK,
          invoiceType: InvoiceType.CREDIT_PURCHASE,
          provider: PaymentProvider.HELEKET,
          amountCents: 2_500,
          currency: 'USD',
          creditsToGrant: 2_500,
          status: PaymentOrderStatus.PAID,
          providerInvoiceId: `hlk-p6-${runId}-cr02`,
          providerStatus: 'paid',
          providerPaidAmount: '25.00',
          providerPaidCurrency: 'USDT',
          providerNetwork: 'TRON',
          providerTxHash: `0xp6tx_${runId}_cr02`,
          verifiedAt: new Date(now - 60_000),
          paidAt: new Date(now - 60_000),
          settledAt: new Date(now - 60_000),
          metadataJson: { paymentAmountUsd: '25.00', mode: 'custom' },
          createdAt: new Date(now - 120_000),
        },
      });
      paidCreditOrderId = paidCreditOrder.id;

      await db.prisma.creditTransaction.create({
        data: {
          userId: aliceUserId,
          type: CreditTransactionType.PURCHASED_CREDITS,
          category: CreditCategory.PURCHASED,
          amount: 2_500,
          balanceAfter: 4_500,
          complimentaryBalanceAfter: 2_000,
          adminComplimentaryBalanceAfter: 0,
          purchasedBalanceAfter: 2_500,
          idempotencyKey: `credit-purchase:${paidCreditOrderId}`,
          paymentOrderId: paidCreditOrderId,
          description: 'Custom credit purchase',
        },
      });

      await db.prisma.paymentWebhookEvent.create({
        data: {
          provider: PaymentProvider.HELEKET,
          eventKey: `p6:${runId}:cr02:paid`,
          paymentOrderId: paidCreditOrderId,
          providerInvoiceId: `hlk-p6-${runId}-cr02`,
          orderNumber: paidCreditOrderNumber,
          providerStatus: 'paid',
          providerTxHash: `0xp6tx_${runId}_cr02`,
          providerNetwork: 'TRON',
          amount: '25.00',
          currency: 'USD',
          paymentAmount: '25.00',
          paymentAmountUsd: '25.00',
          isFinal: true,
          outcome: 'settled_paid',
        },
      });

      await db.prisma.userEntitlement.create({
        data: {
          userId: aliceUserId,
          accessState: AccountAccessState.LIFETIME_ACTIVE,
          lifetimeActive: true,
          lifetimePurchasedAt: new Date(now - 20 * dayMs),
          lifetimePaymentOrderId: paidLifetimeOrderId,
          lifetimePaymentAmountCents: 50_000,
          lifetimePaymentCurrency: 'USD',
          lifetimePaymentProvider: PaymentProvider.HELEKET,
          lifetimeBonusGrantTxId: ltBonusTx.id,
          lifetimeBonusCreditsGranted: 2_000,
          creditBalance: 4_500,
          complimentaryCreditBalance: 2_000,
          adminComplimentaryCreditBalance: 0,
          purchasedCreditBalance: 2_500,
        },
      });

      // 3. Overpaid Credit Purchase ($60.00 expected, paid $64.00) — 5 days ago
      const overpaidCreditOrder = await db.prisma.paymentOrder.create({
        data: {
          orderNumber: `ord_cr_p6_${runId}_03`,
          userId: aliceUserId,
          telegramUserId: aliceTgId,
          kind: PaymentOrderKind.CREDIT_PACK,
          invoiceType: InvoiceType.CREDIT_PURCHASE,
          provider: PaymentProvider.HELEKET,
          amountCents: 6_000,
          currency: 'USD',
          creditsToGrant: 6_000,
          status: PaymentOrderStatus.OVERPAID,
          providerInvoiceId: `hlk-p6-${runId}-cr03`,
          providerStatus: 'paid_over',
          providerPaidAmount: '64.00',
          providerPaidCurrency: 'USDT',
          providerNetwork: 'BSC',
          providerTxHash: `0xp6tx_${runId}_cr03`,
          verifiedAt: new Date(now - 5 * dayMs),
          paidAt: new Date(now - 5 * dayMs),
          settledAt: new Date(now - 5 * dayMs),
          requiresReview: true,
          reviewNote: 'Overpaid by $4.00',
          metadataJson: { paymentAmountUsd: '64.00' },
          createdAt: new Date(now - 5 * dayMs),
        },
      });
      overpaidCreditOrderId = overpaidCreditOrder.id;

      // 4. Pending / Awaiting Payment ($75.00 — MUST NOT count in revenue) — today
      const pendingOrder = await db.prisma.paymentOrder.create({
        data: {
          orderNumber: `ord_cr_p6_${runId}_04`,
          userId: aliceUserId,
          telegramUserId: aliceTgId,
          kind: PaymentOrderKind.CREDIT_PACK,
          invoiceType: InvoiceType.CREDIT_PURCHASE,
          provider: PaymentProvider.HELEKET,
          amountCents: 7_500,
          currency: 'USD',
          creditsToGrant: 7_500,
          status: PaymentOrderStatus.AWAITING_PAYMENT,
          providerInvoiceId: `hlk-p6-${runId}-cr04`,
          providerStatus: 'check',
          expiresAt: new Date(now + 3_600_000),
          createdAt: new Date(now - 30_000),
        },
      });
      pendingOrderId = pendingOrder.id;

      // 5. Underpaid Invoice ($50.00 — MUST NOT count in revenue) — 10 days ago
      const underpaidOrder = await db.prisma.paymentOrder.create({
        data: {
          orderNumber: `ord_cr_p6_${runId}_05`,
          userId: aliceUserId,
          telegramUserId: aliceTgId,
          kind: PaymentOrderKind.CREDIT_PACK,
          invoiceType: InvoiceType.CREDIT_PURCHASE,
          provider: PaymentProvider.HELEKET,
          amountCents: 5_000,
          currency: 'USD',
          creditsToGrant: 5_000,
          status: PaymentOrderStatus.UNDERPAID,
          providerInvoiceId: `hlk-p6-${runId}-cr05`,
          providerStatus: 'wrong_amount',
          providerPaidAmount: '30.00',
          providerPaidCurrency: 'USDT',
          requiresReview: true,
          reviewNote: 'Underpaid invoice',
          createdAt: new Date(now - 10 * dayMs),
        },
      });
      underpaidOrderId = underpaidOrder.id;

      // 6. Failed Invoice without Heleket ref ($40.00 — MUST NOT count in revenue) — 45 days ago
      const failedNoRef = await db.prisma.paymentOrder.create({
        data: {
          orderNumber: `ord_cr_p6_${runId}_06`,
          userId: aliceUserId,
          telegramUserId: aliceTgId,
          kind: PaymentOrderKind.CREDIT_PACK,
          invoiceType: InvoiceType.CREDIT_PURCHASE,
          provider: PaymentProvider.HELEKET,
          amountCents: 4_000,
          currency: 'USD',
          creditsToGrant: 4_000,
          status: PaymentOrderStatus.FAILED,
          failedAt: new Date(now - 45 * dayMs),
          failureReason: 'Provider unavailable',
          createdAt: new Date(now - 45 * dayMs),
        },
      });
      failedNoRefOrderId = failedNoRef.id;

      // 7. Cancelled Invoice ($30.00 — MUST NOT count in revenue) — 4 days ago
      const cancelledOrder = await db.prisma.paymentOrder.create({
        data: {
          orderNumber: `ord_cr_p6_${runId}_07`,
          userId: aliceUserId,
          telegramUserId: aliceTgId,
          kind: PaymentOrderKind.CREDIT_PACK,
          invoiceType: InvoiceType.CREDIT_PURCHASE,
          provider: PaymentProvider.HELEKET,
          amountCents: 3_000,
          currency: 'USD',
          creditsToGrant: 3_000,
          status: PaymentOrderStatus.CANCELLED,
          cancelledAt: new Date(now - 4 * dayMs),
          failureReason: 'Cancelled by user',
          createdAt: new Date(now - 4 * dayMs),
        },
      });
      cancelledOrderId = cancelledOrder.id;

      // 8. Expired Invoice on Bob ($15.00 = 1,500 credits) for late-payment exceptional reconciliation test
      await db.prisma.userEntitlement.create({
        data: {
          userId: bobUserId,
          accessState: AccountAccessState.LIFETIME_ACTIVE,
          lifetimeActive: true,
          lifetimePurchasedAt: new Date(now - 15 * dayMs),
          creditBalance: 2_000,
          complimentaryCreditBalance: 2_000,
        },
      });
      expiredLateOrderNumber = `ord_cr_p6_${runId}_08`;
      const expiredLateOrder = await db.prisma.paymentOrder.create({
        data: {
          orderNumber: expiredLateOrderNumber,
          userId: bobUserId,
          telegramUserId: bobTgId,
          kind: PaymentOrderKind.CREDIT_PACK,
          invoiceType: InvoiceType.CREDIT_PURCHASE,
          provider: PaymentProvider.HELEKET,
          amountCents: 1_500,
          currency: 'USD',
          creditsToGrant: 1_500,
          status: PaymentOrderStatus.EXPIRED,
          providerInvoiceId: `hlk-p6-${runId}-cr08`,
          providerStatus: 'cancel',
          expiredAt: new Date(now - 2 * dayMs),
          createdAt: new Date(now - 2 * dayMs),
        },
      });
      expiredLateOrderId = expiredLateOrder.id;

      // 9. Failed Invoice on Bob WITH Heleket ref where provider still reports `cancel` (must NOT mark paid)
      failedWithRefOrderNumber = `ord_cr_p6_${runId}_09`;
      const failedWithRefOrder = await db.prisma.paymentOrder.create({
        data: {
          orderNumber: failedWithRefOrderNumber,
          userId: bobUserId,
          telegramUserId: bobTgId,
          kind: PaymentOrderKind.CREDIT_PACK,
          invoiceType: InvoiceType.CREDIT_PURCHASE,
          provider: PaymentProvider.HELEKET,
          amountCents: 2_000,
          currency: 'USD',
          creditsToGrant: 2_000,
          status: PaymentOrderStatus.FAILED,
          providerInvoiceId: `hlk-p6-${runId}-cr09`,
          providerStatus: 'fail',
          failedAt: new Date(now - dayMs),
          createdAt: new Date(now - dayMs),
        },
      });
      failedWithRefOrderId = failedWithRefOrder.id;

      // Authenticate admin via real password
      const login = await adminAuthService.authenticate({
        telegramUserId: ADMIN_TG_ID,
        chatType: 'private',
        password: TEST_ADMIN_PASSWORD,
      });
      expect(login.ok).toBe(true);
      adminActor = {
        telegramUserId: ADMIN_TG_ID,
        chatType: 'private',
        sessionId: login.ok ? login.session.sessionId : '',
      };
    }, 60_000);

    afterAll(async () => {
      try {
        await db.prisma.adminAuditLog.deleteMany({
          where: { adminTelegramUserId: ADMIN_TG_ID },
        });
        if (createdUserIds.length > 0) {
          await db.prisma.paymentWebhookEvent.deleteMany({
            where: {
              paymentOrderId: {
                in: [
                  paidLifetimeOrderId,
                  paidCreditOrderId,
                  overpaidCreditOrderId,
                  pendingOrderId,
                  underpaidOrderId,
                  expiredLateOrderId,
                  failedNoRefOrderId,
                  failedWithRefOrderId,
                  cancelledOrderId,
                ].filter(Boolean),
              },
            },
          });
          await db.prisma.user.deleteMany({
            where: { id: { in: createdUserIds } },
          });
        }
      } finally {
        clearRuntimeSecrets();
        await db.disconnect();
      }
    }, 60_000);

    it('1. Computes exact invoice overview counts, separated verified revenue vs non-revenue amounts, search, and filters on live Neon', async () => {
      // Unauthorized actor rejected
      await expect(
        adminService.getInvoiceManagementOverview({
          telegramUserId: '777777',
          chatType: 'private',
        }),
      ).rejects.toBeInstanceOf(AdminAuthorizationError);

      // Scoped to Alice (7 seeded invoices covering PAID lifetime, PAID credit, OVERPAID credit,
      // AWAITING_PAYMENT, UNDERPAID, FAILED, CANCELLED)
      const aliceOverview = await adminService.getInvoiceManagementOverview(adminActor, {
        telegramUserId: aliceTgId,
        page: 1,
        pageSize: 10,
      });

      expect(aliceOverview.summary.totalInvoices).toBe(7);
      expect(aliceOverview.summary.paidInvoices).toBe(2);
      expect(aliceOverview.summary.overpaidInvoices).toBe(1);
      expect(aliceOverview.summary.verifiedPaidInvoices).toBe(3);
      expect(aliceOverview.summary.pendingInvoices).toBe(1);
      expect(aliceOverview.summary.underpaidInvoices).toBe(1);
      expect(aliceOverview.summary.failedInvoices).toBe(1);
      expect(aliceOverview.summary.cancelledInvoices).toBe(1);
      expect(aliceOverview.summary.expiredInvoices).toBe(0);

      // Verified paid revenue strictly excludes Pending ($75), Underpaid ($50), Failed ($40), Cancelled ($30)
      expect(aliceOverview.summary.verifiedRevenue.creditPurchaseRevenueCents).toBe(8_500); // $25 + $60
      expect(aliceOverview.summary.verifiedRevenue.creditPurchaseCount).toBe(2);
      expect(aliceOverview.summary.verifiedRevenue.lifetimePurchaseRevenueCents).toBe(50_000); // $500
      expect(aliceOverview.summary.verifiedRevenue.lifetimePurchaseCount).toBe(1);
      expect(aliceOverview.summary.verifiedRevenue.totalVerifiedRevenueCents).toBe(58_500);
      expect(aliceOverview.summary.verifiedRevenue.totalVerifiedCount).toBe(3);

      // Non-revenue buckets explicitly separated
      expect(aliceOverview.summary.nonRevenueAmounts.pendingAmountCents).toBe(7_500);
      expect(aliceOverview.summary.nonRevenueAmounts.underpaidExpectedAmountCents).toBe(5_000);
      expect(aliceOverview.summary.nonRevenueAmounts.failedAmountCents).toBe(4_000);
      expect(aliceOverview.summary.nonRevenueAmounts.cancelledAmountCents).toBe(3_000);
      expect(aliceOverview.summary.nonRevenueAmounts.totalUnpaidNonRevenueAmountCents).toBe(19_500);

      // Filter by status = underpaid
      const underpaidOnly = await adminService.getInvoiceManagementOverview(adminActor, {
        telegramUserId: aliceTgId,
        statusFilter: 'underpaid',
      });
      expect(underpaidOnly.totalItems).toBe(1);
      expect(underpaidOnly.items[0]?.order.id).toBe(underpaidOrderId);

      // Filter by status = overpaid
      const overpaidOnly = await adminService.getInvoiceManagementOverview(adminActor, {
        telegramUserId: aliceTgId,
        statusFilter: 'overpaid',
      });
      expect(overpaidOnly.totalItems).toBe(1);
      expect(overpaidOnly.items[0]?.order.id).toBe(overpaidCreditOrderId);

      // Filter by invoiceType = LIFETIME_PURCHASE
      const lifetimeOnly = await adminService.getInvoiceManagementOverview(adminActor, {
        telegramUserId: aliceTgId,
        invoiceType: InvoiceType.LIFETIME_PURCHASE,
      });
      expect(lifetimeOnly.totalItems).toBe(1);
      expect(lifetimeOnly.items[0]?.order.id).toBe(paidLifetimeOrderId);

      // Filter by date preset = 7d (excludes 10d underpaid, 20d lifetime, 45d failed)
      const last7d = await adminService.getInvoiceManagementOverview(adminActor, {
        telegramUserId: aliceTgId,
        datePreset: '7d',
      });
      const ids7d = new Set(last7d.items.map((item) => item.order.id));
      expect(ids7d.has(paidCreditOrderId)).toBe(true);
      expect(ids7d.has(pendingOrderId)).toBe(true);
      expect(ids7d.has(overpaidCreditOrderId)).toBe(true);
      expect(ids7d.has(cancelledOrderId)).toBe(true);
      expect(ids7d.has(underpaidOrderId)).toBe(false);
      expect(ids7d.has(paidLifetimeOrderId)).toBe(false);
      expect(ids7d.has(failedNoRefOrderId)).toBe(false);

      // Search by internal orderNumber (case-insensitive) & by Heleket UUID
      const byOrderNo = await adminService.searchInvoicesById(
        adminActor,
        paidCreditOrderNumber.toUpperCase(),
      );
      expect(byOrderNo.totalItems).toBe(1);
      expect(byOrderNo.items[0]?.order.id).toBe(paidCreditOrderId);
      expect(byOrderNo.items[0]?.order.providerInvoiceId).toBe(`hlk-p6-${runId}-cr02`);

      const byHeleketUuid = await adminService.searchInvoicesById(
        adminActor,
        `hlk-p6-${runId}-lt01`,
      );
      expect(byHeleketUuid.totalItems).toBe(1);
      expect(byHeleketUuid.items[0]?.order.id).toBe(paidLifetimeOrderId);

      // Pagination check
      const page1 = await adminService.getInvoiceManagementOverview(adminActor, {
        telegramUserId: aliceTgId,
        page: 1,
        pageSize: 3,
      });
      expect(page1.items).toHaveLength(3);
      expect(page1.totalPages).toBe(3);
      expect(page1.hasNextPage).toBe(true);
      expect(page1.hasPreviousPage).toBe(false);
    }, 60_000);

    it('2. Returns complete Invoice Details with wallet transaction and lifetime access transaction links', async () => {
      // Credit purchase invoice details
      const creditDetail = await adminService.getInvoiceDetails(adminActor, paidCreditOrderNumber);
      expect(creditDetail.invoiceId).toBe(paidCreditOrderId);
      expect(creditDetail.orderNumber).toBe(paidCreditOrderNumber);
      expect(creditDetail.user.telegramUserId).toBe(aliceTgId);
      expect(creditDetail.invoiceType).toBe(InvoiceType.CREDIT_PURCHASE);
      expect(creditDetail.purchaseMode).toBe('custom_amount');
      expect(creditDetail.expectedAmountCents).toBe(2_500);
      expect(creditDetail.expectedCredits).toBe(2_500);
      expect(creditDetail.provider).toBe(PaymentProvider.HELEKET);
      expect(creditDetail.heleketReference.providerInvoiceId).toBe(`hlk-p6-${runId}-cr02`);
      expect(creditDetail.actualVerifiedPayment.verified).toBe(true);
      expect(creditDetail.actualVerifiedPayment.paidAmount).toBe('25.00');
      expect(creditDetail.actualVerifiedPayment.paidAmountUsd).toBe('25.00');
      expect(creditDetail.actualVerifiedPayment.txHash).toBe(`0xp6tx_${runId}_cr02`);
      expect(creditDetail.actualVerifiedPayment.paidAt).not.toBeNull();
      expect(creditDetail.walletTransactions).toHaveLength(1);
      expect(creditDetail.walletTransactions[0]?.type).toBe(
        CreditTransactionType.PURCHASED_CREDITS,
      );
      expect(creditDetail.walletTransactions[0]?.amount).toBe(2_500);
      expect(creditDetail.lifetimeAccessTransaction.applicable).toBe(false);
      expect(creditDetail.webhookEvents).toHaveLength(1);
      expect(creditDetail.reconciliationEligibility.canRunExceptionalManualReconciliation).toBe(
        false,
      );

      // Lifetime purchase invoice details
      const ltDetail = await adminService.getInvoiceDetails(adminActor, paidLifetimeOrderId);
      expect(ltDetail.invoiceType).toBe(InvoiceType.LIFETIME_PURCHASE);
      expect(ltDetail.expectedAmountCents).toBe(50_000);
      expect(ltDetail.expectedCredits).toBe(2_000);
      expect(ltDetail.lifetimeAccessTransaction.applicable).toBe(true);
      expect(ltDetail.lifetimeAccessTransaction.activatedByThisInvoice).toBe(true);
      expect(ltDetail.lifetimeAccessTransaction.lifetimeActive).toBe(true);
      expect(ltDetail.lifetimeAccessTransaction.lifetimePaymentOrderId).toBe(paidLifetimeOrderId);
      expect(ltDetail.lifetimeAccessTransaction.lifetimeBonusCreditsGranted).toBe(2_000);
      expect(ltDetail.lifetimeAccessTransaction.bonusCreditTransaction?.type).toBe(
        CreditTransactionType.LIFETIME_BONUS,
      );

      // Unpaid failed invoice with no provider reference
      const failedDetail = await adminService.getInvoiceDetails(adminActor, failedNoRefOrderId);
      expect(failedDetail.actualVerifiedPayment.verified).toBe(false);
      expect(failedDetail.actualVerifiedPayment.paidAt).toBeNull();
      expect(failedDetail.walletTransactions).toHaveLength(0);
      expect(failedDetail.reconciliationEligibility.canRunExceptionalManualReconciliation).toBe(
        false,
      );
      expect(failedDetail.reconciliationEligibility.blockReason).toContain(
        'No traceable Heleket payment reference',
      );
    }, 60_000);

    it('3. Enforces financial protections, blocks duplicate/unverified settlement, and audits exceptional Heleket-verified reconciliation', async () => {
      // Paid invoice is strictly immutable & cannot be reconciled again
      await expect(
        adminService.reconcileInvoiceExceptionally(adminActor, {
          invoiceId: paidCreditOrderId,
          reason: 'Should never re-process an already settled paid invoice',
          confirmed: true,
        }),
      ).rejects.toMatchObject({ code: 'INVOICE_ALREADY_SETTLED' });

      // Confirmation required
      await expect(
        adminService.reconcileInvoiceExceptionally(adminActor, {
          invoiceId: expiredLateOrderId,
          reason: 'Valid documented reason without confirmation',
          confirmed: false,
        }),
      ).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' });

      // Documented reason required
      await expect(
        adminService.reconcileInvoiceExceptionally(adminActor, {
          invoiceId: expiredLateOrderId,
          reason: 'short',
          confirmed: true,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_REASON' });

      // Traceable Heleket reference required
      await expect(
        adminService.reconcileInvoiceExceptionally(adminActor, {
          invoiceId: failedNoRefOrderId,
          reason: 'Attempting reconciliation without provider reference',
          confirmed: true,
        }),
      ).rejects.toMatchObject({ code: 'MISSING_PROVIDER_REFERENCE' });

      // Mismatched Heleket reference rejected
      await expect(
        adminService.reconcileInvoiceExceptionally(adminActor, {
          invoiceId: expiredLateOrderId,
          reason: 'Reference mismatch protection test',
          expectedProviderInvoiceId: 'hlk-wrong-uuid',
          confirmed: true,
        }),
      ).rejects.toMatchObject({ code: 'PROVIDER_REFERENCE_MISMATCH' });

      // Manual reconciliation MUST NOT mark unpaid invoice paid if Heleket says it is unpaid/failed!
      getPaymentInfoMock.mockResolvedValueOnce({
        provider: PaymentProvider.HELEKET,
        providerInvoiceId: `hlk-p6-${runId}-cr09`,
        orderNumber: failedWithRefOrderNumber,
        providerStatus: 'fail',
        normalizedStatus: 'failed',
        amount: '20.00',
        currency: 'USD',
        paymentAmount: null,
        paymentAmountUsd: null,
        paymentCurrency: null,
        network: null,
        txHash: null,
        payerAddress: null,
        additionalData: null,
        expiresAt: null,
        isFinal: true,
      });
      const failedRecon = await adminService.reconcileInvoiceExceptionally(adminActor, {
        invoiceId: failedWithRefOrderId,
        reason: 'Checked Heleket after customer inquiry — verifying unpaid status',
        expectedProviderInvoiceId: `hlk-p6-${runId}-cr09`,
        confirmed: true,
      });
      expect(failedRecon.settlement.status).toBe('updated_non_paid');
      expect(failedRecon.after.status).toBe(PaymentOrderStatus.FAILED);
      expect(failedRecon.after.walletTransactions).toHaveLength(0);

      // Late payment arrives on EXPIRED invoice -> moves to REVIEW_REQUIRED (0 auto credits!)
      // Then authorized admin runs exceptional Heleket-verified reconciliation -> settles atomically ONCE!
      await db.prisma.paymentOrder.update({
        where: { id: expiredLateOrderId },
        data: {
          status: PaymentOrderStatus.REVIEW_REQUIRED,
          requiresReview: true,
          reviewNote: 'Late webhook arrived after invoice expired; awaiting admin reconciliation',
        },
      });

      const bobBefore = await entitlementService.getAccountEntitlement(bobUserId);
      expect(bobBefore.creditBalance).toBe(2_000);

      getPaymentInfoMock.mockResolvedValueOnce({
        provider: PaymentProvider.HELEKET,
        providerInvoiceId: `hlk-p6-${runId}-cr08`,
        orderNumber: expiredLateOrderNumber,
        providerStatus: 'paid',
        normalizedStatus: 'paid',
        amount: '15.00',
        currency: 'USD',
        paymentAmount: '15.00',
        paymentAmountUsd: '15.00',
        paymentCurrency: 'USDT',
        network: 'TRON',
        txHash: `0xp6tx_${runId}_late08`,
        payerAddress: 'TPhase6LatePayer',
        additionalData: JSON.stringify({ userId: bobUserId, telegramUserId: bobTgId }),
        expiresAt: null,
        isFinal: true,
      });

      const docReason = `Verified late on-chain USDT transfer for ticket P6-${runId}`;
      const reconResult = await adminService.reconcileInvoiceExceptionally(adminActor, {
        invoiceId: expiredLateOrderId,
        reason: docReason,
        expectedProviderInvoiceId: `hlk-p6-${runId}-cr08`,
        confirmed: true,
      });

      expect(reconResult.before.status).toBe(PaymentOrderStatus.REVIEW_REQUIRED);
      expect(reconResult.settlement.status).toBe('settled');
      if (reconResult.settlement.status === 'settled') {
        expect(reconResult.settlement.creditsGranted).toBe(1_500);
        expect(reconResult.settlement.creditTransactionId).toBeTruthy();
      }
      expect(reconResult.after.status).toBe(PaymentOrderStatus.PAID);
      expect(reconResult.after.walletTransactions).toHaveLength(1);
      expect(reconResult.after.actualVerifiedPayment.txHash).toBe(`0xp6tx_${runId}_late08`);

      const bobAfter = await entitlementService.getAccountEntitlement(bobUserId);
      expect(bobAfter.creditBalance).toBe(3_500);
      expect(bobAfter.purchasedCreditBalance).toBe(1_500);

      // Duplicate reconciliation attempt MUST be blocked — zero duplicate credits!
      await expect(
        adminService.reconcileInvoiceExceptionally(adminActor, {
          invoiceId: expiredLateOrderId,
          reason: 'Second duplicate reconciliation attempt',
          expectedProviderInvoiceId: `hlk-p6-${runId}-cr08`,
          confirmed: true,
        }),
      ).rejects.toMatchObject({ code: 'INVOICE_ALREADY_SETTLED' });

      const bobAfterDup = await entitlementService.getAccountEntitlement(bobUserId);
      expect(bobAfterDup.creditBalance).toBe(3_500);

      // Verify AdminAuditLog entries persisted in Neon with full traceability & zero password leakage
      const auditRows = await db.prisma.adminAuditLog.findMany({
        where: {
          adminTelegramUserId: ADMIN_TG_ID,
          paymentOrderId: expiredLateOrderId,
        },
        orderBy: { createdAt: 'desc' },
      });
      expect(auditRows.length).toBeGreaterThanOrEqual(1);
      expect(auditRows[0]?.action).toBe(AdminAuditAction.PAYMENT_REVIEWED);
      expect(auditRows[0]?.reason).toBe(docReason);
      expect(auditRows[0]?.targetUserId).toBe(bobUserId);
      expect(auditRows[0]?.targetTelegramUserId).toBe(bobTgId);
      expect(JSON.stringify(auditRows)).not.toContain(TEST_ADMIN_PASSWORD);

      // Confirm invoice details now shows the audit log attached to the invoice!
      const finalDetails = await adminService.getInvoiceDetails(adminActor, expiredLateOrderId);
      expect(finalDetails.auditLogs.length).toBeGreaterThanOrEqual(1);
      expect(finalDetails.reconciliationEligibility.canRunExceptionalManualReconciliation).toBe(
        false,
      );
    }, 60_000);
  },
);
