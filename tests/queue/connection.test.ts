import { describe, expect, it } from 'vitest';
import {
  QUEUE_NAMES,
  QUEUE_POLICIES,
  buildDeliveryJobId,
  buildIncomingPostJobId,
  buildRedisReconnectDelay,
  buildTranslationJobId,
  deliveryJobDataSchema,
  incomingPostJobDataSchema,
  parseRedisUrl,
  translationJobDataSchema,
} from '../../src/queue/index.js';
import { AppError } from '../../src/utils/errors.js';

describe('parseRedisUrl', () => {
  it('parses local redis:// URL with worker and queue options', () => {
    const queueConfig = parseRedisUrl('redis://127.0.0.1:6379/2', 'queue');
    expect(queueConfig.target).toEqual({
      host: '127.0.0.1',
      port: 6379,
      db: 2,
      tlsEnabled: false,
    });
    expect(queueConfig.options.maxRetriesPerRequest).toBeNull();
    expect(queueConfig.options.enableReadyCheck).toBe(true);
    expect(queueConfig.options.tls).toBeUndefined();

    const workerConfig = parseRedisUrl('redis://127.0.0.1:6379', 'worker', 'custom-worker');
    expect(workerConfig.options.maxRetriesPerRequest).toBeNull();
    expect(workerConfig.options.enableReadyCheck).toBe(false);
    expect(workerConfig.options.connectionName).toBe('custom-worker');
  });

  it('enables TLS and decodes credentials for rediss:// URLs', () => {
    const parsed = parseRedisUrl(
      'rediss://default:p%40ss%3Aword@redis.example.com:6380/1',
      'worker',
    );

    expect(parsed.target).toEqual({
      host: 'redis.example.com',
      port: 6380,
      db: 1,
      tlsEnabled: true,
    });
    expect(parsed.options.username).toBe('default');
    expect(parsed.options.password).toBe('p@ss:word');
    expect(parsed.options.tls).toEqual({});
  });

  it('rejects non-Redis URLs and invalid DB indices', () => {
    expect(() => parseRedisUrl('http://localhost:6379', 'queue')).toThrow(AppError);
    expect(() => parseRedisUrl('not-a-url', 'queue')).toThrow(AppError);
    expect(() => parseRedisUrl('redis://localhost:6379/notanumber', 'queue')).toThrow(AppError);
  });

  it('bounds reconnect delay', () => {
    expect(buildRedisReconnectDelay(1)).toBe(200);
    expect(buildRedisReconnectDelay(5)).toBe(1_000);
    expect(buildRedisReconnectDelay(100)).toBe(5_000);
  });
});

describe('BullMQ job definitions and policies', () => {
  it('builds stable, colon-free deterministic job IDs', () => {
    expect(buildIncomingPostJobId('post:123')).toBe('incoming-post__post_123');
    expect(buildTranslationJobId('post-1', 'FR', 'default')).toBe(
      'translation__post-1__fr__default',
    );
    expect(buildDeliveryJobId('deliv:99')).toBe('delivery__deliv_99');

    expect(buildIncomingPostJobId('post:123')).not.toContain(':');
    expect(buildTranslationJobId('post:1', 'en:us', 'p:1')).not.toContain(':');
    expect(buildDeliveryJobId('d:1')).not.toContain(':');
  });

  it('validates typed payloads for all three queues with Zod', () => {
    const incoming = incomingPostJobDataSchema.parse({
      incomingPostId: 'post_001',
      telegramChatId: '-1001234567890',
      telegramMessageId: '42',
      receivedAt: '2026-11-21T10:00:00.000Z',
      enqueuedAt: Date.now(),
    });
    expect(incoming.telegramChatId).toBe('-1001234567890');

    const translation = translationJobDataSchema.parse({
      incomingPostId: 'post_001',
      targetLanguage: 'es',
      enqueuedAt: Date.now(),
    });
    expect(translation.profileHash).toBe('default');

    const delivery = deliveryJobDataSchema.parse({
      deliveryRecordId: 'del_001',
      userId: 'user_001',
      incomingPostId: 'post_001',
      destinationChannelId: 'dest_001',
      targetLanguage: 'es',
      enqueuedAt: Date.now(),
    });
    expect(delivery.userId).toBe('user_001');

    expect(() =>
      incomingPostJobDataSchema.parse({
        incomingPostId: 'post_001',
        telegramChatId: 'not-a-telegram-id',
        telegramMessageId: '42',
        receivedAt: '2026-11-21T10:00:00.000Z',
        enqueuedAt: Date.now(),
      }),
    ).toThrow();
  });

  it('configures bounded retries, exponential backoff with jitter, and retention for all queues', () => {
    for (const queueName of Object.values(QUEUE_NAMES)) {
      const policy = QUEUE_POLICIES[queueName];
      const jobOpts = policy.defaultJobOptions;

      expect(jobOpts.attempts).toBeGreaterThan(1);
      expect(jobOpts.attempts).toBeLessThanOrEqual(10);
      expect(jobOpts.backoff).toMatchObject({
        type: 'exponential',
      });

      if (typeof jobOpts.backoff === 'object') {
        expect(jobOpts.backoff.delay).toBeGreaterThanOrEqual(1_000);
        expect(jobOpts.backoff.jitter).toBeGreaterThan(0);
        expect(jobOpts.backoff.jitter).toBeLessThanOrEqual(1);
      }

      expect(jobOpts.removeOnComplete).toBeDefined();
      expect(jobOpts.removeOnFail).toBeDefined();
    }
  });
});
