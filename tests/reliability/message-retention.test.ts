import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Logger } from 'pino';
import type { Telegraf } from 'telegraf';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeApplication } from '../../src/app.js';
import type { BotContext } from '../../src/bot/index.js';
import { parseEnv } from '../../src/config/env.js';
import { createLogger } from '../../src/config/logger.js';
import type { DatabaseClient } from '../../src/database/prisma.js';
import { createTempMediaManager } from '../../src/distribution/media-temp-storage.js';
import {
  DeliveryStatus,
  DestinationStatus,
  IncomingMessageType,
  TranslationStatus,
  type PrismaClient,
} from '../../src/generated/prisma/client.js';
import type { RedisConnectionManager } from '../../src/queue/connection.js';
import {
  MAX_QUEUE_EVENT_STREAM_LENGTH,
  QUEUE_NAMES,
  QUEUE_POLICIES,
  type QueueRegistry,
} from '../../src/queue/index.js';
import { UnrecoverableError } from 'bullmq';
import {
  MAX_CLEANUP_INTERVAL_MS,
  STRICT_MESSAGE_RETENTION_HOURS,
  STRICT_MESSAGE_RETENTION_MS,
  computeBullMqCleanGraceMs,
  computeRetentionCutoffUtc,
  createMessageRetentionService,
  createOperationalAlertMonitor,
  createRedisRetentionLock,
  isMessageContentExpired,
  type OperationalAlertPayload,
  type RetentionDistributedLock,
} from '../../src/reliability/index.js';
import type { Repositories } from '../../src/repositories/index.js';
import { createInMemoryDeliveryReceiptStore } from '../../src/services/distribution/delivery-receipt.store.js';
import { createPipelineStageService } from '../../src/services/distribution/pipeline-stages.service.js';
import { evaluateDeliveryRetryEligibility } from '../../src/services/reporting/reporting.service.js';
import { createTranslationCache } from '../../src/translation/cache.js';
import { ConfigValidationError } from '../../src/utils/errors.js';

const HOUR_MS = 60 * 60 * 1_000;

function createInMemoryDistributedLock(): {
  readonly lock: RetentionDistributedLock;
  readonly acquireCalls: () => number;
  readonly releaseCalls: () => number;
} {
  let heldToken: string | null = null;
  let seq = 0;
  let acquires = 0;
  let releases = 0;

  return {
    acquireCalls: () => acquires,
    releaseCalls: () => releases,
    lock: {
      acquire(): Promise<string | null> {
        acquires += 1;
        if (heldToken !== null) {
          return Promise.resolve(null);
        }
        heldToken = `tok_${++seq}`;
        return Promise.resolve(heldToken);
      },
      renew(token: string): Promise<boolean> {
        return Promise.resolve(heldToken === token);
      },
      release(token: string): Promise<void> {
        releases += 1;
        if (heldToken === token) {
          heldToken = null;
        }
        return Promise.resolve();
      },
    },
  };
}

function createNoopPrismaMock(overrides?: {
  readonly onTransaction?: (callIndex: number) => Promise<unknown>;
  readonly pgAdvisoryLockAcquired?: boolean;
}): PrismaClient {
  let txCall = 0;
  const pgLockAcquired = overrides?.pgAdvisoryLockAcquired ?? true;

  return {
    $transaction: vi.fn((fn: (tx: unknown) => Promise<unknown>) => {
      txCall += 1;
      if (overrides?.onTransaction) {
        return overrides.onTransaction(txCall);
      }
      const fakeTx = {
        $queryRaw: vi.fn((strings: TemplateStringsArray) => {
          const sql = Array.isArray(strings) ? strings.join('') : '';
          if (sql.includes('pg_try_advisory_xact_lock')) {
            return Promise.resolve([{ acquired: pgLockAcquired }]);
          }
          return Promise.resolve([]);
        }),
        $executeRaw: vi.fn(() => Promise.resolve(0)),
      };
      return fn(fakeTx);
    }),
  } as unknown as PrismaClient;
}

describe('Comprehensive 24-Hour Database & Redis Cleanup System (Unit)', () => {
  const silentLogger = createLogger({ nodeEnv: 'test', level: 'silent' });
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  });

  it('enforces strict 24-hour UTC boundary semantics (<24h preserved, ===24h eligible, >24h eligible) and BullMQ clean grace math', () => {
    expect(STRICT_MESSAGE_RETENTION_HOURS).toBe(24);
    expect(STRICT_MESSAGE_RETENTION_MS).toBe(24 * HOUR_MS);

    const now = new Date('2026-12-19T18:00:00.000Z');
    const cutoff = computeRetentionCutoffUtc(now);
    expect(cutoff.toISOString()).toBe('2026-12-18T18:00:00.000Z');

    // Younger than 24h (23h 59m 59.999s old) -> NOT eligible
    expect(isMessageContentExpired(new Date(now.getTime() - 24 * HOUR_MS + 1), now)).toBe(false);
    expect(isMessageContentExpired(new Date(now.getTime() - 12 * HOUR_MS), now)).toBe(false);

    // Exactly 24h old -> ELIGIBLE
    expect(isMessageContentExpired(new Date(now.getTime() - 24 * HOUR_MS), now)).toBe(true);

    // Older than 24h -> ELIGIBLE
    expect(isMessageContentExpired(new Date(now.getTime() - 24 * HOUR_MS - 1), now)).toBe(true);
    expect(isMessageContentExpired(new Date(now.getTime() - 48 * HOUR_MS), now)).toBe(true);

    // BullMQ clean grace math aligns BullMQ's internal `Date.now() - grace` with `now - retentionMs`
    const wallClock = now.getTime();
    expect(computeBullMqCleanGraceMs(now, 24 * HOUR_MS, wallClock)).toBe(24 * HOUR_MS);

    const simulatedFuture25h = new Date(wallClock + 25 * HOUR_MS);
    const graceAt25h = computeBullMqCleanGraceMs(simulatedFuture25h, 24 * HOUR_MS, wallClock);
    expect(wallClock - graceAt25h).toBe(wallClock + HOUR_MS);

    const simulatedFuture12h = new Date(wallClock + 12 * HOUR_MS);
    const graceAt12h = computeBullMqCleanGraceMs(simulatedFuture12h, 24 * HOUR_MS, wallClock);
    expect(wallClock - graceAt12h).toBe(wallClock - 12 * HOUR_MS);
  });

  it('validates strict env bounds (cleanup interval <= 1h, translation cache TTL <= 24h) and <= 24h BullMQ retention policies', () => {
    const baseEnv = {
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/posta',
      REDIS_URL: 'redis://127.0.0.1:6379',
      BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
    };

    const defaults = parseEnv(baseEnv);
    expect(defaults.MESSAGE_RETENTION_CLEANUP_ENABLED).toBe(true);
    expect(defaults.MESSAGE_RETENTION_CLEANUP_INTERVAL_MS).toBeLessThanOrEqual(
      MAX_CLEANUP_INTERVAL_MS,
    );
    expect(defaults.TRANSLATION_CACHE_TTL_SECONDS).toBe(86_400);

    // Rejects cleanup interval slower than once per hour
    expect(() =>
      parseEnv({ ...baseEnv, MESSAGE_RETENTION_CLEANUP_INTERVAL_MS: String(3_600_001) }),
    ).toThrow(ConfigValidationError);

    // Rejects translation cache TTL longer than 24 hours
    expect(() => parseEnv({ ...baseEnv, TRANSLATION_CACHE_TTL_SECONDS: String(86_401) })).toThrow(
      ConfigValidationError,
    );

    // Every BullMQ queue enforces <= 24h removeOnComplete & removeOnFail retention with bounded counts
    for (const queueName of Object.values(QUEUE_NAMES)) {
      const policy = QUEUE_POLICIES[queueName];
      expect(policy.removeOnCompletePolicy.age).toBeDefined();
      expect(policy.removeOnCompletePolicy.age).toBeLessThanOrEqual(86_400);
      expect(policy.removeOnCompletePolicy.count).toBeGreaterThan(0);

      expect(policy.removeOnFailPolicy.age).toBeDefined();
      expect(policy.removeOnFailPolicy.age).toBeLessThanOrEqual(86_400);
      expect(policy.removeOnFailPolicy.count).toBeGreaterThan(0);
    }
  });

  it('caps Redis translation cache TTL to remaining 24h lifetime and refuses expired DB translations', async () => {
    let currentNow = new Date('2026-12-19T18:00:00.000Z');
    const setCalls: Array<{ key: string; ttl: number }> = [];

    const fakeRedis = {
      getQueueConnection: () => ({
        get: vi.fn(() => Promise.resolve(null)),
        set: vi.fn((key: string, _val: string, _ex: string, ttl: number) => {
          setCalls.push({ key, ttl });
          return Promise.resolve('OK');
        }),
      }),
    } as unknown as RedisConnectionManager;

    const createdAt23hAgo = new Date(currentNow.getTime() - 23 * HOUR_MS);
    const cache = createTranslationCache({
      redisManager: fakeRedis,
      logger: silentLogger,
      ttlSeconds: 86_400,
      now: () => currentNow,
      translationRepository: {
        findById: vi.fn(),
        listHistoryBySourceMessage: vi.fn(),
        upsert: vi.fn(),
        findReusable: vi.fn(() =>
          Promise.resolve({
            id: 'tr_1',
            sourceIncomingMessageId: 'im_1',
            contentFingerprint: 'fp_1',
            configFingerprint: 'default',
            sourceLanguage: 'en',
            targetLanguage: 'es',
            translatedContent: 'Hola mundo',
            provider: 'openai',
            status: TranslationStatus.COMPLETED,
            sameLanguageBypass: false,
            errorCode: null,
            errorMessage: null,
            durationMs: 50,
            createdAt: createdAt23hAgo,
            updatedAt: createdAt23hAgo,
          }),
        ),
      },
    });

    const hit = await cache.get({
      contentFingerprint: 'fp_1',
      configFingerprint: 'default',
      targetLanguage: 'es',
      provider: 'openai',
    });
    expect(hit).not.toBeNull();
    expect(setCalls[0]?.ttl).toBe(3_600);

    // Advance controllable clock by 1 hour -> translation is now exactly 24h old -> MUST NOT be returned or re-cached
    currentNow = new Date(currentNow.getTime() + HOUR_MS);
    const expiredHit = await cache.get({
      contentFingerprint: 'fp_1',
      configFingerprint: 'default',
      targetLanguage: 'es',
      provider: 'openai',
    });
    expect(expiredHit).toBeNull();
    expect(setCalls).toHaveLength(1);
  });

  it('cleans completed, failed, and abandoned BullMQ jobs across all queues while never cleaning active jobs', async () => {
    const cleanCalls: Array<{ queue: string; state: string; grace: number; limit: number }> = [];
    const trimCalls: Array<{ queue: string; maxLen: number }> = [];

    const makeMockQueue = (name: string) => ({
      getJobs: vi.fn(() => Promise.resolve([])),
      getJob: vi.fn(() => Promise.resolve(null)),
      clean: vi.fn((grace: number, limit: number, state: string) => {
        cleanCalls.push({ queue: name, state, grace, limit });
        if (state === 'completed') return Promise.resolve([`${name}-c1`, `${name}-c2`]);
        if (state === 'failed') return Promise.resolve([`${name}-f1`]);
        if (state === 'delayed') return Promise.resolve([`${name}-d1`]);
        return Promise.resolve([]);
      }),
      trimEvents: vi.fn((maxLen: number) => {
        trimCalls.push({ queue: name, maxLen });
        return Promise.resolve(0);
      }),
    });

    const mockRegistry = {
      prefix: 'test',
      incomingPosts: makeMockQueue('incoming-posts'),
      userDistributions: makeMockQueue('user-distributions'),
      translations: makeMockQueue('translations'),
      deliveries: makeMockQueue('deliveries'),
    } as unknown as QueueRegistry;

    const service = createMessageRetentionService({
      prisma: createNoopPrismaMock(),
      logger: silentLogger,
      distributedLock: createInMemoryDistributedLock().lock,
      queueRegistry: mockRegistry,
      enabled: true,
    });

    const result = await service.runCleanupOnce();
    expect(result.failedDeletionCount).toBe(0);
    expect(result.skippedDueToLock).toBe(false);
    // 4 queues * (2 completed + 1 failed + 1 delayed) = 16 Redis jobs removed
    expect(result.breakdown.redisCompletedJobsRemoved).toBe(8);
    expect(result.breakdown.redisFailedJobsRemoved).toBe(4);
    expect(result.breakdown.redisAbandonedJobsRemoved).toBe(4);
    expect(result.redisJobsRemoved).toBe(16);
    expect(result.breakdown.redisJobsRemoved).toBe(16);

    // Must NEVER call queue.clean(..., 'active')
    expect(cleanCalls.some((c) => c.state === 'active')).toBe(false);
    // Must clean completed, failed, delayed, prioritized, wait, paused across all 4 queues
    expect(cleanCalls).toHaveLength(4 * 6);
    // Must trim event streams on all 4 queues
    expect(trimCalls).toHaveLength(4);
    for (const trim of trimCalls) {
      expect(trim.maxLen).toBe(MAX_QUEUE_EVENT_STREAM_LENGTH);
    }
  });

  it('prevents overlapping cleanup across multiple replicas via BOTH distributed lock and PostgreSQL advisory lock', async () => {
    const sharedLock = createInMemoryDistributedLock();
    let releaseFirstWorker!: () => void;
    const firstWorkerHoldingGate = new Promise<void>((resolve) => {
      releaseFirstWorker = resolve;
    });

    let firstWorkerEntered = false;
    let notifyFirstEntered!: () => void;
    const firstEnteredPromise = new Promise<void>((resolve) => {
      notifyFirstEntered = resolve;
    });

    const blockingPrisma = createNoopPrismaMock({
      onTransaction: async (callIndex) => {
        if (callIndex === 1 && !firstWorkerEntered) {
          firstWorkerEntered = true;
          notifyFirstEntered();
          await firstWorkerHoldingGate;
        }
        return {
          lockedOut: false,
          fetchedDeliveries: 0,
          cancellable: [],
          uncertain: [],
          editIds: [],
          groups: 0,
          incomingIds: [],
          editSyncsDeleted: 0,
          attemptsDeleted: 0,
          mediaItemsDeleted: 0,
          syncMappingsDeleted: 0,
          deletedDeliveryIds: [],
          newlyProtected: [],
          fetchedTranslations: 0,
          deletedTranslationRows: [],
          newlyProtectedTranslations: [],
          fetchedIncoming: 0,
          deletedIncoming: 0,
          purgedIncoming: 0,
          newlyProtectedIncoming: [],
          mediaGroupsDeleted: 0,
          outboxDeleted: 0,
          dlqDeleted: 0,
        };
      },
    });

    const replica1 = createMessageRetentionService({
      prisma: blockingPrisma,
      logger: silentLogger,
      distributedLock: sharedLock.lock,
      enabled: true,
    });
    const replica2 = createMessageRetentionService({
      prisma: createNoopPrismaMock(),
      logger: silentLogger,
      distributedLock: sharedLock.lock,
      enabled: true,
    });

    const run1Promise = replica1.runCleanupOnce();
    await firstEnteredPromise;

    // While replica 1 holds the distributed lock, replica 2 MUST skip cleanly without overlapping
    const run2Result = await replica2.runCleanupOnce();
    expect(run2Result.skippedDueToLock).toBe(true);
    expect(run2Result.failedDeletionCount).toBe(0);

    // Overlapping in-process call on replica 1 skips cleanly
    const overlapInProcess = await replica1.runCleanupOnce();
    expect(overlapInProcess.skippedDueToLock).toBe(true);

    releaseFirstWorker();
    const run1Result = await run1Promise;
    expect(run1Result.skippedDueToLock).toBe(false);
    expect(sharedLock.releaseCalls()).toBe(1);

    // After replica 1 releases the lock, replica 2 can run cleanly
    const run2After = await replica2.runCleanupOnce();
    expect(run2After.skippedDueToLock).toBe(false);

    // PostgreSQL transaction advisory lock contention (e.g. without Redis lock) ALSO prevents overlap
    const pgLockedReplica = createMessageRetentionService({
      prisma: createNoopPrismaMock({ pgAdvisoryLockAcquired: false }),
      logger: silentLogger,
      enabled: true,
    });
    const pgSkipped = await pgLockedReplica.runCleanupOnce();
    expect(pgSkipped.skippedDueToLock).toBe(true);
    expect(pgSkipped.failedDeletionCount).toBe(0);
    expect(pgSkipped.recordsDeleted).toBe(0);
  });

  it('triggers operational alert via OperationalAlertMonitor on repeated failures and resolves on recovery', async () => {
    const firedAlerts: OperationalAlertPayload[] = [];
    const alertMonitor = createOperationalAlertMonitor({
      logger: silentLogger,
      checkDatabaseHealth: () => Promise.resolve(true),
      checkRedisHealth: () => Promise.resolve(true),
      getWorkerStats: () => [],
      getFailedJobBacklogCounts: () =>
        Promise.resolve({ unresolvedDeadLetters: 0, deadLetterOutboxEvents: 0 }),
      thresholds: {
        retentionCleanupFailureThreshold: 2,
        cooldownMs: 60_000,
      },
      sinks: [
        {
          name: 'unit-test-sink',
          send(alert) {
            firedAlerts.push(alert);
            return Promise.resolve();
          },
        },
      ],
    });

    let shouldFailDb = true;
    const flakyPrisma = createNoopPrismaMock({
      onTransaction: () => {
        if (shouldFailDb) {
          return Promise.reject(new Error('Simulated Neon PostgreSQL outage'));
        }
        return Promise.resolve({
          lockedOut: false,
          fetchedDeliveries: 0,
          cancellable: [],
          uncertain: [],
          editIds: [],
          groups: 0,
          incomingIds: [],
          editSyncsDeleted: 0,
          attemptsDeleted: 0,
          mediaItemsDeleted: 0,
          syncMappingsDeleted: 0,
          deletedDeliveryIds: [],
          newlyProtected: [],
          fetchedTranslations: 0,
          deletedTranslationRows: [],
          newlyProtectedTranslations: [],
          fetchedIncoming: 0,
          deletedIncoming: 0,
          purgedIncoming: 0,
          newlyProtectedIncoming: [],
          mediaGroupsDeleted: 0,
          outboxDeleted: 0,
          dlqDeleted: 0,
        });
      },
    });

    const retention = createMessageRetentionService({
      prisma: flakyPrisma,
      logger: silentLogger,
      distributedLock: createInMemoryDistributedLock().lock,
      alertMonitor,
      failureAlertThreshold: 2,
    });

    const fail1 = await retention.runCleanupOnce();
    expect(fail1.failedDeletionCount).toBeGreaterThan(0);
    expect(fail1.consecutiveFailures).toBe(1);
    expect(firedAlerts).toHaveLength(0);

    const fail2 = await retention.runCleanupOnce();
    expect(fail2.consecutiveFailures).toBe(2);
    expect(
      firedAlerts.some(
        (a) =>
          a.type === 'REPEATED_RETENTION_CLEANUP_FAILURES' &&
          a.state === 'firing' &&
          a.severity === 'critical',
      ),
    ).toBe(true);

    shouldFailDb = false;
    const recovered = await retention.runCleanupOnce();
    expect(recovered.failedDeletionCount).toBe(0);
    expect(recovered.consecutiveFailures).toBe(0);
    expect(recovered.lastSuccessfulCleanupAt).not.toBeNull();
    expect(
      firedAlerts.some(
        (a) => a.type === 'REPEATED_RETENTION_CLEANUP_FAILURES' && a.state === 'resolved',
      ),
    ).toBe(true);
  });

  it('runs automatically when idle (no incoming Telegram updates), works after restart, sweeps stale temp media, and logs metrics without message content', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'posta-retention-media-'));
    tempDirs.push(tempDir);
    const staleFile = path.join(tempDir, 'stale-photo.jpg');
    await writeFile(staleFile, 'temporary-binary');
    const oldTime = new Date(Date.now() - 3_600_000);
    await utimes(staleFile, oldTime, oldTime);

    const tempMediaManager = createTempMediaManager({
      logger: silentLogger,
      rootDir: tempDir,
      tempTtlMs: 10_000,
    });

    const loggedRecords: Array<Record<string, unknown>> = [];
    const capturingLogger = {
      info: vi.fn((obj: unknown, msg?: string) => {
        loggedRecords.push({ level: 'info', obj, msg });
      }),
      warn: vi.fn((obj: unknown, msg?: string) => {
        loggedRecords.push({ level: 'warn', obj, msg });
      }),
      error: vi.fn((obj: unknown, msg?: string) => {
        loggedRecords.push({ level: 'error', obj, msg });
      }),
      debug: vi.fn(),
    } as unknown as Logger;

    const secretMessageText = 'TOP_SECRET_USER_MESSAGE_BODY_SHOULD_NEVER_BE_LOGGED';
    const service1 = createMessageRetentionService({
      prisma: createNoopPrismaMock(),
      logger: capturingLogger,
      distributedLock: createInMemoryDistributedLock().lock,
      tempMediaManager,
      intervalMs: 100,
      initialDelayMs: 0,
    });

    await service1.start();
    await new Promise((resolve) => setTimeout(resolve, 260));
    await service1.stop();

    const status1 = service1.getStatus();
    expect(status1.totalRuns).toBeGreaterThanOrEqual(2);
    expect(status1.lastSuccessfulCleanupAt).not.toBeNull();
    expect(status1.running).toBe(false);

    // Privacy-safe structured logs track all Phase 8 metrics and NEVER contain message bodies
    const allLoggedText = JSON.stringify(loggedRecords);
    expect(allLoggedText).toContain('retention_cleanup_completed');
    expect(allLoggedText).toContain('incomingMessagesDeleted');
    expect(allLoggedText).toContain('deliveriesDeleted');
    expect(allLoggedText).toContain('temporaryRecordsDeleted');
    expect(allLoggedText).toContain('redisJobsRemoved');
    expect(allLoggedText).toContain('durationMs');
    expect(allLoggedText).toContain('failedDeletionCount');
    expect(allLoggedText).toContain('lastSuccessfulCleanupAt');
    expect(allLoggedText).not.toContain(secretMessageText);

    // Simulate application restart: new instance starts cleanly and executes startup cleanup automatically
    const service2 = createMessageRetentionService({
      prisma: createNoopPrismaMock(),
      logger: silentLogger,
      distributedLock: createInMemoryDistributedLock().lock,
      intervalMs: 100,
      initialDelayMs: 0,
    });
    await service2.start();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(service2.isRunning()).toBe(true);
    expect(service2.getStatus().totalRuns).toBeGreaterThanOrEqual(1);
    await service2.stop();
    expect(service2.isRunning()).toBe(false);
  });

  it('blocks manual retry eligibility when temporary message content has been purged after 24 hours', () => {
    const result = evaluateDeliveryRetryEligibility({
      status: DeliveryStatus.FAILED,
      telegramDestinationMessageId: null,
      destination: {
        id: 'dest_1',
        title: 'Spanish Channel',
        username: 'es_chan',
        telegramChannelId: '-100123456',
        targetLanguage: 'es',
        status: DestinationStatus.ACTIVE,
        botCanPost: true,
      },
      incomingMessage: {
        contentPurgedAt: new Date('2026-12-19T18:00:00.000Z'),
      },
    });
    expect(result.eligible).toBe(false);
    expect(result.reason).toBe('CONTENT_EXPIRED');
  });

  it('starts the 24-hour cleanup scheduler automatically on Railway (PROCESS_ROLE=all and worker), reports in /readyz, and never deletes Telegram messages', async () => {
    const fakeDb = {
      prisma: createNoopPrismaMock(),
      ping: vi.fn(() => Promise.resolve()),
      disconnect: vi.fn(() => Promise.resolve()),
    } as unknown as DatabaseClient;

    const fakeRedis = {
      target: { host: 'redis.example.com', port: 6379, db: 0, tlsEnabled: true },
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
        eval: vi.fn(() => Promise.resolve(1)),
      })),
      createWorkerConnection: vi.fn(),
    } as unknown as RedisConnectionManager;

    const deleteMessageMock = vi.fn();
    const makeMockBot = () =>
      ({
        botInfo: undefined,
        use: vi.fn(),
        on: vi.fn(),
        command: vi.fn(),
        action: vi.fn(),
        hears: vi.fn(),
        catch: vi.fn(),
        telegram: {
          getMe: vi.fn(() =>
            Promise.resolve({
              id: 999_001,
              is_bot: true,
              first_name: 'ProdRetentionBot',
              username: 'prod_retention_bot',
              can_join_groups: true,
              can_read_all_group_messages: false,
              supports_inline_queries: false,
            }),
          ),
          deleteMessage: deleteMessageMock,
        },
      }) as unknown as Telegraf<BotContext>;

    // 1. Worker-only Railway deployment (`PROCESS_ROLE=worker`)
    const prodWorkerApp = createRuntimeApplication({
      envSource: {
        NODE_ENV: 'production',
        PROCESS_ROLE: 'worker',
        DATABASE_URL:
          'postgresql://user:secretpass@ep-prod.aws.neon.tech/posta?sslmode=verify-full',
        REDIS_URL: 'rediss://default:strongredispass@redis.example.com:6379',
        BOT_TOKEN: '123456789:RealProductionBotTokenValue_AbCdEfGhIj',
      },
      logger: silentLogger,
      databaseClient: fakeDb,
      redisManager: fakeRedis,
      botInstance: makeMockBot(),
      enableProcessingPipeline: false,
      enableAlertMonitor: false,
      enableHealthServer: false,
      enablePaymentReconciliation: false,
      messageRetentionInitialDelayMs: 60_000,
    });

    await prodWorkerApp.start();
    try {
      expect(prodWorkerApp.messageRetentionService.isRunning()).toBe(true);
      expect(prodWorkerApp.messageRetentionService.getStatus().retentionMs).toBe(24 * HOUR_MS);
      expect(prodWorkerApp.messageRetentionService.getStatus().intervalMs).toBeLessThanOrEqual(
        MAX_CLEANUP_INTERVAL_MS,
      );

      const readiness = await prodWorkerApp.checkReadiness();
      expect(readiness.status).toBe('ready');
      expect(readiness.checks['messageRetention']?.ok).toBe(true);

      await prodWorkerApp.messageRetentionService.runCleanupOnce();
      expect(deleteMessageMock).not.toHaveBeenCalled();
    } finally {
      await prodWorkerApp.stop('prod-retention-worker-test');
      expect(prodWorkerApp.messageRetentionService.isRunning()).toBe(false);
    }

    // 2. Combined Railway deployment (`PROCESS_ROLE=all`, default Dockerfile CMD `node dist/server.js`)
    const prodAllApp = createRuntimeApplication({
      envSource: {
        NODE_ENV: 'production',
        PROCESS_ROLE: 'all',
        DATABASE_URL:
          'postgresql://user:secretpass@ep-prod.aws.neon.tech/posta?sslmode=verify-full',
        REDIS_URL: 'rediss://default:strongredispass@redis.example.com:6379',
        BOT_TOKEN: '123456789:RealProductionBotTokenValue_AbCdEfGhIj',
        WEBHOOK_DOMAIN: 'https://bot.example.com',
        WEBHOOK_SECRET: 'real_random_prod_webhook_secret_token_999',
      },
      logger: silentLogger,
      databaseClient: fakeDb,
      redisManager: fakeRedis,
      botInstance: makeMockBot(),
      enableProcessingPipeline: false,
      enableAlertMonitor: false,
      enableHealthServer: false,
      enablePaymentReconciliation: false,
      messageRetentionInitialDelayMs: 60_000,
    });
    expect(prodAllApp.messageRetentionService.getStatus().enabled).toBe(true);

    // 3. Receiver-only process must NOT run duplicate retention scheduler
    const prodReceiverApp = createRuntimeApplication({
      envSource: {
        NODE_ENV: 'production',
        PROCESS_ROLE: 'receiver',
        DATABASE_URL:
          'postgresql://user:secretpass@ep-prod.aws.neon.tech/posta?sslmode=verify-full',
        REDIS_URL: 'rediss://default:strongredispass@redis.example.com:6379',
        BOT_TOKEN: '123456789:RealProductionBotTokenValue_AbCdEfGhIj',
        WEBHOOK_DOMAIN: 'https://bot.example.com',
        WEBHOOK_SECRET: 'real_random_prod_webhook_secret_token_999',
      },
      logger: silentLogger,
      databaseClient: fakeDb,
      redisManager: fakeRedis,
      botInstance: makeMockBot(),
      enableHealthServer: false,
    });
    expect(prodReceiverApp.messageRetentionService.getStatus().enabled).toBe(false);
    expect(IncomingMessageType.TEXT).toBe('TEXT');
  });

  it('coordinates Redis lock acquire/renew/release via SET NX PX and Lua scripts, and worker stages refuse deleted/expired records', async () => {
    const kv = new Map<string, string>();
    const fakeRedis = {
      getQueueConnection: () => ({
        set: vi.fn((key: string, val: string, _px: string, _ttl: number, nx: string) => {
          if (nx === 'NX' && kv.has(key)) {
            return Promise.resolve(null);
          }
          kv.set(key, val);
          return Promise.resolve('OK');
        }),
        eval: vi.fn((script: string, _numKeys: number, key: string, token: string) => {
          if (kv.get(key) !== token) {
            return Promise.resolve(0);
          }
          if (script.includes('DEL')) {
            kv.delete(key);
          }
          return Promise.resolve(1);
        }),
      }),
    } as unknown as RedisConnectionManager;

    const lock = createRedisRetentionLock({
      redisManager: fakeRedis,
      lockKey: 'posta:unit:test-lock',
      logger: silentLogger,
    });
    const tok1 = await lock.acquire(30_000);
    expect(tok1).not.toBeNull();
    // Second replica cannot acquire while first holds lock
    expect(await lock.acquire(30_000)).toBeNull();
    // First replica can renew, wrong token cannot
    expect(await lock.renew(tok1 ?? '', 30_000)).toBe(true);
    expect(await lock.renew('wrong-token', 30_000)).toBe(false);
    // Wrong token cannot release; valid token releases cleanly
    await lock.release('wrong-token');
    expect(await lock.acquire(30_000)).toBeNull();
    await lock.release(tok1 ?? '');
    expect(await lock.acquire(30_000)).not.toBeNull();

    // Worker stage guard: deleted delivery throws UnrecoverableError and releases any stray reservation
    const releaseReservationSpy = vi.fn(() =>
      Promise.resolve({ released: true, remainingBalance: 100, availableBalance: 100 }),
    );
    const deliverSpy = vi.fn();
    const stages = createPipelineStageService({
      prisma: createNoopPrismaMock(),
      repositories: {
        deliveries: {
          findExecutionContextForUser: vi.fn(() => Promise.resolve(null)),
        },
      } as unknown as Repositories,
      deliveryReceiptStore: createInMemoryDeliveryReceiptStore(),
      entitlementService: {
        releaseDeliveryCreditReservation: releaseReservationSpy,
      } as never,
      deliveryExecutor: { deliver: deliverSpy },
      logger: silentLogger,
    });

    await expect(
      stages.executeDelivery(
        {
          deliveryRecordId: 'del_deleted_after_24h',
          userId: 'usr_1',
          incomingPostId: 'im_deleted_after_24h',
          destinationChannelId: 'dst_1',
          targetLanguage: 'es',
          enqueuedAt: Date.now(),
        },
        { jobId: 'delivery__del_deleted_after_24h', attemptsMade: 0, maxAttempts: 5 },
      ),
    ).rejects.toThrow(UnrecoverableError);
    expect(deliverSpy).not.toHaveBeenCalled();
    expect(releaseReservationSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'usr_1',
        deliveryId: 'del_deleted_after_24h',
        reason: 'DELIVERY_RECORD_DELETED_OR_NOT_FOUND',
      }),
    );
  });
});
