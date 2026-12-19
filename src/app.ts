import type { Logger } from 'pino';
import { Telegraf } from 'telegraf';
import { createBotService, type BotContext, type BotService } from './bot/index.js';
import { buildZeroCreditsNotificationKeyboard } from './bot/keyboards/index.js';
import { buildCreditNotificationMessage } from './bot/messages.js';
import { createRedisSessionStore, type SessionStore } from './bot/session/session.store.js';
import { getSafeEnvSummary, loadEnv, parseEnv, type Env, type ProcessRole } from './config/env.js';
import { createLogger } from './config/logger.js';
import { createDatabaseClient, type DatabaseClient } from './database/prisma.js';
import {
  createHealthServer,
  type HealthServerService,
  type PaymentWebhookRouteHandler,
  type ReadinessCheckEntry,
  type ReadinessReport,
} from './health/index.js';
import {
  createTelegramDeliverySender,
  createTelegramEditSynchronizer,
  createTelegramRateLimiter,
  createTempMediaManager,
  type EditSyncStageExecutor,
  type TelegramRateLimiter,
  type TempMediaManager,
} from './distribution/index.js';
import {
  createPerformanceMetricsCollector,
  type PerformanceMetricsCollector,
  type PerformanceMetricsSnapshot,
} from './performance/index.js';
import { createRedisConnectionManager, type RedisConnectionManager } from './queue/connection.js';
import {
  createLoggerAlertSink,
  createMessageRetentionService,
  createOperationalAlertMonitor,
  createTelegramAdminAlertSink,
  createWebhookAlertSink,
  type AlertMonitorThresholds,
  type AlertSink,
  type DeliveryRecoveryService,
  type MessageRetentionService,
  type OperationalAlertMonitor,
} from './reliability/index.js';
import { createRepositories, type Repositories } from './repositories/index.js';
import { createAbuseGuard, type AbuseGuard } from './security/index.js';
import {
  createAdminAuthService,
  createAdminService,
  type AdminAuthService,
  type AdminService,
} from './services/admin/index.js';
import {
  createAccessControlService,
  createBillingService,
  createCreditPurchaseCalculatorService,
  createEntitlementService,
  createHeleketClient,
  createPaymentReconciliationService,
  type AccessControlService,
  type BillingService,
  type EntitlementService,
  type HeleketClient,
  type PaymentReconciliationService,
} from './services/billing/index.js';
import {
  createDestinationService,
  type DestinationService,
} from './services/destination/destination.service.js';
import {
  createUserReportingService,
  type UserReportingService,
} from './services/reporting/reporting.service.js';
import type {
  DeliveryStageExecutor,
  TranslationStageExecutor,
} from './services/distribution/pipeline-stages.service.js';
import {
  createSourcePostIngestionService,
  type SourcePostIngestionService,
} from './services/source/source-post-ingestion.service.js';
import { createSourceService, type SourceService } from './services/source/source.service.js';
import {
  createUserDashboardService,
  type UserDashboardService,
} from './services/user/dashboard.service.js';
import { createUserService, type UserService } from './services/user/user.service.js';
import { createTelegramPermissionVerifier } from './telegram/permissions.js';
import {
  createTranslationCache,
  createTranslationProviderFromEnv,
  createTranslationService,
  type TranslationProvider,
  type TranslationService,
} from './translation/index.js';
import type { LifecycleService } from './types/index.js';
import { AppError } from './utils/errors.js';
import { sanitizeErrorForLog } from './utils/redact.js';
import {
  createPipelineOrchestrator,
  type PipelineConcurrencyConfig,
  type PipelineOrchestrator,
} from './workers/pipeline/index.js';

export interface CreateApplicationOptions {
  readonly envSource?: NodeJS.ProcessEnv;
  readonly loadDotenv?: boolean;
  readonly services?: readonly LifecycleService[];
  readonly logger?: Logger;
}

export interface Application {
  readonly env: Env;
  readonly logger: Logger;
  isRunning(): boolean;
  start(): Promise<void>;
  stop(reason?: string): Promise<void>;
}

export interface CreateRuntimeApplicationOptions {
  readonly envSource?: NodeJS.ProcessEnv;
  readonly loadDotenv?: boolean;
  readonly logger?: Logger;
  readonly processRole?: ProcessRole;
  readonly enableHealthServer?: boolean;
  readonly databaseClient?: DatabaseClient;
  readonly redisManager?: RedisConnectionManager;
  readonly sessionStore?: SessionStore;
  readonly sessionKeyPrefix?: string;
  readonly queuePrefix?: string;
  readonly enableProcessingPipeline?: boolean;
  readonly pipelineConcurrency?: PipelineConcurrencyConfig;
  readonly outboxPollIntervalMs?: number;
  readonly outboxReconcileIntervalMs?: number;
  readonly staleDeliveryThresholdMs?: number;
  readonly translationProvider?: TranslationProvider;
  readonly translationService?: TranslationService;
  readonly translationExecutor?: TranslationStageExecutor;
  readonly deliveryExecutor?: DeliveryStageExecutor;
  readonly editExecutor?: EditSyncStageExecutor;
  readonly deliveryRateLimiter?: TelegramRateLimiter;
  readonly abuseGuard?: AbuseGuard;
  readonly tempMediaManager?: TempMediaManager;
  readonly enableAlertMonitor?: boolean;
  readonly alertSinks?: readonly AlertSink[];
  readonly alertThresholds?: AlertMonitorThresholds;
  readonly heleketClient?: HeleketClient;
  readonly entitlementService?: EntitlementService;
  readonly accessControlService?: AccessControlService;
  readonly billingService?: BillingService;
  readonly enablePaymentReconciliation?: boolean;
  readonly enableMessageRetention?: boolean;
  readonly messageRetentionIntervalMs?: number;
  readonly messageRetentionInitialDelayMs?: number;
  readonly adminAuthService?: AdminAuthService;
  readonly adminService?: AdminService;
  readonly botInstance?: Telegraf<BotContext>;
  readonly onBotPollingError?: (error: Error) => void;
}

export interface RuntimeApplication extends Application {
  readonly processRole: ProcessRole;
  readonly db: DatabaseClient;
  readonly redis: RedisConnectionManager;
  readonly repositories: Repositories;
  readonly userService: UserService;
  readonly sourceService: SourceService;
  readonly destinationService: DestinationService;
  readonly sourcePostIngestionService: SourcePostIngestionService;
  readonly dashboardService: UserDashboardService;
  readonly reportingService: UserReportingService;
  readonly entitlementService: EntitlementService;
  readonly accessControlService: AccessControlService;
  readonly billingService: BillingService;
  readonly paymentReconciliationService: PaymentReconciliationService;
  readonly adminAuthService: AdminAuthService;
  readonly adminService: AdminService;
  readonly translationService: TranslationService;
  readonly deliveryRateLimiter: TelegramRateLimiter;
  readonly abuseGuard: AbuseGuard;
  readonly tempMediaManager: TempMediaManager;
  readonly pipeline: PipelineOrchestrator | undefined;
  readonly recoveryService: DeliveryRecoveryService | undefined;
  readonly messageRetentionService: MessageRetentionService;
  readonly alertMonitor: OperationalAlertMonitor;
  readonly performanceMetrics: PerformanceMetricsCollector;
  readonly botService: BotService;
  readonly healthServer: HealthServerService | undefined;
  checkReadiness(): Promise<ReadinessReport>;
  getPerformanceSnapshot(): Promise<PerformanceMetricsSnapshot>;
}

export function createApplication(options: CreateApplicationOptions = {}): Application {
  const env = options.envSource
    ? parseEnv(options.envSource)
    : loadEnv({ loadDotenv: options.loadDotenv ?? true });

  const logger =
    options.logger ??
    createLogger({
      nodeEnv: env.NODE_ENV,
      level: env.LOG_LEVEL,
    });

  const services: readonly LifecycleService[] = options.services ?? [];
  const startedServices: LifecycleService[] = [];

  let running = false;
  let stopPromise: Promise<void> | null = null;

  return {
    env,
    logger,

    isRunning(): boolean {
      return running;
    },

    async start(): Promise<void> {
      if (running) {
        logger.warn('Application start called while already running');
        return;
      }

      logger.info({ config: getSafeEnvSummary(env) }, 'Initializing application runtime');

      try {
        for (const service of services) {
          logger.info({ component: service.name }, 'Starting service');
          await service.start();
          startedServices.push(service);
          logger.info({ component: service.name }, 'Service started');
        }
      } catch (error) {
        logger.error(
          { err: sanitizeErrorForLog(error) },
          'Application startup failed; rolling back started services',
        );
        await stopStartedServices(startedServices, logger);
        throw error;
      }

      running = true;
      logger.info(
        { startedComponents: startedServices.map((service) => service.name) },
        'Application runtime ready',
      );
    },

    async stop(reason = 'manual'): Promise<void> {
      if (stopPromise) {
        return stopPromise;
      }

      if (!running && startedServices.length === 0) {
        return;
      }

      stopPromise = (async () => {
        logger.info({ reason }, 'Stopping application runtime');
        await stopStartedServices(startedServices, logger);
        running = false;
        logger.info({ reason }, 'Application runtime stopped cleanly');
      })();

      try {
        await stopPromise;
      } finally {
        stopPromise = null;
      }
    },
  };
}

export function createRuntimeApplication(
  options: CreateRuntimeApplicationOptions = {},
): RuntimeApplication {
  const env = options.envSource
    ? parseEnv(options.envSource)
    : loadEnv({ loadDotenv: options.loadDotenv ?? true });

  const logger =
    options.logger ??
    createLogger({
      nodeEnv: env.NODE_ENV,
      level: env.LOG_LEVEL,
    });

  const db =
    options.databaseClient ??
    createDatabaseClient(env.DATABASE_URL, logger, {
      maxPoolSize: env.DATABASE_POOL_MAX,
    });
  const redis = options.redisManager ?? createRedisConnectionManager(env.REDIS_URL, logger);
  const repositories = createRepositories(db.prisma, {
    albumCollectionWindowMs: env.ALBUM_COLLECTION_WINDOW_MS,
    albumMaxWaitMs: env.ALBUM_MAX_WAIT_MS,
  });
  const userService = createUserService(repositories.users);
  const abuseGuard =
    options.abuseGuard ??
    createAbuseGuard({
      redisManager: redis,
      logger,
      ...(options.queuePrefix ? { prefix: `${options.queuePrefix}:abuse:` } : {}),
      config: {
        commandLimitMax: env.ABUSE_COMMAND_RATE_LIMIT_MAX,
        commandLimitWindowMs: env.ABUSE_COMMAND_RATE_LIMIT_WINDOW_MS,
        registrationLimitMax: env.ABUSE_REGISTRATION_RATE_LIMIT_MAX,
        registrationLimitWindowMs: env.ABUSE_REGISTRATION_RATE_LIMIT_WINDOW_MS,
        manualRetryLimitMax: env.ABUSE_MANUAL_RETRY_RATE_LIMIT_MAX,
        manualRetryLimitWindowMs: env.ABUSE_MANUAL_RETRY_RATE_LIMIT_WINDOW_MS,
        sourceIngestionLimitMax: env.ABUSE_SOURCE_INGESTION_RATE_LIMIT_MAX,
        sourceIngestionLimitWindowMs: env.ABUSE_SOURCE_INGESTION_RATE_LIMIT_WINDOW_MS,
        maxDestinationsPerUser: env.ABUSE_MAX_DESTINATIONS_PER_USER,
      },
    });

  const processRole: ProcessRole = options.processRole ?? env.PROCESS_ROLE;
  const runsReceiver = processRole === 'all' || processRole === 'receiver';
  const runsWorker = processRole === 'all' || processRole === 'worker';
  const enablePipeline = options.enableProcessingPipeline ?? runsWorker;
  const enableAlertMonitor = options.enableAlertMonitor ?? runsWorker;
  const performanceMetrics = createPerformanceMetricsCollector();

  const translationCache = createTranslationCache({
    translationRepository: repositories.translations,
    redisManager: redis,
    logger,
    ttlSeconds: env.TRANSLATION_CACHE_TTL_SECONDS,
    ...(options.queuePrefix ? { redisPrefix: `${options.queuePrefix}:translation-cache:` } : {}),
  });

  const translationProvider =
    options.translationProvider ?? createTranslationProviderFromEnv(env, logger);

  const translationService =
    options.translationService ??
    createTranslationService({
      provider: translationProvider,
      cache: translationCache,
      logger,
      maxInputChars: env.TRANSLATION_MAX_INPUT_CHARS,
    });

  const bot = options.botInstance ?? new Telegraf<BotContext>(env.BOT_TOKEN);
  const getBotId = (): string | undefined => (bot.botInfo ? String(bot.botInfo.id) : undefined);

  const deliveryRateLimiter =
    options.deliveryRateLimiter ??
    createTelegramRateLimiter({
      redisManager: redis,
      logger,
      perChatMinIntervalMs: env.TELEGRAM_PER_CHAT_MIN_INTERVAL_MS,
      ...(options.queuePrefix ? { prefix: `${options.queuePrefix}:tg-rl:` } : {}),
    });

  const tempMediaManager =
    options.tempMediaManager ??
    createTempMediaManager({
      logger,
      maxDownloadBytes: env.MEDIA_MAX_DOWNLOAD_BYTES,
      maxUploadBytes: env.MEDIA_MAX_UPLOAD_BYTES,
      tempTtlMs: env.MEDIA_TEMP_TTL_MS,
    });

  const defaultDeliveryExecutor = createTelegramDeliverySender({
    telegram: bot.telegram,
    getBotId,
    logger,
    sendTimeoutMs: env.TELEGRAM_SEND_TIMEOUT_MS,
    tempMediaManager,
  });

  const effectiveDeliveryExecutor = options.deliveryExecutor ?? defaultDeliveryExecutor;

  const defaultEditExecutor = createTelegramEditSynchronizer({
    telegram: bot.telegram,
    deliveryExecutor: effectiveDeliveryExecutor,
    getBotId,
    logger,
    sendTimeoutMs: env.TELEGRAM_SEND_TIMEOUT_MS,
  });

  const pipelineRef: { current: PipelineOrchestrator | undefined } = { current: undefined };

  const builtInAlertSinks: AlertSink[] = [createLoggerAlertSink(logger)];
  if (env.ALERT_WEBHOOK_URL) {
    builtInAlertSinks.push(createWebhookAlertSink({ url: env.ALERT_WEBHOOK_URL, logger }));
  }
  if (env.ALERT_TELEGRAM_CHAT_ID) {
    builtInAlertSinks.push(
      createTelegramAdminAlertSink({
        telegram: bot.telegram,
        chatId: env.ALERT_TELEGRAM_CHAT_ID,
        logger,
      }),
    );
  }
  if (options.alertSinks) {
    builtInAlertSinks.push(...options.alertSinks);
  }

  const alertMonitor = createOperationalAlertMonitor({
    logger,
    checkDatabaseHealth: async () => {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          db.ping(),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              reject(new Error('Database health ping timed out'));
            }, 5_000);
            timer.unref();
          }),
        ]);
        return true;
      } catch {
        return false;
      } finally {
        if (timer) {
          clearTimeout(timer);
        }
      }
    },
    checkRedisHealth: async () => {
      try {
        return (await redis.ping(3_000)) === 'PONG';
      } catch {
        return false;
      }
    },
    getWorkerStats: () => pipelineRef.current?.workerRegistry.getStats() ?? [],
    getFailedJobBacklogCounts: async () => {
      const [deadLetterByQueue, outboxMetrics] = await Promise.all([
        repositories.deadLetters.countUnresolvedByQueue(),
        repositories.outbox.getMetrics(),
      ]);
      const unresolvedDeadLetters = Object.values(deadLetterByQueue).reduce(
        (sum, count) => sum + count,
        0,
      );
      return {
        unresolvedDeadLetters,
        deadLetterOutboxEvents: outboxMetrics.deadLetter,
      };
    },
    getRecentDeliveryOutcomes: (since) => repositories.deliveries.countRecentOutcomes(since),
    sinks: builtInAlertSinks,
    thresholds: {
      evaluationIntervalMs: env.ALERT_EVALUATION_INTERVAL_MS,
      cooldownMs: env.ALERT_COOLDOWN_MS,
      translationFailureThreshold: env.ALERT_TRANSLATION_FAILURE_THRESHOLD,
      failedJobBacklogThreshold: env.ALERT_FAILED_JOB_BACKLOG_THRESHOLD,
      deliveryFailureRateThreshold: env.ALERT_DELIVERY_FAILURE_RATE_THRESHOLD,
      deliveryFailureMinSamples: env.ALERT_DELIVERY_FAILURE_MIN_SAMPLES,
      retentionCleanupFailureThreshold: env.ALERT_RETENTION_CLEANUP_FAILURE_THRESHOLD,
      ...options.alertThresholds,
    },
  });

  const entitlementService =
    options.entitlementService ??
    createEntitlementService({
      prisma: db.prisma,
      logger,
      defaultBillingConfig: {
        lifetimePriceCents: env.LIFETIME_ACCESS_PRICE_CENTS,
        lifetimeCurrency: env.LIFETIME_ACCESS_CURRENCY,
        lifetimeBonusCredits: env.LIFETIME_BONUS_CREDITS,
        creditsPerDelivery: env.CREDITS_PER_DELIVERY,
        creditsPerUsd: env.CREDITS_PER_USD,
        maxCreditPurchaseCents: env.MAX_CREDIT_PURCHASE_CENTS,
      },
      adminTelegramUserIds: env.ADMIN_TELEGRAM_USER_IDS,
      onCreditNotification: async (event) => {
        await bot.telegram.sendMessage(
          event.telegramUserId,
          buildCreditNotificationMessage(event),
          buildZeroCreditsNotificationKeyboard(),
        );
      },
    });

  const accessControlService =
    options.accessControlService ??
    createAccessControlService({
      entitlementService,
      logger,
    });

  const derivedHeleketCallbackUrl =
    env.HELEKET_WEBHOOK_CALLBACK_URL ??
    (env.WEBHOOK_DOMAIN
      ? `${env.WEBHOOK_DOMAIN.replace(/\/+$/, '')}${env.HELEKET_WEBHOOK_PATH}`
      : undefined);

  const heleketClient =
    options.heleketClient ??
    createHeleketClient({
      merchantId: env.HELEKET_MERCHANT_ID,
      paymentApiKey: env.HELEKET_PAYMENT_API_KEY,
      apiBaseUrl: env.HELEKET_API_BASE_URL,
      defaultCallbackUrl: derivedHeleketCallbackUrl,
      allowedWebhookIps: env.HELEKET_ALLOWED_WEBHOOK_IPS,
      defaultInvoiceLifetimeSeconds: env.HELEKET_INVOICE_LIFETIME_SECONDS,
      logger,
    });

  const pipeline = enablePipeline
    ? createPipelineOrchestrator({
        prisma: db.prisma,
        repositories,
        redisManager: redis,
        logger,
        alertMonitor,
        performanceMetrics,
        entitlementService,
        concurrency: {
          incomingPosts:
            options.pipelineConcurrency?.incomingPosts ?? env.WORKER_CONCURRENCY_INCOMING,
          userDistribution:
            options.pipelineConcurrency?.userDistribution ?? env.WORKER_CONCURRENCY_DISTRIBUTION,
          translations:
            options.pipelineConcurrency?.translations ?? env.WORKER_CONCURRENCY_TRANSLATION,
          deliveries: options.pipelineConcurrency?.deliveries ?? env.WORKER_CONCURRENCY_DELIVERY,
        },
        outboxPollIntervalMs: options.outboxPollIntervalMs ?? env.OUTBOX_POLL_INTERVAL_MS,
        outboxBatchSize: env.OUTBOX_BATCH_SIZE,
        outboxDispatchConcurrency: env.OUTBOX_DISPATCH_CONCURRENCY,
        outboxLeaseDurationMs: env.OUTBOX_LEASE_MS,
        translationService,
        translationFailurePolicy: env.TRANSLATION_FAILURE_POLICY,
        deliveryExecutor: effectiveDeliveryExecutor,
        editExecutor: options.editExecutor ?? defaultEditExecutor,
        editFailureFallbackPolicy: env.EDIT_FAILURE_FALLBACK_POLICY,
        editResendAfterFailureEnabled: env.EDIT_RESEND_AFTER_FAILURE_ENABLED,
        editDeleteResendMaxAgeHours: env.EDIT_DELETE_RESEND_MAX_AGE_HOURS,
        rateLimiter: deliveryRateLimiter,
        deliveryGlobalLimiter: {
          max: env.TELEGRAM_GLOBAL_RATE_LIMIT_MAX,
          duration: env.TELEGRAM_GLOBAL_RATE_LIMIT_WINDOW_MS,
        },
        ...(options.queuePrefix ? { queuePrefix: options.queuePrefix } : {}),
        ...(options.outboxReconcileIntervalMs !== undefined
          ? { outboxReconcileIntervalMs: options.outboxReconcileIntervalMs }
          : {}),
        ...(options.staleDeliveryThresholdMs !== undefined
          ? { staleDeliveryThresholdMs: options.staleDeliveryThresholdMs }
          : {}),
        ...(options.translationExecutor
          ? { translationExecutor: options.translationExecutor }
          : {}),
      })
    : undefined;
  pipelineRef.current = pipeline;

  const permissionVerifier = createTelegramPermissionVerifier(
    bot.telegram,
    logger,
    () => bot.botInfo?.id,
  );
  const dashboardService = createUserDashboardService({
    users: repositories.users,
    sources: repositories.sources,
    destinations: repositories.destinations,
    deliveries: repositories.deliveries,
    permissionVerifier,
    accessControlService,
    entitlementService,
  });
  const sourceService = createSourceService({
    sourceRepository: repositories.sources,
    permissionVerifier,
    accessControlService,
    abuseGuard,
    logger,
  });
  const destinationService = createDestinationService({
    destinationRepository: repositories.destinations,
    sourceRepository: repositories.sources,
    deliveryRepository: repositories.deliveries,
    permissionVerifier,
    accessControlService,
    entitlementService,
    abuseGuard,
    logger,
  });
  const creditPurchaseCalculatorService = createCreditPurchaseCalculatorService({
    entitlementService,
  });
  const billingService =
    options.billingService ??
    createBillingService({
      prisma: db.prisma,
      entitlementService,
      heleketClient,
      creditPurchaseCalculatorService,
      notifyUser: async (telegramUserId, message) => {
        await bot.telegram.sendMessage(telegramUserId, message);
      },
      logger,
    });

  const paymentReconciliationService = createPaymentReconciliationService({
    prisma: db.prisma,
    billingService,
    paymentProvider: heleketClient,
    logger,
    enabled:
      options.enablePaymentReconciliation ??
      (runsWorker && env.HELEKET_RECONCILIATION_ENABLED && env.NODE_ENV !== 'test'),
    intervalMs: env.HELEKET_RECONCILIATION_INTERVAL_MS,
    batchSize: env.HELEKET_RECONCILIATION_BATCH_SIZE,
    requestDelayMs: env.HELEKET_RECONCILIATION_REQUEST_DELAY_MS,
  });

  const messageRetentionService = createMessageRetentionService({
    prisma: db.prisma,
    redisManager: redis,
    logger,
    ...(pipeline ? { queueRegistry: pipeline.queueRegistry } : {}),
    entitlementService,
    tempMediaManager,
    alertMonitor,
    ...(options.queuePrefix
      ? {
          lockKey: `${options.queuePrefix}:message-retention:lock`,
          translationCachePrefix: `${options.queuePrefix}:translation-cache:`,
          deliveryReceiptPrefix: `${options.queuePrefix}:delivery-receipt:`,
        }
      : {}),
    enabled:
      options.enableMessageRetention ??
      (runsWorker && env.MESSAGE_RETENTION_CLEANUP_ENABLED && env.NODE_ENV !== 'test'),
    intervalMs: options.messageRetentionIntervalMs ?? env.MESSAGE_RETENTION_CLEANUP_INTERVAL_MS,
    ...(options.messageRetentionInitialDelayMs !== undefined
      ? { initialDelayMs: options.messageRetentionInitialDelayMs }
      : {}),
    batchSize: env.MESSAGE_RETENTION_BATCH_SIZE,
    maxBatchesPerRun: env.MESSAGE_RETENTION_MAX_BATCHES_PER_RUN,
    lockTtlMs: env.MESSAGE_RETENTION_LOCK_TTL_MS,
    maxProcessingDeadlineMs: env.MESSAGE_MAX_PROCESSING_DEADLINE_MS,
    activeJobLeaseMs: env.MESSAGE_ACTIVE_JOB_LEASE_MS,
    failureAlertThreshold: env.ALERT_RETENTION_CLEANUP_FAILURE_THRESHOLD,
  });

  const adminAuthService =
    options.adminAuthService ??
    createAdminAuthService({
      adminPassword: env.ADMIN_PASSWORD,
      prisma: db.prisma,
      logger,
      allowedAdminTelegramUserIds: env.ADMIN_TELEGRAM_USER_IDS,
      sessionTtlSeconds: env.ADMIN_SESSION_TTL_SECONDS,
      inactivityTimeoutSeconds: env.ADMIN_INACTIVITY_TIMEOUT_SECONDS,
      maxLoginAttempts: env.ADMIN_MAX_LOGIN_ATTEMPTS,
      lockoutSeconds: env.ADMIN_LOCKOUT_SECONDS,
      loginRateLimitMax: env.ADMIN_LOGIN_RATE_LIMIT_MAX,
      loginRateLimitWindowSeconds: env.ADMIN_LOGIN_RATE_LIMIT_WINDOW_SECONDS,
    });

  const adminService =
    options.adminService ??
    createAdminService({
      prisma: db.prisma,
      entitlementService,
      adminAuthService,
      billingService,
      logger,
    });

  const paymentWebhook: PaymentWebhookRouteHandler = {
    path: env.HELEKET_WEBHOOK_PATH,
    async handleWebhook(rawBody: string, sourceIp?: string) {
      const outcome = await billingService.processVerifiedHeleketWebhook(
        rawBody,
        sourceIp ? { sourceIp } : undefined,
      );
      if (outcome.status === 'rejected') {
        if (outcome.reason === 'INVALID_SIGNATURE' || outcome.reason === 'IP_NOT_ALLOWED') {
          return { statusCode: 403, body: { ok: false, error: outcome.reason } };
        }
        return { statusCode: 400, body: { ok: false, error: outcome.reason } };
      }
      return { statusCode: 200, body: { ok: true, status: outcome.status } };
    },
  };

  const reportingService = createUserReportingService({
    deliveries: repositories.deliveries,
    sources: repositories.sources,
    destinations: repositories.destinations,
    permissionVerifier,
    entitlementService,
    accessControlService,
    abuseGuard,
    ...(pipeline ? { deliveryReceiptStore: pipeline.deliveryReceiptStore } : {}),
    ...(pipeline
      ? {
          onOutboxEnqueued: () => {
            pipeline.outboxDispatcher.nudge();
          },
        }
      : {}),
    logger,
  });
  const sourcePostIngestionService = createSourcePostIngestionService({
    sourceRepository: repositories.sources,
    incomingMessageRepository: repositories.incomingMessages,
    logger,
    getBotId,
    performanceMetrics,
    abuseGuard,
    entitlementService,
    fanoutConcurrency: env.INGESTION_FANOUT_CONCURRENCY,
    ...(pipeline
      ? {
          onDurableWorkEnqueued: () => {
            pipeline.outboxDispatcher.nudge();
          },
        }
      : {}),
  });

  // Reuse the shared non-blocking Redis connection lazily for expiring per-user conversation sessions.
  const sessionStore =
    options.sessionStore ??
    createRedisSessionStore(redis, logger, {
      ...(options.sessionKeyPrefix ? { prefix: options.sessionKeyPrefix } : {}),
    });

  const botServiceRef: { current: BotService | undefined } = { current: undefined };

  const checkReadiness = async (): Promise<ReadinessReport> => {
    const checkDb = async (): Promise<ReadinessCheckEntry> => {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          db.ping(),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              reject(new Error('Database readiness ping timed out'));
            }, 3_000);
            timer.unref();
          }),
        ]);
        return { ok: true };
      } catch {
        return { ok: false, detail: 'PostgreSQL unreachable' };
      } finally {
        if (timer) {
          clearTimeout(timer);
        }
      }
    };

    const checkRedis = async (): Promise<ReadinessCheckEntry> => {
      try {
        const pong = await redis.ping(3_000);
        return pong === 'PONG' ? { ok: true } : { ok: false, detail: 'Unexpected PING response' };
      } catch {
        return { ok: false, detail: 'Redis unreachable' };
      }
    };

    const [dbCheck, redisCheck] = await Promise.all([checkDb(), checkRedis()]);
    const checks: Record<string, ReadinessCheckEntry> = {
      database: dbCheck,
      redis: redisCheck,
    };

    if (runsReceiver) {
      const botRunning = botServiceRef.current?.isRunning() ?? false;
      checks['bot'] = botRunning ? { ok: true } : { ok: false, detail: 'Bot receiver not running' };
    }

    if (enablePipeline && pipeline) {
      const workerStats = pipeline.workerRegistry.getStats();
      const workersHealthy = workerStats.length > 0 && workerStats.every((stat) => stat.running);
      checks['workers'] = workersHealthy
        ? { ok: true, detail: `${workerStats.length} workers active` }
        : { ok: false, detail: 'One or more BullMQ workers are not running' };
    }

    if (messageRetentionService.isRunning()) {
      const retentionStatus = messageRetentionService.getStatus();
      const retentionHealthy =
        retentionStatus.consecutiveFailures < env.ALERT_RETENTION_CLEANUP_FAILURE_THRESHOLD;
      checks['messageRetention'] = retentionHealthy
        ? {
            ok: true,
            detail: retentionStatus.lastSuccessfulCleanupAt
              ? `active (lastSuccess=${retentionStatus.lastSuccessfulCleanupAt})`
              : 'active (scheduled)',
          }
        : {
            ok: false,
            detail: `24h retention cleanup failed ${retentionStatus.consecutiveFailures} consecutive time(s)`,
          };
    }

    const allOk = Object.values(checks).every((entry) => entry.ok);
    return {
      status: allOk ? 'ready' : 'degraded',
      role: processRole,
      mode: env.TELEGRAM_MODE,
      uptimeSeconds: Math.floor(process.uptime()),
      checks,
    };
  };

  const botService = createBotService({
    env,
    logger,
    userService,
    dashboardService,
    reportingService,
    sourceService,
    destinationService,
    sourcePostIngestionService,
    entitlementService,
    accessControlService,
    billingService,
    adminAuthService,
    adminService,
    paymentWebhook,
    abuseGuard,
    processRole,
    checkReadiness,
    sessionStore,
    botInstance: bot,
    ...(options.onBotPollingError ? { onPollingError: options.onBotPollingError } : {}),
  });
  botServiceRef.current = botService;

  const usesWebhookServer = runsReceiver && env.TELEGRAM_MODE === 'webhook';
  const shouldStartHealthServer =
    !usesWebhookServer && (options.enableHealthServer ?? env.NODE_ENV !== 'test');
  const healthServer = shouldStartHealthServer
    ? createHealthServer({
        port: env.PORT,
        role: processRole,
        mode: env.TELEGRAM_MODE,
        logger,
        checkReadiness,
        paymentWebhook,
      })
    : undefined;

  const databaseService: LifecycleService = {
    name: 'database',
    async start(): Promise<void> {
      try {
        await db.ping();
      } catch (error) {
        await db.disconnect();
        throw new AppError(
          `Failed to connect to Neon PostgreSQL: ${sanitizeErrorForLog(error).message}`,
          'DATABASE_CONNECTION_ERROR',
        );
      }
    },
    async stop(): Promise<void> {
      await db.disconnect();
    },
  };

  const redisService: LifecycleService = {
    name: 'redis',
    async start(): Promise<void> {
      try {
        const pong = await redis.ping();
        if (pong !== 'PONG') {
          throw new AppError(`Unexpected Redis PING response: ${pong}`, 'REDIS_CONNECTION_ERROR');
        }
        if (env.NODE_ENV === 'production') {
          try {
            const parsedRedis = new URL(env.REDIS_URL);
            if (!parsedRedis.password) {
              logger.warn(
                { component: 'redis', host: redis.target.host },
                'Production Redis connection has no password configured; enable Redis AUTH/ACL and TLS (rediss://)',
              );
            }
          } catch {
            // Already validated by parseEnv.
          }
        }
        await redis.checkEvictionPolicy();
      } catch (error) {
        await redis.close();
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          `Failed to connect to Redis: ${sanitizeErrorForLog(error).message}`,
          'REDIS_CONNECTION_ERROR',
        );
      }
    },
    async stop(): Promise<void> {
      await redis.close();
    },
  };

  const tempMediaLifecycleService: LifecycleService = {
    name: 'temp-media-cleanup',
    async start(): Promise<void> {
      await tempMediaManager.sweepStaleFiles().catch(() => undefined);
    },
    async stop(): Promise<void> {
      performanceMetrics.close();
      await tempMediaManager.sweepStaleFiles(0).catch(() => undefined);
    },
  };

  // Worker-only processes verify bot identity once (for file_id scoping) without starting polling or webhooks.
  const botIdentityService: LifecycleService = {
    name: 'telegram-bot-identity',
    async start(): Promise<void> {
      if (bot.botInfo) {
        return;
      }
      const botInfo = await bot.telegram.getMe();
      bot.botInfo = botInfo;
      logger.info(
        {
          component: 'telegram-bot-identity',
          botId: String(botInfo.id),
          botUsername: botInfo.username,
          processRole,
        },
        'Verified Telegram bot identity for worker process (no update polling/webhook started)',
      );
    },
    stop(): Promise<void> {
      return Promise.resolve();
    },
  };

  const adminSessionLifecycleService: LifecycleService = {
    name: 'admin-sessions',
    start(): Promise<void> {
      return Promise.resolve();
    },
    stop(): Promise<void> {
      adminAuthService.invalidateAllSessions();
      return Promise.resolve();
    },
  };

  // Startup order: DB -> Redis -> Admin Sessions -> (Temp Media / Bot Identity / Pipeline / Alert Monitor) -> Bot Receiver -> Health Server
  // Shutdown order (LIFO): Health Server -> Bot Receiver -> Alert Monitor -> Pipeline -> Temp Media -> Admin Sessions -> Redis -> DB
  const lifecycleServices: LifecycleService[] = [
    databaseService,
    redisService,
    adminSessionLifecycleService,
  ];
  if (runsWorker) {
    lifecycleServices.push(tempMediaLifecycleService);
  }
  if (!runsReceiver) {
    lifecycleServices.push(botIdentityService);
  }
  if (pipeline) {
    lifecycleServices.push(pipeline);
  }
  if (enableAlertMonitor) {
    lifecycleServices.push(alertMonitor);
  }
  if (runsWorker) {
    lifecycleServices.push(paymentReconciliationService);
    lifecycleServices.push(messageRetentionService);
  }
  if (runsReceiver) {
    lifecycleServices.push(botService);
  }
  if (healthServer) {
    lifecycleServices.push(healthServer);
  }

  const baseApp = createApplication({
    envSource: options.envSource ?? process.env,
    loadDotenv: false,
    logger,
    services: lifecycleServices,
  });

  return {
    ...baseApp,
    processRole,
    db,
    redis,
    repositories,
    userService,
    sourceService,
    destinationService,
    sourcePostIngestionService,
    dashboardService,
    reportingService,
    entitlementService,
    accessControlService,
    billingService,
    paymentReconciliationService,
    adminAuthService,
    adminService,
    translationService,
    deliveryRateLimiter,
    abuseGuard,
    tempMediaManager,
    pipeline,
    recoveryService: pipeline?.recoveryService,
    messageRetentionService,
    alertMonitor,
    performanceMetrics,
    botService,
    healthServer,
    checkReadiness,
    async getPerformanceSnapshot(): Promise<PerformanceMetricsSnapshot> {
      const queueBacklog = pipeline ? await pipeline.queueRegistry.getQueueCounts() : undefined;
      return performanceMetrics.getSnapshot({
        ...(queueBacklog ? { queueBacklog } : {}),
        translationMetrics: translationService.getMetrics(),
      });
    },
  };
}

async function stopStartedServices(services: LifecycleService[], logger: Logger): Promise<void> {
  while (services.length > 0) {
    const service = services.pop();
    if (!service) {
      continue;
    }

    try {
      logger.info({ component: service.name }, 'Stopping service');
      await service.stop();
      logger.info({ component: service.name }, 'Service stopped');
    } catch (error) {
      logger.error(
        { err: sanitizeErrorForLog(error), component: service.name },
        'Error while stopping service',
      );
    }
  }
}
