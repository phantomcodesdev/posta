import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../src/config/logger.js';
import { parseEnv } from '../../src/config/env.js';
import {
  TranslationAuthError,
  TranslationContentTooLongError,
  TranslationMalformedResponseError,
  TranslationProviderOutageError,
  TranslationRateLimitError,
  TranslationTimeoutError,
  TranslationUnsupportedLanguageError,
  createGeminiTranslationProvider,
  createOpenAITranslationProvider,
  createTranslationCache,
  createTranslationMetricsTracker,
  createTranslationProviderFromEnv,
  createTranslationService,
  detectSourceLanguage,
  isReliableSameLanguage,
  joinTranslatedChunks,
  protectText,
  restoreProtectedText,
  splitIntoTranslatableChunks,
  type FetchLike,
  type TranslationProvider,
} from '../../src/translation/index.js';
import { redactSecrets } from '../../src/utils/redact.js';

function makeOpenAiJsonResponse(
  translatedText: string,
  detectedSourceLanguage: string | null = 'en',
): Response {
  return new Response(
    JSON.stringify({
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              detected_source_language: detectedSourceLanguage,
              translated_text: translatedText,
            }),
          },
        },
      ],
      usage: { prompt_tokens: 120, completion_tokens: 45 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function makeGeminiJsonResponse(
  translatedText: string,
  detectedSourceLanguage: string | null = 'en',
): Response {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          finishReason: 'STOP',
          content: {
            parts: [
              {
                text: JSON.stringify({
                  detected_source_language: detectedSourceLanguage,
                  translated_text: translatedText,
                }),
              },
            ],
          },
        },
      ],
      usageMetadata: { promptTokenCount: 110, candidatesTokenCount: 40 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('Text protection & long-message chunking', () => {
  it('protects URLs, Telegram @mentions, #hashtags, inline code, and fenced code blocks without corruption', () => {
    const raw =
      '🚀 BTC/USDT Long Setup\n\nEntry: $64,250 | SL: $62,900 | TP: $68,500\nJoin @alpha_signals and see https://example.com/report?id=42.\nAlso check t.me/breaking_wire #BTC_News `limit_order`\n```\nBUY 1.5 BTC\n```';

    const protectedDoc = protectText(raw);
    expect(protectedDoc.tokens).toHaveLength(6);
    expect(protectedDoc.protectedText).not.toContain('https://example.com/report?id=42');
    expect(protectedDoc.protectedText).not.toContain('@alpha_signals');
    expect(protectedDoc.protectedText).not.toContain('t.me/breaking_wire');
    expect(protectedDoc.protectedText).not.toContain('#BTC_News');
    expect(protectedDoc.protectedText).not.toContain('`limit_order`');
    expect(protectedDoc.protectedText).not.toContain('BUY 1.5 BTC');

    // Simulate a translator translating surrounding prose while preserving placeholders & trailing period.
    const translatedProtected = protectedDoc.protectedText
      .replace('Long Setup', 'Configuração Long')
      .replace('Join', 'Entre em')
      .replace('and see', 'e veja')
      .replace('Also check', 'Confira também');

    const restored = restoreProtectedText(translatedProtected, protectedDoc.tokens, 'openai:test');
    expect(restored).toContain('🚀 BTC/USDT Configuração Long');
    expect(restored).toContain('Entry: $64,250 | SL: $62,900 | TP: $68,500');
    expect(restored).toContain('@alpha_signals');
    expect(restored).toContain('https://example.com/report?id=42.');
    expect(restored).toContain('t.me/breaking_wire');
    expect(restored).toContain('#BTC_News');
    expect(restored).toContain('`limit_order`');
    expect(restored).toContain('```\nBUY 1.5 BTC\n```');
  });

  it('rejects malformed translated output when a protected placeholder is dropped or duplicated', () => {
    const protectedDoc = protectText('Check https://example.com and @my_channel now');
    const dropped = protectedDoc.protectedText.replace('⟪P0⟫', '');
    expect(() => restoreProtectedText(dropped, protectedDoc.tokens, 'openai:test')).toThrow(
      TranslationMalformedResponseError,
    );

    const duplicated = `${protectedDoc.protectedText} ⟪P0⟫`;
    expect(() => restoreProtectedText(duplicated, protectedDoc.tokens, 'openai:test')).toThrow(
      TranslationMalformedResponseError,
    );
  });

  it('splits long multi-paragraph messages along clean boundaries and reassembles formatting identically', () => {
    const p1 = 'Paragraph one '.repeat(50).trim();
    const p2 = 'Paragraph two '.repeat(50).trim();
    const p3 = 'Paragraph three '.repeat(50).trim();
    const full = `${p1}\n\n${p2}\n\n${p3}`;

    const chunks = splitIntoTranslatableChunks(full, 900);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    expect(chunks.every((chunk) => chunk.text.length <= 900)).toBe(true);
    expect(joinTranslatedChunks(chunks)).toBe(full);
  });
});

describe('Language detection & same-language optimization', () => {
  it('detects non-English scripts and Latin languages reliably without assuming English', () => {
    expect(detectSourceLanguage('السوق يشهد ارتفاعا كبيرا اليوم مع زيادة السيولة')).toMatchObject({
      language: 'ar',
      confidence: 'high',
    });
    expect(detectSourceLanguage('आज बाजार में बड़ी तेजी देखी जा रही है')).toMatchObject({
      language: 'hi',
      confidence: 'high',
    });
    expect(
      detectSourceLanguage('ビットコインの価格が本日の市場で大きく上昇しました'),
    ).toMatchObject({
      language: 'ja',
      confidence: 'high',
    });
    expect(detectSourceLanguage('Сегодня на рынке наблюдается сильный рост цены')).toMatchObject({
      language: 'ru',
      confidence: 'high',
    });
    expect(
      detectSourceLanguage(
        'O mercado está mais forte hoje com novo preço acima da resistência para você acompanhar',
      ),
    ).toMatchObject({
      language: 'pt',
      confidence: 'high',
    });
    expect(
      detectSourceLanguage(
        'Der Markt ist heute sehr stark und der Preis steigt mit hoher Liquidität für alle',
      ),
    ).toMatchObject({
      language: 'de',
      confidence: 'high',
    });

    // Short / ambiguous trading ticker messages must remain low-confidence so they are never skipped falsely.
    expect(detectSourceLanguage('BTC 65k 🚀 @alerts')).toMatchObject({
      language: null,
      confidence: 'low',
    });
  });

  it('bypasses same-language only with high confidence and respects regional script variants', () => {
    const pt = detectSourceLanguage(
      'O mercado está mais forte hoje com novo preço e também boa liquidez para você',
    );
    expect(isReliableSameLanguage(pt, 'pt')).toBe(true);
    expect(isReliableSameLanguage(pt, 'es')).toBe(false);
    // Generic Portuguese must NOT skip an explicit pt-BR regional target.
    expect(isReliableSameLanguage(pt, 'pt-BR')).toBe(false);

    const zh = detectSourceLanguage('今天加密货币市场价格大幅上涨并且成交量明显增加');
    expect(isReliableSameLanguage(zh, 'zh')).toBe(true);
    expect(isReliableSameLanguage(zh, 'zh-Hant')).toBe(false);
  });
});

describe('OpenAI & Gemini real HTTP provider adapters (mocked HTTP transport)', () => {
  it('translates via OpenAI Chat Completions API with strict JSON schema and bearer auth', async () => {
    const mockFetch = vi.fn<FetchLike>((_input, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer sk-test-openai-secret-key-1234567890');
      const rawBody = typeof init?.body === 'string' ? init.body : '';
      const parsedBody = JSON.parse(rawBody) as {
        model: string;
        response_format: { type: string };
      };
      expect(parsedBody.model).toBe('gpt-4o-mini');
      expect(parsedBody.response_format.type).toBe('json_schema');
      return Promise.resolve(makeOpenAiJsonResponse('Atualização de mercado 🚀', 'en'));
    });

    const provider = createOpenAITranslationProvider({
      apiKey: 'sk-test-openai-secret-key-1234567890',
      fetchImpl: mockFetch,
    });

    const result = await provider.translate({
      text: 'Market update 🚀',
      targetLanguage: 'pt-BR',
      targetLanguageName: 'Portuguese (Brazil)',
      tone: 'default',
      preserveFormatting: true,
    });

    expect(result.translatedText).toBe('Atualização de mercado 🚀');
    expect(result.detectedSourceLanguage).toBe('en');
    expect(result.provider).toBe('openai:gpt-4o-mini');
    expect(result.inputTokens).toBe(120);
  });

  it('translates via Google Gemini REST API using x-goog-api-key header (never in URL)', async () => {
    const mockFetch = vi.fn<FetchLike>((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      expect(url).not.toContain('AIza');
      expect(url).toContain('/v1beta/models/gemini-2.5-flash:generateContent');
      const headers = new Headers(init?.headers);
      expect(headers.get('x-goog-api-key')).toBe('AIzaSyTestGeminiSecretKey1234567890');
      return Promise.resolve(makeGeminiJsonResponse('Marktupdate 🚀', 'en'));
    });

    const provider = createGeminiTranslationProvider({
      apiKey: 'AIzaSyTestGeminiSecretKey1234567890',
      fetchImpl: mockFetch,
    });

    const result = await provider.translate({
      text: 'Market update 🚀',
      targetLanguage: 'de',
      targetLanguageName: 'German',
      tone: 'default',
      preserveFormatting: true,
    });

    expect(result.translatedText).toBe('Marktupdate 🚀');
    expect(result.provider).toBe('gemini:gemini-2.5-flash');
  });

  it('classifies auth errors, rate limits, timeouts, outages, truncated/malformed JSON, and scrubs API keys', async () => {
    // 401 Auth Error (non-retryable)
    const authProvider = createOpenAITranslationProvider({
      apiKey: 'sk-invalid-secret-key-12345678901234567890',
      fetchImpl: vi.fn<FetchLike>(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              error: { message: 'Incorrect API key sk-invalid-secret-key-12345678901234567890' },
            }),
            { status: 401 },
          ),
        ),
      ),
    });
    const authErr = await authProvider
      .translate({
        text: 'Hello',
        targetLanguage: 'es',
        targetLanguageName: 'Spanish',
        tone: 'default',
        preserveFormatting: true,
      })
      .catch((err: unknown) => err);
    expect(authErr).toBeInstanceOf(TranslationAuthError);
    expect((authErr as TranslationAuthError).retryable).toBe(false);
    expect((authErr as Error).message).not.toContain('sk-invalid-secret-key');

    // 429 Rate Limit (retryable + Retry-After parsing)
    const rateLimitProvider = createOpenAITranslationProvider({
      apiKey: 'sk-valid-key-12345678901234567890',
      fetchImpl: vi.fn<FetchLike>(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: { message: 'Rate limit exceeded' } }), {
            status: 429,
            headers: { 'retry-after': '12' },
          }),
        ),
      ),
    });
    const rateErr = await rateLimitProvider
      .translate({
        text: 'Hello',
        targetLanguage: 'es',
        targetLanguageName: 'Spanish',
        tone: 'default',
        preserveFormatting: true,
      })
      .catch((err: unknown) => err);
    expect(rateErr).toBeInstanceOf(TranslationRateLimitError);
    expect((rateErr as TranslationRateLimitError).retryable).toBe(true);
    expect((rateErr as TranslationRateLimitError).retryAfterMs).toBe(12_000);

    // Timeout (retryable)
    const timeoutProvider = createOpenAITranslationProvider({
      apiKey: 'sk-valid-key-12345678901234567890',
      timeoutMs: 1_000,
      fetchImpl: vi.fn<FetchLike>(() => {
        const timeoutErr = new Error('The operation timed out');
        timeoutErr.name = 'TimeoutError';
        return Promise.reject(timeoutErr);
      }),
    });
    await expect(
      timeoutProvider.translate({
        text: 'Hello',
        targetLanguage: 'es',
        targetLanguageName: 'Spanish',
        tone: 'default',
        preserveFormatting: true,
      }),
    ).rejects.toThrow(TranslationTimeoutError);

    // 503 Outage (retryable)
    const outageProvider = createOpenAITranslationProvider({
      apiKey: 'sk-valid-key-12345678901234567890',
      fetchImpl: vi.fn<FetchLike>(() =>
        Promise.resolve(new Response('Service Unavailable', { status: 503 })),
      ),
    });
    await expect(
      outageProvider.translate({
        text: 'Hello',
        targetLanguage: 'es',
        targetLanguageName: 'Spanish',
        tone: 'default',
        preserveFormatting: true,
      }),
    ).rejects.toThrow(TranslationProviderOutageError);

    // Malformed / truncated response (finish_reason === 'length')
    const truncatedProvider = createOpenAITranslationProvider({
      apiKey: 'sk-valid-key-12345678901234567890',
      fetchImpl: vi.fn<FetchLike>(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'length',
                  message: { content: '{"translated_text":"cut off' },
                },
              ],
            }),
            { status: 200 },
          ),
        ),
      ),
    });
    await expect(
      truncatedProvider.translate({
        text: 'Hello',
        targetLanguage: 'es',
        targetLanguageName: 'Spanish',
        tone: 'default',
        preserveFormatting: true,
      }),
    ).rejects.toThrow(TranslationMalformedResponseError);

    // Secret redaction utility scrubs both OpenAI and Gemini keys
    expect(
      redactSecrets('Bearer sk-proj-abc12345678901234567890 and AIzaSy1234567890123456789012345'),
    ).toBe('Bearer [REDACTED_OPENAI_KEY] and [REDACTED_GOOGLE_KEY]');
  });

  it('distinguishes OpenAI insufficient_quota 429 (non-retryable billing error) from transient rate_limit_exceeded 429 and preserves detail', async () => {
    const quotaProvider = createOpenAITranslationProvider({
      apiKey: 'sk-test-quota',
      fetchImpl: vi.fn<FetchLike>(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              error: {
                message:
                  'You exceeded your current quota, please check your plan and billing details.',
                type: 'insufficient_quota',
                code: 'insufficient_quota',
              },
            }),
            { status: 429, headers: { 'content-type': 'application/json' } },
          ),
        ),
      ),
    });

    await expect(
      quotaProvider.translate({
        text: 'Hello',
        targetLanguage: 'es',
        targetLanguageName: 'Spanish',
        tone: 'default',
        preserveFormatting: true,
      }),
    ).rejects.toThrow(TranslationAuthError);

    const rpmProvider = createOpenAITranslationProvider({
      apiKey: 'sk-test-rpm',
      fetchImpl: vi.fn<FetchLike>(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              error: {
                message: 'Rate limit reached for gpt-4o-mini on requests per min (RPM).',
                type: 'requests',
                code: 'rate_limit_exceeded',
              },
            }),
            { status: 429, headers: { 'retry-after': '2', 'content-type': 'application/json' } },
          ),
        ),
      ),
    });

    await expect(
      rpmProvider.translate({
        text: 'Hello',
        targetLanguage: 'es',
        targetLanguageName: 'Spanish',
        tone: 'default',
        preserveFormatting: true,
      }),
    ).rejects.toThrow(/Rate limit reached for gpt-4o-mini/);
  });

  it('fails closed with TranslationAuthError when no provider API key is configured in env', async () => {
    const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
    const env = parseEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
      REDIS_URL: 'redis://127.0.0.1:6379',
      BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
    });

    const provider = createTranslationProviderFromEnv(env, logger);
    await expect(
      provider.translate({
        text: 'Hello world',
        targetLanguage: 'es',
        targetLanguageName: 'Spanish',
        tone: 'default',
        preserveFormatting: true,
      }),
    ).rejects.toThrow(TranslationAuthError);
  });
});

describe('TranslationService orchestration, caching, chunking & telemetry', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });

  it('caches translations by content + config + targetLanguage + provider, bypasses same-language, chunks long messages, and tracks metrics', async () => {
    const providerTranslateSpy = vi.fn<TranslationProvider['translate']>((req) =>
      Promise.resolve({
        translatedText: `[${req.targetLanguage}|${req.tone}] ${req.text}`,
        detectedSourceLanguage: 'en',
        provider: 'openai:gpt-4o-mini',
        model: 'gpt-4o-mini',
        durationMs: 25,
      }),
    );

    const provider: TranslationProvider = {
      name: 'openai',
      model: 'gpt-4o-mini',
      providerIdentifier: 'openai:gpt-4o-mini',
      maxCharactersPerRequest: 600,
      isLanguageSupported: (code) => code !== 'xx',
      translate: providerTranslateSpy,
    };

    const memoryDb = new Map<
      string,
      { translatedContent: string; sourceLanguage: string | null; sameLanguageBypass: boolean }
    >();
    const cache = createTranslationCache({
      logger,
      translationRepository: {
        findById: () => Promise.resolve(null),
        listHistoryBySourceMessage: () => Promise.resolve([]),
        findReusable: (key) => {
          const hit = memoryDb.get(
            `${key.contentFingerprint}|${key.configFingerprint}|${key.targetLanguage}|${key.provider}`,
          );
          if (!hit) {
            return Promise.resolve(null);
          }
          return Promise.resolve({
            id: 'tr_cached',
            sourceIncomingMessageId: null,
            contentFingerprint: key.contentFingerprint,
            configFingerprint: key.configFingerprint,
            sourceLanguage: hit.sourceLanguage,
            targetLanguage: key.targetLanguage,
            translatedContent: hit.translatedContent,
            provider: key.provider,
            status: 'COMPLETED',
            sameLanguageBypass: hit.sameLanguageBypass,
            errorCode: null,
            errorMessage: null,
            durationMs: 10,
            createdAt: new Date(),
            updatedAt: new Date(),
          });
        },
        upsert: (input) => {
          memoryDb.set(
            `${input.contentFingerprint}|${input.configFingerprint}|${input.targetLanguage}|${input.provider}`,
            {
              translatedContent: input.translatedContent ?? '',
              sourceLanguage: input.sourceLanguage ?? null,
              sameLanguageBypass: input.sameLanguageBypass ?? false,
            },
          );
          return Promise.resolve({} as never);
        },
      },
    });

    const metrics = createTranslationMetricsTracker();
    const service = createTranslationService({
      provider,
      cache,
      metrics,
      logger,
      maxInputChars: 2_500,
      maxChunkChars: 600,
    });

    // 1. Fresh translation with protected URL & @mention
    const first = await service.translateText({
      content: 'Breaking update on https://charts.example.com via @crypto_desk 🚀',
      targetLanguage: 'pt',
      queueWaitMs: 42,
    });
    expect(first.cached).toBe(false);
    expect(first.sameLanguageBypass).toBe(false);
    expect(first.translatedContent).toContain('https://charts.example.com');
    expect(first.translatedContent).toContain('@crypto_desk');
    expect(providerTranslateSpy).toHaveBeenCalledTimes(1);

    // Populate durable DB cache (as Stage 3 does on COMPLETED) and verify cache hit!
    await cache.set({
      contentFingerprint: first.contentFingerprint,
      configFingerprint: first.configFingerprint,
      targetLanguage: 'pt',
      provider: provider.providerIdentifier,
      translatedContent: first.translatedContent,
      sourceLanguage: first.detectedSourceLanguage,
      sameLanguageBypass: false,
      durationMs: first.durationMs,
      persistToDatabase: true,
    });

    const second = await service.translateText({
      content: 'Breaking update on https://charts.example.com via @crypto_desk 🚀',
      targetLanguage: 'pt',
      queueWaitMs: 18,
    });
    expect(second.cached).toBe(true);
    expect(second.cacheTier).toBe('database');
    expect(providerTranslateSpy).toHaveBeenCalledTimes(1);

    // 2. Changing user translation instructions must NOT reuse previous cache entry!
    const customProfileRes = await service.translateText({
      content: 'Breaking update on https://charts.example.com via @crypto_desk 🚀',
      targetLanguage: 'pt',
      profile: { translationTone: 'formal', translationInstructions: 'Use institutional phrasing' },
    });
    expect(customProfileRes.cached).toBe(false);
    expect(providerTranslateSpy).toHaveBeenCalledTimes(2);

    // 3. Same-language optimization: Spanish post -> Spanish target makes ZERO API calls!
    const spanishOriginal =
      'El mercado está hoy más fuerte con este nuevo precio sobre la resistencia y también más volumen';
    const sameLangRes = await service.translateText({
      content: spanishOriginal,
      targetLanguage: 'es',
    });
    expect(sameLangRes.sameLanguageBypass).toBe(true);
    expect(sameLangRes.translatedContent).toBe(spanishOriginal);
    expect(providerTranslateSpy).toHaveBeenCalledTimes(2);

    // 4. Long message safely chunked into multiple provider calls and reassembled intact!
    const longPost = `${'Market analysis paragraph A with numbers $65,000. '.repeat(14)}\n\n${'Market analysis paragraph B via @signals. '.repeat(14)}`;
    const longRes = await service.translateText({
      content: longPost,
      targetLanguage: 'fr',
    });
    expect(longRes.chunksTranslated).toBeGreaterThanOrEqual(2);
    expect(longRes.translatedContent).toContain('@signals');
    expect(longRes.translatedContent).toContain('\n\n');

    // 5. Unsupported language & content-too-long validation
    await expect(
      service.translateText({ content: 'Hello', targetLanguage: 'zz-invalid' }),
    ).rejects.toThrow(TranslationUnsupportedLanguageError);
    await expect(
      service.translateText({ content: 'A'.repeat(3_000), targetLanguage: 'es' }),
    ).rejects.toThrow(TranslationContentTooLongError);

    // 6. Performance metrics snapshot
    const snapshot = service.getMetrics();
    expect(snapshot.cacheHits).toBe(1);
    expect(snapshot.sameLanguageBypasses).toBe(1);
    expect(snapshot.providerCalls).toBeGreaterThanOrEqual(3);
    expect(snapshot.providerFailures).toBe(2);
    expect(snapshot.averageQueueWaitMs).toBe(30);
    expect(snapshot.failuresByCode['TRANSLATION_UNSUPPORTED_LANGUAGE']).toBe(1);
    expect(snapshot.failuresByCode['TRANSLATION_CONTENT_TOO_LONG']).toBe(1);
  });
});
