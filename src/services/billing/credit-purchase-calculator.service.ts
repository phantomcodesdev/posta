import {
  MAX_CREDIT_PURCHASE_DECIMAL_PLACES,
  buildLifetimePurchaseQuote,
  calculateCreditsForAmountCents,
  calculateCustomCreditPurchase,
  type CustomCreditPurchaseCalculationResult,
  type CustomCreditPurchaseValidationErrorCode,
  type LifetimePurchaseQuote,
} from '../../billing/credit-purchase-calculator.js';
import {
  centsToDecimalString,
  formatCurrencyCents,
  validateCreditPackagePricing,
  type CreditPackDefinition,
} from '../../billing/credit-packs.js';
import { CreditCategory, InvoiceType, PaymentOrderKind } from '../../generated/prisma/client.js';
import type { EntitlementService } from './entitlement.service.js';

export interface PresetCreditPackageQuoteSuccess {
  readonly ok: true;
  readonly purchaseType: typeof InvoiceType.CREDIT_PURCHASE;
  readonly paymentOrderKind: typeof PaymentOrderKind.CREDIT_PACK;
  readonly mode: 'preset_package';
  readonly activatesLifetimeAccess: false;
  readonly creditCategory: typeof CreditCategory.PURCHASED;
  readonly amountCents: number;
  readonly amountDecimal: string;
  readonly amountDisplay: string;
  readonly currency: string;
  readonly credits: number;
  readonly creditsPerUsd: number;
  readonly minAmountCents: number;
  readonly maxAmountCents: number | null;
  readonly packageCode: string;
  readonly packageName: string;
  readonly creditPackageId: string | null;
}

export type PresetCreditPackageQuoteFailureCode =
  'INVALID_PACK' | 'INVALID_PACK_PRICING' | 'EXCEEDS_MAXIMUM_AMOUNT' | 'NON_INTEGER_CREDITS';

export interface PresetCreditPackageQuoteFailure {
  readonly ok: false;
  readonly code: PresetCreditPackageQuoteFailureCode;
  readonly message: string;
  readonly currency: string;
  readonly minAmountCents: number;
  readonly maxAmountCents: number | null;
}

export type PresetCreditPackageQuoteResult =
  PresetCreditPackageQuoteSuccess | PresetCreditPackageQuoteFailure;

export type CreditPurchaseQuoteResult =
  CustomCreditPurchaseCalculationResult | PresetCreditPackageQuoteResult;

export type CreditPurchaseValidationErrorCode =
  CustomCreditPurchaseValidationErrorCode | PresetCreditPackageQuoteFailureCode;

export interface CreditPurchaseRulesSnapshot {
  readonly currency: string;
  readonly creditsPerUsd: number;
  readonly minAmountCents: number;
  readonly minAmountDisplay: string;
  readonly minCredits: number;
  readonly maxAmountCents: number | null;
  readonly maxAmountDisplay: string | null;
  readonly maxDecimalPlaces: number;
  readonly presetPackages: readonly CreditPackDefinition[];
}

export interface CreditPurchaseCalculatorService {
  getCreditPurchaseRules(): Promise<CreditPurchaseRulesSnapshot>;
  quoteCustomCreditPurchase(input: {
    readonly rawAmount: unknown;
    readonly currency?: string;
  }): Promise<CustomCreditPurchaseCalculationResult>;
  quotePresetCreditPackage(input: {
    readonly packCode: string;
  }): Promise<PresetCreditPackageQuoteResult>;
  quoteLifetimePurchase(): Promise<LifetimePurchaseQuote>;
}

export interface CreateCreditPurchaseCalculatorServiceDeps {
  readonly entitlementService: EntitlementService;
}

/**
 * Authoritative server-side purchase calculation and validation service.
 *
 * Guarantees:
 * - Independently calculates credit quantities from configured exchange rates using
 *   exact BigInt arithmetic (zero JavaScript floating-point math).
 * - Never accepts or trusts client-supplied credit counts.
 * - Supports both custom USD amounts (>= $10, optional admin max, up to 2 decimal places)
 *   and preserved preset credit packages.
 * - Keeps $500 lifetime purchases strictly separate from $500 credit purchases.
 * - Performs pure calculation & validation only (never creates invoices or awards credits).
 */
export function createCreditPurchaseCalculatorService(
  deps: CreateCreditPurchaseCalculatorServiceDeps,
): CreditPurchaseCalculatorService {
  const { entitlementService } = deps;

  return {
    async getCreditPurchaseRules(): Promise<CreditPurchaseRulesSnapshot> {
      const [config, presetPackages] = await Promise.all([
        entitlementService.getBillingConfig(),
        entitlementService.listCreditPackages({ includeInactive: false }),
      ]);
      const maxAmountCents = config.maxCreditPurchaseCents ?? null;
      return {
        currency: config.lifetimeCurrency,
        creditsPerUsd: config.creditsPerUsd,
        minAmountCents: config.minCreditPurchaseCents,
        minAmountDisplay: formatCurrencyCents(
          config.minCreditPurchaseCents,
          config.lifetimeCurrency,
        ),
        minCredits: config.minCreditPurchaseCredits,
        maxAmountCents,
        maxAmountDisplay:
          maxAmountCents !== null
            ? formatCurrencyCents(maxAmountCents, config.lifetimeCurrency)
            : null,
        maxDecimalPlaces: MAX_CREDIT_PURCHASE_DECIMAL_PLACES,
        presetPackages,
      };
    },

    async quoteCustomCreditPurchase(input: {
      readonly rawAmount: unknown;
      readonly currency?: string;
    }): Promise<CustomCreditPurchaseCalculationResult> {
      const config = await entitlementService.getBillingConfig();
      return calculateCustomCreditPurchase(
        {
          rawAmount: input.rawAmount,
          ...(input.currency !== undefined ? { currency: input.currency } : {}),
        },
        {
          currency: config.lifetimeCurrency,
          creditsPerUsd: config.creditsPerUsd,
          minCreditPurchaseCents: config.minCreditPurchaseCents,
          minCreditPurchaseCredits: config.minCreditPurchaseCredits,
          maxCreditPurchaseCents: config.maxCreditPurchaseCents ?? null,
          maxDecimalPlaces: MAX_CREDIT_PURCHASE_DECIMAL_PLACES,
        },
      );
    },

    async quotePresetCreditPackage(input: {
      readonly packCode: string;
    }): Promise<PresetCreditPackageQuoteResult> {
      const [config, activePackages] = await Promise.all([
        entitlementService.getBillingConfig(),
        entitlementService.listCreditPackages({ includeInactive: false }),
      ]);
      const currency = config.lifetimeCurrency;
      const minAmountCents = config.minCreditPurchaseCents;
      const maxAmountCents = config.maxCreditPurchaseCents ?? null;

      const normalizedCode = input.packCode.trim().toLowerCase();
      const pack = activePackages.find((item) => item.id === normalizedCode);
      if (!pack || !pack.isActive) {
        return {
          ok: false,
          code: 'INVALID_PACK',
          message: 'That credit package is not available.',
          currency,
          minAmountCents,
          maxAmountCents,
        };
      }

      const pricingValidation = validateCreditPackagePricing(
        {
          credits: pack.credits,
          amountCents: pack.amountCents,
          currency: pack.currency,
        },
        {
          creditsPerUsd: config.creditsPerUsd,
          minCreditPurchaseCredits: config.minCreditPurchaseCredits,
          minCreditPurchaseCents: minAmountCents,
          maxCreditPurchaseCents: maxAmountCents,
          currency,
        },
      );
      if (!pricingValidation.ok) {
        return {
          ok: false,
          code: 'INVALID_PACK_PRICING',
          message: pricingValidation.message,
          currency,
          minAmountCents,
          maxAmountCents,
        };
      }

      if (maxAmountCents !== null && pack.amountCents > maxAmountCents) {
        return {
          ok: false,
          code: 'EXCEEDS_MAXIMUM_AMOUNT',
          message: `Maximum credit purchase is ${formatCurrencyCents(maxAmountCents, currency)}.`,
          currency,
          minAmountCents,
          maxAmountCents,
        };
      }

      const calculated = calculateCreditsForAmountCents(pack.amountCents, config.creditsPerUsd);
      if (!calculated.ok || calculated.credits !== pack.credits) {
        return {
          ok: false,
          code: calculated.ok ? 'INVALID_PACK_PRICING' : 'NON_INTEGER_CREDITS',
          message:
            'Credit package quantity does not match the configured backend exchange rate calculation.',
          currency,
          minAmountCents,
          maxAmountCents,
        };
      }

      return {
        ok: true,
        purchaseType: InvoiceType.CREDIT_PURCHASE,
        paymentOrderKind: PaymentOrderKind.CREDIT_PACK,
        mode: 'preset_package',
        activatesLifetimeAccess: false,
        creditCategory: CreditCategory.PURCHASED,
        amountCents: pack.amountCents,
        amountDecimal: centsToDecimalString(pack.amountCents),
        amountDisplay: formatCurrencyCents(pack.amountCents, pack.currency),
        currency: pack.currency,
        credits: calculated.credits,
        creditsPerUsd: config.creditsPerUsd,
        minAmountCents,
        maxAmountCents,
        packageCode: pack.id,
        packageName: pack.name,
        creditPackageId: pack.dbId ?? null,
      };
    },

    async quoteLifetimePurchase(): Promise<LifetimePurchaseQuote> {
      const config = await entitlementService.getBillingConfig();
      return buildLifetimePurchaseQuote({
        lifetimePriceCents: config.lifetimePriceCents,
        lifetimeCurrency: config.lifetimeCurrency,
        lifetimeBonusCredits: config.lifetimeBonusCredits,
      });
    },
  };
}
