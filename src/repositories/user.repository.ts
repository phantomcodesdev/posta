import type { PrismaClient, User, UserSettings, UserStatus } from '../generated/prisma/client.js';
import type { TelegramId } from '../types/index.js';

export interface UpsertUserInput {
  readonly telegramUserId: TelegramId;
  readonly username?: string | null;
  readonly firstName?: string | null;
}

export interface UpsertUserSettingsInput {
  readonly defaultSourceLanguage?: string | null;
  readonly translationTone?: string;
  readonly translationInstructions?: string | null;
  readonly preserveFormatting?: boolean;
  readonly notifyOnDeliveryFailure?: boolean;
}

export interface UserWithSettings extends User {
  readonly settings: UserSettings | null;
}

export interface UserRepository {
  upsertByTelegramUserId(input: UpsertUserInput): Promise<User>;
  findById(userId: string): Promise<UserWithSettings | null>;
  findByTelegramUserId(telegramUserId: TelegramId): Promise<UserWithSettings | null>;
  updateStatus(userId: string, status: UserStatus): Promise<User>;
  upsertSettings(userId: string, input: UpsertUserSettingsInput): Promise<UserSettings>;
  getSettings(userId: string): Promise<UserSettings | null>;
}

export function createUserRepository(prisma: PrismaClient): UserRepository {
  return {
    upsertByTelegramUserId(input: UpsertUserInput): Promise<User> {
      return prisma.user.upsert({
        where: { telegramUserId: input.telegramUserId },
        create: {
          telegramUserId: input.telegramUserId,
          username: input.username ?? null,
          firstName: input.firstName ?? null,
        },
        update: {
          ...(input.username !== undefined ? { username: input.username } : {}),
          ...(input.firstName !== undefined ? { firstName: input.firstName } : {}),
        },
      });
    },

    findById(userId: string): Promise<UserWithSettings | null> {
      return prisma.user.findUnique({
        where: { id: userId },
        include: { settings: true },
      });
    },

    findByTelegramUserId(telegramUserId: TelegramId): Promise<UserWithSettings | null> {
      return prisma.user.findUnique({
        where: { telegramUserId },
        include: { settings: true },
      });
    },

    updateStatus(userId: string, status: UserStatus): Promise<User> {
      return prisma.user.update({
        where: { id: userId },
        data: { status },
      });
    },

    upsertSettings(userId: string, input: UpsertUserSettingsInput): Promise<UserSettings> {
      return prisma.userSettings.upsert({
        where: { userId },
        create: {
          userId,
          defaultSourceLanguage: input.defaultSourceLanguage ?? null,
          translationTone: input.translationTone ?? 'default',
          translationInstructions: input.translationInstructions ?? null,
          preserveFormatting: input.preserveFormatting ?? true,
          notifyOnDeliveryFailure: input.notifyOnDeliveryFailure ?? true,
        },
        update: {
          ...(input.defaultSourceLanguage !== undefined
            ? { defaultSourceLanguage: input.defaultSourceLanguage }
            : {}),
          ...(input.translationTone !== undefined
            ? { translationTone: input.translationTone }
            : {}),
          ...(input.translationInstructions !== undefined
            ? { translationInstructions: input.translationInstructions }
            : {}),
          ...(input.preserveFormatting !== undefined
            ? { preserveFormatting: input.preserveFormatting }
            : {}),
          ...(input.notifyOnDeliveryFailure !== undefined
            ? { notifyOnDeliveryFailure: input.notifyOnDeliveryFailure }
            : {}),
        },
      });
    },

    getSettings(userId: string): Promise<UserSettings | null> {
      return prisma.userSettings.findUnique({
        where: { userId },
      });
    },
  };
}
