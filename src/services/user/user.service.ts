import { UserStatus, type User } from '../../generated/prisma/client.js';
import type { UserRepository } from '../../repositories/user.repository.js';
import type { TelegramId } from '../../types/index.js';
import { AppError } from '../../utils/errors.js';

const TELEGRAM_USER_ID_PATTERN = /^\d+$/;

export interface TelegramUserIdentityInput {
  readonly telegramUserId: TelegramId;
  readonly username?: string | null;
  readonly firstName?: string | null;
}

export interface IdentifyUserResult {
  readonly user: User;
  readonly isNewUser: boolean;
  readonly profileUpdated: boolean;
}

export interface UserService {
  identifyOrCreate(input: TelegramUserIdentityInput): Promise<User>;
  registerOrSync(input: TelegramUserIdentityInput): Promise<IdentifyUserResult>;
}

function normalizeOptionalProfileField(value?: string | null): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function createUserService(userRepository: UserRepository): UserService {
  const registerOrSync = async (input: TelegramUserIdentityInput): Promise<IdentifyUserResult> => {
    const normalizedId = input.telegramUserId.trim();

    if (!TELEGRAM_USER_ID_PATTERN.test(normalizedId)) {
      throw new AppError('Invalid Telegram user identifier', 'INVALID_TELEGRAM_USER_ID');
    }

    const normalizedUsername = normalizeOptionalProfileField(input.username);
    const normalizedFirstName = normalizeOptionalProfileField(input.firstName);

    const existing = await userRepository.findByTelegramUserId(normalizedId);

    if (!existing) {
      // Atomic upsert prevents duplicate users even if /start arrives concurrently twice.
      const user = await userRepository.upsertByTelegramUserId({
        telegramUserId: normalizedId,
        username: normalizedUsername,
        firstName: normalizedFirstName,
      });

      if (user.status === UserStatus.DEACTIVATED) {
        throw new AppError('User account is not active', 'USER_ACCOUNT_INACTIVE');
      }

      return { user, isNewUser: true, profileUpdated: false };
    }

    if (existing.status === UserStatus.DEACTIVATED) {
      throw new AppError('User account is not active', 'USER_ACCOUNT_INACTIVE');
    }

    const usernameChanged = existing.username !== normalizedUsername;
    const firstNameChanged = existing.firstName !== normalizedFirstName;

    if (!usernameChanged && !firstNameChanged) {
      return { user: existing, isNewUser: false, profileUpdated: false };
    }

    const updated = await userRepository.upsertByTelegramUserId({
      telegramUserId: normalizedId,
      username: normalizedUsername,
      firstName: normalizedFirstName,
    });

    return { user: updated, isNewUser: false, profileUpdated: true };
  };

  return {
    registerOrSync,

    async identifyOrCreate(input: TelegramUserIdentityInput): Promise<User> {
      const { user } = await registerOrSync(input);
      return user;
    },
  };
}
