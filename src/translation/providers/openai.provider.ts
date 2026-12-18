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
import {
  buildTranslationSystemPrompt,
  isAbortOrTimeoutError,
  parseRetryAfterMs,
  parseStructuredTranslationJson,
} from './prompt-builder.js';

export type FetchLike = typeof fetch;

export interface OpenAITranslationProviderOptions {
  readonly apiKey: string;
  readonly model?: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly maxCharactersPerRequest?: number;
  readonly fetchImpl?: FetchLike;
}

const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';
const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_CHARS_PER_REQUEST = 3_500;
const MAX_PROVIDER_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB upper bound against malformed/oversized responses

const openAiCompletionResponseSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string().nullable().optional(),
          refusal: z.string().nullable().optional(),
        }),
        finish_reason: z.string().nullable().optional(),
      }),
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number().int().nonnegative().optional(),
      completion_tokens: z.number().int().nonnegative().optional(),
    })
    .optional(),
});

const openAiErrorBodySchema = z.object({
  error: z
    .object({
      message: z.string().optional(),
      code: z.string().nullable().optional(),
      type: z.string().optional(),
    })
    .optional(),
});

/**
 * Real OpenAI Chat Completions translation provider using strict Structured Outputs.
 *
 * Selected primary provider for full Phase 8 language + regional variant coverage (15 languages +
 * 7 regional variants), trading/crypto terminology fidelity, custom user instructions support,
 * and low token cost.
 */
export function createOpenAITranslationProvider(
  options: OpenAITranslationProviderOptions,
): TranslationProvider {
  const apiKey = options.apiKey.trim();
  const model = (options.model ?? DEFAULT_OPENAI_MODEL).trim();
  const baseUrl = (options.baseUrl ?? DEFAULT_OPENAI_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxCharactersPerRequest = Math.max(
    500,
    options.maxCharactersPerRequest ?? DEFAULT_MAX_CHARS_PER_REQUEST,
  );
  const fetchImpl = options.fetchImpl ?? fetch;
  const providerIdentifier = `openai:${model.toLowerCase()}`;

  return {
    name: 'openai',
    model,
    providerIdentifier,
    maxCharactersPerRequest,

    isLanguageSupported(languageCode: string): boolean {
      return isSupportedLanguageCode(languageCode);
    },

    async translate(request: TranslationProviderRequest): Promise<TranslationProviderResponse> {
      if (!apiKey) {
        throw new TranslationAuthError('OPENAI_API_KEY is missing or empty');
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

      const body = {
        model,
        temperature: 0.1,
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'telegram_post_translation',
            strict: true,
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                detected_source_language: {
                  type: ['string', 'null'],
                },
                translated_text: {
                  type: 'string',
                },
              },
              required: ['detected_source_language', 'translated_text'],
            },
          },
        },
        messages: [
          {
            role: 'system',
            content: buildTranslationSystemPrompt(request),
          },
          {
            role: 'user',
            content: request.text,
          },
        ],
      };

      let response: Response;
      try {
        response = await fetchImpl(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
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
          `Network error calling OpenAI API: ${safeMessage}`,
          undefined,
          { cause: error },
        );
      }

      const contentLength = Number(response.headers.get('content-length') ?? '0');
      if (Number.isFinite(contentLength) && contentLength > MAX_PROVIDER_RESPONSE_BYTES) {
        throw new TranslationMalformedResponseError(
          providerIdentifier,
          'OpenAI response payload exceeded maximum safe size',
        );
      }

      const rawText = await response.text().catch(() => '');
      if (Buffer.byteLength(rawText, 'utf8') > MAX_PROVIDER_RESPONSE_BYTES) {
        throw new TranslationMalformedResponseError(
          providerIdentifier,
          'OpenAI response payload exceeded maximum safe size',
        );
      }

      if (!response.ok) {
        let errorMessage = `HTTP ${response.status}`;
        let errorCode: string | null | undefined;
        try {
          const parsedErr = openAiErrorBodySchema.safeParse(JSON.parse(rawText));
          if (parsedErr.success && parsedErr.data.error?.message) {
            errorMessage = redactSecrets(parsedErr.data.error.message);
            errorCode = parsedErr.data.error.code;
          }
        } catch {
          if (rawText) {
            errorMessage = redactSecrets(rawText.slice(0, 300));
          }
        }

        if (response.status === 401 || response.status === 403) {
          throw new TranslationAuthError(
            `OpenAI authentication failed (${response.status}): ${errorMessage}`,
            response.status,
          );
        }

        if (response.status === 429) {
          if (
            errorCode === 'insufficient_quota' ||
            /insufficient_quota|exceeded your current quota|billing details/i.test(errorMessage)
          ) {
            throw new TranslationAuthError(
              `OpenAI quota/billing exhausted (429): ${errorMessage}`,
              429,
            );
          }
          const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
          throw new TranslationRateLimitError(providerIdentifier, retryAfterMs, {
            detail: errorMessage,
          });
        }

        if (
          response.status === 413 ||
          errorCode === 'context_length_exceeded' ||
          /context length|too long|maximum context/i.test(errorMessage)
        ) {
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
          `Unexpected OpenAI HTTP ${response.status}: ${errorMessage}`,
        );
      }

      let decodedBody: unknown;
      try {
        decodedBody = JSON.parse(rawText);
      } catch (error) {
        throw new TranslationMalformedResponseError(
          providerIdentifier,
          'OpenAI returned non-JSON HTTP 200 payload',
          { cause: error },
        );
      }

      const parsedEnvelope = openAiCompletionResponseSchema.safeParse(decodedBody);
      if (!parsedEnvelope.success) {
        throw new TranslationMalformedResponseError(
          providerIdentifier,
          'OpenAI response payload did not match expected choices schema',
        );
      }

      const firstChoice = parsedEnvelope.data.choices[0];
      if (!firstChoice) {
        throw new TranslationMalformedResponseError(
          providerIdentifier,
          'OpenAI returned no choices',
        );
      }

      if (firstChoice.finish_reason === 'length') {
        throw new TranslationMalformedResponseError(
          providerIdentifier,
          'OpenAI truncated translation output due to token length limit',
        );
      }

      if (firstChoice.message.refusal) {
        throw new TranslationMalformedResponseError(
          providerIdentifier,
          `OpenAI refused translation: ${redactSecrets(firstChoice.message.refusal)}`,
        );
      }

      const content = firstChoice.message.content ?? '';
      const structured = parseStructuredTranslationJson(content, providerIdentifier);

      return {
        translatedText: structured.translatedText,
        detectedSourceLanguage: structured.detectedSourceLanguage,
        provider: providerIdentifier,
        model,
        durationMs: Math.max(0, Date.now() - startedAt),
        ...(parsedEnvelope.data.usage?.prompt_tokens !== undefined
          ? { inputTokens: parsedEnvelope.data.usage.prompt_tokens }
          : {}),
        ...(parsedEnvelope.data.usage?.completion_tokens !== undefined
          ? { outputTokens: parsedEnvelope.data.usage.completion_tokens }
          : {}),
      };
    },
  };
}
