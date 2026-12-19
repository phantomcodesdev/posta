import { TelegramError as TelegrafApiError, type Telegram } from 'telegraf';
import type { Update } from 'telegraf/types';
import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../src/config/logger.js';
import {
  TELEGRAM_MAX_CAPTION_LENGTH,
  TELEGRAM_MAX_MESSAGE_LENGTH,
  TelegramEditNotAllowedError,
  TelegramEditUnsupportedError,
  TelegramMessageNotModifiedError,
  classifyTelegramDeliveryError,
  createTelegramEditSynchronizer,
} from '../../src/distribution/index.js';
import {
  DestinationStatus,
  EditSyncStatus,
  IncomingMessageStatus,
  IncomingMessageType,
  TranslationStatus,
  type DeliveryEditSync,
  type Destination,
  type IncomingMessage,
  type MessageSyncMapping,
  type Translation,
} from '../../src/generated/prisma/client.js';
import type { DeliveryStageExecutor } from '../../src/services/distribution/pipeline-stages.service.js';
import { parseChannelPostUpdate } from '../../src/telegram/updates/channel-post.parser.js';

const BASE_CHAT = {
  id: -1001234567890,
  type: 'channel' as const,
  title: 'Source Channel',
  username: 'source_channel',
};

function makeDestination(overrides: Partial<Destination> = {}): Destination {
  return {
    id: 'dest_1',
    userId: 'user_1',
    telegramChannelId: '-100555666777',
    title: 'Dest ES',
    username: null,
    targetLanguage: 'es',
    status: DestinationStatus.ACTIVE,
    botCanPost: true,
    lastVerifiedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeIncoming(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    id: 'inc_1',
    userId: 'user_1',
    sourceId: 'src_1',
    incomingMediaGroupId: null,
    telegramChannelId: '-1001234567890',
    telegramMessageId: '100',
    telegramUpdateId: '2001',
    mediaGroupId: null,
    messageType: IncomingMessageType.TEXT,
    textContent: 'Edited announcement',
    captionContent: null,
    contentFingerprint: 'fp_edit_1',
    editFingerprint: 'efp_edit_1',
    editVersion: 1,
    payloadJson: {
      entities: [],
      captionEntities: [],
      hasMediaSpoiler: false,
      showCaptionAboveMedia: false,
      receivedByBotId: '999',
      media: null,
    },
    status: IncomingMessageStatus.PROCESSED,
    sourcePublishedAt: new Date(),
    sourceEditedAt: new Date(),
    receivedAt: new Date(),
    processedAt: new Date(),
    contentPurgedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeMapping(overrides: Partial<MessageSyncMapping> = {}): MessageSyncMapping {
  return {
    id: 'map_1',
    userId: 'user_1',
    sourceId: 'src_1',
    incomingMessageId: 'inc_1',
    deliveryId: 'deliv_1',
    destinationId: 'dest_1',
    sourceTelegramChannelId: '-1001234567890',
    sourceTelegramMessageId: '100',
    sourceMediaGroupId: null,
    destinationTelegramChannelId: '-100555666777',
    destinationTelegramMessageId: '9001',
    destinationOverflowMessageIds: [],
    destinationMediaGroupId: null,
    originalMessageType: IncomingMessageType.TEXT,
    lastSyncedMediaFileUniqueId: null,
    lastSyncedEditFingerprint: 'efp_initial',
    lastSyncedEditVersion: 0,
    deliveredAt: new Date(),
    lastEditedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeEditSync(overrides: Partial<DeliveryEditSync> = {}): DeliveryEditSync {
  return {
    id: 'esync_1',
    userId: 'user_1',
    incomingMessageId: 'inc_1',
    deliveryId: 'deliv_1',
    mappingId: 'map_1',
    destinationId: 'dest_1',
    translationId: 'tr_edit_1',
    editFingerprint: 'efp_edit_1',
    editVersion: 1,
    sourceEditedAt: new Date(),
    editOperation: null,
    fallbackPolicy: 'record_only',
    status: EditSyncStatus.SYNCING,
    attemptCount: 1,
    resultingDestinationMessageId: null,
    lastError: null,
    errorCode: null,
    syncedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeTranslation(overrides: Partial<Translation> = {}): Translation {
  return {
    id: 'tr_edit_1',
    sourceIncomingMessageId: 'inc_1',
    contentFingerprint: 'fp_edit_1',
    configFingerprint: 'default',
    sourceLanguage: 'en',
    targetLanguage: 'es',
    provider: 'openai:gpt-4o-mini',
    status: TranslationStatus.COMPLETED,
    translatedContent: 'Anuncio editado',
    sameLanguageBypass: false,
    durationMs: 95,
    errorCode: null,
    errorMessage: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function createMockTelegram() {
  return {
    editMessageText: vi.fn(),
    editMessageCaption: vi.fn(),
    editMessageMedia: vi.fn(),
    sendMessage: vi.fn(),
    deleteMessage: vi.fn(),
  };
}

function createMockDeliveryExecutor(): DeliveryStageExecutor {
  return {
    deliver: vi.fn().mockResolvedValue({
      telegramDestinationMessageId: '9555',
      telegramDestinationMessageIds: ['9555'],
      destinationMediaGroupId: null,
    }),
  };
}

describe('Phase 14: Source edit parsing & deterministic editFingerprint', () => {
  it('produces identical editFingerprint for repeated identical updates and distinct fingerprints when text, entities, or media change', () => {
    const update1: Update = {
      update_id: 5001,
      edited_channel_post: {
        message_id: 50,
        date: 1_760_000_000,
        edit_date: 1_760_000_060,
        chat: BASE_CHAT,
        photo: [{ file_id: 'ph_1', file_unique_id: 'uph_1', width: 800, height: 600 }],
        caption: 'First caption',
      },
    };
    const update2SameContentNewUpdateId: Update = {
      update_id: 5002,
      edited_channel_post: {
        message_id: 50,
        date: 1_760_000_000,
        edit_date: 1_760_000_120,
        chat: BASE_CHAT,
        photo: [{ file_id: 'ph_1', file_unique_id: 'uph_1', width: 800, height: 600 }],
        caption: 'First caption',
      },
    };
    const update3CaptionChanged: Update = {
      update_id: 5003,
      edited_channel_post: {
        message_id: 50,
        date: 1_760_000_000,
        edit_date: 1_760_000_180,
        chat: BASE_CHAT,
        photo: [{ file_id: 'ph_1', file_unique_id: 'uph_1', width: 800, height: 600 }],
        caption: 'Updated caption',
      },
    };
    const update4MediaChanged: Update = {
      update_id: 5004,
      edited_channel_post: {
        message_id: 50,
        date: 1_760_000_000,
        edit_date: 1_760_000_240,
        chat: BASE_CHAT,
        photo: [{ file_id: 'ph_2', file_unique_id: 'uph_2', width: 1024, height: 768 }],
        caption: 'Updated caption',
      },
    };

    const p1 = parseChannelPostUpdate(update1);
    const p2 = parseChannelPostUpdate(update2SameContentNewUpdateId);
    const p3 = parseChannelPostUpdate(update3CaptionChanged);
    const p4 = parseChannelPostUpdate(update4MediaChanged);

    expect(p1.ok && p2.ok && p3.ok && p4.ok).toBe(true);
    if (p1.ok && p2.ok && p3.ok && p4.ok) {
      expect(p1.post.isEdited).toBe(true);
      expect(p1.post.sourceEditedAt).toBeInstanceOf(Date);
      expect(p1.post.editFingerprint).toBe(p2.post.editFingerprint);
      expect(p3.post.editFingerprint).not.toBe(p1.post.editFingerprint);
      expect(p4.post.editFingerprint).not.toBe(p3.post.editFingerprint);
    }
  });
});

describe('Phase 14: Telegram edit error classification', () => {
  it('classifies message-not-modified and uneditable errors without revoking channel permissions', () => {
    const notMod = classifyTelegramDeliveryError(
      new TelegrafApiError({
        error_code: 400,
        description:
          'Bad Request: message is not modified: specified new message content is the same',
      }),
    );
    expect(notMod).toBeInstanceOf(TelegramMessageNotModifiedError);
    expect(notMod.retryable).toBe(false);
    expect(notMod.revokeDestinationPermission).toBe(false);

    const cantEdit = classifyTelegramDeliveryError(
      new TelegrafApiError({
        error_code: 400,
        description: "Bad Request: message can't be edited",
      }),
    );
    expect(cantEdit).toBeInstanceOf(TelegramEditNotAllowedError);
    expect(cantEdit.retryable).toBe(false);
    expect(cantEdit.revokeDestinationPermission).toBe(false);
    if (cantEdit instanceof TelegramEditNotAllowedError) {
      expect(cantEdit.messageMissing).toBe(false);
    }

    const missing = classifyTelegramDeliveryError(
      new TelegrafApiError({
        error_code: 400,
        description: 'Bad Request: message to edit not found',
      }),
    );
    expect(missing).toBeInstanceOf(TelegramEditNotAllowedError);
    if (missing instanceof TelegramEditNotAllowedError) {
      expect(missing.messageMissing).toBe(true);
    }
  });
});

describe('Phase 14: TelegramEditSynchronizer', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });

  it('edits text posts in place via editMessageText and updates/appends >4096 continuation parts', async () => {
    const mockTelegram = createMockTelegram();
    mockTelegram.editMessageText.mockResolvedValue({ message_id: 9001 });
    mockTelegram.sendMessage.mockResolvedValue({ message_id: 9003 });

    const synchronizer = createTelegramEditSynchronizer({
      telegram: mockTelegram as unknown as Telegram,
      deliveryExecutor: createMockDeliveryExecutor(),
      getBotId: () => '999',
      logger,
    });

    const longEditedText = `${'Paragraph one updated content. '.repeat(145)}\n\n${'Paragraph two extra content. '.repeat(60)}`;
    expect(longEditedText.length).toBeGreaterThan(TELEGRAM_MAX_MESSAGE_LENGTH);

    const result = await synchronizer.syncEdit({
      editSync: makeEditSync(),
      mapping: makeMapping({
        destinationTelegramMessageId: '9001',
        destinationOverflowMessageIds: ['9002'],
      }),
      incomingMessage: makeIncoming({ textContent: longEditedText }),
      destination: makeDestination(),
      translation: makeTranslation({ translatedContent: longEditedText }),
      preserveFormatting: true,
      fallbackPolicy: 'record_only',
      deleteResendMaxAgeHours: 48,
    });

    expect(result.status).toBe('synced');
    expect(result.operation).toBe('editMessageText');
    expect(result.destinationMessageId).toBe('9001');
    // Edited primary message (9001) + existing overflow part (9002)
    expect(mockTelegram.editMessageText).toHaveBeenCalledWith(
      '-100555666777',
      9001,
      undefined,
      expect.any(String),
      { parse_mode: 'HTML' },
    );
    expect(mockTelegram.editMessageText).toHaveBeenCalledWith(
      '-100555666777',
      9002,
      undefined,
      expect.any(String),
      { parse_mode: 'HTML' },
    );
  });

  it('treats Telegram "message is not modified" idempotently as unchanged', async () => {
    const mockTelegram = createMockTelegram();
    mockTelegram.editMessageText.mockRejectedValue(
      new TelegrafApiError({
        error_code: 400,
        description: 'Bad Request: message is not modified',
      }),
    );

    const synchronizer = createTelegramEditSynchronizer({
      telegram: mockTelegram as unknown as Telegram,
      deliveryExecutor: createMockDeliveryExecutor(),
      getBotId: () => '999',
      logger,
    });

    const result = await synchronizer.syncEdit({
      editSync: makeEditSync(),
      mapping: makeMapping(),
      incomingMessage: makeIncoming(),
      destination: makeDestination(),
      translation: makeTranslation(),
      preserveFormatting: true,
      fallbackPolicy: 'record_only',
      deleteResendMaxAgeHours: 48,
    });

    expect(result.status).toBe('unchanged');
    expect(result.operation).toBe('editMessageText');
  });

  it('edits photo captions via editMessageCaption when media fileUniqueId is unchanged, and handles >1024 overflow captions', async () => {
    const mockTelegram = createMockTelegram();
    mockTelegram.editMessageCaption.mockResolvedValue({ message_id: 9010 });
    mockTelegram.sendMessage.mockResolvedValue({ message_id: 9011 });

    const synchronizer = createTelegramEditSynchronizer({
      telegram: mockTelegram as unknown as Telegram,
      deliveryExecutor: createMockDeliveryExecutor(),
      getBotId: () => '999',
      logger,
    });

    const longCaption = 'Updated long photo caption text. '.repeat(45);
    expect(longCaption.length).toBeGreaterThan(TELEGRAM_MAX_CAPTION_LENGTH);

    const result = await synchronizer.syncEdit({
      editSync: makeEditSync(),
      mapping: makeMapping({
        destinationTelegramMessageId: '9010',
        originalMessageType: IncomingMessageType.PHOTO,
        lastSyncedMediaFileUniqueId: 'u_photo_1',
      }),
      incomingMessage: makeIncoming({
        messageType: IncomingMessageType.PHOTO,
        textContent: null,
        captionContent: longCaption,
        payloadJson: {
          entities: [],
          captionEntities: [],
          hasMediaSpoiler: false,
          showCaptionAboveMedia: false,
          receivedByBotId: '999',
          media: { kind: 'photo', fileId: 'file_photo_1', fileUniqueId: 'u_photo_1' },
        },
      }),
      destination: makeDestination(),
      translation: makeTranslation({ translatedContent: longCaption }),
      preserveFormatting: true,
      fallbackPolicy: 'record_only',
      deleteResendMaxAgeHours: 48,
    });

    expect(result.status).toBe('synced');
    expect(result.operation).toBe('editMessageCaption');
    expect(result.updatedOverflowMessageIds).toEqual(['9011']);
    expect(mockTelegram.editMessageCaption).toHaveBeenCalledWith(
      '-100555666777',
      9010,
      undefined,
      '',
      {},
    );
    expect(mockTelegram.sendMessage).toHaveBeenCalledWith(
      '-100555666777',
      expect.any(String),
      expect.objectContaining({
        parse_mode: 'HTML',
        reply_parameters: { message_id: 9010 },
      }),
    );
    expect(mockTelegram.editMessageMedia).not.toHaveBeenCalled();
  });

  it('replaces media via editMessageMedia when fileUniqueId changes and enforces album family compatibility', async () => {
    const mockTelegram = createMockTelegram();
    mockTelegram.editMessageMedia.mockResolvedValue({ message_id: 9020 });

    const synchronizer = createTelegramEditSynchronizer({
      telegram: mockTelegram as unknown as Telegram,
      deliveryExecutor: createMockDeliveryExecutor(),
      getBotId: () => '999',
      logger,
    });

    const result = await synchronizer.syncEdit({
      editSync: makeEditSync(),
      mapping: makeMapping({
        destinationTelegramMessageId: '9020',
        originalMessageType: IncomingMessageType.PHOTO,
        lastSyncedMediaFileUniqueId: 'u_photo_old',
        destinationMediaGroupId: 'mg_dest_1',
      }),
      incomingMessage: makeIncoming({
        messageType: IncomingMessageType.VIDEO,
        textContent: null,
        captionContent: 'Now a video',
        payloadJson: {
          entities: [],
          captionEntities: [],
          hasMediaSpoiler: true,
          showCaptionAboveMedia: false,
          receivedByBotId: '999',
          media: { kind: 'video', fileId: 'file_video_new', fileUniqueId: 'u_video_new' },
        },
      }),
      destination: makeDestination(),
      translation: makeTranslation({ translatedContent: 'Ahora un video' }),
      preserveFormatting: true,
      fallbackPolicy: 'record_only',
      deleteResendMaxAgeHours: 48,
    });

    expect(result.status).toBe('synced');
    expect(result.operation).toBe('editMessageMedia');
    expect(result.updatedMessageType).toBe(IncomingMessageType.VIDEO);
    expect(result.updatedMediaFileUniqueId).toBe('u_video_new');
    expect(mockTelegram.editMessageMedia).toHaveBeenCalledWith(
      '-100555666777',
      9020,
      undefined,
      expect.objectContaining({
        type: 'video',
        media: 'file_video_new',
        caption: 'Ahora un video',
        parse_mode: 'HTML',
        has_spoiler: true,
      }),
    );

    // Incompatible album family change (PHOTO -> DOCUMENT inside an album) MUST be rejected honestly
    await expect(
      synchronizer.syncEdit({
        editSync: makeEditSync(),
        mapping: makeMapping({
          destinationTelegramMessageId: '9020',
          originalMessageType: IncomingMessageType.PHOTO,
          lastSyncedMediaFileUniqueId: 'u_photo_old',
          destinationMediaGroupId: 'mg_dest_1',
        }),
        incomingMessage: makeIncoming({
          messageType: IncomingMessageType.DOCUMENT,
          textContent: null,
          captionContent: null,
          payloadJson: {
            entities: [],
            captionEntities: [],
            receivedByBotId: '999',
            media: { kind: 'document', fileId: 'doc_1', fileUniqueId: 'u_doc_1' },
          },
        }),
        destination: makeDestination(),
        translation: null,
        preserveFormatting: true,
        fallbackPolicy: 'record_only',
        deleteResendMaxAgeHours: 48,
      }),
    ).rejects.toThrow(TelegramEditUnsupportedError);
  });

  it('rejects unsupported Telegram edit types/transitions (STICKER, VIDEO_NOTE, VOICE swap, TEXT<->PHOTO)', async () => {
    const mockTelegram = createMockTelegram();
    const synchronizer = createTelegramEditSynchronizer({
      telegram: mockTelegram as unknown as Telegram,
      deliveryExecutor: createMockDeliveryExecutor(),
      getBotId: () => '999',
      logger,
    });

    // 1. STICKER
    await expect(
      synchronizer.syncEdit({
        editSync: makeEditSync(),
        mapping: makeMapping({ originalMessageType: IncomingMessageType.STICKER }),
        incomingMessage: makeIncoming({ messageType: IncomingMessageType.STICKER }),
        destination: makeDestination(),
        translation: null,
        preserveFormatting: true,
        fallbackPolicy: 'record_only',
        deleteResendMaxAgeHours: 48,
      }),
    ).rejects.toThrow(TelegramEditUnsupportedError);

    // 2. VIDEO_NOTE
    await expect(
      synchronizer.syncEdit({
        editSync: makeEditSync(),
        mapping: makeMapping({ originalMessageType: IncomingMessageType.VIDEO_NOTE }),
        incomingMessage: makeIncoming({ messageType: IncomingMessageType.VIDEO_NOTE }),
        destination: makeDestination(),
        translation: null,
        preserveFormatting: true,
        fallbackPolicy: 'record_only',
        deleteResendMaxAgeHours: 48,
      }),
    ).rejects.toThrow(TelegramEditUnsupportedError);

    // 3. TEXT -> PHOTO conversion
    await expect(
      synchronizer.syncEdit({
        editSync: makeEditSync(),
        mapping: makeMapping({ originalMessageType: IncomingMessageType.TEXT }),
        incomingMessage: makeIncoming({
          messageType: IncomingMessageType.PHOTO,
          textContent: null,
          captionContent: 'Now photo',
        }),
        destination: makeDestination(),
        translation: null,
        preserveFormatting: true,
        fallbackPolicy: 'record_only',
        deleteResendMaxAgeHours: 48,
      }),
    ).rejects.toThrow(TelegramEditUnsupportedError);

    // 4. VOICE media replacement
    await expect(
      synchronizer.syncEdit({
        editSync: makeEditSync(),
        mapping: makeMapping({
          originalMessageType: IncomingMessageType.VOICE,
          lastSyncedMediaFileUniqueId: 'u_voice_1',
        }),
        incomingMessage: makeIncoming({
          messageType: IncomingMessageType.VOICE,
          textContent: null,
          captionContent: 'Updated voice',
          payloadJson: {
            entities: [],
            captionEntities: [],
            receivedByBotId: '999',
            media: { kind: 'voice', fileId: 'voice_2', fileUniqueId: 'u_voice_2' },
          },
        }),
        destination: makeDestination(),
        translation: null,
        preserveFormatting: true,
        fallbackPolicy: 'record_only',
        deleteResendMaxAgeHours: 48,
      }),
    ).rejects.toThrow(TelegramEditUnsupportedError);
  });

  it('supports explicit fallback policies (send_correction_reply and safeguarded delete_and_resend) while respecting album, 48h, and delete-first guards', async () => {
    const mockTelegram = createMockTelegram();
    const deliverSpy = vi.fn().mockResolvedValue({
      telegramDestinationMessageId: '9555',
      telegramDestinationMessageIds: ['9555'],
      destinationMediaGroupId: null,
    });
    const mockDeliveryExecutor: DeliveryStageExecutor = {
      deliver: deliverSpy,
    };
    const cantEditError = new TelegrafApiError({
      error_code: 400,
      description: "Bad Request: message can't be edited",
    });

    const synchronizer = createTelegramEditSynchronizer({
      telegram: mockTelegram as unknown as Telegram,
      deliveryExecutor: mockDeliveryExecutor,
      getBotId: () => '999',
      logger,
    });

    // 1. send_correction_reply
    mockTelegram.editMessageText.mockRejectedValueOnce(cantEditError);
    mockTelegram.sendMessage.mockResolvedValueOnce({ message_id: 9123 });
    const replyRes = await synchronizer.syncEdit({
      editSync: makeEditSync({ fallbackPolicy: 'send_correction_reply' }),
      mapping: makeMapping({ destinationTelegramMessageId: '9001' }),
      incomingMessage: makeIncoming(),
      destination: makeDestination(),
      translation: makeTranslation(),
      preserveFormatting: true,
      fallbackPolicy: 'send_correction_reply',
      deleteResendMaxAgeHours: 48,
    });
    expect(replyRes.status).toBe('fallback_applied');
    expect(replyRes.operation).toBe('fallbackNotice');
    expect(replyRes.destinationMessageId).toBe('9123');
    expect(mockTelegram.deleteMessage).not.toHaveBeenCalled();

    // 2. delete_and_resend REFUSED for album item (protects album layout)
    mockTelegram.editMessageCaption.mockRejectedValueOnce(cantEditError);
    await expect(
      synchronizer.syncEdit({
        editSync: makeEditSync({ fallbackPolicy: 'delete_and_resend' }),
        mapping: makeMapping({
          originalMessageType: IncomingMessageType.PHOTO,
          lastSyncedMediaFileUniqueId: 'u_p1',
          destinationMediaGroupId: 'mg_dest_99',
        }),
        incomingMessage: makeIncoming({
          messageType: IncomingMessageType.PHOTO,
          textContent: null,
          captionContent: 'Updated',
          payloadJson: {
            entities: [],
            captionEntities: [],
            receivedByBotId: '999',
            media: { kind: 'photo', fileId: 'p1', fileUniqueId: 'u_p1' },
          },
        }),
        destination: makeDestination(),
        translation: makeTranslation(),
        preserveFormatting: true,
        fallbackPolicy: 'delete_and_resend',
        deleteResendMaxAgeHours: 48,
      }),
    ).rejects.toThrow(TelegramEditNotAllowedError);
    expect(mockTelegram.deleteMessage).not.toHaveBeenCalled();

    // 3. delete_and_resend REFUSED when message age > 48h
    mockTelegram.editMessageText.mockRejectedValueOnce(cantEditError);
    await expect(
      synchronizer.syncEdit({
        editSync: makeEditSync({ fallbackPolicy: 'delete_and_resend' }),
        mapping: makeMapping({
          deliveredAt: new Date(Date.now() - 49 * 60 * 60 * 1_000),
        }),
        incomingMessage: makeIncoming(),
        destination: makeDestination(),
        translation: makeTranslation(),
        preserveFormatting: true,
        fallbackPolicy: 'delete_and_resend',
        deleteResendMaxAgeHours: 48,
      }),
    ).rejects.toThrow(TelegramEditNotAllowedError);
    expect(mockTelegram.deleteMessage).not.toHaveBeenCalled();

    // 4. delete_and_resend ABORTED if deleteMessage fails (prevents duplicate post!)
    mockTelegram.editMessageText.mockRejectedValueOnce(cantEditError);
    mockTelegram.deleteMessage.mockRejectedValueOnce(
      new TelegrafApiError({
        error_code: 400,
        description: "Bad Request: message can't be deleted",
      }),
    );
    await expect(
      synchronizer.syncEdit({
        editSync: makeEditSync({ fallbackPolicy: 'delete_and_resend' }),
        mapping: makeMapping({ destinationTelegramMessageId: '9001' }),
        incomingMessage: makeIncoming(),
        destination: makeDestination(),
        translation: makeTranslation(),
        preserveFormatting: true,
        fallbackPolicy: 'delete_and_resend',
        deleteResendMaxAgeHours: 48,
      }),
    ).rejects.toThrow(TelegramEditNotAllowedError);
    expect(deliverSpy).not.toHaveBeenCalled();

    // 5. delete_and_resend SUCCEEDS when non-album, < 48h, and delete succeeds first
    mockTelegram.editMessageText.mockRejectedValueOnce(cantEditError);
    mockTelegram.deleteMessage.mockResolvedValueOnce(true);
    const resendRes = await synchronizer.syncEdit({
      editSync: makeEditSync({ fallbackPolicy: 'delete_and_resend' }),
      mapping: makeMapping({ destinationTelegramMessageId: '9001' }),
      incomingMessage: makeIncoming(),
      destination: makeDestination(),
      translation: makeTranslation(),
      preserveFormatting: true,
      fallbackPolicy: 'delete_and_resend',
      deleteResendMaxAgeHours: 48,
    });
    expect(resendRes.status).toBe('fallback_applied');
    expect(resendRes.operation).toBe('fallbackDeleteAndResend');
    expect(resendRes.destinationMessageId).toBe('9555');
    expect(mockTelegram.deleteMessage).toHaveBeenCalledWith('-100555666777', 9001);
    expect(deliverSpy).toHaveBeenCalledTimes(1);
  });
});
