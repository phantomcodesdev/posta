import { UnrecoverableError } from 'bullmq';
import { TelegramError as TelegrafApiError } from 'telegraf';
import { describe, expect, it, vi } from 'vitest';
import { ZodError, z } from 'zod';
import { createLogger } from '../../src/config/logger.js';
import {
  TelegramAmbiguousTimeoutError,
  TelegramDestinationAccessError,
  TelegramRateLimitError,
  TelegramServerError,
  TelegramUnsupportedMediaError,
} from '../../src/distribution/index.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { buildJitteredRedisReconnectDelay } from '../../src/queue/index.js';
import {
  PROVIDER_RETRY_POLICIES,
  classifyFailure,
  computeRetryDelayMs,
  createOperationalAlertMonitor,
  createProviderCooldownCoordinator,
  createWebhookAlertSink,
  logDeliveryOperation,
  type OperationalAlertPayload,
} from '../../src/reliability/index.js';
import {
  TranslationAuthError,
  TranslationProviderOutageError,
  TranslationRateLimitError,
  TranslationTimeoutError,
  TranslationUnsupportedLanguageError,
} from '../../src/translation/errors.js';
import { DurableReceiptError } from '../../src/utils/errors.js';

describe('Phase 15: Unified Failure Classification', () => {
  it('classifies temporary failures across Telegram, translation, Redis, database, and network', () => {
    expect(classifyFailure(new TelegramRateLimitError(7_000, 'Too Many Requests'))).toMatchObject({
      category: 'temporary',
      subsystem: 'telegram',
      errorType: 'TELEGRAM_RATE_LIMITED',
      retryable: true,
      retryAfterMs: 7_000,
    });

    expect(classifyFailure(new TelegramServerError('Bad Gateway', 502))).toMatchObject({
      category: 'temporary',
      subsystem: 'telegram',
      retryable: true,
    });

    expect(classifyFailure(new TranslationProviderOutageError('openai', '503', 503))).toMatchObject(
      {
        category: 'temporary',
        subsystem: 'translation',
        errorType: 'TRANSLATION_PROVIDER_OUTAGE',
        retryable: true,
      },
    );

    expect(classifyFailure(new TranslationRateLimitError('gemini', 4_500))).toMatchObject({
      category: 'temporary',
      subsystem: 'translation',
      errorType: 'TRANSLATION_RATE_LIMIT',
      retryable: true,
      retryAfterMs: 4_500,
    });

    expect(classifyFailure(new TranslationTimeoutError('openai', 20_000))).toMatchObject({
      category: 'temporary',
      subsystem: 'translation',
      retryable: true,
    });

    const prismaTransient = new Prisma.PrismaClientKnownRequestError(
      "Can't reach database server at ep-demo.neon.tech:5432",
      { code: 'P1001', clientVersion: '7.10.1' },
    );
    expect(classifyFailure(prismaTransient)).toMatchObject({
      category: 'temporary',
      subsystem: 'database',
      errorType: 'DATABASE_TRANSIENT_P1001',
      retryable: true,
    });

    expect(classifyFailure(new DurableReceiptError('Neon connection reset'))).toMatchObject({
      category: 'temporary',
      subsystem: 'database',
      retryable: true,
    });

    expect(classifyFailure(new Error('Connection is closed.'), 'redis')).toMatchObject({
      category: 'temporary',
      subsystem: 'redis',
      errorType: 'REDIS_CONNECTION_INTERRUPTED',
      retryable: true,
    });

    const netErr = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), {
      code: 'ECONNREFUSED',
    });
    expect(classifyFailure(netErr)).toMatchObject({
      category: 'temporary',
      subsystem: 'network',
      retryable: true,
    });
  });

  it('classifies permanent and ambiguous failures strictly so neither is blindly retried', () => {
    expect(
      classifyFailure(new TelegramDestinationAccessError('Forbidden: bot was kicked')),
    ).toMatchObject({
      category: 'permanent',
      subsystem: 'telegram',
      retryable: false,
      revokeDestinationPermission: true,
    });

    expect(
      classifyFailure(
        new TelegrafApiError({ error_code: 400, description: 'Bad Request: chat not found' }),
      ),
    ).toMatchObject({
      category: 'permanent',
      subsystem: 'telegram',
      errorType: 'TELEGRAM_INVALID_DESTINATION',
      retryable: false,
      revokeDestinationPermission: true,
    });

    expect(classifyFailure(new TelegramUnsupportedMediaError('poll'))).toMatchObject({
      category: 'permanent',
      subsystem: 'telegram',
      retryable: false,
    });

    expect(classifyFailure(new TranslationAuthError('Invalid API key'))).toMatchObject({
      category: 'permanent',
      subsystem: 'translation',
      retryable: false,
    });

    expect(classifyFailure(new TranslationUnsupportedLanguageError('xx'))).toMatchObject({
      category: 'permanent',
      subsystem: 'translation',
      retryable: false,
    });

    const prismaUnique = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: '7.10.1',
    });
    expect(classifyFailure(prismaUnique)).toMatchObject({
      category: 'permanent',
      subsystem: 'database',
      errorType: 'DATABASE_P2002',
      retryable: false,
    });

    let zodErr: unknown;
    try {
      z.string().min(5).parse('a');
    } catch (e) {
      zodErr = e;
    }
    expect(zodErr).toBeInstanceOf(ZodError);
    expect(classifyFailure(zodErr)).toMatchObject({
      category: 'permanent',
      subsystem: 'validation',
      retryable: false,
    });

    expect(classifyFailure(new UnrecoverableError('permanent failure'))).toMatchObject({
      category: 'permanent',
      retryable: false,
    });

    // Ambiguous send timeout MUST NOT be retryable!
    expect(
      classifyFailure(new TelegramAmbiguousTimeoutError('sendMessage timed out')),
    ).toMatchObject({
      category: 'ambiguous',
      subsystem: 'telegram',
      errorType: 'TELEGRAM_AMBIGUOUS_TIMEOUT',
      retryable: false,
      ambiguous: true,
    });
  });
});

describe('Phase 15: Bounded Exponential Backoff, Jitter & Provider Cooldown', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });

  it('computes bounded exponential backoff with jitter and strictly honors retry_after floors', () => {
    const policy = PROVIDER_RETRY_POLICIES.openai; // base 2000, max 60000, jitter 0.35

    const low = computeRetryDelayMs(policy, 1, { randomValue: 0 });
    const mid = computeRetryDelayMs(policy, 1, { randomValue: 0.5 });
    const high = computeRetryDelayMs(policy, 1, { randomValue: 1 });
    expect(low).toBe(1_300);
    expect(mid).toBe(2_000);
    expect(high).toBe(2_700);

    // Must cap cleanly even at very high attempt numbers (never unbounded!)
    const capped = computeRetryDelayMs(policy, 25, { randomValue: 0.5 });
    expect(capped).toBe(60_000);

    // Retry-After floor + positive anti-storm jitter
    const raLow = computeRetryDelayMs(policy, 1, { retryAfterMs: 12_000, randomValue: 0 });
    const raHigh = computeRetryDelayMs(policy, 1, { retryAfterMs: 12_000, randomValue: 1 });
    expect(raLow).toBe(12_000);
    expect(raHigh).toBe(12_500);

    // Redis reconnect jitter spreads across workers while remaining bounded
    const rLow = buildJitteredRedisReconnectDelay(1, 0);
    const rHigh = buildJitteredRedisReconnectDelay(1, 1);
    const rCap = buildJitteredRedisReconnectDelay(50, 0.5);
    expect(rHigh).toBeGreaterThan(rLow);
    expect(rCap).toBe(5_000);
  });

  it('activates shared provider cooldown and clears consecutive failures upon recovery', async () => {
    const coordinator = createProviderCooldownCoordinator({ logger });

    expect(await coordinator.getRemainingCooldownMs('openai:gpt-4o-mini')).toBe(0);

    const delayMs = await coordinator.recordProviderBackoff('openai:gpt-4o-mini', {
      reason: 'provider_429',
      retryAfterMs: 2_000,
    });
    expect(delayMs).toBeGreaterThanOrEqual(2_000);
    expect(coordinator.getConsecutiveFailures('openai:gpt-4o-mini')).toBe(1);
    expect(await coordinator.getRemainingCooldownMs('openai:gpt-4o-mini')).toBeGreaterThan(0);

    await coordinator.recordSuccess('openai:gpt-4o-mini');
    expect(coordinator.getConsecutiveFailures('openai:gpt-4o-mini')).toBe(0);
    expect(await coordinator.getRemainingCooldownMs('openai:gpt-4o-mini')).toBe(0);
  });
});

describe('Phase 15: Operational Alerting & Privacy-Safe Logging', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });

  it('triggers all 6 operational alerts with cooldown deduplication and emits resolved notifications on recovery', async () => {
    let dbOk = true;
    let redisOk = true;
    let workerRunning = true;
    let deadLetters = 0;
    let outboxDeadLetters = 0;
    let recentDelivered = 10;
    let recentFailed = 0;

    const capturedAlerts: OperationalAlertPayload[] = [];
    const webhookFetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));

    const monitor = createOperationalAlertMonitor({
      logger,
      checkDatabaseHealth: () => Promise.resolve(dbOk),
      checkRedisHealth: () => Promise.resolve(redisOk),
      getWorkerStats: () => [
        {
          workerName: 'deliveries-worker',
          queueName: 'deliveries',
          concurrency: 4,
          running: workerRunning,
          completed: 10,
          failed: 0,
          terminalFailures: 0,
          stalled: 0,
        },
      ],
      getFailedJobBacklogCounts: () =>
        Promise.resolve({
          unresolvedDeadLetters: deadLetters,
          deadLetterOutboxEvents: outboxDeadLetters,
        }),
      getRecentDeliveryOutcomes: () =>
        Promise.resolve({ delivered: recentDelivered, failed: recentFailed }),
      sinks: [
        {
          name: 'memory-test-sink',
          send(alert) {
            capturedAlerts.push(alert);
            return Promise.resolve();
          },
        },
        createWebhookAlertSink({
          url: 'https://hooks.example.com/alerts',
          logger,
          fetchImpl: webhookFetch,
        }),
      ],
      thresholds: {
        translationFailureThreshold: 3,
        failedJobBacklogThreshold: 5,
        deliveryFailureRateThreshold: 0.3,
        deliveryFailureMinSamples: 10,
        cooldownMs: 60_000,
      },
    });

    // Baseline healthy
    const healthySnap = await monitor.evaluateOnce();
    expect(healthySnap.healthy).toBe(true);
    expect(capturedAlerts).toHaveLength(0);

    // Trigger all 6 conditions (note: first keep DB up so backlog + failure rate fire, then drop DB & Redis!)
    monitor.recordTranslationOutcome(false);
    monitor.recordTranslationOutcome(false);
    monitor.recordTranslationOutcome(false);
    deadLetters = 4;
    outboxDeadLetters = 2; // total 6 >= 5
    recentDelivered = 6;
    recentFailed = 4; // 40% >= 30% with 10 samples
    workerRunning = false;
    redisOk = false;

    const degradedSnap = await monitor.evaluateOnce();
    expect(degradedSnap.healthy).toBe(false);
    const firingTypes = new Set(
      capturedAlerts.filter((a) => a.state === 'firing').map((a) => a.type),
    );
    expect(firingTypes).toEqual(
      new Set([
        'REPEATED_TRANSLATION_FAILURES',
        'LARGE_FAILED_JOB_BACKLOG',
        'HIGH_DELIVERY_FAILURE_RATE',
        'WORKER_UNAVAILABLE',
        'REDIS_UNAVAILABLE',
      ]),
    );
    expect(webhookFetch).toHaveBeenCalledTimes(5);

    // Re-evaluating within cooldown MUST NOT spam duplicate firing alerts
    const beforeDedupCount = capturedAlerts.length;
    await monitor.evaluateOnce();
    expect(capturedAlerts.length).toBe(beforeDedupCount);

    // Simulate Neon DB outage too (fires DATABASE_UNAVAILABLE even when DB is down!)
    dbOk = false;
    await monitor.evaluateOnce();
    expect(
      capturedAlerts.some((a) => a.type === 'DATABASE_UNAVAILABLE' && a.state === 'firing'),
    ).toBe(true);

    // Recover everything -> emits `resolved` notifications cleanly
    dbOk = true;
    redisOk = true;
    workerRunning = true;
    deadLetters = 0;
    outboxDeadLetters = 0;
    recentDelivered = 15;
    recentFailed = 0;
    monitor.recordTranslationOutcome(true);

    const recoveredSnap = await monitor.evaluateOnce();
    expect(recoveredSnap.healthy).toBe(true);
    expect(monitor.getActiveAlerts()).toHaveLength(0);
    const resolvedTypes = new Set(
      capturedAlerts.filter((a) => a.state === 'resolved').map((a) => a.type),
    );
    expect(resolvedTypes).toEqual(
      new Set([
        'DATABASE_UNAVAILABLE',
        'REDIS_UNAVAILABLE',
        'WORKER_UNAVAILABLE',
        'REPEATED_TRANSLATION_FAILURES',
        'LARGE_FAILED_JOB_BACKLOG',
        'HIGH_DELIVERY_FAILURE_RATE',
      ]),
    );
  });

  it('logs every required operational delivery field while redacting secrets', () => {
    const logged: Array<{ level: string; payload: Record<string, unknown>; msg: string }> = [];
    const fakeLogger = {
      info: (payload: Record<string, unknown>, msg: string) =>
        logged.push({ level: 'info', payload, msg }),
      warn: (payload: Record<string, unknown>, msg: string) =>
        logged.push({ level: 'warn', payload, msg }),
      error: (payload: Record<string, unknown>, msg: string) =>
        logged.push({ level: 'error', payload, msg }),
    };

    const retryAt = new Date('2026-11-22T07:30:00.000Z');
    logDeliveryOperation(fakeLogger as unknown as typeof logger, {
      event: 'delivery_rate_limited',
      jobId: 'delivery__del_1',
      deliveryId: 'del_1',
      userId: 'usr_1',
      destinationId: 'dest_1',
      destinationChannelId: '-100123456',
      attemptNumber: 2,
      maxAttempts: 6,
      errorType: 'TELEGRAM_RATE_LIMITED',
      errorCategory: 'temporary',
      retryDelayMs: 5_000,
      nextRetryAt: retryAt,
      finalStatus: 'RETRYING',
      error: new Error(
        'Failed calling https://api.telegram.org/bot123456789:SECRET_TOKEN_123456789012345/sendMessage',
      ),
    });

    expect(logged).toHaveLength(1);
    const entry = logged[0];
    expect(entry?.level).toBe('warn');
    expect(entry?.payload).toMatchObject({
      jobId: 'delivery__del_1',
      deliveryId: 'del_1',
      userId: 'usr_1',
      destinationId: 'dest_1',
      destinationChannelId: '-100123456',
      attemptNumber: 2,
      errorType: 'TELEGRAM_RATE_LIMITED',
      errorCategory: 'temporary',
      retryDelayMs: 5_000,
      nextRetryAt: retryAt.toISOString(),
      finalStatus: 'RETRYING',
    });
    expect(JSON.stringify(entry?.payload)).not.toContain('SECRET_TOKEN_123456789012345');
  });
});
