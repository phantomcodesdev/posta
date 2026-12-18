import { z } from 'zod';

export const TELEGRAM_MAX_MESSAGE_LENGTH = 4_096;
export const TELEGRAM_MAX_CAPTION_LENGTH = 1_024;

export interface SerializedMessageEntity {
  readonly type: string;
  readonly offset: number;
  readonly length: number;
  readonly url?: string | undefined;
  readonly language?: string | undefined;
  readonly customEmojiId?: string | undefined;
}

export type StoredMediaKind =
  'photo' | 'video' | 'document' | 'audio' | 'animation' | 'voice' | 'video_note' | 'sticker';

export interface StoredMediaDescriptor {
  readonly kind: StoredMediaKind;
  readonly fileId: string;
  readonly fileUniqueId: string;
  readonly mimeType?: string | undefined;
  readonly fileName?: string | undefined;
  readonly fileSize?: number | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly length?: number | undefined;
  readonly duration?: number | undefined;
  readonly title?: string | undefined;
  readonly performer?: string | undefined;
  readonly supportsStreaming?: boolean | undefined;
  readonly emoji?: string | undefined;
  readonly setName?: string | undefined;
  readonly isAnimated?: boolean | undefined;
  readonly isVideo?: boolean | undefined;
}

export interface StoredIncomingPayloadMetadata {
  readonly entities: readonly SerializedMessageEntity[];
  readonly captionEntities: readonly SerializedMessageEntity[];
  readonly media: StoredMediaDescriptor | null;
  readonly hasMediaSpoiler: boolean;
  readonly showCaptionAboveMedia: boolean;
  readonly hasProtectedContent: boolean;
  readonly receivedByBotId: string | null;
}

const serializedEntitySchema = z.object({
  type: z.string().min(1),
  offset: z.number().int().nonnegative(),
  length: z.number().int().positive(),
  url: z.string().optional(),
  language: z.string().optional(),
  customEmojiId: z.string().optional(),
});

const storedMediaSchema = z.object({
  kind: z.enum([
    'photo',
    'video',
    'document',
    'audio',
    'animation',
    'voice',
    'video_note',
    'sticker',
  ]),
  fileId: z.string().min(1),
  fileUniqueId: z.string().min(1),
  mimeType: z.string().optional(),
  fileName: z.string().optional(),
  fileSize: z.number().int().nonnegative().optional(),
  width: z.number().int().nonnegative().optional(),
  height: z.number().int().nonnegative().optional(),
  length: z.number().int().nonnegative().optional(),
  duration: z.number().int().nonnegative().optional(),
  title: z.string().optional(),
  performer: z.string().optional(),
  supportsStreaming: z.boolean().optional(),
  emoji: z.string().optional(),
  setName: z.string().optional(),
  isAnimated: z.boolean().optional(),
  isVideo: z.boolean().optional(),
});

const storedPayloadSchema = z.object({
  entities: z.array(serializedEntitySchema).optional(),
  captionEntities: z.array(serializedEntitySchema).optional(),
  media: storedMediaSchema.nullable().optional(),
  hasMediaSpoiler: z.boolean().optional(),
  showCaptionAboveMedia: z.boolean().optional(),
  hasProtectedContent: z.boolean().optional(),
  receivedByBotId: z.string().nullable().optional(),
});

export function extractIncomingPayloadMetadata(
  payloadJson: unknown,
): StoredIncomingPayloadMetadata {
  const parsed = storedPayloadSchema.safeParse(payloadJson);
  if (!parsed.success) {
    return {
      entities: [],
      captionEntities: [],
      media: null,
      hasMediaSpoiler: false,
      showCaptionAboveMedia: false,
      hasProtectedContent: false,
      receivedByBotId: null,
    };
  }

  return {
    entities: parsed.data.entities ?? [],
    captionEntities: parsed.data.captionEntities ?? [],
    media: parsed.data.media ?? null,
    hasMediaSpoiler: parsed.data.hasMediaSpoiler ?? false,
    showCaptionAboveMedia: parsed.data.showCaptionAboveMedia ?? false,
    hasProtectedContent: parsed.data.hasProtectedContent ?? false,
    receivedByBotId: parsed.data.receivedByBotId ?? null,
  };
}

/**
 * Escapes text strictly for Telegram HTML parse_mode (`&`, `<`, `>`).
 */
export function escapeTelegramHtml(input: string): string {
  return input.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeHtmlAttribute(input: string): string {
  return escapeTelegramHtml(input).replace(/"/g, '&quot;');
}

function isSafeLinkUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' ||
      parsed.protocol === 'http:' ||
      parsed.protocol === 'tg:' ||
      parsed.protocol === 'mailto:'
    );
  } catch {
    return false;
  }
}

interface EntityTagPair {
  readonly open: string;
  readonly close: string;
}

function entityToHtmlTags(entity: SerializedMessageEntity): EntityTagPair | null {
  switch (entity.type) {
    case 'bold':
      return { open: '<b>', close: '</b>' };
    case 'italic':
      return { open: '<i>', close: '</i>' };
    case 'underline':
      return { open: '<u>', close: '</u>' };
    case 'strikethrough':
      return { open: '<s>', close: '</s>' };
    case 'spoiler':
      return { open: '<tg-spoiler>', close: '</tg-spoiler>' };
    case 'code':
      return { open: '<code>', close: '</code>' };
    case 'pre':
      if (entity.language && /^[A-Za-z0-9_+-]{1,32}$/.test(entity.language)) {
        return {
          open: `<pre><code class="language-${entity.language}">`,
          close: '</code></pre>',
        };
      }
      return { open: '<pre>', close: '</pre>' };
    case 'blockquote':
      return { open: '<blockquote>', close: '</blockquote>' };
    case 'expandable_blockquote':
      return { open: '<blockquote expandable>', close: '</blockquote>' };
    case 'text_link':
      if (entity.url && isSafeLinkUrl(entity.url)) {
        return { open: `<a href="${escapeHtmlAttribute(entity.url)}">`, close: '</a>' };
      }
      return null;
    default:
      // url, mention, hashtag, cashtag, email, phone_number are auto-linked natively by Telegram.
      return null;
  }
}

interface IndexedEntitySpan {
  readonly start: number;
  readonly end: number;
  readonly tags: EntityTagPair;
  readonly order: number;
}

/**
 * Renders original Telegram UTF-16 `MessageEntity` spans into valid, properly nested Telegram HTML.
 * Overlapping spans that would produce invalid HTML nesting are skipped safely so Telegram
 * never rejects the message with `400 Bad Request: can't parse entities`.
 */
export function renderEntitiesToTelegramHtml(
  text: string,
  entities: readonly SerializedMessageEntity[],
): string {
  const normalized = text.replace(/\r\n?/g, '\n');
  if (entities.length === 0) {
    return escapeTelegramHtml(normalized);
  }

  const rawSpans: IndexedEntitySpan[] = [];
  for (let i = 0; i < entities.length; i += 1) {
    const entity = entities[i];
    if (!entity) continue;
    const tags = entityToHtmlTags(entity);
    if (!tags) continue;

    const start = entity.offset;
    const end = entity.offset + entity.length;
    if (start < 0 || end > normalized.length || start >= end) {
      continue;
    }

    rawSpans.push({ start, end, tags, order: i });
  }

  if (rawSpans.length === 0) {
    return escapeTelegramHtml(normalized);
  }

  // Sort by earliest start, then longest span first (proper outer-before-inner nesting).
  rawSpans.sort((a, b) => a.start - b.start || b.end - a.end || a.order - b.order);

  // Filter out partially overlapping (crossing) spans that break strict HTML tree nesting.
  const validSpans: IndexedEntitySpan[] = [];
  for (const candidate of rawSpans) {
    const crossesExisting = validSpans.some(
      (existing) =>
        (candidate.start > existing.start &&
          candidate.start < existing.end &&
          candidate.end > existing.end) ||
        (existing.start > candidate.start &&
          existing.start < candidate.end &&
          existing.end > candidate.end),
    );
    if (!crossesExisting) {
      validSpans.push(candidate);
    }
  }

  const openEvents = new Map<number, IndexedEntitySpan[]>();
  const closeEvents = new Map<number, IndexedEntitySpan[]>();
  const boundaries = new Set<number>([0, normalized.length]);

  for (const span of validSpans) {
    boundaries.add(span.start);
    boundaries.add(span.end);

    const opens = openEvents.get(span.start);
    if (opens) {
      opens.push(span);
    } else {
      openEvents.set(span.start, [span]);
    }

    const closes = closeEvents.get(span.end);
    if (closes) {
      closes.push(span);
    } else {
      closeEvents.set(span.end, [span]);
    }
  }

  const sortedPoints = [...boundaries].sort((a, b) => a - b);
  let output = '';

  for (let i = 0; i < sortedPoints.length; i += 1) {
    const point = sortedPoints[i];
    if (point === undefined) continue;

    const closes = closeEvents.get(point);
    if (closes) {
      // Close innermost tags first (reverse of opening order).
      const reversed = [...closes].reverse();
      for (const span of reversed) {
        output += span.tags.close;
      }
    }

    const opens = openEvents.get(point);
    if (opens) {
      for (const span of opens) {
        output += span.tags.open;
      }
    }

    const nextPoint = sortedPoints[i + 1];
    if (nextPoint !== undefined && nextPoint > point) {
      output += escapeTelegramHtml(normalized.slice(point, nextPoint));
    }
  }

  return output;
}

/**
 * Formats plain or translated text safely for Telegram HTML parse_mode.
 * Preserves fenced code blocks and inline code spans while strictly escaping `<`, `>`, and `&`.
 */
export function formatTranslatedTextAsTelegramHtml(
  text: string,
  preserveFormatting = true,
): string {
  const normalized = text.replace(/\r\n?/g, '\n');
  if (!preserveFormatting) {
    return escapeTelegramHtml(normalized);
  }

  // Extract fenced code blocks & inline code first so their contents stay verbatim and escaped.
  const codeTokens: string[] = [];
  const registerHtml = (html: string): string => {
    const key = `\u0000HTML${codeTokens.length}\u0000`;
    codeTokens.push(html);
    return key;
  };

  let working = normalized.replace(
    /```([A-Za-z0-9_+-]{1,32})?\n?([\s\S]*?)```/g,
    (_match, lang: string | undefined, code: string) => {
      const escapedCode = escapeTelegramHtml(code.replace(/\n$/, ''));
      if (lang) {
        return registerHtml(`<pre><code class="language-${lang}">${escapedCode}</code></pre>`);
      }
      return registerHtml(`<pre>${escapedCode}</pre>`);
    },
  );

  working = working.replace(/`([^`\n]+)`/g, (_match, code: string) => {
    return registerHtml(`<code>${escapeTelegramHtml(code)}</code>`);
  });

  // Escape all remaining prose strictly for HTML.
  working = escapeTelegramHtml(working);

  // Convert unambiguous Markdown bold (`**text**`) safely when balanced within a single line.
  working = working.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');

  // Restore code blocks/inline code tokens.
  for (let i = 0; i < codeTokens.length; i += 1) {
    const html = codeTokens[i];
    if (html !== undefined) {
      working = working.replace(`\u0000HTML${i}\u0000`, () => html);
    }
  }

  return working;
}

/**
 * Splits long plain text into Telegram-safe UTF-16 chunks (`<= maxLength`) BEFORE HTML formatting
 * so HTML tags are never split mid-tag across message boundaries.
 */
export function splitPlainTextForTelegram(
  text: string,
  maxLength = TELEGRAM_MAX_MESSAGE_LENGTH,
): string[] {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  if (normalized.length === 0) {
    return [];
  }
  if (normalized.length <= maxLength) {
    return [normalized];
  }

  const segments: string[] = [];
  let cursor = 0;

  while (cursor < normalized.length) {
    const remaining = normalized.length - cursor;
    if (remaining <= maxLength) {
      segments.push(normalized.slice(cursor).trim());
      break;
    }

    const windowSlice = normalized.slice(cursor, cursor + maxLength);
    let splitAt = windowSlice.lastIndexOf('\n\n');
    let consume = 2;

    if (splitAt < Math.floor(maxLength * 0.3)) {
      splitAt = windowSlice.lastIndexOf('\n');
      consume = 1;
    }

    if (splitAt < Math.floor(maxLength * 0.3)) {
      splitAt = windowSlice.lastIndexOf(' ');
      consume = 1;
    }

    if (splitAt <= 0) {
      splitAt = maxLength;
      consume = 0;
      // Avoid splitting in the middle of a UTF-16 surrogate pair (e.g. emojis).
      const lastUnit = normalized.charCodeAt(cursor + splitAt - 1);
      if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
        splitAt -= 1;
      }
    }

    const segment = normalized.slice(cursor, cursor + splitAt).trim();
    if (segment.length > 0) {
      segments.push(segment);
    }
    cursor += splitAt + consume;
  }

  return segments;
}

export interface PreparedTelegramTextParts {
  readonly parseMode: 'HTML';
  readonly parts: readonly string[];
}

export function prepareFormattedTelegramTextParts(options: {
  readonly rawText: string;
  readonly isUnchangedSource: boolean;
  readonly sourceEntities: readonly SerializedMessageEntity[];
  readonly preserveFormatting: boolean;
  readonly maxRenderedLength?: number;
}): PreparedTelegramTextParts {
  const maxRenderedLength = options.maxRenderedLength ?? TELEGRAM_MAX_MESSAGE_LENGTH;
  const normalized = options.rawText.replace(/\r\n?/g, '\n');

  // If the full formatted HTML fits within Telegram's limit, keep original entity spans intact!
  if (options.isUnchangedSource && options.sourceEntities.length > 0) {
    const rendered = renderEntitiesToTelegramHtml(normalized, options.sourceEntities);
    if (rendered.length <= maxRenderedLength) {
      return { parseMode: 'HTML', parts: [rendered] };
    }
  } else {
    const rendered = formatTranslatedTextAsTelegramHtml(normalized, options.preserveFormatting);
    if (rendered.length <= maxRenderedLength) {
      return { parseMode: 'HTML', parts: [rendered] };
    }
  }

  // Otherwise split conservatively on plain text (accounting for HTML escaping expansion) and render each part.
  const conservativePlainLimit = Math.max(256, Math.floor(maxRenderedLength * 0.85));
  const plainParts = splitPlainTextForTelegram(normalized, conservativePlainLimit);
  const formattedParts: string[] = [];

  for (const part of plainParts) {
    const rendered = formatTranslatedTextAsTelegramHtml(part, options.preserveFormatting);
    if (rendered.length <= maxRenderedLength) {
      formattedParts.push(rendered);
    } else {
      // Extreme escaping case (e.g., dense `<` / `&` characters): split further as pure escaped HTML.
      const subParts = splitPlainTextForTelegram(
        part,
        Math.max(128, Math.floor(maxRenderedLength / 5)),
      );
      for (const sub of subParts) {
        formattedParts.push(escapeTelegramHtml(sub));
      }
    }
  }

  return {
    parseMode: 'HTML',
    parts: formattedParts,
  };
}
