import type { Logger } from 'pino';
import type { MiddlewareFn } from 'telegraf';
import type { BotContext } from '../types.js';

export function createRequestLoggerMiddleware(logger: Logger): MiddlewareFn<BotContext> {
  return async (ctx, next) => {
    const updateId = typeof ctx.update.update_id === 'number' ? ctx.update.update_id : undefined;

    if (updateId === undefined) {
      logger.warn(
        { component: 'telegram-bot' },
        'Ignoring malformed Telegram update without update_id',
      );
      return;
    }

    const telegramUserId =
      typeof ctx.from?.id === 'number' && Number.isSafeInteger(ctx.from.id)
        ? String(ctx.from.id)
        : undefined;

    const requestLogger = logger.child({
      component: 'telegram-bot',
      updateId,
      updateType: ctx.updateType,
      ...(ctx.chat?.type ? { chatType: ctx.chat.type } : {}),
      ...(telegramUserId ? { telegramUserId } : {}),
    });

    ctx.state.requestLogger = requestLogger;

    const startedAt = Date.now();
    requestLogger.debug('Received Telegram update');

    try {
      await next();
    } finally {
      requestLogger.debug({ durationMs: Date.now() - startedAt }, 'Finished Telegram update');
    }
  };
}
