import dotenv from 'dotenv';
import { z } from 'zod';
import { MIN_CREDIT_PURCHASE_CENTS } from '../billing/credit-packs.js';
import { parseStrictDecimalAmountToCents } from '../billing/credit-purchase-calculator.js';
import { ConfigValidationError, type ConfigValidationIssue } from '../utils/errors.js';
import { registerRuntimeSecret } from '../utils/redact.js';
import type { LogLevel, NodeEnv } from '../types/index.js';

export type ProcessRole = 'all' | 'receiver' | 'worker';
export type TelegramMode = 'polling' | 'webhook';
export type TranslationProviderName = 'openai' | 'gemini';
export type TranslationFailurePolicy = 'retry' | 'hold' | 'skip';
export type EditFailureFallbackPolicy =
  'record_only' | 'send_correction_reply' | 'delete_and_resend';

const POSTGRES_PROTOCOLS = new Set(['postgres:', 'postgresql:']);
const REDIS_PROTOCOLS = new Set(['redis:', 'rediss:']);
const HTTPS_PROTOCOLS = new Set(['https:']);
const HTTP_OR_HTTPS_PROTOCOLS = new Set(['http:', 'https:']);
const BOT_TOKEN_PATTERN = /^\d+:[A-Za-z0-9_-]{20,}$/;
const WEBHOOK_SECRET_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;
const WEBHOOK_PATH_PATTERN = /^\/[A-Za-z0-9/_-]*$/;

function emptyStringToUndefined(value: unknown): unknown {
  if (typeof value === 'string' && value.trim() === '') {
    return undefined;
  }
  return value;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
  '100.100.100.200',
  '0.0.0.0',
]);
const PLACEHOLDER_SECRET_MARKERS = [
  'replace-with',
  'replace_with',
  'changeme',
  'your_telegram_bot_token',
  'example-secret',
] as const;

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase());
}

function isBlockedSsrfUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    const host = parsed.hostname.trim().toLowerCase();
    return BLOCKED_METADATA_HOSTS.has(host) || host.startsWith('169.254.');
  } catch {
    return true;
  }
}

function looksLikePlaceholderSecret(value: string): boolean {
  const lower = value.trim().toLowerCase();
  return PLACEHOLDER_SECRET_MARKERS.some((marker) => lower.includes(marker));
}

export const ADMIN_PASSWORD_PLACEHOLDER = 'replace_with_a_long_random_password';
export const MIN_ADMIN_PASSWORD_LENGTH = 12;

/**
 * Validates that ADMIN_PASSWORD is configured with a non-placeholder secret
 * of sufficient length. Always fails closed when missing, empty, short, or placeholder.
 */
export function isValidConfiguredAdminPassword(raw: string | undefined): raw is string {
  if (typeof raw !== 'string') {
    return false;
  }
  const trimmed = raw.trim();
  if (trimmed.length < MIN_ADMIN_PASSWORD_LENGTH) {
    return false;
  }
  if (trimmed.toLowerCase() === ADMIN_PASSWORD_PLACEHOLDER || looksLikePlaceholderSecret(trimmed)) {
    return false;
  }
  return true;
}

function isUrlWithProtocols(value: string, allowedProtocols: ReadonlySet<string>): boolean {
  try {
    const parsed = new URL(value);
    return allowedProtocols.has(parsed.protocol);
  } catch {
    return false;
  }
}

const postgresUrlSchema = z
  .string({ error: 'must be set' })
  .min(1, 'must not be empty')
  .refine(
    (value) => isUrlWithProtocols(value, POSTGRES_PROTOCOLS),
    'must be a valid postgresql:// or postgres:// URL',
  );

const redisUrlSchema = z
  .string({ error: 'must be set' })
  .min(1, 'must not be empty')
  .refine(
    (value) => isUrlWithProtocols(value, REDIS_PROTOCOLS),
    'must be a valid redis:// or rediss:// URL',
  );

const optionalPostgresUrlSchema = z.preprocess(
  emptyStringToUndefined,
  postgresUrlSchema.optional(),
);

const optionalWebhookSecretSchema = z.preprocess(
  emptyStringToUndefined,
  z
    .string()
    .regex(
      WEBHOOK_SECRET_PATTERN,
      'must be 16-256 characters using only letters, numbers, underscores, or hyphens',
    )
    .optional(),
);

const optionalWebhookDomainSchema = z.preprocess(
  emptyStringToUndefined,
  z
    .string()
    .refine((value) => isUrlWithProtocols(value, HTTPS_PROTOCOLS), 'must be a valid https:// URL')
    .optional(),
);

const optionalWebhookPathSchema = z.preprocess(
  emptyStringToUndefined,
  z
    .string()
    .regex(WEBHOOK_PATH_PATTERN, 'must start with / and contain only URL-safe path characters')
    .optional(),
);

const optionalTelegramModeSchema = z.preprocess(
  emptyStringToUndefined,
  z.enum(['polling', 'webhook']).optional(),
);

const optionalLogLevelSchema = z.preprocess(
  emptyStringToUndefined,
  z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).optional(),
);

const optionalNonEmptyStringSchema = z.preprocess(
  emptyStringToUndefined,
  z.string().trim().min(1).optional(),
);

const optionalHttpUrlSchema = z.preprocess(
  emptyStringToUndefined,
  z
    .string()
    .refine(
      (value) => isUrlWithProtocols(value, HTTP_OR_HTTPS_PROTOCOLS),
      'must be a valid http:// or https:// URL',
    )
    .optional(),
);

function positiveIntWithDefault(defaultValue: number, min: number, max: number) {
  return z.preprocess(
    emptyStringToUndefined,
    z.coerce
      .number({ error: 'must be a valid integer' })
      .int('must be an integer')
      .min(min, `must be between ${min} and ${max}`)
      .max(max, `must be between ${min} and ${max}`)
      .default(defaultValue),
  );
}

export const envSchema = z
  .object({
    NODE_ENV: z.preprocess(
      emptyStringToUndefined,
      z.enum(['development', 'test', 'production']).default('development'),
    ),
    PROCESS_ROLE: z.preprocess(
      emptyStringToUndefined,
      z.enum(['all', 'receiver', 'worker']).default('all'),
    ),
    PORT: z.preprocess(
      emptyStringToUndefined,
      z.coerce
        .number({ error: 'must be a valid port number' })
        .int('must be an integer')
        .min(1, 'must be between 1 and 65535')
        .max(65535, 'must be between 1 and 65535')
        .default(3000),
    ),
    LOG_LEVEL: optionalLogLevelSchema,
    DATABASE_URL: postgresUrlSchema,
    DIRECT_DATABASE_URL: optionalPostgresUrlSchema,
    DATABASE_POOL_MAX: positiveIntWithDefault(20, 2, 100),
    REDIS_URL: redisUrlSchema,
    BOT_TOKEN: z
      .string({ error: 'must be set' })
      .min(1, 'must not be empty')
      .regex(BOT_TOKEN_PATTERN, 'must match Telegram bot token format (<bot_id>:<secret>)'),
    TELEGRAM_MODE: optionalTelegramModeSchema,
    WEBHOOK_DOMAIN: optionalWebhookDomainSchema,
    WEBHOOK_PATH: optionalWebhookPathSchema,
    WEBHOOK_SECRET: optionalWebhookSecretSchema,
    WORKER_CONCURRENCY_INCOMING: positiveIntWithDefault(5, 1, 100),
    WORKER_CONCURRENCY_DISTRIBUTION: positiveIntWithDefault(6, 1, 100),
    WORKER_CONCURRENCY_TRANSLATION: positiveIntWithDefault(6, 1, 100),
    WORKER_CONCURRENCY_DELIVERY: positiveIntWithDefault(10, 1, 100),
    INGESTION_FANOUT_CONCURRENCY: positiveIntWithDefault(8, 1, 50),
    OUTBOX_POLL_INTERVAL_MS: positiveIntWithDefault(1_000, 50, 60_000),
    OUTBOX_BATCH_SIZE: positiveIntWithDefault(50, 1, 500),
    OUTBOX_DISPATCH_CONCURRENCY: positiveIntWithDefault(16, 1, 100),
    OUTBOX_LEASE_MS: positiveIntWithDefault(30_000, 5_000, 300_000),
    TRANSLATION_PROVIDER: z.preprocess(
      emptyStringToUndefined,
      z.enum(['openai', 'gemini']).optional(),
    ),
    TRANSLATION_FAILURE_POLICY: z.preprocess(
      emptyStringToUndefined,
      z.enum(['retry', 'hold', 'skip']).default('retry'),
    ),
    TRANSLATION_TIMEOUT_MS: positiveIntWithDefault(20_000, 1_000, 120_000),
    TRANSLATION_MAX_INPUT_CHARS: positiveIntWithDefault(16_000, 500, 100_000),
    TRANSLATION_CACHE_TTL_SECONDS: positiveIntWithDefault(86_400, 60, 86_400),
    OPENAI_API_KEY: optionalNonEmptyStringSchema,
    OPENAI_MODEL: optionalNonEmptyStringSchema,
    OPENAI_BASE_URL: optionalHttpUrlSchema,
    GEMINI_API_KEY: optionalNonEmptyStringSchema,
    GEMINI_MODEL: optionalNonEmptyStringSchema,
    GEMINI_BASE_URL: optionalHttpUrlSchema,
    TELEGRAM_GLOBAL_RATE_LIMIT_MAX: positiveIntWithDefault(25, 1, 30),
    TELEGRAM_GLOBAL_RATE_LIMIT_WINDOW_MS: positiveIntWithDefault(1_000, 100, 60_000),
    TELEGRAM_PER_CHAT_MIN_INTERVAL_MS: positiveIntWithDefault(1_100, 0, 60_000),
    TELEGRAM_SEND_TIMEOUT_MS: positiveIntWithDefault(15_000, 1_000, 120_000),
    ALBUM_COLLECTION_WINDOW_MS: positiveIntWithDefault(1_500, 50, 15_000),
    ALBUM_MAX_WAIT_MS: positiveIntWithDefault(6_000, 200, 30_000),
    MEDIA_MAX_DOWNLOAD_BYTES: positiveIntWithDefault(
      20 * 1024 * 1024,
      1024,
      2 * 1024 * 1024 * 1024,
    ),
    MEDIA_MAX_UPLOAD_BYTES: positiveIntWithDefault(50 * 1024 * 1024, 1024, 2 * 1024 * 1024 * 1024),
    MEDIA_TEMP_TTL_MS: positiveIntWithDefault(600_000, 10_000, 86_400_000),
    EDIT_FAILURE_FALLBACK_POLICY: z.preprocess(
      emptyStringToUndefined,
      z.enum(['record_only', 'send_correction_reply', 'delete_and_resend']).default('record_only'),
    ),
    EDIT_RESEND_AFTER_FAILURE_ENABLED: z.preprocess((value) => {
      const cleaned = emptyStringToUndefined(value);
      if (cleaned === undefined) return true;
      if (typeof cleaned === 'boolean') return cleaned;
      if (typeof cleaned === 'string') {
        const lower = cleaned.trim().toLowerCase();
        if (lower === 'true' || lower === '1') return true;
        if (lower === 'false' || lower === '0') return false;
      }
      return cleaned;
    }, z.boolean()),
    EDIT_DELETE_RESEND_MAX_AGE_HOURS: positiveIntWithDefault(48, 1, 48),
    ALERT_EVALUATION_INTERVAL_MS: positiveIntWithDefault(30_000, 500, 3_600_000),
    ALERT_COOLDOWN_MS: positiveIntWithDefault(300_000, 1_000, 86_400_000),
    ALERT_TRANSLATION_FAILURE_THRESHOLD: positiveIntWithDefault(5, 1, 1_000),
    ALERT_FAILED_JOB_BACKLOG_THRESHOLD: positiveIntWithDefault(20, 1, 100_000),
    ALERT_DELIVERY_FAILURE_RATE_THRESHOLD: z.preprocess(
      emptyStringToUndefined,
      z.coerce
        .number({ error: 'must be a number between 0.01 and 1' })
        .min(0.01, 'must be between 0.01 and 1')
        .max(1, 'must be between 0.01 and 1')
        .default(0.25),
    ),
    ALERT_DELIVERY_FAILURE_MIN_SAMPLES: positiveIntWithDefault(10, 1, 10_000),
    ALERT_RETENTION_CLEANUP_FAILURE_THRESHOLD: positiveIntWithDefault(3, 1, 50),
    ALERT_WEBHOOK_URL: optionalHttpUrlSchema,
    ALERT_TELEGRAM_CHAT_ID: z.preprocess(
      emptyStringToUndefined,
      z
        .string()
        .trim()
        .regex(/^-?\d+$/, 'must be a numeric Telegram chat ID')
        .optional(),
    ),
    MESSAGE_RETENTION_CLEANUP_ENABLED: z.preprocess((value) => {
      if (typeof value === 'boolean') return value;
      if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (normalized === '' || normalized === 'true' || normalized === '1') return true;
        if (normalized === 'false' || normalized === '0') return false;
      }
      return value;
    }, z.boolean().default(true)),
    MESSAGE_RETENTION_CLEANUP_INTERVAL_MS: positiveIntWithDefault(1_800_000, 10_000, 3_600_000),
    MESSAGE_RETENTION_BATCH_SIZE: positiveIntWithDefault(200, 10, 2_000),
    MESSAGE_RETENTION_MAX_BATCHES_PER_RUN: positiveIntWithDefault(50, 1, 1_000),
    MESSAGE_RETENTION_LOCK_TTL_MS: positiveIntWithDefault(120_000, 10_000, 900_000),
    MESSAGE_MAX_PROCESSING_DEADLINE_MS: positiveIntWithDefault(7_200_000, 60_000, 21_600_000),
    MESSAGE_ACTIVE_JOB_LEASE_MS: positiveIntWithDefault(120_000, 10_000, 600_000),
    ABUSE_COMMAND_RATE_LIMIT_MAX: positiveIntWithDefault(40, 1, 1_000),
    ABUSE_COMMAND_RATE_LIMIT_WINDOW_MS: positiveIntWithDefault(60_000, 1_000, 3_600_000),
    ABUSE_REGISTRATION_RATE_LIMIT_MAX: positiveIntWithDefault(15, 1, 200),
    ABUSE_REGISTRATION_RATE_LIMIT_WINDOW_MS: positiveIntWithDefault(300_000, 1_000, 86_400_000),
    ABUSE_MAX_DESTINATIONS_PER_USER: positiveIntWithDefault(20, 1, 200),
    ABUSE_MANUAL_RETRY_RATE_LIMIT_MAX: positiveIntWithDefault(10, 1, 200),
    ABUSE_MANUAL_RETRY_RATE_LIMIT_WINDOW_MS: positiveIntWithDefault(300_000, 1_000, 86_400_000),
    ABUSE_SOURCE_INGESTION_RATE_LIMIT_MAX: positiveIntWithDefault(60, 1, 5_000),
    ABUSE_SOURCE_INGESTION_RATE_LIMIT_WINDOW_MS: positiveIntWithDefault(60_000, 1_000, 3_600_000),
    LIFETIME_ACCESS_PRICE_USD: z.preprocess(
      emptyStringToUndefined,
      z.coerce
        .number({ error: 'must be a valid positive number' })
        .positive('must be greater than 0')
        .max(1_000_000, 'must not exceed 1,000,000')
        .default(500),
    ),
    LIFETIME_ACCESS_CURRENCY: z.preprocess(
      emptyStringToUndefined,
      z
        .string()
        .trim()
        .regex(/^[A-Za-z]{3,10}$/, 'must be a valid 3-10 letter currency code')
        .default('USD'),
    ),
    LIFETIME_BONUS_CREDITS: positiveIntWithDefault(2_000, 0, 10_000_000),
    CREDITS_PER_DELIVERY: positiveIntWithDefault(1, 1, 1_000),
    CREDITS_PER_USD: positiveIntWithDefault(100, 1, 1_000_000),
    MAX_CREDIT_PURCHASE_USD: z.preprocess(
      emptyStringToUndefined,
      z
        .union([z.string(), z.number()])
        .transform((value, ctx) => {
          const parsedAmount = parseStrictDecimalAmountToCents(value);
          if (!parsedAmount.ok) {
            ctx.addIssue({
              code: 'custom',
              message: parsedAmount.message,
            });
            return z.NEVER;
          }
          if (parsedAmount.amountCents < MIN_CREDIT_PURCHASE_CENTS) {
            ctx.addIssue({
              code: 'custom',
              message: 'must be at least $10 (minimum credit purchase)',
            });
            return z.NEVER;
          }
          return parsedAmount.amountCents;
        })
        .optional(),
    ),
    HELEKET_MERCHANT_ID: optionalNonEmptyStringSchema,
    HELEKET_PAYMENT_API_KEY: optionalNonEmptyStringSchema,
    HELEKET_API_BASE_URL: optionalHttpUrlSchema,
    HELEKET_WEBHOOK_PATH: optionalWebhookPathSchema,
    HELEKET_WEBHOOK_CALLBACK_URL: optionalWebhookDomainSchema,
    HELEKET_ALLOWED_WEBHOOK_IPS: optionalNonEmptyStringSchema,
    HELEKET_INVOICE_LIFETIME_SECONDS: positiveIntWithDefault(3_600, 300, 43_200),
    HELEKET_RECONCILIATION_ENABLED: z.preprocess((value) => {
      if (typeof value === 'boolean') return value;
      if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (normalized === '' || normalized === 'true' || normalized === '1') return true;
        if (normalized === 'false' || normalized === '0') return false;
      }
      return value;
    }, z.boolean().default(true)),
    HELEKET_RECONCILIATION_INTERVAL_MS: positiveIntWithDefault(60_000, 5_000, 3_600_000),
    HELEKET_RECONCILIATION_BATCH_SIZE: positiveIntWithDefault(20, 1, 100),
    HELEKET_RECONCILIATION_REQUEST_DELAY_MS: positiveIntWithDefault(250, 0, 10_000),
    ADMIN_TELEGRAM_USER_IDS: optionalNonEmptyStringSchema,
    ADMIN_PASSWORD: z.preprocess(
      (value) => (typeof value === 'string' && value.trim().length === 0 ? undefined : value),
      z.string().optional(),
    ),
    ADMIN_SESSION_TTL_SECONDS: positiveIntWithDefault(1_800, 60, 86_400),
    ADMIN_INACTIVITY_TIMEOUT_SECONDS: positiveIntWithDefault(600, 60, 43_200),
    ADMIN_MAX_LOGIN_ATTEMPTS: positiveIntWithDefault(5, 2, 20),
    ADMIN_LOCKOUT_SECONDS: positiveIntWithDefault(900, 30, 86_400),
    ADMIN_LOGIN_RATE_LIMIT_MAX: positiveIntWithDefault(10, 2, 100),
    ADMIN_LOGIN_RATE_LIMIT_WINDOW_SECONDS: positiveIntWithDefault(60, 10, 3_600),
  })
  .superRefine((data, ctx) => {
    const effectiveMode: TelegramMode =
      data.TELEGRAM_MODE ?? (data.NODE_ENV === 'production' ? 'webhook' : 'polling');
    const runsReceiver = data.PROCESS_ROLE !== 'worker';

    if (
      runsReceiver &&
      (data.NODE_ENV === 'production' || effectiveMode === 'webhook') &&
      !data.WEBHOOK_SECRET
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['WEBHOOK_SECRET'],
        message: 'is required when NODE_ENV is production or TELEGRAM_MODE is webhook',
      });
    }

    if (runsReceiver && effectiveMode === 'webhook' && !data.WEBHOOK_DOMAIN) {
      ctx.addIssue({
        code: 'custom',
        path: ['WEBHOOK_DOMAIN'],
        message: 'is required when TELEGRAM_MODE is webhook',
      });
    }

    // SSRF protection: reject cloud metadata & link-local addresses in outbound URLs in all environments.
    for (const [field, urlValue] of [
      ['ALERT_WEBHOOK_URL', data.ALERT_WEBHOOK_URL],
      ['OPENAI_BASE_URL', data.OPENAI_BASE_URL],
      ['GEMINI_BASE_URL', data.GEMINI_BASE_URL],
      ['HELEKET_API_BASE_URL', data.HELEKET_API_BASE_URL],
      ['HELEKET_WEBHOOK_CALLBACK_URL', data.HELEKET_WEBHOOK_CALLBACK_URL],
    ] as const) {
      if (urlValue && isBlockedSsrfUrl(urlValue)) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: 'must not target cloud metadata or link-local addresses',
        });
      }
    }

    // Production transport, authentication, and secret hygiene enforcement.
    if (data.NODE_ENV === 'production') {
      if (looksLikePlaceholderSecret(data.BOT_TOKEN)) {
        ctx.addIssue({
          code: 'custom',
          path: ['BOT_TOKEN'],
          message: 'must not use an example placeholder value in production',
        });
      }

      if (data.WEBHOOK_SECRET && looksLikePlaceholderSecret(data.WEBHOOK_SECRET)) {
        ctx.addIssue({
          code: 'custom',
          path: ['WEBHOOK_SECRET'],
          message: 'must not use an example placeholder value in production',
        });
      }

      if (data.HELEKET_MERCHANT_ID && looksLikePlaceholderSecret(data.HELEKET_MERCHANT_ID)) {
        ctx.addIssue({
          code: 'custom',
          path: ['HELEKET_MERCHANT_ID'],
          message: 'must not use an example placeholder value in production',
        });
      }

      if (
        data.HELEKET_PAYMENT_API_KEY &&
        looksLikePlaceholderSecret(data.HELEKET_PAYMENT_API_KEY)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['HELEKET_PAYMENT_API_KEY'],
          message: 'must not use an example placeholder value in production',
        });
      }

      if (data.ADMIN_PASSWORD && !isValidConfiguredAdminPassword(data.ADMIN_PASSWORD)) {
        ctx.addIssue({
          code: 'custom',
          path: ['ADMIN_PASSWORD'],
          message:
            'must not use an example placeholder value and must be at least 12 characters in production',
        });
      }

      for (const [dbField, dbUrl] of [
        ['DATABASE_URL', data.DATABASE_URL],
        ['DIRECT_DATABASE_URL', data.DIRECT_DATABASE_URL],
      ] as const) {
        if (!dbUrl) continue;
        try {
          const parsedDb = new URL(dbUrl);
          const sslMode = parsedDb.searchParams.get('sslmode')?.toLowerCase();
          if (
            !isLoopbackHost(parsedDb.hostname) &&
            (sslMode === 'disable' || sslMode === 'allow' || sslMode === 'prefer')
          ) {
            ctx.addIssue({
              code: 'custom',
              path: [dbField],
              message:
                'must require TLS (sslmode=require or sslmode=verify-full) for non-loopback PostgreSQL in production',
            });
          }
        } catch {
          // Handled by base schema.
        }
      }

      try {
        const parsedRedis = new URL(data.REDIS_URL);
        if (!isLoopbackHost(parsedRedis.hostname)) {
          if (parsedRedis.protocol !== 'rediss:') {
            ctx.addIssue({
              code: 'custom',
              path: ['REDIS_URL'],
              message: 'must use TLS (rediss://) for non-loopback Redis servers in production',
            });
          }
          if (!parsedRedis.password) {
            ctx.addIssue({
              code: 'custom',
              path: ['REDIS_URL'],
              message:
                'must include authentication credentials for non-loopback Redis servers in production',
            });
          }
        }
      } catch {
        // Handled by base schema.
      }

      for (const [httpsField, urlValue] of [
        ['OPENAI_BASE_URL', data.OPENAI_BASE_URL],
        ['GEMINI_BASE_URL', data.GEMINI_BASE_URL],
        ['ALERT_WEBHOOK_URL', data.ALERT_WEBHOOK_URL],
        ['HELEKET_API_BASE_URL', data.HELEKET_API_BASE_URL],
      ] as const) {
        if (urlValue && !isUrlWithProtocols(urlValue, HTTPS_PROTOCOLS)) {
          ctx.addIssue({
            code: 'custom',
            path: [httpsField],
            message: 'must use https:// in production',
          });
        }
      }
    }
  });

export interface Env {
  readonly NODE_ENV: NodeEnv;
  readonly PROCESS_ROLE: ProcessRole;
  readonly PORT: number;
  readonly LOG_LEVEL: LogLevel;
  readonly DATABASE_URL: string;
  readonly DIRECT_DATABASE_URL: string | undefined;
  readonly DATABASE_POOL_MAX: number;
  readonly REDIS_URL: string;
  readonly BOT_TOKEN: string;
  readonly TELEGRAM_MODE: TelegramMode;
  readonly WEBHOOK_DOMAIN: string | undefined;
  readonly WEBHOOK_PATH: string;
  readonly WEBHOOK_SECRET: string | undefined;
  readonly WORKER_CONCURRENCY_INCOMING: number;
  readonly WORKER_CONCURRENCY_DISTRIBUTION: number;
  readonly WORKER_CONCURRENCY_TRANSLATION: number;
  readonly WORKER_CONCURRENCY_DELIVERY: number;
  readonly INGESTION_FANOUT_CONCURRENCY: number;
  readonly OUTBOX_POLL_INTERVAL_MS: number;
  readonly OUTBOX_BATCH_SIZE: number;
  readonly OUTBOX_DISPATCH_CONCURRENCY: number;
  readonly OUTBOX_LEASE_MS: number;
  readonly TRANSLATION_PROVIDER: TranslationProviderName;
  readonly TRANSLATION_FAILURE_POLICY: TranslationFailurePolicy;
  readonly TRANSLATION_TIMEOUT_MS: number;
  readonly TRANSLATION_MAX_INPUT_CHARS: number;
  readonly TRANSLATION_CACHE_TTL_SECONDS: number;
  readonly OPENAI_API_KEY: string | undefined;
  readonly OPENAI_MODEL: string;
  readonly OPENAI_BASE_URL: string;
  readonly GEMINI_API_KEY: string | undefined;
  readonly GEMINI_MODEL: string;
  readonly GEMINI_BASE_URL: string;
  readonly TELEGRAM_GLOBAL_RATE_LIMIT_MAX: number;
  readonly TELEGRAM_GLOBAL_RATE_LIMIT_WINDOW_MS: number;
  readonly TELEGRAM_PER_CHAT_MIN_INTERVAL_MS: number;
  readonly TELEGRAM_SEND_TIMEOUT_MS: number;
  readonly ALBUM_COLLECTION_WINDOW_MS: number;
  readonly ALBUM_MAX_WAIT_MS: number;
  readonly MEDIA_MAX_DOWNLOAD_BYTES: number;
  readonly MEDIA_MAX_UPLOAD_BYTES: number;
  readonly MEDIA_TEMP_TTL_MS: number;
  readonly EDIT_FAILURE_FALLBACK_POLICY: EditFailureFallbackPolicy;
  readonly EDIT_RESEND_AFTER_FAILURE_ENABLED: boolean;
  readonly EDIT_DELETE_RESEND_MAX_AGE_HOURS: number;
  readonly ALERT_EVALUATION_INTERVAL_MS: number;
  readonly ALERT_COOLDOWN_MS: number;
  readonly ALERT_TRANSLATION_FAILURE_THRESHOLD: number;
  readonly ALERT_FAILED_JOB_BACKLOG_THRESHOLD: number;
  readonly ALERT_DELIVERY_FAILURE_RATE_THRESHOLD: number;
  readonly ALERT_DELIVERY_FAILURE_MIN_SAMPLES: number;
  readonly ALERT_RETENTION_CLEANUP_FAILURE_THRESHOLD: number;
  readonly ALERT_WEBHOOK_URL: string | undefined;
  readonly ALERT_TELEGRAM_CHAT_ID: string | undefined;
  readonly MESSAGE_RETENTION_CLEANUP_ENABLED: boolean;
  readonly MESSAGE_RETENTION_CLEANUP_INTERVAL_MS: number;
  readonly MESSAGE_RETENTION_BATCH_SIZE: number;
  readonly MESSAGE_RETENTION_MAX_BATCHES_PER_RUN: number;
  readonly MESSAGE_RETENTION_LOCK_TTL_MS: number;
  readonly MESSAGE_MAX_PROCESSING_DEADLINE_MS: number;
  readonly MESSAGE_ACTIVE_JOB_LEASE_MS: number;
  readonly ABUSE_COMMAND_RATE_LIMIT_MAX: number;
  readonly ABUSE_COMMAND_RATE_LIMIT_WINDOW_MS: number;
  readonly ABUSE_REGISTRATION_RATE_LIMIT_MAX: number;
  readonly ABUSE_REGISTRATION_RATE_LIMIT_WINDOW_MS: number;
  readonly ABUSE_MAX_DESTINATIONS_PER_USER: number;
  readonly ABUSE_MANUAL_RETRY_RATE_LIMIT_MAX: number;
  readonly ABUSE_MANUAL_RETRY_RATE_LIMIT_WINDOW_MS: number;
  readonly ABUSE_SOURCE_INGESTION_RATE_LIMIT_MAX: number;
  readonly ABUSE_SOURCE_INGESTION_RATE_LIMIT_WINDOW_MS: number;
  readonly LIFETIME_ACCESS_PRICE_CENTS: number;
  readonly LIFETIME_ACCESS_CURRENCY: string;
  readonly LIFETIME_BONUS_CREDITS: number;
  readonly CREDITS_PER_DELIVERY: number;
  readonly CREDITS_PER_USD: number;
  readonly MAX_CREDIT_PURCHASE_CENTS: number | null;
  readonly HELEKET_MERCHANT_ID: string | undefined;
  readonly HELEKET_PAYMENT_API_KEY: string | undefined;
  readonly HELEKET_API_BASE_URL: string;
  readonly HELEKET_WEBHOOK_PATH: string;
  readonly HELEKET_WEBHOOK_CALLBACK_URL: string | undefined;
  readonly HELEKET_ALLOWED_WEBHOOK_IPS: readonly string[];
  readonly HELEKET_INVOICE_LIFETIME_SECONDS: number;
  readonly HELEKET_RECONCILIATION_ENABLED: boolean;
  readonly HELEKET_RECONCILIATION_INTERVAL_MS: number;
  readonly HELEKET_RECONCILIATION_BATCH_SIZE: number;
  readonly HELEKET_RECONCILIATION_REQUEST_DELAY_MS: number;
  readonly ADMIN_TELEGRAM_USER_IDS: readonly string[];
  readonly ADMIN_PASSWORD: string | undefined;
  readonly ADMIN_SESSION_TTL_SECONDS: number;
  readonly ADMIN_INACTIVITY_TIMEOUT_SECONDS: number;
  readonly ADMIN_MAX_LOGIN_ATTEMPTS: number;
  readonly ADMIN_LOCKOUT_SECONDS: number;
  readonly ADMIN_LOGIN_RATE_LIMIT_MAX: number;
  readonly ADMIN_LOGIN_RATE_LIMIT_WINDOW_SECONDS: number;
}

export interface SafeEnvSummary {
  readonly nodeEnv: NodeEnv;
  readonly processRole: ProcessRole;
  readonly port: number;
  readonly logLevel: LogLevel;
  readonly telegramMode: TelegramMode;
  readonly webhookPath: string;
  readonly hasDirectDatabaseUrl: boolean;
  readonly hasWebhookDomain: boolean;
  readonly hasWebhookSecret: boolean;
  readonly translationProvider: TranslationProviderName;
  readonly translationFailurePolicy: TranslationFailurePolicy;
  readonly hasTranslationApiKey: boolean;
  readonly lifetimeAccessPriceCents: number;
  readonly lifetimeAccessCurrency: string;
  readonly lifetimeBonusCredits: number;
  readonly hasHeleketConfig: boolean;
  readonly heleketWebhookPath: string;
  readonly hasAdminPassword: boolean;
}

function resolveDefaultLogLevel(nodeEnv: NodeEnv): LogLevel {
  if (nodeEnv === 'production') {
    return 'info';
  }
  if (nodeEnv === 'test') {
    return 'silent';
  }
  return 'debug';
}

export function parseEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = envSchema.safeParse(source);

  if (!result.success) {
    // Only record field paths and messages—never raw input values—to prevent secret leakage.
    const issues: ConfigValidationIssue[] = result.error.issues.map((issue) => ({
      field: issue.path.length > 0 ? issue.path.join('.') : 'ENV',
      message: issue.message,
    }));
    throw new ConfigValidationError(issues);
  }

  const parsed = result.data;
  if (isValidConfiguredAdminPassword(parsed.ADMIN_PASSWORD)) {
    registerRuntimeSecret(parsed.ADMIN_PASSWORD);
  }
  if (
    parsed.HELEKET_PAYMENT_API_KEY &&
    !looksLikePlaceholderSecret(parsed.HELEKET_PAYMENT_API_KEY)
  ) {
    registerRuntimeSecret(parsed.HELEKET_PAYMENT_API_KEY);
  }
  const telegramMode: TelegramMode =
    parsed.TELEGRAM_MODE ?? (parsed.NODE_ENV === 'production' ? 'webhook' : 'polling');
  const translationProvider: TranslationProviderName =
    parsed.TRANSLATION_PROVIDER ??
    (!parsed.OPENAI_API_KEY && parsed.GEMINI_API_KEY ? 'gemini' : 'openai');

  return {
    NODE_ENV: parsed.NODE_ENV,
    PROCESS_ROLE: parsed.PROCESS_ROLE,
    PORT: parsed.PORT,
    LOG_LEVEL: parsed.LOG_LEVEL ?? resolveDefaultLogLevel(parsed.NODE_ENV),
    DATABASE_URL: parsed.DATABASE_URL,
    DIRECT_DATABASE_URL: parsed.DIRECT_DATABASE_URL,
    DATABASE_POOL_MAX: parsed.DATABASE_POOL_MAX,
    REDIS_URL: parsed.REDIS_URL,
    BOT_TOKEN: parsed.BOT_TOKEN,
    TELEGRAM_MODE: telegramMode,
    WEBHOOK_DOMAIN: parsed.WEBHOOK_DOMAIN,
    WEBHOOK_PATH: parsed.WEBHOOK_PATH ?? '/telegram/webhook',
    WEBHOOK_SECRET: parsed.WEBHOOK_SECRET,
    WORKER_CONCURRENCY_INCOMING: parsed.WORKER_CONCURRENCY_INCOMING,
    WORKER_CONCURRENCY_DISTRIBUTION: parsed.WORKER_CONCURRENCY_DISTRIBUTION,
    WORKER_CONCURRENCY_TRANSLATION: parsed.WORKER_CONCURRENCY_TRANSLATION,
    WORKER_CONCURRENCY_DELIVERY: parsed.WORKER_CONCURRENCY_DELIVERY,
    INGESTION_FANOUT_CONCURRENCY: parsed.INGESTION_FANOUT_CONCURRENCY,
    OUTBOX_POLL_INTERVAL_MS: parsed.OUTBOX_POLL_INTERVAL_MS,
    OUTBOX_BATCH_SIZE: parsed.OUTBOX_BATCH_SIZE,
    OUTBOX_DISPATCH_CONCURRENCY: parsed.OUTBOX_DISPATCH_CONCURRENCY,
    OUTBOX_LEASE_MS: parsed.OUTBOX_LEASE_MS,
    TRANSLATION_PROVIDER: translationProvider,
    TRANSLATION_FAILURE_POLICY: parsed.TRANSLATION_FAILURE_POLICY,
    TRANSLATION_TIMEOUT_MS: parsed.TRANSLATION_TIMEOUT_MS,
    TRANSLATION_MAX_INPUT_CHARS: parsed.TRANSLATION_MAX_INPUT_CHARS,
    TRANSLATION_CACHE_TTL_SECONDS: parsed.TRANSLATION_CACHE_TTL_SECONDS,
    OPENAI_API_KEY: parsed.OPENAI_API_KEY,
    OPENAI_MODEL: parsed.OPENAI_MODEL ?? 'gpt-4o-mini',
    OPENAI_BASE_URL: (parsed.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/+$/, ''),
    GEMINI_API_KEY: parsed.GEMINI_API_KEY,
    GEMINI_MODEL: parsed.GEMINI_MODEL ?? 'gemini-2.5-flash',
    GEMINI_BASE_URL: (
      parsed.GEMINI_BASE_URL ?? 'https://generativelanguage.googleapis.com'
    ).replace(/\/+$/, ''),
    TELEGRAM_GLOBAL_RATE_LIMIT_MAX: parsed.TELEGRAM_GLOBAL_RATE_LIMIT_MAX,
    TELEGRAM_GLOBAL_RATE_LIMIT_WINDOW_MS: parsed.TELEGRAM_GLOBAL_RATE_LIMIT_WINDOW_MS,
    TELEGRAM_PER_CHAT_MIN_INTERVAL_MS: parsed.TELEGRAM_PER_CHAT_MIN_INTERVAL_MS,
    TELEGRAM_SEND_TIMEOUT_MS: parsed.TELEGRAM_SEND_TIMEOUT_MS,
    ALBUM_COLLECTION_WINDOW_MS: parsed.ALBUM_COLLECTION_WINDOW_MS,
    ALBUM_MAX_WAIT_MS: parsed.ALBUM_MAX_WAIT_MS,
    MEDIA_MAX_DOWNLOAD_BYTES: parsed.MEDIA_MAX_DOWNLOAD_BYTES,
    MEDIA_MAX_UPLOAD_BYTES: parsed.MEDIA_MAX_UPLOAD_BYTES,
    MEDIA_TEMP_TTL_MS: parsed.MEDIA_TEMP_TTL_MS,
    EDIT_FAILURE_FALLBACK_POLICY: parsed.EDIT_FAILURE_FALLBACK_POLICY,
    EDIT_RESEND_AFTER_FAILURE_ENABLED: parsed.EDIT_RESEND_AFTER_FAILURE_ENABLED,
    EDIT_DELETE_RESEND_MAX_AGE_HOURS: parsed.EDIT_DELETE_RESEND_MAX_AGE_HOURS,
    ALERT_EVALUATION_INTERVAL_MS: parsed.ALERT_EVALUATION_INTERVAL_MS,
    ALERT_COOLDOWN_MS: parsed.ALERT_COOLDOWN_MS,
    ALERT_TRANSLATION_FAILURE_THRESHOLD: parsed.ALERT_TRANSLATION_FAILURE_THRESHOLD,
    ALERT_FAILED_JOB_BACKLOG_THRESHOLD: parsed.ALERT_FAILED_JOB_BACKLOG_THRESHOLD,
    ALERT_DELIVERY_FAILURE_RATE_THRESHOLD: parsed.ALERT_DELIVERY_FAILURE_RATE_THRESHOLD,
    ALERT_DELIVERY_FAILURE_MIN_SAMPLES: parsed.ALERT_DELIVERY_FAILURE_MIN_SAMPLES,
    ALERT_RETENTION_CLEANUP_FAILURE_THRESHOLD: parsed.ALERT_RETENTION_CLEANUP_FAILURE_THRESHOLD,
    ALERT_WEBHOOK_URL: parsed.ALERT_WEBHOOK_URL,
    ALERT_TELEGRAM_CHAT_ID: parsed.ALERT_TELEGRAM_CHAT_ID,
    MESSAGE_RETENTION_CLEANUP_ENABLED: parsed.MESSAGE_RETENTION_CLEANUP_ENABLED,
    MESSAGE_RETENTION_CLEANUP_INTERVAL_MS: parsed.MESSAGE_RETENTION_CLEANUP_INTERVAL_MS,
    MESSAGE_RETENTION_BATCH_SIZE: parsed.MESSAGE_RETENTION_BATCH_SIZE,
    MESSAGE_RETENTION_MAX_BATCHES_PER_RUN: parsed.MESSAGE_RETENTION_MAX_BATCHES_PER_RUN,
    MESSAGE_RETENTION_LOCK_TTL_MS: parsed.MESSAGE_RETENTION_LOCK_TTL_MS,
    MESSAGE_MAX_PROCESSING_DEADLINE_MS: parsed.MESSAGE_MAX_PROCESSING_DEADLINE_MS,
    MESSAGE_ACTIVE_JOB_LEASE_MS: parsed.MESSAGE_ACTIVE_JOB_LEASE_MS,
    ABUSE_COMMAND_RATE_LIMIT_MAX: parsed.ABUSE_COMMAND_RATE_LIMIT_MAX,
    ABUSE_COMMAND_RATE_LIMIT_WINDOW_MS: parsed.ABUSE_COMMAND_RATE_LIMIT_WINDOW_MS,
    ABUSE_REGISTRATION_RATE_LIMIT_MAX: parsed.ABUSE_REGISTRATION_RATE_LIMIT_MAX,
    ABUSE_REGISTRATION_RATE_LIMIT_WINDOW_MS: parsed.ABUSE_REGISTRATION_RATE_LIMIT_WINDOW_MS,
    ABUSE_MAX_DESTINATIONS_PER_USER: parsed.ABUSE_MAX_DESTINATIONS_PER_USER,
    ABUSE_MANUAL_RETRY_RATE_LIMIT_MAX: parsed.ABUSE_MANUAL_RETRY_RATE_LIMIT_MAX,
    ABUSE_MANUAL_RETRY_RATE_LIMIT_WINDOW_MS: parsed.ABUSE_MANUAL_RETRY_RATE_LIMIT_WINDOW_MS,
    ABUSE_SOURCE_INGESTION_RATE_LIMIT_MAX: parsed.ABUSE_SOURCE_INGESTION_RATE_LIMIT_MAX,
    ABUSE_SOURCE_INGESTION_RATE_LIMIT_WINDOW_MS: parsed.ABUSE_SOURCE_INGESTION_RATE_LIMIT_WINDOW_MS,
    LIFETIME_ACCESS_PRICE_CENTS: Math.round(parsed.LIFETIME_ACCESS_PRICE_USD * 100),
    LIFETIME_ACCESS_CURRENCY: parsed.LIFETIME_ACCESS_CURRENCY.toUpperCase(),
    LIFETIME_BONUS_CREDITS: parsed.LIFETIME_BONUS_CREDITS,
    CREDITS_PER_DELIVERY: parsed.CREDITS_PER_DELIVERY,
    CREDITS_PER_USD: parsed.CREDITS_PER_USD,
    MAX_CREDIT_PURCHASE_CENTS: parsed.MAX_CREDIT_PURCHASE_USD ?? null,
    HELEKET_MERCHANT_ID: parsed.HELEKET_MERCHANT_ID,
    HELEKET_PAYMENT_API_KEY: parsed.HELEKET_PAYMENT_API_KEY,
    HELEKET_API_BASE_URL: (parsed.HELEKET_API_BASE_URL ?? 'https://api.heleket.hk').replace(
      /\/+$/,
      '',
    ),
    HELEKET_WEBHOOK_PATH: parsed.HELEKET_WEBHOOK_PATH ?? '/payments/heleket/webhook',
    HELEKET_WEBHOOK_CALLBACK_URL: parsed.HELEKET_WEBHOOK_CALLBACK_URL,
    HELEKET_ALLOWED_WEBHOOK_IPS: (parsed.HELEKET_ALLOWED_WEBHOOK_IPS ?? '')
      .split(',')
      .map((ip) => ip.trim())
      .filter((ip) => ip.length > 0),
    HELEKET_INVOICE_LIFETIME_SECONDS: parsed.HELEKET_INVOICE_LIFETIME_SECONDS,
    HELEKET_RECONCILIATION_ENABLED: parsed.HELEKET_RECONCILIATION_ENABLED,
    HELEKET_RECONCILIATION_INTERVAL_MS: parsed.HELEKET_RECONCILIATION_INTERVAL_MS,
    HELEKET_RECONCILIATION_BATCH_SIZE: parsed.HELEKET_RECONCILIATION_BATCH_SIZE,
    HELEKET_RECONCILIATION_REQUEST_DELAY_MS: parsed.HELEKET_RECONCILIATION_REQUEST_DELAY_MS,
    ADMIN_TELEGRAM_USER_IDS: (parsed.ADMIN_TELEGRAM_USER_IDS ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter((id) => /^\d+$/.test(id)),
    ADMIN_PASSWORD: parsed.ADMIN_PASSWORD,
    ADMIN_SESSION_TTL_SECONDS: parsed.ADMIN_SESSION_TTL_SECONDS,
    ADMIN_INACTIVITY_TIMEOUT_SECONDS: parsed.ADMIN_INACTIVITY_TIMEOUT_SECONDS,
    ADMIN_MAX_LOGIN_ATTEMPTS: parsed.ADMIN_MAX_LOGIN_ATTEMPTS,
    ADMIN_LOCKOUT_SECONDS: parsed.ADMIN_LOCKOUT_SECONDS,
    ADMIN_LOGIN_RATE_LIMIT_MAX: parsed.ADMIN_LOGIN_RATE_LIMIT_MAX,
    ADMIN_LOGIN_RATE_LIMIT_WINDOW_SECONDS: parsed.ADMIN_LOGIN_RATE_LIMIT_WINDOW_SECONDS,
  };
}

export function loadEnv(options?: { readonly loadDotenv?: boolean }): Env {
  if (options?.loadDotenv !== false) {
    dotenv.config({ quiet: true });
  }
  return parseEnv(process.env);
}

export function getSafeEnvSummary(env: Env): SafeEnvSummary {
  const hasTranslationApiKey =
    env.TRANSLATION_PROVIDER === 'gemini'
      ? Boolean(env.GEMINI_API_KEY)
      : Boolean(env.OPENAI_API_KEY);

  return {
    nodeEnv: env.NODE_ENV,
    processRole: env.PROCESS_ROLE,
    port: env.PORT,
    logLevel: env.LOG_LEVEL,
    telegramMode: env.TELEGRAM_MODE,
    webhookPath: env.WEBHOOK_PATH,
    hasDirectDatabaseUrl: Boolean(env.DIRECT_DATABASE_URL),
    hasWebhookDomain: Boolean(env.WEBHOOK_DOMAIN),
    hasWebhookSecret: Boolean(env.WEBHOOK_SECRET),
    translationProvider: env.TRANSLATION_PROVIDER,
    translationFailurePolicy: env.TRANSLATION_FAILURE_POLICY,
    hasTranslationApiKey,
    lifetimeAccessPriceCents: env.LIFETIME_ACCESS_PRICE_CENTS,
    lifetimeAccessCurrency: env.LIFETIME_ACCESS_CURRENCY,
    lifetimeBonusCredits: env.LIFETIME_BONUS_CREDITS,
    hasHeleketConfig: Boolean(env.HELEKET_MERCHANT_ID && env.HELEKET_PAYMENT_API_KEY),
    heleketWebhookPath: env.HELEKET_WEBHOOK_PATH,
    hasAdminPassword: isValidConfiguredAdminPassword(env.ADMIN_PASSWORD),
  };
}
