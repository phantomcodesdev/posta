import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '../../src/config/logger.js';
import {
  createDatabaseClient,
  isPrismaForeignKeyError,
  type DatabaseClient,
} from '../../src/database/prisma.js';
import {
  DeliveryStatus,
  DestinationStatus,
  IncomingMessageStatus,
  IncomingMessageType,
  SourceStatus,
  TranslationStatus,
  type Destination,
  type IncomingMessage,
  type Source,
  type User,
  type UserSettings,
} from '../../src/generated/prisma/client.js';
import {
  computeContentFingerprint,
  computeTranslationConfigFingerprint,
  createRepositories,
  type Repositories,
} from '../../src/repositories/index.js';
import { ConflictError, NotFoundError } from '../../src/utils/errors.js';

dotenv.config({ quiet: true });

const DATABASE_URL = process.env['DATABASE_URL'];
const TEST_RUN_ID = randomUUID().slice(0, 8);
const RUN_NUMERIC_SEED = Number.parseInt(TEST_RUN_ID, 16) % 100_000;
const NEON_TEST_TIMEOUT_MS = 20_000;

function makeTelegramUserId(offset: number): string {
  return `${9_000_000_000 + RUN_NUMERIC_SEED * 100 + offset}`;
}

function makeTelegramChannelId(offset: number): string {
  return `-100${8_000_000_000 + RUN_NUMERIC_SEED * 100 + offset}`;
}

describe('Neon PostgreSQL + Prisma repositories integration', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
  const createdUserIds: string[] = [];
  const createdTranslationIds: string[] = [];

  const sharedSourceChannelId = makeTelegramChannelId(1);
  const secondSourceChannelId = makeTelegramChannelId(2);
  const destAFrChannelId = makeTelegramChannelId(10);
  const destAEsChannelId = makeTelegramChannelId(11);
  const destBFrChannelId = makeTelegramChannelId(12);

  let db: DatabaseClient | undefined;
  let repos: Repositories | undefined;

  let userA: User;
  let userB: User;
  let userASettings: UserSettings;
  let userBSettings: UserSettings;
  let sourceA: Source;
  let sourceB: Source;
  let destAFr: Destination;
  let destAEs: Destination;
  let destBFr: Destination;
  let incomingA: IncomingMessage;
  let incomingB: IncomingMessage;

  beforeAll(async () => {
    if (!DATABASE_URL) {
      throw new Error('DATABASE_URL must be configured in .env to run database integration tests');
    }

    db = createDatabaseClient(DATABASE_URL, logger, { maxPoolSize: 5 });
    await db.ping();
    repos = createRepositories(db.prisma);
  }, 30_000);

  afterAll(async () => {
    if (db) {
      if (createdUserIds.length > 0) {
        await db.prisma.user.deleteMany({
          where: { id: { in: createdUserIds } },
        });
      }

      if (createdTranslationIds.length > 0) {
        await db.prisma.translation.deleteMany({
          where: { id: { in: createdTranslationIds } },
        });
      }

      await db.disconnect();
    }
  }, 30_000);

  it(
    '1. creates users with string Telegram IDs and independent UserSettings',
    async () => {
      if (!repos) {
        throw new Error('Repositories not initialized');
      }

      userA = await repos.users.upsertByTelegramUserId({
        telegramUserId: makeTelegramUserId(1),
        username: `alice_${TEST_RUN_ID}`,
        firstName: 'Alice',
      });
      createdUserIds.push(userA.id);

      userB = await repos.users.upsertByTelegramUserId({
        telegramUserId: makeTelegramUserId(2),
        username: `bob_${TEST_RUN_ID}`,
        firstName: 'Bob',
      });
      createdUserIds.push(userB.id);

      userASettings = await repos.users.upsertSettings(userA.id, {
        defaultSourceLanguage: 'en',
        translationTone: 'default',
      });
      userBSettings = await repos.users.upsertSettings(userB.id, {
        defaultSourceLanguage: 'en',
        translationTone: 'formal',
        translationInstructions: 'Keep product brand names untranslated',
      });

      const fetchedA = await repos.users.findByTelegramUserId(userA.telegramUserId);
      expect(fetchedA?.id).toBe(userA.id);
      expect(fetchedA?.settings?.translationTone).toBe('default');
      expect(userASettings.userId).toBe(userA.id);
      expect(userBSettings.translationTone).toBe('formal');
    },
    NEON_TEST_TIMEOUT_MS,
  );

  it(
    '2, 5 & 6. registers a source, prevents two active sources per user, and allows two users to share the same Telegram source',
    async () => {
      if (!repos) {
        throw new Error('Repositories not initialized');
      }

      // 2. Register source for User A
      sourceA = await repos.sources.registerActiveForUser({
        userId: userA.id,
        telegramChannelId: sharedSourceChannelId,
        title: 'Shared Breaking News',
        username: `shared_news_${TEST_RUN_ID}`,
      });
      expect(sourceA.status).toBe(SourceStatus.ACTIVE);
      expect(sourceA.activeOwnerUserId).toBe(userA.id);

      // 6. Prevent User A from registering a second active source simultaneously
      await expect(
        repos.sources.registerActiveForUser({
          userId: userA.id,
          telegramChannelId: secondSourceChannelId,
          title: 'Second Active Source (Should Fail)',
        }),
      ).rejects.toThrow(ConflictError);

      // 5. Register the EXACT SAME Telegram source channel for User B independently
      sourceB = await repos.sources.registerActiveForUser({
        userId: userB.id,
        telegramChannelId: sharedSourceChannelId,
        title: 'Shared Breaking News (Bob)',
        username: `shared_news_${TEST_RUN_ID}`,
      });
      expect(sourceB.id).not.toBe(sourceA.id);
      expect(sourceB.userId).toBe(userB.id);

      // Shared-source fan-out returns both users independently
      const bindings = await repos.sources.findActiveByTelegramChannelId(sharedSourceChannelId);
      expect(bindings.map((binding) => binding.userId).sort()).toEqual([userA.id, userB.id].sort());
    },
    NEON_TEST_TIMEOUT_MS,
  );

  it(
    '3, 4 & 7. registers multi-language destinations, updates language/status, and prevents duplicate destinations per user',
    async () => {
      if (!repos) {
        throw new Error('Repositories not initialized');
      }

      destAFr = await repos.destinations.createForUser({
        userId: userA.id,
        telegramChannelId: destAFrChannelId,
        title: 'Alice French Channel',
        targetLanguage: 'FR',
        botCanPost: true,
        lastVerifiedAt: new Date(),
      });

      destAEs = await repos.destinations.createForUser({
        userId: userA.id,
        telegramChannelId: destAEsChannelId,
        title: 'Alice Spanish Channel',
        targetLanguage: 'es',
        botCanPost: true,
        lastVerifiedAt: new Date(),
      });

      destBFr = await repos.destinations.createForUser({
        userId: userB.id,
        telegramChannelId: destBFrChannelId,
        title: 'Bob French Channel',
        targetLanguage: 'fr',
        botCanPost: true,
        lastVerifiedAt: new Date(),
      });

      expect(destAFr.targetLanguage).toBe('fr');
      expect(destAEs.targetLanguage).toBe('es');

      const updatedDestAEs = await repos.destinations.updateLanguageForUser(
        destAEs.id,
        userA.id,
        'de',
      );
      expect(updatedDestAEs.targetLanguage).toBe('de');

      await repos.destinations.updateStatusForUser(destAEs.id, userA.id, DestinationStatus.PAUSED);
      expect(await repos.destinations.listActiveByUserId(userA.id)).toHaveLength(1);

      await repos.destinations.updateStatusForUser(destAEs.id, userA.id, DestinationStatus.ACTIVE);
      expect(await repos.destinations.listActiveByUserId(userA.id)).toHaveLength(2);

      // 7. Prevent duplicate destination for the same user + Telegram channel
      await expect(
        repos.destinations.createForUser({
          userId: userA.id,
          telegramChannelId: destAFrChannelId,
          title: 'Duplicate French Channel',
          targetLanguage: 'fr',
        }),
      ).rejects.toThrow(ConflictError);
    },
    NEON_TEST_TIMEOUT_MS,
  );

  it(
    'enforces strict tenant isolation across Source, Destination, and IncomingMessage repositories',
    async () => {
      if (!repos) {
        throw new Error('Repositories not initialized');
      }

      expect(await repos.sources.findByIdForUser(sourceA.id, userB.id)).toBeNull();
      expect(await repos.destinations.findByIdForUser(destAFr.id, userB.id)).toBeNull();
      await expect(
        repos.destinations.updateLanguageForUser(destAFr.id, userB.id, 'ja'),
      ).rejects.toThrow(NotFoundError);
      expect(await repos.destinations.deleteForUser(destAFr.id, userB.id)).toBe(false);

      const unchanged = await repos.destinations.findByIdForUser(destAFr.id, userA.id);
      expect(unchanged?.targetLanguage).toBe('fr');
    },
    NEON_TEST_TIMEOUT_MS,
  );

  it(
    '8. records idempotent incoming messages, isolates custom translation profiles, creates/retrieves deliveries, and enforces cross-tenant FK protection',
    async () => {
      if (!repos) {
        throw new Error('Repositories not initialized');
      }

      const postText = `Breaking launch update ${TEST_RUN_ID}`;
      const contentFingerprint = computeContentFingerprint(postText);

      const recordedA = await repos.incomingMessages.recordIdempotently({
        userId: userA.id,
        sourceId: sourceA.id,
        telegramChannelId: sharedSourceChannelId,
        telegramMessageId: '1001',
        telegramUpdateId: `500001_${TEST_RUN_ID}`,
        messageType: IncomingMessageType.TEXT,
        textContent: postText,
        contentFingerprint,
      });
      expect(recordedA.created).toBe(true);
      incomingA = recordedA.message;

      // Duplicate ingest for the same source + channel + message returns existing record
      const duplicateA = await repos.incomingMessages.recordIdempotently({
        userId: userA.id,
        sourceId: sourceA.id,
        telegramChannelId: sharedSourceChannelId,
        telegramMessageId: '1001',
        telegramUpdateId: `500001_${TEST_RUN_ID}`,
        messageType: IncomingMessageType.TEXT,
        textContent: postText,
        contentFingerprint,
      });
      expect(duplicateA.created).toBe(false);
      expect(duplicateA.message.id).toBe(incomingA.id);

      // Independent incoming message record for User B's registration of the same channel
      const recordedB = await repos.incomingMessages.recordIdempotently({
        userId: userB.id,
        sourceId: sourceB.id,
        telegramChannelId: sharedSourceChannelId,
        telegramMessageId: '1001',
        telegramUpdateId: `500001_${TEST_RUN_ID}`,
        messageType: IncomingMessageType.TEXT,
        textContent: postText,
        contentFingerprint,
      });
      expect(recordedB.created).toBe(true);
      incomingB = recordedB.message;
      expect(await repos.incomingMessages.findByIdForUser(incomingA.id, userB.id)).toBeNull();

      // Translation profile isolation: default vs custom user instructions produce separate rows
      const configFpA = computeTranslationConfigFingerprint(userASettings);
      const configFpB = computeTranslationConfigFingerprint(userBSettings);
      expect(configFpA).toBe('default');
      expect(configFpB).not.toBe(configFpA);

      const translationAFr = await repos.translations.upsert({
        contentFingerprint,
        configFingerprint: configFpA,
        sourceLanguage: 'en',
        targetLanguage: 'fr',
        translatedContent: `Mise à jour de lancement ${TEST_RUN_ID}`,
        provider: 'deepl',
        status: TranslationStatus.COMPLETED,
        durationMs: 420,
      });
      createdTranslationIds.push(translationAFr.id);

      const translationBFr = await repos.translations.upsert({
        contentFingerprint,
        configFingerprint: configFpB,
        sourceLanguage: 'en',
        targetLanguage: 'fr',
        translatedContent: `Annonce officielle de lancement ${TEST_RUN_ID}`,
        provider: 'deepl',
        status: TranslationStatus.COMPLETED,
        durationMs: 480,
      });
      createdTranslationIds.push(translationBFr.id);

      expect(translationBFr.id).not.toBe(translationAFr.id);
      const reusedA = await repos.translations.findReusable({
        contentFingerprint,
        configFingerprint: configFpA,
        targetLanguage: 'fr',
        provider: 'deepl',
      });
      expect(reusedA?.id).toBe(translationAFr.id);

      // Independent delivery records for User A and User B
      const deliveryA = await repos.deliveries.createForUser({
        userId: userA.id,
        incomingMessageId: incomingA.id,
        destinationId: destAFr.id,
        translationId: translationAFr.id,
        status: DeliveryStatus.QUEUED,
      });

      const deliveryB = await repos.deliveries.createForUser({
        userId: userB.id,
        incomingMessageId: incomingB.id,
        destinationId: destBFr.id,
        translationId: translationBFr.id,
        status: DeliveryStatus.QUEUED,
      });

      // Prevent duplicate logical delivery
      await expect(
        repos.deliveries.createForUser({
          userId: userA.id,
          incomingMessageId: incomingA.id,
          destinationId: destAFr.id,
        }),
      ).rejects.toThrow(ConflictError);

      // Composite FK blocks cross-tenant delivery (User A -> User B's destination) at DB level
      let crossTenantError: unknown;
      try {
        await repos.deliveries.createForUser({
          userId: userA.id,
          incomingMessageId: incomingA.id,
          destinationId: destBFr.id,
        });
      } catch (error) {
        crossTenantError = error;
      }
      expect(isPrismaForeignKeyError(crossTenantError)).toBe(true);

      // Atomic claim & completion
      expect(await repos.deliveries.claimForDelivery(deliveryA.id, userA.id)).toBe(true);
      expect(await repos.deliveries.claimForDelivery(deliveryA.id, userA.id)).toBe(false);

      const deliveredA = await repos.deliveries.markDeliveredForUser({
        deliveryId: deliveryA.id,
        userId: userA.id,
        telegramDestinationMessageId: '777001',
        queueWaitMs: 35,
        translationDurationMs: 420,
        deliveryDurationMs: 210,
        totalLatencyMs: 680,
      });
      expect(deliveredA.status).toBe(DeliveryStatus.DELIVERED);
      expect(deliveredA.attemptCount).toBe(1);
      expect(deliveredA.telegramDestinationMessageId).toBe('777001');

      // Delivery history tenant isolation
      expect(await repos.deliveries.findByIdForUser(deliveryA.id, userB.id)).toBeNull();
      const historyA = await repos.deliveries.listHistoryForUser(userA.id);
      const historyB = await repos.deliveries.listHistoryForUser(userB.id);
      expect(historyA).toHaveLength(1);
      expect(historyA[0]?.id).toBe(deliveryA.id);
      expect(historyB).toHaveLength(1);
      expect(historyB[0]?.id).toBe(deliveryB.id);

      const processedA = await repos.incomingMessages.updateStatusForUser(
        incomingA.id,
        userA.id,
        IncomingMessageStatus.PROCESSED,
        new Date(),
      );
      expect(processedA.status).toBe(IncomingMessageStatus.PROCESSED);
    },
    NEON_TEST_TIMEOUT_MS,
  );

  it(
    'allows removing User A source without affecting User B shared source, then registering a new active source for User A',
    async () => {
      if (!repos) {
        throw new Error('Repositories not initialized');
      }

      const removedA = await repos.sources.deactivateActiveForUser(userA.id);
      expect(removedA?.status).toBe(SourceStatus.REMOVED);
      expect(removedA?.activeOwnerUserId).toBeNull();

      // User B's binding on the same Telegram source channel remains ACTIVE and intact
      const activeB = await repos.sources.findActiveByUserId(userB.id);
      expect(activeB?.id).toBe(sourceB.id);
      expect(activeB?.status).toBe(SourceStatus.ACTIVE);

      // User A can now register a new active source
      const newSourceA = await repos.sources.registerActiveForUser({
        userId: userA.id,
        telegramChannelId: secondSourceChannelId,
        title: 'Alice Replacement Source',
      });
      expect(newSourceA.status).toBe(SourceStatus.ACTIVE);
      expect(newSourceA.telegramChannelId).toBe(secondSourceChannelId);
    },
    NEON_TEST_TIMEOUT_MS,
  );
});
