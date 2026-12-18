import type { Logger } from 'pino';
import type { Env } from '../../config/env.js';
import type { TranslationProvider } from '../types.js';
import {
  createGeminiTranslationProvider,
  type GeminiTranslationProviderOptions,
} from './gemini.provider.js';
import {
  createOpenAITranslationProvider,
  type FetchLike,
  type OpenAITranslationProviderOptions,
} from './openai.provider.js';
import { createUnconfiguredTranslationProvider } from './unconfigured.provider.js';

export interface CreateTranslationProviderFromEnvOptions {
  readonly fetchImpl?: FetchLike;
}

export function createTranslationProviderFromEnv(
  env: Env,
  logger: Logger,
  options: CreateTranslationProviderFromEnvOptions = {},
): TranslationProvider {
  if (env.TRANSLATION_PROVIDER === 'gemini') {
    if (!env.GEMINI_API_KEY) {
      logger.warn(
        { component: 'translation-provider', provider: 'gemini', model: env.GEMINI_MODEL },
        'GEMINI_API_KEY is not set; translation requests will fail with TranslationAuthError until configured',
      );
      return createUnconfiguredTranslationProvider('gemini', env.GEMINI_MODEL);
    }

    return createGeminiTranslationProvider({
      apiKey: env.GEMINI_API_KEY,
      model: env.GEMINI_MODEL,
      baseUrl: env.GEMINI_BASE_URL,
      timeoutMs: env.TRANSLATION_TIMEOUT_MS,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
  }

  if (!env.OPENAI_API_KEY) {
    logger.warn(
      { component: 'translation-provider', provider: 'openai', model: env.OPENAI_MODEL },
      'OPENAI_API_KEY is not set; translation requests will fail with TranslationAuthError until configured',
    );
    return createUnconfiguredTranslationProvider('openai', env.OPENAI_MODEL);
  }

  return createOpenAITranslationProvider({
    apiKey: env.OPENAI_API_KEY,
    model: env.OPENAI_MODEL,
    baseUrl: env.OPENAI_BASE_URL,
    timeoutMs: env.TRANSLATION_TIMEOUT_MS,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
}

export {
  createGeminiTranslationProvider,
  createOpenAITranslationProvider,
  createUnconfiguredTranslationProvider,
  type FetchLike,
  type GeminiTranslationProviderOptions,
  type OpenAITranslationProviderOptions,
};
