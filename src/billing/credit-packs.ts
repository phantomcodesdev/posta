export const DEFAULT_CREDITS_PER_USD = 100; // Fixed exchange rate: USD 1 = 100 credits (USD 10 = 1,000 credits)
export const MIN_CREDIT_PURCHASE_CREDITS = 1_000;
export const MIN_CREDIT_PURCHASE_CENTS = 1_000; // USD 10.00 minimum purchase

export interface CreditPackDefinition {
  readonly id: string;
  readonly dbId?: string;
  readonly name: string;
  readonly label: string;
  readonly credits: number;
  readonly amountCents: number;
  readonly currency: string;
  readonly isActive: boolean;
  readonly displayOrder: number;
}

export interface CreditPricingRateConfig {
  readonly creditsPerUsd?: number;
  readonly minCreditPurchaseCredits?: number;
  readonly minCreditPurchaseCents?: number;
  readonly maxCreditPurchaseCents?: number | null;
  readonly currency?: string;
}

export type CreditPackageValidationResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code:
        | 'INVALID_CREDITS_AMOUNT'
        | 'BELOW_MINIMUM_CREDITS'
        | 'BELOW_MINIMUM_PRICE'
        | 'UNSUPPORTED_CURRENCY'
        | 'EXCHANGE_RATE_MISMATCH';
      readonly message: string;
    };

const MAX_SAFE_INT32_BIGINT = 2_147_483_647n;
const GENERAL_DECIMAL_PATTERN = /^(\d+)(?:\.(\d+))?$/;

function formatGroupedWholeDigits(wholeDigits: string): string {
  return wholeDigits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function formatCurrencyCents(amountCents: number, currency = 'USD'): string {
  if (!Number.isSafeInteger(amountCents)) {
    throw new RangeError(`amountCents must be a safe integer; received ${String(amountCents)}`);
  }
  const normalizedCurrency = currency.trim().toUpperCase();
  const isNegative = amountCents < 0;
  const absCents = BigInt(Math.abs(amountCents));
  const wholePart = absCents / 100n;
  const fracPart = absCents % 100n;
  const groupedWhole = formatGroupedWholeDigits(wholePart.toString());
  const formattedNumber =
    fracPart === 0n ? groupedWhole : `${groupedWhole}.${fracPart.toString().padStart(2, '0')}`;
  const signPrefix = isNegative ? '-' : '';

  if (normalizedCurrency === 'USD') {
    return `${signPrefix}$${formattedNumber}`;
  }
  return `${signPrefix}${normalizedCurrency} ${formattedNumber}`;
}

export function formatCreditPackLabel(
  credits: number,
  amountCents: number,
  currency = 'USD',
): string {
  return `${credits.toLocaleString('en-US')} Credits — ${formatCurrencyCents(amountCents, currency)}`;
}

/**
 * Computes the exact USD cents required for a given credit quantity under the configured
 * fixed exchange rate (default: 100 credits per USD 1.00, i.e., USD 10 = 1,000 credits)
 * using exact BigInt arithmetic (zero floating-point calculations).
 * Returns null if the credit amount does not convert cleanly into whole cents.
 */
export function calculateExpectedPriceCents(
  credits: number,
  creditsPerUsd = DEFAULT_CREDITS_PER_USD,
): number | null {
  if (
    !Number.isSafeInteger(credits) ||
    credits <= 0 ||
    !Number.isSafeInteger(creditsPerUsd) ||
    creditsPerUsd <= 0
  ) {
    return null;
  }
  const rate = BigInt(creditsPerUsd);
  const scaled = BigInt(credits) * 100n;
  if (scaled % rate !== 0n) {
    return null;
  }
  const cents = scaled / rate;
  if (cents <= 0n || cents > MAX_SAFE_INT32_BIGINT) {
    return null;
  }
  return Number(cents);
}

/**
 * Validates that a credit package obeys:
 * 1. Minimum purchase floor (never below USD 10 or below 1,000 credits).
 * 2. Strict consistency with the configured fixed exchange rate (no hidden discounts or bonus credits).
 */
export function validateCreditPackagePricing(
  input: {
    readonly credits: number;
    readonly amountCents: number;
    readonly currency: string;
  },
  config?: CreditPricingRateConfig,
): CreditPackageValidationResult {
  const creditsPerUsd = config?.creditsPerUsd ?? DEFAULT_CREDITS_PER_USD;
  const minCredits = Math.max(
    MIN_CREDIT_PURCHASE_CREDITS,
    config?.minCreditPurchaseCredits ?? MIN_CREDIT_PURCHASE_CREDITS,
  );
  const minPriceCents = Math.max(
    MIN_CREDIT_PURCHASE_CENTS,
    config?.minCreditPurchaseCents ?? MIN_CREDIT_PURCHASE_CENTS,
  );
  const expectedCurrency = (config?.currency ?? 'USD').trim().toUpperCase();

  if (!Number.isInteger(input.credits) || input.credits <= 0) {
    return {
      ok: false,
      code: 'INVALID_CREDITS_AMOUNT',
      message: 'Credit package quantity must be a positive integer.',
    };
  }

  if (input.credits < minCredits) {
    return {
      ok: false,
      code: 'BELOW_MINIMUM_CREDITS',
      message: `Minimum credit purchase is ${minCredits.toLocaleString('en-US')} credits (${formatCurrencyCents(minPriceCents, expectedCurrency)}).`,
    };
  }

  if (!Number.isInteger(input.amountCents) || input.amountCents < minPriceCents) {
    return {
      ok: false,
      code: 'BELOW_MINIMUM_PRICE',
      message: `Minimum credit purchase price is ${formatCurrencyCents(minPriceCents, expectedCurrency)} for ${minCredits.toLocaleString('en-US')} credits.`,
    };
  }

  const normalizedCurrency = input.currency.trim().toUpperCase();
  if (normalizedCurrency !== expectedCurrency) {
    return {
      ok: false,
      code: 'UNSUPPORTED_CURRENCY',
      message: `Credit package currency must be ${expectedCurrency}.`,
    };
  }

  const expectedCents = calculateExpectedPriceCents(input.credits, creditsPerUsd);
  if (expectedCents === null || expectedCents !== input.amountCents) {
    const expectedDisplay =
      expectedCents !== null
        ? formatCurrencyCents(expectedCents, expectedCurrency)
        : `exact multiple of ${creditsPerUsd} credits per USD 1`;
    return {
      ok: false,
      code: 'EXCHANGE_RATE_MISMATCH',
      message: `Package price ${formatCurrencyCents(input.amountCents, normalizedCurrency)} for ${input.credits.toLocaleString('en-US')} credits violates the fixed exchange rate (${creditsPerUsd} credits per USD 1; expected ${expectedDisplay}).`,
    };
  }

  return { ok: true };
}

/**
 * Authoritative initial fixed-rate credit packages:
 * USD 10 = 1,000 credits (USD 1 = 100 credits across every package — zero discounts or arbitrary pricing).
 */
export const CREDIT_PACKS: readonly CreditPackDefinition[] = [
  {
    id: 'pack_1000',
    name: '1,000 Credits',
    label: formatCreditPackLabel(1_000, 1_000, 'USD'),
    credits: 1_000,
    amountCents: 1_000,
    currency: 'USD',
    isActive: true,
    displayOrder: 1,
  },
  {
    id: 'pack_5000',
    name: '5,000 Credits',
    label: formatCreditPackLabel(5_000, 5_000, 'USD'),
    credits: 5_000,
    amountCents: 5_000,
    currency: 'USD',
    isActive: true,
    displayOrder: 2,
  },
  {
    id: 'pack_10000',
    name: '10,000 Credits',
    label: formatCreditPackLabel(10_000, 10_000, 'USD'),
    credits: 10_000,
    amountCents: 10_000,
    currency: 'USD',
    isActive: true,
    displayOrder: 3,
  },
  {
    id: 'pack_20000',
    name: '20,000 Credits',
    label: formatCreditPackLabel(20_000, 20_000, 'USD'),
    credits: 20_000,
    amountCents: 20_000,
    currency: 'USD',
    isActive: true,
    displayOrder: 4,
  },
  {
    id: 'pack_50000',
    name: '50,000 Credits',
    label: formatCreditPackLabel(50_000, 50_000, 'USD'),
    credits: 50_000,
    amountCents: 50_000,
    currency: 'USD',
    isActive: true,
    displayOrder: 5,
  },
  {
    id: 'pack_100000',
    name: '100,000 Credits',
    label: formatCreditPackLabel(100_000, 100_000, 'USD'),
    credits: 100_000,
    amountCents: 100_000,
    currency: 'USD',
    isActive: true,
    displayOrder: 6,
  },
] as const;

export function buildCreditPackFromRecord(record: {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly credits: number;
  readonly priceCents: number;
  readonly currency: string;
  readonly isActive: boolean;
  readonly displayOrder: number;
}): CreditPackDefinition {
  const currency = record.currency.trim().toUpperCase();
  return {
    id: record.code.trim().toLowerCase(),
    dbId: record.id,
    name: record.name,
    label: formatCreditPackLabel(record.credits, record.priceCents, currency),
    credits: record.credits,
    amountCents: record.priceCents,
    currency,
    isActive: record.isActive,
    displayOrder: record.displayOrder,
  };
}

export function findCreditPack(
  packId: string,
  packs: readonly CreditPackDefinition[] = CREDIT_PACKS,
): CreditPackDefinition | undefined {
  const normalized = packId.trim().toLowerCase();
  return packs.find((pack) => pack.id === normalized);
}

export function centsToDecimalString(amountCents: number): string {
  if (!Number.isSafeInteger(amountCents)) {
    throw new RangeError(`amountCents must be a safe integer; received ${String(amountCents)}`);
  }
  const sign = amountCents < 0 ? '-' : '';
  const absCents = BigInt(Math.abs(amountCents));
  const whole = absCents / 100n;
  const frac = absCents % 100n;
  return `${sign}${whole.toString()}.${frac.toString().padStart(2, '0')}`;
}

/**
 * Decimal-safe parser for non-negative provider amount strings (e.g., Heleket webhook
 * amounts such as "500.00" or "500.00000000"). Uses exact BigInt arithmetic with zero
 * floating-point multiplication and floors sub-cent fractions conservatively so an
 * underpayment (e.g., "499.999") can never round upward to pass a minimum threshold.
 */
export function parseDecimalAmountToCents(amount: string | number): number | null {
  let raw: string;
  if (typeof amount === 'number') {
    if (!Number.isFinite(amount) || amount < 0) {
      return null;
    }
    raw = String(amount);
    if (raw.includes('e') || raw.includes('E')) {
      return null;
    }
  } else {
    raw = amount.trim();
  }

  const match = GENERAL_DECIMAL_PATTERN.exec(raw);
  if (!match) {
    return null;
  }

  const wholeDigits = match[1] ?? '0';
  const fracDigits = match[2] ?? '';
  const twoDecimalFrac = fracDigits.slice(0, 2).padEnd(2, '0');
  const cents = BigInt(wholeDigits) * 100n + BigInt(twoDecimalFrac);
  if (cents > MAX_SAFE_INT32_BIGINT) {
    return null;
  }
  return Number(cents);
}
