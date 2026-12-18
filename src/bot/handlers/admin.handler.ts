import type { Logger } from 'pino';
import {
  parseAdminInvoiceDateRange,
  type AdminActorInput,
  type AdminAuthService,
  type AdminInvoiceManagementOptions,
  type AdminService,
  type VerifiedAdminSession,
} from '../../services/admin/index.js';
import { AdminAuthorizationError, AppError, NotFoundError } from '../../utils/errors.js';
import { sanitizeErrorForLog } from '../../utils/redact.js';
import {
  buildAdminAuditLogsMessage,
  buildAdminConfirmExemptionAddMessage,
  buildAdminConfirmExemptionRemoveMessage,
  buildAdminConfirmGrantCreditsMessage,
  buildAdminConfirmInvoiceReconcileMessage,
  buildAdminConfirmLifetimePriceMessage,
  buildAdminConfirmPaymentReviewMessage,
  buildAdminConfirmRestoreMessage,
  buildAdminConfirmRevokeCreditsMessage,
  buildAdminConfirmSuspendMessage,
  buildAdminCreditMenuMessage,
  buildAdminExemptListMessage,
  buildAdminInvoiceAuditTrailMessage,
  buildAdminInvoiceDetailMessage,
  buildAdminInvoiceManagementMessage,
  buildAdminInvoiceReconciliationResultMessage,
  buildAdminLifetimeSettingsMessage,
  buildAdminMenuMessage,
  buildAdminPackagesMessage,
  buildAdminPasswordPromptMessage,
  buildAdminPaymentsOverviewMessage,
  buildAdminPlatformStatsMessage,
  buildAdminSuspensionsMessage,
  buildAdminUserFullDetailsMessage,
  buildAdminUsersListMessage,
  buildAdminWalletInspectionMessage,
  formatAdminTargetIdentity,
} from '../admin-messages.js';
import {
  buildAdminAuditLogsKeyboard,
  buildAdminBackKeyboard,
  buildAdminCancelKeyboard,
  buildAdminConfirmKeyboard,
  buildAdminCreditMenuKeyboard,
  buildAdminExemptMenuKeyboard,
  buildAdminInvoiceDetailKeyboard,
  buildAdminInvoicesKeyboard,
  buildAdminLifetimeSettingsKeyboard,
  buildAdminMenuKeyboard,
  buildAdminPackagesKeyboard,
  buildAdminPaymentsKeyboard,
  buildAdminSuspensionsKeyboard,
  buildAdminUserDetailKeyboard,
  buildAdminUsersListKeyboard,
  buildAdminWalletKeyboard,
  buildMainMenuKeyboard,
} from '../keyboards/index.js';
import type { SessionStore } from '../session/session.store.js';
import {
  buildSessionMetadata,
  type AdminTargetSummary,
  type ConversationSession,
} from '../session/session.types.js';
import type { BotContext } from '../types.js';
import type {
  AdminMenuAction,
  AdminPackageCallbackAction,
  AdminUserCallbackAction,
  ParsedCallbackAction,
} from '../validation/input.schemas.js';

const LOGIN_PROMPT_TTL_SECONDS = 180; // 3 minutes to enter password
const MAX_GRANT_CREDITS = 10_000_000;
const COMMAND_WITH_ARGS_PATTERN = /^\/[A-Za-z0-9_]+(?:@[A-Za-z0-9_]+)?\s+([\s\S]+)$/;

export interface CreateAdminHandlersDeps {
  readonly adminAuthService: AdminAuthService;
  readonly adminService: AdminService;
  readonly sessionStore: SessionStore;
  readonly logger: Logger;
}

export interface AdminHandlers {
  handleAdminCommand(ctx: BotContext): Promise<void>;
  handlePasswordSubmission(ctx: BotContext, rawPassword: string): Promise<void>;
  handleAdminLogout(ctx: BotContext): Promise<void>;
  showAdminMenu(ctx: BotContext): Promise<void>;
  startUserLookup(ctx: BotContext): Promise<void>;
  startExemptAdd(ctx: BotContext): Promise<void>;
  startExemptRemove(ctx: BotContext): Promise<void>;
  showExemptList(ctx: BotContext): Promise<void>;
  startGrantCredits(ctx: BotContext): Promise<void>;
  startRevokeCredits(ctx: BotContext): Promise<void>;
  startSuspendUser(ctx: BotContext): Promise<void>;
  startRestoreUser(ctx: BotContext): Promise<void>;
  handleAdminCallback(
    ctx: BotContext,
    parsed: Extract<
      ParsedCallbackAction,
      {
        readonly type:
          | 'admin_menu'
          | 'admin_user'
          | 'admin_wallet_page'
          | 'admin_package'
          | 'admin_audit_page'
          | 'admin_payments'
          | 'admin_invoices_list'
          | 'admin_invoices_user'
          | 'admin_invoices_date'
          | 'admin_invoice_detail'
          | 'admin_invoice_reverify'
          | 'admin_invoice_reconcile'
          | 'admin_invoice_audit'
          | 'admin_confirm'
          | 'admin_cancel';
      }
    >,
  ): Promise<void>;
  handleAdminConversationMessage(
    ctx: BotContext,
    session: ConversationSession,
    text: string,
  ): Promise<boolean>;
}

function getRawMessageText(ctx: BotContext): string {
  const message = ctx.message;
  if (message && 'text' in message && typeof message.text === 'string') {
    return message.text;
  }
  return '';
}

function extractCommandArgument(ctx: BotContext): string | null {
  const raw = getRawMessageText(ctx).trim();
  const match = COMMAND_WITH_ARGS_PATTERN.exec(raw);
  const arg = match?.[1]?.trim();
  return arg && arg.length > 0 ? arg : null;
}

function buildActorFromCtx(ctx: BotContext, sessionId?: string): AdminActorInput {
  const telegramUserId = ctx.from?.id !== undefined ? String(ctx.from.id) : '';
  return {
    telegramUserId,
    chatType: ctx.chat?.type,
    ...(sessionId !== undefined ? { sessionId } : {}),
  };
}

function getOwnerUserId(ctx: BotContext): string {
  return ctx.state.appUser?.id ?? (ctx.from?.id !== undefined ? `tg_${ctx.from.id}` : '');
}

async function tryDeleteMessage(ctx: BotContext): Promise<void> {
  try {
    await ctx.deleteMessage();
  } catch {
    // Best-effort cleanup (some Telegram clients or mock contexts cannot delete user messages).
  }
}

function parsePositiveIntegerAmount(raw: string, maxValue: number): number | null {
  const cleaned = raw.trim().replace(/,/g, '');
  if (!/^\d{1,10}$/.test(cleaned)) {
    return null;
  }
  const value = Number.parseInt(cleaned, 10);
  if (!Number.isSafeInteger(value) || value <= 0 || value > maxValue) {
    return null;
  }
  return value;
}

function parseUsdPriceToCents(raw: string): number | null {
  const cleaned = raw.trim().replace(/^\$/, '').replace(/,/g, '');
  if (!/^\d{1,7}(?:\.\d{1,2})?$/.test(cleaned)) {
    return null;
  }
  const numeric = Number.parseFloat(cleaned);
  if (!Number.isFinite(numeric) || numeric < 1 || numeric > 1_000_000) {
    return null;
  }
  return Math.round(numeric * 100);
}

function parseOptionalExpiryInput(
  raw: string,
): { readonly ok: true; readonly expiresAtIso: string | null } | { readonly ok: false } {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'none' || trimmed === 'no' || trimmed === 'never' || trimmed === '0') {
    return { ok: true, expiresAtIso: null };
  }

  const daysMatch = /^(\d{1,4})d?$/.exec(trimmed);
  if (daysMatch?.[1]) {
    const days = Number.parseInt(daysMatch[1], 10);
    if (days >= 1 && days <= 3_650) {
      return {
        ok: true,
        expiresAtIso: new Date(Date.now() + days * 24 * 60 * 60 * 1_000).toISOString(),
      };
    }
    return { ok: false };
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const parsedDate = new Date(`${trimmed}T23:59:59.000Z`);
    if (!Number.isNaN(parsedDate.getTime()) && parsedDate.getTime() > Date.now()) {
      return { ok: true, expiresAtIso: parsedDate.toISOString() };
    }
    return { ok: false };
  }

  return { ok: false };
}

function isAdminConversationStep(step: ConversationSession['step']): boolean {
  return step.startsWith('admin_') && step !== 'admin_login:awaiting_password';
}

/**
 * Password-protected Telegram administrator interface handlers.
 *
 * Every protected command, menu section, callback, multi-step flow, and confirmation
 * enforces `adminAuthService.assertAuthorized(...)` before accessing or mutating any data.
 * There are zero unauthenticated fallbacks, hidden bypasses, or password-change commands.
 */
export function createAdminHandlers(deps: CreateAdminHandlersDeps): AdminHandlers {
  const { adminAuthService, adminService, sessionStore, logger } = deps;

  const runProtected = async (
    ctx: BotContext,
    actionLabel: string,
    handler: (session: VerifiedAdminSession, actor: AdminActorInput) => Promise<void>,
    expectedSessionId?: string,
  ): Promise<void> => {
    const actor = buildActorFromCtx(ctx, expectedSessionId);
    try {
      const verified = await adminAuthService.assertAuthorized(actor);
      await handler(verified, {
        telegramUserId: verified.telegramUserId,
        chatType: 'private',
        sessionId: verified.sessionId,
      });
    } catch (error) {
      if (error instanceof AdminAuthorizationError) {
        if (actor.telegramUserId) {
          await sessionStore.clear(actor.telegramUserId).catch(() => undefined);
        }
        await ctx.reply(error.message);
        return;
      }

      if (error instanceof NotFoundError || error instanceof AppError) {
        await ctx.reply(error.message, buildAdminBackKeyboard());
        return;
      }

      logger.error(
        {
          component: 'admin-handler',
          action: actionLabel,
          telegramUserId: actor.telegramUserId || 'unknown',
          err: sanitizeErrorForLog(error),
        },
        'Administrator action failed unexpectedly',
      );
      await ctx.reply(
        'An unexpected error occurred while executing the administrative action.',
        buildAdminBackKeyboard(),
      );
    }
  };

  const renderAdminMenu = async (ctx: BotContext, session: VerifiedAdminSession): Promise<void> => {
    await sessionStore.clear(session.telegramUserId);
    await ctx.reply(
      buildAdminMenuMessage(session, adminAuthService.getConfigSummary()),
      buildAdminMenuKeyboard(),
    );
  };

  const renderUserDossier = async (
    ctx: BotContext,
    actor: AdminActorInput,
    targetUserId: string,
  ): Promise<void> => {
    const details = await adminService.getUserFullDetails(actor, targetUserId);
    await ctx.reply(
      buildAdminUserFullDetailsMessage(details),
      buildAdminUserDetailKeyboard(details),
    );
  };

  const renderWallet = async (
    ctx: BotContext,
    actor: AdminActorInput,
    targetUserId: string,
    page = 1,
  ): Promise<void> => {
    const wallet = await adminService.inspectUserWallet(actor, targetUserId, page, 8);
    await ctx.reply(buildAdminWalletInspectionMessage(wallet), buildAdminWalletKeyboard(wallet));
  };

  const renderPackages = async (ctx: BotContext, actor: AdminActorInput): Promise<void> => {
    const { billingConfig, packages } = await adminService.getPricingAndPackages(actor);
    await ctx.reply(
      buildAdminPackagesMessage(billingConfig, packages),
      buildAdminPackagesKeyboard(packages),
    );
  };

  const renderAuditLogs = async (
    ctx: BotContext,
    actor: AdminActorInput,
    page = 1,
  ): Promise<void> => {
    const logs = await adminService.listAuditLogs(actor, { page, pageSize: 8 });
    await ctx.reply(buildAdminAuditLogsMessage(logs), buildAdminAuditLogsKeyboard(logs));
  };

  const renderInvoicesOverview = async (
    ctx: BotContext,
    actor: AdminActorInput,
    options?: AdminInvoiceManagementOptions,
  ): Promise<void> => {
    const view = await adminService.getInvoiceManagementOverview(actor, {
      page: 1,
      pageSize: 6,
      ...options,
    });
    await ctx.reply(buildAdminInvoiceManagementMessage(view), buildAdminInvoicesKeyboard(view));
  };

  const renderInvoiceDetail = async (
    ctx: BotContext,
    actor: AdminActorInput,
    invoiceIdOrOrderNumber: string,
  ): Promise<void> => {
    const detail = await adminService.getInvoiceDetails(actor, invoiceIdOrOrderNumber);
    await ctx.reply(
      buildAdminInvoiceDetailMessage(detail),
      buildAdminInvoiceDetailKeyboard(detail),
    );
  };

  const startTargetPrompt = async (
    ctx: BotContext,
    session: VerifiedAdminSession,
    step:
      | 'admin_user_lookup:awaiting_target'
      | 'admin_wallet_lookup:awaiting_target'
      | 'admin_exempt_add:awaiting_target'
      | 'admin_exempt_remove:awaiting_target'
      | 'admin_grant_credits:awaiting_target'
      | 'admin_revoke_credits:awaiting_target'
      | 'admin_suspend:awaiting_target'
      | 'admin_restore:awaiting_target'
      | 'admin_payment_search:awaiting_target',
    promptTitle: string,
  ): Promise<void> => {
    const meta = buildSessionMetadata(getOwnerUserId(ctx), session.telegramUserId);
    await sessionStore.set(session.telegramUserId, {
      ...meta,
      adminSessionId: session.sessionId,
      step,
    });
    await ctx.reply(
      `${promptTitle}\n\nEnter the target user's numeric Telegram user ID (e.g. 123456789) or @username (e.g. @alice).\nIf a username cannot be reliably resolved, provide the numeric Telegram user ID instead.`,
      buildAdminCancelKeyboard(),
    );
  };

  const beginFlowWithResolvedTarget = async (
    ctx: BotContext,
    session: VerifiedAdminSession,
    actor: AdminActorInput,
    flowKind:
      | 'user_lookup'
      | 'wallet_lookup'
      | 'exempt_add'
      | 'exempt_remove'
      | 'grant_credits'
      | 'revoke_credits'
      | 'suspend'
      | 'restore'
      | 'clear_review',
    target: AdminTargetSummary,
  ): Promise<void> => {
    const ownerUserId = getOwnerUserId(ctx);
    const meta = buildSessionMetadata(ownerUserId, session.telegramUserId);

    if (flowKind === 'user_lookup') {
      await sessionStore.clear(session.telegramUserId);
      await renderUserDossier(ctx, actor, target.userId);
      return;
    }

    if (flowKind === 'wallet_lookup') {
      await sessionStore.clear(session.telegramUserId);
      await renderWallet(ctx, actor, target.userId, 1);
      return;
    }

    const details = await adminService.getUserFullDetails(actor, target.userId);
    const header = `Target Account: ${formatAdminTargetIdentity(target)}\nCurrent Access State: ${details.entitlement.accessState}\nAvailable Credits: ${details.entitlement.availableCreditBalance.toLocaleString('en-US')} (Admin Complimentary: ${details.entitlement.adminComplimentaryCreditBalance.toLocaleString('en-US')})`;

    if (flowKind === 'exempt_add') {
      await sessionStore.set(session.telegramUserId, {
        ...meta,
        adminSessionId: session.sessionId,
        step: 'admin_exempt_add:awaiting_reason',
        target,
      });
      await ctx.reply(
        `Add Exemption\n\n${header}\n\nEnter the reason for granting full complimentary exemption:`,
        buildAdminCancelKeyboard(),
      );
      return;
    }

    if (flowKind === 'exempt_remove') {
      await sessionStore.set(session.telegramUserId, {
        ...meta,
        adminSessionId: session.sessionId,
        step: 'admin_exempt_remove:awaiting_reason',
        target,
      });
      await ctx.reply(
        `Remove Exemption\n\n${header}\n\nEnter the reason for removing exemption (all payments, credits, and history will be preserved):`,
        buildAdminCancelKeyboard(),
      );
      return;
    }

    if (flowKind === 'grant_credits') {
      await sessionStore.set(session.telegramUserId, {
        ...meta,
        adminSessionId: session.sessionId,
        step: 'admin_grant_credits:awaiting_amount',
        target,
      });
      await ctx.reply(
        `Grant Administrative Credits\n\n${header}\n\nEnter the positive whole number of credits to grant (e.g. 1000):`,
        buildAdminCancelKeyboard(),
      );
      return;
    }

    if (flowKind === 'revoke_credits') {
      await sessionStore.set(session.telegramUserId, {
        ...meta,
        adminSessionId: session.sessionId,
        step: 'admin_revoke_credits:awaiting_amount',
        target,
      });
      await ctx.reply(
        `Revoke Administrative Credits\n\n${header}\n\nEnter the positive whole number of administrative complimentary credits to revoke:`,
        buildAdminCancelKeyboard(),
      );
      return;
    }

    if (flowKind === 'suspend') {
      await sessionStore.set(session.telegramUserId, {
        ...meta,
        adminSessionId: session.sessionId,
        step: 'admin_suspend:awaiting_reason',
        target,
      });
      await ctx.reply(
        `Suspend User Account\n\n${header}\n\nEnter the reason for suspending this account (suspension overrides lifetime access and exemptions):`,
        buildAdminCancelKeyboard(),
      );
      return;
    }

    if (flowKind === 'restore') {
      await sessionStore.set(session.telegramUserId, {
        ...meta,
        adminSessionId: session.sessionId,
        step: 'admin_restore:awaiting_reason',
        target,
      });
      await ctx.reply(
        `Restore Suspended User\n\n${header}\n\nEnter the reason for restoring this account:`,
        buildAdminCancelKeyboard(),
      );
      return;
    }

    // clear_review
    await sessionStore.set(session.telegramUserId, {
      ...meta,
      adminSessionId: session.sessionId,
      step: 'admin_payment_review:awaiting_note',
      target,
    });
    await ctx.reply(
      `Resolve Payment Review Flag\n\n${header}\nReview Reason: ${details.entitlement.reviewReason ?? 'Flagged'}\n\nEnter your payment review resolution note:`,
      buildAdminCancelKeyboard(),
    );
  };

  const handleMenuSelection = async (
    ctx: BotContext,
    session: VerifiedAdminSession,
    actor: AdminActorInput,
    action: AdminMenuAction,
  ): Promise<void> => {
    switch (action) {
      case 'home': {
        await renderAdminMenu(ctx, session);
        return;
      }
      case 'users': {
        await sessionStore.clear(session.telegramUserId);
        const users = await adminService.searchUsers(actor, undefined, 10);
        await ctx.reply(buildAdminUsersListMessage(users), buildAdminUsersListKeyboard(users));
        return;
      }
      case 'user_lookup': {
        await startTargetPrompt(ctx, session, 'admin_user_lookup:awaiting_target', 'User Lookup');
        return;
      }
      case 'exempt': {
        await sessionStore.clear(session.telegramUserId);
        const exemptUsers = await adminService.listExemptUsers(actor, 20);
        await ctx.reply(
          buildAdminExemptListMessage(exemptUsers),
          buildAdminExemptMenuKeyboard(exemptUsers),
        );
        return;
      }
      case 'exempt_add': {
        await startTargetPrompt(ctx, session, 'admin_exempt_add:awaiting_target', 'Add Exemption');
        return;
      }
      case 'exempt_rem': {
        await startTargetPrompt(
          ctx,
          session,
          'admin_exempt_remove:awaiting_target',
          'Remove Exemption',
        );
        return;
      }
      case 'credits': {
        await sessionStore.clear(session.telegramUserId);
        await ctx.reply(buildAdminCreditMenuMessage(), buildAdminCreditMenuKeyboard());
        return;
      }
      case 'grant_cr': {
        await startTargetPrompt(
          ctx,
          session,
          'admin_grant_credits:awaiting_target',
          'Grant Administrative Credits',
        );
        return;
      }
      case 'revoke_cr': {
        await startTargetPrompt(
          ctx,
          session,
          'admin_revoke_credits:awaiting_target',
          'Revoke Administrative Credits',
        );
        return;
      }
      case 'wallet_chk': {
        await startTargetPrompt(
          ctx,
          session,
          'admin_wallet_lookup:awaiting_target',
          'Inspect User Credit Wallet',
        );
        return;
      }
      case 'lifetime': {
        await sessionStore.clear(session.telegramUserId);
        const { billingConfig } = await adminService.getPricingAndPackages(actor);
        await ctx.reply(
          buildAdminLifetimeSettingsMessage(billingConfig),
          buildAdminLifetimeSettingsKeyboard(),
        );
        return;
      }
      case 'set_price': {
        const meta = buildSessionMetadata(getOwnerUserId(ctx), session.telegramUserId);
        await sessionStore.set(session.telegramUserId, {
          ...meta,
          adminSessionId: session.sessionId,
          step: 'admin_lifetime_price:awaiting_price',
        });
        await ctx.reply(
          'Update Lifetime Access Price\n\nEnter the new one-time lifetime access price in USD (for example: 500 or 650.00).\nNote: Existing completed payments are preserved untouched.',
          buildAdminCancelKeyboard(),
        );
        return;
      }
      case 'packages': {
        await sessionStore.clear(session.telegramUserId);
        await renderPackages(ctx, actor);
        return;
      }
      case 'payments': {
        await sessionStore.clear(session.telegramUserId);
        const overview = await adminService.listPaymentsOverview(actor, {
          filter: 'all',
          page: 1,
          pageSize: 8,
        });
        await ctx.reply(
          buildAdminPaymentsOverviewMessage(overview),
          buildAdminPaymentsKeyboard(overview),
        );
        return;
      }
      case 'pay_search': {
        await startTargetPrompt(
          ctx,
          session,
          'admin_payment_search:awaiting_target',
          'Search Payments by User',
        );
        return;
      }
      case 'invoices': {
        await sessionStore.clear(session.telegramUserId);
        await renderInvoicesOverview(ctx, actor, {
          statusFilter: 'all',
          invoiceType: 'all',
          datePreset: 'all',
          page: 1,
        });
        return;
      }
      case 'inv_search_id': {
        const meta = buildSessionMetadata(getOwnerUserId(ctx), session.telegramUserId);
        await sessionStore.set(session.telegramUserId, {
          ...meta,
          adminSessionId: session.sessionId,
          step: 'admin_invoice_search_id:awaiting_query',
        });
        await ctx.reply(
          'Search Invoices by ID\n\nEnter an internal invoice ID / order number (e.g. ord_cr_... or ord_lt_...), database record ID, Heleket payment UUID, or transaction hash:',
          buildAdminCancelKeyboard(),
        );
        return;
      }
      case 'inv_search_user': {
        const meta = buildSessionMetadata(getOwnerUserId(ctx), session.telegramUserId);
        await sessionStore.set(session.telegramUserId, {
          ...meta,
          adminSessionId: session.sessionId,
          step: 'admin_invoice_search_user:awaiting_target',
        });
        await ctx.reply(
          'Search Invoices by Telegram User ID\n\nEnter the numeric Telegram user ID (e.g. 123456789) or @username:',
          buildAdminCancelKeyboard(),
        );
        return;
      }
      case 'inv_search_date': {
        const meta = buildSessionMetadata(getOwnerUserId(ctx), session.telegramUserId);
        await sessionStore.set(session.telegramUserId, {
          ...meta,
          adminSessionId: session.sessionId,
          step: 'admin_invoice_filter_date:awaiting_range',
        });
        await ctx.reply(
          'Filter Invoices by UTC Date\n\nEnter a single UTC date (YYYY-MM-DD, e.g. 2026-11-27) or a date range (YYYY-MM-DD..YYYY-MM-DD, e.g. 2026-11-01..2026-11-27):',
          buildAdminCancelKeyboard(),
        );
        return;
      }
      case 'suspensions': {
        await sessionStore.clear(session.telegramUserId);
        const suspended = await adminService.listSuspendedUsers(actor, 20);
        await ctx.reply(
          buildAdminSuspensionsMessage(suspended),
          buildAdminSuspensionsKeyboard(suspended),
        );
        return;
      }
      case 'suspend': {
        await startTargetPrompt(
          ctx,
          session,
          'admin_suspend:awaiting_target',
          'Suspend User Account',
        );
        return;
      }
      case 'restore': {
        await startTargetPrompt(
          ctx,
          session,
          'admin_restore:awaiting_target',
          'Restore Suspended Account',
        );
        return;
      }
      case 'stats': {
        await sessionStore.clear(session.telegramUserId);
        const stats = await adminService.getPlatformStatistics(actor);
        await ctx.reply(buildAdminPlatformStatsMessage(stats), buildAdminBackKeyboard());
        return;
      }
      case 'audit': {
        await sessionStore.clear(session.telegramUserId);
        await renderAuditLogs(ctx, actor, 1);
        return;
      }
      case 'logout': {
        await sessionStore.clear(session.telegramUserId);
        await adminAuthService.logout({
          telegramUserId: session.telegramUserId,
          chatType: 'private',
        });
        await ctx.reply(
          'You have been logged out of the administrator panel. Your admin session has been destroyed.',
          buildMainMenuKeyboard(),
        );
        return;
      }
    }
  };

  const handleUserActionCallback = async (
    ctx: BotContext,
    session: VerifiedAdminSession,
    actor: AdminActorInput,
    action: AdminUserCallbackAction,
    targetUserId: string,
  ): Promise<void> => {
    if (action === 'view') {
      await sessionStore.clear(session.telegramUserId);
      await renderUserDossier(ctx, actor, targetUserId);
      return;
    }

    if (action === 'wallet') {
      await sessionStore.clear(session.telegramUserId);
      await renderWallet(ctx, actor, targetUserId, 1);
      return;
    }

    const details = await adminService.getUserFullDetails(actor, targetUserId);
    const target: AdminTargetSummary = {
      userId: details.user.id,
      telegramUserId: details.user.telegramUserId,
      username: details.user.username,
      firstName: details.user.firstName,
    };

    await beginFlowWithResolvedTarget(ctx, session, actor, action, target);
  };

  const handlePackageActionCallback = async (
    ctx: BotContext,
    actor: AdminActorInput,
    action: AdminPackageCallbackAction,
    packCode: string,
  ): Promise<void> => {
    if (action === 'activate' || action === 'deactivate') {
      await adminService.setCreditPackageActive(actor, {
        code: packCode,
        isActive: action === 'activate',
      });
      await renderPackages(ctx, actor);
      return;
    }

    const { packages } = await adminService.getPricingAndPackages(actor);
    const index = packages.findIndex((pkg) => pkg.id === packCode);
    if (index < 0) {
      throw new NotFoundError(`Credit package ${packCode} not found`, 'CREDIT_PACKAGE_NOT_FOUND');
    }

    const neighborIndex = action === 'move_up' ? index - 1 : index + 1;
    const currentPkg = packages[index];
    const neighborPkg = packages[neighborIndex];
    if (!currentPkg || !neighborPkg) {
      await renderPackages(ctx, actor);
      return;
    }

    const currentOrder = currentPkg.displayOrder;
    const neighborOrder =
      neighborPkg.displayOrder === currentOrder
        ? action === 'move_up'
          ? Math.max(0, currentOrder - 1)
          : currentOrder + 1
        : neighborPkg.displayOrder;

    await adminService.setCreditPackageDisplayOrder(actor, {
      code: currentPkg.id,
      displayOrder: neighborOrder,
      reason: `Reordered ${currentPkg.id} ${action === 'move_up' ? 'up' : 'down'}`,
    });
    await adminService.setCreditPackageDisplayOrder(actor, {
      code: neighborPkg.id,
      displayOrder: currentOrder,
      reason: `Swapped display order with ${currentPkg.id}`,
    });

    await renderPackages(ctx, actor);
  };

  const executeConfirmedAdminFlow = async (
    ctx: BotContext,
    session: VerifiedAdminSession,
    actor: AdminActorInput,
    flow: ConversationSession,
  ): Promise<void> => {
    if (flow.step === 'admin_exempt_add:awaiting_confirmation') {
      const result = await adminService.addExemption(actor, {
        targetUserId: flow.target.userId,
        reason: flow.reason,
      });
      await ctx.reply(
        `Exemption Granted\n\nUser: ${formatAdminTargetIdentity(result.user)}\nPrevious State: ${result.before.accessState}\nNew State: ${result.after.accessState}\nReason: ${flow.reason}`,
        buildAdminBackKeyboard(),
      );
      return;
    }

    if (flow.step === 'admin_exempt_remove:awaiting_confirmation') {
      const result = await adminService.removeExemption(actor, {
        targetUserId: flow.target.userId,
        reason: flow.reason,
      });
      await ctx.reply(
        `Exemption Removed\n\nUser: ${formatAdminTargetIdentity(result.user)}\nPrevious State: ${result.before.accessState}\nNew State: ${result.after.accessState}\nPreserved Available Credits: ${result.after.availableCreditBalance.toLocaleString('en-US')}\nReason: ${flow.reason}`,
        buildAdminBackKeyboard(),
      );
      return;
    }

    if (flow.step === 'admin_grant_credits:awaiting_confirmation') {
      const result = await adminService.grantCredits(actor, {
        targetUserId: flow.target.userId,
        credits: flow.credits,
        reason: flow.reason,
        expiresAt: flow.expiresAtIso ? new Date(flow.expiresAtIso) : null,
      });
      await ctx.reply(
        `Administrative Credits Granted\n\nUser: ${formatAdminTargetIdentity(flow.target)}\nGranted: +${flow.credits.toLocaleString('en-US')} credits\nNew Available Balance: ${result.snapshot.availableCreditBalance.toLocaleString('en-US')} credits\nReason: ${flow.reason}`,
        buildAdminBackKeyboard(),
      );
      return;
    }

    if (flow.step === 'admin_revoke_credits:awaiting_confirmation') {
      const result = await adminService.revokeCredits(actor, {
        targetUserId: flow.target.userId,
        credits: flow.credits,
        reason: flow.reason,
      });
      await ctx.reply(
        `Administrative Credits Revoked\n\nUser: ${formatAdminTargetIdentity(flow.target)}\nRevoked: -${result.revokedCredits.toLocaleString('en-US')} credits\nNew Available Balance: ${result.snapshot.availableCreditBalance.toLocaleString('en-US')} credits\nReason: ${flow.reason}`,
        buildAdminBackKeyboard(),
      );
      return;
    }

    if (flow.step === 'admin_suspend:awaiting_confirmation') {
      const result = await adminService.suspendUser(actor, {
        targetUserId: flow.target.userId,
        reason: flow.reason,
      });
      await ctx.reply(
        `Account Suspended\n\nUser: ${formatAdminTargetIdentity(result.user)}\nPrevious State: ${result.before.accessState}\nNew State: ${result.after.accessState}\nReason: ${flow.reason}`,
        buildAdminBackKeyboard(),
      );
      return;
    }

    if (flow.step === 'admin_restore:awaiting_confirmation') {
      const result = await adminService.restoreUser(actor, {
        targetUserId: flow.target.userId,
        reason: flow.reason,
      });
      await ctx.reply(
        `Account Restored\n\nUser: ${formatAdminTargetIdentity(result.user)}\nPrevious State: ${result.before.accessState}\nRestored State: ${result.after.accessState}\nReason: ${flow.reason}`,
        buildAdminBackKeyboard(),
      );
      return;
    }

    if (flow.step === 'admin_lifetime_price:awaiting_confirmation') {
      const result = await adminService.updateLifetimePrice(actor, {
        lifetimePriceCents: flow.newPriceCents,
        reason: flow.reason,
        ownerConfirmed: true,
      });
      await ctx.reply(
        `Lifetime Access Price Updated\n\nPrevious Price: $${(result.before.lifetimePriceCents / 100).toFixed(2)}\nNew Price: $${(result.after.lifetimePriceCents / 100).toFixed(2)}\nReason: ${flow.reason}\n\nHistorical completed payments remain unchanged.`,
        buildAdminBackKeyboard(),
      );
      return;
    }

    if (flow.step === 'admin_payment_review:awaiting_confirmation') {
      const result = await adminService.clearPaymentReviewFlag(actor, {
        targetUserId: flow.target.userId,
        resolutionNote: flow.resolutionNote,
      });
      await ctx.reply(
        `Payment Review Flag Resolved\n\nUser: ${formatAdminTargetIdentity(result.user)}\nResolution Note: ${flow.resolutionNote}`,
        buildAdminBackKeyboard(),
      );
      return;
    }

    if (flow.step === 'admin_invoice_reconcile:awaiting_confirmation') {
      const result = await adminService.reconcileInvoiceExceptionally(actor, {
        invoiceId: flow.invoiceId,
        reason: flow.reason,
        expectedProviderInvoiceId: flow.providerInvoiceId,
        confirmed: true,
      });
      await ctx.reply(
        buildAdminInvoiceReconciliationResultMessage(result, 'manual_reconcile'),
        buildAdminInvoiceDetailKeyboard(result.after),
      );
      return;
    }

    await renderAdminMenu(ctx, session);
  };

  const handleShortcutWithOptionalTarget = async (
    ctx: BotContext,
    actionLabel: string,
    flowKind:
      | 'user_lookup'
      | 'exempt_add'
      | 'exempt_remove'
      | 'grant_credits'
      | 'revoke_credits'
      | 'suspend'
      | 'restore',
    promptStep:
      | 'admin_user_lookup:awaiting_target'
      | 'admin_exempt_add:awaiting_target'
      | 'admin_exempt_remove:awaiting_target'
      | 'admin_grant_credits:awaiting_target'
      | 'admin_revoke_credits:awaiting_target'
      | 'admin_suspend:awaiting_target'
      | 'admin_restore:awaiting_target'
      | 'admin_payment_search:awaiting_target',
    promptTitle: string,
  ): Promise<void> => {
    await runProtected(ctx, actionLabel, async (session, actor) => {
      const arg = extractCommandArgument(ctx);
      if (!arg) {
        await startTargetPrompt(ctx, session, promptStep, promptTitle);
        return;
      }

      const resolved = await adminService.resolveTargetUser(actor, arg);
      if (!resolved.ok) {
        await ctx.reply(resolved.userMessage, buildAdminCancelKeyboard());
        await startTargetPrompt(ctx, session, promptStep, promptTitle);
        return;
      }

      const target: AdminTargetSummary = {
        userId: resolved.target.user.id,
        telegramUserId: resolved.target.user.telegramUserId,
        username: resolved.target.user.username,
        firstName: resolved.target.user.firstName,
      };
      await beginFlowWithResolvedTarget(ctx, session, actor, flowKind, target);
    });
  };

  return {
    async handleAdminCommand(ctx: BotContext): Promise<void> {
      const actor = buildActorFromCtx(ctx);
      if (actor.chatType !== 'private') {
        await ctx.reply(
          'Administrator login and commands are strictly restricted to private chats. Never enter passwords in groups or channels.',
        );
        return;
      }

      // Security rule: NEVER accept passwords as command arguments (e.g. "/admin mypassword").
      const rawArg = extractCommandArgument(ctx);
      if (rawArg !== null) {
        await tryDeleteMessage(ctx);
        await ctx.reply(
          'Security warning: Never pass passwords or arguments directly to /admin. Your message has been deleted.\n\nSend /admin by itself in this private chat to start password authentication.',
        );
        return;
      }

      if (!adminAuthService.isConfigured()) {
        await ctx.reply(
          'Administrator access is disabled because ADMIN_PASSWORD is not securely configured on the server.',
        );
        return;
      }

      const active = await adminAuthService.isSessionActive(actor);
      if (active) {
        await runProtected(ctx, 'admin:menu', async (session) => {
          await renderAdminMenu(ctx, session);
        });
        return;
      }

      const ownerUserId = getOwnerUserId(ctx);
      if (!ownerUserId || !actor.telegramUserId) {
        await ctx.reply('Unable to verify your Telegram identity.');
        return;
      }

      const meta = buildSessionMetadata(
        ownerUserId,
        actor.telegramUserId,
        LOGIN_PROMPT_TTL_SECONDS,
      );
      await sessionStore.set(actor.telegramUserId, {
        ...meta,
        step: 'admin_login:awaiting_password',
      });

      await ctx.reply(buildAdminPasswordPromptMessage(adminAuthService.getConfigSummary()));
    },

    async handlePasswordSubmission(ctx: BotContext, rawPassword: string): Promise<void> {
      // Immediately attempt to delete the user's password message from Telegram chat history.
      await tryDeleteMessage(ctx);

      const actor = buildActorFromCtx(ctx);
      if (actor.chatType !== 'private') {
        await ctx.reply(
          'Administrator login is strictly restricted to private chats. Never enter passwords in groups or channels.',
        );
        return;
      }

      const result = await adminAuthService.authenticate({
        telegramUserId: actor.telegramUserId,
        chatType: actor.chatType,
        password: rawPassword,
      });

      if (result.ok) {
        await sessionStore.clear(result.session.telegramUserId);
        await ctx.reply(
          `Authentication successful.\n\n${buildAdminMenuMessage(
            result.session,
            adminAuthService.getConfigSummary(),
          )}`,
          buildAdminMenuKeyboard(),
        );
        return;
      }

      if (
        result.reason === 'LOCKED_OUT' ||
        result.reason === 'ADMIN_NOT_CONFIGURED' ||
        result.reason === 'USER_NOT_ALLOWED' ||
        result.reason === 'PRIVATE_CHAT_REQUIRED' ||
        result.reason === 'INVALID_ACTOR'
      ) {
        if (actor.telegramUserId) {
          await sessionStore.clear(actor.telegramUserId);
        }
        await ctx.reply(result.userMessage);
        return;
      }

      // Keep login prompt active for remaining attempts without ever echoing the entered password.
      const ownerUserId = getOwnerUserId(ctx);
      if (ownerUserId && actor.telegramUserId) {
        const meta = buildSessionMetadata(
          ownerUserId,
          actor.telegramUserId,
          LOGIN_PROMPT_TTL_SECONDS,
        );
        await sessionStore.set(actor.telegramUserId, {
          ...meta,
          step: 'admin_login:awaiting_password',
        });
      }
      await ctx.reply(
        `${result.userMessage}\n\nEnter the password again or send /cancel to abort.`,
      );
    },

    async handleAdminLogout(ctx: BotContext): Promise<void> {
      const actor = buildActorFromCtx(ctx);
      if (actor.chatType !== 'private') {
        await ctx.reply('Administrator logout can only be performed in a private chat.');
        return;
      }

      if (actor.telegramUserId) {
        await sessionStore.clear(actor.telegramUserId);
      }

      const outcome = await adminAuthService.logout({
        telegramUserId: actor.telegramUserId,
        chatType: actor.chatType,
      });

      await ctx.reply(
        outcome.loggedOut
          ? 'Administrator session terminated. You have been logged out.'
          : 'You do not have an active administrator session.',
        buildMainMenuKeyboard(),
      );
    },

    async showAdminMenu(ctx: BotContext): Promise<void> {
      await runProtected(ctx, 'admin:show_menu', async (session) => {
        await renderAdminMenu(ctx, session);
      });
    },

    async startUserLookup(ctx: BotContext): Promise<void> {
      await handleShortcutWithOptionalTarget(
        ctx,
        'admin:user_lookup',
        'user_lookup',
        'admin_user_lookup:awaiting_target',
        'User Lookup',
      );
    },

    async startExemptAdd(ctx: BotContext): Promise<void> {
      await handleShortcutWithOptionalTarget(
        ctx,
        'admin:exempt_add',
        'exempt_add',
        'admin_exempt_add:awaiting_target',
        'Add Exemption',
      );
    },

    async startExemptRemove(ctx: BotContext): Promise<void> {
      await handleShortcutWithOptionalTarget(
        ctx,
        'admin:exempt_remove',
        'exempt_remove',
        'admin_exempt_remove:awaiting_target',
        'Remove Exemption',
      );
    },

    async showExemptList(ctx: BotContext): Promise<void> {
      await runProtected(ctx, 'admin:exempt_list', async (session, actor) => {
        await sessionStore.clear(session.telegramUserId);
        const exemptUsers = await adminService.listExemptUsers(actor, 20);
        await ctx.reply(
          buildAdminExemptListMessage(exemptUsers),
          buildAdminExemptMenuKeyboard(exemptUsers),
        );
      });
    },

    async startGrantCredits(ctx: BotContext): Promise<void> {
      await handleShortcutWithOptionalTarget(
        ctx,
        'admin:grant_credits',
        'grant_credits',
        'admin_grant_credits:awaiting_target',
        'Grant Administrative Credits',
      );
    },

    async startRevokeCredits(ctx: BotContext): Promise<void> {
      await handleShortcutWithOptionalTarget(
        ctx,
        'admin:revoke_credits',
        'revoke_credits',
        'admin_revoke_credits:awaiting_target',
        'Revoke Administrative Credits',
      );
    },

    async startSuspendUser(ctx: BotContext): Promise<void> {
      await handleShortcutWithOptionalTarget(
        ctx,
        'admin:suspend_user',
        'suspend',
        'admin_suspend:awaiting_target',
        'Suspend User Account',
      );
    },

    async startRestoreUser(ctx: BotContext): Promise<void> {
      await handleShortcutWithOptionalTarget(
        ctx,
        'admin:restore_user',
        'restore',
        'admin_restore:awaiting_target',
        'Restore Suspended Account',
      );
    },

    async handleAdminCallback(ctx, parsed): Promise<void> {
      if (parsed.type === 'admin_cancel') {
        await runProtected(ctx, 'admin:cancel', async (session) => {
          await sessionStore.clear(session.telegramUserId);
          await ctx.reply('Administrative action cancelled.', buildAdminMenuKeyboard());
        });
        return;
      }

      if (parsed.type === 'admin_menu') {
        await runProtected(ctx, `admin:menu:${parsed.action}`, async (session, actor) => {
          await handleMenuSelection(ctx, session, actor, parsed.action);
        });
        return;
      }

      if (parsed.type === 'admin_user') {
        await runProtected(ctx, `admin:user:${parsed.action}`, async (session, actor) => {
          await handleUserActionCallback(ctx, session, actor, parsed.action, parsed.targetUserId);
        });
        return;
      }

      if (parsed.type === 'admin_wallet_page') {
        await runProtected(ctx, 'admin:wallet_page', async (_session, actor) => {
          await renderWallet(ctx, actor, parsed.targetUserId, parsed.page);
        });
        return;
      }

      if (parsed.type === 'admin_package') {
        await runProtected(ctx, `admin:package:${parsed.action}`, async (_session, actor) => {
          await handlePackageActionCallback(ctx, actor, parsed.action, parsed.packCode);
        });
        return;
      }

      if (parsed.type === 'admin_audit_page') {
        await runProtected(ctx, 'admin:audit_page', async (_session, actor) => {
          await renderAuditLogs(ctx, actor, parsed.page);
        });
        return;
      }

      if (parsed.type === 'admin_payments') {
        await runProtected(ctx, `admin:payments:${parsed.filter}`, async (_session, actor) => {
          const overview = await adminService.listPaymentsOverview(actor, {
            filter: parsed.filter,
            page: parsed.page,
            pageSize: 8,
          });
          await ctx.reply(
            buildAdminPaymentsOverviewMessage(overview),
            buildAdminPaymentsKeyboard(overview),
          );
        });
        return;
      }

      if (parsed.type === 'admin_invoices_list') {
        await runProtected(
          ctx,
          `admin:invoices:${parsed.statusFilter}:${parsed.invoiceType}:${parsed.datePreset}`,
          async (session, actor) => {
            await sessionStore.clear(session.telegramUserId);
            await renderInvoicesOverview(ctx, actor, {
              statusFilter: parsed.statusFilter,
              invoiceType: parsed.invoiceType,
              datePreset: parsed.datePreset,
              page: parsed.page,
            });
          },
        );
        return;
      }

      if (parsed.type === 'admin_invoices_user') {
        await runProtected(ctx, 'admin:invoices:user', async (session, actor) => {
          await sessionStore.clear(session.telegramUserId);
          await renderInvoicesOverview(ctx, actor, {
            telegramUserId: parsed.telegramUserId,
            page: parsed.page,
          });
        });
        return;
      }

      if (parsed.type === 'admin_invoices_date') {
        await runProtected(ctx, 'admin:invoices:date', async (session, actor) => {
          await sessionStore.clear(session.telegramUserId);
          const range = parseAdminInvoiceDateRange(parsed.compactRange);
          if (!range.ok) {
            await ctx.reply(range.userMessage, buildAdminBackKeyboard());
            return;
          }
          await renderInvoicesOverview(ctx, actor, {
            datePreset: 'custom',
            createdFrom: range.createdFrom,
            createdTo: range.createdTo,
            page: parsed.page,
          });
        });
        return;
      }

      if (parsed.type === 'admin_invoice_detail') {
        await runProtected(ctx, 'admin:invoice:detail', async (session, actor) => {
          await sessionStore.clear(session.telegramUserId);
          await renderInvoiceDetail(ctx, actor, parsed.invoiceId);
        });
        return;
      }

      if (parsed.type === 'admin_invoice_audit') {
        await runProtected(ctx, 'admin:invoice:audit', async (session, actor) => {
          await sessionStore.clear(session.telegramUserId);
          const detail = await adminService.getInvoiceDetails(actor, parsed.invoiceId);
          await ctx.reply(
            buildAdminInvoiceAuditTrailMessage(detail),
            buildAdminInvoiceDetailKeyboard(detail),
          );
        });
        return;
      }

      if (parsed.type === 'admin_invoice_reverify') {
        await runProtected(ctx, 'admin:invoice:reverify', async (session, actor) => {
          await sessionStore.clear(session.telegramUserId);
          const result = await adminService.reverifyInvoiceWithHeleket(actor, parsed.invoiceId);
          await ctx.reply(
            buildAdminInvoiceReconciliationResultMessage(result, 'reverify'),
            buildAdminInvoiceDetailKeyboard(result.after),
          );
        });
        return;
      }

      if (parsed.type === 'admin_invoice_reconcile') {
        await runProtected(ctx, 'admin:invoice:reconcile_start', async (session, actor) => {
          const detail = await adminService.getInvoiceDetails(actor, parsed.invoiceId);
          if (
            !detail.reconciliationEligibility.canRunExceptionalManualReconciliation ||
            !detail.heleketReference.providerInvoiceId
          ) {
            await ctx.reply(
              `Exceptional reconciliation unavailable for ${detail.orderNumber}: ${detail.reconciliationEligibility.blockReason ?? 'Not eligible.'}`,
              buildAdminInvoiceDetailKeyboard(detail),
            );
            return;
          }
          const meta = buildSessionMetadata(getOwnerUserId(ctx), session.telegramUserId);
          await sessionStore.set(session.telegramUserId, {
            ...meta,
            adminSessionId: session.sessionId,
            step: 'admin_invoice_reconcile:awaiting_reason',
            invoiceId: detail.invoiceId,
            orderNumber: detail.orderNumber,
            providerInvoiceId: detail.heleketReference.providerInvoiceId,
          });
          await ctx.reply(
            [
              'Exceptional Manual Reconciliation (Heleket-Verified)',
              '',
              `Internal Invoice ID: ${detail.orderNumber}`,
              `Current Status: ${detail.status}`,
              `Heleket Reference: ${detail.heleketReference.providerInvoiceId}`,
              '',
              'Enter the documented administrative reason for running exceptional reconciliation (minimum 8 characters, permanently recorded in the audit log):',
            ].join('\n'),
            buildAdminCancelKeyboard(),
          );
        });
        return;
      }

      // admin_confirm — verify BOTH active admin session AND that the pending flow belongs
      // to this exact user + flowId + active adminSessionId!
      const actor = buildActorFromCtx(ctx);
      const pendingFlow = actor.telegramUserId
        ? await sessionStore.get(actor.telegramUserId)
        : null;
      const expectedSessionId =
        pendingFlow && 'adminSessionId' in pendingFlow ? pendingFlow.adminSessionId : undefined;

      await runProtected(
        ctx,
        'admin:confirm',
        async (session, verifiedActor) => {
          if (
            !pendingFlow ||
            !isAdminConversationStep(pendingFlow.step) ||
            pendingFlow.ownerTelegramUserId !== session.telegramUserId ||
            pendingFlow.flowId !== parsed.flowId ||
            Date.now() >= pendingFlow.expiresAt
          ) {
            await sessionStore.clear(session.telegramUserId);
            await ctx.reply(
              'This administrative confirmation has expired or is no longer active. Please restart the action from the Admin Menu.',
              buildAdminMenuKeyboard(),
            );
            return;
          }

          await sessionStore.clear(session.telegramUserId);
          if (parsed.decision === 'no') {
            await ctx.reply('Administrative action cancelled.', buildAdminMenuKeyboard());
            return;
          }

          await executeConfirmedAdminFlow(ctx, session, verifiedActor, pendingFlow);
        },
        expectedSessionId,
      );
    },

    async handleAdminConversationMessage(
      ctx: BotContext,
      flow: ConversationSession,
      text: string,
    ): Promise<boolean> {
      if (!isAdminConversationStep(flow.step)) {
        return false;
      }

      const expectedSessionId = 'adminSessionId' in flow ? flow.adminSessionId : undefined;

      await runProtected(
        ctx,
        `admin:flow:${flow.step}`,
        async (session, actor) => {
          const ownerUserId = getOwnerUserId(ctx);

          // Target lookup steps
          if (
            flow.step === 'admin_user_lookup:awaiting_target' ||
            flow.step === 'admin_wallet_lookup:awaiting_target' ||
            flow.step === 'admin_exempt_add:awaiting_target' ||
            flow.step === 'admin_exempt_remove:awaiting_target' ||
            flow.step === 'admin_grant_credits:awaiting_target' ||
            flow.step === 'admin_revoke_credits:awaiting_target' ||
            flow.step === 'admin_suspend:awaiting_target' ||
            flow.step === 'admin_restore:awaiting_target' ||
            flow.step === 'admin_payment_search:awaiting_target'
          ) {
            const resolved = await adminService.resolveTargetUser(actor, text);
            if (!resolved.ok) {
              await ctx.reply(resolved.userMessage, buildAdminCancelKeyboard());
              return;
            }

            if (flow.step === 'admin_payment_search:awaiting_target') {
              await sessionStore.clear(session.telegramUserId);
              const overview = await adminService.listPaymentsOverview(actor, {
                filter: 'all',
                targetUserId: resolved.target.user.id,
                page: 1,
                pageSize: 10,
              });
              await ctx.reply(
                buildAdminPaymentsOverviewMessage(
                  overview,
                  formatAdminTargetIdentity(resolved.target.user),
                ),
                buildAdminPaymentsKeyboard(overview),
              );
              return;
            }

            const target: AdminTargetSummary = {
              userId: resolved.target.user.id,
              telegramUserId: resolved.target.user.telegramUserId,
              username: resolved.target.user.username,
              firstName: resolved.target.user.firstName,
            };

            const flowMap = {
              'admin_user_lookup:awaiting_target': 'user_lookup',
              'admin_wallet_lookup:awaiting_target': 'wallet_lookup',
              'admin_exempt_add:awaiting_target': 'exempt_add',
              'admin_exempt_remove:awaiting_target': 'exempt_remove',
              'admin_grant_credits:awaiting_target': 'grant_credits',
              'admin_revoke_credits:awaiting_target': 'revoke_credits',
              'admin_suspend:awaiting_target': 'suspend',
              'admin_restore:awaiting_target': 'restore',
            } as const;

            await beginFlowWithResolvedTarget(ctx, session, actor, flowMap[flow.step], target);
            return;
          }

          if (flow.step === 'admin_exempt_add:awaiting_reason') {
            const details = await adminService.getUserFullDetails(actor, flow.target.userId);
            const meta = buildSessionMetadata(
              ownerUserId,
              session.telegramUserId,
              undefined,
              flow.flowId,
            );
            await sessionStore.set(session.telegramUserId, {
              ...meta,
              adminSessionId: session.sessionId,
              step: 'admin_exempt_add:awaiting_confirmation',
              target: flow.target,
              reason: text,
            });
            await ctx.reply(
              buildAdminConfirmExemptionAddMessage(flow.target, details.entitlement, text),
              buildAdminConfirmKeyboard(meta.flowId, 'Confirm Add Exemption'),
            );
            return;
          }

          if (flow.step === 'admin_exempt_remove:awaiting_reason') {
            const details = await adminService.getUserFullDetails(actor, flow.target.userId);
            const meta = buildSessionMetadata(
              ownerUserId,
              session.telegramUserId,
              undefined,
              flow.flowId,
            );
            await sessionStore.set(session.telegramUserId, {
              ...meta,
              adminSessionId: session.sessionId,
              step: 'admin_exempt_remove:awaiting_confirmation',
              target: flow.target,
              reason: text,
            });
            await ctx.reply(
              buildAdminConfirmExemptionRemoveMessage(flow.target, details.entitlement, text),
              buildAdminConfirmKeyboard(meta.flowId, 'Confirm Remove Exemption'),
            );
            return;
          }

          if (flow.step === 'admin_grant_credits:awaiting_amount') {
            const amount = parsePositiveIntegerAmount(text, MAX_GRANT_CREDITS);
            if (amount === null) {
              await ctx.reply(
                `Invalid credit amount. Enter a positive whole integer between 1 and ${MAX_GRANT_CREDITS.toLocaleString('en-US')}.`,
                buildAdminCancelKeyboard(),
              );
              return;
            }
            const meta = buildSessionMetadata(
              ownerUserId,
              session.telegramUserId,
              undefined,
              flow.flowId,
            );
            await sessionStore.set(session.telegramUserId, {
              ...meta,
              adminSessionId: session.sessionId,
              step: 'admin_grant_credits:awaiting_expiry',
              target: flow.target,
              credits: amount,
            });
            await ctx.reply(
              `Granting +${amount.toLocaleString('en-US')} credits to ${formatAdminTargetIdentity(flow.target)}.\n\nSet an optional expiration for this administrative grant:\n• Reply "none" for no expiration\n• Or reply with days (e.g. "30d") or a future UTC date (YYYY-MM-DD):`,
              buildAdminCancelKeyboard(),
            );
            return;
          }

          if (flow.step === 'admin_grant_credits:awaiting_expiry') {
            const parsedExpiry = parseOptionalExpiryInput(text);
            if (!parsedExpiry.ok) {
              await ctx.reply(
                'Invalid expiration. Reply "none", a number of days like "30d", or a future date in YYYY-MM-DD format.',
                buildAdminCancelKeyboard(),
              );
              return;
            }
            const meta = buildSessionMetadata(
              ownerUserId,
              session.telegramUserId,
              undefined,
              flow.flowId,
            );
            await sessionStore.set(session.telegramUserId, {
              ...meta,
              adminSessionId: session.sessionId,
              step: 'admin_grant_credits:awaiting_reason',
              target: flow.target,
              credits: flow.credits,
              expiresAtIso: parsedExpiry.expiresAtIso,
            });
            await ctx.reply(
              'Enter the administrative reason for granting these credits (recorded in the audit log):',
              buildAdminCancelKeyboard(),
            );
            return;
          }

          if (flow.step === 'admin_grant_credits:awaiting_reason') {
            const details = await adminService.getUserFullDetails(actor, flow.target.userId);
            const meta = buildSessionMetadata(
              ownerUserId,
              session.telegramUserId,
              undefined,
              flow.flowId,
            );
            await sessionStore.set(session.telegramUserId, {
              ...meta,
              adminSessionId: session.sessionId,
              step: 'admin_grant_credits:awaiting_confirmation',
              target: flow.target,
              credits: flow.credits,
              expiresAtIso: flow.expiresAtIso,
              reason: text,
            });
            await ctx.reply(
              buildAdminConfirmGrantCreditsMessage(
                flow.target,
                details.entitlement,
                flow.credits,
                flow.expiresAtIso,
                text,
              ),
              buildAdminConfirmKeyboard(meta.flowId, 'Confirm Grant Credits'),
            );
            return;
          }

          if (flow.step === 'admin_revoke_credits:awaiting_amount') {
            const amount = parsePositiveIntegerAmount(text, MAX_GRANT_CREDITS);
            if (amount === null) {
              await ctx.reply(
                'Invalid revocation amount. Enter a positive whole integer of credits to revoke.',
                buildAdminCancelKeyboard(),
              );
              return;
            }
            const meta = buildSessionMetadata(
              ownerUserId,
              session.telegramUserId,
              undefined,
              flow.flowId,
            );
            await sessionStore.set(session.telegramUserId, {
              ...meta,
              adminSessionId: session.sessionId,
              step: 'admin_revoke_credits:awaiting_reason',
              target: flow.target,
              credits: amount,
            });
            await ctx.reply(
              'Enter the administrative reason for revoking these credits (recorded in the audit log):',
              buildAdminCancelKeyboard(),
            );
            return;
          }

          if (flow.step === 'admin_revoke_credits:awaiting_reason') {
            const details = await adminService.getUserFullDetails(actor, flow.target.userId);
            const meta = buildSessionMetadata(
              ownerUserId,
              session.telegramUserId,
              undefined,
              flow.flowId,
            );
            await sessionStore.set(session.telegramUserId, {
              ...meta,
              adminSessionId: session.sessionId,
              step: 'admin_revoke_credits:awaiting_confirmation',
              target: flow.target,
              credits: flow.credits,
              reason: text,
            });
            await ctx.reply(
              buildAdminConfirmRevokeCreditsMessage(
                flow.target,
                details.entitlement,
                flow.credits,
                text,
              ),
              buildAdminConfirmKeyboard(meta.flowId, 'Confirm Revoke Credits'),
            );
            return;
          }

          if (flow.step === 'admin_suspend:awaiting_reason') {
            const details = await adminService.getUserFullDetails(actor, flow.target.userId);
            const meta = buildSessionMetadata(
              ownerUserId,
              session.telegramUserId,
              undefined,
              flow.flowId,
            );
            await sessionStore.set(session.telegramUserId, {
              ...meta,
              adminSessionId: session.sessionId,
              step: 'admin_suspend:awaiting_confirmation',
              target: flow.target,
              reason: text,
            });
            await ctx.reply(
              buildAdminConfirmSuspendMessage(flow.target, details.entitlement, text),
              buildAdminConfirmKeyboard(meta.flowId, 'Confirm Suspension'),
            );
            return;
          }

          if (flow.step === 'admin_restore:awaiting_reason') {
            const details = await adminService.getUserFullDetails(actor, flow.target.userId);
            const meta = buildSessionMetadata(
              ownerUserId,
              session.telegramUserId,
              undefined,
              flow.flowId,
            );
            await sessionStore.set(session.telegramUserId, {
              ...meta,
              adminSessionId: session.sessionId,
              step: 'admin_restore:awaiting_confirmation',
              target: flow.target,
              reason: text,
            });
            await ctx.reply(
              buildAdminConfirmRestoreMessage(flow.target, details.entitlement, text),
              buildAdminConfirmKeyboard(meta.flowId, 'Confirm Restoration'),
            );
            return;
          }

          if (flow.step === 'admin_lifetime_price:awaiting_price') {
            const cents = parseUsdPriceToCents(text);
            if (cents === null) {
              await ctx.reply(
                'Invalid USD price. Enter a number between 1 and 1000000 (for example: 500 or 650.00).',
                buildAdminCancelKeyboard(),
              );
              return;
            }
            const meta = buildSessionMetadata(
              ownerUserId,
              session.telegramUserId,
              undefined,
              flow.flowId,
            );
            await sessionStore.set(session.telegramUserId, {
              ...meta,
              adminSessionId: session.sessionId,
              step: 'admin_lifetime_price:awaiting_reason',
              newPriceCents: cents,
            });
            await ctx.reply(
              `Proposed new Lifetime Access price: $${(cents / 100).toFixed(2)} USD.\n\nEnter the business reason for changing the lifetime price:`,
              buildAdminCancelKeyboard(),
            );
            return;
          }

          if (flow.step === 'admin_lifetime_price:awaiting_reason') {
            const { billingConfig } = await adminService.getPricingAndPackages(actor);
            const meta = buildSessionMetadata(
              ownerUserId,
              session.telegramUserId,
              undefined,
              flow.flowId,
            );
            await sessionStore.set(session.telegramUserId, {
              ...meta,
              adminSessionId: session.sessionId,
              step: 'admin_lifetime_price:awaiting_confirmation',
              newPriceCents: flow.newPriceCents,
              reason: text,
            });
            await ctx.reply(
              buildAdminConfirmLifetimePriceMessage(billingConfig, flow.newPriceCents, text),
              buildAdminConfirmKeyboard(meta.flowId, 'Confirm Owner Price Change'),
            );
            return;
          }

          if (flow.step === 'admin_payment_review:awaiting_note') {
            const details = await adminService.getUserFullDetails(actor, flow.target.userId);
            const meta = buildSessionMetadata(
              ownerUserId,
              session.telegramUserId,
              undefined,
              flow.flowId,
            );
            await sessionStore.set(session.telegramUserId, {
              ...meta,
              adminSessionId: session.sessionId,
              step: 'admin_payment_review:awaiting_confirmation',
              target: flow.target,
              resolutionNote: text,
            });
            await ctx.reply(
              buildAdminConfirmPaymentReviewMessage(flow.target, details.entitlement, text),
              buildAdminConfirmKeyboard(meta.flowId, 'Confirm Clear Review Flag'),
            );
            return;
          }

          if (flow.step === 'admin_invoice_search_id:awaiting_query') {
            await sessionStore.clear(session.telegramUserId);
            const view = await adminService.searchInvoicesById(actor, text, {
              page: 1,
              pageSize: 6,
            });
            await ctx.reply(
              buildAdminInvoiceManagementMessage(view),
              buildAdminInvoicesKeyboard(view),
            );
            return;
          }

          if (flow.step === 'admin_invoice_search_user:awaiting_target') {
            const trimmed = text.trim();
            let telegramUserId: string;
            if (/^\d{4,20}$/.test(trimmed)) {
              telegramUserId = trimmed;
            } else {
              const resolved = await adminService.resolveTargetUser(actor, trimmed);
              if (!resolved.ok) {
                await ctx.reply(resolved.userMessage, buildAdminCancelKeyboard());
                return;
              }
              telegramUserId = resolved.target.user.telegramUserId;
            }
            await sessionStore.clear(session.telegramUserId);
            await renderInvoicesOverview(ctx, actor, {
              telegramUserId,
              page: 1,
            });
            return;
          }

          if (flow.step === 'admin_invoice_filter_date:awaiting_range') {
            const parsedRange = parseAdminInvoiceDateRange(text);
            if (!parsedRange.ok) {
              await ctx.reply(parsedRange.userMessage, buildAdminCancelKeyboard());
              return;
            }
            await sessionStore.clear(session.telegramUserId);
            await renderInvoicesOverview(ctx, actor, {
              datePreset: 'custom',
              createdFrom: parsedRange.createdFrom,
              createdTo: parsedRange.createdTo,
              page: 1,
            });
            return;
          }

          if (flow.step === 'admin_invoice_reconcile:awaiting_reason') {
            const trimmedReason = text.trim();
            if (trimmedReason.length < 8) {
              await ctx.reply(
                'Documented reason must be at least 8 characters. Enter a clear administrative justification or tap Cancel:',
                buildAdminCancelKeyboard(),
              );
              return;
            }
            const detail = await adminService.getInvoiceDetails(actor, flow.invoiceId);
            const meta = buildSessionMetadata(
              ownerUserId,
              session.telegramUserId,
              undefined,
              flow.flowId,
            );
            await sessionStore.set(session.telegramUserId, {
              ...meta,
              adminSessionId: session.sessionId,
              step: 'admin_invoice_reconcile:awaiting_confirmation',
              invoiceId: flow.invoiceId,
              orderNumber: flow.orderNumber,
              providerInvoiceId: flow.providerInvoiceId,
              reason: trimmedReason,
            });
            await ctx.reply(
              buildAdminConfirmInvoiceReconcileMessage(detail, trimmedReason),
              buildAdminConfirmKeyboard(meta.flowId, 'Confirm Reconciliation'),
            );
            return;
          }

          // Any confirmation step requires clicking the inline Confirm / Cancel button.
          await ctx.reply(
            'Please use the Confirm or Cancel buttons above, or send /cancel to abort.',
            buildAdminConfirmKeyboard(flow.flowId),
          );
        },
        expectedSessionId,
      );

      return true;
    },
  };
}
