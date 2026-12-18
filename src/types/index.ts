/**
 * All Telegram identifiers (user IDs, chat/channel IDs, message IDs, update IDs)
 * MUST be stored and passed as strings to avoid 64-bit integer precision issues.
 */
export type TelegramId = string;

export type NodeEnv = 'development' | 'test' | 'production';

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';

export interface LifecycleService {
  readonly name: string;
  start(): Promise<void>;
  stop(): Promise<void>;
}
