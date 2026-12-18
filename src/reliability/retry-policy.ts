import type { Logger } from 'pino';
import type { RedisConnectionManager } from '../queue/connection.js';
import { sanitizeErrorForLog } from '../utils/redact.js';

export interface RetryPolicyConfig {
  readonly name: string;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly maxAttempts: number;
  /** Fractional jitter applied around exponential delay (e.g. 0.3 => +/-30%). */
  readonly jitterRatio: number;
  readonly multiplier: number;
}

export type RetryProviderKey =
  'telegram' | 'openai' | 'gemini' | 'database' | 'redis' | 'outbox' | 'default';

/**
 * Bounded, capped, jittered retry profiles per external subsystem.
 * Unlimited retries and zero-jitter lockstep retries are prohibited to prevent retry storms.
 */
export const PROVIDER_RETRY_POLICIES: Readonly<Record<RetryProviderKey, RetryPolicyConfig>> = {
  telegram: {
    name: 'telegram',
    baseDelayMs: 1_500,
    maxDelayMs: 60_000,
    maxAttempts: 6,
    jitterRatio: 0.3,
    multiplier: 2,
  },
  openai: {
    name: 'openai',
    baseDelayMs: 2_000,
    maxDelayMs: 60_000,
    maxAttempts: 5,
    jitterRatio: 0.35,
    multiplier: 2,
  },
  gemini: {
    name: 'gemini',
    baseDelayMs: 2_500,
    maxDelayMs: 60_000,
    maxAttempts: 5,
    jitterRatio: 0.35,
    multiplier: 2,
  },
  database: {
    name: 'database',
    baseDelayMs: 1_000,
    maxDelayMs: 30_000,
    maxAttempts: 5,
    jitterRatio: 0.3,
    multiplier: 2,
  },
  redis: {
    name: 'redis',
    baseDelayMs: 500,
    maxDelayMs: 15_000,
    maxAttempts: 10,
    jitterRatio: 0.3,
    multiplier: 2,
  },
  outbox: {
    name: 'outbox',
    baseDelayMs: 500,
    maxDelayMs: 30_000,
    maxAttempts: 10,
    jitterRatio: 0.25,
    multiplier: 2,
  },
  default: {
    name: 'default',
    baseDelayMs: 1_000,
    maxDelayMs: 30_000,
    maxAttempts: 5,
    jitterRatio: 0.25,
    multiplier: 2,
  },
};

export function resolveProviderRetryPolicy(providerIdentifier?: string): RetryPolicyConfig {
  if (!providerIdentifier) {
    return PROVIDER_RETRY_POLICIES.default;
  }
  const normalized = providerIdentifier.trim().toLowerCase();
  if (normalized.startsWith('openai')) {
    return PROVIDER_RETRY_POLICIES.openai;
  }
  if (normalized.startsWith('gemini')) {
    return PROVIDER_RETRY_POLICIES.gemini;
  }
  if (normalized.startsWith('telegram')) {
    return PROVIDER_RETRY_POLICIES.telegram;
  }
  if (normalized.startsWith('database') || normalized.startsWith('postgres')) {
    return PROVIDER_RETRY_POLICIES.database;
  }
  if (normalized.startsWith('redis')) {
    return PROVIDER_RETRY_POLICIES.redis;
  }
  return PROVIDER_RETRY_POLICIES.default;
}

export interface ComputeRetryDelayOptions {
  /** Provider-supplied Retry-After duration in ms (treated as a strict lower bound). */
  readonly retryAfterMs?: number;
  /** Deterministic [0, 1] value for unit tests; defaults to Math.random(). */
  readonly randomValue?: number;
  /** Extra positive jitter ceiling added on top of retryAfterMs to break herd alignment. */
  readonly retryAfterJitterCeilingMs?: number;
}

/**
 * Computes a bounded exponential backoff delay with random jitter.
 * When `retryAfterMs` is present (e.g., Telegram 429 or OpenAI/Gemini `Retry-After`),
 * strictly honors `retryAfterMs` as a floor and adds small positive jitter so concurrent
 * workers never resume in a synchronized retry storm.
 */
export function computeRetryDelayMs(
  policy: RetryPolicyConfig,
  attemptNumber: number,
  options: ComputeRetryDelayOptions = {},
): number {
  const safeAttempt = Math.max(1, Math.floor(attemptNumber));
  const random = Math.min(Math.max(options.randomValue ?? Math.random(), 0), 1);

  if (options.retryAfterMs !== undefined && options.retryAfterMs > 0) {
    const jitterCeiling = Math.max(0, options.retryAfterJitterCeilingMs ?? 500);
    const positiveJitter = Math.round(random * jitterCeiling);
    return Math.max(50, Math.round(options.retryAfterMs) + positiveJitter);
  }

  const exponent = Math.min(safeAttempt - 1, 10);
  const rawExponential = policy.baseDelayMs * policy.multiplier ** exponent;
  const capped = Math.min(rawExponential, policy.maxDelayMs);
  const clampedJitter = Math.min(Math.max(policy.jitterRatio, 0), 0.9);
  const factor = 1 - clampedJitter + random * (2 * clampedJitter);
  return Math.max(50, Math.round(capped * factor));
}

export function computeNextRetryAt(delayMs: number, nowMs = Date.now()): Date {
  return new Date(nowMs + Math.max(0, Math.round(delayMs)));
}

/**
 * Control-flow signal raised when a translation job should be delayed in BullMQ to respect
 * a provider-wide cooldown or `Retry-After` header without burning immediate retries or
 * hammering an already rate-limited/degraded translation API.
 */
export class TranslationRateLimitedSignal extends Error {
  public readonly delayMs: number;
  public readonly provider: string;
  public readonly reason: 'cooldown' | 'provider_429' | 'provider_outage';

  public constructor(
    delayMs: number,
    provider: string,
    reason: 'cooldown' | 'provider_429' | 'provider_outage',
  ) {
    super(`Translation delayed ${delayMs}ms for provider ${provider} (${reason})`);
    this.name = 'TranslationRateLimitedSignal';
    this.delayMs = Math.max(50, Math.round(delayMs));
    this.provider = provider;
    this.reason = reason;
  }
}

export interface ProviderCooldownCoordinator {
  getRemainingCooldownMs(provider: string): Promise<number>;
  recordProviderBackoff(
    provider: string,
    params: {
      readonly reason: 'provider_429' | 'provider_outage';
      readonly retryAfterMs?: number;
    },
  ): Promise<number>;
  recordSuccess(provider: string): Promise<void>;
  getConsecutiveFailures(provider: string): number;
}

export interface CreateProviderCooldownCoordinatorOptions {
  readonly redisManager?: RedisConnectionManager;
  readonly logger: Logger;
  readonly prefix?: string;
}

/**
 * Shared Redis-backed (with local fallback) per-provider backoff coordinator.
 *
 * Prevents retry storms when OpenAI or Gemini returns HTTP 429 (`Retry-After`) or 5xx outages:
 * all concurrent translation workers observe the active cooldown and smoothly defer jobs
 * with jitter instead of sending synchronized bursts into a degraded upstream API.
 */
export function createProviderCooldownCoordinator(
  options: CreateProviderCooldownCoordinatorOptions,
): ProviderCooldownCoordinator {
  const { redisManager, logger } = options;
  const prefix = options.prefix ?? 'posta:provider-cooldown:';

  const localCooldownUntil = new Map<string, number>();
  const consecutiveFailuresByProvider = new Map<string, number>();
  const MAX_TRACKED_PROVIDERS = 1_000;

  const normalizeProvider = (provider: string): string =>
    provider.trim().toLowerCase() || 'default';
  const keyFor = (provider: string): string => `${prefix}${normalizeProvider(provider)}`;

  const pruneMapsIfNeeded = (nowMs: number): void => {
    if (localCooldownUntil.size >= MAX_TRACKED_PROVIDERS) {
      for (const [k, exp] of localCooldownUntil.entries()) {
        if (exp <= nowMs) {
          localCooldownUntil.delete(k);
        }
      }
      while (localCooldownUntil.size >= MAX_TRACKED_PROVIDERS) {
        const oldest = localCooldownUntil.keys().next();
        if (oldest.done) break;
        localCooldownUntil.delete(oldest.value);
      }
    }
    while (consecutiveFailuresByProvider.size >= MAX_TRACKED_PROVIDERS) {
      const oldest = consecutiveFailuresByProvider.keys().next();
      if (oldest.done) break;
      consecutiveFailuresByProvider.delete(oldest.value);
    }
  };

  return {
    async getRemainingCooldownMs(provider: string): Promise<number> {
      const normalized = normalizeProvider(provider);
      const localRemaining = Math.max(0, (localCooldownUntil.get(normalized) ?? 0) - Date.now());
      if (!redisManager) {
        return localRemaining;
      }

      try {
        const redis = redisManager.getQueueConnection();
        const ttl = await redis.pttl(keyFor(normalized));
        return Math.max(localRemaining, ttl > 0 ? ttl : 0);
      } catch {
        return localRemaining;
      }
    },

    async recordProviderBackoff(
      provider: string,
      params: {
        readonly reason: 'provider_429' | 'provider_outage';
        readonly retryAfterMs?: number;
      },
    ): Promise<number> {
      const normalized = normalizeProvider(provider);
      const nowMs = Date.now();
      pruneMapsIfNeeded(nowMs);
      const nextFailureCount = (consecutiveFailuresByProvider.get(normalized) ?? 0) + 1;
      consecutiveFailuresByProvider.set(normalized, nextFailureCount);

      const policy = resolveProviderRetryPolicy(normalized);
      const effectiveDelayMs = computeRetryDelayMs(policy, nextFailureCount, {
        ...(params.retryAfterMs !== undefined ? { retryAfterMs: params.retryAfterMs } : {}),
      });

      const until = nowMs + effectiveDelayMs;
      const existingLocal = localCooldownUntil.get(normalized) ?? 0;
      if (until > existingLocal) {
        localCooldownUntil.set(normalized, until);
      }

      if (redisManager) {
        try {
          const redis = redisManager.getQueueConnection();
          const key = keyFor(normalized);
          const currentTtl = await redis.pttl(key);
          if (currentTtl < effectiveDelayMs) {
            await redis.set(key, String(until), 'PX', effectiveDelayMs);
          }
        } catch (error) {
          logger.debug(
            {
              component: 'provider-cooldown',
              provider: normalized,
              effectiveDelayMs,
              err: sanitizeErrorForLog(error),
            },
            'Redis unavailable while storing provider cooldown; local cooldown remains active',
          );
        }
      }

      logger.warn(
        {
          component: 'provider-cooldown',
          provider: normalized,
          reason: params.reason,
          consecutiveFailures: nextFailureCount,
          retryDelayMs: effectiveDelayMs,
          nextRetryAt: computeNextRetryAt(effectiveDelayMs).toISOString(),
        },
        'Activated shared translation provider backoff cooldown to prevent retry storm',
      );

      return effectiveDelayMs;
    },

    async recordSuccess(provider: string): Promise<void> {
      const normalized = normalizeProvider(provider);
      consecutiveFailuresByProvider.delete(normalized);
      localCooldownUntil.delete(normalized);
      if (redisManager) {
        try {
          const redis = redisManager.getQueueConnection();
          await redis.del(keyFor(normalized));
        } catch {
          // Non-fatal; TTL expires automatically.
        }
      }
    },

    getConsecutiveFailures(provider: string): number {
      return consecutiveFailuresByProvider.get(normalizeProvider(provider)) ?? 0;
    },
  };
}
