import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  OFFICIAL_HELEKET_WEBHOOK_IP,
  computeHeleketSignature,
  createHeleketClient,
} from '../../src/billing/heleket.client.js';
import { loadEnv } from '../../src/config/env.js';
import { createDatabaseClient, type DatabaseClient } from '../../src/database/prisma.js';
import {
  AccountAccessState,
  CreditCategory,
  CreditTransactionType,
  InvoiceType,
  PaymentOrderKind,
  PaymentOrderStatus,
  PaymentProvider,
  UserStatus,
} from '../../src/generated/prisma/client.js';
import {
  createBillingService,
  createCreditPurchaseCalculatorService,
  createEntitlementService,
  type BillingService,
  type EntitlementService,
  type ResolvedBillingConfig,
} from '../../src/services/billing/index.js';

const hasDatabaseUrl = Boolean(process.env['DATABASE_URL']);
const describeWithDb = hasDatabaseUrl ? describe : describe.skip;

const TEST_RUN_ID = `p3_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
const HELEKET_MERCHANT_ID = '33333333-3333-4333-8333-333333333333';
const HELEKET_API_KEY = `phase3_secret_heleket_key_${TEST_RUN_ID}`;
const ADMIN_TG_ID = '993003300';

let tgSeq = Math.floor(Date.now() % 100_000) * 100;
function nextTgId(): string {
  tgSeq += 1;
  return `773${String(tgSeq).padStart(7, '0')}`;
}

function signWebhook(payload: Record<string, unknown>, apiKey = HELEKET_API_KEY): string {
  const withoutSign: Record<string, unknown> = { ...payload };
  delete withoutSign['sign'];
  const rawWithoutSign = JSON.stringify(withoutSign);
  const sign = computeHeleketSignature(rawWithoutSign, apiKey);
  return JSON.stringify({ ...withoutSign, sign });
}

describeWithDb(
  'Phase 3: Heleket Invoice Creation (Custom, Preset & Lifetime), Verification & Failure Handling (Live Neon)',
  () => {
    let db: DatabaseClient;
    let entitlementService: EntitlementService;
    let billingService: BillingService;
    let originalConfig: ResolvedBillingConfig;

    const createdUserIds: string[] = [];
    const logChunks: string[] = [];
    let invoiceSeq = 0;
    let httpCallCount = 0;
    let nextCreateMode:
      'ok' | 'http_503' | 'state_error' | 'invalid_order_id' | 'invalid_json' | 'non_https_url' =
      'ok';

    beforeAll(async () => {
      const env = loadEnv({ loadDotenv: true });
      const logStream = new Writable({
        write(chunk, _enc, cb) {
          logChunks.push(String(chunk));
          cb();
        },
      });
      const logger = pino({ level: 'info' }, logStream);
      db = createDatabaseClient(env.DATABASE_URL, logger, { maxPoolSize: 4 });
      await db.ping();

      entitlementService = createEntitlementService({
        prisma: db.prisma,
        logger,
        adminTelegramUserIds: [ADMIN_TG_ID],
      });
      await entitlementService.ensureDefaultCreditPackages();
      originalConfig = await entitlementService.getBillingConfig();

      const heleketClient = createHeleketClient({
        merchantId: HELEKET_MERCHANT_ID,
        paymentApiKey: HELEKET_API_KEY,
        defaultCallbackUrl: 'https://bot.example.com/payments/heleket/webhook',
        allowedWebhookIps: [OFFICIAL_HELEKET_WEBHOOK_IP],
        logger,
        fetchImpl: (_input, init) => {
          httpCallCount += 1;
          const mode = nextCreateMode;
          nextCreateMode = 'ok';

          if (mode === 'http_503') {
            return Promise.resolve(
              new Response(`Upstream down ${HELEKET_API_KEY}`, { status: 503 }),
            );
          }
          if (mode === 'state_error') {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  state: 1,
                  message: `Heleket rejected request (debug ${HELEKET_API_KEY})`,
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
              ),
            );
          }
          if (mode === 'invalid_json') {
            return Promise.resolve(new Response('<html>Gateway Timeout</html>', { status: 200 }));
          }

          invoiceSeq += 1;
          const rawBody = typeof init?.body === 'string' ? init.body : '{}';
          const body = JSON.parse(rawBody) as Record<string, unknown>;
          const orderNumber =
            typeof body['order_id'] === 'string' ? body['order_id'] : `ord_${invoiceSeq}`;
          const amount = typeof body['amount'] === 'string' ? body['amount'] : '10.00';
          const currency = typeof body['currency'] === 'string' ? body['currency'] : 'USD';
          const providerInvoiceId = `hk_p3_${TEST_RUN_ID}_${invoiceSeq}`;

          if (mode === 'invalid_order_id') {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  state: 0,
                  result: {
                    uuid: providerInvoiceId,
                    order_id: 'ord_tampered_mismatch',
                    amount,
                    currency,
                    url: `https://pay.heleket.com/pay/${providerInvoiceId}`,
                    payment_status: 'check',
                  },
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
              ),
            );
          }

          if (mode === 'non_https_url') {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  state: 0,
                  result: {
                    uuid: providerInvoiceId,
                    order_id: orderNumber,
                    amount,
                    currency,
                    url: `http://pay.heleket.com/pay/${providerInvoiceId}`,
                    payment_status: 'check',
                  },
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
              ),
            );
          }

          return Promise.resolve(
            new Response(
              JSON.stringify({
                state: 0,
                result: {
                  uuid: providerInvoiceId,
                  order_id: orderNumber,
                  amount,
                  currency,
                  payment_status: 'check',
                  url: `https://pay.heleket.com/pay/${providerInvoiceId}`,
                  expired_at: Math.floor(Date.now() / 1000) + 3600,
                  is_final: false,
                  network: 'tron',
                  payer_currency: 'USDT',
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          );
        },
      });

      const calculator = createCreditPurchaseCalculatorService({ entitlementService });
      billingService = createBillingService({
        prisma: db.prisma,
        entitlementService,
        heleketClient,
        creditPurchaseCalculatorService: calculator,
        logger,
      });
    }, 60_000);

    afterAll(async () => {
      try {
        await entitlementService.updateBillingConfig({
          adminActorId: ADMIN_TG_ID,
          lifetimePriceCents: originalConfig.lifetimePriceCents,
          lifetimeBonusCredits: originalConfig.lifetimeBonusCredits,
          creditsPerUsd: originalConfig.creditsPerUsd,
          maxCreditPurchaseCents: originalConfig.maxCreditPurchaseCents ?? null,
        });
        if (createdUserIds.length > 0) {
          await db.prisma.paymentWebhookEvent.deleteMany({
            where: { paymentOrder: { userId: { in: createdUserIds } } },
          });
          await db.prisma.userEntitlement.updateMany({
            where: { userId: { in: createdUserIds } },
            data: {
              lifetimePaymentOrderId: null,
              lifetimeBonusGrantTxId: null,
            },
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
    }, 60_000);

    async function createUser(label: string) {
      const user = await db.prisma.user.create({
        data: {
          telegramUserId: nextTgId(),
          username: `p3_${label}_${TEST_RUN_ID}`.slice(0, 32),
          firstName: `P3_${label}`,
          status: UserStatus.ACTIVE,
        },
      });
      createdUserIds.push(user.id);
      return user;
    }

    it('1. Completes end-to-end Heleket invoicing & once-only settlement for Lifetime ($500 -> +2,000), Custom Credits ($15.50 -> +1,550 & $500 -> +50,000), and Preset Packages ($10 -> +1,000)', async () => {
      const user = await createUser('flow');
      const unpaidUser = await createUser('unpaid');

      // Unpaid PAYMENT_REQUIRED user CANNOT bypass lifetime via a $500 custom credit purchase!
      const blocked500 = await billingService.initiateCustomCreditPurchase(unpaidUser.id, {
        rawAmount: '500',
      });
      expect(blocked500).toMatchObject({ ok: false, reason: 'PAYMENT_REQUIRED' });

      // A. $500 Lifetime Access Purchase -> exact +2,000 complimentary credits & LIFETIME_ACTIVE
      const ltInit = await billingService.initiateLifetimePurchase(user.id);
      expect(ltInit.ok).toBe(true);
      if (!ltInit.ok) throw new Error('Expected lifetime init ok');
      expect(ltInit.order.invoiceType).toBe(InvoiceType.LIFETIME_PURCHASE);
      expect(ltInit.order.providerInvoiceId).toBeTruthy();
      expect(ltInit.paymentUrl).toContain('https://pay.heleket.com/pay/');

      // Before verified payment, access remains PAYMENT_REQUIRED with 0 credits!
      const beforePaid = await entitlementService.getAccountEntitlement(user.id);
      expect(beforePaid.accessState).toBe(AccountAccessState.PAYMENT_REQUIRED);
      expect(beforePaid.creditBalance).toBe(0);

      const ltWh = signWebhook({
        type: 'payment',
        uuid: ltInit.order.providerInvoiceId,
        order_id: ltInit.order.orderNumber,
        amount: '500.00',
        payment_amount: '500.00',
        payment_amount_usd: '500.00',
        currency: 'USD',
        payer_currency: 'USDT',
        network: 'tron',
        status: 'paid',
        is_final: true,
        txid: `tx_p3_lt_${TEST_RUN_ID}`,
        additional_data: JSON.stringify({
          userId: user.id,
          telegramUserId: user.telegramUserId,
          kind: PaymentOrderKind.LIFETIME_ACCESS,
          invoiceType: InvoiceType.LIFETIME_PURCHASE,
        }),
      });
      const ltSettle = await billingService.processVerifiedHeleketWebhook(ltWh, {
        sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
      });
      expect(ltSettle).toMatchObject({
        status: 'settled',
        orderStatus: PaymentOrderStatus.PAID,
        creditsGranted: 2_000,
        lifetimeActivated: true,
      });
      // Duplicate webhook ignored -> 0 extra credits
      const ltDup = await billingService.processVerifiedHeleketWebhook(ltWh, {
        sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
      });
      expect(ltDup.status).toBe('duplicate_ignored');

      // B. Custom Credit Purchase: US$15.50 -> exact 1,550 PURCHASED credits
      const custom1550 = await billingService.initiateCustomCreditPurchase(user.id, {
        rawAmount: '15.50',
      });
      expect(custom1550.ok).toBe(true);
      if (!custom1550.ok) throw new Error('Expected custom 15.50 init ok');
      expect(custom1550.amountCents).toBe(1_550);
      expect(custom1550.amountDecimal).toBe('15.50');
      expect(custom1550.credits).toBe(1_550);
      expect(custom1550.order.invoiceType).toBe(InvoiceType.CREDIT_PURCHASE);
      expect(custom1550.order.creditPackageId).toBeNull();
      expect(custom1550.order.provider).toBe(PaymentProvider.HELEKET);
      expect(custom1550.order.providerInvoiceId).toBeTruthy();
      expect(custom1550.paymentUrl).toContain('https://pay.heleket.com/pay/');

      const custom1550Wh = signWebhook({
        type: 'payment',
        uuid: custom1550.order.providerInvoiceId,
        order_id: custom1550.order.orderNumber,
        amount: '15.50',
        payment_amount: '15.50',
        payment_amount_usd: '15.50',
        currency: 'USD',
        payer_currency: 'USDT',
        network: 'tron',
        status: 'paid',
        is_final: true,
        txid: `tx_p3_c1550_${TEST_RUN_ID}`,
        additional_data: JSON.stringify({
          userId: user.id,
          telegramUserId: user.telegramUserId,
          kind: PaymentOrderKind.CREDIT_PACK,
          invoiceType: InvoiceType.CREDIT_PURCHASE,
          mode: 'custom',
        }),
      });
      const custom1550Settle = await billingService.processVerifiedHeleketWebhook(custom1550Wh, {
        sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
      });
      expect(custom1550Settle).toMatchObject({
        status: 'settled',
        orderStatus: PaymentOrderStatus.PAID,
        creditsGranted: 1_550,
        lifetimeActivated: false,
      });
      // Replay ignored
      expect(
        (
          await billingService.processVerifiedHeleketWebhook(custom1550Wh, {
            sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
          })
        ).status,
      ).toBe('duplicate_ignored');

      // C. Preset Credit Package: pack_1000 (US$10 -> exact 1,000 PURCHASED credits)
      const presetInit = await billingService.initiateCreditPackPurchase(user.id, 'pack_1000');
      expect(presetInit.ok).toBe(true);
      if (!presetInit.ok) throw new Error('Expected preset init ok');
      expect(presetInit.order.packageCodeSnapshot).toBe('pack_1000');
      const presetWh = signWebhook({
        type: 'payment',
        uuid: presetInit.order.providerInvoiceId,
        order_id: presetInit.order.orderNumber,
        amount: '10.00',
        payment_amount: '10.00',
        payment_amount_usd: '10.00',
        currency: 'USD',
        payer_currency: 'USDT',
        network: 'tron',
        status: 'paid',
        is_final: true,
        txid: `tx_p3_p1000_${TEST_RUN_ID}`,
      });
      const presetSettle = await billingService.processVerifiedHeleketWebhook(presetWh, {
        sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
      });
      expect(presetSettle).toMatchObject({
        status: 'settled',
        creditsGranted: 1_000,
        lifetimeActivated: false,
      });

      // D. Custom US$500 Credit Purchase -> exact +50,000 PURCHASED credits (NOT lifetime activation!)
      const custom500 = await billingService.initiateCustomCreditPurchase(user.id, {
        rawAmount: '500',
      });
      expect(custom500.ok).toBe(true);
      if (!custom500.ok) throw new Error('Expected custom 500 init ok');
      expect(custom500.credits).toBe(50_000);
      expect(custom500.order.invoiceType).toBe(InvoiceType.CREDIT_PURCHASE);

      const custom500Wh = signWebhook({
        type: 'payment',
        uuid: custom500.order.providerInvoiceId,
        order_id: custom500.order.orderNumber,
        amount: '500.00',
        payment_amount: '500.00',
        payment_amount_usd: '500.00',
        currency: 'USD',
        payer_currency: 'USDT',
        network: 'tron',
        status: 'paid',
        is_final: true,
        txid: `tx_p3_c500_${TEST_RUN_ID}`,
      });
      const custom500Settle = await billingService.processVerifiedHeleketWebhook(custom500Wh, {
        sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
      });
      expect(custom500Settle).toMatchObject({
        status: 'settled',
        creditsGranted: 50_000,
        lifetimeActivated: false,
      });

      // Verify final wallet buckets: 2,000 complimentary + (1,550 + 1,000 + 50,000) = 52,550 purchased = 54,550 total
      const finalEnt = await entitlementService.getAccountEntitlement(user.id);
      expect(finalEnt.lifetimeActive).toBe(true);
      expect(finalEnt.lifetimeBonusCreditsGranted).toBe(2_000);
      expect(finalEnt.complimentaryCreditBalance).toBe(2_000);
      expect(finalEnt.purchasedCreditBalance).toBe(52_550);
      expect(finalEnt.creditBalance).toBe(54_550);

      const txs = await db.prisma.creditTransaction.findMany({ where: { userId: user.id } });
      expect(txs.filter((t) => t.type === CreditTransactionType.LIFETIME_BONUS)).toHaveLength(1);
      expect(txs.filter((t) => t.type === CreditTransactionType.PURCHASED_CREDITS)).toHaveLength(3);
      expect(
        txs
          .filter((t) => t.category === CreditCategory.PURCHASED)
          .reduce((acc, t) => acc + t.amount, 0),
      ).toBe(52_550);
    }, 60_000);

    it('2. Handles invalid amounts, Heleket outages, invalid responses, expired/failed payments, amount/type mismatches, delayed webhooks, and secret-free logging', async () => {
      const user = await createUser('failures');

      // Activate lifetime first so user can create credit invoices
      const ltInit = await billingService.initiateLifetimePurchase(user.id);
      if (!ltInit.ok) throw new Error('Expected lifetime init ok');
      await billingService.processVerifiedHeleketWebhook(
        signWebhook({
          type: 'payment',
          uuid: ltInit.order.providerInvoiceId,
          order_id: ltInit.order.orderNumber,
          amount: '500.00',
          payment_amount: '500.00',
          payment_amount_usd: '500.00',
          currency: 'USD',
          status: 'paid',
          is_final: true,
          txid: `tx_p3_f_lt_${TEST_RUN_ID}`,
        }),
        { sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP },
      );

      // A. Validation rejections happen BEFORE touching Heleket (zero HTTP calls!)
      const callsBefore = httpCallCount;
      expect(
        await billingService.initiateCustomCreditPurchase(user.id, { rawAmount: '9.99' }),
      ).toMatchObject({
        ok: false,
        reason: 'INVALID_AMOUNT',
        validationCode: 'BELOW_MINIMUM_AMOUNT',
      });
      expect(
        await billingService.initiateCustomCreditPurchase(user.id, { rawAmount: '10.123' }),
      ).toMatchObject({
        ok: false,
        reason: 'INVALID_AMOUNT',
        validationCode: 'EXCESSIVE_DECIMAL_PRECISION',
      });
      expect(
        await billingService.initiateCustomCreditPurchase(user.id, { rawAmount: 'abc' }),
      ).toMatchObject({
        ok: false,
        reason: 'INVALID_AMOUNT',
        validationCode: 'INVALID_AMOUNT_FORMAT',
      });
      expect(httpCallCount).toBe(callsBefore);

      // B. Heleket 503 unavailable, state != 0 failure, invalid order_id, non-JSON, non-HTTPS URL -> FAILED internal invoice, 0 credits
      for (const failMode of [
        'http_503',
        'state_error',
        'invalid_order_id',
        'invalid_json',
        'non_https_url',
      ] as const) {
        nextCreateMode = failMode;
        const failedInit = await billingService.initiateCustomCreditPurchase(user.id, {
          rawAmount: '20',
        });
        expect(failedInit).toMatchObject({ ok: false, reason: 'PAYMENT_PROVIDER_ERROR' });
      }
      const failedOrders = await db.prisma.paymentOrder.findMany({
        where: { userId: user.id, status: PaymentOrderStatus.FAILED },
      });
      expect(failedOrders).toHaveLength(5);
      for (const fo of failedOrders) {
        expect(fo.failedAt).not.toBeNull();
        expect(fo.failureReason ?? '').not.toContain(HELEKET_API_KEY);
      }

      // C. Amount mismatch (both underpaid $14.99 and sub-cent $15.499 on $15.50 invoice) & forged signature & cross-type spoofing -> REJECTED!
      const verifyInit = await billingService.initiateCustomCreditPurchase(user.id, {
        rawAmount: '15.50',
      });
      if (!verifyInit.ok) throw new Error('Expected verify init ok');

      // Unverified / forged signature rejected
      const forgedWh = signWebhook(
        {
          type: 'payment',
          uuid: verifyInit.order.providerInvoiceId,
          order_id: verifyInit.order.orderNumber,
          amount: '15.50',
          payment_amount_usd: '15.50',
          currency: 'USD',
          status: 'paid',
          is_final: true,
        },
        'wrong_api_key',
      );
      expect(
        await billingService.processVerifiedHeleketWebhook(forgedWh, {
          sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
        }),
      ).toMatchObject({ status: 'rejected', reason: 'INVALID_SIGNATURE' });

      // Amount mismatch ($15.499 floored -> 1549 < 1550 cents) rejected!
      const underAmountWh = signWebhook({
        type: 'payment',
        uuid: verifyInit.order.providerInvoiceId,
        order_id: verifyInit.order.orderNumber,
        amount: '15.50',
        payment_amount: '15.499',
        payment_amount_usd: '15.499',
        currency: 'USD',
        status: 'paid',
        is_final: true,
      });
      expect(
        await billingService.processVerifiedHeleketWebhook(underAmountWh, {
          sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
        }),
      ).toMatchObject({ status: 'rejected', reason: 'AMOUNT_MISMATCH' });

      // Cross-type additional_data spoofing (claims LIFETIME_PURCHASE on a CREDIT_PURCHASE invoice) rejected!
      const crossTypeWh = signWebhook({
        type: 'payment',
        uuid: verifyInit.order.providerInvoiceId,
        order_id: verifyInit.order.orderNumber,
        amount: '15.50',
        payment_amount: '15.50',
        payment_amount_usd: '15.50',
        currency: 'USD',
        status: 'paid',
        is_final: true,
        additional_data: JSON.stringify({
          userId: user.id,
          telegramUserId: user.telegramUserId,
          invoiceType: InvoiceType.LIFETIME_PURCHASE,
        }),
      });
      expect(
        await billingService.processVerifiedHeleketWebhook(crossTypeWh, {
          sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
        }),
      ).toMatchObject({ status: 'rejected', reason: 'ORDER_MISMATCH' });

      // D. Expired invoice (`cancel` after expiresAt) -> EXPIRED, 0 credits
      await db.prisma.paymentOrder.update({
        where: { id: verifyInit.order.id },
        data: { expiresAt: new Date(Date.now() - 60_000) },
      });
      const expiredWh = signWebhook({
        type: 'payment',
        uuid: verifyInit.order.providerInvoiceId,
        order_id: verifyInit.order.orderNumber,
        amount: '15.50',
        currency: 'USD',
        status: 'cancel',
        is_final: true,
      });
      expect(
        await billingService.processVerifiedHeleketWebhook(expiredWh, {
          sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
        }),
      ).toMatchObject({ status: 'updated_non_paid', orderStatus: PaymentOrderStatus.EXPIRED });

      // E. Failed payment (`fail`) -> FAILED, 0 credits
      const failPayInit = await billingService.initiateCustomCreditPurchase(user.id, {
        rawAmount: '12',
      });
      if (!failPayInit.ok) throw new Error('Expected failPay init ok');
      const failPayWh = signWebhook({
        type: 'payment',
        uuid: failPayInit.order.providerInvoiceId,
        order_id: failPayInit.order.orderNumber,
        amount: '12.00',
        currency: 'USD',
        status: 'fail',
        is_final: true,
      });
      expect(
        await billingService.processVerifiedHeleketWebhook(failPayWh, {
          sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
        }),
      ).toMatchObject({ status: 'updated_non_paid', orderStatus: PaymentOrderStatus.FAILED });

      // F. Delayed payment notification: pending (`process`) -> later delayed `paid` -> exact +2,500 credits once!
      const delayedInit = await billingService.initiateCustomCreditPurchase(user.id, {
        rawAmount: '25',
      });
      if (!delayedInit.ok) throw new Error('Expected delayed init ok');
      const pendingWh = signWebhook({
        type: 'payment',
        uuid: delayedInit.order.providerInvoiceId,
        order_id: delayedInit.order.orderNumber,
        amount: '25.00',
        currency: 'USD',
        status: 'process',
        is_final: false,
      });
      expect(
        await billingService.processVerifiedHeleketWebhook(pendingWh, {
          sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
        }),
      ).toMatchObject({ status: 'updated_non_paid', orderStatus: PaymentOrderStatus.VERIFYING });
      expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(2_000);

      const delayedPaidWh = signWebhook({
        type: 'payment',
        uuid: delayedInit.order.providerInvoiceId,
        order_id: delayedInit.order.orderNumber,
        amount: '25.00',
        payment_amount: '25.00',
        payment_amount_usd: '25.00',
        currency: 'USD',
        payer_currency: 'USDT',
        network: 'tron',
        status: 'paid',
        is_final: true,
        txid: `tx_p3_delayed_${TEST_RUN_ID}`,
      });
      expect(
        await billingService.processVerifiedHeleketWebhook(delayedPaidWh, {
          sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
        }),
      ).toMatchObject({
        status: 'settled',
        orderStatus: PaymentOrderStatus.PAID,
        creditsGranted: 2_500,
        lifetimeActivated: false,
      });

      // Final balance must be exact 2,000 + 2,500 = 4,500 (zero leaked credits from all failed/expired/mismatched cases!)
      expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(4_500);

      // Zero secret leakage in captured application logs
      expect(logChunks.join('')).not.toContain(HELEKET_API_KEY);
    }, 60_000);
  },
);
