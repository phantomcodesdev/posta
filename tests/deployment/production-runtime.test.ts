import { describe, expect, it, vi } from 'vitest';
import type { Telegraf } from 'telegraf';
import type { BotContext } from '../../src/bot/index.js';
import { createRuntimeApplication } from '../../src/app.js';
import { getSafeEnvSummary, parseEnv } from '../../src/config/env.js';
import { createLogger } from '../../src/config/logger.js';
import type { DatabaseClient } from '../../src/database/prisma.js';
import {
  createHealthRequestHandler,
  createHealthServer,
  type ReadinessReport,
} from '../../src/health/index.js';
import type { RedisConnectionManager } from '../../src/queue/connection.js';
import { ConfigValidationError } from '../../src/utils/errors.js';

const BASE_PROD_ENV = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://user:secretpass@ep-prod.aws.neon.tech/posta?sslmode=verify-full',
  REDIS_URL: 'rediss://default:strongredispass@redis.example.com:6379',
  BOT_TOKEN: '123456789:RealProductionBotTokenValue_AbCdEfGhIj',
  WEBHOOK_DOMAIN: 'https://bot.example.com',
  WEBHOOK_SECRET: 'real_random_prod_webhook_secret_token_999',
};

function createMockHttpResponse() {
  let statusCode = 0;
  let headers: Readonly<Record<string, string>> = {};
  let body = '';
  return {
    res: {
      writeHead: (code: number, hdrs: Readonly<Record<string, string>>) => {
        statusCode = code;
        headers = hdrs;
      },
      end: (chunk?: string) => {
        if (typeof chunk === 'string') {
          body += chunk;
        }
      },
    },
    getStatus: () => statusCode,
    getHeaders: () => headers,
    getJson: () => JSON.parse(body) as Record<string, unknown>,
  };
}

describe('Phase 19 — Production Process Roles, Health/Readiness Probes & Runtime Config', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });

  it('validates PROCESS_ROLE (all, receiver, worker) and exempts worker-only nodes from webhook secrets', () => {
    const defaultEnv = parseEnv(BASE_PROD_ENV);
    expect(defaultEnv.PROCESS_ROLE).toBe('all');
    expect(getSafeEnvSummary(defaultEnv).processRole).toBe('all');

    const receiverEnv = parseEnv({ ...BASE_PROD_ENV, PROCESS_ROLE: 'receiver' });
    expect(receiverEnv.PROCESS_ROLE).toBe('receiver');

    // Worker-only production process does not expose a webhook endpoint and should not need WEBHOOK_DOMAIN / WEBHOOK_SECRET.
    const workerEnv = parseEnv({
      NODE_ENV: 'production',
      PROCESS_ROLE: 'worker',
      DATABASE_URL: BASE_PROD_ENV.DATABASE_URL,
      REDIS_URL: BASE_PROD_ENV.REDIS_URL,
      BOT_TOKEN: BASE_PROD_ENV.BOT_TOKEN,
    });
    expect(workerEnv.PROCESS_ROLE).toBe('worker');
    expect(getSafeEnvSummary(workerEnv).processRole).toBe('worker');

    // Receiver still strictly requires WEBHOOK_DOMAIN & WEBHOOK_SECRET in production.
    expect(() =>
      parseEnv({
        NODE_ENV: 'production',
        PROCESS_ROLE: 'receiver',
        DATABASE_URL: BASE_PROD_ENV.DATABASE_URL,
        REDIS_URL: BASE_PROD_ENV.REDIS_URL,
        BOT_TOKEN: BASE_PROD_ENV.BOT_TOKEN,
      }),
    ).toThrow(ConfigValidationError);

    // Invalid process role is rejected cleanly.
    expect(() => parseEnv({ ...BASE_PROD_ENV, PROCESS_ROLE: 'scheduler' })).toThrow(
      ConfigValidationError,
    );
  });

  it('serves /healthz (200) and /readyz (200 ready / 503 degraded) with security headers and binds cleanly', async () => {
    let healthy = true;
    const checkReadiness = (): Promise<ReadinessReport> =>
      Promise.resolve({
        status: healthy ? 'ready' : 'degraded',
        role: 'worker',
        mode: 'webhook',
        uptimeSeconds: 12,
        checks: {
          database: { ok: true },
          redis: { ok: healthy, ...(healthy ? {} : { detail: 'Redis unreachable' }) },
          workers: { ok: true, detail: '4 workers active' },
        },
      });

    const handler = createHealthRequestHandler({
      role: 'worker',
      mode: 'webhook',
      logger,
      checkReadiness,
    });

    const liveMock = createMockHttpResponse();
    await handler({ method: 'GET', url: '/healthz' }, liveMock.res);
    expect(liveMock.getStatus()).toBe(200);
    expect(liveMock.getHeaders()['x-content-type-options']).toBe('nosniff');
    expect(liveMock.getHeaders()['cache-control']).toBe('no-store');
    expect(liveMock.getJson()['status']).toBe('ok');
    expect(liveMock.getJson()['role']).toBe('worker');

    const readyMock = createMockHttpResponse();
    await handler({ method: 'GET', url: '/readyz' }, readyMock.res);
    expect(readyMock.getStatus()).toBe(200);
    const readyJson = readyMock.getJson() as unknown as ReadinessReport;
    expect(readyJson.status).toBe('ready');
    expect(readyJson.checks['workers']?.ok).toBe(true);

    // Simulate dependency outage -> /readyz flips to 503 degraded while /healthz remains 200 liveness.
    healthy = false;
    const degradedMock = createMockHttpResponse();
    await handler({ method: 'GET', url: '/readyz' }, degradedMock.res);
    expect(degradedMock.getStatus()).toBe(503);
    const degradedJson = degradedMock.getJson() as unknown as ReadinessReport;
    expect(degradedJson.status).toBe('degraded');
    expect(degradedJson.checks['redis']?.ok).toBe(false);

    const notFoundMock = createMockHttpResponse();
    await handler({ method: 'GET', url: '/unknown' }, notFoundMock.res);
    expect(notFoundMock.getStatus()).toBe(404);

    // Verify lifecycle bind & clean shutdown on an ephemeral loopback port.
    const healthServer = createHealthServer({
      port: 0,
      host: '127.0.0.1',
      role: 'worker',
      mode: 'webhook',
      logger,
      checkReadiness,
    });
    await healthServer.start();
    try {
      expect(healthServer.isListening()).toBe(true);
      expect(healthServer.getPort()).toBeGreaterThan(0);
    } finally {
      await healthServer.stop();
      expect(healthServer.isListening()).toBe(false);
    }
  });

  it('wires receiver-only role without pipeline workers and worker-only role without polling/webhook startup', async () => {
    const fakeDb = {
      prisma: {},
      ping: vi.fn(() => Promise.resolve()),
      disconnect: vi.fn(() => Promise.resolve()),
    } as unknown as DatabaseClient;

    const fakeRedis = {
      target: { host: '127.0.0.1', port: 6379, db: 0, tlsEnabled: false },
      ping: vi.fn(() => Promise.resolve('PONG')),
      checkEvictionPolicy: vi.fn(() =>
        Promise.resolve({ policy: 'noeviction', isSafeForBullMQ: true }),
      ),
      close: vi.fn(() => Promise.resolve()),
      getQueueConnection: vi.fn(() => ({
        status: 'ready',
        get: vi.fn(() => Promise.resolve(null)),
        set: vi.fn(() => Promise.resolve('OK')),
        del: vi.fn(() => Promise.resolve(1)),
      })),
      createWorkerConnection: vi.fn(),
    } as unknown as RedisConnectionManager;

    const getMe = vi.fn(() =>
      Promise.resolve({
        id: 888000111,
        is_bot: true,
        first_name: 'RoleTestBot',
        username: 'role_test_bot',
        can_join_groups: true,
        can_read_all_group_messages: false,
        supports_inline_queries: false,
      }),
    );
    const deleteWebhook = vi.fn(() => Promise.resolve(true));
    const setWebhook = vi.fn(() => Promise.resolve(true));

    const makeMockBot = (): Telegraf<BotContext> =>
      ({
        botInfo: undefined,
        use: vi.fn(),
        on: vi.fn(),
        command: vi.fn(),
        action: vi.fn(),
        hears: vi.fn(),
        catch: vi.fn(),
        handleUpdate: vi.fn(() => Promise.resolve()),
        telegram: {
          getMe,
          deleteWebhook,
          setWebhook,
          getUpdates: vi.fn(() => new Promise(() => undefined)),
          setMyCommands: vi.fn(() => Promise.resolve(true)),
        },
      }) as unknown as Telegraf<BotContext>;

    // 1. Receiver role must NOT instantiate BullMQ pipeline workers
    const receiverApp = createRuntimeApplication({
      envSource: {
        NODE_ENV: 'test',
        PROCESS_ROLE: 'receiver',
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/posta',
        REDIS_URL: 'redis://127.0.0.1:6379',
        BOT_TOKEN: '123456789:test_receiver_role_token_1234567890',
        TELEGRAM_MODE: 'webhook',
        PORT: '41931',
        WEBHOOK_DOMAIN: 'https://bot.example.com',
        WEBHOOK_SECRET: 'receiver_role_webhook_secret_12345',
      },
      logger,
      databaseClient: fakeDb,
      redisManager: fakeRedis,
      botInstance: makeMockBot(),
    });

    expect(receiverApp.processRole).toBe('receiver');
    expect(receiverApp.pipeline).toBeUndefined();
    expect(receiverApp.healthServer).toBeUndefined(); // webhook server hosts /healthz & /readyz

    await receiverApp.start();
    try {
      expect(receiverApp.botService.isRunning()).toBe(true);
      const readiness = await receiverApp.checkReadiness();
      expect(readiness.status).toBe('ready');
      expect(readiness.role).toBe('receiver');
      expect(readiness.checks['database']?.ok).toBe(true);
      expect(readiness.checks['redis']?.ok).toBe(true);
      expect(readiness.checks['bot']?.ok).toBe(true);
      expect(readiness.checks['workers']).toBeUndefined();
    } finally {
      await receiverApp.stop('unit-test');
    }

    // 2. Worker role must NOT start bot polling/webhook, DOES verify bot identity once, and exposes healthServer when enabled
    deleteWebhook.mockClear();
    setWebhook.mockClear();
    getMe.mockClear();

    const workerApp = createRuntimeApplication({
      envSource: {
        NODE_ENV: 'test',
        PROCESS_ROLE: 'worker',
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/posta',
        REDIS_URL: 'redis://127.0.0.1:6379',
        BOT_TOKEN: '123456789:test_worker_role_token_1234567890',
        PORT: '41932',
      },
      logger,
      databaseClient: fakeDb,
      redisManager: fakeRedis,
      enableProcessingPipeline: false,
      enableAlertMonitor: false,
      enableHealthServer: true,
      botInstance: makeMockBot(),
    });

    expect(workerApp.processRole).toBe('worker');
    expect(workerApp.healthServer).toBeDefined();

    await workerApp.start();
    try {
      expect(workerApp.botService.isRunning()).toBe(false);
      expect(setWebhook).not.toHaveBeenCalled();
      expect(deleteWebhook).not.toHaveBeenCalled();
      expect(getMe).toHaveBeenCalledTimes(1);
      expect(workerApp.healthServer?.isListening()).toBe(true);
      expect(workerApp.healthServer?.getPort()).toBe(41932);

      const report = await workerApp.checkReadiness();
      expect(report.role).toBe('worker');
      expect(report.status).toBe('ready');
      expect(report.checks['bot']).toBeUndefined();
    } finally {
      await workerApp.stop('unit-test');
      expect(workerApp.healthServer?.isListening()).toBe(false);
    }
  });
});
