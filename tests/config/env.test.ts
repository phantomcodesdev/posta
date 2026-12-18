import { describe, expect, it } from 'vitest';
import {
  ADMIN_PASSWORD_PLACEHOLDER,
  getSafeEnvSummary,
  isValidConfiguredAdminPassword,
  parseEnv,
} from '../../src/config/env.js';
import { ConfigValidationError } from '../../src/utils/errors.js';

const VALID_BASE_ENV: NodeJS.ProcessEnv = {
  DATABASE_URL:
    'postgresql://user:supersecretdbpass@ep-demo.aws.neon.tech/posta?sslmode=verify-full',
  REDIS_URL: 'redis://localhost:6379',
  BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
};

describe('parseEnv', () => {
  it('parses valid development environment with sensible defaults', () => {
    const env = parseEnv(VALID_BASE_ENV);

    expect(env.NODE_ENV).toBe('development');
    expect(env.PORT).toBe(3000);
    expect(env.LOG_LEVEL).toBe('debug');
    expect(env.TELEGRAM_MODE).toBe('polling');
    expect(env.WEBHOOK_PATH).toBe('/telegram/webhook');
    expect(env.DATABASE_URL).toBe(VALID_BASE_ENV['DATABASE_URL']);
    expect(env.DIRECT_DATABASE_URL).toBeUndefined();
    expect(env.DATABASE_POOL_MAX).toBe(20);
    expect(env.INGESTION_FANOUT_CONCURRENCY).toBe(8);
    expect(env.OUTBOX_DISPATCH_CONCURRENCY).toBe(16);
    expect(env.REDIS_URL).toBe('redis://localhost:6379');
    expect(env.BOT_TOKEN).toBe(VALID_BASE_ENV['BOT_TOKEN']);
    expect(env.WEBHOOK_DOMAIN).toBeUndefined();
    expect(env.WEBHOOK_SECRET).toBeUndefined();
    expect(env.TELEGRAM_GLOBAL_RATE_LIMIT_MAX).toBe(25);
    expect(env.TELEGRAM_GLOBAL_RATE_LIMIT_WINDOW_MS).toBe(1_000);
    expect(env.TELEGRAM_PER_CHAT_MIN_INTERVAL_MS).toBe(1_100);
    expect(env.TELEGRAM_SEND_TIMEOUT_MS).toBe(15_000);
    expect(env.ALBUM_COLLECTION_WINDOW_MS).toBe(1_500);
    expect(env.ALBUM_MAX_WAIT_MS).toBe(6_000);
    expect(env.MEDIA_MAX_DOWNLOAD_BYTES).toBe(20 * 1024 * 1024);
    expect(env.MEDIA_MAX_UPLOAD_BYTES).toBe(50 * 1024 * 1024);
    expect(env.MEDIA_TEMP_TTL_MS).toBe(600_000);
    expect(env.EDIT_FAILURE_FALLBACK_POLICY).toBe('record_only');
    expect(env.EDIT_RESEND_AFTER_FAILURE_ENABLED).toBe(true);
    expect(env.EDIT_DELETE_RESEND_MAX_AGE_HOURS).toBe(48);
    expect(env.ALERT_EVALUATION_INTERVAL_MS).toBe(30_000);
    expect(env.ALERT_COOLDOWN_MS).toBe(300_000);
    expect(env.ALERT_TRANSLATION_FAILURE_THRESHOLD).toBe(5);
    expect(env.ALERT_FAILED_JOB_BACKLOG_THRESHOLD).toBe(20);
    expect(env.ALERT_DELIVERY_FAILURE_RATE_THRESHOLD).toBe(0.25);
    expect(env.ALERT_DELIVERY_FAILURE_MIN_SAMPLES).toBe(10);
    expect(env.ALERT_WEBHOOK_URL).toBeUndefined();
    expect(env.ALERT_TELEGRAM_CHAT_ID).toBeUndefined();
  });

  it('coerces PORT and honors explicit LOG_LEVEL and optional DIRECT_DATABASE_URL', () => {
    const env = parseEnv({
      ...VALID_BASE_ENV,
      NODE_ENV: 'test',
      PORT: '8080',
      LOG_LEVEL: 'warn',
      DIRECT_DATABASE_URL:
        'postgresql://user:pass@ep-direct.aws.neon.tech/posta?sslmode=verify-full',
    });

    expect(env.NODE_ENV).toBe('test');
    expect(env.PORT).toBe(8080);
    expect(env.LOG_LEVEL).toBe('warn');
    expect(env.TELEGRAM_MODE).toBe('polling');
    expect(env.DIRECT_DATABASE_URL).toBe(
      'postgresql://user:pass@ep-direct.aws.neon.tech/posta?sslmode=verify-full',
    );
  });

  it('treats blank optional environment variables as undefined', () => {
    const env = parseEnv({
      ...VALID_BASE_ENV,
      DIRECT_DATABASE_URL: '   ',
      WEBHOOK_DOMAIN: '',
      WEBHOOK_SECRET: '',
      TELEGRAM_MODE: '',
      LOG_LEVEL: '',
    });

    expect(env.DIRECT_DATABASE_URL).toBeUndefined();
    expect(env.WEBHOOK_DOMAIN).toBeUndefined();
    expect(env.WEBHOOK_SECRET).toBeUndefined();
    expect(env.TELEGRAM_MODE).toBe('polling');
    expect(env.LOG_LEVEL).toBe('debug');
  });

  it('defaults production to webhook mode and requires WEBHOOK_DOMAIN and WEBHOOK_SECRET', () => {
    expect(() =>
      parseEnv({
        ...VALID_BASE_ENV,
        NODE_ENV: 'production',
      }),
    ).toThrow(ConfigValidationError);

    expect(() =>
      parseEnv({
        ...VALID_BASE_ENV,
        NODE_ENV: 'production',
        WEBHOOK_SECRET: 'prod_webhook_secret_token_2026',
      }),
    ).toThrow(ConfigValidationError);

    const prodEnv = parseEnv({
      ...VALID_BASE_ENV,
      NODE_ENV: 'production',
      WEBHOOK_DOMAIN: 'https://bot.example.com',
      WEBHOOK_SECRET: 'prod_webhook_secret_token_2026',
    });

    expect(prodEnv.NODE_ENV).toBe('production');
    expect(prodEnv.LOG_LEVEL).toBe('info');
    expect(prodEnv.TELEGRAM_MODE).toBe('webhook');
    expect(prodEnv.WEBHOOK_DOMAIN).toBe('https://bot.example.com');
    expect(prodEnv.WEBHOOK_SECRET).toBe('prod_webhook_secret_token_2026');
  });

  it('rejects invalid URLs and malformed BOT_TOKEN without leaking secret values in errors', () => {
    const fakeSecretToken = 'BAD_SECRET_VALUE_SHOULD_NEVER_APPEAR';
    let caughtError: unknown;

    try {
      parseEnv({
        DATABASE_URL: 'mysql://bad-protocol-secret-password@localhost/db',
        REDIS_URL: 'http://not-redis-secret:6379',
        BOT_TOKEN: fakeSecretToken,
        PORT: '99999',
      });
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(ConfigValidationError);
    const configError = caughtError as ConfigValidationError;
    const fields = configError.issues.map((issue) => issue.field);

    expect(fields).toContain('DATABASE_URL');
    expect(fields).toContain('REDIS_URL');
    expect(fields).toContain('BOT_TOKEN');
    expect(fields).toContain('PORT');
    expect(configError.message).not.toContain(fakeSecretToken);
    expect(configError.message).not.toContain('bad-protocol-secret-password');
    expect(configError.message).not.toContain('not-redis-secret');
  });

  it('returns only non-secret metadata from getSafeEnvSummary', () => {
    const env = parseEnv({
      ...VALID_BASE_ENV,
      WEBHOOK_SECRET: 'very_secret_webhook_token_12345',
      OPENAI_API_KEY: 'sk-test-secret-openai-key-1234567890',
      HELEKET_MERCHANT_ID: '11111111-2222-3333-4444-555555555555',
      HELEKET_PAYMENT_API_KEY: 'very_secret_heleket_api_key_987654',
    });
    const summary = getSafeEnvSummary(env);
    const serialized = JSON.stringify(summary);

    expect(summary).toEqual({
      nodeEnv: 'development',
      processRole: 'all',
      port: 3000,
      logLevel: 'debug',
      telegramMode: 'polling',
      webhookPath: '/telegram/webhook',
      hasDirectDatabaseUrl: false,
      hasWebhookDomain: false,
      hasWebhookSecret: true,
      translationProvider: 'openai',
      translationFailurePolicy: 'retry',
      hasTranslationApiKey: true,
      lifetimeAccessPriceCents: 50_000,
      lifetimeAccessCurrency: 'USD',
      lifetimeBonusCredits: 2_000,
      hasHeleketConfig: true,
      heleketWebhookPath: '/payments/heleket/webhook',
      hasAdminPassword: false,
    });
    expect(serialized).not.toContain(env.BOT_TOKEN);
    expect(serialized).not.toContain(env.DATABASE_URL);
    expect(serialized).not.toContain(env.REDIS_URL);
    expect(serialized).not.toContain('very_secret_webhook_token_12345');
    expect(serialized).not.toContain('sk-test-secret-openai-key-1234567890');
    expect(serialized).not.toContain('very_secret_heleket_api_key_987654');
  });

  it('validates ADMIN_PASSWORD strictly and never leaks it in safe summary', () => {
    expect(isValidConfiguredAdminPassword(undefined)).toBe(false);
    expect(isValidConfiguredAdminPassword('')).toBe(false);
    expect(isValidConfiguredAdminPassword('   ')).toBe(false);
    expect(isValidConfiguredAdminPassword('short123')).toBe(false);
    expect(isValidConfiguredAdminPassword(ADMIN_PASSWORD_PLACEHOLDER)).toBe(false);
    expect(isValidConfiguredAdminPassword('replace-with-my-admin-secret')).toBe(false);
    expect(isValidConfiguredAdminPassword('Tr0ub4dor&3-Sup3rS3cretAdmin!')).toBe(true);

    const adminSecret = 'Sup3r-L0ng-R4nd0m-Adm1n-P4ssw0rd-2026!';
    const env = parseEnv({
      ...VALID_BASE_ENV,
      ADMIN_PASSWORD: adminSecret,
    });
    const summary = getSafeEnvSummary(env);
    expect(summary.hasAdminPassword).toBe(true);
    expect(JSON.stringify(summary)).not.toContain(adminSecret);
  });

  it('rejects placeholder Heleket and weak/placeholder ADMIN_PASSWORD values in production', () => {
    const prodBase = {
      ...VALID_BASE_ENV,
      NODE_ENV: 'production',
      WEBHOOK_DOMAIN: 'https://bot.example.com',
      WEBHOOK_SECRET: 'prod_webhook_secret_token_2026',
    };

    expect(() =>
      parseEnv({ ...prodBase, HELEKET_MERCHANT_ID: 'replace-with-heleket-merchant-uuid' }),
    ).toThrow(ConfigValidationError);
    expect(() =>
      parseEnv({ ...prodBase, HELEKET_PAYMENT_API_KEY: 'replace-with-heleket-payment-api-key' }),
    ).toThrow(ConfigValidationError);
    expect(() => parseEnv({ ...prodBase, ADMIN_PASSWORD: ADMIN_PASSWORD_PLACEHOLDER })).toThrow(
      ConfigValidationError,
    );
    expect(() => parseEnv({ ...prodBase, ADMIN_PASSWORD: 'short' })).toThrow(ConfigValidationError);
  });

  it('defaults MAX_CREDIT_PURCHASE_CENTS to null and strictly validates optional MAX_CREDIT_PURCHASE_USD', () => {
    const defaultEnv = parseEnv({ ...VALID_BASE_ENV });
    expect(defaultEnv.MAX_CREDIT_PURCHASE_CENTS).toBeNull();

    const emptyEnv = parseEnv({ ...VALID_BASE_ENV, MAX_CREDIT_PURCHASE_USD: '   ' });
    expect(emptyEnv.MAX_CREDIT_PURCHASE_CENTS).toBeNull();

    const cappedEnv = parseEnv({ ...VALID_BASE_ENV, MAX_CREDIT_PURCHASE_USD: '250.50' });
    expect(cappedEnv.MAX_CREDIT_PURCHASE_CENTS).toBe(25_050);

    expect(() => parseEnv({ ...VALID_BASE_ENV, MAX_CREDIT_PURCHASE_USD: '9.99' })).toThrow(
      ConfigValidationError,
    );
    expect(() => parseEnv({ ...VALID_BASE_ENV, MAX_CREDIT_PURCHASE_USD: '10.123' })).toThrow(
      ConfigValidationError,
    );
    expect(() => parseEnv({ ...VALID_BASE_ENV, MAX_CREDIT_PURCHASE_USD: 'not-a-number' })).toThrow(
      ConfigValidationError,
    );
  });
});
