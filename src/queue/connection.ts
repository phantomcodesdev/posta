import { Redis, type RedisOptions } from 'ioredis';
import type { Logger } from 'pino';
import { AppError } from '../utils/errors.js';
import { sanitizeErrorForLog } from '../utils/redact.js';

const MAX_RECONNECT_DELAY_MS = 5_000;
const BASE_RECONNECT_DELAY_MS = 200;
const DEFAULT_REDIS_PORT = 6379;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_KEEP_ALIVE_MS = 30_000;

export type RedisConnectionRole = 'queue' | 'worker';
export type RedisClientOptions = Omit<RedisOptions, 'replyMapping'>;

export interface ParsedRedisTarget {
  readonly host: string;
  readonly port: number;
  readonly db: number;
  readonly tlsEnabled: boolean;
}

export interface RedisEvictionPolicyCheck {
  readonly policy: string;
  readonly isSafeForBullMQ: boolean;
}

export interface RedisConnectionManager {
  readonly target: ParsedRedisTarget;
  getQueueConnection(): Redis;
  createWorkerConnection(workerName: string): Redis;
  releaseConnection(client: Redis): Promise<void>;
  ping(timeoutMs?: number): Promise<string>;
  checkEvictionPolicy(): Promise<RedisEvictionPolicyCheck | null>;
  getActiveConnectionCount(): number;
  close(): Promise<void>;
}

export function buildRedisReconnectDelay(attempt: number): number {
  const safeAttempt = Math.max(1, attempt);
  return Math.min(safeAttempt * BASE_RECONNECT_DELAY_MS, MAX_RECONNECT_DELAY_MS);
}

/**
 * Bounded exponential backoff with jitter used by ioredis connections at runtime so
 * multiple workers never stampede Redis simultaneously after a temporary interruption.
 */
export function buildJitteredRedisReconnectDelay(
  attempt: number,
  randomValue = Math.random(),
): number {
  const safeAttempt = Math.max(1, attempt);
  const expDelay = Math.min(
    BASE_RECONNECT_DELAY_MS * 2 ** Math.min(safeAttempt - 1, 6),
    MAX_RECONNECT_DELAY_MS,
  );
  const clampedRandom = Math.min(Math.max(randomValue, 0), 1);
  const jitterFactor = 0.75 + clampedRandom * 0.5;
  return Math.max(100, Math.round(expDelay * jitterFactor));
}

export function parseRedisUrl(
  redisUrl: string,
  role: RedisConnectionRole,
  connectionName?: string,
): { readonly options: RedisClientOptions; readonly target: ParsedRedisTarget } {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(redisUrl);
  } catch {
    throw new AppError('REDIS_URL is not a valid URL', 'INVALID_REDIS_URL');
  }

  if (parsedUrl.protocol !== 'redis:' && parsedUrl.protocol !== 'rediss:') {
    throw new AppError(
      'REDIS_URL must use the redis:// or rediss:// protocol',
      'INVALID_REDIS_URL',
    );
  }

  const host = parsedUrl.hostname || '127.0.0.1';
  const port = parsedUrl.port ? Number.parseInt(parsedUrl.port, 10) : DEFAULT_REDIS_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new AppError('REDIS_URL contains an invalid port number', 'INVALID_REDIS_URL');
  }

  let db = 0;
  const rawDbSegment = parsedUrl.pathname.replace(/^\//, '').trim();
  if (rawDbSegment.length > 0) {
    const parsedDb = Number.parseInt(rawDbSegment, 10);
    if (!Number.isInteger(parsedDb) || parsedDb < 0) {
      throw new AppError('REDIS_URL contains an invalid database index', 'INVALID_REDIS_URL');
    }
    db = parsedDb;
  }

  const tlsEnabled = parsedUrl.protocol === 'rediss:';

  const options: RedisClientOptions = {
    host,
    port,
    db,
    connectTimeout: DEFAULT_CONNECT_TIMEOUT_MS,
    keepAlive: DEFAULT_KEEP_ALIVE_MS,
    // BullMQ requires maxRetriesPerRequest: null on worker connections and safely supports it on queues.
    maxRetriesPerRequest: null,
    // Prevent worker startup hangs on managed Redis providers that restrict CLIENT/INFO checks.
    enableReadyCheck: role === 'queue',
    retryStrategy: (attempt: number) => buildJitteredRedisReconnectDelay(attempt),
    connectionName: connectionName ?? (role === 'queue' ? 'posta-queue' : 'posta-worker'),
  };

  if (parsedUrl.username) {
    options.username = decodeURIComponent(parsedUrl.username);
  }

  if (parsedUrl.password) {
    options.password = decodeURIComponent(parsedUrl.password);
  }

  if (tlsEnabled) {
    options.tls = {};
  }

  return {
    options,
    target: {
      host,
      port,
      db,
      tlsEnabled,
    },
  };
}

function attachRedisEventListeners(
  client: Redis,
  logger: Logger,
  label: string,
  target: ParsedRedisTarget,
): void {
  const logContext = {
    component: 'redis',
    connection: label,
    host: target.host,
    port: target.port,
    db: target.db,
    tls: target.tlsEnabled,
  };

  client.on('ready', () => {
    logger.info(logContext, 'Redis connection ready');
  });

  client.on('reconnecting', (delayMs: number) => {
    logger.warn({ ...logContext, delayMs }, 'Redis connection reconnecting');
  });

  client.on('close', () => {
    logger.debug(logContext, 'Redis connection closed');
  });

  client.on('error', (error: Error) => {
    logger.error({ ...logContext, err: sanitizeErrorForLog(error) }, 'Redis connection error');
  });
}

async function safelyCloseRedisClient(client: Redis, logger: Logger, label: string): Promise<void> {
  if (client.status === 'end') {
    return;
  }

  try {
    await client.quit();
  } catch (error) {
    logger.warn(
      { component: 'redis', connection: label, err: sanitizeErrorForLog(error) },
      'Redis QUIT failed during shutdown; forcing disconnect',
    );
    client.disconnect();
  }
}

export function createRedisConnectionManager(
  redisUrl: string,
  logger: Logger,
): RedisConnectionManager {
  const { target } = parseRedisUrl(redisUrl, 'queue');

  let sharedQueueConnection: Redis | null = null;
  let closed = false;
  const managedConnections = new Map<Redis, string>();

  const ensureNotClosed = (): void => {
    if (closed) {
      throw new AppError(
        'Cannot allocate Redis connection after RedisConnectionManager has been closed',
        'REDIS_MANAGER_CLOSED',
      );
    }
  };

  const getQueueConnection = (): Redis => {
    ensureNotClosed();

    if (!sharedQueueConnection || sharedQueueConnection.status === 'end') {
      const label = 'posta-queue-shared';
      const { options } = parseRedisUrl(redisUrl, 'queue', label);
      const client = new Redis(options);
      attachRedisEventListeners(client, logger, label, target);
      sharedQueueConnection = client;
      managedConnections.set(client, label);
    }

    return sharedQueueConnection;
  };

  const createWorkerConnection = (workerName: string): Redis => {
    ensureNotClosed();

    const label = `posta-worker-${workerName}`;
    const { options } = parseRedisUrl(redisUrl, 'worker', label);
    const client = new Redis(options);
    attachRedisEventListeners(client, logger, label, target);
    managedConnections.set(client, label);
    return client;
  };

  const releaseConnection = async (client: Redis): Promise<void> => {
    if (client === sharedQueueConnection) {
      return;
    }

    const label = managedConnections.get(client) ?? 'posta-worker';
    managedConnections.delete(client);
    await safelyCloseRedisClient(client, logger, label);
  };

  const ping = async (timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS): Promise<string> => {
    const client = getQueueConnection();
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        client.ping(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => {
              reject(
                new AppError(`Redis PING timed out after ${timeoutMs}ms`, 'REDIS_PING_TIMEOUT'),
              );
            },
            Math.max(250, timeoutMs),
          );
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  };

  const checkEvictionPolicy = async (): Promise<RedisEvictionPolicyCheck | null> => {
    const client = getQueueConnection();

    try {
      const response = (await client.config('GET', 'maxmemory-policy')) as unknown;
      if (Array.isArray(response) && typeof response[1] === 'string') {
        const policy = response[1];
        const isSafeForBullMQ = policy === 'noeviction';
        if (!isSafeForBullMQ) {
          logger.warn(
            { component: 'redis', policy, recommended: 'noeviction' },
            'Redis eviction policy is not noeviction; BullMQ jobs may be evicted under memory pressure',
          );
        }
        return { policy, isSafeForBullMQ };
      }
      return null;
    } catch (error) {
      logger.debug(
        { component: 'redis', err: sanitizeErrorForLog(error) },
        'Unable to read Redis maxmemory-policy (CONFIG may be restricted on managed providers)',
      );
      return null;
    }
  };

  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;

    const entries = [...managedConnections.entries()];
    managedConnections.clear();
    sharedQueueConnection = null;

    await Promise.allSettled(
      entries.map(([client, label]) => safelyCloseRedisClient(client, logger, label)),
    );
  };

  return {
    target,
    getQueueConnection,
    createWorkerConnection,
    releaseConnection,
    ping,
    checkEvictionPolicy,
    getActiveConnectionCount(): number {
      return managedConnections.size;
    },
    close,
  };
}
