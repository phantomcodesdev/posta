import type { Logger } from 'pino';
import type { MiddlewareFn } from 'telegraf';
import type { AbuseGuard } from '../../security/abuse-guard.js';
import type { UserService } from '../../services/user/user.service.js';
import { AppError } from '../../utils/errors.js';
import { sanitizeErrorForLog } from '../../utils/redact.js';
import { UX_MESSAGES } from '../messages.js';
import type { BotContext } from '../types.js';

async function safelyNotifyUser(ctx: BotContext, text: string, logger: Logger): Promise<void> {
  if (ctx.callbackQuery) {
    try {
      await ctx.answerCbQuery();
    } catch (callbackError) {
      logger.debug(
        { err: sanitizeErrorForLog(callbackError) },
        'Failed to acknowledge callback query during auth error',
      );
    }
  }

  try {
    await ctx.reply(text);
  } catch (replyError) {
    logger.error(
      { err: sanitizeErrorForLog(replyError) },
      'Failed to send error reply to Telegram user',
    );
  }
}

/**
 * Identifies or creates the application user for private-chat bot interactions.
 * Rejects unauthorized group/channel command attempts and validates Telegram user identity.
 */
export function createPrivateUserAuthMiddleware(
  userService: UserService,
  baseLogger: Logger,
  abuseGuard?: AbuseGuard,
): MiddlewareFn<BotContext> {
  return async (ctx, next) => {
    const logger = ctx.state.requestLogger ?? baseLogger;

    if (ctx.chat?.type !== 'private') {
      logger.debug(
        { chatType: ctx.chat?.type ?? 'unknown' },
        'Ignoring bot interaction outside private chat',
      );
      if (ctx.callbackQuery) {
        try {
          await ctx.answerCbQuery('Please configure the bot in a private chat.');
        } catch {
          // Ignore callback answer failures for unauthorized chats.
        }
      }
      return;
    }

    const from = ctx.from;
    if (!from || from.is_bot || !Number.isSafeInteger(from.id) || from.id <= 0) {
      logger.warn('Ignoring private update with missing or invalid Telegram user identity');
      return;
    }

    const telegramUserId = String(from.id);

    // Per-user interactive rate limit BEFORE touching PostgreSQL to stop command/callback floods.
    if (abuseGuard) {
      const decision = await abuseGuard.checkCommandLimit(telegramUserId);
      if (!decision.allowed) {
        const waitSec = Math.max(1, Math.ceil(decision.retryAfterMs / 1_000));
        logger.warn(
          { telegramUserId, limit: decision.limit, retryAfterMs: decision.retryAfterMs },
          'Rate-limited excessive private bot interactions from user',
        );
        await safelyNotifyUser(
          ctx,
          `Too many requests. Please wait ${waitSec} seconds before trying again.`,
          logger,
        );
        return;
      }
    }

    try {
      const result = await userService.registerOrSync({
        telegramUserId,
        username: from.username ?? null,
        firstName: from.first_name,
      });

      ctx.state.appUser = result.user;
      ctx.state.telegramUserId = telegramUserId;
      ctx.state.isNewUser = result.isNewUser;

      if (result.isNewUser) {
        logger.info({ userId: result.user.id, telegramUserId }, 'Registered new Telegram user');
      } else if (result.profileUpdated) {
        logger.debug(
          { userId: result.user.id, telegramUserId },
          'Synchronized updated Telegram user profile',
        );
      }
    } catch (error) {
      if (error instanceof AppError && error.code === 'USER_ACCOUNT_INACTIVE') {
        logger.warn({ telegramUserId }, 'Blocked inactive user from interacting with bot');
        await safelyNotifyUser(ctx, UX_MESSAGES.INACTIVE_ACCOUNT, logger);
        return;
      }

      logger.error(
        { telegramUserId, err: sanitizeErrorForLog(error) },
        'Failed to identify or persist Telegram user',
      );
      await safelyNotifyUser(ctx, UX_MESSAGES.TEMPORARY_ERROR, logger);
      return;
    }

    await next();
  };
}
