import { isPrismaUniqueConstraintError } from '../database/prisma.js';
import {
  DestinationStatus,
  type Destination,
  type PrismaClient,
} from '../generated/prisma/client.js';
import type { TelegramId } from '../types/index.js';
import { ConflictError, NotFoundError } from '../utils/errors.js';

export interface CreateDestinationInput {
  readonly userId: string;
  readonly telegramChannelId: TelegramId;
  readonly title: string;
  readonly username?: string | null;
  readonly targetLanguage: string;
  readonly botCanPost?: boolean;
  readonly lastVerifiedAt?: Date;
}

export interface UpdateDestinationVerificationInput {
  readonly destinationId: string;
  readonly userId: string;
  readonly status: DestinationStatus;
  readonly botCanPost: boolean;
  readonly title?: string;
  readonly username?: string | null;
  readonly lastVerifiedAt?: Date;
}

export const DEFAULT_DESTINATIONS_PAGE_SIZE = 10;
export const MAX_DESTINATIONS_PAGE_SIZE = 20;

export interface DestinationListPageQuery {
  readonly page?: number;
  readonly pageSize?: number;
}

export interface PaginatedDestinations {
  readonly items: readonly Destination[];
  readonly totalCount: number;
  readonly page: number;
  readonly pageSize: number;
  readonly totalPages: number;
  readonly hasPreviousPage: boolean;
  readonly hasNextPage: boolean;
}

export function normalizeDestinationPageSize(pageSize?: number): number {
  if (typeof pageSize !== 'number' || !Number.isFinite(pageSize)) {
    return DEFAULT_DESTINATIONS_PAGE_SIZE;
  }
  return Math.min(MAX_DESTINATIONS_PAGE_SIZE, Math.max(1, Math.floor(pageSize)));
}

export function normalizeDestinationPageNumber(
  page: number | undefined,
  totalPages: number,
): number {
  const safeTotalPages = Math.max(1, Math.floor(totalPages));
  if (typeof page !== 'number' || !Number.isFinite(page)) {
    return 1;
  }
  return Math.min(safeTotalPages, Math.max(1, Math.floor(page)));
}

export function paginateDestinationList(
  allDestinations: readonly Destination[],
  query?: DestinationListPageQuery,
): PaginatedDestinations {
  const pageSize = normalizeDestinationPageSize(query?.pageSize);
  const totalCount = allDestinations.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const page = normalizeDestinationPageNumber(query?.page, totalPages);
  const start = (page - 1) * pageSize;
  const items = allDestinations.slice(start, start + pageSize);

  return {
    items,
    totalCount,
    page,
    pageSize,
    totalPages,
    hasPreviousPage: page > 1,
    hasNextPage: page < totalPages,
  };
}

export interface DestinationRepository {
  createForUser(input: CreateDestinationInput): Promise<Destination>;
  listByUserId(userId: string): Promise<Destination[]>;
  listPageByUserId?(
    userId: string,
    query?: DestinationListPageQuery,
  ): Promise<PaginatedDestinations>;
  listActiveByUserId(userId: string): Promise<Destination[]>;
  findByIdForUser(destinationId: string, userId: string): Promise<Destination | null>;
  findByTelegramChannelIdForUser(
    telegramChannelId: TelegramId,
    userId: string,
  ): Promise<Destination | null>;
  updateLanguageForUser(
    destinationId: string,
    userId: string,
    targetLanguage: string,
  ): Promise<Destination>;
  updateStatusForUser(
    destinationId: string,
    userId: string,
    status: DestinationStatus,
    botCanPost?: boolean,
  ): Promise<Destination>;
  updateVerificationForUser(input: UpdateDestinationVerificationInput): Promise<Destination>;
  deleteForUser(destinationId: string, userId: string): Promise<boolean>;
}

function normalizeLanguageCode(language: string): string {
  return language.trim().replaceAll('_', '-').toLowerCase();
}

export function createDestinationRepository(prisma: PrismaClient): DestinationRepository {
  return {
    async createForUser(input: CreateDestinationInput): Promise<Destination> {
      try {
        return await prisma.destination.create({
          data: {
            userId: input.userId,
            telegramChannelId: input.telegramChannelId,
            title: input.title,
            username: input.username ?? null,
            targetLanguage: normalizeLanguageCode(input.targetLanguage),
            status: DestinationStatus.ACTIVE,
            botCanPost: input.botCanPost ?? false,
            lastVerifiedAt: input.lastVerifiedAt ?? null,
          },
        });
      } catch (error) {
        if (isPrismaUniqueConstraintError(error)) {
          throw new ConflictError(
            'Destination channel is already registered for this user',
            'DUPLICATE_DESTINATION',
            { cause: error },
          );
        }
        throw error;
      }
    },

    listByUserId(userId: string): Promise<Destination[]> {
      return prisma.destination.findMany({
        where: { userId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
    },

    async listPageByUserId(
      userId: string,
      query?: DestinationListPageQuery,
    ): Promise<PaginatedDestinations> {
      const pageSize = normalizeDestinationPageSize(query?.pageSize);
      const totalCount = await prisma.destination.count({ where: { userId } });
      const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
      const page = normalizeDestinationPageNumber(query?.page, totalPages);

      if (totalCount === 0) {
        return {
          items: [],
          totalCount: 0,
          page: 1,
          pageSize,
          totalPages: 1,
          hasPreviousPage: false,
          hasNextPage: false,
        };
      }

      const items = await prisma.destination.findMany({
        where: { userId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      });

      return {
        items,
        totalCount,
        page,
        pageSize,
        totalPages,
        hasPreviousPage: page > 1,
        hasNextPage: page < totalPages,
      };
    },

    listActiveByUserId(userId: string): Promise<Destination[]> {
      return prisma.destination.findMany({
        where: {
          userId,
          status: DestinationStatus.ACTIVE,
        },
        orderBy: { createdAt: 'asc' },
      });
    },

    findByIdForUser(destinationId: string, userId: string): Promise<Destination | null> {
      return prisma.destination.findFirst({
        where: { id: destinationId, userId },
      });
    },

    findByTelegramChannelIdForUser(
      telegramChannelId: TelegramId,
      userId: string,
    ): Promise<Destination | null> {
      return prisma.destination.findUnique({
        where: {
          userId_telegramChannelId: {
            userId,
            telegramChannelId,
          },
        },
      });
    },

    async updateLanguageForUser(
      destinationId: string,
      userId: string,
      targetLanguage: string,
    ): Promise<Destination> {
      const result = await prisma.destination.updateMany({
        where: { id: destinationId, userId },
        data: { targetLanguage: normalizeLanguageCode(targetLanguage) },
      });

      if (result.count === 0) {
        throw new NotFoundError('Destination channel not found for user', 'DESTINATION_NOT_FOUND');
      }

      const destination = await prisma.destination.findFirst({
        where: { id: destinationId, userId },
      });

      if (!destination) {
        throw new NotFoundError('Destination channel not found for user', 'DESTINATION_NOT_FOUND');
      }

      return destination;
    },

    async updateStatusForUser(
      destinationId: string,
      userId: string,
      status: DestinationStatus,
      botCanPost?: boolean,
    ): Promise<Destination> {
      const result = await prisma.destination.updateMany({
        where: { id: destinationId, userId },
        data: {
          status,
          ...(botCanPost !== undefined ? { botCanPost } : {}),
        },
      });

      if (result.count === 0) {
        throw new NotFoundError('Destination channel not found for user', 'DESTINATION_NOT_FOUND');
      }

      const destination = await prisma.destination.findFirst({
        where: { id: destinationId, userId },
      });

      if (!destination) {
        throw new NotFoundError('Destination channel not found for user', 'DESTINATION_NOT_FOUND');
      }

      return destination;
    },

    async updateVerificationForUser(
      input: UpdateDestinationVerificationInput,
    ): Promise<Destination> {
      const result = await prisma.destination.updateMany({
        where: { id: input.destinationId, userId: input.userId },
        data: {
          status: input.status,
          botCanPost: input.botCanPost,
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.username !== undefined ? { username: input.username } : {}),
          ...(input.lastVerifiedAt !== undefined ? { lastVerifiedAt: input.lastVerifiedAt } : {}),
        },
      });

      if (result.count === 0) {
        throw new NotFoundError('Destination channel not found for user', 'DESTINATION_NOT_FOUND');
      }

      const destination = await prisma.destination.findFirst({
        where: { id: input.destinationId, userId: input.userId },
      });

      if (!destination) {
        throw new NotFoundError('Destination channel not found for user', 'DESTINATION_NOT_FOUND');
      }

      return destination;
    },

    async deleteForUser(destinationId: string, userId: string): Promise<boolean> {
      const result = await prisma.destination.deleteMany({
        where: { id: destinationId, userId },
      });
      return result.count > 0;
    },
  };
}
