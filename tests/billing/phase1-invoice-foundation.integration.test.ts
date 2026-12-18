import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvalidInvoiceStateTransitionError,
  UNPAID_INVOICE_STATUSES,
} from '../../src/billing/invoice-state-machine.js';
import {
  computeHeleketSignature,
  createHeleketClient,
  OFFICIAL_HELEKET_WEBHOOK_IP,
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
import { createRepositories, type Repositories } from '../../src/repositories/index.js';
import {
  createAdminAuthService,
  createAdminService,
  type AdminActorInput,
  type AdminService,
} from '../../src/services/admin/index.js';
import {
  createBillingService,
  createEntitlementService,
  type BillingService,
  type EntitlementService,
} from '../../src/services/billing/index.js';

const hasDatabaseUrl = Boolean(process.env['DATABASE_URL']);
const describeWithDb = hasDatabaseUrl ? describe : describe.skip;

const TEST_RUN_ID = `p1_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
const HELEKET_API_KEY = 'phase1_foundation_test_key_secret';
const HELEKET_MERCHANT_ID = '00000000-0000-4000-8000-0000000000p1'.replace('p1', '01');
const ADMIN_PASSWORD = 'Phase1!Foundation#StrongPassword2026';
const ADMIN_TG_ID = '991001100';

let tgSeq = Math.floor(Date.now() % 100_000) * 100;
function nextTgId(): string {
  tgSeq += 1;
  return `771${String(tgSeq).padStart(7, '0')}`;
}

function signWebhook(payload: Record<string, unknown>): string {
  const withoutSign: Record<string, unknown> = { ...payload };
  delete withoutSign['sign'];
  const rawWithoutSign = JSON.stringify(withoutSign);
  const sign = computeHeleketSignature(rawWithoutSign, HELEKET_API_KEY);
  return JSON.stringify({ ...withoutSign, sign });
}

describeWithDb('Phase 1: Invoice Database & Financial Foundation (Live Neon PostgreSQL)', () => {
  let db: DatabaseClient;
  let repos: Repositories;
  let entitlementService: EntitlementService;
  let billingService: BillingService;
  let adminService: AdminService;
  let adminActor: AdminActorInput;

  const createdUserIds: string[] = [];
  let invoiceSeq = 0;

  beforeAll(async () => {
    const env = loadEnv({ loadDotenv: true });
    const logger = pino({ level: 'silent' });
    db = createDatabaseClient(env.DATABASE_URL, logger, { maxPoolSize: 4 });
    await db.ping();

    repos = createRepositories(db.prisma);
    entitlementService = createEntitlementService({
      prisma: db.prisma,
      logger,
      adminTelegramUserIds: [ADMIN_TG_ID],
    });
    await entitlementService.ensureDefaultCreditPackages();

    const heleketClient = createHeleketClient({
      merchantId: HELEKET_MERCHANT_ID,
      paymentApiKey: HELEKET_API_KEY,
      allowedWebhookIps: [OFFICIAL_HELEKET_WEBHOOK_IP],
      logger,
      fetchImpl: (_input, init) => {
        invoiceSeq += 1;
        const rawBody = typeof init?.body === 'string' ? init.body : '{}';
        const body = JSON.parse(rawBody) as Record<string, unknown>;
        const orderNumber =
          typeof body['order_id'] === 'string' ? body['order_id'] : `ord_${invoiceSeq}`;
        const amountStr = typeof body['amount'] === 'string' ? body['amount'] : '500.00';
        const currencyStr = typeof body['currency'] === 'string' ? body['currency'] : 'USD';
        const providerInvoiceId = `hk_p1_${TEST_RUN_ID}_${invoiceSeq}`;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              state: 0,
              result: {
                uuid: providerInvoiceId,
                order_id: orderNumber,
                amount: amountStr,
                currency: currencyStr,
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

    billingService = createBillingService({
      prisma: db.prisma,
      entitlementService,
      heleketClient,
      logger,
    });

    const adminAuthService = createAdminAuthService({
      adminPassword: ADMIN_PASSWORD,
      prisma: db.prisma,
      logger,
    });
    const authRes = await adminAuthService.authenticate({
      telegramUserId: ADMIN_TG_ID,
      chatType: 'private',
      password: ADMIN_PASSWORD,
    });
    if (!authRes.ok) {
      throw new Error(`Expected admin auth ok: ${authRes.reason}`);
    }
    adminActor = {
      telegramUserId: ADMIN_TG_ID,
      chatType: 'private',
      sessionId: authRes.session.sessionId,
    };
    adminService = createAdminService({
      prisma: db.prisma,
      entitlementService,
      adminAuthService,
      logger,
    });
  }, 60_000);

  afterAll(async () => {
    try {
      await db.prisma.adminAuditLog.deleteMany({
        where: { adminTelegramUserId: ADMIN_TG_ID },
      });
      if (createdUserIds.length > 0) {
        await db.prisma.paymentWebhookEvent.deleteMany({
          where: {
            paymentOrder: { userId: { in: createdUserIds } },
          },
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

  async function createTestUser(label: string) {
    const user = await db.prisma.user.create({
      data: {
        telegramUserId: nextTgId(),
        username: `p1_${label}_${TEST_RUN_ID}`.slice(0, 32),
        firstName: `P1_${label}`,
        status: UserStatus.ACTIVE,
      },
    });
    createdUserIds.push(user.id);
    return user;
  }

  it('1. Links lifetime & credit invoices cleanly to users, wallet transactions, lifetime entitlements, webhook events, and admin audit logs', async () => {
    const user = await createTestUser('links');

    // 1. Lifetime purchase ($500 -> +2,000 complimentary credits)
    const ltInit = await billingService.initiateLifetimePurchase(user.id);
    expect(ltInit.ok).toBe(true);
    if (!ltInit.ok) throw new Error('Expected lifetime init ok');

    expect(ltInit.order.invoiceType).toBe(InvoiceType.LIFETIME_PURCHASE);
    expect(ltInit.order.kind).toBe(PaymentOrderKind.LIFETIME_ACCESS);
    expect(ltInit.order.provider).toBe(PaymentProvider.HELEKET);
    expect(ltInit.order.telegramUserId).toBe(user.telegramUserId);
    expect(ltInit.order.amountCents).toBe(50_000);
    expect(ltInit.order.currency).toBe('USD');
    expect(ltInit.order.creditsToGrant).toBe(2_000);
    expect(ltInit.order.providerInvoiceId).toBeTruthy();
    expect(ltInit.order.paymentUrl).toContain('https://pay.heleket.com/pay/');

    const ltWebhook = signWebhook({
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
      txid: `tx_p1_lt_${TEST_RUN_ID}`,
      from: 'TPhase1PayerAddress1111111111111',
      additional_data: JSON.stringify({
        userId: user.id,
        telegramUserId: user.telegramUserId,
      }),
    });
    const ltSettle = await billingService.processVerifiedHeleketWebhook(ltWebhook, {
      sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
    });
    expect(ltSettle).toMatchObject({
      status: 'settled',
      orderStatus: PaymentOrderStatus.PAID,
      creditsGranted: 2_000,
      lifetimeActivated: true,
    });

    // Record an invoice-linked admin audit log entry (clearPaymentReviewFlag)
    await adminService.clearPaymentReviewFlag(adminActor, {
      targetUserId: user.id,
      paymentOrderId: ltInit.order.id,
      resolutionNote: 'Phase 1 verified lifetime invoice audit linkage',
    });

    // Verify full relational graph from InvoiceRepository.findByIdWithFinancialLinks!
    const linkedLt = await repos.invoices.findByIdWithFinancialLinks(ltInit.order.id);
    expect(linkedLt).not.toBeNull();
    expect(linkedLt?.user.id).toBe(user.id);
    expect(linkedLt?.user.telegramUserId).toBe(user.telegramUserId);
    expect(linkedLt?.providerTxHash).toBe(`tx_p1_lt_${TEST_RUN_ID}`);
    expect(linkedLt?.providerPayerAddress).toBe('TPhase1PayerAddress1111111111111');
    expect(linkedLt?.paidAt).not.toBeNull();
    expect(linkedLt?.verifiedAt).not.toBeNull();
    expect(linkedLt?.settledAt).not.toBeNull();
    expect(linkedLt?.lifetimeEntitlement?.userId).toBe(user.id);
    expect(linkedLt?.lifetimeEntitlement?.lifetimeActive).toBe(true);
    expect(linkedLt?.creditTransactions).toHaveLength(1);
    expect(linkedLt?.creditTransactions[0]?.type).toBe(CreditTransactionType.LIFETIME_BONUS);
    expect(linkedLt?.creditTransactions[0]?.amount).toBe(2_000);
    expect(linkedLt?.lifetimeEntitlement?.lifetimeBonusGrantTxId).toBe(
      linkedLt?.creditTransactions[0]?.id,
    );
    expect(linkedLt?.webhookEvents).toHaveLength(1);
    expect(linkedLt?.adminAuditLogs).toHaveLength(1);
    expect(linkedLt?.adminAuditLogs[0]?.paymentOrderId).toBe(ltInit.order.id);

    // 2. Credit package purchase ($10 -> 1,000 credits) with immutable package snapshot
    const crInit = await billingService.initiateCreditPackPurchase(user.id, 'pack_1000');
    expect(crInit.ok).toBe(true);
    if (!crInit.ok) throw new Error('Expected credit pack init ok');

    expect(crInit.order.invoiceType).toBe(InvoiceType.CREDIT_PURCHASE);
    expect(crInit.order.kind).toBe(PaymentOrderKind.CREDIT_PACK);
    expect(crInit.order.packageCodeSnapshot).toBe('pack_1000');
    expect(crInit.order.packageNameSnapshot).toBe('1,000 Credits');
    expect(crInit.order.amountCents).toBe(1_000);
    expect(crInit.order.creditsToGrant).toBe(1_000);

    const crWebhook = signWebhook({
      type: 'payment',
      uuid: crInit.order.providerInvoiceId,
      order_id: crInit.order.orderNumber,
      amount: '10.00',
      payment_amount: '10.00',
      payment_amount_usd: '10.00',
      currency: 'USD',
      payer_currency: 'USDT',
      network: 'tron',
      status: 'paid',
      is_final: true,
      txid: `tx_p1_cr_${TEST_RUN_ID}`,
    });
    const crSettle = await billingService.processVerifiedHeleketWebhook(crWebhook, {
      sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
    });
    expect(crSettle).toMatchObject({
      status: 'settled',
      orderStatus: PaymentOrderStatus.PAID,
      creditsGranted: 1_000,
    });

    // Wallet balance strictly equals sum of all recorded wallet transactions
    const ent = await entitlementService.getAccountEntitlement(user.id);
    expect(ent.accessState).toBe(AccountAccessState.LIFETIME_ACTIVE);
    expect(ent.creditBalance).toBe(3_000);
    const allTxs = await db.prisma.creditTransaction.findMany({ where: { userId: user.id } });
    const ledgerSum = allTxs.reduce((acc, row) => acc + row.amount, 0);
    expect(ledgerSum).toBe(3_000);
  }, 60_000);

  it('2. Enforces all 7 invoice statuses, prevents paid->unpaid reversion in app & DB trigger, and enforces duplicate-allocation and balance DB constraints', async () => {
    const user = await createTestUser('invariants');

    // A. PENDING -> CANCELLED via cancelInvoiceForUser
    const invCancel = await repos.invoices.createInvoice({
      userId: user.id,
      telegramUserId: user.telegramUserId,
      invoiceType: InvoiceType.CREDIT_PURCHASE,
      amountCents: 1_000,
      currency: 'USD',
      expectedCredits: 1_000,
      packageCodeSnapshot: 'pack_1000',
      packageNameSnapshot: '1,000 Credits',
    });
    expect(invCancel.status).toBe(PaymentOrderStatus.PENDING);
    const cancelled = await repos.invoices.cancelInvoiceForUser(
      invCancel.id,
      user.id,
      'User cancelled before paying',
    );
    expect(cancelled.status).toBe(PaymentOrderStatus.CANCELLED);
    expect(cancelled.cancelledAt).not.toBeNull();

    // Terminal CANCELLED cannot reopen to PENDING even via raw SQL!
    await expect(
      db.prisma
        .$executeRaw`UPDATE payment_orders SET status = 'PENDING' WHERE id = ${invCancel.id}`,
    ).rejects.toThrow(/TERMINAL_INVOICE_CANNOT_REOPEN/);

    // B. PENDING -> EXPIRED via expireOverduePendingInvoices
    const invExpire = await repos.invoices.createInvoice({
      userId: user.id,
      telegramUserId: user.telegramUserId,
      invoiceType: InvoiceType.CREDIT_PURCHASE,
      amountCents: 1_000,
      currency: 'USD',
      expectedCredits: 1_000,
      expiresAt: new Date(Date.now() - 120_000),
    });
    const expiredCount = await repos.invoices.expireOverduePendingInvoices(new Date());
    expect(expiredCount).toBeGreaterThanOrEqual(1);
    const expiredRow = await repos.invoices.findById(invExpire.id);
    expect(expiredRow?.status).toBe(PaymentOrderStatus.EXPIRED);
    expect(expiredRow?.expiredAt).not.toBeNull();

    // C. PENDING -> FAILED
    const invFail = await repos.invoices.createInvoice({
      userId: user.id,
      telegramUserId: user.telegramUserId,
      invoiceType: InvoiceType.CREDIT_PURCHASE,
      amountCents: 1_000,
      currency: 'USD',
      expectedCredits: 1_000,
    });
    const failedRow = await repos.invoices.transitionStatus({
      invoiceId: invFail.id,
      toStatus: PaymentOrderStatus.FAILED,
      failureReason: 'Simulated provider creation failure',
    });
    expect(failedRow.status).toBe(PaymentOrderStatus.FAILED);
    expect(failedRow.failedAt).not.toBeNull();

    // D. PENDING -> UNDERPAID -> OVERPAID, then PROVE neither app nor raw SQL can revert to ANY unpaid status!
    const invOver = await repos.invoices.createInvoice({
      userId: user.id,
      telegramUserId: user.telegramUserId,
      invoiceType: InvoiceType.LIFETIME_PURCHASE,
      amountCents: 50_000,
      currency: 'USD',
      expectedCredits: 2_000,
    });
    await repos.invoices.transitionStatus({
      invoiceId: invOver.id,
      toStatus: PaymentOrderStatus.UNDERPAID,
    });
    const overpaidRow = await repos.invoices.transitionStatus({
      invoiceId: invOver.id,
      toStatus: PaymentOrderStatus.OVERPAID,
      settledAt: new Date(),
      providerTxHash: `tx_p1_over_${TEST_RUN_ID}`,
    });
    expect(overpaidRow.status).toBe(PaymentOrderStatus.OVERPAID);
    expect(overpaidRow.paidAt).not.toBeNull();

    for (const unpaidStatus of UNPAID_INVOICE_STATUSES) {
      await expect(
        repos.invoices.transitionStatus({
          invoiceId: invOver.id,
          toStatus: unpaidStatus,
        }),
      ).rejects.toBeInstanceOf(InvalidInvoiceStateTransitionError);

      await expect(
        db.prisma.$executeRawUnsafe(
          `UPDATE payment_orders SET status = '${unpaidStatus}'::"PaymentOrderStatus" WHERE id = $1`,
          invOver.id,
        ),
      ).rejects.toThrow(/PAID_INVOICE_CANNOT_REVERT_TO_UNPAID/);
    }

    // Cannot cancel a paid invoice
    await expect(
      repos.invoices.cancelInvoiceForUser(invOver.id, user.id, 'Attempt cancel paid'),
    ).rejects.toThrow(/cannot be cancelled/i);

    // E. Partial unique index blocks duplicate PURCHASED_CREDITS / LIFETIME_BONUS wallet tx per invoice
    await db.prisma.creditTransaction.create({
      data: {
        userId: user.id,
        type: CreditTransactionType.LIFETIME_BONUS,
        category: CreditCategory.LIFETIME_COMPLIMENTARY,
        amount: 2_000,
        balanceAfter: 2_000,
        complimentaryBalanceAfter: 2_000,
        adminComplimentaryBalanceAfter: 0,
        purchasedBalanceAfter: 0,
        idempotencyKey: `p1-first-grant:${invOver.id}`,
        paymentOrderId: invOver.id,
        description: 'First lifetime bonus grant',
      },
    });
    await expect(
      db.prisma.creditTransaction.create({
        data: {
          userId: user.id,
          type: CreditTransactionType.LIFETIME_BONUS,
          category: CreditCategory.LIFETIME_COMPLIMENTARY,
          amount: 2_000,
          balanceAfter: 4_000,
          complimentaryBalanceAfter: 4_000,
          adminComplimentaryBalanceAfter: 0,
          purchasedBalanceAfter: 0,
          idempotencyKey: `p1-duplicate-different-key:${invOver.id}`,
          paymentOrderId: invOver.id,
          description: 'Illegal duplicate bonus grant for same invoice',
        },
      }),
    ).rejects.toThrow(/credit_transactions_unique_invoice_grant_idx|Unique constraint/);

    // F. Database CHECK constraints reject invalid amounts & inconsistent/negative wallet balances
    await expect(
      db.prisma.$executeRaw`
        INSERT INTO payment_orders (id, order_number, user_id, kind, invoice_type, provider, amount_cents, currency, credits_to_grant, status, updated_at)
        VALUES (${`bad_${TEST_RUN_ID}`}, ${`ord_bad_${TEST_RUN_ID}`}, ${user.id}, 'CREDIT_PACK', 'CREDIT_PURCHASE', 'HELEKET', 0, 'USD', 1000, 'PENDING', NOW())
      `,
    ).rejects.toThrow(/payment_orders_amount_cents_positive/);

    await expect(
      db.prisma.userEntitlement.create({
        data: {
          userId: user.id,
          accessState: AccountAccessState.LIFETIME_ACTIVE,
          lifetimeActive: true,
          creditBalance: 500,
          complimentaryCreditBalance: 100,
          adminComplimentaryCreditBalance: 0,
          purchasedCreditBalance: 100, // Sum is 200 != 500!
        },
      }),
    ).rejects.toThrow(/user_entitlements_balance_sum_consistent/);
  }, 60_000);

  it('3. Guarantees pending invoices retain original agreed amount & credits even when billing config/package changes later', async () => {
    const user = await createTestUser('immutability');

    // Create pending lifetime invoice at current $500 / 2,000 credits
    const pendingLt = await billingService.initiateLifetimePurchase(user.id);
    expect(pendingLt.ok).toBe(true);
    if (!pendingLt.ok) throw new Error('Expected pending lifetime ok');
    expect(pendingLt.order.amountCents).toBe(50_000);
    expect(pendingLt.order.creditsToGrant).toBe(2_000);

    // Raw SQL cannot mutate agreed amount_cents or credits_to_grant on the pending invoice!
    await expect(
      db.prisma
        .$executeRaw`UPDATE payment_orders SET amount_cents = 75000 WHERE id = ${pendingLt.order.id}`,
    ).rejects.toThrow(/INVOICE_COMMERCIAL_TERMS_IMMUTABLE/);
    await expect(
      db.prisma
        .$executeRaw`UPDATE payment_orders SET credits_to_grant = 5000 WHERE id = ${pendingLt.order.id}`,
    ).rejects.toThrow(/INVOICE_COMMERCIAL_TERMS_IMMUTABLE/);

    // Temporarily change global BillingConfig lifetime price ($500 -> $600) and immediately verify pending invoice is untouched
    const originalConfig = await entitlementService.getBillingConfig();
    try {
      await entitlementService.updateBillingConfig({
        adminActorId: ADMIN_TG_ID,
        lifetimePriceCents: 60_000,
      });

      const reloaded = await repos.invoices.findById(pendingLt.order.id);
      expect(reloaded?.amountCents).toBe(50_000);
      expect(reloaded?.creditsToGrant).toBe(2_000);
      expect(reloaded?.currency).toBe('USD');

      // Settling the pre-existing $500 invoice still settles at its original agreed $500 / 2,000 credits!
      const settleWh = signWebhook({
        type: 'payment',
        uuid: pendingLt.order.providerInvoiceId,
        order_id: pendingLt.order.orderNumber,
        amount: '500.00',
        payment_amount: '500.00',
        payment_amount_usd: '500.00',
        currency: 'USD',
        payer_currency: 'USDT',
        network: 'tron',
        status: 'paid',
        is_final: true,
        txid: `tx_p1_immut_${TEST_RUN_ID}`,
      });
      const settled = await billingService.processVerifiedHeleketWebhook(settleWh, {
        sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP,
      });
      expect(settled).toMatchObject({
        status: 'settled',
        creditsGranted: 2_000,
        lifetimeActivated: true,
      });
    } finally {
      // Strictly restore original $500 / 2,000 config!
      await entitlementService.updateBillingConfig({
        adminActorId: ADMIN_TG_ID,
        lifetimePriceCents: originalConfig.lifetimePriceCents,
        lifetimeBonusCredits: originalConfig.lifetimeBonusCredits,
        creditsPerUsd: originalConfig.creditsPerUsd,
      });
    }
  }, 60_000);
});
