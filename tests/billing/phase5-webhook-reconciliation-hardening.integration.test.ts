import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/config/env.js';
import { createDatabaseClient, type DatabaseClient } from '../../src/database/prisma.js';
import {
  InvoiceType,
  PaymentOrderStatus,
  UserStatus,
  type PrismaClient,
} from '../../src/generated/prisma/client.js';
import {
  OFFICIAL_HELEKET_WEBHOOK_IP,
  computeHeleketSignature,
  createBillingService,
  createCreditPurchaseCalculatorService,
  createEntitlementService,
  createHeleketClient,
  createPaymentReconciliationService,
  type BillingService,
  type EntitlementService,
  type HeleketClient,
  type PaymentReconciliationService,
} from '../../src/services/billing/index.js';
import { clearRuntimeSecrets } from '../../src/utils/redact.js';

const env = loadEnv();
const runId = randomUUID().slice(0, 8);
const TEST_MERCHANT_ID = '66666666-7777-4888-9999-aaaaaaaaaaaa';
const TEST_API_KEY = `phase5_hardening_neon_secret_${runId}`;

interface MockHeleketInvoice {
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

function resolveRequestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

describe.skipIf(!env.DATABASE_URL)(
  'Phase 5: Heleket Webhook Security, Atomic Idempotency, Mismatches, Terminal Rules & Reconciliation (Live Neon)',
  () => {
    let db: DatabaseClient;
    let entitlementService: EntitlementService;
    let heleketClient: HeleketClient;
    let billingService: BillingService;
    let reconciliationService: PaymentReconciliationService;

    const createdUserIds: string[] = [];
    const mockInvoices = new Map<string, MockHeleketInvoice>();
    const resendCalls: Array<{ readonly uuid?: string; readonly order_id?: string }> = [];
    const logChunks: string[] = [];
    let invSeq = 1;

    const signWebhook = (payload: Record<string, unknown>, key = TEST_API_KEY): string => {
      const phpJson = JSON.stringify(payload).replaceAll('/', '\\/');
      const sign = computeHeleketSignature(phpJson, key);
      return `${phpJson.slice(0, -1)},"sign":"${sign}"}`;
    };

    const createTestUser = async (tag: string) => {
      const tgId = `865${Math.floor(100_000_000 + Math.random() * 899_999_999)}`;
      const user = await db.prisma.user.create({
        data: {
          telegramUserId: tgId,
          username: `p5h_${tag}_${runId}`,
          firstName: `P5H ${tag}`,
          status: UserStatus.ACTIVE,
        },
      });
      createdUserIds.push(user.id);
      return user;
    };

    const activateLifetimeForUser = async (user: { id: string; telegramUserId: string }) => {
      const init = await billingService.initiateLifetimePurchase(user.id);
      expect(init.ok).toBe(true);
      if (!init.ok) throw new Error('Expected lifetime init');
      const res = await billingService.processVerifiedHeleketWebhook(
        signWebhook({
          type: 'payment',
          uuid: init.order.providerInvoiceId,
          order_id: init.order.orderNumber,
          status: 'paid',
          amount: '500.00',
          currency: 'USD',
          payment_amount: '500.00',
          payment_amount_usd: '500.00',
          payer_currency: 'USDT',
          network: 'tron',
          txid: `tx_lt_${init.order.orderNumber}`,
          additional_data: JSON.stringify({
            userId: user.id,
            telegramUserId: user.telegramUserId,
            kind: 'LIFETIME_ACCESS',
            invoiceType: InvoiceType.LIFETIME_PURCHASE,
          }),
          is_final: true,
        }),
        { sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP },
      );
      expect(res.status).toBe('settled');
      return init.order;
    };

    beforeAll(async () => {
      const logDest = new Writable({
        write(chunk, _enc, cb) {
          logChunks.push(String(chunk));
          cb();
        },
      });
      const logger = pino({ level: 'info' }, logDest);

      db = createDatabaseClient(env.DATABASE_URL, logger);
      await db.ping();

      entitlementService = createEntitlementService({ prisma: db.prisma, logger });
      await entitlementService.ensureDefaultCreditPackages();
      const calculator = createCreditPurchaseCalculatorService({ entitlementService });

      heleketClient = createHeleketClient({
        merchantId: TEST_MERCHANT_ID,
        paymentApiKey: TEST_API_KEY,
        defaultCallbackUrl: 'https://bot.example.com/payments/heleket/webhook',
        allowedWebhookIps: [OFFICIAL_HELEKET_WEBHOOK_IP],
        logger,
        fetchImpl: (input, init) => {
          const url = resolveRequestUrl(input);
          const rawBody = typeof init?.body === 'string' ? init.body : '{}';
          const body = JSON.parse(rawBody) as Record<string, unknown>;

          if (url.endsWith('/v1/payment')) {
            const orderId = String(body['order_id']);
            const uuid = `hk_p5h_${runId}_${invSeq++}`;
            const rec: MockHeleketInvoice = {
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
              expired_at: Math.floor(Date.now() / 1000) + 3600,
              is_final: false,
            };
            mockInvoices.set(orderId, rec);
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  state: 0,
                  result: {
                    uuid: rec.uuid,
                    order_id: rec.order_id,
                    amount: rec.amount,
                    currency: rec.currency,
                    payment_status: rec.status,
                    url: `https://pay.heleket.com/pay/${rec.uuid}`,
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
              ? mockInvoices.get(orderId)
              : [...mockInvoices.values()].find((item) => item.uuid === uuid);
            if (!found) {
              return Promise.resolve(
                new Response(JSON.stringify({ state: 1, message: 'Not found' }), { status: 404 }),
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

          if (url.endsWith('/v1/payment/resend')) {
            resendCalls.push({
              ...(typeof body['uuid'] === 'string' ? { uuid: body['uuid'] } : {}),
              ...(typeof body['order_id'] === 'string' ? { order_id: body['order_id'] } : {}),
            });
            return Promise.resolve(new Response(JSON.stringify({ state: 0 }), { status: 200 }));
          }

          return Promise.resolve(
            new Response(JSON.stringify({ state: 0, result: [] }), { status: 200 }),
          );
        },
      });

      billingService = createBillingService({
        prisma: db.prisma,
        entitlementService,
        heleketClient,
        creditPurchaseCalculatorService: calculator,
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
    }, 60_000);

    afterAll(async () => {
      try {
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
          await db.prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
        }
      } finally {
        clearRuntimeSecrets();
        await db.disconnect();
      }
    }, 60_000);

    it('1. Enforces strict amount matching, underpayment/overpayment rules, terminal invoice late-payment policy, and duplicate lifetime review hygiene', async () => {
      const user = await createTestUser('rules');

      // Duplicate second lifetime invoice test: create TWO lifetime invoices before either is paid!
      const lt1 = await billingService.initiateLifetimePurchase(user.id);
      const lt2 = await billingService.initiateLifetimePurchase(user.id);
      expect(lt1.ok && lt2.ok).toBe(true);
      if (!lt1.ok || !lt2.ok) return;

      // Exact invoice amount mismatch on `amount` field (even higher: "600.00" vs "500.00") -> REJECTED + recorded in webhook audit log!
      const wrongInvoiceAmt = await billingService.processVerifiedHeleketWebhook(
        signWebhook({
          type: 'payment',
          uuid: lt1.order.providerInvoiceId,
          order_id: lt1.order.orderNumber,
          status: 'paid',
          amount: '600.00',
          currency: 'USD',
          payment_amount: '600.00',
          payment_amount_usd: '600.00',
          is_final: true,
        }),
        { sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP },
      );
      expect(wrongInvoiceAmt).toMatchObject({ status: 'rejected', reason: 'AMOUNT_MISMATCH' });

      // Settle lt1 legitimately -> +2,000 bonus credits
      const settleLt1 = await billingService.processVerifiedHeleketWebhook(
        signWebhook({
          type: 'payment',
          uuid: lt1.order.providerInvoiceId,
          order_id: lt1.order.orderNumber,
          status: 'paid',
          amount: '500.00',
          currency: 'USD',
          payment_amount: '500.00',
          payment_amount_usd: '500.00',
          payer_currency: 'USDT',
          network: 'tron',
          txid: `tx_lt1_${runId}`,
          is_final: true,
        }),
        { sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP },
      );
      expect(settleLt1).toMatchObject({
        status: 'settled',
        creditsGranted: 2_000,
        lifetimeActivated: true,
      });

      // Second lifetime invoice paid later -> 0 duplicate bonus credits, flagged requiresReview=true!
      const settleLt2 = await billingService.processVerifiedHeleketWebhook(
        signWebhook({
          type: 'payment',
          uuid: lt2.order.providerInvoiceId,
          order_id: lt2.order.orderNumber,
          status: 'paid',
          amount: '500.00',
          currency: 'USD',
          payment_amount: '500.00',
          payment_amount_usd: '500.00',
          payer_currency: 'USDT',
          network: 'tron',
          txid: `tx_lt2_${runId}`,
          is_final: true,
        }),
        { sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP },
      );
      expect(settleLt2).toMatchObject({
        status: 'settled',
        creditsGranted: 0,
        lifetimeActivated: false,
      });
      const lt2Row = await db.prisma.paymentOrder.findUniqueOrThrow({
        where: { id: lt2.order.id },
      });
      expect(lt2Row.requiresReview).toBe(true);
      expect(lt2Row.reviewNote).toContain('Duplicate lifetime payment');

      // Overpayment with status="paid" AND surplus payment_amount_usd="35.00" on a $25.00 custom credit invoice:
      // Must grant EXACT 2,500 credits (never silently alter expected credits), mark OVERPAID + requiresReview=true, preserve $35.00!
      const overCustom = await billingService.initiateCustomCreditPurchase(user.id, {
        rawAmount: '25.00',
      });
      expect(overCustom.ok).toBe(true);
      if (!overCustom.ok) return;

      const overRes = await billingService.processVerifiedHeleketWebhook(
        signWebhook({
          type: 'payment',
          uuid: overCustom.order.providerInvoiceId,
          order_id: overCustom.order.orderNumber,
          status: 'paid',
          amount: '25.00',
          currency: 'USD',
          payment_amount: '35.00',
          payment_amount_usd: '35.00',
          payer_currency: 'USDC',
          network: 'polygon',
          txid: `tx_over_custom_${runId}`,
          is_final: true,
        }),
        { sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP },
      );
      expect(overRes).toMatchObject({
        status: 'settled',
        orderStatus: PaymentOrderStatus.OVERPAID,
        creditsGranted: 2_500,
        overpaid: true,
      });
      const overOrderRow = await db.prisma.paymentOrder.findUniqueOrThrow({
        where: { id: overCustom.order.id },
      });
      expect(overOrderRow.creditsToGrant).toBe(2_500);
      expect(overOrderRow.requiresReview).toBe(true);
      expect(overOrderRow.providerPaidAmount).toBe('35.00');

      // Underpayment (`wrong_amount`): $12.00 on $25.00 invoice -> 0 credits granted, flagged for review, $12.00 preserved!
      const underCustom = await billingService.initiateCustomCreditPurchase(user.id, {
        rawAmount: '25.00',
      });
      expect(underCustom.ok).toBe(true);
      if (!underCustom.ok) return;

      const underRes = await billingService.processVerifiedHeleketWebhook(
        signWebhook({
          type: 'payment',
          uuid: underCustom.order.providerInvoiceId,
          order_id: underCustom.order.orderNumber,
          status: 'wrong_amount',
          amount: '25.00',
          currency: 'USD',
          payment_amount: '12.00',
          payment_amount_usd: '12.00',
          payer_currency: 'USDT',
          network: 'tron',
          txid: `tx_under_custom_${runId}`,
          is_final: true,
        }),
        { sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP },
      );
      expect(underRes).toMatchObject({
        status: 'flagged_for_review',
        orderStatus: PaymentOrderStatus.UNDERPAID,
      });
      expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(4_500);

      // Terminal Invoice Late-Payment Rule (§6):
      // 1) EXPIRED invoice receiving a direct `paid` webhook -> MUST NOT grant credits; moves to REVIEW_REQUIRED!
      const expOrderInit = await billingService.initiateCustomCreditPurchase(user.id, {
        rawAmount: '10.00',
      });
      expect(expOrderInit.ok).toBe(true);
      if (!expOrderInit.ok) return;

      await db.prisma.paymentOrder.update({
        where: { id: expOrderInit.order.id },
        data: { status: PaymentOrderStatus.EXPIRED, expiredAt: new Date() },
      });

      const lateWebhookRes = await billingService.processVerifiedHeleketWebhook(
        signWebhook({
          type: 'payment',
          uuid: expOrderInit.order.providerInvoiceId,
          order_id: expOrderInit.order.orderNumber,
          status: 'paid',
          amount: '10.00',
          currency: 'USD',
          payment_amount: '10.00',
          payment_amount_usd: '10.00',
          payer_currency: 'USDT',
          network: 'tron',
          txid: `tx_late_exp_${runId}`,
          is_final: true,
        }),
        { sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP },
      );
      expect(lateWebhookRes).toMatchObject({
        status: 'flagged_for_review',
        orderStatus: PaymentOrderStatus.REVIEW_REQUIRED,
      });
      expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(4_500);

      // 2) Documented authoritative late-payment reconciliation (`POST /v1/payment/info` + `allowTerminalLatePaymentReconciliation: true`)
      // on a FAILED invoice with genuine final verified txid -> settles atomically once!
      const lateReconInit = await billingService.initiateCustomCreditPurchase(user.id, {
        rawAmount: '10.00',
      });
      expect(lateReconInit.ok).toBe(true);
      if (!lateReconInit.ok) return;

      await db.prisma.paymentOrder.update({
        where: { id: lateReconInit.order.id },
        data: { status: PaymentOrderStatus.FAILED, failedAt: new Date() },
      });
      const mockLate = mockInvoices.get(lateReconInit.order.orderNumber);
      if (mockLate) {
        mockLate.status = 'paid';
        mockLate.payment_amount = '10.00';
        mockLate.payment_amount_usd = '10.00';
        mockLate.payer_currency = 'USDT';
        mockLate.network = 'tron';
        mockLate.txid = `tx_late_recon_${runId}`;
        mockLate.is_final = true;
      }

      const lateReconRes = await reconciliationService.reconcileOrder(
        lateReconInit.order.orderNumber,
        { allowTerminalLatePaymentReconciliation: true },
      );
      expect(lateReconRes).toMatchObject({
        status: 'settled',
        creditsGranted: 1_000,
      });
      expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(5_500);
    }, 90_000);

    it('2. Recovers cleanly from mid-transaction server interruption (zero partial financial allocation), handles concurrent webhooks, reconciles missed webhooks, and provides full audit traceability with zero leaked secrets', async () => {
      const user = await createTestUser('atomicity');
      await activateLifetimeForUser(user);

      // Create custom $15.00 (1,500 credits) invoice
      const init = await billingService.initiateCustomCreditPurchase(user.id, {
        rawAmount: '15.00',
      });
      expect(init.ok).toBe(true);
      if (!init.ok) return;

      // Simulate server interruption / crash inside the Prisma transaction right before commit!
      let shouldCrashTx = true;
      const crashingPrisma = new Proxy(db.prisma, {
        get(target, prop, receiver): unknown {
          if (prop === '$transaction') {
            return async <T>(
              cb: (tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => Promise<T>,
            ): Promise<T> =>
              target.$transaction(async (tx) => {
                const res = await cb(tx);
                if (shouldCrashTx) {
                  shouldCrashTx = false;
                  throw new Error('SIMULATED_SERVER_CRASH_BEFORE_COMMIT');
                }
                return res;
              });
          }
          return Reflect.get(target, prop, receiver) as unknown;
        },
      });

      const crashableBilling = createBillingService({
        prisma: crashingPrisma,
        entitlementService,
        heleketClient,
        logger: pino({ level: 'silent' }),
      });

      const signedPaidWebhook = signWebhook({
        type: 'payment',
        uuid: init.order.providerInvoiceId,
        order_id: init.order.orderNumber,
        status: 'paid',
        amount: '15.00',
        currency: 'USD',
        payment_amount: '15.00',
        payment_amount_usd: '15.00',
        payer_currency: 'USDT',
        network: 'tron',
        txid: `tx_atomic_${runId}`,
        additional_data: JSON.stringify({
          userId: user.id,
          telegramUserId: user.telegramUserId,
          kind: 'CREDIT_PACK',
          invoiceType: InvoiceType.CREDIT_PURCHASE,
          mode: 'custom',
        }),
        is_final: true,
      });

      // Crash occurs before commit -> PostgreSQL rolls back EVERYTHING!
      await expect(
        crashableBilling.processVerifiedHeleketWebhook(signedPaidWebhook, {
          sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
        }),
      ).rejects.toThrow('SIMULATED_SERVER_CRASH_BEFORE_COMMIT');

      // Verify ZERO partial financial allocation in Neon!
      const afterCrashOrder = await db.prisma.paymentOrder.findUniqueOrThrow({
        where: { id: init.order.id },
      });
      expect(afterCrashOrder.status).toBe(PaymentOrderStatus.AWAITING_PAYMENT);
      expect(afterCrashOrder.settledAt).toBeNull();
      expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(2_000);
      expect(
        await db.prisma.creditTransaction.count({ where: { paymentOrderId: init.order.id } }),
      ).toBe(0);

      // Now update mock Heleket state and fire 6 concurrent recovery events (replayed webhooks + distinct txid + reconciliation)
      const mockRec = mockInvoices.get(init.order.orderNumber);
      if (mockRec) {
        mockRec.status = 'paid';
        mockRec.payment_amount = '15.00';
        mockRec.payment_amount_usd = '15.00';
        mockRec.payer_currency = 'USDT';
        mockRec.network = 'tron';
        mockRec.txid = `tx_atomic_${runId}`;
        mockRec.is_final = true;
      }

      const concurrentOutcomes = await Promise.all([
        billingService.processVerifiedHeleketWebhook(signedPaidWebhook, {
          sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
        }),
        billingService.processVerifiedHeleketWebhook(signedPaidWebhook, {
          sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
        }),
        billingService.processVerifiedHeleketWebhook(
          signWebhook({
            type: 'payment',
            uuid: init.order.providerInvoiceId,
            order_id: init.order.orderNumber,
            status: 'paid',
            amount: '15.00',
            currency: 'USD',
            payment_amount: '15.00',
            payment_amount_usd: '15.00',
            payer_currency: 'USDT',
            network: 'tron',
            txid: `tx_atomic_alt_${runId}`,
            is_final: true,
          }),
          { sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP },
        ),
        reconciliationService.reconcileOrder(init.order.orderNumber),
      ]);

      expect(concurrentOutcomes.filter((r) => r.status === 'settled')).toHaveLength(1);
      expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(3_500);
      expect(
        await db.prisma.creditTransaction.count({ where: { paymentOrderId: init.order.id } }),
      ).toBe(1);

      // End-to-end audit trace from Heleket UUID -> internal invoice -> webhook events -> wallet transaction!
      const trace = await billingService.tracePaymentAudit({
        providerInvoiceId: init.order.providerInvoiceId ?? '',
      });
      expect(trace).not.toBeNull();
      expect(trace?.order.orderNumber).toBe(init.order.orderNumber);
      expect(trace?.creditTransactions).toHaveLength(1);
      expect(trace?.creditTransactions[0]?.amount).toBe(1_500);
      expect(trace?.webhookEvents.length).toBeGreaterThanOrEqual(1);

      // Reconciliation queue diagnostics + documented POST /v1/payment/resend + old orphan invoice NEVER grants credits!
      const orphanOrder = await db.prisma.paymentOrder.create({
        data: {
          orderNumber: `ord_cr_orphan_${runId}`,
          userId: user.id,
          telegramUserId: user.telegramUserId,
          kind: 'CREDIT_PACK',
          invoiceType: InvoiceType.CREDIT_PURCHASE,
          amountCents: 2_000,
          currency: 'USD',
          creditsToGrant: 2_000,
          status: PaymentOrderStatus.PENDING,
          expiresAt: new Date(Date.now() - 120_000),
          createdAt: new Date(Date.now() - 7_200_000),
        },
      });

      const queueBefore = await reconciliationService.getReconciliationQueueStatus();
      expect(queueBefore.awaitingReconciliation).toBeGreaterThanOrEqual(1);
      expect(queueBefore.overdueOpenCount).toBeGreaterThanOrEqual(1);

      const sweep = await reconciliationService.reconcilePendingOrdersOnce();
      expect(sweep.expiredLocally).toBeGreaterThanOrEqual(1);
      const expiredOrphan = await db.prisma.paymentOrder.findUniqueOrThrow({
        where: { id: orphanOrder.id },
      });
      expect(expiredOrphan.status).toBe(PaymentOrderStatus.EXPIRED);
      expect((await entitlementService.getAccountEntitlement(user.id)).creditBalance).toBe(3_500);

      // Documented webhook redelivery via POST /v1/payment/resend
      await reconciliationService.requestWebhookResend(init.order.orderNumber);
      expect(resendCalls.some((c) => c.order_id === init.order.orderNumber)).toBe(true);

      // Secret redaction check across ALL emitted logs
      const allLogs = logChunks.join('');
      expect(allLogs).toContain(init.order.orderNumber);
      expect(allLogs).toContain(init.order.providerInvoiceId ?? '');
      expect(allLogs).not.toContain(TEST_API_KEY);
    }, 90_000);
  },
);
