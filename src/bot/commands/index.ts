import type { MiddlewareFn, Telegraf } from 'telegraf';
import type { AdminHandlers } from '../handlers/admin.handler.js';
import type { MenuHandlers } from '../handlers/menu.handler.js';
import type { BotContext } from '../types.js';

export const BOT_COMMANDS = [
  { command: 'start', description: 'Initialize your account and open the main menu' },
  { command: 'menu', description: 'Open the interactive configuration menu' },
  { command: 'account', description: 'View My Account, access status, and lifetime access' },
  { command: 'credits', description: 'View your credit balance and buy additional credits' },
  { command: 'invoices', description: 'View your invoices and reopen unpaid payment links' },
  { command: 'payments', description: 'View your completed payment history' },
  { command: 'source', description: 'View or manage your source channel' },
  { command: 'destinations', description: 'View your destination channels' },
  { command: 'status', description: 'View distribution status and summary' },
  { command: 'stats', description: 'View your distribution statistics and report' },
  { command: 'history', description: 'View paginated delivery history and details' },
  { command: 'pause', description: 'Pause active destination deliveries' },
  { command: 'resume', description: 'Resume paused destination deliveries' },
  { command: 'cancel', description: 'Cancel the current operation' },
  { command: 'help', description: 'Show available commands and instructions' },
] as const;

export const ADMIN_COMMAND_NAMES = [
  'admin',
  'admin_logout',
  'exempt_add',
  'exempt_remove',
  'exempt_list',
  'grant_credits',
  'revoke_credits',
  'user_lookup',
  'suspend_user',
  'restore_user',
] as const;

export const INITIAL_BOT_COMMANDS = BOT_COMMANDS;

export function registerCommands(
  bot: Telegraf<BotContext>,
  menuHandlers: MenuHandlers,
  requirePrivateUser: MiddlewareFn<BotContext>,
  adminHandlers?: AdminHandlers,
): void {
  bot.command('start', requirePrivateUser, (ctx) => menuHandlers.showWelcome(ctx));
  bot.command('menu', requirePrivateUser, (ctx) => menuHandlers.showMainMenu(ctx));
  bot.command('account', requirePrivateUser, (ctx) => menuHandlers.showAccount(ctx));
  bot.command('credits', requirePrivateUser, (ctx) => menuHandlers.showCreditBalance(ctx));
  bot.command('invoices', requirePrivateUser, (ctx) => menuHandlers.showInvoices(ctx));
  bot.command('payments', requirePrivateUser, (ctx) => menuHandlers.showPaymentHistory(ctx));
  bot.command('help', requirePrivateUser, (ctx) => menuHandlers.showHelp(ctx));
  bot.command('source', requirePrivateUser, (ctx) => menuHandlers.showSourceOverview(ctx));
  bot.command('destinations', requirePrivateUser, (ctx) => menuHandlers.showDestinations(ctx));
  bot.command('status', requirePrivateUser, (ctx) => menuHandlers.showStatus(ctx));
  bot.command('stats', requirePrivateUser, (ctx) => menuHandlers.showStats(ctx));
  bot.command('history', requirePrivateUser, (ctx) => menuHandlers.showHistory(ctx));
  bot.command('pause', requirePrivateUser, (ctx) => menuHandlers.startPauseFlow(ctx));
  bot.command('resume', requirePrivateUser, (ctx) => menuHandlers.startResumeFlow(ctx));
  bot.command('cancel', requirePrivateUser, (ctx) => menuHandlers.cancelActiveFlow(ctx));

  // Password-protected administrative commands (private chat only, fail-closed when adminHandlers missing).
  const denyDisabledAdmin = async (ctx: BotContext): Promise<void> => {
    await ctx.reply(
      'Administrator access is disabled because ADMIN_PASSWORD is not configured on the server.',
    );
  };

  bot.command('admin', requirePrivateUser, (ctx) =>
    adminHandlers ? adminHandlers.handleAdminCommand(ctx) : denyDisabledAdmin(ctx),
  );
  bot.command('admin_logout', requirePrivateUser, (ctx) =>
    adminHandlers ? adminHandlers.handleAdminLogout(ctx) : denyDisabledAdmin(ctx),
  );
  bot.command('exempt_add', requirePrivateUser, (ctx) =>
    adminHandlers ? adminHandlers.startExemptAdd(ctx) : denyDisabledAdmin(ctx),
  );
  bot.command('exempt_remove', requirePrivateUser, (ctx) =>
    adminHandlers ? adminHandlers.startExemptRemove(ctx) : denyDisabledAdmin(ctx),
  );
  bot.command('exempt_list', requirePrivateUser, (ctx) =>
    adminHandlers ? adminHandlers.showExemptList(ctx) : denyDisabledAdmin(ctx),
  );
  bot.command('grant_credits', requirePrivateUser, (ctx) =>
    adminHandlers ? adminHandlers.startGrantCredits(ctx) : denyDisabledAdmin(ctx),
  );
  bot.command('revoke_credits', requirePrivateUser, (ctx) =>
    adminHandlers ? adminHandlers.startRevokeCredits(ctx) : denyDisabledAdmin(ctx),
  );
  bot.command('user_lookup', requirePrivateUser, (ctx) =>
    adminHandlers ? adminHandlers.startUserLookup(ctx) : denyDisabledAdmin(ctx),
  );
  bot.command('suspend_user', requirePrivateUser, (ctx) =>
    adminHandlers ? adminHandlers.startSuspendUser(ctx) : denyDisabledAdmin(ctx),
  );
  bot.command('restore_user', requirePrivateUser, (ctx) =>
    adminHandlers ? adminHandlers.startRestoreUser(ctx) : denyDisabledAdmin(ctx),
  );
}
