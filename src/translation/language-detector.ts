import { findSupportedLanguage, normalizeLanguageCode } from '../config/languages.js';

export type DetectionConfidence = 'high' | 'low';

export interface LanguageDetectionResult {
  readonly language: string | null;
  readonly confidence: DetectionConfidence;
  readonly method: 'user_hint' | 'unicode_script' | 'latin_heuristic' | 'undetermined';
}

const STRIP_NON_PROSE_PATTERNS = [
  /```[\s\S]*?```/g,
  /`[^`\n]+`/g,
  /\b(?:https?:\/\/|www\.|t\.me\/)\S+/gi,
  /(?<![\w.-])@[A-Za-z][A-Za-z0-9_]{3,31}\b/g,
  /(?<![\w])#[\p{L}\p{N}_]{1,64}\b/gu,
];

const LATIN_STOPWORDS: Readonly<Record<string, ReadonlySet<string>>> = {
  en: new Set([
    'the',
    'and',
    'that',
    'with',
    'for',
    'this',
    'from',
    'are',
    'have',
    'will',
    'not',
    'your',
    'about',
    'above',
    'below',
    'after',
    'before',
    'into',
    'been',
    'today',
    'market',
    'price',
    'update',
    'breaking',
  ]),
  pt: new Set([
    'que',
    'para',
    'com',
    'uma',
    'por',
    'mais',
    'como',
    'dos',
    'das',
    'pelo',
    'pela',
    'não',
    'nao',
    'está',
    'esta',
    'você',
    'voce',
    'hoje',
    'mercado',
    'preço',
    'preco',
    'agora',
    'também',
    'tambem',
    'sobre',
    'são',
    'sao',
  ]),
  es: new Set([
    'que',
    'para',
    'con',
    'una',
    'por',
    'más',
    'mas',
    'como',
    'los',
    'las',
    'del',
    'pero',
    'está',
    'esta',
    'hoy',
    'mercado',
    'precio',
    'ahora',
    'también',
    'tambien',
    'sobre',
    'desde',
    'hasta',
    'son',
    'este',
    'esta',
    'nuevo',
    'nueva',
  ]),
  de: new Set([
    'der',
    'die',
    'das',
    'und',
    'ist',
    'nicht',
    'mit',
    'für',
    'fur',
    'auf',
    'ein',
    'eine',
    'dem',
    'den',
    'des',
    'sich',
    'werden',
    'heute',
    'markt',
    'preis',
    'über',
    'uber',
    'nach',
    'auch',
    'wir',
    'bei',
  ]),
  fr: new Set([
    'les',
    'des',
    'que',
    'pour',
    'dans',
    'avec',
    'une',
    'pas',
    'sur',
    'est',
    'plus',
    'par',
    'sont',
    'cette',
    'mais',
    'nous',
    'vous',
    'marché',
    'marche',
    'prix',
    'aujourd',
    'nouveau',
    'après',
    'apres',
  ]),
  it: new Set([
    'che',
    'per',
    'con',
    'una',
    'non',
    'sono',
    'della',
    'delle',
    'degli',
    'anche',
    'come',
    'oggi',
    'mercato',
    'prezzo',
    'questo',
    'questa',
    'dopo',
    'prima',
    'sempre',
    'nuovo',
    'nuova',
    'più',
  ]),
  nl: new Set([
    'het',
    'een',
    'van',
    'dat',
    'voor',
    'met',
    'niet',
    'zijn',
    'ook',
    'aan',
    'maar',
    'deze',
    'naar',
    'vandaag',
    'markt',
    'prijs',
    'door',
    'over',
    'meer',
    'wordt',
    'heeft',
  ]),
  tr: new Set([
    'bir',
    've',
    'bu',
    'için',
    'icin',
    'ile',
    'olarak',
    'daha',
    'çok',
    'cok',
    'bugün',
    'bugun',
    'piyasa',
    'fiyat',
    'sonra',
    'önce',
    'once',
    'göre',
    'gore',
    'değil',
    'degil',
    'olan',
    'gibi',
  ]),
  pl: new Set([
    'nie',
    'jest',
    'się',
    'sie',
    'oraz',
    'przez',
    'dla',
    'tego',
    'jako',
    'dzisiaj',
    'rynek',
    'cena',
    'tylko',
    'może',
    'moze',
    'będzie',
    'bedzie',
    'wszystkie',
    'które',
    'ktore',
    'bardzo',
  ]),
};

const DISTINCTIVE_SCRIPT_BONUS: Readonly<Record<string, RegExp>> = {
  pt: /[ãõ]/gi,
  es: /[ñ¿¡]/gi,
  de: /[ßäöü]/gi,
  fr: /[œçàèêëîïôùû]/gi,
  tr: /[ğşıİ]/g,
  pl: /[łąćęńśźż]/gi,
};

function stripNonProse(text: string): string {
  let cleaned = text;
  for (const pattern of STRIP_NON_PROSE_PATTERNS) {
    cleaned = cleaned.replace(pattern, ' ');
  }
  return cleaned.trim();
}

function countMatches(text: string, regex: RegExp): number {
  const matches = text.match(regex);
  return matches ? matches.length : 0;
}

/**
 * Detects the source language reliably without assuming English.
 *
 * Returns `confidence: 'high'` ONLY when script or lexical evidence is decisive so
 * same-language bypass never falsely skips translating short or mixed-language messages.
 */
export function detectSourceLanguage(
  rawText: string,
  sourceLanguageHint?: string | null,
): LanguageDetectionResult {
  if (sourceLanguageHint && sourceLanguageHint.trim() !== '') {
    const normalizedHint = normalizeLanguageCode(sourceLanguageHint);
    const known = findSupportedLanguage(normalizedHint);
    if (known) {
      return {
        language: known.code,
        confidence: 'high',
        method: 'user_hint',
      };
    }
  }

  const prose = stripNonProse(rawText);
  if (prose.length === 0) {
    return { language: null, confidence: 'low', method: 'undetermined' };
  }

  const arabicCount = countMatches(prose, /\p{Script=Arabic}/gu);
  const devanagariCount = countMatches(prose, /\p{Script=Devanagari}/gu);
  const hangulCount = countMatches(prose, /\p{Script=Hangul}/gu);
  const kanaCount = countMatches(prose, /[\p{Script=Hiragana}\p{Script=Katakana}]/gu);
  const hanCount = countMatches(prose, /\p{Script=Han}/gu);
  const cyrillicCount = countMatches(prose, /\p{Script=Cyrillic}/gu);
  const latinCount = countMatches(prose, /\p{Script=Latin}/gu);

  const totalLetters =
    arabicCount + devanagariCount + hangulCount + kanaCount + hanCount + cyrillicCount + latinCount;

  if (totalLetters < 4) {
    return { language: null, confidence: 'low', method: 'undetermined' };
  }

  const dominantRatio = (count: number): number => count / totalLetters;

  if (arabicCount >= 4 && dominantRatio(arabicCount) >= 0.55) {
    return { language: 'ar', confidence: 'high', method: 'unicode_script' };
  }
  if (devanagariCount >= 4 && dominantRatio(devanagariCount) >= 0.55) {
    return { language: 'hi', confidence: 'high', method: 'unicode_script' };
  }
  if (hangulCount >= 3 && dominantRatio(hangulCount) >= 0.5) {
    return { language: 'ko', confidence: 'high', method: 'unicode_script' };
  }
  if (kanaCount >= 2 && dominantRatio(kanaCount + hanCount) >= 0.5) {
    return { language: 'ja', confidence: 'high', method: 'unicode_script' };
  }
  if (hanCount >= 4 && kanaCount === 0 && hangulCount === 0 && dominantRatio(hanCount) >= 0.55) {
    return { language: 'zh', confidence: 'high', method: 'unicode_script' };
  }
  if (cyrillicCount >= 5 && dominantRatio(cyrillicCount) >= 0.55) {
    return { language: 'ru', confidence: 'high', method: 'unicode_script' };
  }

  // Latin-script statistical check across all Phase 8 Latin languages.
  if (dominantRatio(latinCount) >= 0.65) {
    const words = prose
      .toLowerCase()
      .split(/[^\p{Script=Latin}]+/u)
      .filter((word) => word.length >= 2);

    if (words.length < 4) {
      return { language: null, confidence: 'low', method: 'undetermined' };
    }

    const scores: Array<{ readonly lang: string; readonly score: number }> = [];
    for (const [lang, stopwords] of Object.entries(LATIN_STOPWORDS)) {
      let score = 0;
      for (const word of words) {
        if (stopwords.has(word)) {
          score += 2;
        }
      }
      const diacriticRegex = DISTINCTIVE_SCRIPT_BONUS[lang];
      if (diacriticRegex) {
        const diacriticHits = countMatches(prose, diacriticRegex);
        score += Math.min(diacriticHits, 4) * 1.5;
      }
      scores.push({ lang, score });
    }

    scores.sort((a, b) => b.score - a.score);
    const top = scores[0];
    const runnerUp = scores[1];

    if (top && top.score >= 6 && top.score >= (runnerUp?.score ?? 0) * 1.75) {
      return {
        language: top.lang,
        confidence: 'high',
        method: 'latin_heuristic',
      };
    }

    if (top && top.score >= 4) {
      return {
        language: top.lang,
        confidence: 'low',
        method: 'latin_heuristic',
      };
    }
  }

  return { language: null, confidence: 'low', method: 'undetermined' };
}

/**
 * Determines whether a detected source language reliably matches the configured target language
 * so the original post can be delivered unchanged without an unnecessary API call.
 *
 * Regional variants (e.g. `zh-hans` vs `zh-hant` or `pt-br` vs `pt-pt`) are NOT bypassed
 * unless the source code explicitly matches that exact variant.
 */
export function isReliableSameLanguage(
  detected: LanguageDetectionResult,
  targetLanguageCode: string,
): boolean {
  if (detected.confidence !== 'high' || !detected.language) {
    return false;
  }

  const normalizedSource = normalizeLanguageCode(detected.language);
  const normalizedTarget = normalizeLanguageCode(targetLanguageCode);

  if (normalizedSource === normalizedTarget) {
    return true;
  }

  const sourceDef = findSupportedLanguage(normalizedSource);
  const targetDef = findSupportedLanguage(normalizedTarget);

  if (!sourceDef || !targetDef) {
    return false;
  }

  // If the target is a primary base language (e.g. "pt", "en", "es"), matching its base code is safe.
  // If the target explicitly asks for a regional variant (e.g. "zh-hant" or "pt-br") while we only
  // detected the generic base ("zh" or "pt"), translate/adapt it instead of assuming it already matches.
  if (!targetDef.isRegionalVariant && sourceDef.baseCode === targetDef.baseCode) {
    return true;
  }

  return false;
}
