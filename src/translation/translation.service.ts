import type { Logger } from 'pino';
import { findSupportedLanguage, normalizeLanguageCode } from '../config/languages.js';
import {
  computeContentFingerprint,
  computeTranslationConfigFingerprint,
} from '../repositories/translation.repository.js';
import type {
  TranslationExecutionRequest,
  TranslationExecutionResponse,
  TranslationStageExecutor,
} from '../services/distribution/pipeline-stages.service.js';
import { sanitizeErrorForLog } from '../utils/redact.js';
import type { TranslationCache } from './cache.js';
import {
  TranslationContentTooLongError,
  TranslationError,
  TranslationMalformedResponseError,
  TranslationUnsupportedLanguageError,
} from './errors.js';
import { detectSourceLanguage, isReliableSameLanguage } from './language-detector.js';
import { createTranslationMetricsTracker, type TranslationMetricsTracker } from './metrics.js';
import {
  joinTranslatedChunks,
  protectText,
  restoreProtectedText,
  splitIntoTranslatableChunks,
  type TextChunk,
} from './text-protector.js';
import type {
  TranslateTextInput,
  TranslateTextResult,
  TranslationMetricsSnapshot,
  TranslationProvider,
} from './types.js';

export interface TranslationService extends TranslationStageExecutor {
  readonly provider: string;
  readonly providerInstance: TranslationProvider;
  readonly metrics: TranslationMetricsTracker;
  translateText(input: TranslateTextInput): Promise<TranslateTextResult>;
  getMetrics(): TranslationMetricsSnapshot;
}

export interface CreateTranslationServiceOptions {
  readonly provider: TranslationProvider;
  readonly cache?: TranslationCache;
  readonly metrics?: TranslationMetricsTracker;
  readonly logger: Logger;
  readonly maxInputChars?: number;
  readonly maxChunkChars?: number;
}

const DEFAULT_MAX_INPUT_CHARS = 16_000;
const DEFAULT_MAX_CHUNK_CHARS = 3_000;

/**
 * Production Translation Service orchestrating:
 * 1. Language validation against Phase 8 registry + provider capabilities.
 * 2. Length enforcement & safe boundary chunking for long Telegram messages.
 * 3. Script & lexical source language detection with reliable same-language bypass.
 * 4. Two-tier caching (Redis + PostgreSQL) keyed by `(contentFingerprint, configFingerprint, targetLanguage, provider)`.
 * 5. Deterministic URL/@mention/#hashtag/code placeholder protection and integrity verification.
 * 6. Privacy-safe structured logging and live performance telemetry.
 */
export function createTranslationService(
  options: CreateTranslationServiceOptions,
): TranslationService {
  const { provider, cache, logger } = options;
  const metrics = options.metrics ?? createTranslationMetricsTracker();
  const maxInputChars = Math.max(500, options.maxInputChars ?? DEFAULT_MAX_INPUT_CHARS);
  const maxChunkChars = Math.min(
    provider.maxCharactersPerRequest,
    Math.max(500, options.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS),
  );

  const translateText = async (input: TranslateTextInput): Promise<TranslateTextResult> => {
    const startedAt = Date.now();
    if (input.queueWaitMs !== undefined) {
      metrics.recordQueueWait(input.queueWaitMs);
    }

    const targetLanguage = normalizeLanguageCode(input.targetLanguage);
    const languageDef = findSupportedLanguage(targetLanguage);
    if (!languageDef || !provider.isLanguageSupported(targetLanguage)) {
      metrics.recordProviderFailure('TRANSLATION_UNSUPPORTED_LANGUAGE', 0);
      throw new TranslationUnsupportedLanguageError(
        input.targetLanguage,
        provider.providerIdentifier,
      );
    }

    const normalizedContent = input.content.replace(/\r\n?/g, '\n');
    if (normalizedContent.trim().length === 0) {
      throw new TranslationMalformedResponseError(
        provider.providerIdentifier,
        'Cannot translate empty message content',
      );
    }

    if (normalizedContent.length > maxInputChars) {
      metrics.recordProviderFailure('TRANSLATION_CONTENT_TOO_LONG', 0);
      throw new TranslationContentTooLongError(normalizedContent.length, maxInputChars);
    }

    const contentFingerprint =
      input.contentFingerprint ?? computeContentFingerprint(normalizedContent);
    const configFingerprint =
      input.configFingerprint ?? computeTranslationConfigFingerprint(input.profile);

    // 1. Two-tier cache lookup before calling any external API.
    if (cache) {
      const cached = await cache.get(
        {
          contentFingerprint,
          configFingerprint,
          targetLanguage,
          provider: provider.providerIdentifier,
        },
        input.skipDatabaseCacheLookup ? { skipDatabase: true } : undefined,
      );

      if (cached) {
        metrics.recordCacheHit(cached.tier);
        logger.debug(
          {
            component: 'translation-service',
            provider: provider.providerIdentifier,
            targetLanguage,
            cacheTier: cached.tier,
            contentFingerprint: contentFingerprint.slice(0, 12),
          },
          'Reused cached translation without calling provider API',
        );
        return {
          translatedContent: cached.translatedContent,
          detectedSourceLanguage: cached.sourceLanguage,
          targetLanguage,
          provider: provider.providerIdentifier,
          contentFingerprint,
          configFingerprint,
          cached: true,
          cacheTier: cached.tier,
          sameLanguageBypass: cached.sameLanguageBypass,
          chunksTranslated: 0,
          durationMs: Math.max(0, Date.now() - startedAt),
        };
      }
    }

    // 2. Reliable same-language optimization (never assumes English!).
    const detection = detectSourceLanguage(normalizedContent, input.sourceLanguageHint);
    if (isReliableSameLanguage(detection, targetLanguage)) {
      metrics.recordSameLanguageBypass();
      const durationMs = Math.max(0, Date.now() - startedAt);

      if (cache) {
        await cache.set({
          contentFingerprint,
          configFingerprint,
          targetLanguage,
          provider: provider.providerIdentifier,
          translatedContent: normalizedContent,
          sourceLanguage: detection.language,
          sameLanguageBypass: true,
          durationMs,
          persistToDatabase: false,
        });
      }

      logger.info(
        {
          component: 'translation-service',
          provider: provider.providerIdentifier,
          detectedSourceLanguage: detection.language,
          detectionMethod: detection.method,
          targetLanguage,
          sameLanguageBypass: true,
          durationMs,
        },
        'Target language reliably matches source language; delivering original text unchanged',
      );

      return {
        translatedContent: normalizedContent,
        detectedSourceLanguage: detection.language,
        targetLanguage,
        provider: provider.providerIdentifier,
        contentFingerprint,
        configFingerprint,
        cached: false,
        sameLanguageBypass: true,
        chunksTranslated: 0,
        durationMs,
      };
    }

    // 3. Protect URLs, Telegram @mentions, #hashtags, and code spans deterministically,
    // then translate across safe paragraph/line chunks if needed.
    const protectedDoc = protectText(normalizedContent);
    const chunks = splitIntoTranslatableChunks(protectedDoc.protectedText, maxChunkChars);
    const tone = (input.profile?.translationTone ?? 'default').trim() || 'default';
    const instructions = input.profile?.translationInstructions ?? null;
    const preserveFormatting = input.profile?.preserveFormatting ?? true;

    const translatedChunks: TextChunk[] = [];
    let detectedSourceLanguage: string | null = detection.language;

    try {
      for (const chunk of chunks) {
        if (chunk.text.trim().length === 0) {
          translatedChunks.push(chunk);
          continue;
        }

        const providerRes = await provider.translate({
          text: chunk.text,
          targetLanguage: languageDef.displayCode,
          targetLanguageName: languageDef.name,
          sourceLanguageHint: input.sourceLanguageHint ?? detection.language,
          tone,
          instructions,
          preserveFormatting,
          ...(input.signal ? { signal: input.signal } : {}),
        });

        if (!detectedSourceLanguage && providerRes.detectedSourceLanguage) {
          detectedSourceLanguage = normalizeLanguageCode(providerRes.detectedSourceLanguage);
        }

        translatedChunks.push({
          text: providerRes.translatedText,
          separatorAfter: chunk.separatorAfter,
        });
      }

      const reassembledProtected = joinTranslatedChunks(translatedChunks);
      const restoredContent = restoreProtectedText(
        reassembledProtected,
        protectedDoc.tokens,
        provider.providerIdentifier,
      );

      if (restoredContent.trim().length === 0) {
        throw new TranslationMalformedResponseError(
          provider.providerIdentifier,
          'Restored translation output was empty',
        );
      }

      const durationMs = Math.max(0, Date.now() - startedAt);
      metrics.recordProviderSuccess(durationMs);

      if (cache) {
        await cache.set({
          contentFingerprint,
          configFingerprint,
          targetLanguage,
          provider: provider.providerIdentifier,
          translatedContent: restoredContent,
          sourceLanguage: detectedSourceLanguage,
          sameLanguageBypass: false,
          durationMs,
          persistToDatabase: false,
        });
      }

      logger.info(
        {
          component: 'translation-service',
          provider: provider.providerIdentifier,
          targetLanguage,
          detectedSourceLanguage,
          charLength: normalizedContent.length,
          protectedTokenCount: protectedDoc.tokens.length,
          chunksTranslated: chunks.length,
          durationMs,
        },
        'Completed translation via external provider',
      );

      return {
        translatedContent: restoredContent,
        detectedSourceLanguage,
        targetLanguage,
        provider: provider.providerIdentifier,
        contentFingerprint,
        configFingerprint,
        cached: false,
        sameLanguageBypass: false,
        chunksTranslated: chunks.length,
        durationMs,
      };
    } catch (error) {
      const durationMs = Math.max(0, Date.now() - startedAt);
      const errorCode = error instanceof TranslationError ? error.code : 'TRANSLATION_ERROR';
      metrics.recordProviderFailure(errorCode, durationMs);
      logger.warn(
        {
          component: 'translation-service',
          provider: provider.providerIdentifier,
          targetLanguage,
          errorCode,
          durationMs,
          err: sanitizeErrorForLog(error),
        },
        'Translation execution failed',
      );
      throw error;
    }
  };

  return {
    provider: provider.providerIdentifier,
    providerInstance: provider,
    metrics,
    translateText,

    getMetrics(): TranslationMetricsSnapshot {
      return metrics.getSnapshot();
    },

    // Bridges TranslationService directly into BullMQ's TranslationStageExecutor contract.
    async translate(request: TranslationExecutionRequest): Promise<TranslationExecutionResponse> {
      const result = await translateText({
        content: request.content,
        targetLanguage: request.targetLanguage,
        contentFingerprint: request.contentFingerprint,
        configFingerprint: request.configFingerprint,
        ...(request.profile !== undefined ? { profile: request.profile } : {}),
        ...(request.sourceLanguage !== undefined
          ? { sourceLanguageHint: request.sourceLanguage }
          : {}),
        ...(request.queueWaitMs !== undefined ? { queueWaitMs: request.queueWaitMs } : {}),
        ...(request.skipDatabaseCacheLookup !== undefined
          ? { skipDatabaseCacheLookup: request.skipDatabaseCacheLookup }
          : {}),
      });

      return {
        translatedContent: result.translatedContent,
        detectedSourceLanguage: result.detectedSourceLanguage,
        cached: result.cached,
        sameLanguageBypass: result.sameLanguageBypass,
        durationMs: result.durationMs,
      };
    },
  };
}
