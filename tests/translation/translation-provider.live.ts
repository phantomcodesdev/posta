import 'dotenv/config';
import { describe, expect, it } from 'vitest';
import { parseEnv } from '../../src/config/env.js';
import { createLogger } from '../../src/config/logger.js';
import {
  createTranslationProviderFromEnv,
  createTranslationService,
} from '../../src/translation/index.js';

/**
 * Real external translation provider live integration test.
 * Run explicitly with credentials configured in `.env`:
 *   npm run test:translation:live
 */
describe('Phase 11 live translation provider integration (real external API)', () => {
  it('translates a Telegram market post using the configured real provider while preserving URLs, @mentions, prices, and formatting', async () => {
    const env = parseEnv({
      ...process.env,
      NODE_ENV: 'test',
      DATABASE_URL: process.env['DATABASE_URL'] ?? 'postgresql://u:p@localhost:5432/db',
      REDIS_URL: process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379',
      BOT_TOKEN: process.env['BOT_TOKEN'] ?? '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
    });

    const hasCredentials =
      env.TRANSLATION_PROVIDER === 'gemini'
        ? Boolean(env.GEMINI_API_KEY)
        : Boolean(env.OPENAI_API_KEY);

    if (!hasCredentials) {
      throw new Error(
        `Missing real translation API credentials for provider "${env.TRANSLATION_PROVIDER}". Configure OPENAI_API_KEY (or GEMINI_API_KEY with TRANSLATION_PROVIDER=gemini) in .env before running npm run test:translation:live.`,
      );
    }

    const logger = createLogger({ nodeEnv: 'test', level: 'info' });
    const provider = createTranslationProviderFromEnv(env, logger);
    const service = createTranslationService({ provider, logger });

    const original =
      '🚀 Market Alert: BTC/USDT broke above $65,400 resistance!\n\nEntry: $65,500 | SL: $63,900 | TP: $69,000\nFull chart: https://example.com/btc-analysis\nUpdates via @posta_alerts #BTC';

    const ptResult = await service.translateText({
      content: original,
      targetLanguage: 'pt-BR',
    });

    expect(ptResult.sameLanguageBypass).toBe(false);
    expect(ptResult.translatedContent).not.toBe(original);
    expect(ptResult.translatedContent).toContain('https://example.com/btc-analysis');
    expect(ptResult.translatedContent).toContain('@posta_alerts');
    expect(ptResult.translatedContent).toContain('#BTC');
    expect(ptResult.translatedContent).toContain('$65,400');
    expect(ptResult.translatedContent).toContain('🚀');
    expect(ptResult.translatedContent).toContain('\n\n');
    expect(ptResult.durationMs).toBeGreaterThan(0);

    const deResult = await service.translateText({
      content: original,
      targetLanguage: 'de',
    });
    expect(deResult.translatedContent).not.toBe(original);
    expect(deResult.translatedContent).not.toBe(ptResult.translatedContent);
    expect(deResult.translatedContent).toContain('https://example.com/btc-analysis');
    expect(deResult.translatedContent).toContain('@posta_alerts');
  }, 30_000);
});
