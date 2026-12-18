import { Writable } from 'node:stream';
import pino from 'pino';
import { Telegraf, Telegram } from 'telegraf';
import type { Update } from 'telegraf/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBotService, type BotContext } from '../../src/bot/index.js';
import { createInMemorySessionStore } from '../../src/bot/session/session.store.js';
import { ADMIN_PASSWORD_PLACEHOLDER, parseEnv } from '../../src/config/env.js';
import { createLogger } from '../../src/config/logger.js';
import {
  AccountAccessState,
  AdminAuditAction,
  UserStatus,
  type PrismaClient,
  type User,
} from '../../src/generated/prisma/client.js';
import {
  createAdminAuthService,
  createAdminService,
  type AdminAuthService,
  type AdminService,
} from '../../src/services/admin/index.js';
import type {
  AccountEntitlementSnapshot,
  EntitlementService,
} from '../../src/services/billing/index.js';
import type {
  TelegramUserIdentityInput,
  UserService,
} from '../../src/services/user/user.service.js';
import { AdminAuthorizationError } from '../../src/utils/errors.js';
import { clearRuntimeSecrets } from '../../src/utils/redact.js';

const STRONG_ADMIN_PASSWORD = 'X9#kL2$mP8!qR4vW7zN5^bT3yF6cD1';
const WRONG_ADMIN_PASSWORD = 'WrongPasswordAttempt_ShouldNeverLeak!999';

function createSilentLogger() {
  return pino({ level: 'silent' });
}

function createCapturingLogger(): {
  readonly logger: ReturnType<typeof createLogger>;
  readonly getLogOutput: () => string;
} {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  const logger = createLogger({ nodeEnv: 'production', level: 'debug', destination: stream });
  return {
    logger,
    getLogOutput: () => chunks.join(''),
  };
}

function createMockUser(telegramUserId: string, username: string | null, firstName: string): User {
  return {
    id: `usr_${telegramUserId}`,
    telegramUserId,
    username,
    firstName,
    status: UserStatus.ACTIVE,
    createdAt: new Date('2026-11-01T00:00:00.000Z'),
    updatedAt: new Date('2026-11-01T00:00:00.000Z'),
  };
}

function createMockEntitlement(userId: string, telegramUserId: string): AccountEntitlementSnapshot {
  return {
    userId,
    telegramUserId,
    accessState: AccountAccessState.PAYMENT_REQUIRED,
    lifetimeActive: false,
    lifetimePurchasedAt: null,
    lifetimePaymentOrderId: null,
    lifetimePaymentAmountCents: null,
    lifetimePaymentCurrency: null,
    lifetimePaymentProvider: null,
    lifetimeBonusGrantTxId: null,
    lifetimeBonusCreditsGranted: 0,
    creditBalance: 0,
    availableCreditBalance: 0,
    reservedCreditBalance: 0,
    complimentaryCreditBalance: 0,
    adminComplimentaryCreditBalance: 0,
    purchasedCreditBalance: 0,
    activeExpiringAdminGrants: [],
    isExempt: false,
    exemptGrantedAt: null,
    exemptReason: null,
    isSuspended: false,
    suspendedAt: null,
    suspensionReason: null,
    flaggedForReview: false,
    reviewReason: null,
    reviewFlaggedAt: null,
    billingConfig: {
      lifetimePriceCents: 50_000,
      lifetimeCurrency: 'USD',
      lifetimeBonusCredits: 2_000,
      creditsPerDelivery: 1,
      creditsPerUsd: 100,
      minCreditPurchaseCredits: 1_000,
      minCreditPurchaseCents: 1_000,
    },
  };
}

interface MockAuditRecord {
  readonly adminTelegramUserId: string;
  readonly action: AdminAuditAction;
  readonly targetUserId?: string | null;
  readonly targetTelegramUserId?: string | null;
  readonly previousValueJson?: unknown;
  readonly newValueJson?: unknown;
  readonly reason?: string | null;
  readonly metadataJson?: unknown;
}

function createMockPrisma(users: readonly User[]) {
  const auditLogs: MockAuditRecord[] = [];
  const prisma = {
    adminAuditLog: {
      create: vi.fn(({ data }: { readonly data: MockAuditRecord }) => {
        auditLogs.push(data);
        return Promise.resolve({ id: `audit_${auditLogs.length}`, createdAt: new Date(), ...data });
      }),
      count: vi.fn(() => Promise.resolve(auditLogs.length)),
      findMany: vi.fn(() =>
        Promise.resolve(
          [...auditLogs].reverse().map((row, i) => ({
            id: `audit_${i + 1}`,
            createdAt: new Date(),
            ...row,
          })),
        ),
      ),
    },
    user: {
      findUnique: vi.fn(
        ({
          where,
        }: {
          readonly where: { readonly id?: string; readonly telegramUserId?: string };
        }) =>
          Promise.resolve(
            users.find(
              (u) =>
                (where.id && u.id === where.id) ||
                (where.telegramUserId && u.telegramUserId === where.telegramUserId),
            ) ?? null,
          ),
      ),
      findMany: vi.fn(() => Promise.resolve(users.map((u) => ({ ...u, entitlement: null })))),
      count: vi.fn(() => Promise.resolve(users.length)),
    },
    source: {
      findMany: vi.fn(() => Promise.resolve([])),
      count: vi.fn(() => Promise.resolve(0)),
    },
    destination: {
      findMany: vi.fn(() => Promise.resolve([])),
      count: vi.fn(() => Promise.resolve(0)),
    },
    delivery: {
      findMany: vi.fn(() => Promise.resolve([])),
      count: vi.fn(() => Promise.resolve(0)),
    },
    paymentOrder: {
      findMany: vi.fn(() => Promise.resolve([])),
      count: vi.fn(() => Promise.resolve(0)),
      aggregate: vi.fn(() => Promise.resolve({ _sum: { amountCents: 0 } })),
    },
    creditTransaction: {
      findMany: vi.fn(() => Promise.resolve([])),
      count: vi.fn(() => Promise.resolve(0)),
    },
    userEntitlement: {
      findMany: vi.fn(() => Promise.resolve([])),
      count: vi.fn(() => Promise.resolve(0)),
      aggregate: vi.fn(() =>
        Promise.resolve({
          _sum: {
            creditBalance: 0,
            complimentaryCreditBalance: 0,
            adminComplimentaryCreditBalance: 0,
            purchasedCreditBalance: 0,
            reservedCreditBalance: 0,
          },
        }),
      ),
      updateMany: vi.fn(() => Promise.resolve({ count: 1 })),
    },
    creditPackage: {
      count: vi.fn(() => Promise.resolve(6)),
    },
  } as unknown as PrismaClient;

  return { prisma, auditLogs };
}

function createHarness(options?: {
  readonly adminPassword?: string | undefined;
  readonly allowedAdminTelegramUserIds?: readonly string[];
  readonly maxLoginAttempts?: number;
  readonly lockoutSeconds?: number;
  readonly sessionTtlSeconds?: number;
  readonly inactivityTimeoutSeconds?: number;
  readonly loginRateLimitMax?: number;
  readonly loginRateLimitWindowSeconds?: number;
  readonly now?: () => number;
  readonly logger?: ReturnType<typeof createLogger>;
}) {
  let currentNowMs = 1_764_000_000_000;
  const nowFn = options?.now ?? (() => currentNowMs);

  const adminUser = createMockUser('100001', 'root_admin', 'Root');
  const attackerUser = createMockUser('200002', 'regular_user', 'Attacker');
  const targetUser = createMockUser('300003', 'target_alice', 'Alice');
  const users = [adminUser, attackerUser, targetUser];

  const { prisma, auditLogs } = createMockPrisma(users);
  const logger = options?.logger ?? createSilentLogger();

  const entitlementMocks = {
    grantExemption: vi.fn(({ targetUserId }: { readonly targetUserId: string }) =>
      Promise.resolve({
        ...createMockEntitlement(targetUserId, targetUser.telegramUserId),
        accessState: AccountAccessState.EXEMPT,
        isExempt: true,
      }),
    ),
    revokeExemption: vi.fn(({ targetUserId }: { readonly targetUserId: string }) =>
      Promise.resolve(createMockEntitlement(targetUserId, targetUser.telegramUserId)),
    ),
    suspendAccount: vi.fn(({ targetUserId }: { readonly targetUserId: string }) =>
      Promise.resolve({
        ...createMockEntitlement(targetUserId, targetUser.telegramUserId),
        accessState: AccountAccessState.SUSPENDED,
        isSuspended: true,
      }),
    ),
    restoreSuspendedAccount: vi.fn(({ targetUserId }: { readonly targetUserId: string }) =>
      Promise.resolve(createMockEntitlement(targetUserId, targetUser.telegramUserId)),
    ),
    grantAdminCredits: vi.fn(),
    revokeAdminCredits: vi.fn(),
    recordCreditCorrection: vi.fn(),
    setCreditPackageActive: vi.fn(),
    setCreditPackageDisplayOrder: vi.fn(),
    updateBillingConfig: vi.fn(),
  };

  const entitlementService = {
    getBillingConfig: vi.fn(() =>
      Promise.resolve({
        lifetimePriceCents: 50_000,
        lifetimeCurrency: 'USD',
        lifetimeBonusCredits: 2_000,
        creditsPerDelivery: 1,
        creditsPerUsd: 100,
        minCreditPurchaseCredits: 1_000,
        minCreditPurchaseCents: 1_000,
      }),
    ),
    getAccountEntitlement: vi.fn((userId: string) => {
      const found = users.find((u) => u.id === userId) ?? targetUser;
      return Promise.resolve(createMockEntitlement(found.id, found.telegramUserId));
    }),
    listCreditPackages: vi.fn(() => Promise.resolve([])),
    ...entitlementMocks,
  } as unknown as EntitlementService;

  const adminAuthService: AdminAuthService = createAdminAuthService({
    adminPassword:
      options && 'adminPassword' in options ? options.adminPassword : STRONG_ADMIN_PASSWORD,
    prisma,
    logger,
    ...(options?.allowedAdminTelegramUserIds
      ? { allowedAdminTelegramUserIds: options.allowedAdminTelegramUserIds }
      : {}),
    ...(options?.maxLoginAttempts !== undefined
      ? { maxLoginAttempts: options.maxLoginAttempts }
      : {}),
    ...(options?.lockoutSeconds !== undefined ? { lockoutSeconds: options.lockoutSeconds } : {}),
    ...(options?.sessionTtlSeconds !== undefined
      ? { sessionTtlSeconds: options.sessionTtlSeconds }
      : {}),
    ...(options?.inactivityTimeoutSeconds !== undefined
      ? { inactivityTimeoutSeconds: options.inactivityTimeoutSeconds }
      : {}),
    ...(options?.loginRateLimitMax !== undefined
      ? { loginRateLimitMax: options.loginRateLimitMax }
      : {}),
    ...(options?.loginRateLimitWindowSeconds !== undefined
      ? { loginRateLimitWindowSeconds: options.loginRateLimitWindowSeconds }
      : {}),
    now: nowFn,
  });

  const adminService: AdminService = createAdminService({
    prisma,
    entitlementService,
    adminAuthService,
    logger,
  });

  const userService: UserService = {
    identifyOrCreate: vi.fn(
      ({ telegramUserId, username, firstName }: TelegramUserIdentityInput) => {
        const existing =
          users.find((u) => u.telegramUserId === telegramUserId) ??
          createMockUser(telegramUserId, username ?? null, firstName ?? 'User');
        return Promise.resolve(existing);
      },
    ),
    registerOrSync: vi.fn(({ telegramUserId, username, firstName }: TelegramUserIdentityInput) => {
      const existing =
        users.find((u) => u.telegramUserId === telegramUserId) ??
        createMockUser(telegramUserId, username ?? null, firstName ?? 'User');
      return Promise.resolve({
        user: existing,
        isNewUser: false,
        profileUpdated: false,
      });
    }),
  };

  const sentMessages: Array<{ readonly text: string; readonly extra?: Record<string, unknown> }> =
    [];
  const deletedMessageIds: number[] = [];
  const callbackAnswers: string[] = [];

  const env = parseEnv({
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/posta',
    REDIS_URL: 'redis://localhost:6379',
    BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
    NODE_ENV: 'test',
  });

  const bot = new Telegraf<BotContext>(env.BOT_TOKEN);
  bot.botInfo = {
    id: 999999,
    is_bot: true,
    first_name: 'PostaBot',
    username: 'postabot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
  };

  const callApiMock = vi.fn((method: string, payload: Record<string, unknown>) => {
    const payloadText = typeof payload['text'] === 'string' ? payload['text'] : '';
    if (method === 'sendMessage') {
      sentMessages.push({ text: payloadText, extra: payload });
      return Promise.resolve({
        message_id: sentMessages.length + 100,
        date: Math.floor(Date.now() / 1_000),
        chat: { id: payload['chat_id'], type: 'private' },
        text: payloadText,
      });
    }
    if (method === 'deleteMessage') {
      deletedMessageIds.push(Number(payload['message_id'] ?? 0));
      return Promise.resolve(true);
    }
    if (method === 'answerCallbackQuery') {
      callbackAnswers.push(payloadText);
      return Promise.resolve(true);
    }
    return Promise.resolve(true);
  });
  vi.spyOn(Telegram.prototype, 'callApi').mockImplementation(
    callApiMock as unknown as typeof Telegram.prototype.callApi,
  );

  const sessionStore = createInMemorySessionStore();
  const botService = createBotService({
    env,
    logger,
    userService,
    entitlementService,
    adminAuthService,
    adminService,
    sessionStore,
    botInstance: bot,
  });

  let updateSeq = 1;
  const sendPrivateText = async (userId: number, text: string) => {
    const id = updateSeq++;
    const update: Update.MessageUpdate = {
      update_id: id,
      message: {
        message_id: id,
        date: Math.floor(Date.now() / 1_000),
        chat: { id: userId, type: 'private', first_name: 'User' },
        from: { id: userId, is_bot: false, first_name: 'User', username: `u_${userId}` },
        text,
        ...(text.startsWith('/')
          ? {
              entities: [
                {
                  offset: 0,
                  length: text.split(/\s+/)[0]?.length ?? text.length,
                  type: 'bot_command',
                },
              ],
            }
          : {}),
      },
    };
    await bot.handleUpdate(update);
  };

  const sendGroupText = async (
    userId: number,
    text: string,
    chatType: 'group' | 'supergroup' = 'supergroup',
  ) => {
    const id = updateSeq++;
    const update: Update.MessageUpdate = {
      update_id: id,
      message: {
        message_id: id,
        date: Math.floor(Date.now() / 1_000),
        chat: { id: -100999888777, type: chatType, title: 'Public Group' },
        from: { id: userId, is_bot: false, first_name: 'User', username: `u_${userId}` },
        text,
        ...(text.startsWith('/')
          ? {
              entities: [
                {
                  offset: 0,
                  length: text.split(/\s+/)[0]?.length ?? text.length,
                  type: 'bot_command',
                },
              ],
            }
          : {}),
      },
    };
    await bot.handleUpdate(update);
  };

  const sendCallback = async (
    userId: number,
    data: string,
    chatType: 'private' | 'supergroup' = 'private',
  ) => {
    const id = updateSeq++;
    const update: Update.CallbackQueryUpdate = {
      update_id: id,
      callback_query: {
        id: `cb_${id}`,
        from: { id: userId, is_bot: false, first_name: 'User', username: `u_${userId}` },
        chat_instance: 'ci_1',
        data,
        message: {
          message_id: 10,
          date: Math.floor(Date.now() / 1_000),
          chat:
            chatType === 'private'
              ? { id: userId, type: 'private', first_name: 'User' }
              : { id: -100999888777, type: 'supergroup', title: 'Public Group' },
          text: 'menu',
        },
      },
    };
    await bot.handleUpdate(update);
  };

  return {
    botService,
    adminAuthService,
    adminService,
    entitlementService,
    entitlementMocks,
    sessionStore,
    auditLogs,
    sentMessages,
    deletedMessageIds,
    callbackAnswers,
    adminUser,
    attackerUser,
    targetUser,
    sendPrivateText,
    sendGroupText,
    sendCallback,
    advanceTimeMs: (ms: number) => {
      currentNowMs += ms;
    },
  };
}

describe('Phase 4 Administrator Security & Access Control Suite', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearRuntimeSecrets();
  });

  it('1. Correct password grants access in private chat, deletes password message, and renders all 10 admin menu sections (no trials)', async () => {
    const h = createHarness();

    await h.sendPrivateText(100001, '/admin');
    expect(h.sentMessages.at(-1)?.text).toContain('Administrator Authentication Required');

    await h.sendPrivateText(100001, STRONG_ADMIN_PASSWORD);

    // Password message deleted immediately and never echoed back.
    expect(h.deletedMessageIds.length).toBeGreaterThanOrEqual(1);
    const lastMsg = h.sentMessages.at(-1);
    expect(lastMsg?.text).toContain('Authentication successful');
    expect(lastMsg?.text).toContain('Administrator Panel');
    expect(lastMsg?.text).not.toContain(STRONG_ADMIN_PASSWORD);

    const serializedReply = JSON.stringify(lastMsg?.extra ?? {});
    for (const label of [
      'User Management',
      'Exempt Users',
      'Credit Management',
      'Lifetime Access Settings',
      'Credit Package Management',
      'Payment Management',
      'Account Suspensions',
      'Platform Statistics',
      'Audit Logs',
      'Admin Logout',
    ]) {
      expect(serializedReply).toContain(label);
    }
    expect(serializedReply.toLowerCase()).not.toContain('trial');
    expect(h.auditLogs.some((log) => log.action === AdminAuditAction.LOGIN_SUCCESS)).toBe(true);
  });

  it('2. Incorrect password is rejected, audited, and never creates a session', async () => {
    const h = createHarness();

    await h.sendPrivateText(100001, '/admin');
    await h.sendPrivateText(100001, WRONG_ADMIN_PASSWORD);

    expect(h.deletedMessageIds.length).toBeGreaterThanOrEqual(1);
    expect(h.sentMessages.at(-1)?.text).toContain('Incorrect administrator password');
    expect(h.sentMessages.at(-1)?.text).not.toContain(WRONG_ADMIN_PASSWORD);
    expect(
      await h.adminAuthService.isSessionActive({
        telegramUserId: '100001',
        chatType: 'private',
      }),
    ).toBe(false);
    expect(h.auditLogs.some((log) => log.action === AdminAuditAction.LOGIN_FAILED)).toBe(true);
  });

  it('3. Empty or whitespace-only password is rejected', async () => {
    const h = createHarness();

    const emptyRes = await h.adminAuthService.authenticate({
      telegramUserId: '100001',
      chatType: 'private',
      password: '',
    });
    const spaceRes = await h.adminAuthService.authenticate({
      telegramUserId: '100001',
      chatType: 'private',
      password: '     ',
    });

    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) {
      expect(emptyRes.reason).toBe('EMPTY_PASSWORD');
    }
    expect(spaceRes.ok).toBe(false);
    if (!spaceRes.ok) {
      expect(spaceRes.reason).toBe('EMPTY_PASSWORD');
    }
    expect(h.adminAuthService.getActiveSessionSnapshot('100001')).toBeNull();
  });

  it('4. Missing, empty, short, or placeholder ADMIN_PASSWORD fails closed completely', async () => {
    for (const badPassword of [
      undefined,
      '',
      '   ',
      'short123',
      ADMIN_PASSWORD_PLACEHOLDER,
      'replace-with-something-else',
    ]) {
      const h = createHarness({ adminPassword: badPassword });
      expect(h.adminAuthService.isConfigured()).toBe(false);

      const authRes = await h.adminAuthService.authenticate({
        telegramUserId: '100001',
        chatType: 'private',
        password: badPassword ?? 'anything-at-all',
      });
      expect(authRes.ok).toBe(false);
      if (!authRes.ok) {
        expect(authRes.reason).toBe('ADMIN_NOT_CONFIGURED');
      }

      await h.sendPrivateText(100001, '/admin');
      expect(h.sentMessages.at(-1)?.text).toContain('disabled');
      expect(h.sentMessages.at(-1)?.text).not.toContain('Administrator Panel');
    }
  });

  it('5. Repeated incorrect passwords trigger temporary lockout and rate limiting', async () => {
    const h = createHarness({
      maxLoginAttempts: 3,
      lockoutSeconds: 900,
      loginRateLimitMax: 20,
    });

    const r1 = await h.adminAuthService.authenticate({
      telegramUserId: '100001',
      chatType: 'private',
      password: 'bad-password-1',
    });
    const r2 = await h.adminAuthService.authenticate({
      telegramUserId: '100001',
      chatType: 'private',
      password: 'bad-password-2',
    });
    const r3 = await h.adminAuthService.authenticate({
      telegramUserId: '100001',
      chatType: 'private',
      password: 'bad-password-3',
    });

    expect(r1.ok).toBe(false);
    expect(r2.ok).toBe(false);
    expect(r3.ok).toBe(false);
    if (!r3.ok) {
      expect(r3.reason).toBe('LOCKED_OUT');
    }
    expect(h.auditLogs.some((log) => log.action === AdminAuditAction.LOGIN_LOCKED_OUT)).toBe(true);

    // Even the CORRECT password MUST be rejected while locked out!
    const duringLockout = await h.adminAuthService.authenticate({
      telegramUserId: '100001',
      chatType: 'private',
      password: STRONG_ADMIN_PASSWORD,
    });
    expect(duringLockout.ok).toBe(false);
    if (!duringLockout.ok) {
      expect(duringLockout.reason).toBe('LOCKED_OUT');
    }

    // After lockout window expires, the correct password succeeds again.
    h.advanceTimeMs(901 * 1_000);
    const afterLockout = await h.adminAuthService.authenticate({
      telegramUserId: '100001',
      chatType: 'private',
      password: STRONG_ADMIN_PASSWORD,
    });
    expect(afterLockout.ok).toBe(true);

    // Rate limit test on a separate harness
    const rl = createHarness({
      maxLoginAttempts: 10,
      loginRateLimitMax: 3,
      loginRateLimitWindowSeconds: 60,
    });
    for (let i = 0; i < 3; i += 1) {
      await rl.adminAuthService.authenticate({
        telegramUserId: '100001',
        chatType: 'private',
        password: `wrong-${i}`,
      });
    }
    const rateLimited = await rl.adminAuthService.authenticate({
      telegramUserId: '100001',
      chatType: 'private',
      password: STRONG_ADMIN_PASSWORD,
    });
    expect(rateLimited.ok).toBe(false);
    if (!rateLimited.ok) {
      expect(rateLimited.reason).toBe('RATE_LIMITED');
    }
  });

  it('6. Expired admin sessions (both inactivity timeout AND absolute TTL) are rejected', async () => {
    // 6a: Inactivity timeout
    const hInactive = createHarness({
      sessionTtlSeconds: 1_800,
      inactivityTimeoutSeconds: 300,
    });
    const loginA = await hInactive.adminAuthService.authenticate({
      telegramUserId: '100001',
      chatType: 'private',
      password: STRONG_ADMIN_PASSWORD,
    });
    expect(loginA.ok).toBe(true);

    hInactive.advanceTimeMs(301 * 1_000);
    await expect(
      hInactive.adminAuthService.assertAuthorized({
        telegramUserId: '100001',
        chatType: 'private',
      }),
    ).rejects.toMatchObject({ reason: 'SESSION_INACTIVE' });
    expect(hInactive.auditLogs.some((log) => log.action === AdminAuditAction.SESSION_EXPIRED)).toBe(
      true,
    );

    // 6b: Absolute TTL even with continuous activity
    const hTtl = createHarness({
      sessionTtlSeconds: 600,
      inactivityTimeoutSeconds: 300,
    });
    const loginB = await hTtl.adminAuthService.authenticate({
      telegramUserId: '100001',
      chatType: 'private',
      password: STRONG_ADMIN_PASSWORD,
    });
    expect(loginB.ok).toBe(true);

    // Activity at 200s and 400s keeps inactivity alive
    hTtl.advanceTimeMs(200 * 1_000);
    await expect(
      hTtl.adminAuthService.assertAuthorized({ telegramUserId: '100001', chatType: 'private' }),
    ).resolves.toBeDefined();
    hTtl.advanceTimeMs(200 * 1_000);
    await expect(
      hTtl.adminAuthService.assertAuthorized({ telegramUserId: '100001', chatType: 'private' }),
    ).resolves.toBeDefined();

    // Crossing absolute 600s TTL invalidates the session
    hTtl.advanceTimeMs(201 * 1_000);
    await expect(
      hTtl.adminAuthService.assertAuthorized({ telegramUserId: '100001', chatType: 'private' }),
    ).rejects.toMatchObject({ reason: 'SESSION_EXPIRED' });
  });

  it('7. Logged-out admin session is immediately rejected on commands, callbacks, and service calls', async () => {
    const h = createHarness();
    await h.sendPrivateText(100001, '/admin');
    await h.sendPrivateText(100001, STRONG_ADMIN_PASSWORD);

    expect(
      await h.adminAuthService.isSessionActive({ telegramUserId: '100001', chatType: 'private' }),
    ).toBe(true);

    await h.sendPrivateText(100001, '/admin_logout');
    expect(h.sentMessages.at(-1)?.text).toContain('logged out');
    expect(h.auditLogs.some((log) => log.action === AdminAuditAction.LOGOUT)).toBe(true);

    await h.sendPrivateText(100001, '/exempt_list');
    expect(h.sentMessages.at(-1)?.text).toContain('Administrator authentication required');

    await h.sendCallback(100001, 'am:stats');
    expect(h.sentMessages.at(-1)?.text).toContain('Administrator authentication required');

    await expect(
      h.adminService.getPlatformStatistics({ telegramUserId: '100001', chatType: 'private' }),
    ).rejects.toBeInstanceOf(AdminAuthorizationError);
  });

  it('8. Application restart invalidates all previous administrator sessions', async () => {
    const beforeRestart = createHarness();
    const login = await beforeRestart.adminAuthService.authenticate({
      telegramUserId: '100001',
      chatType: 'private',
      password: STRONG_ADMIN_PASSWORD,
    });
    expect(login.ok).toBe(true);
    const oldSessionId = login.ok ? login.session.sessionId : '';

    // Simulate application restart by instantiating a brand new AdminAuthService with the same password
    const afterRestart = createHarness();
    expect(afterRestart.adminAuthService.processInstanceId).not.toBe(
      beforeRestart.adminAuthService.processInstanceId,
    );

    await expect(
      afterRestart.adminAuthService.assertAuthorized({
        telegramUserId: '100001',
        chatType: 'private',
        sessionId: oldSessionId,
      }),
    ).rejects.toMatchObject({ reason: 'SESSION_REQUIRED' });
  });

  it('9. Unauthorized users cannot execute ANY administrative command (even while another user is logged in)', async () => {
    const h = createHarness();

    // Admin 100001 logs in legitimately
    await h.sendPrivateText(100001, '/admin');
    await h.sendPrivateText(100001, STRONG_ADMIN_PASSWORD);

    // Unauthenticated user 200002 tries EVERY admin command
    const commands = [
      '/exempt_add @target_alice',
      '/exempt_remove @target_alice',
      '/exempt_list',
      '/grant_credits 300003',
      '/revoke_credits 300003',
      '/user_lookup 300003',
      '/suspend_user 300003',
      '/restore_user 300003',
    ];

    for (const cmd of commands) {
      await h.sendPrivateText(200002, cmd);
      expect(h.sentMessages.at(-1)?.text).toContain('Administrator authentication required');
    }

    expect(h.entitlementMocks.grantExemption).not.toHaveBeenCalled();
    expect(h.entitlementMocks.revokeExemption).not.toHaveBeenCalled();
    expect(h.entitlementMocks.suspendAccount).not.toHaveBeenCalled();
    expect(h.entitlementMocks.restoreSuspendedAccount).not.toHaveBeenCalled();
    expect(h.entitlementMocks.grantAdminCredits).not.toHaveBeenCalled();
    expect(h.entitlementMocks.revokeAdminCredits).not.toHaveBeenCalled();
  });

  it('10 & 12. Unauthorized users cannot execute admin callbacks or guess callback data / reuse another user session', async () => {
    const h = createHarness();

    // Admin 100001 logs in and starts an exemption confirmation flow
    const login = await h.adminAuthService.authenticate({
      telegramUserId: '100001',
      chatType: 'private',
      password: STRONG_ADMIN_PASSWORD,
    });
    expect(login.ok).toBe(true);
    const adminSessionId = login.ok ? login.session.sessionId : '';

    // Attacker 200002 tries guessed admin callback payloads
    const guessedCallbacks = [
      'am:home',
      'am:users',
      'am:exempt',
      'am:credits',
      'am:lifetime',
      'am:set_price',
      'am:packages',
      'am:payments',
      'am:suspensions',
      'am:stats',
      'am:audit',
      `au:v:${h.targetUser.id}`,
      `au:ea:${h.targetUser.id}`,
      `au:su:${h.targetUser.id}`,
      `aw:1:${h.targetUser.id}`,
      'ap:off:pack_1000',
      'ap:up:pack_5000',
      'al:1',
      'ac:deadbeef:yes',
      'ax:cancel',
    ];

    for (const data of guessedCallbacks) {
      await h.sendCallback(200002, data);
      expect(h.sentMessages.at(-1)?.text).toContain('Administrator authentication required');
    }

    // Attacker trying to hijack Admin 100001's valid sessionId fails ownership verification
    await expect(
      h.adminAuthService.assertAuthorized({
        telegramUserId: '200002',
        chatType: 'private',
        sessionId: adminSessionId,
      }),
    ).rejects.toBeInstanceOf(AdminAuthorizationError);

    // Admin with forged/wrong sessionId fails SESSION_MISMATCH
    await expect(
      h.adminAuthService.assertAuthorized({
        telegramUserId: '100001',
        chatType: 'private',
        sessionId: 'f'.repeat(64),
      }),
    ).rejects.toMatchObject({ reason: 'SESSION_MISMATCH' });
  });

  it('11. Direct invocation of admin handlers and AdminService methods without authentication always fails', async () => {
    const h = createHarness();
    const handlers = h.botService.adminHandlers;
    if (!handlers) {
      throw new Error('Expected adminHandlers to be configured');
    }

    const replies: string[] = [];
    const fakeUnauthCtx = {
      from: { id: 200002, is_bot: false, first_name: 'Unauth' },
      chat: { id: 200002, type: 'private' },
      message: { text: '/exempt_add 300003' },
      state: { appUser: h.attackerUser, telegramUserId: '200002' },
      reply: vi.fn((text: string) => {
        replies.push(text);
        return Promise.resolve({});
      }),
      deleteMessage: vi.fn(() => Promise.resolve(true)),
    } as unknown as BotContext;

    await handlers.showAdminMenu(fakeUnauthCtx);
    await handlers.showExemptList(fakeUnauthCtx);
    await handlers.startExemptAdd(fakeUnauthCtx);
    await handlers.startExemptRemove(fakeUnauthCtx);
    await handlers.startGrantCredits(fakeUnauthCtx);
    await handlers.startRevokeCredits(fakeUnauthCtx);
    await handlers.startUserLookup(fakeUnauthCtx);
    await handlers.startSuspendUser(fakeUnauthCtx);
    await handlers.startRestoreUser(fakeUnauthCtx);
    await handlers.handleAdminCallback(fakeUnauthCtx, { type: 'admin_menu', action: 'stats' });

    expect(replies).toHaveLength(10);
    for (const msg of replies) {
      expect(msg).toContain('Administrator authentication required');
    }

    // Direct AdminService calls without auth MUST throw AdminAuthorizationError
    const unauthActor = { telegramUserId: '200002', chatType: 'private' } as const;
    await expect(h.adminService.searchUsers(unauthActor)).rejects.toBeInstanceOf(
      AdminAuthorizationError,
    );
    await expect(
      h.adminService.addExemption(unauthActor, {
        targetUserId: h.targetUser.id,
        reason: 'bypass attempt',
      }),
    ).rejects.toBeInstanceOf(AdminAuthorizationError);
    await expect(
      h.adminService.grantCredits(unauthActor, {
        targetUserId: h.targetUser.id,
        credits: 999_999,
        reason: 'bypass attempt',
      }),
    ).rejects.toBeInstanceOf(AdminAuthorizationError);
    await expect(
      h.adminService.suspendUser(unauthActor, {
        targetUserId: h.targetUser.id,
        reason: 'bypass attempt',
      }),
    ).rejects.toBeInstanceOf(AdminAuthorizationError);
    await expect(
      h.adminService.updateLifetimePrice(unauthActor, {
        lifetimePriceCents: 100,
        reason: 'bypass attempt',
        ownerConfirmed: true,
      }),
    ).rejects.toBeInstanceOf(AdminAuthorizationError);
    await expect(h.adminService.listAuditLogs(unauthActor)).rejects.toBeInstanceOf(
      AdminAuthorizationError,
    );
  });

  it('13. Accessing admin login, commands, callbacks, or services from a group/supergroup always fails', async () => {
    const h = createHarness();

    // Even if admin ALREADY has an active private-chat session, group access MUST fail!
    const login = await h.adminAuthService.authenticate({
      telegramUserId: '100001',
      chatType: 'private',
      password: STRONG_ADMIN_PASSWORD,
    });
    expect(login.ok).toBe(true);

    // Group authentication attempt rejected
    const groupAuth = await h.adminAuthService.authenticate({
      telegramUserId: '100001',
      chatType: 'supergroup',
      password: STRONG_ADMIN_PASSWORD,
    });
    expect(groupAuth.ok).toBe(false);
    if (!groupAuth.ok) {
      expect(groupAuth.reason).toBe('PRIVATE_CHAT_REQUIRED');
    }

    // Group authorization check rejected even with valid session
    await expect(
      h.adminAuthService.assertAuthorized({
        telegramUserId: '100001',
        chatType: 'group',
      }),
    ).rejects.toMatchObject({ reason: 'PRIVATE_CHAT_REQUIRED' });

    await expect(
      h.adminService.getPlatformStatistics({
        telegramUserId: '100001',
        chatType: 'supergroup',
      }),
    ).rejects.toMatchObject({ reason: 'PRIVATE_CHAT_REQUIRED' });

    // Bot ignores/blocks group commands and callbacks
    const countBefore = h.sentMessages.length;
    await h.sendGroupText(100001, '/admin', 'supergroup');
    await h.sendGroupText(100001, '/exempt_list', 'group');
    await h.sendCallback(100001, 'am:stats', 'supergroup');
    expect(h.sentMessages.length).toBe(countBefore);

    // Direct handler call with group context also rejects cleanly
    const groupReplies: string[] = [];
    const fakeGroupCtx = {
      from: { id: 100001, is_bot: false, first_name: 'Root' },
      chat: { id: -100999888777, type: 'supergroup' },
      message: { text: '/admin' },
      state: { appUser: h.adminUser, telegramUserId: '100001' },
      reply: vi.fn((text: string) => {
        groupReplies.push(text);
        return Promise.resolve({});
      }),
      deleteMessage: vi.fn(() => Promise.resolve(true)),
    } as unknown as BotContext;
    const groupHandlers = h.botService.adminHandlers;
    if (!groupHandlers) {
      throw new Error('Expected adminHandlers to be configured');
    }
    await groupHandlers.handleAdminCommand(fakeGroupCtx);
    await groupHandlers.showAdminMenu(fakeGroupCtx);
    expect(groupReplies.every((r) => r.includes('private chat'))).toBe(true);
  });

  it('14. Password values NEVER appear in logs, error messages, bot replies, command-arg rejections, or audit logs', async () => {
    const { logger, getLogOutput } = createCapturingLogger();
    const h = createHarness({ logger });

    // Attempt passing password as command argument: must delete message, reject, and never echo/log!
    await h.sendPrivateText(100001, `/admin ${STRONG_ADMIN_PASSWORD}`);
    expect(h.deletedMessageIds.length).toBeGreaterThanOrEqual(1);
    expect(h.sentMessages.at(-1)?.text).toContain('Never pass passwords');
    expect(
      await h.adminAuthService.isSessionActive({ telegramUserId: '100001', chatType: 'private' }),
    ).toBe(false);

    // Normal flow: wrong password then correct password then logout
    await h.sendPrivateText(100001, '/admin');
    await h.sendPrivateText(100001, WRONG_ADMIN_PASSWORD);
    await h.sendPrivateText(100001, STRONG_ADMIN_PASSWORD);
    await h.sendPrivateText(100001, '/admin_logout');

    const allLogs = getLogOutput();
    const allReplies = JSON.stringify(h.sentMessages);
    const allAudits = JSON.stringify(h.auditLogs);

    expect(allLogs).not.toContain(STRONG_ADMIN_PASSWORD);
    expect(allLogs).not.toContain(WRONG_ADMIN_PASSWORD);
    expect(allReplies).not.toContain(STRONG_ADMIN_PASSWORD);
    expect(allReplies).not.toContain(WRONG_ADMIN_PASSWORD);
    expect(allAudits).not.toContain(STRONG_ADMIN_PASSWORD);
    expect(allAudits).not.toContain(WRONG_ADMIN_PASSWORD);
  });
});
