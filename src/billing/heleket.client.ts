import { createHash, timingSafeEqual } from 'node:crypto';
import type { Logger } from 'pino';
import { z } from 'zod';
import { PaymentProvider } from '../generated/prisma/client.js';
import { AppError } from '../utils/errors.js';
import { redactSecrets, registerRuntimeSecret, sanitizeErrorForLog } from '../utils/redact.js';
import { centsToDecimalString, parseDecimalAmountToCents } from './credit-packs.js';
import type {
  CreateProviderInvoiceInput,
  NormalizedProviderPaymentStatus,
  PaymentProviderAdapter,
  ProviderInvoiceResult,
  ProviderPaymentInfoResult,
  ProviderPaymentServiceInfo,
  ProviderVerifiedWebhookPayload,
  ProviderWebhookVerificationResult,
  SendTestPaymentWebhookInput,
} from './payment-provider.js';

export type HeleketNormalizedStatus = NormalizedProviderPaymentStatus;
export type CreateHeleketInvoiceInput = CreateProviderInvoiceInput;
export type HeleketInvoiceResult = ProviderInvoiceResult;
export type HeleketPaymentInfoResult = ProviderPaymentInfoResult;
export type HeleketPaymentServiceInfo = ProviderPaymentServiceInfo;
export type HeleketVerifiedWebhookPayload = ProviderVerifiedWebhookPayload;
export type HeleketWebhookVerificationResult = ProviderWebhookVerificationResult;
export type HeleketClient = PaymentProviderAdapter;

export interface CreateHeleketClientOptions {
  readonly merchantId?: string | undefined;
  readonly paymentApiKey?: string | undefined;
  readonly apiBaseUrl?: string;
  readonly defaultCallbackUrl?: string | undefined;
  readonly allowedWebhookIps?: readonly string[];
  readonly defaultInvoiceLifetimeSeconds?: number;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly logger: Logger;
}

/**
 * Official Heleket REST API endpoint (verified from https://doc.heleket.hk/general/request-format.md).
 */
export const DEFAULT_HELEKET_BASE_URL = 'https://api.heleket.hk';
export const OFFICIAL_HELEKET_WEBHOOK_IP = '31.133.220.8';
export const MIN_HELEKET_INVOICE_LIFETIME_SECONDS = 300;
export const MAX_HELEKET_INVOICE_LIFETIME_SECONDS = 43_200;
export const DEFAULT_HELEKET_INVOICE_LIFETIME_SECONDS = 3_600;

const DEFAULT_HELEKET_TIMEOUT_MS = 15_000;
const PLACEHOLDER_CREDENTIAL_MARKERS = [
  'replace-with',
  'replace_with',
  'your_merchant',
  'changeme',
];

const nullableStringOrNumber = z
  .union([z.string(), z.number()])
  .nullable()
  .optional()
  .transform((v) => (v === null || v === undefined ? null : String(v)));

const httpsUrlSchema = z.url().refine((value) => {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}, 'Payment URL must use https://');

const heleketInvoiceResponseSchema = z.object({
  state: z.number().optional().default(0),
  result: z.object({
    uuid: z.string().min(1),
    order_id: z.string().min(1),
    url: httpsUrlSchema,
    amount: nullableStringOrNumber,
    currency: z.string().min(1).nullable().optional(),
    payment_status: z.string().min(1).optional(),
    status: z.string().min(1).optional(),
    network: z.string().nullable().optional(),
    payer_currency: z.string().nullable().optional(),
    expired_at: z.union([z.number(), z.string()]).nullable().optional(),
  }),
});

const heleketPaymentInfoResponseSchema = z.object({
  state: z.number().optional().default(0),
  result: z.object({
    uuid: z.string().min(1),
    order_id: z.string().min(1),
    payment_status: z.string().min(1).optional(),
    status: z.string().min(1).optional(),
    amount: z.union([z.string(), z.number()]).transform((v) => String(v)),
    currency: z.string().min(1),
    payment_amount: nullableStringOrNumber,
    payment_amount_usd: nullableStringOrNumber,
    payer_currency: z.string().nullable().optional(),
    currency_paid: z.string().nullable().optional(),
    network: z.string().nullable().optional(),
    from: z.string().nullable().optional(),
    txid: z.string().nullable().optional(),
    additional_data: z.string().nullable().optional(),
    expired_at: z.union([z.number(), z.string()]).nullable().optional(),
    is_final: z.boolean().optional().default(false),
  }),
});

const heleketServicesResponseSchema = z.object({
  state: z.number().optional().default(0),
  result: z.array(
    z.object({
      network: z.string().min(1),
      currency: z.string().min(1),
      is_available: z.boolean(),
      limit: z.object({
        min_amount: z.union([z.string(), z.number()]).transform((v) => String(v)),
        max_amount: z.union([z.string(), z.number()]).transform((v) => String(v)),
      }),
      commission: z.object({
        fee_amount: z.union([z.string(), z.number()]).transform((v) => String(v)),
        percent: z.union([z.string(), z.number()]).transform((v) => String(v)),
      }),
    }),
  ),
});

const heleketGenericAckSchema = z.object({
  state: z.number().optional().default(0),
});

const positiveDecimalStringSchema = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^\d+(?:\.\d{1,18})?$/.test(v) && /[1-9]/.test(v), {
    message: 'Amount must be a positive decimal string',
  });

const nonNegativeNullableDecimalSchema = z
  .union([z.string(), z.number()])
  .nullable()
  .optional()
  .transform((v) => {
    if (v === null || v === undefined) return null;
    const trimmed = String(v).trim();
    return trimmed.length === 0 ? null : trimmed;
  })
  .refine((v) => v === null || /^\d+(?:\.\d{1,18})?$/.test(v), {
    message: 'Payment amount must be a non-negative decimal string',
  });

const heleketStatusTokenSchema = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9_]{1,40}$/i, 'Invalid payment status token');

const heleketCurrencyCodeSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9]{2,12}$/, 'Invalid currency code');

const heleketMd5SignatureSchema = z
  .string()
  .trim()
  .regex(/^[a-f0-9]{32}$/i, 'Invalid Heleket MD5 signature format');

const heleketWebhookPayloadSchema = z.looseObject({
  type: z.string().trim().optional().default('payment'),
  uuid: z.string().trim().min(1).max(128),
  order_id: z.string().trim().min(1).max(128),
  status: heleketStatusTokenSchema,
  amount: positiveDecimalStringSchema,
  currency: heleketCurrencyCodeSchema,
  payment_amount: nonNegativeNullableDecimalSchema,
  payment_amount_usd: nonNegativeNullableDecimalSchema,
  merchant_amount: nonNegativeNullableDecimalSchema,
  payer_currency: z.string().trim().nullable().optional(),
  network: z.string().trim().nullable().optional(),
  from: z.string().trim().nullable().optional(),
  txid: z.string().trim().nullable().optional(),
  additional_data: z.string().nullable().optional(),
  expired_at: z.union([z.number(), z.string()]).nullable().optional(),
  is_final: z.boolean().optional().default(false),
  sign: heleketMd5SignatureSchema,
});

function isPlaceholderCredential(value: string | undefined): boolean {
  if (!value) {
    return true;
  }
  const lower = value.trim().toLowerCase();
  if (lower.length === 0) {
    return true;
  }
  return PLACEHOLDER_CREDENTIAL_MARKERS.some((marker) => lower.includes(marker));
}

/**
 * Computes official Heleket API v1 signature:
 * `md5(base64_encode(jsonBody) + paymentApiKey)` (lowercase hex).
 */
export function computeHeleketSignature(jsonPayload: string, paymentApiKey: string): string {
  const base64Body = Buffer.from(jsonPayload, 'utf8').toString('base64');
  return createHash('md5').update(`${base64Body}${paymentApiKey}`, 'utf8').digest('hex');
}

/**
 * Computes a deterministic webhook event key for idempotency and replay deduplication.
 * Because Heleket webhooks do not carry an external event_id header/field, we derive
 * a stable SHA-256 fingerprint over the immutable event attributes.
 */
export function buildHeleketWebhookEventKey(input: {
  readonly providerInvoiceId: string;
  readonly orderNumber: string;
  readonly providerStatus: string;
  readonly amount: string;
  readonly currency: string;
  readonly paymentAmount: string | null;
  readonly paymentAmountUsd: string | null;
  readonly network: string | null;
  readonly txHash: string | null;
  readonly isFinal: boolean;
}): string {
  const canonical = [
    'heleket',
    input.providerInvoiceId.trim(),
    input.orderNumber.trim(),
    input.providerStatus.trim().toLowerCase(),
    input.amount.trim(),
    input.currency.trim().toUpperCase(),
    (input.paymentAmount ?? '').trim(),
    (input.paymentAmountUsd ?? '').trim(),
    (input.network ?? '').trim().toLowerCase(),
    (input.txHash ?? '').trim(),
    input.isFinal ? '1' : '0',
  ].join('|');

  const digest = createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 32);
  return `hk_evt_${digest}`;
}

function timingSafeHexEquals(expectedHex: string, actualHex: string): boolean {
  const expectedNorm = expectedHex.trim().toLowerCase();
  const actualNorm = actualHex.trim().toLowerCase();
  if (expectedNorm.length !== actualNorm.length || expectedNorm.length === 0) {
    return false;
  }
  const a = Buffer.from(expectedNorm, 'utf8');
  const b = Buffer.from(actualNorm, 'utf8');
  return timingSafeEqual(a, b);
}

/**
 * Strips the `"sign":"..."` property directly from raw JSON bytes so PHP-style
 * JSON formatting (`\/` escaped slashes, key ordering, numeric formatting) is preserved.
 */
export function stripSignPropertyFromRawJson(rawBody: string): string | null {
  const strippedTrailing = rawBody.replace(/,\s*"sign"\s*:\s*"[^"]*"\s*(?=\})/, '');
  if (strippedTrailing !== rawBody) {
    return strippedTrailing;
  }
  const strippedLeading = rawBody.replace(/"sign"\s*:\s*"[^"]*"\s*,\s*/, '');
  if (strippedLeading !== rawBody) {
    return strippedLeading;
  }
  return null;
}

/**
 * Maps all 14 official Heleket payment statuses (https://doc.heleket.hk/methods/payments/payment-statuses.md)
 * into our normalized internal provider statuses:
 * - `paid` -> `paid`
 * - `paid_over` -> `overpaid`
 * - `wrong_amount`, `wrong_amount_waiting` -> `underpaid`
 * - `check`, `process`, `confirm_check` -> `pending`
 * - `cancel` -> `cancelled` (refined to `EXPIRED` by BillingService when invoice expired_at passed)
 * - `expired` -> `expired`
 * - `fail` -> `failed`
 * - `system_fail`, `locked` (AML lock), `refund_process`, `refund_fail` -> `review_required`
 * - `disputed` -> `disputed`
 * - `refund_paid`, `reversed`, `chargeback` -> `reversed`
 * - Unknown statuses -> `review_required` (fail-safe; never auto-grant benefits)
 */
export function classifyHeleketStatus(rawStatus: string): HeleketNormalizedStatus {
  const normalized = rawStatus.trim().toLowerCase();
  if (normalized === 'paid') {
    return 'paid';
  }
  if (normalized === 'paid_over') {
    return 'overpaid';
  }
  if (normalized === 'wrong_amount' || normalized === 'wrong_amount_waiting') {
    return 'underpaid';
  }
  if (normalized === 'check' || normalized === 'process' || normalized === 'confirm_check') {
    return 'pending';
  }
  if (normalized === 'cancel') {
    return 'cancelled';
  }
  if (normalized === 'expired') {
    return 'expired';
  }
  if (normalized === 'fail') {
    return 'failed';
  }
  if (normalized === 'refund_paid' || normalized === 'reversed' || normalized === 'chargeback') {
    return 'reversed';
  }
  if (normalized === 'disputed') {
    return 'disputed';
  }
  if (
    normalized === 'system_fail' ||
    normalized === 'locked' ||
    normalized === 'refund_process' ||
    normalized === 'refund_fail'
  ) {
    return 'review_required';
  }
  return 'review_required';
}

function parseExpiryDate(expiredAt: number | string | null | undefined): Date | null {
  if (expiredAt === null || expiredAt === undefined) {
    return null;
  }
  const numeric = typeof expiredAt === 'number' ? expiredAt : Number(expiredAt);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return null;
  }
  const ms = numeric > 1_000_000_000_000 ? numeric : numeric * 1_000;
  return new Date(ms);
}

function normalizeSourceIp(sourceIp: string): string {
  const trimmed = sourceIp.trim();
  return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
}

function clampInvoiceLifetimeSeconds(seconds: number): number {
  const rounded = Math.floor(seconds);
  return Math.min(
    MAX_HELEKET_INVOICE_LIFETIME_SECONDS,
    Math.max(MIN_HELEKET_INVOICE_LIFETIME_SECONDS, rounded),
  );
}

export function createHeleketClient(options: CreateHeleketClientOptions): HeleketClient {
  const merchantId = !isPlaceholderCredential(options.merchantId)
    ? options.merchantId?.trim()
    : undefined;
  const paymentApiKey = !isPlaceholderCredential(options.paymentApiKey)
    ? options.paymentApiKey?.trim()
    : undefined;
  if (paymentApiKey) {
    registerRuntimeSecret(paymentApiKey);
  }
  const apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_HELEKET_BASE_URL).replace(/\/+$/, '');
  const defaultCallbackUrl = options.defaultCallbackUrl?.trim() || undefined;
  const allowedIps = new Set(
    (options.allowedWebhookIps ?? []).map(normalizeSourceIp).filter((ip) => ip.length > 0),
  );
  const defaultLifetimeSeconds = clampInvoiceLifetimeSeconds(
    options.defaultInvoiceLifetimeSeconds ?? DEFAULT_HELEKET_INVOICE_LIFETIME_SECONDS,
  );
  const timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_HELEKET_TIMEOUT_MS);
  const fetchImpl = options.fetchImpl ?? fetch;
  const { logger } = options;

  const requireCredentials = (): {
    readonly merchantId: string;
    readonly paymentApiKey: string;
  } => {
    if (!merchantId || !paymentApiKey) {
      throw new AppError(
        'Heleket payment provider is not configured (HELEKET_MERCHANT_ID and HELEKET_PAYMENT_API_KEY are required).',
        'HELEKET_NOT_CONFIGURED',
      );
    }
    return { merchantId, paymentApiKey };
  };

  const postSigned = async (
    endpointPath: string,
    body: Record<string, unknown>,
  ): Promise<unknown> => {
    const creds = requireCredentials();
    const jsonBody = JSON.stringify(body);
    const sign = computeHeleketSignature(jsonBody, creds.paymentApiKey);
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    timer.unref();

    try {
      const response = await fetchImpl(`${apiBaseUrl}${endpointPath}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          merchant: creds.merchantId,
          sign,
        },
        body: jsonBody,
        signal: controller.signal,
      });

      const responseText = await response.text();
      if (!response.ok) {
        logger.error(
          {
            component: 'heleket-client',
            endpointPath,
            statusCode: response.status,
          },
          'Heleket API returned non-2xx HTTP status',
        );
        throw new AppError(
          `Heleket payment request failed with HTTP ${response.status}`,
          'HELEKET_API_ERROR',
        );
      }

      let decoded: unknown;
      try {
        decoded = JSON.parse(responseText) as unknown;
      } catch {
        logger.error(
          { component: 'heleket-client', endpointPath, statusCode: response.status },
          'Heleket API returned malformed non-JSON body',
        );
        throw new AppError(
          'Heleket returned an invalid non-JSON response.',
          'HELEKET_INVALID_RESPONSE',
        );
      }

      if (
        typeof decoded === 'object' &&
        decoded !== null &&
        'state' in decoded &&
        typeof (decoded as { readonly state?: unknown }).state === 'number' &&
        (decoded as { readonly state: number }).state !== 0
      ) {
        const message =
          'message' in decoded &&
          typeof (decoded as { readonly message?: unknown }).message === 'string'
            ? redactSecrets((decoded as { readonly message: string }).message)
            : 'Heleket rejected the API request (state != 0)';
        throw new AppError(`Heleket API error: ${message}`, 'HELEKET_API_ERROR');
      }

      return decoded;
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      logger.error(
        { component: 'heleket-client', endpointPath, err: sanitizeErrorForLog(error) },
        'Heleket API request failed',
      );
      throw new AppError(
        'Payment provider is temporarily unavailable. Please try again in a moment.',
        'HELEKET_UNAVAILABLE',
        true,
        { cause: error },
      );
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    provider: PaymentProvider.HELEKET,

    isConfigured(): boolean {
      return Boolean(merchantId && paymentApiKey);
    },

    async createInvoice(input: CreateHeleketInvoiceInput): Promise<HeleketInvoiceResult> {
      const callbackUrl = input.callbackUrl ?? defaultCallbackUrl;
      const lifetime = clampInvoiceLifetimeSeconds(input.lifetimeSeconds ?? defaultLifetimeSeconds);
      const requestBody: Record<string, unknown> = {
        amount: centsToDecimalString(input.amountCents),
        currency: input.currency.trim().toUpperCase(),
        order_id: input.orderNumber,
        lifetime,
        is_payment_multiple: input.isPaymentMultiple ?? true,
        // Never allow silent underpayments to auto-pass as paid.
        accuracy_payment_percent: input.accuracyPaymentPercent ?? 0,
        ...(input.network ? { network: input.network.trim() } : {}),
        ...(input.toCurrency ? { to_currency: input.toCurrency.trim().toUpperCase() } : {}),
        ...(callbackUrl ? { url_callback: callbackUrl } : {}),
        ...(input.urlReturn ? { url_return: input.urlReturn } : {}),
        ...(input.urlSuccess ? { url_success: input.urlSuccess } : {}),
        ...(input.additionalData ? { additional_data: input.additionalData.slice(0, 255) } : {}),
      };

      const raw = await postSigned('/v1/payment', requestBody);
      const parsed = heleketInvoiceResponseSchema.safeParse(raw);
      if (!parsed.success || parsed.data.state !== 0) {
        logger.error(
          { component: 'heleket-client', orderNumber: input.orderNumber },
          'Heleket createInvoice response did not match expected schema',
        );
        throw new AppError(
          'Heleket returned an invalid invoice response.',
          'HELEKET_INVALID_RESPONSE',
        );
      }

      const result = parsed.data.result;
      if (result.order_id !== input.orderNumber) {
        logger.error(
          {
            component: 'heleket-client',
            expectedOrderNumber: input.orderNumber,
            returnedOrderNumber: result.order_id,
          },
          'Heleket createInvoice response order_id did not match requested internal invoice',
        );
        throw new AppError(
          'Heleket returned an invoice response for a different order reference.',
          'HELEKET_INVALID_RESPONSE',
        );
      }

      if (result.amount !== null) {
        const returnedAmountCents = parseDecimalAmountToCents(result.amount);
        if (returnedAmountCents === null || returnedAmountCents !== input.amountCents) {
          logger.error(
            {
              component: 'heleket-client',
              orderNumber: input.orderNumber,
              expectedAmountCents: input.amountCents,
              returnedAmountCents,
            },
            'Heleket createInvoice response amount did not match requested invoice amount',
          );
          throw new AppError(
            'Heleket returned an invoice amount that does not match the requested amount.',
            'HELEKET_INVALID_RESPONSE',
          );
        }
      }

      if (
        result.currency &&
        result.currency.trim().toUpperCase() !== input.currency.trim().toUpperCase()
      ) {
        logger.error(
          {
            component: 'heleket-client',
            orderNumber: input.orderNumber,
            expectedCurrency: input.currency.trim().toUpperCase(),
            returnedCurrency: result.currency.trim().toUpperCase(),
          },
          'Heleket createInvoice response currency did not match requested invoice currency',
        );
        throw new AppError(
          'Heleket returned an invoice currency that does not match the requested currency.',
          'HELEKET_INVALID_RESPONSE',
        );
      }

      return {
        provider: PaymentProvider.HELEKET,
        providerInvoiceId: result.uuid,
        orderNumber: result.order_id,
        paymentUrl: result.url,
        providerStatus: result.payment_status ?? result.status ?? 'check',
        network: result.network ?? null,
        payerCurrency: result.payer_currency ?? null,
        expiresAt: parseExpiryDate(result.expired_at),
      };
    },

    async getPaymentInfo(input: {
      readonly providerInvoiceId?: string;
      readonly orderNumber?: string;
    }): Promise<HeleketPaymentInfoResult> {
      if (!input.providerInvoiceId && !input.orderNumber) {
        throw new AppError(
          'Either providerInvoiceId or orderNumber is required for Heleket payment lookup.',
          'INVALID_PAYMENT_LOOKUP',
        );
      }

      const body: Record<string, unknown> = {};
      if (input.providerInvoiceId) {
        body['uuid'] = input.providerInvoiceId;
      }
      if (input.orderNumber) {
        body['order_id'] = input.orderNumber;
      }

      const raw = await postSigned('/v1/payment/info', body);
      const parsed = heleketPaymentInfoResponseSchema.safeParse(raw);
      if (!parsed.success || parsed.data.state !== 0) {
        throw new AppError(
          'Heleket returned an invalid payment info response.',
          'HELEKET_INVALID_RESPONSE',
        );
      }

      const result = parsed.data.result;
      const rawStatus = result.payment_status ?? result.status ?? 'check';
      return {
        provider: PaymentProvider.HELEKET,
        providerInvoiceId: result.uuid,
        orderNumber: result.order_id,
        providerStatus: rawStatus,
        normalizedStatus: classifyHeleketStatus(rawStatus),
        amount: result.amount,
        currency: result.currency.toUpperCase(),
        paymentAmount: result.payment_amount,
        paymentAmountUsd: result.payment_amount_usd,
        paymentCurrency: result.payer_currency ?? result.currency_paid ?? null,
        network: result.network ?? null,
        txHash: result.txid ?? null,
        payerAddress: result.from ?? null,
        additionalData: result.additional_data ?? null,
        expiresAt: parseExpiryDate(result.expired_at),
        isFinal: result.is_final,
      };
    },

    async listPaymentServices(): Promise<readonly HeleketPaymentServiceInfo[]> {
      const raw = await postSigned('/v1/payment/services', {});
      const parsed = heleketServicesResponseSchema.safeParse(raw);
      if (!parsed.success || parsed.data.state !== 0) {
        throw new AppError(
          'Heleket returned an invalid payment services response.',
          'HELEKET_INVALID_RESPONSE',
        );
      }

      return parsed.data.result.map((entry) => ({
        network: entry.network,
        currency: entry.currency.toUpperCase(),
        isAvailable: entry.is_available,
        minAmount: entry.limit.min_amount,
        maxAmount: entry.limit.max_amount,
        feeAmount: entry.commission.fee_amount,
        commissionPercent: entry.commission.percent,
      }));
    },

    async resendWebhook(input: {
      readonly providerInvoiceId?: string;
      readonly orderNumber?: string;
    }): Promise<void> {
      if (!input.providerInvoiceId && !input.orderNumber) {
        throw new AppError(
          'Either providerInvoiceId or orderNumber is required to resend a Heleket webhook.',
          'INVALID_WEBHOOK_RESEND',
        );
      }
      const body: Record<string, unknown> = {};
      if (input.providerInvoiceId) {
        body['uuid'] = input.providerInvoiceId;
      }
      if (input.orderNumber) {
        body['order_id'] = input.orderNumber;
      }

      const raw = await postSigned('/v1/payment/resend', body);
      const parsed = heleketGenericAckSchema.safeParse(raw);
      if (!parsed.success || parsed.data.state !== 0) {
        throw new AppError(
          'Heleket resend webhook request returned an invalid response.',
          'HELEKET_INVALID_RESPONSE',
        );
      }
    },

    async sendTestPaymentWebhook(input: SendTestPaymentWebhookInput): Promise<void> {
      const body: Record<string, unknown> = {
        url_callback: input.callbackUrl,
        currency: input.currency.trim().toUpperCase(),
        network: input.network.trim().toLowerCase(),
        status: input.status.trim().toLowerCase(),
        ...(input.providerInvoiceId ? { uuid: input.providerInvoiceId } : {}),
        ...(input.orderNumber ? { order_id: input.orderNumber } : {}),
      };

      const raw = await postSigned('/v1/test-webhook/payment', body);
      const parsed = heleketGenericAckSchema.safeParse(raw);
      if (!parsed.success || parsed.data.state !== 0) {
        throw new AppError(
          'Heleket test webhook request returned an invalid response.',
          'HELEKET_INVALID_RESPONSE',
        );
      }
    },

    verifyWebhook(rawBody: string, sourceIp?: string): HeleketWebhookVerificationResult {
      if (!paymentApiKey) {
        return {
          ok: false,
          reason: 'HELEKET_NOT_CONFIGURED',
          detail: 'HELEKET_PAYMENT_API_KEY is not configured',
        };
      }

      if (allowedIps.size > 0) {
        const normalizedIp = sourceIp ? normalizeSourceIp(sourceIp) : '';
        if (!normalizedIp || !allowedIps.has(normalizedIp)) {
          return {
            ok: false,
            reason: 'IP_NOT_ALLOWED',
            detail: `Webhook source IP "${normalizedIp || 'unknown'}" is not in HELEKET_ALLOWED_WEBHOOK_IPS`,
          };
        }
      }

      if (rawBody.trim().length === 0) {
        return {
          ok: false,
          reason: 'INVALID_JSON',
          detail: 'Webhook body is empty',
        };
      }

      let parsedRaw: unknown;
      try {
        parsedRaw = JSON.parse(rawBody) as unknown;
      } catch {
        return {
          ok: false,
          reason: 'INVALID_JSON',
          detail: 'Webhook body is not valid JSON',
        };
      }

      if (typeof parsedRaw !== 'object' || parsedRaw === null || Array.isArray(parsedRaw)) {
        return {
          ok: false,
          reason: 'INVALID_PAYLOAD',
          detail: 'Webhook payload must be a JSON object',
        };
      }

      const record = parsedRaw as Record<string, unknown>;
      const incomingSign = record['sign'];
      if (typeof incomingSign !== 'string' || incomingSign.trim().length === 0) {
        return {
          ok: false,
          reason: 'MISSING_SIGNATURE',
          detail: 'Webhook payload is missing required "sign" field',
        };
      }
      if (!heleketMd5SignatureSchema.safeParse(incomingSign).success) {
        return {
          ok: false,
          reason: 'INVALID_SIGNATURE',
          detail: 'Heleket webhook signature format is invalid (expected 32-char hex MD5)',
        };
      }

      // Compute expected signature against PHP slash-escaped JSON (official Heleket PHP json_encode),
      // standard JSON.stringify, and raw byte-stripped JSON — comparing strictly in constant time.
      const withoutSignObj: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(record)) {
        if (key !== 'sign') {
          withoutSignObj[key] = value;
        }
      }

      const candidatePayloads: string[] = [
        JSON.stringify(withoutSignObj).replaceAll('/', '\\/'),
        JSON.stringify(withoutSignObj),
      ];
      const rawStripped = stripSignPropertyFromRawJson(rawBody);
      if (rawStripped) {
        candidatePayloads.push(rawStripped);
      }

      const signatureMatches = candidatePayloads.some((candidate) =>
        timingSafeHexEquals(computeHeleketSignature(candidate, paymentApiKey), incomingSign),
      );

      if (!signatureMatches) {
        return {
          ok: false,
          reason: 'INVALID_SIGNATURE',
          detail: 'Heleket webhook signature verification failed',
        };
      }

      const validated = heleketWebhookPayloadSchema.safeParse(record);
      if (!validated.success) {
        return {
          ok: false,
          reason: 'INVALID_PAYLOAD',
          detail: 'Verified Heleket webhook payload failed schema validation',
        };
      }

      const data = validated.data;
      if (data.type && data.type.toLowerCase() !== 'payment') {
        return {
          ok: false,
          reason: 'INVALID_PAYLOAD',
          detail: `Unsupported Heleket webhook type "${data.type}" (expected "payment")`,
        };
      }

      const normalizedCurrency = data.currency.toUpperCase();
      const paymentAmount = data.payment_amount;
      const paymentAmountUsd = data.payment_amount_usd;
      const network = data.network ?? null;
      const txHash = data.txid ?? null;

      const eventKey = buildHeleketWebhookEventKey({
        providerInvoiceId: data.uuid,
        orderNumber: data.order_id,
        providerStatus: data.status,
        amount: data.amount,
        currency: normalizedCurrency,
        paymentAmount,
        paymentAmountUsd,
        network,
        txHash,
        isFinal: data.is_final,
      });

      return {
        ok: true,
        payload: {
          provider: PaymentProvider.HELEKET,
          webhookType: data.type.toLowerCase(),
          eventKey,
          providerInvoiceId: data.uuid,
          orderNumber: data.order_id,
          providerStatus: data.status,
          normalizedStatus: classifyHeleketStatus(data.status),
          amount: data.amount,
          currency: normalizedCurrency,
          paymentAmount,
          paymentAmountUsd,
          paymentCurrency: data.payer_currency ?? null,
          network,
          txHash,
          payerAddress: data.from ?? null,
          additionalData: data.additional_data ?? null,
          expiresAt: parseExpiryDate(data.expired_at),
          isFinal: data.is_final,
          rawPayload: withoutSignObj,
        },
      };
    },
  };
}
