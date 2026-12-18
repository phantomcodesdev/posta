import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/config/env.js';
import { createDatabaseClient, type DatabaseClient } from '../../src/database/prisma.js';
import {
  AccountAccessState,
  PaymentOrderStatus,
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
  CREDIT_PACKS,
  OFFICIAL_HELEKET_WEBHOOK_IP,
  computeHeleketSignature,
  createBillingService,
  createEntitlementService,
  createHeleketClient,
  createPaymentReconciliationService,
  type BillingService,
  type EntitlementService,
  type HeleketClient,
  type PaymentReconciliationService,
} from '../../src/services/billing/index.js';
import { AdminAuthorizationError } from '../../src/utils/errors.js';
import { clearRuntimeSecrets } from '../../src/utils/redact.js';

const env = loadEnv();
const runId = randomUUID().slice(0, 8);
const TEST_MERCHANT_ID = '22222222-3333-4444-5555-666666666666';
const TEST_API_KEY = `heleket_phase5_test_key_${runId}`;
const ADMIN_TG_ID = `999500${Math.floor(1000 + Math.random() * 8999)}`;
const ADMIN_PASSWORD = `Phase5AdminPass!_${runId}_Secure99`;

interface MockInvoiceRecord {
  uuid: string;
  order_id: string;
  amount: string;
  currency: string;
  status: string;
  payment_amount: string | null;
  payment_amount_usd: string | null;
  payer_currency: string | null;
  network: string | null;
  txid: string | null;
  additional_data: string | null;
  expired_at: number;
  is_final: boolean;
}

describe.skipIf(!env.DATABASE_URL)(
  'Phase 5: Complete Heleket Payments, States, Security, Reconciliation & Admin Views (Live Neon PostgreSQL)',
  () => {
    let db: DatabaseClient;
    let entitlementService: EntitlementService;
    let heleketClient: HeleketClient;
    let billingService: BillingService;
    let reconciliationService: PaymentReconciliationService;
    let adminAuthService: AdminAuthService;
    let adminService: AdminService;
    let adminActor: AdminActorInput;

    const createdUserIds: string[] = [];
    const createdInvoicesByOrder = new Map<string, MockInvoiceRecord>();
    const notifications: Array<{ readonly telegramUserId: string; readonly message: string }> = [];
    let invoiceSeq = 1;

    const signWebhook = (payload: Record<string, unknown>, key = TEST_API_KEY): string => {
      const phpJson = JSON.stringify(payload).replaceAll('/', '\\/');
      const sign = computeHeleketSignature(phpJson, key);
      return `${phpJson.slice(0, -1)},"sign":"${sign}"}`;
    };

    const createTestUser = async (suffix: string) => {
      const tgId = `775${Math.floor(100_000_000 + Math.random() * 899_999_999)}`;
      const user = await db.prisma.user.create({
        data: {
          telegramUserId: tgId,
          username: `p5_${suffix}_${runId}`,
          firstName: `Phase5 ${suffix}`,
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

      entitlementService = createEntitlementService({ prisma: db.prisma, logger });
      await entitlementService.ensureDefaultCreditPackages();

      const mockFetch: typeof fetch = (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const rawBody = typeof init?.body === 'string' ? init.body : '{}';
        const body = JSON.parse(rawBody) as Record<string, unknown>;

        if (url.endsWith('/v1/payment')) {
          const orderId = String(body['order_id']);
          const uuid = `hk_p5_${runId}_${invoiceSeq++}`;
          const lifetime = Number(body['lifetime'] ?? 3600);
          const rec: MockInvoiceRecord = {
            uuid,
            order_id: orderId,
            amount: String(body['amount']),
            currency: String(body['currency']),
            status: 'check',
            payment_amount: null,
            payment_amount_usd: null,
            payer_currency: null,
            network: null,
            txid: null,
            additional_data:
              typeof body['additional_data'] === 'string' ? body['additional_data'] : null,
            expired_at: Math.floor(Date.now() / 1000) + lifetime,
            is_final: false,
          };
          createdInvoicesByOrder.set(orderId, rec);
          return Promise.resolve(
            new Response(
              JSON.stringify({
                state: 0,
                result: {
                  uuid: rec.uuid,
                  order_id: rec.order_id,
                  url: `https://new-pay.heleket.hk/pay/${rec.uuid}`,
                  payment_status: rec.status,
                  status: rec.status,
                  network: rec.network,
                  payer_currency: rec.payer_currency,
                  expired_at: rec.expired_at,
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          );
        }

        if (url.endsWith('/v1/payment/info')) {
          const orderId = typeof body['order_id'] === 'string' ? body['order_id'] : undefined;
          const uuid = typeof body['uuid'] === 'string' ? body['uuid'] : undefined;
          const found = orderId
            ? createdInvoicesByOrder.get(orderId)
            : [...createdInvoicesByOrder.values()].find((item) => item.uuid === uuid);
          if (!found) {
            return Promise.resolve(
              new Response(JSON.stringify({ state: 1, message: 'Payment not found' }), {
                status: 404,
                headers: { 'content-type': 'application/json' },
              }),
            );
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({
                state: 0,
                result: {
                  uuid: found.uuid,
                  order_id: found.order_id,
                  payment_status: found.status,
                  status: found.status,
                  amount: found.amount,
                  currency: found.currency,
                  payment_amount: found.payment_amount,
                  payment_amount_usd: found.payment_amount_usd,
                  payer_currency: found.payer_currency,
                  network: found.network,
                  txid: found.txid,
                  additional_data: found.additional_data,
                  expired_at: found.expired_at,
                  is_final: found.is_final,
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          );
        }

        return Promise.resolve(
          new Response(JSON.stringify({ state: 0, result: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      };

      heleketClient = createHeleketClient({
        merchantId: TEST_MERCHANT_ID,
        paymentApiKey: TEST_API_KEY,
        allowedWebhookIps: [OFFICIAL_HELEKET_WEBHOOK_IP],
        fetchImpl: mockFetch,
        logger,
      });

      billingService = createBillingService({
        prisma: db.prisma,
        entitlementService,
        heleketClient,
        notifyUser: (telegramUserId, message) => {
          notifications.push({ telegramUserId, message });
          return Promise.resolve();
        },
        logger,
      });

      reconciliationService = createPaymentReconciliationService({
        prisma: db.prisma,
        billingService,
        paymentProvider: heleketClient,
        logger,
        enabled: true,
        batchSize: 50,
        requestDelayMs: 0,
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
      const login = await adminAuthService.authenticate({
        telegramUserId: ADMIN_TG_ID,
        chatType: 'private',
        password: ADMIN_PASSWORD,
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
          const orders = await db.prisma.paymentOrder.findMany({
            where: { userId: { in: createdUserIds } },
            select: { id: true },
          });
          const orderIds = orders.map((o) => o.id);
          if (orderIds.length > 0) {
            await db.prisma.paymentWebhookEvent.deleteMany({
              where: { paymentOrderId: { in: orderIds } },
            });
          }
          await db.prisma.user.deleteMany({
            where: { id: { in: createdUserIds } },
          });
        }
      } finally {
        clearRuntimeSecrets();
        await db.disconnect();
      }
    }, 60_000);

    it('completes $500 lifetime purchase with exact 2,000 bonus credits, blocks repeat lifetime purchase, purchases ALL 6 credit packages, and paginates payment history', async () => {
      const user = await createTestUser('fullflow');

      // 1. Initiate $500 lifetime purchase
      const ltInit = await billingService.initiateLifetimePurchase(user.id);
      expect(ltInit.ok).toBe(true);
      if (!ltInit.ok) return;
      expect(ltInit.order.amountCents).toBe(50_000);
      expect(ltInit.order.creditsToGrant).toBe(2_000);
      expect(ltInit.order.telegramUserId).toBe(user.telegramUserId);

      // Before verification: still PAYMENT_REQUIRED and 0 credits!
      const beforeSnap = await entitlementService.getAccountEntitlement(user.id);
      expect(beforeSnap.accessState).toBe(AccountAccessState.PAYMENT_REQUIRED);
      expect(beforeSnap.creditBalance).toBe(0);

      // Pending order visible to user
      const pending = await billingService.getPendingOrdersForUser(user.id);
      expect(pending.some((o) => o.id === ltInit.order.id)).toBe(true);

      // Verified Heleket paid webhook settles lifetime + exact 2,000 bonus credits
      const ltWebhook = signWebhook({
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
        txid: `tx_lt_${runId}`,
        additional_data: JSON.stringify({
          userId: user.id,
          telegramUserId: user.telegramUserId,
          kind: 'LIFETIME_ACCESS',
        }),
        is_final: true,
      });

      const settled = await billingService.processVerifiedHeleketWebhook(ltWebhook, {
        sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
      });
      expect(settled.status).toBe('settled');
      if (settled.status === 'settled') {
        expect(settled.lifetimeActivated).toBe(true);
        expect(settled.creditsGranted).toBe(2_000);
        expect(settled.orderStatus).toBe(PaymentOrderStatus.PAID);
      }

      // Duplicate webhook ignored — zero duplicate credit grant!
      const dup = await billingService.processVerifiedHeleketWebhook(ltWebhook, {
        sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
      });
      expect(dup.status).toBe('duplicate_ignored');

      // Already-lifetime user cannot buy lifetime again!
      const secondLt = await billingService.initiateLifetimePurchase(user.id);
      expect(secondLt.ok).toBe(false);
      if (!secondLt.ok) {
        expect(secondLt.reason).toBe('ALREADY_LIFETIME_ACTIVE');
      }

      // 2. Purchase EVERY SINGLE ONE of the 6 configured packages ($10/1,000 through $1,000/100,000)!
      let expectedPurchasedTotal = 0;
      for (const pack of CREDIT_PACKS) {
        const init = await billingService.initiateCreditPackPurchase(user.id, pack.id);
        expect(init.ok).toBe(true);
        if (!init.ok) continue;
        expect(init.order.amountCents).toBe(pack.amountCents);
        expect(init.order.creditsToGrant).toBe(pack.credits);

        const packWebhook = signWebhook({
          type: 'payment',
          uuid: init.order.providerInvoiceId,
          order_id: init.order.orderNumber,
          status: 'paid',
          amount: (pack.amountCents / 100).toFixed(2),
          currency: 'USD',
          payment_amount: (pack.amountCents / 100).toFixed(2),
          payment_amount_usd: (pack.amountCents / 100).toFixed(2),
          payer_currency: 'USDC',
          network: 'polygon',
          txid: `tx_${pack.id}_${runId}`,
          additional_data: JSON.stringify({
            userId: user.id,
            telegramUserId: user.telegramUserId,
            kind: 'CREDIT_PACK',
            packId: pack.id,
          }),
          is_final: true,
        });

        const res = await billingService.processVerifiedHeleketWebhook(packWebhook, {
          sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
        });
        expect(res.status).toBe('settled');
        if (res.status === 'settled') {
          expect(res.creditsGranted).toBe(pack.credits);
        }
        expectedPurchasedTotal += pack.credits;
      }

      // Total expected: 2,000 bonus + (1,000 + 5,000 + 10,000 + 20,000 + 50,000 + 100,000 = 186,000) = 188,000
      expect(expectedPurchasedTotal).toBe(186_000);
      const afterSnap = await entitlementService.getAccountEntitlement(user.id);
      expect(afterSnap.complimentaryCreditBalance).toBe(2_000);
      expect(afterSnap.purchasedCreditBalance).toBe(186_000);
      expect(afterSnap.creditBalance).toBe(188_000);

      // 3. Paginated Payment History across 7 total orders (pageSize = 3 -> 3 pages)
      const page1 = await billingService.getPaymentHistoryPage(user.id, { page: 1, pageSize: 3 });
      expect(page1.totalItems).toBe(7);
      expect(page1.totalPages).toBe(3);
      expect(page1.items).toHaveLength(3);
      expect(page1.hasPreviousPage).toBe(false);
      expect(page1.hasNextPage).toBe(true);
      expect(page1.items[0]?.providerNetwork).toBe('polygon');
      expect(page1.items[0]?.paidAt).not.toBeNull();
      expect(page1.items[0]?.lastWebhookEventRef).toMatch(/^hk_evt_/);

      const page3 = await billingService.getPaymentHistoryPage(user.id, { page: 3, pageSize: 3 });
      expect(page3.items).toHaveLength(1);
      expect(page3.hasPreviousPage).toBe(true);
      expect(page3.hasNextPage).toBe(false);
    }, 90_000);

    it('rejects invalid signatures, wrong amounts, wrong order IDs, wrong users, and safely handles underpaid, overpaid, expired, failed, AML locked, exempt users, and concurrent notifications', async () => {
      const userSec = await createTestUser('sec');
      const otherUser = await createTestUser('other');
      const exemptUser = await createTestUser('exempt');
      const concurrentUser = await createTestUser('conc');

      // Exempt user cannot create unnecessary invoices!
      await adminService.addExemption(adminActor, {
        targetUserId: exemptUser.id,
        reason: `Phase 5 exempt check ${runId}`,
      });
      const exemptLt = await billingService.initiateLifetimePurchase(exemptUser.id);
      expect(exemptLt.ok).toBe(false);
      if (!exemptLt.ok) expect(exemptLt.reason).toBe('ALREADY_EXEMPT');
      const exemptCr = await billingService.initiateCreditPackPurchase(exemptUser.id, 'pack_1000');
      expect(exemptCr.ok).toBe(false);
      if (!exemptCr.ok) expect(exemptCr.reason).toBe('ALREADY_EXEMPT');
      expect(await billingService.listPaymentHistory(exemptUser.id)).toHaveLength(0);

      // Create lifetime order for security tests
      const init = await billingService.initiateLifetimePurchase(userSec.id);
      expect(init.ok).toBe(true);
      if (!init.ok) return;

      // Invalid signature rejected
      const badSigWebhook = signWebhook(
        {
          type: 'payment',
          uuid: init.order.providerInvoiceId,
          order_id: init.order.orderNumber,
          status: 'paid',
          amount: '500.00',
          currency: 'USD',
          is_final: true,
        },
        'wrong_api_key',
      );
      const badSigRes = await billingService.processVerifiedHeleketWebhook(badSigWebhook, {
        sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
      });
      expect(badSigRes).toMatchObject({ status: 'rejected', reason: 'INVALID_SIGNATURE' });

      // Wrong order ID rejected
      const wrongOrderWebhook = signWebhook({
        type: 'payment',
        uuid: 'hk_unknown_uuid',
        order_id: 'ord_lt_does_not_exist',
        status: 'paid',
        amount: '500.00',
        currency: 'USD',
        is_final: true,
      });
      const wrongOrderRes = await billingService.processVerifiedHeleketWebhook(wrongOrderWebhook, {
        sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
      });
      expect(wrongOrderRes).toMatchObject({ status: 'rejected', reason: 'ORDER_NOT_FOUND' });

      // Cross-order invoice swap rejected
      const swapWebhook = signWebhook({
        type: 'payment',
        uuid: 'hk_forged_different_uuid',
        order_id: init.order.orderNumber,
        status: 'paid',
        amount: '500.00',
        currency: 'USD',
        is_final: true,
      });
      const swapRes = await billingService.processVerifiedHeleketWebhook(swapWebhook, {
        sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
      });
      expect(swapRes).toMatchObject({ status: 'rejected', reason: 'ORDER_MISMATCH' });

      // Wrong user in additional_data rejected
      const wrongUserWebhook = signWebhook({
        type: 'payment',
        uuid: init.order.providerInvoiceId,
        order_id: init.order.orderNumber,
        status: 'paid',
        amount: '500.00',
        currency: 'USD',
        additional_data: JSON.stringify({
          userId: otherUser.id,
          telegramUserId: otherUser.telegramUserId,
        }),
        is_final: true,
      });
      const wrongUserRes = await billingService.processVerifiedHeleketWebhook(wrongUserWebhook, {
        sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
      });
      expect(wrongUserRes).toMatchObject({ status: 'rejected', reason: 'USER_MISMATCH' });

      // Wrong amount rejected (both invoice amount AND payment_amount_usd below $500)
      const lowAmountWebhook = signWebhook({
        type: 'payment',
        uuid: init.order.providerInvoiceId,
        order_id: init.order.orderNumber,
        status: 'paid',
        amount: '500.00',
        payment_amount_usd: '490.00',
        currency: 'USD',
        is_final: true,
      });
      const lowAmountRes = await billingService.processVerifiedHeleketWebhook(lowAmountWebhook, {
        sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
      });
      expect(lowAmountRes).toMatchObject({ status: 'rejected', reason: 'AMOUNT_MISMATCH' });

      // UNDERPAID (`wrong_amount`): MUST NOT grant lifetime access or credits, MUST flag for review!
      const underpaidWebhook = signWebhook({
        type: 'payment',
        uuid: init.order.providerInvoiceId,
        order_id: init.order.orderNumber,
        status: 'wrong_amount',
        amount: '500.00',
        payment_amount: '300.00',
        payment_amount_usd: '300.00',
        payer_currency: 'USDT',
        network: 'tron',
        currency: 'USD',
        is_final: true,
      });
      const underpaidRes = await billingService.processVerifiedHeleketWebhook(underpaidWebhook, {
        sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
      });
      expect(underpaidRes).toMatchObject({
        status: 'flagged_for_review',
        orderStatus: PaymentOrderStatus.UNDERPAID,
      });
      const snapAfterUnderpaid = await entitlementService.getAccountEntitlement(userSec.id);
      expect(snapAfterUnderpaid.accessState).toBe(AccountAccessState.PAYMENT_REQUIRED);
      expect(snapAfterUnderpaid.creditBalance).toBe(0);
      expect(snapAfterUnderpaid.flaggedForReview).toBe(true);

      // EXPIRED invoice (`cancel` after expiresAt)
      const expInit = await billingService.initiateLifetimePurchase(userSec.id);
      expect(expInit.ok).toBe(true);
      if (expInit.ok) {
        await db.prisma.paymentOrder.update({
          where: { id: expInit.order.id },
          data: { expiresAt: new Date(Date.now() - 60_000) },
        });
        const cancelExpiredWebhook = signWebhook({
          type: 'payment',
          uuid: expInit.order.providerInvoiceId,
          order_id: expInit.order.orderNumber,
          status: 'cancel',
          amount: '500.00',
          currency: 'USD',
          is_final: true,
        });
        const expRes = await billingService.processVerifiedHeleketWebhook(cancelExpiredWebhook, {
          sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
        });
        expect(expRes).toMatchObject({
          status: 'updated_non_paid',
          orderStatus: PaymentOrderStatus.EXPIRED,
        });
      }

      // FAILED payment (`fail`)
      const failInit = await billingService.initiateLifetimePurchase(userSec.id);
      expect(failInit.ok).toBe(true);
      if (failInit.ok) {
        const failWebhook = signWebhook({
          type: 'payment',
          uuid: failInit.order.providerInvoiceId,
          order_id: failInit.order.orderNumber,
          status: 'fail',
          amount: '500.00',
          currency: 'USD',
          is_final: true,
        });
        const failRes = await billingService.processVerifiedHeleketWebhook(failWebhook, {
          sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
        });
        expect(failRes).toMatchObject({
          status: 'updated_non_paid',
          orderStatus: PaymentOrderStatus.FAILED,
        });
      }

      // AML `locked` -> REVIEW_REQUIRED (no benefit granted!)
      const lockedInit = await billingService.initiateLifetimePurchase(userSec.id);
      expect(lockedInit.ok).toBe(true);
      if (lockedInit.ok) {
        const lockedWebhook = signWebhook({
          type: 'payment',
          uuid: lockedInit.order.providerInvoiceId,
          order_id: lockedInit.order.orderNumber,
          status: 'locked',
          amount: '500.00',
          currency: 'USD',
          is_final: false,
        });
        const lockedRes = await billingService.processVerifiedHeleketWebhook(lockedWebhook, {
          sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
        });
        expect(lockedRes).toMatchObject({
          status: 'flagged_for_review',
          orderStatus: PaymentOrderStatus.REVIEW_REQUIRED,
        });
      }

      // OVERPAID (`paid_over`) -> settles exact ordered benefit ONCE, status OVERPAID + requiresReview = true!
      const overInit = await billingService.initiateLifetimePurchase(otherUser.id);
      expect(overInit.ok).toBe(true);
      if (overInit.ok) {
        const overWebhook = signWebhook({
          type: 'payment',
          uuid: overInit.order.providerInvoiceId,
          order_id: overInit.order.orderNumber,
          status: 'paid_over',
          amount: '500.00',
          currency: 'USD',
          payment_amount: '525.00',
          payment_amount_usd: '525.00',
          payer_currency: 'USDT',
          network: 'bsc',
          txid: `tx_over_${runId}`,
          is_final: true,
        });
        const overRes = await billingService.processVerifiedHeleketWebhook(overWebhook, {
          sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
        });
        expect(overRes).toMatchObject({
          status: 'settled',
          orderStatus: PaymentOrderStatus.OVERPAID,
          creditsGranted: 2_000,
          lifetimeActivated: true,
          overpaid: true,
        });
        const overOrder = await db.prisma.paymentOrder.findUnique({
          where: { id: overInit.order.id },
        });
        expect(overOrder?.requiresReview).toBe(true);
        expect(overOrder?.status).toBe(PaymentOrderStatus.OVERPAID);
      }

      // CONCURRENT payment notifications (6 parallel webhooks + API reverification on same order -> granted ONCE!)
      const concInit = await billingService.initiateLifetimePurchase(concurrentUser.id);
      expect(concInit.ok).toBe(true);
      if (concInit.ok) {
        const inv = createdInvoicesByOrder.get(concInit.order.orderNumber);
        if (inv) {
          inv.status = 'paid';
          inv.payment_amount = '500.00';
          inv.payment_amount_usd = '500.00';
          inv.payer_currency = 'USDT';
          inv.network = 'tron';
          inv.txid = `tx_conc_${runId}`;
          inv.is_final = true;
        }
        const webhooks = Array.from({ length: 5 }, (_, idx) =>
          signWebhook({
            type: 'payment',
            uuid: concInit.order.providerInvoiceId,
            order_id: concInit.order.orderNumber,
            status: 'paid',
            amount: '500.00',
            currency: 'USD',
            payment_amount: '500.00',
            payment_amount_usd: '500.00',
            payer_currency: 'USDT',
            network: 'tron',
            txid: `tx_conc_${runId}_${idx}`,
            is_final: true,
          }),
        );
        const outcomes = await Promise.all([
          ...webhooks.map((raw) =>
            billingService.processVerifiedHeleketWebhook(raw, {
              sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
            }),
          ),
          billingService.reverifyOrderWithProvider(concInit.order.orderNumber),
        ]);

        const settledCount = outcomes.filter((r) => r.status === 'settled').length;
        expect(settledCount).toBe(1);
        const concSnap = await entitlementService.getAccountEntitlement(concurrentUser.id);
        expect(concSnap.lifetimeActive).toBe(true);
        expect(concSnap.creditBalance).toBe(2_000);
      }
    }, 90_000);

    it('recovers missed webhooks via PaymentReconciliationService without duplicate grants and enforces password-protected admin payment filtering', async () => {
      const reconUser = await createTestUser('recon');

      // 1. User creates lifetime invoice, pays on Heleket, webhook is MISSED!
      const ltInit = await billingService.initiateLifetimePurchase(reconUser.id);
      expect(ltInit.ok).toBe(true);
      if (!ltInit.ok) return;

      const ltMock = createdInvoicesByOrder.get(ltInit.order.orderNumber);
      if (ltMock) {
        ltMock.status = 'paid';
        ltMock.payment_amount = '500.00';
        ltMock.payment_amount_usd = '500.00';
        ltMock.payer_currency = 'USDT';
        ltMock.network = 'eth';
        ltMock.txid = `tx_missed_lt_${runId}`;
        ltMock.is_final = true;
      }

      // Run background reconciliation sweep -> recovers missed webhook!
      const sweep1 = await reconciliationService.reconcilePendingOrdersOnce();
      expect(sweep1.settled).toBeGreaterThanOrEqual(1);

      const afterLtSnap = await entitlementService.getAccountEntitlement(reconUser.id);
      expect(afterLtSnap.lifetimeActive).toBe(true);
      expect(afterLtSnap.creditBalance).toBe(2_000);

      // Late arrival of the originally missed webhook MUST be idempotent (duplicate_ignored)!
      const lateWebhook = signWebhook({
        type: 'payment',
        uuid: ltInit.order.providerInvoiceId,
        order_id: ltInit.order.orderNumber,
        status: 'paid',
        amount: '500.00',
        currency: 'USD',
        payment_amount: '500.00',
        payment_amount_usd: '500.00',
        payer_currency: 'USDT',
        network: 'eth',
        txid: `tx_missed_lt_${runId}`,
        is_final: true,
      });
      const lateRes = await billingService.processVerifiedHeleketWebhook(lateWebhook, {
        sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
      });
      expect(lateRes.status).toBe('duplicate_ignored');

      // 2. Also create a credit pack order whose webhook is missed -> reconciliation recovers exact 1,000 credits!
      const crInit = await billingService.initiateCreditPackPurchase(reconUser.id, 'pack_1000');
      expect(crInit.ok).toBe(true);
      if (crInit.ok) {
        const crMock = createdInvoicesByOrder.get(crInit.order.orderNumber);
        if (crMock) {
          crMock.status = 'paid';
          crMock.payment_amount = '10.00';
          crMock.payment_amount_usd = '10.00';
          crMock.payer_currency = 'USDT';
          crMock.network = 'tron';
          crMock.txid = `tx_missed_cr_${runId}`;
          crMock.is_final = true;
        }
      }
      const sweep2 = await reconciliationService.reconcilePendingOrdersOnce();
      expect(sweep2.settled).toBeGreaterThanOrEqual(1);

      // Re-running reconciliation produces 0 duplicate grants!
      const sweep3 = await reconciliationService.reconcilePendingOrdersOnce();
      expect(sweep3.settled).toBe(0);

      const finalSnap = await entitlementService.getAccountEntitlement(reconUser.id);
      expect(finalSnap.creditBalance).toBe(3_000);
      expect(finalSnap.purchasedCreditBalance).toBe(1_000);

      // 3. Password-protected Admin Payment Management filters & user search!
      // Unauthenticated actor is rejected
      await expect(
        adminService.listPaymentsOverview(
          { telegramUserId: '555555', chatType: 'private' },
          { filter: 'paid' },
        ),
      ).rejects.toBeInstanceOf(AdminAuthorizationError);

      // Authenticated admin can filter by user and every required status category
      const byUser = await adminService.listPaymentsOverview(adminActor, {
        filter: 'all',
        targetUserId: reconUser.id,
      });
      expect(byUser.totalItems).toBe(2);
      expect(byUser.counts.paid).toBe(2);

      const paidView = await adminService.listPaymentsOverview(adminActor, { filter: 'paid' });
      expect(paidView.counts.paid).toBeGreaterThanOrEqual(2);

      const reviewView = await adminService.listPaymentsOverview(adminActor, { filter: 'review' });
      expect(reviewView.counts.review).toBeGreaterThanOrEqual(2);

      const expiredView = await adminService.listPaymentsOverview(adminActor, {
        filter: 'expired',
      });
      expect(expiredView.counts.expired).toBeGreaterThanOrEqual(1);

      const failedView = await adminService.listPaymentsOverview(adminActor, { filter: 'failed' });
      expect(failedView.counts.failed).toBeGreaterThanOrEqual(1);
    }, 90_000);
  },
);
