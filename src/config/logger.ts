import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';
import type { LogLevel, NodeEnv } from '../types/index.js';
import { redactSecrets } from '../utils/redact.js';

export const REDACTED_LOG_PATHS: readonly string[] = [
  'botToken',
  'BOT_TOKEN',
  'databaseUrl',
  'DATABASE_URL',
  'directDatabaseUrl',
  'DIRECT_DATABASE_URL',
  'redisUrl',
  'REDIS_URL',
  'webhookSecret',
  'WEBHOOK_SECRET',
  'openaiApiKey',
  'OPENAI_API_KEY',
  'geminiApiKey',
  'GEMINI_API_KEY',
  'alertWebhookUrl',
  'ALERT_WEBHOOK_URL',
  'adminPassword',
  'ADMIN_PASSWORD',
  'enteredPassword',
  'password',
  'heleketPaymentApiKey',
  'HELEKET_PAYMENT_API_KEY',
  'req.headers.authorization',
  'req.headers["x-telegram-bot-api-secret-token"]',
  'req.headers["x-goog-api-key"]',
  '*.token',
  '*.botToken',
  '*.secret',
  '*.webhookSecret',
  '*.secretToken',
  '*.secret_token',
  '*.password',
  '*.adminPassword',
  '*.enteredPassword',
  '*.sessionId',
  '*.adminSessionId',
  '*.apiKey',
  '*.api_key',
  '*.authorization',
];

function serializeSafeError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    const serialized = pino.stdSerializers.err(error) as Record<string, unknown>;
    return {
      ...serialized,
      message: redactSecrets(error.message),
      ...(error.stack ? { stack: redactSecrets(error.stack) } : {}),
    };
  }
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    return {
      ...record,
      ...(typeof record['message'] === 'string'
        ? { message: redactSecrets(record['message']) }
        : {}),
      ...(typeof record['stack'] === 'string' ? { stack: redactSecrets(record['stack']) } : {}),
    };
  }
  return { message: redactSecrets(String(error)) };
}

export interface CreateLoggerOptions {
  readonly nodeEnv: NodeEnv;
  readonly level: LogLevel;
  readonly service?: string;
  readonly destination?: DestinationStream;
}

export function createLogger(options: CreateLoggerOptions): Logger {
  const pinoOptions: LoggerOptions = {
    level: options.level,
    base: {
      service: options.service ?? 'telegram-distribution-bot',
      env: options.nodeEnv,
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    serializers: {
      err: serializeSafeError,
      error: serializeSafeError,
    },
    redact: {
      paths: [...REDACTED_LOG_PATHS],
      censor: '[REDACTED]',
    },
  };

  if (options.destination) {
    return pino(pinoOptions, options.destination);
  }

  if (options.nodeEnv === 'development') {
    return pino({
      ...pinoOptions,
      transport: {
        target: 'pino-pretty',
        options: {
          colorize: true,
          translateTime: 'SYS:standard',
          ignore: 'pid,hostname',
        },
      },
    });
  }

  return pino(pinoOptions);
}
