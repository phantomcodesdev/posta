/**
 * Central language registry for destination channel translation settings.
 *
 * Representation & Regional Variants (BCP-47):
 * - Primary languages use standard lowercase ISO 639-1 two-letter codes (e.g. "en", "pt", "es", "de", "zh").
 * - Regional/script variants use standard BCP-47 tags normalized to lowercase for storage
 *   (e.g. "pt-br", "pt-pt", "en-us", "en-gb", "es-419", "zh-hans", "zh-hant") while retaining
 *   canonical BCP-47 display casing in `displayCode` and linking back to their ISO 639-1 `baseCode`.
 * - Provider support is intentionally NOT assumed here: when configuring or invoking a real
 *   TranslationProvider in upcoming phases, the provider must validate whether a given language
 *   or regional variant is supported (or safely mapped) by that provider's API.
 */
export interface LanguageDefinition {
  readonly code: string;
  readonly displayCode: string;
  readonly baseCode: string;
  readonly name: string;
  readonly nativeName: string;
  readonly buttonLabel: string;
  readonly isRegionalVariant: boolean;
}

export const SUPPORTED_LANGUAGES: readonly LanguageDefinition[] = [
  {
    code: 'en',
    displayCode: 'en',
    baseCode: 'en',
    name: 'English',
    nativeName: 'English',
    buttonLabel: 'English (en)',
    isRegionalVariant: false,
  },
  {
    code: 'pt',
    displayCode: 'pt',
    baseCode: 'pt',
    name: 'Portuguese',
    nativeName: 'Português',
    buttonLabel: 'Portuguese (pt)',
    isRegionalVariant: false,
  },
  {
    code: 'es',
    displayCode: 'es',
    baseCode: 'es',
    name: 'Spanish',
    nativeName: 'Español',
    buttonLabel: 'Spanish (es)',
    isRegionalVariant: false,
  },
  {
    code: 'de',
    displayCode: 'de',
    baseCode: 'de',
    name: 'German',
    nativeName: 'Deutsch',
    buttonLabel: 'German (de)',
    isRegionalVariant: false,
  },
  {
    code: 'fr',
    displayCode: 'fr',
    baseCode: 'fr',
    name: 'French',
    nativeName: 'Français',
    buttonLabel: 'French (fr)',
    isRegionalVariant: false,
  },
  {
    code: 'it',
    displayCode: 'it',
    baseCode: 'it',
    name: 'Italian',
    nativeName: 'Italiano',
    buttonLabel: 'Italian (it)',
    isRegionalVariant: false,
  },
  {
    code: 'nl',
    displayCode: 'nl',
    baseCode: 'nl',
    name: 'Dutch',
    nativeName: 'Nederlands',
    buttonLabel: 'Dutch (nl)',
    isRegionalVariant: false,
  },
  {
    code: 'ar',
    displayCode: 'ar',
    baseCode: 'ar',
    name: 'Arabic',
    nativeName: 'العربية',
    buttonLabel: 'Arabic (ar)',
    isRegionalVariant: false,
  },
  {
    code: 'tr',
    displayCode: 'tr',
    baseCode: 'tr',
    name: 'Turkish',
    nativeName: 'Türkçe',
    buttonLabel: 'Turkish (tr)',
    isRegionalVariant: false,
  },
  {
    code: 'ru',
    displayCode: 'ru',
    baseCode: 'ru',
    name: 'Russian',
    nativeName: 'Русский',
    buttonLabel: 'Russian (ru)',
    isRegionalVariant: false,
  },
  {
    code: 'zh',
    displayCode: 'zh',
    baseCode: 'zh',
    name: 'Chinese',
    nativeName: '中文',
    buttonLabel: 'Chinese (zh)',
    isRegionalVariant: false,
  },
  {
    code: 'ja',
    displayCode: 'ja',
    baseCode: 'ja',
    name: 'Japanese',
    nativeName: '日本語',
    buttonLabel: 'Japanese (ja)',
    isRegionalVariant: false,
  },
  {
    code: 'hi',
    displayCode: 'hi',
    baseCode: 'hi',
    name: 'Hindi',
    nativeName: 'हिन्दी',
    buttonLabel: 'Hindi (hi)',
    isRegionalVariant: false,
  },
  {
    code: 'ko',
    displayCode: 'ko',
    baseCode: 'ko',
    name: 'Korean',
    nativeName: '한국어',
    buttonLabel: 'Korean (ko)',
    isRegionalVariant: false,
  },
  {
    code: 'pl',
    displayCode: 'pl',
    baseCode: 'pl',
    name: 'Polish',
    nativeName: 'Polski',
    buttonLabel: 'Polish (pl)',
    isRegionalVariant: false,
  },
] as const;

export const REGIONAL_LANGUAGE_VARIANTS: readonly LanguageDefinition[] = [
  {
    code: 'pt-br',
    displayCode: 'pt-BR',
    baseCode: 'pt',
    name: 'Portuguese (Brazil)',
    nativeName: 'Português (Brasil)',
    buttonLabel: 'Portuguese BR (pt-BR)',
    isRegionalVariant: true,
  },
  {
    code: 'pt-pt',
    displayCode: 'pt-PT',
    baseCode: 'pt',
    name: 'Portuguese (Portugal)',
    nativeName: 'Português (Portugal)',
    buttonLabel: 'Portuguese PT (pt-PT)',
    isRegionalVariant: true,
  },
  {
    code: 'en-us',
    displayCode: 'en-US',
    baseCode: 'en',
    name: 'English (US)',
    nativeName: 'English (US)',
    buttonLabel: 'English US (en-US)',
    isRegionalVariant: true,
  },
  {
    code: 'en-gb',
    displayCode: 'en-GB',
    baseCode: 'en',
    name: 'English (UK)',
    nativeName: 'English (UK)',
    buttonLabel: 'English UK (en-GB)',
    isRegionalVariant: true,
  },
  {
    code: 'es-419',
    displayCode: 'es-419',
    baseCode: 'es',
    name: 'Spanish (Latin America)',
    nativeName: 'Español (Latinoamérica)',
    buttonLabel: 'Spanish LATAM (es-419)',
    isRegionalVariant: true,
  },
  {
    code: 'zh-hans',
    displayCode: 'zh-Hans',
    baseCode: 'zh',
    name: 'Chinese (Simplified)',
    nativeName: '简体中文',
    buttonLabel: 'Chinese Simplified (zh-Hans)',
    isRegionalVariant: true,
  },
  {
    code: 'zh-hant',
    displayCode: 'zh-Hant',
    baseCode: 'zh',
    name: 'Chinese (Traditional)',
    nativeName: '繁體中文',
    buttonLabel: 'Chinese Traditional (zh-Hant)',
    isRegionalVariant: true,
  },
] as const;

const ALL_LANGUAGE_DEFINITIONS: readonly LanguageDefinition[] = [
  ...SUPPORTED_LANGUAGES,
  ...REGIONAL_LANGUAGE_VARIANTS,
];

const LANGUAGE_BY_CODE = new Map<string, LanguageDefinition>(
  ALL_LANGUAGE_DEFINITIONS.map((language) => [language.code, language]),
);

const LANGUAGE_BY_NAME = new Map<string, LanguageDefinition>(
  SUPPORTED_LANGUAGES.map((language) => [language.name.toLowerCase(), language]),
);

export function normalizeLanguageCode(input: string): string {
  return input.trim().replaceAll('_', '-').toLowerCase();
}

export function findSupportedLanguage(input: string): LanguageDefinition | undefined {
  const normalized = normalizeLanguageCode(input);
  return LANGUAGE_BY_CODE.get(normalized) ?? LANGUAGE_BY_NAME.get(normalized);
}

export function isSupportedLanguageCode(input: string): boolean {
  return findSupportedLanguage(input) !== undefined;
}

export function formatLanguageLabel(code: string): string {
  const found = findSupportedLanguage(code);
  return found ? `${found.name} (${found.displayCode})` : code;
}
