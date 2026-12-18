export interface ConfigValidationIssue {
  readonly field: string;
  readonly message: string;
}

export class AppError extends Error {
  public readonly code: string;
  public readonly isOperational: boolean;

  public constructor(message: string, code: string, isOperational = true, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
    this.isOperational = isOperational;
  }
}

export class ConfigValidationError extends AppError {
  public readonly issues: readonly ConfigValidationIssue[];

  public constructor(issues: readonly ConfigValidationIssue[]) {
    const summary = issues.map((issue) => `${issue.field}: ${issue.message}`).join('; ');
    super(`Invalid environment configuration: ${summary}`, 'CONFIG_VALIDATION_ERROR', true);
    this.issues = issues;
  }
}

export class ConflictError extends AppError {
  public constructor(message: string, code = 'CONFLICT', options?: ErrorOptions) {
    super(message, code, true, options);
  }
}

export class NotFoundError extends AppError {
  public constructor(message: string, code = 'NOT_FOUND', options?: ErrorOptions) {
    super(message, code, true, options);
  }
}

export class TelegramError extends AppError {
  public constructor(message: string, code = 'TELEGRAM_API_ERROR', options?: ErrorOptions) {
    super(message, code, true, options);
  }
}

export class TelegramAuthError extends TelegramError {
  public constructor(message = 'Telegram rejected BOT_TOKEN; verify the token in .env') {
    super(message, 'TELEGRAM_AUTH_ERROR');
  }
}

export class DurableReceiptError extends AppError {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, 'DURABLE_RECEIPT_ERROR', true, options);
  }
}

export type AdminAuthDenialReason =
  | 'ADMIN_NOT_CONFIGURED'
  | 'PRIVATE_CHAT_REQUIRED'
  | 'USER_NOT_ALLOWED'
  | 'INVALID_ACTOR'
  | 'SESSION_REQUIRED'
  | 'SESSION_EXPIRED'
  | 'SESSION_INACTIVE'
  | 'SESSION_MISMATCH';

export class AdminAuthorizationError extends AppError {
  public readonly reason: AdminAuthDenialReason;

  public constructor(message: string, reason: AdminAuthDenialReason, options?: ErrorOptions) {
    super(message, reason, true, options);
    this.reason = reason;
  }
}

export type AccessDenialReason = 'ACCOUNT_SUSPENDED' | 'PAYMENT_REQUIRED';

export class AccessDeniedError extends AppError {
  public readonly reason: AccessDenialReason;
  public readonly userMessage: string;

  public constructor(reason: AccessDenialReason, userMessage: string, options?: ErrorOptions) {
    super(userMessage, reason, true, options);
    this.reason = reason;
    this.userMessage = userMessage;
  }
}
