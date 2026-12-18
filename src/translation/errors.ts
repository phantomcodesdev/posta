import { AppError } from '../utils/errors.js';

export type TranslationErrorCode =
  | 'TRANSLATION_ERROR'
  | 'TRANSLATION_TIMEOUT'
  | 'TRANSLATION_RATE_LIMIT'
  | 'TRANSLATION_AUTH_ERROR'
  | 'TRANSLATION_UNSUPPORTED_LANGUAGE'
  | 'TRANSLATION_CONTENT_TOO_LONG'
  | 'TRANSLATION_MALFORMED_RESPONSE'
  | 'TRANSLATION_PROVIDER_OUTAGE';

export interface TranslationErrorOptions extends ErrorOptions {
  readonly retryable: boolean;
  readonly httpStatus?: number;
  readonly retryAfterMs?: number;
}

export class TranslationError extends AppError {
  public readonly retryable: boolean;
  public readonly httpStatus: number | undefined;
  public readonly retryAfterMs: number | undefined;

  public constructor(
    message: string,
    code: TranslationErrorCode = 'TRANSLATION_ERROR',
    options: TranslationErrorOptions,
  ) {
    super(message, code, true, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.retryable = options.retryable;
    this.httpStatus = options.httpStatus;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export class TranslationTimeoutError extends TranslationError {
  public constructor(provider: string, timeoutMs: number, options?: ErrorOptions) {
    super(
      `Translation provider "${provider}" timed out after ${timeoutMs}ms`,
      'TRANSLATION_TIMEOUT',
      {
        retryable: true,
        ...(options?.cause !== undefined ? { cause: options.cause } : {}),
      },
    );
  }
}

export class TranslationRateLimitError extends TranslationError {
  public constructor(
    provider: string,
    retryAfterMs?: number,
    options?: ErrorOptions & { readonly detail?: string },
  ) {
    const suffix = retryAfterMs !== undefined ? ` (retry after ${retryAfterMs}ms)` : '';
    const detailSuffix = options?.detail ? `: ${options.detail}` : '';
    super(
      `Translation provider "${provider}" rate limited request${suffix}${detailSuffix}`,
      'TRANSLATION_RATE_LIMIT',
      {
        retryable: true,
        httpStatus: 429,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        ...(options?.cause !== undefined ? { cause: options.cause } : {}),
      },
    );
  }
}

export class TranslationAuthError extends TranslationError {
  public constructor(message: string, httpStatus = 401, options?: ErrorOptions) {
    super(message, 'TRANSLATION_AUTH_ERROR', {
      retryable: false,
      httpStatus,
      ...(options?.cause !== undefined ? { cause: options.cause } : {}),
    });
  }
}

export class TranslationUnsupportedLanguageError extends TranslationError {
  public constructor(languageCode: string, provider?: string) {
    const scope = provider ? ` by provider "${provider}"` : '';
    super(
      `Target language "${languageCode}" is not supported${scope}`,
      'TRANSLATION_UNSUPPORTED_LANGUAGE',
      { retryable: false },
    );
  }
}

export class TranslationContentTooLongError extends TranslationError {
  public constructor(actualLength: number, maxLength: number) {
    super(
      `Content length (${actualLength} chars) exceeds maximum supported translation limit (${maxLength} chars)`,
      'TRANSLATION_CONTENT_TOO_LONG',
      { retryable: false },
    );
  }
}

export class TranslationMalformedResponseError extends TranslationError {
  public constructor(provider: string, detail: string, options?: ErrorOptions) {
    super(
      `Translation provider "${provider}" returned a malformed or incomplete response: ${detail}`,
      'TRANSLATION_MALFORMED_RESPONSE',
      {
        retryable: true,
        ...(options?.cause !== undefined ? { cause: options.cause } : {}),
      },
    );
  }
}

export class TranslationProviderOutageError extends TranslationError {
  public constructor(
    provider: string,
    detail: string,
    httpStatus?: number,
    options?: ErrorOptions,
  ) {
    super(
      `Translation provider "${provider}" temporarily unavailable: ${detail}`,
      'TRANSLATION_PROVIDER_OUTAGE',
      {
        retryable: true,
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        ...(options?.cause !== undefined ? { cause: options.cause } : {}),
      },
    );
  }
}

export function isRetryableTranslationError(error: unknown): boolean {
  if (error instanceof TranslationError) {
    return error.retryable;
  }
  return true;
}
