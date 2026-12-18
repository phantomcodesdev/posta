import type { Logger } from 'pino';
import { TelegramError as TelegrafApiError } from 'telegraf';
import type { Update } from 'telegraf/types';
import { DurableReceiptError } from '../../utils/errors.js';
import { sanitizeErrorForLog } from '../../utils/redact.js';

export interface PollingTelegramClient {
  callApi(
    method: 'getUpdates',
    payload: {
      offset?: number;
      limit?: number;
      timeout?: number;
      allowed_updates?: readonly string[];
    },
    options?: { signal?: AbortSignal },
  ): Promise<Update[]>;
}

export interface SafePollerOptions {
  readonly telegram: PollingTelegramClient;
  readonly allowedUpdates: readonly string[];
  readonly handleUpdate: (update: Update) => Promise<void>;
  readonly logger: Logger;
  readonly pollTimeoutSeconds?: number;
  readonly baseRetryDelayMs?: number;
  readonly maxRetryDelayMs?: number;
  readonly onFatalError?: (error: Error) => void;
}

export interface SafePoller {
  getCommittedOffset(): number;
  start(): void;
  stop(): Promise<void>;
}

const DEFAULT_POLL_TIMEOUT_SECONDS = 30;
const DEFAULT_BASE_RETRY_DELAY_MS = 1_000;
const DEFAULT_MAX_RETRY_DELAY_MS = 15_000;

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Long-polling loop that commits Telegram update offsets STRICTLY AFTER each update
 * has been durably accepted by `handleUpdate`.
 *
 * Unlike Telegraf's default Polling (which advances `offset` before processing),
 * a DurableReceiptError leaves the offset unchanged so Telegram redelivers the
 * unaccepted update on the next poll attempt after transient database recovery.
 */
export function createSafePoller(options: SafePollerOptions): SafePoller {
  const { telegram, allowedUpdates, handleUpdate, logger, onFatalError } = options;
  const pollTimeoutSeconds = options.pollTimeoutSeconds ?? DEFAULT_POLL_TIMEOUT_SECONDS;
  const baseRetryDelayMs = options.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;

  const abortController = new AbortController();
  let committedOffset = 0;
  let running = false;
  let loopPromise: Promise<void> | null = null;
  let consecutiveFailures = 0;

  const isAborted = (): boolean => abortController.signal.aborted;

  const computeBackoffMs = (failureCount: number): number => {
    const exponent = Math.min(failureCount - 1, 6);
    return Math.min(baseRetryDelayMs * 2 ** exponent, maxRetryDelayMs);
  };

  const runLoop = async (): Promise<void> => {
    logger.info(
      { component: 'safe-poller', allowedUpdates: [...allowedUpdates] },
      'Safe long-polling loop started',
    );

    try {
      while (!isAborted()) {
        let updates: Update[];

        try {
          updates = await telegram.callApi(
            'getUpdates',
            {
              timeout: pollTimeoutSeconds,
              offset: committedOffset,
              allowed_updates: allowedUpdates,
            },
            { signal: abortController.signal },
          );
          consecutiveFailures = 0;
        } catch (error) {
          if (isAborted() || isAbortError(error)) {
            break;
          }

          if (
            error instanceof TelegrafApiError &&
            (error.response.error_code === 401 || error.response.error_code === 409)
          ) {
            logger.fatal(
              {
                component: 'safe-poller',
                errorCode: error.response.error_code,
                err: sanitizeErrorForLog(error),
              },
              'Fatal Telegram polling error (invalid token or competing getUpdates consumer)',
            );
            onFatalError?.(error);
            break;
          }

          consecutiveFailures += 1;
          const retryAfterSeconds =
            error instanceof TelegrafApiError ? error.response.parameters?.retry_after : undefined;
          const waitMs =
            typeof retryAfterSeconds === 'number' && retryAfterSeconds > 0
              ? retryAfterSeconds * 1000
              : computeBackoffMs(consecutiveFailures);

          logger.warn(
            {
              component: 'safe-poller',
              retryDelayMs: waitMs,
              err: sanitizeErrorForLog(error),
            },
            'Transient Telegram getUpdates error; backing off before retrying',
          );
          await sleepWithAbort(waitMs, abortController.signal);
          continue;
        }

        if (updates.length === 0) {
          continue;
        }

        // Process in ascending update_id order and advance committedOffset ONLY after durable acceptance.
        const sortedUpdates = [...updates].sort((a, b) => a.update_id - b.update_id);

        for (const update of sortedUpdates) {
          if (isAborted()) {
            break;
          }

          try {
            await handleUpdate(update);
            committedOffset = Math.max(committedOffset, update.update_id + 1);
            consecutiveFailures = 0;
          } catch (error) {
            if (error instanceof DurableReceiptError) {
              consecutiveFailures += 1;
              const backoffMs = computeBackoffMs(consecutiveFailures);
              logger.error(
                {
                  component: 'safe-poller',
                  updateId: update.update_id,
                  committedOffset,
                  backoffMs,
                  err: sanitizeErrorForLog(error),
                },
                'Durable receipt failed; halting batch without advancing polling offset so Telegram will redeliver',
              );
              await sleepWithAbort(backoffMs, abortController.signal);
              break;
            }

            // Non-durable handler errors are logged and skipped so a poison interactive update
            // cannot stall the entire bot indefinitely.
            logger.error(
              {
                component: 'safe-poller',
                updateId: update.update_id,
                err: sanitizeErrorForLog(error),
              },
              'Unhandled non-durable update error; advancing offset past update',
            );
            committedOffset = Math.max(committedOffset, update.update_id + 1);
          }
        }
      }
    } finally {
      if (committedOffset > 0) {
        try {
          await telegram.callApi('getUpdates', { offset: committedOffset, limit: 1, timeout: 0 });
        } catch (syncError) {
          logger.debug(
            { component: 'safe-poller', err: sanitizeErrorForLog(syncError) },
            'Best-effort polling offset sync skipped during shutdown',
          );
        }
      }
      running = false;
      logger.info({ component: 'safe-poller', committedOffset }, 'Safe long-polling loop stopped');
    }
  };

  return {
    getCommittedOffset(): number {
      return committedOffset;
    },

    start(): void {
      if (running) {
        return;
      }
      running = true;
      loopPromise = runLoop();
    },

    async stop(): Promise<void> {
      if (!running && !loopPromise) {
        return;
      }
      abortController.abort();
      if (loopPromise) {
        await loopPromise;
        loopPromise = null;
      }
    },
  };
}
