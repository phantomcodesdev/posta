import type { Logger } from 'pino';
import type { Telegram } from 'telegraf';
import type {
  InputMediaAudio,
  InputMediaDocument,
  InputMediaPhoto,
  InputMediaVideo,
} from 'telegraf/types';
import {
  IncomingMessageType,
  type IncomingMessage,
  type Translation,
} from '../generated/prisma/client.js';
import type {
  DeliveredAlbumItemReceipt,
  DeliveryExecutionRequest,
  DeliveryExecutionResponse,
  DeliveryStageExecutor,
} from '../services/distribution/pipeline-stages.service.js';
import type { TelegramId } from '../types/index.js';
import {
  TelegramAmbiguousTimeoutError,
  TelegramInvalidContentError,
  TelegramPartialAlbumDeliveryError,
  TelegramUnsupportedMediaError,
  classifyTelegramDeliveryError,
} from './delivery-errors.js';
import {
  buildAlbumInputMediaEntry,
  planAlbumDeliveryBatches,
  type ResolvedAlbumDeliveryItem,
} from './media-album.planner.js';
import type { TempMediaManager } from './media-temp-storage.js';
import {
  TELEGRAM_MAX_CAPTION_LENGTH,
  TELEGRAM_MAX_MESSAGE_LENGTH,
  extractIncomingPayloadMetadata,
  prepareFormattedTelegramTextParts,
  type StoredIncomingPayloadMetadata,
  type StoredMediaDescriptor,
} from './telegram-formatter.js';

export interface CreateTelegramDeliverySenderOptions {
  readonly telegram: Telegram;
  readonly getBotId?: () => string | undefined;
  readonly logger: Logger;
  readonly sendTimeoutMs?: number;
  readonly tempMediaManager?: TempMediaManager;
}

const DEFAULT_SEND_TIMEOUT_MS = 15_000;

async function withSendTimeout<T>(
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

type SendableMediaInput = string | { readonly source: string; readonly filename?: string };

function isSupportedMediaMessageType(messageType: IncomingMessageType): boolean {
  return (
    messageType === IncomingMessageType.PHOTO ||
    messageType === IncomingMessageType.VIDEO ||
    messageType === IncomingMessageType.DOCUMENT ||
    messageType === IncomingMessageType.AUDIO ||
    messageType === IncomingMessageType.ANIMATION ||
    messageType === IncomingMessageType.VOICE ||
    messageType === IncomingMessageType.VIDEO_NOTE ||
    messageType === IncomingMessageType.STICKER
  );
}

/**
 * Real Telegram Bot API delivery sender implementing `DeliveryStageExecutor`.
 *
 * - Sends text posts via `sendMessage` with safe HTML escaping, entity preservation, and
 *   clean multi-part splitting for texts exceeding 4,096 characters.
 * - Sends all supported media posts (`photo`, `video`, `document`, `audio`, `animation`,
 *   `voice`, `video_note`, `sticker`) using their native Telegram Bot API methods and reuses
 *   Telegram `file_id`s directly without unnecessary download/re-upload while enforcing
 *   same-bot `file_id` context safety.
 * - Supports safe bounded temporary-file re-upload fallback via `TempMediaManager` when needed,
 *   guaranteeing immediate cleanup of temporary files.
 * - Sends grouped media albums via `sendMediaGroup`, preserving exact order, translating captions,
 *   handling overflow captions (> 1,024 chars) via chained `sendMessage` replies, tracking every
 *   returned message ID and destination `media_group_id`, and guarding against partial-album
 *   double-posting via `TelegramPartialAlbumDeliveryError`.
 */
export function createTelegramDeliverySender(
  options: CreateTelegramDeliverySenderOptions,
): DeliveryStageExecutor {
  const { telegram, getBotId, logger, tempMediaManager } = options;
  const sendTimeoutMs = Math.max(1_000, options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS);

  const assertSameBotFileScope = (
    incomingMessageId: string,
    metadata: StoredIncomingPayloadMetadata,
  ): void => {
    const currentBotId = getBotId?.();
    if (metadata.receivedByBotId && currentBotId && metadata.receivedByBotId !== currentBotId) {
      throw new TelegramInvalidContentError(
        `Media file_id for message ${incomingMessageId} was captured by bot ${metadata.receivedByBotId} and cannot be reused by bot ${currentBotId}`,
      );
    }
  };

  const sendMediaByKind = async (params: {
    readonly chatId: TelegramId;
    readonly media: StoredMediaDescriptor;
    readonly mediaInput: SendableMediaInput;
    readonly captionHtml?: string;
    readonly hasSpoiler: boolean;
    readonly showCaptionAboveMedia: boolean;
  }): Promise<number> => {
    const { chatId, media, mediaInput, captionHtml, hasSpoiler, showCaptionAboveMedia } = params;
    const baseExtra = {
      ...(captionHtml ? { caption: captionHtml, parse_mode: 'HTML' as const } : {}),
    };

    switch (media.kind) {
      case 'photo': {
        const msg = await withSendTimeout(
          telegram.sendPhoto(chatId, mediaInput, {
            ...baseExtra,
            ...(hasSpoiler ? { has_spoiler: true } : {}),
            ...(showCaptionAboveMedia ? { show_caption_above_media: true } : {}),
          }),
          sendTimeoutMs,
          'sendPhoto',
        );
        return msg.message_id;
      }
      case 'video': {
        const msg = await withSendTimeout(
          telegram.sendVideo(chatId, mediaInput, {
            ...baseExtra,
            ...(hasSpoiler ? { has_spoiler: true } : {}),
            ...(showCaptionAboveMedia ? { show_caption_above_media: true } : {}),
            ...(media.width !== undefined ? { width: media.width } : {}),
            ...(media.height !== undefined ? { height: media.height } : {}),
            ...(media.duration !== undefined ? { duration: media.duration } : {}),
            ...(media.supportsStreaming !== undefined
              ? { supports_streaming: media.supportsStreaming }
              : {}),
          }),
          sendTimeoutMs,
          'sendVideo',
        );
        return msg.message_id;
      }
      case 'animation': {
        const msg = await withSendTimeout(
          telegram.sendAnimation(chatId, mediaInput, {
            ...baseExtra,
            ...(hasSpoiler ? { has_spoiler: true } : {}),
            ...(showCaptionAboveMedia ? { show_caption_above_media: true } : {}),
            ...(media.width !== undefined ? { width: media.width } : {}),
            ...(media.height !== undefined ? { height: media.height } : {}),
            ...(media.duration !== undefined ? { duration: media.duration } : {}),
          }),
          sendTimeoutMs,
          'sendAnimation',
        );
        return msg.message_id;
      }
      case 'document': {
        const msg = await withSendTimeout(
          telegram.sendDocument(chatId, mediaInput, baseExtra),
          sendTimeoutMs,
          'sendDocument',
        );
        return msg.message_id;
      }
      case 'audio': {
        const msg = await withSendTimeout(
          telegram.sendAudio(chatId, mediaInput, {
            ...baseExtra,
            ...(media.duration !== undefined ? { duration: media.duration } : {}),
            ...(media.title !== undefined ? { title: media.title } : {}),
            ...(media.performer !== undefined ? { performer: media.performer } : {}),
          }),
          sendTimeoutMs,
          'sendAudio',
        );
        return msg.message_id;
      }
      case 'voice': {
        const msg = await withSendTimeout(
          telegram.sendVoice(chatId, mediaInput, {
            ...baseExtra,
            ...(media.duration !== undefined ? { duration: media.duration } : {}),
          }),
          sendTimeoutMs,
          'sendVoice',
        );
        return msg.message_id;
      }
      case 'video_note': {
        const msg = await withSendTimeout(
          telegram.sendVideoNote(chatId, mediaInput, {
            ...(media.duration !== undefined ? { duration: media.duration } : {}),
            ...(media.length !== undefined ? { length: media.length } : {}),
          }),
          sendTimeoutMs,
          'sendVideoNote',
        );
        return msg.message_id;
      }
      case 'sticker': {
        const msg = await withSendTimeout(
          telegram.sendSticker(chatId, mediaInput, {
            ...(media.emoji !== undefined ? { emoji: media.emoji } : {}),
          }),
          sendTimeoutMs,
          'sendSticker',
        );
        return msg.message_id;
      }
    }
  };

  const sendMediaWithOptionalReupload = async (params: {
    readonly chatId: TelegramId;
    readonly media: StoredMediaDescriptor;
    readonly captionHtml?: string;
    readonly hasSpoiler: boolean;
    readonly showCaptionAboveMedia: boolean;
  }): Promise<number> => {
    try {
      return await sendMediaByKind({
        ...params,
        mediaInput: params.media.fileId,
      });
    } catch (firstError) {
      const classified = classifyTelegramDeliveryError(firstError);
      const canReupload =
        tempMediaManager !== undefined &&
        classified instanceof TelegramInvalidContentError &&
        /type of the file|wrong type|can't use file|reupload|cannot be sent/i.test(
          classified.message,
        );

      if (!canReupload) {
        throw classified;
      }

      logger.warn(
        {
          component: 'telegram-delivery-sender',
          chatId: params.chatId,
          mediaKind: params.media.kind,
        },
        'Direct file_id reuse rejected for method; attempting safe temporary-file re-upload',
      );

      return tempMediaManager.withDownloadedTelegramFile(
        {
          telegram,
          fileId: params.media.fileId,
          ...(params.media.fileName ? { fileName: params.media.fileName } : {}),
          ...(params.media.fileSize !== undefined
            ? { expectedFileSize: params.media.fileSize }
            : {}),
        },
        (tempFile) =>
          sendMediaByKind({
            ...params,
            mediaInput: { source: tempFile.filePath, filename: tempFile.fileName },
          }),
      );
    }
  };

  const deliverSingleIncomingMessage = async (params: {
    readonly chatId: TelegramId;
    readonly incomingMessage: IncomingMessage;
    readonly translation: Translation | null;
    readonly preserveFormatting: boolean;
  }): Promise<{
    readonly primaryMessageId: TelegramId;
    readonly allMessageIds: readonly TelegramId[];
  }> => {
    const { chatId, incomingMessage, translation, preserveFormatting } = params;
    const metadata = extractIncomingPayloadMetadata(incomingMessage.payloadJson);
    const sourceRawText = incomingMessage.textContent ?? incomingMessage.captionContent ?? '';
    const effectiveText = translation?.translatedContent ?? sourceRawText;
    const isUnchangedSource =
      Boolean(translation?.sameLanguageBypass) || effectiveText === sourceRawText;

    if (incomingMessage.messageType === IncomingMessageType.OTHER) {
      throw new TelegramUnsupportedMediaError(
        `Incoming message ${incomingMessage.id} has unsupported Telegram message type OTHER`,
      );
    }

    if (incomingMessage.messageType !== IncomingMessageType.TEXT) {
      if (!isSupportedMediaMessageType(incomingMessage.messageType) || !metadata.media) {
        throw new TelegramInvalidContentError(
          `Cannot deliver ${incomingMessage.messageType} post ${incomingMessage.id}: missing stored Telegram media file_id`,
        );
      }

      assertSameBotFileScope(incomingMessage.id, metadata);

      // Telegram API does not support captions on video_note or sticker.
      const supportsCaption =
        metadata.media.kind !== 'video_note' && metadata.media.kind !== 'sticker';

      let inlineCaptionHtml: string | undefined;
      let overflowCaptionParts: readonly string[] = [];

      if (effectiveText.trim().length > 0) {
        if (supportsCaption) {
          const singleCaptionCheck = prepareFormattedTelegramTextParts({
            rawText: effectiveText,
            isUnchangedSource,
            sourceEntities: metadata.captionEntities,
            preserveFormatting,
            maxRenderedLength: TELEGRAM_MAX_CAPTION_LENGTH,
          });

          if (singleCaptionCheck.parts.length === 1 && singleCaptionCheck.parts[0]) {
            inlineCaptionHtml = singleCaptionCheck.parts[0];
          } else {
            overflowCaptionParts = prepareFormattedTelegramTextParts({
              rawText: effectiveText,
              isUnchangedSource,
              sourceEntities: metadata.captionEntities,
              preserveFormatting,
              maxRenderedLength: TELEGRAM_MAX_MESSAGE_LENGTH,
            }).parts;
          }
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

      const primaryMessageId = await sendMediaWithOptionalReupload({
        chatId,
        media: metadata.media,
        ...(inlineCaptionHtml ? { captionHtml: inlineCaptionHtml } : {}),
        hasSpoiler: metadata.hasMediaSpoiler,
        showCaptionAboveMedia: metadata.showCaptionAboveMedia,
      });

      const allMessageIds: TelegramId[] = [String(primaryMessageId)];

      for (const overflowPart of overflowCaptionParts) {
        const sentOverflow = await withSendTimeout(
          telegram.sendMessage(chatId, overflowPart, {
            parse_mode: 'HTML',
            reply_parameters: { message_id: primaryMessageId },
          }),
          sendTimeoutMs,
          'sendMessage(overflow-caption)',
        );
        allMessageIds.push(String(sentOverflow.message_id));
      }

      return {
        primaryMessageId: String(primaryMessageId),
        allMessageIds,
      };
    }

    // Text post delivery via sendMessage
    if (effectiveText.trim().length === 0) {
      throw new TelegramInvalidContentError(
        `Cannot deliver TEXT post ${incomingMessage.id}: message content is empty`,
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
        `Cannot deliver TEXT post ${incomingMessage.id}: formatted content is empty`,
      );
    }

    const firstSent = await withSendTimeout(
      telegram.sendMessage(chatId, firstPart, {
        parse_mode: prepared.parseMode,
      }),
      sendTimeoutMs,
      'sendMessage',
    );

    const allMessageIds: TelegramId[] = [String(firstSent.message_id)];

    for (let i = 1; i < prepared.parts.length; i += 1) {
      const continuation = prepared.parts[i];
      if (!continuation) continue;
      const sentPart = await withSendTimeout(
        telegram.sendMessage(chatId, continuation, {
          parse_mode: prepared.parseMode,
          reply_parameters: { message_id: firstSent.message_id },
        }),
        sendTimeoutMs,
        `sendMessage(part-${i + 1})`,
      );
      allMessageIds.push(String(sentPart.message_id));
    }

    return {
      primaryMessageId: String(firstSent.message_id),
      allMessageIds,
    };
  };

  const sendMediaGroupBatch = async (params: {
    readonly chatId: TelegramId;
    readonly family: 'visual' | 'document' | 'audio';
    readonly items: readonly ResolvedAlbumDeliveryItem[];
    readonly preserveFormatting: boolean;
  }): Promise<{
    readonly sentReceipts: readonly DeliveredAlbumItemReceipt[];
    readonly overflowByMessageId: readonly {
      readonly replyToMessageId: number;
      readonly parts: readonly string[];
    }[];
    readonly destinationMediaGroupId: string | null;
  }> => {
    const { chatId, family, items, preserveFormatting } = params;

    const builtEntries = items.map((item) =>
      buildAlbumInputMediaEntry({
        item,
        mediaReference: item.media.fileId,
        preserveFormatting,
      }),
    );

    const mediaPayload =
      family === 'visual'
        ? (builtEntries.map((entry) => entry.inputMedia) as readonly (
            InputMediaPhoto | InputMediaVideo
          )[])
        : family === 'document'
          ? (builtEntries.map((entry) => entry.inputMedia) as readonly InputMediaDocument[])
          : (builtEntries.map((entry) => entry.inputMedia) as readonly InputMediaAudio[]);

    const sentMessages = await withSendTimeout(
      telegram.sendMediaGroup(chatId, mediaPayload),
      sendTimeoutMs,
      'sendMediaGroup',
    );

    if (!Array.isArray(sentMessages) || sentMessages.length === 0) {
      throw new TelegramInvalidContentError(
        'Telegram sendMediaGroup returned an empty message list',
      );
    }

    const sentReceipts: DeliveredAlbumItemReceipt[] = [];
    const overflowByMessageId: Array<{
      readonly replyToMessageId: number;
      readonly parts: readonly string[];
    }> = [];
    let destinationMediaGroupId: string | null = null;

    for (let i = 0; i < items.length; i += 1) {
      const sourceItem = items[i];
      const sentMsg = sentMessages[i];
      const built = builtEntries[i];
      if (!sourceItem || !sentMsg) continue;

      const msgGroupId =
        'media_group_id' in sentMsg && typeof sentMsg.media_group_id === 'string'
          ? sentMsg.media_group_id
          : null;
      if (!destinationMediaGroupId && msgGroupId) {
        destinationMediaGroupId = msgGroupId;
      }

      sentReceipts.push({
        incomingMessageId: sourceItem.incomingMessage.id,
        sourceTelegramMessageId: sourceItem.incomingMessage.telegramMessageId,
        destinationTelegramMessageId: String(sentMsg.message_id),
        destinationMediaGroupId: msgGroupId,
        itemOrder: sourceItem.itemOrder,
      });

      if (built && built.overflowCaptionParts.length > 0) {
        overflowByMessageId.push({
          replyToMessageId: sentMsg.message_id,
          parts: built.overflowCaptionParts,
        });
      }
    }

    return {
      sentReceipts,
      overflowByMessageId,
      destinationMediaGroupId,
    };
  };

  return {
    async deliver(request: DeliveryExecutionRequest): Promise<DeliveryExecutionResponse> {
      const { delivery, incomingMessage, destination, translation } = request;
      const chatId = destination.telegramChannelId;
      const preserveFormatting = request.preserveFormatting ?? true;

      // 1. Album / Media-Group Delivery Path
      if (request.albumItems && request.albumItems.length > 0) {
        const batches = planAlbumDeliveryBatches(request.albumItems);
        if (batches.length === 0) {
          throw new TelegramInvalidContentError(
            `Cannot deliver media group for delivery ${delivery.id}: album has no items`,
          );
        }

        // Pre-flight validation across ALL album items BEFORE sending anything to Telegram.
        for (const batch of batches) {
          if (batch.kind === 'media_group') {
            for (const item of batch.items) {
              assertSameBotFileScope(item.incomingMessage.id, item.metadata);
            }
          } else {
            const meta = extractIncomingPayloadMetadata(batch.item.incomingMessage.payloadJson);
            if (batch.item.incomingMessage.messageType === IncomingMessageType.OTHER) {
              throw new TelegramUnsupportedMediaError(
                `Album item ${batch.item.incomingMessage.id} has unsupported Telegram message type OTHER`,
              );
            }
            if (batch.item.incomingMessage.messageType !== IncomingMessageType.TEXT) {
              if (!meta.media) {
                throw new TelegramInvalidContentError(
                  `Album item ${batch.item.incomingMessage.id} is missing stored media file_id`,
                );
              }
              assertSameBotFileScope(batch.item.incomingMessage.id, meta);
            }
          }
        }

        const sentItems: DeliveredAlbumItemReceipt[] = [];
        const allMessageIds: TelegramId[] = [];
        const extraOverflowIds: TelegramId[] = [];
        let primaryDestinationMediaGroupId: string | null = null;

        try {
          for (const batch of batches) {
            if (batch.kind === 'media_group') {
              const groupResult = await sendMediaGroupBatch({
                chatId,
                family: batch.family,
                items: batch.items,
                preserveFormatting,
              });

              if (!primaryDestinationMediaGroupId && groupResult.destinationMediaGroupId) {
                primaryDestinationMediaGroupId = groupResult.destinationMediaGroupId;
              }

              for (const receipt of groupResult.sentReceipts) {
                sentItems.push(receipt);
                allMessageIds.push(receipt.destinationTelegramMessageId);
              }

              for (const overflow of groupResult.overflowByMessageId) {
                for (const part of overflow.parts) {
                  const sentOverflow = await withSendTimeout(
                    telegram.sendMessage(chatId, part, {
                      parse_mode: 'HTML',
                      reply_parameters: { message_id: overflow.replyToMessageId },
                    }),
                    sendTimeoutMs,
                    'sendMessage(album-overflow-caption)',
                  );
                  const idStr = String(sentOverflow.message_id);
                  allMessageIds.push(idStr);
                  extraOverflowIds.push(idStr);
                }
              }
            } else {
              const singleResult = await deliverSingleIncomingMessage({
                chatId,
                incomingMessage: batch.item.incomingMessage,
                translation: batch.item.translation,
                preserveFormatting,
              });

              sentItems.push({
                incomingMessageId: batch.item.incomingMessage.id,
                sourceTelegramMessageId: batch.item.incomingMessage.telegramMessageId,
                destinationTelegramMessageId: singleResult.primaryMessageId,
                destinationMediaGroupId: null,
                itemOrder: batch.item.itemOrder,
              });
              for (const msgId of singleResult.allMessageIds) {
                allMessageIds.push(msgId);
              }
            }
          }
        } catch (error) {
          const classified = classifyTelegramDeliveryError(error);
          if (sentItems.length > 0) {
            // CRITICAL: Some album messages were ALREADY delivered to Telegram.
            // Never blindly retry the whole album; escalate as partial album delivery (UNCERTAIN).
            throw new TelegramPartialAlbumDeliveryError({
              description: classified.message,
              sentItems,
              extraSentMessageIds: extraOverflowIds,
              destinationMediaGroupId: primaryDestinationMediaGroupId,
              cause: classified,
            });
          }
          throw classified;
        }

        const primaryId = allMessageIds[0];
        if (!primaryId) {
          throw new TelegramInvalidContentError(
            `Album delivery ${delivery.id} succeeded without returning a destination message_id`,
          );
        }

        logger.info(
          {
            component: 'telegram-delivery-sender',
            deliveryId: delivery.id,
            userId: delivery.userId,
            destinationChannelId: chatId,
            albumItemsSent: sentItems.length,
            batchesCount: batches.length,
            destinationMediaGroupId: primaryDestinationMediaGroupId,
            telegramDestinationMessageId: primaryId,
            totalDestinationMessages: allMessageIds.length,
          },
          'Delivered media album to Telegram destination channel',
        );

        return {
          telegramDestinationMessageId: primaryId,
          telegramDestinationMessageIds: allMessageIds,
          destinationMediaGroupId: primaryDestinationMediaGroupId,
          deliveredItems: sentItems,
        };
      }

      // 2. Single-Post Delivery Path (TEXT or single media)
      try {
        const result = await deliverSingleIncomingMessage({
          chatId,
          incomingMessage,
          translation,
          preserveFormatting,
        });

        logger.info(
          {
            component: 'telegram-delivery-sender',
            deliveryId: delivery.id,
            userId: delivery.userId,
            destinationChannelId: chatId,
            messageType: incomingMessage.messageType,
            telegramDestinationMessageId: result.primaryMessageId,
            messagesSent: result.allMessageIds.length,
          },
          'Delivered post to Telegram destination channel',
        );

        return {
          telegramDestinationMessageId: result.primaryMessageId,
          telegramDestinationMessageIds: result.allMessageIds,
        };
      } catch (error) {
        throw classifyTelegramDeliveryError(error);
      }
    },
  };
}
