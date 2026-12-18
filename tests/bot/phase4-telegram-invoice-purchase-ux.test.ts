import pino from 'pino';
import { Telegraf, Telegram } from 'telegraf';
import type { InlineKeyboardMarkup, Update, UserFromGetMe } from 'telegraf/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBotService, type BotContext } from '../../src/bot/index.js';
import { createInMemorySessionStore } from '../../src/bot/session/session.store.js';
import {
  buildCreditPackCallbackData,
  buildFlowConfirmCallbackData,
  buildInvoiceDetailCallbackData,
  buildInvoicesPageCallbackData,
  buildMenuCallbackData,
  buildPaymentOrderStatusCallbackData,
  parseCallbackData,
} from '../../src/bot/validation/input.schemas.js';
import { parseEnv } from '../../src/config/env.js';
import {
  AccountAccessState,
  InvoiceType,
  PaymentOrderKind,
  PaymentOrderStatus,
  PaymentProvider,
  UserStatus,
  type PaymentOrder,
  type User,
} from '../../src/generated/prisma/client.js';
import type { UpsertUserInput, UserRepository } from '../../src/repositories/user.repository.js';
import {
  CREDIT_PACKS,
  calculateCustomCreditPurchase,
  isPaidInvoiceStatus,
  type AccountEntitlementSnapshot,
  type BillingService,
  type CustomCreditPurchaseInitResult,
  type EntitlementService,
} from '../../src/services/billing/index.js';
import { createUserService } from '../../src/services/user/user.service.js';

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 999_444,
  is_bot: true,
  first_name: 'PostaBot',
  username: 'posta_phase4_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

let seq = 400_000;

function makeCommandUpdate(telegramUserId: number, command: string): Update {
  seq += 1;
  const token = command.split(/\s+/)[0] ?? command;
  return {
    update_id: seq,
    message: {
      message_id: seq,
      date: Math.floor(Date.now() / 1000),
      chat: { id: telegramUserId, type: 'private', first_name: 'User' },
      from: { id: telegramUserId, is_bot: false, first_name: 'User' },
      text: command,
      entities: [{ offset: 0, length: token.length, type: 'bot_command' }],
    },
  };
}

function makeTextUpdate(telegramUserId: number, text: string): Update {
  seq += 1;
  return {
    update_id: seq,
    message: {
      message_id: seq,
      date: Math.floor(Date.now() / 1000),
      chat: { id: telegramUserId, type: 'private', first_name: 'User' },
      from: { id: telegramUserId, is_bot: false, first_name: 'User' },
      text,
    },
  };
}

function makeCallbackUpdate(
  telegramUserId: number,
  data: string,
  options?: { readonly messageId?: number },
): Update {
  seq += 1;
  const messageId = options?.messageId ?? seq;
  return {
    update_id: seq,
    callback_query: {
      id: `cb_p4_${seq}`,
      from: { id: telegramUserId, is_bot: false, first_name: 'User' },
      chat_instance: `ci_${telegramUserId}`,
      data,
      message: {
        message_id: messageId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: telegramUserId, type: 'private', first_name: 'User' },
        text: 'menu',
      },
    },
  };
}

function extractButtons(
  markup?: InlineKeyboardMarkup,
): Array<{ text: string; data?: string; url?: string }> {
  if (!markup) return [];
  return markup.inline_keyboard.flat().map((btn) => {
    if ('url' in btn) return { text: btn.text, url: btn.url };
    if ('callback_data' in btn) return { text: btn.text, data: btn.callback_data };
    return { text: btn.text };
  });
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
    lifetimePurchasedAt: isLifetime ? new Date('2026-11-20T10:00:00.000Z') : null,
    lifetimePaymentOrderId: isLifetime ? 'ord_lt_seed' : null,
    lifetimePaymentAmountCents: isLifetime ? 50_000 : null,
    lifetimePaymentCurrency: isLifetime ? 'USD' : null,
    lifetimePaymentProvider: isLifetime ? PaymentProvider.HELEKET : null,
    lifetimeBonusGrantTxId: isLifetime ? 'ctx_bonus' : null,
    lifetimeBonusCreditsGranted: isLifetime ? 2_000 : 0,
    creditBalance: isLifetime ? 2_000 : 0,
    reservedCreditBalance: 0,
    availableCreditBalance: isLifetime ? 2_000 : 0,
    complimentaryCreditBalance: isLifetime ? 2_000 : 0,
    adminComplimentaryCreditBalance: 0,
    purchasedCreditBalance: 0,
    activeExpiringAdminGrants: [],
    isExempt: accessState === AccountAccessState.EXEMPT,
    exemptGrantedAt:
      accessState === AccountAccessState.EXEMPT ? new Date('2026-11-10T00:00:00.000Z') : null,
    exemptReason: null,
    isSuspended: accessState === AccountAccessState.SUSPENDED,
    suspendedAt:
      accessState === AccountAccessState.SUSPENDED ? new Date('2026-11-25T00:00:00.000Z') : null,
    suspensionReason:
      accessState === AccountAccessState.SUSPENDED ? 'Suspended for policy violation' : null,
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
      maxCreditPurchaseCents: null,
      creditsPerDelivery: 1,
    },
    ...overrides,
  };
}

function makeOrder(overrides: Partial<PaymentOrder> = {}): PaymentOrder {
  const createdAt = new Date('2026-11-26T10:00:00.000Z');
  const kind = overrides.kind ?? PaymentOrderKind.CREDIT_PACK;
  const invoiceType =
    overrides.invoiceType ??
    (kind === PaymentOrderKind.LIFETIME_ACCESS
      ? InvoiceType.LIFETIME_PURCHASE
      : InvoiceType.CREDIT_PURCHASE);
  return {
    id: 'ord_p4_default',
    orderNumber: 'ord_cr_default_001',
    userId: 'usr_alice',
    telegramUserId: '401001',
    kind,
    invoiceType,
    provider: PaymentProvider.HELEKET,
    creditPackageId: null,
    packageCodeSnapshot: null,
    packageNameSnapshot: null,
    amountCents: 2_500,
    currency: 'USD',
    creditsToGrant: 2_500,
    status: PaymentOrderStatus.AWAITING_PAYMENT,
    providerInvoiceId: 'hk_p4_default',
    paymentUrl: 'https://pay.heleket.com/pay/hk_p4_default',
    providerStatus: 'check',
    providerPaidAmount: null,
    providerPaidCurrency: null,
    providerNetwork: null,
    expectedNetwork: null,
    providerTxHash: null,
    providerPayerAddress: null,
    lastWebhookEventRef: null,
    lastReconciledAt: null,
    failureReason: null,
    requiresReview: false,
    reviewNote: null,
    expiresAt: new Date(Date.now() + 3_600_000),
    verifiedAt: null,
    paidAt: null,
    settledAt: null,
    expiredAt: null,
    failedAt: null,
    cancelledAt: null,
    disputedAt: null,
    metadataJson: null,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

function createPhase4Harness(options?: {
  readonly maxCreditPurchaseCents?: number | null;
  readonly customPurchaseDelayMs?: number;
  readonly customPurchaseError?: boolean;
}) {
  const logger = pino({ level: 'silent' });
  const maxAmountCents = options?.maxCreditPurchaseCents ?? null;
  const usersByTg = new Map<string, User>([
    [
      '401001',
      {
        id: 'usr_alice',
        telegramUserId: '401001',
        username: 'alice_p4',
        firstName: 'Alice',
        status: UserStatus.ACTIVE,
        createdAt: new Date('2026-11-01T08:00:00.000Z'),
        updatedAt: new Date('2026-11-01T08:00:00.000Z'),
      },
    ],
    [
      '401002',
      {
        id: 'usr_bob',
        telegramUserId: '401002',
        username: 'bob_p4',
        firstName: 'Bob',
        status: UserStatus.ACTIVE,
        createdAt: new Date('2026-11-02T09:00:00.000Z'),
        updatedAt: new Date('2026-11-02T09:00:00.000Z'),
      },
    ],
  ]);

  const snapshots = new Map<string, AccountEntitlementSnapshot>([
    [
      'usr_alice',
      makeSnapshot('usr_alice', '401001', AccountAccessState.LIFETIME_ACTIVE, {
        billingConfig: {
          lifetimePriceCents: 50_000,
          lifetimeCurrency: 'USD',
          lifetimeBonusCredits: 2_000,
          creditsPerUsd: 100,
          minCreditPurchaseCents: 1_000,
          minCreditPurchaseCredits: 1_000,
          maxCreditPurchaseCents: maxAmountCents,
          creditsPerDelivery: 1,
        },
      }),
    ],
    ['usr_bob', makeSnapshot('usr_bob', '401002', AccountAccessState.LIFETIME_ACTIVE)],
  ]);

  const ordersById = new Map<string, PaymentOrder>();
  let customSeq = 1;
  let packSeq = 1;
  let lifetimeSeq = 1;
  let failNextCustom = options?.customPurchaseError ?? false;

  const userRepo: UserRepository = {
    findById: (id) => {
      const found = [...usersByTg.values()].find((u) => u.id === id);
      return Promise.resolve(found ? { ...found, settings: null } : null);
    },
    findByTelegramUserId: (tgId) => {
      const found = usersByTg.get(tgId);
      return Promise.resolve(found ? { ...found, settings: null } : null);
    },
    upsertByTelegramUserId: (input: UpsertUserInput) => {
      const existing = usersByTg.get(input.telegramUserId);
      if (existing) return Promise.resolve(existing);
      const created: User = {
        id: `usr_${input.telegramUserId}`,
        telegramUserId: input.telegramUserId,
        username: input.username ?? null,
        firstName: input.firstName ?? null,
        status: UserStatus.ACTIVE,
        createdAt: new Date(),
        updatedAt: new Date(),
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
      Promise.resolve({
        lifetimePriceCents: 50_000,
        lifetimeCurrency: 'USD',
        lifetimeBonusCredits: 2_000,
        creditsPerUsd: 100,
        minCreditPurchaseCents: 1_000,
        minCreditPurchaseCredits: 1_000,
        maxCreditPurchaseCents: maxAmountCents,
        creditsPerDelivery: 1,
      }),
    ),
    isAuthorizedAdmin: vi.fn(() => false),
    getAccountEntitlement: vi.fn((userId: string) => {
      const snap = snapshots.get(userId);
      if (!snap) throw new Error(`Missing snapshot for ${userId}`);
      return Promise.resolve(snap);
    }),
    checkDistributionEligibility: vi.fn(() => Promise.reject(new Error('not used'))),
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

  const initiateCustomCreditPurchaseSpy = vi.fn(
    async (
      userId: string,
      input: { readonly rawAmount: unknown; readonly currency?: string },
    ): Promise<CustomCreditPurchaseInitResult> => {
      if (options?.customPurchaseDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.customPurchaseDelayMs));
      }
      const snap = snapshots.get(userId);
      if (snap?.accessState === AccountAccessState.SUSPENDED) {
        return {
          ok: false,
          reason: 'ACCOUNT_SUSPENDED',
          userMessage: 'Your account is currently suspended.',
        };
      }
      if (snap?.accessState === AccountAccessState.EXEMPT) {
        return {
          ok: false,
          reason: 'ALREADY_EXEMPT',
          userMessage: 'Your account has complimentary exempt access.',
        };
      }
      if (snap?.accessState !== AccountAccessState.LIFETIME_ACTIVE) {
        return {
          ok: false,
          reason: 'PAYMENT_REQUIRED',
          userMessage: 'Lifetime access must be activated first.',
        };
      }
      if (failNextCustom) {
        failNextCustom = false;
        return {
          ok: false,
          reason: 'PAYMENT_PROVIDER_ERROR',
          userMessage:
            'Could not create a Heleket payment invoice right now. Please try again in a moment.',
        };
      }
      const quote = calculateCustomCreditPurchase(input, {
        maxCreditPurchaseCents: maxAmountCents,
      });
      if (!quote.ok) {
        return {
          ok: false,
          reason: 'INVALID_AMOUNT',
          validationCode: quote.code,
          userMessage: quote.message,
        };
      }
      const num = customSeq++;
      const order = makeOrder({
        id: `ord_custom_${num}`,
        orderNumber: `ord_cr_custom_p4_${num}`,
        userId,
        telegramUserId: snap.telegramUserId,
        amountCents: quote.amountCents,
        currency: quote.currency,
        creditsToGrant: quote.credits,
        providerInvoiceId: `hk_custom_p4_${num}`,
        paymentUrl: `https://pay.heleket.com/pay/hk_custom_p4_${num}`,
      });
      ordersById.set(order.id, order);
      return {
        ok: true,
        order,
        paymentUrl: order.paymentUrl ?? '',
        amountCents: quote.amountCents,
        amountDecimal: quote.amountDecimal,
        amountDisplay: quote.amountDisplay,
        currency: quote.currency,
        credits: quote.credits,
        creditsPerUsd: quote.creditsPerUsd,
      };
    },
  );

  const initiateCreditPackPurchaseSpy = vi.fn((userId: string, packId: string) => {
    const snap = snapshots.get(userId);
    if (snap?.accessState !== AccountAccessState.LIFETIME_ACTIVE) {
      return Promise.resolve({
        ok: false as const,
        reason: 'PAYMENT_REQUIRED' as const,
        userMessage: 'Lifetime access required.',
      });
    }
    const pack = CREDIT_PACKS.find((p) => p.id === packId);
    if (!pack) {
      return Promise.resolve({
        ok: false as const,
        reason: 'INVALID_PACK' as const,
        userMessage: 'Pack not found.',
      });
    }
    const num = packSeq++;
    const order = makeOrder({
      id: `ord_pack_${num}`,
      orderNumber: `ord_cr_pack_p4_${num}`,
      userId,
      telegramUserId: snap.telegramUserId,
      packageCodeSnapshot: pack.id,
      packageNameSnapshot: pack.name,
      amountCents: pack.amountCents,
      creditsToGrant: pack.credits,
      providerInvoiceId: `hk_pack_p4_${num}`,
      paymentUrl: `https://pay.heleket.com/pay/hk_pack_p4_${num}`,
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

  const initiateLifetimePurchaseSpy = vi.fn((userId: string) => {
    const snap = snapshots.get(userId);
    if (snap?.accessState !== AccountAccessState.PAYMENT_REQUIRED) {
      return Promise.resolve({
        ok: false as const,
        reason: 'ALREADY_LIFETIME_ACTIVE' as const,
        userMessage: 'Lifetime access is already active.',
      });
    }
    const num = lifetimeSeq++;
    const order = makeOrder({
      id: `ord_lt_${num}`,
      orderNumber: `ord_lt_p4_${num}`,
      userId,
      telegramUserId: snap.telegramUserId,
      kind: PaymentOrderKind.LIFETIME_ACCESS,
      invoiceType: InvoiceType.LIFETIME_PURCHASE,
      amountCents: 50_000,
      creditsToGrant: 2_000,
      providerInvoiceId: `hk_lt_p4_${num}`,
      paymentUrl: `https://pay.heleket.com/pay/hk_lt_p4_${num}`,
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

  const billingService: BillingService = {
    getAvailableCreditPacks: vi.fn(() => Promise.resolve(CREDIT_PACKS)),
    getCreditPurchaseRules: vi.fn(() =>
      Promise.resolve({
        currency: 'USD',
        creditsPerUsd: 100,
        minAmountCents: 1_000,
        minAmountDisplay: '$10',
        minCredits: 1_000,
        maxAmountCents,
        maxAmountDisplay:
          maxAmountCents !== null ? `$${(maxAmountCents / 100).toLocaleString('en-US')}` : null,
        maxDecimalPlaces: 2,
        presetPackages: CREDIT_PACKS,
      }),
    ),
    quoteCustomCreditPurchase: vi.fn(
      (input: { readonly rawAmount: unknown; readonly currency?: string }) =>
        Promise.resolve(
          calculateCustomCreditPurchase(input, { maxCreditPurchaseCents: maxAmountCents }),
        ),
    ),
    initiateLifetimePurchase: initiateLifetimePurchaseSpy,
    initiateCreditPackPurchase: initiateCreditPackPurchaseSpy,
    initiateCustomCreditPurchase: initiateCustomCreditPurchaseSpy,
    processVerifiedHeleketWebhook: vi.fn(() => Promise.reject(new Error('not used'))),
    reverifyOrderWithProvider: vi.fn(() => Promise.reject(new Error('not used'))),
    settleVerifiedPaymentEvent: vi.fn(() => Promise.reject(new Error('not used'))),
    tracePaymentAudit: vi.fn(() => Promise.resolve(null)),
    getOrderForUser: vi.fn((userId: string, orderId: string) => {
      const found = ordersById.get(orderId);
      return Promise.resolve(found && found.userId === userId ? found : null);
    }),
    getPendingOrdersForUser: vi.fn((userId: string) =>
      Promise.resolve(
        [...ordersById.values()].filter(
          (o) =>
            o.userId === userId &&
            (o.status === PaymentOrderStatus.PENDING ||
              o.status === PaymentOrderStatus.AWAITING_PAYMENT),
        ),
      ),
    ),
    getUserInvoicesPage: vi.fn((userId: string, opts?: { readonly page?: number }) => {
      const all = [...ordersById.values()].filter((o) => o.userId === userId);
      const pageSize = 2;
      const totalPages = Math.max(1, Math.ceil(all.length / pageSize));
      const page = Math.min(Math.max(1, opts?.page ?? 1), totalPages);
      return Promise.resolve({
        items: all.slice((page - 1) * pageSize, page * pageSize),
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
      const pageSize = 2;
      const totalPages = Math.max(1, Math.ceil(all.length / pageSize));
      const page = Math.min(Math.max(1, opts?.page ?? 1), totalPages);
      return Promise.resolve({
        items: all.slice((page - 1) * pageSize, page * pageSize),
        page,
        pageSize,
        totalItems: all.length,
        totalPages,
        hasPreviousPage: page > 1,
        hasNextPage: page < totalPages,
      });
    }),
    listCreditTransactions: vi.fn(() => Promise.resolve([])),
    getCreditHistoryPage: vi.fn(() => Promise.reject(new Error('not used'))),
  };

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
    entitlementService,
    billingService,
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
    initiateCustomCreditPurchaseSpy,
    initiateCreditPackPurchaseSpy,
    initiateLifetimePurchaseSpy,
    setFailNextCustom: (value: boolean) => {
      failNextCustom = value;
    },
  };
}

describe('Phase 4: Telegram Invoice and Purchase Interface', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('1-4. Buy Credits menu offers all 5 options and completes custom amount validation, confirmation, cancellation, and Heleket invoice creation', async () => {
    const h = createPhase4Harness({ maxCreditPurchaseCents: 100_000 });
    await h.botService.start();

    try {
      // Callback parsing round-trips for new Phase 4 callbacks
      expect(parseCallbackData(buildMenuCallbackData('credit_packs'))).toEqual({
        type: 'menu',
        action: 'credit_packs',
      });
      expect(parseCallbackData(buildMenuCallbackData('buy_custom_credits'))).toEqual({
        type: 'menu',
        action: 'buy_custom_credits',
      });
      expect(parseCallbackData(buildMenuCallbackData('invoices'))).toEqual({
        type: 'menu',
        action: 'invoices',
      });
      expect(parseCallbackData(buildInvoicesPageCallbackData(2))).toEqual({
        type: 'invoices_page',
        page: 2,
      });
      expect(parseCallbackData(buildInvoiceDetailCallbackData('ord_1234'))).toEqual({
        type: 'invoice_detail',
        orderId: 'ord_1234',
      });

      // §1 Buy Credits menu buttons
      await h.bot.handleUpdate(makeCallbackUpdate(401001, buildMenuCallbackData('buy_credits')));
      const buyCreditsMsg = h.sentMessages.at(-1);
      expect(extractButtons(buyCreditsMsg?.replyMarkup).map((b) => b.text)).toEqual([
        'Preset Packages',
        'Custom Amount',
        'My Invoices',
        'Payment History',
        '« Back to Main Menu',
      ]);

      // Preset Packages screen opens all 6 preset packages
      await h.bot.handleUpdate(makeCallbackUpdate(401001, buildMenuCallbackData('credit_packs')));
      const presetButtons = extractButtons(h.sentMessages.at(-1)?.replyMarkup);
      expect(presetButtons.filter((b) => b.data?.startsWith('cp:pack_'))).toHaveLength(6);

      // §2 Start Custom Amount flow -> clearly states US$10 minimum & optional max
      await h.bot.handleUpdate(
        makeCallbackUpdate(401001, buildMenuCallbackData('buy_custom_credits')),
      );
      const promptMsg = h.sentMessages.at(-1);
      expect(promptMsg?.text).toContain('How much would you like to spend');
      expect(promptMsg?.text).toContain('Minimum purchase: US$10');
      expect(promptMsg?.text).toContain('Maximum purchase: US$1,000');

      // Rejects invalid amounts (below $10, negative, non-numeric, >2 decimals, exceeds max) with ZERO invoices created
      for (const badInput of ['9.99', '0', '-25', 'abc', '12.345', '$25', '1500']) {
        await h.bot.handleUpdate(makeTextUpdate(401001, badInput));
        expect(h.sentMessages.at(-1)?.text).toContain('Invalid Purchase Amount');
      }
      expect(h.initiateCustomCreditPurchaseSpy).not.toHaveBeenCalled();

      // Accepts valid custom amount -> displays §3 confirmation WITHOUT creating an invoice yet
      await h.bot.handleUpdate(makeTextUpdate(401001, '25'));
      const confirmMsg = h.sentMessages.at(-1);
      expect(confirmMsg?.text).toContain('Credit Purchase');
      expect(confirmMsg?.text).toContain('Amount: US$25.00');
      expect(confirmMsg?.text).toContain('Exchange Rate: US$10 = 1,000 credits');
      expect(confirmMsg?.text).toContain('Credits to Receive: 2,500');
      expect(confirmMsg?.text).toContain('Payment Provider: Heleket');
      const confirmButtons = extractButtons(confirmMsg?.replyMarkup);
      expect(confirmButtons.map((b) => b.text)).toEqual(['Confirm Purchase', 'Cancel']);
      expect(h.initiateCustomCreditPurchaseSpy).not.toHaveBeenCalled();

      // Cancelling creates zero invoices
      const cancelData = confirmButtons.find((b) => b.text === 'Cancel')?.data;
      expect(cancelData).toBeDefined();
      await h.bot.handleUpdate(makeCallbackUpdate(401001, cancelData ?? ''));
      expect(h.sentMessages.at(-1)?.text).toContain('No invoice was created');
      expect(h.initiateCustomCreditPurchaseSpy).not.toHaveBeenCalled();

      // Restart Custom Amount -> enter 15.50 -> confirm -> §4 payment message with actual backend invoice fields
      await h.bot.handleUpdate(
        makeCallbackUpdate(401001, buildMenuCallbackData('buy_custom_credits')),
      );
      await h.bot.handleUpdate(makeTextUpdate(401001, '15.50'));
      const confirm2 = h.sentMessages.at(-1);
      expect(confirm2?.text).toContain('Amount: US$15.50');
      expect(confirm2?.text).toContain('Credits to Receive: 1,550');
      const confirmYesData = extractButtons(confirm2?.replyMarkup).find(
        (b) => b.text === 'Confirm Purchase',
      )?.data;
      expect(confirmYesData).toBeDefined();

      await h.bot.handleUpdate(
        makeCallbackUpdate(401001, confirmYesData ?? '', { messageId: 777 }),
      );
      expect(h.initiateCustomCreditPurchaseSpy).toHaveBeenCalledTimes(1);
      expect(h.initiateCustomCreditPurchaseSpy).toHaveBeenCalledWith('usr_alice', {
        rawAmount: '15.50',
        currency: 'USD',
      });

      const invoiceMsg = h.sentMessages.at(-1);
      expect(invoiceMsg?.text).toContain('Your invoice has been created successfully.');
      expect(invoiceMsg?.text).toContain('Invoice ID: ord_cr_custom_p4_1');
      expect(invoiceMsg?.text).toContain('Amount: US$15.50');
      expect(invoiceMsg?.text).toContain('Credits: 1,550');
      expect(invoiceMsg?.text).toContain('Status: Pending');
      expect(invoiceMsg?.text).toContain('Complete your payment using the button below.');
      const invButtons = extractButtons(invoiceMsg?.replyMarkup);
      expect(
        invButtons.some(
          (b) =>
            b.text === 'Pay with Heleket' && b.url === 'https://pay.heleket.com/pay/hk_custom_p4_1',
        ),
      ).toBe(true);
    } finally {
      await h.botService.stop();
    }
  });

  it('5, 6 & 7. My Invoices shows all user invoices with reopenable valid links & expired rejection, Payment History shows ONLY completed payments, and cross-user isolation is strictly enforced', async () => {
    const h = createPhase4Harness();
    const paidAt = new Date('2026-11-24T15:30:00.000Z');
    h.ordersById.set(
      'ord_a_paid_lt',
      makeOrder({
        id: 'ord_a_paid_lt',
        orderNumber: 'ord_lt_alice_paid',
        userId: 'usr_alice',
        telegramUserId: '401001',
        kind: PaymentOrderKind.LIFETIME_ACCESS,
        invoiceType: InvoiceType.LIFETIME_PURCHASE,
        amountCents: 50_000,
        creditsToGrant: 2_000,
        status: PaymentOrderStatus.PAID,
        providerInvoiceId: 'hk_lt_paid_a',
        providerPaidAmount: '500.00',
        providerPaidCurrency: 'USDT',
        providerNetwork: 'tron',
        providerTxHash: '0xtx_alice_lt',
        paidAt,
        verifiedAt: paidAt,
        settledAt: paidAt,
      }),
    );
    h.ordersById.set(
      'ord_a_open',
      makeOrder({
        id: 'ord_a_open',
        orderNumber: 'ord_cr_alice_open',
        userId: 'usr_alice',
        telegramUserId: '401001',
        amountCents: 2_500,
        creditsToGrant: 2_500,
        status: PaymentOrderStatus.AWAITING_PAYMENT,
        paymentUrl: 'https://pay.heleket.com/pay/hk_open_a',
        expiresAt: new Date(Date.now() + 3_600_000),
      }),
    );
    h.ordersById.set(
      'ord_a_overdue',
      makeOrder({
        id: 'ord_a_overdue',
        orderNumber: 'ord_cr_alice_overdue',
        userId: 'usr_alice',
        telegramUserId: '401001',
        amountCents: 1_500,
        creditsToGrant: 1_500,
        // Even if DB status is still AWAITING_PAYMENT, expiresAt is in the past -> treated as Expired!
        status: PaymentOrderStatus.AWAITING_PAYMENT,
        paymentUrl: 'https://pay.heleket.com/pay/hk_overdue_a',
        expiresAt: new Date(Date.now() - 60_000),
      }),
    );
    h.ordersById.set(
      'ord_a_verifying',
      makeOrder({
        id: 'ord_a_verifying',
        orderNumber: 'ord_cr_alice_verifying',
        userId: 'usr_alice',
        telegramUserId: '401001',
        amountCents: 3_000,
        creditsToGrant: 3_000,
        status: PaymentOrderStatus.VERIFYING,
        paymentUrl: 'https://pay.heleket.com/pay/hk_verifying_a',
        expiresAt: new Date(Date.now() + 3_600_000),
      }),
    );
    h.ordersById.set(
      'ord_a_failed',
      makeOrder({
        id: 'ord_a_failed',
        orderNumber: 'ord_cr_alice_failed',
        userId: 'usr_alice',
        telegramUserId: '401001',
        amountCents: 1_000,
        creditsToGrant: 1_000,
        status: PaymentOrderStatus.FAILED,
        paymentUrl: null,
        expiresAt: null,
      }),
    );
    h.ordersById.set(
      'ord_b_private',
      makeOrder({
        id: 'ord_b_private',
        orderNumber: 'ord_cr_bob_secret',
        userId: 'usr_bob',
        telegramUserId: '401002',
        amountCents: 9_900,
        creditsToGrant: 9_900,
        status: PaymentOrderStatus.AWAITING_PAYMENT,
        paymentUrl: 'https://pay.heleket.com/pay/hk_bob_secret',
      }),
    );

    await h.botService.start();

    try {
      // §5 My Invoices shows Alice's invoices only (never Bob's) with all required fields & pagination
      await h.bot.handleUpdate(makeCommandUpdate(401001, '/invoices'));
      const invPage1 = h.sentMessages.at(-1);
      expect(invPage1?.text).toContain('My Invoices (Page 1 of 3 • 5 invoices)');
      expect(invPage1?.text).toContain('ord_lt_alice_paid');
      expect(invPage1?.text).toContain('Lifetime Access');
      expect(invPage1?.text).toContain('US$500.00');
      expect(invPage1?.text).toContain('2,000 complimentary credits');
      expect(invPage1?.text).toContain('Paid: 2026-11-24 15:30 UTC');
      expect(invPage1?.text).toContain('ord_cr_alice_open');
      expect(invPage1?.text).not.toContain('ord_cr_bob_secret');
      const p1Buttons = extractButtons(invPage1?.replyMarkup);
      expect(p1Buttons.some((b) => b.data === buildInvoiceDetailCallbackData('ord_a_open'))).toBe(
        true,
      );
      expect(p1Buttons.some((b) => b.data === buildInvoicesPageCallbackData(2))).toBe(true);

      // Opening valid unpaid invoice -> shows details + reopenable "Pay with Heleket" link
      await h.bot.handleUpdate(
        makeCallbackUpdate(401001, buildInvoiceDetailCallbackData('ord_a_open')),
      );
      const openDetail = h.sentMessages.at(-1);
      expect(openDetail?.text).toContain('Invoice ID: ord_cr_alice_open');
      expect(openDetail?.text).toContain('Amount: US$25.00');
      expect(openDetail?.text).toContain('Expected Credits: 2,500 credits');
      expect(openDetail?.text).toContain('Status: Pending');
      expect(
        extractButtons(openDetail?.replyMarkup).some(
          (b) => b.text === 'Pay with Heleket' && b.url === 'https://pay.heleket.com/pay/hk_open_a',
        ),
      ).toBe(true);

      // Opening overdue/expired invoice -> hides payment link & requires creating a new invoice
      await h.bot.handleUpdate(
        makeCallbackUpdate(401001, buildInvoiceDetailCallbackData('ord_a_overdue')),
      );
      const expiredDetail = h.sentMessages.at(-1);
      expect(expiredDetail?.text).toContain('Status: Expired');
      expect(expiredDetail?.text).toContain('This invoice has expired');
      expect(expiredDetail?.text).toContain('create a new invoice');
      const expiredButtons = extractButtons(expiredDetail?.replyMarkup);
      expect(expiredButtons.some((b) => b.url !== undefined)).toBe(false);
      expect(expiredButtons.some((b) => b.text === 'Create New Invoice')).toBe(true);

      // Opening VERIFYING invoice -> delayed confirmation guidance, no duplicate pay link
      await h.bot.handleUpdate(
        makeCallbackUpdate(401001, buildPaymentOrderStatusCallbackData('ord_a_verifying')),
      );
      const verifyingDetail = h.sentMessages.at(-1);
      expect(verifyingDetail?.text).toContain('Status: Pending Confirmation');
      expect(verifyingDetail?.text).toContain('Confirmations can occasionally be delayed');
      expect(extractButtons(verifyingDetail?.replyMarkup).some((b) => b.url !== undefined)).toBe(
        false,
      );

      // §6 Payment History shows COMPLETED transactions ONLY (pending, expired, verifying, failed strictly excluded!)
      await h.bot.handleUpdate(makeCommandUpdate(401001, '/payments'));
      const historyMsg = h.sentMessages.at(-1);
      expect(historyMsg?.text).toContain('Payment History (Page 1 of 1 • 1 completed payment)');
      expect(historyMsg?.text).toContain('Lifetime Access');
      expect(historyMsg?.text).toContain('Amount Paid: US$500.00');
      expect(historyMsg?.text).toContain('Credits Received: 2,000 complimentary credits');
      expect(historyMsg?.text).toContain('Payment Provider: Heleket');
      expect(historyMsg?.text).toContain('Transaction Reference: ord_lt_alice_paid');
      expect(historyMsg?.text).toContain('0xtx_alice_lt');
      expect(historyMsg?.text).toContain('Payment Date: 2026-11-24 15:30 UTC');
      expect(historyMsg?.text).not.toContain('ord_cr_alice_open');
      expect(historyMsg?.text).not.toContain('ord_cr_alice_overdue');
      expect(historyMsg?.text).not.toContain('ord_cr_alice_verifying');
      expect(historyMsg?.text).not.toContain('ord_cr_alice_failed');
      expect(historyMsg?.text).not.toContain('ord_cr_bob_secret');

      // §7 Cross-user isolation: Alice cannot inspect Bob's invoice via forged `id:` or `ps:` callbacks
      for (const forged of [
        buildInvoiceDetailCallbackData('ord_b_private'),
        buildPaymentOrderStatusCallbackData('ord_b_private'),
      ]) {
        await h.bot.handleUpdate(makeCallbackUpdate(401001, forged));
        expect(h.sentMessages.at(-1)?.text).toContain('was not found in your account');
        expect(h.sentMessages.at(-1)?.text).not.toContain('ord_cr_bob_secret');
        expect(h.sentMessages.at(-1)?.text).not.toContain('hk_bob_secret');
      }
    } finally {
      await h.botService.stop();
    }
  });

  it('8. Prevents duplicate invoice creation on concurrent & repeated button clicks and handles provider errors cleanly', async () => {
    const h = createPhase4Harness({ customPurchaseDelayMs: 60 });
    await h.botService.start();

    try {
      // Start custom purchase and reach confirmation step
      await h.bot.handleUpdate(
        makeCallbackUpdate(401001, buildMenuCallbackData('buy_custom_credits')),
      );
      await h.bot.handleUpdate(makeTextUpdate(401001, '50'));
      const confirmData = extractButtons(h.sentMessages.at(-1)?.replyMarkup).find(
        (b) => b.text === 'Confirm Purchase',
      )?.data;
      expect(confirmData).toBeDefined();

      // Fire TWO concurrent clicks on "Confirm Purchase" -> ONLY ONE invoice created!
      await Promise.all([
        h.bot.handleUpdate(makeCallbackUpdate(401001, confirmData ?? '', { messageId: 901 })),
        h.bot.handleUpdate(makeCallbackUpdate(401001, confirmData ?? '', { messageId: 901 })),
      ]);
      expect(h.initiateCustomCreditPurchaseSpy).toHaveBeenCalledTimes(1);

      // Fire a THIRD sequential tap on the same Confirm Purchase button (even with a different messageId) -> ZERO new invoices!
      await h.bot.handleUpdate(makeCallbackUpdate(401001, confirmData ?? '', { messageId: 902 }));
      expect(h.initiateCustomCreditPurchaseSpy).toHaveBeenCalledTimes(1);
      expect(h.sentMessages.at(-1)?.text).toContain('already used');

      // Cross-user forged confirm on Alice's flowId by Bob -> rejected!
      const parsedConfirm = parseCallbackData(confirmData ?? '');
      expect(parsedConfirm?.type).toBe('flow_confirm');
      if (parsedConfirm?.type === 'flow_confirm') {
        await h.bot.handleUpdate(
          makeCallbackUpdate(401002, buildFlowConfirmCallbackData(parsedConfirm.flowId, 'yes')),
        );
        expect(h.initiateCustomCreditPurchaseSpy).toHaveBeenCalledTimes(1);
      }

      // Repeated clicks on the exact same preset credit pack button (same messageId) -> ONLY ONE invoice!
      const packCb = buildCreditPackCallbackData('pack_1000');
      await h.bot.handleUpdate(makeCallbackUpdate(401001, packCb, { messageId: 950 }));
      await h.bot.handleUpdate(makeCallbackUpdate(401001, packCb, { messageId: 950 }));
      expect(h.initiateCreditPackPurchaseSpy).toHaveBeenCalledTimes(1);
      expect(h.sentMessages.at(-1)?.text).toContain('already used');

      // Provider error on custom purchase shows clear user-friendly retry message
      h.setFailNextCustom(true);
      await h.bot.handleUpdate(
        makeCallbackUpdate(401001, buildMenuCallbackData('buy_custom_credits')),
      );
      await h.bot.handleUpdate(makeTextUpdate(401001, '20'));
      const retryConfirmData = extractButtons(h.sentMessages.at(-1)?.replyMarkup).find(
        (b) => b.text === 'Confirm Purchase',
      )?.data;
      await h.bot.handleUpdate(
        makeCallbackUpdate(401001, retryConfirmData ?? '', { messageId: 980 }),
      );
      const errMsg = h.sentMessages.at(-1);
      expect(errMsg?.text).toContain('Unable to create invoice');
      expect(errMsg?.text).toContain('Could not create a Heleket payment invoice right now');
      expect(
        extractButtons(errMsg?.replyMarkup).some((b) => b.data === 'm:buy_custom_credits'),
      ).toBe(true);
    } finally {
      await h.botService.stop();
    }
  });

  it('9. Regression checks: never bypasses lifetime payment gate, admin exemption rules, or account suspension', async () => {
    const h = createPhase4Harness();
    await h.botService.start();

    try {
      // 1. PAYMENT_REQUIRED user blocked from Buy Credits, Preset Packages, Custom Amount, and preset pack purchase
      h.snapshots.set(
        'usr_alice',
        makeSnapshot('usr_alice', '401001', AccountAccessState.PAYMENT_REQUIRED),
      );
      for (const cb of [
        buildMenuCallbackData('buy_credits'),
        buildMenuCallbackData('credit_packs'),
        buildMenuCallbackData('buy_custom_credits'),
        buildCreditPackCallbackData('pack_1000'),
      ]) {
        await h.bot.handleUpdate(makeCallbackUpdate(401001, cb));
        expect(h.sentMessages.at(-1)?.text).toContain('you must purchase lifetime access for $500');
      }
      expect(h.initiateCustomCreditPurchaseSpy).not.toHaveBeenCalled();
      expect(h.initiateCreditPackPurchaseSpy).not.toHaveBeenCalled();

      // PAYMENT_REQUIRED user CAN still view their own My Invoices (via My Payment Status / /invoices)
      await h.bot.handleUpdate(makeCallbackUpdate(401001, buildMenuCallbackData('invoices')));
      expect(h.sentMessages.at(-1)?.text).toContain('My Invoices');

      // 2. EXEMPT user sees complimentary exempt notice and cannot open custom credit flow
      h.snapshots.set('usr_alice', makeSnapshot('usr_alice', '401001', AccountAccessState.EXEMPT));
      await h.bot.handleUpdate(
        makeCallbackUpdate(401001, buildMenuCallbackData('buy_custom_credits')),
      );
      expect(h.sentMessages.at(-1)?.text).toContain('complimentary exempt access');
      expect(h.initiateCustomCreditPurchaseSpy).not.toHaveBeenCalled();

      // 3. SUSPENDED user blocked from custom amount, preset packs, lifetime purchase, and sees NO pay/create links on read-only invoice view
      h.ordersById.set(
        'ord_susp_open',
        makeOrder({
          id: 'ord_susp_open',
          orderNumber: 'ord_cr_susp_1',
          userId: 'usr_alice',
          telegramUserId: '401001',
          status: PaymentOrderStatus.AWAITING_PAYMENT,
          paymentUrl: 'https://pay.heleket.com/pay/hk_susp_1',
        }),
      );
      h.snapshots.set(
        'usr_alice',
        makeSnapshot('usr_alice', '401001', AccountAccessState.SUSPENDED),
      );
      for (const cb of [
        buildMenuCallbackData('buy_lifetime'),
        buildMenuCallbackData('buy_credits'),
        buildMenuCallbackData('credit_packs'),
        buildMenuCallbackData('buy_custom_credits'),
        buildCreditPackCallbackData('pack_1000'),
      ]) {
        await h.bot.handleUpdate(makeCallbackUpdate(401001, cb));
        expect(h.sentMessages.at(-1)?.text).toContain('Account Suspended');
      }
      await h.bot.handleUpdate(
        makeCallbackUpdate(401001, buildInvoiceDetailCallbackData('ord_susp_open')),
      );
      const suspButtons = extractButtons(h.sentMessages.at(-1)?.replyMarkup);
      expect(suspButtons.some((b) => b.url !== undefined)).toBe(false);
      expect(suspButtons.some((b) => b.text === 'Create New Invoice')).toBe(false);
      expect(h.initiateLifetimePurchaseSpy).not.toHaveBeenCalled();
      expect(h.initiateCustomCreditPurchaseSpy).not.toHaveBeenCalled();
    } finally {
      await h.botService.stop();
    }
  });
});
