import { createHash } from 'node:crypto';
import type { Logger } from 'pino';
import { z } from 'zod';
import { TranslationStatus } from '../generated/prisma/client.js';
import type { RedisConnectionManager } from '../queue/connection.js';
import type { TranslationRepository } from '../repositories/translation.repository.js';
import { sanitizeErrorForLog } from '../utils/redact.js';

export interface TranslationCacheKey {
  readonly contentFingerprint: string;
  readonly configFingerprint: string;
  readonly targetLanguage: string;
  readonly provider: string;
}

export interface CachedTranslationEntry {
  readonly translatedContent: string;
  readonly sourceLanguage: string | null;
  readonly sameLanguageBypass: boolean;
  readonly tier: 'redis' | 'database';
}

export interface StoreTranslationCacheInput extends TranslationCacheKey {
  readonly translatedContent: string;
  readonly sourceLanguage: string | null;
  readonly sameLanguageBypass: boolean;
  readonly durationMs: number;
  readonly persistToDatabase?: boolean;
}

export interface TranslationCacheGetOptions {
  readonly skipDatabase?: boolean;
}

export interface TranslationCache {
  get(
    key: TranslationCacheKey,
    options?: TranslationCacheGetOptions,
  ): Promise<CachedTranslationEntry | null>;
  set(input: StoreTranslationCacheInput): Promise<void>;
}

const redisEntrySchema = z.object({
  translatedContent: z.string(),
  sourceLanguage: z.string().nullable(),
  sameLanguageBypass: z.boolean().default(false),
});

const DEFAULT_CACHE_TTL_SECONDS = 86_400; // 24 hours (strict maximum)
const MAX_CACHE_TTL_SECONDS = 86_400; // Never retain translated content beyond 24 hours

export interface CreateTranslationCacheOptions {
  readonly translationRepository?: TranslationRepository;
  readonly redisManager?: RedisConnectionManager;
  readonly logger: Logger;
  readonly redisPrefix?: string;
  readonly ttlSeconds?: number;
  readonly now?: () => Date;
}

export function buildTranslationRedisCacheKey(prefix: string, key: TranslationCacheKey): string {
  const digest = createHash('sha256')
    .update(
      `${key.contentFingerprint}|${key.configFingerprint}|${key.targetLanguage.trim().toLowerCase()}|${key.provider.trim().toLowerCase()}`,
      'utf8',
    )
    .digest('hex');
  return `${prefix}${digest}`;
}

/**
 * Two-tier translation cache combining fast Redis lookup (Tier 1) and durable
 * PostgreSQL `translations` records (Tier 2).
 *
 * Keys include `(contentFingerprint, configFingerprint, targetLanguage, provider)` so
 * changing source content, user instructions/tone, target language, or provider/model
 * automatically bypasses stale cached translations.
 */
export function createTranslationCache(options: CreateTranslationCacheOptions): TranslationCache {
  const { translationRepository, redisManager, logger } = options;
  const redisPrefix = options.redisPrefix ?? 'posta:translation-cache:';
  const ttlSeconds = Math.min(
    MAX_CACHE_TTL_SECONDS,
    Math.max(60, options.ttlSeconds ?? DEFAULT_CACHE_TTL_SECONDS),
  );
  const nowFn = options.now ?? (() => new Date());

  const writeRedisBestEffort = async (
    key: TranslationCacheKey,
    entry: {
      readonly translatedContent: string;
      readonly sourceLanguage: string | null;
      readonly sameLanguageBypass: boolean;
    },
    overrideTtlSeconds?: number,
  ): Promise<void> => {
    if (!redisManager) {
      return;
    }
    const effectiveTtlSeconds = Math.min(
      ttlSeconds,
      Math.max(1, Math.floor(overrideTtlSeconds ?? ttlSeconds)),
    );
    try {
      const redis = redisManager.getQueueConnection();
      await redis.set(
        buildTranslationRedisCacheKey(redisPrefix, key),
        JSON.stringify(entry),
        'EX',
        effectiveTtlSeconds,
      );
    } catch (error) {
      logger.debug(
        { component: 'translation-cache', err: sanitizeErrorForLog(error) },
        'Non-fatal error writing translation cache entry to Redis',
      );
    }
  };

  return {
    async get(
      key: TranslationCacheKey,
      getOptions?: TranslationCacheGetOptions,
    ): Promise<CachedTranslationEntry | null> {
      const normalizedKey: TranslationCacheKey = {
        contentFingerprint: key.contentFingerprint,
        configFingerprint: key.configFingerprint,
        targetLanguage: key.targetLanguage.trim().toLowerCase(),
        provider: key.provider.trim().toLowerCase(),
      };

      // Tier 1: Fast Redis lookup (best-effort; falls through cleanly on Redis hiccup).
      if (redisManager) {
        try {
          const redis = redisManager.getQueueConnection();
          const raw = await redis.get(buildTranslationRedisCacheKey(redisPrefix, normalizedKey));
          if (raw) {
            const parsed = redisEntrySchema.safeParse(JSON.parse(raw));
            if (parsed.success) {
              return {
                translatedContent: parsed.data.translatedContent,
                sourceLanguage: parsed.data.sourceLanguage,
                sameLanguageBypass: parsed.data.sameLanguageBypass,
                tier: 'redis',
              };
            }
          }
        } catch (error) {
          logger.debug(
            { component: 'translation-cache', err: sanitizeErrorForLog(error) },
            'Non-fatal error reading translation cache entry from Redis; falling back to PostgreSQL',
          );
        }
      }

      // Tier 2: Durable PostgreSQL lookup (skipped when caller already verified DB translation row).
      if (!getOptions?.skipDatabase && translationRepository) {
        const dbHit = await translationRepository.findReusable(normalizedKey);
        if (dbHit && dbHit.translatedContent !== null) {
          const remainingMs =
            dbHit.createdAt.getTime() + MAX_CACHE_TTL_SECONDS * 1_000 - nowFn().getTime();
          if (remainingMs <= 0) {
            return null;
          }
          const remainingSeconds = Math.max(1, Math.floor(remainingMs / 1_000));
          await writeRedisBestEffort(
            normalizedKey,
            {
              translatedContent: dbHit.translatedContent,
              sourceLanguage: dbHit.sourceLanguage,
              sameLanguageBypass: dbHit.sameLanguageBypass,
            },
            remainingSeconds,
          );
          return {
            translatedContent: dbHit.translatedContent,
            sourceLanguage: dbHit.sourceLanguage,
            sameLanguageBypass: dbHit.sameLanguageBypass,
            tier: 'database',
          };
        }
      }

      return null;
    },

    async set(input: StoreTranslationCacheInput): Promise<void> {
      const normalizedKey: TranslationCacheKey = {
        contentFingerprint: input.contentFingerprint,
        configFingerprint: input.configFingerprint,
        targetLanguage: input.targetLanguage.trim().toLowerCase(),
        provider: input.provider.trim().toLowerCase(),
      };

      await writeRedisBestEffort(normalizedKey, {
        translatedContent: input.translatedContent,
        sourceLanguage: input.sourceLanguage,
        sameLanguageBypass: input.sameLanguageBypass,
      });

      if (input.persistToDatabase !== false && translationRepository) {
        await translationRepository.upsert({
          contentFingerprint: normalizedKey.contentFingerprint,
          configFingerprint: normalizedKey.configFingerprint,
          sourceLanguage: input.sourceLanguage,
          targetLanguage: normalizedKey.targetLanguage,
          translatedContent: input.translatedContent,
          provider: normalizedKey.provider,
          status: TranslationStatus.COMPLETED,
          sameLanguageBypass: input.sameLanguageBypass,
          durationMs: input.durationMs,
          errorCode: null,
          errorMessage: null,
        });
      }
    },
  };
}
