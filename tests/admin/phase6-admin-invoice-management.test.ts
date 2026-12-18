import { Writable } from 'node:stream';
import pino from 'pino';
import { Telegraf, Telegram } from 'telegraf';
import type { Update } from 'telegraf/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBotService, type BotContext } from '../../src/bot/index.js';
import { createInMemorySessionStore } from '../../src/bot/session/session.store.js';
import {
  buildAdminInvoiceAuditCallbackData,
  buildAdminInvoiceDetailCallbackData,
  buildAdminInvoiceReconcileCallbackData,
  buildAdminInvoiceReverifyCallbackData,
  buildAdminInvoicesDateCallbackData,
  buildAdminInvoicesListCallbackData,
  buildAdminInvoicesUserCallbackData,
  parseCallbackData,
} from '../../src/bot/validation/input.schemas.js';
import { parseEnv } from '../../src/config/env.js';
import { createLogger } from '../../src/config/logger.js';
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
  type AdminAuditLog,
  type CreditTransaction,
  type PaymentOrder,
  type PaymentWebhookEvent,
  type PrismaClient,
  type User,
  type UserEntitlement,
} from '../../src/generated/prisma/client.js';
import {
  createAdminAuthService,
  createAdminService,
  parseAdminInvoiceDateRange,
  type AdminAuthService,
  type AdminService,
} from '../../src/services/admin/index.js';
import type {
  AccountEntitlementSnapshot,
  BillingService,
  EntitlementService,
} from '../../src/services/billing/index.js';
import type {
  TelegramUserIdentityInput,
  UserService,
} from '../../src/services/user/user.service.js';
import { AdminAuthorizationError } from '../../src/utils/errors.js';
import { clearRuntimeSecrets } from '../../src/utils/redact.js';

const STRONG_ADMIN_PASSWORD = 'P6#AdminInvoice!StrongPass_2026';

function createCapturingLogger() {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  return {
    logger: createLogger({ nodeEnv: 'production', level: 'debug', destination: stream }),
    getLogOutput: () => chunks.join(''),
  };
}

function makeUser(telegramUserId: string, username: string | null, firstName: string): User {
  return {
    id: `usr_${telegramUserId}`,
    telegramUserId,
    username,
    firstName,
    status: UserStatus.ACTIVE,
    createdAt: new Date('2026-11-01T00:00:00.000Z'),
    updatedAt: new Date('2026-11-01T00:00:00.000Z'),
  };
}

function makeEntitlementSnapshot(
  userId: string,
  telegramUserId: string,
): AccountEntitlementSnapshot {
  return {
    userId,
    telegramUserId,
    accessState: AccountAccessState.LIFETIME_ACTIVE,
    lifetimeActive: true,
    lifetimePurchasedAt: new Date('2026-11-15T10:00:00.000Z'),
    lifetimePaymentOrderId: 'inv_lifetime_paid',
    lifetimePaymentAmountCents: 50_000,
    lifetimePaymentCurrency: 'USD',
    lifetimePaymentProvider: PaymentProvider.HELEKET,
    lifetimeBonusGrantTxId: 'tx_lt_bonus_1',
    lifetimeBonusCreditsGranted: 2_000,
    creditBalance: 9_500,
    availableCreditBalance: 9_500,
    reservedCreditBalance: 0,
    complimentaryCreditBalance: 2_000,
    adminComplimentaryCreditBalance: 0,
    purchasedCreditBalance: 7_500,
    activeExpiringAdminGrants: [],
    isExempt: false,
    exemptGrantedAt: null,
    exemptReason: null,
    isSuspended: false,
    suspendedAt: null,
    suspensionReason: null,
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
  };
}

function makeOrder(
  overrides: Partial<PaymentOrder> & {
    readonly id: string;
    readonly orderNumber: string;
    readonly userId: string;
    readonly telegramUserId: string;
    readonly invoiceType: InvoiceType;
    readonly amountCents: number;
    readonly creditsToGrant: number;
    readonly status: PaymentOrderStatus;
    readonly createdAt: Date;
  },
): PaymentOrder {
  const kind =
    overrides.invoiceType === InvoiceType.LIFETIME_PURCHASE
      ? PaymentOrderKind.LIFETIME_ACCESS
      : PaymentOrderKind.CREDIT_PACK;
  return {
    provider: PaymentProvider.HELEKET,
    creditPackageId: null,
    packageCodeSnapshot: null,
    packageNameSnapshot: null,
    currency: 'USD',
    expectedNetwork: null,
    providerInvoiceId: null,
    paymentUrl: null,
    providerStatus: null,
    providerPaidAmount: null,
    providerPaidCurrency: null,
    providerNetwork: null,
    providerTxHash: null,
    providerPayerAddress: null,
    verifiedAt: null,
    paidAt: null,
    settledAt: null,
    expiredAt: null,
    failedAt: null,
    cancelledAt: null,
    disputedAt: null,
    expiresAt: null,
    requiresReview: false,
    reviewNote: null,
    lastWebhookEventRef: null,
    lastReconciledAt: null,
    failureReason: null,
    metadataJson: null,
    updatedAt: overrides.createdAt,
    ...overrides,
    kind,
  };
}

function matchesWhere(
  order: PaymentOrder,
  usersById: Map<string, User>,
  where?: Record<string, unknown>,
): boolean {
  if (!where || Object.keys(where).length === 0) {
    return true;
  }

  for (const [key, val] of Object.entries(where)) {
    if (key === 'AND' && Array.isArray(val)) {
      if (
        !val.every((clause) => matchesWhere(order, usersById, clause as Record<string, unknown>))
      ) {
        return false;
      }
      continue;
    }
    if (key === 'OR' && Array.isArray(val)) {
      if (
        !val.some((clause) => matchesWhere(order, usersById, clause as Record<string, unknown>))
      ) {
        return false;
      }
      continue;
    }
    if (key === 'id') {
      if (order.id !== val) return false;
      continue;
    }
    if (key === 'userId') {
      if (order.userId !== val) return false;
      continue;
    }
    if (key === 'telegramUserId') {
      if (order.telegramUserId !== val) return false;
      continue;
    }
    if (key === 'user' && typeof val === 'object' && val !== null) {
      const targetUser = usersById.get(order.userId);
      const tg = (val as Record<string, unknown>)['telegramUserId'];
      if (tg !== undefined && targetUser?.telegramUserId !== tg) return false;
      continue;
    }
    if (key === 'invoiceType') {
      if (order.invoiceType !== val) return false;
      continue;
    }
    if (key === 'requiresReview') {
      if (order.requiresReview !== val) return false;
      continue;
    }
    if (key === 'status') {
      if (typeof val === 'string') {
        if (order.status !== val) return false;
      } else if (typeof val === 'object' && val !== null && 'in' in val) {
        const list = (val as { readonly in: readonly string[] }).in;
        if (!list.includes(order.status)) return false;
      }
      continue;
    }
    if (key === 'createdAt' && typeof val === 'object' && val !== null) {
      const range = val as { readonly gte?: Date; readonly lte?: Date };
      if (range.gte && order.createdAt.getTime() < range.gte.getTime()) return false;
      if (range.lte && order.createdAt.getTime() > range.lte.getTime()) return false;
      continue;
    }
    if (key === 'orderNumber' || key === 'providerInvoiceId' || key === 'providerTxHash') {
      const fieldValue = order[key];
      if (typeof val === 'string') {
        if (fieldValue !== val) return false;
      } else if (typeof val === 'object' && val !== null) {
        const cond = val as { readonly equals?: string; readonly contains?: string };
        if (cond.equals !== undefined) {
          if (!fieldValue || fieldValue.toLowerCase() !== cond.equals.toLowerCase()) return false;
        }
        if (cond.contains !== undefined) {
          if (!fieldValue || !fieldValue.toLowerCase().includes(cond.contains.toLowerCase())) {
            return false;
          }
        }
      }
      continue;
    }
  }

  return true;
}

function createPhase6Harness(options?: { readonly logger?: ReturnType<typeof createLogger> }) {
  const fixedNow = new Date('2026-11-27T12:00:00.000Z');
  const adminUser = makeUser('100001', 'root_admin', 'Root');
  const attackerUser = makeUser('200002', 'regular_user', 'Attacker');
  const aliceUser = makeUser('300003', 'alice_paid', 'Alice');
  const bobUser = makeUser('400004', 'bob_custom', 'Bob');
  const users = [adminUser, attackerUser, aliceUser, bobUser];
  const usersById = new Map(users.map((u) => [u.id, u]));

  const orders: PaymentOrder[] = [
    // 1. Paid Lifetime Access ($500.00) on 2026-11-15
    makeOrder({
      id: 'inv_lifetime_paid',
      orderNumber: 'ord_lt_phase6paid01',
      userId: aliceUser.id,
      telegramUserId: aliceUser.telegramUserId,
      invoiceType: InvoiceType.LIFETIME_PURCHASE,
      amountCents: 50_000,
      creditsToGrant: 2_000,
      status: PaymentOrderStatus.PAID,
      providerInvoiceId: 'heleket-uuid-lt-001',
      paymentUrl: 'https://pay.heleket.com/pay/heleket-uuid-lt-001',
      providerStatus: 'paid',
      providerPaidAmount: '500.00',
      providerPaidCurrency: 'USDT',
      providerNetwork: 'TRON',
      providerTxHash: '0xtxhash_lifetime_001',
      verifiedAt: new Date('2026-11-15T10:02:00.000Z'),
      paidAt: new Date('2026-11-15T10:02:00.000Z'),
      settledAt: new Date('2026-11-15T10:02:00.000Z'),
      metadataJson: { paymentAmountUsd: '500.00' },
      createdAt: new Date('2026-11-15T10:00:00.000Z'),
    }),
    // 2. Paid Custom Credit Purchase ($25.00 = 2,500 credits) on 2026-11-27 (today)
    makeOrder({
      id: 'inv_credit_paid',
      orderNumber: 'ord_cr_phase6custom02',
      userId: aliceUser.id,
      telegramUserId: aliceUser.telegramUserId,
      invoiceType: InvoiceType.CREDIT_PURCHASE,
      amountCents: 2_500,
      creditsToGrant: 2_500,
      status: PaymentOrderStatus.PAID,
      providerInvoiceId: 'heleket-uuid-cr-002',
      paymentUrl: 'https://pay.heleket.com/pay/heleket-uuid-cr-002',
      providerStatus: 'paid',
      providerPaidAmount: '25.00',
      providerPaidCurrency: 'USDT',
      providerNetwork: 'TRON',
      providerTxHash: '0xtxhash_credit_002',
      verifiedAt: new Date('2026-11-27T09:05:00.000Z'),
      paidAt: new Date('2026-11-27T09:05:00.000Z'),
      settledAt: new Date('2026-11-27T09:05:00.000Z'),
      metadataJson: { paymentAmountUsd: '25.00', mode: 'custom' },
      createdAt: new Date('2026-11-27T09:00:00.000Z'),
    }),
    // 3. Overpaid Credit Purchase ($60.00 expected = 6,000 credits, paid $65.00) on 2026-11-25 (within 7d)
    makeOrder({
      id: 'inv_credit_overpaid',
      orderNumber: 'ord_cr_phase6over03',
      userId: bobUser.id,
      telegramUserId: bobUser.telegramUserId,
      invoiceType: InvoiceType.CREDIT_PURCHASE,
      amountCents: 6_000,
      creditsToGrant: 6_000,
      status: PaymentOrderStatus.OVERPAID,
      providerInvoiceId: 'heleket-uuid-cr-003',
      providerStatus: 'paid_over',
      providerPaidAmount: '65.00',
      providerPaidCurrency: 'USDT',
      providerNetwork: 'BSC',
      providerTxHash: '0xtxhash_overpaid_003',
      verifiedAt: new Date('2026-11-25T14:10:00.000Z'),
      paidAt: new Date('2026-11-25T14:10:00.000Z'),
      settledAt: new Date('2026-11-25T14:10:00.000Z'),
      requiresReview: true,
      reviewNote: 'Overpaid by $5.00; exact 6,000 credits granted.',
      metadataJson: { paymentAmountUsd: '65.00' },
      createdAt: new Date('2026-11-25T14:00:00.000Z'),
    }),
    // 4. Pending / Awaiting Payment ($75.00 — NOT revenue!) on 2026-11-27
    makeOrder({
      id: 'inv_credit_pending',
      orderNumber: 'ord_cr_phase6pend04',
      userId: bobUser.id,
      telegramUserId: bobUser.telegramUserId,
      invoiceType: InvoiceType.CREDIT_PURCHASE,
      amountCents: 7_500,
      creditsToGrant: 7_500,
      status: PaymentOrderStatus.AWAITING_PAYMENT,
      providerInvoiceId: 'heleket-uuid-cr-004',
      providerStatus: 'check',
      expiresAt: new Date('2026-11-27T13:00:00.000Z'),
      createdAt: new Date('2026-11-27T11:30:00.000Z'),
    }),
    // 5. Expired Invoice ($100.00 — NOT revenue!) on 2026-11-22 (eligible for exceptional Heleket-verified reconciliation)
    makeOrder({
      id: 'inv_credit_expired',
      orderNumber: 'ord_cr_phase6exp05',
      userId: bobUser.id,
      telegramUserId: bobUser.telegramUserId,
      invoiceType: InvoiceType.CREDIT_PURCHASE,
      amountCents: 10_000,
      creditsToGrant: 10_000,
      status: PaymentOrderStatus.EXPIRED,
      providerInvoiceId: 'heleket-uuid-cr-005',
      providerStatus: 'cancel',
      expiredAt: new Date('2026-11-22T12:00:00.000Z'),
      failureReason: 'Heleket status: cancel',
      createdAt: new Date('2026-11-22T11:00:00.000Z'),
    }),
    // 6. Failed Invoice ($40.00 — NOT revenue!) on 2026-11-18
    makeOrder({
      id: 'inv_credit_failed',
      orderNumber: 'ord_cr_phase6fail06',
      userId: aliceUser.id,
      telegramUserId: aliceUser.telegramUserId,
      invoiceType: InvoiceType.CREDIT_PURCHASE,
      amountCents: 4_000,
      creditsToGrant: 4_000,
      status: PaymentOrderStatus.FAILED,
      providerInvoiceId: null,
      failedAt: new Date('2026-11-18T08:01:00.000Z'),
      failureReason: 'Heleket API timeout',
      createdAt: new Date('2026-11-18T08:00:00.000Z'),
    }),
    // 7. Underpaid Invoice ($50.00 — NOT revenue!) on 2026-11-12
    makeOrder({
      id: 'inv_credit_underpaid',
      orderNumber: 'ord_cr_phase6und07',
      userId: bobUser.id,
      telegramUserId: bobUser.telegramUserId,
      invoiceType: InvoiceType.CREDIT_PURCHASE,
      amountCents: 5_000,
      creditsToGrant: 5_000,
      status: PaymentOrderStatus.UNDERPAID,
      providerInvoiceId: 'heleket-uuid-cr-007',
      providerStatus: 'wrong_amount',
      providerPaidAmount: '30.00',
      providerPaidCurrency: 'USDT',
      requiresReview: true,
      reviewNote: 'Underpaid $30.00 for $50.00 invoice; 0 credits granted.',
      createdAt: new Date('2026-11-12T16:00:00.000Z'),
    }),
  ];

  const creditTransactions: CreditTransaction[] = [
    {
      id: 'tx_lt_bonus_1',
      userId: aliceUser.id,
      type: CreditTransactionType.LIFETIME_BONUS,
      category: CreditCategory.LIFETIME_COMPLIMENTARY,
      amount: 2_000,
      balanceAfter: 2_000,
      complimentaryBalanceAfter: 2_000,
      adminComplimentaryBalanceAfter: 0,
      purchasedBalanceAfter: 0,
      idempotencyKey: `lifetime-bonus:${aliceUser.id}`,
      paymentOrderId: 'inv_lifetime_paid',
      deliveryId: null,
      adminCreditGrantId: null,
      expiresAt: null,
      description: 'Complimentary bonus credits included with lifetime access',
      metadataJson: null,
      createdAt: new Date('2026-11-15T10:02:00.000Z'),
    },
    {
      id: 'tx_cr_buy_2',
      userId: aliceUser.id,
      type: CreditTransactionType.PURCHASED_CREDITS,
      category: CreditCategory.PURCHASED,
      amount: 2_500,
      balanceAfter: 4_500,
      complimentaryBalanceAfter: 2_000,
      adminComplimentaryBalanceAfter: 0,
      purchasedBalanceAfter: 2_500,
      idempotencyKey: 'credit-purchase:inv_credit_paid',
      paymentOrderId: 'inv_credit_paid',
      deliveryId: null,
      adminCreditGrantId: null,
      expiresAt: null,
      description: 'Purchased 2,500 distribution credits',
      metadataJson: null,
      createdAt: new Date('2026-11-27T09:05:00.000Z'),
    },
    {
      id: 'tx_cr_over_3',
      userId: bobUser.id,
      type: CreditTransactionType.PURCHASED_CREDITS,
      category: CreditCategory.PURCHASED,
      amount: 6_000,
      balanceAfter: 6_000,
      complimentaryBalanceAfter: 0,
      adminComplimentaryBalanceAfter: 0,
      purchasedBalanceAfter: 6_000,
      idempotencyKey: 'credit-purchase:inv_credit_overpaid',
      paymentOrderId: 'inv_credit_overpaid',
      deliveryId: null,
      adminCreditGrantId: null,
      expiresAt: null,
      description: 'Purchased 6,000 distribution credits (overpaid)',
      metadataJson: null,
      createdAt: new Date('2026-11-25T14:10:00.000Z'),
    },
  ];

  const webhookEvents: PaymentWebhookEvent[] = [
    {
      id: 'wh_1',
      provider: PaymentProvider.HELEKET,
      eventKey: 'heleket:heleket-uuid-cr-002:paid:0xtxhash_credit_002',
      paymentOrderId: 'inv_credit_paid',
      providerInvoiceId: 'heleket-uuid-cr-002',
      orderNumber: 'ord_cr_phase6custom02',
      providerStatus: 'paid',
      providerTxHash: '0xtxhash_credit_002',
      providerNetwork: 'TRON',
      amount: '25.00',
      currency: 'USD',
      paymentAmount: '25.00',
      paymentAmountUsd: '25.00',
      isFinal: true,
      outcome: 'settled_paid',
      payloadJson: null,
      receivedAt: new Date('2026-11-27T09:05:00.000Z'),
    },
  ];

  const entitlementsByUserId = new Map<string, UserEntitlement>([
    [
      aliceUser.id,
      {
        id: 'ent_alice',
        userId: aliceUser.id,
        accessState: AccountAccessState.LIFETIME_ACTIVE,
        lifetimeActive: true,
        lifetimePurchasedAt: new Date('2026-11-15T10:02:00.000Z'),
        lifetimePaymentOrderId: 'inv_lifetime_paid',
        lifetimePaymentAmountCents: 50_000,
        lifetimePaymentCurrency: 'USD',
        lifetimePaymentProvider: PaymentProvider.HELEKET,
        lifetimeBonusGrantTxId: 'tx_lt_bonus_1',
        lifetimeBonusCreditsGranted: 2_000,
        creditBalance: 4_500,
        complimentaryCreditBalance: 2_000,
        adminComplimentaryCreditBalance: 0,
        purchasedCreditBalance: 2_500,
        reservedCreditBalance: 0,
        zeroCreditNotifiedAt: null,
        lastCreditAlertKey: null,
        lastCreditAlertAt: null,
        isExempt: false,
        exemptGrantedAt: null,
        exemptGrantedBy: null,
        exemptReason: null,
        isSuspended: false,
        suspendedAt: null,
        suspendedBy: null,
        suspensionReason: null,
        flaggedForReview: false,
        reviewReason: null,
        reviewFlaggedAt: null,
        createdAt: new Date('2026-11-01T00:00:00.000Z'),
        updatedAt: new Date('2026-11-27T09:05:00.000Z'),
      },
    ],
  ]);

  const auditLogs: AdminAuditLog[] = [];

  const prisma = {
    adminAuditLog: {
      create: vi.fn(({ data }: { readonly data: Record<string, unknown> }) => {
        const entry = {
          id: `audit_${auditLogs.length + 1}`,
          createdAt: new Date(fixedNow.getTime()),
          targetUserId: null,
          targetTelegramUserId: null,
          paymentOrderId: null,
          previousValueJson: null,
          newValueJson: null,
          reason: null,
          metadataJson: null,
          ...data,
        } as unknown as AdminAuditLog;
        auditLogs.push(entry);
        return Promise.resolve(entry);
      }),
      count: vi.fn(() => Promise.resolve(auditLogs.length)),
      findMany: vi.fn(() => Promise.resolve([...auditLogs].reverse())),
    },
    user: {
      findUnique: vi.fn(
        ({
          where,
        }: {
          readonly where: { readonly id?: string; readonly telegramUserId?: string };
        }) =>
          Promise.resolve(
            users.find(
              (u) =>
                (where.id && u.id === where.id) ||
                (where.telegramUserId && u.telegramUserId === where.telegramUserId),
            ) ?? null,
          ),
      ),
      findMany: vi.fn(() => Promise.resolve(users.map((u) => ({ ...u, entitlement: null })))),
      count: vi.fn(() => Promise.resolve(users.length)),
    },
    paymentOrder: {
      groupBy: vi.fn(({ where }: { readonly where?: Record<string, unknown> }) => {
        const filtered = orders.filter((o) => matchesWhere(o, usersById, where));
        const grouped = new Map<
          string,
          {
            status: PaymentOrderStatus;
            invoiceType: InvoiceType;
            count: number;
            amountCents: number;
          }
        >();
        for (const o of filtered) {
          const key = `${o.status}:${o.invoiceType}`;
          const prev = grouped.get(key) ?? {
            status: o.status,
            invoiceType: o.invoiceType,
            count: 0,
            amountCents: 0,
          };
          prev.count += 1;
          prev.amountCents += o.amountCents;
          grouped.set(key, prev);
        }
        return Promise.resolve(
          [...grouped.values()].map((entry) => ({
            status: entry.status,
            invoiceType: entry.invoiceType,
            _count: { _all: entry.count },
            _sum: { amountCents: entry.amountCents },
          })),
        );
      }),
      count: vi.fn(({ where }: { readonly where?: Record<string, unknown> }) => {
        return Promise.resolve(orders.filter((o) => matchesWhere(o, usersById, where)).length);
      }),
      findMany: vi.fn(
        ({
          where,
          skip = 0,
          take = 20,
        }: {
          readonly where?: Record<string, unknown>;
          readonly skip?: number;
          readonly take?: number;
        }) => {
          const filtered = orders
            .filter((o) => matchesWhere(o, usersById, where))
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
          return Promise.resolve(
            filtered.slice(skip, skip + take).map((o) => {
              const user = usersById.get(o.userId) ?? aliceUser;
              return {
                ...o,
                user: {
                  id: user.id,
                  telegramUserId: user.telegramUserId,
                  username: user.username,
                  firstName: user.firstName,
                },
                creditPackage: null,
              };
            }),
          );
        },
      ),
      findFirst: vi.fn(({ where }: { readonly where?: Record<string, unknown> }) => {
        const found = orders.find((o) => matchesWhere(o, usersById, where));
        if (!found) {
          return Promise.resolve(null);
        }
        const user = usersById.get(found.userId) ?? aliceUser;
        const userEnt = entitlementsByUserId.get(user.id) ?? null;
        const bonusTx = userEnt?.lifetimeBonusGrantTxId
          ? (creditTransactions.find((tx) => tx.id === userEnt.lifetimeBonusGrantTxId) ?? null)
          : null;
        const entWithTx = userEnt ? { ...userEnt, lifetimeBonusGrantTx: bonusTx } : null;
        return Promise.resolve({
          ...found,
          user: { ...user, entitlement: entWithTx },
          creditPackage: null,
          creditTransactions: creditTransactions.filter((tx) => tx.paymentOrderId === found.id),
          webhookEvents: webhookEvents.filter((evt) => evt.paymentOrderId === found.id),
          lifetimeEntitlement:
            entWithTx && entWithTx.lifetimePaymentOrderId === found.id ? entWithTx : null,
          adminAuditLogs: auditLogs
            .filter((log) => log.paymentOrderId === found.id)
            .slice()
            .reverse(),
        });
      }),
      aggregate: vi.fn(() => Promise.resolve({ _sum: { amountCents: 58_500 } })),
    },
    userEntitlement: {
      findMany: vi.fn(() => Promise.resolve([])),
      count: vi.fn(() => Promise.resolve(0)),
      aggregate: vi.fn(() =>
        Promise.resolve({
          _sum: {
            creditBalance: 0,
            complimentaryCreditBalance: 0,
            adminComplimentaryCreditBalance: 0,
            purchasedCreditBalance: 0,
            reservedCreditBalance: 0,
          },
        }),
      ),
      updateMany: vi.fn(() => Promise.resolve({ count: 1 })),
    },
    source: { findMany: vi.fn(() => Promise.resolve([])), count: vi.fn(() => Promise.resolve(0)) },
    destination: {
      findMany: vi.fn(() => Promise.resolve([])),
      count: vi.fn(() => Promise.resolve(0)),
    },
    delivery: {
      findMany: vi.fn(() => Promise.resolve([])),
      count: vi.fn(() => Promise.resolve(0)),
    },
    creditTransaction: {
      findMany: vi.fn(() => Promise.resolve([])),
      count: vi.fn(() => Promise.resolve(0)),
    },
    creditPackage: { count: vi.fn(() => Promise.resolve(6)) },
  } as unknown as PrismaClient;

  const logger = options?.logger ?? pino({ level: 'silent' });

  const entitlementService = {
    getBillingConfig: vi.fn(() =>
      Promise.resolve({
        lifetimePriceCents: 50_000,
        lifetimeCurrency: 'USD',
        lifetimeBonusCredits: 2_000,
        creditsPerDelivery: 1,
        creditsPerUsd: 100,
        minCreditPurchaseCredits: 1_000,
        minCreditPurchaseCents: 1_000,
      }),
    ),
    getAccountEntitlement: vi.fn((userId: string) => {
      const user = usersById.get(userId) ?? aliceUser;
      return Promise.resolve(makeEntitlementSnapshot(user.id, user.telegramUserId));
    }),
    listCreditPackages: vi.fn(() => Promise.resolve([])),
  } as unknown as EntitlementService;

  const reverifyOrderWithProvider = vi.fn(
    (
      orderNumber: string,
      _source?: string,
      opts?: { readonly allowTerminalLatePaymentReconciliation?: boolean },
    ) => {
      const target = orders.find((o) => o.orderNumber === orderNumber);
      if (!target) {
        return Promise.resolve({
          status: 'rejected' as const,
          reason: 'ORDER_NOT_FOUND' as const,
          detail: 'Order not found',
        });
      }
      if (target.id === 'inv_credit_expired' && opts?.allowTerminalLatePaymentReconciliation) {
        target.status = PaymentOrderStatus.PAID;
        target.providerStatus = 'paid';
        target.providerPaidAmount = '100.00';
        target.providerPaidCurrency = 'USDT';
        target.providerNetwork = 'TRON';
        target.providerTxHash = '0xtxhash_late_reconciled_005';
        target.verifiedAt = fixedNow;
        target.paidAt = fixedNow;
        target.settledAt = fixedNow;
        creditTransactions.push({
          id: 'tx_cr_late_5',
          userId: target.userId,
          type: CreditTransactionType.PURCHASED_CREDITS,
          category: CreditCategory.PURCHASED,
          amount: 10_000,
          balanceAfter: 16_000,
          complimentaryBalanceAfter: 0,
          adminComplimentaryBalanceAfter: 0,
          purchasedBalanceAfter: 16_000,
          idempotencyKey: `credit-purchase:${target.id}`,
          paymentOrderId: target.id,
          deliveryId: null,
          adminCreditGrantId: null,
          expiresAt: null,
          description: 'Reconciled late payment',
          metadataJson: null,
          createdAt: fixedNow,
        });
        return Promise.resolve({
          status: 'settled' as const,
          orderId: target.id,
          orderNumber: target.orderNumber,
          userId: target.userId,
          kind: target.kind,
          orderStatus: PaymentOrderStatus.PAID,
          creditsGranted: 10_000,
          creditTransactionId: 'tx_cr_late_5',
          lifetimeActivated: false,
          overpaid: false,
        });
      }
      return Promise.resolve({
        status: 'updated_non_paid' as const,
        orderId: target.id,
        orderNumber: target.orderNumber,
        orderStatus: target.status,
      });
    },
  );

  const billingService = {
    reverifyOrderWithProvider,
  } as unknown as BillingService;

  const adminAuthService: AdminAuthService = createAdminAuthService({
    adminPassword: STRONG_ADMIN_PASSWORD,
    prisma,
    logger,
    now: () => fixedNow.getTime(),
  });

  const adminService: AdminService = createAdminService({
    prisma,
    entitlementService,
    adminAuthService,
    billingService,
    logger,
    now: () => fixedNow,
  });

  const userService: UserService = {
    identifyOrCreate: vi.fn(({ telegramUserId, username, firstName }: TelegramUserIdentityInput) =>
      Promise.resolve(
        users.find((u) => u.telegramUserId === telegramUserId) ??
          makeUser(telegramUserId, username ?? null, firstName ?? 'User'),
      ),
    ),
    registerOrSync: vi.fn(({ telegramUserId, username, firstName }: TelegramUserIdentityInput) => {
      const existing =
        users.find((u) => u.telegramUserId === telegramUserId) ??
        makeUser(telegramUserId, username ?? null, firstName ?? 'User');
      return Promise.resolve({ user: existing, isNewUser: false, profileUpdated: false });
    }),
  };

  const sentMessages: Array<{ readonly text: string; readonly extra?: Record<string, unknown> }> =
    [];
  const env = parseEnv({
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/posta',
    REDIS_URL: 'redis://localhost:6379',
    BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
    NODE_ENV: 'test',
  });
  const bot = new Telegraf<BotContext>(env.BOT_TOKEN);
  bot.botInfo = {
    id: 999999,
    is_bot: true,
    first_name: 'PostaBot',
    username: 'postabot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
  };

  vi.spyOn(Telegram.prototype, 'callApi').mockImplementation(((
    method: string,
    payload: Record<string, unknown>,
  ) => {
    const payloadText = typeof payload['text'] === 'string' ? payload['text'] : '';
    if (method === 'sendMessage') {
      sentMessages.push({ text: payloadText, extra: payload });
      return Promise.resolve({
        message_id: sentMessages.length + 100,
        date: Math.floor(fixedNow.getTime() / 1_000),
        chat: { id: payload['chat_id'], type: 'private' },
        text: payloadText,
      });
    }
    return Promise.resolve(true);
  }) as unknown as typeof Telegram.prototype.callApi);

  const sessionStore = createInMemorySessionStore();
  const botService = createBotService({
    env,
    logger,
    userService,
    entitlementService,
    adminAuthService,
    adminService,
    sessionStore,
    botInstance: bot,
  });

  let seq = 1;
  const sendPrivateText = async (userId: number, text: string) => {
    const id = seq++;
    const update: Update.MessageUpdate = {
      update_id: id,
      message: {
        message_id: id,
        date: Math.floor(fixedNow.getTime() / 1_000),
        chat: { id: userId, type: 'private', first_name: 'User' },
        from: { id: userId, is_bot: false, first_name: 'User', username: `u_${userId}` },
        text,
        ...(text.startsWith('/')
          ? {
              entities: [
                {
                  offset: 0,
                  length: text.split(/\s+/)[0]?.length ?? text.length,
                  type: 'bot_command',
                },
              ],
            }
          : {}),
      },
    };
    await bot.handleUpdate(update);
  };

  const sendCallback = async (
    userId: number,
    data: string,
    chatType: 'private' | 'supergroup' = 'private',
  ) => {
    const id = seq++;
    const update: Update.CallbackQueryUpdate = {
      update_id: id,
      callback_query: {
        id: `cb_${id}`,
        from: { id: userId, is_bot: false, first_name: 'User', username: `u_${userId}` },
        chat_instance: 'ci_1',
        data,
        message: {
          message_id: 10,
          date: Math.floor(fixedNow.getTime() / 1_000),
          chat:
            chatType === 'private'
              ? { id: userId, type: 'private', first_name: 'User' }
              : { id: -100999888777, type: 'supergroup', title: 'Group' },
          text: 'menu',
        },
      },
    };
    await bot.handleUpdate(update);
  };

  return {
    botService,
    adminAuthService,
    adminService,
    reverifyOrderWithProvider,
    sentMessages,
    auditLogs,
    orders,
    aliceUser,
    bobUser,
    sendPrivateText,
    sendCallback,
  };
}

describe('Phase 6 Administrator Invoice Management — Security, Filters, Details & Financial Protection', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearRuntimeSecrets();
  });

  it('1. Rejects ALL unauthorized invoice callbacks, group attempts, and direct AdminService invoice calls', async () => {
    const h = createPhase6Harness();

    // Legitimate admin logs in (proves another active session does NOT leak access to attacker)
    await h.sendPrivateText(100001, '/admin');
    await h.sendPrivateText(100001, STRONG_ADMIN_PASSWORD);

    const invoiceCallbacks = [
      'am:invoices',
      'am:inv_search_id',
      'am:inv_search_user',
      'am:inv_search_date',
      buildAdminInvoicesListCallbackData('all', 'all', 'all', 1),
      buildAdminInvoicesListCallbackData('paid', InvoiceType.CREDIT_PURCHASE, '7d', 1),
      buildAdminInvoicesUserCallbackData('300003', 1),
      buildAdminInvoicesDateCallbackData('20261101-20261127', 1),
      buildAdminInvoiceDetailCallbackData('inv_credit_paid'),
      buildAdminInvoiceReverifyCallbackData('inv_credit_pending'),
      buildAdminInvoiceReconcileCallbackData('inv_credit_expired'),
      buildAdminInvoiceAuditCallbackData('inv_credit_paid'),
    ];

    for (const cb of invoiceCallbacks) {
      await h.sendCallback(200002, cb);
      const reply = h.sentMessages.at(-1)?.text ?? '';
      expect(reply).toContain('Administrator authentication required');
      expect(reply).not.toContain('ord_cr_');
      expect(reply).not.toContain('heleket-uuid');
    }

    // Group chat attempts are blocked even for logged-in admin
    const countBeforeGroup = h.sentMessages.length;
    await h.sendCallback(100001, 'am:invoices', 'supergroup');
    await h.sendCallback(
      100001,
      buildAdminInvoiceDetailCallbackData('inv_credit_paid'),
      'supergroup',
    );
    expect(h.sentMessages.length).toBe(countBeforeGroup);

    // Direct AdminService calls without auth ALWAYS reject with AdminAuthorizationError
    const unauthActor = { telegramUserId: '200002', chatType: 'private' } as const;
    await expect(h.adminService.getInvoiceManagementOverview(unauthActor)).rejects.toBeInstanceOf(
      AdminAuthorizationError,
    );
    await expect(
      h.adminService.searchInvoicesById(unauthActor, 'ord_cr_phase6custom02'),
    ).rejects.toBeInstanceOf(AdminAuthorizationError);
    await expect(
      h.adminService.getInvoiceDetails(unauthActor, 'inv_credit_paid'),
    ).rejects.toBeInstanceOf(AdminAuthorizationError);
    await expect(
      h.adminService.reverifyInvoiceWithHeleket(unauthActor, 'inv_credit_pending'),
    ).rejects.toBeInstanceOf(AdminAuthorizationError);
    await expect(
      h.adminService.reconcileInvoiceExceptionally(unauthActor, {
        invoiceId: 'inv_credit_expired',
        reason: 'Unauthorized reconciliation bypass attempt',
        confirmed: true,
      }),
    ).rejects.toBeInstanceOf(AdminAuthorizationError);

    expect(h.reverifyOrderWithProvider).not.toHaveBeenCalled();
  });

  it('2. Validates invoice callback schemas and strict UTC date range parsing', () => {
    // Valid callback round-trips (all well under Telegram 64-byte limit)
    const listCb = buildAdminInvoicesListCallbackData(
      'overpaid',
      InvoiceType.CREDIT_PURCHASE,
      '30d',
      2,
    );
    expect(listCb.length).toBeLessThanOrEqual(64);
    expect(parseCallbackData(listCb)).toEqual({
      type: 'admin_invoices_list',
      statusFilter: 'overpaid',
      invoiceType: InvoiceType.CREDIT_PURCHASE,
      datePreset: '30d',
      page: 2,
    });

    const userCb = buildAdminInvoicesUserCallbackData('300003', 1);
    expect(parseCallbackData(userCb)).toEqual({
      type: 'admin_invoices_user',
      telegramUserId: '300003',
      page: 1,
    });

    const dateCb = buildAdminInvoicesDateCallbackData('20261101-20261127', 1);
    expect(parseCallbackData(dateCb)).toEqual({
      type: 'admin_invoices_date',
      compactRange: '20261101-20261127',
      page: 1,
    });

    // Malformed / invalid callbacks rejected
    expect(parseCallbackData('ai:l:z:a:a:1')).toBeNull();
    expect(parseCallbackData('ai:l:a:x:a:1')).toBeNull();
    expect(parseCallbackData('ai:u:notanumber:1')).toBeNull();
    expect(parseCallbackData('ai:d:bad-range:1')).toBeNull();
    expect(parseCallbackData('ai:v:a')).toBeNull();
    expect(parseCallbackData('ai:unknown:inv_1234')).toBeNull();

    // Strict date parser
    const single = parseAdminInvoiceDateRange('2026-11-27');
    expect(single.ok).toBe(true);
    if (single.ok) {
      expect(single.createdFrom.toISOString()).toBe('2026-11-27T00:00:00.000Z');
      expect(single.createdTo.toISOString()).toBe('2026-11-27T23:59:59.999Z');
    }

    const range = parseAdminInvoiceDateRange('2026-11-01..2026-11-27');
    expect(range.ok).toBe(true);
    if (range.ok) {
      expect(range.compactRange).toBe('20261101-20261127');
    }

    expect(parseAdminInvoiceDateRange('2026-02-30').ok).toBe(false);
    expect(parseAdminInvoiceDateRange('2026-11-27..2026-11-01').ok).toBe(false);
    expect(parseAdminInvoiceDateRange('not-a-date').ok).toBe(false);
  });

  it('3. Renders Invoice Management overview with exact counts, separated verified vs non-revenue totals, search, filters, and full details', async () => {
    const { logger, getLogOutput } = createCapturingLogger();
    const h = createPhase6Harness({ logger });

    await h.sendPrivateText(100001, '/admin');
    await h.sendPrivateText(100001, STRONG_ADMIN_PASSWORD);

    // Existing admin panel preserved AND includes new Invoice Management section
    const menuExtra = JSON.stringify(h.sentMessages.at(-1)?.extra ?? {});
    expect(menuExtra).toContain('Invoice Management');
    expect(menuExtra).toContain('User Management');
    expect(menuExtra).toContain('Payment Management');
    expect(menuExtra).toContain('Credit Management');

    // Open Invoice Management
    await h.sendCallback(100001, 'am:invoices');
    const overviewMsg = h.sentMessages.at(-1)?.text ?? '';
    const overviewKb = JSON.stringify(h.sentMessages.at(-1)?.extra ?? {});

    // Verify exact overview counts
    expect(overviewMsg).toContain('Total Invoices: 7');
    expect(overviewMsg).toContain('Paid Invoices: 2 (3 total verified incl. overpaid)');
    expect(overviewMsg).toContain('Pending Invoices: 1');
    expect(overviewMsg).toContain('Expired Invoices: 1');
    expect(overviewMsg).toContain('Failed Invoices: 1');
    expect(overviewMsg).toContain('Underpaid Invoices: 1');
    expect(overviewMsg).toContain('Overpaid Invoices: 1');

    // Verify strict revenue separation:
    // Verified credit revenue = $25.00 (paid) + $60.00 (overpaid) = $85.00 (2 paid)
    // Verified lifetime revenue = $500.00 (1 paid)
    // Total verified revenue = $585.00 (3 paid)
    // Pending ($75), Underpaid ($50), Expired ($100), Failed ($40) are EXCLUDED from revenue!
    expect(overviewMsg).toContain('Credit Purchase Revenue: $85.00 (2 paid)');
    expect(overviewMsg).toContain('Lifetime Purchase Revenue: $500.00 (1 paid)');
    expect(overviewMsg).toContain('Total Verified Revenue: $585.00 (3 paid)');
    expect(overviewMsg).toContain('Pending Amount: $75.00');
    expect(overviewMsg).toContain('Underpaid Expected: $50.00');
    expect(overviewMsg).toContain('Expired Amount: $100.00');
    expect(overviewMsg).toContain('Failed Amount: $40.00');

    // Associated Heleket UUIDs shown in list; NO unrestricted Mark as Paid or Edit buttons
    expect(overviewMsg).toContain('heleket-uuid-cr-002');
    expect(overviewKb.toLowerCase()).not.toContain('mark as paid');
    expect(overviewKb.toLowerCase()).not.toContain('edit amount');

    // Filter by status = underpaid
    await h.sendCallback(100001, buildAdminInvoicesListCallbackData('underpaid', 'all', 'all', 1));
    expect(h.sentMessages.at(-1)?.text).toContain('ord_cr_phase6und07');
    expect(h.sentMessages.at(-1)?.text).not.toContain('ord_cr_phase6custom02');

    // Filter by type = LIFETIME_PURCHASE
    await h.sendCallback(
      100001,
      buildAdminInvoicesListCallbackData('all', InvoiceType.LIFETIME_PURCHASE, 'all', 1),
    );
    expect(h.sentMessages.at(-1)?.text).toContain('ord_lt_phase6paid01');
    expect(h.sentMessages.at(-1)?.text).not.toContain('ord_cr_phase6custom02');

    // Search by invoice ID / Heleket UUID
    await h.sendCallback(100001, 'am:inv_search_id');
    await h.sendPrivateText(100001, 'heleket-uuid-cr-003');
    expect(h.sentMessages.at(-1)?.text).toContain('ord_cr_phase6over03');
    expect(h.sentMessages.at(-1)?.text).toContain('OVERPAID');

    // Search by Telegram User ID
    await h.sendCallback(100001, 'am:inv_search_user');
    await h.sendPrivateText(100001, '300003');
    const aliceView = h.sentMessages.at(-1)?.text ?? '';
    expect(aliceView).toContain('Telegram User ID: 300003');
    expect(aliceView).toContain('ord_lt_phase6paid01');
    expect(aliceView).toContain('ord_cr_phase6custom02');
    expect(aliceView).not.toContain('ord_cr_phase6over03');

    // Custom date filter
    await h.sendCallback(100001, 'am:inv_search_date');
    await h.sendPrivateText(100001, '2026-11-27');
    const todayView = h.sentMessages.at(-1)?.text ?? '';
    expect(todayView).toContain('ord_cr_phase6custom02');
    expect(todayView).toContain('ord_cr_phase6pend04');
    expect(todayView).not.toContain('ord_lt_phase6paid01');

    // Inspect CREDIT_PURCHASE invoice details — verify ALL required fields
    await h.sendCallback(100001, buildAdminInvoiceDetailCallbackData('inv_credit_paid'));
    const creditDetail = h.sentMessages.at(-1)?.text ?? '';
    const creditDetailKb = JSON.stringify(h.sentMessages.at(-1)?.extra ?? {});
    expect(creditDetail).toContain('Internal Invoice ID: ord_cr_phase6custom02');
    expect(creditDetail).toContain('Telegram User ID: 300003');
    expect(creditDetail).toContain('Invoice Type: CREDIT_PURCHASE');
    expect(creditDetail).toContain('Expected Payment Amount: $25.00 (USD)');
    expect(creditDetail).toContain('Expected Credits: 2,500 credits');
    expect(creditDetail).toContain('Payment Provider: HELEKET');
    expect(creditDetail).toContain('Heleket Payment Reference: heleket-uuid-cr-002');
    expect(creditDetail).toContain('Current Status: PAID');
    expect(creditDetail).toContain('Creation Date: 2026-11-27 09:00:00 UTC');
    expect(creditDetail).toContain('Payment Confirmation Date: 2026-11-27 09:05:00 UTC');
    expect(creditDetail).toContain('Paid Amount: 25.00 USDT');
    expect(creditDetail).toContain('Paid USD Value: $25.00 USD');
    expect(creditDetail).toContain('Transaction Hash: 0xtxhash_credit_002');
    expect(creditDetail).toContain('Tx ID: tx_cr_buy_2');
    expect(creditDetail).toContain('PURCHASED_CREDITS');
    // Paid invoice MUST NOT offer reconciliation or editing!
    expect(creditDetailKb).not.toContain('Exceptional Reconciliation');
    expect(creditDetailKb).not.toContain('Verify Status with Heleket API');
    expect(creditDetailKb.toLowerCase()).not.toContain('mark as paid');

    // Inspect LIFETIME_PURCHASE invoice details — verify lifetime access transaction link
    await h.sendCallback(100001, buildAdminInvoiceDetailCallbackData('inv_lifetime_paid'));
    const ltDetail = h.sentMessages.at(-1)?.text ?? '';
    expect(ltDetail).toContain('Internal Invoice ID: ord_lt_phase6paid01');
    expect(ltDetail).toContain('Invoice Type: LIFETIME_PURCHASE');
    expect(ltDetail).toContain('Expected Payment Amount: $500.00 (USD)');
    expect(ltDetail).toContain('Activated by This Invoice: YES');
    expect(ltDetail).toContain('Lifetime Bonus Tx ID: tx_lt_bonus_1 (+2,000 credits)');

    // Webhook & Audit trail screen
    await h.sendCallback(100001, buildAdminInvoiceAuditCallbackData('inv_credit_paid'));
    expect(h.sentMessages.at(-1)?.text).toContain('settled_paid');

    // Zero admin password leakage anywhere
    expect(getLogOutput()).not.toContain(STRONG_ADMIN_PASSWORD);
    expect(JSON.stringify(h.sentMessages)).not.toContain(STRONG_ADMIN_PASSWORD);
  });

  it('4. Enforces financial protections and audited Heleket-verified exceptional manual reconciliation', async () => {
    const h = createPhase6Harness();

    await h.sendPrivateText(100001, '/admin');
    await h.sendPrivateText(100001, STRONG_ADMIN_PASSWORD);

    // Attempting reconciliation on an already-PAID invoice is blocked immediately
    await h.sendCallback(100001, buildAdminInvoiceReconcileCallbackData('inv_credit_paid'));
    expect(h.sentMessages.at(-1)?.text).toContain('already settled');
    expect(h.reverifyOrderWithProvider).not.toHaveBeenCalled();

    // Start exceptional reconciliation on an EXPIRED invoice with a traceable Heleket UUID
    await h.sendCallback(100001, buildAdminInvoiceReconcileCallbackData('inv_credit_expired'));
    expect(h.sentMessages.at(-1)?.text).toContain('Enter the documented administrative reason');

    // Too-short reason rejected
    await h.sendPrivateText(100001, 'short');
    expect(h.sentMessages.at(-1)?.text).toContain('at least 8 characters');
    expect(h.reverifyOrderWithProvider).not.toHaveBeenCalled();

    // Valid documented reason triggers explicit confirmation screen
    const reason = 'Verified late USDT on-chain confirmation via Heleket ticket #4412';
    await h.sendPrivateText(100001, reason);
    const confirmMsg = h.sentMessages.at(-1);
    expect(confirmMsg?.text).toContain('Confirm Exceptional Manual Reconciliation');
    expect(confirmMsg?.text).toContain('heleket-uuid-cr-005');
    expect(confirmMsg?.text).toContain(reason);

    // Extract flowId from confirmation button and confirm
    const replyMarkup = confirmMsg?.extra?.['reply_markup'] as
      | {
          readonly inline_keyboard: ReadonlyArray<
            ReadonlyArray<{ readonly callback_data?: string }>
          >;
        }
      | undefined;
    const confirmCb = replyMarkup?.inline_keyboard[0]?.[0]?.callback_data;
    expect(confirmCb).toMatch(/^ac:[a-f0-9]{8}:yes$/);

    await h.sendCallback(100001, confirmCb ?? '');
    expect(h.reverifyOrderWithProvider).toHaveBeenCalledWith(
      'ord_cr_phase6exp05',
      'reconciliation',
      { allowTerminalLatePaymentReconciliation: true },
    );

    const resultText = h.sentMessages.at(-1)?.text ?? '';
    expect(resultText).toContain('Exceptional Invoice Reconciliation Complete');
    expect(resultText).toContain('Previous Status: EXPIRED');
    expect(resultText).toContain('Current Status: PAID');
    expect(resultText).toContain('Credits Granted: +10,000');

    // Audit log recorded with paymentOrderId, documented reason, and verifiedViaHeleketApi flag
    const reconcileAudit = h.auditLogs.find(
      (log) =>
        log.action === AdminAuditAction.PAYMENT_REVIEWED &&
        log.paymentOrderId === 'inv_credit_expired',
    );
    expect(reconcileAudit).toBeDefined();
    expect(reconcileAudit?.reason).toBe(reason);
    expect(reconcileAudit?.metadataJson).toMatchObject({
      operation: 'exceptional_manual_reconciliation',
      verifiedViaHeleketApi: true,
      providerInvoiceId: 'heleket-uuid-cr-005',
    });

    // Attempting to reconcile the now-settled invoice a second time is strictly blocked
    await h.sendCallback(100001, buildAdminInvoiceReconcileCallbackData('inv_credit_expired'));
    expect(h.sentMessages.at(-1)?.text).toContain('already settled');
    expect(h.reverifyOrderWithProvider).toHaveBeenCalledTimes(1);
  });
});
