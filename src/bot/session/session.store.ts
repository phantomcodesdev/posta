import type { Logger } from 'pino';
import type { RedisConnectionManager } from '../../queue/connection.js';
import type { TelegramId } from '../../types/index.js';
import { sanitizeErrorForLog } from '../../utils/redact.js';
import {
  conversationSessionSchema,
  DEFAULT_SESSION_TTL_SECONDS,
  type ConversationSession,
} from './session.types.js';

export interface SessionStore {
  get(telegramUserId: TelegramId): Promise<ConversationSession | null>;
  set(telegramUserId: TelegramId, session: ConversationSession): Promise<void>;
  clear(telegramUserId: TelegramId): Promise<void>;
}

export interface RedisSessionStoreOptions {
  readonly prefix?: string;
  readonly ttlSeconds?: number;
}

function buildSessionKey(prefix: string, telegramUserId: TelegramId): string {
  // Strictly isolated per Telegram user ID so users can never read or overwrite another user's state.
  return `${prefix}:session:user:${telegramUserId}`;
}

function validateAndCheckExpiry(
  raw: unknown,
  expectedTelegramUserId: TelegramId,
): ConversationSession | null {
  const parsed = conversationSessionSchema.safeParse(raw);
  if (!parsed.success) {
    return null;
  }

  const session = parsed.data;
  if (session.ownerTelegramUserId !== expectedTelegramUserId) {
    return null;
  }

  if (Date.now() >= session.expiresAt) {
    return null;
  }

  return session;
}

export function createRedisSessionStore(
  connectionManager: RedisConnectionManager,
  logger: Logger,
  options: RedisSessionStoreOptions = {},
): SessionStore {
  const prefix = options.prefix ?? 'posta';
  const ttlSeconds = Math.max(60, options.ttlSeconds ?? DEFAULT_SESSION_TTL_SECONDS);

  return {
    async get(telegramUserId: TelegramId): Promise<ConversationSession | null> {
      const redis = connectionManager.getQueueConnection();
      const key = buildSessionKey(prefix, telegramUserId);
      const rawJson = await redis.get(key);
      if (!rawJson) {
        return null;
      }

      try {
        const parsedJson: unknown = JSON.parse(rawJson);
        const session = validateAndCheckExpiry(parsedJson, telegramUserId);
        if (!session) {
          await redis.del(key);
          return null;
        }
        return session;
      } catch (error) {
        logger.warn(
          { component: 'session-store', telegramUserId, err: sanitizeErrorForLog(error) },
          'Cleared corrupted session state from Redis',
        );
        await redis.del(key);
        return null;
      }
    },

    async set(telegramUserId: TelegramId, session: ConversationSession): Promise<void> {
      const validated = conversationSessionSchema.parse(session);
      if (validated.ownerTelegramUserId !== telegramUserId) {
        throw new Error('Session owner mismatch detected when saving conversation state');
      }

      const redis = connectionManager.getQueueConnection();
      const key = buildSessionKey(prefix, telegramUserId);
      const remainingSeconds = Math.max(
        1,
        Math.min(ttlSeconds, Math.ceil((validated.expiresAt - Date.now()) / 1000)),
      );
      await redis.set(key, JSON.stringify(validated), 'EX', remainingSeconds);
    },

    async clear(telegramUserId: TelegramId): Promise<void> {
      const redis = connectionManager.getQueueConnection();
      const key = buildSessionKey(prefix, telegramUserId);
      await redis.del(key);
    },
  };
}

export function createInMemorySessionStore(): SessionStore {
  const store = new Map<TelegramId, ConversationSession>();

  return {
    get(telegramUserId: TelegramId): Promise<ConversationSession | null> {
      const raw = store.get(telegramUserId);
      if (!raw) {
        return Promise.resolve(null);
      }

      const valid = validateAndCheckExpiry(raw, telegramUserId);
      if (!valid) {
        store.delete(telegramUserId);
        return Promise.resolve(null);
      }

      return Promise.resolve(valid);
    },

    set(telegramUserId: TelegramId, session: ConversationSession): Promise<void> {
      const validated = conversationSessionSchema.parse(session);
      if (validated.ownerTelegramUserId !== telegramUserId) {
        return Promise.reject(
          new Error('Session owner mismatch detected when saving conversation state'),
        );
      }
      store.set(telegramUserId, validated);
      return Promise.resolve();
    },

    clear(telegramUserId: TelegramId): Promise<void> {
      store.delete(telegramUserId);
      return Promise.resolve();
    },
  };
}
