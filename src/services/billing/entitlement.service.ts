import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import {
  CREDIT_PACKS,
  DEFAULT_CREDITS_PER_USD,
  MIN_CREDIT_PURCHASE_CENTS,
  MIN_CREDIT_PURCHASE_CREDITS,
  buildCreditPackFromRecord,
  calculateExpectedPriceCents,
  validateCreditPackagePricing,
  type CreditPackDefinition,
} from '../../billing/credit-packs.js';
import {
  AccountAccessState,
  CreditCategory,
  CreditReservationStatus,
  CreditTransactionType,
  DestinationStatus,
  UserStatus,
  type CreditTransaction,
  type PaymentProvider,
  type Prisma,
  type PrismaClient,
  type UserEntitlement,
} from '../../generated/prisma/client.js';
import type { TelegramId } from '../../types/index.js';
import { AppError, NotFoundError } from '../../utils/errors.js';
import { sanitizeErrorForLog } from '../../utils/redact.js';

export const DEFAULT_LIFETIME_PRICE_CENTS = 50_000; // USD 500.00
export const DEFAULT_LIFETIME_CURRENCY = 'USD';
export const DEFAULT_LIFETIME_BONUS_CREDITS = 2_000;
export const DEFAULT_CREDITS_PER_DELIVERY = 1;

const ZERO_CREDIT_NOTIFY_COOLDOWN_MS = 60 * 60 * 1_000; // 1 hour deduplication window (reset immediately upon top-up)

export interface ResolvedBillingConfig {
  readonly lifetimePriceCents: number;
  readonly lifetimeCurrency: string;
  readonly lifetimeBonusCredits: number;
  readonly creditsPerDelivery: number;
  readonly creditsPerUsd: number;
  readonly minCreditPurchaseCredits: number;
  readonly minCreditPurchaseCents: number;
  readonly maxCreditPurchaseCents?: number | null;
}

export interface ExpiringAdminGrantSummary {
  readonly id: string;
  readonly initialCredits: number;
  readonly remainingCredits: number;
  readonly reason: string;
  readonly expiresAt: Date;
  readonly createdAt: Date;
}

export interface AccountEntitlementSnapshot {
  readonly userId: string;
  readonly telegramUserId: TelegramId;
  readonly accessState: AccountAccessState;
  readonly lifetimeActive: boolean;
  readonly lifetimePurchasedAt: Date | null;
  readonly lifetimePaymentOrderId: string | null;
  readonly lifetimePaymentAmountCents: number | null;
  readonly lifetimePaymentCurrency: string | null;
  readonly lifetimePaymentProvider: PaymentProvider | null;
  readonly lifetimeBonusGrantTxId: string | null;
  readonly lifetimeBonusCreditsGranted: number;
  readonly creditBalance: number;
  readonly availableCreditBalance: number;
  readonly reservedCreditBalance: number;
  readonly complimentaryCreditBalance: number;
  readonly adminComplimentaryCreditBalance: number;
  readonly purchasedCreditBalance: number;
  readonly activeExpiringAdminGrants: readonly ExpiringAdminGrantSummary[];
  readonly isExempt: boolean;
  readonly exemptGrantedAt: Date | null;
  readonly exemptReason: string | null;
  readonly isSuspended: boolean;
  readonly suspendedAt: Date | null;
  readonly suspensionReason: string | null;
  readonly flaggedForReview: boolean;
  readonly reviewReason: string | null;
  readonly reviewFlaggedAt: Date | null;
  readonly billingConfig: ResolvedBillingConfig;
}

export type DistributionIneligibilityReason =
  | 'USER_NOT_FOUND'
  | 'ACCOUNT_SUSPENDED'
  | 'PAYMENT_REQUIRED'
  | 'INSUFFICIENT_CREDITS'
  | 'DESTINATION_NOT_OWNED'
  | 'DESTINATION_INACTIVE';

export interface CheckDistributionEligibilityInput {
  readonly userId: string;
  readonly destinationId?: string;
  readonly deliveryId?: string;
  readonly requiredCredits?: number;
}

export type DistributionEligibilityResult =
  | {
      readonly eligible: true;
      readonly accessState: 'LIFETIME_ACTIVE' | 'EXEMPT';
      readonly isExempt: boolean;
      readonly hasExistingReservation?: boolean;
      readonly creditBalance: number;
      readonly availableCreditBalance: number;
      readonly requiredCredits: number;
    }
  | {
      readonly eligible: false;
      readonly accessState: AccountAccessState;
      readonly reason: DistributionIneligibilityReason;
      readonly userMessage: string;
      readonly creditBalance: number;
      readonly availableCreditBalance: number;
      readonly requiredCredits: number;
    };

export interface ReserveDeliveryCreditInput {
  readonly userId: string;
  readonly deliveryId: string;
  readonly credits?: number;
  readonly tx?: Prisma.TransactionClient;
}

export type ReserveDeliveryCreditResult =
  | {
      readonly ok: true;
      readonly exempted: boolean;
      readonly alreadyReserved: boolean;
      readonly alreadyCaptured: boolean;
      readonly reservedCredits: number;
      readonly remainingBalance: number;
      readonly availableBalance: number;
    }
  | {
      readonly ok: false;
      readonly reason: 'ACCOUNT_SUSPENDED' | 'PAYMENT_REQUIRED' | 'INSUFFICIENT_CREDITS';
      readonly userMessage: string;
      readonly remainingBalance: number;
      readonly availableBalance: number;
    };

export interface ReserveBatchDeliveryCreditsInput {
  readonly userId: string;
  readonly deliveryIds: readonly string[];
  readonly creditsPerDelivery?: number;
  readonly tx?: Prisma.TransactionClient;
}

export type ReserveBatchDeliveryCreditsResult =
  | {
      readonly ok: true;
      readonly exempted: boolean;
      readonly reservedCredits: number;
      readonly newlyReservedCount: number;
      readonly alreadyReservedCount: number;
      readonly remainingBalance: number;
      readonly availableBalance: number;
    }
  | {
      readonly ok: false;
      readonly reason: 'ACCOUNT_SUSPENDED' | 'PAYMENT_REQUIRED' | 'INSUFFICIENT_CREDITS';
      readonly userMessage: string;
      readonly requiredCredits: number;
      readonly remainingBalance: number;
      readonly availableBalance: number;
    };

export interface ReleaseDeliveryCreditReservationInput {
  readonly userId: string;
  readonly deliveryId: string;
  readonly reason?: string;
  readonly notifyUser?: boolean;
}

export interface ReleaseDeliveryCreditReservationResult {
  readonly released: boolean;
  readonly releasedCredits: number;
  readonly remainingBalance: number;
  readonly availableBalance: number;
}

export interface MarkDeliveryReservationUncertainInput {
  readonly userId: string;
  readonly deliveryId: string;
  readonly reason: string;
}

export interface ConsumeDeliveryCreditsInput {
  readonly userId: string;
  readonly deliveryId: string;
  readonly credits?: number;
  readonly description?: string;
}

export type ConsumeDeliveryCreditsResult =
  | {
      readonly ok: true;
      readonly exempted: boolean;
      readonly alreadyDeducted: boolean;
      readonly deductedCredits: number;
      readonly remainingBalance: number;
      readonly availableBalance: number;
      readonly complimentaryRemaining: number;
      readonly adminComplimentaryRemaining: number;
      readonly purchasedRemaining: number;
      readonly deductedFromComplimentary: number;
      readonly deductedFromAdminComplimentary: number;
      readonly deductedFromPurchased: number;
      readonly reachedZeroCredits: boolean;
      readonly transactionId: string | null;
    }
  | {
      readonly ok: false;
      readonly reason: 'ACCOUNT_SUSPENDED' | 'PAYMENT_REQUIRED' | 'INSUFFICIENT_CREDITS';
      readonly userMessage: string;
      readonly remainingBalance: number;
      readonly availableBalance: number;
    };

export interface GrantAdminCreditsInput {
  readonly targetUserId: string;
  readonly adminActorId: string;
  readonly credits: number;
  readonly reason: string;
  readonly expiresAt?: Date | null;
  readonly idempotencyKey?: string;
}

export interface GrantAdminCreditsResult {
  readonly grantId: string;
  readonly transaction: CreditTransaction;
  readonly snapshot: AccountEntitlementSnapshot;
}

export interface RevokeAdminCreditsInput {
  readonly targetUserId: string;
  readonly adminActorId: string;
  readonly credits: number;
  readonly reason: string;
  readonly grantId?: string;
  readonly idempotencyKey?: string;
}

export interface RevokeAdminCreditsResult {
  readonly revokedCredits: number;
  readonly transaction: CreditTransaction;
  readonly snapshot: AccountEntitlementSnapshot;
}

export interface RecordCreditCorrectionInput {
  readonly targetUserId: string;
  readonly adminActorId: string;
  readonly amount: number;
  readonly category: 'LIFETIME_COMPLIMENTARY' | 'ADMIN_COMPLIMENTARY' | 'PURCHASED';
  readonly reason: string;
  readonly paymentOrderId?: string;
  readonly deliveryId?: string;
  readonly idempotencyKey: string;
}

export interface RecordCreditCorrectionResult {
  readonly transaction: CreditTransaction;
  readonly snapshot: AccountEntitlementSnapshot;
}

export interface UpsertCreditPackageInput {
  readonly adminActorId: string;
  readonly code: string;
  readonly name?: string;
  readonly credits: number;
  readonly priceCents: number;
  readonly currency?: string;
  readonly isActive?: boolean;
  readonly displayOrder?: number;
}

export type CreditNotificationTrigger =
  | 'delivery_depleted'
  | 'distribution_blocked'
  | 'insufficient_credits_for_destinations'
  | 'reservation_released';

export interface CreditNotificationEvent {
  readonly userId: string;
  readonly telegramUserId: TelegramId;
  readonly snapshot: AccountEntitlementSnapshot;
  readonly trigger: CreditNotificationTrigger;
  readonly requiredCredits?: number;
  readonly availableCredits?: number;
  readonly activeDestinations?: number;
  readonly releasedCredits?: number;
  readonly deliveryId?: string;
  readonly reason?: string;
}

export type ZeroCreditNotificationEvent = CreditNotificationEvent;

export interface NotifyCreditEventInput {
  readonly userId: string;
  readonly trigger: CreditNotificationTrigger;
  readonly requiredCredits?: number;
  readonly availableCredits?: number;
  readonly activeDestinations?: number;
  readonly releasedCredits?: number;
  readonly deliveryId?: string;
  readonly reason?: string;
}

export interface EntitlementService {
  getBillingConfig(): Promise<ResolvedBillingConfig>;
  isAuthorizedAdmin(adminTelegramUserId: string): boolean;
  getAccountEntitlement(userId: string): Promise<AccountEntitlementSnapshot>;
  checkDistributionEligibility(
    input: CheckDistributionEligibilityInput,
  ): Promise<DistributionEligibilityResult>;
  reserveDeliveryCredit(input: ReserveDeliveryCreditInput): Promise<ReserveDeliveryCreditResult>;
  reserveBatchDeliveryCredits(
    input: ReserveBatchDeliveryCreditsInput,
  ): Promise<ReserveBatchDeliveryCreditsResult>;
  releaseDeliveryCreditReservation(
    input: ReleaseDeliveryCreditReservationInput,
  ): Promise<ReleaseDeliveryCreditReservationResult>;
  markDeliveryReservationUncertain(input: MarkDeliveryReservationUncertainInput): Promise<boolean>;
  consumeDeliveryCredits(input: ConsumeDeliveryCreditsInput): Promise<ConsumeDeliveryCreditsResult>;
  notifyZeroCreditsIfNeeded(
    userId: string,
    trigger?: 'delivery_depleted' | 'distribution_blocked',
  ): Promise<boolean>;
  notifyCreditEventIfNeeded(input: NotifyCreditEventInput): Promise<boolean>;
  expireDueAdminGrantsForUser(userId: string): Promise<number>;
  grantAdminCredits(input: GrantAdminCreditsInput): Promise<GrantAdminCreditsResult>;
  revokeAdminCredits(input: RevokeAdminCreditsInput): Promise<RevokeAdminCreditsResult>;
  recordCreditCorrection(input: RecordCreditCorrectionInput): Promise<RecordCreditCorrectionResult>;
  ensureDefaultCreditPackages(): Promise<readonly CreditPackDefinition[]>;
  listCreditPackages(options?: {
    readonly includeInactive?: boolean;
  }): Promise<readonly CreditPackDefinition[]>;
  upsertCreditPackage(input: UpsertCreditPackageInput): Promise<CreditPackDefinition>;
  setCreditPackageActive(input: {
    readonly adminActorId: string;
    readonly code: string;
    readonly isActive: boolean;
  }): Promise<CreditPackDefinition>;
  setCreditPackageDisplayOrder(input: {
    readonly adminActorId: string;
    readonly code: string;
    readonly displayOrder: number;
  }): Promise<CreditPackDefinition>;
  grantExemption(input: {
    readonly targetUserId: string;
    readonly adminActorId: string;
    readonly reason?: string;
  }): Promise<AccountEntitlementSnapshot>;
  revokeExemption(input: {
    readonly targetUserId: string;
    readonly adminActorId: string;
  }): Promise<AccountEntitlementSnapshot>;
  suspendAccount(input: {
    readonly targetUserId: string;
    readonly adminActorId: string;
    readonly reason?: string;
  }): Promise<AccountEntitlementSnapshot>;
  restoreSuspendedAccount(input: {
    readonly targetUserId: string;
    readonly adminActorId: string;
  }): Promise<AccountEntitlementSnapshot>;
  updateBillingConfig(input: {
    readonly adminActorId: string;
    readonly lifetimePriceCents?: number;
    readonly lifetimeCurrency?: string;
    readonly lifetimeBonusCredits?: number;
    readonly creditsPerDelivery?: number;
    readonly creditsPerUsd?: number;
    readonly maxCreditPurchaseCents?: number | null;
  }): Promise<ResolvedBillingConfig>;
}

export interface CreateEntitlementServiceDeps {
  readonly prisma: PrismaClient;
  readonly logger: Logger;
  readonly defaultBillingConfig?: Partial<ResolvedBillingConfig>;
  readonly adminTelegramUserIds?: readonly string[];
  readonly onZeroCreditsReached?: (event: ZeroCreditNotificationEvent) => Promise<void>;
  readonly onCreditNotification?: (event: CreditNotificationEvent) => Promise<void>;
}

/**
 * Canonical account access state precedence:
 * 1. SUSPENDED (overrides exemption AND lifetime access!)
 * 2. EXEMPT (complimentary full access, no payment or credit deductions)
 * 3. LIFETIME_ACTIVE ($500 one-time payment verified; requires credits for deliveries)
 * 4. PAYMENT_REQUIRED (default — cannot distribute messages)
 */
export function resolveEffectiveAccessState(params: {
  readonly userStatus: UserStatus;
  readonly isSuspended: boolean;
  readonly isExempt: boolean;
  readonly lifetimeActive: boolean;
}): AccountAccessState {
  if (
    params.userStatus === UserStatus.SUSPENDED ||
    params.userStatus === UserStatus.DEACTIVATED ||
    params.isSuspended
  ) {
    return AccountAccessState.SUSPENDED;
  }

  if (params.isExempt) {
    return AccountAccessState.EXEMPT;
  }

  if (params.lifetimeActive) {
    return AccountAccessState.LIFETIME_ACTIVE;
  }

  return AccountAccessState.PAYMENT_REQUIRED;
}

export function buildIneligibilityUserMessage(
  reason: DistributionIneligibilityReason,
  suspensionReason?: string | null,
  creditContext?: {
    readonly requiredCredits?: number;
    readonly availableCredits?: number;
    readonly activeDestinations?: number;
  },
): string {
  switch (reason) {
    case 'ACCOUNT_SUSPENDED':
      return suspensionReason
        ? `Your account is currently suspended (${suspensionReason}). Distribution is disabled until an administrator restores your account.`
        : 'Your account is currently suspended. Distribution is disabled until an administrator restores your account.';
    case 'PAYMENT_REQUIRED':
      return 'Lifetime access is required before distributing messages. Lifetime access costs $500 as a one-time payment and includes 2,000 complimentary distribution credits. Open /account to purchase lifetime access.';
    case 'INSUFFICIENT_CREDITS': {
      const required = creditContext?.requiredCredits;
      const available = creditContext?.availableCredits;
      if (
        typeof required === 'number' &&
        typeof available === 'number' &&
        available > 0 &&
        required > available
      ) {
        const destCount = creditContext?.activeDestinations ?? required;
        return `You have insufficient distribution credits. ${required.toLocaleString('en-US')} credits are required for your ${destCount.toLocaleString('en-US')} active destination${destCount === 1 ? '' : 's'}, but only ${available.toLocaleString('en-US')} credit${available === 1 ? '' : 's'} are available. Your messages cannot be delivered until you purchase additional credits.`;
      }
      return 'You have insufficient distribution credits. Your messages cannot be delivered until you purchase additional credits.';
    }
    case 'DESTINATION_NOT_OWNED':
      return 'That destination channel was not found in your account.';
    case 'DESTINATION_INACTIVE':
      return 'That destination channel is currently inactive or lacks verified posting permissions.';
    case 'USER_NOT_FOUND':
      return 'User account could not be found.';
  }
}

export function createEntitlementService(deps: CreateEntitlementServiceDeps): EntitlementService {
  const { prisma, logger, onZeroCreditsReached, onCreditNotification } = deps;
  const effectiveCreditNotifier = onCreditNotification ?? onZeroCreditsReached;
  const fallbackConfig: ResolvedBillingConfig = {
    lifetimePriceCents:
      deps.defaultBillingConfig?.lifetimePriceCents ?? DEFAULT_LIFETIME_PRICE_CENTS,
    lifetimeCurrency: (
      deps.defaultBillingConfig?.lifetimeCurrency ?? DEFAULT_LIFETIME_CURRENCY
    ).toUpperCase(),
    lifetimeBonusCredits:
      deps.defaultBillingConfig?.lifetimeBonusCredits ?? DEFAULT_LIFETIME_BONUS_CREDITS,
    creditsPerDelivery:
      deps.defaultBillingConfig?.creditsPerDelivery ?? DEFAULT_CREDITS_PER_DELIVERY,
    creditsPerUsd: deps.defaultBillingConfig?.creditsPerUsd ?? DEFAULT_CREDITS_PER_USD,
    minCreditPurchaseCredits: Math.max(
      MIN_CREDIT_PURCHASE_CREDITS,
      deps.defaultBillingConfig?.minCreditPurchaseCredits ?? MIN_CREDIT_PURCHASE_CREDITS,
    ),
    minCreditPurchaseCents: Math.max(
      MIN_CREDIT_PURCHASE_CENTS,
      deps.defaultBillingConfig?.minCreditPurchaseCents ?? MIN_CREDIT_PURCHASE_CENTS,
    ),
    maxCreditPurchaseCents: deps.defaultBillingConfig?.maxCreditPurchaseCents ?? null,
  };
  const authorizedAdmins = new Set((deps.adminTelegramUserIds ?? []).map((id) => id.trim()));

  const assertAdminAuthorized = (adminActorId: string): void => {
    const normalized = adminActorId.trim();
    if (!normalized) {
      throw new AppError('Administrator identity is required', 'ADMIN_UNAUTHORIZED');
    }
    if (authorizedAdmins.size > 0 && !authorizedAdmins.has(normalized)) {
      logger.warn(
        { component: 'entitlement-service', adminActorId: normalized },
        'Rejected unauthorized administrative billing operation',
      );
      throw new AppError(
        'You are not authorized to perform this administrative billing action.',
        'ADMIN_UNAUTHORIZED',
      );
    }
  };

  const getBillingConfig = async (
    dbClient: PrismaClient | Prisma.TransactionClient = prisma,
  ): Promise<ResolvedBillingConfig> => {
    const stored = await dbClient.billingConfig.findUnique({ where: { id: 'default' } });
    if (!stored) {
      return fallbackConfig;
    }
    return {
      lifetimePriceCents: stored.lifetimePriceCents,
      lifetimeCurrency: stored.lifetimeCurrency.toUpperCase(),
      lifetimeBonusCredits: stored.lifetimeBonusCredits,
      creditsPerDelivery: stored.creditsPerDelivery,
      creditsPerUsd: stored.creditsPerUsd,
      minCreditPurchaseCredits: Math.max(
        MIN_CREDIT_PURCHASE_CREDITS,
        stored.minCreditPurchaseCredits,
      ),
      minCreditPurchaseCents: Math.max(MIN_CREDIT_PURCHASE_CENTS, stored.minCreditPurchaseCents),
      maxCreditPurchaseCents: stored.maxCreditPurchaseCents ?? null,
    };
  };

  /**
   * Expires any due AdminCreditGrant rows for `userId` inside an active transaction where
   * `user_entitlements` is already locked `FOR UPDATE`. Every expired grant writes an explicit
   * `ADMIN_REVOCATION` ledger transaction so no balance is ever reduced silently.
   */
  const expireDueAdminGrantsInTx = async (
    tx: Prisma.TransactionClient,
    userId: string,
    entitlement: UserEntitlement,
    now: Date,
  ): Promise<{ readonly entitlement: UserEntitlement; readonly expiredTotal: number }> => {
    const dueGrants = await tx.adminCreditGrant.findMany({
      where: {
        userId,
        remainingCredits: { gt: 0 },
        expiredAt: null,
        revokedAt: null,
        expiresAt: { lte: now },
      },
      orderBy: [{ expiresAt: 'asc' }, { createdAt: 'asc' }],
    });

    if (dueGrants.length === 0) {
      return { entitlement, expiredTotal: 0 };
    }

    let runningAdmin = entitlement.adminComplimentaryCreditBalance;
    let runningTotal = entitlement.creditBalance;
    let expiredTotal = 0;

    for (const grant of dueGrants) {
      const expireAmount = Math.min(grant.remainingCredits, runningAdmin, runningTotal);
      await tx.adminCreditGrant.update({
        where: { id: grant.id },
        data: {
          remainingCredits: 0,
          expiredAt: now,
        },
      });

      if (expireAmount <= 0) {
        continue;
      }

      runningAdmin -= expireAmount;
      runningTotal -= expireAmount;
      expiredTotal += expireAmount;

      const expiryKey = `admin-grant-expired:${grant.id}`;
      const existingTx = await tx.creditTransaction.findUnique({
        where: { idempotencyKey: expiryKey },
      });
      if (!existingTx) {
        await tx.creditTransaction.create({
          data: {
            userId,
            type: CreditTransactionType.ADMIN_REVOCATION,
            category: CreditCategory.ADMIN_COMPLIMENTARY,
            amount: -expireAmount,
            balanceAfter: runningTotal,
            complimentaryBalanceAfter: entitlement.complimentaryCreditBalance,
            adminComplimentaryBalanceAfter: runningAdmin,
            purchasedBalanceAfter: entitlement.purchasedCreditBalance,
            idempotencyKey: expiryKey,
            adminCreditGrantId: grant.id,
            expiresAt: grant.expiresAt,
            description: `Administrative complimentary grant expired (${grant.reason})`,
            metadataJson: {
              reason: 'EXPIRED',
              grantId: grant.id,
              expiredAt: now.toISOString(),
              originalExpiresAt: grant.expiresAt?.toISOString() ?? null,
            },
          },
        });
      }
    }

    if (expiredTotal === 0) {
      return { entitlement, expiredTotal: 0 };
    }

    const updated = await tx.userEntitlement.update({
      where: { userId },
      data: {
        creditBalance: runningTotal,
        adminComplimentaryCreditBalance: runningAdmin,
      },
    });

    return { entitlement: updated, expiredTotal };
  };

  const expireDueAdminGrantsForUser = async (userId: string): Promise<number> => {
    const now = new Date();
    const dueCount = await prisma.adminCreditGrant.count({
      where: {
        userId,
        remainingCredits: { gt: 0 },
        expiredAt: null,
        revokedAt: null,
        expiresAt: { lte: now },
      },
    });

    if (dueCount === 0) {
      return 0;
    }

    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM user_entitlements WHERE user_id = ${userId} FOR UPDATE
      `;
      const entitlement = await tx.userEntitlement.findUnique({ where: { userId } });
      if (!entitlement) {
        return 0;
      }
      const result = await expireDueAdminGrantsInTx(tx, userId, entitlement, now);
      return result.expiredTotal;
    });
  };

  const toSnapshot = (
    user: { readonly id: string; readonly telegramUserId: string; readonly status: UserStatus },
    entitlement: UserEntitlement | null,
    billingConfig: ResolvedBillingConfig,
    activeExpiringAdminGrants: readonly ExpiringAdminGrantSummary[],
  ): AccountEntitlementSnapshot => {
    const isSuspended =
      user.status === UserStatus.SUSPENDED ||
      user.status === UserStatus.DEACTIVATED ||
      Boolean(entitlement?.isSuspended);
    const isExempt = Boolean(entitlement?.isExempt);
    const lifetimeActive = Boolean(entitlement?.lifetimeActive);
    const accessState = resolveEffectiveAccessState({
      userStatus: user.status,
      isSuspended,
      isExempt,
      lifetimeActive,
    });
    const creditBalance = entitlement?.creditBalance ?? 0;
    const reservedCreditBalance = entitlement?.reservedCreditBalance ?? 0;
    const availableCreditBalance = Math.max(0, creditBalance - reservedCreditBalance);

    return {
      userId: user.id,
      telegramUserId: user.telegramUserId,
      accessState,
      lifetimeActive,
      lifetimePurchasedAt: entitlement?.lifetimePurchasedAt ?? null,
      lifetimePaymentOrderId: entitlement?.lifetimePaymentOrderId ?? null,
      lifetimePaymentAmountCents: entitlement?.lifetimePaymentAmountCents ?? null,
      lifetimePaymentCurrency: entitlement?.lifetimePaymentCurrency ?? null,
      lifetimePaymentProvider: entitlement?.lifetimePaymentProvider ?? null,
      lifetimeBonusGrantTxId: entitlement?.lifetimeBonusGrantTxId ?? null,
      lifetimeBonusCreditsGranted: entitlement?.lifetimeBonusCreditsGranted ?? 0,
      creditBalance,
      availableCreditBalance,
      reservedCreditBalance,
      complimentaryCreditBalance: entitlement?.complimentaryCreditBalance ?? 0,
      adminComplimentaryCreditBalance: entitlement?.adminComplimentaryCreditBalance ?? 0,
      purchasedCreditBalance: entitlement?.purchasedCreditBalance ?? 0,
      activeExpiringAdminGrants,
      isExempt,
      exemptGrantedAt: entitlement?.exemptGrantedAt ?? null,
      exemptReason: entitlement?.exemptReason ?? null,
      isSuspended,
      suspendedAt: entitlement?.suspendedAt ?? null,
      suspensionReason: entitlement?.suspensionReason ?? null,
      flaggedForReview: Boolean(entitlement?.flaggedForReview),
      reviewReason: entitlement?.reviewReason ?? null,
      reviewFlaggedAt: entitlement?.reviewFlaggedAt ?? null,
      billingConfig,
    };
  };

  const getAccountEntitlement = async (userId: string): Promise<AccountEntitlementSnapshot> => {
    await expireDueAdminGrantsForUser(userId);
    const now = new Date();
    const [user, billingConfig, expiringGrants] = await Promise.all([
      prisma.user.findUnique({
        where: { id: userId },
        include: { entitlement: true },
      }),
      getBillingConfig(),
      prisma.adminCreditGrant.findMany({
        where: {
          userId,
          remainingCredits: { gt: 0 },
          expiredAt: null,
          revokedAt: null,
          expiresAt: { gt: now },
        },
        orderBy: [{ expiresAt: 'asc' }, { createdAt: 'asc' }],
      }),
    ]);

    if (!user) {
      throw new NotFoundError('User account not found', 'USER_NOT_FOUND');
    }

    const grantSummaries: ExpiringAdminGrantSummary[] = expiringGrants
      .filter((grant): grant is typeof grant & { expiresAt: Date } => grant.expiresAt !== null)
      .map((grant) => ({
        id: grant.id,
        initialCredits: grant.initialCredits,
        remainingCredits: grant.remainingCredits,
        reason: grant.reason,
        expiresAt: grant.expiresAt,
        createdAt: grant.createdAt,
      }));

    return toSnapshot(user, user.entitlement, billingConfig, grantSummaries);
  };

  const notifyCreditEventIfNeeded = async (input: NotifyCreditEventInput): Promise<boolean> => {
    if (!effectiveCreditNotifier) {
      return false;
    }

    const now = new Date();
    const alertKey =
      input.trigger === 'reservation_released'
        ? `reservation_released:${input.deliveryId ?? 'unknown'}`
        : input.trigger === 'insufficient_credits_for_destinations'
          ? `insufficient:${input.requiredCredits ?? 0}:${input.availableCredits ?? 0}`
          : 'zero_credits';

    const shouldNotify = await prisma.$transaction(async (tx) => {
      const user = await tx.user.findUnique({ where: { id: input.userId } });
      if (!user || user.status !== UserStatus.ACTIVE) {
        return false;
      }

      await tx.$queryRaw`
        SELECT id FROM user_entitlements WHERE user_id = ${input.userId} FOR UPDATE
      `;
      const entitlement = await tx.userEntitlement.findUnique({ where: { userId: input.userId } });
      if (!entitlement) {
        return false;
      }

      const effectiveState = resolveEffectiveAccessState({
        userStatus: user.status,
        isSuspended: entitlement.isSuspended,
        isExempt: entitlement.isExempt,
        lifetimeActive: entitlement.lifetimeActive,
      });

      if (effectiveState !== AccountAccessState.LIFETIME_ACTIVE) {
        return false;
      }

      const available = Math.max(0, entitlement.creditBalance - entitlement.reservedCreditBalance);
      if (
        (input.trigger === 'delivery_depleted' || input.trigger === 'distribution_blocked') &&
        available > 0
      ) {
        return false;
      }

      if (
        input.trigger === 'insufficient_credits_for_destinations' &&
        input.requiredCredits !== undefined &&
        available >= input.requiredCredits
      ) {
        return false;
      }

      if (
        (input.trigger === 'delivery_depleted' || input.trigger === 'distribution_blocked') &&
        entitlement.zeroCreditNotifiedAt &&
        now.getTime() - entitlement.zeroCreditNotifiedAt.getTime() < ZERO_CREDIT_NOTIFY_COOLDOWN_MS
      ) {
        return false;
      }

      if (
        entitlement.lastCreditAlertKey === alertKey &&
        entitlement.lastCreditAlertAt &&
        now.getTime() - entitlement.lastCreditAlertAt.getTime() < ZERO_CREDIT_NOTIFY_COOLDOWN_MS
      ) {
        return false;
      }

      await tx.userEntitlement.update({
        where: { userId: input.userId },
        data: {
          ...(input.trigger === 'delivery_depleted' || input.trigger === 'distribution_blocked'
            ? { zeroCreditNotifiedAt: now }
            : {}),
          lastCreditAlertKey: alertKey,
          lastCreditAlertAt: now,
        },
      });
      return true;
    });

    if (!shouldNotify) {
      return false;
    }

    try {
      const snapshot = await getAccountEntitlement(input.userId);
      await effectiveCreditNotifier({
        userId: input.userId,
        telegramUserId: snapshot.telegramUserId,
        snapshot,
        trigger: input.trigger,
        ...(input.requiredCredits !== undefined ? { requiredCredits: input.requiredCredits } : {}),
        ...(input.availableCredits !== undefined
          ? { availableCredits: input.availableCredits }
          : { availableCredits: snapshot.availableCreditBalance }),
        ...(input.activeDestinations !== undefined
          ? { activeDestinations: input.activeDestinations }
          : {}),
        ...(input.releasedCredits !== undefined ? { releasedCredits: input.releasedCredits } : {}),
        ...(input.deliveryId !== undefined ? { deliveryId: input.deliveryId } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      });
      return true;
    } catch (error) {
      logger.warn(
        {
          component: 'entitlement-service',
          userId: input.userId,
          trigger: input.trigger,
          err: sanitizeErrorForLog(error),
        },
        'Failed to deliver credit notification to user',
      );
      return false;
    }
  };

  const notifyZeroCreditsIfNeeded = async (
    userId: string,
    trigger: 'delivery_depleted' | 'distribution_blocked' = 'distribution_blocked',
  ): Promise<boolean> => {
    return notifyCreditEventIfNeeded({ userId, trigger });
  };

  const ensureDefaultCreditPackages = async (): Promise<readonly CreditPackDefinition[]> => {
    const existingCount = await prisma.creditPackage.count();
    if (existingCount === 0) {
      const config = await getBillingConfig();
      await prisma.creditPackage.createMany({
        data: CREDIT_PACKS.map((pack) => {
          const expectedCents =
            calculateExpectedPriceCents(pack.credits, config.creditsPerUsd) ?? pack.amountCents;
          return {
            code: pack.id,
            name: pack.name,
            credits: pack.credits,
            priceCents: expectedCents,
            currency: pack.currency,
            isActive: pack.isActive,
            displayOrder: pack.displayOrder,
          };
        }),
        skipDuplicates: true,
      });
    }

    const rows = await prisma.creditPackage.findMany({
      where: { isActive: true },
      orderBy: [{ displayOrder: 'asc' }, { credits: 'asc' }],
    });
    return rows.map(buildCreditPackFromRecord);
  };

  const listCreditPackages = async (options?: {
    readonly includeInactive?: boolean;
  }): Promise<readonly CreditPackDefinition[]> => {
    const existingCount = await prisma.creditPackage.count();
    if (existingCount === 0) {
      await ensureDefaultCreditPackages();
    }

    const rows = await prisma.creditPackage.findMany({
      where: options?.includeInactive ? {} : { isActive: true },
      orderBy: [{ displayOrder: 'asc' }, { credits: 'asc' }],
    });
    return rows.map(buildCreditPackFromRecord);
  };

  return {
    getBillingConfig: () => getBillingConfig(),

    isAuthorizedAdmin(adminTelegramUserId: string): boolean {
      const normalized = adminTelegramUserId.trim();
      return authorizedAdmins.size > 0 && authorizedAdmins.has(normalized);
    },

    getAccountEntitlement,
    expireDueAdminGrantsForUser,
    notifyZeroCreditsIfNeeded,
    notifyCreditEventIfNeeded,
    ensureDefaultCreditPackages,
    listCreditPackages,

    async checkDistributionEligibility(
      input: CheckDistributionEligibilityInput,
    ): Promise<DistributionEligibilityResult> {
      await expireDueAdminGrantsForUser(input.userId);
      const [user, billingConfig, destination, existingReservation] = await Promise.all([
        prisma.user.findUnique({
          where: { id: input.userId },
          include: { entitlement: true },
        }),
        getBillingConfig(),
        input.destinationId
          ? prisma.destination.findFirst({
              where: { id: input.destinationId, userId: input.userId },
            })
          : Promise.resolve(undefined),
        input.deliveryId
          ? prisma.creditReservation.findUnique({
              where: { deliveryId: input.deliveryId },
            })
          : Promise.resolve(null),
      ]);

      const requiredCredits = Math.max(
        0,
        input.requiredCredits ?? billingConfig.creditsPerDelivery,
      );

      if (!user) {
        return {
          eligible: false,
          accessState: AccountAccessState.SUSPENDED,
          reason: 'USER_NOT_FOUND',
          userMessage: buildIneligibilityUserMessage('USER_NOT_FOUND'),
          creditBalance: 0,
          availableCreditBalance: 0,
          requiredCredits,
        };
      }

      const snapshot = toSnapshot(user, user.entitlement, billingConfig, []);

      // 1. Suspension overrides EVERYTHING (exemption and lifetime access).
      if (snapshot.accessState === AccountAccessState.SUSPENDED) {
        return {
          eligible: false,
          accessState: AccountAccessState.SUSPENDED,
          reason: 'ACCOUNT_SUSPENDED',
          userMessage: buildIneligibilityUserMessage(
            'ACCOUNT_SUSPENDED',
            snapshot.suspensionReason,
          ),
          creditBalance: snapshot.creditBalance,
          availableCreditBalance: snapshot.availableCreditBalance,
          requiredCredits,
        };
      }

      // 2. Must have either LIFETIME_ACTIVE or EXEMPT.
      if (snapshot.accessState === AccountAccessState.PAYMENT_REQUIRED) {
        return {
          eligible: false,
          accessState: AccountAccessState.PAYMENT_REQUIRED,
          reason: 'PAYMENT_REQUIRED',
          userMessage: buildIneligibilityUserMessage('PAYMENT_REQUIRED'),
          creditBalance: snapshot.creditBalance,
          availableCreditBalance: snapshot.availableCreditBalance,
          requiredCredits,
        };
      }

      // 3. Verify destination ownership and active status when destinationId is provided.
      if (input.destinationId !== undefined) {
        if (!destination) {
          return {
            eligible: false,
            accessState: snapshot.accessState,
            reason: 'DESTINATION_NOT_OWNED',
            userMessage: buildIneligibilityUserMessage('DESTINATION_NOT_OWNED'),
            creditBalance: snapshot.creditBalance,
            availableCreditBalance: snapshot.availableCreditBalance,
            requiredCredits,
          };
        }

        if (destination.status !== DestinationStatus.ACTIVE || !destination.botCanPost) {
          return {
            eligible: false,
            accessState: snapshot.accessState,
            reason: 'DESTINATION_INACTIVE',
            userMessage: buildIneligibilityUserMessage('DESTINATION_INACTIVE'),
            creditBalance: snapshot.creditBalance,
            availableCreditBalance: snapshot.availableCreditBalance,
            requiredCredits,
          };
        }
      }

      // 4. Exempt users distribute without credit deductions and without needing a credit balance.
      if (snapshot.accessState === AccountAccessState.EXEMPT) {
        return {
          eligible: true,
          accessState: 'EXEMPT',
          isExempt: true,
          creditBalance: snapshot.creditBalance,
          availableCreditBalance: snapshot.availableCreditBalance,
          requiredCredits: 0,
        };
      }

      // 4b. A delivery that ALREADY holds a valid HELD/CAPTURED reservation for this user
      // is funded even if the user's remaining unreserved available balance is 0!
      const hasValidExistingReservation =
        existingReservation !== null &&
        existingReservation.userId === input.userId &&
        (existingReservation.status === CreditReservationStatus.HELD ||
          existingReservation.status === CreditReservationStatus.CAPTURED) &&
        existingReservation.amount >= requiredCredits;

      if (hasValidExistingReservation) {
        return {
          eligible: true,
          accessState: 'LIFETIME_ACTIVE',
          isExempt: false,
          hasExistingReservation: true,
          creditBalance: snapshot.creditBalance,
          availableCreditBalance: snapshot.availableCreditBalance,
          requiredCredits,
        };
      }

      // 5. Lifetime users require sufficient available (unreserved, non-expired) credit balance.
      if (snapshot.availableCreditBalance < requiredCredits) {
        return {
          eligible: false,
          accessState: AccountAccessState.LIFETIME_ACTIVE,
          reason: 'INSUFFICIENT_CREDITS',
          userMessage: buildIneligibilityUserMessage('INSUFFICIENT_CREDITS', null, {
            requiredCredits,
            availableCredits: snapshot.availableCreditBalance,
          }),
          creditBalance: snapshot.creditBalance,
          availableCreditBalance: snapshot.availableCreditBalance,
          requiredCredits,
        };
      }

      return {
        eligible: true,
        accessState: 'LIFETIME_ACTIVE',
        isExempt: false,
        creditBalance: snapshot.creditBalance,
        availableCreditBalance: snapshot.availableCreditBalance,
        requiredCredits,
      };
    },

    async reserveDeliveryCredit(
      input: ReserveDeliveryCreditInput,
    ): Promise<ReserveDeliveryCreditResult> {
      const billingConfig = await getBillingConfig(input.tx);
      const creditsToReserve = Math.max(1, input.credits ?? billingConfig.creditsPerDelivery);
      const now = new Date();
      const walletTxOptions = { maxWait: 20_000, timeout: 30_000 } as const;

      const runReserveInTx = async (tx: Prisma.TransactionClient) => {
        interface LockedReserveRow {
          readonly userStatus: UserStatus;
          readonly isSuspended: boolean;
          readonly suspensionReason: string | null;
          readonly isExempt: boolean;
          readonly lifetimeActive: boolean;
          readonly creditBalance: number;
          readonly complimentaryCreditBalance: number;
          readonly adminComplimentaryCreditBalance: number;
          readonly purchasedCreditBalance: number;
          readonly reservedCreditBalance: number;
          readonly existingReservationStatus: CreditReservationStatus | null;
          readonly existingReservationAmount: number | null;
          readonly hasExpiredAdminGrants: boolean;
        }

        // Fast 1-RTT locked lookup for existing entitlement row (99.9%+ hot path)
        let rows = await tx.$queryRaw<LockedReserveRow[]>`
          SELECT
            u.status AS "userStatus",
            ue.is_suspended AS "isSuspended",
            ue.suspension_reason AS "suspensionReason",
            ue.is_exempt AS "isExempt",
            ue.lifetime_active AS "lifetimeActive",
            ue.credit_balance AS "creditBalance",
            ue.complimentary_credit_balance AS "complimentaryCreditBalance",
            ue.admin_complimentary_credit_balance AS "adminComplimentaryCreditBalance",
            ue.purchased_credit_balance AS "purchasedCreditBalance",
            ue.reserved_credit_balance AS "reservedCreditBalance",
            (SELECT cr.status FROM credit_reservations cr WHERE cr.delivery_id = ${input.deliveryId} LIMIT 1) AS "existingReservationStatus",
            (SELECT cr.amount FROM credit_reservations cr WHERE cr.delivery_id = ${input.deliveryId} LIMIT 1) AS "existingReservationAmount",
            EXISTS (
              SELECT 1 FROM admin_credit_grants ag
              WHERE ag.user_id = u.id
                AND ag.remaining_credits > 0
                AND ag.expired_at IS NULL
                AND ag.revoked_at IS NULL
                AND ag.expires_at <= ${now}
            ) AS "hasExpiredAdminGrants"
          FROM users u
          INNER JOIN user_entitlements ue ON ue.user_id = u.id
          WHERE u.id = ${input.userId}
          FOR UPDATE OF ue
        `;

        // Cold path: user exists without a user_entitlements row yet
        if (rows.length === 0) {
          const user = await tx.user.findUnique({ where: { id: input.userId } });
          if (!user) {
            return {
              ok: false as const,
              reason: 'ACCOUNT_SUSPENDED' as const,
              userMessage: buildIneligibilityUserMessage('USER_NOT_FOUND'),
              remainingBalance: 0,
              availableBalance: 0,
            };
          }
          await tx.userEntitlement.upsert({
            where: { userId: input.userId },
            create: {
              userId: input.userId,
              accessState:
                user.status === UserStatus.ACTIVE
                  ? AccountAccessState.PAYMENT_REQUIRED
                  : AccountAccessState.SUSPENDED,
              isSuspended: user.status !== UserStatus.ACTIVE,
            },
            update: {},
          });
          rows = await tx.$queryRaw<LockedReserveRow[]>`
            SELECT
              u.status AS "userStatus",
              ue.is_suspended AS "isSuspended",
              ue.suspension_reason AS "suspensionReason",
              ue.is_exempt AS "isExempt",
              ue.lifetime_active AS "lifetimeActive",
              ue.credit_balance AS "creditBalance",
              ue.complimentary_credit_balance AS "complimentaryCreditBalance",
              ue.admin_complimentary_credit_balance AS "adminComplimentaryCreditBalance",
              ue.purchased_credit_balance AS "purchasedCreditBalance",
              ue.reserved_credit_balance AS "reservedCreditBalance",
              (SELECT cr.status FROM credit_reservations cr WHERE cr.delivery_id = ${input.deliveryId} LIMIT 1) AS "existingReservationStatus",
              (SELECT cr.amount FROM credit_reservations cr WHERE cr.delivery_id = ${input.deliveryId} LIMIT 1) AS "existingReservationAmount",
              false AS "hasExpiredAdminGrants"
            FROM users u
            INNER JOIN user_entitlements ue ON ue.user_id = u.id
            WHERE u.id = ${input.userId}
            FOR UPDATE OF ue
          `;
        }

        const row = rows[0];
        if (!row) {
          return {
            ok: false as const,
            reason: 'PAYMENT_REQUIRED' as const,
            userMessage: buildIneligibilityUserMessage('PAYMENT_REQUIRED'),
            remainingBalance: 0,
            availableBalance: 0,
          };
        }

        let creditBalance = row.creditBalance;
        let complimentaryCreditBalance = row.complimentaryCreditBalance;
        let adminComplimentaryCreditBalance = row.adminComplimentaryCreditBalance;
        let purchasedCreditBalance = row.purchasedCreditBalance;
        const reservedCreditBalance = row.reservedCreditBalance;
        if (row.hasExpiredAdminGrants) {
          const fullEnt = await tx.userEntitlement.findUnique({ where: { userId: input.userId } });
          if (fullEnt) {
            const swept = await expireDueAdminGrantsInTx(tx, input.userId, fullEnt, now);
            creditBalance = swept.entitlement.creditBalance;
            complimentaryCreditBalance = swept.entitlement.complimentaryCreditBalance;
            adminComplimentaryCreditBalance = swept.entitlement.adminComplimentaryCreditBalance;
            purchasedCreditBalance = swept.entitlement.purchasedCreditBalance;
          }
        }

        const effectiveState = resolveEffectiveAccessState({
          userStatus: row.userStatus,
          isSuspended: row.isSuspended,
          isExempt: row.isExempt,
          lifetimeActive: row.lifetimeActive,
        });

        const currentAvailable = Math.max(0, creditBalance - reservedCreditBalance);

        if (effectiveState === AccountAccessState.SUSPENDED) {
          return {
            ok: false as const,
            reason: 'ACCOUNT_SUSPENDED' as const,
            userMessage: buildIneligibilityUserMessage('ACCOUNT_SUSPENDED', row.suspensionReason),
            remainingBalance: creditBalance,
            availableBalance: currentAvailable,
          };
        }

        if (effectiveState === AccountAccessState.EXEMPT) {
          return {
            ok: true as const,
            exempted: true,
            alreadyReserved: false,
            alreadyCaptured: false,
            reservedCredits: 0,
            remainingBalance: creditBalance,
            availableBalance: currentAvailable,
          };
        }

        if (effectiveState !== AccountAccessState.LIFETIME_ACTIVE) {
          return {
            ok: false as const,
            reason: 'PAYMENT_REQUIRED' as const,
            userMessage: buildIneligibilityUserMessage('PAYMENT_REQUIRED'),
            remainingBalance: creditBalance,
            availableBalance: currentAvailable,
          };
        }

        if (row.existingReservationStatus === CreditReservationStatus.CAPTURED) {
          return {
            ok: true as const,
            exempted: false,
            alreadyReserved: true,
            alreadyCaptured: true,
            reservedCredits: 0,
            remainingBalance: creditBalance,
            availableBalance: currentAvailable,
          };
        }
        if (row.existingReservationStatus === CreditReservationStatus.HELD) {
          return {
            ok: true as const,
            exempted: false,
            alreadyReserved: true,
            alreadyCaptured: false,
            reservedCredits: row.existingReservationAmount ?? creditsToReserve,
            remainingBalance: creditBalance,
            availableBalance: currentAvailable,
          };
        }

        if (currentAvailable < creditsToReserve) {
          return {
            ok: false as const,
            reason: 'INSUFFICIENT_CREDITS' as const,
            userMessage: buildIneligibilityUserMessage('INSUFFICIENT_CREDITS', null, {
              requiredCredits: creditsToReserve,
              availableCredits: currentAvailable,
            }),
            remainingBalance: creditBalance,
            availableBalance: currentAvailable,
          };
        }

        const reservationId = `cr_${randomUUID().replaceAll('-', '')}`;
        const ledgerTxId = `ctx_${randomUUID().replaceAll('-', '')}`;
        const reserveIdempotencyKey = `credit-reserve:${input.deliveryId}:${randomUUID().replaceAll('-', '')}`;
        const nextReservedExpected = reservedCreditBalance + creditsToReserve;
        const nextAvailableExpected = Math.max(0, creditBalance - nextReservedExpected);
        const reserveDesc = `Reserved ${creditsToReserve} credit${creditsToReserve === 1 ? '' : 's'} for delivery (${input.deliveryId})`;
        const reserveMetaJson = JSON.stringify({
          reservationId,
          reservedCredits: creditsToReserve,
          reservedBalanceAfter: nextReservedExpected,
          availableBalanceAfter: nextAvailableExpected,
        });

        // Single 1-RTT MVCC-safe atomic CTE: inserts a new HELD reservation (or re-opens a RELEASED one),
        // increments reserved_credit_balance, and records a CREDIT_RESERVATION ledger entry ONLY when acquired!
        const reserveWriteRows = await tx.$queryRaw<
          Array<{
            readonly insertedId: string | null;
            readonly currentStatus: CreditReservationStatus | null;
            readonly currentAmount: number | null;
            readonly reservedBalance: number;
          }>
        >`
          WITH ins_res AS (
            INSERT INTO credit_reservations (
              id, user_id, delivery_id, amount, status, reason, created_at, resolved_at, updated_at
            )
            VALUES (
              ${reservationId},
              ${input.userId},
              ${input.deliveryId},
              ${creditsToReserve},
              'HELD'::"CreditReservationStatus",
              NULL,
              ${now},
              NULL,
              ${now}
            )
            ON CONFLICT (delivery_id) DO UPDATE
            SET user_id = EXCLUDED.user_id,
                amount = EXCLUDED.amount,
                status = 'HELD'::"CreditReservationStatus",
                reason = NULL,
                resolved_at = NULL,
                updated_at = ${now}
            WHERE credit_reservations.status = 'RELEASED'::"CreditReservationStatus"
            RETURNING id, amount
          ),
          upd_ent AS (
            UPDATE user_entitlements
            SET reserved_credit_balance = reserved_credit_balance + r.amount,
                updated_at = ${now}
            FROM ins_res r
            WHERE user_entitlements.user_id = ${input.userId}
            RETURNING user_entitlements.reserved_credit_balance
          ),
          ins_ledger AS (
            INSERT INTO credit_transactions (
              id,
              user_id,
              type,
              category,
              amount,
              balance_after,
              complimentary_balance_after,
              admin_complimentary_balance_after,
              purchased_balance_after,
              idempotency_key,
              payment_order_id,
              delivery_id,
              admin_credit_grant_id,
              expires_at,
              description,
              metadata_json,
              created_at
            )
            SELECT
              ${ledgerTxId},
              ${input.userId},
              'CREDIT_RESERVATION'::"CreditTransactionType",
              'SYSTEM'::"CreditCategory",
              -r.amount,
              ${creditBalance},
              ${complimentaryCreditBalance},
              ${adminComplimentaryCreditBalance},
              ${purchasedCreditBalance},
              ${reserveIdempotencyKey},
              NULL,
              ${input.deliveryId},
              NULL,
              NULL,
              ${reserveDesc},
              ${reserveMetaJson}::jsonb,
              ${now}
            FROM ins_res r
            ON CONFLICT (idempotency_key) DO NOTHING
            RETURNING id
          )
          SELECT
            (SELECT id FROM ins_res LIMIT 1) AS "insertedId",
            (SELECT status FROM credit_reservations WHERE delivery_id = ${input.deliveryId} LIMIT 1) AS "currentStatus",
            (SELECT amount FROM credit_reservations WHERE delivery_id = ${input.deliveryId} LIMIT 1) AS "currentAmount",
            COALESCE((SELECT reserved_credit_balance FROM upd_ent LIMIT 1), ${reservedCreditBalance})::int AS "reservedBalance"
        `;

        const writeRow = reserveWriteRows[0];
        if (!writeRow?.insertedId) {
          const isAlreadyCaptured = writeRow?.currentStatus === CreditReservationStatus.CAPTURED;
          return {
            ok: true as const,
            exempted: false,
            alreadyReserved: true,
            alreadyCaptured: isAlreadyCaptured,
            reservedCredits: isAlreadyCaptured ? 0 : (writeRow?.currentAmount ?? creditsToReserve),
            remainingBalance: creditBalance,
            availableBalance: Math.max(
              0,
              creditBalance - (writeRow?.reservedBalance ?? reservedCreditBalance),
            ),
          };
        }

        return {
          ok: true as const,
          exempted: false,
          alreadyReserved: false,
          alreadyCaptured: false,
          reservedCredits: creditsToReserve,
          remainingBalance: creditBalance,
          availableBalance: Math.max(0, creditBalance - writeRow.reservedBalance),
        };
      };

      const reservationOutcome = input.tx
        ? await runReserveInTx(input.tx)
        : await prisma.$transaction(runReserveInTx, walletTxOptions);

      if (
        !input.tx &&
        !reservationOutcome.ok &&
        reservationOutcome.reason === 'INSUFFICIENT_CREDITS'
      ) {
        await notifyCreditEventIfNeeded({
          userId: input.userId,
          trigger: 'distribution_blocked',
          requiredCredits: creditsToReserve,
          availableCredits: reservationOutcome.availableBalance,
        });
      }

      return reservationOutcome;
    },

    async reserveBatchDeliveryCredits(
      input: ReserveBatchDeliveryCreditsInput,
    ): Promise<ReserveBatchDeliveryCreditsResult> {
      const uniqueDeliveryIds = [...new Set(input.deliveryIds.filter((id) => id.length > 0))];
      const billingConfig = await getBillingConfig(input.tx);
      const perDelivery = Math.max(1, input.creditsPerDelivery ?? billingConfig.creditsPerDelivery);
      const totalRequired = uniqueDeliveryIds.length * perDelivery;
      const now = new Date();
      const walletTxOptions = { maxWait: 20_000, timeout: 30_000 } as const;

      const runBatchInTx = async (tx: Prisma.TransactionClient) => {
        interface LockedBatchRow {
          readonly userStatus: UserStatus;
          readonly isSuspended: boolean;
          readonly suspensionReason: string | null;
          readonly isExempt: boolean;
          readonly lifetimeActive: boolean;
          readonly creditBalance: number;
          readonly complimentaryCreditBalance: number;
          readonly adminComplimentaryCreditBalance: number;
          readonly purchasedCreditBalance: number;
          readonly reservedCreditBalance: number;
          readonly hasExpiredAdminGrants: boolean;
        }

        let rows = await tx.$queryRaw<LockedBatchRow[]>`
          SELECT
            u.status AS "userStatus",
            ue.is_suspended AS "isSuspended",
            ue.suspension_reason AS "suspensionReason",
            ue.is_exempt AS "isExempt",
            ue.lifetime_active AS "lifetimeActive",
            ue.credit_balance AS "creditBalance",
            ue.complimentary_credit_balance AS "complimentaryCreditBalance",
            ue.admin_complimentary_credit_balance AS "adminComplimentaryCreditBalance",
            ue.purchased_credit_balance AS "purchasedCreditBalance",
            ue.reserved_credit_balance AS "reservedCreditBalance",
            EXISTS (
              SELECT 1 FROM admin_credit_grants ag
              WHERE ag.user_id = u.id
                AND ag.remaining_credits > 0
                AND ag.expired_at IS NULL
                AND ag.revoked_at IS NULL
                AND ag.expires_at <= ${now}
            ) AS "hasExpiredAdminGrants"
          FROM users u
          INNER JOIN user_entitlements ue ON ue.user_id = u.id
          WHERE u.id = ${input.userId}
          FOR UPDATE OF ue
        `;

        if (rows.length === 0) {
          const user = await tx.user.findUnique({ where: { id: input.userId } });
          if (!user) {
            return {
              ok: false as const,
              reason: 'ACCOUNT_SUSPENDED' as const,
              userMessage: buildIneligibilityUserMessage('USER_NOT_FOUND'),
              requiredCredits: totalRequired,
              remainingBalance: 0,
              availableBalance: 0,
            };
          }
          await tx.userEntitlement.upsert({
            where: { userId: input.userId },
            create: {
              userId: input.userId,
              accessState:
                user.status === UserStatus.ACTIVE
                  ? AccountAccessState.PAYMENT_REQUIRED
                  : AccountAccessState.SUSPENDED,
              isSuspended: user.status !== UserStatus.ACTIVE,
            },
            update: {},
          });
          rows = await tx.$queryRaw<LockedBatchRow[]>`
            SELECT
              u.status AS "userStatus",
              ue.is_suspended AS "isSuspended",
              ue.suspension_reason AS "suspensionReason",
              ue.is_exempt AS "isExempt",
              ue.lifetime_active AS "lifetimeActive",
              ue.credit_balance AS "creditBalance",
              ue.complimentary_credit_balance AS "complimentaryCreditBalance",
              ue.admin_complimentary_credit_balance AS "adminComplimentaryCreditBalance",
              ue.purchased_credit_balance AS "purchasedCreditBalance",
              ue.reserved_credit_balance AS "reservedCreditBalance",
              false AS "hasExpiredAdminGrants"
            FROM users u
            INNER JOIN user_entitlements ue ON ue.user_id = u.id
            WHERE u.id = ${input.userId}
            FOR UPDATE OF ue
          `;
        }

        const row = rows[0];
        if (!row) {
          return {
            ok: false as const,
            reason: 'PAYMENT_REQUIRED' as const,
            userMessage: buildIneligibilityUserMessage('PAYMENT_REQUIRED'),
            requiredCredits: totalRequired,
            remainingBalance: 0,
            availableBalance: 0,
          };
        }

        let creditBalance = row.creditBalance;
        let complimentaryCreditBalance = row.complimentaryCreditBalance;
        let adminComplimentaryCreditBalance = row.adminComplimentaryCreditBalance;
        let purchasedCreditBalance = row.purchasedCreditBalance;
        const reservedCreditBalance = row.reservedCreditBalance;
        if (row.hasExpiredAdminGrants) {
          const fullEnt = await tx.userEntitlement.findUnique({ where: { userId: input.userId } });
          if (fullEnt) {
            const swept = await expireDueAdminGrantsInTx(tx, input.userId, fullEnt, now);
            creditBalance = swept.entitlement.creditBalance;
            complimentaryCreditBalance = swept.entitlement.complimentaryCreditBalance;
            adminComplimentaryCreditBalance = swept.entitlement.adminComplimentaryCreditBalance;
            purchasedCreditBalance = swept.entitlement.purchasedCreditBalance;
          }
        }

        const effectiveState = resolveEffectiveAccessState({
          userStatus: row.userStatus,
          isSuspended: row.isSuspended,
          isExempt: row.isExempt,
          lifetimeActive: row.lifetimeActive,
        });

        const currentAvailable = Math.max(0, creditBalance - reservedCreditBalance);

        if (effectiveState === AccountAccessState.SUSPENDED) {
          return {
            ok: false as const,
            reason: 'ACCOUNT_SUSPENDED' as const,
            userMessage: buildIneligibilityUserMessage('ACCOUNT_SUSPENDED', row.suspensionReason),
            requiredCredits: totalRequired,
            remainingBalance: creditBalance,
            availableBalance: currentAvailable,
          };
        }

        if (effectiveState === AccountAccessState.EXEMPT) {
          return {
            ok: true as const,
            exempted: true,
            reservedCredits: 0,
            newlyReservedCount: 0,
            alreadyReservedCount: 0,
            remainingBalance: creditBalance,
            availableBalance: currentAvailable,
          };
        }

        if (effectiveState !== AccountAccessState.LIFETIME_ACTIVE) {
          return {
            ok: false as const,
            reason: 'PAYMENT_REQUIRED' as const,
            userMessage: buildIneligibilityUserMessage('PAYMENT_REQUIRED'),
            requiredCredits: totalRequired,
            remainingBalance: creditBalance,
            availableBalance: currentAvailable,
          };
        }

        if (uniqueDeliveryIds.length === 0) {
          return {
            ok: true as const,
            exempted: false,
            reservedCredits: 0,
            newlyReservedCount: 0,
            alreadyReservedCount: 0,
            remainingBalance: creditBalance,
            availableBalance: currentAvailable,
          };
        }

        const existingResRows = await tx.creditReservation.findMany({
          where: { deliveryId: { in: uniqueDeliveryIds } },
          select: { deliveryId: true, status: true },
        });
        const alreadyFunded = new Set(
          existingResRows
            .filter(
              (r) =>
                r.status === CreditReservationStatus.HELD ||
                r.status === CreditReservationStatus.CAPTURED,
            )
            .map((r) => r.deliveryId),
        );
        const toReserveIds = uniqueDeliveryIds.filter((id) => !alreadyFunded.has(id));
        const additionalNeeded = toReserveIds.length * perDelivery;

        if (additionalNeeded === 0) {
          return {
            ok: true as const,
            exempted: false,
            reservedCredits: 0,
            newlyReservedCount: 0,
            alreadyReservedCount: alreadyFunded.size,
            remainingBalance: creditBalance,
            availableBalance: currentAvailable,
          };
        }

        // ALL-OR-NOTHING POLICY (Phase 9 Section 3): never silently start partial distribution!
        if (currentAvailable < additionalNeeded) {
          return {
            ok: false as const,
            reason: 'INSUFFICIENT_CREDITS' as const,
            userMessage: buildIneligibilityUserMessage('INSUFFICIENT_CREDITS', null, {
              requiredCredits: additionalNeeded,
              availableCredits: currentAvailable,
              activeDestinations: uniqueDeliveryIds.length,
            }),
            requiredCredits: additionalNeeded,
            remainingBalance: creditBalance,
            availableBalance: currentAvailable,
          };
        }

        const reservationIds = toReserveIds.map(() => `cr_${randomUUID().replaceAll('-', '')}`);
        const ledgerTxIds = toReserveIds.map(() => `ctx_${randomUUID().replaceAll('-', '')}`);
        const idempotencyKeys = toReserveIds.map(
          (deliveryId) => `credit-reserve:${deliveryId}:${randomUUID().replaceAll('-', '')}`,
        );
        const descriptions = toReserveIds.map(
          (deliveryId) =>
            `Reserved ${perDelivery} credit${perDelivery === 1 ? '' : 's'} for delivery (${deliveryId})`,
        );
        const nextReservedExpected = reservedCreditBalance + additionalNeeded;
        const nextAvailableExpected = Math.max(0, creditBalance - nextReservedExpected);
        const metaJsons = toReserveIds.map((_deliveryId, idx) =>
          JSON.stringify({
            reservationId: reservationIds[idx],
            batchSize: toReserveIds.length,
            reservedCredits: perDelivery,
            reservedBalanceAfter: nextReservedExpected,
            availableBalanceAfter: nextAvailableExpected,
          }),
        );

        const batchWriteRows = await tx.$queryRaw<
          Array<{
            readonly newlyReservedCount: number;
            readonly reservedDelta: number;
            readonly reservedBalance: number;
          }>
        >`
          WITH req AS (
            SELECT *
            FROM UNNEST(
              ${reservationIds}::text[],
              ${toReserveIds}::text[],
              ${ledgerTxIds}::text[],
              ${idempotencyKeys}::text[],
              ${descriptions}::text[],
              ${metaJsons}::text[]
            ) AS r(res_id, delivery_id, tx_id, idem_key, description, meta_json)
          ),
          ins_res AS (
            INSERT INTO credit_reservations (
              id, user_id, delivery_id, amount, status, reason, created_at, resolved_at, updated_at
            )
            SELECT
              r.res_id,
              ${input.userId},
              r.delivery_id,
              ${perDelivery},
              'HELD'::"CreditReservationStatus",
              NULL,
              ${now},
              NULL,
              ${now}
            FROM req r
            ON CONFLICT (delivery_id) DO UPDATE
            SET user_id = EXCLUDED.user_id,
                amount = EXCLUDED.amount,
                status = 'HELD'::"CreditReservationStatus",
                reason = NULL,
                resolved_at = NULL,
                updated_at = ${now}
            WHERE credit_reservations.status = 'RELEASED'::"CreditReservationStatus"
            RETURNING id, delivery_id, amount
          ),
          delta AS (
            SELECT
              COUNT(*)::int AS cnt,
              COALESCE(SUM(amount), 0)::int AS total_amount
            FROM ins_res
          ),
          upd_ent AS (
            UPDATE user_entitlements
            SET reserved_credit_balance = reserved_credit_balance + d.total_amount,
                updated_at = ${now}
            FROM delta d
            WHERE user_entitlements.user_id = ${input.userId}
              AND d.total_amount > 0
            RETURNING user_entitlements.reserved_credit_balance
          ),
          ins_ledger AS (
            INSERT INTO credit_transactions (
              id,
              user_id,
              type,
              category,
              amount,
              balance_after,
              complimentary_balance_after,
              admin_complimentary_balance_after,
              purchased_balance_after,
              idempotency_key,
              payment_order_id,
              delivery_id,
              admin_credit_grant_id,
              expires_at,
              description,
              metadata_json,
              created_at
            )
            SELECT
              r.tx_id,
              ${input.userId},
              'CREDIT_RESERVATION'::"CreditTransactionType",
              'SYSTEM'::"CreditCategory",
              -ir.amount,
              ${creditBalance},
              ${complimentaryCreditBalance},
              ${adminComplimentaryCreditBalance},
              ${purchasedCreditBalance},
              r.idem_key,
              NULL,
              ir.delivery_id,
              NULL,
              NULL,
              r.description,
              r.meta_json::jsonb,
              ${now}
            FROM ins_res ir
            INNER JOIN req r ON r.delivery_id = ir.delivery_id
            ON CONFLICT (idempotency_key) DO NOTHING
            RETURNING id
          )
          SELECT
            (SELECT cnt FROM delta)::int AS "newlyReservedCount",
            (SELECT total_amount FROM delta)::int AS "reservedDelta",
            COALESCE((SELECT reserved_credit_balance FROM upd_ent LIMIT 1), ${reservedCreditBalance})::int AS "reservedBalance"
        `;

        const writeRow = batchWriteRows[0];
        const reservedDelta = writeRow?.reservedDelta ?? 0;
        const nextReserved = writeRow?.reservedBalance ?? reservedCreditBalance;

        return {
          ok: true as const,
          exempted: false,
          reservedCredits: reservedDelta,
          newlyReservedCount: writeRow?.newlyReservedCount ?? 0,
          alreadyReservedCount: alreadyFunded.size,
          remainingBalance: creditBalance,
          availableBalance: Math.max(0, creditBalance - nextReserved),
        };
      };

      const batchOutcome = input.tx
        ? await runBatchInTx(input.tx)
        : await prisma.$transaction(runBatchInTx, walletTxOptions);

      if (!input.tx && !batchOutcome.ok && batchOutcome.reason === 'INSUFFICIENT_CREDITS') {
        await notifyCreditEventIfNeeded({
          userId: input.userId,
          trigger:
            batchOutcome.availableBalance > 0
              ? 'insufficient_credits_for_destinations'
              : 'distribution_blocked',
          requiredCredits: batchOutcome.requiredCredits,
          availableCredits: batchOutcome.availableBalance,
          activeDestinations: uniqueDeliveryIds.length,
        });
      }

      return batchOutcome;
    },

    async markDeliveryReservationUncertain(
      input: MarkDeliveryReservationUncertainInput,
    ): Promise<boolean> {
      const now = new Date();
      const updated = await prisma.creditReservation.updateMany({
        where: {
          deliveryId: input.deliveryId,
          userId: input.userId,
          status: CreditReservationStatus.HELD,
        },
        data: {
          reason: input.reason.slice(0, 500),
          updatedAt: now,
        },
      });
      return updated.count > 0;
    },

    async releaseDeliveryCreditReservation(
      input: ReleaseDeliveryCreditReservationInput,
    ): Promise<ReleaseDeliveryCreditReservationResult> {
      const now = new Date();
      const reasonText = input.reason ?? 'Delivery did not succeed; reservation released';
      const ledgerTxId = `ctx_${randomUUID().replaceAll('-', '')}`;
      const releaseIdempotencyKey = `credit-release:${input.deliveryId}:${randomUUID().replaceAll('-', '')}`;
      const releaseDescription = `Released reserved credit for delivery (${input.deliveryId}): ${reasonText}`;

      // Single 1-RTT atomic CTE — locks entitlement row, releases HELD reservation, decrements reserved balance,
      // and writes an immutable CREDIT_RESERVATION_RELEASE ledger transaction!
      const rows = await prisma.$queryRaw<
        Array<{
          readonly releasedCredits: number;
          readonly remainingBalance: number;
          readonly reservedBalance: number;
        }>
      >`
        WITH locked_ent AS (
          SELECT
            user_id,
            credit_balance,
            complimentary_credit_balance,
            admin_complimentary_credit_balance,
            purchased_credit_balance,
            reserved_credit_balance
          FROM user_entitlements
          WHERE user_id = ${input.userId}
          FOR UPDATE
        ),
        released_res AS (
          UPDATE credit_reservations cr
          SET status = 'RELEASED'::"CreditReservationStatus",
              reason = ${reasonText},
              resolved_at = ${now},
              updated_at = ${now}
          FROM locked_ent le
          WHERE cr.delivery_id = ${input.deliveryId}
            AND cr.user_id = le.user_id
            AND cr.status = 'HELD'::"CreditReservationStatus"
          RETURNING cr.id, cr.amount
        ),
        updated_ent AS (
          UPDATE user_entitlements ue
          SET reserved_credit_balance = GREATEST(0, ue.reserved_credit_balance - r.amount),
              zero_credit_notified_at = CASE
                WHEN (ue.credit_balance - GREATEST(0, ue.reserved_credit_balance - r.amount)) > 0
                THEN NULL
                ELSE ue.zero_credit_notified_at
              END,
              updated_at = ${now}
          FROM released_res r
          WHERE ue.user_id = ${input.userId}
          RETURNING
            ue.credit_balance,
            ue.complimentary_credit_balance,
            ue.admin_complimentary_credit_balance,
            ue.purchased_credit_balance,
            ue.reserved_credit_balance
        ),
        ins_ledger AS (
          INSERT INTO credit_transactions (
            id,
            user_id,
            type,
            category,
            amount,
            balance_after,
            complimentary_balance_after,
            admin_complimentary_balance_after,
            purchased_balance_after,
            idempotency_key,
            payment_order_id,
            delivery_id,
            admin_credit_grant_id,
            expires_at,
            description,
            metadata_json,
            created_at
          )
          SELECT
            ${ledgerTxId},
            ${input.userId},
            'CREDIT_RESERVATION_RELEASE'::"CreditTransactionType",
            'SYSTEM'::"CreditCategory",
            r.amount,
            ue.credit_balance,
            ue.complimentary_credit_balance,
            ue.admin_complimentary_credit_balance,
            ue.purchased_credit_balance,
            ${releaseIdempotencyKey},
            NULL,
            ${input.deliveryId},
            NULL,
            NULL,
            ${releaseDescription},
            jsonb_build_object(
              'reservationId', r.id,
              'reason', ${reasonText}::text,
              'releasedCredits', r.amount,
              'reservedBalanceAfter', ue.reserved_credit_balance,
              'availableBalanceAfter', GREATEST(0, ue.credit_balance - ue.reserved_credit_balance)
            ),
            ${now}
          FROM released_res r
          CROSS JOIN updated_ent ue
          ON CONFLICT (idempotency_key) DO NOTHING
          RETURNING id
        )
        SELECT
          COALESCE((SELECT amount FROM released_res LIMIT 1), 0)::int AS "releasedCredits",
          COALESCE(
            (SELECT credit_balance FROM updated_ent LIMIT 1),
            (SELECT credit_balance FROM locked_ent LIMIT 1),
            0
          )::int AS "remainingBalance",
          COALESCE(
            (SELECT reserved_credit_balance FROM updated_ent LIMIT 1),
            (SELECT reserved_credit_balance FROM locked_ent LIMIT 1),
            0
          )::int AS "reservedBalance"
      `;

      const row = rows[0];
      const releasedCredits = row?.releasedCredits ?? 0;
      const remainingBalance = row?.remainingBalance ?? 0;
      const reservedBalance = row?.reservedBalance ?? 0;
      const availableBalance = Math.max(0, remainingBalance - reservedBalance);

      if (releasedCredits > 0 && input.notifyUser !== false) {
        await notifyCreditEventIfNeeded({
          userId: input.userId,
          trigger: 'reservation_released',
          releasedCredits,
          availableCredits: availableBalance,
          deliveryId: input.deliveryId,
          reason: reasonText,
        });
      }

      return {
        released: releasedCredits > 0,
        releasedCredits,
        remainingBalance,
        availableBalance,
      };
    },

    async consumeDeliveryCredits(
      input: ConsumeDeliveryCreditsInput,
    ): Promise<ConsumeDeliveryCreditsResult> {
      const billingConfig = await getBillingConfig();
      const creditsToDeduct = Math.max(1, input.credits ?? billingConfig.creditsPerDelivery);
      const idempotencyKey = `delivery-debit:${input.deliveryId}`;
      const now = new Date();
      const walletTxOptions = { maxWait: 20_000, timeout: 30_000 } as const;

      const outcome = await prisma.$transaction(async (tx) => {
        interface LockedConsumeRow {
          readonly userStatus: UserStatus;
          readonly isSuspended: boolean;
          readonly suspensionReason: string | null;
          readonly isExempt: boolean;
          readonly lifetimeActive: boolean;
          readonly creditBalance: number;
          readonly complimentaryCreditBalance: number;
          readonly adminComplimentaryCreditBalance: number;
          readonly purchasedCreditBalance: number;
          readonly reservedCreditBalance: number;
          readonly existingDebitId: string | null;
          readonly existingReservationId: string | null;
          readonly existingReservationUserId: string | null;
          readonly existingReservationStatus: CreditReservationStatus | null;
          readonly existingReservationAmount: number | null;
          readonly hasExpiredAdminGrants: boolean;
        }

        // Fast 1-RTT locked lookup returning user status, locked entitlement, reservation, idempotency check & expiry flag
        let rows = await tx.$queryRaw<LockedConsumeRow[]>`
          SELECT
            u.status AS "userStatus",
            ue.is_suspended AS "isSuspended",
            ue.suspension_reason AS "suspensionReason",
            ue.is_exempt AS "isExempt",
            ue.lifetime_active AS "lifetimeActive",
            ue.credit_balance AS "creditBalance",
            ue.complimentary_credit_balance AS "complimentaryCreditBalance",
            ue.admin_complimentary_credit_balance AS "adminComplimentaryCreditBalance",
            ue.purchased_credit_balance AS "purchasedCreditBalance",
            ue.reserved_credit_balance AS "reservedCreditBalance",
            (SELECT ct.id FROM credit_transactions ct WHERE ct.idempotency_key = ${idempotencyKey} LIMIT 1) AS "existingDebitId",
            (SELECT cr.id FROM credit_reservations cr WHERE cr.delivery_id = ${input.deliveryId} LIMIT 1) AS "existingReservationId",
            (SELECT cr.user_id FROM credit_reservations cr WHERE cr.delivery_id = ${input.deliveryId} LIMIT 1) AS "existingReservationUserId",
            (SELECT cr.status FROM credit_reservations cr WHERE cr.delivery_id = ${input.deliveryId} LIMIT 1) AS "existingReservationStatus",
            (SELECT cr.amount FROM credit_reservations cr WHERE cr.delivery_id = ${input.deliveryId} LIMIT 1) AS "existingReservationAmount",
            EXISTS (
              SELECT 1 FROM admin_credit_grants ag
              WHERE ag.user_id = u.id
                AND ag.remaining_credits > 0
                AND ag.expired_at IS NULL
                AND ag.revoked_at IS NULL
                AND ag.expires_at <= ${now}
            ) AS "hasExpiredAdminGrants"
          FROM users u
          INNER JOIN user_entitlements ue ON ue.user_id = u.id
          WHERE u.id = ${input.userId}
          FOR UPDATE OF ue
        `;

        if (rows.length === 0) {
          const user = await tx.user.findUnique({ where: { id: input.userId } });
          if (!user) {
            return {
              ok: false as const,
              reason: 'ACCOUNT_SUSPENDED' as const,
              userMessage: buildIneligibilityUserMessage('USER_NOT_FOUND'),
              remainingBalance: 0,
              availableBalance: 0,
            };
          }
          await tx.userEntitlement.upsert({
            where: { userId: input.userId },
            create: {
              userId: input.userId,
              accessState:
                user.status === UserStatus.ACTIVE
                  ? AccountAccessState.PAYMENT_REQUIRED
                  : AccountAccessState.SUSPENDED,
              isSuspended: user.status !== UserStatus.ACTIVE,
            },
            update: {},
          });
          rows = await tx.$queryRaw<LockedConsumeRow[]>`
            SELECT
              u.status AS "userStatus",
              ue.is_suspended AS "isSuspended",
              ue.suspension_reason AS "suspensionReason",
              ue.is_exempt AS "isExempt",
              ue.lifetime_active AS "lifetimeActive",
              ue.credit_balance AS "creditBalance",
              ue.complimentary_credit_balance AS "complimentaryCreditBalance",
              ue.admin_complimentary_credit_balance AS "adminComplimentaryCreditBalance",
              ue.purchased_credit_balance AS "purchasedCreditBalance",
              ue.reserved_credit_balance AS "reservedCreditBalance",
              (SELECT ct.id FROM credit_transactions ct WHERE ct.idempotency_key = ${idempotencyKey} LIMIT 1) AS "existingDebitId",
              (SELECT cr.id FROM credit_reservations cr WHERE cr.delivery_id = ${input.deliveryId} LIMIT 1) AS "existingReservationId",
              (SELECT cr.user_id FROM credit_reservations cr WHERE cr.delivery_id = ${input.deliveryId} LIMIT 1) AS "existingReservationUserId",
              (SELECT cr.status FROM credit_reservations cr WHERE cr.delivery_id = ${input.deliveryId} LIMIT 1) AS "existingReservationStatus",
              (SELECT cr.amount FROM credit_reservations cr WHERE cr.delivery_id = ${input.deliveryId} LIMIT 1) AS "existingReservationAmount",
              false AS "hasExpiredAdminGrants"
            FROM users u
            INNER JOIN user_entitlements ue ON ue.user_id = u.id
            WHERE u.id = ${input.userId}
            FOR UPDATE OF ue
          `;
        }

        const row = rows[0];
        if (!row) {
          return {
            ok: false as const,
            reason: 'PAYMENT_REQUIRED' as const,
            userMessage: buildIneligibilityUserMessage('PAYMENT_REQUIRED'),
            remainingBalance: 0,
            availableBalance: 0,
          };
        }

        let creditBalance = row.creditBalance;
        const complimentaryCreditBalance = row.complimentaryCreditBalance;
        let adminComplimentaryCreditBalance = row.adminComplimentaryCreditBalance;
        const purchasedCreditBalance = row.purchasedCreditBalance;
        const reservedCreditBalance = row.reservedCreditBalance;

        if (row.hasExpiredAdminGrants) {
          const fullEnt = await tx.userEntitlement.findUnique({ where: { userId: input.userId } });
          if (fullEnt) {
            const swept = await expireDueAdminGrantsInTx(tx, input.userId, fullEnt, now);
            creditBalance = swept.entitlement.creditBalance;
            adminComplimentaryCreditBalance = swept.entitlement.adminComplimentaryCreditBalance;
          }
        }

        const effectiveState = resolveEffectiveAccessState({
          userStatus: row.userStatus,
          isSuspended: row.isSuspended,
          isExempt: row.isExempt,
          lifetimeActive: row.lifetimeActive,
        });

        const currentAvailable = Math.max(0, creditBalance - reservedCreditBalance);

        if (effectiveState === AccountAccessState.SUSPENDED) {
          return {
            ok: false as const,
            reason: 'ACCOUNT_SUSPENDED' as const,
            userMessage: buildIneligibilityUserMessage('ACCOUNT_SUSPENDED', row.suspensionReason),
            remainingBalance: creditBalance,
            availableBalance: currentAvailable,
          };
        }

        if (effectiveState === AccountAccessState.EXEMPT) {
          // Exempt users have NO credit deductions and NEVER get negative balances; deliveries still record normally.
          return {
            ok: true as const,
            exempted: true,
            alreadyDeducted: false,
            deductedCredits: 0,
            remainingBalance: creditBalance,
            availableBalance: currentAvailable,
            complimentaryRemaining: complimentaryCreditBalance,
            adminComplimentaryRemaining: adminComplimentaryCreditBalance,
            purchasedRemaining: purchasedCreditBalance,
            deductedFromComplimentary: 0,
            deductedFromAdminComplimentary: 0,
            deductedFromPurchased: 0,
            reachedZeroCredits: false,
            transactionId: null,
          };
        }

        if (effectiveState !== AccountAccessState.LIFETIME_ACTIVE) {
          return {
            ok: false as const,
            reason: 'PAYMENT_REQUIRED' as const,
            userMessage: buildIneligibilityUserMessage('PAYMENT_REQUIRED'),
            remainingBalance: creditBalance,
            availableBalance: currentAvailable,
          };
        }

        const hasHeldReservation =
          row.existingReservationId !== null &&
          row.existingReservationUserId === input.userId &&
          row.existingReservationStatus === CreditReservationStatus.HELD;
        const heldForThisDelivery = hasHeldReservation ? (row.existingReservationAmount ?? 0) : 0;

        // Idempotency guard: never charge the same delivery twice across retries, restarts, or crash reconciliation.
        if (row.existingDebitId) {
          let nextReserved = reservedCreditBalance;
          if (hasHeldReservation && row.existingReservationId) {
            nextReserved = Math.max(0, reservedCreditBalance - heldForThisDelivery);
            await tx.$executeRaw`
              WITH upd_ent AS (
                UPDATE user_entitlements
                SET reserved_credit_balance = ${nextReserved}, updated_at = ${now}
                WHERE user_id = ${input.userId}
              )
              UPDATE credit_reservations
              SET status = 'CAPTURED'::"CreditReservationStatus", resolved_at = ${now}, updated_at = ${now}
              WHERE id = ${row.existingReservationId}
            `;
          }

          return {
            ok: true as const,
            exempted: false,
            alreadyDeducted: true,
            deductedCredits: 0,
            remainingBalance: creditBalance,
            availableBalance: Math.max(0, creditBalance - nextReserved),
            complimentaryRemaining: complimentaryCreditBalance,
            adminComplimentaryRemaining: adminComplimentaryCreditBalance,
            purchasedRemaining: purchasedCreditBalance,
            deductedFromComplimentary: 0,
            deductedFromAdminComplimentary: 0,
            deductedFromPurchased: 0,
            reachedZeroCredits: false,
            transactionId: row.existingDebitId,
          };
        }

        const otherReserved = Math.max(0, reservedCreditBalance - heldForThisDelivery);
        const spendableForThisDelivery = Math.max(0, creditBalance - otherReserved);

        if (spendableForThisDelivery < creditsToDeduct) {
          if (hasHeldReservation && row.existingReservationId) {
            await tx.$executeRaw`
              WITH upd_ent AS (
                UPDATE user_entitlements
                SET reserved_credit_balance = ${otherReserved}, updated_at = ${now}
                WHERE user_id = ${input.userId}
              )
              UPDATE credit_reservations
              SET status = 'RELEASED'::"CreditReservationStatus",
                  reason = 'Insufficient spendable balance at capture time',
                  resolved_at = ${now},
                  updated_at = ${now}
              WHERE id = ${row.existingReservationId}
            `;
          }
          return {
            ok: false as const,
            reason: 'INSUFFICIENT_CREDITS' as const,
            userMessage: buildIneligibilityUserMessage('INSUFFICIENT_CREDITS'),
            remainingBalance: creditBalance,
            availableBalance: Math.max(0, creditBalance - otherReserved),
          };
        }

        // Strict Spending Priority (Phase 3 Section 6):
        // 1. Complimentary lifetime purchase credits
        // 2. Administrative complimentary credits (soonest expiring first, FEFO)
        // 3. Purchased credits (never expire by default)
        let remainingToDeduct = creditsToDeduct;

        const deductedFromComplimentary = Math.min(complimentaryCreditBalance, remainingToDeduct);
        remainingToDeduct -= deductedFromComplimentary;

        let deductedFromAdminComplimentary = 0;
        const adminGrantDeductions: Array<{ readonly grantId: string; readonly deducted: number }> =
          [];

        if (remainingToDeduct > 0 && adminComplimentaryCreditBalance > 0) {
          // Fresh post-lock snapshot idempotency check before mutating AdminCreditGrant rows
          const postLockDebit = await tx.creditTransaction.findUnique({
            where: { idempotencyKey },
            select: { id: true },
          });
          if (postLockDebit) {
            return {
              ok: true as const,
              exempted: false,
              alreadyDeducted: true,
              deductedCredits: 0,
              remainingBalance: creditBalance,
              availableBalance: currentAvailable,
              complimentaryRemaining: complimentaryCreditBalance,
              adminComplimentaryRemaining: adminComplimentaryCreditBalance,
              purchasedRemaining: purchasedCreditBalance,
              deductedFromComplimentary: 0,
              deductedFromAdminComplimentary: 0,
              deductedFromPurchased: 0,
              reachedZeroCredits: false,
              transactionId: postLockDebit.id,
            };
          }

          const activeAdminGrants = await tx.adminCreditGrant.findMany({
            where: {
              userId: input.userId,
              remainingCredits: { gt: 0 },
              expiredAt: null,
              revokedAt: null,
              OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
            },
            orderBy: [{ expiresAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
          });

          for (const grant of activeAdminGrants) {
            if (remainingToDeduct <= 0) {
              break;
            }
            const takeFromGrant = Math.min(grant.remainingCredits, remainingToDeduct);
            if (takeFromGrant <= 0) {
              continue;
            }
            await tx.adminCreditGrant.update({
              where: { id: grant.id },
              data: { remainingCredits: grant.remainingCredits - takeFromGrant },
            });
            deductedFromAdminComplimentary += takeFromGrant;
            remainingToDeduct -= takeFromGrant;
            adminGrantDeductions.push({ grantId: grant.id, deducted: takeFromGrant });
          }

          if (
            remainingToDeduct > 0 &&
            adminComplimentaryCreditBalance > deductedFromAdminComplimentary
          ) {
            const extraAdmin = Math.min(
              adminComplimentaryCreditBalance - deductedFromAdminComplimentary,
              remainingToDeduct,
            );
            deductedFromAdminComplimentary += extraAdmin;
            remainingToDeduct -= extraAdmin;
          }
        }

        const deductedFromPurchased = Math.min(purchasedCreditBalance, remainingToDeduct);
        remainingToDeduct -= deductedFromPurchased;

        if (remainingToDeduct > 0) {
          return {
            ok: false as const,
            reason: 'INSUFFICIENT_CREDITS' as const,
            userMessage: buildIneligibilityUserMessage('INSUFFICIENT_CREDITS'),
            remainingBalance: creditBalance,
            availableBalance: spendableForThisDelivery,
          };
        }

        const nextComplimentary = complimentaryCreditBalance - deductedFromComplimentary;
        const nextAdminComplimentary =
          adminComplimentaryCreditBalance - deductedFromAdminComplimentary;
        const nextPurchased = purchasedCreditBalance - deductedFromPurchased;
        const nextTotal = nextComplimentary + nextAdminComplimentary + nextPurchased;
        const nextReserved = otherReserved;
        const nextAvailable = Math.max(0, nextTotal - nextReserved);

        const bucketsUsed =
          (deductedFromComplimentary > 0 ? 1 : 0) +
          (deductedFromAdminComplimentary > 0 ? 1 : 0) +
          (deductedFromPurchased > 0 ? 1 : 0);
        const debitCategory: CreditCategory =
          bucketsUsed > 1
            ? CreditCategory.MIXED
            : deductedFromComplimentary > 0
              ? CreditCategory.LIFETIME_COMPLIMENTARY
              : deductedFromAdminComplimentary > 0
                ? CreditCategory.ADMIN_COMPLIMENTARY
                : CreditCategory.PURCHASED;

        const txId = `ctx_${randomUUID().replaceAll('-', '')}`;
        const descriptionText =
          input.description ?? `Successful delivery debit (${input.deliveryId})`;
        const metadataJsonStr = JSON.stringify({
          deductedFromComplimentary,
          deductedFromAdminComplimentary,
          deductedFromPurchased,
          ...(adminGrantDeductions.length > 0 ? { adminGrantDeductions } : {}),
        });
        const reservationIdToCapture = hasHeldReservation ? row.existingReservationId : null;

        // Single 1-RTT MVCC-safe atomic CTE: inserts credit_transactions with ON CONFLICT DO NOTHING,
        // and updates user_entitlements + captures credit_reservations ONLY if the ledger insert won!
        // This eliminates READ COMMITTED stale-snapshot races when concurrent workers debit the same deliveryId.
        const debitWriteRows = await tx.$queryRaw<
          Array<{
            readonly insertedTxId: string | null;
            readonly existingTxId: string | null;
          }>
        >`
          WITH ins_tx AS (
            INSERT INTO credit_transactions (
              id,
              user_id,
              type,
              category,
              amount,
              balance_after,
              complimentary_balance_after,
              admin_complimentary_balance_after,
              purchased_balance_after,
              idempotency_key,
              payment_order_id,
              delivery_id,
              admin_credit_grant_id,
              expires_at,
              description,
              metadata_json,
              created_at
            )
            VALUES (
              ${txId},
              ${input.userId},
              'DELIVERY_DEBIT'::"CreditTransactionType",
              ${debitCategory}::"CreditCategory",
              ${-creditsToDeduct},
              ${nextTotal},
              ${nextComplimentary},
              ${nextAdminComplimentary},
              ${nextPurchased},
              ${idempotencyKey},
              NULL,
              ${input.deliveryId},
              NULL,
              NULL,
              ${descriptionText},
              ${metadataJsonStr}::jsonb,
              ${now}
            )
            ON CONFLICT (idempotency_key) DO NOTHING
            RETURNING id
          ),
          upd_ent AS (
            UPDATE user_entitlements
            SET credit_balance = ${nextTotal},
                complimentary_credit_balance = ${nextComplimentary},
                admin_complimentary_credit_balance = ${nextAdminComplimentary},
                purchased_credit_balance = ${nextPurchased},
                reserved_credit_balance = ${nextReserved},
                updated_at = ${now}
            FROM ins_tx
            WHERE user_entitlements.user_id = ${input.userId}
          ),
          upd_res AS (
            UPDATE credit_reservations
            SET status = 'CAPTURED'::"CreditReservationStatus",
                resolved_at = ${now},
                updated_at = ${now}
            FROM ins_tx
            WHERE credit_reservations.id = ${reservationIdToCapture}
          )
          SELECT
            (SELECT id FROM ins_tx LIMIT 1) AS "insertedTxId",
            (SELECT id FROM credit_transactions WHERE idempotency_key = ${idempotencyKey} LIMIT 1) AS "existingTxId"
        `;

        const debitRow = debitWriteRows[0];
        if (!debitRow?.insertedTxId) {
          return {
            ok: true as const,
            exempted: false,
            alreadyDeducted: true,
            deductedCredits: 0,
            remainingBalance: creditBalance,
            availableBalance: currentAvailable,
            complimentaryRemaining: complimentaryCreditBalance,
            adminComplimentaryRemaining: adminComplimentaryCreditBalance,
            purchasedRemaining: purchasedCreditBalance,
            deductedFromComplimentary: 0,
            deductedFromAdminComplimentary: 0,
            deductedFromPurchased: 0,
            reachedZeroCredits: false,
            transactionId: debitRow?.existingTxId ?? null,
          };
        }

        return {
          ok: true as const,
          exempted: false,
          alreadyDeducted: false,
          deductedCredits: creditsToDeduct,
          remainingBalance: nextTotal,
          availableBalance: nextAvailable,
          complimentaryRemaining: nextComplimentary,
          adminComplimentaryRemaining: nextAdminComplimentary,
          purchasedRemaining: nextPurchased,
          deductedFromComplimentary,
          deductedFromAdminComplimentary,
          deductedFromPurchased,
          reachedZeroCredits: nextAvailable === 0,
          transactionId: debitRow.insertedTxId,
        };
      }, walletTxOptions);

      if (outcome.ok && outcome.reachedZeroCredits && !outcome.exempted) {
        await notifyZeroCreditsIfNeeded(input.userId, 'delivery_depleted');
      } else if (!outcome.ok && outcome.reason === 'INSUFFICIENT_CREDITS') {
        await notifyZeroCreditsIfNeeded(input.userId, 'distribution_blocked');
      }

      return outcome;
    },

    async grantAdminCredits(input: GrantAdminCreditsInput): Promise<GrantAdminCreditsResult> {
      assertAdminAuthorized(input.adminActorId);
      if (!Number.isInteger(input.credits) || input.credits <= 0) {
        throw new AppError(
          'Administrative credit grant must be a positive integer',
          'INVALID_AMOUNT',
        );
      }
      const trimmedReason = input.reason.trim();
      if (!trimmedReason) {
        throw new AppError('Administrative credit grant reason is required', 'INVALID_REASON');
      }
      const now = new Date();
      if (input.expiresAt && input.expiresAt.getTime() <= now.getTime()) {
        throw new AppError(
          'Administrative credit grant expiration must be in the future',
          'INVALID_EXPIRATION',
        );
      }

      const idempotencyKey =
        input.idempotencyKey?.trim() || `admin-grant:${input.targetUserId}:${randomUUID()}`;

      const txResult = await prisma.$transaction(async (tx) => {
        const user = await tx.user.findUnique({ where: { id: input.targetUserId } });
        if (!user) {
          throw new NotFoundError('Target user not found', 'USER_NOT_FOUND');
        }

        const existingTx = await tx.creditTransaction.findUnique({
          where: { idempotencyKey },
        });
        if (existingTx) {
          const existingGrant = await tx.adminCreditGrant.findFirst({
            where: { grantTransactionId: existingTx.id },
          });
          return {
            grantId: existingGrant?.id ?? existingTx.adminCreditGrantId ?? existingTx.id,
            transaction: existingTx,
          };
        }

        await tx.userEntitlement.upsert({
          where: { userId: input.targetUserId },
          create: {
            userId: input.targetUserId,
            accessState:
              user.status === UserStatus.ACTIVE
                ? AccountAccessState.PAYMENT_REQUIRED
                : AccountAccessState.SUSPENDED,
            isSuspended: user.status !== UserStatus.ACTIVE,
          },
          update: {},
        });

        await tx.$queryRaw`
          SELECT id FROM user_entitlements WHERE user_id = ${input.targetUserId} FOR UPDATE
        `;

        const rawEntitlement = await tx.userEntitlement.findUnique({
          where: { userId: input.targetUserId },
        });
        if (!rawEntitlement) {
          throw new AppError('Failed to lock UserEntitlement record', 'ENTITLEMENT_LOCK_ERROR');
        }

        const { entitlement } = await expireDueAdminGrantsInTx(
          tx,
          input.targetUserId,
          rawEntitlement,
          now,
        );

        const nextAdmin = entitlement.adminComplimentaryCreditBalance + input.credits;
        const nextTotal =
          entitlement.complimentaryCreditBalance + nextAdmin + entitlement.purchasedCreditBalance;

        const createdGrant = await tx.adminCreditGrant.create({
          data: {
            userId: input.targetUserId,
            initialCredits: input.credits,
            remainingCredits: input.credits,
            grantedBy: input.adminActorId,
            reason: trimmedReason,
            expiresAt: input.expiresAt ?? null,
          },
        });

        const createdTx = await tx.creditTransaction.create({
          data: {
            userId: input.targetUserId,
            type: CreditTransactionType.ADMIN_GRANT,
            category: CreditCategory.ADMIN_COMPLIMENTARY,
            amount: input.credits,
            balanceAfter: nextTotal,
            complimentaryBalanceAfter: entitlement.complimentaryCreditBalance,
            adminComplimentaryBalanceAfter: nextAdmin,
            purchasedBalanceAfter: entitlement.purchasedCreditBalance,
            idempotencyKey,
            adminCreditGrantId: createdGrant.id,
            expiresAt: input.expiresAt ?? null,
            description: input.expiresAt
              ? `Admin complimentary grant (+${input.credits.toLocaleString('en-US')} credits, expires ${input.expiresAt.toISOString()}): ${trimmedReason}`
              : `Admin complimentary grant (+${input.credits.toLocaleString('en-US')} credits): ${trimmedReason}`,
            metadataJson: {
              adminActorId: input.adminActorId,
              grantId: createdGrant.id,
              reason: trimmedReason,
              expiresAt: input.expiresAt?.toISOString() ?? null,
            },
          },
        });

        await tx.adminCreditGrant.update({
          where: { id: createdGrant.id },
          data: { grantTransactionId: createdTx.id },
        });

        await tx.userEntitlement.update({
          where: { userId: input.targetUserId },
          data: {
            creditBalance: nextTotal,
            adminComplimentaryCreditBalance: nextAdmin,
            zeroCreditNotifiedAt: null,
            lastCreditAlertKey: null,
            lastCreditAlertAt: null,
          },
        });

        return { grantId: createdGrant.id, transaction: createdTx };
      });

      const snapshot = await getAccountEntitlement(input.targetUserId);
      logger.info(
        {
          component: 'entitlement-service',
          targetUserId: input.targetUserId,
          adminActorId: input.adminActorId,
          credits: input.credits,
          grantId: txResult.grantId,
          expiresAt: input.expiresAt?.toISOString() ?? null,
        },
        'Granted administrative complimentary credits to user wallet',
      );
      return {
        grantId: txResult.grantId,
        transaction: txResult.transaction,
        snapshot,
      };
    },

    async revokeAdminCredits(input: RevokeAdminCreditsInput): Promise<RevokeAdminCreditsResult> {
      assertAdminAuthorized(input.adminActorId);
      if (!Number.isInteger(input.credits) || input.credits <= 0) {
        throw new AppError('Revocation amount must be a positive integer', 'INVALID_AMOUNT');
      }
      const trimmedReason = input.reason.trim();
      if (!trimmedReason) {
        throw new AppError('Revocation reason is required', 'INVALID_REASON');
      }

      const now = new Date();
      const idempotencyKey =
        input.idempotencyKey?.trim() || `admin-revoke:${input.targetUserId}:${randomUUID()}`;

      const txResult = await prisma.$transaction(async (tx) => {
        const user = await tx.user.findUnique({ where: { id: input.targetUserId } });
        if (!user) {
          throw new NotFoundError('Target user not found', 'USER_NOT_FOUND');
        }

        const existingTx = await tx.creditTransaction.findUnique({ where: { idempotencyKey } });
        if (existingTx) {
          return { revokedCredits: Math.abs(existingTx.amount), transaction: existingTx };
        }

        await tx.$queryRaw`
          SELECT id FROM user_entitlements WHERE user_id = ${input.targetUserId} FOR UPDATE
        `;
        const rawEntitlement = await tx.userEntitlement.findUnique({
          where: { userId: input.targetUserId },
        });
        if (!rawEntitlement) {
          throw new AppError(
            'User has no administrative credits to revoke',
            'INSUFFICIENT_CREDITS',
          );
        }

        const { entitlement } = await expireDueAdminGrantsInTx(
          tx,
          input.targetUserId,
          rawEntitlement,
          now,
        );

        const maxRevocable = Math.min(
          entitlement.adminComplimentaryCreditBalance,
          Math.max(0, entitlement.creditBalance - entitlement.reservedCreditBalance),
        );
        if (maxRevocable <= 0) {
          throw new AppError(
            'No unreserved administrative complimentary credits are available to revoke',
            'INSUFFICIENT_CREDITS',
          );
        }

        const targetRevoke = Math.min(input.credits, maxRevocable);
        const grants = await tx.adminCreditGrant.findMany({
          where: {
            userId: input.targetUserId,
            ...(input.grantId ? { id: input.grantId } : {}),
            remainingCredits: { gt: 0 },
            expiredAt: null,
            revokedAt: null,
          },
          orderBy: [{ expiresAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
        });

        let remainingToRevoke = targetRevoke;
        let revokedTotal = 0;
        const revokedGrantIds: string[] = [];

        for (const grant of grants) {
          if (remainingToRevoke <= 0) {
            break;
          }
          const take = Math.min(grant.remainingCredits, remainingToRevoke);
          if (take <= 0) {
            continue;
          }
          const nextRem = grant.remainingCredits - take;
          await tx.adminCreditGrant.update({
            where: { id: grant.id },
            data: {
              remainingCredits: nextRem,
              ...(nextRem === 0 ? { revokedAt: now, revokedBy: input.adminActorId } : {}),
            },
          });
          revokedTotal += take;
          remainingToRevoke -= take;
          revokedGrantIds.push(grant.id);
        }

        if (revokedTotal <= 0) {
          throw new AppError(
            'Matching administrative credit grant has no remaining balance to revoke',
            'INSUFFICIENT_CREDITS',
          );
        }

        const nextAdmin = entitlement.adminComplimentaryCreditBalance - revokedTotal;
        const nextTotal =
          entitlement.complimentaryCreditBalance + nextAdmin + entitlement.purchasedCreditBalance;

        await tx.userEntitlement.update({
          where: { userId: input.targetUserId },
          data: {
            creditBalance: nextTotal,
            adminComplimentaryCreditBalance: nextAdmin,
          },
        });

        const createdTx = await tx.creditTransaction.create({
          data: {
            userId: input.targetUserId,
            type: CreditTransactionType.ADMIN_REVOCATION,
            category: CreditCategory.ADMIN_COMPLIMENTARY,
            amount: -revokedTotal,
            balanceAfter: nextTotal,
            complimentaryBalanceAfter: entitlement.complimentaryCreditBalance,
            adminComplimentaryBalanceAfter: nextAdmin,
            purchasedBalanceAfter: entitlement.purchasedCreditBalance,
            idempotencyKey,
            adminCreditGrantId: input.grantId ?? revokedGrantIds[0] ?? null,
            description: `Admin credit revocation (-${revokedTotal.toLocaleString('en-US')} credits): ${trimmedReason}`,
            metadataJson: {
              adminActorId: input.adminActorId,
              revokedGrantIds,
              reason: trimmedReason,
            },
          },
        });

        return { revokedCredits: revokedTotal, transaction: createdTx };
      });

      const snapshot = await getAccountEntitlement(input.targetUserId);
      return {
        revokedCredits: txResult.revokedCredits,
        transaction: txResult.transaction,
        snapshot,
      };
    },

    async recordCreditCorrection(
      input: RecordCreditCorrectionInput,
    ): Promise<RecordCreditCorrectionResult> {
      assertAdminAuthorized(input.adminActorId);
      if (!Number.isInteger(input.amount) || input.amount === 0) {
        throw new AppError('Correction amount must be a non-zero integer', 'INVALID_AMOUNT');
      }
      const trimmedReason = input.reason.trim();
      if (!trimmedReason) {
        throw new AppError('Correction reason is required', 'INVALID_REASON');
      }
      const idempotencyKey = input.idempotencyKey.trim();
      if (!idempotencyKey) {
        throw new AppError('Correction idempotencyKey is required', 'INVALID_IDEMPOTENCY_KEY');
      }

      const now = new Date();
      const txRecord = await prisma.$transaction(async (tx) => {
        const user = await tx.user.findUnique({ where: { id: input.targetUserId } });
        if (!user) {
          throw new NotFoundError('Target user not found', 'USER_NOT_FOUND');
        }

        const existingTx = await tx.creditTransaction.findUnique({ where: { idempotencyKey } });
        if (existingTx) {
          return existingTx;
        }

        await tx.userEntitlement.upsert({
          where: { userId: input.targetUserId },
          create: {
            userId: input.targetUserId,
            accessState:
              user.status === UserStatus.ACTIVE
                ? AccountAccessState.PAYMENT_REQUIRED
                : AccountAccessState.SUSPENDED,
            isSuspended: user.status !== UserStatus.ACTIVE,
          },
          update: {},
        });

        await tx.$queryRaw`
          SELECT id FROM user_entitlements WHERE user_id = ${input.targetUserId} FOR UPDATE
        `;
        const rawEntitlement = await tx.userEntitlement.findUnique({
          where: { userId: input.targetUserId },
        });
        if (!rawEntitlement) {
          throw new AppError('Failed to lock UserEntitlement record', 'ENTITLEMENT_LOCK_ERROR');
        }

        const { entitlement } = await expireDueAdminGrantsInTx(
          tx,
          input.targetUserId,
          rawEntitlement,
          now,
        );

        let nextComplimentary = entitlement.complimentaryCreditBalance;
        let nextAdmin = entitlement.adminComplimentaryCreditBalance;
        let nextPurchased = entitlement.purchasedCreditBalance;

        if (input.category === 'LIFETIME_COMPLIMENTARY') {
          nextComplimentary += input.amount;
        } else if (input.category === 'ADMIN_COMPLIMENTARY') {
          nextAdmin += input.amount;
        } else {
          nextPurchased += input.amount;
        }

        const nextTotal = nextComplimentary + nextAdmin + nextPurchased;
        if (
          nextComplimentary < 0 ||
          nextAdmin < 0 ||
          nextPurchased < 0 ||
          nextTotal < entitlement.reservedCreditBalance
        ) {
          throw new AppError(
            'Correction would result in a negative or below-reserved wallet balance',
            'NEGATIVE_BALANCE_FORBIDDEN',
          );
        }

        await tx.userEntitlement.update({
          where: { userId: input.targetUserId },
          data: {
            creditBalance: nextTotal,
            complimentaryCreditBalance: nextComplimentary,
            adminComplimentaryCreditBalance: nextAdmin,
            purchasedCreditBalance: nextPurchased,
            ...(input.amount > 0 ? { zeroCreditNotifiedAt: null } : {}),
          },
        });

        return tx.creditTransaction.create({
          data: {
            userId: input.targetUserId,
            type: CreditTransactionType.REVERSAL_CORRECTION,
            category:
              input.category === 'LIFETIME_COMPLIMENTARY'
                ? CreditCategory.LIFETIME_COMPLIMENTARY
                : input.category === 'ADMIN_COMPLIMENTARY'
                  ? CreditCategory.ADMIN_COMPLIMENTARY
                  : CreditCategory.PURCHASED,
            amount: input.amount,
            balanceAfter: nextTotal,
            complimentaryBalanceAfter: nextComplimentary,
            adminComplimentaryBalanceAfter: nextAdmin,
            purchasedBalanceAfter: nextPurchased,
            idempotencyKey,
            paymentOrderId: input.paymentOrderId ?? null,
            deliveryId: input.deliveryId ?? null,
            description: `Reversal/correction (${input.amount > 0 ? `+${input.amount}` : String(input.amount)} credits): ${trimmedReason}`,
            metadataJson: {
              adminActorId: input.adminActorId,
              category: input.category,
              reason: trimmedReason,
            },
          },
        });
      });

      const snapshot = await getAccountEntitlement(input.targetUserId);
      return { transaction: txRecord, snapshot };
    },

    async upsertCreditPackage(input: UpsertCreditPackageInput): Promise<CreditPackDefinition> {
      assertAdminAuthorized(input.adminActorId);
      const code = input.code.trim().toLowerCase();
      if (!/^[a-z0-9_-]{4,40}$/.test(code)) {
        throw new AppError(
          'Credit package code must be 4-40 lowercase alphanumeric, underscore, or hyphen characters',
          'INVALID_PACKAGE_CODE',
        );
      }

      const config = await getBillingConfig();
      const currency = (input.currency ?? 'USD').trim().toUpperCase();
      const pricingCheck = validateCreditPackagePricing(
        {
          credits: input.credits,
          amountCents: input.priceCents,
          currency,
        },
        config,
      );
      if (!pricingCheck.ok) {
        throw new AppError(pricingCheck.message, pricingCheck.code);
      }

      const name = input.name?.trim() || `${input.credits.toLocaleString('en-US')} Credits`;
      const saved = await prisma.creditPackage.upsert({
        where: { code },
        create: {
          code,
          name,
          credits: input.credits,
          priceCents: input.priceCents,
          currency,
          isActive: input.isActive ?? true,
          displayOrder: input.displayOrder ?? 100,
        },
        update: {
          name,
          credits: input.credits,
          priceCents: input.priceCents,
          currency,
          ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
          ...(input.displayOrder !== undefined ? { displayOrder: input.displayOrder } : {}),
        },
      });

      return buildCreditPackFromRecord(saved);
    },

    async setCreditPackageActive(input: {
      readonly adminActorId: string;
      readonly code: string;
      readonly isActive: boolean;
    }): Promise<CreditPackDefinition> {
      assertAdminAuthorized(input.adminActorId);
      const code = input.code.trim().toLowerCase();
      const existing = await prisma.creditPackage.findUnique({ where: { code } });
      if (!existing) {
        throw new NotFoundError(`Credit package ${code} not found`, 'CREDIT_PACKAGE_NOT_FOUND');
      }

      if (input.isActive) {
        const config = await getBillingConfig();
        const pricingCheck = validateCreditPackagePricing(
          {
            credits: existing.credits,
            amountCents: existing.priceCents,
            currency: existing.currency,
          },
          config,
        );
        if (!pricingCheck.ok) {
          throw new AppError(pricingCheck.message, pricingCheck.code);
        }
      }

      const updated = await prisma.creditPackage.update({
        where: { code },
        data: { isActive: input.isActive },
      });
      return buildCreditPackFromRecord(updated);
    },

    async setCreditPackageDisplayOrder(input: {
      readonly adminActorId: string;
      readonly code: string;
      readonly displayOrder: number;
    }): Promise<CreditPackDefinition> {
      assertAdminAuthorized(input.adminActorId);
      if (!Number.isInteger(input.displayOrder) || input.displayOrder < 0) {
        throw new AppError('displayOrder must be a non-negative integer', 'INVALID_DISPLAY_ORDER');
      }
      const code = input.code.trim().toLowerCase();
      const existing = await prisma.creditPackage.findUnique({ where: { code } });
      if (!existing) {
        throw new NotFoundError(`Credit package ${code} not found`, 'CREDIT_PACKAGE_NOT_FOUND');
      }
      const updated = await prisma.creditPackage.update({
        where: { code },
        data: { displayOrder: input.displayOrder },
      });
      return buildCreditPackFromRecord(updated);
    },

    async grantExemption(input: {
      readonly targetUserId: string;
      readonly adminActorId: string;
      readonly reason?: string;
    }): Promise<AccountEntitlementSnapshot> {
      assertAdminAuthorized(input.adminActorId);
      const now = new Date();

      await prisma.$transaction(async (tx) => {
        const user = await tx.user.findUnique({
          where: { id: input.targetUserId },
          include: { entitlement: true },
        });
        if (!user) {
          throw new NotFoundError('Target user not found', 'USER_NOT_FOUND');
        }

        const isSuspended =
          user.status === UserStatus.SUSPENDED ||
          user.status === UserStatus.DEACTIVATED ||
          Boolean(user.entitlement?.isSuspended);
        const nextState = resolveEffectiveAccessState({
          userStatus: user.status,
          isSuspended,
          isExempt: true,
          lifetimeActive: Boolean(user.entitlement?.lifetimeActive),
        });

        await tx.userEntitlement.upsert({
          where: { userId: input.targetUserId },
          create: {
            userId: input.targetUserId,
            accessState: nextState,
            isExempt: true,
            exemptGrantedAt: now,
            exemptGrantedBy: input.adminActorId,
            exemptReason: input.reason ?? 'Administrator full exemption',
            isSuspended,
          },
          update: {
            accessState: nextState,
            isExempt: true,
            exemptGrantedAt: now,
            exemptGrantedBy: input.adminActorId,
            exemptReason: input.reason ?? 'Administrator full exemption',
          },
        });
      });

      logger.info(
        {
          component: 'entitlement-service',
          targetUserId: input.targetUserId,
          adminActorId: input.adminActorId,
        },
        'Granted full administrative exemption to user account',
      );
      return getAccountEntitlement(input.targetUserId);
    },

    async revokeExemption(input: {
      readonly targetUserId: string;
      readonly adminActorId: string;
    }): Promise<AccountEntitlementSnapshot> {
      assertAdminAuthorized(input.adminActorId);

      await prisma.$transaction(async (tx) => {
        const user = await tx.user.findUnique({
          where: { id: input.targetUserId },
          include: { entitlement: true },
        });
        if (!user) {
          throw new NotFoundError('Target user not found', 'USER_NOT_FOUND');
        }

        const isSuspended =
          user.status === UserStatus.SUSPENDED ||
          user.status === UserStatus.DEACTIVATED ||
          Boolean(user.entitlement?.isSuspended);
        const nextState = resolveEffectiveAccessState({
          userStatus: user.status,
          isSuspended,
          isExempt: false,
          lifetimeActive: Boolean(user.entitlement?.lifetimeActive),
        });

        await tx.userEntitlement.upsert({
          where: { userId: input.targetUserId },
          create: {
            userId: input.targetUserId,
            accessState: nextState,
            isExempt: false,
            isSuspended,
          },
          update: {
            accessState: nextState,
            isExempt: false,
            exemptGrantedAt: null,
            exemptGrantedBy: null,
            exemptReason: null,
          },
        });
      });

      return getAccountEntitlement(input.targetUserId);
    },

    async suspendAccount(input: {
      readonly targetUserId: string;
      readonly adminActorId: string;
      readonly reason?: string;
    }): Promise<AccountEntitlementSnapshot> {
      assertAdminAuthorized(input.adminActorId);
      const now = new Date();

      await prisma.$transaction(async (tx) => {
        const user = await tx.user.findUnique({ where: { id: input.targetUserId } });
        if (!user) {
          throw new NotFoundError('Target user not found', 'USER_NOT_FOUND');
        }

        await tx.user.update({
          where: { id: input.targetUserId },
          data: { status: UserStatus.SUSPENDED },
        });

        await tx.userEntitlement.upsert({
          where: { userId: input.targetUserId },
          create: {
            userId: input.targetUserId,
            accessState: AccountAccessState.SUSPENDED,
            isSuspended: true,
            suspendedAt: now,
            suspendedBy: input.adminActorId,
            suspensionReason: input.reason ?? 'Suspended by administrator',
          },
          update: {
            accessState: AccountAccessState.SUSPENDED,
            isSuspended: true,
            suspendedAt: now,
            suspendedBy: input.adminActorId,
            suspensionReason: input.reason ?? 'Suspended by administrator',
          },
        });
      });

      logger.warn(
        {
          component: 'entitlement-service',
          targetUserId: input.targetUserId,
          adminActorId: input.adminActorId,
        },
        'Suspended user account (overrides exemption and lifetime access)',
      );
      return getAccountEntitlement(input.targetUserId);
    },

    async restoreSuspendedAccount(input: {
      readonly targetUserId: string;
      readonly adminActorId: string;
    }): Promise<AccountEntitlementSnapshot> {
      assertAdminAuthorized(input.adminActorId);

      await prisma.$transaction(async (tx) => {
        const user = await tx.user.findUnique({
          where: { id: input.targetUserId },
          include: { entitlement: true },
        });
        if (!user) {
          throw new NotFoundError('Target user not found', 'USER_NOT_FOUND');
        }

        await tx.user.update({
          where: { id: input.targetUserId },
          data: { status: UserStatus.ACTIVE },
        });

        const nextState = resolveEffectiveAccessState({
          userStatus: UserStatus.ACTIVE,
          isSuspended: false,
          isExempt: Boolean(user.entitlement?.isExempt),
          lifetimeActive: Boolean(user.entitlement?.lifetimeActive),
        });

        await tx.userEntitlement.upsert({
          where: { userId: input.targetUserId },
          create: {
            userId: input.targetUserId,
            accessState: nextState,
            isSuspended: false,
          },
          update: {
            accessState: nextState,
            isSuspended: false,
            suspendedAt: null,
            suspendedBy: null,
            suspensionReason: null,
          },
        });
      });

      logger.info(
        {
          component: 'entitlement-service',
          targetUserId: input.targetUserId,
          adminActorId: input.adminActorId,
        },
        'Restored previously suspended user account',
      );
      return getAccountEntitlement(input.targetUserId);
    },

    async updateBillingConfig(input: {
      readonly adminActorId: string;
      readonly lifetimePriceCents?: number;
      readonly lifetimeCurrency?: string;
      readonly lifetimeBonusCredits?: number;
      readonly creditsPerDelivery?: number;
      readonly creditsPerUsd?: number;
      readonly maxCreditPurchaseCents?: number | null;
    }): Promise<ResolvedBillingConfig> {
      assertAdminAuthorized(input.adminActorId);

      if (
        input.lifetimePriceCents !== undefined &&
        (!Number.isInteger(input.lifetimePriceCents) || input.lifetimePriceCents <= 0)
      ) {
        throw new AppError(
          'lifetimePriceCents must be a positive integer',
          'INVALID_BILLING_CONFIG',
        );
      }
      if (
        input.lifetimeBonusCredits !== undefined &&
        (!Number.isInteger(input.lifetimeBonusCredits) || input.lifetimeBonusCredits < 0)
      ) {
        throw new AppError(
          'lifetimeBonusCredits must be a non-negative integer',
          'INVALID_BILLING_CONFIG',
        );
      }
      if (
        input.creditsPerDelivery !== undefined &&
        (!Number.isInteger(input.creditsPerDelivery) || input.creditsPerDelivery <= 0)
      ) {
        throw new AppError(
          'creditsPerDelivery must be a positive integer',
          'INVALID_BILLING_CONFIG',
        );
      }
      if (
        input.creditsPerUsd !== undefined &&
        (!Number.isInteger(input.creditsPerUsd) || input.creditsPerUsd <= 0)
      ) {
        throw new AppError('creditsPerUsd must be a positive integer', 'INVALID_BILLING_CONFIG');
      }

      const current = await getBillingConfig();
      const effectiveMinCents = Math.max(MIN_CREDIT_PURCHASE_CENTS, current.minCreditPurchaseCents);
      if (input.maxCreditPurchaseCents !== undefined && input.maxCreditPurchaseCents !== null) {
        if (
          !Number.isSafeInteger(input.maxCreditPurchaseCents) ||
          input.maxCreditPurchaseCents < effectiveMinCents ||
          input.maxCreditPurchaseCents > 2_147_483_647
        ) {
          throw new AppError(
            `maxCreditPurchaseCents must be null (no maximum) or an integer of at least ${effectiveMinCents} cents`,
            'INVALID_BILLING_CONFIG',
          );
        }
      }

      const nextCreditsPerUsd = input.creditsPerUsd ?? current.creditsPerUsd;
      const nextMaxCreditPurchaseCents =
        input.maxCreditPurchaseCents !== undefined
          ? input.maxCreditPurchaseCents
          : (current.maxCreditPurchaseCents ?? null);

      // Atomically update config and keep active credit package prices consistent with the new rate.
      // Existing pending and completed PaymentOrder records are NEVER modified!
      const updated = await prisma.$transaction(async (tx) => {
        const savedConfig = await tx.billingConfig.upsert({
          where: { id: 'default' },
          create: {
            id: 'default',
            lifetimePriceCents: input.lifetimePriceCents ?? current.lifetimePriceCents,
            lifetimeCurrency: (input.lifetimeCurrency ?? current.lifetimeCurrency).toUpperCase(),
            lifetimeBonusCredits: input.lifetimeBonusCredits ?? current.lifetimeBonusCredits,
            creditsPerDelivery: input.creditsPerDelivery ?? current.creditsPerDelivery,
            creditsPerUsd: nextCreditsPerUsd,
            minCreditPurchaseCredits: current.minCreditPurchaseCredits,
            minCreditPurchaseCents: current.minCreditPurchaseCents,
            maxCreditPurchaseCents: nextMaxCreditPurchaseCents,
            updatedBy: input.adminActorId,
          },
          update: {
            ...(input.lifetimePriceCents !== undefined
              ? { lifetimePriceCents: input.lifetimePriceCents }
              : {}),
            ...(input.lifetimeCurrency !== undefined
              ? { lifetimeCurrency: input.lifetimeCurrency.toUpperCase() }
              : {}),
            ...(input.lifetimeBonusCredits !== undefined
              ? { lifetimeBonusCredits: input.lifetimeBonusCredits }
              : {}),
            ...(input.creditsPerDelivery !== undefined
              ? { creditsPerDelivery: input.creditsPerDelivery }
              : {}),
            ...(input.creditsPerUsd !== undefined ? { creditsPerUsd: input.creditsPerUsd } : {}),
            ...(input.maxCreditPurchaseCents !== undefined
              ? { maxCreditPurchaseCents: input.maxCreditPurchaseCents }
              : {}),
            updatedBy: input.adminActorId,
          },
        });

        if (input.creditsPerUsd !== undefined && input.creditsPerUsd !== current.creditsPerUsd) {
          const activePackages = await tx.creditPackage.findMany({ where: { isActive: true } });
          for (const pkg of activePackages) {
            const recomputedCents = calculateExpectedPriceCents(pkg.credits, nextCreditsPerUsd);
            if (
              recomputedCents === null ||
              recomputedCents <
                Math.max(MIN_CREDIT_PURCHASE_CENTS, savedConfig.minCreditPurchaseCents)
            ) {
              throw new AppError(
                `Cannot change creditsPerUsd to ${nextCreditsPerUsd}: active package "${pkg.code}" (${pkg.credits} credits) would become invalid or drop below the $10 minimum.`,
                'EXCHANGE_RATE_INCOMPATIBLE_WITH_PACKAGES',
              );
            }
            await tx.creditPackage.update({
              where: { id: pkg.id },
              data: { priceCents: recomputedCents },
            });
          }
        }

        return savedConfig;
      });

      return {
        lifetimePriceCents: updated.lifetimePriceCents,
        lifetimeCurrency: updated.lifetimeCurrency.toUpperCase(),
        lifetimeBonusCredits: updated.lifetimeBonusCredits,
        creditsPerDelivery: updated.creditsPerDelivery,
        creditsPerUsd: updated.creditsPerUsd,
        minCreditPurchaseCredits: Math.max(
          MIN_CREDIT_PURCHASE_CREDITS,
          updated.minCreditPurchaseCredits,
        ),
        minCreditPurchaseCents: Math.max(MIN_CREDIT_PURCHASE_CENTS, updated.minCreditPurchaseCents),
        maxCreditPurchaseCents: updated.maxCreditPurchaseCents ?? null,
      };
    },
  };
}
