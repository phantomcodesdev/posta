import type { TranslationConfigProfile } from '../repositories/translation.repository.js';

export interface TranslationProviderRequest {
  readonly text: string;
  readonly targetLanguage: string;
  readonly targetLanguageName: string;
  readonly sourceLanguageHint?: string | null;
  readonly tone: string;
  readonly instructions?: string | null;
  readonly preserveFormatting: boolean;
  readonly signal?: AbortSignal;
}

export interface TranslationProviderResponse {
  readonly translatedText: string;
  readonly detectedSourceLanguage: string | null;
  readonly provider: string;
  readonly model: string;
  readonly durationMs: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

/**
 * Common replaceable provider interface.
 * Adding a new backend (OpenAI, Gemini, DeepL, Google Cloud Translate, Claude, etc.)
 * requires implementing only this narrow contract.
 */
export interface TranslationProvider {
  readonly name: string;
  readonly model: string;
  readonly providerIdentifier: string;
  readonly maxCharactersPerRequest: number;
  isLanguageSupported(languageCode: string): boolean;
  translate(request: TranslationProviderRequest): Promise<TranslationProviderResponse>;
}

export interface TranslateTextInput {
  readonly content: string;
  readonly targetLanguage: string;
  readonly contentFingerprint?: string;
  readonly configFingerprint?: string;
  readonly profile?: TranslationConfigProfile | null;
  readonly sourceLanguageHint?: string | null;
  readonly queueWaitMs?: number;
  readonly skipDatabaseCacheLookup?: boolean;
  readonly signal?: AbortSignal;
}

export interface TranslateTextResult {
  readonly translatedContent: string;
  readonly detectedSourceLanguage: string | null;
  readonly targetLanguage: string;
  readonly provider: string;
  readonly contentFingerprint: string;
  readonly configFingerprint: string;
  readonly cached: boolean;
  readonly cacheTier?: 'redis' | 'database';
  readonly sameLanguageBypass: boolean;
  readonly chunksTranslated: number;
  readonly durationMs: number;
}

export interface TranslationMetricsSnapshot {
  readonly totalRequests: number;
  readonly cacheHits: number;
  readonly redisCacheHits: number;
  readonly databaseCacheHits: number;
  readonly cacheMisses: number;
  readonly cacheHitRate: number;
  readonly sameLanguageBypasses: number;
  readonly providerCalls: number;
  readonly providerFailures: number;
  readonly providerFailureRate: number;
  readonly averageRequestDurationMs: number;
  readonly lastRequestDurationMs: number | null;
  readonly averageQueueWaitMs: number;
  readonly lastQueueWaitMs: number | null;
  readonly failuresByCode: Readonly<Record<string, number>>;
}
