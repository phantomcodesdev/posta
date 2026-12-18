import { z } from 'zod';
import { isSupportedLanguageCode } from '../../config/languages.js';
import { redactSecrets } from '../../utils/redact.js';
import {
  TranslationAuthError,
  TranslationContentTooLongError,
  TranslationMalformedResponseError,
  TranslationProviderOutageError,
  TranslationRateLimitError,
  TranslationTimeoutError,
  TranslationUnsupportedLanguageError,
} from '../errors.js';
import type {
  TranslationProvider,
  TranslationProviderRequest,
  TranslationProviderResponse,
} from '../types.js';
import type { FetchLike } from './openai.provider.js';
import {
  buildTranslationSystemPrompt,
  isAbortOrTimeoutError,
  parseRetryAfterMs,
  parseStructuredTranslationJson,
} from './prompt-builder.js';

export interface GeminiTranslationProviderOptions {
  readonly apiKey: string;
  readonly model?: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly maxCharactersPerRequest?: number;
  readonly fetchImpl?: FetchLike;
}

const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_CHARS_PER_REQUEST = 3_500;
const MAX_PROVIDER_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB upper bound against malformed/oversized responses

const geminiResponseSchema = z.object({
  candidates: z
    .array(
      z.object({
        content: z
          .object({
            parts: z.array(z.object({ text: z.string().optional() })).min(1),
          })
          .optional(),
        finishReason: z.string().optional(),
      }),
    )
    .min(1),
  usageMetadata: z
    .object({
      promptTokenCount: z.number().int().nonnegative().optional(),
      candidatesTokenCount: z.number().int().nonnegative().optional(),
    })
    .optional(),
});

const geminiErrorBodySchema = z.object({
  error: z
    .object({
      message: z.string().optional(),
      status: z.string().optional(),
    })
    .optional(),
});

/**
 * Real Google Gemini REST translation provider (`v1beta/models/<model>:generateContent`).
 * Uses `x-goog-api-key` header (never exposing keys in URLs) and strict JSON response schema.
 */
export function createGeminiTranslationProvider(
  options: GeminiTranslationProviderOptions,
): TranslationProvider {
  const apiKey = options.apiKey.trim();
  const model = (options.model ?? DEFAULT_GEMINI_MODEL).trim();
  const baseUrl = (options.baseUrl ?? DEFAULT_GEMINI_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxCharactersPerRequest = Math.max(
    500,
    options.maxCharactersPerRequest ?? DEFAULT_MAX_CHARS_PER_REQUEST,
  );
  const fetchImpl = options.fetchImpl ?? fetch;
  const providerIdentifier = `gemini:${model.toLowerCase()}`;

  return {
    name: 'gemini',
    model,
    providerIdentifier,
    maxCharactersPerRequest,

    isLanguageSupported(languageCode: string): boolean {
      return isSupportedLanguageCode(languageCode);
    },

    async translate(request: TranslationProviderRequest): Promise<TranslationProviderResponse> {
      if (!apiKey) {
        throw new TranslationAuthError('GEMINI_API_KEY is missing or empty');
      }

      if (!isSupportedLanguageCode(request.targetLanguage)) {
        throw new TranslationUnsupportedLanguageError(request.targetLanguage, providerIdentifier);
      }

      if (request.text.length > maxCharactersPerRequest) {
        throw new TranslationContentTooLongError(request.text.length, maxCharactersPerRequest);
      }

      const startedAt = Date.now();
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = request.signal
        ? AbortSignal.any([request.signal, timeoutSignal])
        : timeoutSignal;

      const endpoint = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      const body = {
        systemInstruction: {
          parts: [{ text: buildTranslationSystemPrompt(request) }],
        },
        contents: [
          {
            role: 'user',
            parts: [{ text: request.text }],
          },
        ],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            properties: {
              detected_source_language: {
                type: 'STRING',
                nullable: true,
              },
              translated_text: {
                type: 'STRING',
              },
            },
            required: ['detected_source_language', 'translated_text'],
          },
        },
      };

      let response: Response;
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify(body),
          signal,
        });
      } catch (error) {
        if (isAbortOrTimeoutError(error)) {
          throw new TranslationTimeoutError(providerIdentifier, timeoutMs, { cause: error });
        }
        const safeMessage = redactSecrets(error instanceof Error ? error.message : String(error));
        throw new TranslationProviderOutageError(
          providerIdentifier,
          `Network error calling Gemini API: ${safeMessage}`,
          undefined,
          { cause: error },
        );
      }

      const contentLength = Number(response.headers.get('content-length') ?? '0');
      if (Number.isFinite(contentLength) && contentLength > MAX_PROVIDER_RESPONSE_BYTES) {
        throw new TranslationMalformedResponseError(
          providerIdentifier,
          'Gemini response payload exceeded maximum safe size',
        );
      }

      const rawText = await response.text().catch(() => '');
      if (Buffer.byteLength(rawText, 'utf8') > MAX_PROVIDER_RESPONSE_BYTES) {
        throw new TranslationMalformedResponseError(
          providerIdentifier,
          'Gemini response payload exceeded maximum safe size',
        );
      }

      if (!response.ok) {
        let errorMessage = `HTTP ${response.status}`;
        try {
          const parsedErr = geminiErrorBodySchema.safeParse(JSON.parse(rawText));
          if (parsedErr.success && parsedErr.data.error?.message) {
            errorMessage = redactSecrets(parsedErr.data.error.message);
          }
        } catch {
          if (rawText) {
            errorMessage = redactSecrets(rawText.slice(0, 300));
          }
        }

        if (
          response.status === 401 ||
          response.status === 403 ||
          /api key not valid|invalid api key/i.test(errorMessage)
        ) {
          throw new TranslationAuthError(
            `Gemini authentication failed (${response.status}): ${errorMessage}`,
            response.status,
          );
        }

        if (response.status === 429) {
          const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
          throw new TranslationRateLimitError(providerIdentifier, retryAfterMs, {
            detail: errorMessage,
          });
        }

        if (response.status === 413 || /token count exceeds|too long/i.test(errorMessage)) {
          throw new TranslationContentTooLongError(request.text.length, maxCharactersPerRequest);
        }

        if (response.status >= 500) {
          throw new TranslationProviderOutageError(
            providerIdentifier,
            errorMessage,
            response.status,
          );
        }

        throw new TranslationMalformedResponseError(
          providerIdentifier,
          `Unexpected Gemini HTTP ${response.status}: ${errorMessage}`,
        );
      }

      let decodedBody: unknown;
      try {
        decodedBody = JSON.parse(rawText);
      } catch (error) {
        throw new TranslationMalformedResponseError(
          providerIdentifier,
          'Gemini returned non-JSON HTTP 200 payload',
          { cause: error },
        );
      }

      const parsedEnvelope = geminiResponseSchema.safeParse(decodedBody);
      if (!parsedEnvelope.success) {
        throw new TranslationMalformedResponseError(
          providerIdentifier,
          'Gemini response payload did not match expected candidates schema',
        );
      }

      const firstCandidate = parsedEnvelope.data.candidates[0];
      if (!firstCandidate) {
        throw new TranslationMalformedResponseError(
          providerIdentifier,
          'Gemini returned no candidates',
        );
      }

      if (firstCandidate.finishReason === 'MAX_TOKENS') {
        throw new TranslationMalformedResponseError(
          providerIdentifier,
          'Gemini truncated translation output due to MAX_TOKENS limit',
        );
      }

      const textParts =
        firstCandidate.content?.parts
          .map((part) => part.text ?? '')
          .join('')
          .trim() ?? '';

      const structured = parseStructuredTranslationJson(textParts, providerIdentifier);

      return {
        translatedText: structured.translatedText,
        detectedSourceLanguage: structured.detectedSourceLanguage,
        provider: providerIdentifier,
        model,
        durationMs: Math.max(0, Date.now() - startedAt),
        ...(parsedEnvelope.data.usageMetadata?.promptTokenCount !== undefined
          ? { inputTokens: parsedEnvelope.data.usageMetadata.promptTokenCount }
          : {}),
        ...(parsedEnvelope.data.usageMetadata?.candidatesTokenCount !== undefined
          ? { outputTokens: parsedEnvelope.data.usageMetadata.candidatesTokenCount }
          : {}),
      };
    },
  };
}
