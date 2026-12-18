import { isSupportedLanguageCode } from '../../config/languages.js';
import { TranslationAuthError } from '../errors.js';
import type {
  TranslationProvider,
  TranslationProviderRequest,
  TranslationProviderResponse,
} from '../types.js';

/**
 * Fail-closed provider used when no real translation provider API key is configured in `.env`.
 * Never returns hardcoded, mocked, or simulated translations.
 */
export function createUnconfiguredTranslationProvider(
  configuredProviderName: 'openai' | 'gemini',
  model: string,
): TranslationProvider {
  const requiredEnvVar = configuredProviderName === 'gemini' ? 'GEMINI_API_KEY' : 'OPENAI_API_KEY';

  return {
    name: configuredProviderName,
    model,
    providerIdentifier: `${configuredProviderName}:${model.toLowerCase()}`,
    maxCharactersPerRequest: 3_500,

    isLanguageSupported(languageCode: string): boolean {
      return isSupportedLanguageCode(languageCode);
    },

    translate(_request: TranslationProviderRequest): Promise<TranslationProviderResponse> {
      return Promise.reject(
        new TranslationAuthError(
          `Real translation provider "${configuredProviderName}" is not configured: set ${requiredEnvVar} in .env`,
          401,
        ),
      );
    },
  };
}
