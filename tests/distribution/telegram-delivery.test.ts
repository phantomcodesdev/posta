import { describe, expect, it, vi } from 'vitest';
import { TelegramError as TelegrafApiError, type Telegram } from 'telegraf';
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
  InvalidDeliveryStateTransitionError,
  TELEGRAM_MAX_CAPTION_LENGTH,
  TELEGRAM_MAX_MESSAGE_LENGTH,
  TelegramAmbiguousTimeoutError,
  TelegramBotAuthError,
  TelegramDestinationAccessError,
  TelegramInvalidContentError,
  TelegramInvalidDestinationError,
  TelegramPermissionError,
  TelegramRateLimitError,
  TelegramServerError,
  TelegramTransientNetworkError,
  assertValidDeliveryTransition,
  classifyTelegramDeliveryError,
  createTelegramDeliverySender,
  createTelegramRateLimiter,
  escapeTelegramHtml,
  formatTranslatedTextAsTelegramHtml,
  isTerminalDeliveryStatus,
  isValidDeliveryTransition,
  prepareFormattedTelegramTextParts,
  renderEntitiesToTelegramHtml,
  splitPlainTextForTelegram,
  toCanonicalDeliveryState,
} from '../../src/distribution/index.js';

function makeDelivery(overrides: Partial<Delivery> = {}): Delivery {
  return {
    id: 'deliv_1',
    userId: 'user_1',
    incomingMessageId: 'inc_1',
    incomingMediaGroupId: null,
    destinationId: 'dest_1',
    translationId: 'tr_1',
    idempotencyKey: 'delivery:user_1:inc_1:dest_1',
    status: DeliveryStatus.DELIVERING,
    attemptCount: 1,
    attemptToken: 'tok_1',
    claimedAt: new Date(),
    externalSendStartedAt: new Date(),
    externalSendCompletedAt: null,
    telegramDestinationMessageId: null,
    telegramDestinationMessageIds: null,
    destinationMediaGroupId: null,
    lastError: null,
    reconciliationNote: null,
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
    telegramChannelId: '-1001234567890',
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
    telegramChannelId: '-100999888777',
    telegramMessageId: '42',
    telegramUpdateId: '1001',
    mediaGroupId: null,
    messageType: IncomingMessageType.TEXT,
    textContent: 'Hello <world> & friends',
    captionContent: null,
    contentFingerprint: 'fp_1',
    editFingerprint: null,
    editVersion: 0,
    payloadJson: { entities: [], captionEntities: [], media: null, hasMediaSpoiler: false },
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
    translatedContent: 'Hola <mundo> & amigos',
    sameLanguageBypass: false,
    durationMs: 120,
    errorCode: null,
    errorMessage: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe('Phase 12: Delivery state machine', () => {
  it('enforces valid lifecycle transitions and rejects mutations from terminal states', () => {
    expect(isValidDeliveryTransition(DeliveryStatus.PENDING, DeliveryStatus.QUEUED)).toBe(true);
    expect(isValidDeliveryTransition(DeliveryStatus.QUEUED, DeliveryStatus.DELIVERING)).toBe(true);
    expect(isValidDeliveryTransition(DeliveryStatus.DELIVERING, DeliveryStatus.DELIVERED)).toBe(
      true,
    );
    expect(isValidDeliveryTransition(DeliveryStatus.DELIVERING, DeliveryStatus.RETRYING)).toBe(
      true,
    );
    expect(isValidDeliveryTransition(DeliveryStatus.DELIVERING, DeliveryStatus.UNCERTAIN)).toBe(
      true,
    );
    expect(isValidDeliveryTransition(DeliveryStatus.UNCERTAIN, DeliveryStatus.DELIVERED)).toBe(
      true,
    );
    expect(isValidDeliveryTransition(DeliveryStatus.PENDING, DeliveryStatus.CANCELLED)).toBe(true);
    expect(isValidDeliveryTransition(DeliveryStatus.RETRYING, DeliveryStatus.CANCELLED)).toBe(true);

    for (const terminal of [
      DeliveryStatus.DELIVERED,
      DeliveryStatus.FAILED,
      DeliveryStatus.SKIPPED,
      DeliveryStatus.CANCELLED,
    ]) {
      expect(isTerminalDeliveryStatus(terminal)).toBe(true);
      expect(isValidDeliveryTransition(terminal, DeliveryStatus.DELIVERING)).toBe(false);
      expect(isValidDeliveryTransition(terminal, DeliveryStatus.RETRYING)).toBe(false);
      expect(() => {
        assertValidDeliveryTransition(terminal, DeliveryStatus.DELIVERING);
      }).toThrow(InvalidDeliveryStateTransitionError);
    }

    expect(isTerminalDeliveryStatus(DeliveryStatus.UNCERTAIN)).toBe(false);
    expect(toCanonicalDeliveryState(DeliveryStatus.DELIVERING)).toBe('processing');
    expect(toCanonicalDeliveryState(DeliveryStatus.DELIVERED)).toBe('sent');
    expect(toCanonicalDeliveryState(DeliveryStatus.CANCELLED)).toBe('cancelled');
  });
});

describe('Phase 12: Telegram HTML formatting, entity rendering & splitting', () => {
  it('escapes HTML special characters strictly', () => {
    expect(escapeTelegramHtml('a < b && c > d')).toBe('a &lt; b &amp;&amp; c &gt; d');
  });

  it('renders UTF-16 Telegram MessageEntity spans accurately with emojis and nested tags', () => {
    // '🚀 ' is 3 UTF-16 code units (surrogate pair + space)
    const text = '🚀 Launch Guide & <Beta>';
    const html = renderEntitiesToTelegramHtml(text, [
      { type: 'bold', offset: 3, length: 12 }, // 'Launch Guide'
      { type: 'italic', offset: 10, length: 5 }, // 'Guide' nested inside bold
      { type: 'text_link', offset: 3, length: 6, url: 'https://example.com/a?x=1&y=2' },
    ]);

    expect(html).toBe(
      '🚀 <b><a href="https://example.com/a?x=1&amp;y=2">Launch</a> <i>Guide</i></b> &amp; &lt;Beta&gt;',
    );
  });

  it('skips unsafe link protocols and crossing entity spans cleanly', () => {
    const html = renderEntitiesToTelegramHtml('Hello World Test', [
      { type: 'bold', offset: 0, length: 11 }, // 'Hello World'
      { type: 'italic', offset: 6, length: 10 }, // crosses bold end -> skipped safely
      { type: 'text_link', offset: 0, length: 5, url: 'javascript:alert(1)' },
    ]);

    expect(html).toBe('<b>Hello World</b> Test');
  });

  it('preserves code blocks, inline code, and balanced bold in translated text while escaping HTML', () => {
    const translated = [
      'Check **Release <v2>** & run `npm test <all>`',
      '```ts',
      'const x = a < b && c > d;',
      '```',
    ].join('\n');

    const html = formatTranslatedTextAsTelegramHtml(translated, true);
    expect(html).toContain('<b>Release &lt;v2&gt;</b>');
    expect(html).toContain('<code>npm test &lt;all&gt;</code>');
    expect(html).toContain(
      '<pre><code class="language-ts">const x = a &lt; b &amp;&amp; c &gt; d;</code></pre>',
    );

    const plain = formatTranslatedTextAsTelegramHtml(translated, false);
    expect(plain).not.toContain('<b>');
    expect(plain).toContain('&lt;v2&gt;');
  });

  it('splits >4096 char text cleanly without breaking UTF-16 surrogate pairs or exceeding Telegram limits', () => {
    const longParagraph = `Update 🚀 ${'word '.repeat(450)}end.`;
    const fullText = `${longParagraph}\n\n${longParagraph}\n\n${longParagraph}`;

    const plainParts = splitPlainTextForTelegram(fullText, 2_000);
    expect(plainParts.length).toBeGreaterThan(2);
    for (const part of plainParts) {
      expect(part.length).toBeLessThanOrEqual(2_000);
    }

    const prepared = prepareFormattedTelegramTextParts({
      rawText: fullText,
      isUnchangedSource: false,
      sourceEntities: [],
      preserveFormatting: true,
      maxRenderedLength: TELEGRAM_MAX_MESSAGE_LENGTH,
    });
    expect(prepared.parts.length).toBeGreaterThan(1);
    for (const part of prepared.parts) {
      expect(part.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
    }
  });
});

describe('Phase 12: Telegram error classification', () => {
  it('classifies Telegram Bot API HTTP errors accurately into permanent, retryable, and rate-limit classes', () => {
    const e429 = classifyTelegramDeliveryError(
      new TelegrafApiError({
        error_code: 429,
        description: 'Too Many Requests: retry after 12',
        parameters: { retry_after: 12 },
      }),
    );
    expect(e429).toBeInstanceOf(TelegramRateLimitError);
    expect(e429.retryable).toBe(true);
    expect(e429.retryAfterMs).toBe(12_000);

    const e403 = classifyTelegramDeliveryError(
      new TelegrafApiError({
        error_code: 403,
        description: 'Forbidden: bot was kicked from the channel chat',
      }),
    );
    expect(e403).toBeInstanceOf(TelegramDestinationAccessError);
    expect(e403.retryable).toBe(false);
    expect(e403.revokeDestinationPermission).toBe(true);

    const e400Perm = classifyTelegramDeliveryError(
      new TelegrafApiError({
        error_code: 400,
        description: 'Bad Request: not enough rights to send text messages to the chat',
      }),
    );
    expect(e400Perm).toBeInstanceOf(TelegramPermissionError);
    expect(e400Perm.retryable).toBe(false);
    expect(e400Perm.revokeDestinationPermission).toBe(true);

    const e400Dest = classifyTelegramDeliveryError(
      new TelegrafApiError({
        error_code: 400,
        description: 'Bad Request: chat not found',
      }),
    );
    expect(e400Dest).toBeInstanceOf(TelegramInvalidDestinationError);
    expect(e400Dest.revokeDestinationPermission).toBe(true);

    const e400Content = classifyTelegramDeliveryError(
      new TelegrafApiError({
        error_code: 400,
        description: 'Bad Request: wrong file identifier/HTTP URL specified',
      }),
    );
    expect(e400Content).toBeInstanceOf(TelegramInvalidContentError);
    expect(e400Content.retryable).toBe(false);
    expect(e400Content.revokeDestinationPermission).toBe(false);

    const e401 = classifyTelegramDeliveryError(
      new TelegrafApiError({
        error_code: 401,
        description: 'Unauthorized',
      }),
    );
    expect(e401).toBeInstanceOf(TelegramBotAuthError);
    expect(e401.retryable).toBe(false);

    const e503 = classifyTelegramDeliveryError(
      new TelegrafApiError({
        error_code: 503,
        description: 'Service Unavailable',
      }),
    );
    expect(e503).toBeInstanceOf(TelegramServerError);
    expect(e503.retryable).toBe(true);
  });

  it('distinguishes pre-connect transient errors from mid-flight ambiguous timeouts', () => {
    const dnsErr = Object.assign(new Error('getaddrinfo ENOTFOUND api.telegram.org'), {
      code: 'ENOTFOUND',
    });
    const classifiedDns = classifyTelegramDeliveryError(dnsErr);
    expect(classifiedDns).toBeInstanceOf(TelegramTransientNetworkError);
    expect(classifiedDns.retryable).toBe(true);
    expect(classifiedDns.ambiguous).toBe(false);

    const socketHangup = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const classifiedTimeout = classifyTelegramDeliveryError(socketHangup);
    expect(classifiedTimeout).toBeInstanceOf(TelegramAmbiguousTimeoutError);
    expect(classifiedTimeout.retryable).toBe(false);
    expect(classifiedTimeout.ambiguous).toBe(true);
  });
});

describe('Phase 12: Per-chat rate limiter & retry_after coordinator', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });

  it('paces back-to-back sends to the same channel while allowing different channels concurrently', async () => {
    const limiter = createTelegramRateLimiter({
      logger,
      perChatMinIntervalMs: 300,
      retryAfterJitterMs: 0,
    });

    const firstA = await limiter.acquireChatSlot('-100111');
    const secondA = await limiter.acquireChatSlot('-100111');
    const firstB = await limiter.acquireChatSlot('-100222');

    expect(firstA.allowed).toBe(true);
    expect(secondA.allowed).toBe(false);
    expect(secondA.reason).toBe('per_chat_pace');
    expect(secondA.delayMs).toBeGreaterThan(0);
    expect(firstB.allowed).toBe(true);
  });

  it('records 429 retry_after cooldowns per destination without blocking other channels', async () => {
    const limiter = createTelegramRateLimiter({
      logger,
      perChatMinIntervalMs: 0,
      retryAfterJitterMs: 0,
    });

    await limiter.recordRetryAfter('-100333', 1_500);
    const blocked = await limiter.acquireChatSlot('-100333');
    const unblocked = await limiter.acquireChatSlot('-100444');

    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toBe('cooldown');
    expect(blocked.delayMs).toBeGreaterThan(500);
    expect(unblocked.allowed).toBe(true);
    expect(await limiter.getCooldownRemainingMs('-100333')).toBeGreaterThan(0);
  });
});

describe('Phase 12: TelegramDeliverySender', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });

  it('delivers HTML-formatted text and splits >4096 char posts into chained sendMessage calls', async () => {
    let nextMessageId = 500;
    const sendMessage = vi.fn().mockImplementation(() => {
      nextMessageId += 1;
      return Promise.resolve({ message_id: nextMessageId });
    });

    const mockTelegram = { sendMessage } as unknown as Telegram;
    const sender = createTelegramDeliverySender({
      telegram: mockTelegram,
      getBotId: () => '999',
      logger,
    });

    const longTranslated = `${'Alpha beta gamma delta. '.repeat(200)}\n\n${'Second section text. '.repeat(120)}`;
    const result = await sender.deliver({
      delivery: makeDelivery(),
      incomingMessage: makeIncoming(),
      destination: makeDestination(),
      translation: makeTranslation({ translatedContent: longTranslated }),
      attemptToken: 'tok_1',
      preserveFormatting: true,
    });

    expect(result.telegramDestinationMessageId).toBe('501');
    expect(sendMessage).toHaveBeenCalledTimes(3);
    for (let i = 0; i < sendMessage.mock.calls.length; i += 1) {
      expect(sendMessage.mock.calls[i]?.[0]).toBe('-1001234567890');
      expect((sendMessage.mock.calls[i]?.[1] as string).length).toBeLessThanOrEqual(
        TELEGRAM_MAX_MESSAGE_LENGTH,
      );
      if (i > 0) {
        expect(sendMessage.mock.calls[i]?.[2]).toMatchObject({
          parse_mode: 'HTML',
          reply_parameters: { message_id: 501 },
        });
      }
    }
  });

  it('delivers all native media types reusing file_id directly and handles overflow captions (>1024 chars)', async () => {
    const sendPhoto = vi.fn().mockResolvedValue({ message_id: 701 });
    const sendVideo = vi.fn().mockResolvedValue({ message_id: 702 });
    const sendDocument = vi.fn().mockResolvedValue({ message_id: 703 });
    const sendAudio = vi.fn().mockResolvedValue({ message_id: 704 });
    const sendAnimation = vi.fn().mockResolvedValue({ message_id: 705 });
    const sendVoice = vi.fn().mockResolvedValue({ message_id: 706 });
    const sendMessage = vi.fn().mockResolvedValue({ message_id: 707 });

    const mockTelegram = {
      sendPhoto,
      sendVideo,
      sendDocument,
      sendAudio,
      sendAnimation,
      sendVoice,
      sendMessage,
    } as unknown as Telegram;

    const sender = createTelegramDeliverySender({
      telegram: mockTelegram,
      getBotId: () => '777',
      logger,
    });

    const cases: Array<{
      type: IncomingMessageType;
      kind: 'photo' | 'video' | 'document' | 'audio' | 'animation' | 'voice';
      expectedId: string;
    }> = [
      { type: IncomingMessageType.PHOTO, kind: 'photo', expectedId: '701' },
      { type: IncomingMessageType.VIDEO, kind: 'video', expectedId: '702' },
      { type: IncomingMessageType.DOCUMENT, kind: 'document', expectedId: '703' },
      { type: IncomingMessageType.AUDIO, kind: 'audio', expectedId: '704' },
      { type: IncomingMessageType.ANIMATION, kind: 'animation', expectedId: '705' },
      { type: IncomingMessageType.VOICE, kind: 'voice', expectedId: '706' },
    ];

    for (const testCase of cases) {
      const res = await sender.deliver({
        delivery: makeDelivery(),
        incomingMessage: makeIncoming({
          messageType: testCase.type,
          textContent: null,
          captionContent: 'Caption',
          payloadJson: {
            entities: [],
            captionEntities: [],
            hasMediaSpoiler: testCase.kind === 'photo',
            receivedByBotId: '777',
            media: {
              kind: testCase.kind,
              fileId: `file_${testCase.kind}_123`,
              fileUniqueId: `uniq_${testCase.kind}_123`,
            },
          },
        }),
        destination: makeDestination(),
        translation: makeTranslation({ translatedContent: 'Subtítulo' }),
        attemptToken: 'tok_media',
      });
      expect(res.telegramDestinationMessageId).toBe(testCase.expectedId);
    }

    expect(sendPhoto).toHaveBeenCalledWith('-1001234567890', 'file_photo_123', {
      caption: 'Subtítulo',
      parse_mode: 'HTML',
      has_spoiler: true,
    });
    expect(sendDocument).toHaveBeenCalledWith('-1001234567890', 'file_document_123', {
      caption: 'Subtítulo',
      parse_mode: 'HTML',
    });

    // Overflow caption (> 1024 chars): sends photo cleanly without caption, then chains sendMessage!
    sendPhoto.mockClear();
    sendMessage.mockClear();
    const longCaption = 'Detalle importante. '.repeat(70); // > 1024 chars
    expect(longCaption.length).toBeGreaterThan(TELEGRAM_MAX_CAPTION_LENGTH);

    await sender.deliver({
      delivery: makeDelivery(),
      incomingMessage: makeIncoming({
        messageType: IncomingMessageType.PHOTO,
        textContent: null,
        captionContent: longCaption,
        payloadJson: {
          entities: [],
          captionEntities: [],
          hasMediaSpoiler: false,
          receivedByBotId: '777',
          media: { kind: 'photo', fileId: 'file_photo_overflow', fileUniqueId: 'uniq_ov' },
        },
      }),
      destination: makeDestination(),
      translation: makeTranslation({ translatedContent: longCaption }),
      attemptToken: 'tok_ov',
    });

    expect(sendPhoto).toHaveBeenCalledWith('-1001234567890', 'file_photo_overflow', {});
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]?.[2]).toMatchObject({
      parse_mode: 'HTML',
      reply_parameters: { message_id: 701 },
    });
  });

  it('rejects cross-bot file_id reuse with TelegramInvalidContentError and wraps send timeouts as TelegramAmbiguousTimeoutError', async () => {
    const sendPhoto = vi.fn();
    const sendMessage = vi.fn().mockImplementation(
      () =>
        new Promise(() => {
          // Intentionally never resolves to trigger timeout guard.
        }),
    );

    const sender = createTelegramDeliverySender({
      telegram: { sendPhoto, sendMessage } as unknown as Telegram,
      getBotId: () => 'bot_new_222',
      logger,
      sendTimeoutMs: 1_000,
    });

    await expect(
      sender.deliver({
        delivery: makeDelivery(),
        incomingMessage: makeIncoming({
          messageType: IncomingMessageType.PHOTO,
          textContent: null,
          captionContent: null,
          payloadJson: {
            entities: [],
            captionEntities: [],
            receivedByBotId: 'bot_old_111',
            media: { kind: 'photo', fileId: 'foreign_file_id', fileUniqueId: 'uniq_foreign' },
          },
        }),
        destination: makeDestination(),
        translation: null,
        attemptToken: 'tok_cross_bot',
      }),
    ).rejects.toBeInstanceOf(TelegramInvalidContentError);
    expect(sendPhoto).not.toHaveBeenCalled();

    await expect(
      sender.deliver({
        delivery: makeDelivery(),
        incomingMessage: makeIncoming(),
        destination: makeDestination(),
        translation: makeTranslation(),
        attemptToken: 'tok_timeout',
      }),
    ).rejects.toBeInstanceOf(TelegramAmbiguousTimeoutError);
  });
});
