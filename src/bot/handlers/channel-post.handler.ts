import type { Telegraf } from 'telegraf';
import type { SourcePostIngestionService } from '../../services/source/source-post-ingestion.service.js';
import type { BotContext } from '../types.js';

function isGroupSourceChat(chatType: string | undefined): boolean {
  return chatType === 'group' || chatType === 'supergroup';
}

function isAuthoredByThisBot(ctx: BotContext): boolean {
  const fromId = ctx.from?.id;
  const botInfo = ctx.botInfo as { readonly id?: number } | undefined;
  const botId = botInfo?.id;
  return typeof fromId === 'number' && typeof botId === 'number' && fromId === botId;
}

/**
 * Lightweight source-update handlers for:
 * - Channels: `channel_post` and `edited_channel_post`
 * - Groups & Supergroups: `message` and `edited_message` (private-chat messages pass through via `next()`)
 *
 * Strictly delegates to SourcePostIngestionService for durable receipt and never
 * executes translation or destination delivery inside the update handler.
 */
export function registerChannelPostHandlers(
  bot: Telegraf<BotContext>,
  ingestionService: SourcePostIngestionService,
): void {
  bot.on('channel_post', async (ctx) => {
    await ingestionService.handleChannelUpdate(ctx.update);
  });

  bot.on('edited_channel_post', async (ctx) => {
    await ingestionService.handleChannelUpdate(ctx.update);
  });

  bot.on('message', async (ctx, next) => {
    if (!isGroupSourceChat(ctx.chat.type)) {
      await next();
      return;
    }

    if (isAuthoredByThisBot(ctx)) {
      return;
    }

    await ingestionService.handleChannelUpdate(ctx.update);
  });

  bot.on('edited_message', async (ctx, next) => {
    if (!isGroupSourceChat(ctx.chat.type)) {
      await next();
      return;
    }

    if (isAuthoredByThisBot(ctx)) {
      return;
    }

    await ingestionService.handleChannelUpdate(ctx.update);
  });
}
