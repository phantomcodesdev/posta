import { describe, expect, it, vi } from 'vitest';
import {
  CREDIT_PACKS,
  centsToDecimalString,
  formatCurrencyCents,
  parseDecimalAmountToCents,
} from '../../src/billing/credit-packs.js';
import {
  MAX_CREDIT_PURCHASE_DECIMAL_PLACES,
  buildLifetimePurchaseQuote,
  calculateCreditsForAmountCents,
  calculateCustomCreditPurchase,
  parseStrictDecimalAmountToCents,
} from '../../src/billing/credit-purchase-calculator.js';
import {
  CreditCategory,
  InvoiceType,
  PaymentOrderKind,
} from '../../src/generated/prisma/client.js';
import {
  createCreditPurchaseCalculatorService,
  type EntitlementService,
  type ResolvedBillingConfig,
} from '../../src/services/billing/index.js';

function makeBillingConfig(overrides: Partial<ResolvedBillingConfig> = {}): ResolvedBillingConfig {
  return {
    lifetimePriceCents: 50_000,
    lifetimeCurrency: 'USD',
    lifetimeBonusCredits: 2_000,
    creditsPerDelivery: 1,
    creditsPerUsd: 100,
    minCreditPurchaseCredits: 1_000,
    minCreditPurchaseCents: 1_000,
    maxCreditPurchaseCents: null,
    ...overrides,
  };
}

function makeCalculatorHarness(configOverrides: Partial<ResolvedBillingConfig> = {}) {
  let activeConfig = makeBillingConfig(configOverrides);
  let activePackages = [...CREDIT_PACKS];

  const entitlementService = {
    getBillingConfig: vi.fn(() => Promise.resolve(activeConfig)),
    listCreditPackages: vi.fn((options?: { readonly includeInactive?: boolean }) =>
      Promise.resolve(
        options?.includeInactive ? activePackages : activePackages.filter((p) => p.isActive),
      ),
    ),
  } as unknown as EntitlementService;

  const calculator = createCreditPurchaseCalculatorService({ entitlementService });
  return {
    calculator,
    setConfig: (next: Partial<ResolvedBillingConfig>) => {
      activeConfig = { ...activeConfig, ...next };
    },
    setPackages: (next: typeof activePackages) => {
      activePackages = next;
    },
  };
}

describe('Phase 2: Custom Credit Purchase Amounts, Validation & Decimal-Safe Calculations', () => {
  it('1. Enforces exact exchange rate (US$10 = 1,000 credits) across whole and 2-decimal custom amounts with zero floating-point drift', () => {
    const exactCases: ReadonlyArray<readonly [string, number, string, number]> = [
      ['10', 1_000, '10.00', 1_000],
      ['10.00', 1_000, '10.00', 1_000],
      ['10.01', 1_001, '10.01', 1_001],
      ['10.07', 1_007, '10.07', 1_007], // Classic IEEE-754 float trap (10.07 * 100 = 1006.9999999999999)
      ['15', 1_500, '15.00', 1_500],
      ['15.5', 1_550, '15.50', 1_550],
      ['19.99', 1_999, '19.99', 1_999], // Classic IEEE-754 float trap (19.99 * 100 = 1998.9999999999998)
      ['25', 2_500, '25.00', 2_500],
      ['50', 5_000, '50.00', 5_000],
      ['100', 10_000, '100.00', 10_000],
      ['100.29', 10_029, '100.29', 10_029], // Classic IEEE-754 float trap
      ['250', 25_000, '250.00', 25_000],
      ['500', 50_000, '500.00', 50_000],
      ['1000', 100_000, '1000.00', 100_000],
      ['50000', 5_000_000, '50000.00', 5_000_000], // No maximum by default!
      ['  25.75  ', 2_575, '25.75', 2_575],
    ];

    for (const [rawAmount, expectedCents, expectedDecimal, expectedCredits] of exactCases) {
      const result = calculateCustomCreditPurchase({ rawAmount });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(`Expected valid result for ${rawAmount}: ${result.code}`);
      expect(result.purchaseType).toBe(InvoiceType.CREDIT_PURCHASE);
      expect(result.paymentOrderKind).toBe(PaymentOrderKind.CREDIT_PACK);
      expect(result.mode).toBe('custom');
      expect(result.activatesLifetimeAccess).toBe(false);
      expect(result.creditCategory).toBe(CreditCategory.PURCHASED);
      expect(result.amountCents).toBe(expectedCents);
      expect(result.amountDecimal).toBe(expectedDecimal);
      expect(result.credits).toBe(expectedCredits);
      expect(result.currency).toBe('USD');
      expect(result.maxAmountCents).toBeNull();
    }

    // Verify decimal-safe helpers produce exact string representations with zero float drift
    expect(centsToDecimalString(1_007)).toBe('10.07');
    expect(centsToDecimalString(1_999)).toBe('19.99');
    expect(centsToDecimalString(50_000)).toBe('500.00');
    expect(formatCurrencyCents(50_000, 'USD')).toBe('$500');
    expect(formatCurrencyCents(1_550, 'USD')).toBe('$15.50');
    expect(formatCurrencyCents(100_000, 'USD')).toBe('$1,000');
    // Provider decimal parser conservatively floors sub-cent fractions so underpayments never round up
    expect(parseDecimalAmountToCents('500.00000000')).toBe(50_000);
    expect(parseDecimalAmountToCents('499.99999999')).toBe(49_999);
  });

  it('2. Rejects amounts below US$10, zero, negative values, invalid/non-numeric strings, excessive decimal precision, and overflow', () => {
    // Below minimum ($10)
    for (const belowMin of ['0.01', '1', '5', '9', '9.99', 9.99]) {
      const res = calculateCustomCreditPurchase({ rawAmount: belowMin });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('BELOW_MINIMUM_AMOUNT');
      }
    }

    // Zero and negative values
    for (const zeroOrNeg of ['0', '0.0', '0.00', '+0', '-0', '-0.01', '-10', '-500.50', 0, -25]) {
      const res = calculateCustomCreditPurchase({ rawAmount: zeroOrNeg });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('ZERO_OR_NEGATIVE_AMOUNT');
      }
    }

    // Excessive decimal precision (> 2 decimal places — NEVER silently rounded!)
    for (const tooPrecise of ['10.001', '10.005', '10.125', '10.000', '15.9999', 10.125]) {
      const res = calculateCustomCreditPurchase({ rawAmount: tooPrecise });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('EXCESSIVE_DECIMAL_PRECISION');
      }
    }

    // Invalid / non-numeric / malformed inputs (commas, symbols, scientific notation, empty, objects)
    const invalidInputs: unknown[] = [
      '',
      '   ',
      'abc',
      '10 USD',
      '$10',
      'US$10',
      '10,50',
      '1,000',
      '1e2',
      '1E3',
      '0x10',
      '10.',
      '.50',
      '10..50',
      '10.5.0',
      NaN,
      Infinity,
      -Infinity,
      null,
      undefined,
      true,
      { amount: 10 },
      [10],
    ];
    for (const invalid of invalidInputs) {
      const res = calculateCustomCreditPurchase({ rawAmount: invalid });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('INVALID_AMOUNT_FORMAT');
      }
    }

    // Overflow beyond safe PostgreSQL 32-bit integer range
    const overflow = calculateCustomCreditPurchase({ rawAmount: '999999999999' });
    expect(overflow.ok).toBe(false);
    if (!overflow.ok) {
      expect(overflow.code).toBe('AMOUNT_OVERFLOW');
    }

    // Unsupported currency
    const wrongCurrency = calculateCustomCreditPurchase({ rawAmount: '25', currency: 'EUR' });
    expect(wrongCurrency.ok).toBe(false);
    if (!wrongCurrency.ok) {
      expect(wrongCurrency.code).toBe('UNSUPPORTED_CURRENCY');
    }
  });

  it('3. Rejects values that cannot produce an exact whole-number credit quantity under non-100 exchange rates', () => {
    // Rate: 75 credits per USD 1 -> $0.04 = 3 credits; $10.04 = 753 credits (valid), $10.01 = 750.75 (INVALID!)
    expect(calculateCreditsForAmountCents(1_004, 75)).toEqual({ ok: true, credits: 753 });
    const fractional75 = calculateCustomCreditPurchase(
      { rawAmount: '10.01' },
      { creditsPerUsd: 75, minCreditPurchaseCredits: 100 },
    );
    expect(fractional75.ok).toBe(false);
    if (!fractional75.ok) {
      expect(fractional75.code).toBe('NON_INTEGER_CREDITS');
    }

    // Rate: 50 credits per USD 1 -> $10.02 = 501 credits (valid), $10.01 = 500.5 (INVALID!)
    const valid50 = calculateCustomCreditPurchase(
      { rawAmount: '20.02' },
      { creditsPerUsd: 50, minCreditPurchaseCredits: 1_000 },
    );
    expect(valid50.ok).toBe(true);
    if (valid50.ok) {
      expect(valid50.credits).toBe(1_001);
    }

    const fractional50 = calculateCustomCreditPurchase(
      { rawAmount: '20.01' },
      { creditsPerUsd: 50, minCreditPurchaseCredits: 1_000 },
    );
    expect(fractional50.ok).toBe(false);
    if (!fractional50.ok) {
      expect(fractional50.code).toBe('NON_INTEGER_CREDITS');
    }

    // Rate: 10 credits per USD 1 -> $100.10 = 1,001 credits (valid), $100.05 = 1,000.5 (INVALID!)
    const fractional10 = calculateCustomCreditPurchase(
      { rawAmount: '100.05' },
      { creditsPerUsd: 10, minCreditPurchaseCredits: 1_000 },
    );
    expect(fractional10.ok).toBe(false);
    if (!fractional10.ok) {
      expect(fractional10.code).toBe('NON_INTEGER_CREDITS');
    }

    // Strict decimal parser enforces custom precision limit when configured to 0 decimals
    expect(parseStrictDecimalAmountToCents('10.50', { maxDecimalPlaces: 0 }).ok).toBe(false);
    expect(parseStrictDecimalAmountToCents('10', { maxDecimalPlaces: 0 })).toEqual({
      ok: true,
      amountCents: 1_000,
      amountDecimal: '10.00',
    });
  });

  it('4. Enforces optional administrator-configured maximum limit while defaulting to no maximum', async () => {
    const h = makeCalculatorHarness();

    // Default: no maximum -> $10,000 (1,000,000 credits) succeeds
    const rulesDefault = await h.calculator.getCreditPurchaseRules();
    expect(rulesDefault.maxAmountCents).toBeNull();
    expect(rulesDefault.maxAmountDisplay).toBeNull();
    expect(rulesDefault.maxDecimalPlaces).toBe(MAX_CREDIT_PURCHASE_DECIMAL_PLACES);
    expect(rulesDefault.minAmountCents).toBe(1_000);
    expect(rulesDefault.minCredits).toBe(1_000);
    expect(rulesDefault.presetPackages).toHaveLength(6);

    const largeQuote = await h.calculator.quoteCustomCreditPurchase({ rawAmount: '10000' });
    expect(largeQuote.ok).toBe(true);
    if (largeQuote.ok) {
      expect(largeQuote.credits).toBe(1_000_000);
    }

    // Admin sets optional max to $250 (25,000 cents)
    h.setConfig({ maxCreditPurchaseCents: 25_000 });
    const rulesCapped = await h.calculator.getCreditPurchaseRules();
    expect(rulesCapped.maxAmountCents).toBe(25_000);
    expect(rulesCapped.maxAmountDisplay).toBe('$250');

    // Exactly $250 succeeds; $250.01 and $500 fail with EXCEEDS_MAXIMUM_AMOUNT
    const atMax = await h.calculator.quoteCustomCreditPurchase({ rawAmount: '250.00' });
    expect(atMax.ok).toBe(true);
    if (atMax.ok) {
      expect(atMax.credits).toBe(25_000);
      expect(atMax.maxAmountCents).toBe(25_000);
    }

    const overMax = await h.calculator.quoteCustomCreditPurchase({ rawAmount: '250.01' });
    expect(overMax.ok).toBe(false);
    if (!overMax.ok) {
      expect(overMax.code).toBe('EXCEEDS_MAXIMUM_AMOUNT');
      expect(overMax.maxAmountCents).toBe(25_000);
    }

    // Preset packages above the configured maximum are also blocked consistently
    const packOverMax = await h.calculator.quotePresetCreditPackage({ packCode: 'pack_50000' });
    expect(packOverMax.ok).toBe(false);
    if (!packOverMax.ok) {
      expect(packOverMax.code).toBe('EXCEEDS_MAXIMUM_AMOUNT');
    }

    // Preset packages at or below the maximum still succeed
    const packWithinMax = await h.calculator.quotePresetCreditPackage({ packCode: 'pack_20000' });
    expect(packWithinMax.ok).toBe(true);
    if (packWithinMax.ok) {
      expect(packWithinMax.credits).toBe(20_000);
      expect(packWithinMax.amountCents).toBe(20_000);
    }

    // Clearing the maximum back to null restores unlimited purchases
    h.setConfig({ maxCreditPurchaseCents: null });
    const restoredLarge = await h.calculator.quoteCustomCreditPurchase({ rawAmount: '5000' });
    expect(restoredLarge.ok).toBe(true);
    if (restoredLarge.ok) {
      expect(restoredLarge.credits).toBe(500_000);
    }
  });

  it('5. Independently calculates backend credits, preserves all 6 preset packages, and strictly separates US$500 lifetime vs US$500 credit purchases', async () => {
    const h = makeCalculatorHarness();

    // Backend ignores any spoofed client-side credit count and calculates strictly from rawAmount & server config
    const spoofedPayload = {
      rawAmount: '15',
      credits: 999_999,
      expectedCredits: 999_999,
    } as { rawAmount: string };
    const quoted15 = await h.calculator.quoteCustomCreditPurchase(spoofedPayload);
    expect(quoted15.ok).toBe(true);
    if (quoted15.ok) {
      expect(quoted15.amountCents).toBe(1_500);
      expect(quoted15.credits).toBe(1_500);
    }

    // All 6 preserved preset packages quote cleanly and match equivalent custom quotes
    for (const pack of CREDIT_PACKS) {
      const presetQuote = await h.calculator.quotePresetCreditPackage({ packCode: pack.id });
      const customQuote = await h.calculator.quoteCustomCreditPurchase({
        rawAmount: centsToDecimalString(pack.amountCents),
      });
      expect(presetQuote.ok).toBe(true);
      expect(customQuote.ok).toBe(true);
      if (presetQuote.ok && customQuote.ok) {
        expect(presetQuote.mode).toBe('preset_package');
        expect(presetQuote.packageCode).toBe(pack.id);
        expect(presetQuote.amountCents).toBe(customQuote.amountCents);
        expect(presetQuote.credits).toBe(customQuote.credits);
        expect(presetQuote.activatesLifetimeAccess).toBe(false);
        expect(presetQuote.purchaseType).toBe(InvoiceType.CREDIT_PURCHASE);
      }
    }

    // Inactive / unknown package rejected cleanly
    const unknownPack = await h.calculator.quotePresetCreditPackage({
      packCode: 'pack_nonexistent',
    });
    expect(unknownPack.ok).toBe(false);
    if (!unknownPack.ok) {
      expect(unknownPack.code).toBe('INVALID_PACK');
    }

    // CRITICAL SEPARATION: US$500 Lifetime Purchase vs US$500 Credit Purchase
    const lifetimeQuote = await h.calculator.quoteLifetimePurchase();
    const credit500Quote = await h.calculator.quoteCustomCreditPurchase({ rawAmount: '500' });
    const pureLifetime = buildLifetimePurchaseQuote({
      lifetimePriceCents: 50_000,
      lifetimeCurrency: 'USD',
      lifetimeBonusCredits: 2_000,
    });

    expect(lifetimeQuote).toEqual(pureLifetime);
    expect(lifetimeQuote.purchaseType).toBe(InvoiceType.LIFETIME_PURCHASE);
    expect(lifetimeQuote.paymentOrderKind).toBe(PaymentOrderKind.LIFETIME_ACCESS);
    expect(lifetimeQuote.activatesLifetimeAccess).toBe(true);
    expect(lifetimeQuote.creditCategory).toBe(CreditCategory.LIFETIME_COMPLIMENTARY);
    expect(lifetimeQuote.amountCents).toBe(50_000);
    expect(lifetimeQuote.amountDisplay).toBe('$500');
    expect(lifetimeQuote.complimentaryCredits).toBe(2_000);

    expect(credit500Quote.ok).toBe(true);
    if (!credit500Quote.ok) throw new Error('Expected $500 credit quote ok');
    expect(credit500Quote.purchaseType).toBe(InvoiceType.CREDIT_PURCHASE);
    expect(credit500Quote.paymentOrderKind).toBe(PaymentOrderKind.CREDIT_PACK);
    expect(credit500Quote.activatesLifetimeAccess).toBe(false);
    expect(credit500Quote.creditCategory).toBe(CreditCategory.PURCHASED);
    expect(credit500Quote.amountCents).toBe(50_000);
    expect(credit500Quote.amountDisplay).toBe('$500');
    expect(credit500Quote.credits).toBe(50_000);
  });
});
