import { describe, expect, it } from 'vitest';
import {
  SUPPORTED_LANGUAGES,
  findSupportedLanguage,
  formatLanguageLabel,
  isSupportedLanguageCode,
} from '../../src/config/languages.js';

const REQUIRED_PHASE_8_CODES = [
  'en',
  'pt',
  'es',
  'de',
  'fr',
  'it',
  'nl',
  'ar',
  'tr',
  'ru',
  'zh',
  'ja',
  'hi',
] as const;

describe('Language registry', () => {
  it('supports all required primary languages with standard ISO 639-1 codes', () => {
    const registeredCodes = new Set(SUPPORTED_LANGUAGES.map((language) => language.code));
    for (const code of REQUIRED_PHASE_8_CODES) {
      expect(registeredCodes.has(code)).toBe(true);
      expect(isSupportedLanguageCode(code)).toBe(true);
    }
  });

  it('normalizes and resolves regional BCP-47 variants cleanly', () => {
    const ptBr = findSupportedLanguage('pt_BR');
    expect(ptBr?.code).toBe('pt-br');
    expect(ptBr?.displayCode).toBe('pt-BR');
    expect(ptBr?.baseCode).toBe('pt');
    expect(ptBr?.isRegionalVariant).toBe(true);

    const zhHans = findSupportedLanguage('ZH-HANS');
    expect(zhHans?.code).toBe('zh-hans');
    expect(zhHans?.displayCode).toBe('zh-Hans');
    expect(formatLanguageLabel('pt-br')).toBe('Portuguese (Brazil) (pt-BR)');
  });

  it('rejects unsupported language codes', () => {
    expect(findSupportedLanguage('klingon')).toBeUndefined();
    expect(isSupportedLanguageCode('xx-YY')).toBe(false);
  });
});
