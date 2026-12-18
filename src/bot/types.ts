import type { Logger } from 'pino';
import type { Context } from 'telegraf';
import type { User } from '../generated/prisma/client.js';
import type { TelegramId } from '../types/index.js';

export interface BotState {
  appUser?: User;
  telegramUserId?: TelegramId;
  isNewUser?: boolean;
  requestLogger?: Logger;
}

export interface BotContext extends Context {
  state: BotState;
}
