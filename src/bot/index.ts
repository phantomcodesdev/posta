import { createHash, timingSafeEqual } from 'node:crypto';
import http, { type IncomingMessage, type Server } from 'node:http';
import type { Logger } from 'pino';
import { Telegraf, TelegramError as TelegrafApiError } from 'telegraf';
import type { Update } from 'telegraf/types';
import type { Env, ProcessRole, TelegramMode } from '../config/env.js';
import {
  buildLivenessPayload,
  type PaymentWebhookRouteHandler,
  type ReadinessReport,
} from '../health/index.js';
import type { AbuseGuard } from '../security/abuse-guard.js';
import type { AdminAuthService, AdminService } from '../services/admin/index.js';
import type {
  AccessControlService,
  BillingService,
  EntitlementService,
} from '../services/billing/index.js';
import type { DestinationService } from '../services/destination/destination.service.js';
import type { UserReportingService } from '../services/reporting/reporting.service.js';
import type { SourcePostIngestionService } from '../services/source/source-post-ingestion.service.js';
import type { SourceService } from '../services/source/source.service.js';
import type { UserDashboardService } from '../services/user/dashboard.service.js';
import type { UserService } from '../services/user/user.service.js';
import {
  createSafePoller,
  type PollingTelegramClient,
  type SafePoller,
  type SafePollerOptions,
} from '../telegram/updates/safe-poller.js';
import type { LifecycleService } from '../types/index.js';
import { DurableReceiptError, TelegramAuthError, TelegramError } from '../utils/errors.js';
import { redactSecrets, sanitizeErrorForLog } from '../utils/redact.js';
import { BOT_COMMANDS, registerCommands } from './commands/index.js';
import { createAdminHandlers, type AdminHandlers } from './handlers/admin.handler.js';
import { registerChannelPostHandlers } from './handlers/channel-post.handler.js';
import { registerInteractionHandlers } from './handlers/conversation.handler.js';
import { createInvoiceCreationGuard } from './handlers/invoice-click-guard.js';
import { createMenuHandlers } from './handlers/menu.handler.js';
import { createRequestLoggerMiddleware } from './middleware/request-logger.middleware.js';
import { createPrivateUserAuthMiddleware } from './middleware/user-auth.middleware.js';
import { createInMemorySessionStore, type SessionStore } from './session/session.store.js';
import type { BotContext } from './types.js';
import { telegramUpdatePayloadSchema } from './validation/input.schemas.js';

export const ALLOWED_UPDATES: NonNullable<Telegraf.LaunchOptions['allowedUpdates']> = [
  'message',
  'edited_message',
  'callback_query',
  'channel_post',
  'edited_channel_post',
  'my_chat_member',
];

const MAX_WEBHOOK_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB safety limit
const WEBHOOK_HEADERS_TIMEOUT_MS = 10_000;
const WEBHOOK_REQUEST_TIMEOUT_MS = 20_000;
const WEBHOOK_KEEP_ALIVE_TIMEOUT_MS = 5_000;
const SECURITY_JSON_HEADERS = {
  'content-type': 'application/json',
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
} as const;

export interface CreateBotServiceOptions {
  readonly env: Env;
  readonly logger: Logger;
  readonly userService: UserService;
  readonly dashboardService?: UserDashboardService;
  readonly reportingService?: UserReportingService;
  readonly sourceService?: SourceService;
  readonly destinationService?: DestinationService;
  readonly sourcePostIngestionService?: SourcePostIngestionService;
  readonly entitlementService?: EntitlementService;
  readonly accessControlService?: AccessControlService;
  readonly billingService?: BillingService;
  readonly adminAuthService?: AdminAuthService;
  readonly adminService?: AdminService;
  readonly paymentWebhook?: PaymentWebhookRouteHandler;
  readonly abuseGuard?: AbuseGuard;
  readonly processRole?: ProcessRole;
  readonly checkReadiness?: () => Promise<ReadinessReport>;
  readonly sessionStore?: SessionStore;
  readonly botInstance?: Telegraf<BotContext>;
  readonly pollerFactory?: (options: SafePollerOptions) => SafePoller;
  readonly onPollingError?: (error: Error) => void;
}

export interface BotService extends LifecycleService {
  readonly bot: Telegraf<BotContext>;
  readonly mode: TelegramMode;
  readonly sessionStore: SessionStore;
  readonly adminHandlers: AdminHandlers | undefined;
  getBotUsername(): string | undefined;
  getWebhookPort(): number | undefined;
  isRunning(): boolean;
}

function createEmptyDashboardFallback(): UserDashboardService {
  return {
    getActiveSource: () => Promise.resolve(null),
    listDestinations: () => Promise.resolve([]),
    getLanguageSettings: () => Promise.resolve({ settings: null, destinations: [] }),
    getDistributionStatus: () =>
      Promise.resolve({
        activeSource: null,
        totalDestinations: 0,
        activeDestinations: 0,
        pausedDestinations: 0,
        permissionErrorDestinations: 0,
        recentDeliveriesCount: 0,
        recentDeliveredCount: 0,
        recentFailedCount: 0,
      }),
    getDeliveryHistory: () => Promise.resolve([]),
    pauseDistribution: () => Promise.resolve({ updatedCount: 0, totalDestinations: 0 }),
    resumeDistribution: () => Promise.resolve({ updatedCount: 0, totalDestinations: 0 }),
  };
}

function classifyTelegramStartupError(error: unknown): Error {
  if (error instanceof TelegrafApiError && error.response.error_code === 401) {
    return new TelegramAuthError();
  }

  const sanitized = sanitizeErrorForLog(error);
  return new TelegramError(
    `Failed to connect to Telegram Bot API: ${sanitized.message}`,
    'TELEGRAM_CONNECTION_ERROR',
  );
}

function buildWebhookUrl(domain: string, webhookPath: string): string {
  const normalizedDomain = domain.replace(/\/+$/, '');
  const normalizedPath = webhookPath.startsWith('/') ? webhookPath : `/${webhookPath}`;
  return `${normalizedDomain}${normalizedPath}`;
}

async function readRawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const rawChunk of req) {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk));
    totalBytes += chunk.length;
    if (totalBytes > MAX_WEBHOOK_BODY_BYTES) {
      throw new TelegramError('Webhook payload exceeds maximum allowed size', 'PAYLOAD_TOO_LARGE');
    }
    chunks.push(chunk);
  }

  return Buffer.concat(chunks).toString('utf8');
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const bodyText = await readRawBody(req);
  return JSON.parse(bodyText) as unknown;
}

function timingSafeStringEquals(expected: string, actual: string): boolean {
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  const actualDigest = createHash('sha256').update(actual, 'utf8').digest();
  return timingSafeEqual(expectedDigest, actualDigest) && expected.length === actual.length;
}

/**
 * Verifies an incoming Telegram webhook HTTP request using constant-time SHA-256 +
 * `crypto.timingSafeEqual` on `X-Telegram-Bot-Api-Secret-Token` without ever logging secrets.
 */
export function verifyWebhookRequest(
  req: Pick<IncomingMessage, 'method' | 'url' | 'headers'>,
  expectedPath: string,
  expectedSecret: string,
): boolean {
  if (req.method !== 'POST') {
    return false;
  }

  const requestPath = (req.url ?? '').split('?')[0] ?? '';
  if (!timingSafeStringEquals(expectedPath, requestPath)) {
    return false;
  }

  const rawHeader = req.headers['x-telegram-bot-api-secret-token'];
  if (typeof rawHeader !== 'string' || rawHeader.length === 0) {
    return false;
  }

  return timingSafeStringEquals(expectedSecret, rawHeader);
}

function isTelegramUpdateObject(value: unknown): value is Update {
  return telegramUpdatePayloadSchema.safeParse(value).success;
}

export function createBotService(options: CreateBotServiceOptions): BotService {
  const { env, logger, userService } = options;
  const bot = options.botInstance ?? new Telegraf<BotContext>(env.BOT_TOKEN);
  const mode: TelegramMode = env.TELEGRAM_MODE;
  const sessionStore = options.sessionStore ?? createInMemorySessionStore();
  const dashboardService = options.dashboardService ?? createEmptyDashboardFallback();
  const pollerFactory = options.pollerFactory ?? createSafePoller;

  const requirePrivateUser = createPrivateUserAuthMiddleware(
    userService,
    logger,
    options.abuseGuard,
  );
  const invoiceCreationGuard = createInvoiceCreationGuard();
  const interfaceDeps = {
    dashboardService,
    ...(options.reportingService ? { reportingService: options.reportingService } : {}),
    ...(options.sourceService ? { sourceService: options.sourceService } : {}),
    ...(options.destinationService ? { destinationService: options.destinationService } : {}),
    ...(options.entitlementService ? { entitlementService: options.entitlementService } : {}),
    ...(options.accessControlService ? { accessControlService: options.accessControlService } : {}),
    ...(options.billingService ? { billingService: options.billingService } : {}),
    invoiceCreationGuard,
    sessionStore,
    logger,
  };
  const menuHandlers = createMenuHandlers(interfaceDeps);
  const adminHandlers =
    options.adminAuthService && options.adminService
      ? createAdminHandlers({
          adminAuthService: options.adminAuthService,
          adminService: options.adminService,
          sessionStore,
          logger,
        })
      : undefined;

  bot.use(createRequestLoggerMiddleware(logger));
  if (options.sourcePostIngestionService) {
    registerChannelPostHandlers(bot, options.sourcePostIngestionService);
  }
  registerCommands(bot, menuHandlers, requirePrivateUser, adminHandlers);
  registerInteractionHandlers(bot, interfaceDeps, menuHandlers, requirePrivateUser, adminHandlers);

  bot.catch((error, ctx) => {
    const requestLogger = ctx.state.requestLogger ?? logger;
    let updateType = 'unknown';
    try {
      updateType = ctx.updateType;
    } catch {
      // Malformed updates without a payload object throw in Telegraf's updateType getter.
    }
    requestLogger.error(
      {
        component: 'telegram-bot',
        updateType,
        err: sanitizeErrorForLog(error),
      },
      'Unhandled error while processing Telegram update',
    );

    // Propagate DurableReceiptError so webhook mode returns HTTP 500 (triggering Telegram retry)
    // and SafePoller refuses to advance the getUpdates offset past an unaccepted update.
    if (error instanceof DurableReceiptError) {
      throw error;
    }
  });

  let state: 'idle' | 'starting' | 'running' | 'stopping' = 'idle';
  let webhookServer: Server | null = null;
  let safePoller: SafePoller | null = null;

  const startPollingMode = async (): Promise<void> => {
    // Ensure any previous webhook is cleared so polling and webhook modes never overlap.
    await bot.telegram.deleteWebhook({ drop_pending_updates: false });

    safePoller = pollerFactory({
      telegram: bot.telegram as unknown as PollingTelegramClient,
      allowedUpdates: ALLOWED_UPDATES,
      handleUpdate: (update) => bot.handleUpdate(update),
      logger,
      ...(options.onPollingError ? { onFatalError: options.onPollingError } : {}),
    });
    safePoller.start();
  };

  const startWebhookMode = async (): Promise<void> => {
    if (!env.WEBHOOK_DOMAIN || !env.WEBHOOK_SECRET) {
      throw new TelegramError(
        'WEBHOOK_DOMAIN and WEBHOOK_SECRET are required when TELEGRAM_MODE is webhook',
        'INVALID_WEBHOOK_CONFIG',
      );
    }

    const expectedWebhookSecret = env.WEBHOOK_SECRET;
    const processRole: ProcessRole = options.processRole ?? env.PROCESS_ROLE;

    const server = http.createServer((req, res) => {
      const requestPath = (req.url ?? '').split('?')[0] ?? '';

      if (req.method === 'GET' && requestPath === '/healthz') {
        res.writeHead(200, SECURITY_JSON_HEADERS);
        res.end(JSON.stringify(buildLivenessPayload(processRole, 'webhook')));
        return;
      }

      if (req.method === 'GET' && requestPath === '/readyz') {
        void (async () => {
          try {
            if (!options.checkReadiness) {
              res.writeHead(200, SECURITY_JSON_HEADERS);
              res.end(
                JSON.stringify({
                  status: 'ready',
                  role: processRole,
                  mode: 'webhook',
                  uptimeSeconds: Math.floor(process.uptime()),
                  checks: { bot: { ok: state === 'running' } },
                }),
              );
              return;
            }
            const report = await options.checkReadiness();
            res.writeHead(report.status === 'ready' ? 200 : 503, SECURITY_JSON_HEADERS);
            res.end(JSON.stringify(report));
          } catch (error) {
            logger.error(
              { component: 'telegram-bot', err: sanitizeErrorForLog(error) },
              'Webhook readiness probe failed unexpectedly',
            );
            res.writeHead(503, SECURITY_JSON_HEADERS);
            res.end(JSON.stringify({ status: 'degraded', role: processRole, mode: 'webhook' }));
          }
        })();
        return;
      }

      if (requestPath === env.WEBHOOK_PATH) {
        // Validate HTTP method, path, and X-Telegram-Bot-Api-Secret-Token in constant time.
        if (!verifyWebhookRequest(req, env.WEBHOOK_PATH, expectedWebhookSecret)) {
          logger.warn(
            { component: 'telegram-bot', method: req.method, path: requestPath },
            'Rejected unauthorized Telegram webhook request (invalid method or secret token)',
          );
          res.writeHead(403, SECURITY_JSON_HEADERS);
          res.end(JSON.stringify({ error: 'Forbidden' }));
          return;
        }

        const contentType = req.headers['content-type'];
        if (contentType && !contentType.toLowerCase().includes('application/json')) {
          res.writeHead(415, SECURITY_JSON_HEADERS);
          res.end(JSON.stringify({ error: 'Unsupported Media Type' }));
          return;
        }

        void (async () => {
          let payload: unknown;
          try {
            payload = await readJsonBody(req);
          } catch (parseError) {
            const statusCode =
              parseError instanceof TelegramError && parseError.code === 'PAYLOAD_TOO_LARGE'
                ? 413
                : 400;
            res.writeHead(statusCode, SECURITY_JSON_HEADERS);
            res.end(JSON.stringify({ error: 'Invalid webhook payload' }));
            return;
          }

          if (!isTelegramUpdateObject(payload)) {
            res.writeHead(400, SECURITY_JSON_HEADERS);
            res.end(JSON.stringify({ error: 'Invalid Telegram update object' }));
            return;
          }

          try {
            // Return 200 OK strictly AFTER durable acceptance succeeds.
            await bot.handleUpdate(payload);
            if (!res.headersSent) {
              res.writeHead(200, SECURITY_JSON_HEADERS);
              res.end(JSON.stringify({ ok: true }));
            }
          } catch (error) {
            logger.error(
              { component: 'telegram-bot', err: sanitizeErrorForLog(error) },
              'Webhook update failed durable acceptance; returning HTTP 500 for Telegram retry',
            );
            if (!res.headersSent) {
              res.writeHead(500, SECURITY_JSON_HEADERS);
              res.end(JSON.stringify({ error: 'Durable receipt failed' }));
            }
          }
        })();
        return;
      }

      if (options.paymentWebhook && requestPath === options.paymentWebhook.path) {
        if (req.method !== 'POST') {
          res.writeHead(405, SECURITY_JSON_HEADERS);
          res.end(JSON.stringify({ error: 'Method Not Allowed' }));
          return;
        }

        const contentType = req.headers['content-type'];
        if (contentType && !contentType.toLowerCase().includes('application/json')) {
          res.writeHead(415, SECURITY_JSON_HEADERS);
          res.end(JSON.stringify({ error: 'Unsupported Media Type' }));
          return;
        }

        const paymentWebhookHandler = options.paymentWebhook;
        void (async () => {
          try {
            const rawBody = await readRawBody(req);
            if (rawBody.trim().length === 0) {
              if (!res.headersSent) {
                res.writeHead(400, SECURITY_JSON_HEADERS);
                res.end(JSON.stringify({ error: 'Empty webhook body' }));
              }
              return;
            }
            const forwardedFor = req.headers['x-forwarded-for'];
            const sourceIp =
              typeof forwardedFor === 'string'
                ? forwardedFor.split(',')[0]?.trim()
                : req.socket.remoteAddress;
            const result = await paymentWebhookHandler.handleWebhook(rawBody, sourceIp);
            if (!res.headersSent) {
              res.writeHead(result.statusCode, SECURITY_JSON_HEADERS);
              res.end(JSON.stringify(result.body));
            }
          } catch (error) {
            const statusCode =
              error instanceof TelegramError && error.code === 'PAYLOAD_TOO_LARGE' ? 413 : 500;
            logger.error(
              { component: 'telegram-bot', err: sanitizeErrorForLog(error) },
              'Heleket payment webhook failed unexpectedly',
            );
            if (!res.headersSent) {
              res.writeHead(statusCode, SECURITY_JSON_HEADERS);
              res.end(
                JSON.stringify({
                  error: statusCode === 413 ? 'Payload Too Large' : 'Payment webhook error',
                }),
              );
            }
          }
        })();
        return;
      }

      res.writeHead(404, SECURITY_JSON_HEADERS);
      res.end(JSON.stringify({ error: 'Not found' }));
    });

    // Guard against slowloris and hung socket exhaustion on public webhook endpoints.
    server.headersTimeout = WEBHOOK_HEADERS_TIMEOUT_MS;
    server.requestTimeout = WEBHOOK_REQUEST_TIMEOUT_MS;
    server.keepAliveTimeout = WEBHOOK_KEEP_ALIVE_TIMEOUT_MS;

    await new Promise<void>((resolve, reject) => {
      server.once('error', (error) => {
        reject(new TelegramError(`Webhook HTTP server error: ${redactSecrets(error.message)}`));
      });
      server.listen(env.PORT, () => {
        resolve();
      });
    });

    webhookServer = server;

    try {
      const webhookUrl = buildWebhookUrl(env.WEBHOOK_DOMAIN, env.WEBHOOK_PATH);
      await bot.telegram.setWebhook(webhookUrl, {
        allowed_updates: ALLOWED_UPDATES,
        secret_token: env.WEBHOOK_SECRET,
        drop_pending_updates: false,
      });

      logger.info(
        { component: 'telegram-bot', port: env.PORT, webhookPath: env.WEBHOOK_PATH },
        'Telegram webhook registered and HTTP server listening',
      );
    } catch (error) {
      await closeHttpServer(server);
      webhookServer = null;
      throw classifyTelegramStartupError(error);
    }
  };

  return {
    name: 'telegram-bot',
    bot,
    mode,
    sessionStore,
    adminHandlers,

    getBotUsername(): string | undefined {
      return bot.botInfo?.username;
    },

    getWebhookPort(): number | undefined {
      const address = webhookServer?.address();
      if (address && typeof address === 'object') {
        return address.port;
      }
      return undefined;
    },

    isRunning(): boolean {
      return state === 'running';
    },

    async start(): Promise<void> {
      if (state === 'running' || state === 'starting') {
        logger.warn({ component: 'telegram-bot', state }, 'Duplicate bot initialization prevented');
        return;
      }

      state = 'starting';

      if (env.NODE_ENV === 'production' && mode === 'polling') {
        logger.warn(
          { component: 'telegram-bot', mode },
          'Running Telegram bot in polling mode under production NODE_ENV; webhook mode is recommended for production',
        );
      }

      try {
        // Verify BOT_TOKEN and Telegram API reachability before launching transport.
        const botInfo = await bot.telegram.getMe();
        bot.botInfo = botInfo;

        logger.info(
          {
            component: 'telegram-bot',
            botId: String(botInfo.id),
            botUsername: botInfo.username,
            mode,
          },
          'Verified Telegram bot connection',
        );

        if (mode === 'webhook') {
          await startWebhookMode();
        } else {
          await startPollingMode();
        }

        state = 'running';
        logger.info(
          {
            component: 'telegram-bot',
            botUsername: botInfo.username,
            mode,
            commandCount: BOT_COMMANDS.length,
            allowedUpdates: [...ALLOWED_UPDATES],
          },
          'Telegram bot started and ready',
        );
      } catch (error) {
        state = 'idle';
        if (error instanceof TelegramError) {
          throw error;
        }
        throw classifyTelegramStartupError(error);
      }
    },

    async stop(): Promise<void> {
      if (state === 'idle' || state === 'stopping') {
        return;
      }

      state = 'stopping';
      logger.info({ component: 'telegram-bot', mode }, 'Stopping Telegram bot');

      try {
        if (webhookServer) {
          const serverToClose = webhookServer;
          webhookServer = null;
          await closeHttpServer(serverToClose);
        }

        if (safePoller) {
          const pollerToStop = safePoller;
          safePoller = null;
          await pollerToStop.stop();
        }
      } finally {
        state = 'idle';
        logger.info({ component: 'telegram-bot', mode }, 'Telegram bot stopped cleanly');
      }
    },
  };
}

async function closeHttpServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
    server.closeIdleConnections();
  });
}

export { BOT_COMMANDS, INITIAL_BOT_COMMANDS } from './commands/index.js';
export type { BotContext, BotState } from './types.js';
