import { isPrismaUniqueConstraintError } from '../database/prisma.js';
import {
  SourceStatus,
  UserStatus,
  type Destination,
  type PrismaClient,
  type Source,
  type UserSettings,
} from '../generated/prisma/client.js';
import type { TelegramId } from '../types/index.js';
import { ConflictError, NotFoundError } from '../utils/errors.js';

export interface RegisterSourceInput {
  readonly userId: string;
  readonly telegramChannelId: TelegramId;
  readonly title: string;
  readonly username?: string | null;
  readonly verifiedAt?: Date;
}

export interface ReplaceSourceResult {
  readonly previousSource: Source | null;
  readonly newSource: Source;
}

export interface UpdateSourceVerificationInput {
  readonly sourceId: string;
  readonly userId: string;
  readonly status: 'ACTIVE' | 'PERMISSION_ERROR';
  readonly title?: string;
  readonly username?: string | null;
  readonly verifiedAt?: Date;
}

export interface ActiveSourceFanoutBinding extends Source {
  readonly user: {
    readonly id: string;
    readonly telegramUserId: TelegramId;
    readonly settings: UserSettings | null;
    readonly destinations: readonly Destination[];
  };
}

export interface ActiveSourceIngestionBinding {
  readonly id: string;
  readonly userId: string;
  readonly telegramChannelId: TelegramId;
  readonly telegramUserId: TelegramId;
  readonly activeDestinationCount: number;
}

export interface SourceRepository {
  registerActiveForUser(input: RegisterSourceInput): Promise<Source>;
  replaceActiveForUser(input: RegisterSourceInput): Promise<ReplaceSourceResult>;
  findActiveByUserId(userId: string): Promise<Source | null>;
  findByIdForUser(sourceId: string, userId: string): Promise<Source | null>;
  findActiveByTelegramChannelId(
    telegramChannelId: TelegramId,
  ): Promise<ActiveSourceFanoutBinding[]>;
  findActiveIngestionBindingsByTelegramChannelId(
    telegramChannelId: TelegramId,
  ): Promise<ActiveSourceIngestionBinding[]>;
  updateVerificationForUser(input: UpdateSourceVerificationInput): Promise<Source>;
  updateStatusForUser(
    sourceId: string,
    userId: string,
    status: Exclude<SourceStatus, 'ACTIVE'>,
  ): Promise<Source>;
  deactivateActiveForUser(userId: string): Promise<Source | null>;
}

export function createSourceRepository(prisma: PrismaClient): SourceRepository {
  return {
    async registerActiveForUser(input: RegisterSourceInput): Promise<Source> {
      try {
        return await prisma.source.create({
          data: {
            userId: input.userId,
            activeOwnerUserId: input.userId,
            telegramChannelId: input.telegramChannelId,
            title: input.title,
            username: input.username ?? null,
            status: SourceStatus.ACTIVE,
            verifiedAt: input.verifiedAt ?? new Date(),
          },
        });
      } catch (error) {
        if (isPrismaUniqueConstraintError(error)) {
          throw new ConflictError(
            'User already has an active source channel registered; remove or deactivate it before connecting another',
            'ACTIVE_SOURCE_ALREADY_EXISTS',
            { cause: error },
          );
        }
        throw error;
      }
    },

    async replaceActiveForUser(input: RegisterSourceInput): Promise<ReplaceSourceResult> {
      return prisma.$transaction(async (tx) => {
        const existing = await tx.source.findUnique({
          where: { activeOwnerUserId: input.userId },
        });

        let previousSource: Source | null = null;
        if (existing) {
          previousSource = await tx.source.update({
            where: { id: existing.id },
            data: {
              status: SourceStatus.REMOVED,
              activeOwnerUserId: null,
            },
          });
        }

        const newSource = await tx.source.create({
          data: {
            userId: input.userId,
            activeOwnerUserId: input.userId,
            telegramChannelId: input.telegramChannelId,
            title: input.title,
            username: input.username ?? null,
            status: SourceStatus.ACTIVE,
            verifiedAt: input.verifiedAt ?? new Date(),
          },
        });

        return { previousSource, newSource };
      });
    },

    findActiveByUserId(userId: string): Promise<Source | null> {
      return prisma.source.findUnique({
        where: { activeOwnerUserId: userId },
      });
    },

    findByIdForUser(sourceId: string, userId: string): Promise<Source | null> {
      return prisma.source.findFirst({
        where: { id: sourceId, userId },
      });
    },

    findActiveByTelegramChannelId(
      telegramChannelId: TelegramId,
    ): Promise<ActiveSourceFanoutBinding[]> {
      return prisma.source.findMany({
        where: {
          telegramChannelId,
          status: SourceStatus.ACTIVE,
          user: { status: UserStatus.ACTIVE },
        },
        include: {
          user: {
            select: {
              id: true,
              telegramUserId: true,
              settings: true,
              destinations: {
                where: { status: 'ACTIVE' },
                orderBy: { createdAt: 'asc' },
              },
            },
          },
        },
      });
    },

    findActiveIngestionBindingsByTelegramChannelId(
      telegramChannelId: TelegramId,
    ): Promise<ActiveSourceIngestionBinding[]> {
      // Single SQL round-trip for hot-path ingestion: avoids loading full settings & destination rows
      // and strictly excludes suspended or deactivated user accounts at ingestion time.
      return prisma.$queryRaw<ActiveSourceIngestionBinding[]>`
        SELECT
          s.id,
          s.user_id AS "userId",
          s.telegram_channel_id AS "telegramChannelId",
          u.telegram_user_id AS "telegramUserId",
          COALESCE(d.active_count, 0)::int AS "activeDestinationCount"
        FROM sources s
        INNER JOIN users u ON u.id = s.user_id AND u.status = 'ACTIVE'::"UserStatus"
        LEFT JOIN (
          SELECT user_id, COUNT(*)::int AS active_count
          FROM destinations
          WHERE status = 'ACTIVE'::"DestinationStatus"
            AND bot_can_post = true
          GROUP BY user_id
        ) d ON d.user_id = s.user_id
        WHERE s.telegram_channel_id = ${telegramChannelId}
          AND s.status = 'ACTIVE'::"SourceStatus"
        ORDER BY s.created_at ASC
      `;
    },

    async updateVerificationForUser(input: UpdateSourceVerificationInput): Promise<Source> {
      const updated = await prisma.source.updateMany({
        where: { id: input.sourceId, userId: input.userId },
        data: {
          status: input.status === 'ACTIVE' ? SourceStatus.ACTIVE : SourceStatus.PERMISSION_ERROR,
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.username !== undefined ? { username: input.username } : {}),
          ...(input.verifiedAt !== undefined ? { verifiedAt: input.verifiedAt } : {}),
        },
      });

      if (updated.count === 0) {
        throw new NotFoundError('Source channel not found for user', 'SOURCE_NOT_FOUND');
      }

      const source = await prisma.source.findFirst({
        where: { id: input.sourceId, userId: input.userId },
      });

      if (!source) {
        throw new NotFoundError('Source channel not found for user', 'SOURCE_NOT_FOUND');
      }

      return source;
    },

    async updateStatusForUser(
      sourceId: string,
      userId: string,
      status: Exclude<SourceStatus, 'ACTIVE'>,
    ): Promise<Source> {
      const updated = await prisma.source.updateMany({
        where: { id: sourceId, userId },
        data: {
          status,
          activeOwnerUserId: null,
        },
      });

      if (updated.count === 0) {
        throw new NotFoundError('Source channel not found for user', 'SOURCE_NOT_FOUND');
      }

      const source = await prisma.source.findFirst({
        where: { id: sourceId, userId },
      });

      if (!source) {
        throw new NotFoundError('Source channel not found for user', 'SOURCE_NOT_FOUND');
      }

      return source;
    },

    async deactivateActiveForUser(userId: string): Promise<Source | null> {
      const existing = await prisma.source.findUnique({
        where: { activeOwnerUserId: userId },
      });

      if (!existing) {
        return null;
      }

      return prisma.source.update({
        where: { id: existing.id },
        data: {
          status: SourceStatus.REMOVED,
          activeOwnerUserId: null,
        },
      });
    },
  };
}
