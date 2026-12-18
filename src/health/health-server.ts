import http, { type IncomingMessage, type Server } from 'node:http';
import type { Logger } from 'pino';
import type { ProcessRole, TelegramMode } from '../config/env.js';
import type { LifecycleService } from '../types/index.js';
import { AppError } from '../utils/errors.js';
import { redactSecrets, sanitizeErrorForLog } from '../utils/redact.js';

export interface ReadinessCheckEntry {
  readonly ok: boolean;
  readonly detail?: string;
}

export interface ReadinessReport {
  readonly status: 'ready' | 'degraded';
  readonly role: ProcessRole;
  readonly mode: TelegramMode;
  readonly uptimeSeconds: number;
  readonly checks: Readonly<Record<string, ReadinessCheckEntry>>;
}

export interface PaymentWebhookRouteHandler {
  readonly path: string;
  readonly handleWebhook: (
    rawBody: string,
    sourceIp?: string,
  ) => Promise<{
    readonly statusCode: number;
    readonly body: Record<string, unknown>;
  }>;
}

export interface HealthServerOptions {
  readonly port: number;
  readonly host?: string;
  readonly role: ProcessRole;
  readonly mode: TelegramMode;
  readonly logger: Logger;
  readonly checkReadiness: () => Promise<ReadinessReport>;
  readonly paymentWebhook?: PaymentWebhookRouteHandler;
}

export interface HealthServerService extends LifecycleService {
  getPort(): number | undefined;
  isListening(): boolean;
}

export const HEALTH_JSON_HEADERS = {
  'content-type': 'application/json',
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
} as const;

const HEALTH_HEADERS_TIMEOUT_MS = 10_000;
const HEALTH_REQUEST_TIMEOUT_MS = 15_000;
const HEALTH_KEEP_ALIVE_TIMEOUT_MS = 5_000;

export function buildLivenessPayload(
  role: ProcessRole,
  mode: TelegramMode,
): Record<string, unknown> {
  return {
    status: 'ok',
    role,
    mode,
    uptimeSeconds: Math.floor(process.uptime()),
  };
}

export interface HealthResponseLike {
  writeHead(statusCode: number, headers: Readonly<Record<string, string>>): unknown;
  end(chunk?: string): unknown;
}

const MAX_PAYMENT_WEBHOOK_BODY_BYTES = 1024 * 1024; // 1 MiB safety limit

async function readRawRequestBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const rawChunk of req) {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk));
    totalBytes += chunk.length;
    if (totalBytes > MAX_PAYMENT_WEBHOOK_BODY_BYTES) {
      throw new AppError(
        'Payment webhook payload exceeds maximum allowed size',
        'PAYLOAD_TOO_LARGE',
      );
    }
    chunks.push(chunk);
  }

  return Buffer.concat(chunks).toString('utf8');
}

export function createHealthRequestHandler(
  options: Pick<
    HealthServerOptions,
    'role' | 'mode' | 'logger' | 'checkReadiness' | 'paymentWebhook'
  >,
): (
  req: IncomingMessage | Pick<IncomingMessage, 'method' | 'url'>,
  res: HealthResponseLike,
) => Promise<void> {
  const { role, mode, logger, checkReadiness, paymentWebhook } = options;

  return async (req, res): Promise<void> => {
    const requestPath = (req.url ?? '').split('?')[0] ?? '';

    if (req.method === 'GET' && requestPath === '/healthz') {
      res.writeHead(200, HEALTH_JSON_HEADERS);
      res.end(JSON.stringify(buildLivenessPayload(role, mode)));
      return;
    }

    if (req.method === 'GET' && requestPath === '/readyz') {
      try {
        const report = await checkReadiness();
        const statusCode = report.status === 'ready' ? 200 : 503;
        res.writeHead(statusCode, HEALTH_JSON_HEADERS);
        res.end(JSON.stringify(report));
      } catch (error) {
        logger.error(
          { component: 'health-server', err: sanitizeErrorForLog(error) },
          'Readiness evaluation threw an unexpected error',
        );
        res.writeHead(503, HEALTH_JSON_HEADERS);
        res.end(
          JSON.stringify({
            status: 'degraded',
            role,
            mode,
            uptimeSeconds: Math.floor(process.uptime()),
            checks: { evaluator: { ok: false, detail: 'Readiness evaluation error' } },
          }),
        );
      }
      return;
    }

    if (paymentWebhook && requestPath === paymentWebhook.path) {
      if (req.method !== 'POST') {
        res.writeHead(405, HEALTH_JSON_HEADERS);
        res.end(JSON.stringify({ error: 'Method Not Allowed' }));
        return;
      }

      if (!('on' in req)) {
        res.writeHead(400, HEALTH_JSON_HEADERS);
        res.end(JSON.stringify({ error: 'Invalid request stream' }));
        return;
      }

      const contentType = req.headers['content-type'];
      if (contentType && !contentType.toLowerCase().includes('application/json')) {
        res.writeHead(415, HEALTH_JSON_HEADERS);
        res.end(JSON.stringify({ error: 'Unsupported Media Type' }));
        return;
      }

      try {
        const rawBody = await readRawRequestBody(req);
        if (rawBody.trim().length === 0) {
          res.writeHead(400, HEALTH_JSON_HEADERS);
          res.end(JSON.stringify({ error: 'Empty webhook body' }));
          return;
        }
        const forwardedFor = req.headers['x-forwarded-for'];
        const sourceIp =
          typeof forwardedFor === 'string'
            ? forwardedFor.split(',')[0]?.trim()
            : req.socket.remoteAddress;
        const result = await paymentWebhook.handleWebhook(rawBody, sourceIp);
        res.writeHead(result.statusCode, HEALTH_JSON_HEADERS);
        res.end(JSON.stringify(result.body));
      } catch (error) {
        const statusCode =
          error instanceof AppError && error.code === 'PAYLOAD_TOO_LARGE' ? 413 : 500;
        logger.error(
          { component: 'health-server', err: sanitizeErrorForLog(error) },
          'Heleket payment webhook handling failed',
        );
        res.writeHead(statusCode, HEALTH_JSON_HEADERS);
        res.end(
          JSON.stringify({
            error: statusCode === 413 ? 'Payload Too Large' : 'Payment webhook error',
          }),
        );
      }
      return;
    }

    res.writeHead(404, HEALTH_JSON_HEADERS);
    res.end(JSON.stringify({ error: 'Not found' }));
  };
}

export function createHealthServer(options: HealthServerOptions): HealthServerService {
  const { port, host = '0.0.0.0', role, mode, logger, checkReadiness, paymentWebhook } = options;
  const handleRequest = createHealthRequestHandler({
    role,
    mode,
    logger,
    checkReadiness,
    ...(paymentWebhook ? { paymentWebhook } : {}),
  });
  let server: Server | null = null;

  return {
    name: 'health-server',

    getPort(): number | undefined {
      const address = server?.address();
      if (address && typeof address === 'object') {
        return address.port;
      }
      return undefined;
    },

    isListening(): boolean {
      return Boolean(server?.listening);
    },

    async start(): Promise<void> {
      if (server) {
        return;
      }

      const httpServer = http.createServer((req, res) => {
        void handleRequest(req, res);
      });

      httpServer.headersTimeout = HEALTH_HEADERS_TIMEOUT_MS;
      httpServer.requestTimeout = HEALTH_REQUEST_TIMEOUT_MS;
      httpServer.keepAliveTimeout = HEALTH_KEEP_ALIVE_TIMEOUT_MS;

      await new Promise<void>((resolve, reject) => {
        httpServer.once('error', (error) => {
          reject(
            new AppError(
              `Health HTTP server failed to bind on ${host}:${port}: ${redactSecrets(error.message)}`,
              'HEALTH_SERVER_ERROR',
            ),
          );
        });
        httpServer.listen(port, host, () => {
          resolve();
        });
      });

      server = httpServer;
      logger.info(
        { component: 'health-server', port: this.getPort(), host, role, mode },
        'Health check HTTP server listening (/healthz, /readyz)',
      );
    },

    async stop(): Promise<void> {
      if (!server) {
        return;
      }

      const serverToClose = server;
      server = null;

      await new Promise<void>((resolve, reject) => {
        serverToClose.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
        serverToClose.closeIdleConnections();
      });

      logger.info({ component: 'health-server', role }, 'Health check HTTP server stopped');
    },
  };
}
