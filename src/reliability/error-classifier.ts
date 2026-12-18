import { UnrecoverableError } from 'bullmq';
import { TelegramError as TelegrafApiError } from 'telegraf';
import { ZodError } from 'zod';
import {
  TelegramDeliveryError,
  classifyTelegramDeliveryError,
} from '../distribution/delivery-errors.js';
import { Prisma } from '../generated/prisma/client.js';
import { TranslationError } from '../translation/errors.js';
import {
  AppError,
  ConfigValidationError,
  ConflictError,
  DurableReceiptError,
  NotFoundError,
  TelegramAuthError,
} from '../utils/errors.js';
import { redactSecrets } from '../utils/redact.js';

export type FailureCategory = 'temporary' | 'permanent' | 'ambiguous';

export type FailureSubsystem =
  'telegram' | 'translation' | 'redis' | 'database' | 'network' | 'validation' | 'unknown';

export interface ClassifiedFailure {
  readonly category: FailureCategory;
  readonly subsystem: FailureSubsystem;
  readonly errorType: string;
  readonly retryable: boolean;
  readonly ambiguous: boolean;
  readonly revokeDestinationPermission: boolean;
  readonly httpStatus?: number;
  readonly retryAfterMs?: number;
  readonly safeMessage: string;
}

const TRANSIENT_PRISMA_CODES = new Set([
  'P1000', // Authentication failed temporarily / connection init
  'P1001', // Can't reach database server
  'P1002', // Database server timed out
  'P1008', // Operations timed out
  'P1017', // Server has closed the connection
  'P2024', // Timed out fetching a new connection from the connection pool
  'P2028', // Transaction API error / interactive transaction timeout
  'P2034', // Transaction failed due to write conflict or deadlock
]);

const PERMANENT_PRISMA_CODES = new Set([
  'P2000', // Value too long
  'P2002', // Unique constraint violation
  'P2003', // Foreign key constraint violation
  'P2006', // Invalid value for column
  'P2011', // Null constraint violation
  'P2012', // Missing required value
  'P2025', // Record not found
]);

const TRANSIENT_PG_SQLSTATES = new Set([
  '08000', // connection_exception
  '08003', // connection_does_not_exist
  '08006', // connection_failure
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '08004', // sqlserver_rejected_establishment_of_sqlconnection
  '40001', // serialization_failure
  '40P01', // deadlock_detected
  '53300', // too_many_connections
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
]);

const TRANSIENT_NETWORK_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

function extractRawCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') {
    return undefined;
  }
  if ('code' in error && (typeof error.code === 'string' || typeof error.code === 'number')) {
    return String(error.code);
  }
  if (
    'cause' in error &&
    error.cause &&
    typeof error.cause === 'object' &&
    'code' in error.cause &&
    (typeof error.cause.code === 'string' || typeof error.cause.code === 'number')
  ) {
    return String(error.cause.code);
  }
  return undefined;
}

function extractSafeMessage(error: unknown): string {
  if (error instanceof Error) {
    return redactSecrets(error.message).slice(0, 1_000);
  }
  return redactSecrets(typeof error === 'string' ? error : 'Unknown error').slice(0, 1_000);
}

export function isTransientDatabaseError(error: unknown): boolean {
  if (
    error instanceof Prisma.PrismaClientInitializationError ||
    error instanceof Prisma.PrismaClientRustPanicError
  ) {
    return true;
  }

  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    return TRANSIENT_PRISMA_CODES.has(error.code);
  }

  const rawCode = extractRawCode(error);
  if (rawCode && (TRANSIENT_PRISMA_CODES.has(rawCode) || TRANSIENT_PG_SQLSTATES.has(rawCode))) {
    return true;
  }

  const msg = extractSafeMessage(error).toLowerCase();
  return (
    msg.includes("can't reach database server") ||
    msg.includes('connection terminated unexpectedly') ||
    msg.includes('connection ended unexpectedly') ||
    msg.includes('server closed the connection unexpectedly') ||
    msg.includes('sorry, too many clients already') ||
    msg.includes('remaining connection slots are reserved') ||
    msg.includes('terminating connection due to administrator command') ||
    msg.includes('timeout exceeded when trying to connect') ||
    msg.includes('connection timeout') ||
    msg.includes('neon')
  );
}

export function isTransientRedisError(error: unknown): boolean {
  const name = error instanceof Error ? error.name : '';
  const msg = extractSafeMessage(error).toLowerCase();

  if (
    name === 'MaxRetriesPerRequestError' ||
    msg.includes('connection is closed') ||
    msg.includes('connection is in closing state') ||
    msg.includes("stream isn't writeable") ||
    msg.includes('enableofflinequeue') ||
    msg.includes('clusterdown') ||
    msg.includes('tryagain') ||
    msg.includes('loading redis is loading the dataset') ||
    msg.includes("readonly you can't write against a read only replica") ||
    msg.includes('redis')
  ) {
    if (
      msg.includes('wrongtype') ||
      msg.includes('noauth') ||
      msg.includes('wrongpass') ||
      msg.includes('noperm')
    ) {
      return false;
    }
    return true;
  }

  return false;
}

/**
 * Unified production error classifier covering Telegram Bot API, translation providers,
 * Neon PostgreSQL / Prisma, Redis / BullMQ, network transport, and validation failures.
 *
 * Enforces strict separation between:
 * - `temporary`: safe to retry with bounded exponential backoff + jitter (or provider `retry_after`).
 * - `permanent`: must NOT be retried; recorded clearly and surfaced via dead-letter / status updates.
 * - `ambiguous`: external send may already have succeeded (e.g., mid-flight Telegram timeout);
 *   must NEVER be blindly retried to prevent duplicate channel broadcasts.
 */
export function classifyFailure(
  error: unknown,
  hintSubsystem?: FailureSubsystem,
): ClassifiedFailure {
  const safeMessage = extractSafeMessage(error);

  // 1. Explicit BullMQ UnrecoverableError or permanent domain validation/auth errors
  if (
    error instanceof UnrecoverableError ||
    error instanceof ConfigValidationError ||
    error instanceof ZodError ||
    error instanceof NotFoundError ||
    error instanceof ConflictError ||
    error instanceof TelegramAuthError
  ) {
    const errorType =
      error instanceof AppError
        ? error.code
        : error instanceof ZodError
          ? 'VALIDATION_ERROR'
          : 'UNRECOVERABLE_ERROR';
    return {
      category: 'permanent',
      subsystem:
        error instanceof TelegramAuthError
          ? 'telegram'
          : error instanceof ZodError || error instanceof ConfigValidationError
            ? 'validation'
            : (hintSubsystem ?? 'unknown'),
      errorType,
      retryable: false,
      ambiguous: false,
      revokeDestinationPermission: false,
      safeMessage,
    };
  }

  // 2. Durable receipt errors (transient DB/ingestion outage during Telegram update acceptance)
  if (error instanceof DurableReceiptError) {
    return {
      category: 'temporary',
      subsystem: 'database',
      errorType: error.code,
      retryable: true,
      ambiguous: false,
      revokeDestinationPermission: false,
      safeMessage,
    };
  }

  // 3. Translation provider errors
  if (error instanceof TranslationError) {
    return {
      category: error.retryable ? 'temporary' : 'permanent',
      subsystem: 'translation',
      errorType: error.code,
      retryable: error.retryable,
      ambiguous: false,
      revokeDestinationPermission: false,
      ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
      ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
      safeMessage,
    };
  }

  // 4. Telegram Bot API / delivery errors
  if (error instanceof TelegramDeliveryError || error instanceof TelegrafApiError) {
    const tgError = classifyTelegramDeliveryError(error);
    const category: FailureCategory = tgError.ambiguous
      ? 'ambiguous'
      : tgError.retryable
        ? 'temporary'
        : 'permanent';
    return {
      category,
      subsystem: 'telegram',
      errorType: tgError.code,
      retryable: tgError.retryable && !tgError.ambiguous,
      ambiguous: tgError.ambiguous,
      revokeDestinationPermission: tgError.revokeDestinationPermission,
      ...(tgError.httpStatus !== undefined ? { httpStatus: tgError.httpStatus } : {}),
      ...(tgError.retryAfterMs !== undefined ? { retryAfterMs: tgError.retryAfterMs } : {}),
      safeMessage: redactSecrets(tgError.message).slice(0, 1_000),
    };
  }

  // 5. Prisma / PostgreSQL / Neon database errors
  if (error instanceof Prisma.PrismaClientValidationError) {
    return {
      category: 'permanent',
      subsystem: 'database',
      errorType: 'DATABASE_VALIDATION_ERROR',
      retryable: false,
      ambiguous: false,
      revokeDestinationPermission: false,
      safeMessage,
    };
  }

  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    PERMANENT_PRISMA_CODES.has(error.code)
  ) {
    return {
      category: 'permanent',
      subsystem: 'database',
      errorType: `DATABASE_${error.code}`,
      retryable: false,
      ambiguous: false,
      revokeDestinationPermission: false,
      safeMessage,
    };
  }

  if (isTransientDatabaseError(error)) {
    const rawCode = extractRawCode(error);
    return {
      category: 'temporary',
      subsystem: 'database',
      errorType: rawCode ? `DATABASE_TRANSIENT_${rawCode}` : 'DATABASE_CONNECTION_INTERRUPTED',
      retryable: true,
      ambiguous: false,
      revokeDestinationPermission: false,
      safeMessage,
    };
  }

  // 6. Redis / BullMQ errors
  const lowerMsg = safeMessage.toLowerCase();
  if (
    lowerMsg.includes('wrongtype') ||
    lowerMsg.includes('noauth') ||
    lowerMsg.includes('wrongpass') ||
    lowerMsg.includes('noperm')
  ) {
    return {
      category: 'permanent',
      subsystem: 'redis',
      errorType: 'REDIS_AUTH_OR_COMMAND_ERROR',
      retryable: false,
      ambiguous: false,
      revokeDestinationPermission: false,
      safeMessage,
    };
  }

  if (hintSubsystem === 'redis' || isTransientRedisError(error)) {
    if (isTransientRedisError(error) || hintSubsystem === 'redis') {
      return {
        category: 'temporary',
        subsystem: 'redis',
        errorType: 'REDIS_CONNECTION_INTERRUPTED',
        retryable: true,
        ambiguous: false,
        revokeDestinationPermission: false,
        safeMessage,
      };
    }
  }

  // 7. Generic transport / network failures
  const rawCode = extractRawCode(error);
  const errName = error instanceof Error ? error.name : '';
  if (
    (rawCode && TRANSIENT_NETWORK_CODES.has(rawCode)) ||
    errName === 'TimeoutError' ||
    errName === 'AbortError' ||
    lowerMsg.includes('timed out') ||
    lowerMsg.includes('timeout') ||
    lowerMsg.includes('socket hang up') ||
    lowerMsg.includes('econnreset') ||
    lowerMsg.includes('econnrefused') ||
    lowerMsg.includes('fetch failed')
  ) {
    return {
      category: 'temporary',
      subsystem: hintSubsystem ?? 'network',
      errorType: rawCode ? `NETWORK_${rawCode}` : 'NETWORK_TRANSIENT_ERROR',
      retryable: true,
      ambiguous: false,
      revokeDestinationPermission: false,
      safeMessage,
    };
  }

  // 8. Telegram subsystem hint fallback (e.g. generic error thrown inside Telegram sender)
  if (hintSubsystem === 'telegram') {
    const tgError = classifyTelegramDeliveryError(error);
    return {
      category: tgError.ambiguous ? 'ambiguous' : tgError.retryable ? 'temporary' : 'permanent',
      subsystem: 'telegram',
      errorType: tgError.code,
      retryable: tgError.retryable && !tgError.ambiguous,
      ambiguous: tgError.ambiguous,
      revokeDestinationPermission: tgError.revokeDestinationPermission,
      safeMessage: redactSecrets(tgError.message).slice(0, 1_000),
    };
  }

  // 9. Unknown errors default to bounded temporary retry (BullMQ maxAttempts caps retries cleanly)
  const fallbackCode =
    error instanceof AppError
      ? error.code
      : rawCode
        ? `ERR_${rawCode}`
        : errName || 'UNKNOWN_ERROR';
  return {
    category: 'temporary',
    subsystem: hintSubsystem ?? 'unknown',
    errorType: fallbackCode,
    retryable: true,
    ambiguous: false,
    revokeDestinationPermission: false,
    safeMessage,
  };
}
