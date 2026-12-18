const TELEGRAM_BOT_TOKEN_PATH_PATTERN = /bot\d+:[A-Za-z0-9_-]+/g;
const RAW_BOT_TOKEN_PATTERN = /\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g;
const URL_CREDENTIALS_PATTERN = /\b(postgres(?:ql)?|rediss?|https?):\/\/([^/\s@]+)@/gi;
const OPENAI_API_KEY_PATTERN = /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g;
const GOOGLE_API_KEY_PATTERN = /\bAIza[A-Za-z0-9_-]{20,}\b/g;
const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi;
const QUERY_OR_HEADER_SECRET_PATTERN =
  /([?&](?:api_?key|key|token|secret|password)=|\b(?:x-goog-api-key|x-telegram-bot-api-secret-token|heleket_payment_api_key|admin_password|password|sign)\s*[:=]\s*)([^\s&;,]+)/gi;

const runtimeSecrets = new Set<string>();

/**
 * Registers a high-value runtime secret (such as ADMIN_PASSWORD) so `redactSecrets`
 * scrubs any accidental literal occurrence before logs or error strings are emitted.
 */
export function registerRuntimeSecret(secret: string | undefined): void {
  if (typeof secret !== 'string' || secret.length < 6) {
    return;
  }
  runtimeSecrets.add(secret);
}

export function clearRuntimeSecrets(): void {
  runtimeSecrets.clear();
}

export function redactSecrets(input: string): string {
  let redacted = input
    .replace(TELEGRAM_BOT_TOKEN_PATH_PATTERN, 'bot[REDACTED]')
    .replace(RAW_BOT_TOKEN_PATTERN, '[REDACTED_BOT_TOKEN]')
    .replace(URL_CREDENTIALS_PATTERN, '$1://[REDACTED]@')
    .replace(OPENAI_API_KEY_PATTERN, '[REDACTED_OPENAI_KEY]')
    .replace(GOOGLE_API_KEY_PATTERN, '[REDACTED_GOOGLE_KEY]')
    .replace(BEARER_TOKEN_PATTERN, 'Bearer [REDACTED]')
    .replace(QUERY_OR_HEADER_SECRET_PATTERN, '$1[REDACTED]');

  for (const secret of runtimeSecrets) {
    if (secret.length >= 6 && redacted.includes(secret)) {
      redacted = redacted.replaceAll(secret, '[REDACTED_SECRET]');
    }
  }

  return redacted;
}

export interface SanitizedError {
  readonly name: string;
  readonly message: string;
  readonly code?: string;
  readonly stack?: string;
}

export function sanitizeErrorForLog(error: unknown): SanitizedError {
  if (error instanceof Error) {
    const errorCode =
      'code' in error && (typeof error.code === 'string' || typeof error.code === 'number')
        ? String(error.code)
        : undefined;

    return {
      name: error.name,
      message: redactSecrets(error.message),
      ...(errorCode !== undefined ? { code: errorCode } : {}),
      ...(error.stack ? { stack: redactSecrets(error.stack) } : {}),
    };
  }

  return {
    name: 'UnknownError',
    message: redactSecrets(typeof error === 'string' ? error : 'Non-Error value thrown'),
  };
}
