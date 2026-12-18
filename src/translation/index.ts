export {
  buildTranslationRedisCacheKey,
  createTranslationCache,
  type CachedTranslationEntry,
  type CreateTranslationCacheOptions,
  type StoreTranslationCacheInput,
  type TranslationCache,
  type TranslationCacheKey,
} from './cache.js';
export {
  TranslationAuthError,
  TranslationContentTooLongError,
  TranslationError,
  TranslationMalformedResponseError,
  TranslationProviderOutageError,
  TranslationRateLimitError,
  TranslationTimeoutError,
  TranslationUnsupportedLanguageError,
  isRetryableTranslationError,
  type TranslationErrorCode,
  type TranslationErrorOptions,
} from './errors.js';
export {
  detectSourceLanguage,
  isReliableSameLanguage,
  type DetectionConfidence,
  type LanguageDetectionResult,
} from './language-detector.js';
export { createTranslationMetricsTracker, type TranslationMetricsTracker } from './metrics.js';
export {
  createGeminiTranslationProvider,
  createOpenAITranslationProvider,
  createTranslationProviderFromEnv,
  createUnconfiguredTranslationProvider,
  type CreateTranslationProviderFromEnvOptions,
  type FetchLike,
  type GeminiTranslationProviderOptions,
  type OpenAITranslationProviderOptions,
} from './providers/index.js';
export {
  joinTranslatedChunks,
  protectText,
  restoreProtectedText,
  splitIntoTranslatableChunks,
  type ProtectedTextResult,
  type ProtectedToken,
  type TextChunk,
} from './text-protector.js';
export {
  createTranslationService,
  type CreateTranslationServiceOptions,
  type TranslationService,
} from './translation.service.js';
export type {
  TranslateTextInput,
  TranslateTextResult,
  TranslationMetricsSnapshot,
  TranslationProvider,
  TranslationProviderRequest,
  TranslationProviderResponse,
} from './types.js';
