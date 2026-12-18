import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Logger } from 'pino';
import { isValidConfiguredAdminPassword } from '../../config/env.js';
import { AdminAuditAction, type Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import type { TelegramId } from '../../types/index.js';
import { AdminAuthorizationError } from '../../utils/errors.js';
import { redactSecrets, registerRuntimeSecret, sanitizeErrorForLog } from '../../utils/redact.js';

export const DEFAULT_ADMIN_SESSION_TTL_SECONDS = 1_800; // 30 minutes
export const DEFAULT_ADMIN_INACTIVITY_TIMEOUT_SECONDS = 600; // 10 minutes
export const DEFAULT_ADMIN_MAX_LOGIN_ATTEMPTS = 5;
export const DEFAULT_ADMIN_LOCKOUT_SECONDS = 900; // 15 minutes
export const DEFAULT_ADMIN_LOGIN_RATE_LIMIT_MAX = 10;
export const DEFAULT_ADMIN_LOGIN_RATE_LIMIT_WINDOW_SECONDS = 60;

const TELEGRAM_USER_ID_PATTERN = /^\d{1,20}$/;
const SENSITIVE_KEY_PATTERN = /(?:pass|secret|token|apikey|api_key|privatekey|private_key)/i;

export interface AdminActorInput {
  readonly telegramUserId: string;
  readonly chatType: string | undefined;
  readonly sessionId?: string;
}

export interface VerifiedAdminSession {
  readonly sessionId: string;
  readonly telegramUserId: TelegramId;
  readonly authenticatedAtMs: number;
  readonly expiresAtMs: number;
  readonly lastActivityAtMs: number;
}

export type AdminLoginFailureReason =
  | 'ADMIN_NOT_CONFIGURED'
  | 'PRIVATE_CHAT_REQUIRED'
  | 'USER_NOT_ALLOWED'
  | 'INVALID_ACTOR'
  | 'EMPTY_PASSWORD'
  | 'INVALID_PASSWORD'
  | 'LOCKED_OUT'
  | 'RATE_LIMITED';

export type AdminAuthenticateResult =
  | {
      readonly ok: true;
      readonly session: VerifiedAdminSession;
    }
  | {
      readonly ok: false;
      readonly reason: AdminLoginFailureReason;
      readonly userMessage: string;
      readonly remainingAttempts?: number;
      readonly retryAfterSeconds?: number;
    };

export interface RecordAdminAuditLogInput {
  readonly adminTelegramUserId: string;
  readonly action: AdminAuditAction;
  readonly targetUserId?: string | null;
  readonly targetTelegramUserId?: string | null;
  readonly paymentOrderId?: string | null;
  readonly previousValue?: unknown;
  readonly newValue?: unknown;
  readonly reason?: string | null;
  readonly metadata?: Record<string, unknown> | null;
}

export interface AdminAuthConfigSnapshot {
  readonly configured: boolean;
  readonly sessionTtlSeconds: number;
  readonly inactivityTimeoutSeconds: number;
  readonly maxLoginAttempts: number;
  readonly lockoutSeconds: number;
  readonly loginRateLimitMax: number;
  readonly loginRateLimitWindowSeconds: number;
  readonly hasAllowedAdminUserList: boolean;
}

export interface AdminAuthService {
  readonly processInstanceId: string;
  isConfigured(): boolean;
  getConfigSummary(): AdminAuthConfigSnapshot;
  authenticate(input: {
    readonly telegramUserId: string;
    readonly chatType: string | undefined;
    readonly password: string;
  }): Promise<AdminAuthenticateResult>;
  assertAuthorized(actor: AdminActorInput): Promise<VerifiedAdminSession>;
  isSessionActive(actor: AdminActorInput): Promise<boolean>;
  getActiveSessionSnapshot(telegramUserId: string): VerifiedAdminSession | null;
  logout(actor: {
    readonly telegramUserId: string;
    readonly chatType: string | undefined;
  }): Promise<{ readonly loggedOut: boolean }>;
  invalidateAllSessions(): number;
  recordAuditLog(input: RecordAdminAuditLogInput): Promise<void>;
}

export interface CreateAdminAuthServiceDeps {
  readonly adminPassword: string | undefined;
  readonly prisma?: PrismaClient;
  readonly logger: Logger;
  readonly allowedAdminTelegramUserIds?: readonly string[];
  readonly sessionTtlSeconds?: number;
  readonly inactivityTimeoutSeconds?: number;
  readonly maxLoginAttempts?: number;
  readonly lockoutSeconds?: number;
  readonly loginRateLimitMax?: number;
  readonly loginRateLimitWindowSeconds?: number;
  readonly now?: () => number;
}

interface MutableAdminSession {
  readonly sessionId: string;
  readonly telegramUserId: TelegramId;
  readonly authenticatedAtMs: number;
  readonly expiresAtMs: number;
  lastActivityAtMs: number;
}

interface LoginAttemptState {
  consecutiveFailures: number;
  lockedUntilMs: number;
  recentAttemptTimestampsMs: number[];
}

function sanitizeJsonForAudit(value: unknown, depth = 0): Prisma.InputJsonValue | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null as unknown as Prisma.InputJsonValue;
  }
  if (depth > 8) {
    return '[TRUNCATED]';
  }
  if (typeof value === 'string') {
    return redactSecrets(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonForAudit(item, depth + 1) ?? null);
  }
  if (typeof value === 'object') {
    const output: Record<string, Prisma.InputJsonValue> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        output[key] = '[REDACTED]';
        continue;
      }
      const sanitized = sanitizeJsonForAudit(entry, depth + 1);
      if (sanitized !== undefined) {
        output[key] = sanitized;
      }
    }
    return output;
  }
  if (typeof value === 'bigint' || typeof value === 'symbol') {
    return redactSecrets(value.toString());
  }
  return '[NON_SERIALIZABLE]';
}

function timingSafeSessionIdEquals(expectedHex: string, candidateHex: string): boolean {
  const expectedBuf = Buffer.from(expectedHex, 'utf8');
  const candidateBuf = Buffer.from(candidateHex, 'utf8');
  if (expectedBuf.length !== candidateBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, candidateBuf);
}

/**
 * Password-gated, fail-closed administrator authentication and session manager.
 *
 * Security properties:
 * - Reads ADMIN_PASSWORD strictly from server configuration; no defaults, fallbacks, or bypasses.
 * - Fails closed if ADMIN_PASSWORD is missing, empty, too short, or left as the example placeholder.
 * - Never keeps the plaintext password in memory after computing a per-process random-key HMAC-SHA256 digest.
 * - Verifies passwords strictly in constant time via crypto.timingSafeEqual over fixed-length HMAC digests.
 * - Stores sessions strictly in process memory so every application restart invalidates all sessions.
 * - Enforces private chat only, per-user session binding, absolute TTL, inactivity timeout,
 *   brute-force lockout, and per-user login rate limiting.
 * - Never logs, echoes, or persists any entered password or configured ADMIN_PASSWORD.
 */
export function createAdminAuthService(deps: CreateAdminAuthServiceDeps): AdminAuthService {
  const { prisma, logger } = deps;
  const nowFn = deps.now ?? (() => Date.now());
  const processInstanceId = randomBytes(16).toString('hex');

  const sessionTtlSeconds = Math.max(
    60,
    Math.floor(deps.sessionTtlSeconds ?? DEFAULT_ADMIN_SESSION_TTL_SECONDS),
  );
  const inactivityTimeoutSeconds = Math.max(
    60,
    Math.min(
      sessionTtlSeconds,
      Math.floor(deps.inactivityTimeoutSeconds ?? DEFAULT_ADMIN_INACTIVITY_TIMEOUT_SECONDS),
    ),
  );
  const maxLoginAttempts = Math.max(
    2,
    Math.floor(deps.maxLoginAttempts ?? DEFAULT_ADMIN_MAX_LOGIN_ATTEMPTS),
  );
  const lockoutSeconds = Math.max(
    30,
    Math.floor(deps.lockoutSeconds ?? DEFAULT_ADMIN_LOCKOUT_SECONDS),
  );
  const loginRateLimitMax = Math.max(
    2,
    Math.floor(deps.loginRateLimitMax ?? DEFAULT_ADMIN_LOGIN_RATE_LIMIT_MAX),
  );
  const loginRateLimitWindowSeconds = Math.max(
    10,
    Math.floor(deps.loginRateLimitWindowSeconds ?? DEFAULT_ADMIN_LOGIN_RATE_LIMIT_WINDOW_SECONDS),
  );

  const sessionTtlMs = sessionTtlSeconds * 1_000;
  const inactivityTimeoutMs = inactivityTimeoutSeconds * 1_000;
  const lockoutMs = lockoutSeconds * 1_000;
  const loginRateLimitWindowMs = loginRateLimitWindowSeconds * 1_000;

  const allowedAdmins = new Set(
    (deps.allowedAdminTelegramUserIds ?? [])
      .map((id) => id.trim())
      .filter((id) => TELEGRAM_USER_ID_PATTERN.test(id)),
  );

  let configured = false;
  let passwordHmacKey: Buffer | null = null;
  let expectedPasswordDigest: Buffer | null = null;

  if (isValidConfiguredAdminPassword(deps.adminPassword)) {
    registerRuntimeSecret(deps.adminPassword);
    passwordHmacKey = randomBytes(32);
    expectedPasswordDigest = createHmac('sha256', passwordHmacKey)
      .update(deps.adminPassword, 'utf8')
      .digest();
    configured = true;
  } else {
    logger.warn(
      { component: 'admin-auth' },
      'Administrator panel is disabled (fail-closed): ADMIN_PASSWORD is missing, too short, or still a placeholder',
    );
  }

  // Strictly process-bound in-memory maps: restarting the app guarantees all sessions expire immediately.
  const activeSessions = new Map<TelegramId, MutableAdminSession>();
  const loginStates = new Map<TelegramId, LoginAttemptState>();

  const getOrCreateLoginState = (telegramUserId: TelegramId): LoginAttemptState => {
    let state = loginStates.get(telegramUserId);
    if (!state) {
      state = {
        consecutiveFailures: 0,
        lockedUntilMs: 0,
        recentAttemptTimestampsMs: [],
      };
      loginStates.set(telegramUserId, state);
    }
    return state;
  };

  const recordAuditLog = async (input: RecordAdminAuditLogInput): Promise<void> => {
    if (!prisma) {
      return;
    }

    try {
      const sanitizedPrev =
        input.previousValue !== undefined ? sanitizeJsonForAudit(input.previousValue) : undefined;
      const sanitizedNext =
        input.newValue !== undefined ? sanitizeJsonForAudit(input.newValue) : undefined;
      const sanitizedMeta =
        input.metadata !== undefined && input.metadata !== null
          ? sanitizeJsonForAudit(input.metadata)
          : undefined;
      const sanitizedReason =
        typeof input.reason === 'string' ? redactSecrets(input.reason).slice(0, 500) : null;

      await prisma.adminAuditLog.create({
        data: {
          adminTelegramUserId: input.adminTelegramUserId,
          action: input.action,
          targetUserId: input.targetUserId ?? null,
          targetTelegramUserId: input.targetTelegramUserId ?? null,
          paymentOrderId: input.paymentOrderId ?? null,
          ...(sanitizedPrev !== undefined ? { previousValueJson: sanitizedPrev } : {}),
          ...(sanitizedNext !== undefined ? { newValueJson: sanitizedNext } : {}),
          reason: sanitizedReason,
          ...(sanitizedMeta !== undefined ? { metadataJson: sanitizedMeta } : {}),
        },
      });
    } catch (error) {
      logger.error(
        {
          component: 'admin-auth',
          action: input.action,
          adminTelegramUserId: input.adminTelegramUserId,
          err: sanitizeErrorForLog(error),
        },
        'Failed to write administrator audit log record',
      );
    }
  };

  const normalizeTelegramUserId = (raw: string): TelegramId | null => {
    const trimmed = raw.trim();
    if (!TELEGRAM_USER_ID_PATTERN.test(trimmed)) {
      return null;
    }
    return trimmed;
  };

  const verifyPasswordConstantTime = (candidate: string): boolean => {
    if (!configured || !passwordHmacKey || !expectedPasswordDigest) {
      return false;
    }
    const candidateDigest = createHmac('sha256', passwordHmacKey)
      .update(candidate, 'utf8')
      .digest();
    return timingSafeEqual(expectedPasswordDigest, candidateDigest);
  };

  const recordFailedAttempt = async (
    telegramUserId: TelegramId,
    state: LoginAttemptState,
    nowMs: number,
    failureCode: 'EMPTY_PASSWORD' | 'INVALID_PASSWORD',
  ): Promise<AdminAuthenticateResult> => {
    state.consecutiveFailures += 1;

    if (state.consecutiveFailures >= maxLoginAttempts) {
      state.lockedUntilMs = nowMs + lockoutMs;
      state.consecutiveFailures = 0;

      logger.warn(
        {
          component: 'admin-auth',
          telegramUserId,
          lockoutSeconds,
          maxLoginAttempts,
        },
        'Administrator login locked out after repeated failed password attempts',
      );

      await recordAuditLog({
        adminTelegramUserId: telegramUserId,
        action: AdminAuditAction.LOGIN_LOCKED_OUT,
        reason: `Locked out after ${maxLoginAttempts} consecutive failed authentication attempts`,
        metadata: {
          maxLoginAttempts,
          lockoutSeconds,
          failureCode,
        },
      });

      return {
        ok: false,
        reason: 'LOCKED_OUT',
        retryAfterSeconds: lockoutSeconds,
        userMessage: `Too many failed login attempts. Administrator login is temporarily locked for ${Math.ceil(lockoutSeconds / 60)} minute(s).`,
      };
    }

    const remainingAttempts = maxLoginAttempts - state.consecutiveFailures;
    logger.warn(
      {
        component: 'admin-auth',
        telegramUserId,
        failedAttempts: state.consecutiveFailures,
        remainingAttempts,
        failureCode,
      },
      'Rejected failed administrator login attempt',
    );

    await recordAuditLog({
      adminTelegramUserId: telegramUserId,
      action: AdminAuditAction.LOGIN_FAILED,
      reason: failureCode === 'EMPTY_PASSWORD' ? 'Empty password submitted' : 'Invalid password',
      metadata: {
        failedAttempts: state.consecutiveFailures,
        remainingAttempts,
        failureCode,
      },
    });

    return {
      ok: false,
      reason: failureCode,
      remainingAttempts,
      userMessage:
        failureCode === 'EMPTY_PASSWORD'
          ? `Administrator password cannot be empty. ${remainingAttempts} attempt(s) remaining before temporary lockout.`
          : `Incorrect administrator password. ${remainingAttempts} attempt(s) remaining before temporary lockout.`,
    };
  };

  const assertAuthorized = async (actor: AdminActorInput): Promise<VerifiedAdminSession> => {
    if (!configured) {
      throw new AdminAuthorizationError(
        'Administrator access is disabled because ADMIN_PASSWORD is not securely configured on the server.',
        'ADMIN_NOT_CONFIGURED',
      );
    }

    if (actor.chatType !== 'private') {
      throw new AdminAuthorizationError(
        'Administrator commands and actions can only be used in a private chat with the bot.',
        'PRIVATE_CHAT_REQUIRED',
      );
    }

    const telegramUserId = normalizeTelegramUserId(actor.telegramUserId);
    if (!telegramUserId) {
      throw new AdminAuthorizationError(
        'Valid Telegram user identity is required for administrator access.',
        'INVALID_ACTOR',
      );
    }

    if (allowedAdmins.size > 0 && !allowedAdmins.has(telegramUserId)) {
      throw new AdminAuthorizationError(
        'You are not authorized to access the administrator panel.',
        'USER_NOT_ALLOWED',
      );
    }

    const session = activeSessions.get(telegramUserId);
    if (!session) {
      throw new AdminAuthorizationError(
        'Administrator authentication required. Send /admin in a private chat and enter the configured password.',
        'SESSION_REQUIRED',
      );
    }

    if (session.telegramUserId !== telegramUserId) {
      activeSessions.delete(telegramUserId);
      throw new AdminAuthorizationError(
        'Administrator session ownership verification failed. Please authenticate again with /admin.',
        'SESSION_MISMATCH',
      );
    }

    if (
      actor.sessionId !== undefined &&
      !timingSafeSessionIdEquals(session.sessionId, actor.sessionId)
    ) {
      throw new AdminAuthorizationError(
        'Administrator session token does not match the active authenticated session.',
        'SESSION_MISMATCH',
      );
    }

    const nowMs = nowFn();
    if (nowMs >= session.expiresAtMs) {
      activeSessions.delete(telegramUserId);
      await recordAuditLog({
        adminTelegramUserId: telegramUserId,
        action: AdminAuditAction.SESSION_EXPIRED,
        reason: 'Absolute session lifetime expired',
        metadata: { sessionTtlSeconds },
      });
      throw new AdminAuthorizationError(
        'Your administrator session has expired. Send /admin to log in again.',
        'SESSION_EXPIRED',
      );
    }

    if (nowMs - session.lastActivityAtMs >= inactivityTimeoutMs) {
      activeSessions.delete(telegramUserId);
      await recordAuditLog({
        adminTelegramUserId: telegramUserId,
        action: AdminAuditAction.SESSION_EXPIRED,
        reason: 'Inactivity timeout reached',
        metadata: { inactivityTimeoutSeconds },
      });
      throw new AdminAuthorizationError(
        'Your administrator session timed out due to inactivity. Send /admin to log in again.',
        'SESSION_INACTIVE',
      );
    }

    session.lastActivityAtMs = nowMs;
    return {
      sessionId: session.sessionId,
      telegramUserId: session.telegramUserId,
      authenticatedAtMs: session.authenticatedAtMs,
      expiresAtMs: session.expiresAtMs,
      lastActivityAtMs: session.lastActivityAtMs,
    };
  };

  return {
    processInstanceId,

    isConfigured(): boolean {
      return configured;
    },

    getConfigSummary(): AdminAuthConfigSnapshot {
      return {
        configured,
        sessionTtlSeconds,
        inactivityTimeoutSeconds,
        maxLoginAttempts,
        lockoutSeconds,
        loginRateLimitMax,
        loginRateLimitWindowSeconds,
        hasAllowedAdminUserList: allowedAdmins.size > 0,
      };
    },

    async authenticate(input): Promise<AdminAuthenticateResult> {
      const telegramUserId = normalizeTelegramUserId(input.telegramUserId);
      if (!telegramUserId) {
        return {
          ok: false,
          reason: 'INVALID_ACTOR',
          userMessage: 'Unable to verify your Telegram user identity.',
        };
      }

      if (input.chatType !== 'private') {
        await recordAuditLog({
          adminTelegramUserId: telegramUserId,
          action: AdminAuditAction.LOGIN_FAILED,
          reason: 'Attempted admin login outside private chat',
          metadata: { chatType: input.chatType ?? 'unknown' },
        });
        return {
          ok: false,
          reason: 'PRIVATE_CHAT_REQUIRED',
          userMessage:
            'Administrator login is strictly restricted to private chats. Never enter passwords in groups or channels.',
        };
      }

      if (!configured) {
        await recordAuditLog({
          adminTelegramUserId: telegramUserId,
          action: AdminAuditAction.LOGIN_FAILED,
          reason: 'ADMIN_PASSWORD is not configured on the server',
        });
        return {
          ok: false,
          reason: 'ADMIN_NOT_CONFIGURED',
          userMessage:
            'Administrator panel is disabled because ADMIN_PASSWORD is not configured on the server.',
        };
      }

      if (allowedAdmins.size > 0 && !allowedAdmins.has(telegramUserId)) {
        await recordAuditLog({
          adminTelegramUserId: telegramUserId,
          action: AdminAuditAction.LOGIN_FAILED,
          reason: 'Telegram user ID is not in ADMIN_TELEGRAM_USER_IDS allowlist',
        });
        return {
          ok: false,
          reason: 'USER_NOT_ALLOWED',
          userMessage: 'You are not authorized to access the administrator panel.',
        };
      }

      const nowMs = nowFn();
      const state = getOrCreateLoginState(telegramUserId);

      if (state.lockedUntilMs > nowMs) {
        const retryAfterSeconds = Math.max(1, Math.ceil((state.lockedUntilMs - nowMs) / 1_000));
        await recordAuditLog({
          adminTelegramUserId: telegramUserId,
          action: AdminAuditAction.LOGIN_LOCKED_OUT,
          reason: 'Login attempted during active temporary lockout',
          metadata: { retryAfterSeconds },
        });
        return {
          ok: false,
          reason: 'LOCKED_OUT',
          retryAfterSeconds,
          userMessage: `Administrator login is temporarily locked due to failed attempts. Try again in ${Math.ceil(retryAfterSeconds / 60)} minute(s).`,
        };
      }

      // Enforce per-user sliding window login rate limit.
      const windowStart = nowMs - loginRateLimitWindowMs;
      state.recentAttemptTimestampsMs = state.recentAttemptTimestampsMs.filter(
        (ts) => ts > windowStart,
      );
      if (state.recentAttemptTimestampsMs.length >= loginRateLimitMax) {
        const oldestTs = state.recentAttemptTimestampsMs[0] ?? nowMs;
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((oldestTs + loginRateLimitWindowMs - nowMs) / 1_000),
        );
        await recordAuditLog({
          adminTelegramUserId: telegramUserId,
          action: AdminAuditAction.LOGIN_FAILED,
          reason: 'Login rate limit exceeded',
          metadata: { retryAfterSeconds, loginRateLimitMax, loginRateLimitWindowSeconds },
        });
        return {
          ok: false,
          reason: 'RATE_LIMITED',
          retryAfterSeconds,
          userMessage: `Too many login requests. Please wait ${retryAfterSeconds} second(s) before trying again.`,
        };
      }
      state.recentAttemptTimestampsMs.push(nowMs);

      if (typeof input.password !== 'string' || input.password.trim().length === 0) {
        return recordFailedAttempt(telegramUserId, state, nowMs, 'EMPTY_PASSWORD');
      }

      const matched = verifyPasswordConstantTime(input.password);
      if (!matched) {
        return recordFailedAttempt(telegramUserId, state, nowMs, 'INVALID_PASSWORD');
      }

      // Authentication succeeded: clear failure counters and issue a fresh 256-bit session ID.
      state.consecutiveFailures = 0;
      state.lockedUntilMs = 0;

      const session: MutableAdminSession = {
        sessionId: randomBytes(32).toString('hex'),
        telegramUserId,
        authenticatedAtMs: nowMs,
        expiresAtMs: nowMs + sessionTtlMs,
        lastActivityAtMs: nowMs,
      };
      activeSessions.set(telegramUserId, session);

      logger.info(
        {
          component: 'admin-auth',
          telegramUserId,
          sessionTtlSeconds,
          inactivityTimeoutSeconds,
        },
        'Administrator authenticated successfully',
      );

      await recordAuditLog({
        adminTelegramUserId: telegramUserId,
        action: AdminAuditAction.LOGIN_SUCCESS,
        reason: 'Password authentication succeeded',
        metadata: {
          sessionTtlSeconds,
          inactivityTimeoutSeconds,
        },
      });

      return {
        ok: true,
        session: {
          sessionId: session.sessionId,
          telegramUserId: session.telegramUserId,
          authenticatedAtMs: session.authenticatedAtMs,
          expiresAtMs: session.expiresAtMs,
          lastActivityAtMs: session.lastActivityAtMs,
        },
      };
    },

    assertAuthorized,

    async isSessionActive(actor: AdminActorInput): Promise<boolean> {
      try {
        await assertAuthorized(actor);
        return true;
      } catch {
        return false;
      }
    },

    getActiveSessionSnapshot(telegramUserId: string): VerifiedAdminSession | null {
      const normalized = normalizeTelegramUserId(telegramUserId);
      if (!normalized) {
        return null;
      }
      const session = activeSessions.get(normalized);
      if (!session) {
        return null;
      }
      const nowMs = nowFn();
      if (nowMs >= session.expiresAtMs || nowMs - session.lastActivityAtMs >= inactivityTimeoutMs) {
        return null;
      }
      return {
        sessionId: session.sessionId,
        telegramUserId: session.telegramUserId,
        authenticatedAtMs: session.authenticatedAtMs,
        expiresAtMs: session.expiresAtMs,
        lastActivityAtMs: session.lastActivityAtMs,
      };
    },

    async logout(actor): Promise<{ readonly loggedOut: boolean }> {
      if (actor.chatType !== 'private') {
        throw new AdminAuthorizationError(
          'Administrator logout can only be performed in a private chat.',
          'PRIVATE_CHAT_REQUIRED',
        );
      }

      const telegramUserId = normalizeTelegramUserId(actor.telegramUserId);
      if (!telegramUserId) {
        return { loggedOut: false };
      }

      const existed = activeSessions.delete(telegramUserId);
      if (existed) {
        logger.info({ component: 'admin-auth', telegramUserId }, 'Administrator logged out');
        await recordAuditLog({
          adminTelegramUserId: telegramUserId,
          action: AdminAuditAction.LOGOUT,
          reason: 'Administrator initiated explicit logout',
        });
      }

      return { loggedOut: existed };
    },

    invalidateAllSessions(): number {
      const count = activeSessions.size;
      activeSessions.clear();
      return count;
    },

    recordAuditLog,
  };
}
