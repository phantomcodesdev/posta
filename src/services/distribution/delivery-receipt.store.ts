import type { Logger } from 'pino';
import { z } from 'zod';
import type { RedisConnectionManager } from '../../queue/connection.js';
import type { TelegramId } from '../../types/index.js';
import { sanitizeErrorForLog } from '../../utils/redact.js';

export interface CachedDeliveredMediaItemReceipt {
  readonly incomingMessageId: string;
  readonly sourceTelegramMessageId: TelegramId;
  readonly destinationTelegramMessageId: TelegramId;
  readonly destinationMediaGroupId?: string | null;
  readonly itemOrder: number;
}

export interface DeliveryReceipt {
  readonly deliveryId: string;
  readonly telegramDestinationMessageId: TelegramId;
  readonly telegramDestinationMessageIds?: readonly TelegramId[];
  readonly destinationMediaGroupId?: string | null;
  readonly deliveredItems?: readonly CachedDeliveredMediaItemReceipt[];
  readonly attemptToken: string;
  readonly deliveredAt: string;
}

export interface DeliveryReceiptStore {
  save(receipt: DeliveryReceipt): Promise<void>;
  get(deliveryId: string): Promise<DeliveryReceipt | null>;
  clear(deliveryId: string): Promise<void>;
}

const deliveredMediaItemReceiptSchema = z.object({
  incomingMessageId: z.string().min(1),
  sourceTelegramMessageId: z.string().min(1),
  destinationTelegramMessageId: z.string().min(1),
  destinationMediaGroupId: z.string().nullable().optional(),
  itemOrder: z.number().int().nonnegative(),
});

const receiptSchema = z.object({
  deliveryId: z.string().min(1),
  telegramDestinationMessageId: z.string().min(1),
  telegramDestinationMessageIds: z.array(z.string().min(1)).optional(),
  destinationMediaGroupId: z.string().nullable().optional(),
  deliveredItems: z.array(deliveredMediaItemReceiptSchema).optional(),
  attemptToken: z.string().min(1),
  deliveredAt: z.iso.datetime(),
});

const DEFAULT_RECEIPT_TTL_SECONDS = 24 * 60 * 60; // 24 hours

export interface CreateRedisDeliveryReceiptStoreOptions {
  readonly prefix?: string;
  readonly ttlSeconds?: number;
}

/**
 * Short-term Redis receipt cache for crash-after-send reconciliation.
 *
 * When a delivery worker receives a destination message_id from Telegram, it caches the
 * receipt here immediately. If PostgreSQL is transiently unreachable or the worker crashes
 * right before committing DELIVERED in PostgreSQL, the retry/reconciler reads this receipt
 * and commits DELIVERED without calling Telegram a second time.
 */
export function createRedisDeliveryReceiptStore(
  redisManager: RedisConnectionManager,
  logger: Logger,
  options: CreateRedisDeliveryReceiptStoreOptions = {},
): DeliveryReceiptStore {
  const prefix = options.prefix ?? 'posta:delivery-receipt:';
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_RECEIPT_TTL_SECONDS;

  const keyFor = (deliveryId: string): string => `${prefix}${deliveryId}`;

  return {
    async save(receipt: DeliveryReceipt): Promise<void> {
      try {
        const redis = redisManager.getQueueConnection();
        await redis.set(keyFor(receipt.deliveryId), JSON.stringify(receipt), 'EX', ttlSeconds);
      } catch (error) {
        // Best-effort secondary receipt store; DB remains primary source of truth.
        logger.warn(
          {
            component: 'delivery-receipt-store',
            deliveryId: receipt.deliveryId,
            err: sanitizeErrorForLog(error),
          },
          'Failed to cache delivery receipt in Redis',
        );
      }
    },

    async get(deliveryId: string): Promise<DeliveryReceipt | null> {
      try {
        const redis = redisManager.getQueueConnection();
        const raw = await redis.get(keyFor(deliveryId));
        if (!raw) {
          return null;
        }
        const parsed = receiptSchema.safeParse(JSON.parse(raw));
        if (!parsed.success) {
          return null;
        }
        return {
          deliveryId: parsed.data.deliveryId,
          telegramDestinationMessageId: parsed.data.telegramDestinationMessageId,
          attemptToken: parsed.data.attemptToken,
          deliveredAt: parsed.data.deliveredAt,
          ...(parsed.data.telegramDestinationMessageIds
            ? { telegramDestinationMessageIds: parsed.data.telegramDestinationMessageIds }
            : {}),
          ...(parsed.data.destinationMediaGroupId !== undefined
            ? { destinationMediaGroupId: parsed.data.destinationMediaGroupId }
            : {}),
          ...(parsed.data.deliveredItems
            ? {
                deliveredItems: parsed.data.deliveredItems.map((item) => ({
                  incomingMessageId: item.incomingMessageId,
                  sourceTelegramMessageId: item.sourceTelegramMessageId,
                  destinationTelegramMessageId: item.destinationTelegramMessageId,
                  itemOrder: item.itemOrder,
                  ...(item.destinationMediaGroupId !== undefined
                    ? { destinationMediaGroupId: item.destinationMediaGroupId }
                    : {}),
                })),
              }
            : {}),
        };
      } catch (error) {
        logger.warn(
          {
            component: 'delivery-receipt-store',
            deliveryId,
            err: sanitizeErrorForLog(error),
          },
          'Failed to read cached delivery receipt from Redis',
        );
        return null;
      }
    },

    async clear(deliveryId: string): Promise<void> {
      try {
        const redis = redisManager.getQueueConnection();
        await redis.del(keyFor(deliveryId));
      } catch (error) {
        logger.debug(
          {
            component: 'delivery-receipt-store',
            deliveryId,
            err: sanitizeErrorForLog(error),
          },
          'Failed to clear cached delivery receipt from Redis',
        );
      }
    },
  };
}

export function createInMemoryDeliveryReceiptStore(): DeliveryReceiptStore {
  const receipts = new Map<string, DeliveryReceipt>();

  return {
    save(receipt: DeliveryReceipt): Promise<void> {
      receipts.set(receipt.deliveryId, receipt);
      return Promise.resolve();
    },
    get(deliveryId: string): Promise<DeliveryReceipt | null> {
      return Promise.resolve(receipts.get(deliveryId) ?? null);
    },
    clear(deliveryId: string): Promise<void> {
      receipts.delete(deliveryId);
      return Promise.resolve();
    },
  };
}
