import pino from 'pino';
import { Telegraf, Telegram } from 'telegraf';
import type { InlineKeyboardMarkup, Update, UserFromGetMe } from 'telegraf/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PaymentProviderAdapter } from '../../src/billing/payment-provider.js';
import { createBotService, type BotContext } from '../../src/bot/index.js';
import { buildZeroCreditsNotificationKeyboard } from '../../src/bot/keyboards/index.js';
import { buildZeroCreditsNotificationMessage } from '../../src/bot/messages.js';
import { createInMemorySessionStore } from '../../src/bot/session/session.store.js';
import {
  buildAdminMenuCallbackData,
  buildCreditHistoryPageCallbackData,
  buildCreditPackCallbackData,
  buildDestinationCallbackData,
  buildMenuCallbackData,
  buildPaymentHistoryPageCallbackData,
  buildPaymentOrderStatusCallbackData,
  parseCallbackData,
} from '../../src/bot/validation/input.schemas.js';
import { parseEnv } from '../../src/config/env.js';
import {
  AccountAccessState,
  CreditCategory,
  CreditTransactionType,
  DestinationStatus,
  InvoiceType,
  PaymentOrderKind,
  PaymentOrderStatus,
  PaymentProvider,
  UserStatus,
  type CreditTransaction,
  type Destination,
  type PaymentOrder,
  type PrismaClient,
  type User,
} from '../../src/generated/prisma/client.js';
import type { UpsertUserInput, UserRepository } from '../../src/repositories/user.repository.js';
import type { AdminAuthService, AdminService } from '../../src/services/admin/index.js';
import {
  CREDIT_PACKS,
  calculateCustomCreditPurchase,
  createBillingService,
  isPaidInvoiceStatus,
  type AccountEntitlementSnapshot,
  type BillingService,
  type EntitlementService,
  type VerifiedPaymentEvent,
} from '../../src/services/billing/index.js';
import type { DestinationService } from '../../src/services/destination/destination.service.js';
import type { UserReportingService } from '../../src/services/reporting/reporting.service.js';
import type { SourceService } from '../../src/services/source/source.service.js';
import type { UserDashboardService } from '../../src/services/user/dashboard.service.js';
import { createUserService } from '../../src/services/user/user.service.js';
import { AdminAuthorizationError, NotFoundError } from '../../src/utils/errors.js';

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 999888,
  is_bot: true,
  first_name: 'PostaBot',
  username: 'posta_phase6_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

let nextUpdateId = 900_000;

function makeCommandUpdate(
  telegramUserId: number,
  text: string,
  profile?: { username?: string; firstName?: string },
): Update {
  const cmd = text.split(/\s+/)[0] ?? text;
  nextUpdateId += 1;
  return {
    update_id: nextUpdateId,
    message: {
      message_id: nextUpdateId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: telegramUserId, type: 'private', first_name: profile?.firstName ?? 'User' },
      from: {
        id: telegramUserId,
        is_bot: false,
        first_name: profile?.firstName ?? 'User',
        ...(profile?.username ? { username: profile.username } : {}),
      },
      text,
      entities: [{ offset: 0, length: cmd.length, type: 'bot_command' }],
    },
  };
}

function makeCallbackUpdate(
  telegramUserId: number,
  data: string,
  profile?: { username?: string; firstName?: string },
): Update {
  nextUpdateId += 1;
  return {
    update_id: nextUpdateId,
    callback_query: {
      id: `cb_${nextUpdateId}`,
      from: {
        id: telegramUserId,
        is_bot: false,
        first_name: profile?.firstName ?? 'User',
        ...(profile?.username ? { username: profile.username } : {}),
      },
      chat_instance: `ci_${telegramUserId}`,
      data,
      message: {
        message_id: nextUpdateId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: telegramUserId, type: 'private', first_name: profile?.firstName ?? 'User' },
        text: 'menu',
      },
    },
  };
}

function makeSnapshot(
  userId: string,
  telegramUserId: string,
  accessState: AccountAccessState,
  overrides: Partial<AccountEntitlementSnapshot> = {},
): AccountEntitlementSnapshot {
  const isLifetime = accessState === AccountAccessState.LIFETIME_ACTIVE;
  return {
    userId,
    telegramUserId,
    accessState,
    lifetimeActive: isLifetime,
    lifetimePurchasedAt: isLifetime ? new Date('2026-11-20T12:00:00.000Z') : null,
    lifetimePaymentOrderId: isLifetime ? 'ord_1' : null,
    lifetimePaymentAmountCents: isLifetime ? 50_000 : null,
    lifetimePaymentCurrency: isLifetime ? 'USD' : null,
    lifetimePaymentProvider: isLifetime ? PaymentProvider.HELEKET : null,
    lifetimeBonusGrantTxId: isLifetime ? 'ctx_1' : null,
    lifetimeBonusCreditsGranted: isLifetime ? 2_000 : 0,
    creditBalance: isLifetime ? 2_500 : 0,
    reservedCreditBalance: 0,
    availableCreditBalance: isLifetime ? 2_500 : 0,
    complimentaryCreditBalance: isLifetime ? 1_500 : 0,
    adminComplimentaryCreditBalance: 0,
    purchasedCreditBalance: isLifetime ? 1_000 : 0,
    activeExpiringAdminGrants: [],
    isExempt: accessState === AccountAccessState.EXEMPT,
    exemptGrantedAt:
      accessState === AccountAccessState.EXEMPT ? new Date('2026-11-10T00:00:00.000Z') : null,
    exemptReason:
      accessState === AccountAccessState.EXEMPT
        ? 'SECRET_VIP_INTERNAL_NOTE_DO_NOT_SHOW_TO_USER'
        : null,
    isSuspended: accessState === AccountAccessState.SUSPENDED,
    suspendedAt:
      accessState === AccountAccessState.SUSPENDED ? new Date('2026-11-25T00:00:00.000Z') : null,
    suspensionReason:
      accessState === AccountAccessState.SUSPENDED ? 'Abuse policy violation' : null,
    flaggedForReview: false,
    reviewReason: null,
    reviewFlaggedAt: null,
    billingConfig: {
      lifetimePriceCents: 50_000,
      lifetimeCurrency: 'USD',
      lifetimeBonusCredits: 2_000,
      creditsPerUsd: 100,
      minCreditPurchaseCents: 1_000,
      minCreditPurchaseCredits: 1_000,
      creditsPerDelivery: 1,
    },
    ...overrides,
  };
}

function makeOrder(overrides: Partial<PaymentOrder> = {}): PaymentOrder {
  const now = new Date('2026-11-20T12:00:00.000Z');
  const kind = overrides.kind ?? PaymentOrderKind.LIFETIME_ACCESS;
  const invoiceType =
    overrides.invoiceType ??
    (kind === PaymentOrderKind.LIFETIME_ACCESS
      ? InvoiceType.LIFETIME_PURCHASE
      : InvoiceType.CREDIT_PURCHASE);
  return {
    id: 'ord_1',
    orderNumber: 'ord_lt_phase6_001',
    userId: 'usr_a',
    telegramUserId: '701001',
    kind,
    invoiceType,
    provider: PaymentProvider.HELEKET,
    creditPackageId: null,
    packageCodeSnapshot: null,
    packageNameSnapshot: null,
    amountCents: 50_000,
    currency: 'USD',
    creditsToGrant: 2_000,
    status: PaymentOrderStatus.PAID,
    providerInvoiceId: 'hk_inv_phase6_001',
    paymentUrl: 'https://pay.heleket.com/pay/hk_inv_phase6_001',
    providerStatus: 'paid',
    providerPaidAmount: '500.00',
    providerPaidCurrency: 'USDT',
    providerNetwork: 'tron',
    expectedNetwork: null,
    providerTxHash: '0xtx_phase6_001',
    providerPayerAddress: null,
    lastWebhookEventRef: null,
    lastReconciledAt: null,
    failureReason: null,
    requiresReview: false,
    reviewNote: 'INTERNAL_ADMIN_REVIEW_NOTE_NEVER_EXPOSE',
    expiresAt: new Date('2026-11-20T13:00:00.000Z'),
    verifiedAt: now,
    paidAt: now,
    settledAt: now,
    expiredAt: null,
    failedAt: null,
    cancelledAt: null,
    disputedAt: null,
    metadataJson: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeCreditTx(overrides: Partial<CreditTransaction> = {}): CreditTransaction {
  return {
    id: 'ctx_1',
    userId: 'usr_a',
    type: CreditTransactionType.LIFETIME_BONUS,
    category: CreditCategory.LIFETIME_COMPLIMENTARY,
    amount: 2_000,
    balanceAfter: 2_000,
    complimentaryBalanceAfter: 2_000,
    adminComplimentaryBalanceAfter: 0,
    purchasedBalanceAfter: 0,
    idempotencyKey: 'lifetime-bonus:usr_a',
    paymentOrderId: 'ord_1',
    deliveryId: null,
    adminCreditGrantId: null,
    description: 'Complimentary bonus credits included with one-time lifetime access purchase',
    expiresAt: null,
    metadataJson: null,
    createdAt: new Date('2026-11-20T12:00:00.000Z'),
    ...overrides,
  };
}

function extractButtons(
  markup?: InlineKeyboardMarkup,
): Array<{ text: string; data?: string; url?: string }> {
  if (!markup) return [];
  return markup.inline_keyboard.flat().map((btn) => {
    if ('url' in btn) {
      return { text: btn.text, url: btn.url };
    }
    if ('callback_data' in btn) {
      return { text: btn.text, data: btn.callback_data };
    }
    return { text: btn.text };
  });
}

function createPhase6Harness() {
  const logger = pino({ level: 'silent' });
  const usersByTg = new Map<string, User>([
    [
      '701001',
      {
        id: 'usr_a',
        telegramUserId: '701001',
        username: 'alice_trader',
        firstName: 'Alice',
        status: UserStatus.ACTIVE,
        createdAt: new Date('2026-11-01T08:30:00.000Z'),
        updatedAt: new Date('2026-11-01T08:30:00.000Z'),
      },
    ],
    [
      '701002',
      {
        id: 'usr_b',
        telegramUserId: '701002',
        username: 'bob_creator',
        firstName: 'Bob',
        status: UserStatus.ACTIVE,
        createdAt: new Date('2026-11-05T10:00:00.000Z'),
        updatedAt: new Date('2026-11-05T10:00:00.000Z'),
      },
    ],
  ]);

  const snapshots = new Map<string, AccountEntitlementSnapshot>([
    ['usr_a', makeSnapshot('usr_a', '701001', AccountAccessState.PAYMENT_REQUIRED)],
    ['usr_b', makeSnapshot('usr_b', '701002', AccountAccessState.LIFETIME_ACTIVE)],
  ]);

  const ordersById = new Map<string, PaymentOrder>([
    [
      'ord_a_1',
      makeOrder({
        id: 'ord_a_1',
        orderNumber: 'ord_lt_a_1',
        userId: 'usr_a',
        telegramUserId: '701001',
      }),
    ],
    [
      'ord_a_2',
      makeOrder({
        id: 'ord_a_2',
        orderNumber: 'ord_cr_a_2',
        userId: 'usr_a',
        telegramUserId: '701001',
        kind: PaymentOrderKind.CREDIT_PACK,
        amountCents: 1_000,
        creditsToGrant: 1_000,
        status: PaymentOrderStatus.EXPIRED,
        providerInvoiceId: 'hk_inv_exp_2',
        providerTxHash: null,
        paidAt: null,
        verifiedAt: null,
        settledAt: null,
      }),
    ],
    [
      'ord_a_3',
      makeOrder({
        id: 'ord_a_3',
        orderNumber: 'ord_cr_a_3',
        userId: 'usr_a',
        telegramUserId: '701001',
        kind: PaymentOrderKind.CREDIT_PACK,
        amountCents: 5_000,
        creditsToGrant: 5_000,
        status: PaymentOrderStatus.PAID,
        providerInvoiceId: 'hk_inv_cr_3',
        providerTxHash: '0xtx_cr_3',
      }),
    ],
    [
      'ord_b_secret',
      makeOrder({
        id: 'ord_b_secret',
        orderNumber: 'ord_lt_bob_secret',
        userId: 'usr_b',
        telegramUserId: '701002',
      }),
    ],
  ]);

  const userALedger: CreditTransaction[] = [
    makeCreditTx({
      id: 'ctx_1',
      type: CreditTransactionType.LIFETIME_BONUS,
      category: CreditCategory.LIFETIME_COMPLIMENTARY,
      amount: 2_000,
      balanceAfter: 2_000,
      description: 'Complimentary 2,000 lifetime credits',
    }),
    makeCreditTx({
      id: 'ctx_2',
      type: CreditTransactionType.PURCHASED_CREDITS,
      category: CreditCategory.PURCHASED,
      amount: 1_000,
      balanceAfter: 3_000,
      description: 'Purchased 1,000 distribution credits (ord_cr_a_3)',
    }),
    makeCreditTx({
      id: 'ctx_3',
      type: CreditTransactionType.ADMIN_GRANT,
      category: CreditCategory.ADMIN_COMPLIMENTARY,
      amount: 250,
      balanceAfter: 3_250,
      description: 'Complimentary credit grant',
    }),
    makeCreditTx({
      id: 'ctx_4',
      type: CreditTransactionType.DELIVERY_DEBIT,
      category: CreditCategory.LIFETIME_COMPLIMENTARY,
      amount: -750,
      balanceAfter: 2_500,
      description: 'Delivered translated post to @dest_es',
    }),
  ];

  const userBDestination: Destination = {
    id: 'dst_bob_only',
    userId: 'usr_b',
    telegramChannelId: '-1008889990001',
    title: 'Bob Private Dest',
    username: null,
    targetLanguage: 'fr',
    status: DestinationStatus.ACTIVE,
    botCanPost: true,
    lastVerifiedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const userRepo: UserRepository = {
    findById: (id: string) => {
      const found = [...usersByTg.values()].find((u) => u.id === id);
      return Promise.resolve(found ? { ...found, settings: null } : null);
    },
    findByTelegramUserId: (tgId: string) => {
      const found = usersByTg.get(tgId);
      return Promise.resolve(found ? { ...found, settings: null } : null);
    },
    upsertByTelegramUserId: (input: UpsertUserInput) => {
      const existing = usersByTg.get(input.telegramUserId);
      if (existing) {
        return Promise.resolve(existing);
      }
      const created: User = {
        id: `usr_${input.telegramUserId}`,
        telegramUserId: input.telegramUserId,
        username: input.username ?? null,
        firstName: input.firstName ?? null,
        status: UserStatus.ACTIVE,
        createdAt: new Date('2026-11-26T00:00:00.000Z'),
        updatedAt: new Date('2026-11-26T00:00:00.000Z'),
      };
      usersByTg.set(input.telegramUserId, created);
      snapshots.set(
        created.id,
        makeSnapshot(created.id, created.telegramUserId, AccountAccessState.PAYMENT_REQUIRED),
      );
      return Promise.resolve(created);
    },
    updateStatus: vi.fn(() => Promise.reject(new Error('not used'))),
    upsertSettings: vi.fn(() => Promise.reject(new Error('not used'))),
    getSettings: vi.fn(() => Promise.resolve(null)),
  };

  const entitlementService: EntitlementService = {
    getBillingConfig: vi.fn(() =>
      Promise.resolve(
        makeSnapshot('usr_a', '701001', AccountAccessState.PAYMENT_REQUIRED).billingConfig,
      ),
    ),
    isAuthorizedAdmin: vi.fn(() => false),
    getAccountEntitlement: vi.fn((userId: string) => {
      const snap = snapshots.get(userId);
      if (!snap) throw new Error(`Missing snapshot for ${userId}`);
      return Promise.resolve(snap);
    }),
    checkDistributionEligibility: vi.fn(({ userId }: { userId: string }) => {
      const snap = snapshots.get(userId);
      if (!snap || snap.accessState === AccountAccessState.PAYMENT_REQUIRED) {
        return Promise.resolve({
          eligible: false as const,
          reason: 'PAYMENT_REQUIRED' as const,
          accessState: AccountAccessState.PAYMENT_REQUIRED,
          creditBalance: 0,
          availableCreditBalance: 0,
          requiredCredits: 1,
          userMessage:
            'Lifetime access is required before distributing messages. Purchase lifetime access for $500 with a one-time payment.',
        });
      }
      if (snap.accessState === AccountAccessState.SUSPENDED) {
        return Promise.resolve({
          eligible: false as const,
          reason: 'ACCOUNT_SUSPENDED' as const,
          accessState: AccountAccessState.SUSPENDED,
          creditBalance: snap.creditBalance,
          availableCreditBalance: snap.availableCreditBalance,
          requiredCredits: 1,
          userMessage: 'Your account is currently suspended.',
        });
      }
      if (
        snap.accessState === AccountAccessState.LIFETIME_ACTIVE &&
        snap.availableCreditBalance < 1
      ) {
        return Promise.resolve({
          eligible: false as const,
          reason: 'INSUFFICIENT_CREDITS' as const,
          accessState: AccountAccessState.LIFETIME_ACTIVE,
          creditBalance: snap.creditBalance,
          availableCreditBalance: 0,
          requiredCredits: 1,
          userMessage: 'Insufficient credits (0 available). Tap Buy Credits to continue.',
        });
      }
      return Promise.resolve({
        eligible: true as const,
        accessState:
          snap.accessState === AccountAccessState.EXEMPT
            ? ('EXEMPT' as const)
            : ('LIFETIME_ACTIVE' as const),
        isExempt: snap.accessState === AccountAccessState.EXEMPT,
        creditBalance: snap.creditBalance,
        availableCreditBalance: snap.availableCreditBalance,
        requiredCredits: snap.accessState === AccountAccessState.EXEMPT ? 0 : 1,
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

  const initiateLifetimePurchaseSpy = vi.fn((userId: string) => {
    const snap = snapshots.get(userId);
    if (snap?.accessState === AccountAccessState.LIFETIME_ACTIVE) {
      return Promise.resolve({
        ok: false as const,
        reason: 'ALREADY_LIFETIME_ACTIVE' as const,
        userMessage: 'Your account already has active Lifetime Access.',
      });
    }
    if (snap?.accessState === AccountAccessState.EXEMPT) {
      return Promise.resolve({
        ok: false as const,
        reason: 'ALREADY_EXEMPT' as const,
        userMessage: 'Your account has complimentary exempt access.',
      });
    }
    const order = makeOrder({
      id: 'ord_live_lt_1',
      orderNumber: 'ord_lt_live_001',
      userId,
      telegramUserId: snap?.telegramUserId ?? '701001',
      status: PaymentOrderStatus.AWAITING_PAYMENT,
      providerInvoiceId: 'hk_live_lt_1',
      paymentUrl: 'https://pay.heleket.com/pay/hk_live_lt_1',
      providerPaidAmount: null,
      providerPaidCurrency: null,
      providerTxHash: null,
      expiresAt: new Date(Date.now() + 3_600_000),
      paidAt: null,
      verifiedAt: null,
      settledAt: null,
    });
    ordersById.set(order.id, order);
    return Promise.resolve({
      ok: true as const,
      order,
      paymentUrl: order.paymentUrl ?? '',
      amountDisplay: '$500',
      bonusCredits: 2_000,
    });
  });

  const initiateCreditPackPurchaseSpy = vi.fn((userId: string, packId: string) => {
    const snap = snapshots.get(userId);
    if (snap?.accessState !== AccountAccessState.LIFETIME_ACTIVE) {
      return Promise.resolve({
        ok: false as const,
        reason: 'PAYMENT_REQUIRED' as const,
        userMessage: 'Lifetime access must be activated before purchasing additional credit packs.',
      });
    }
    const pack = CREDIT_PACKS.find((p) => p.id === packId);
    if (!pack) {
      return Promise.resolve({
        ok: false as const,
        reason: 'INVALID_PACK' as const,
        userMessage: 'That credit package is not available.',
      });
    }
    const order = makeOrder({
      id: `ord_cr_${pack.id}`,
      orderNumber: `ord_cr_${pack.id}_001`,
      userId,
      telegramUserId: snap.telegramUserId,
      kind: PaymentOrderKind.CREDIT_PACK,
      amountCents: pack.amountCents,
      creditsToGrant: pack.credits,
      status: PaymentOrderStatus.AWAITING_PAYMENT,
      providerInvoiceId: `hk_inv_${pack.id}`,
      paymentUrl: `https://pay.heleket.com/pay/hk_inv_${pack.id}`,
      paidAt: null,
      verifiedAt: null,
      settledAt: null,
    });
    ordersById.set(order.id, order);
    return Promise.resolve({
      ok: true as const,
      order,
      pack,
      paymentUrl: order.paymentUrl ?? '',
      amountDisplay: `$${(pack.amountCents / 100).toLocaleString('en-US')}`,
    });
  });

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
    initiateLifetimePurchase: initiateLifetimePurchaseSpy,
    initiateCreditPackPurchase: initiateCreditPackPurchaseSpy,
    initiateCustomCreditPurchase: vi.fn(() =>
      Promise.resolve({
        ok: false as const,
        reason: 'PAYMENT_REQUIRED' as const,
        userMessage: 'Lifetime access must be activated first.',
      }),
    ),
    processVerifiedHeleketWebhook: vi.fn(() => Promise.reject(new Error('not used'))),
    reverifyOrderWithProvider: vi.fn(() => Promise.reject(new Error('not used'))),
    settleVerifiedPaymentEvent: vi.fn(() => Promise.reject(new Error('not used'))),
    tracePaymentAudit: vi.fn(() => Promise.resolve(null)),
    getOrderForUser: vi.fn((userId: string, orderId: string) => {
      const order = ordersById.get(orderId);
      return Promise.resolve(order && order.userId === userId ? order : null);
    }),
    getPendingOrdersForUser: vi.fn(() => Promise.resolve([])),
    getUserInvoicesPage: vi.fn((userId: string, opts?: { readonly page?: number }) => {
      const all = [...ordersById.values()].filter((o) => o.userId === userId);
      const pageSize = 2;
      const totalPages = Math.max(1, Math.ceil(all.length / pageSize));
      const page = Math.min(Math.max(1, opts?.page ?? 1), totalPages);
      const items = all.slice((page - 1) * pageSize, page * pageSize);
      return Promise.resolve({
        items,
        page,
        pageSize,
        totalItems: all.length,
        totalPages,
        hasPreviousPage: page > 1,
        hasNextPage: page < totalPages,
      });
    }),
    listPaymentHistory: vi.fn((userId: string) =>
      Promise.resolve(
        [...ordersById.values()].filter(
          (o) => o.userId === userId && isPaidInvoiceStatus(o.status),
        ),
      ),
    ),
    getPaymentHistoryPage: vi.fn((userId: string, opts?: { readonly page?: number }) => {
      const all = [...ordersById.values()].filter(
        (o) => o.userId === userId && isPaidInvoiceStatus(o.status),
      );
      const pageSize = 1;
      const totalPages = Math.max(1, Math.ceil(all.length / pageSize));
      const page = Math.min(Math.max(1, opts?.page ?? 1), totalPages);
      const items = all.slice((page - 1) * pageSize, page * pageSize);
      return Promise.resolve({
        items,
        page,
        pageSize,
        totalItems: all.length,
        totalPages,
        hasPreviousPage: page > 1,
        hasNextPage: page < totalPages,
      });
    }),
    listCreditTransactions: vi.fn(() => Promise.resolve(userALedger)),
    getCreditHistoryPage: vi.fn(
      (userId: string, opts?: { readonly page?: number; readonly pageSize?: number }) => {
        const snap =
          snapshots.get(userId) ??
          makeSnapshot(userId, '701001', AccountAccessState.PAYMENT_REQUIRED);
        const pageSize = opts?.pageSize ?? 2;
        const totalPages = Math.max(1, Math.ceil(userALedger.length / pageSize));
        const page = Math.min(Math.max(1, opts?.page ?? 1), totalPages);
        return Promise.resolve({
          snapshot: snap,
          summary: {
            totalAvailableCredits: snap.availableCreditBalance,
            totalRecordedCredits: snap.creditBalance,
            reservedCredits: snap.reservedCreditBalance,
            complimentaryLifetimeCreditsRemaining: snap.complimentaryCreditBalance,
            adminComplimentaryCreditsRemaining: snap.adminComplimentaryCreditBalance,
            purchasedCreditsRemaining: snap.purchasedCreditBalance,
            lifetimeComplimentaryCreditsReceived: 2_000,
            adminComplimentaryCreditsReceived: 250,
            totalComplimentaryCreditsReceived: 2_250,
            purchasedCreditsReceived: 1_000,
            creditsConsumed: 750,
            adminCreditsRevoked: 0,
          },
          items: userALedger.slice((page - 1) * pageSize, page * pageSize),
          page,
          pageSize,
          totalItems: userALedger.length,
          totalPages,
          hasPreviousPage: page > 1,
          hasNextPage: page < totalPages,
        });
      },
    ),
  };

  const dashboardService: UserDashboardService = {
    getActiveSource: vi.fn(() => Promise.resolve(null)),
    listDestinations: vi.fn(() => Promise.resolve([])),
    getLanguageSettings: vi.fn(() => Promise.resolve({ settings: null, destinations: [] })),
    getDistributionStatus: vi.fn(() =>
      Promise.resolve({
        activeSource: null,
        totalDestinations: 3,
        activeDestinations: 2,
        pausedDestinations: 1,
        permissionErrorDestinations: 0,
        recentDeliveriesCount: 5,
        recentDeliveredCount: 4,
        recentFailedCount: 1,
      }),
    ),
    getActiveDestinationCount: vi.fn(() => Promise.resolve(2)),
    getDeliveryHistory: vi.fn(() => Promise.resolve([])),
    pauseDistribution: vi.fn(() => Promise.resolve({ updatedCount: 2, totalDestinations: 3 })),
    resumeDistribution: vi.fn(() => Promise.resolve({ updatedCount: 1, totalDestinations: 3 })),
  };

  const destinationService = {
    getDestinationForUser: vi.fn((destinationId: string, userId: string) => {
      if (destinationId === userBDestination.id && userId === userBDestination.userId) {
        return Promise.resolve(userBDestination);
      }
      return Promise.reject(new NotFoundError('Destination not found'));
    }),
    pauseDestination: vi.fn((destinationId: string, userId: string) => {
      if (destinationId === userBDestination.id && userId === userBDestination.userId) {
        return Promise.resolve({ ...userBDestination, status: DestinationStatus.PAUSED });
      }
      return Promise.reject(new NotFoundError('Destination not found'));
    }),
    listDestinations: vi.fn(() => Promise.resolve([])),
  } as unknown as DestinationService;

  const sourceService = {
    getCurrentSource: vi.fn(() => Promise.resolve(null)),
    reverifyCurrentSource: vi.fn(() => Promise.reject(new NotFoundError('No source'))),
  } as unknown as SourceService;

  const retryFailedDeliverySpy = vi.fn(() =>
    Promise.resolve({ ok: false as const, reason: 'NOT_FOUND' as const }),
  );
  const reportingService = {
    retryFailedDelivery: retryFailedDeliverySpy,
  } as unknown as UserReportingService;

  const adminAuthService = {
    isConfigured: () => true,
    isSessionActive: () => Promise.resolve(false),
    assertAuthorized: vi.fn(() =>
      Promise.reject(
        new AdminAuthorizationError(
          'Administrator authentication required. Send /admin to log in.',
          'SESSION_REQUIRED',
        ),
      ),
    ),
    authenticate: vi.fn(() =>
      Promise.resolve({ ok: false as const, reason: 'INVALID_PASSWORD' as const }),
    ),
    logout: vi.fn(() => Promise.resolve()),
    getConfigSummary: () => ({
      configured: true,
      sessionTtlSeconds: 1_800,
      inactivityTimeoutSeconds: 600,
      maxLoginAttempts: 5,
      lockoutSeconds: 900,
      loginRateLimitMax: 10,
      loginRateLimitWindowSeconds: 60,
      hasAllowedAdminUserList: false,
    }),
  } as unknown as AdminAuthService;

  const adminService = {} as unknown as AdminService;

  const env = parseEnv({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/posta',
    REDIS_URL: 'redis://localhost:6379',
    BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
  });

  const bot = new Telegraf<BotContext>(env.BOT_TOKEN);
  const sentMessages: Array<{ chatId: number; text: string; replyMarkup?: InlineKeyboardMarkup }> =
    [];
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
        chatId: Number(payload['chat_id']),
        text: String(payload['text']),
        ...(markup ? { replyMarkup: markup } : {}),
      });
      return Promise.resolve({
        message_id: sentMessages.length,
        date: Math.floor(Date.now() / 1000),
        chat: { id: Number(payload['chat_id']), type: 'private' },
        text: String(payload['text']),
      });
    }
    return Promise.resolve(true);
  }) as typeof Telegram.prototype.callApi);

  const botService = createBotService({
    env,
    logger,
    userService: createUserService(userRepo),
    dashboardService,
    reportingService,
    sourceService,
    destinationService,
    entitlementService,
    billingService,
    adminAuthService,
    adminService,
    sessionStore: createInMemorySessionStore(),
    botInstance: bot,
  });

  return {
    bot,
    botService,
    sentMessages,
    snapshots,
    ordersById,
    billingService,
    entitlementService,
    destinationService,
    reportingService,
    initiateLifetimePurchaseSpy,
    initiateCreditPackPurchaseSpy,
    retryFailedDeliverySpy,
  };
}

describe('Phase 6: Complete User Account, Lifetime Access, Credit & Payment UX', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('1 & 2. New PAYMENT_REQUIRED user sees status-aware menu, exact offer copy, My Account fields, and Heleket lifetime invoice flow', async () => {
    const { bot, botService, sentMessages } = createPhase6Harness();
    await botService.start();

    try {
      // Main menu for PAYMENT_REQUIRED user (Phase 8 mandatory payment gate):
      // displays exact activation prompt & payment-only buttons; hides all restricted features and admin controls.
      await bot.handleUpdate(
        makeCommandUpdate(701001, '/menu', { username: 'alice_trader', firstName: 'Alice' }),
      );
      const menuText = sentMessages.at(-1)?.text ?? '';
      expect(menuText).toContain(
        'Welcome! To activate your account and use this Telegram distribution bot, you must purchase lifetime access for $500.',
      );
      expect(menuText).toContain(
        'Your one-time payment includes 2,000 complimentary distribution credits.',
      );
      expect(menuText).toContain(
        'After activation, you can purchase additional credits whenever you need them.',
      );
      const menuButtons = extractButtons(sentMessages.at(-1)?.replyMarkup).map((b) => b.text);
      expect(menuButtons).toContain('Purchase Lifetime Access');
      expect(menuButtons).toContain('Lifetime Access Info');
      expect(menuButtons).toContain('My Payment Status');
      expect(menuButtons).toContain('My Account');
      expect(menuButtons).toContain('Help and Support');
      expect(menuButtons).not.toContain('Source Channel');
      expect(menuButtons).not.toContain('Destination Channels');
      expect(menuButtons).not.toContain('Distribution Settings');
      expect(menuButtons).not.toContain('Credit Balance');
      expect(menuButtons).not.toContain('Buy Credits');
      expect(menuButtons).not.toContain('Credit Transaction History');
      expect(menuButtons).not.toContain('Delivery History');
      expect(menuButtons.join(' ').toLowerCase()).not.toContain('admin');

      // My Account displays all Section 2 & Section 3 fields with NO free-trial wording
      await bot.handleUpdate(
        makeCommandUpdate(701001, '/account', { username: 'alice_trader', firstName: 'Alice' }),
      );
      const accountText = sentMessages.at(-1)?.text ?? '';
      expect(accountText).toContain('Telegram Username: @alice_trader');
      expect(accountText).toContain('Telegram User ID: 701001');
      expect(accountText).toContain('Account Registration Date: 2026-11-01 08:30 UTC');
      expect(accountText).toContain('Active Destinations: 2');
      expect(accountText).toContain('Account Status: PAYMENT_REQUIRED');
      expect(accountText).toContain('Lifetime Access: Not Purchased');
      expect(accountText).toContain('Credit Balance: 0 credits');
      expect(accountText).toContain(
        'Purchase lifetime access for $500 with a one-time payment. Your purchase includes 2,000 complimentary distribution credits. You can purchase additional credits whenever you need them.',
      );
      expect(accountText.toLowerCase()).not.toContain('trial');

      // Purchase Lifetime Access overview screen (Section 8)
      await bot.handleUpdate(makeCallbackUpdate(701001, buildMenuCallbackData('lifetime_offer')));
      const offerMsg = sentMessages.at(-1);
      expect(offerMsg?.text).toContain('One-time payment: $500');
      expect(offerMsg?.text).toContain('Lifetime access: Permanent');
      expect(offerMsg?.text).toContain('Complimentary credits included: 2,000');
      expect(offerMsg?.text).toContain('Additional credit purchases: Separate');
      expect(extractButtons(offerMsg?.replyMarkup).some((b) => b.data === 'm:buy_lifetime')).toBe(
        true,
      );

      // Clicking Purchase Lifetime Access generates Heleket invoice + pending status + Check Payment Status button
      await bot.handleUpdate(makeCallbackUpdate(701001, buildMenuCallbackData('buy_lifetime')));
      const invoiceMsg = sentMessages.at(-1);
      expect(invoiceMsg?.text).toContain('https://pay.heleket.com/pay/hk_live_lt_1');
      expect(invoiceMsg?.text).toContain('Status: AWAITING_PAYMENT (Pending Heleket Verification)');
      const invoiceButtons = extractButtons(invoiceMsg?.replyMarkup);
      expect(invoiceButtons.some((b) => b.url === 'https://pay.heleket.com/pay/hk_live_lt_1')).toBe(
        true,
      );
      expect(
        invoiceButtons.some((b) => b.data === buildPaymentOrderStatusCallbackData('ord_live_lt_1')),
      ).toBe(true);

      // User can inspect their own pending payment order status cleanly
      await bot.handleUpdate(
        makeCallbackUpdate(701001, buildPaymentOrderStatusCallbackData('ord_live_lt_1')),
      );
      const statusText = sentMessages.at(-1)?.text ?? '';
      expect(statusText).toContain('Order Reference: ord_lt_live_001');
      expect(statusText).toContain('Payment Status: AWAITING_PAYMENT');
      expect(statusText).not.toContain('INTERNAL_ADMIN_REVIEW_NOTE');
    } finally {
      await botService.stop();
    }
  });

  it('3, 7 & 8. LIFETIME_ACTIVE user sees Active account details with Credits Used, hides lifetime purchase, and buys any of the 6 credit packages', async () => {
    const { bot, botService, sentMessages, snapshots } = createPhase6Harness();
    snapshots.set(
      'usr_a',
      makeSnapshot('usr_a', '701001', AccountAccessState.LIFETIME_ACTIVE, {
        creditBalance: 2_500,
        availableCreditBalance: 2_500,
        complimentaryCreditBalance: 1_500,
        purchasedCreditBalance: 1_000,
        activeExpiringAdminGrants: [
          {
            id: 'ctx_exp_1',
            initialCredits: 100,
            remainingCredits: 100,
            expiresAt: new Date('2026-12-31T00:00:00.000Z'),
            createdAt: new Date('2026-11-21T00:00:00.000Z'),
            reason: 'PRIVATE_ADMIN_NOTE_DO_NOT_LEAK',
          },
        ],
      }),
    );
    await botService.start();

    try {
      // Main menu hides Purchase Lifetime Access and shows Buy Credits
      await bot.handleUpdate(makeCommandUpdate(701001, '/menu'));
      const menuLabels = extractButtons(sentMessages.at(-1)?.replyMarkup).map((b) => b.text);
      expect(menuLabels).toContain('Buy Credits');
      expect(menuLabels).toContain('Credit Transaction History');
      expect(menuLabels).not.toContain('Purchase Lifetime Access');

      // My Account shows Section 4 details and does NOT leak private admin grant reason
      await bot.handleUpdate(makeCommandUpdate(701001, '/account'));
      const acctMsg = sentMessages.at(-1);
      expect(acctMsg?.text).toContain('Lifetime Access: Active');
      expect(acctMsg?.text).toContain('Purchase Date: 2026-11-20 12:00 UTC');
      expect(acctMsg?.text).toContain('Complimentary Credits Received: 2,000');
      expect(acctMsg?.text).toContain('Current Credit Balance: 2,500 credits');
      expect(acctMsg?.text).toContain('Credits Used: 750');
      expect(acctMsg?.text).toContain('Lifetime access is permanent with no recurring payments');
      expect(acctMsg?.text).not.toContain('PRIVATE_ADMIN_NOTE_DO_NOT_LEAK');
      expect(extractButtons(acctMsg?.replyMarkup).some((b) => b.text === 'Buy More Credits')).toBe(
        true,
      );

      // Buy Credits opens the Phase 4 menu (Preset Packages, Custom Amount, My Invoices, Payment History, Back to Main Menu)
      await bot.handleUpdate(makeCallbackUpdate(701001, buildMenuCallbackData('buy_credits')));
      const buyMsg = sentMessages.at(-1);
      expect(buyMsg?.text).toContain('1,000 Credits — $10');
      expect(buyMsg?.text).toContain('5,000 Credits — $50');
      expect(buyMsg?.text).toContain('10,000 Credits — $100');
      expect(buyMsg?.text).toContain('20,000 Credits — $200');
      expect(buyMsg?.text).toContain('50,000 Credits — $500');
      expect(buyMsg?.text).toContain('100,000 Credits — $1,000');
      expect(buyMsg?.text).toContain('Minimum Purchase: $10 (1,000 credits)');
      const buyMenuButtons = extractButtons(buyMsg?.replyMarkup).map((b) => b.text);
      expect(buyMenuButtons).toEqual([
        'Preset Packages',
        'Custom Amount',
        'My Invoices',
        'Payment History',
        '« Back to Main Menu',
      ]);

      // Preset Packages displays all 6 standard packages ($10..$1,000)
      await bot.handleUpdate(makeCallbackUpdate(701001, buildMenuCallbackData('credit_packs')));
      const packMsg = sentMessages.at(-1);
      const packButtons = extractButtons(packMsg?.replyMarkup);
      expect(packButtons.filter((b) => b.data?.startsWith('cp:pack_'))).toHaveLength(6);

      // Selecting 10,000 credit pack generates Heleket invoice link & pending status
      await bot.handleUpdate(makeCallbackUpdate(701001, buildCreditPackCallbackData('pack_10000')));
      const packInvoice = sentMessages.at(-1);
      expect(packInvoice?.text).toContain('10,000 Purchased Distribution Credits');
      expect(packInvoice?.text).toContain('$100 (USD)');
      expect(packInvoice?.text).toContain(
        'Status: AWAITING_PAYMENT (Pending Heleket Verification)',
      );
      expect(packInvoice?.text).toContain('https://pay.heleket.com/pay/hk_inv_pack_10000');
    } finally {
      await botService.stop();
    }
  });

  it('4. LIFETIME_ACTIVE user with 0 credits is blocked from resuming distribution and receives clear low-credit message with Buy Credits button', async () => {
    const { bot, botService, sentMessages, snapshots } = createPhase6Harness();
    const zeroSnap = makeSnapshot('usr_a', '701001', AccountAccessState.LIFETIME_ACTIVE, {
      creditBalance: 0,
      availableCreditBalance: 0,
      complimentaryCreditBalance: 0,
      purchasedCreditBalance: 0,
    });
    snapshots.set('usr_a', zeroSnap);
    await botService.start();

    try {
      await bot.handleUpdate(makeCommandUpdate(701001, '/resume'));
      expect(sentMessages.at(-1)?.text).toContain('Insufficient credits (0 available)');

      const lowCreditMsg = buildZeroCreditsNotificationMessage(zeroSnap);
      expect(lowCreditMsg).toContain('Current Available Balance: 0 credits');
      expect(lowCreditMsg).toContain(
        'delivery history and channel configuration are completely preserved',
      );
      expect(lowCreditMsg).toContain('Buy Credits');
      const lowCreditButtons = extractButtons(buildZeroCreditsNotificationKeyboard().reply_markup);
      expect(
        lowCreditButtons.some((b) => b.text === 'Buy Credits' && b.data === 'm:buy_credits'),
      ).toBe(true);
    } finally {
      await botService.stop();
    }
  });

  it('5. EXEMPT user sees complimentary access details, hides purchase buttons, and NEVER exposes private admin exemption notes', async () => {
    const { bot, botService, sentMessages, snapshots } = createPhase6Harness();
    snapshots.set('usr_a', makeSnapshot('usr_a', '701001', AccountAccessState.EXEMPT));
    await botService.start();

    try {
      await bot.handleUpdate(makeCommandUpdate(701001, '/menu'));
      const menuLabels = extractButtons(sentMessages.at(-1)?.replyMarkup).map((b) => b.text);
      expect(menuLabels).not.toContain('Purchase Lifetime Access');
      expect(menuLabels).not.toContain('Buy Credits');
      expect(menuLabels).toContain('Source Channel');
      expect(menuLabels).toContain('Destination Channels');

      await bot.handleUpdate(makeCommandUpdate(701001, '/account'));
      const accountText = sentMessages.at(-1)?.text ?? '';
      expect(accountText).toContain('Complimentary Access (EXEMPT)');
      expect(accountText).toContain('Lifetime Access: Complimentary Access (payment not required)');
      expect(accountText).toContain('Credit Purchases: Not required');
      expect(accountText).toContain('Credit Deductions: Disabled');
      expect(accountText).not.toContain('SECRET_VIP_INTERNAL_NOTE_DO_NOT_SHOW_TO_USER');
      expect(accountText).not.toContain('Exemption Note');

      await bot.handleUpdate(makeCallbackUpdate(701001, buildMenuCallbackData('lifetime_offer')));
      const offerText = sentMessages.at(-1)?.text ?? '';
      expect(offerText).toContain('complimentary access');
      expect(offerText).not.toContain('SECRET_VIP_INTERNAL_NOTE_DO_NOT_SHOW_TO_USER');
    } finally {
      await botService.stop();
    }
  });

  it('6. SUSPENDED user is blocked from purchases, distribution settings, source/destination changes, and retry, and is never auto-restored', async () => {
    const {
      bot,
      botService,
      sentMessages,
      snapshots,
      initiateLifetimePurchaseSpy,
      initiateCreditPackPurchaseSpy,
      retryFailedDeliverySpy,
    } = createPhase6Harness();
    snapshots.set('usr_a', makeSnapshot('usr_a', '701001', AccountAccessState.SUSPENDED));
    await botService.start();

    try {
      await bot.handleUpdate(makeCommandUpdate(701001, '/menu'));
      const menuMsg = sentMessages.at(-1);
      expect(menuMsg?.text).toContain('Account Suspended');
      expect(menuMsg?.text).toContain('never restored automatically');
      const suspendedMenuButtons = extractButtons(menuMsg?.replyMarkup).map((b) => b.text);
      expect(suspendedMenuButtons).toEqual(['My Account', 'Payment History', 'Help and Support']);

      // Attempt forged callbacks for restricted operations — all blocked!
      for (const cb of [
        buildMenuCallbackData('buy_lifetime'),
        buildMenuCallbackData('buy_credits'),
        buildCreditPackCallbackData('pack_1000'),
        buildMenuCallbackData('dist_settings'),
        buildMenuCallbackData('connect_src'),
        buildMenuCallbackData('add_dst'),
        buildMenuCallbackData('pause'),
        buildMenuCallbackData('resume'),
      ]) {
        await bot.handleUpdate(makeCallbackUpdate(701001, cb));
        expect(sentMessages.at(-1)?.text).toContain('Account Suspended');
      }

      expect(initiateLifetimePurchaseSpy).not.toHaveBeenCalled();
      expect(initiateCreditPackPurchaseSpy).not.toHaveBeenCalled();
      expect(retryFailedDeliverySpy).not.toHaveBeenCalled();
    } finally {
      await botService.stop();
    }
  });

  it('11 & 12. Payment History and Credit Transaction History paginate cleanly with all required fields', async () => {
    const { bot, botService, sentMessages, snapshots } = createPhase6Harness();
    snapshots.set('usr_a', makeSnapshot('usr_a', '701001', AccountAccessState.LIFETIME_ACTIVE));
    await botService.start();

    try {
      // Payment history page 1 -> Next -> page 2 (completed payments only; expired order excluded!)
      await bot.handleUpdate(makeCommandUpdate(701001, '/payments'));
      const payPage1 = sentMessages.at(-1);
      expect(payPage1?.text).toContain('Payment History (Page 1 of 2 • 2 completed payments)');
      expect(payPage1?.text).toContain('ord_lt_a_1');
      expect(payPage1?.text).toContain('HELEKET');
      expect(payPage1?.text).toContain('hk_inv_phase6_001');
      expect(payPage1?.text).not.toContain('ord_cr_a_2');
      expect(
        extractButtons(payPage1?.replyMarkup).some(
          (b) => b.data === buildPaymentHistoryPageCallbackData(2),
        ),
      ).toBe(true);

      await bot.handleUpdate(makeCallbackUpdate(701001, buildPaymentHistoryPageCallbackData(2)));
      const payPage2 = sentMessages.at(-1);
      expect(payPage2?.text).toContain('Payment History (Page 2 of 2 • 2 completed payments)');
      expect(payPage2?.text).toContain('ord_cr_a_3');
      expect(payPage2?.text).toContain('0xtx_cr_3');

      // Credit transaction history page 1 -> Next -> page 2
      await bot.handleUpdate(makeCallbackUpdate(701001, buildMenuCallbackData('credit_history')));
      const crPage1 = sentMessages.at(-1);
      expect(crPage1?.text).toContain('Credit Transaction History');
      expect(crPage1?.text).toContain('Current Credit Balance: 2,500 credits');
      expect(crPage1?.text).toContain('Complimentary Lifetime Credits Received: 2,000');
      expect(crPage1?.text).toContain('Purchased Credits Received: 1,000');
      expect(crPage1?.text).toContain('Administrative Complimentary Credits Received: 250');
      expect(crPage1?.text).toContain('Credits Consumed: 750');
      expect(crPage1?.text).toContain('Recent Transactions (Page 1 of 2 • 4 total)');
      expect(
        extractButtons(crPage1?.replyMarkup).some(
          (b) => b.data === buildCreditHistoryPageCallbackData(2),
        ),
      ).toBe(true);

      await bot.handleUpdate(makeCallbackUpdate(701001, buildCreditHistoryPageCallbackData(2)));
      const crPage2 = sentMessages.at(-1);
      expect(crPage2?.text).toContain('Recent Transactions (Page 2 of 2 • 4 total)');
      expect(crPage2?.text).toContain('Delivered translated post to @dest_es');
    } finally {
      await botService.stop();
    }
  });

  it('13. Callback authorization blocks cross-user payment order lookup, cross-user destination mutations, and unauthorized admin callbacks', async () => {
    const { bot, botService, sentMessages, snapshots } = createPhase6Harness();
    snapshots.set('usr_a', makeSnapshot('usr_a', '701001', AccountAccessState.LIFETIME_ACTIVE));
    await botService.start();

    try {
      expect(parseCallbackData(buildPaymentOrderStatusCallbackData('ord_b_secret'))).toEqual({
        type: 'payment_order_status',
        orderId: 'ord_b_secret',
      });

      // User A tries to inspect User B's payment order via forged callback -> DENIED!
      await bot.handleUpdate(
        makeCallbackUpdate(701001, buildPaymentOrderStatusCallbackData('ord_b_secret')),
      );
      expect(sentMessages.at(-1)?.text).toContain('payment order was not found in your account');
      expect(sentMessages.at(-1)?.text).not.toContain('ord_lt_bob_secret');

      // User A tries to pause User B's destination via forged callback -> DENIED!
      await bot.handleUpdate(
        makeCallbackUpdate(701001, buildDestinationCallbackData('pause', 'dst_bob_only')),
      );
      expect(sentMessages.at(-1)?.text).toContain(
        'destination channel was not found in your account',
      );

      // Ordinary User A tries to invoke an admin menu callback directly -> DENIED!
      await bot.handleUpdate(makeCallbackUpdate(701001, buildAdminMenuCallbackData('home')));
      expect(sentMessages.at(-1)?.text).toContain('Administrator');
      expect(sentMessages.at(-1)?.text).not.toContain('User Management');
    } finally {
      await botService.stop();
    }
  });

  it('9 & 10. Payment notifications fire once per outcome (lifetime, credit pack, expired, failed, review) and strictly prevent duplicates', async () => {
    const logger = pino({ level: 'silent' });
    const notifications: Array<{ telegramUserId: string; text: string }> = [];

    const orderStore = new Map<
      string,
      PaymentOrder & { user: { id: string; telegramUserId: string; status: UserStatus } }
    >();
    const entitlementStore = new Map<string, Record<string, unknown>>();
    const creditTxStore = new Map<string, Record<string, unknown>>();
    const webhookEventKeys = new Set<string>();

    const seedOrder = (
      id: string,
      orderNumber: string,
      kind: PaymentOrderKind,
      amountCents: number,
      creditsToGrant: number,
    ) => {
      orderStore.set(id, {
        ...makeOrder({
          id,
          orderNumber,
          userId: 'usr_notify',
          telegramUserId: '709001',
          kind,
          amountCents,
          creditsToGrant,
          status: PaymentOrderStatus.AWAITING_PAYMENT,
          providerInvoiceId: `inv_${id}`,
          providerStatus: 'check',
          providerPaidAmount: null,
          providerPaidCurrency: null,
          providerTxHash: null,
          paidAt: null,
          verifiedAt: null,
          settledAt: null,
          reviewNote: null,
          metadataJson: {},
        }),
        user: { id: 'usr_notify', telegramUserId: '709001', status: UserStatus.ACTIVE },
      });
    };

    seedOrder('o_lt', 'ord_lt_n1', PaymentOrderKind.LIFETIME_ACCESS, 50_000, 2_000);
    seedOrder('o_cr', 'ord_cr_n2', PaymentOrderKind.CREDIT_PACK, 1_000, 1_000);
    seedOrder('o_exp', 'ord_exp_n3', PaymentOrderKind.CREDIT_PACK, 1_000, 1_000);
    seedOrder('o_fail', 'ord_fail_n4', PaymentOrderKind.CREDIT_PACK, 1_000, 1_000);
    seedOrder('o_rev', 'ord_rev_n5', PaymentOrderKind.CREDIT_PACK, 5_000, 5_000);

    const txStub = {
      $queryRaw: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join(' ');
        if (sql.includes('payment_orders')) {
          const orderNumber = typeof values[0] === 'string' ? values[0] : '';
          const providerInvoiceId = typeof values[1] === 'string' ? values[1] : '';
          for (const order of orderStore.values()) {
            if (
              order.orderNumber === orderNumber ||
              order.providerInvoiceId === providerInvoiceId
            ) {
              return Promise.resolve([{ id: order.id }]);
            }
          }
          return Promise.resolve([]);
        }
        return Promise.resolve([]);
      }),
      paymentOrder: {
        findUnique: vi.fn((args: { where: { id: string } }) =>
          Promise.resolve(orderStore.get(args.where.id) ?? null),
        ),
        findFirst: vi.fn(
          (args: {
            where: { OR?: Array<{ orderNumber?: string; providerInvoiceId?: string }> };
          }) => {
            const clauses = args.where.OR ?? [];
            for (const order of orderStore.values()) {
              for (const clause of clauses) {
                if (
                  (clause.orderNumber && order.orderNumber === clause.orderNumber) ||
                  (clause.providerInvoiceId && order.providerInvoiceId === clause.providerInvoiceId)
                ) {
                  return Promise.resolve(order);
                }
              }
            }
            return Promise.resolve(null);
          },
        ),
        update: vi.fn((args: { where: { id: string }; data: Record<string, unknown> }) => {
          const existing = orderStore.get(args.where.id);
          if (!existing) throw new Error('Order not found');
          const updated = { ...existing, ...args.data };
          orderStore.set(args.where.id, updated);
          return Promise.resolve(updated);
        }),
      },
      paymentWebhookEvent: {
        findUnique: vi.fn((args: { where: { eventKey: string } }) =>
          Promise.resolve(webhookEventKeys.has(args.where.eventKey) ? { id: 'we_1' } : null),
        ),
        create: vi.fn((args: { data: { eventKey: string } }) => {
          webhookEventKeys.add(args.data.eventKey);
          return Promise.resolve({ id: 'we_new' });
        }),
      },
      userEntitlement: {
        upsert: vi.fn(
          (args: {
            where: { userId: string };
            create: Record<string, unknown>;
            update: Record<string, unknown>;
          }) => {
            const existing = entitlementStore.get(args.where.userId);
            const next = existing
              ? { ...existing, ...args.update }
              : {
                  id: 'ent_1',
                  userId: args.where.userId,
                  accessState: AccountAccessState.PAYMENT_REQUIRED,
                  lifetimeActive: false,
                  lifetimePurchasedAt: null,
                  lifetimePaymentOrderId: null,
                  lifetimePaymentAmountCents: null,
                  lifetimePaymentCurrency: null,
                  lifetimePaymentProvider: null,
                  lifetimeBonusGrantTxId: null,
                  lifetimeBonusCreditsGranted: 0,
                  creditBalance: 0,
                  complimentaryCreditBalance: 0,
                  adminComplimentaryCreditBalance: 0,
                  purchasedCreditBalance: 0,
                  isExempt: false,
                  isSuspended: false,
                  ...args.create,
                };
            entitlementStore.set(args.where.userId, next);
            return Promise.resolve(next);
          },
        ),
        findUnique: vi.fn((args: { where: { userId: string } }) =>
          Promise.resolve(entitlementStore.get(args.where.userId) ?? null),
        ),
        update: vi.fn((args: { where: { userId: string }; data: Record<string, unknown> }) => {
          const existing = entitlementStore.get(args.where.userId) ?? {};
          const next = { ...existing, ...args.data };
          entitlementStore.set(args.where.userId, next);
          return Promise.resolve(next);
        }),
      },
      creditTransaction: {
        findUnique: vi.fn((args: { where: { idempotencyKey: string } }) =>
          Promise.resolve(creditTxStore.get(args.where.idempotencyKey) ?? null),
        ),
        create: vi.fn((args: { data: { idempotencyKey: string } }) => {
          const created = { id: `ctx_${creditTxStore.size + 1}`, ...args.data };
          creditTxStore.set(args.data.idempotencyKey, created);
          return Promise.resolve(created);
        }),
      },
    };

    const prismaStub = {
      $transaction: vi.fn((fn: (tx: typeof txStub) => Promise<unknown>) => fn(txStub)),
    } as unknown as PrismaClient;

    const billing = createBillingService({
      prisma: prismaStub,
      entitlementService: {} as EntitlementService,
      heleketClient: {} as PaymentProviderAdapter,
      notifyUser: (telegramUserId, text) => {
        notifications.push({ telegramUserId, text });
        return Promise.resolve();
      },
      logger,
    });

    const sendEvent = (
      event: Partial<VerifiedPaymentEvent> &
        Pick<
          VerifiedPaymentEvent,
          'providerInvoiceId' | 'orderNumber' | 'providerStatus' | 'normalizedStatus' | 'amount'
        >,
    ) =>
      billing.settleVerifiedPaymentEvent({
        currency: 'USD',
        paymentAmount: event.amount,
        paymentAmountUsd: event.amount,
        paymentCurrency: 'USDT',
        txHash: '0xabc',
        isFinal: true,
        source: 'reconciliation',
        ...event,
      });

    // 1. Confirmed Lifetime payment -> 1 notification; replay -> 0 new notifications!
    await sendEvent({
      providerInvoiceId: 'inv_o_lt',
      orderNumber: 'ord_lt_n1',
      providerStatus: 'paid',
      normalizedStatus: 'paid',
      amount: '500.00',
    });
    await sendEvent({
      providerInvoiceId: 'inv_o_lt',
      orderNumber: 'ord_lt_n1',
      providerStatus: 'paid',
      normalizedStatus: 'paid',
      amount: '500.00',
    });
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.text).toContain('Lifetime Access Activated!');
    expect(notifications[0]?.text).toContain('2,000');

    // 2. Confirmed Credit Pack payment -> 1 notification; replay -> 0 new notifications!
    await sendEvent({
      providerInvoiceId: 'inv_o_cr',
      orderNumber: 'ord_cr_n2',
      providerStatus: 'paid',
      normalizedStatus: 'paid',
      amount: '10.00',
    });
    await sendEvent({
      providerInvoiceId: 'inv_o_cr',
      orderNumber: 'ord_cr_n2',
      providerStatus: 'paid',
      normalizedStatus: 'paid',
      amount: '10.00',
    });
    expect(notifications).toHaveLength(2);
    expect(notifications[1]?.text).toContain('Credit Purchase Confirmed!');
    expect(notifications[1]?.text).toContain('+1,000');
    expect(notifications[1]?.text).toContain('3,000 credits');

    // 3. Expired payment -> 1 notification; duplicate reconciliation -> 0 new notifications!
    await sendEvent({
      providerInvoiceId: 'inv_o_exp',
      orderNumber: 'ord_exp_n3',
      providerStatus: 'cancel',
      normalizedStatus: 'expired',
      amount: '10.00',
    });
    await sendEvent({
      providerInvoiceId: 'inv_o_exp',
      orderNumber: 'ord_exp_n3',
      providerStatus: 'cancel',
      normalizedStatus: 'expired',
      amount: '10.00',
    });
    expect(notifications).toHaveLength(3);
    expect(notifications[2]?.text).toContain('Payment Invoice Expired');
    expect(notifications[2]?.text).toContain('ord_exp_n3');

    // 4. Failed payment -> 1 notification; duplicate -> 0 new notifications!
    await sendEvent({
      providerInvoiceId: 'inv_o_fail',
      orderNumber: 'ord_fail_n4',
      providerStatus: 'fail',
      normalizedStatus: 'failed',
      amount: '10.00',
    });
    await sendEvent({
      providerInvoiceId: 'inv_o_fail',
      orderNumber: 'ord_fail_n4',
      providerStatus: 'fail',
      normalizedStatus: 'failed',
      amount: '10.00',
    });
    expect(notifications).toHaveLength(4);
    expect(notifications[3]?.text).toContain('Payment Failed');
    expect(notifications[3]?.text).toContain('ord_fail_n4');

    // 5. Review required (`locked`) -> 1 notification with NO raw internal reviewReason leaked; duplicate -> 0 new notifications!
    await sendEvent({
      providerInvoiceId: 'inv_o_rev',
      orderNumber: 'ord_rev_n5',
      providerStatus: 'locked',
      normalizedStatus: 'review_required',
      amount: '50.00',
    });
    await sendEvent({
      providerInvoiceId: 'inv_o_rev',
      orderNumber: 'ord_rev_n5',
      providerStatus: 'locked',
      normalizedStatus: 'review_required',
      amount: '50.00',
    });
    expect(notifications).toHaveLength(5);
    expect(notifications[4]?.text).toContain('Payment Requires Review');
    expect(notifications[4]?.text).toContain('ord_rev_n5');
    expect(notifications[4]?.text).not.toContain('manual administrative review');
  });
});
