# Real Translation Engine (Phase 11)

This document details the provider evaluation, architecture, text protection, language detection, multi-tier caching, failure policies, performance telemetry, and live testing workflow for the translation engine.

---

## 1. Translation Provider Evaluation & Selection

We evaluated four production translation APIs against our Phase 8 language matrix (15 primary ISO 639-1 languages: `en`, `pt`, `es`, `de`, `fr`, `it`, `nl`, `ar`, `tr`, `ru`, `zh`, `ja`, `hi`, `ko`, `pl`, plus 7 regional variants: `pt-BR`, `pt-PT`, `en-US`, `en-GB`, `es-419`, `zh-Hans`, `zh-Hant`), Telegram formatting/entity constraints, trading/finance terminology accuracy, and user-specific translation preferences (`UserSettings.translationTone` and `UserSettings.translationInstructions`):

| Criterion | OpenAI (`gpt-4o-mini`) — **Selected Primary** | Google Gemini (`gemini-2.5-flash`) — **Secondary Adapter** | DeepL API | Google Cloud Translation v2/v3 |
| :--- | :--- | :--- | :--- | :--- |
| **Language & Variant Coverage** | **100%** (all 15 languages + all 7 variants incl. `hi`, `ar`, `es-419`, `pt-BR`/`pt-PT`, `zh-Hans`/`zh-Hant`) | **100%** (all 15 languages + all 7 variants) | Partial — lacks classic `hi` (Hindi) and `es-419` granularity | 100% |
| **Translation Quality & Domain Context** | High; handles idioms, market commentary, and trading terms (`SL`, `TP`, `long/short`, `bullish/bearish`, tickers) | High; strong multilingual + domain context | Excellent EU prose, weaker on crypto/trading jargon | Fast general NMT; literal on trading terminology |
| **Custom Tone & Instructions** | Native via system prompt + `configFingerprint` isolation | Native | Formality only (limited languages), no custom instructions | Not supported in v2; complex setup in v3 |
| **Structured Source Detection** | Single JSON schema call returns `{ detected_source_language, translated_text }` | Single JSON schema call | Native `detected_source_language` | Separate detect call or included in response |
| **Response Speed (Telegram posts)** | ~0.6–1.8s typical | ~0.5–1.5s typical | ~0.2–0.6s typical | ~0.15–0.4s typical |
| **Pricing (approx.)** | ~\$0.15/1M input tokens, \$0.60/1M output tokens | Low cost + free tier | Free 500k chars/mo; Pro \$25/1M chars | \$20/1M chars |
| **Length & Media Captions** | 128k context; easily covers Telegram 4,096-char posts & 1,024-char captions (chunked at 3,000 chars) | 1M context | 128 KiB/request | 30k chars/request |
| **Operational Setup** | Single `OPENAI_API_KEY` (zero SDK lock-in via native `fetch`) | Single `GEMINI_API_KEY` via `x-goog-api-key` header | Single `DEEPL_API_KEY` | GCP project, IAM, billing & credentials |

### Selected Primary Provider & Known Limitations

- **Selected Primary:** **OpenAI API (`gpt-4o-mini`)** via [openai.provider.ts](file:///Users/Apple/Dev/posta/src/translation/providers/openai.provider.ts), configurable via `OPENAI_MODEL` and `OPENAI_BASE_URL`.
- **Drop-In Secondary Adapter:** **Google Gemini API (`gemini-2.5-flash`)** via [gemini.provider.ts](file:///Users/Apple/Dev/posta/src/translation/providers/gemini.provider.ts), selectable with `TRANSLATION_PROVIDER=gemini` behind the exact same `TranslationProvider` contract.
- **Known Limitations of LLM-Based Translation (and Mitigations):**
  1. **Higher tail latency (~0.6–2s) than pure NMT:** Mitigated by isolating translation into its own BullMQ `translations` queue (`WORKER_CONCURRENCY_TRANSLATION`), two-tier Redis + PostgreSQL caching, and same-language bypass.
  2. **Risk of entity mangling or output truncation:** Mitigated by deterministic placeholder tokenization (`⟪P0⟫`, `⟪P1⟫`, ...) for URLs, `@mentions`, `#hashtags`, and code blocks in [text-protector.ts](file:///Users/Apple/Dev/posta/src/translation/text-protector.ts), strict JSON schema enforcement, `finish_reason === 'length'` rejection, and 1-to-1 placeholder integrity validation (raising `TranslationMalformedResponseError` rather than ever sending broken text).
  3. **Rate limits (RPM/TPM tiers) & billing requirements:** Mitigated by bounded exponential backoff + jitter in BullMQ, `Retry-After` header parsing (`429`), translation deduplication across destinations/users, and explicit fail-closed `TranslationAuthError` when no API key is configured.

---

## 2. Clean Layered Architecture

```mermaid
flowchart TD
    W["BullMQ translations-worker"] --> STAGE["PipelineStageService.executeTranslation"]
    STAGE --> SVC["TranslationService"]
    SVC --> LANG["LanguageDetector (Unicode script + Latin heuristics)"]
    SVC --> CACHE["TranslationCache (Tier 1 Redis + Tier 2 PostgreSQL)"]
    SVC --> PROT["TextProtector (URL/@mention/#hashtag/code tokens + chunking)"]
    SVC --> METRICS["TranslationMetricsTracker"]
    SVC --> IFACE["TranslationProvider Interface"]
    IFACE --> OAI["OpenAITranslationProvider"]
    IFACE --> GEM["GeminiTranslationProvider"]
```

- Telegram update handlers **never** call translation APIs directly.
- All external HTTP requests happen exclusively inside `TranslationProvider` implementations invoked by the BullMQ `translations` worker.

---

## 3. Language Handling, Protection & Same-Language Bypass

- **Never assumes English source:** [language-detector.ts](file:///Users/Apple/Dev/posta/src/translation/language-detector.ts) inspects Unicode scripts (`ar`, `hi`, `ko`, `ja`, `zh`, `ru`) and statistical stopwords/diacritics across all Phase 8 Latin languages (`en`, `pt`, `es`, `de`, `fr`, `it`, `nl`, `tr`, `pl`), plus optional user `defaultSourceLanguage` hints.
- **Reliable Same-Language Bypass:** When source detection achieves `confidence: 'high'` and reliably matches the target language (while never bypassing contrasting regional variants like `zh` → `zh-Hant` or `pt` → `pt-BR`), the original message is returned unchanged (`sameLanguageBypass: true`, `0` provider API calls).
- **Deterministic Protection:** URLs (`https://`, `http://`, `t.me/...`, `www....`), `@usernames`, `#hashtags`, inline code, and fenced code blocks are tokenized before provider calls and strictly verified upon restoration. Numbers, prices, dates, emojis, line breaks, and trading terminology are preserved via structured system rules.
- **Long Messages:** Content exceeding `maxChunkChars` (default `3,000`) is split along paragraph (`\n\n`), line (`\n`), or sentence boundaries and reassembled preserving exact separators; content exceeding `TRANSLATION_MAX_INPUT_CHARS` (default `16,000`) fails fast with `TranslationContentTooLongError`.

---

## 4. Translation Reuse, Caching & History

- **Language Grouping:** Stage 2 (`prepareUserDistribution`) groups all active verified destinations by normalized `targetLanguage` and links every matching `Delivery` row to ONE canonical `Translation` record. Twenty destinations requesting Portuguese trigger **1** translation API call, not 20.
- **Composite Cache Key:** `(contentFingerprint, configFingerprint, targetLanguage, provider)` where `configFingerprint` hashes `translationTone`, `translationInstructions`, and `preserveFormatting`, and `provider` includes the model identifier (e.g., `openai:gpt-4o-mini`). Any change to source text, instructions, tone, target language, or model automatically invalidates reuse.
- **History Persistence:** PostgreSQL `translations` tracks `source_incoming_message_id`, `target_language`, `provider`, `status`, `content_fingerprint`, `config_fingerprint`, `same_language_bypass`, `duration_ms`, `error_code`, and `error_message` without duplicating raw source text.

---

## 5. Failure Handling Policies

Configured via `TRANSLATION_FAILURE_POLICY`:

| Policy | Retryable Provider Failures (`timeout`, `429`, `5xx`, malformed) | Non-Retryable Failures (`401/403`, unsupported language, too long) | Broken Content Sent? |
| :--- | :--- | :--- | :---: |
| `retry` (default) | Bounded BullMQ exponential backoff + jitter; marks `Translation` & `Delivery` `FAILED` + `DeadLetterJob` when exhausted | Fails immediately (`UnrecoverableError`), marks `Translation` & `Delivery` `FAILED` + `DeadLetterJob` | **Never** |
| `hold` | Marks `Translation` `FAILED`, records `DeadLetterJob`, holds waiting `Delivery` rows in `PENDING` for operator review | Same | **Never** |
| `skip` | Marks `Translation` `FAILED` and transitions waiting `Delivery` rows to `SKIPPED` | Same | **Never** |

---

## 6. Performance Metrics & Live Provider Integration Test

`pipeline.getOperationalSnapshot().translationMetrics` exposes:
- `averageRequestDurationMs` / `lastRequestDurationMs`
- `cacheHitRate` (`redisCacheHits`, `databaseCacheHits`, `cacheMisses`)
- `sameLanguageBypasses`
- `averageQueueWaitMs` / `lastQueueWaitMs`
- `providerFailureRate` and `failuresByCode`

### Running the Real Provider Live Test

1. Add your real API key to `.env` (never commit `.env`):
   - OpenAI (primary): `OPENAI_API_KEY=sk-...` (with `TRANSLATION_PROVIDER=openai`)
   - Or Gemini: `GEMINI_API_KEY=AIza...` (with `TRANSLATION_PROVIDER=gemini`)
2. Run:
   ```bash
   npm run test:translation:live
   ```
   This executes a real translation end-to-end through `TranslationService` + BullMQ + Neon PostgreSQL against the configured live provider API.
