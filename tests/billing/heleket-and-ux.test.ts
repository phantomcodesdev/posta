import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { Telegraf, Telegram } from 'telegraf';
import type { InlineKeyboardMarkup, Update, UserFromGetMe } from 'telegraf/types';
import { describe, expect, it, vi } from 'vitest';
import { createBotService, type BotContext } from '../../src/bot/index.js';
import { createInMemorySessionStore } from '../../src/bot/session/session.store.js';
import {
  buildCreditHistoryPageCallbackData,
  buildCreditPackCallbackData,
  buildMenuCallbackData,
  parseCallbackData,
} from '../../src/bot/validation/input.schemas.js';
import { parseEnv } from '../../src/config/env.js';
import { createLogger } from '../../src/config/logger.js';
import {
  AccountAccessState,
  CreditCategory,
  CreditTransactionType,
  InvoiceType,
  PaymentOrderKind,
  PaymentOrderStatus,
  PaymentProvider,
  UserStatus,
  type CreditTransaction,
  type PaymentOrder,
  type User,
} from '../../src/generated/prisma/client.js';
import { createHealthRequestHandler } from '../../src/health/index.js';
import type { UpsertUserInput, UserRepository } from '../../src/repositories/user.repository.js';
import {
  CREDIT_PACKS,
  calculateCustomCreditPurchase,
  classifyHeleketStatus,
  computeHeleketSignature,
  createHeleketClient,
  resolveEffectiveAccessState,
  type AccountEntitlementSnapshot,
  type BillingService,
  type EntitlementService,
} from '../../src/services/billing/index.js';
import { createUserService } from '../../src/services/user/user.service.js';

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 888_222_111,
  is_bot: true,
  first_name: 'Posta Billing Bot',
  username: 'posta_billing_test_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

function makeSnapshot(
  accessState: AccountAccessState,
  overrides: Partial<AccountEntitlementSnapshot> = {},
): AccountEntitlementSnapshot {
  const isLifetime = accessState === AccountAccessState.LIFETIME_ACTIVE;
  const isExempt = accessState === AccountAccessState.EXEMPT;
  const isSuspended = accessState === AccountAccessState.SUSPENDED;
  return {
    userId: 'usr_1',
    telegramUserId: '501001',
    accessState,
    lifetimeActive: isLifetime,
    lifetimePurchasedAt: isLifetime ? new Date('2026-11-26T10:00:00.000Z') : null,
    lifetimePaymentOrderId: isLifetime ? 'po_life_1' : null,
    lifetimePaymentAmountCents: isLifetime ? 50_000 : null,
    lifetimePaymentCurrency: isLifetime ? 'USD' : null,
    lifetimePaymentProvider: isLifetime ? PaymentProvider.HELEKET : null,
    lifetimeBonusGrantTxId: isLifetime ? 'ctx_bonus_1' : null,
    lifetimeBonusCreditsGranted: isLifetime ? 2_000 : 0,
    creditBalance: isLifetime ? 2_000 : 0,
    availableCreditBalance: isLifetime ? 2_000 : 0,
    reservedCreditBalance: 0,
    complimentaryCreditBalance: isLifetime ? 2_000 : 0,
    adminComplimentaryCreditBalance: 0,
    purchasedCreditBalance: 0,
    activeExpiringAdminGrants: [],
    isExempt,
    exemptGrantedAt: isExempt ? new Date('2026-11-26T09:00:00.000Z') : null,
    exemptReason: isExempt ? 'Partner complimentary access' : null,
    isSuspended,
    suspendedAt: isSuspended ? new Date('2026-11-26T11:00:00.000Z') : null,
    suspensionReason: isSuspended ? 'Terms violation' : null,
    flaggedForReview: false,
    reviewReason: null,
    reviewFlaggedAt: null,
    billingConfig: {
      lifetimePriceCents: 50_000,
      lifetimeCurrency: 'USD',
      lifetimeBonusCredits: 2_000,
      creditsPerDelivery: 1,
      creditsPerUsd: 100,
      minCreditPurchaseCredits: 1_000,
      minCreditPurchaseCents: 1_000,
    },
    ...overrides,
  };
}

let seqId = 1_000;
function makeCommandUpdate(userId: number, command: string): Update {
  const id = seqId++;
  return {
    update_id: id,
    message: {
      message_id: id,
      date: Math.floor(Date.now() / 1000),
      chat: { id: userId, type: 'private', first_name: 'Alice' },
      from: { id: userId, is_bot: false, first_name: 'Alice' },
      text: command,
      entities: [{ offset: 0, length: command.length, type: 'bot_command' }],
    },
  };
}

function makeCallbackUpdate(userId: number, data: string): Update {
  const id = seqId++;
  return {
    update_id: id,
    callback_query: {
      id: `cb_b_${id}`,
      from: { id: userId, is_bot: false, first_name: 'Alice' },
      chat_instance: `ci_${userId}`,
      data,
      message: {
        message_id: id,
        date: Math.floor(Date.now() / 1000),
        chat: { id: userId, type: 'private', first_name: 'Alice' },
        text: 'Menu',
      },
    },
  };
}

describe('Phase 2: Heleket signature verification, access precedence & bot billing UX', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });

  it('defaults protected env billing config to USD 500 lifetime access and 2,000 bonus credits', () => {
    const env = parseEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/posta',
      REDIS_URL: 'redis://localhost:6379',
      BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
    });

    expect(env.LIFETIME_ACCESS_PRICE_CENTS).toBe(50_000);
    expect(env.LIFETIME_ACCESS_CURRENCY).toBe('USD');
    expect(env.LIFETIME_BONUS_CREDITS).toBe(2_000);
    expect(env.CREDITS_PER_DELIVERY).toBe(1);
    expect(env.HELEKET_WEBHOOK_PATH).toBe('/payments/heleket/webhook');

    const customEnv = parseEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/posta',
      REDIS_URL: 'redis://localhost:6379',
      BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
      LIFETIME_ACCESS_PRICE_USD: '650',
      LIFETIME_BONUS_CREDITS: '2500',
    });
    expect(customEnv.LIFETIME_ACCESS_PRICE_CENTS).toBe(65_000);
    expect(customEnv.LIFETIME_BONUS_CREDITS).toBe(2_500);
  });

  it('enforces canonical access state precedence: SUSPENDED > EXEMPT > LIFETIME_ACTIVE > PAYMENT_REQUIRED', () => {
    expect(
      resolveEffectiveAccessState({
        userStatus: UserStatus.ACTIVE,
        isSuspended: false,
        isExempt: false,
        lifetimeActive: false,
      }),
    ).toBe(AccountAccessState.PAYMENT_REQUIRED);

    expect(
      resolveEffectiveAccessState({
        userStatus: UserStatus.ACTIVE,
        isSuspended: false,
        isExempt: false,
        lifetimeActive: true,
      }),
    ).toBe(AccountAccessState.LIFETIME_ACTIVE);

    expect(
      resolveEffectiveAccessState({
        userStatus: UserStatus.ACTIVE,
        isSuspended: false,
        isExempt: true,
        lifetimeActive: false,
      }),
    ).toBe(AccountAccessState.EXEMPT);

    // Suspension MUST override BOTH exemption and lifetime access!
    expect(
      resolveEffectiveAccessState({
        userStatus: UserStatus.ACTIVE,
        isSuspended: true,
        isExempt: true,
        lifetimeActive: true,
      }),
    ).toBe(AccountAccessState.SUSPENDED);

    expect(
      resolveEffectiveAccessState({
        userStatus: UserStatus.SUSPENDED,
        isSuspended: false,
        isExempt: true,
        lifetimeActive: true,
      }),
    ).toBe(AccountAccessState.SUSPENDED);
  });

  it('signs Heleket invoice requests and verifies valid/tampered/IP-restricted webhooks accurately', async () => {
    const apiKey = 'test_heleket_secret_key_999';
    const merchantId = '11111111-2222-3333-4444-555555555555';
    const capturedHeaders: Record<string, string>[] = [];

    const mockFetch: typeof fetch = vi.fn<typeof fetch>((_input, init) => {
      capturedHeaders.push(
        init?.headers && !Array.isArray(init.headers)
          ? (init.headers as Record<string, string>)
          : {},
      );
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      const parsedBody = JSON.parse(bodyStr) as { order_id: string };
      return Promise.resolve(
        new Response(
          JSON.stringify({
            state: 0,
            result: {
              uuid: 'hk_inv_001',
              order_id: parsedBody.order_id,
              url: 'https://pay.heleket.com/pay/hk_inv_001',
              status: 'check',
              expired_at: Math.floor(Date.now() / 1000) + 3600,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    });

    const client = createHeleketClient({
      merchantId,
      paymentApiKey: apiKey,
      allowedWebhookIps: ['31.133.220.8'],
      fetchImpl: mockFetch,
      logger,
    });

    const invoice = await client.createInvoice({
      orderNumber: 'ord_lt_test001',
      amountCents: 50_000,
      currency: 'USD',
      callbackUrl: 'https://bot.example.com/payments/heleket/webhook',
    });
    expect(invoice.providerInvoiceId).toBe('hk_inv_001');
    expect(invoice.paymentUrl).toBe('https://pay.heleket.com/pay/hk_inv_001');
    expect(capturedHeaders[0]?.['merchant']).toBe(merchantId);
    expect(capturedHeaders[0]?.['sign']).toMatch(/^[a-f0-9]{32}$/);

    // Valid signed webhook from allowlisted Heleket IP
    const payloadWithoutSign = {
      uuid: 'hk_inv_001',
      order_id: 'ord_lt_test001',
      status: 'paid',
      amount: '500.00',
      currency: 'USD',
      payment_amount: '500.00',
      payer_currency: 'USDT',
      txid: '0xabc123',
      is_final: true,
    };
    const validSign = computeHeleketSignature(JSON.stringify(payloadWithoutSign), apiKey);
    const validRawBody = JSON.stringify({ ...payloadWithoutSign, sign: validSign });

    const verified = client.verifyWebhook(validRawBody, '31.133.220.8');
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.payload.normalizedStatus).toBe('paid');
      expect(verified.payload.orderNumber).toBe('ord_lt_test001');
      expect(verified.payload.amount).toBe('500.00');
    }

    // Tampered amount with original signature -> INVALID_SIGNATURE
    const tamperedRawBody = JSON.stringify({
      ...payloadWithoutSign,
      amount: '1.00',
      sign: validSign,
    });
    const tampered = client.verifyWebhook(tamperedRawBody, '31.133.220.8');
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) {
      expect(tampered.reason).toBe('INVALID_SIGNATURE');
    }

    // Wrong source IP -> IP_NOT_ALLOWED
    const wrongIp = client.verifyWebhook(validRawBody, '192.0.2.55');
    expect(wrongIp.ok).toBe(false);
    if (!wrongIp.ok) {
      expect(wrongIp.reason).toBe('IP_NOT_ALLOWED');
    }

    expect(classifyHeleketStatus('paid')).toBe('paid');
    expect(classifyHeleketStatus('paid_over')).toBe('overpaid');
    expect(classifyHeleketStatus('refund_paid')).toBe('reversed');
    expect(classifyHeleketStatus('disputed')).toBe('disputed');
    expect(classifyHeleketStatus('cancel')).toBe('cancelled');
    expect(classifyHeleketStatus('wrong_amount')).toBe('underpaid');
    expect(classifyHeleketStatus('wrong_amount_waiting')).toBe('underpaid');
    expect(classifyHeleketStatus('locked')).toBe('review_required');
    expect(classifyHeleketStatus('system_fail')).toBe('review_required');
    expect(classifyHeleketStatus('fail')).toBe('failed');
    expect(classifyHeleketStatus('confirm_check')).toBe('pending');
  });

  it('exposes /payments/heleket/webhook on the HTTP server and enforces signature verification', async () => {
    const handleWebhook = vi.fn((rawBody: string, _sourceIp?: string) => {
      if (rawBody.includes('bad_sig')) {
        return Promise.resolve({
          statusCode: 403,
          body: { ok: false, error: 'INVALID_SIGNATURE' },
        });
      }
      return Promise.resolve({ statusCode: 200, body: { ok: true, status: 'settled' } });
    });

    const handler = createHealthRequestHandler({
      role: 'all',
      mode: 'polling',
      logger,
      checkReadiness: () =>
        Promise.resolve({
          status: 'ready',
          role: 'all',
          mode: 'polling',
          uptimeSeconds: 1,
          checks: { db: { ok: true } },
        }),
      paymentWebhook: {
        path: '/payments/heleket/webhook',
        handleWebhook,
      },
    });

    const invoke = async (method: string, body: string, remoteAddress = '31.133.220.8') => {
      const req = Object.assign(Readable.from([Buffer.from(body, 'utf8')]), {
        method,
        url: '/payments/heleket/webhook',
        headers: { 'content-type': 'application/json' },
        socket: { remoteAddress },
      }) as unknown as IncomingMessage;

      let statusCode = 0;
      let responseBody = '';
      await handler(req, {
        writeHead(code) {
          statusCode = code;
        },
        end(chunk) {
          responseBody = chunk ?? '';
        },
      });
      return { statusCode, responseBody };
    };

    const methodNotAllowed = await invoke('GET', '');
    expect(methodNotAllowed.statusCode).toBe(405);

    const badRes = await invoke('POST', JSON.stringify({ sign: 'bad_sig' }));
    expect(badRes.statusCode).toBe(403);

    const okRes = await invoke('POST', JSON.stringify({ order_id: 'ord_lt_1', sign: 'good' }));
    expect(okRes.statusCode).toBe(200);
    expect(handleWebhook).toHaveBeenCalledTimes(2);
    expect(handleWebhook).toHaveBeenLastCalledWith(
      JSON.stringify({ order_id: 'ord_lt_1', sign: 'good' }),
      '31.133.220.8',
    );
  });

  it('renders required Telegram UX messages for PAYMENT_REQUIRED, LIFETIME_ACTIVE, EXEMPT, and SUSPENDED states and blocks forged callbacks', async () => {
    let activeSnapshot = makeSnapshot(AccountAccessState.PAYMENT_REQUIRED);
    const now = new Date('2026-11-26T10:00:00.000Z');
    const sampleOrders: PaymentOrder[] = [
      {
        id: 'po_1',
        orderNumber: 'ord_lt_demo001',
        userId: 'usr_1',
        telegramUserId: '501001',
        kind: PaymentOrderKind.LIFETIME_ACCESS,
        invoiceType: InvoiceType.LIFETIME_PURCHASE,
        provider: PaymentProvider.HELEKET,
        creditPackageId: null,
        packageCodeSnapshot: null,
        packageNameSnapshot: null,
        amountCents: 50_000,
        currency: 'USD',
        expectedNetwork: null,
        creditsToGrant: 2_000,
        status: PaymentOrderStatus.PAID,
        providerInvoiceId: 'hk_1',
        paymentUrl: 'https://new-pay.heleket.hk/pay/hk_1',
        providerStatus: 'paid',
        providerPaidAmount: '500.00',
        providerPaidCurrency: 'USDT',
        providerNetwork: 'tron',
        providerTxHash: '0x123',
        providerPayerAddress: null,
        verifiedAt: now,
        paidAt: now,
        settledAt: now,
        expiredAt: null,
        failedAt: null,
        cancelledAt: null,
        disputedAt: null,
        expiresAt: null,
        requiresReview: false,
        reviewNote: null,
        lastWebhookEventRef: 'hk_evt_demo001',
        lastReconciledAt: null,
        failureReason: null,
        metadataJson: null,
        createdAt: now,
        updatedAt: now,
      },
    ];
    const sampleLedger: CreditTransaction[] = [
      {
        id: 'ctx_1',
        userId: 'usr_1',
        type: CreditTransactionType.LIFETIME_BONUS,
        category: CreditCategory.LIFETIME_COMPLIMENTARY,
        amount: 2_000,
        balanceAfter: 2_000,
        complimentaryBalanceAfter: 2_000,
        adminComplimentaryBalanceAfter: 0,
        purchasedBalanceAfter: 0,
        idempotencyKey: 'lifetime-bonus:usr_1',
        paymentOrderId: 'po_1',
        deliveryId: null,
        adminCreditGrantId: null,
        expiresAt: null,
        description: 'Complimentary lifetime bonus',
        metadataJson: null,
        createdAt: now,
      },
    ];

    const usersByTg = new Map<string, User>();
    const userRepo: UserRepository = {
      upsertByTelegramUserId: vi.fn((input: UpsertUserInput) => {
        const user: User = {
          id: 'usr_1',
          telegramUserId: input.telegramUserId,
          username: input.username ?? null,
          firstName: input.firstName ?? null,
          status:
            activeSnapshot.accessState === AccountAccessState.SUSPENDED
              ? UserStatus.SUSPENDED
              : UserStatus.ACTIVE,
          createdAt: now,
          updatedAt: now,
        };
        usersByTg.set(input.telegramUserId, user);
        return Promise.resolve(user);
      }),
      findById: vi.fn(() => {
        const u = usersByTg.get('501001');
        return Promise.resolve(u ? { ...u, settings: null } : null);
      }),
      findByTelegramUserId: vi.fn((tgId: string) => {
        const u = usersByTg.get(tgId);
        return Promise.resolve(u ? { ...u, settings: null } : null);
      }),
      updateStatus: vi.fn(() => Promise.reject(new Error('not used'))),
      upsertSettings: vi.fn(() => Promise.reject(new Error('not used'))),
      getSettings: vi.fn(() => Promise.resolve(null)),
    };

    const entitlementService: EntitlementService = {
      getBillingConfig: vi.fn(() => Promise.resolve(activeSnapshot.billingConfig)),
      isAuthorizedAdmin: vi.fn(() => false),
      getAccountEntitlement: vi.fn(() => Promise.resolve(activeSnapshot)),
      checkDistributionEligibility: vi.fn(() => {
        if (activeSnapshot.accessState === AccountAccessState.SUSPENDED) {
          return Promise.resolve({
            eligible: false as const,
            accessState: AccountAccessState.SUSPENDED,
            reason: 'ACCOUNT_SUSPENDED' as const,
            userMessage: 'Your account is currently suspended.',
            creditBalance: activeSnapshot.creditBalance,
            availableCreditBalance: activeSnapshot.availableCreditBalance,
            requiredCredits: 1,
          });
        }
        if (activeSnapshot.accessState === AccountAccessState.PAYMENT_REQUIRED) {
          return Promise.resolve({
            eligible: false as const,
            accessState: AccountAccessState.PAYMENT_REQUIRED,
            reason: 'PAYMENT_REQUIRED' as const,
            userMessage: 'Lifetime access is required before distributing messages.',
            creditBalance: 0,
            availableCreditBalance: 0,
            requiredCredits: 1,
          });
        }
        return Promise.resolve({
          eligible: true as const,
          accessState:
            activeSnapshot.accessState === AccountAccessState.EXEMPT
              ? ('EXEMPT' as const)
              : ('LIFETIME_ACTIVE' as const),
          isExempt: activeSnapshot.isExempt,
          creditBalance: activeSnapshot.creditBalance,
          availableCreditBalance: activeSnapshot.availableCreditBalance,
          requiredCredits: activeSnapshot.isExempt ? 0 : 1,
        });
      }),
      reserveDeliveryCredit: vi.fn(() => Promise.reject(new Error('not used'))),
      reserveBatchDeliveryCredits: vi.fn(() => Promise.reject(new Error('not used'))),
      markDeliveryReservationUncertain: vi.fn(() => Promise.resolve(false)),
      releaseDeliveryCreditReservation: vi.fn(() => Promise.reject(new Error('not used'))),
      consumeDeliveryCredits: vi.fn(() => Promise.reject(new Error('not used'))),
      notifyZeroCreditsIfNeeded: vi.fn(() => Promise.resolve(false)),
      notifyCreditEventIfNeeded: vi.fn(() => Promise.resolve(false)),
      expireDueAdminGrantsForUser: vi.fn(() => Promise.resolve(0)),
      grantAdminCredits: vi.fn(() => Promise.reject(new Error('not used'))),
      revokeAdminCredits: vi.fn(() => Promise.reject(new Error('not used'))),
      recordCreditCorrection: vi.fn(() => Promise.reject(new Error('not used'))),
      ensureDefaultCreditPackages: vi.fn(() => Promise.resolve(CREDIT_PACKS)),
      listCreditPackages: vi.fn(() => Promise.resolve(CREDIT_PACKS)),
      upsertCreditPackage: vi.fn(() => Promise.reject(new Error('not used'))),
      setCreditPackageActive: vi.fn(() => Promise.reject(new Error('not used'))),
      setCreditPackageDisplayOrder: vi.fn(() => Promise.reject(new Error('not used'))),
      grantExemption: vi.fn(() => Promise.reject(new Error('not used'))),
      revokeExemption: vi.fn(() => Promise.reject(new Error('not used'))),
      suspendAccount: vi.fn(() => Promise.reject(new Error('not used'))),
      restoreSuspendedAccount: vi.fn(() => Promise.reject(new Error('not used'))),
      updateBillingConfig: vi.fn(() => Promise.reject(new Error('not used'))),
    };

    const billingService: BillingService = {
      getAvailableCreditPacks: vi.fn(() => Promise.resolve(CREDIT_PACKS)),
      getCreditPurchaseRules: vi.fn(() =>
        Promise.resolve({
          currency: 'USD',
          creditsPerUsd: 100,
          minAmountCents: 1_000,
          minAmountDisplay: '$10',
          minCredits: 1_000,
          maxAmountCents: null,
          maxAmountDisplay: null,
          maxDecimalPlaces: 2,
          presetPackages: CREDIT_PACKS,
        }),
      ),
      quoteCustomCreditPurchase: vi.fn(
        (input: { readonly rawAmount: unknown; readonly currency?: string }) =>
          Promise.resolve(calculateCustomCreditPurchase(input)),
      ),
      initiateLifetimePurchase: vi.fn(() => {
        if (activeSnapshot.accessState === AccountAccessState.LIFETIME_ACTIVE) {
          return Promise.resolve({
            ok: false as const,
            reason: 'ALREADY_LIFETIME_ACTIVE' as const,
            userMessage: 'Your account already has active Lifetime Access.',
          });
        }
        const sampleOrder = sampleOrders[0];
        if (!sampleOrder) {
          throw new Error('Expected sample order fixture');
        }
        return Promise.resolve({
          ok: true as const,
          order: sampleOrder,
          paymentUrl: 'https://pay.heleket.com/pay/hk_1',
          amountDisplay: '$500',
          bonusCredits: 2_000,
        });
      }),
      initiateCreditPackPurchase: vi.fn(() =>
        Promise.resolve({
          ok: false as const,
          reason: 'PAYMENT_REQUIRED' as const,
          userMessage:
            'Lifetime access must be activated before purchasing additional credit packs.',
        }),
      ),
      initiateCustomCreditPurchase: vi.fn(() =>
        Promise.resolve({
          ok: false as const,
          reason: 'PAYMENT_REQUIRED' as const,
          userMessage: 'Lifetime access must be activated before purchasing additional credits.',
        }),
      ),
      processVerifiedHeleketWebhook: vi.fn(() => Promise.reject(new Error('not used'))),
      reverifyOrderWithProvider: vi.fn(() => Promise.reject(new Error('not used'))),
      settleVerifiedPaymentEvent: vi.fn(() => Promise.reject(new Error('not used'))),
      tracePaymentAudit: vi.fn(() => Promise.resolve(null)),
      getOrderForUser: vi.fn((_userId: string, orderId: string) =>
        Promise.resolve(sampleOrders.find((order) => order.id === orderId) ?? null),
      ),
      getPendingOrdersForUser: vi.fn(() => Promise.resolve([])),
      getUserInvoicesPage: vi.fn((_userId: string, opts?: { readonly page?: number }) => {
        const page = opts?.page ?? 1;
        return Promise.resolve({
          items: sampleOrders,
          page,
          pageSize: 5,
          totalItems: sampleOrders.length,
          totalPages: 1,
          hasPreviousPage: page > 1,
          hasNextPage: false,
        });
      }),
      listPaymentHistory: vi.fn(() => Promise.resolve(sampleOrders)),
      getPaymentHistoryPage: vi.fn((_userId: string, opts?: { readonly page?: number }) => {
        const page = opts?.page ?? 1;
        return Promise.resolve({
          items: sampleOrders,
          page,
          pageSize: 5,
          totalItems: sampleOrders.length,
          totalPages: 1,
          hasPreviousPage: page > 1,
          hasNextPage: false,
        });
      }),
      listCreditTransactions: vi.fn(() => Promise.resolve(sampleLedger)),
      getCreditHistoryPage: vi.fn((_userId: string, opts?: { readonly page?: number }) => {
        const page = opts?.page ?? 1;
        return Promise.resolve({
          snapshot: activeSnapshot,
          summary: {
            totalAvailableCredits: activeSnapshot.availableCreditBalance,
            totalRecordedCredits: activeSnapshot.creditBalance,
            reservedCredits: activeSnapshot.reservedCreditBalance,
            complimentaryLifetimeCreditsRemaining: activeSnapshot.complimentaryCreditBalance,
            adminComplimentaryCreditsRemaining: activeSnapshot.adminComplimentaryCreditBalance,
            purchasedCreditsRemaining: activeSnapshot.purchasedCreditBalance,
            lifetimeComplimentaryCreditsReceived: 2_000,
            adminComplimentaryCreditsReceived: 0,
            totalComplimentaryCreditsReceived: 2_000,
            purchasedCreditsReceived: 1_000,
            creditsConsumed: 500,
            adminCreditsRevoked: 0,
          },
          items: sampleLedger,
          page,
          pageSize: 6,
          totalItems: sampleLedger.length,
          totalPages: 1,
          hasPreviousPage: page > 1,
          hasNextPage: false,
        });
      }),
    };

    const env = parseEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/posta',
      REDIS_URL: 'redis://localhost:6379',
      BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
    });

    const bot = new Telegraf<BotContext>(env.BOT_TOKEN);
    const sentMessages: Array<{ text: string; replyMarkup?: InlineKeyboardMarkup }> = [];
    vi.spyOn(bot.telegram, 'getMe').mockResolvedValue(MOCK_BOT_INFO);
    vi.spyOn(bot.telegram, 'deleteWebhook').mockResolvedValue(true);
    vi.spyOn(Telegram.prototype, 'callApi').mockImplementation(((
      method: string,
      payload: Record<string, unknown>,
      extra?: { signal?: AbortSignal },
    ) => {
      if (method === 'getUpdates') {
        return new Promise<Update[]>((resolve) => {
          if (extra?.signal?.aborted) {
            resolve([]);
            return;
          }
          extra?.signal?.addEventListener(
            'abort',
            () => {
              resolve([]);
            },
            { once: true },
          );
        });
      }
      if (method === 'sendMessage') {
        const markup = payload['reply_markup'] as InlineKeyboardMarkup | undefined;
        sentMessages.push({
          text: String(payload['text']),
          ...(markup ? { replyMarkup: markup } : {}),
        });
        return Promise.resolve({
          message_id: sentMessages.length,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 501001, type: 'private' },
          text: String(payload['text']),
        });
      }
      return Promise.resolve(true);
    }) as typeof Telegram.prototype.callApi);

    const botService = createBotService({
      env,
      logger,
      userService: createUserService(userRepo),
      entitlementService,
      billingService,
      sessionStore: createInMemorySessionStore(),
      botInstance: bot,
    });
    await botService.start();

    try {
      expect(parseCallbackData(buildCreditPackCallbackData('pack_1000'))).toEqual({
        type: 'credit_pack',
        packId: 'pack_1000',
      });
      expect(parseCallbackData(buildCreditHistoryPageCallbackData(2))).toEqual({
        type: 'credit_history_page',
        page: 2,
      });

      // 1. PAYMENT_REQUIRED user sees exact required offer message
      await bot.handleUpdate(makeCommandUpdate(501001, '/account'));
      expect(sentMessages.at(-1)?.text).toContain(
        'Purchase lifetime access for $500 with a one-time payment. Your purchase includes 2,000 complimentary distribution credits. You can purchase additional credits whenever you need them.',
      );

      // Clicking Purchase Lifetime Access returns Heleket invoice link
      await bot.handleUpdate(makeCallbackUpdate(501001, buildMenuCallbackData('buy_lifetime')));
      expect(sentMessages.at(-1)?.text).toContain('https://pay.heleket.com/pay/hk_1');

      // Direct command /resume blocked by centralized Phase 8 payment gate
      await bot.handleUpdate(makeCommandUpdate(501001, '/resume'));
      expect(sentMessages.at(-1)?.text).toContain('you must purchase lifetime access for $500');

      // Direct callback forgery for Buy Credit Pack blocked for PAYMENT_REQUIRED user
      await bot.handleUpdate(makeCallbackUpdate(501001, buildCreditPackCallbackData('pack_1000')));
      expect(sentMessages.at(-1)?.text).toContain('you must purchase lifetime access for $500');

      // 2. LIFETIME_ACTIVE user sees Active status, purchase date, 2,000 bonus credits, balance, and cannot purchase lifetime again
      activeSnapshot = makeSnapshot(AccountAccessState.LIFETIME_ACTIVE, {
        creditBalance: 2_500,
        availableCreditBalance: 2_500,
        complimentaryCreditBalance: 1_500,
        purchasedCreditBalance: 1_000,
      });
      await bot.handleUpdate(makeCommandUpdate(501001, '/account'));
      expect(sentMessages.at(-1)?.text).toContain('Lifetime Access: Active');
      expect(sentMessages.at(-1)?.text).toContain('Complimentary Credits Received: 2,000');
      expect(sentMessages.at(-1)?.text).toContain('Current Credit Balance: 2,500 credits');
      expect(sentMessages.at(-1)?.text).toContain('Credits Used: 500');

      await bot.handleUpdate(makeCallbackUpdate(501001, buildMenuCallbackData('buy_lifetime')));
      expect(sentMessages.at(-1)?.text).toContain('already has active Lifetime Access');

      await bot.handleUpdate(makeCommandUpdate(501001, '/credits'));
      expect(sentMessages.at(-1)?.text).toContain('Lifetime Complimentary Remaining: 1,500');
      expect(sentMessages.at(-1)?.text).toContain('Purchased Credits Remaining: 1,000');
      expect(sentMessages.at(-1)?.text).toContain('Credits Consumed: 500');

      await bot.handleUpdate(makeCommandUpdate(501001, '/payments'));
      expect(sentMessages.at(-1)?.text).toContain('ord_lt_demo001');

      // 3. EXEMPT user sees complimentary exempt status
      activeSnapshot = makeSnapshot(AccountAccessState.EXEMPT);
      await bot.handleUpdate(makeCallbackUpdate(501001, buildMenuCallbackData('access_status')));
      expect(sentMessages.at(-1)?.text).toContain('Complimentary Access (EXEMPT)');

      // 4. SUSPENDED user sees suspension notice
      activeSnapshot = makeSnapshot(AccountAccessState.SUSPENDED);
      await bot.handleUpdate(makeCommandUpdate(501001, '/start'));
      expect(sentMessages.at(-1)?.text).toContain('Account Suspended');
      expect(sentMessages.at(-1)?.text).toContain('Terms violation');
    } finally {
      await botService.stop();
    }
  });
});
