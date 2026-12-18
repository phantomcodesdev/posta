import { describe, expect, it } from 'vitest';
import {
  buildCreditHistoryKeyboard,
  buildZeroCreditsNotificationKeyboard,
} from '../../src/bot/keyboards/index.js';
import {
  buildBuyCreditsMessage,
  buildPaginatedCreditHistoryMessage,
  buildZeroCreditsNotificationMessage,
} from '../../src/bot/messages.js';
import {
  buildCreditHistoryPageCallbackData,
  parseCallbackData,
} from '../../src/bot/validation/input.schemas.js';
import {
  AccountAccessState,
  CreditCategory,
  CreditTransactionType,
  PaymentProvider,
  type CreditTransaction,
} from '../../src/generated/prisma/client.js';
import {
  CREDIT_PACKS,
  DEFAULT_CREDITS_PER_USD,
  MIN_CREDIT_PURCHASE_CENTS,
  MIN_CREDIT_PURCHASE_CREDITS,
  calculateExpectedPriceCents,
  validateCreditPackagePricing,
  type AccountEntitlementSnapshot,
  type PaginatedCreditHistory,
} from '../../src/services/billing/index.js';

function makeLifetimeSnapshot(
  overrides: Partial<AccountEntitlementSnapshot> = {},
): AccountEntitlementSnapshot {
  return {
    userId: 'usr_wallet_1',
    telegramUserId: '7001001',
    accessState: AccountAccessState.LIFETIME_ACTIVE,
    lifetimeActive: true,
    lifetimePurchasedAt: new Date('2026-11-26T10:00:00.000Z'),
    lifetimePaymentOrderId: 'po_lt_1',
    lifetimePaymentAmountCents: 50_000,
    lifetimePaymentCurrency: 'USD',
    lifetimePaymentProvider: PaymentProvider.HELEKET,
    lifetimeBonusGrantTxId: 'ctx_bonus_1',
    lifetimeBonusCreditsGranted: 2_000,
    creditBalance: 0,
    availableCreditBalance: 0,
    reservedCreditBalance: 0,
    complimentaryCreditBalance: 0,
    adminComplimentaryCreditBalance: 0,
    purchasedCreditBalance: 0,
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
      creditsPerUsd: DEFAULT_CREDITS_PER_USD,
      minCreditPurchaseCredits: MIN_CREDIT_PURCHASE_CREDITS,
      minCreditPurchaseCents: MIN_CREDIT_PURCHASE_CENTS,
    },
    ...overrides,
  };
}

describe('Phase 3: Fixed credit pricing, minimum purchase rules, package validation & wallet UX', () => {
  it('defines the exact 6 initial credit packages at USD 10 = 1,000 credits (USD 1 = 100 credits) with zero discounts', () => {
    const expectedPackages = [
      { id: 'pack_1000', credits: 1_000, amountCents: 1_000, label: '1,000 Credits — $10' },
      { id: 'pack_5000', credits: 5_000, amountCents: 5_000, label: '5,000 Credits — $50' },
      { id: 'pack_10000', credits: 10_000, amountCents: 10_000, label: '10,000 Credits — $100' },
      { id: 'pack_20000', credits: 20_000, amountCents: 20_000, label: '20,000 Credits — $200' },
      { id: 'pack_50000', credits: 50_000, amountCents: 50_000, label: '50,000 Credits — $500' },
      {
        id: 'pack_100000',
        credits: 100_000,
        amountCents: 100_000,
        label: '100,000 Credits — $1,000',
      },
    ];

    expect(CREDIT_PACKS).toHaveLength(expectedPackages.length);

    for (let i = 0; i < expectedPackages.length; i += 1) {
      const actual = CREDIT_PACKS[i];
      const expected = expectedPackages[i];
      expect(actual).toBeDefined();
      expect(expected).toBeDefined();
      if (!actual || !expected) continue;

      expect(actual.id).toBe(expected.id);
      expect(actual.credits).toBe(expected.credits);
      expect(actual.amountCents).toBe(expected.amountCents);
      expect(actual.currency).toBe('USD');
      expect(actual.label).toBe(expected.label);
      expect(actual.displayOrder).toBe(i + 1);
      expect(actual.isActive).toBe(true);

      // Strict fixed exchange rate: 100 credits per USD 1 across every single package
      expect(actual.credits / (actual.amountCents / 100)).toBe(100);
      expect(calculateExpectedPriceCents(actual.credits, 100)).toBe(actual.amountCents);
      expect(
        validateCreditPackagePricing({
          credits: actual.credits,
          amountCents: actual.amountCents,
          currency: actual.currency,
        }),
      ).toEqual({ ok: true });
    }
  });

  it('rejects any credit purchase below USD 10 or below 1,000 credits', () => {
    const belowMinCredits = validateCreditPackagePricing({
      credits: 500,
      amountCents: 500,
      currency: 'USD',
    });
    expect(belowMinCredits).toMatchObject({ ok: false, code: 'BELOW_MINIMUM_CREDITS' });

    const edge999 = validateCreditPackagePricing({
      credits: 999,
      amountCents: 999,
      currency: 'USD',
    });
    expect(edge999).toMatchObject({ ok: false, code: 'BELOW_MINIMUM_CREDITS' });

    const belowMinPrice = validateCreditPackagePricing({
      credits: 1_000,
      amountCents: 900,
      currency: 'USD',
    });
    expect(belowMinPrice).toMatchObject({ ok: false, code: 'BELOW_MINIMUM_PRICE' });

    const zeroCredits = validateCreditPackagePricing({
      credits: 0,
      amountCents: 0,
      currency: 'USD',
    });
    expect(zeroCredits).toMatchObject({ ok: false, code: 'INVALID_CREDITS_AMOUNT' });
  });

  it('rejects discounts, bonus credits, overcharging, and non-USD currencies violating the fixed exchange rate', () => {
    // Discounted 5,000 credits for $45 instead of $50
    const discounted = validateCreditPackagePricing({
      credits: 5_000,
      amountCents: 4_500,
      currency: 'USD',
    });
    expect(discounted).toMatchObject({ ok: false, code: 'EXCHANGE_RATE_MISMATCH' });

    // Bonus credits added: 1,200 credits for $10
    const bonusPadded = validateCreditPackagePricing({
      credits: 1_200,
      amountCents: 1_000,
      currency: 'USD',
    });
    expect(bonusPadded).toMatchObject({ ok: false, code: 'EXCHANGE_RATE_MISMATCH' });

    // Overcharged: 1,000 credits for $25
    const overcharged = validateCreditPackagePricing({
      credits: 1_000,
      amountCents: 2_500,
      currency: 'USD',
    });
    expect(overcharged).toMatchObject({ ok: false, code: 'EXCHANGE_RATE_MISMATCH' });

    // Wrong currency
    const wrongCurrency = validateCreditPackagePricing({
      credits: 1_000,
      amountCents: 1_000,
      currency: 'EUR',
    });
    expect(wrongCurrency).toMatchObject({ ok: false, code: 'UNSUPPORTED_CURRENCY' });
  });

  it('renders paginated credit wallet history, expiring admin grants, fixed pricing, and zero-credit notification with Buy Credits CTA', () => {
    const expiry = new Date('2026-12-15T12:00:00.000Z');
    const now = new Date('2026-11-26T10:30:00.000Z');
    const snapshot = makeLifetimeSnapshot({
      creditBalance: 3_150,
      availableCreditBalance: 3_149,
      reservedCreditBalance: 1,
      complimentaryCreditBalance: 1_800,
      adminComplimentaryCreditBalance: 350,
      purchasedCreditBalance: 1_000,
      activeExpiringAdminGrants: [
        {
          id: 'ag_1',
          initialCredits: 500,
          remainingCredits: 350,
          reason: 'Migration goodwill grant',
          expiresAt: expiry,
          createdAt: now,
        },
      ],
    });

    const txs: CreditTransaction[] = [
      {
        id: 'tx_1',
        userId: snapshot.userId,
        type: CreditTransactionType.DELIVERY_DEBIT,
        category: CreditCategory.LIFETIME_COMPLIMENTARY,
        amount: -1,
        balanceAfter: 3_150,
        complimentaryBalanceAfter: 1_800,
        adminComplimentaryBalanceAfter: 350,
        purchasedBalanceAfter: 1_000,
        idempotencyKey: 'delivery-debit:dl_1',
        paymentOrderId: null,
        deliveryId: 'dl_1',
        adminCreditGrantId: null,
        expiresAt: null,
        description: 'Delivered post to Spanish News (ES)',
        metadataJson: null,
        createdAt: now,
      },
      {
        id: 'tx_2',
        userId: snapshot.userId,
        type: CreditTransactionType.ADMIN_GRANT,
        category: CreditCategory.ADMIN_COMPLIMENTARY,
        amount: 500,
        balanceAfter: 3_151,
        complimentaryBalanceAfter: 1_801,
        adminComplimentaryBalanceAfter: 350,
        purchasedBalanceAfter: 1_000,
        idempotencyKey: 'admin-grant:1',
        paymentOrderId: null,
        deliveryId: null,
        adminCreditGrantId: 'ag_1',
        expiresAt: expiry,
        description: 'Admin complimentary grant (+500 credits): Migration goodwill grant',
        metadataJson: null,
        createdAt: now,
      },
    ];

    const history: PaginatedCreditHistory = {
      snapshot,
      summary: {
        totalAvailableCredits: 3_149,
        totalRecordedCredits: 3_150,
        reservedCredits: 1,
        complimentaryLifetimeCreditsRemaining: 1_800,
        adminComplimentaryCreditsRemaining: 350,
        purchasedCreditsRemaining: 1_000,
        lifetimeComplimentaryCreditsReceived: 2_000,
        adminComplimentaryCreditsReceived: 500,
        totalComplimentaryCreditsReceived: 2_500,
        purchasedCreditsReceived: 1_000,
        creditsConsumed: 350,
        adminCreditsRevoked: 0,
      },
      items: txs,
      page: 2,
      pageSize: 6,
      totalItems: 14,
      totalPages: 3,
      hasPreviousPage: true,
      hasNextPage: true,
    };

    const historyText = buildPaginatedCreditHistoryMessage(history);
    expect(historyText).toContain('Current Credit Balance: 3,149 credits');
    expect(historyText).toContain('Complimentary Lifetime Credits Received: 2,000');
    expect(historyText).toContain('Administrative Complimentary Credits Received: 500');
    expect(historyText).toContain('Purchased Credits Received: 1,000');
    expect(historyText).toContain('Credits Consumed: 350');
    expect(historyText).toContain('Expiring Administrative Credits:');
    expect(historyText).toContain('350 credits expire 2026-12-15 12:00 UTC');
    expect(historyText).toContain('Page 2 of 3 • 14 total');
    expect(historyText).toContain('Delivered post to Spanish News (ES)');

    const historyKb = buildCreditHistoryKeyboard(history).reply_markup;
    const flatCallbacks = historyKb.inline_keyboard
      .flat()
      .map((btn) => ('callback_data' in btn ? btn.callback_data : ''));
    expect(flatCallbacks).toContain(buildCreditHistoryPageCallbackData(1));
    expect(flatCallbacks).toContain(buildCreditHistoryPageCallbackData(3));
    expect(parseCallbackData('ch:3')).toEqual({ type: 'credit_history_page', page: 3 });

    const buyCreditsText = buildBuyCreditsMessage(snapshot, CREDIT_PACKS);
    expect(buyCreditsText).toContain('$10 = 1,000 credits');
    expect(buyCreditsText).toContain('100,000 Credits — $1,000');

    const zeroSnapshot = makeLifetimeSnapshot({
      creditBalance: 0,
      availableCreditBalance: 0,
    });
    const zeroMsg = buildZeroCreditsNotificationMessage(zeroSnapshot);
    expect(zeroMsg).toContain('Current Available Balance: 0 credits');
    expect(zeroMsg).toContain('Buy Credits');
    const zeroKb = buildZeroCreditsNotificationKeyboard().reply_markup;
    const zeroButtons = zeroKb.inline_keyboard.flat().map((b) => b.text);
    expect(zeroButtons).toContain('Buy Credits');
  });
});
