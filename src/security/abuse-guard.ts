import type { Logger } from 'pino';
import type { RedisConnectionManager } from '../queue/connection.js';
import type { TelegramId } from '../types/index.js';
import { sanitizeErrorForLog } from '../utils/redact.js';

export interface AbuseLimitDecision {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly limit: number;
  readonly retryAfterMs: number;
}

export interface AbuseGuardConfig {
  readonly commandLimitMax?: number;
  readonly commandLimitWindowMs?: number;
  readonly registrationLimitMax?: number;
  readonly registrationLimitWindowMs?: number;
  readonly manualRetryLimitMax?: number;
  readonly manualRetryLimitWindowMs?: number;
  readonly sourceIngestionLimitMax?: number;
  readonly sourceIngestionLimitWindowMs?: number;
  readonly maxDestinationsPerUser?: number;
}

export interface AbuseGuard {
  readonly maxDestinationsPerUser: number;
  checkCommandLimit(telegramUserId: TelegramId): Promise<AbuseLimitDecision>;
  checkRegistrationLimit(userId: string): Promise<AbuseLimitDecision>;
  checkManualRetryLimit(userId: string): Promise<AbuseLimitDecision>;
  checkSourceIngestionLimit(telegramChannelId: TelegramId): Promise<AbuseLimitDecision>;
}

export interface CreateAbuseGuardOptions {
  readonly redisManager?: RedisConnectionManager;
  readonly logger: Logger;
  readonly prefix?: string;
  readonly config?: AbuseGuardConfig;
  readonly now?: () => number;
}

export const DEFAULT_ABUSE_LIMITS = {
  commandLimitMax: 40,
  commandLimitWindowMs: 60_000,
  registrationLimitMax: 15,
  registrationLimitWindowMs: 300_000,
  manualRetryLimitMax: 10,
  manualRetryLimitWindowMs: 300_000,
  sourceIngestionLimitMax: 60,
  sourceIngestionLimitWindowMs: 60_000,
  maxDestinationsPerUser: 20,
} as const;

const FIXED_WINDOW_INCR_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {current, ttl}
`;

interface MemoryBucket {
  count: number;
  expiresAt: number;
}

const MAX_MEMORY_BUCKETS = 10_000;

/**
 * Multi-layer abuse protection guard backed by atomic Redis counters with a bounded
 * per-process in-memory fallback when Redis is absent or transiently unavailable.
 *
 * Enforces configurable limits on:
 * - Interactive bot commands & callbacks per Telegram user
 * - Channel verification & registration attempts per user (protects Bot API quota)
 * - Manual delivery retry requests per user
 * - Source channel post ingestion bursts (prevents queue & outbox flooding)
 * - Maximum destination channels per user (prevents fan-out amplification)
 */
export function createAbuseGuard(options: CreateAbuseGuardOptions): AbuseGuard {
  const { redisManager, logger } = options;
  const prefix = options.prefix ?? 'posta:abuse:';
  const nowFn = options.now ?? (() => Date.now());

  const commandLimitMax = Math.max(
    1,
    options.config?.commandLimitMax ?? DEFAULT_ABUSE_LIMITS.commandLimitMax,
  );
  const commandLimitWindowMs = Math.max(
    1_000,
    options.config?.commandLimitWindowMs ?? DEFAULT_ABUSE_LIMITS.commandLimitWindowMs,
  );
  const registrationLimitMax = Math.max(
    1,
    options.config?.registrationLimitMax ?? DEFAULT_ABUSE_LIMITS.registrationLimitMax,
  );
  const registrationLimitWindowMs = Math.max(
    1_000,
    options.config?.registrationLimitWindowMs ?? DEFAULT_ABUSE_LIMITS.registrationLimitWindowMs,
  );
  const manualRetryLimitMax = Math.max(
    1,
    options.config?.manualRetryLimitMax ?? DEFAULT_ABUSE_LIMITS.manualRetryLimitMax,
  );
  const manualRetryLimitWindowMs = Math.max(
    1_000,
    options.config?.manualRetryLimitWindowMs ?? DEFAULT_ABUSE_LIMITS.manualRetryLimitWindowMs,
  );
  const sourceIngestionLimitMax = Math.max(
    1,
    options.config?.sourceIngestionLimitMax ?? DEFAULT_ABUSE_LIMITS.sourceIngestionLimitMax,
  );
  const sourceIngestionLimitWindowMs = Math.max(
    1_000,
    options.config?.sourceIngestionLimitWindowMs ??
      DEFAULT_ABUSE_LIMITS.sourceIngestionLimitWindowMs,
  );
  const maxDestinationsPerUser = Math.max(
    1,
    options.config?.maxDestinationsPerUser ?? DEFAULT_ABUSE_LIMITS.maxDestinationsPerUser,
  );

  const memoryBuckets = new Map<string, MemoryBucket>();

  const pruneMemoryBuckets = (nowMs: number): void => {
    if (memoryBuckets.size < MAX_MEMORY_BUCKETS) {
      return;
    }
    for (const [key, bucket] of memoryBuckets.entries()) {
      if (bucket.expiresAt <= nowMs) {
        memoryBuckets.delete(key);
      }
    }
    if (memoryBuckets.size >= MAX_MEMORY_BUCKETS) {
      // Drop oldest inserted entries to bound memory strictly.
      const overflow = memoryBuckets.size - Math.floor(MAX_MEMORY_BUCKETS * 0.8);
      let dropped = 0;
      for (const key of memoryBuckets.keys()) {
        memoryBuckets.delete(key);
        dropped += 1;
        if (dropped >= overflow) {
          break;
        }
      }
    }
  };

  const checkInMemory = (key: string, max: number, windowMs: number): AbuseLimitDecision => {
    const nowMs = nowFn();
    pruneMemoryBuckets(nowMs);

    const existing = memoryBuckets.get(key);
    if (!existing || existing.expiresAt <= nowMs) {
      memoryBuckets.set(key, { count: 1, expiresAt: nowMs + windowMs });
      return {
        allowed: true,
        remaining: Math.max(0, max - 1),
        limit: max,
        retryAfterMs: 0,
      };
    }

    existing.count += 1;
    const allowed = existing.count <= max;
    return {
      allowed,
      remaining: Math.max(0, max - existing.count),
      limit: max,
      retryAfterMs: allowed ? 0 : Math.max(100, existing.expiresAt - nowMs),
    };
  };

  const checkWindow = async (
    scope: string,
    subjectId: string,
    max: number,
    windowMs: number,
  ): Promise<AbuseLimitDecision> => {
    const key = `${prefix}${scope}:${subjectId}`;

    if (redisManager) {
      try {
        const redis = redisManager.getQueueConnection();
        const raw = await redis.eval(FIXED_WINDOW_INCR_LUA, 1, key, String(windowMs));
        if (Array.isArray(raw) && raw.length >= 2) {
          const count = Number(raw[0]);
          const ttlMs = Number(raw[1]);
          if (Number.isFinite(count) && Number.isFinite(ttlMs)) {
            const allowed = count <= max;
            return {
              allowed,
              remaining: Math.max(0, max - count),
              limit: max,
              retryAfterMs: allowed ? 0 : Math.max(100, ttlMs),
            };
          }
        }
      } catch (error) {
        logger.debug(
          { component: 'abuse-guard', scope, err: sanitizeErrorForLog(error) },
          'Redis abuse counter unavailable; falling back to bounded local window',
        );
      }
    }

    return checkInMemory(key, max, windowMs);
  };

  return {
    maxDestinationsPerUser,

    checkCommandLimit(telegramUserId: TelegramId): Promise<AbuseLimitDecision> {
      return checkWindow('cmd', telegramUserId, commandLimitMax, commandLimitWindowMs);
    },

    checkRegistrationLimit(userId: string): Promise<AbuseLimitDecision> {
      return checkWindow('reg', userId, registrationLimitMax, registrationLimitWindowMs);
    },

    checkManualRetryLimit(userId: string): Promise<AbuseLimitDecision> {
      return checkWindow('retry', userId, manualRetryLimitMax, manualRetryLimitWindowMs);
    },

    checkSourceIngestionLimit(telegramChannelId: TelegramId): Promise<AbuseLimitDecision> {
      return checkWindow(
        'ingest',
        telegramChannelId,
        sourceIngestionLimitMax,
        sourceIngestionLimitWindowMs,
      );
    },
  };
}
