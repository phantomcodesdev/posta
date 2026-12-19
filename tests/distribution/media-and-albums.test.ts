import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TelegramError as TelegrafApiError, type Telegram } from 'telegraf';
import type { Update } from 'telegraf/types';
import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../src/config/logger.js';
import {
  DeliveryStatus,
  DestinationStatus,
  IncomingMessageStatus,
  IncomingMessageType,
  TranslationStatus,
  type Delivery,
  type Destination,
  type IncomingMessage,
  type Translation,
} from '../../src/generated/prisma/client.js';
import {
  TELEGRAM_MAX_CAPTION_LENGTH,
  TelegramInvalidContentError,
  TelegramMediaRestrictionError,
  TelegramMediaTooLargeError,
  TelegramPartialAlbumDeliveryError,
  TelegramUnsupportedMediaError,
  classifyTelegramDeliveryError,
  createTelegramDeliverySender,
  createTempMediaManager,
  planAlbumDeliveryBatches,
  sanitizeMediaFileName,
  type AlbumDeliverySourceItem,
} from '../../src/distribution/index.js';
import { parseChannelPostUpdate } from '../../src/telegram/updates/channel-post.parser.js';

const BASE_CHANNEL_CHAT = {
  id: -1001234567890,
  type: 'channel' as const,
  title: 'Media Source',
  username: 'media_source',
};

function makeDelivery(overrides: Partial<Delivery> = {}): Delivery {
  return {
    id: 'deliv_m1',
    userId: 'user_1',
    incomingMessageId: 'inc_1',
    incomingMediaGroupId: null,
    destinationId: 'dest_1',
    translationId: null,
    idempotencyKey: 'delivery:user_1:inc_1:dest_1',
    telegramDestinationMessageId: null,
    telegramDestinationMessageIds: null,
    destinationMediaGroupId: null,
    status: DeliveryStatus.DELIVERING,
    attemptCount: 1,
    attemptToken: 'tok_1',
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
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeDestination(overrides: Partial<Destination> = {}): Destination {
  return {
    id: 'dest_1',
    userId: 'user_1',
    telegramChannelId: '-100555666777',
    title: 'Dest Channel',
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
    telegramMessageId: '101',
    telegramUpdateId: '1001',
    mediaGroupId: null,
    messageType: IncomingMessageType.PHOTO,
    textContent: null,
    captionContent: null,
    contentFingerprint: null,
    editFingerprint: null,
    editVersion: 0,
    payloadJson: {
      entities: [],
      captionEntities: [],
      hasMediaSpoiler: false,
      showCaptionAboveMedia: false,
      receivedByBotId: '999',
      media: { kind: 'photo', fileId: 'photo_file_1', fileUniqueId: 'u_photo_1' },
    },
    status: IncomingMessageStatus.PROCESSED,
    sourcePublishedAt: new Date(),
    sourceEditedAt: null,
    receivedAt: new Date(),
    processedAt: new Date(),
    contentPurgedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeTranslation(overrides: Partial<Translation> = {}): Translation {
  return {
    id: 'tr_1',
    sourceIncomingMessageId: 'inc_1',
    contentFingerprint: 'fp_1',
    configFingerprint: 'default',
    sourceLanguage: 'en',
    targetLanguage: 'es',
    provider: 'openai:gpt-4o-mini',
    status: TranslationStatus.COMPLETED,
    translatedContent: 'Texto traducido',
    sameLanguageBypass: false,
    durationMs: 110,
    errorCode: null,
    errorMessage: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe('Phase 13: Extended Media Parser (video_note, sticker, rich metadata)', () => {
  it('parses video_note, sticker, and rich media flags accurately', () => {
    const videoNoteUpdate: Update = {
      update_id: 3001,
      channel_post: {
        message_id: 201,
        date: 1_760_000_000,
        chat: BASE_CHANNEL_CHAT,
        video_note: {
          file_id: 'vnote_file_1',
          file_unique_id: 'u_vnote_1',
          length: 240,
          duration: 18,
          file_size: 540_000,
        },
      },
    };
    const parsedVideoNote = parseChannelPostUpdate(videoNoteUpdate);
    expect(parsedVideoNote.ok).toBe(true);
    if (parsedVideoNote.ok) {
      expect(parsedVideoNote.post.messageType).toBe(IncomingMessageType.VIDEO_NOTE);
      expect(parsedVideoNote.post.media).toMatchObject({
        kind: 'video_note',
        fileId: 'vnote_file_1',
        length: 240,
        duration: 18,
      });
    }

    const stickerUpdate: Update = {
      update_id: 3002,
      channel_post: {
        message_id: 202,
        date: 1_760_000_005,
        chat: BASE_CHANNEL_CHAT,
        sticker: {
          file_id: 'stk_file_1',
          file_unique_id: 'u_stk_1',
          type: 'regular',
          width: 512,
          height: 512,
          is_animated: false,
          is_video: false,
          emoji: '🚀',
          set_name: 'rocket_pack',
        },
      },
    };
    const parsedSticker = parseChannelPostUpdate(stickerUpdate);
    expect(parsedSticker.ok).toBe(true);
    if (parsedSticker.ok) {
      expect(parsedSticker.post.messageType).toBe(IncomingMessageType.STICKER);
      expect(parsedSticker.post.media).toMatchObject({
        kind: 'sticker',
        fileId: 'stk_file_1',
        emoji: '🚀',
        setName: 'rocket_pack',
      });
    }
  });
});

describe('Phase 13: Album Planner (ordering, deduplication, compatibility families, >10 splitting)', () => {
  const mkAlbumItem = (
    id: string,
    msgId: string,
    kind: 'photo' | 'video' | 'document' | 'audio' | 'animation',
    itemOrder: number,
  ): AlbumDeliverySourceItem => ({
    incomingMessage: makeIncoming({
      id,
      telegramMessageId: msgId,
      messageType:
        kind === 'photo'
          ? IncomingMessageType.PHOTO
          : kind === 'video'
            ? IncomingMessageType.VIDEO
            : kind === 'document'
              ? IncomingMessageType.DOCUMENT
              : kind === 'audio'
                ? IncomingMessageType.AUDIO
                : IncomingMessageType.ANIMATION,
      payloadJson: {
        entities: [],
        captionEntities: [],
        receivedByBotId: '999',
        media: { kind, fileId: `file_${id}`, fileUniqueId: `uniq_${id}` },
      },
    }),
    translation: null,
    itemOrder,
  });

  it('sorts out-of-order mixed photo+video items numerically, deduplicates, and plans one unified media_group', () => {
    const batches = planAlbumDeliveryBatches([
      mkAlbumItem('m3', '303', 'video', 2),
      mkAlbumItem('m1', '301', 'photo', 0),
      mkAlbumItem('m2', '302', 'photo', 1),
      mkAlbumItem('m2', '302', 'photo', 1), // duplicate
    ]);

    expect(batches).toHaveLength(1);
    expect(batches[0]?.kind).toBe('media_group');
    if (batches[0]?.kind === 'media_group') {
      expect(batches[0].family).toBe('visual');
      expect(batches[0].items.map((i) => i.incomingMessage.telegramMessageId)).toEqual([
        '301',
        '302',
        '303',
      ]);
    }
  });

  it('partitions incompatible families (visual vs document) and >10-item albums cleanly without dangling 1-item tails', () => {
    const incompatible = planAlbumDeliveryBatches([
      mkAlbumItem('p1', '401', 'photo', 0),
      mkAlbumItem('p2', '402', 'photo', 1),
      mkAlbumItem('d1', '403', 'document', 2),
      mkAlbumItem('d2', '404', 'document', 3),
    ]);

    expect(incompatible).toHaveLength(2);
    expect(incompatible[0]?.kind === 'media_group' && incompatible[0].family).toBe('visual');
    expect(incompatible[1]?.kind === 'media_group' && incompatible[1].family).toBe('document');

    // 11 photos -> 9 + 2 (never 10 + 1!)
    const elevenPhotos = Array.from({ length: 11 }, (_, idx) =>
      mkAlbumItem(`p${idx}`, String(500 + idx), 'photo', idx),
    );
    const splitBatches = planAlbumDeliveryBatches(elevenPhotos);
    expect(splitBatches).toHaveLength(2);
    expect(splitBatches[0]?.kind === 'media_group' && splitBatches[0].items.length).toBe(9);
    expect(splitBatches[1]?.kind === 'media_group' && splitBatches[1].items.length).toBe(2);
  });
});

describe('Phase 13: TempMediaManager (sanitization, size caps, guaranteed cleanup & sweeping)', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });

  it('sanitizes filenames against path traversal, streams safely, cleans up even on error, and sweeps stale files', async () => {
    expect(sanitizeMediaFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeMediaFileName('Q4 Report (Final).pdf')).toBe('Q4 Report _Final_.pdf');
    expect(sanitizeMediaFileName('')).toBe('media.bin');

    const tempRoot = await mkdtemp(path.join(tmpdir(), 'posta-p13-test-'));
    try {
      const manager = createTempMediaManager({
        logger,
        rootDir: tempRoot,
        maxDownloadBytes: 2_048,
        maxUploadBytes: 2_048,
        fetchImpl: () =>
          Promise.resolve(
            new Response(new Uint8Array(256).fill(65), {
              status: 200,
              headers: { 'content-length': '256' },
            }),
          ),
      });

      const mockTelegram = {
        getFile: vi
          .fn()
          .mockResolvedValue({ file_id: 'f1', file_path: 'docs/report.pdf', file_size: 256 }),
        getFileLink: vi
          .fn()
          .mockResolvedValue(new URL('https://api.telegram.org/file/bot/docs/report.pdf')),
      } as unknown as Telegram;

      // Guaranteed cleanup even when upload callback throws!
      await expect(
        manager.withDownloadedTelegramFile(
          { telegram: mockTelegram, fileId: 'f1', fileName: '../secret/report.pdf' },
          (file) => {
            expect(file.fileName).toBe('report.pdf');
            expect(file.byteSize).toBe(256);
            return Promise.reject(new Error('Simulated upload failure'));
          },
        ),
      ).rejects.toThrow('Simulated upload failure');

      expect(await readdir(tempRoot)).toHaveLength(0);

      // Enforces byte cap BEFORE downloading!
      await expect(
        manager.withDownloadedTelegramFile(
          { telegram: mockTelegram, fileId: 'f_big', expectedFileSize: 50_000 },
          () => Promise.resolve('unreachable'),
        ),
      ).rejects.toBeInstanceOf(TelegramMediaTooLargeError);

      // Sweeps stale files older than maxAgeMs.
      const staleFile = path.join(tempRoot, 'stale-upload.bin');
      await writeFile(staleFile, 'old');
      const oldDate = new Date(Date.now() - 60_000);
      await utimes(staleFile, oldDate, oldDate);

      const swept = await manager.sweepStaleFiles(5_000);
      expect(swept).toBe(1);
      expect(await readdir(tempRoot)).toHaveLength(0);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

describe('Phase 13: TelegramDeliverySender extended media, albums, error classification & partial-failure safety', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });

  it('delivers video_note, sticker, and rejects OTHER as TelegramUnsupportedMediaError', async () => {
    const sendVideoNote = vi.fn().mockResolvedValue({ message_id: 801 });
    const sendSticker = vi.fn().mockResolvedValue({ message_id: 802 });

    const sender = createTelegramDeliverySender({
      telegram: { sendVideoNote, sendSticker } as unknown as Telegram,
      getBotId: () => '999',
      logger,
    });

    const vnRes = await sender.deliver({
      delivery: makeDelivery(),
      incomingMessage: makeIncoming({
        messageType: IncomingMessageType.VIDEO_NOTE,
        payloadJson: {
          entities: [],
          captionEntities: [],
          receivedByBotId: '999',
          media: {
            kind: 'video_note',
            fileId: 'vn_1',
            fileUniqueId: 'u_vn_1',
            duration: 15,
            length: 240,
          },
        },
      }),
      destination: makeDestination(),
      translation: null,
      attemptToken: 'tok_vn',
    });
    expect(vnRes.telegramDestinationMessageId).toBe('801');
    expect(sendVideoNote).toHaveBeenCalledWith('-100555666777', 'vn_1', {
      duration: 15,
      length: 240,
    });

    const stkRes = await sender.deliver({
      delivery: makeDelivery(),
      incomingMessage: makeIncoming({
        messageType: IncomingMessageType.STICKER,
        payloadJson: {
          entities: [],
          captionEntities: [],
          receivedByBotId: '999',
          media: { kind: 'sticker', fileId: 'stk_1', fileUniqueId: 'u_stk_1', emoji: '🔥' },
        },
      }),
      destination: makeDestination(),
      translation: null,
      attemptToken: 'tok_stk',
    });
    expect(stkRes.telegramDestinationMessageId).toBe('802');
    expect(sendSticker).toHaveBeenCalledWith('-100555666777', 'stk_1', { emoji: '🔥' });

    await expect(
      sender.deliver({
        delivery: makeDelivery(),
        incomingMessage: makeIncoming({
          messageType: IncomingMessageType.OTHER,
          payloadJson: { entities: [], captionEntities: [], media: null },
        }),
        destination: makeDestination(),
        translation: null,
        attemptToken: 'tok_other',
      }),
    ).rejects.toBeInstanceOf(TelegramUnsupportedMediaError);
  });

  it('delivers mixed photo+video album via sendMediaGroup, chains long translated caption (>1024 chars), and tracks every message ID', async () => {
    const sendMediaGroup = vi.fn().mockResolvedValue([
      { message_id: 901, media_group_id: 'dest_mg_777' },
      { message_id: 902, media_group_id: 'dest_mg_777' },
    ]);
    const sendMessage = vi.fn().mockResolvedValue({ message_id: 903 });

    const sender = createTelegramDeliverySender({
      telegram: { sendMediaGroup, sendMessage } as unknown as Telegram,
      getBotId: () => '999',
      logger,
    });

    const longCaption = 'Descripción larga del álbum. '.repeat(50); // > 1024 chars
    expect(longCaption.length).toBeGreaterThan(TELEGRAM_MAX_CAPTION_LENGTH);

    const item1 = makeIncoming({
      id: 'inc_a1',
      telegramMessageId: '1001',
      messageType: IncomingMessageType.PHOTO,
      captionContent: 'Source long caption',
      payloadJson: {
        entities: [],
        captionEntities: [],
        hasMediaSpoiler: true,
        receivedByBotId: '999',
        media: { kind: 'photo', fileId: 'album_photo_1', fileUniqueId: 'u_ap_1' },
      },
    });
    const item2 = makeIncoming({
      id: 'inc_a2',
      telegramMessageId: '1002',
      messageType: IncomingMessageType.VIDEO,
      payloadJson: {
        entities: [],
        captionEntities: [],
        receivedByBotId: '999',
        media: {
          kind: 'video',
          fileId: 'album_video_2',
          fileUniqueId: 'u_av_2',
          width: 1920,
          height: 1080,
          duration: 14,
          supportsStreaming: true,
        },
      },
    });

    const response = await sender.deliver({
      delivery: makeDelivery({ incomingMediaGroupId: 'mg_db_1' }),
      incomingMessage: item1,
      destination: makeDestination(),
      translation: makeTranslation({ translatedContent: longCaption }),
      attemptToken: 'tok_album',
      preserveFormatting: true,
      albumItems: [
        {
          incomingMessage: item1,
          translation: makeTranslation({ translatedContent: longCaption }),
          itemOrder: 0,
        },
        { incomingMessage: item2, translation: null, itemOrder: 1 },
      ],
    });

    expect(sendMediaGroup).toHaveBeenCalledTimes(1);
    const sentMediaArg = sendMediaGroup.mock.calls[0]?.[1] as Array<Record<string, unknown>>;
    expect(sentMediaArg).toHaveLength(2);
    expect(sentMediaArg[0]).toMatchObject({
      type: 'photo',
      media: 'album_photo_1',
      has_spoiler: true,
    });
    // Oversized caption omitted from InputMedia and delivered intact via reply sendMessage!
    expect(sentMediaArg[0]?.['caption']).toBeUndefined();
    expect(sentMediaArg[1]).toMatchObject({
      type: 'video',
      media: 'album_video_2',
      width: 1920,
      height: 1080,
      duration: 14,
      supports_streaming: true,
    });

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]?.[2]).toMatchObject({
      parse_mode: 'HTML',
      reply_parameters: { message_id: 901 },
    });

    expect(response.telegramDestinationMessageId).toBe('901');
    expect(response.destinationMediaGroupId).toBe('dest_mg_777');
    expect(response.telegramDestinationMessageIds).toEqual(['901', '902', '903']);
    expect(response.deliveredItems).toEqual([
      {
        incomingMessageId: 'inc_a1',
        sourceTelegramMessageId: '1001',
        destinationTelegramMessageId: '901',
        destinationMediaGroupId: 'dest_mg_777',
        itemOrder: 0,
      },
      {
        incomingMessageId: 'inc_a2',
        sourceTelegramMessageId: '1002',
        destinationTelegramMessageId: '902',
        destinationMediaGroupId: 'dest_mg_777',
        itemOrder: 1,
      },
    ]);
  });

  it('throws TelegramPartialAlbumDeliveryError with sent receipts when batch 2 fails after batch 1 succeeds', async () => {
    const sendMediaGroup = vi
      .fn()
      .mockResolvedValueOnce([
        { message_id: 951, media_group_id: 'dest_mg_p1' },
        { message_id: 952, media_group_id: 'dest_mg_p1' },
      ])
      .mockRejectedValueOnce(
        new TelegrafApiError({ error_code: 503, description: 'Service Unavailable' }),
      );

    const sender = createTelegramDeliverySender({
      telegram: { sendMediaGroup } as unknown as Telegram,
      getBotId: () => '999',
      logger,
    });

    const mk = (id: string, msgId: string, kind: 'photo' | 'document', order: number) => ({
      incomingMessage: makeIncoming({
        id,
        telegramMessageId: msgId,
        messageType: kind === 'photo' ? IncomingMessageType.PHOTO : IncomingMessageType.DOCUMENT,
        payloadJson: {
          entities: [],
          captionEntities: [],
          receivedByBotId: '999',
          media: { kind, fileId: `file_${id}`, fileUniqueId: `u_${id}` },
        },
      }),
      translation: null,
      itemOrder: order,
    });

    let caught: unknown;
    try {
      await sender.deliver({
        delivery: makeDelivery({ incomingMediaGroupId: 'mg_partial' }),
        incomingMessage: makeIncoming({ id: 'p1', telegramMessageId: '1' }),
        destination: makeDestination(),
        translation: null,
        attemptToken: 'tok_partial',
        albumItems: [
          mk('p1', '1', 'photo', 0),
          mk('p2', '2', 'photo', 1),
          mk('d1', '3', 'document', 2),
          mk('d2', '4', 'document', 3),
        ],
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(TelegramPartialAlbumDeliveryError);
    const partialErr = caught as TelegramPartialAlbumDeliveryError;
    expect(partialErr.retryable).toBe(false);
    expect(partialErr.ambiguous).toBe(true);
    expect(partialErr.destinationMediaGroupId).toBe('dest_mg_p1');
    expect(partialErr.sentItems.map((i) => i.destinationTelegramMessageId)).toEqual(['951', '952']);
  });

  it('uses safe temporary-file re-upload fallback when Telegram rejects direct file_id and classifies media errors', async () => {
    expect(
      classifyTelegramDeliveryError(
        new TelegrafApiError({ error_code: 413, description: 'Request Entity Too Large' }),
      ),
    ).toBeInstanceOf(TelegramMediaTooLargeError);
    expect(
      classifyTelegramDeliveryError(
        new TelegrafApiError({
          error_code: 400,
          description: 'Bad Request: CHAT_SEND_PHOTOS_FORBIDDEN',
        }),
      ),
    ).toBeInstanceOf(TelegramMediaRestrictionError);

    const tempRoot = await mkdtemp(path.join(tmpdir(), 'posta-reup-'));
    try {
      const tempMediaManager = createTempMediaManager({
        logger,
        rootDir: tempRoot,
        fetchImpl: () =>
          Promise.resolve(
            new Response(new Uint8Array([1, 2, 3, 4]), {
              status: 200,
              headers: { 'content-length': '4' },
            }),
          ),
      });

      const sendDocument = vi
        .fn()
        .mockRejectedValueOnce(
          new TelegrafApiError({
            error_code: 400,
            description: 'Bad Request: wrong type of the file identifier',
          }),
        )
        .mockResolvedValueOnce({ message_id: 980 });

      const mockTelegram = {
        sendDocument,
        getFile: vi
          .fn()
          .mockResolvedValue({ file_id: 'doc_reup', file_path: 'docs/spec.pdf', file_size: 4 }),
        getFileLink: vi
          .fn()
          .mockResolvedValue(new URL('https://api.telegram.org/file/bot/docs/spec.pdf')),
      } as unknown as Telegram;

      const sender = createTelegramDeliverySender({
        telegram: mockTelegram,
        getBotId: () => '999',
        logger,
        tempMediaManager,
      });

      const res = await sender.deliver({
        delivery: makeDelivery(),
        incomingMessage: makeIncoming({
          messageType: IncomingMessageType.DOCUMENT,
          payloadJson: {
            entities: [],
            captionEntities: [],
            receivedByBotId: '999',
            media: {
              kind: 'document',
              fileId: 'doc_reup',
              fileUniqueId: 'u_doc_reup',
              fileName: 'spec.pdf',
              fileSize: 4,
            },
          },
        }),
        destination: makeDestination(),
        translation: null,
        attemptToken: 'tok_reup',
      });

      expect(res.telegramDestinationMessageId).toBe('980');
      expect(sendDocument).toHaveBeenCalledTimes(2);
      expect(sendDocument.mock.calls[0]?.[1]).toBe('doc_reup');
      expect(sendDocument.mock.calls[1]?.[1]).toMatchObject({ filename: 'spec.pdf' });
      // Temp file strictly removed immediately after re-upload!
      expect(await readdir(tempRoot)).toHaveLength(0);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('rejects failed media upload with invalid file identifier cleanly as TelegramInvalidContentError', async () => {
    const sendPhoto = vi.fn().mockRejectedValue(
      new TelegrafApiError({
        error_code: 400,
        description: 'Bad Request: wrong file identifier/HTTP URL specified',
      }),
    );

    const sender = createTelegramDeliverySender({
      telegram: { sendPhoto } as unknown as Telegram,
      getBotId: () => '999',
      logger,
    });

    await expect(
      sender.deliver({
        delivery: makeDelivery(),
        incomingMessage: makeIncoming(),
        destination: makeDestination(),
        translation: null,
        attemptToken: 'tok_bad_file',
      }),
    ).rejects.toBeInstanceOf(TelegramInvalidContentError);
  });
});
