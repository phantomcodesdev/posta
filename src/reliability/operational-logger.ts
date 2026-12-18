import type { Logger } from 'pino';
import { sanitizeErrorForLog } from '../utils/redact.js';
import type { FailureCategory } from './error-classifier.js';

export interface OperationalDeliveryLogContext {
  readonly event:
    | 'delivery_succeeded'
    | 'delivery_reconciled'
    | 'delivery_retry_scheduled'
    | 'delivery_rate_limited'
    | 'delivery_failed'
    | 'delivery_uncertain'
    | 'delivery_skipped'
    | 'delivery_cancelled';
  readonly jobId?: string | undefined;
  readonly deliveryId: string;
  readonly userId: string;
  readonly destinationId: string;
  readonly destinationChannelId?: string | undefined;
  readonly attemptNumber: number;
  readonly maxAttempts?: number | undefined;
  readonly errorType?: string | undefined;
  readonly errorCategory?: FailureCategory | undefined;
  readonly retryDelayMs?: number | undefined;
  readonly nextRetryAt?: Date | undefined;
  readonly finalStatus: string;
  readonly durationMs?: number | undefined;
  readonly telegramMessageId?: string | undefined;
  readonly error?: unknown;
}

export interface OperationalTranslationLogContext {
  readonly event:
    | 'translation_succeeded'
    | 'translation_retry_scheduled'
    | 'translation_rate_limited'
    | 'translation_failed'
    | 'translation_held'
    | 'translation_skipped';
  readonly jobId?: string | undefined;
  readonly translationId: string;
  readonly provider: string;
  readonly targetLanguage: string;
  readonly attemptNumber: number;
  readonly maxAttempts?: number | undefined;
  readonly errorType?: string | undefined;
  readonly errorCategory?: FailureCategory | undefined;
  readonly retryDelayMs?: number | undefined;
  readonly nextRetryAt?: Date | undefined;
  readonly finalStatus: string;
  readonly durationMs?: number | undefined;
  readonly error?: unknown;
}

export interface OperationalEditSyncLogContext {
  readonly event:
    | 'edit_sync_succeeded'
    | 'edit_sync_unchanged'
    | 'edit_sync_fallback_applied'
    | 'edit_sync_retry_scheduled'
    | 'edit_sync_rate_limited'
    | 'edit_sync_failed'
    | 'edit_sync_uncertain'
    | 'edit_sync_skipped';
  readonly jobId?: string | undefined;
  readonly editSyncId: string;
  readonly deliveryId?: string | null | undefined;
  readonly userId: string;
  readonly destinationId: string;
  readonly destinationChannelId?: string | undefined;
  readonly attemptNumber: number;
  readonly maxAttempts?: number | undefined;
  readonly errorType?: string | undefined;
  readonly errorCategory?: FailureCategory | undefined;
  readonly retryDelayMs?: number | undefined;
  readonly nextRetryAt?: Date | undefined;
  readonly finalStatus: string;
  readonly durationMs?: number | undefined;
  readonly error?: unknown;
}

/**
 * Emits structured, privacy-safe operational logs containing every required reliability field:
 * errorType, errorCategory, jobId, deliveryId, userId (internal reference), destination reference,
 * attemptNumber, retryDelayMs / nextRetryAt, and finalStatus.
 *
 * Strictly redacts secrets and never logs private channel post bodies or personal profile data.
 */
export function logDeliveryOperation(logger: Logger, ctx: OperationalDeliveryLogContext): void {
  const payload = {
    component: 'operational-delivery',
    event: ctx.event,
    ...(ctx.jobId ? { jobId: ctx.jobId } : {}),
    deliveryId: ctx.deliveryId,
    userId: ctx.userId,
    destinationId: ctx.destinationId,
    ...(ctx.destinationChannelId ? { destinationChannelId: ctx.destinationChannelId } : {}),
    attemptNumber: ctx.attemptNumber,
    ...(ctx.maxAttempts !== undefined ? { maxAttempts: ctx.maxAttempts } : {}),
    ...(ctx.errorType ? { errorType: ctx.errorType } : {}),
    ...(ctx.errorCategory ? { errorCategory: ctx.errorCategory } : {}),
    ...(ctx.retryDelayMs !== undefined ? { retryDelayMs: ctx.retryDelayMs } : {}),
    ...(ctx.nextRetryAt ? { nextRetryAt: ctx.nextRetryAt.toISOString() } : {}),
    finalStatus: ctx.finalStatus,
    ...(ctx.durationMs !== undefined ? { durationMs: ctx.durationMs } : {}),
    ...(ctx.telegramMessageId ? { telegramMessageId: ctx.telegramMessageId } : {}),
    ...(ctx.error !== undefined ? { err: sanitizeErrorForLog(ctx.error) } : {}),
  };

  if (ctx.event === 'delivery_failed' || ctx.event === 'delivery_uncertain') {
    logger.error(payload, `Operational delivery outcome: ${ctx.finalStatus}`);
  } else if (ctx.event === 'delivery_retry_scheduled' || ctx.event === 'delivery_rate_limited') {
    logger.warn(payload, `Operational delivery retry scheduled (${ctx.errorType ?? ctx.event})`);
  } else {
    logger.info(payload, `Operational delivery outcome: ${ctx.finalStatus}`);
  }
}

export function logTranslationOperation(
  logger: Logger,
  ctx: OperationalTranslationLogContext,
): void {
  const payload = {
    component: 'operational-translation',
    event: ctx.event,
    ...(ctx.jobId ? { jobId: ctx.jobId } : {}),
    translationId: ctx.translationId,
    provider: ctx.provider,
    targetLanguage: ctx.targetLanguage,
    attemptNumber: ctx.attemptNumber,
    ...(ctx.maxAttempts !== undefined ? { maxAttempts: ctx.maxAttempts } : {}),
    ...(ctx.errorType ? { errorType: ctx.errorType } : {}),
    ...(ctx.errorCategory ? { errorCategory: ctx.errorCategory } : {}),
    ...(ctx.retryDelayMs !== undefined ? { retryDelayMs: ctx.retryDelayMs } : {}),
    ...(ctx.nextRetryAt ? { nextRetryAt: ctx.nextRetryAt.toISOString() } : {}),
    finalStatus: ctx.finalStatus,
    ...(ctx.durationMs !== undefined ? { durationMs: ctx.durationMs } : {}),
    ...(ctx.error !== undefined ? { err: sanitizeErrorForLog(ctx.error) } : {}),
  };

  if (ctx.event === 'translation_failed' || ctx.event === 'translation_held') {
    logger.error(payload, `Operational translation outcome: ${ctx.finalStatus}`);
  } else if (
    ctx.event === 'translation_retry_scheduled' ||
    ctx.event === 'translation_rate_limited'
  ) {
    logger.warn(payload, `Operational translation retry scheduled (${ctx.errorType ?? ctx.event})`);
  } else {
    logger.info(payload, `Operational translation outcome: ${ctx.finalStatus}`);
  }
}

export function logEditSyncOperation(logger: Logger, ctx: OperationalEditSyncLogContext): void {
  const payload = {
    component: 'operational-edit-sync',
    event: ctx.event,
    ...(ctx.jobId ? { jobId: ctx.jobId } : {}),
    editSyncId: ctx.editSyncId,
    ...(ctx.deliveryId ? { deliveryId: ctx.deliveryId } : {}),
    userId: ctx.userId,
    destinationId: ctx.destinationId,
    ...(ctx.destinationChannelId ? { destinationChannelId: ctx.destinationChannelId } : {}),
    attemptNumber: ctx.attemptNumber,
    ...(ctx.maxAttempts !== undefined ? { maxAttempts: ctx.maxAttempts } : {}),
    ...(ctx.errorType ? { errorType: ctx.errorType } : {}),
    ...(ctx.errorCategory ? { errorCategory: ctx.errorCategory } : {}),
    ...(ctx.retryDelayMs !== undefined ? { retryDelayMs: ctx.retryDelayMs } : {}),
    ...(ctx.nextRetryAt ? { nextRetryAt: ctx.nextRetryAt.toISOString() } : {}),
    finalStatus: ctx.finalStatus,
    ...(ctx.durationMs !== undefined ? { durationMs: ctx.durationMs } : {}),
    ...(ctx.error !== undefined ? { err: sanitizeErrorForLog(ctx.error) } : {}),
  };

  if (ctx.event === 'edit_sync_failed' || ctx.event === 'edit_sync_uncertain') {
    logger.error(payload, `Operational edit sync outcome: ${ctx.finalStatus}`);
  } else if (ctx.event === 'edit_sync_retry_scheduled' || ctx.event === 'edit_sync_rate_limited') {
    logger.warn(payload, `Operational edit sync retry scheduled (${ctx.errorType ?? ctx.event})`);
  } else {
    logger.info(payload, `Operational edit sync outcome: ${ctx.finalStatus}`);
  }
}
