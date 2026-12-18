import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  computeHeleketSignature,
  createHeleketClient,
  OFFICIAL_HELEKET_WEBHOOK_IP,
} from '../../src/billing/heleket.client.js';
import {
  buildAccountOverviewMessage,
  buildLifetimeAccessOfferMessage,
  buildPaymentOrderStatusMessage,
  buildPaymentRequiredScreenMessage,
  canReopenInvoicePaymentLink,
} from '../../src/bot/messages.js';
import { buildPaymentOrderStatusKeyboard } from '../../src/bot/keyboards/index.js';
import { loadEnv } from '../../src/config/env.js';
import { createDatabaseClient, type DatabaseClient } from '../../src/database/prisma.js';
import {
  AccountAccessState,
  CreditTransactionType,
  DestinationStatus,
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
  createAccessControlService,
  createBillingService,
  createCreditPurchaseCalculatorService,
  createEntitlementService,
  createPaymentReconciliationService,
  type AccessControlService,
  type BillingService,
  type CreditPurchaseCalculatorService,
  type EntitlementService,
  type PaymentReconciliationService,
  type ResolvedBillingConfig,
} from '../../src/services/billing/index.js';
import { AdminAuthorizationError } from '../../src/utils/errors.js';
import { clearRuntimeSecrets } from '../../src/utils/redact.js';

const env = loadEnv();
const runId = randomUUID().slice(0, 8);
const ADMIN_TG_ID = `999700${Math.floor(1000 + Math.random() * 8999)}`;
const TEST_ADMIN_PASSWORD = `Phase7AuditAdmin!_${runId}_StrongPass99`;
const TEST_MERCHANT_ID = '11111111-2222-4333-8444-555555555555';
const TEST_PAYMENT_API_KEY = `heleket_phase7_audit_key_${runId}_secret`;

function signHeleketWebhook(payloadWithoutSign: Record<string, unknown>): string {
  const json = JSON.stringify(payloadWithoutSign).replaceAll('/', '\\/');
  const sign = computeHeleketSignature(json, TEST_PAYMENT_API_KEY);
  return JSON.stringify({ ...payloadWithoutSign, sign });
}

describe.skipIf(!env.DATABASE_URL)(
  'Phase 7 Complete Invoice & Payment System Audit (Live Neon PostgreSQL)',
  () => {
    let db: DatabaseClient;
    let entitlementService: EntitlementService;
    let accessControlService: AccessControlService;
    let calculatorService: CreditPurchaseCalculatorService;
    let billingService: BillingService;
    let reconciliationService: PaymentReconciliationService;
    let adminAuthService: AdminAuthService;
    let adminService: AdminService;
    let originalBillingConfig: ResolvedBillingConfig | undefined;

    let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
    const notifications: Array<{ readonly telegramUserId: string; readonly text: string }> = [];
    const createdUserIds: string[] = [];
    const createdOrderIds: string[] = [];
    let adminActor: AdminActorInput;

    const createTestUser = async (suffix: string) => {
      const tgId = `887${Math.floor(1000000 + Math.random() * 8999999)}`;
      const user = await db.prisma.user.create({
        data: {
          telegramUserId: tgId,
          username: `p7_audit_${suffix}_${runId}`,
          firstName: `Phase7_${suffix}`,
          status: UserStatus.ACTIVE,
        },
      });
      createdUserIds.push(user.id);
      return user;
    };

    beforeAll(async () => {
      const logger = pino({ level: 'silent' });
      db = createDatabaseClient(env.DATABASE_URL, logger);
      await db.ping();

      entitlementService = createEntitlementService({
        prisma: db.prisma,
        logger,
      });
      originalBillingConfig = await entitlementService.getBillingConfig();

      accessControlService = createAccessControlService({
        entitlementService,
        logger,
      });
      calculatorService = createCreditPurchaseCalculatorService({
        entitlementService,
      });

      fetchMock = vi.fn<typeof fetch>();
      const heleketClient = createHeleketClient({
        merchantId: TEST_MERCHANT_ID,
        paymentApiKey: TEST_PAYMENT_API_KEY,
        allowedWebhookIps: [OFFICIAL_HELEKET_WEBHOOK_IP],
        defaultCallbackUrl: 'https://bot.example.com/payments/heleket/webhook',
        fetchImpl: fetchMock,
        logger,
      });

      billingService = createBillingService({
        prisma: db.prisma,
        entitlementService,
        heleketClient,
        creditPurchaseCalculatorService: calculatorService,
        notifyUser: (telegramUserId, text) => {
          notifications.push({ telegramUserId, text });
          return Promise.resolve();
        },
        logger,
      });

      reconciliationService = createPaymentReconciliationService({
        prisma: db.prisma,
        billingService,
        paymentProvider: heleketClient,
        enabled: false,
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
        if (originalBillingConfig) {
          await db.prisma.billingConfig.upsert({
            where: { id: 'default' },
            create: {
              id: 'default',
              lifetimePriceCents: originalBillingConfig.lifetimePriceCents,
              lifetimeCurrency: originalBillingConfig.lifetimeCurrency,
              lifetimeBonusCredits: originalBillingConfig.lifetimeBonusCredits,
              creditsPerDelivery: originalBillingConfig.creditsPerDelivery,
              creditsPerUsd: originalBillingConfig.creditsPerUsd,
              minCreditPurchaseCredits: originalBillingConfig.minCreditPurchaseCredits,
              minCreditPurchaseCents: originalBillingConfig.minCreditPurchaseCents,
              maxCreditPurchaseCents: originalBillingConfig.maxCreditPurchaseCents ?? null,
            },
            update: {
              lifetimePriceCents: originalBillingConfig.lifetimePriceCents,
              lifetimeCurrency: originalBillingConfig.lifetimeCurrency,
              lifetimeBonusCredits: originalBillingConfig.lifetimeBonusCredits,
              creditsPerDelivery: originalBillingConfig.creditsPerDelivery,
              creditsPerUsd: originalBillingConfig.creditsPerUsd,
              minCreditPurchaseCredits: originalBillingConfig.minCreditPurchaseCredits,
              minCreditPurchaseCents: originalBillingConfig.minCreditPurchaseCents,
              maxCreditPurchaseCents: originalBillingConfig.maxCreditPurchaseCents ?? null,
            },
          });
        }
        await db.prisma.adminAuditLog.deleteMany({
          where: { adminTelegramUserId: ADMIN_TG_ID },
        });
        if (createdOrderIds.length > 0) {
          await db.prisma.paymentWebhookEvent.deleteMany({
            where: { paymentOrderId: { in: createdOrderIds } },
          });
        }
        if (createdUserIds.length > 0) {
          await db.prisma.user.deleteMany({
            where: { id: { in: createdUserIds } },
          });
        }
      } finally {
        clearRuntimeSecrets();
        await db.disconnect();
      }
    }, 60_000);

    it('1. Verifies exact purchase calculations, strict $500 lifetime vs $500 credit separation, pending-invoice value retention, and expired link suppression', async () => {
      // Exact conversion audit table
      const expectedTable: ReadonlyArray<readonly [string, number, number]> = [
        ['10', 1_000, 1_000],
        ['15', 1_500, 1_500],
        ['25', 2_500, 2_500],
        ['50', 5_000, 5_000],
        ['100', 10_000, 10_000],
        ['500', 50_000, 50_000],
      ];

      for (const [rawAmount, expectedCents, expectedCredits] of expectedTable) {
        const quote = await calculatorService.quoteCustomCreditPurchase({ rawAmount });
        expect(quote.ok).toBe(true);
        if (quote.ok) {
          expect(quote.purchaseType).toBe(InvoiceType.CREDIT_PURCHASE);
          expect(quote.activatesLifetimeAccess).toBe(false);
          expect(quote.amountCents).toBe(expectedCents);
          expect(quote.credits).toBe(expectedCredits);
        }
      }

      // $500 lifetime purchase quote MUST remain strictly distinct from $500 credit purchase
      const lifetimeQuote = await calculatorService.quoteLifetimePurchase();
      expect(lifetimeQuote.purchaseType).toBe(InvoiceType.LIFETIME_PURCHASE);
      expect(lifetimeQuote.paymentOrderKind).toBe(PaymentOrderKind.LIFETIME_ACCESS);
      expect(lifetimeQuote.activatesLifetimeAccess).toBe(true);
      expect(lifetimeQuote.amountCents).toBe(50_000);
      expect(lifetimeQuote.complimentaryCredits).toBe(2_000);

      // End-to-end journey for User A:
      // 1) Starts PAYMENT_REQUIRED -> blocked from bot features & credit purchases
      const userA = await createTestUser('userA');
      const userB = await createTestUser('userB');
      const accessBefore = await accessControlService.evaluateBotAccess(userA.id);
      expect(accessBefore.allowed).toBe(false);
      expect(accessBefore.accessState).toBe(AccountAccessState.PAYMENT_REQUIRED);

      const blockedCreditInit = await billingService.initiateCustomCreditPurchase(userA.id, {
        rawAmount: '25',
      });
      expect(blockedCreditInit.ok).toBe(false);
      if (!blockedCreditInit.ok) {
        expect(blockedCreditInit.reason).toBe('PAYMENT_REQUIRED');
      }

      // 2) Creates $500 lifetime invoice -> BEFORE payment, pending invoice retains original $500 / 2,000 even if admin later changes lifetime price!
      let invoiceSeq = 0;
      fetchMock.mockImplementation((url, init) => {
        const path = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
        const rawBody = typeof init?.body === 'string' ? init.body : '{}';
        const body = JSON.parse(rawBody) as Record<string, unknown>;
        if (path.endsWith('/v1/payment')) {
          invoiceSeq += 1;
          const uuid = `hlk-p7-${runId}-${invoiceSeq}`;
          return Promise.resolve(
            new Response(
              JSON.stringify({
                state: 0,
                result: {
                  uuid,
                  order_id: body['order_id'],
                  url: `https://pay.heleket.com/pay/${uuid}`,
                  amount: body['amount'],
                  currency: body['currency'],
                  payment_status: 'check',
                  expired_at: Math.floor(Date.now() / 1_000) + 3_600,
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ state: 1, message: 'Unexpected call' }), { status: 400 }),
        );
      });

      const ltInit = await billingService.initiateLifetimePurchase(userA.id);
      expect(ltInit.ok).toBe(true);
      if (!ltInit.ok) return;
      createdOrderIds.push(ltInit.order.id);
      expect(ltInit.order.invoiceType).toBe(InvoiceType.LIFETIME_PURCHASE);
      expect(ltInit.order.amountCents).toBe(50_000);
      expect(ltInit.order.creditsToGrant).toBe(2_000);

      // Invoice ownership enforced: User B CANNOT read User A's invoice!
      expect(await billingService.getOrderForUser(userB.id, ltInit.order.id)).toBeNull();
      expect(await billingService.getOrderForUser(userA.id, ltInit.order.id)).not.toBeNull();

      // Admin changes lifetime price to $650 while User A's $500 invoice is pending
      await adminService.updateLifetimePrice(adminActor, {
        lifetimePriceCents: 65_000,
        reason: `Phase 7 pending-invoice immutability check ${runId}`,
        ownerConfirmed: true,
      });

      // Forged webhook signature MUST be rejected with 0 entitlement change
      const forgedBody = JSON.stringify({
        type: 'payment',
        uuid: ltInit.order.providerInvoiceId,
        order_id: ltInit.order.orderNumber,
        status: 'paid',
        amount: '500.00',
        currency: 'USD',
        payment_amount: '500.00',
        payment_amount_usd: '500.00',
        is_final: true,
        sign: '0'.repeat(32),
      });
      const forgedRes = await billingService.processVerifiedHeleketWebhook(forgedBody, {
        sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
      });
      expect(forgedRes.status).toBe('rejected');
      expect((await entitlementService.getAccountEntitlement(userA.id)).accessState).toBe(
        AccountAccessState.PAYMENT_REQUIRED,
      );

      // Verified Heleket paid webhook at the ORIGINAL agreed $500.00 settles cleanly!
      const ltPaidBody = signHeleketWebhook({
        type: 'payment',
        uuid: ltInit.order.providerInvoiceId,
        order_id: ltInit.order.orderNumber,
        status: 'paid',
        amount: '500.00',
        currency: 'USD',
        payment_amount: '500.00',
        payment_amount_usd: '500.00',
        payer_currency: 'USDT',
        network: 'tron',
        txid: `0xp7_lt_${runId}`,
        additional_data: JSON.stringify({
          userId: userA.id,
          telegramUserId: userA.telegramUserId,
          kind: 'LIFETIME_ACCESS',
          invoiceType: 'LIFETIME_PURCHASE',
        }),
        is_final: true,
      });
      const ltSettled = await billingService.processVerifiedHeleketWebhook(ltPaidBody, {
        sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
      });
      expect(ltSettled.status).toBe('settled');
      if (ltSettled.status === 'settled') {
        expect(ltSettled.lifetimeActivated).toBe(true);
        expect(ltSettled.creditsGranted).toBe(2_000);
      }

      // Restore lifetime price back to $500.00
      await adminService.updateLifetimePrice(adminActor, {
        lifetimePriceCents: 50_000,
        reason: `Restore $500 lifetime price after audit ${runId}`,
        ownerConfirmed: true,
      });

      // Duplicate webhook MUST NOT double-grant lifetime bonus credits or re-activate
      const ltDup = await billingService.processVerifiedHeleketWebhook(ltPaidBody, {
        sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
      });
      expect(ltDup.status).toBe('duplicate_ignored');

      // 3) Now User A purchases $500 custom credits -> MUST award 50,000 PURCHASED credits (NOT 2,000!)
      const cr500Init = await billingService.initiateCustomCreditPurchase(userA.id, {
        rawAmount: '500',
      });
      expect(cr500Init.ok).toBe(true);
      if (!cr500Init.ok) return;
      createdOrderIds.push(cr500Init.order.id);
      expect(cr500Init.order.invoiceType).toBe(InvoiceType.CREDIT_PURCHASE);
      expect(cr500Init.order.amountCents).toBe(50_000);
      expect(cr500Init.order.creditsToGrant).toBe(50_000);

      // Delayed webhook recovery via documented Heleket POST /v1/payment/info reconciliation
      fetchMock.mockImplementationOnce(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              state: 0,
              result: {
                uuid: cr500Init.order.providerInvoiceId,
                order_id: cr500Init.order.orderNumber,
                payment_status: 'paid',
                amount: '500.00',
                currency: 'USD',
                payment_amount: '500.00',
                payment_amount_usd: '500.00',
                payer_currency: 'USDT',
                network: 'tron',
                txid: `0xp7_cr500_${runId}`,
                additional_data: JSON.stringify({
                  userId: userA.id,
                  telegramUserId: userA.telegramUserId,
                  kind: 'CREDIT_PACK',
                  invoiceType: 'CREDIT_PURCHASE',
                  mode: 'custom',
                }),
                is_final: true,
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        ),
      );
      const reconRes = await reconciliationService.reconcileOrder(cr500Init.order.orderNumber);
      expect(reconRes.status).toBe('settled');
      if (reconRes.status === 'settled') {
        expect(reconRes.lifetimeActivated).toBe(false);
        expect(reconRes.creditsGranted).toBe(50_000);
      }

      // Verify wallet balance === exact sum of CreditTransaction ledger entries (2,000 bonus + 50,000 purchased = 52,000)
      const snapAfter = await entitlementService.getAccountEntitlement(userA.id);
      expect(snapAfter.accessState).toBe(AccountAccessState.LIFETIME_ACTIVE);
      expect(snapAfter.complimentaryCreditBalance).toBe(2_000);
      expect(snapAfter.purchasedCreditBalance).toBe(50_000);
      expect(snapAfter.creditBalance).toBe(52_000);

      const txs = await db.prisma.creditTransaction.findMany({ where: { userId: userA.id } });
      const ledgerSum = txs.reduce((sum, tx) => sum + tx.amount, 0);
      expect(ledgerSum).toBe(snapAfter.creditBalance);
      expect(txs.filter((tx) => tx.type === CreditTransactionType.LIFETIME_BONUS)).toHaveLength(1);
      expect(txs.filter((tx) => tx.type === CreditTransactionType.PURCHASED_CREDITS)).toHaveLength(
        1,
      );

      // User received notifications for both verified payments
      expect(
        notifications.some(
          (n) =>
            n.telegramUserId === userA.telegramUserId &&
            n.text.includes('Lifetime Access Activated'),
        ),
      ).toBe(true);
      expect(
        notifications.some(
          (n) =>
            n.telegramUserId === userA.telegramUserId &&
            n.text.includes('Credit Purchase Confirmed'),
        ),
      ).toBe(true);

      // 4) Expired invoice link suppression across ALL user-facing views + getPendingOrdersForUser!
      const expiredPast = new Date(Date.now() - 60_000);
      const expiredOrder = await db.prisma.paymentOrder.create({
        data: {
          orderNumber: `ord_cr_p7exp_${runId}`,
          userId: userA.id,
          telegramUserId: userA.telegramUserId,
          kind: PaymentOrderKind.CREDIT_PACK,
          invoiceType: InvoiceType.CREDIT_PURCHASE,
          provider: PaymentProvider.HELEKET,
          amountCents: 2_500,
          currency: 'USD',
          creditsToGrant: 2_500,
          status: PaymentOrderStatus.AWAITING_PAYMENT, // Even BEFORE background sweep marks EXPIRED!
          providerInvoiceId: `hlk-p7-exp-${runId}`,
          paymentUrl: `https://pay.heleket.com/pay/hlk-p7-exp-${runId}`,
          expiresAt: expiredPast,
        },
      });
      createdOrderIds.push(expiredOrder.id);

      // getPendingOrdersForUser excludes already-expired orders
      const activePending = await billingService.getPendingOrdersForUser(userA.id);
      expect(activePending.some((o) => o.id === expiredOrder.id)).toBe(false);

      // Even if passed directly to UI builders, expired invoice NEVER renders an invalid payment URL!
      expect(canReopenInvoicePaymentLink(expiredOrder)).toBe(false);
      expect(buildAccountOverviewMessage(snapAfter, [expiredOrder])).not.toContain(
        `hlk-p7-exp-${runId}`,
      );
      expect(buildPaymentRequiredScreenMessage(snapAfter, [expiredOrder])).not.toContain(
        `hlk-p7-exp-${runId}`,
      );
      expect(buildLifetimeAccessOfferMessage(snapAfter, [expiredOrder])).not.toContain(
        `hlk-p7-exp-${runId}`,
      );
      expect(buildPaymentOrderStatusMessage(expiredOrder)).toContain('expired');
      const detailKbJson = JSON.stringify(
        buildPaymentOrderStatusKeyboard(expiredOrder.id, {
          paymentUrl: null,
          isExpired: true,
          invoiceType: expiredOrder.invoiceType,
          accessState: snapAfter.accessState,
        }),
      );
      expect(detailKbJson).not.toContain('Pay with Heleket');
      expect(detailKbJson).toContain('Create New Invoice');

      // 5) Admin invoice overview & strict revenue separation for User A
      await expect(
        adminService.getInvoiceManagementOverview({
          telegramUserId: userB.telegramUserId,
          chatType: 'private',
        }),
      ).rejects.toBeInstanceOf(AdminAuthorizationError);

      const adminView = await adminService.getInvoiceManagementOverview(adminActor, {
        telegramUserId: userA.telegramUserId,
      });
      expect(adminView.summary.verifiedRevenue.lifetimePurchaseRevenueCents).toBe(50_000);
      expect(adminView.summary.verifiedRevenue.creditPurchaseRevenueCents).toBe(50_000);
      expect(adminView.summary.verifiedRevenue.totalVerifiedRevenueCents).toBe(100_000);
      expect(adminView.summary.nonRevenueAmounts.pendingAmountCents).toBe(2_500);
    }, 60_000);

    it('2. Verifies access control priority, exemptions, suspensions, zero-credit blocking, and all-or-nothing multi-destination credit enforcement', async () => {
      const user = await createTestUser('credits');

      // Seed 3 active destinations for user
      const destinations = await Promise.all(
        [1, 2, 3].map((idx) =>
          db.prisma.destination.create({
            data: {
              userId: user.id,
              telegramChannelId: `-10077${idx}${Math.floor(1000000 + Math.random() * 8999999)}`,
              title: `Phase7 Dest ${idx}`,
              targetLanguage: idx === 1 ? 'es' : idx === 2 ? 'fr' : 'de',
              status: DestinationStatus.ACTIVE,
              botCanPost: true,
              lastVerifiedAt: new Date(),
            },
          }),
        ),
      );

      // Activate lifetime with ONLY 2 credits (less than 3 destinations!)
      await db.prisma.userEntitlement.create({
        data: {
          userId: user.id,
          accessState: AccountAccessState.LIFETIME_ACTIVE,
          lifetimeActive: true,
          lifetimePurchasedAt: new Date(),
          creditBalance: 2,
          complimentaryCreditBalance: 2,
        },
      });

      // Insufficient credits for 3 destinations -> all-or-nothing batch reservation MUST block ALL 3 (no partial distribution!)
      const batchBlocked = await entitlementService.reserveBatchDeliveryCredits({
        userId: user.id,
        deliveryIds: destinations.map((d) => `del_p7_blocked_${d.id}`),
      });
      expect(batchBlocked.ok).toBe(false);
      if (!batchBlocked.ok) {
        expect(batchBlocked.reason).toBe('INSUFFICIENT_CREDITS');
      }
      expect((await entitlementService.getAccountEntitlement(user.id)).reservedCreditBalance).toBe(
        0,
      );

      // Grant 1 more credit via admin (total 3) -> batch reservation for all 3 succeeds atomically!
      await adminService.grantCredits(adminActor, {
        targetUserId: user.id,
        credits: 1,
        reason: `Phase 7 audit top-up ${runId}`,
      });

      const delIds = destinations.map((d) => `del_p7_ok_${d.id}`);
      const batchOk = await entitlementService.reserveBatchDeliveryCredits({
        userId: user.id,
        deliveryIds: delIds,
      });
      expect(batchOk.ok).toBe(true);
      expect((await entitlementService.getAccountEntitlement(user.id)).reservedCreditBalance).toBe(
        3,
      );
      expect((await entitlementService.getAccountEntitlement(user.id)).availableCreditBalance).toBe(
        0,
      );

      // Capture 2 deliveries, release 1 failed delivery -> final balance = 1, reserved = 0!
      const cap1 = await entitlementService.consumeDeliveryCredits({
        userId: user.id,
        deliveryId: delIds[0] ?? 'd1',
      });
      const cap2 = await entitlementService.consumeDeliveryCredits({
        userId: user.id,
        deliveryId: delIds[1] ?? 'd2',
      });
      const rel3 = await entitlementService.releaseDeliveryCreditReservation({
        userId: user.id,
        deliveryId: delIds[2] ?? 'd3',
        reason: 'Simulated Telegram failure',
      });
      expect(cap1.ok).toBe(true);
      expect(cap2.ok).toBe(true);
      expect(rel3.released).toBe(true);

      const postSettle = await entitlementService.getAccountEntitlement(user.id);
      expect(postSettle.creditBalance).toBe(1);
      expect(postSettle.reservedCreditBalance).toBe(0);

      // Spend last credit -> 0 credits blocks distribution!
      await entitlementService.reserveDeliveryCredit({
        userId: user.id,
        deliveryId: `del_p7_last_${runId}`,
      });
      await entitlementService.consumeDeliveryCredits({
        userId: user.id,
        deliveryId: `del_p7_last_${runId}`,
      });
      const zeroElig = await accessControlService.checkDistributionAccess({
        userId: user.id,
        requiredCredits: 1,
      });
      expect(zeroElig.eligible).toBe(false);
      if (!zeroElig.eligible) {
        expect(zeroElig.reason).toBe('INSUFFICIENT_CREDITS');
      }

      // Admin exemption enables distribution even at 0 credits!
      await adminService.addExemption(adminActor, {
        targetUserId: user.id,
        reason: `Phase 7 exemption audit ${runId}`,
      });
      const exemptElig = await accessControlService.checkDistributionAccess({
        userId: user.id,
        requiredCredits: 5,
      });
      expect(exemptElig.eligible).toBe(true);
      expect(exemptElig.accessState).toBe(AccountAccessState.EXEMPT);

      // Suspension overrides BOTH lifetime AND exemption!
      await adminService.suspendUser(adminActor, {
        targetUserId: user.id,
        reason: `Phase 7 suspension override audit ${runId}`,
      });
      const suspDecision = await accessControlService.evaluateBotAccess(user.id);
      expect(suspDecision.allowed).toBe(false);
      expect(suspDecision.accessState).toBe(AccountAccessState.SUSPENDED);
    }, 60_000);
  },
);
