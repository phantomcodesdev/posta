import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../src/config/logger.js';
import { createDatabaseClient, type DatabaseClient } from '../../src/database/prisma.js';
import {
  AccountAccessState,
  CreditTransactionType,
  DestinationStatus,
  PaymentOrderKind,
  PaymentOrderStatus,
  PaymentProvider,
} from '../../src/generated/prisma/client.js';
import { createRepositories, type Repositories } from '../../src/repositories/index.js';
import {
  computeHeleketSignature,
  createBillingService,
  createEntitlementService,
  createHeleketClient,
  type BillingService,
  type EntitlementService,
  type HeleketClient,
} from '../../src/services/billing/index.js';
import { createUserReportingService } from '../../src/services/reporting/reporting.service.js';
import { createSourcePostIngestionService } from '../../src/services/source/source-post-ingestion.service.js';

dotenv.config({ quiet: true });

const DATABASE_URL = process.env['DATABASE_URL'];
const TEST_RUN_ID = randomUUID().slice(0, 8);
const RUN_SEED = Number.parseInt(TEST_RUN_ID, 16) % 100_000;
const HELEKET_MERCHANT_ID = '11111111-2222-3333-4444-555555555555';
const HELEKET_API_KEY = `hk_test_secret_${TEST_RUN_ID}`;
const ADMIN_ACTOR_ID = '999000111';

function makeTgUserId(offset: number): string {
  return String(8_600_000_000 + RUN_SEED * 100 + offset);
}

function makeSignedHeleketWebhook(payload: Record<string, unknown>): string {
  const sign = computeHeleketSignature(JSON.stringify(payload), HELEKET_API_KEY);
  return JSON.stringify({ ...payload, sign });
}

describe('Phase 2: $500 lifetime access, 2,000 bonus credits, exemptions, suspensions & ledger persistence (Neon PostgreSQL)', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
  const createdUserIds: string[] = [];
  const notifications: Array<{ telegramUserId: string; text: string }> = [];

  let db: DatabaseClient | undefined;
  let repos: Repositories | undefined;
  let heleketClient: HeleketClient;
  let entitlementService: EntitlementService;
  let billingService: BillingService;
  let invoiceSeq = 1;

  beforeAll(async () => {
    if (!DATABASE_URL) {
      throw new Error('DATABASE_URL is required for Phase 2 Neon integration tests');
    }

    db = createDatabaseClient(DATABASE_URL, logger);
    await db.ping();
    repos = createRepositories(db.prisma);

    const mockFetch: typeof fetch = vi.fn<typeof fetch>((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const bodyStr = typeof init?.body === 'string' ? init.body : '{}';
      const reqBody = JSON.parse(bodyStr) as {
        order_id?: string;
        uuid?: string;
        amount?: string;
        currency?: string;
      };

      if (url.endsWith('/v1/payment/info')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              state: 0,
              result: {
                uuid: reqBody.uuid ?? `hk_inv_${TEST_RUN_ID}_1`,
                order_id: reqBody.order_id ?? 'unknown',
                status: 'paid',
                amount: '500.00',
                currency: 'USD',
                payment_amount: '500.00',
                payer_currency: 'USDT',
                txid: `0xtx_${TEST_RUN_ID}`,
                is_final: true,
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
      }

      const invUuid = `hk_inv_${TEST_RUN_ID}_${invoiceSeq++}`;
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
      },
      adminTelegramUserIds: [ADMIN_ACTOR_ID],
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
  }, 30_000);

  afterAll(async () => {
    if (!db) {
      return;
    }
    try {
      if (createdUserIds.length > 0) {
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

  it('verifies unpaid blocking, $500 Heleket purchase, exact 2,000 bonus credits, duplicate webhooks, repeated jobs, restart durability, purchased credit separation, exemptions, suspensions, and dispute review flagging', async () => {
    if (!db || !repos) {
      throw new Error('Database client not initialized');
    }

    const prisma = db.prisma;

    // Create 3 distinct users: Lifetime Buyer (A), Exempt User (B), Unpaid User (C)
    const [userA, userB, userC] = await Promise.all([
      repos.users.upsertByTelegramUserId({
        telegramUserId: makeTgUserId(1),
        firstName: 'LifetimeAlice',
      }),
      repos.users.upsertByTelegramUserId({
        telegramUserId: makeTgUserId(2),
        firstName: 'ExemptBob',
      }),
      repos.users.upsertByTelegramUserId({
        telegramUserId: makeTgUserId(3),
        firstName: 'UnpaidCharlie',
      }),
    ]);
    createdUserIds.push(userA.id, userB.id, userC.id);

    const sharedSourceChanId = `-100${9_500_000_000 + RUN_SEED * 10 + 1}`;
    const destAChanId = `-100${9_500_000_000 + RUN_SEED * 10 + 2}`;
    const destBChanId = `-100${9_500_000_000 + RUN_SEED * 10 + 3}`;
    const destCChanId = `-100${9_500_000_000 + RUN_SEED * 10 + 4}`;

    const [, , , destA, destB, destC] = await Promise.all([
      repos.sources.registerActiveForUser({
        userId: userA.id,
        telegramChannelId: sharedSourceChanId,
        title: 'Shared Signal Source',
      }),
      repos.sources.registerActiveForUser({
        userId: userB.id,
        telegramChannelId: sharedSourceChanId,
        title: 'Shared Signal Source',
      }),
      repos.sources.registerActiveForUser({
        userId: userC.id,
        telegramChannelId: sharedSourceChanId,
        title: 'Shared Signal Source',
      }),
      repos.destinations.createForUser({
        userId: userA.id,
        telegramChannelId: destAChanId,
        title: 'Alice PT Dest',
        targetLanguage: 'pt',
        botCanPost: true,
      }),
      repos.destinations.createForUser({
        userId: userB.id,
        telegramChannelId: destBChanId,
        title: 'Bob ES Dest',
        targetLanguage: 'es',
        botCanPost: true,
      }),
      repos.destinations.createForUser({
        userId: userC.id,
        telegramChannelId: destCChanId,
        title: 'Charlie FR Dest',
        targetLanguage: 'fr',
        botCanPost: true,
      }),
    ]);

    const ingestionService = createSourcePostIngestionService({
      sourceRepository: repos.sources,
      incomingMessageRepository: repos.incomingMessages,
      entitlementService,
      logger,
    });

    const reportingService = createUserReportingService({
      deliveries: repos.deliveries,
      sources: repos.sources,
      destinations: repos.destinations,
      entitlementService,
      logger,
    });

    // 1. User without lifetime access -> PAYMENT_REQUIRED, cannot distribute, cannot buy credit packs
    const initialA = await entitlementService.getAccountEntitlement(userA.id);
    expect(initialA.accessState).toBe(AccountAccessState.PAYMENT_REQUIRED);
    expect(initialA.lifetimeActive).toBe(false);
    expect(initialA.creditBalance).toBe(0);

    const unpaidEligibility = await entitlementService.checkDistributionEligibility({
      userId: userA.id,
      destinationId: destA.id,
    });
    expect(unpaidEligibility.eligible).toBe(false);
    if (!unpaidEligibility.eligible) {
      expect(unpaidEligibility.reason).toBe('PAYMENT_REQUIRED');
    }

    const unpaidIngest = await ingestionService.handleChannelUpdate({
      update_id: 950_001,
      channel_post: {
        message_id: 101,
        date: Math.floor(Date.now() / 1000),
        chat: { id: Number(sharedSourceChanId), type: 'channel', title: 'Shared Signal Source' },
        text: 'Blocked while all users are PAYMENT_REQUIRED',
      },
    });
    expect(unpaidIngest).toMatchObject({ status: 'ignored', reason: 'ENTITLEMENT_INELIGIBLE' });

    const unpaidCreditPack = await billingService.initiateCreditPackPurchase(userA.id, 'pack_1000');
    expect(unpaidCreditPack.ok).toBe(false);
    if (!unpaidCreditPack.ok) {
      expect(unpaidCreditPack.reason).toBe('PAYMENT_REQUIRED');
    }

    // 2. Successful $500 lifetime purchase via Heleket -> creates unique order + invoice
    const purchaseInit = await billingService.initiateLifetimePurchase(userA.id);
    expect(purchaseInit.ok).toBe(true);
    if (!purchaseInit.ok) {
      throw new Error(`Expected lifetime purchase init to succeed: ${purchaseInit.reason}`);
    }
    expect(purchaseInit.order.amountCents).toBe(50_000);
    expect(purchaseInit.order.currency).toBe('USD');
    expect(purchaseInit.order.creditsToGrant).toBe(2_000);
    expect(purchaseInit.order.provider).toBe(PaymentProvider.HELEKET);
    expect(purchaseInit.order.status).toBe(PaymentOrderStatus.AWAITING_PAYMENT);
    expect(purchaseInit.paymentUrl).toContain('https://pay.heleket.com/pay/');

    // Unverified / forged webhook signature MUST be rejected and NOT grant access
    const forgedWebhook = await billingService.processVerifiedHeleketWebhook(
      JSON.stringify({
        uuid: purchaseInit.order.providerInvoiceId,
        order_id: purchaseInit.order.orderNumber,
        status: 'paid',
        amount: '500.00',
        currency: 'USD',
        sign: '00000000000000000000000000000000',
      }),
    );
    expect(forgedWebhook).toMatchObject({ status: 'rejected', reason: 'INVALID_SIGNATURE' });
    expect((await entitlementService.getAccountEntitlement(userA.id)).accessState).toBe(
      AccountAccessState.PAYMENT_REQUIRED,
    );

    // Verified Heleket webhook settles order, activates LIFETIME_ACTIVE, and grants EXACTLY 2,000 complimentary credits!
    const validLifetimeWebhook = makeSignedHeleketWebhook({
      uuid: purchaseInit.order.providerInvoiceId,
      order_id: purchaseInit.order.orderNumber,
      status: 'paid',
      amount: '500.00',
      currency: 'USD',
      payment_amount: '500.00',
      payer_currency: 'USDT',
      txid: `0xlife_${TEST_RUN_ID}`,
      is_final: true,
    });

    const settled = await billingService.processVerifiedHeleketWebhook(validLifetimeWebhook);
    expect(settled.status).toBe('settled');
    if (settled.status === 'settled') {
      expect(settled.lifetimeActivated).toBe(true);
      expect(settled.creditsGranted).toBe(2_000);
      expect(settled.creditTransactionId).not.toBeNull();
    }

    expect(notifications.some((n) => n.telegramUserId === userA.telegramUserId)).toBe(true);

    const activeA = await entitlementService.getAccountEntitlement(userA.id);
    expect(activeA.accessState).toBe(AccountAccessState.LIFETIME_ACTIVE);
    expect(activeA.lifetimeActive).toBe(true);
    expect(activeA.lifetimePurchasedAt).not.toBeNull();
    expect(activeA.lifetimePaymentOrderId).toBe(purchaseInit.order.id);
    expect(activeA.lifetimePaymentAmountCents).toBe(50_000);
    expect(activeA.lifetimePaymentCurrency).toBe('USD');
    expect(activeA.lifetimePaymentProvider).toBe(PaymentProvider.HELEKET);
    expect(activeA.lifetimeBonusCreditsGranted).toBe(2_000);
    expect(activeA.lifetimeBonusGrantTxId).not.toBeNull();
    expect(activeA.creditBalance).toBe(2_000);
    expect(activeA.complimentaryCreditBalance).toBe(2_000);
    expect(activeA.purchasedCreditBalance).toBe(0);

    // 3. Duplicate webhook (sequential AND concurrent) + repeated payment-processing job -> ZERO duplicate credits!
    const [dup1, dup2, repeatedJob] = await Promise.all([
      billingService.processVerifiedHeleketWebhook(validLifetimeWebhook),
      billingService.processVerifiedHeleketWebhook(validLifetimeWebhook),
      billingService.reverifyOrderWithProvider(purchaseInit.order.orderNumber),
    ]);
    expect(dup1.status).toBe('duplicate_ignored');
    expect(dup2.status).toBe('duplicate_ignored');
    expect(repeatedJob.status).toBe('duplicate_ignored');

    const bonusTransactions = await prisma.creditTransaction.findMany({
      where: { userId: userA.id, type: CreditTransactionType.LIFETIME_BONUS },
    });
    expect(bonusTransactions).toHaveLength(1);
    expect(bonusTransactions[0]?.amount).toBe(2_000);
    expect(bonusTransactions[0]?.paymentOrderId).toBe(purchaseInit.order.id);

    // 4. Existing lifetime user attempting to purchase lifetime access again -> BLOCKED!
    const secondLifetimeAttempt = await billingService.initiateLifetimePurchase(userA.id);
    expect(secondLifetimeAttempt.ok).toBe(false);
    if (!secondLifetimeAttempt.ok) {
      expect(secondLifetimeAttempt.reason).toBe('ALREADY_LIFETIME_ACTIVE');
    }

    // 5. Purchased credits remain completely separate from complimentary credits!
    const packInit = await billingService.initiateCreditPackPurchase(userA.id, 'pack_1000');
    expect(packInit.ok).toBe(true);
    if (!packInit.ok) {
      throw new Error(`Expected credit pack init to succeed: ${packInit.reason}`);
    }
    const packWebhook = makeSignedHeleketWebhook({
      uuid: packInit.order.providerInvoiceId,
      order_id: packInit.order.orderNumber,
      status: 'paid_over',
      amount: '10.00',
      currency: 'USD',
      payment_amount: '10.10',
      payer_currency: 'USDT',
      txid: `0xpack_${TEST_RUN_ID}`,
      is_final: true,
    });
    const packSettled = await billingService.processVerifiedHeleketWebhook(packWebhook);
    expect(packSettled.status).toBe('settled');

    // Duplicate credit pack webhook also ignored
    const packDup = await billingService.processVerifiedHeleketWebhook(packWebhook);
    expect(packDup.status).toBe('duplicate_ignored');

    const afterPackA = await entitlementService.getAccountEntitlement(userA.id);
    expect(afterPackA.creditBalance).toBe(3_000);
    expect(afterPackA.complimentaryCreditBalance).toBe(2_000);
    expect(afterPackA.purchasedCreditBalance).toBe(1_000);

    // Verify ledger distinguishes LIFETIME_BONUS vs PURCHASED_CREDITS
    const ledgerA = await billingService.listCreditTransactions(userA.id, 10);
    expect(ledgerA.map((t) => `${t.type}:${t.amount}`).sort()).toEqual(
      ['LIFETIME_BONUS:2000', 'PURCHASED_CREDITS:1000'].sort(),
    );

    // 6. Delivery credit consumption deducts idempotently & checks destination ownership
    const crossTenantDestCheck = await entitlementService.checkDistributionEligibility({
      userId: userA.id,
      destinationId: destB.id, // Owned by User B!
    });
    expect(crossTenantDestCheck.eligible).toBe(false);
    if (!crossTenantDestCheck.eligible) {
      expect(crossTenantDestCheck.reason).toBe('DESTINATION_NOT_OWNED');
    }

    const fakeDeliveryId = `dl_test_${TEST_RUN_ID}`;
    const debit1 = await entitlementService.consumeDeliveryCredits({
      userId: userA.id,
      deliveryId: fakeDeliveryId,
    });
    expect(debit1.ok).toBe(true);
    if (debit1.ok) {
      expect(debit1.deductedCredits).toBe(1);
      expect(debit1.remainingBalance).toBe(2_999);
      expect(debit1.complimentaryRemaining).toBe(1_999);
      expect(debit1.purchasedRemaining).toBe(1_000);
    }

    // Replaying credit debit for the same deliveryId is 100% idempotent (zero double charge!)
    const debitReplay = await entitlementService.consumeDeliveryCredits({
      userId: userA.id,
      deliveryId: fakeDeliveryId,
    });
    expect(debitReplay.ok).toBe(true);
    if (debitReplay.ok) {
      expect(debitReplay.alreadyDeducted).toBe(true);
      expect(debitReplay.remainingBalance).toBe(2_999);
    }

    // 7. EXEMPT user (User B): no lifetime purchase needed, 0 credit deductions, deliveries still recorded!
    await expect(
      entitlementService.grantExemption({
        targetUserId: userB.id,
        adminActorId: '111222333', // Unauthorized actor!
      }),
    ).rejects.toThrow();

    const exemptB = await entitlementService.grantExemption({
      targetUserId: userB.id,
      adminActorId: ADMIN_ACTOR_ID,
      reason: 'VIP founding operator',
    });
    expect(exemptB.accessState).toBe(AccountAccessState.EXEMPT);
    expect(exemptB.isExempt).toBe(true);
    expect(exemptB.creditBalance).toBe(0);

    const exemptEligibility = await entitlementService.checkDistributionEligibility({
      userId: userB.id,
      destinationId: destB.id,
    });
    expect(exemptEligibility).toMatchObject({
      eligible: true,
      accessState: 'EXEMPT',
      isExempt: true,
      requiredCredits: 0,
    });

    const exemptDebit = await entitlementService.consumeDeliveryCredits({
      userId: userB.id,
      deliveryId: `dl_exempt_${TEST_RUN_ID}`,
    });
    expect(exemptDebit).toMatchObject({
      ok: true,
      exempted: true,
      deductedCredits: 0,
      remainingBalance: 0,
    });

    // Shared source post ingests ONLY for eligible users (User A LIFETIME_ACTIVE + User B EXEMPT), NEVER unpaid User C!
    const sharedPostRes = await ingestionService.handleChannelUpdate({
      update_id: 950_002,
      channel_post: {
        message_id: 102,
        date: Math.floor(Date.now() / 1000),
        chat: { id: Number(sharedSourceChanId), type: 'channel', title: 'Shared Signal Source' },
        text: 'Eligible users only post',
      },
    });
    expect(sharedPostRes.status).toBe('accepted');
    if (sharedPostRes.status === 'accepted') {
      expect(sharedPostRes.contexts.map((c) => c.userId).sort()).toEqual(
        [userA.id, userB.id].sort(),
      );
    }

    // 8. SUSPENDED overrides BOTH EXEMPT (User B) and LIFETIME_ACTIVE (User A)!
    const suspendedB = await entitlementService.suspendAccount({
      targetUserId: userB.id,
      adminActorId: ADMIN_ACTOR_ID,
      reason: 'Abuse hold',
    });
    expect(suspendedB.accessState).toBe(AccountAccessState.SUSPENDED);
    expect(suspendedB.isExempt).toBe(true); // Exemption flag retained, overridden by suspension!

    const suspendedBElig = await entitlementService.checkDistributionEligibility({
      userId: userB.id,
      destinationId: destB.id,
    });
    expect(suspendedBElig.eligible).toBe(false);
    if (!suspendedBElig.eligible) {
      expect(suspendedBElig.reason).toBe('ACCOUNT_SUSPENDED');
    }

    const suspendedA = await entitlementService.suspendAccount({
      targetUserId: userA.id,
      adminActorId: ADMIN_ACTOR_ID,
      reason: 'Temporary compliance hold',
    });
    expect(suspendedA.accessState).toBe(AccountAccessState.SUSPENDED);
    expect(suspendedA.lifetimeActive).toBe(true); // Lifetime retained, overridden by suspension!

    const suspendedAElig = await entitlementService.checkDistributionEligibility({
      userId: userA.id,
      destinationId: destA.id,
    });
    expect(suspendedAElig.eligible).toBe(false);
    if (!suspendedAElig.eligible) {
      expect(suspendedAElig.reason).toBe('ACCOUNT_SUSPENDED');
    }

    // Create a FAILED delivery for unpaid User C and verify manual retry is blocked by PAYMENT_REQUIRED!
    const sourceC = await repos.sources.findActiveByUserId(userC.id);
    if (!sourceC) {
      throw new Error('Expected active source for User C');
    }
    const failedIncomingC = await repos.incomingMessages.recordIdempotently({
      userId: userC.id,
      sourceId: sourceC.id,
      telegramChannelId: sharedSourceChanId,
      telegramMessageId: '103',
      messageType: 'TEXT',
      textContent: 'Retry test',
      sourcePublishedAt: new Date(),
    });
    const failedDeliveryC = await prisma.delivery.create({
      data: {
        userId: userC.id,
        incomingMessageId: failedIncomingC.message.id,
        destinationId: destC.id,
        idempotencyKey: `retry-gate:${userC.id}:${failedIncomingC.message.id}:${destC.id}`,
        status: 'FAILED',
        lastError: 'Prior failure',
      },
    });
    const retryUnpaidRes = await reportingService.retryFailedDelivery(userC.id, failedDeliveryC.id);
    expect(retryUnpaidRes.ok).toBe(false);
    if (!retryUnpaidRes.ok) {
      expect(retryUnpaidRes.reason).toBe('PAYMENT_REQUIRED');
    }

    // Restoring suspended User A and User B restores their exact underlying LIFETIME_ACTIVE and EXEMPT states!
    const restoredA = await entitlementService.restoreSuspendedAccount({
      targetUserId: userA.id,
      adminActorId: ADMIN_ACTOR_ID,
    });
    expect(restoredA.accessState).toBe(AccountAccessState.LIFETIME_ACTIVE);

    const restoredB = await entitlementService.restoreSuspendedAccount({
      targetUserId: userB.id,
      adminActorId: ADMIN_ACTOR_ID,
    });
    expect(restoredB.accessState).toBe(AccountAccessState.EXEMPT);

    // 9. Lifetime access & balances persist across full service restart (brand-new EntitlementService & BillingService instances)
    const restartedEntitlementService = createEntitlementService({
      prisma,
      logger,
      adminTelegramUserIds: [ADMIN_ACTOR_ID],
    });
    const restartedBillingService = createBillingService({
      prisma,
      entitlementService: restartedEntitlementService,
      heleketClient,
      logger,
    });

    const afterRestartA = await restartedEntitlementService.getAccountEntitlement(userA.id);
    expect(afterRestartA.accessState).toBe(AccountAccessState.LIFETIME_ACTIVE);
    expect(afterRestartA.lifetimeActive).toBe(true);
    expect(afterRestartA.lifetimePaymentOrderId).toBe(purchaseInit.order.id);
    expect(afterRestartA.lifetimeBonusCreditsGranted).toBe(2_000);
    expect(afterRestartA.creditBalance).toBe(2_999);
    expect(afterRestartA.complimentaryCreditBalance).toBe(1_999);
    expect(afterRestartA.purchasedCreditBalance).toBe(1_000);

    const restartOrdersA = await restartedBillingService.listPaymentHistory(userA.id);
    expect(restartOrdersA.map((o) => o.kind).sort()).toEqual(
      [PaymentOrderKind.CREDIT_PACK, PaymentOrderKind.LIFETIME_ACCESS].sort(),
    );

    // 10. Payment dispute / reversal flags account for review and NEVER silently deletes credit ledger history!
    const disputeWebhook = makeSignedHeleketWebhook({
      uuid: purchaseInit.order.providerInvoiceId,
      order_id: purchaseInit.order.orderNumber,
      status: 'refund_paid',
      amount: '500.00',
      currency: 'USD',
      is_final: true,
    });
    const disputeRes = await restartedBillingService.processVerifiedHeleketWebhook(disputeWebhook);
    expect(disputeRes.status).toBe('flagged_for_review');

    const flaggedA = await restartedEntitlementService.getAccountEntitlement(userA.id);
    expect(flaggedA.flaggedForReview).toBe(true);
    expect(flaggedA.reviewReason).toContain(purchaseInit.order.orderNumber);

    const preservedLedger = await restartedBillingService.listCreditTransactions(userA.id, 20);
    expect(preservedLedger.some((tx) => tx.type === CreditTransactionType.LIFETIME_BONUS)).toBe(
      true,
    );
    expect(preservedLedger.some((tx) => tx.type === CreditTransactionType.PURCHASED_CREDITS)).toBe(
      true,
    );
    expect(
      preservedLedger.some((tx) => tx.type === CreditTransactionType.REFUND_REVERSAL_FLAG),
    ).toBe(true);

    // Verify paused destination is also rejected by centralized entitlement check
    await repos.destinations.updateStatusForUser(destA.id, userA.id, DestinationStatus.PAUSED);
    const pausedDestElig = await restartedEntitlementService.checkDistributionEligibility({
      userId: userA.id,
      destinationId: destA.id,
    });
    expect(pausedDestElig.eligible).toBe(false);
    if (!pausedDestElig.eligible) {
      expect(pausedDestElig.reason).toBe('DESTINATION_INACTIVE');
    }
  }, 60_000);
});
