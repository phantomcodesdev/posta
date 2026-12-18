import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import type { Logger } from 'pino';
import { Prisma, PrismaClient } from '../generated/prisma/client.js';
import { sanitizeErrorForLog } from '../utils/redact.js';

const DEFAULT_MAX_POOL_SIZE = 10;
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_CONNECTION_TIMEOUT_MS = 10_000;
const DEFAULT_TRANSACTION_MAX_WAIT_MS = 10_000;
const DEFAULT_TRANSACTION_TIMEOUT_MS = 20_000;

export interface CreateDatabaseClientOptions {
  readonly maxPoolSize?: number;
  readonly idleTimeoutMillis?: number;
  readonly connectionTimeoutMillis?: number;
}

export interface DatabaseClient {
  readonly prisma: PrismaClient;
  readonly pool: pg.Pool;
  ping(): Promise<void>;
  disconnect(): Promise<void>;
}

export function createDatabaseClient(
  databaseUrl: string,
  logger: Logger,
  options: CreateDatabaseClientOptions = {},
): DatabaseClient {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: options.maxPoolSize ?? DEFAULT_MAX_POOL_SIZE,
    idleTimeoutMillis: options.idleTimeoutMillis ?? DEFAULT_IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? DEFAULT_CONNECTION_TIMEOUT_MS,
  });

  const adapter = new PrismaPg(pool, {
    disposeExternalPool: true,
    onPoolError: (error: Error) => {
      logger.error(
        { component: 'postgres-pool', err: sanitizeErrorForLog(error) },
        'PostgreSQL pool error',
      );
    },
    onConnectionError: (error: Error) => {
      logger.error(
        { component: 'postgres-pool', err: sanitizeErrorForLog(error) },
        'PostgreSQL connection error',
      );
    },
  });

  const prisma = new PrismaClient({
    adapter,
    transactionOptions: {
      maxWait: DEFAULT_TRANSACTION_MAX_WAIT_MS,
      timeout: DEFAULT_TRANSACTION_TIMEOUT_MS,
    },
  });

  let disconnected = false;

  return {
    prisma,
    pool,

    async ping(): Promise<void> {
      await prisma.$queryRaw`SELECT 1`;
    },

    async disconnect(): Promise<void> {
      if (disconnected) {
        return;
      }
      disconnected = true;

      logger.info({ component: 'prisma' }, 'Disconnecting Prisma Client and PostgreSQL pool');
      await prisma.$disconnect();
      logger.info({ component: 'prisma' }, 'Database connections closed cleanly');
    },
  };
}

export function isPrismaUniqueConstraintError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

export function isPrismaForeignKeyError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003';
}

export function isPrismaRecordNotFoundError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025';
}
