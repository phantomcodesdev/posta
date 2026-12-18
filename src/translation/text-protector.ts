import { TranslationMalformedResponseError } from './errors.js';

export interface ProtectedToken {
  readonly placeholder: string;
  readonly original: string;
  readonly kind: 'code_block' | 'inline_code' | 'url' | 'mention' | 'hashtag';
}

export interface ProtectedTextResult {
  readonly protectedText: string;
  readonly tokens: readonly ProtectedToken[];
}

export interface TextChunk {
  readonly text: string;
  readonly separatorAfter: string;
}

const FENCED_CODE_REGEX = /```[\s\S]*?```/g;
const INLINE_CODE_REGEX = /`[^`\n]+`/g;
const URL_REGEX = /\b(?:https?:\/\/|www\.|t\.me\/)[^\s<>()[\]{}"'`]+/gi;
const TELEGRAM_MENTION_REGEX = /(?<![\w.-])@[A-Za-z][A-Za-z0-9_]{3,31}\b/g;
const TELEGRAM_HASHTAG_REGEX = /(?<![\w])#[\p{L}\p{N}_]{1,64}\b/gu;

const TRAILING_URL_PUNCTUATION = new Set(['.', ',', ';', ':', '!', '?', ')', ']', '}']);

function trimTrailingUrlPunctuation(match: string): {
  readonly url: string;
  readonly suffix: string;
} {
  let url = match;
  let suffix = '';

  while (url.length > 0) {
    const lastChar = url.charAt(url.length - 1);
    if (!TRAILING_URL_PUNCTUATION.has(lastChar)) {
      break;
    }
    // Preserve balanced closing parenthesis inside URLs like Wikipedia links.
    if (lastChar === ')') {
      const openCount = (url.match(/\(/g) ?? []).length;
      const closeCount = (url.match(/\)/g) ?? []).length;
      if (closeCount <= openCount) {
        break;
      }
    }
    suffix = lastChar + suffix;
    url = url.slice(0, -1);
  }

  return { url, suffix };
}

/**
 * Deterministically replaces non-translatable technical entities (code blocks, inline code,
 * URLs, Telegram @mentions, and #hashtags) with immutable placeholders (`⟪P0⟫`, `⟪P1⟫`, ...)
 * before calling any external translation provider.
 *
 * Numbers, prices, dates, emojis, line breaks, and trading terms remain visible to preserve
 * grammatical context and are enforced via provider prompt rules + validation.
 */
export function protectText(rawText: string): ProtectedTextResult {
  const normalized = rawText.replace(/\r\n?/g, '\n');
  const tokens: ProtectedToken[] = [];

  const registerToken = (original: string, kind: ProtectedToken['kind']): string => {
    const placeholder = `⟪P${tokens.length}⟫`;
    tokens.push({ placeholder, original, kind });
    return placeholder;
  };

  let working = normalized.replace(FENCED_CODE_REGEX, (match) =>
    registerToken(match, 'code_block'),
  );
  working = working.replace(INLINE_CODE_REGEX, (match) => registerToken(match, 'inline_code'));
  working = working.replace(URL_REGEX, (match) => {
    const { url, suffix } = trimTrailingUrlPunctuation(match);
    if (!url) {
      return match;
    }
    return `${registerToken(url, 'url')}${suffix}`;
  });
  working = working.replace(TELEGRAM_MENTION_REGEX, (match) => registerToken(match, 'mention'));
  working = working.replace(TELEGRAM_HASHTAG_REGEX, (match) => registerToken(match, 'hashtag'));

  return {
    protectedText: working,
    tokens,
  };
}

/**
 * Restores all protected placeholders and verifies strict 1-to-1 integrity.
 * If a translation provider drops, duplicates, or corrupts any placeholder token,
 * throws TranslationMalformedResponseError so broken links/mentions are NEVER silently sent.
 */
export function restoreProtectedText(
  translatedProtectedText: string,
  tokens: readonly ProtectedToken[],
  providerName: string,
): string {
  let restored = translatedProtectedText.replace(/\r\n?/g, '\n');

  for (const token of tokens) {
    const firstIndex = restored.indexOf(token.placeholder);
    if (firstIndex === -1) {
      throw new TranslationMalformedResponseError(
        providerName,
        `Missing protected ${token.kind} placeholder ${token.placeholder} in translated output`,
      );
    }

    const secondIndex = restored.indexOf(token.placeholder, firstIndex + token.placeholder.length);
    if (secondIndex !== -1) {
      throw new TranslationMalformedResponseError(
        providerName,
        `Duplicated protected ${token.kind} placeholder ${token.placeholder} in translated output`,
      );
    }

    restored = restored.replace(token.placeholder, () => token.original);
  }

  // Ensure no unexpanded/invented placeholder artifacts remain in output.
  if (/⟪P\d+⟫/.test(restored)) {
    throw new TranslationMalformedResponseError(
      providerName,
      'Unexpected placeholder artifact detected in translated output',
    );
  }

  return restored;
}

/**
 * Splits long text into chunks <= maxChunkChars while preserving exact paragraph (`\n\n`),
 * line (`\n`), or whitespace separators so formatting and line breaks survive reassembly.
 */
export function splitIntoTranslatableChunks(text: string, maxChunkChars: number): TextChunk[] {
  const normalized = text.replace(/\r\n?/g, '\n');
  if (normalized.length <= maxChunkChars) {
    return [{ text: normalized, separatorAfter: '' }];
  }

  const chunks: TextChunk[] = [];
  let cursor = 0;

  while (cursor < normalized.length) {
    const remaining = normalized.length - cursor;
    if (remaining <= maxChunkChars) {
      chunks.push({ text: normalized.slice(cursor), separatorAfter: '' });
      break;
    }

    const windowEnd = cursor + maxChunkChars;
    const slice = normalized.slice(cursor, windowEnd);

    // Prefer paragraph boundary -> single newline -> sentence boundary -> space -> hard slice.
    let splitIdx = slice.lastIndexOf('\n\n');
    let separator = '\n\n';

    if (splitIdx < Math.floor(maxChunkChars * 0.3)) {
      splitIdx = slice.lastIndexOf('\n');
      separator = '\n';
    }

    if (splitIdx < Math.floor(maxChunkChars * 0.3)) {
      const sentenceMatch = slice.match(/[\s\S]*[.!?。！？](?=\s)/);
      if (sentenceMatch && sentenceMatch[0].length >= Math.floor(maxChunkChars * 0.3)) {
        splitIdx = sentenceMatch[0].length;
        separator = normalized.charAt(cursor + splitIdx) === ' ' ? ' ' : '';
      }
    }

    if (splitIdx < Math.floor(maxChunkChars * 0.3)) {
      const spaceIdx = slice.lastIndexOf(' ');
      if (spaceIdx > 0) {
        splitIdx = spaceIdx;
        separator = ' ';
      } else {
        splitIdx = maxChunkChars;
        separator = '';
      }
    }

    const piece = normalized.slice(cursor, cursor + splitIdx);
    chunks.push({ text: piece, separatorAfter: separator });
    cursor += splitIdx + separator.length;
  }

  return chunks;
}

export function joinTranslatedChunks(chunks: readonly TextChunk[]): string {
  return chunks.map((chunk) => `${chunk.text}${chunk.separatorAfter}`).join('');
}
