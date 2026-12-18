import { CreditCategory, InvoiceType, PaymentOrderKind } from '../generated/prisma/client.js';
import {
  DEFAULT_CREDITS_PER_USD,
  MIN_CREDIT_PURCHASE_CENTS,
  MIN_CREDIT_PURCHASE_CREDITS,
  centsToDecimalString,
  formatCurrencyCents,
} from './credit-packs.js';

/**
 * Heleket accepts USD decimal amounts with up to 2 decimal places (e.g., "10.00", "15.50").
 */
export const MAX_CREDIT_PURCHASE_DECIMAL_PLACES = 2;

/**
 * Maximum safe 32-bit signed integer stored in PostgreSQL INTEGER columns
 * (`payment_orders.amount_cents`, `payment_orders.credits_to_grant`, `user_entitlements.credit_balance`).
 */
export const MAX_SAFE_FINANCIAL_INT32 = 2_147_483_647;
const MAX_SAFE_FINANCIAL_INT32_BIGINT = BigInt(MAX_SAFE_FINANCIAL_INT32);

const STRICT_SIGNED_DECIMAL_PATTERN = /^([+-])?(\d+)(?:\.(\d+))?$/;

export type StrictDecimalParseErrorCode =
  | 'INVALID_AMOUNT_FORMAT'
  | 'EXCESSIVE_DECIMAL_PRECISION'
  | 'ZERO_OR_NEGATIVE_AMOUNT'
  | 'AMOUNT_OVERFLOW';

export type StrictDecimalParseResult =
  | {
      readonly ok: true;
      readonly amountCents: number;
      readonly amountDecimal: string;
    }
  | {
      readonly ok: false;
      readonly code: StrictDecimalParseErrorCode;
      readonly message: string;
    };

export type CreditConversionResult =
  | {
      readonly ok: true;
      readonly credits: number;
    }
  | {
      readonly ok: false;
      readonly code: 'INVALID_RATE' | 'NON_INTEGER_CREDITS' | 'AMOUNT_OVERFLOW';
      readonly message: string;
    };

export type CustomCreditPurchaseValidationErrorCode =
  | StrictDecimalParseErrorCode
  | 'UNSUPPORTED_CURRENCY'
  | 'BELOW_MINIMUM_AMOUNT'
  | 'EXCEEDS_MAXIMUM_AMOUNT'
  | 'BELOW_MINIMUM_CREDITS'
  | 'NON_INTEGER_CREDITS'
  | 'INVALID_EXCHANGE_RATE';

export interface CustomCreditPurchaseConfig {
  readonly currency?: string;
  readonly creditsPerUsd?: number;
  readonly minCreditPurchaseCents?: number;
  readonly minCreditPurchaseCredits?: number;
  readonly maxCreditPurchaseCents?: number | null;
  readonly maxDecimalPlaces?: number;
}

export interface CustomCreditPurchaseCalculationSuccess {
  readonly ok: true;
  readonly purchaseType: typeof InvoiceType.CREDIT_PURCHASE;
  readonly paymentOrderKind: typeof PaymentOrderKind.CREDIT_PACK;
  readonly mode: 'custom';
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
  readonly packageCode: null;
  readonly packageName: null;
  readonly creditPackageId: null;
}

export interface CustomCreditPurchaseCalculationFailure {
  readonly ok: false;
  readonly code: CustomCreditPurchaseValidationErrorCode;
  readonly message: string;
  readonly currency: string;
  readonly minAmountCents: number;
  readonly maxAmountCents: number | null;
}

export type CustomCreditPurchaseCalculationResult =
  CustomCreditPurchaseCalculationSuccess | CustomCreditPurchaseCalculationFailure;

export interface LifetimePurchaseQuote {
  readonly purchaseType: typeof InvoiceType.LIFETIME_PURCHASE;
  readonly paymentOrderKind: typeof PaymentOrderKind.LIFETIME_ACCESS;
  readonly activatesLifetimeAccess: true;
  readonly creditCategory: typeof CreditCategory.LIFETIME_COMPLIMENTARY;
  readonly amountCents: number;
  readonly amountDecimal: string;
  readonly amountDisplay: string;
  readonly currency: string;
  readonly complimentaryCredits: number;
}

/**
 * Strictly parses a user-supplied monetary amount into exact integer cents using
 * string + BigInt arithmetic (ZERO JavaScript floating-point math).
 *
 * Rejects:
 * - Non-string / non-number values, empty/whitespace strings, NaN, Infinity
 * - Non-numeric text, currency symbols, commas (ambiguous locale separators), scientific/hex notation, orphan dots
 * - Zero and negative values
 * - Decimal precision exceeding `maxDecimalPlaces` (default: 2)
 * - Values overflowing PostgreSQL INT4 safe storage bounds
 */
export function parseStrictDecimalAmountToCents(
  rawAmount: unknown,
  options?: { readonly maxDecimalPlaces?: number },
): StrictDecimalParseResult {
  const maxDecimalPlaces = Math.max(
    0,
    Math.min(2, Math.floor(options?.maxDecimalPlaces ?? MAX_CREDIT_PURCHASE_DECIMAL_PLACES)),
  );

  let rawText: string;
  if (typeof rawAmount === 'number') {
    if (!Number.isFinite(rawAmount)) {
      return {
        ok: false,
        code: 'INVALID_AMOUNT_FORMAT',
        message: 'Please enter a valid numeric USD amount (for example, 10, 25, or 15.50).',
      };
    }
    rawText = String(rawAmount);
    if (rawText.includes('e') || rawText.includes('E')) {
      return {
        ok: false,
        code: 'INVALID_AMOUNT_FORMAT',
        message: 'Scientific notation is not accepted. Please enter a standard numeric USD amount.',
      };
    }
  } else if (typeof rawAmount === 'string') {
    rawText = rawAmount.trim();
  } else {
    return {
      ok: false,
      code: 'INVALID_AMOUNT_FORMAT',
      message: 'Please enter a valid numeric USD amount (for example, 10, 25, or 15.50).',
    };
  }

  if (rawText.length === 0) {
    return {
      ok: false,
      code: 'INVALID_AMOUNT_FORMAT',
      message: 'Purchase amount cannot be empty. Please enter a USD amount of at least $10.',
    };
  }

  const match = STRICT_SIGNED_DECIMAL_PATTERN.exec(rawText);
  if (!match) {
    return {
      ok: false,
      code: 'INVALID_AMOUNT_FORMAT',
      message:
        'Invalid amount format. Enter numbers only using a dot for cents (for example, 10, 25, or 15.50).',
    };
  }

  const sign = match[1];
  const wholeDigits = match[2] ?? '0';
  const fracDigits = match[3] ?? '';

  if (sign === '-') {
    return {
      ok: false,
      code: 'ZERO_OR_NEGATIVE_AMOUNT',
      message: 'Purchase amount must be greater than zero.',
    };
  }

  if (fracDigits.length > maxDecimalPlaces) {
    return {
      ok: false,
      code: 'EXCESSIVE_DECIMAL_PRECISION',
      message:
        maxDecimalPlaces === 0
          ? 'Whole dollar amounts only are supported for credit purchases.'
          : `Purchase amounts support at most ${maxDecimalPlaces} decimal places (for example, 10.50).`,
    };
  }

  const paddedFrac = fracDigits.padEnd(2, '0');
  const amountCentsBigInt = BigInt(wholeDigits) * 100n + BigInt(paddedFrac);

  if (amountCentsBigInt <= 0n) {
    return {
      ok: false,
      code: 'ZERO_OR_NEGATIVE_AMOUNT',
      message: 'Purchase amount must be greater than zero.',
    };
  }

  if (amountCentsBigInt > MAX_SAFE_FINANCIAL_INT32_BIGINT) {
    return {
      ok: false,
      code: 'AMOUNT_OVERFLOW',
      message: 'Purchase amount exceeds the maximum supported single-transaction limit.',
    };
  }

  const amountCents = Number(amountCentsBigInt);
  return {
    ok: true,
    amountCents,
    amountDecimal: centsToDecimalString(amountCents),
  };
}

/**
 * Independently calculates whole-number credit quantity from exact integer cents and
 * configured `creditsPerUsd` using pure BigInt arithmetic:
 *
 *   credits = (amountCents * creditsPerUsd) / 100
 *
 * Rejects any amount that does not yield an exact whole number of credits.
 */
export function calculateCreditsForAmountCents(
  amountCents: number,
  creditsPerUsd = DEFAULT_CREDITS_PER_USD,
): CreditConversionResult {
  if (!Number.isSafeInteger(creditsPerUsd) || creditsPerUsd <= 0) {
    return {
      ok: false,
      code: 'INVALID_RATE',
      message: 'Configured credit exchange rate is invalid.',
    };
  }
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    return {
      ok: false,
      code: 'NON_INTEGER_CREDITS',
      message: 'Purchase amount must be a positive integer number of cents.',
    };
  }

  const scaled = BigInt(amountCents) * BigInt(creditsPerUsd);
  if (scaled % 100n !== 0n) {
    return {
      ok: false,
      code: 'NON_INTEGER_CREDITS',
      message: `That amount cannot be converted into an exact whole number of credits at the current exchange rate (${creditsPerUsd.toLocaleString('en-US')} credits per USD 1).`,
    };
  }

  const creditsBigInt = scaled / 100n;
  if (creditsBigInt <= 0n || creditsBigInt > MAX_SAFE_FINANCIAL_INT32_BIGINT) {
    return {
      ok: false,
      code: 'AMOUNT_OVERFLOW',
      message: 'Calculated credit quantity exceeds the maximum supported single-transaction limit.',
    };
  }

  return {
    ok: true,
    credits: Number(creditsBigInt),
  };
}

/**
 * Server-side validation & exact credit calculation for a custom credit purchase amount.
 * Never accepts or trusts any client-supplied credit quantity.
 */
export function calculateCustomCreditPurchase(
  input: {
    readonly rawAmount: unknown;
    readonly currency?: string;
  },
  config?: CustomCreditPurchaseConfig,
): CustomCreditPurchaseCalculationResult {
  const expectedCurrency = (config?.currency ?? 'USD').trim().toUpperCase();
  const creditsPerUsd = config?.creditsPerUsd ?? DEFAULT_CREDITS_PER_USD;
  const minAmountCents = Math.max(
    MIN_CREDIT_PURCHASE_CENTS,
    config?.minCreditPurchaseCents ?? MIN_CREDIT_PURCHASE_CENTS,
  );
  const minCredits = Math.max(
    MIN_CREDIT_PURCHASE_CREDITS,
    config?.minCreditPurchaseCredits ?? MIN_CREDIT_PURCHASE_CREDITS,
  );
  const maxAmountCents =
    config?.maxCreditPurchaseCents !== undefined && config.maxCreditPurchaseCents !== null
      ? config.maxCreditPurchaseCents
      : null;

  if (!Number.isSafeInteger(creditsPerUsd) || creditsPerUsd <= 0) {
    return {
      ok: false,
      code: 'INVALID_EXCHANGE_RATE',
      message: 'Credit exchange rate configuration is invalid.',
      currency: expectedCurrency,
      minAmountCents,
      maxAmountCents,
    };
  }

  const requestedCurrency = (input.currency ?? expectedCurrency).trim().toUpperCase();
  if (requestedCurrency !== expectedCurrency) {
    return {
      ok: false,
      code: 'UNSUPPORTED_CURRENCY',
      message: `Credit purchases must be denominated in ${expectedCurrency}.`,
      currency: expectedCurrency,
      minAmountCents,
      maxAmountCents,
    };
  }

  const parsed = parseStrictDecimalAmountToCents(input.rawAmount, {
    ...(config?.maxDecimalPlaces !== undefined
      ? { maxDecimalPlaces: config.maxDecimalPlaces }
      : {}),
  });
  if (!parsed.ok) {
    return {
      ok: false,
      code: parsed.code,
      message: parsed.message,
      currency: expectedCurrency,
      minAmountCents,
      maxAmountCents,
    };
  }

  if (parsed.amountCents < minAmountCents) {
    return {
      ok: false,
      code: 'BELOW_MINIMUM_AMOUNT',
      message: `Minimum credit purchase is ${formatCurrencyCents(minAmountCents, expectedCurrency)}.`,
      currency: expectedCurrency,
      minAmountCents,
      maxAmountCents,
    };
  }

  if (maxAmountCents !== null && parsed.amountCents > maxAmountCents) {
    return {
      ok: false,
      code: 'EXCEEDS_MAXIMUM_AMOUNT',
      message: `Maximum credit purchase is ${formatCurrencyCents(maxAmountCents, expectedCurrency)}.`,
      currency: expectedCurrency,
      minAmountCents,
      maxAmountCents,
    };
  }

  const conversion = calculateCreditsForAmountCents(parsed.amountCents, creditsPerUsd);
  if (!conversion.ok) {
    return {
      ok: false,
      code:
        conversion.code === 'INVALID_RATE'
          ? 'INVALID_EXCHANGE_RATE'
          : conversion.code === 'AMOUNT_OVERFLOW'
            ? 'AMOUNT_OVERFLOW'
            : 'NON_INTEGER_CREDITS',
      message: conversion.message,
      currency: expectedCurrency,
      minAmountCents,
      maxAmountCents,
    };
  }

  if (conversion.credits < minCredits) {
    return {
      ok: false,
      code: 'BELOW_MINIMUM_CREDITS',
      message: `Minimum credit purchase is ${minCredits.toLocaleString('en-US')} credits (${formatCurrencyCents(minAmountCents, expectedCurrency)}).`,
      currency: expectedCurrency,
      minAmountCents,
      maxAmountCents,
    };
  }

  return {
    ok: true,
    purchaseType: InvoiceType.CREDIT_PURCHASE,
    paymentOrderKind: PaymentOrderKind.CREDIT_PACK,
    mode: 'custom',
    activatesLifetimeAccess: false,
    creditCategory: CreditCategory.PURCHASED,
    amountCents: parsed.amountCents,
    amountDecimal: parsed.amountDecimal,
    amountDisplay: formatCurrencyCents(parsed.amountCents, expectedCurrency),
    currency: expectedCurrency,
    credits: conversion.credits,
    creditsPerUsd,
    minAmountCents,
    maxAmountCents,
    packageCode: null,
    packageName: null,
    creditPackageId: null,
  };
}

/**
 * Strictly separate lifetime access purchase quote builder.
 * A $500 lifetime purchase activates permanent access + exact configured complimentary credits
 * (default: 2,000) and is NEVER conflated with a $500 credit purchase (50,000 purchased credits).
 */
export function buildLifetimePurchaseQuote(config: {
  readonly lifetimePriceCents: number;
  readonly lifetimeCurrency: string;
  readonly lifetimeBonusCredits: number;
}): LifetimePurchaseQuote {
  const currency = config.lifetimeCurrency.trim().toUpperCase();
  return {
    purchaseType: InvoiceType.LIFETIME_PURCHASE,
    paymentOrderKind: PaymentOrderKind.LIFETIME_ACCESS,
    activatesLifetimeAccess: true,
    creditCategory: CreditCategory.LIFETIME_COMPLIMENTARY,
    amountCents: config.lifetimePriceCents,
    amountDecimal: centsToDecimalString(config.lifetimePriceCents),
    amountDisplay: formatCurrencyCents(config.lifetimePriceCents, currency),
    currency,
    complimentaryCredits: config.lifetimeBonusCredits,
  };
}
