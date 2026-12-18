import type { Logger } from 'pino';
import { formatCurrencyCents } from '../../billing/credit-packs.js';
import { AccountAccessState } from '../../generated/prisma/client.js';
import { AccessDeniedError, type AccessDenialReason } from '../../utils/errors.js';
import type {
  AccountEntitlementSnapshot,
  CheckDistributionEligibilityInput,
  DistributionEligibilityResult,
  EntitlementService,
} from './entitlement.service.js';

export type BotAccessDecision =
  | {
      readonly allowed: true;
      readonly accessState: 'EXEMPT' | 'LIFETIME_ACTIVE';
      readonly snapshot: AccountEntitlementSnapshot;
    }
  | {
      readonly allowed: false;
      readonly reason: AccessDenialReason;
      readonly accessState: 'SUSPENDED' | 'PAYMENT_REQUIRED';
      readonly snapshot: AccountEntitlementSnapshot;
      readonly userMessage: string;
    };

export interface AccessControlService {
  /**
   * Evaluates authoritative database-backed access state for functional bot features
   * according to strict priority:
   *   1. SUSPENDED (deny regardless of lifetime purchase or exemption)
   *   2. EXEMPT (grant access without lifetime purchase)
   *   3. LIFETIME_ACTIVE (grant access after verified $500 lifetime purchase)
   *   4. PAYMENT_REQUIRED (deny all restricted features)
   *
   * Never trusts Telegram UI state, /start completion, or stale caches.
   * Does NOT apply to password-protected administrator login/panel routes.
   */
  evaluateBotAccess(userId: string): Promise<BotAccessDecision>;

  /**
   * Asserts that a user is authorized to access functional bot features
   * (source/destination registration, distribution settings, history, wallet/credits, etc.).
   * Throws `AccessDeniedError` when denied.
   */
  assertBotFeatureAccess(
    userId: string,
    featureLabel?: string,
  ): Promise<AccountEntitlementSnapshot>;

  /**
   * Authoritative distribution check for ingestion, distribution, delivery, and edit-sync workers.
   * Verifies suspension, exemption/lifetime access, destination ownership, and credit balance.
   */
  checkDistributionAccess(
    input: CheckDistributionEligibilityInput,
  ): Promise<DistributionEligibilityResult>;
}

export interface CreateAccessControlServiceDeps {
  readonly entitlementService: EntitlementService;
  readonly logger: Logger;
}

export function buildPaymentRequiredAccessMessage(snapshot: AccountEntitlementSnapshot): string {
  const { lifetimePriceCents, lifetimeCurrency, lifetimeBonusCredits } = snapshot.billingConfig;
  if (
    lifetimePriceCents === 50_000 &&
    lifetimeCurrency === 'USD' &&
    lifetimeBonusCredits === 2_000
  ) {
    return [
      'Welcome! To activate your account and use this Telegram distribution bot, you must purchase lifetime access for $500.',
      '',
      'Your one-time payment includes 2,000 complimentary distribution credits.',
      '',
      'After activation, you can purchase additional credits whenever you need them.',
    ].join('\n');
  }

  const priceDisplay = formatCurrencyCents(lifetimePriceCents, lifetimeCurrency);
  const bonusDisplay = lifetimeBonusCredits.toLocaleString('en-US');
  return [
    `Welcome! To activate your account and use this Telegram distribution bot, you must purchase lifetime access for ${priceDisplay}.`,
    '',
    `Your one-time payment includes ${bonusDisplay} complimentary distribution credits.`,
    '',
    'After activation, you can purchase additional credits whenever you need them.',
  ].join('\n');
}

export function createAccessControlService(
  deps: CreateAccessControlServiceDeps,
): AccessControlService {
  const { entitlementService, logger } = deps;

  const evaluateBotAccess = async (userId: string): Promise<BotAccessDecision> => {
    const snapshot = await entitlementService.getAccountEntitlement(userId);

    // 1. SUSPENDED ALWAYS overrides both lifetime access and administrator exemptions.
    if (snapshot.isSuspended || snapshot.accessState === AccountAccessState.SUSPENDED) {
      return {
        allowed: false,
        reason: 'ACCOUNT_SUSPENDED',
        accessState: AccountAccessState.SUSPENDED,
        snapshot,
        userMessage: snapshot.suspensionReason
          ? `Your account is currently suspended (${snapshot.suspensionReason}). Restricted bot features and message distribution are disabled until an administrator restores your account.`
          : 'Your account is currently suspended. Restricted bot features and message distribution are disabled until an administrator restores your account.',
      };
    }

    // 2. Active administrator exemption (explicitly stored in PostgreSQL).
    if (snapshot.isExempt || snapshot.accessState === AccountAccessState.EXEMPT) {
      return {
        allowed: true,
        accessState: AccountAccessState.EXEMPT,
        snapshot,
      };
    }

    // 3. Verified one-time lifetime purchase.
    if (snapshot.lifetimeActive || snapshot.accessState === AccountAccessState.LIFETIME_ACTIVE) {
      return {
        allowed: true,
        accessState: AccountAccessState.LIFETIME_ACTIVE,
        snapshot,
      };
    }

    // 4. Default fail-closed state: mandatory $500 lifetime payment required before access.
    return {
      allowed: false,
      reason: 'PAYMENT_REQUIRED',
      accessState: AccountAccessState.PAYMENT_REQUIRED,
      snapshot,
      userMessage: buildPaymentRequiredAccessMessage(snapshot),
    };
  };

  return {
    evaluateBotAccess,

    async assertBotFeatureAccess(
      userId: string,
      featureLabel = 'bot_feature',
    ): Promise<AccountEntitlementSnapshot> {
      const decision = await evaluateBotAccess(userId);
      if (!decision.allowed) {
        logger.info(
          {
            component: 'access-control',
            userId,
            feature: featureLabel,
            accessState: decision.accessState,
            reason: decision.reason,
          },
          'Denied restricted bot feature access by centralized access control',
        );
        throw new AccessDeniedError(decision.reason, decision.userMessage);
      }
      return decision.snapshot;
    },

    checkDistributionAccess(
      input: CheckDistributionEligibilityInput,
    ): Promise<DistributionEligibilityResult> {
      return entitlementService.checkDistributionEligibility(input);
    },
  };
}
