import { createHash } from 'node:crypto';
import type { Message, MessageEntity, Update } from 'telegraf/types';
import { IncomingMessageType, type Prisma } from '../../generated/prisma/client.js';
import { computeContentFingerprint } from '../../repositories/translation.repository.js';
import type { TelegramId } from '../../types/index.js';

export type ChannelUpdateKind =
  'channel_post' | 'edited_channel_post' | 'message' | 'edited_message';

export type ParsedMediaKind =
  'photo' | 'video' | 'document' | 'audio' | 'animation' | 'voice' | 'video_note' | 'sticker';

export interface ParsedMediaMetadata {
  readonly kind: ParsedMediaKind;
  readonly fileId: string;
  readonly fileUniqueId: string;
  readonly mimeType?: string;
  readonly fileName?: string;
  readonly fileSize?: number;
  readonly width?: number;
  readonly height?: number;
  readonly length?: number;
  readonly duration?: number;
  readonly title?: string;
  readonly performer?: string;
  readonly supportsStreaming?: boolean;
  readonly emoji?: string;
  readonly setName?: string;
  readonly isAnimated?: boolean;
  readonly isVideo?: boolean;
}

export interface ParsedChannelPost {
  readonly updateKind: ChannelUpdateKind;
  readonly isEdited: boolean;
  readonly telegramUpdateId: TelegramId;
  readonly telegramChannelId: TelegramId;
  readonly telegramMessageId: TelegramId;
  readonly channelTitle: string | null;
  readonly channelUsername: string | null;
  readonly messageType: IncomingMessageType;
  readonly textContent: string | null;
  readonly captionContent: string | null;
  readonly contentFingerprint: string | null;
  readonly editFingerprint: string;
  readonly media: ParsedMediaMetadata | null;
  readonly mediaGroupId: string | null;
  readonly sourcePublishedAt: Date;
  readonly sourceEditedAt: Date | null;
  readonly payloadJson: Prisma.InputJsonValue;
}

export type ChannelPostParseResult =
  | { readonly ok: true; readonly post: ParsedChannelPost }
  | {
      readonly ok: false;
      readonly reason:
        'NOT_A_CHANNEL_POST_UPDATE' | 'INVALID_CHAT_TYPE' | 'SERVICE_MESSAGE_IGNORED';
      readonly telegramUpdateId: TelegramId;
      readonly telegramChannelId?: TelegramId;
      readonly telegramMessageId?: TelegramId;
    };

function isChannelOrGroupServiceMessage(message: Message): boolean {
  return (
    'new_chat_title' in message ||
    'new_chat_photo' in message ||
    'delete_chat_photo' in message ||
    'pinned_message' in message ||
    'message_auto_delete_timer_changed' in message ||
    'video_chat_scheduled' in message ||
    'video_chat_started' in message ||
    'video_chat_ended' in message ||
    'video_chat_participants_invited' in message ||
    'new_chat_members' in message ||
    'left_chat_member' in message ||
    'group_chat_created' in message ||
    'supergroup_chat_created' in message ||
    'channel_chat_created' in message ||
    'migrate_to_chat_id' in message ||
    'migrate_from_chat_id' in message ||
    'forum_topic_created' in message ||
    'forum_topic_edited' in message ||
    'forum_topic_closed' in message ||
    'forum_topic_reopened' in message
  );
}

function isGroupBotCommandMessage(message: Message): boolean {
  if (!('entities' in message) || !Array.isArray(message.entities)) {
    return false;
  }
  return message.entities.some((entity) => entity.type === 'bot_command' && entity.offset === 0);
}

function serializeEntities(entities?: readonly MessageEntity[]): Prisma.InputJsonValue[] {
  if (!entities || entities.length === 0) {
    return [];
  }

  return entities.map((entity) => {
    const base: Record<string, Prisma.InputJsonValue> = {
      type: entity.type,
      offset: entity.offset,
      length: entity.length,
    };

    if ('url' in entity && typeof entity.url === 'string') {
      base['url'] = entity.url;
    }
    if ('language' in entity && typeof entity.language === 'string') {
      base['language'] = entity.language;
    }
    if ('custom_emoji_id' in entity && typeof entity.custom_emoji_id === 'string') {
      base['customEmojiId'] = entity.custom_emoji_id;
    }

    return base;
  });
}

function extractMessageTypeAndMedia(message: Message): {
  readonly messageType: IncomingMessageType;
  readonly media: ParsedMediaMetadata | null;
} {
  if ('photo' in message && Array.isArray(message.photo) && message.photo.length > 0) {
    // Telegram returns photo sizes ordered smallest -> largest; retain highest resolution file_id.
    const largest = message.photo[message.photo.length - 1];
    if (largest) {
      return {
        messageType: IncomingMessageType.PHOTO,
        media: {
          kind: 'photo',
          fileId: largest.file_id,
          fileUniqueId: largest.file_unique_id,
          width: largest.width,
          height: largest.height,
          ...(largest.file_size !== undefined ? { fileSize: largest.file_size } : {}),
        },
      };
    }
  }

  if ('video' in message) {
    const video = message.video;
    return {
      messageType: IncomingMessageType.VIDEO,
      media: {
        kind: 'video',
        fileId: video.file_id,
        fileUniqueId: video.file_unique_id,
        width: video.width,
        height: video.height,
        duration: video.duration,
        supportsStreaming: true,
        ...(video.mime_type !== undefined ? { mimeType: video.mime_type } : {}),
        ...(video.file_name !== undefined ? { fileName: video.file_name } : {}),
        ...(video.file_size !== undefined ? { fileSize: video.file_size } : {}),
      },
    };
  }

  if ('animation' in message) {
    const animation = message.animation;
    return {
      messageType: IncomingMessageType.ANIMATION,
      media: {
        kind: 'animation',
        fileId: animation.file_id,
        fileUniqueId: animation.file_unique_id,
        width: animation.width,
        height: animation.height,
        duration: animation.duration,
        ...(animation.mime_type !== undefined ? { mimeType: animation.mime_type } : {}),
        ...(animation.file_name !== undefined ? { fileName: animation.file_name } : {}),
        ...(animation.file_size !== undefined ? { fileSize: animation.file_size } : {}),
      },
    };
  }

  if ('document' in message) {
    const document = message.document;
    return {
      messageType: IncomingMessageType.DOCUMENT,
      media: {
        kind: 'document',
        fileId: document.file_id,
        fileUniqueId: document.file_unique_id,
        ...(document.mime_type !== undefined ? { mimeType: document.mime_type } : {}),
        ...(document.file_name !== undefined ? { fileName: document.file_name } : {}),
        ...(document.file_size !== undefined ? { fileSize: document.file_size } : {}),
      },
    };
  }

  if ('audio' in message) {
    const audio = message.audio;
    return {
      messageType: IncomingMessageType.AUDIO,
      media: {
        kind: 'audio',
        fileId: audio.file_id,
        fileUniqueId: audio.file_unique_id,
        duration: audio.duration,
        ...(audio.mime_type !== undefined ? { mimeType: audio.mime_type } : {}),
        ...(audio.file_name !== undefined ? { fileName: audio.file_name } : {}),
        ...(audio.file_size !== undefined ? { fileSize: audio.file_size } : {}),
        ...(audio.title !== undefined ? { title: audio.title } : {}),
        ...(audio.performer !== undefined ? { performer: audio.performer } : {}),
      },
    };
  }

  if ('voice' in message) {
    const voice = message.voice;
    return {
      messageType: IncomingMessageType.VOICE,
      media: {
        kind: 'voice',
        fileId: voice.file_id,
        fileUniqueId: voice.file_unique_id,
        duration: voice.duration,
        ...(voice.mime_type !== undefined ? { mimeType: voice.mime_type } : {}),
        ...(voice.file_size !== undefined ? { fileSize: voice.file_size } : {}),
      },
    };
  }

  if ('video_note' in message) {
    const videoNote = message.video_note;
    return {
      messageType: IncomingMessageType.VIDEO_NOTE,
      media: {
        kind: 'video_note',
        fileId: videoNote.file_id,
        fileUniqueId: videoNote.file_unique_id,
        length: videoNote.length,
        duration: videoNote.duration,
        ...(videoNote.file_size !== undefined ? { fileSize: videoNote.file_size } : {}),
      },
    };
  }

  if ('sticker' in message) {
    const sticker = message.sticker;
    return {
      messageType: IncomingMessageType.STICKER,
      media: {
        kind: 'sticker',
        fileId: sticker.file_id,
        fileUniqueId: sticker.file_unique_id,
        width: sticker.width,
        height: sticker.height,
        isAnimated: sticker.is_animated,
        isVideo: sticker.is_video,
        ...(sticker.emoji !== undefined ? { emoji: sticker.emoji } : {}),
        ...(sticker.set_name !== undefined ? { setName: sticker.set_name } : {}),
        ...(sticker.file_size !== undefined ? { fileSize: sticker.file_size } : {}),
      },
    };
  }

  if ('text' in message && typeof message.text === 'string') {
    return {
      messageType: IncomingMessageType.TEXT,
      media: null,
    };
  }

  return {
    messageType: IncomingMessageType.OTHER,
    media: null,
  };
}

function toJsonMedia(media: ParsedMediaMetadata | null): Prisma.InputJsonValue | null {
  if (!media) {
    return null;
  }

  const record: Record<string, Prisma.InputJsonValue> = {
    kind: media.kind,
    fileId: media.fileId,
    fileUniqueId: media.fileUniqueId,
  };

  if (media.mimeType !== undefined) record['mimeType'] = media.mimeType;
  if (media.fileName !== undefined) record['fileName'] = media.fileName;
  if (media.fileSize !== undefined) record['fileSize'] = media.fileSize;
  if (media.width !== undefined) record['width'] = media.width;
  if (media.height !== undefined) record['height'] = media.height;
  if (media.length !== undefined) record['length'] = media.length;
  if (media.duration !== undefined) record['duration'] = media.duration;
  if (media.title !== undefined) record['title'] = media.title;
  if (media.performer !== undefined) record['performer'] = media.performer;
  if (media.supportsStreaming !== undefined) record['supportsStreaming'] = media.supportsStreaming;
  if (media.emoji !== undefined) record['emoji'] = media.emoji;
  if (media.setName !== undefined) record['setName'] = media.setName;
  if (media.isAnimated !== undefined) record['isAnimated'] = media.isAnimated;
  if (media.isVideo !== undefined) record['isVideo'] = media.isVideo;

  return record;
}

export function computeSourceEditFingerprint(params: {
  readonly messageType: IncomingMessageType;
  readonly textContent: string | null;
  readonly captionContent: string | null;
  readonly entities: readonly Prisma.InputJsonValue[];
  readonly captionEntities: readonly Prisma.InputJsonValue[];
  readonly media: ParsedMediaMetadata | null;
  readonly hasMediaSpoiler: boolean;
  readonly showCaptionAboveMedia: boolean;
}): string {
  const canonical = JSON.stringify({
    messageType: params.messageType,
    text: params.textContent ?? '',
    caption: params.captionContent ?? '',
    entities: params.entities,
    captionEntities: params.captionEntities,
    mediaKind: params.media?.kind ?? null,
    mediaFileUniqueId: params.media?.fileUniqueId ?? null,
    mediaFileId: params.media?.fileId ?? null,
    hasMediaSpoiler: params.hasMediaSpoiler,
    showCaptionAboveMedia: params.showCaptionAboveMedia,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function parseChannelPostUpdate(update: Update): ChannelPostParseResult {
  const telegramUpdateId = String(update.update_id);

  let updateKind: ChannelUpdateKind;
  let post: Message;
  let isGroupUpdate = false;

  if ('channel_post' in update) {
    updateKind = 'channel_post';
    post = update.channel_post;
  } else if ('edited_channel_post' in update) {
    updateKind = 'edited_channel_post';
    post = update.edited_channel_post;
  } else if ('message' in update) {
    if (update.message.chat.type !== 'group' && update.message.chat.type !== 'supergroup') {
      return {
        ok: false,
        reason: 'NOT_A_CHANNEL_POST_UPDATE',
        telegramUpdateId,
      };
    }
    updateKind = 'message';
    post = update.message;
    isGroupUpdate = true;
  } else if ('edited_message' in update) {
    if (
      update.edited_message.chat.type !== 'group' &&
      update.edited_message.chat.type !== 'supergroup'
    ) {
      return {
        ok: false,
        reason: 'NOT_A_CHANNEL_POST_UPDATE',
        telegramUpdateId,
      };
    }
    updateKind = 'edited_message';
    post = update.edited_message;
    isGroupUpdate = true;
  } else {
    return {
      ok: false,
      reason: 'NOT_A_CHANNEL_POST_UPDATE',
      telegramUpdateId,
    };
  }

  const telegramChannelId = String(post.chat.id);
  const telegramMessageId = String(post.message_id);

  if (!isGroupUpdate && post.chat.type !== 'channel') {
    return {
      ok: false,
      reason: 'INVALID_CHAT_TYPE',
      telegramUpdateId,
      telegramChannelId,
      telegramMessageId,
    };
  }

  if (isChannelOrGroupServiceMessage(post) || (isGroupUpdate && isGroupBotCommandMessage(post))) {
    return {
      ok: false,
      reason: 'SERVICE_MESSAGE_IGNORED',
      telegramUpdateId,
      telegramChannelId,
      telegramMessageId,
    };
  }

  const { messageType, media } = extractMessageTypeAndMedia(post);
  const textContent = 'text' in post && typeof post.text === 'string' ? post.text : null;
  const captionContent =
    'caption' in post && typeof post.caption === 'string' ? post.caption : null;
  const translatableContent = textContent ?? captionContent;
  const contentFingerprint =
    translatableContent && translatableContent.trim().length > 0
      ? computeContentFingerprint(translatableContent)
      : null;

  const mediaGroupId =
    'media_group_id' in post && typeof post.media_group_id === 'string'
      ? post.media_group_id
      : null;

  const sourcePublishedAt = new Date(post.date * 1000);
  const sourceEditedAt =
    'edit_date' in post && typeof post.edit_date === 'number'
      ? new Date(post.edit_date * 1000)
      : null;

  const textEntities =
    'entities' in post && Array.isArray(post.entities) ? serializeEntities(post.entities) : [];
  const captionEntities =
    'caption_entities' in post && Array.isArray(post.caption_entities)
      ? serializeEntities(post.caption_entities)
      : [];

  const hasMediaSpoiler =
    'has_media_spoiler' in post && typeof post.has_media_spoiler === 'boolean'
      ? post.has_media_spoiler
      : false;
  const showCaptionAboveMedia =
    'show_caption_above_media' in post && typeof post.show_caption_above_media === 'boolean'
      ? post.show_caption_above_media
      : false;
  const hasProtectedContent =
    'has_protected_content' in post && typeof post.has_protected_content === 'boolean'
      ? post.has_protected_content
      : false;
  const authorSignature =
    'author_signature' in post && typeof post.author_signature === 'string'
      ? post.author_signature
      : null;

  const channelTitle =
    'title' in post.chat && typeof post.chat.title === 'string' ? post.chat.title : null;
  const channelUsername =
    'username' in post.chat && typeof post.chat.username === 'string' ? post.chat.username : null;

  const editFingerprint = computeSourceEditFingerprint({
    messageType,
    textContent,
    captionContent,
    entities: textEntities,
    captionEntities,
    media,
    hasMediaSpoiler,
    showCaptionAboveMedia,
  });

  const isEdited = updateKind === 'edited_channel_post' || updateKind === 'edited_message';

  const payloadJson: Prisma.InputJsonValue = {
    updateKind,
    isEdited,
    sourcePublishedAtIso: sourcePublishedAt.toISOString(),
    sourceEditedAtIso: sourceEditedAt ? sourceEditedAt.toISOString() : null,
    editFingerprint,
    entities: textEntities,
    captionEntities,
    media: toJsonMedia(media),
    hasMediaSpoiler,
    showCaptionAboveMedia,
    hasProtectedContent,
    authorSignature,
  };

  return {
    ok: true,
    post: {
      updateKind,
      isEdited,
      telegramUpdateId,
      telegramChannelId,
      telegramMessageId,
      channelTitle,
      channelUsername,
      messageType,
      textContent,
      captionContent,
      contentFingerprint,
      editFingerprint,
      media,
      mediaGroupId,
      sourcePublishedAt,
      sourceEditedAt,
      payloadJson,
    },
  };
}
