import type { Logger } from 'pino';
import type { RedisConnectionManager } from '../queue/connection.js';
import type { TelegramId } from '../types/index.js';
import { sanitizeErrorForLog } from '../utils/redact.js';

export interface RateLimitSlotResult {
  readonly allowed: boolean;
  readonly delayMs: number;
  readonly reason?: 'cooldown' | 'per_chat_pace';
}

export interface TelegramRateLimiter {
  acquireChatSlot(telegramChannelId: TelegramId): Promise<RateLimitSlotResult>;
  recordRetryAfter(telegramChannelId: TelegramId, retryAfterMs: number): Promise<number>;
  getCooldownRemainingMs(telegramChannelId: TelegramId): Promise<number>;
}

export interface CreateTelegramRateLimiterOptions {
  readonly redisManager?: RedisConnectionManager;
  readonly logger: Logger;
  readonly prefix?: string;
  readonly perChatMinIntervalMs?: number;
  readonly retryAfterJitterMs?: number;
}

const DEFAULT_PER_CHAT_MIN_INTERVAL_MS = 1_100;
const DEFAULT_RETRY_AFTER_JITTER_MS = 350;
const MAX_LOCAL_RATE_LIMIT_ENTRIES = 5_000;

function pruneTimestampMap(map: Map<string, number>, now: number, maxEntries: number): void {
  if (map.size < maxEntries) {
    return;
  }
  for (const [key, expiresAt] of map.entries()) {
    if (expiresAt <= now) {
      map.delete(key);
    }
  }
  // If still above cap (many active chats simultaneously), evict oldest inserted keys first.
  while (map.size >= maxEntries) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

// Atomic Redis Lua script:
// 1. If a 429 cooldown key exists for this chat, return its remaining TTL (> 0) without advancing the slot.
// 2. Otherwise check/reserve the per-chat pacing key atomically so concurrent workers targeting
//    the SAME destination channel space sends cleanly without bursting into Telegram 429 limits.
const ACQUIRE_SLOT_LUA = `
local cooldownKey = KEYS[1]
local paceKey = KEYS[2]
local minIntervalMs = tonumber(ARGV[1])

local cooldownTtl = redis.call('PTTL', cooldownKey)
if cooldownTtl and cooldownTtl > 0 then
  return {0, cooldownTtl, 'cooldown'}
end

if minIntervalMs <= 0 then
  return {1, 0, 'ok'}
end

local acquired = redis.call('SET', paceKey, '1', 'PX', minIntervalMs, 'NX')
if acquired then
  return {1, 0, 'ok'}
end

local paceTtl = redis.call('PTTL', paceKey)
if not paceTtl or paceTtl < 50 then
  paceTtl = minIntervalMs
end
return {0, paceTtl, 'per_chat_pace'}
`;

/**
 * Redis-backed per-destination rate limiter & Telegram `retry_after` cooldown coordinator.
 *
 * Ensures that:
 * - When Telegram returns `429 retry_after`, ALL workers targeting that destination chat
 *   respect the shared cooldown immediately instead of repeatedly hitting Telegram rate limits.
 * - Concurrent delivery workers targeting the SAME destination channel are spaced apart
 *   (~1.1s default) while deliveries to DIFFERENT channels proceed concurrently.
 * - Falls back seamlessly to an in-memory map if Redis is unavailable or omitted in unit tests.
 */
export function createTelegramRateLimiter(
  options: CreateTelegramRateLimiterOptions,
): TelegramRateLimiter {
  const { redisManager, logger } = options;
  const prefix = options.prefix ?? 'posta:tg-rl:';
  const perChatMinIntervalMs = Math.max(
    0,
    options.perChatMinIntervalMs ?? DEFAULT_PER_CHAT_MIN_INTERVAL_MS,
  );
  const retryAfterJitterMs = Math.max(
    0,
    options.retryAfterJitterMs ?? DEFAULT_RETRY_AFTER_JITTER_MS,
  );

  // Local fallback map when Redis is absent or transiently unreachable.
  const localCooldownUntil = new Map<string, number>();
  const localPaceUntil = new Map<string, number>();

  const cooldownKey = (chatId: TelegramId): string => `${prefix}cooldown:${chatId}`;
  const paceKey = (chatId: TelegramId): string => `${prefix}pace:${chatId}`;

  const acquireLocally = (chatId: TelegramId): RateLimitSlotResult => {
    const now = Date.now();
    const cooldownEnd = localCooldownUntil.get(chatId) ?? 0;
    if (cooldownEnd > now) {
      return { allowed: false, delayMs: cooldownEnd - now, reason: 'cooldown' };
    }
    if (cooldownEnd > 0) {
      localCooldownUntil.delete(chatId);
    }

    if (perChatMinIntervalMs > 0) {
      const paceEnd = localPaceUntil.get(chatId) ?? 0;
      if (paceEnd > now) {
        return { allowed: false, delayMs: paceEnd - now, reason: 'per_chat_pace' };
      }
      pruneTimestampMap(localPaceUntil, now, MAX_LOCAL_RATE_LIMIT_ENTRIES);
      localPaceUntil.set(chatId, now + perChatMinIntervalMs);
    }

    return { allowed: true, delayMs: 0 };
  };

  return {
    async acquireChatSlot(telegramChannelId: TelegramId): Promise<RateLimitSlotResult> {
      if (!redisManager) {
        return acquireLocally(telegramChannelId);
      }

      try {
        const redis = redisManager.getQueueConnection();
        const raw = (await redis.eval(
          ACQUIRE_SLOT_LUA,
          2,
          cooldownKey(telegramChannelId),
          paceKey(telegramChannelId),
          String(perChatMinIntervalMs),
        )) as [unknown, unknown, unknown];

        const allowed = Number(raw[0]) === 1;
        const delayMs = Math.max(0, Number(raw[1]) || 0);
        const reason =
          raw[2] === 'cooldown'
            ? 'cooldown'
            : raw[2] === 'per_chat_pace'
              ? 'per_chat_pace'
              : undefined;

        return allowed
          ? { allowed: true, delayMs: 0 }
          : {
              allowed: false,
              delayMs: Math.max(50, delayMs),
              ...(reason ? { reason } : {}),
            };
      } catch (error) {
        logger.debug(
          {
            component: 'telegram-rate-limiter',
            telegramChannelId,
            err: sanitizeErrorForLog(error),
          },
          'Redis rate-limiter check failed; using local fallback',
        );
        return acquireLocally(telegramChannelId);
      }
    },

    async recordRetryAfter(telegramChannelId: TelegramId, retryAfterMs: number): Promise<number> {
      const jitter = retryAfterJitterMs > 0 ? Math.round(Math.random() * retryAfterJitterMs) : 0;
      const effectiveDelayMs = Math.max(500, Math.round(retryAfterMs) + jitter);
      const now = Date.now();
      const until = now + effectiveDelayMs;
      pruneTimestampMap(localCooldownUntil, now, MAX_LOCAL_RATE_LIMIT_ENTRIES);
      localCooldownUntil.set(telegramChannelId, until);

      if (redisManager) {
        try {
          const redis = redisManager.getQueueConnection();
          // Extend cooldown monotonically so an older shorter 429 never shortens an active longer cooldown.
          const key = cooldownKey(telegramChannelId);
          const currentTtl = await redis.pttl(key);
          if (currentTtl < effectiveDelayMs) {
            await redis.set(key, String(until), 'PX', effectiveDelayMs);
          }
        } catch (error) {
          logger.warn(
            {
              component: 'telegram-rate-limiter',
              telegramChannelId,
              effectiveDelayMs,
              err: sanitizeErrorForLog(error),
            },
            'Failed to store Telegram retry_after cooldown in Redis; local cooldown remains active',
          );
        }
      }

      logger.warn(
        {
          component: 'telegram-rate-limiter',
          telegramChannelId,
          retryAfterMs,
          effectiveDelayMs,
        },
        'Recorded Telegram 429 retry_after cooldown for destination channel',
      );

      return effectiveDelayMs;
    },

    async getCooldownRemainingMs(telegramChannelId: TelegramId): Promise<number> {
      const localRemaining = Math.max(
        0,
        (localCooldownUntil.get(telegramChannelId) ?? 0) - Date.now(),
      );
      if (!redisManager) {
        return localRemaining;
      }

      try {
        const redis = redisManager.getQueueConnection();
        const ttl = await redis.pttl(cooldownKey(telegramChannelId));
        return Math.max(localRemaining, ttl > 0 ? ttl : 0);
      } catch {
        return localRemaining;
      }
    },
  };
}
