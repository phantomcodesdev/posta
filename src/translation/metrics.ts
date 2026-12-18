import type { TranslationMetricsSnapshot } from './types.js';

export interface TranslationMetricsTracker {
  recordCacheHit(tier: 'redis' | 'database'): void;
  recordSameLanguageBypass(): void;
  recordProviderSuccess(durationMs: number): void;
  recordProviderFailure(errorCode: string, durationMs?: number): void;
  recordQueueWait(waitMs: number): void;
  getSnapshot(): TranslationMetricsSnapshot;
  reset(): void;
}

export function createTranslationMetricsTracker(): TranslationMetricsTracker {
  let totalRequests = 0;
  let redisCacheHits = 0;
  let databaseCacheHits = 0;
  let cacheMisses = 0;
  let sameLanguageBypasses = 0;
  let providerCalls = 0;
  let providerFailures = 0;
  let totalDurationMs = 0;
  let durationSamples = 0;
  let lastRequestDurationMs: number | null = null;
  let totalQueueWaitMs = 0;
  let queueWaitSamples = 0;
  let lastQueueWaitMs: number | null = null;
  let failuresByCode: Record<string, number> = {};

  return {
    recordCacheHit(tier: 'redis' | 'database'): void {
      totalRequests += 1;
      if (tier === 'redis') {
        redisCacheHits += 1;
      } else {
        databaseCacheHits += 1;
      }
    },

    recordSameLanguageBypass(): void {
      totalRequests += 1;
      sameLanguageBypasses += 1;
    },

    recordProviderSuccess(durationMs: number): void {
      totalRequests += 1;
      cacheMisses += 1;
      providerCalls += 1;
      const safeDuration = Math.max(0, Math.round(durationMs));
      totalDurationMs += safeDuration;
      durationSamples += 1;
      lastRequestDurationMs = safeDuration;
    },

    recordProviderFailure(errorCode: string, durationMs?: number): void {
      totalRequests += 1;
      cacheMisses += 1;
      providerCalls += 1;
      providerFailures += 1;
      failuresByCode[errorCode] = (failuresByCode[errorCode] ?? 0) + 1;
      if (durationMs !== undefined) {
        const safeDuration = Math.max(0, Math.round(durationMs));
        totalDurationMs += safeDuration;
        durationSamples += 1;
        lastRequestDurationMs = safeDuration;
      }
    },

    recordQueueWait(waitMs: number): void {
      const safeWait = Math.max(0, Math.round(waitMs));
      totalQueueWaitMs += safeWait;
      queueWaitSamples += 1;
      lastQueueWaitMs = safeWait;
    },

    getSnapshot(): TranslationMetricsSnapshot {
      const cacheHits = redisCacheHits + databaseCacheHits;
      const cacheLookupTotal = cacheHits + cacheMisses;

      return {
        totalRequests,
        cacheHits,
        redisCacheHits,
        databaseCacheHits,
        cacheMisses,
        cacheHitRate: cacheLookupTotal > 0 ? Number((cacheHits / cacheLookupTotal).toFixed(4)) : 0,
        sameLanguageBypasses,
        providerCalls,
        providerFailures,
        providerFailureRate:
          providerCalls > 0 ? Number((providerFailures / providerCalls).toFixed(4)) : 0,
        averageRequestDurationMs:
          durationSamples > 0 ? Math.round(totalDurationMs / durationSamples) : 0,
        lastRequestDurationMs,
        averageQueueWaitMs:
          queueWaitSamples > 0 ? Math.round(totalQueueWaitMs / queueWaitSamples) : 0,
        lastQueueWaitMs,
        failuresByCode: { ...failuresByCode },
      };
    },

    reset(): void {
      totalRequests = 0;
      redisCacheHits = 0;
      databaseCacheHits = 0;
      cacheMisses = 0;
      sameLanguageBypasses = 0;
      providerCalls = 0;
      providerFailures = 0;
      totalDurationMs = 0;
      durationSamples = 0;
      lastRequestDurationMs = null;
      totalQueueWaitMs = 0;
      queueWaitSamples = 0;
      lastQueueWaitMs = null;
      failuresByCode = {};
    },
  };
}
