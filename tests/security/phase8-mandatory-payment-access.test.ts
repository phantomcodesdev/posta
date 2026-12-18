import pino from 'pino';
import { Telegraf, Telegram } from 'telegraf';
import type { InlineKeyboardMarkup, Update, UserFromGetMe } from 'telegraf/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CREDIT_PACKS } from '../../src/billing/credit-packs.js';
import { createBotService, type BotContext } from '../../src/bot/index.js';
import { createInMemorySessionStore } from '../../src/bot/session/session.store.js';
import {
  buildAdminMenuCallbackData,
  buildCreditHistoryPageCallbackData,
  buildCreditPackCallbackData,
  buildDeliveryDetailCallbackData,
  buildDeliveryRetryCallbackData,
  buildDestinationCallbackData,
  buildDestinationsPageCallbackData,
  buildFlowConfirmCallbackData,
  buildFlowLanguageCallbackData,
  buildHistoryPageCallbackData,
  buildLanguageSettingsPageCallbackData,
  buildMenuCallbackData,
  buildPaymentOrderStatusCallbackData,
} from '../../src/bot/validation/input.schemas.js';
import { parseEnv } from '../../src/config/env.js';
import {
  AccountAccessState,
  DeliveryStatus,
  DestinationStatus,
  IncomingMessageStatus,
  IncomingMessageType,
  InvoiceType,
  PaymentOrderKind,
  PaymentOrderStatus,
  PaymentProvider,
  SourceStatus,
  UserStatus,
  type Destination,
  type PaymentOrder,
  type PrismaClient,
  type Source,
  type User,
} from '../../src/generated/prisma/client.js';
import type { DeliveryRepository } from '../../src/repositories/delivery.repository.js';
import type {
  CreateDestinationInput,
  DestinationRepository,
  UpdateDestinationVerificationInput,
} from '../../src/repositories/destination.repository.js';
import type { Repositories } from '../../src/repositories/index.js';
import type {
  RegisterSourceInput,
  SourceRepository,
  UpdateSourceVerificationInput,
} from '../../src/repositories/source.repository.js';
import type { UpsertUserInput, UserRepository } from '../../src/repositories/user.repository.js';
import { createAdminAuthService, createAdminService } from '../../src/services/admin/index.js';
import {
  calculateCustomCreditPurchase,
  computeHeleketSignature,
  createAccessControlService,
  createHeleketClient,
  isPaidInvoiceStatus,
  type AccountEntitlementSnapshot,
  type BillingService,
  type CheckDistributionEligibilityInput,
  type EntitlementService,
} from '../../src/services/billing/index.js';
import { createDestinationService } from '../../src/services/destination/destination.service.js';
import { createPipelineStageService } from '../../src/services/distribution/pipeline-stages.service.js';
import { createUserReportingService } from '../../src/services/reporting/reporting.service.js';
import { createSourceService } from '../../src/services/source/source.service.js';
import { createUserDashboardService } from '../../src/services/user/dashboard.service.js';
import { createUserService } from '../../src/services/user/user.service.js';
import type { TelegramPermissionVerifier } from '../../src/telegram/permissions.js';
import { AccessDeniedError, AdminAuthorizationError } from '../../src/utils/errors.js';

const STRONG_ADMIN_PASSWORD = 'Phase8!Admin#Password$2026%Strict';
const HELEKET_API_KEY = 'phase8_heleket_test_key_secret';

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 999888,
  is_bot: true,
  first_name: 'PostaBot',
  username: 'posta_phase8_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
} as UserFromGetMe;

let updateSeq = 50_000;

function makeCommandUpdate(
  telegramUserId: number,
  text: string,
  meta?: { readonly username?: string; readonly firstName?: string },
): Update {
  updateSeq += 1;
  const cmdToken = text.split(/\s+/)[0] ?? text;
  return {
    update_id: updateSeq,
    message: {
      message_id: updateSeq,
      date: Math.floor(Date.now() / 1000),
      chat: { id: telegramUserId, type: 'private', first_name: meta?.firstName ?? 'User' },
      from: {
        id: telegramUserId,
        is_bot: false,
        first_name: meta?.firstName ?? 'User',
        ...(meta?.username ? { username: meta.username } : {}),
      },
      text,
      entities: [{ offset: 0, length: cmdToken.length, type: 'bot_command' }],
    },
  };
}

function makeTextUpdate(telegramUserId: number, text: string): Update {
  updateSeq += 1;
  return {
    update_id: updateSeq,
    message: {
      message_id: updateSeq,
      date: Math.floor(Date.now() / 1000),
      chat: { id: telegramUserId, type: 'private', first_name: 'User' },
      from: { id: telegramUserId, is_bot: false, first_name: 'User' },
      text,
    },
  };
}

function makeCallbackUpdate(telegramUserId: number, data: string): Update {
  updateSeq += 1;
  return {
    update_id: updateSeq,
    callback_query: {
      id: `cb_p8_${updateSeq}`,
      from: { id: telegramUserId, is_bot: false, first_name: 'User' },
      chat_instance: `ci_${telegramUserId}`,
      message: {
        message_id: updateSeq,
        date: Math.floor(Date.now() / 1000),
        chat: { id: telegramUserId, type: 'private', first_name: 'User' },
        text: 'menu',
      },
      data,
    },
  };
}

function extractButtons(
  markup: InlineKeyboardMarkup | undefined,
): Array<{ text: string; data?: string; url?: string }> {
  if (!markup) return [];
  const out: Array<{ text: string; data?: string; url?: string }> = [];
  for (const row of markup.inline_keyboard) {
    for (const button of row) {
      out.push({
        text: button.text,
        ...('callback_data' in button ? { data: button.callback_data } : {}),
        ...('url' in button ? { url: button.url } : {}),
      });
    }
  }
  return out;
}

function makeSnapshot(
  userId: string,
  telegramUserId: string,
  accessState: AccountAccessState,
  overrides: Partial<AccountEntitlementSnapshot> = {},
): AccountEntitlementSnapshot {
  const isLifetime = accessState === AccountAccessState.LIFETIME_ACTIVE;
  const isExempt = accessState === AccountAccessState.EXEMPT;
  const isSuspended = accessState === AccountAccessState.SUSPENDED;

  return {
    userId,
    telegramUserId,
    accessState,
    lifetimeActive: isLifetime,
    lifetimePurchasedAt: isLifetime ? new Date('2026-11-20T10:00:00.000Z') : null,
    lifetimePaymentOrderId: isLifetime ? `ord_lt_${userId}` : null,
    lifetimePaymentAmountCents: isLifetime ? 50_000 : null,
    lifetimePaymentCurrency: isLifetime ? 'USD' : null,
    lifetimePaymentProvider: isLifetime ? PaymentProvider.HELEKET : null,
    lifetimeBonusGrantTxId: isLifetime ? `tx_bonus_${userId}` : null,
    lifetimeBonusCreditsGranted: isLifetime ? 2_000 : 0,
    creditBalance: isLifetime ? 2_000 : 0,
    availableCreditBalance: isLifetime ? 2_000 : 0,
    reservedCreditBalance: 0,
    complimentaryCreditBalance: isLifetime ? 2_000 : 0,
    adminComplimentaryCreditBalance: 0,
    purchasedCreditBalance: 0,
    activeExpiringAdminGrants: [],
    isExempt,
    exemptGrantedAt: isExempt ? new Date('2026-11-20T12:00:00.000Z') : null,
    exemptReason: isExempt ? 'INTERNAL_VIP_EXEMPTION' : null,
    isSuspended,
    suspendedAt: isSuspended ? new Date('2026-11-22T09:00:00.000Z') : null,
    suspensionReason: isSuspended ? 'Abuse review' : null,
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

function makeOrder(overrides: Partial<PaymentOrder> = {}): PaymentOrder {
  const now = new Date('2026-11-26T10:00:00.000Z');
  const kind = overrides.kind ?? PaymentOrderKind.LIFETIME_ACCESS;
  const invoiceType =
    overrides.invoiceType ??
    (kind === PaymentOrderKind.LIFETIME_ACCESS
      ? InvoiceType.LIFETIME_PURCHASE
      : InvoiceType.CREDIT_PURCHASE);
  return {
    id: 'ord_p8_1',
    orderNumber: 'ord_lt_p8_001',
    userId: 'usr_new',
    telegramUserId: '810001',
    kind,
    invoiceType,
    provider: PaymentProvider.HELEKET,
    creditPackageId: null,
    packageCodeSnapshot: null,
    packageNameSnapshot: null,
    amountCents: 50_000,
    currency: 'USD',
    creditsToGrant: 2_000,
    status: PaymentOrderStatus.AWAITING_PAYMENT,
    providerInvoiceId: 'hk_inv_p8_1',
    paymentUrl: 'https://pay.heleket.com/pay/hk_inv_p8_1',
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
    expiresAt: new Date('2026-11-26T11:00:00.000Z'),
    verifiedAt: null,
    paidAt: null,
    settledAt: null,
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

function createPhase8Harness() {
  const logger = pino({ level: 'silent' });
  const usersByTg = new Map<string, User>();
  const usersById = new Map<string, User>();
  const snapshots = new Map<string, AccountEntitlementSnapshot>();
  const sourcesByUser = new Map<string, Source>();
  const destinationsByUser = new Map<string, Destination[]>();
  const ordersById = new Map<string, PaymentOrder>();
  const auditLogs: Array<Record<string, unknown>> = [];

  const registerTestUser = (
    id: string,
    telegramUserId: string,
    state: AccountAccessState,
    overrides: Partial<AccountEntitlementSnapshot> = {},
    userStatus: UserStatus = state === AccountAccessState.SUSPENDED
      ? UserStatus.SUSPENDED
      : UserStatus.ACTIVE,
  ): User => {
    const user: User = {
      id,
      telegramUserId,
      username: `user_${telegramUserId}`,
      firstName: `User${telegramUserId.slice(-2)}`,
      status: userStatus,
      createdAt: new Date('2026-11-25T10:00:00.000Z'),
      updatedAt: new Date('2026-11-25T10:00:00.000Z'),
    };
    usersByTg.set(telegramUserId, user);
    usersById.set(id, user);
    snapshots.set(id, makeSnapshot(id, telegramUserId, state, overrides));
    return user;
  };

  registerTestUser('usr_new', '810001', AccountAccessState.PAYMENT_REQUIRED);
  registerTestUser('usr_paid', '810002', AccountAccessState.LIFETIME_ACTIVE);
  registerTestUser('usr_exempt', '810003', AccountAccessState.EXEMPT);
  registerTestUser('usr_admin_unpaid', '810099', AccountAccessState.PAYMENT_REQUIRED);

  const paidOrder = makeOrder({
    id: 'ord_paid_user_secret',
    orderNumber: 'ord_lt_paid_secret',
    userId: 'usr_paid',
    telegramUserId: '810002',
    status: PaymentOrderStatus.PAID,
    paidAt: new Date('2026-11-20T10:00:00.000Z'),
    verifiedAt: new Date('2026-11-20T10:00:00.000Z'),
    settledAt: new Date('2026-11-20T10:00:00.000Z'),
  });
  ordersById.set(paidOrder.id, paidOrder);

  const userRepo: UserRepository = {
    upsertByTelegramUserId: vi.fn((input: UpsertUserInput) => {
      const existing = usersByTg.get(input.telegramUserId);
      if (existing) {
        return Promise.resolve(existing);
      }
      const created = registerTestUser(
        `usr_auto_${input.telegramUserId}`,
        input.telegramUserId,
        AccountAccessState.PAYMENT_REQUIRED,
      );
      return Promise.resolve(created);
    }),
    findById: vi.fn((id: string) => {
      const u = usersById.get(id);
      return Promise.resolve(u ? { ...u, settings: null } : null);
    }),
    findByTelegramUserId: vi.fn((tgId: string) => {
      const u = usersByTg.get(tgId);
      return Promise.resolve(u ? { ...u, settings: null } : null);
    }),
    updateStatus: vi.fn((userId: string, status: UserStatus) => {
      const existing = usersById.get(userId);
      if (!existing) return Promise.reject(new Error('missing user'));
      const updated = { ...existing, status };
      usersById.set(userId, updated);
      usersByTg.set(updated.telegramUserId, updated);
      return Promise.resolve(updated);
    }),
    getSettings: vi.fn(() => Promise.resolve(null)),
    upsertSettings: vi.fn(() => Promise.reject(new Error('not used'))),
  };

  const verifySourceChannelAccessSpy = vi.fn((channelIdentifier: string) =>
    Promise.resolve({
      ok: true as const,
      channel: {
        telegramChannelId: channelIdentifier.startsWith('-') ? channelIdentifier : '-1001112223334',
        title: 'Verified Source',
        username: channelIdentifier.startsWith('@') ? channelIdentifier.slice(1) : null,
        isPrivate: channelIdentifier.startsWith('-'),
        chatType: 'channel' as const,
        botStatus: 'administrator' as const,
        botCanPostMessages: true,
        verifiedAt: new Date(),
      },
    }),
  );

  const verifyDestinationChannelAccessSpy = vi.fn((channelIdentifier: string) =>
    Promise.resolve({
      ok: true as const,
      channel: {
        telegramChannelId: channelIdentifier.startsWith('-') ? channelIdentifier : '-1005556667778',
        title: 'Verified Destination',
        username: channelIdentifier.startsWith('@') ? channelIdentifier.slice(1) : null,
        isPrivate: channelIdentifier.startsWith('-'),
        chatType: 'channel' as const,
        botStatus: 'administrator' as const,
        botCanPostMessages: true,
        verifiedAt: new Date(),
      },
    }),
  );

  const permissionVerifier: TelegramPermissionVerifier = {
    verifySourceChannelAccess: verifySourceChannelAccessSpy,
    verifyDestinationChannelAccess: verifyDestinationChannelAccessSpy,
  };

  const entitlementService: EntitlementService = {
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
    isAuthorizedAdmin: vi.fn(() => true),
    getAccountEntitlement: vi.fn((userId: string) => {
      const snap = snapshots.get(userId);
      if (!snap) throw new Error(`Missing snapshot for ${userId}`);
      return Promise.resolve(snap);
    }),
    checkDistributionEligibility: vi.fn((input: CheckDistributionEligibilityInput) => {
      const snap = snapshots.get(input.userId);
      if (!snap) throw new Error(`Missing snapshot for ${input.userId}`);
      if (snap.isSuspended || snap.accessState === AccountAccessState.SUSPENDED) {
        return Promise.resolve({
          eligible: false as const,
          accessState: AccountAccessState.SUSPENDED,
          reason: 'ACCOUNT_SUSPENDED' as const,
          userMessage: 'Your account is currently suspended.',
          creditBalance: snap.creditBalance,
          availableCreditBalance: snap.availableCreditBalance,
          requiredCredits: 0,
        });
      }
      if (snap.isExempt || snap.accessState === AccountAccessState.EXEMPT) {
        return Promise.resolve({
          eligible: true as const,
          accessState: AccountAccessState.EXEMPT,
          isExempt: true,
          creditBalance: snap.creditBalance,
          availableCreditBalance: snap.availableCreditBalance,
          requiredCredits: 0,
        });
      }
      if (!snap.lifetimeActive || snap.accessState === AccountAccessState.PAYMENT_REQUIRED) {
        return Promise.resolve({
          eligible: false as const,
          accessState: AccountAccessState.PAYMENT_REQUIRED,
          reason: 'PAYMENT_REQUIRED' as const,
          userMessage:
            'Lifetime access is required before distributing posts. Purchase one-time lifetime access for $500 (includes 2,000 complimentary credits).',
          creditBalance: snap.creditBalance,
          availableCreditBalance: snap.availableCreditBalance,
          requiredCredits: 1,
        });
      }
      const requiredCredits = input.requiredCredits ?? 1;
      if (snap.availableCreditBalance < requiredCredits) {
        return Promise.resolve({
          eligible: false as const,
          accessState: AccountAccessState.LIFETIME_ACTIVE,
          reason: 'INSUFFICIENT_CREDITS' as const,
          userMessage: 'You have 0 available distribution credits.',
          creditBalance: snap.creditBalance,
          availableCreditBalance: snap.availableCreditBalance,
          requiredCredits,
        });
      }
      return Promise.resolve({
        eligible: true as const,
        accessState: AccountAccessState.LIFETIME_ACTIVE,
        isExempt: false,
        creditBalance: snap.creditBalance,
        availableCreditBalance: snap.availableCreditBalance,
        requiredCredits,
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
    grantExemption: vi.fn(
      (input: {
        readonly targetUserId: string;
        readonly adminActorId: string;
        readonly reason?: string;
      }) => {
        const current = snapshots.get(input.targetUserId);
        if (!current) return Promise.reject(new Error('Snapshot missing'));
        const updated: AccountEntitlementSnapshot = {
          ...current,
          isExempt: true,
          exemptGrantedAt: new Date(),
          exemptReason: input.reason ?? null,
          accessState: current.isSuspended
            ? AccountAccessState.SUSPENDED
            : AccountAccessState.EXEMPT,
        };
        snapshots.set(input.targetUserId, updated);
        return Promise.resolve(updated);
      },
    ),
    revokeExemption: vi.fn(
      (input: { readonly targetUserId: string; readonly adminActorId: string }) => {
        const current = snapshots.get(input.targetUserId);
        if (!current) return Promise.reject(new Error('Snapshot missing'));
        const nextState = current.isSuspended
          ? AccountAccessState.SUSPENDED
          : current.lifetimeActive
            ? AccountAccessState.LIFETIME_ACTIVE
            : AccountAccessState.PAYMENT_REQUIRED;
        const updated: AccountEntitlementSnapshot = {
          ...current,
          isExempt: false,
          exemptGrantedAt: null,
          exemptReason: null,
          accessState: nextState,
        };
        snapshots.set(input.targetUserId, updated);
        return Promise.resolve(updated);
      },
    ),
    suspendAccount: vi.fn(
      (input: {
        readonly targetUserId: string;
        readonly adminActorId: string;
        readonly reason?: string;
      }) => {
        const targetUser = usersById.get(input.targetUserId);
        if (!targetUser) return Promise.reject(new Error('Target user not found'));
        const current = snapshots.get(targetUser.id);
        if (!current) return Promise.reject(new Error('Snapshot missing'));
        const updatedUser: User = { ...targetUser, status: UserStatus.SUSPENDED };
        usersByTg.set(updatedUser.telegramUserId, updatedUser);
        usersById.set(updatedUser.id, updatedUser);
        const updated: AccountEntitlementSnapshot = {
          ...current,
          isSuspended: true,
          suspendedAt: new Date(),
          suspensionReason: input.reason ?? 'Suspended by admin',
          accessState: AccountAccessState.SUSPENDED,
        };
        snapshots.set(targetUser.id, updated);
        return Promise.resolve(updated);
      },
    ),
    restoreSuspendedAccount: vi.fn(
      (input: { readonly targetUserId: string; readonly adminActorId: string }) => {
        const targetUser = usersById.get(input.targetUserId);
        if (!targetUser) return Promise.reject(new Error('Target user not found'));
        const current = snapshots.get(targetUser.id);
        if (!current) return Promise.reject(new Error('Snapshot missing'));
        const updatedUser: User = { ...targetUser, status: UserStatus.ACTIVE };
        usersByTg.set(updatedUser.telegramUserId, updatedUser);
        usersById.set(updatedUser.id, updatedUser);
        const nextState = current.isExempt
          ? AccountAccessState.EXEMPT
          : current.lifetimeActive
            ? AccountAccessState.LIFETIME_ACTIVE
            : AccountAccessState.PAYMENT_REQUIRED;
        const updated: AccountEntitlementSnapshot = {
          ...current,
          isSuspended: false,
          suspendedAt: null,
          suspensionReason: null,
          accessState: nextState,
        };
        snapshots.set(targetUser.id, updated);
        return Promise.resolve(updated);
      },
    ),
    updateBillingConfig: vi.fn(() => Promise.reject(new Error('not used'))),
  };

  const accessControlService = createAccessControlService({ entitlementService, logger });

  const sourceRepo: SourceRepository = {
    findActiveByUserId: vi.fn((userId: string) =>
      Promise.resolve(sourcesByUser.get(userId) ?? null),
    ),
    findByIdForUser: vi.fn((sourceId: string, userId: string) => {
      const s = sourcesByUser.get(userId);
      return Promise.resolve(s && s.id === sourceId ? s : null);
    }),
    findActiveByTelegramChannelId: vi.fn(() => Promise.resolve([])),
    findActiveIngestionBindingsByTelegramChannelId: vi.fn(() => Promise.resolve([])),
    registerActiveForUser: vi.fn((input: RegisterSourceInput) => {
      const created: Source = {
        id: `src_${input.userId}`,
        userId: input.userId,
        activeOwnerUserId: input.userId,
        telegramChannelId: input.telegramChannelId,
        title: input.title,
        username: input.username ?? null,
        status: SourceStatus.ACTIVE,
        verifiedAt: input.verifiedAt ?? new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      sourcesByUser.set(input.userId, created);
      return Promise.resolve(created);
    }),
    replaceActiveForUser: vi.fn((input: RegisterSourceInput) => {
      const prev = sourcesByUser.get(input.userId) ?? null;
      const next: Source = {
        id: `src_${input.userId}_next`,
        userId: input.userId,
        activeOwnerUserId: input.userId,
        telegramChannelId: input.telegramChannelId,
        title: input.title,
        username: input.username ?? null,
        status: SourceStatus.ACTIVE,
        verifiedAt: input.verifiedAt ?? new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      sourcesByUser.set(input.userId, next);
      return Promise.resolve({ previousSource: prev, newSource: next });
    }),
    deactivateActiveForUser: vi.fn((userId: string) => {
      const existing = sourcesByUser.get(userId) ?? null;
      sourcesByUser.delete(userId);
      return Promise.resolve(existing);
    }),
    updateVerificationForUser: vi.fn((input: UpdateSourceVerificationInput) => {
      const existing = sourcesByUser.get(input.userId);
      if (!existing) return Promise.reject(new Error('Missing source'));
      const updated: Source = { ...existing, status: input.status };
      sourcesByUser.set(input.userId, updated);
      return Promise.resolve(updated);
    }),
    updateStatusForUser: vi.fn(
      (_sourceId: string, userId: string, status: Exclude<SourceStatus, 'ACTIVE'>) => {
        const existing = sourcesByUser.get(userId);
        if (!existing) return Promise.reject(new Error('Missing source'));
        const updated: Source = { ...existing, status };
        sourcesByUser.set(userId, updated);
        return Promise.resolve(updated);
      },
    ),
  };

  const destinationRepo: DestinationRepository = {
    listByUserId: vi.fn((userId: string) => Promise.resolve(destinationsByUser.get(userId) ?? [])),
    findByIdForUser: vi.fn((id: string, userId: string) =>
      Promise.resolve((destinationsByUser.get(userId) ?? []).find((d) => d.id === id) ?? null),
    ),
    findByTelegramChannelIdForUser: vi.fn((telegramChannelId: string, userId: string) =>
      Promise.resolve(
        (destinationsByUser.get(userId) ?? []).find(
          (d) => d.telegramChannelId === telegramChannelId,
        ) ?? null,
      ),
    ),
    listActiveByUserId: vi.fn((userId: string) =>
      Promise.resolve(
        (destinationsByUser.get(userId) ?? []).filter((d) => d.status === DestinationStatus.ACTIVE),
      ),
    ),
    createForUser: vi.fn((input: CreateDestinationInput) => {
      const created: Destination = {
        id: `dst_${input.userId}_${Date.now()}`,
        userId: input.userId,
        telegramChannelId: input.telegramChannelId,
        title: input.title,
        username: input.username ?? null,
        targetLanguage: input.targetLanguage,
        status: DestinationStatus.ACTIVE,
        botCanPost: input.botCanPost ?? true,
        lastVerifiedAt: input.lastVerifiedAt ?? new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      const existing = destinationsByUser.get(input.userId) ?? [];
      destinationsByUser.set(input.userId, [...existing, created]);
      return Promise.resolve(created);
    }),
    updateLanguageForUser: vi.fn(() => Promise.reject(new Error('not used'))),
    updateStatusForUser: vi.fn((id: string, userId: string, status: DestinationStatus) => {
      const list = destinationsByUser.get(userId) ?? [];
      const found = list.find((d) => d.id === id);
      if (!found) return Promise.reject(new Error('Destination not found'));
      const updated: Destination = { ...found, status, updatedAt: new Date() };
      destinationsByUser.set(
        userId,
        list.map((d) => (d.id === id ? updated : d)),
      );
      return Promise.resolve(updated);
    }),
    updateVerificationForUser: vi.fn((input: UpdateDestinationVerificationInput) => {
      const list = destinationsByUser.get(input.userId) ?? [];
      const found = list.find((d) => d.id === input.destinationId);
      if (!found) return Promise.reject(new Error('Destination not found'));
      const updated: Destination = {
        ...found,
        title: input.title ?? found.title,
        username: input.username === undefined ? found.username : input.username,
        status: input.status,
        botCanPost: input.botCanPost,
        lastVerifiedAt: input.lastVerifiedAt ?? found.lastVerifiedAt,
        updatedAt: new Date(),
      };
      destinationsByUser.set(
        input.userId,
        list.map((d) => (d.id === input.destinationId ? updated : d)),
      );
      return Promise.resolve(updated);
    }),
    deleteForUser: vi.fn(() => Promise.resolve(true)),
  };

  const deliveryRepo = {
    listHistoryForUser: vi.fn(() => Promise.resolve([])),
    listPaginatedHistoryForUser: vi.fn(() =>
      Promise.resolve({
        items: [],
        page: 1,
        pageSize: 5,
        totalCount: 0,
        totalPages: 1,
        hasPreviousPage: false,
        hasNextPage: false,
        filter: 'all' as const,
        failedCount: 0,
        allCount: 0,
      }),
    ),
    getUserStatistics: vi.fn(() =>
      Promise.resolve({
        totalPostsReceived: 0,
        totalPostsProcessed: 0,
        totalDeliveries: 0,
        successfulDeliveries: 0,
        failedDeliveries: 0,
        inProgressDeliveries: 0,
        uncertainDeliveries: 0,
        skippedOrCancelledDeliveries: 0,
        translationsPerformed: 0,
        mostRecentSuccessfulDelivery: null,
      }),
    ),
    findDetailedDeliveryForUser: vi.fn(() => Promise.resolve(null)),
    cancelPendingForDestination: vi.fn(() => Promise.resolve(0)),
  } as unknown as DeliveryRepository;

  const sourceService = createSourceService({
    sourceRepository: sourceRepo,
    permissionVerifier,
    accessControlService,
    logger,
  });

  const destinationService = createDestinationService({
    destinationRepository: destinationRepo,
    sourceRepository: sourceRepo,
    deliveryRepository: deliveryRepo,
    permissionVerifier,
    accessControlService,
    logger,
  });

  const dashboardService = createUserDashboardService({
    users: userRepo,
    sources: sourceRepo,
    destinations: destinationRepo,
    deliveries: deliveryRepo,
    permissionVerifier,
    accessControlService,
  });

  const reportingService = createUserReportingService({
    deliveries: deliveryRepo,
    sources: sourceRepo,
    destinations: destinationRepo,
    permissionVerifier,
    entitlementService,
    accessControlService,
    logger,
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
    initiateLifetimePurchase: vi.fn((userId: string) => {
      const snap = snapshots.get(userId);
      if (!snap) throw new Error('missing snapshot');
      if (snap.accessState === AccountAccessState.LIFETIME_ACTIVE) {
        return Promise.resolve({
          ok: false as const,
          reason: 'ALREADY_LIFETIME_ACTIVE' as const,
          userMessage: 'Your account already has active Lifetime Access.',
        });
      }
      if (snap.accessState === AccountAccessState.EXEMPT) {
        return Promise.resolve({
          ok: false as const,
          reason: 'ALREADY_EXEMPT' as const,
          userMessage: 'Your account has complimentary exempt access.',
        });
      }
      const order = makeOrder({
        id: `ord_lt_${userId}`,
        orderNumber: `ord_lt_${userId}_1`,
        userId,
        telegramUserId: snap.telegramUserId,
        status: PaymentOrderStatus.AWAITING_PAYMENT,
        paymentUrl: `https://pay.heleket.com/pay/hk_${userId}`,
      });
      ordersById.set(order.id, order);
      return Promise.resolve({
        ok: true as const,
        order,
        paymentUrl: order.paymentUrl ?? '',
        amountDisplay: '$500',
        bonusCredits: 2_000,
      });
    }),
    initiateCreditPackPurchase: vi.fn(() =>
      Promise.resolve({
        ok: false as const,
        reason: 'PAYMENT_REQUIRED' as const,
        userMessage: 'Lifetime access must be activated first.',
      }),
    ),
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
    getUserInvoicesPage: vi.fn((userId: string) => {
      const items = [...ordersById.values()].filter((o) => o.userId === userId);
      return Promise.resolve({
        items,
        page: 1,
        pageSize: 5,
        totalItems: items.length,
        totalPages: 1,
        hasPreviousPage: false,
        hasNextPage: false,
      });
    }),
    listPaymentHistory: vi.fn((userId: string) =>
      Promise.resolve(
        [...ordersById.values()].filter(
          (o) => o.userId === userId && isPaidInvoiceStatus(o.status),
        ),
      ),
    ),
    getPaymentHistoryPage: vi.fn((userId: string) => {
      const items = [...ordersById.values()].filter(
        (o) => o.userId === userId && isPaidInvoiceStatus(o.status),
      );
      return Promise.resolve({
        items,
        page: 1,
        pageSize: 5,
        totalItems: items.length,
        totalPages: 1,
        hasPreviousPage: false,
        hasNextPage: false,
      });
    }),
    listCreditTransactions: vi.fn(() => Promise.resolve([])),
    getCreditHistoryPage: vi.fn((userId: string) => {
      const snap = snapshots.get(userId);
      if (!snap) throw new Error('missing snapshot');
      return Promise.resolve({
        snapshot: snap,
        summary: {
          totalAvailableCredits: snap.availableCreditBalance,
          totalRecordedCredits: snap.creditBalance,
          reservedCredits: snap.reservedCreditBalance,
          complimentaryLifetimeCreditsRemaining: snap.complimentaryCreditBalance,
          adminComplimentaryCreditsRemaining: snap.adminComplimentaryCreditBalance,
          purchasedCreditsRemaining: snap.purchasedCreditBalance,
          lifetimeComplimentaryCreditsReceived: snap.lifetimeBonusCreditsGranted,
          adminComplimentaryCreditsReceived: 0,
          totalComplimentaryCreditsReceived: snap.lifetimeBonusCreditsGranted,
          purchasedCreditsReceived: snap.purchasedCreditBalance,
          creditsConsumed: 0,
          adminCreditsRevoked: 0,
        },
        items: [],
        page: 1,
        pageSize: 5,
        totalItems: 0,
        totalPages: 1,
        hasPreviousPage: false,
        hasNextPage: false,
      });
    }),
  };

  // Minimal Prisma mock for AdminAuthService & AdminService
  const prismaStub = {
    adminAuditLog: {
      create: vi.fn((args: { data: Record<string, unknown> }) => {
        auditLogs.push(args.data);
        return Promise.resolve({
          id: `aud_${auditLogs.length}`,
          createdAt: new Date(),
          ...args.data,
        });
      }),
      findMany: vi.fn(() => Promise.resolve([])),
      count: vi.fn(() => Promise.resolve(0)),
    },
    user: {
      findUnique: vi.fn((args: { where: { telegramUserId?: string; id?: string } }) => {
        if (args.where.telegramUserId) {
          return Promise.resolve(usersByTg.get(args.where.telegramUserId) ?? null);
        }
        if (args.where.id) {
          return Promise.resolve(usersById.get(args.where.id) ?? null);
        }
        return Promise.resolve(null);
      }),
      findMany: vi.fn(() => Promise.resolve([...usersById.values()])),
      count: vi.fn(() => Promise.resolve(usersById.size)),
    },
    userEntitlement: {
      findMany: vi.fn(() => Promise.resolve([])),
      count: vi.fn(() => Promise.resolve(0)),
    },
    paymentOrder: {
      findMany: vi.fn(() => Promise.resolve([])),
      count: vi.fn(() => Promise.resolve(0)),
      aggregate: vi.fn(() => Promise.resolve({ _sum: { amountCents: 0 }, _count: 0 })),
    },
    creditTransaction: {
      findMany: vi.fn(() => Promise.resolve([])),
      count: vi.fn(() => Promise.resolve(0)),
    },
    source: {
      findMany: vi.fn(() => Promise.resolve([])),
      count: vi.fn(() => Promise.resolve(0)),
    },
    destination: {
      findMany: vi.fn(() => Promise.resolve([])),
      count: vi.fn(() => Promise.resolve(0)),
    },
    delivery: {
      count: vi.fn(() => Promise.resolve(0)),
      findMany: vi.fn(() => Promise.resolve([])),
      groupBy: vi.fn(() => Promise.resolve([])),
    },
  } as unknown as PrismaClient;

  const adminAuthService = createAdminAuthService({
    adminPassword: STRONG_ADMIN_PASSWORD,
    prisma: prismaStub,
    logger,
  });

  const adminService = createAdminService({
    prisma: prismaStub,
    entitlementService,
    adminAuthService,
    logger,
  });

  const env = parseEnv({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/posta',
    REDIS_URL: 'redis://localhost:6379',
    BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
    ADMIN_PASSWORD: STRONG_ADMIN_PASSWORD,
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

  const sessionStore = createInMemorySessionStore();
  const botService = createBotService({
    env,
    logger,
    userService: createUserService(userRepo),
    dashboardService,
    reportingService,
    sourceService,
    destinationService,
    entitlementService,
    accessControlService,
    billingService,
    adminAuthService,
    adminService,
    sessionStore,
    botInstance: bot,
  });

  return {
    bot,
    botService,
    sentMessages,
    snapshots,
    usersByTg,
    usersById,
    sourcesByUser,
    destinationsByUser,
    ordersById,
    permissionVerifier,
    verifySourceChannelAccessSpy,
    verifyDestinationChannelAccessSpy,
    entitlementService,
    accessControlService,
    sourceService,
    destinationService,
    reportingService,
    dashboardService,
    billingService,
    adminAuthService,
    adminService,
    sessionStore,
    logger,
  };
}

describe('Phase 8: Strict Mandatory $500 Lifetime Payment Access Control', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('1, 5 & 6. New user opening /start or /menu sees exact $500 payment screen, stays PAYMENT_REQUIRED even after invoice creation, and can only access onboarding screens', async () => {
    const h = createPhase8Harness();
    await h.botService.start();

    try {
      // Brand new Telegram user starts the bot via /start
      await h.bot.handleUpdate(
        makeCommandUpdate(810555, '/start', { username: 'brand_new', firstName: 'Newbie' }),
      );
      const startMsg = h.sentMessages.at(-1);
      expect(startMsg?.text).toContain(
        'Welcome! To activate your account and use this Telegram distribution bot, you must purchase lifetime access for $500.',
      );
      expect(startMsg?.text).toContain(
        'Your one-time payment includes 2,000 complimentary distribution credits.',
      );
      expect(startMsg?.text).toContain(
        'After activation, you can purchase additional credits whenever you need them.',
      );
      expect(startMsg?.text.toLowerCase()).not.toContain('trial');

      const startButtons = extractButtons(startMsg?.replyMarkup).map((b) => b.text);
      expect(startButtons).toEqual([
        'Purchase Lifetime Access',
        'Lifetime Access Info',
        'My Payment Status',
        'My Account',
        'Help and Support',
      ]);

      // Opening the bot does NOT grant access
      const newUser = h.usersByTg.get('810555');
      expect(newUser).toBeDefined();
      if (!newUser) throw new Error('Expected auto-created user');
      const decisionAfterStart = await h.accessControlService.evaluateBotAccess(newUser.id);
      expect(decisionAfterStart.allowed).toBe(false);
      expect(decisionAfterStart.accessState).toBe(AccountAccessState.PAYMENT_REQUIRED);

      // Allowed: view lifetime offer, create Heleket invoice, inspect own payment status, view /help
      await h.bot.handleUpdate(makeCallbackUpdate(810555, buildMenuCallbackData('lifetime_offer')));
      expect(h.sentMessages.at(-1)?.text).toContain('One-time payment: $500');

      await h.bot.handleUpdate(makeCallbackUpdate(810555, buildMenuCallbackData('buy_lifetime')));
      expect(h.sentMessages.at(-1)?.text).toContain('https://pay.heleket.com/pay/hk_');

      // Creating an invoice does NOT grant access!
      const decisionAfterInvoice = await h.accessControlService.evaluateBotAccess(newUser.id);
      expect(decisionAfterInvoice.allowed).toBe(false);
      expect(decisionAfterInvoice.accessState).toBe(AccountAccessState.PAYMENT_REQUIRED);

      // Allowed: own payment status / history without Credit Balance button
      await h.bot.handleUpdate(makeCommandUpdate(810555, '/payments'));
      const payButtons = extractButtons(h.sentMessages.at(-1)?.replyMarkup).map((b) => b.text);
      expect(payButtons).not.toContain('Credit Balance');

      // Cross-user payment order lookup strictly denied
      await h.bot.handleUpdate(
        makeCallbackUpdate(810555, buildPaymentOrderStatusCallbackData('ord_paid_user_secret')),
      );
      expect(h.sentMessages.at(-1)?.text).toContain('was not found in your account');

      // Allowed: /help shows payment & activation help (no full unrestricted command list)
      await h.bot.handleUpdate(makeCommandUpdate(810555, '/help'));
      expect(h.sentMessages.at(-1)?.text).toContain('Account Activation');
      expect(h.sentMessages.at(-1)?.text).toContain('you must purchase lifetime access for $500');
    } finally {
      await h.botService.stop();
    }
  });

  it('2, 3 & 17. Direct commands, forged callbacks, conversation flows, and direct service calls CANNOT bypass mandatory payment gate', async () => {
    const h = createPhase8Harness();
    await h.botService.start();

    try {
      const restrictedCommands = [
        '/source',
        '/destinations',
        '/status',
        '/stats',
        '/history',
        '/pause',
        '/resume',
        '/credits',
      ];
      for (const cmd of restrictedCommands) {
        await h.bot.handleUpdate(makeCommandUpdate(810001, cmd));
        expect(h.sentMessages.at(-1)?.text, `command ${cmd} must be blocked`).toContain(
          'you must purchase lifetime access for $500',
        );
      }

      const restrictedCallbacks = [
        buildMenuCallbackData('manage_src'),
        buildMenuCallbackData('connect_src'),
        buildMenuCallbackData('src_replace'),
        buildMenuCallbackData('src_remove'),
        buildMenuCallbackData('src_reverify'),
        buildMenuCallbackData('my_dsts'),
        buildMenuCallbackData('add_dst'),
        buildMenuCallbackData('dist_settings'),
        buildMenuCallbackData('langs'),
        buildMenuCallbackData('status'),
        buildMenuCallbackData('stats'),
        buildMenuCallbackData('history'),
        buildMenuCallbackData('failed'),
        buildMenuCallbackData('pause'),
        buildMenuCallbackData('resume'),
        buildMenuCallbackData('credits'),
        buildMenuCallbackData('credit_history'),
        buildMenuCallbackData('buy_credits'),
        buildCreditPackCallbackData('pack_1000'),
        buildCreditHistoryPageCallbackData(1),
        buildDestinationsPageCallbackData(1),
        buildDestinationsPageCallbackData(2),
        buildLanguageSettingsPageCallbackData(1),
        buildLanguageSettingsPageCallbackData(2),
        buildDestinationCallbackData('view', 'dst_any'),
        buildDestinationCallbackData('view', 'dst_any', 3),
        buildDestinationCallbackData('pause', 'dst_any'),
        buildDestinationCallbackData('resume', 'dst_any'),
        buildDestinationCallbackData('change_language', 'dst_any'),
        buildDestinationCallbackData('recheck', 'dst_any'),
        buildDestinationCallbackData('remove', 'dst_any'),
        buildHistoryPageCallbackData('all', 1),
        buildDeliveryDetailCallbackData('all', 1, 'del_1'),
        buildDeliveryRetryCallbackData('failed', 1, 'del_1'),
      ];
      for (const cb of restrictedCallbacks) {
        await h.bot.handleUpdate(makeCallbackUpdate(810001, cb));
        expect(h.sentMessages.at(-1)?.text, `callback ${cb} must be blocked`).toContain(
          'you must purchase lifetime access for $500',
        );
      }

      // Even if a malicious or stale conversation session existed, sending channel text or confirm callbacks is blocked!
      await h.sessionStore.set('810001', {
        ownerUserId: 'usr_new',
        ownerTelegramUserId: '810001',
        flowId: 'a1b2c3d4',
        updatedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        step: 'connect_source:awaiting_channel',
        replaceExisting: false,
      });
      await h.bot.handleUpdate(makeTextUpdate(810001, '-1001234567890'));
      expect(h.sentMessages.at(-1)?.text).toContain('you must purchase lifetime access for $500');
      expect(await h.sessionStore.get('810001')).toBeNull();

      await h.sessionStore.set('810001', {
        ownerUserId: 'usr_new',
        ownerTelegramUserId: '810001',
        flowId: 'b1c2d3e4',
        updatedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        step: 'add_destination:awaiting_language',
        verifiedChannel: {
          telegramChannelId: '-1009998887776',
          title: 'Sneaky',
          username: null,
          isPrivate: true,
        },
      });
      await h.bot.handleUpdate(
        makeCallbackUpdate(810001, buildFlowLanguageCallbackData('b1c2d3e4', 'es')),
      );
      expect(h.sentMessages.at(-1)?.text).toContain('you must purchase lifetime access for $500');

      await h.sessionStore.set('810001', {
        ownerUserId: 'usr_new',
        ownerTelegramUserId: '810001',
        flowId: 'c1d2e3f4',
        updatedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        step: 'connect_source:awaiting_confirmation',
        verifiedChannel: {
          telegramChannelId: '-1009998887776',
          title: 'Sneaky',
          username: null,
          isPrivate: true,
        },
        replaceExisting: false,
        previousSourceTitle: null,
      });
      await h.bot.handleUpdate(
        makeCallbackUpdate(810001, buildFlowConfirmCallbackData('c1d2e3f4', 'yes')),
      );
      expect(h.sentMessages.at(-1)?.text).toContain('you must purchase lifetime access for $500');

      // Direct service calls are ALSO blocked by AccessControlService!
      const srcVerify = await h.sourceService.verifyCandidateSource('usr_new', '@somechannel');
      expect(srcVerify.ok).toBe(false);
      if (!srcVerify.ok) {
        expect(srcVerify.reason).toBe('ACCESS_DENIED');
      }
      await expect(
        h.sourceService.connectOrReplaceSource({
          userId: 'usr_new',
          telegramChannelId: '-1001112223334',
          allowReplace: false,
        }),
      ).rejects.toBeInstanceOf(AccessDeniedError);

      const dstVerify = await h.destinationService.verifyCandidateDestination(
        'usr_new',
        '@somedest',
      );
      expect(dstVerify.ok).toBe(false);
      if (!dstVerify.ok) {
        expect(dstVerify.reason).toBe('ACCESS_DENIED');
      }
      await expect(
        h.destinationService.addVerifiedDestination({
          userId: 'usr_new',
          telegramChannelId: '-1005556667778',
          targetLanguage: 'es',
        }),
      ).rejects.toBeInstanceOf(AccessDeniedError);

      await expect(h.reportingService.getDeliveryHistoryPage('usr_new')).rejects.toBeInstanceOf(
        AccessDeniedError,
      );
      await expect(h.reportingService.getUserStatistics('usr_new')).rejects.toBeInstanceOf(
        AccessDeniedError,
      );
      const retryAttempt = await h.reportingService.retryFailedDelivery('usr_new', 'del_any');
      expect(retryAttempt.ok).toBe(false);
      if (!retryAttempt.ok) {
        expect(retryAttempt.reason).toBe('PAYMENT_REQUIRED');
      }
      await expect(h.dashboardService.pauseDistribution('usr_new')).rejects.toBeInstanceOf(
        AccessDeniedError,
      );
      await expect(h.dashboardService.resumeDistribution('usr_new')).rejects.toBeInstanceOf(
        AccessDeniedError,
      );

      // Telegram permission API was NEVER even touched for the unpaid user!
      expect(h.verifySourceChannelAccessSpy).not.toHaveBeenCalled();
      expect(h.verifyDestinationChannelAccessSpy).not.toHaveBeenCalled();
    } finally {
      await h.botService.stop();
    }
  });

  it('7, 8, 9, 10, 11 & 12. Invalid webhook signatures and unpaid statuses never grant access; verified $500 payment unlocks bot features', async () => {
    const h = createPhase8Harness();
    const heleketClient = createHeleketClient({
      merchantId: 'merchant-p8',
      paymentApiKey: HELEKET_API_KEY,
      logger: h.logger,
    });

    // Item 9: Forged webhook signature is rejected
    const forgedBody = JSON.stringify({
      order_id: 'ord_lt_usr_new_1',
      uuid: 'hk_inv_p8_1',
      status: 'paid',
      amount: '500.00',
      currency: 'USD',
      sign: 'deadbeef000000000000000000000000',
    });
    expect(heleketClient.verifyWebhook(forgedBody).ok).toBe(false);

    // Valid signature on pending / fail / cancel keeps user PAYMENT_REQUIRED
    for (const nonPaidStatus of ['check', 'process', 'fail', 'cancel']) {
      const payload = {
        order_id: 'ord_lt_usr_new_1',
        uuid: 'hk_inv_p8_1',
        status: nonPaidStatus,
        amount: '500.00',
        currency: 'USD',
      };
      const sign = computeHeleketSignature(JSON.stringify(payload), HELEKET_API_KEY);
      const verified = heleketClient.verifyWebhook(JSON.stringify({ ...payload, sign }));
      expect(verified.ok).toBe(true);
      if (verified.ok) {
        expect(verified.payload.normalizedStatus).not.toBe('PAID');
      }
      expect((await h.accessControlService.evaluateBotAccess('usr_new')).allowed).toBe(false);
    }

    // Verified $500 payment activates LIFETIME_ACTIVE + 2,000 complimentary credits and unlocks full bot features
    h.snapshots.set(
      'usr_new',
      makeSnapshot('usr_new', '810001', AccountAccessState.LIFETIME_ACTIVE),
    );
    const unlockedDecision = await h.accessControlService.evaluateBotAccess('usr_new');
    expect(unlockedDecision.allowed).toBe(true);
    expect(unlockedDecision.accessState).toBe(AccountAccessState.LIFETIME_ACTIVE);
    expect(unlockedDecision.snapshot.lifetimeBonusCreditsGranted).toBe(2_000);
    expect(unlockedDecision.snapshot.availableCreditBalance).toBe(2_000);

    const srcResult = await h.sourceService.connectOrReplaceSource({
      userId: 'usr_new',
      telegramChannelId: '-1001112223334',
      allowReplace: false,
    });
    expect(srcResult.source.telegramChannelId).toBe('-1001112223334');
  });

  it('13, 14, 15 & 16. Strict access priority: SUSPENDED overrides LIFETIME_ACTIVE and EXEMPT; removing exemption blocks non-paying user immediately while keeping lifetime user active', async () => {
    const h = createPhase8Harness();
    await h.botService.start();

    try {
      // Exempt user can use bot features without payment
      await h.bot.handleUpdate(makeCommandUpdate(810003, '/source'));
      expect(h.sentMessages.at(-1)?.text).toContain('Source Channel Management');

      // Start an active session for exempt user, then revoke exemption -> immediate lock!
      await h.bot.handleUpdate(makeCallbackUpdate(810003, buildMenuCallbackData('connect_src')));
      expect(await h.sessionStore.get('810003')).not.toBeNull();

      await h.entitlementService.revokeExemption({
        targetUserId: 'usr_exempt',
        adminActorId: '810099',
      });

      // Next message in that already-open session is IMMEDIATELY blocked and clears session!
      await h.bot.handleUpdate(makeTextUpdate(810003, '-1001112223334'));
      expect(h.sentMessages.at(-1)?.text).toContain('you must purchase lifetime access for $500');
      expect(await h.sessionStore.get('810003')).toBeNull();

      // Lifetime user granted exemption, then exemption revoked -> retains LIFETIME_ACTIVE & 2,000 credits!
      await h.entitlementService.grantExemption({
        targetUserId: 'usr_paid',
        adminActorId: '810099',
        reason: 'Temporary VIP',
      });
      expect((await h.accessControlService.evaluateBotAccess('usr_paid')).accessState).toBe(
        AccountAccessState.EXEMPT,
      );
      await h.entitlementService.revokeExemption({
        targetUserId: 'usr_paid',
        adminActorId: '810099',
      });
      const afterRevokePaid = await h.accessControlService.evaluateBotAccess('usr_paid');
      expect(afterRevokePaid.allowed).toBe(true);
      expect(afterRevokePaid.accessState).toBe(AccountAccessState.LIFETIME_ACTIVE);
      expect(afterRevokePaid.snapshot.creditBalance).toBe(2_000);

      // Suspension overrides BOTH LIFETIME_ACTIVE and EXEMPT!
      await h.entitlementService.grantExemption({
        targetUserId: 'usr_paid',
        adminActorId: '810099',
        reason: 'Still exempt',
      });
      await h.entitlementService.suspendAccount({
        targetUserId: 'usr_paid',
        adminActorId: '810099',
        reason: 'Policy violation',
      });
      const suspendedDecision = await h.accessControlService.evaluateBotAccess('usr_paid');
      expect(suspendedDecision.allowed).toBe(false);
      expect(suspendedDecision.accessState).toBe(AccountAccessState.SUSPENDED);

      await h.bot.handleUpdate(makeCommandUpdate(810002, '/source'));
      expect(h.sentMessages.at(-1)?.text).toContain('Account Suspended');
      await expect(
        h.sourceService.connectOrReplaceSource({
          userId: 'usr_paid',
          telegramChannelId: '-1001112223334',
          allowReplace: true,
        }),
      ).rejects.toBeInstanceOf(AccessDeniedError);
    } finally {
      await h.botService.stop();
    }
  });

  it('4 & 18. Background pipeline workers reject edited posts and pre-queued deliveries for PAYMENT_REQUIRED / SUSPENDED users without deleting historical records', async () => {
    const h = createPhase8Harness();
    const deliverSpy = vi.fn();
    const markSkippedForUser = vi.fn(() => Promise.resolve());
    const markCancelledForUser = vi.fn(() => Promise.resolve());
    const updateIncomingStatus = vi.fn(() => Promise.resolve());

    const prismaWorkerMock = {
      incomingMessage: {
        findFirst: vi.fn(() =>
          Promise.resolve({
            id: 'im_edit_1',
            userId: 'usr_new',
            sourceId: 'src_1',
            telegramChannelId: '-1001112223334',
            telegramMessageId: '10',
            messageType: IncomingMessageType.TEXT,
            status: IncomingMessageStatus.RECEIVED,
            user: h.usersById.get('usr_new'),
            source: {
              id: 'src_1',
              status: SourceStatus.ACTIVE,
              telegramChannelId: '-1001112223334',
            },
          }),
        ),
      },
    } as unknown as PrismaClient;

    const reposMock = {
      incomingMessages: {
        updateStatusForUser: updateIncomingStatus,
      },
      deliveries: {
        findExecutionContextForUser: vi.fn(() =>
          Promise.resolve({
            delivery: {
              id: 'del_queued_before_revoke',
              userId: 'usr_new',
              incomingMessageId: 'im_1',
              incomingMediaGroupId: null,
              destinationId: 'dst_1',
              translationId: null,
              status: DeliveryStatus.QUEUED,
              telegramDestinationMessageId: null,
              externalSendStartedAt: null,
              attemptCount: 0,
              createdAt: new Date(),
            },
            destination: {
              id: 'dst_1',
              userId: 'usr_new',
              telegramChannelId: '-1005556667778',
              title: 'Dest 1',
              targetLanguage: 'es',
              status: DestinationStatus.ACTIVE,
              botCanPost: true,
            },
            incomingMessage: {
              id: 'im_1',
              userId: 'usr_new',
              messageType: IncomingMessageType.TEXT,
              textContent: 'Queued before revocation',
              caption: null,
              entitiesJson: null,
              mediaGroupId: null,
              mediaFileId: null,
              mediaMetaJson: null,
              telegramChannelId: '-1001112223334',
              telegramMessageId: '10',
              hasMedia: false,
            },
            translation: null,
            preserveFormatting: true,
            userStatus: UserStatus.ACTIVE,
          }),
        ),
        markSkippedForUser,
        markCancelledForUser,
      },
    } as unknown as Repositories;

    const stages = createPipelineStageService({
      prisma: prismaWorkerMock,
      repositories: reposMock,
      logger: h.logger,
      deliveryReceiptStore: {
        save: vi.fn(() => Promise.resolve()),
        get: vi.fn(() => Promise.resolve(null)),
        clear: vi.fn(() => Promise.resolve()),
      },
      entitlementService: h.entitlementService,
      deliveryExecutor: { deliver: deliverSpy },
    });

    // Edited incoming post for PAYMENT_REQUIRED user rejected at Stage 1
    const editResult = await stages.processIncomingPost({
      incomingPostId: 'im_edit_1',
      userId: 'usr_new',
      telegramChatId: '-1001112223334',
      telegramMessageId: '10',
      isEdited: true,
      receivedAt: new Date().toISOString(),
      enqueuedAt: Date.now(),
    });
    expect(editResult.status).toBe('skipped');
    expect(updateIncomingStatus).toHaveBeenCalledWith(
      'im_edit_1',
      'usr_new',
      IncomingMessageStatus.SKIPPED,
      expect.any(Date),
    );

    // Pre-queued delivery rejected at Stage 4 without calling Telegram send and without deleting row!
    const deliveryResult = await stages.executeDelivery(
      {
        deliveryRecordId: 'del_queued_before_revoke',
        userId: 'usr_new',
        incomingPostId: 'im_1',
        destinationChannelId: 'dst_1',
        targetLanguage: 'es',
        enqueuedAt: Date.now(),
      },
      { jobId: 'job_p8_1', attemptsMade: 0, maxAttempts: 5 },
    );
    expect(deliveryResult.status).toBe('skipped');
    expect(deliverSpy).not.toHaveBeenCalled();
    expect(markSkippedForUser).toHaveBeenCalledWith(
      'del_queued_before_revoke',
      'usr_new',
      expect.stringContaining('Lifetime access'),
    );
  });

  it('19. CRITICAL: Password-protected /admin login and full admin controls remain 100% functional even when the admin personal Telegram account is PAYMENT_REQUIRED', async () => {
    const h = createPhase8Harness();
    await h.botService.start();

    try {
      // Confirm admin operator's personal account has NOT paid $500 and is NOT exempt
      const personalAccess = await h.accessControlService.evaluateBotAccess('usr_admin_unpaid');
      expect(personalAccess.allowed).toBe(false);
      expect(personalAccess.accessState).toBe(AccountAccessState.PAYMENT_REQUIRED);

      // Personal user features are still gated for that account
      await h.bot.handleUpdate(makeCommandUpdate(810099, '/source'));
      expect(h.sentMessages.at(-1)?.text).toContain('you must purchase lifetime access for $500');

      // Yet /admin password login works cleanly with NO payment requirement!
      await h.bot.handleUpdate(makeCommandUpdate(810099, '/admin'));
      expect(h.sentMessages.at(-1)?.text).toContain('Administrator Authentication');

      // Wrong password still rejected
      await h.bot.handleUpdate(makeTextUpdate(810099, 'WrongPassword123!'));
      expect(h.sentMessages.at(-1)?.text).toContain('Incorrect administrator password');

      // Unauthenticated user still cannot invoke /exempt_add
      await expect(
        h.adminService.addExemption(
          { telegramUserId: '810001', chatType: 'private' },
          { targetUserId: 'usr_new', reason: 'Self-exempt attempt' },
        ),
      ).rejects.toBeInstanceOf(AdminAuthorizationError);

      // Correct ADMIN_PASSWORD authenticates admin session!
      await h.bot.handleUpdate(makeCommandUpdate(810099, '/admin'));
      await h.bot.handleUpdate(makeTextUpdate(810099, STRONG_ADMIN_PASSWORD));
      expect(h.sentMessages.at(-1)?.text).toContain('Administrator Panel');

      // Admin callbacks (am:home) and full multi-step /exempt_add -> confirm & /exempt_remove -> confirm flows succeed!
      await h.bot.handleUpdate(makeCallbackUpdate(810099, buildAdminMenuCallbackData('home')));
      expect(h.sentMessages.at(-1)?.text).toContain('Administrator Panel');

      // Multi-step admin exemption grant via /exempt_add
      await h.bot.handleUpdate(makeCommandUpdate(810099, '/exempt_add'));
      expect(h.sentMessages.at(-1)?.text).toContain('Add Exemption');
      await h.bot.handleUpdate(makeTextUpdate(810099, '810001'));
      expect(h.sentMessages.at(-1)?.text).toContain('810001');
      await h.bot.handleUpdate(makeTextUpdate(810099, 'Partner onboarding exemption'));
      const confirmAddCb = extractButtons(h.sentMessages.at(-1)?.replyMarkup).find((b) =>
        b.data?.endsWith(':yes'),
      )?.data;
      expect(confirmAddCb).toBeDefined();
      if (!confirmAddCb) throw new Error('Expected admin confirm callback for exempt_add');
      await h.bot.handleUpdate(makeCallbackUpdate(810099, confirmAddCb));
      expect((await h.accessControlService.evaluateBotAccess('usr_new')).accessState).toBe(
        AccountAccessState.EXEMPT,
      );

      // Exempted user can now access /source immediately!
      await h.bot.handleUpdate(makeCommandUpdate(810001, '/source'));
      expect(h.sentMessages.at(-1)?.text).toContain('Source Channel Management');

      // Multi-step admin exemption removal via /exempt_remove -> user immediately returns to PAYMENT_REQUIRED
      await h.bot.handleUpdate(makeCommandUpdate(810099, '/exempt_remove'));
      expect(h.sentMessages.at(-1)?.text).toContain('Remove Exemption');
      await h.bot.handleUpdate(makeTextUpdate(810099, '810001'));
      await h.bot.handleUpdate(makeTextUpdate(810099, 'Ended'));
      const confirmRemoveCb = extractButtons(h.sentMessages.at(-1)?.replyMarkup).find((b) =>
        b.data?.endsWith(':yes'),
      )?.data;
      expect(confirmRemoveCb).toBeDefined();
      if (!confirmRemoveCb) throw new Error('Expected admin confirm callback for exempt_remove');
      await h.bot.handleUpdate(makeCallbackUpdate(810099, confirmRemoveCb));
      expect((await h.accessControlService.evaluateBotAccess('usr_new')).accessState).toBe(
        AccountAccessState.PAYMENT_REQUIRED,
      );

      await h.bot.handleUpdate(makeCommandUpdate(810001, '/source'));
      expect(h.sentMessages.at(-1)?.text).toContain('you must purchase lifetime access for $500');

      // Admin logout succeeds cleanly
      await h.bot.handleUpdate(makeCommandUpdate(810099, '/admin_logout'));
      expect(h.sentMessages.at(-1)?.text).toContain('logged out');
    } finally {
      await h.botService.stop();
    }
  });

  it('20. Phase 10 Audit Regression: dashboardService.getDistributionStatus is backend-gated and per-destination d:resume blocks 0-credit LIFETIME_ACTIVE users while allowing EXEMPT 0-credit users', async () => {
    const h = createPhase8Harness();
    await h.botService.start();

    try {
      // Finding #3: Direct backend invocation of dashboardService.getDistributionStatus rejects PAYMENT_REQUIRED
      await expect(h.dashboardService.getDistributionStatus('usr_new')).rejects.toBeInstanceOf(
        AccessDeniedError,
      );

      // /account for PAYMENT_REQUIRED still renders cleanly without invoking getDistributionStatus
      await h.bot.handleUpdate(makeCommandUpdate(810001, '/account'));
      expect(h.sentMessages.at(-1)?.text).toContain('Account Status: PAYMENT_REQUIRED');

      // Finding #4: Set usr_paid (LIFETIME_ACTIVE) to 0 credits and add a paused destination
      const paidSnap = h.snapshots.get('usr_paid');
      if (!paidSnap) throw new Error('Expected usr_paid snapshot');
      h.snapshots.set('usr_paid', {
        ...paidSnap,
        creditBalance: 0,
        availableCreditBalance: 0,
        complimentaryCreditBalance: 0,
        purchasedCreditBalance: 0,
      });

      const now = new Date();
      h.destinationsByUser.set('usr_paid', [
        {
          id: 'dst_paid_paused',
          userId: 'usr_paid',
          telegramChannelId: '-1007778889991',
          title: 'Paid Paused Dest',
          username: null,
          targetLanguage: 'es',
          status: DestinationStatus.PAUSED,
          botCanPost: true,
          lastVerifiedAt: now,
          createdAt: now,
          updatedAt: now,
        },
      ]);

      const resumeSpy = vi.spyOn(h.destinationService, 'resumeDestination');
      await h.bot.handleUpdate(
        makeCallbackUpdate(810002, buildDestinationCallbackData('resume', 'dst_paid_paused')),
      );
      expect(resumeSpy).not.toHaveBeenCalled();
      const zeroReply = h.sentMessages.at(-1);
      expect(zeroReply?.text).toContain('0 available distribution credits');
      expect(extractButtons(zeroReply?.replyMarkup).some((b) => b.data === 'm:buy_credits')).toBe(
        true,
      );

      // EXEMPT user with 0 credits CAN resume a paused destination cleanly
      const exemptSnap = h.snapshots.get('usr_exempt');
      if (!exemptSnap) throw new Error('Expected usr_exempt snapshot');
      h.snapshots.set('usr_exempt', {
        ...exemptSnap,
        creditBalance: 0,
        availableCreditBalance: 0,
      });
      h.destinationsByUser.set('usr_exempt', [
        {
          id: 'dst_exempt_paused',
          userId: 'usr_exempt',
          telegramChannelId: '-1007778889992',
          title: 'Exempt Paused Dest',
          username: null,
          targetLanguage: 'fr',
          status: DestinationStatus.PAUSED,
          botCanPost: true,
          lastVerifiedAt: now,
          createdAt: now,
          updatedAt: now,
        },
      ]);

      await h.bot.handleUpdate(
        makeCallbackUpdate(810003, buildDestinationCallbackData('resume', 'dst_exempt_paused')),
      );
      expect(resumeSpy).toHaveBeenCalledWith('dst_exempt_paused', 'usr_exempt', '810003');
      expect(h.sentMessages.at(-1)?.text).toContain('has been resumed');
    } finally {
      await h.botService.stop();
    }
  });
});
