import type { Logger } from 'pino';
import type { Telegram } from 'telegraf';
import type {
  InputMediaAnimation,
  InputMediaAudio,
  InputMediaDocument,
  InputMediaPhoto,
  InputMediaVideo,
} from 'telegraf/types';
import type { EditFailureFallbackPolicy } from '../config/env.js';
import {
  IncomingMessageType,
  type DeliveryEditSync,
  type Destination,
  type IncomingMessage,
  type MessageSyncMapping,
  type Translation,
} from '../generated/prisma/client.js';
import type { DeliveryStageExecutor } from '../services/distribution/pipeline-stages.service.js';
import type { TelegramId } from '../types/index.js';
import {
  TelegramAmbiguousTimeoutError,
  TelegramEditNotAllowedError,
  TelegramEditUnsupportedError,
  TelegramInvalidContentError,
  TelegramMessageNotModifiedError,
  classifyTelegramDeliveryError,
} from './delivery-errors.js';
import { getAlbumCompatibilityFamily } from './media-album.planner.js';
import {
  TELEGRAM_MAX_CAPTION_LENGTH,
  TELEGRAM_MAX_MESSAGE_LENGTH,
  extractIncomingPayloadMetadata,
  prepareFormattedTelegramTextParts,
  type StoredMediaDescriptor,
  type StoredMediaKind,
} from './telegram-formatter.js';

export type TelegramEditOperation =
  | 'editMessageText'
  | 'editMessageCaption'
  | 'editMessageMedia'
  | 'sendNewAfterPriorFailure'
  | 'fallbackNotice'
  | 'fallbackDeleteAndResend'
  | 'unsupported';

export interface EditSyncExecutionRequest {
  readonly editSync: DeliveryEditSync;
  readonly mapping: MessageSyncMapping;
  readonly incomingMessage: IncomingMessage;
  readonly destination: Destination;
  readonly translation: Translation | null;
  readonly preserveFormatting: boolean;
  readonly fallbackPolicy: EditFailureFallbackPolicy;
  readonly deleteResendMaxAgeHours: number;
}

export interface EditSyncExecutionResponse {
  readonly status: 'synced' | 'unchanged' | 'fallback_applied';
  readonly operation: TelegramEditOperation;
  readonly destinationMessageId: TelegramId;
  readonly updatedOverflowMessageIds?: readonly TelegramId[];
  readonly updatedMessageType?: IncomingMessageType;
  readonly updatedMediaFileUniqueId?: string | null;
  readonly note?: string;
}

export interface EditSyncStageExecutor {
  syncEdit(request: EditSyncExecutionRequest): Promise<EditSyncExecutionResponse>;
}

export interface CreateTelegramEditSynchronizerOptions {
  readonly telegram: Telegram;
  readonly deliveryExecutor: DeliveryStageExecutor;
  readonly getBotId?: () => string | undefined;
  readonly logger: Logger;
  readonly sendTimeoutMs?: number;
}

const DEFAULT_EDIT_TIMEOUT_MS = 15_000;
const MS_PER_HOUR = 60 * 60 * 1_000;

async function withEditTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            new TelegramAmbiguousTimeoutError(
              `${label} timed out after ${timeoutMs}ms while awaiting Telegram response`,
            ),
          );
        }, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function parseOverflowMessageIds(raw: unknown): TelegramId[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((item): item is string => typeof item === 'string' && /^\d+$/.test(item));
}

function isEditableMediaKind(
  kind: StoredMediaKind,
): kind is 'photo' | 'video' | 'document' | 'audio' | 'animation' {
  return (
    kind === 'photo' ||
    kind === 'video' ||
    kind === 'document' ||
    kind === 'audio' ||
    kind === 'animation'
  );
}

function isCaptionEditableMessageType(type: IncomingMessageType): boolean {
  return (
    type === IncomingMessageType.PHOTO ||
    type === IncomingMessageType.VIDEO ||
    type === IncomingMessageType.DOCUMENT ||
    type === IncomingMessageType.AUDIO ||
    type === IncomingMessageType.ANIMATION ||
    type === IncomingMessageType.VOICE
  );
}

function incomingTypeToMediaKind(type: IncomingMessageType): StoredMediaKind | null {
  switch (type) {
    case IncomingMessageType.PHOTO:
      return 'photo';
    case IncomingMessageType.VIDEO:
      return 'video';
    case IncomingMessageType.DOCUMENT:
      return 'document';
    case IncomingMessageType.AUDIO:
      return 'audio';
    case IncomingMessageType.ANIMATION:
      return 'animation';
    case IncomingMessageType.VOICE:
      return 'voice';
    case IncomingMessageType.VIDEO_NOTE:
      return 'video_note';
    case IncomingMessageType.STICKER:
      return 'sticker';
    default:
      return null;
  }
}

type EditableInputMedia =
  InputMediaPhoto | InputMediaVideo | InputMediaDocument | InputMediaAudio | InputMediaAnimation;

function buildEditableInputMedia(params: {
  readonly media: StoredMediaDescriptor;
  readonly captionHtml?: string;
  readonly hasSpoiler: boolean;
  readonly showCaptionAboveMedia: boolean;
}): EditableInputMedia {
  const { media, captionHtml, hasSpoiler, showCaptionAboveMedia } = params;
  const captionFields =
    captionHtml !== undefined ? { caption: captionHtml, parse_mode: 'HTML' as const } : {};

  switch (media.kind) {
    case 'photo':
      return {
        type: 'photo',
        media: media.fileId,
        ...captionFields,
        ...(hasSpoiler ? { has_spoiler: true } : {}),
        ...(showCaptionAboveMedia ? { show_caption_above_media: true } : {}),
      };
    case 'video':
      return {
        type: 'video',
        media: media.fileId,
        ...captionFields,
        ...(hasSpoiler ? { has_spoiler: true } : {}),
        ...(showCaptionAboveMedia ? { show_caption_above_media: true } : {}),
        ...(media.width !== undefined ? { width: media.width } : {}),
        ...(media.height !== undefined ? { height: media.height } : {}),
        ...(media.duration !== undefined ? { duration: media.duration } : {}),
        ...(media.supportsStreaming !== undefined
          ? { supports_streaming: media.supportsStreaming }
          : {}),
      };
    case 'animation':
      return {
        type: 'animation',
        media: media.fileId,
        ...captionFields,
        ...(hasSpoiler ? { has_spoiler: true } : {}),
        ...(showCaptionAboveMedia ? { show_caption_above_media: true } : {}),
        ...(media.width !== undefined ? { width: media.width } : {}),
        ...(media.height !== undefined ? { height: media.height } : {}),
        ...(media.duration !== undefined ? { duration: media.duration } : {}),
      };
    case 'document':
      return {
        type: 'document',
        media: media.fileId,
        ...captionFields,
      };
    case 'audio':
      return {
        type: 'audio',
        media: media.fileId,
        ...captionFields,
        ...(media.duration !== undefined ? { duration: media.duration } : {}),
        ...(media.title !== undefined ? { title: media.title } : {}),
        ...(media.performer !== undefined ? { performer: media.performer } : {}),
      };
    default:
      throw new TelegramEditUnsupportedError(
        `Telegram editMessageMedia does not support media kind "${media.kind}"`,
      );
  }
}

/**
 * Real Telegram Bot API edit synchronization executor.
 *
 * Enforces every Telegram Bot API edit constraint honestly:
 * - Text posts (`TEXT` -> `TEXT`): `editMessageText` (+ updating/chaining continuation parts > 4,096 chars).
 * - Media captions (`PHOTO|VIDEO|DOCUMENT|AUDIO|ANIMATION|VOICE` with unchanged media): `editMessageCaption`
 *   (+ editing/chaining overflow reply messages > 1,024 chars without silent truncation).
 * - Media replacements (`PHOTO|VIDEO|DOCUMENT|AUDIO|ANIMATION` with changed media): `editMessageMedia`,
 *   enforcing same-bot `file_id` scope and Telegram's album family compatibility rule.
 * - Explicitly rejects unsupported types/transitions (`STICKER`, `VIDEO_NOTE`, `VOICE` audio swap,
 *   `TEXT` <-> media conversion, incompatible album media swap) with `TelegramEditUnsupportedError`.
 * - Treats Telegram's `400 Bad Request: message is not modified` idempotently as `unchanged`.
 * - Applies explicit opt-in fallback policies (`record_only` [default], `send_correction_reply`,
 *   or strictly safeguarded `delete_and_resend`) ONLY on uneditable-message errors—never on 403/429/5xx.
 */
export function createTelegramEditSynchronizer(
  options: CreateTelegramEditSynchronizerOptions,
): EditSyncStageExecutor {
  const { telegram, deliveryExecutor, getBotId, logger } = options;
  const sendTimeoutMs = Math.max(1_000, options.sendTimeoutMs ?? DEFAULT_EDIT_TIMEOUT_MS);

  const attemptFallbackIfConfigured = async (params: {
    readonly request: EditSyncExecutionRequest;
    readonly error: TelegramEditNotAllowedError | TelegramEditUnsupportedError;
    readonly effectiveText: string;
    readonly isUnchangedSource: boolean;
    readonly sourceEntities: ReturnType<typeof extractIncomingPayloadMetadata>['entities'];
    readonly captionEntities: ReturnType<typeof extractIncomingPayloadMetadata>['captionEntities'];
  }): Promise<EditSyncExecutionResponse | null> => {
    const { request, error, effectiveText, isUnchangedSource, sourceEntities, captionEntities } =
      params;
    const {
      mapping,
      incomingMessage,
      destination,
      translation,
      preserveFormatting,
      fallbackPolicy,
    } = request;
    const chatId = destination.telegramChannelId;

    if (fallbackPolicy === 'record_only') {
      return null;
    }

    if (fallbackPolicy === 'send_correction_reply') {
      if (error instanceof TelegramEditNotAllowedError && error.messageMissing) {
        return null;
      }
      if (effectiveText.trim().length === 0) {
        return null;
      }

      const prepared = prepareFormattedTelegramTextParts({
        rawText: effectiveText,
        isUnchangedSource,
        sourceEntities:
          incomingMessage.messageType === IncomingMessageType.TEXT
            ? sourceEntities
            : captionEntities,
        preserveFormatting,
        maxRenderedLength: TELEGRAM_MAX_MESSAGE_LENGTH,
      });
      const noticeBody = prepared.parts[0];
      if (!noticeBody) {
        return null;
      }

      const sentReply = await withEditTimeout(
        telegram.sendMessage(chatId, noticeBody, {
          parse_mode: 'HTML',
          reply_parameters: { message_id: Number(mapping.destinationTelegramMessageId) },
        }),
        sendTimeoutMs,
        'sendMessage(edit-correction-reply)',
      );

      logger.info(
        {
          component: 'telegram-edit-synchronizer',
          editSyncId: request.editSync.id,
          destinationChannelId: chatId,
          originalDestinationMessageId: mapping.destinationTelegramMessageId,
          correctionReplyMessageId: String(sentReply.message_id),
        },
        'Applied send_correction_reply fallback after uneditable message error',
      );

      return {
        status: 'fallback_applied',
        operation: 'fallbackNotice',
        destinationMessageId: String(sentReply.message_id),
        note: `Fallback correction reply sent (${error.code})`,
      };
    }

    // Explicit `delete_and_resend` policy with strict safety guards:
    // 1. Never delete & resend a single item of a multi-item media album (breaks album layout).
    // 2. Enforce Telegram's 48h `deleteMessage` age window.
    // 3. Delete original message(s) FIRST; abort if deletion fails so duplicate messages are never created.
    if (mapping.destinationMediaGroupId !== null) {
      logger.warn(
        {
          component: 'telegram-edit-synchronizer',
          editSyncId: request.editSync.id,
          destinationMediaGroupId: mapping.destinationMediaGroupId,
        },
        'Refused delete_and_resend fallback for media group item to protect album integrity',
      );
      return null;
    }

    const messageAgeMs = Math.max(0, Date.now() - mapping.deliveredAt.getTime());
    const maxAgeMs = Math.min(48, Math.max(1, request.deleteResendMaxAgeHours)) * MS_PER_HOUR;
    if (messageAgeMs > maxAgeMs) {
      logger.warn(
        {
          component: 'telegram-edit-synchronizer',
          editSyncId: request.editSync.id,
          messageAgeHours: Number((messageAgeMs / MS_PER_HOUR).toFixed(2)),
          maxAgeHours: request.deleteResendMaxAgeHours,
        },
        'Refused delete_and_resend fallback because message exceeds configured age safeguard',
      );
      return null;
    }

    const idsToDelete: TelegramId[] = [
      mapping.destinationTelegramMessageId,
      ...parseOverflowMessageIds(mapping.destinationOverflowMessageIds),
    ];

    for (const msgId of idsToDelete) {
      try {
        await withEditTimeout(
          telegram.deleteMessage(chatId, Number(msgId)),
          sendTimeoutMs,
          'deleteMessage(edit-fallback)',
        );
      } catch (deleteError) {
        const classifiedDelete = classifyTelegramDeliveryError(deleteError);
        const alreadyGone =
          classifiedDelete.message.toLowerCase().includes('message to delete not found') ||
          classifiedDelete.message.toLowerCase().includes('message_id_invalid');
        if (!alreadyGone) {
          logger.warn(
            {
              component: 'telegram-edit-synchronizer',
              editSyncId: request.editSync.id,
              destinationChannelId: chatId,
              msgId,
              errorCode: classifiedDelete.code,
            },
            'Aborted delete_and_resend fallback because deleteMessage failed (preventing duplicate post)',
          );
          return null;
        }
      }
    }

    const freshDelivery = await deliveryExecutor.deliver({
      delivery: {
        id: mapping.deliveryId,
        userId: mapping.userId,
        incomingMessageId: incomingMessage.id,
        incomingMediaGroupId: incomingMessage.incomingMediaGroupId,
        destinationId: destination.id,
        translationId: translation?.id ?? null,
        idempotencyKey: null,
        telegramDestinationMessageId: null,
        telegramDestinationMessageIds: null,
        destinationMediaGroupId: null,
        status: 'DELIVERING',
        attemptCount: request.editSync.attemptCount,
        attemptToken: null,
        claimedAt: new Date(),
        externalSendStartedAt: new Date(),
        externalSendCompletedAt: null,
        reconciliationNote: null,
        lastError: null,
        exemptAtDelivery: false,
        queueWaitMs: null,
        translationDurationMs: null,
        deliveryDurationMs: null,
        totalLatencyMs: null,
        deliveredAt: null,
        createdAt: mapping.deliveredAt,
        updatedAt: new Date(),
      },
      incomingMessage,
      destination,
      translation,
      attemptToken: `edit-fallback:${request.editSync.id}`,
      preserveFormatting,
    });

    const newAllIds = freshDelivery.telegramDestinationMessageIds ?? [
      freshDelivery.telegramDestinationMessageId,
    ];
    const newMetadata = extractIncomingPayloadMetadata(incomingMessage.payloadJson);

    logger.info(
      {
        component: 'telegram-edit-synchronizer',
        editSyncId: request.editSync.id,
        destinationChannelId: chatId,
        replacedDestinationMessageId: mapping.destinationTelegramMessageId,
        newDestinationMessageId: freshDelivery.telegramDestinationMessageId,
      },
      'Applied safeguarded delete_and_resend fallback after uneditable message error',
    );

    return {
      status: 'fallback_applied',
      operation: 'fallbackDeleteAndResend',
      destinationMessageId: freshDelivery.telegramDestinationMessageId,
      updatedOverflowMessageIds: newAllIds.slice(1),
      updatedMessageType: incomingMessage.messageType,
      updatedMediaFileUniqueId: newMetadata.media?.fileUniqueId ?? null,
      note: `Deleted uneditable message ${mapping.destinationTelegramMessageId} and resent as ${freshDelivery.telegramDestinationMessageId}`,
    };
  };

  return {
    async syncEdit(request: EditSyncExecutionRequest): Promise<EditSyncExecutionResponse> {
      const { mapping, incomingMessage, destination, translation, preserveFormatting } = request;
      const chatId = destination.telegramChannelId;
      const destMsgIdNum = Number(mapping.destinationTelegramMessageId);
      const existingOverflowIds = parseOverflowMessageIds(mapping.destinationOverflowMessageIds);
      const metadata = extractIncomingPayloadMetadata(incomingMessage.payloadJson);

      const sourceRawText = incomingMessage.textContent ?? incomingMessage.captionContent ?? '';
      const effectiveText = translation?.translatedContent ?? sourceRawText;
      const isUnchangedSource =
        Boolean(translation?.sameLanguageBypass) || effectiveText === sourceRawText;

      const executeInPlaceEdit = async (): Promise<EditSyncExecutionResponse> => {
        // 1. Unsupported original/new types
        if (
          mapping.originalMessageType === IncomingMessageType.STICKER ||
          mapping.originalMessageType === IncomingMessageType.VIDEO_NOTE ||
          mapping.originalMessageType === IncomingMessageType.OTHER ||
          incomingMessage.messageType === IncomingMessageType.STICKER ||
          incomingMessage.messageType === IncomingMessageType.VIDEO_NOTE ||
          incomingMessage.messageType === IncomingMessageType.OTHER
        ) {
          throw new TelegramEditUnsupportedError(
            `Telegram Bot API does not support editing ${mapping.originalMessageType} -> ${incomingMessage.messageType} messages`,
          );
        }

        // 2. Text -> Text edit via editMessageText
        if (
          mapping.originalMessageType === IncomingMessageType.TEXT &&
          incomingMessage.messageType === IncomingMessageType.TEXT
        ) {
          if (effectiveText.trim().length === 0) {
            throw new TelegramInvalidContentError(
              `Cannot edit TEXT post ${incomingMessage.id}: edited content is empty`,
            );
          }

          const prepared = prepareFormattedTelegramTextParts({
            rawText: effectiveText,
            isUnchangedSource,
            sourceEntities: metadata.entities,
            preserveFormatting,
            maxRenderedLength: TELEGRAM_MAX_MESSAGE_LENGTH,
          });
          const firstPart = prepared.parts[0];
          if (!firstPart) {
            throw new TelegramInvalidContentError(
              `Cannot edit TEXT post ${incomingMessage.id}: formatted text is empty`,
            );
          }

          let anyModified = false;
          try {
            await withEditTimeout(
              telegram.editMessageText(chatId, destMsgIdNum, undefined, firstPart, {
                parse_mode: 'HTML',
              }),
              sendTimeoutMs,
              'editMessageText',
            );
            anyModified = true;
          } catch (err) {
            const classified = classifyTelegramDeliveryError(err);
            if (!(classified instanceof TelegramMessageNotModifiedError)) {
              throw classified;
            }
          }

          const updatedOverflowIds = [...existingOverflowIds];
          for (let i = 1; i < prepared.parts.length; i += 1) {
            const part = prepared.parts[i];
            if (!part) continue;
            const existingPartId = updatedOverflowIds[i - 1];
            if (existingPartId) {
              try {
                await withEditTimeout(
                  telegram.editMessageText(chatId, Number(existingPartId), undefined, part, {
                    parse_mode: 'HTML',
                  }),
                  sendTimeoutMs,
                  `editMessageText(part-${i + 1})`,
                );
                anyModified = true;
              } catch (err) {
                const classified = classifyTelegramDeliveryError(err);
                if (!(classified instanceof TelegramMessageNotModifiedError)) {
                  throw classified;
                }
              }
            } else {
              const appended = await withEditTimeout(
                telegram.sendMessage(chatId, part, {
                  parse_mode: 'HTML',
                  reply_parameters: { message_id: destMsgIdNum },
                }),
                sendTimeoutMs,
                `sendMessage(edit-part-${i + 1})`,
              );
              updatedOverflowIds.push(String(appended.message_id));
              anyModified = true;
            }
          }

          return {
            status: anyModified ? 'synced' : 'unchanged',
            operation: 'editMessageText',
            destinationMessageId: mapping.destinationTelegramMessageId,
            updatedOverflowMessageIds: updatedOverflowIds,
            updatedMessageType: IncomingMessageType.TEXT,
            updatedMediaFileUniqueId: null,
          };
        }

        // 3. TEXT <-> Media conversion is NOT supported by Telegram Bot API
        if (
          mapping.originalMessageType === IncomingMessageType.TEXT ||
          incomingMessage.messageType === IncomingMessageType.TEXT
        ) {
          throw new TelegramEditUnsupportedError(
            `Telegram Bot API cannot convert between TEXT and ${incomingMessage.messageType === IncomingMessageType.TEXT ? mapping.originalMessageType : incomingMessage.messageType} in place`,
          );
        }

        // 4. Media post edit: determine caption-only vs. media replacement
        const newMedia = metadata.media;
        if (!newMedia) {
          throw new TelegramInvalidContentError(
            `Cannot synchronize media edit for message ${incomingMessage.id}: missing media descriptor`,
          );
        }

        const currentBotId = getBotId?.();
        if (metadata.receivedByBotId && currentBotId && metadata.receivedByBotId !== currentBotId) {
          throw new TelegramInvalidContentError(
            `Edited media file_id for message ${incomingMessage.id} belongs to bot ${metadata.receivedByBotId} and cannot be used by bot ${currentBotId}`,
          );
        }

        const mediaChanged =
          mapping.originalMessageType !== incomingMessage.messageType ||
          (mapping.lastSyncedMediaFileUniqueId !== null &&
            mapping.lastSyncedMediaFileUniqueId !== newMedia.fileUniqueId);

        let inlineCaptionHtml: string | undefined;
        let overflowCaptionParts: readonly string[] = [];

        if (effectiveText.trim().length > 0) {
          const singleCheck = prepareFormattedTelegramTextParts({
            rawText: effectiveText,
            isUnchangedSource,
            sourceEntities: metadata.captionEntities,
            preserveFormatting,
            maxRenderedLength: TELEGRAM_MAX_CAPTION_LENGTH,
          });
          if (singleCheck.parts.length === 1 && singleCheck.parts[0]) {
            inlineCaptionHtml = singleCheck.parts[0];
          } else {
            overflowCaptionParts = prepareFormattedTelegramTextParts({
              rawText: effectiveText,
              isUnchangedSource,
              sourceEntities: metadata.captionEntities,
              preserveFormatting,
              maxRenderedLength: TELEGRAM_MAX_MESSAGE_LENGTH,
            }).parts;
          }
        }

        // 4a. Caption-only edit (media unchanged) -> editMessageCaption
        if (!mediaChanged) {
          if (!isCaptionEditableMessageType(mapping.originalMessageType)) {
            throw new TelegramEditUnsupportedError(
              `Telegram Bot API does not support editing captions on ${mapping.originalMessageType}`,
            );
          }

          let anyModified = false;
          const captionToSend = overflowCaptionParts.length > 0 ? '' : (inlineCaptionHtml ?? '');

          try {
            await withEditTimeout(
              telegram.editMessageCaption(chatId, destMsgIdNum, undefined, captionToSend, {
                ...(captionToSend.length > 0 ? { parse_mode: 'HTML' as const } : {}),
                ...(metadata.showCaptionAboveMedia ? { show_caption_above_media: true } : {}),
              }),
              sendTimeoutMs,
              'editMessageCaption',
            );
            anyModified = true;
          } catch (err) {
            const classified = classifyTelegramDeliveryError(err);
            if (!(classified instanceof TelegramMessageNotModifiedError)) {
              throw classified;
            }
          }

          const updatedOverflowIds = [...existingOverflowIds];
          for (let i = 0; i < overflowCaptionParts.length; i += 1) {
            const part = overflowCaptionParts[i];
            if (!part) continue;
            const existingReplyId = updatedOverflowIds[i];
            if (existingReplyId) {
              try {
                await withEditTimeout(
                  telegram.editMessageText(chatId, Number(existingReplyId), undefined, part, {
                    parse_mode: 'HTML',
                  }),
                  sendTimeoutMs,
                  `editMessageText(overflow-caption-${i + 1})`,
                );
                anyModified = true;
              } catch (err) {
                const classified = classifyTelegramDeliveryError(err);
                if (!(classified instanceof TelegramMessageNotModifiedError)) {
                  throw classified;
                }
              }
            } else {
              const sentReply = await withEditTimeout(
                telegram.sendMessage(chatId, part, {
                  parse_mode: 'HTML',
                  reply_parameters: { message_id: destMsgIdNum },
                }),
                sendTimeoutMs,
                `sendMessage(edit-overflow-caption-${i + 1})`,
              );
              updatedOverflowIds.push(String(sentReply.message_id));
              anyModified = true;
            }
          }

          return {
            status: anyModified ? 'synced' : 'unchanged',
            operation: 'editMessageCaption',
            destinationMessageId: mapping.destinationTelegramMessageId,
            updatedOverflowMessageIds: updatedOverflowIds,
            updatedMessageType: mapping.originalMessageType,
            updatedMediaFileUniqueId: newMedia.fileUniqueId,
          };
        }

        // 4b. Media replacement edit -> editMessageMedia
        if (!isEditableMediaKind(newMedia.kind)) {
          throw new TelegramEditUnsupportedError(
            `Telegram Bot API editMessageMedia cannot replace media with "${newMedia.kind}"`,
          );
        }

        if (mapping.originalMessageType === IncomingMessageType.VOICE) {
          throw new TelegramEditUnsupportedError(
            'Telegram Bot API does not support replacing a VOICE message via editMessageMedia',
          );
        }

        // Enforce Telegram media-group compatibility constraint:
        // Within an album, items may only be edited within their compatible media-group family.
        if (mapping.destinationMediaGroupId !== null) {
          const origKind = incomingTypeToMediaKind(mapping.originalMessageType);
          const origFamily = origKind ? getAlbumCompatibilityFamily(origKind) : 'standalone';
          const nextFamily = getAlbumCompatibilityFamily(newMedia.kind);
          if (origFamily === 'standalone' || origFamily !== nextFamily) {
            throw new TelegramEditUnsupportedError(
              `Telegram Bot API forbids changing album item media from ${mapping.originalMessageType} (${origFamily}) to ${incomingMessage.messageType} (${nextFamily})`,
            );
          }
        }

        const inputMedia = buildEditableInputMedia({
          media: newMedia,
          ...(inlineCaptionHtml !== undefined ? { captionHtml: inlineCaptionHtml } : {}),
          hasSpoiler: metadata.hasMediaSpoiler,
          showCaptionAboveMedia: metadata.showCaptionAboveMedia,
        });

        let anyModified = false;
        try {
          await withEditTimeout(
            telegram.editMessageMedia(chatId, destMsgIdNum, undefined, inputMedia),
            sendTimeoutMs,
            'editMessageMedia',
          );
          anyModified = true;
        } catch (err) {
          const classified = classifyTelegramDeliveryError(err);
          if (!(classified instanceof TelegramMessageNotModifiedError)) {
            throw classified;
          }
        }

        const updatedOverflowIds = [...existingOverflowIds];
        for (let i = 0; i < overflowCaptionParts.length; i += 1) {
          const part = overflowCaptionParts[i];
          if (!part) continue;
          const existingReplyId = updatedOverflowIds[i];
          if (existingReplyId) {
            try {
              await withEditTimeout(
                telegram.editMessageText(chatId, Number(existingReplyId), undefined, part, {
                  parse_mode: 'HTML',
                }),
                sendTimeoutMs,
                `editMessageText(media-overflow-${i + 1})`,
              );
              anyModified = true;
            } catch (err) {
              const classified = classifyTelegramDeliveryError(err);
              if (!(classified instanceof TelegramMessageNotModifiedError)) {
                throw classified;
              }
            }
          } else {
            const sentReply = await withEditTimeout(
              telegram.sendMessage(chatId, part, {
                parse_mode: 'HTML',
                reply_parameters: { message_id: destMsgIdNum },
              }),
              sendTimeoutMs,
              `sendMessage(media-overflow-${i + 1})`,
            );
            updatedOverflowIds.push(String(sentReply.message_id));
            anyModified = true;
          }
        }

        return {
          status: anyModified ? 'synced' : 'unchanged',
          operation: 'editMessageMedia',
          destinationMessageId: mapping.destinationTelegramMessageId,
          updatedOverflowMessageIds: updatedOverflowIds,
          updatedMessageType: incomingMessage.messageType,
          updatedMediaFileUniqueId: newMedia.fileUniqueId,
        };
      };

      try {
        return await executeInPlaceEdit();
      } catch (error) {
        const classified = classifyTelegramDeliveryError(error);
        if (
          classified instanceof TelegramEditNotAllowedError ||
          classified instanceof TelegramEditUnsupportedError
        ) {
          const fallbackResult = await attemptFallbackIfConfigured({
            request,
            error: classified,
            effectiveText,
            isUnchangedSource,
            sourceEntities: metadata.entities,
            captionEntities: metadata.captionEntities,
          });
          if (fallbackResult) {
            return fallbackResult;
          }
        }
        throw classified;
      }
    },
  };
}
