import { TelegramError as TelegrafApiError } from 'telegraf';
import type { TelegramId } from '../types/index.js';
import { AppError } from '../utils/errors.js';
import { redactSecrets } from '../utils/redact.js';

export type TelegramDeliveryErrorCode =
  | 'TELEGRAM_RATE_LIMITED'
  | 'TELEGRAM_DESTINATION_ACCESS_DENIED'
  | 'TELEGRAM_INSUFFICIENT_PERMISSIONS'
  | 'TELEGRAM_INVALID_DESTINATION'
  | 'TELEGRAM_INVALID_CONTENT'
  | 'TELEGRAM_UNSUPPORTED_MEDIA'
  | 'TELEGRAM_MEDIA_TOO_LARGE'
  | 'TELEGRAM_MEDIA_RESTRICTED'
  | 'TELEGRAM_PARTIAL_ALBUM_DELIVERY'
  | 'TELEGRAM_MESSAGE_NOT_MODIFIED'
  | 'TELEGRAM_EDIT_NOT_ALLOWED'
  | 'TELEGRAM_EDIT_UNSUPPORTED'
  | 'TELEGRAM_BOT_AUTH_FAILED'
  | 'TELEGRAM_SERVER_ERROR'
  | 'TELEGRAM_TRANSIENT_NETWORK_ERROR'
  | 'TELEGRAM_AMBIGUOUS_TIMEOUT'
  | 'TELEGRAM_DELIVERY_ERROR';

export interface PartialAlbumSentItem {
  readonly incomingMessageId: string;
  readonly sourceTelegramMessageId: TelegramId;
  readonly destinationTelegramMessageId: TelegramId;
  readonly destinationMediaGroupId?: string | null;
  readonly itemOrder: number;
}

export interface TelegramDeliveryErrorOptions extends ErrorOptions {
  readonly retryable: boolean;
  readonly ambiguous?: boolean;
  readonly revokeDestinationPermission?: boolean;
  readonly httpStatus?: number;
  readonly retryAfterMs?: number;
}

export class TelegramDeliveryError extends AppError {
  public readonly retryable: boolean;
  public readonly ambiguous: boolean;
  public readonly revokeDestinationPermission: boolean;
  public readonly httpStatus: number | undefined;
  public readonly retryAfterMs: number | undefined;

  public constructor(
    message: string,
    code: TelegramDeliveryErrorCode,
    options: TelegramDeliveryErrorOptions,
  ) {
    super(message, code, true, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.retryable = options.retryable;
    this.ambiguous = options.ambiguous ?? false;
    this.revokeDestinationPermission = options.revokeDestinationPermission ?? false;
    this.httpStatus = options.httpStatus;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export class TelegramRateLimitError extends TelegramDeliveryError {
  public constructor(retryAfterMs: number, description?: string, options?: ErrorOptions) {
    const seconds = Math.ceil(retryAfterMs / 1_000);
    super(
      description
        ? `Telegram rate limit exceeded (retry after ${seconds}s): ${redactSecrets(description)}`
        : `Telegram rate limit exceeded (retry after ${seconds}s)`,
      'TELEGRAM_RATE_LIMITED',
      {
        retryable: true,
        httpStatus: 429,
        retryAfterMs,
        ...(options?.cause !== undefined ? { cause: options.cause } : {}),
      },
    );
  }
}

export class TelegramDestinationAccessError extends TelegramDeliveryError {
  public constructor(description: string, httpStatus = 403, options?: ErrorOptions) {
    super(
      `Bot cannot access or post to destination channel: ${redactSecrets(description)}`,
      'TELEGRAM_DESTINATION_ACCESS_DENIED',
      {
        retryable: false,
        revokeDestinationPermission: true,
        httpStatus,
        ...(options?.cause !== undefined ? { cause: options.cause } : {}),
      },
    );
  }
}

export class TelegramPermissionError extends TelegramDeliveryError {
  public constructor(description: string, httpStatus = 400, options?: ErrorOptions) {
    super(
      `Bot lacks required posting permissions in destination channel: ${redactSecrets(description)}`,
      'TELEGRAM_INSUFFICIENT_PERMISSIONS',
      {
        retryable: false,
        revokeDestinationPermission: true,
        httpStatus,
        ...(options?.cause !== undefined ? { cause: options.cause } : {}),
      },
    );
  }
}

export class TelegramInvalidDestinationError extends TelegramDeliveryError {
  public constructor(description: string, httpStatus = 400, options?: ErrorOptions) {
    super(
      `Invalid or unreachable destination channel: ${redactSecrets(description)}`,
      'TELEGRAM_INVALID_DESTINATION',
      {
        retryable: false,
        revokeDestinationPermission: true,
        httpStatus,
        ...(options?.cause !== undefined ? { cause: options.cause } : {}),
      },
    );
  }
}

export class TelegramInvalidContentError extends TelegramDeliveryError {
  public constructor(description: string, httpStatus = 400, options?: ErrorOptions) {
    super(
      `Telegram rejected message content or media payload: ${redactSecrets(description)}`,
      'TELEGRAM_INVALID_CONTENT',
      {
        retryable: false,
        revokeDestinationPermission: false,
        httpStatus,
        ...(options?.cause !== undefined ? { cause: options.cause } : {}),
      },
    );
  }
}

export class TelegramUnsupportedMediaError extends TelegramDeliveryError {
  public constructor(description: string, options?: ErrorOptions) {
    super(
      `Unsupported Telegram media type for distribution: ${redactSecrets(description)}`,
      'TELEGRAM_UNSUPPORTED_MEDIA',
      {
        retryable: false,
        revokeDestinationPermission: false,
        ...(options?.cause !== undefined ? { cause: options.cause } : {}),
      },
    );
  }
}

export class TelegramMediaTooLargeError extends TelegramDeliveryError {
  public constructor(description: string, httpStatus = 413, options?: ErrorOptions) {
    super(
      `Media file exceeds Telegram Bot API size limit: ${redactSecrets(description)}`,
      'TELEGRAM_MEDIA_TOO_LARGE',
      {
        retryable: false,
        revokeDestinationPermission: false,
        httpStatus,
        ...(options?.cause !== undefined ? { cause: options.cause } : {}),
      },
    );
  }
}

export class TelegramMediaRestrictionError extends TelegramDeliveryError {
  public constructor(description: string, httpStatus = 400, options?: ErrorOptions) {
    super(
      `Destination chat restricts this media type: ${redactSecrets(description)}`,
      'TELEGRAM_MEDIA_RESTRICTED',
      {
        retryable: false,
        revokeDestinationPermission: false,
        httpStatus,
        ...(options?.cause !== undefined ? { cause: options.cause } : {}),
      },
    );
  }
}

/**
 * Raised when part of a multi-batch album (or an album's overflow caption) failed AFTER one or more
 * Telegram messages were ALREADY sent to the destination channel.
 *
 * Marked `ambiguous: true, retryable: false` so the pipeline records every already-sent message ID
 * and transitions the delivery to UNCERTAIN + DeadLetterJob instead of blindly re-sending the whole
 * album and double-posting already-published media.
 */
export class TelegramPartialAlbumDeliveryError extends TelegramDeliveryError {
  public readonly sentItems: readonly PartialAlbumSentItem[];
  public readonly extraSentMessageIds: readonly TelegramId[];
  public readonly destinationMediaGroupId: string | null;

  public constructor(params: {
    readonly description: string;
    readonly sentItems: readonly PartialAlbumSentItem[];
    readonly extraSentMessageIds?: readonly TelegramId[];
    readonly destinationMediaGroupId?: string | null;
    readonly cause?: unknown;
  }) {
    super(
      `Partial album delivery failure (${params.sentItems.length} item(s) already published; blind retry suppressed): ${redactSecrets(params.description)}`,
      'TELEGRAM_PARTIAL_ALBUM_DELIVERY',
      {
        retryable: false,
        ambiguous: true,
        ...(params.cause !== undefined ? { cause: params.cause } : {}),
      },
    );
    this.sentItems = params.sentItems;
    this.extraSentMessageIds = params.extraSentMessageIds ?? [];
    this.destinationMediaGroupId = params.destinationMediaGroupId ?? null;
  }
}

export class TelegramMessageNotModifiedError extends TelegramDeliveryError {
  public constructor(description = 'Message is not modified', options?: ErrorOptions) {
    super(
      `Telegram destination message already matches target content: ${redactSecrets(description)}`,
      'TELEGRAM_MESSAGE_NOT_MODIFIED',
      {
        retryable: false,
        revokeDestinationPermission: false,
        httpStatus: 400,
        ...(options?.cause !== undefined ? { cause: options.cause } : {}),
      },
    );
  }
}

export class TelegramEditNotAllowedError extends TelegramDeliveryError {
  public readonly messageMissing: boolean;

  public constructor(
    description: string,
    params?: { readonly messageMissing?: boolean; readonly cause?: unknown },
  ) {
    super(
      `Telegram destination message cannot be edited: ${redactSecrets(description)}`,
      'TELEGRAM_EDIT_NOT_ALLOWED',
      {
        retryable: false,
        revokeDestinationPermission: false,
        httpStatus: 400,
        ...(params?.cause !== undefined ? { cause: params.cause } : {}),
      },
    );
    this.messageMissing = params?.messageMissing ?? false;
  }
}

export class TelegramEditUnsupportedError extends TelegramDeliveryError {
  public constructor(description: string, options?: ErrorOptions) {
    super(
      `Telegram Bot API does not support editing this message/transition: ${redactSecrets(description)}`,
      'TELEGRAM_EDIT_UNSUPPORTED',
      {
        retryable: false,
        revokeDestinationPermission: false,
        ...(options?.cause !== undefined ? { cause: options.cause } : {}),
      },
    );
  }
}

export class TelegramBotAuthError extends TelegramDeliveryError {
  public constructor(description: string, options?: ErrorOptions) {
    super(
      `Telegram rejected bot token: ${redactSecrets(description)}`,
      'TELEGRAM_BOT_AUTH_FAILED',
      {
        retryable: false,
        revokeDestinationPermission: false,
        httpStatus: 401,
        ...(options?.cause !== undefined ? { cause: options.cause } : {}),
      },
    );
  }
}

export class TelegramServerError extends TelegramDeliveryError {
  public constructor(description: string, httpStatus?: number, options?: ErrorOptions) {
    super(`Telegram server error: ${redactSecrets(description)}`, 'TELEGRAM_SERVER_ERROR', {
      retryable: true,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(options?.cause !== undefined ? { cause: options.cause } : {}),
    });
  }
}

export class TelegramTransientNetworkError extends TelegramDeliveryError {
  public constructor(description: string, options?: ErrorOptions) {
    super(
      `Temporary network error connecting to Telegram: ${redactSecrets(description)}`,
      'TELEGRAM_TRANSIENT_NETWORK_ERROR',
      {
        retryable: true,
        ...(options?.cause !== undefined ? { cause: options.cause } : {}),
      },
    );
  }
}

/**
 * Raised when an in-flight Telegram send call times out or disconnects after transmission.
 * Because Telegram Bot API provides no client idempotency key, Telegram may have accepted
 * and published the message—so the delivery transitions to UNCERTAIN instead of blindly
 * re-sending and risking a duplicate channel broadcast.
 */
export class TelegramAmbiguousTimeoutError extends TelegramDeliveryError {
  public constructor(description: string, options?: ErrorOptions) {
    super(
      `Ambiguous Telegram delivery timeout (message may already have been published): ${redactSecrets(description)}`,
      'TELEGRAM_AMBIGUOUS_TIMEOUT',
      {
        retryable: false,
        ambiguous: true,
        ...(options?.cause !== undefined ? { cause: options.cause } : {}),
      },
    );
  }
}

const PRE_CONNECT_NETWORK_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ENETUNREACH',
]);
const AMBIGUOUS_NETWORK_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'EPIPE',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

function extractErrorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object') {
    if ('code' in error && typeof error.code === 'string') {
      return error.code;
    }
    if (
      'cause' in error &&
      error.cause &&
      typeof error.cause === 'object' &&
      'code' in error.cause
    ) {
      return typeof error.cause.code === 'string' ? error.cause.code : undefined;
    }
  }
  return undefined;
}

export function classifyTelegramDeliveryError(error: unknown): TelegramDeliveryError {
  if (error instanceof TelegramDeliveryError) {
    return error;
  }

  if (error instanceof TelegrafApiError) {
    const code = error.response.error_code;
    const description = error.response.description || error.message;
    const lower = description.toLowerCase();

    if (code === 429) {
      const retryAfterSeconds = error.response.parameters?.retry_after;
      const retryAfterMs =
        typeof retryAfterSeconds === 'number' && retryAfterSeconds > 0
          ? retryAfterSeconds * 1_000
          : 5_000;
      return new TelegramRateLimitError(retryAfterMs, description, { cause: error });
    }

    if (code === 401) {
      return new TelegramBotAuthError(description, { cause: error });
    }

    if (code === 403) {
      return new TelegramDestinationAccessError(description, 403, { cause: error });
    }

    if (code === 413) {
      return new TelegramMediaTooLargeError(description, 413, { cause: error });
    }

    if (code >= 500) {
      return new TelegramServerError(description, code, { cause: error });
    }

    if (code === 400) {
      if (lower.includes('message is not modified')) {
        return new TelegramMessageNotModifiedError(description, { cause: error });
      }

      if (
        lower.includes("message can't be edited") ||
        lower.includes('message cannot be edited') ||
        lower.includes('message_edit_time_expired') ||
        lower.includes('message to edit not found') ||
        lower.includes('message_id_invalid') ||
        lower.includes('there is no text in the message to edit') ||
        lower.includes('there is no caption in the message to edit') ||
        lower.includes('message has no media')
      ) {
        return new TelegramEditNotAllowedError(description, {
          messageMissing:
            lower.includes('message to edit not found') || lower.includes('message_id_invalid'),
          cause: error,
        });
      }

      if (
        lower.includes('file is too big') ||
        lower.includes('request entity too large') ||
        lower.includes('too big')
      ) {
        return new TelegramMediaTooLargeError(description, 400, { cause: error });
      }

      if (
        lower.includes('chat_send_media_forbidden') ||
        lower.includes('chat_send_photos_forbidden') ||
        lower.includes('chat_send_videos_forbidden') ||
        lower.includes('chat_send_documents_forbidden') ||
        lower.includes('chat_send_audios_forbidden') ||
        lower.includes('chat_send_stickers_forbidden') ||
        lower.includes('chat_send_animations_forbidden') ||
        lower.includes('chat_send_voice_notes_forbidden') ||
        lower.includes('chat_send_video_notes_forbidden') ||
        lower.includes('voice_messages_forbidden') ||
        lower.includes('not enough rights to send photos') ||
        lower.includes('not enough rights to send videos') ||
        lower.includes('not enough rights to send documents') ||
        lower.includes('not enough rights to send stickers') ||
        lower.includes('not enough rights to send animations') ||
        lower.includes('not enough rights to send voice')
      ) {
        return new TelegramMediaRestrictionError(description, 400, { cause: error });
      }

      if (
        lower.includes('chat not found') ||
        lower.includes('channel_invalid') ||
        lower.includes('peer_id_invalid') ||
        lower.includes('group chat was deactivated') ||
        lower.includes('chat_id_invalid')
      ) {
        return new TelegramInvalidDestinationError(description, 400, { cause: error });
      }

      if (
        lower.includes('not enough rights') ||
        lower.includes('need administrator rights') ||
        lower.includes('chat_admin_required') ||
        lower.includes('chat_write_forbidden') ||
        lower.includes('have no rights to send') ||
        lower.includes('bot is not a member') ||
        lower.includes('kicked') ||
        lower.includes('restricted')
      ) {
        return new TelegramPermissionError(description, 400, { cause: error });
      }

      return new TelegramInvalidContentError(description, 400, { cause: error });
    }

    return new TelegramDeliveryError(
      `Telegram API error (${code}): ${redactSecrets(description)}`,
      'TELEGRAM_DELIVERY_ERROR',
      {
        retryable: code === 408,
        httpStatus: code,
        cause: error,
      },
    );
  }

  const errCode = extractErrorCode(error);
  const errName = error instanceof Error ? error.name : '';
  const errMessage = error instanceof Error ? error.message : String(error);
  const lowerMessage = errMessage.toLowerCase();

  if (errCode && PRE_CONNECT_NETWORK_CODES.has(errCode)) {
    return new TelegramTransientNetworkError(`${errCode}: ${errMessage}`, { cause: error });
  }

  if (
    errName === 'TimeoutError' ||
    errName === 'AbortError' ||
    (errCode !== undefined && AMBIGUOUS_NETWORK_CODES.has(errCode)) ||
    lowerMessage.includes('timed out') ||
    lowerMessage.includes('timeout') ||
    lowerMessage.includes('socket hang up') ||
    lowerMessage.includes('aborted')
  ) {
    return new TelegramAmbiguousTimeoutError(errMessage, { cause: error });
  }

  return new TelegramTransientNetworkError(errMessage, { cause: error });
}
