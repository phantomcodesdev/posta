import type { IncomingMessage, Translation } from '../generated/prisma/client.js';
import type {
  InputMediaAudio,
  InputMediaDocument,
  InputMediaPhoto,
  InputMediaVideo,
} from 'telegraf/types';
import {
  TELEGRAM_MAX_CAPTION_LENGTH,
  TELEGRAM_MAX_MESSAGE_LENGTH,
  extractIncomingPayloadMetadata,
  prepareFormattedTelegramTextParts,
  type StoredIncomingPayloadMetadata,
  type StoredMediaDescriptor,
  type StoredMediaKind,
} from './telegram-formatter.js';

export const TELEGRAM_MIN_ALBUM_ITEMS = 2;
export const TELEGRAM_MAX_ALBUM_ITEMS = 10;

export type AlbumCompatibilityFamily = 'visual' | 'document' | 'audio' | 'standalone';

export interface AlbumDeliverySourceItem {
  readonly incomingMessage: IncomingMessage;
  readonly translation: Translation | null;
  readonly itemOrder: number;
}

export interface ResolvedAlbumDeliveryItem {
  readonly incomingMessage: IncomingMessage;
  readonly translation: Translation | null;
  readonly itemOrder: number;
  readonly metadata: StoredIncomingPayloadMetadata;
  readonly media: StoredMediaDescriptor;
  readonly family: AlbumCompatibilityFamily;
}

export type PlannedAlbumBatch =
  | {
      readonly kind: 'media_group';
      readonly family: 'visual' | 'document' | 'audio';
      readonly items: readonly ResolvedAlbumDeliveryItem[];
    }
  | {
      readonly kind: 'single';
      readonly item: AlbumDeliverySourceItem;
    };

export function getAlbumCompatibilityFamily(kind: StoredMediaKind): AlbumCompatibilityFamily {
  switch (kind) {
    case 'photo':
    case 'video':
      return 'visual';
    case 'document':
      return 'document';
    case 'audio':
      return 'audio';
    case 'animation':
    case 'voice':
    case 'video_note':
    case 'sticker':
      return 'standalone';
  }
}

export function isAlbumGroupableKind(kind: StoredMediaKind): boolean {
  return getAlbumCompatibilityFamily(kind) !== 'standalone';
}

/**
 * Sorts album source items stably in original source channel order (numeric telegramMessageId
 * ascending, falling back to itemOrder), deduplicates by incomingMessage.id, and partitions them
 * into Telegram-compliant delivery batches:
 *
 * - Compatible contiguous runs of 2–10 items (`photo`+`video`, `document`-only, or `audio`-only)
 *   become `media_group` batches delivered via `sendMediaGroup`.
 * - Runs > 10 items split cleanly into consecutive `media_group` batches while preserving order.
 * - Single isolated items or non-groupable media types (`animation`, `voice`, `video_note`,
 *   `sticker`) become `single` batches delivered via their native Telegram send method.
 */
export function planAlbumDeliveryBatches(
  rawItems: readonly AlbumDeliverySourceItem[],
): PlannedAlbumBatch[] {
  const seen = new Set<string>();
  const deduped: AlbumDeliverySourceItem[] = [];
  for (const item of rawItems) {
    if (!seen.has(item.incomingMessage.id)) {
      seen.add(item.incomingMessage.id);
      deduped.push(item);
    }
  }

  deduped.sort((a, b) => {
    try {
      const idA = BigInt(a.incomingMessage.telegramMessageId);
      const idB = BigInt(b.incomingMessage.telegramMessageId);
      if (idA !== idB) {
        return idA < idB ? -1 : 1;
      }
    } catch {
      // Fallback to itemOrder if synthetic non-numeric ID appears in unit tests.
    }
    return a.itemOrder - b.itemOrder;
  });

  const batches: PlannedAlbumBatch[] = [];
  let activeFamily: 'visual' | 'document' | 'audio' | null = null;
  let activeRun: ResolvedAlbumDeliveryItem[] = [];

  const flushRun = (): void => {
    if (activeRun.length === 0 || !activeFamily) {
      activeRun = [];
      activeFamily = null;
      return;
    }

    let cursor = 0;
    while (cursor < activeRun.length) {
      const remaining = activeRun.length - cursor;
      // Avoid leaving a dangling 1-item tail when splitting > 10 items (e.g. 11 -> 9 + 2 instead of 10 + 1).
      const chunkSize =
        remaining > TELEGRAM_MAX_ALBUM_ITEMS && remaining - TELEGRAM_MAX_ALBUM_ITEMS === 1
          ? TELEGRAM_MAX_ALBUM_ITEMS - 1
          : Math.min(remaining, TELEGRAM_MAX_ALBUM_ITEMS);

      const slice = activeRun.slice(cursor, cursor + chunkSize);
      if (slice.length >= TELEGRAM_MIN_ALBUM_ITEMS) {
        batches.push({
          kind: 'media_group',
          family: activeFamily,
          items: slice,
        });
      } else if (slice[0]) {
        batches.push({
          kind: 'single',
          item: {
            incomingMessage: slice[0].incomingMessage,
            translation: slice[0].translation,
            itemOrder: slice[0].itemOrder,
          },
        });
      }
      cursor += chunkSize;
    }

    activeRun = [];
    activeFamily = null;
  };

  for (let i = 0; i < deduped.length; i += 1) {
    const sourceItem = deduped[i];
    if (!sourceItem) continue;
    const metadata = extractIncomingPayloadMetadata(sourceItem.incomingMessage.payloadJson);
    const media = metadata.media;

    if (!media) {
      flushRun();
      batches.push({ kind: 'single', item: sourceItem });
      continue;
    }

    const family = getAlbumCompatibilityFamily(media.kind);
    if (family === 'standalone') {
      flushRun();
      batches.push({ kind: 'single', item: sourceItem });
      continue;
    }

    if (activeFamily !== null && activeFamily !== family) {
      flushRun();
    }

    activeFamily = family;
    activeRun.push({
      incomingMessage: sourceItem.incomingMessage,
      translation: sourceItem.translation,
      itemOrder: sourceItem.itemOrder,
      metadata,
      media,
      family,
    });
  }

  flushRun();
  return batches;
}

export type SupportedInputMediaItem =
  InputMediaPhoto | InputMediaVideo | InputMediaDocument | InputMediaAudio;

export interface BuiltAlbumMediaEntry {
  readonly inputMedia: SupportedInputMediaItem;
  readonly overflowCaptionParts: readonly string[];
}

export function buildAlbumInputMediaEntry(params: {
  readonly item: ResolvedAlbumDeliveryItem;
  readonly mediaReference: InputMediaPhoto['media'];
  readonly preserveFormatting: boolean;
}): BuiltAlbumMediaEntry {
  const { item, mediaReference, preserveFormatting } = params;
  const { incomingMessage, translation, metadata, media } = item;

  const sourceRawCaption = incomingMessage.captionContent ?? '';
  const effectiveCaption = translation?.translatedContent ?? sourceRawCaption;
  const isUnchangedSource =
    Boolean(translation?.sameLanguageBypass) || effectiveCaption === sourceRawCaption;

  let inlineCaptionHtml: string | undefined;
  let overflowCaptionParts: readonly string[] = [];

  if (effectiveCaption.trim().length > 0) {
    const singleCheck = prepareFormattedTelegramTextParts({
      rawText: effectiveCaption,
      isUnchangedSource,
      sourceEntities: metadata.captionEntities,
      preserveFormatting,
      maxRenderedLength: TELEGRAM_MAX_CAPTION_LENGTH,
    });

    if (singleCheck.parts.length === 1 && singleCheck.parts[0]) {
      inlineCaptionHtml = singleCheck.parts[0];
    } else {
      // Never silently truncate translated captions exceeding Telegram's 1,024-char caption limit!
      overflowCaptionParts = prepareFormattedTelegramTextParts({
        rawText: effectiveCaption,
        isUnchangedSource,
        sourceEntities: metadata.captionEntities,
        preserveFormatting,
        maxRenderedLength: TELEGRAM_MAX_MESSAGE_LENGTH,
      }).parts;
    }
  }

  const captionFields = inlineCaptionHtml
    ? { caption: inlineCaptionHtml, parse_mode: 'HTML' as const }
    : {};

  switch (media.kind) {
    case 'photo': {
      const entry: InputMediaPhoto = {
        type: 'photo',
        media: mediaReference,
        ...captionFields,
        ...(metadata.hasMediaSpoiler ? { has_spoiler: true } : {}),
        ...(metadata.showCaptionAboveMedia ? { show_caption_above_media: true } : {}),
      };
      return { inputMedia: entry, overflowCaptionParts };
    }
    case 'video': {
      const entry: InputMediaVideo = {
        type: 'video',
        media: mediaReference,
        ...captionFields,
        ...(metadata.hasMediaSpoiler ? { has_spoiler: true } : {}),
        ...(metadata.showCaptionAboveMedia ? { show_caption_above_media: true } : {}),
        ...(media.width !== undefined ? { width: media.width } : {}),
        ...(media.height !== undefined ? { height: media.height } : {}),
        ...(media.duration !== undefined ? { duration: media.duration } : {}),
        ...(media.supportsStreaming !== undefined
          ? { supports_streaming: media.supportsStreaming }
          : {}),
      };
      return { inputMedia: entry, overflowCaptionParts };
    }
    case 'document': {
      const entry: InputMediaDocument = {
        type: 'document',
        media: mediaReference,
        ...captionFields,
      };
      return { inputMedia: entry, overflowCaptionParts };
    }
    case 'audio': {
      const entry: InputMediaAudio = {
        type: 'audio',
        media: mediaReference,
        ...captionFields,
        ...(media.duration !== undefined ? { duration: media.duration } : {}),
        ...(media.performer !== undefined ? { performer: media.performer } : {}),
        ...(media.title !== undefined ? { title: media.title } : {}),
      };
      return { inputMedia: entry, overflowCaptionParts };
    }
    default:
      throw new Error(`Media kind ${media.kind} is not supported inside sendMediaGroup`);
  }
}
