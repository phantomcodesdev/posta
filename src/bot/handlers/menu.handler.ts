import type { Logger } from 'pino';
import { AccountAccessState, UserStatus, type User } from '../../generated/prisma/client.js';
import type { DeliveryHistoryFilter } from '../../repositories/delivery.repository.js';
import { paginateDestinationList } from '../../repositories/destination.repository.js';
import {
  createAccessControlService,
  type AccessControlService,
  type BillingService,
  type EntitlementService,
} from '../../services/billing/index.js';
import type { DestinationService } from '../../services/destination/destination.service.js';
import type { UserReportingService } from '../../services/reporting/reporting.service.js';
import type { SourceService } from '../../services/source/source.service.js';
import type { UserDashboardService } from '../../services/user/dashboard.service.js';
import { AccessDeniedError, NotFoundError } from '../../utils/errors.js';
import { sanitizeErrorForLog } from '../../utils/redact.js';
import {
  buildAccountMenuKeyboard,
  buildBackToMenuKeyboard,
  buildBuyCreditsMenuKeyboard,
  buildCancelFlowKeyboard,
  buildConfirmationKeyboard,
  buildCreditBalanceKeyboard,
  buildCreditHistoryKeyboard,
  buildCustomAmountPromptKeyboard,
  buildDeliveryDetailKeyboard,
  buildDeliveryHistoryKeyboard,
  buildDestinationDetailKeyboard,
  buildDestinationsListKeyboard,
  buildDistributionSettingsKeyboard,
  buildLanguagePickerKeyboard,
  buildLanguageSettingsKeyboard,
  buildLifetimeOfferKeyboard,
  buildMainMenuKeyboard,
  buildManualRetryResultKeyboard,
  buildPaginatedPaymentHistoryKeyboard,
  buildPaymentHistoryKeyboard,
  buildPaymentInvoiceKeyboard,
  buildPaymentOrderStatusKeyboard,
  buildPaymentRequiredKeyboard,
  buildPresetCreditPackagesKeyboard,
  buildSourceManagementKeyboard,
  buildUserInvoicesKeyboard,
  buildUserStatsKeyboard,
  buildZeroCreditsNotificationKeyboard,
} from '../keyboards/index.js';
import {
  UX_MESSAGES,
  buildAccessStatusMessage,
  buildAccountOverviewMessage,
  buildAddDestinationPromptMessage,
  buildBuyCreditsMessage,
  buildChangeDestinationLanguagePromptMessage,
  buildConnectSourcePromptMessage,
  buildCreditBalanceMessage,
  buildCreditPackInvoiceMessage,
  buildCustomCreditAmountPromptMessage,
  buildDeliveryDetailMessage,
  buildDeliveryHistoryMessage,
  buildDestinationDetailsMessage,
  buildDestinationRecheckResultMessage,
  buildDestinationsOverviewMessage,
  buildDistributionSettingsMessage,
  buildDistributionStatusMessage,
  buildHelpInstructionsMessage,
  buildLanguageSettingsMessage,
  buildLifetimeAccessOfferMessage,
  buildLifetimeInvoiceMessage,
  buildMainMenuMessage,
  buildManualRetryResultMessage,
  buildPaginatedCreditHistoryMessage,
  buildPaginatedDeliveryHistoryMessage,
  buildPaginatedPaymentHistoryMessage,
  buildPauseConfirmationMessage,
  buildPauseResultMessage,
  buildPaymentHistoryMessage,
  buildPaymentOrderStatusMessage,
  buildPaymentRequiredHelpMessage,
  buildPaymentRequiredScreenMessage,
  buildPresetCreditPackagesMessage,
  buildRemoveDestinationConfirmMessage,
  buildRemoveSourceConfirmMessage,
  buildResumeConfirmationMessage,
  buildResumeResultMessage,
  buildSourceOverviewMessage,
  buildSourceRemovedMessage,
  buildSourceReverifyResultMessage,
  buildSuspendedAccountNoticeMessage,
  buildUserInvoicesMessage,
  buildUserStatisticsMessage,
  buildWelcomeMenuMessage,
  canReopenInvoicePaymentLink,
  isInvoiceEffectivelyExpired,
} from '../messages.js';
import type { SessionStore } from '../session/session.store.js';
import { buildSessionMetadata } from '../session/session.types.js';
import type { BotContext } from '../types.js';
import type { DestinationCallbackAction, MenuAction } from '../validation/input.schemas.js';
import { createInvoiceCreationGuard, type InvoiceCreationGuard } from './invoice-click-guard.js';

export interface BotInterfaceDeps {
  readonly dashboardService: UserDashboardService;
  readonly reportingService?: UserReportingService;
  readonly sourceService?: SourceService;
  readonly destinationService?: DestinationService;
  readonly entitlementService?: EntitlementService;
  readonly accessControlService?: AccessControlService;
  readonly billingService?: BillingService;
  readonly invoiceCreationGuard?: InvoiceCreationGuard;
  readonly sessionStore: SessionStore;
  readonly logger: Logger;
}

export interface AuthenticatedContext {
  readonly user: User;
  readonly telegramUserId: string;
  readonly logger: Logger;
}

export function extractAuthenticatedContext(
  ctx: BotContext,
  fallbackLogger: Logger,
): AuthenticatedContext | null {
  const user = ctx.state.appUser;
  const telegramUserId = ctx.state.telegramUserId;
  if (!user || !telegramUserId) {
    return null;
  }

  return {
    user,
    telegramUserId,
    logger: ctx.state.requestLogger ?? fallbackLogger,
  };
}

export function extractCallbackButtonFingerprint(ctx: BotContext): string | null {
  const query = ctx.callbackQuery;
  if (!query || !('data' in query) || typeof query.data !== 'string') {
    return null;
  }
  const messageId =
    query.message && 'message_id' in query.message ? query.message.message_id : null;
  if (typeof messageId !== 'number') {
    return null;
  }
  return `${messageId}:${query.data}`;
}

export interface MenuHandlers {
  showWelcome(ctx: BotContext): Promise<void>;
  showMainMenu(ctx: BotContext): Promise<void>;
  showAccount(ctx: BotContext): Promise<void>;
  showAccessStatus(ctx: BotContext): Promise<void>;
  showLifetimeOffer(ctx: BotContext): Promise<void>;
  startLifetimePurchase(ctx: BotContext): Promise<void>;
  showCreditBalance(ctx: BotContext, page?: number): Promise<void>;
  showCreditHistory(ctx: BotContext, page?: number): Promise<void>;
  showBuyCredits(ctx: BotContext): Promise<void>;
  showPresetCreditPackages(ctx: BotContext): Promise<void>;
  startCustomCreditPurchaseFlow(ctx: BotContext): Promise<void>;
  startCreditPackPurchase(ctx: BotContext, packId: string): Promise<void>;
  showInvoices(ctx: BotContext, page?: number): Promise<void>;
  showInvoiceDetails(ctx: BotContext, orderId: string): Promise<void>;
  showPaymentHistory(ctx: BotContext, page?: number): Promise<void>;
  showPaymentOrderStatus(ctx: BotContext, orderId: string): Promise<void>;
  showDistributionSettings(ctx: BotContext): Promise<void>;
  showHelp(ctx: BotContext): Promise<void>;
  showSourceOverview(ctx: BotContext): Promise<void>;
  showDestinations(ctx: BotContext, page?: number): Promise<void>;
  showLanguageSettings(ctx: BotContext, page?: number): Promise<void>;
  showStatus(ctx: BotContext): Promise<void>;
  showStats(ctx: BotContext): Promise<void>;
  showHistory(ctx: BotContext, filter?: DeliveryHistoryFilter, page?: number): Promise<void>;
  showDeliveryDetails(
    ctx: BotContext,
    deliveryId: string,
    returnFilter?: DeliveryHistoryFilter,
    returnPage?: number,
  ): Promise<void>;
  retryDelivery(
    ctx: BotContext,
    deliveryId: string,
    returnFilter?: DeliveryHistoryFilter,
    returnPage?: number,
  ): Promise<void>;
  startConnectSourceFlow(ctx: BotContext, replaceMode?: boolean): Promise<void>;
  startRemoveSourceFlow(ctx: BotContext): Promise<void>;
  reverifySourceAccess(ctx: BotContext): Promise<void>;
  startAddDestinationFlow(ctx: BotContext): Promise<void>;
  handleDestinationAction(
    ctx: BotContext,
    action: DestinationCallbackAction,
    destinationId: string,
    returnPage?: number,
  ): Promise<void>;
  startPauseFlow(ctx: BotContext): Promise<void>;
  startResumeFlow(ctx: BotContext): Promise<void>;
  cancelActiveFlow(ctx: BotContext): Promise<void>;
  handleMenuAction(ctx: BotContext, action: MenuAction): Promise<void>;
}

export function createMenuHandlers(deps: BotInterfaceDeps): MenuHandlers {
  const {
    dashboardService,
    reportingService,
    sourceService,
    destinationService,
    entitlementService,
    billingService,
    sessionStore,
    logger: baseLogger,
  } = deps;

  const effectiveAccessControl =
    deps.accessControlService ??
    (entitlementService
      ? createAccessControlService({ entitlementService, logger: baseLogger })
      : undefined);
  const invoiceCreationGuard = deps.invoiceCreationGuard ?? createInvoiceCreationGuard();

  const replyPaymentRequiredScreen = async (
    ctx: BotContext,
    auth: AuthenticatedContext,
    snapshot: Awaited<ReturnType<EntitlementService['getAccountEntitlement']>>,
  ): Promise<void> => {
    const pendingOrders = billingService
      ? await billingService.getPendingOrdersForUser(auth.user.id, 2)
      : [];
    await ctx.reply(
      buildPaymentRequiredScreenMessage(snapshot, pendingOrders),
      buildPaymentRequiredKeyboard(),
    );
  };

  const isSuspendedAccount = async (
    auth: AuthenticatedContext,
  ): Promise<{ readonly suspended: boolean; readonly reason: string | null }> => {
    if (effectiveAccessControl) {
      const decision = await effectiveAccessControl.evaluateBotAccess(auth.user.id);
      if (decision.accessState === AccountAccessState.SUSPENDED) {
        return { suspended: true, reason: decision.snapshot.suspensionReason };
      }
      if (auth.user.status === UserStatus.SUSPENDED) {
        return { suspended: true, reason: decision.snapshot.suspensionReason };
      }
      return { suspended: false, reason: null };
    }
    if (auth.user.status === UserStatus.SUSPENDED) {
      return { suspended: true, reason: null };
    }
    return { suspended: false, reason: null };
  };

  const resolveAccessStateForMenu = async (
    auth: AuthenticatedContext,
  ): Promise<{
    readonly accessState: AccountAccessState | undefined;
    readonly suspensionReason: string | null;
    readonly snapshot: Awaited<ReturnType<EntitlementService['getAccountEntitlement']>> | null;
  }> => {
    if (effectiveAccessControl) {
      const decision = await effectiveAccessControl.evaluateBotAccess(auth.user.id);
      if (auth.user.status === UserStatus.SUSPENDED) {
        return {
          accessState: AccountAccessState.SUSPENDED,
          suspensionReason: decision.snapshot.suspensionReason,
          snapshot: decision.snapshot,
        };
      }
      return {
        accessState: decision.accessState,
        suspensionReason: decision.snapshot.suspensionReason,
        snapshot: decision.snapshot,
      };
    }
    if (auth.user.status === UserStatus.SUSPENDED) {
      return {
        accessState: AccountAccessState.SUSPENDED,
        suspensionReason: null,
        snapshot: null,
      };
    }
    return { accessState: undefined, suspensionReason: null, snapshot: null };
  };

  const guardSuspended = async (ctx: BotContext, auth: AuthenticatedContext): Promise<boolean> => {
    const suspension = await isSuspendedAccount(auth);
    if (!suspension.suspended) {
      return false;
    }
    await sessionStore.clear(auth.telegramUserId);
    await ctx.reply(
      buildSuspendedAccountNoticeMessage(suspension.reason),
      buildMainMenuKeyboard(AccountAccessState.SUSPENDED),
    );
    return true;
  };

  const guardBotFeatureAccess = async (
    ctx: BotContext,
    auth: AuthenticatedContext,
    featureLabel: string,
  ): Promise<boolean> => {
    if (!effectiveAccessControl) {
      return !(await guardSuspended(ctx, auth));
    }

    const decision = await effectiveAccessControl.evaluateBotAccess(auth.user.id);
    if (auth.user.status === UserStatus.SUSPENDED || !decision.allowed) {
      await sessionStore.clear(auth.telegramUserId);
      const isSuspended =
        auth.user.status === UserStatus.SUSPENDED ||
        (!decision.allowed && decision.reason === 'ACCOUNT_SUSPENDED');
      auth.logger.info(
        {
          component: 'bot-access-gate',
          userId: auth.user.id,
          feature: featureLabel,
          accessState: isSuspended
            ? AccountAccessState.SUSPENDED
            : AccountAccessState.PAYMENT_REQUIRED,
        },
        'Blocked restricted bot feature request',
      );
      if (isSuspended) {
        await ctx.reply(
          buildSuspendedAccountNoticeMessage(decision.snapshot.suspensionReason),
          buildMainMenuKeyboard(AccountAccessState.SUSPENDED),
        );
      } else {
        await replyPaymentRequiredScreen(ctx, auth, decision.snapshot);
      }
      return false;
    }

    return true;
  };

  const runSafely = async (
    ctx: BotContext,
    actionLabel: string,
    handler: (auth: AuthenticatedContext) => Promise<void>,
  ): Promise<void> => {
    const auth = extractAuthenticatedContext(ctx, baseLogger);
    if (!auth) {
      await ctx.reply(UX_MESSAGES.TEMPORARY_ERROR);
      return;
    }

    try {
      await handler(auth);
    } catch (error) {
      if (error instanceof AccessDeniedError) {
        await sessionStore.clear(auth.telegramUserId);
        if (error.reason === 'ACCOUNT_SUSPENDED') {
          await ctx.reply(error.message, buildMainMenuKeyboard(AccountAccessState.SUSPENDED));
          return;
        }
        if (effectiveAccessControl) {
          const decision = await effectiveAccessControl.evaluateBotAccess(auth.user.id);
          if (decision.accessState === AccountAccessState.PAYMENT_REQUIRED) {
            await replyPaymentRequiredScreen(ctx, auth, decision.snapshot);
            return;
          }
        }
        await ctx.reply(error.message, buildPaymentRequiredKeyboard());
        return;
      }

      auth.logger.error(
        { userId: auth.user.id, action: actionLabel, err: sanitizeErrorForLog(error) },
        'Failed to execute bot interface action',
      );
      await ctx.reply(UX_MESSAGES.TEMPORARY_ERROR, buildBackToMenuKeyboard());
    }
  };

  const loadAccountOverviewContext = async (
    auth: AuthenticatedContext,
    snapshot: Awaited<ReturnType<EntitlementService['getAccountEntitlement']>>,
  ) => {
    const canViewDistribution =
      snapshot.accessState === AccountAccessState.LIFETIME_ACTIVE ||
      snapshot.accessState === AccountAccessState.EXEMPT;
    const [activeDestinationsCount, pendingOrders, creditPage] = await Promise.all([
      canViewDistribution
        ? dashboardService
            .getDistributionStatus(auth.user.id)
            .then((status) => status.activeDestinations)
        : dashboardService.getActiveDestinationCount
          ? dashboardService.getActiveDestinationCount(auth.user.id)
          : Promise.resolve(0),
      billingService
        ? billingService.getPendingOrdersForUser(auth.user.id, 2)
        : Promise.resolve([]),
      billingService
        ? billingService.getCreditHistoryPage(auth.user.id, { page: 1, pageSize: 1 })
        : Promise.resolve(null),
    ]);
    return {
      user: auth.user,
      activeDestinationsCount,
      creditsUsed: creditPage?.summary.creditsConsumed ?? 0,
      pendingOrders,
    };
  };

  const showWelcome = async (ctx: BotContext): Promise<void> => {
    await runSafely(ctx, 'start', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      auth.logger.info(
        { userId: auth.user.id, isNewUser: Boolean(ctx.state.isNewUser) },
        'Handled /start command',
      );
      const { accessState, suspensionReason, snapshot } = await resolveAccessStateForMenu(auth);
      if (accessState === AccountAccessState.SUSPENDED) {
        await ctx.reply(
          buildSuspendedAccountNoticeMessage(suspensionReason),
          buildMainMenuKeyboard(AccountAccessState.SUSPENDED),
        );
        return;
      }
      if (accessState === AccountAccessState.PAYMENT_REQUIRED && snapshot) {
        await replyPaymentRequiredScreen(ctx, auth, snapshot);
        return;
      }
      await ctx.reply(
        buildWelcomeMenuMessage(auth.user.firstName, Boolean(ctx.state.isNewUser)),
        buildMainMenuKeyboard(accessState),
      );
    });
  };

  const showMainMenu = async (ctx: BotContext): Promise<void> => {
    await runSafely(ctx, 'menu', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      const { accessState, suspensionReason, snapshot } = await resolveAccessStateForMenu(auth);
      if (accessState === AccountAccessState.SUSPENDED) {
        await ctx.reply(
          buildSuspendedAccountNoticeMessage(suspensionReason),
          buildMainMenuKeyboard(AccountAccessState.SUSPENDED),
        );
        return;
      }
      if (accessState === AccountAccessState.PAYMENT_REQUIRED && snapshot) {
        await replyPaymentRequiredScreen(ctx, auth, snapshot);
        return;
      }
      await ctx.reply(
        buildMainMenuMessage(auth.user.firstName),
        buildMainMenuKeyboard(accessState),
      );
    });
  };

  const showAccount = async (ctx: BotContext): Promise<void> => {
    await runSafely(ctx, 'account', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      if (!entitlementService) {
        await ctx.reply(UX_MESSAGES.LIFETIME_ACCESS_OFFER_NOTICE, buildBackToMenuKeyboard());
        return;
      }
      const snapshot = await entitlementService.getAccountEntitlement(auth.user.id);
      const context = await loadAccountOverviewContext(auth, snapshot);
      await ctx.reply(
        buildAccountOverviewMessage(snapshot, context),
        buildAccountMenuKeyboard(snapshot),
      );
    });
  };

  const showAccessStatus = async (ctx: BotContext): Promise<void> => {
    await runSafely(ctx, 'access_status', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      if (!entitlementService) {
        await ctx.reply(UX_MESSAGES.LIFETIME_ACCESS_OFFER_NOTICE, buildBackToMenuKeyboard());
        return;
      }
      const snapshot = await entitlementService.getAccountEntitlement(auth.user.id);
      const context = await loadAccountOverviewContext(auth, snapshot);
      await ctx.reply(
        buildAccessStatusMessage(snapshot, context),
        buildAccountMenuKeyboard(snapshot),
      );
    });
  };

  const showLifetimeOffer = async (ctx: BotContext): Promise<void> => {
    await runSafely(ctx, 'lifetime_offer', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      if (await guardSuspended(ctx, auth)) {
        return;
      }
      if (!entitlementService) {
        await ctx.reply(UX_MESSAGES.LIFETIME_ACCESS_OFFER_NOTICE, buildBackToMenuKeyboard());
        return;
      }
      const [snapshot, pendingOrders] = await Promise.all([
        entitlementService.getAccountEntitlement(auth.user.id),
        billingService
          ? billingService.getPendingOrdersForUser(auth.user.id, 2)
          : Promise.resolve([]),
      ]);
      await ctx.reply(
        buildLifetimeAccessOfferMessage(snapshot, pendingOrders),
        buildLifetimeOfferKeyboard(snapshot),
      );
    });
  };

  const startLifetimePurchase = async (ctx: BotContext): Promise<void> => {
    await runSafely(ctx, 'buy_lifetime', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      if (await guardSuspended(ctx, auth)) {
        return;
      }
      if (!billingService || !entitlementService) {
        await ctx.reply(UX_MESSAGES.TEMPORARY_ERROR, buildBackToMenuKeyboard());
        return;
      }

      const buttonFingerprint = extractCallbackButtonFingerprint(ctx);
      const acquired = invoiceCreationGuard.tryAcquire(auth.user.id, buttonFingerprint);
      if (!acquired.ok) {
        await ctx.reply(
          acquired.reason === 'IN_FLIGHT'
            ? UX_MESSAGES.INVOICE_CREATION_IN_PROGRESS
            : UX_MESSAGES.INVOICE_ALREADY_PROCESSED,
          buildPaymentRequiredKeyboard(),
        );
        return;
      }

      try {
        const result = await billingService.initiateLifetimePurchase(auth.user.id);
        if (!result.ok) {
          const snapshot = await entitlementService.getAccountEntitlement(auth.user.id);
          await ctx.reply(result.userMessage, buildAccountMenuKeyboard(snapshot));
          return;
        }
        if (buttonFingerprint) {
          invoiceCreationGuard.markButtonProcessed(auth.user.id, buttonFingerprint);
        }
        await ctx.reply(
          buildLifetimeInvoiceMessage(result),
          buildPaymentInvoiceKeyboard(result.paymentUrl, 'account', result.order.id),
        );
      } finally {
        acquired.release();
      }
    });
  };

  const showCreditBalance = async (ctx: BotContext, page = 1): Promise<void> => {
    await runSafely(ctx, 'credits', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      if (!(await guardBotFeatureAccess(ctx, auth, 'credits'))) {
        return;
      }
      if (!entitlementService) {
        await ctx.reply(UX_MESSAGES.LIFETIME_ACCESS_OFFER_NOTICE, buildBackToMenuKeyboard());
        return;
      }
      if (billingService) {
        const creditHistory = await billingService.getCreditHistoryPage(auth.user.id, { page });
        await ctx.reply(
          buildPaginatedCreditHistoryMessage(creditHistory, 'Credit Balance'),
          buildCreditHistoryKeyboard(creditHistory),
        );
        return;
      }
      const snapshot = await entitlementService.getAccountEntitlement(auth.user.id);
      await ctx.reply(
        buildCreditBalanceMessage(snapshot, []),
        buildCreditBalanceKeyboard(snapshot),
      );
    });
  };

  const showCreditHistory = async (ctx: BotContext, page = 1): Promise<void> => {
    await runSafely(ctx, 'credit_history', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      if (!(await guardBotFeatureAccess(ctx, auth, 'credit_history'))) {
        return;
      }
      if (!entitlementService) {
        await ctx.reply(UX_MESSAGES.LIFETIME_ACCESS_OFFER_NOTICE, buildBackToMenuKeyboard());
        return;
      }
      if (billingService) {
        const creditHistory = await billingService.getCreditHistoryPage(auth.user.id, { page });
        await ctx.reply(
          buildPaginatedCreditHistoryMessage(creditHistory, 'Credit Transaction History'),
          buildCreditHistoryKeyboard(creditHistory),
        );
        return;
      }
      const snapshot = await entitlementService.getAccountEntitlement(auth.user.id);
      await ctx.reply(
        buildCreditBalanceMessage(snapshot, []),
        buildCreditBalanceKeyboard(snapshot),
      );
    });
  };

  const showBuyCredits = async (ctx: BotContext): Promise<void> => {
    await runSafely(ctx, 'buy_credits', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      if (!(await guardBotFeatureAccess(ctx, auth, 'buy_credits'))) {
        return;
      }
      if (!entitlementService || !billingService) {
        await ctx.reply(UX_MESSAGES.TEMPORARY_ERROR, buildBackToMenuKeyboard());
        return;
      }
      const [snapshot, packs, rules] = await Promise.all([
        entitlementService.getAccountEntitlement(auth.user.id),
        billingService.getAvailableCreditPacks(),
        billingService.getCreditPurchaseRules(),
      ]);
      if (snapshot.accessState !== AccountAccessState.LIFETIME_ACTIVE) {
        await ctx.reply(
          buildBuyCreditsMessage(snapshot, packs, rules),
          buildAccountMenuKeyboard(snapshot),
        );
        return;
      }
      await ctx.reply(
        buildBuyCreditsMessage(snapshot, packs, rules),
        buildBuyCreditsMenuKeyboard(),
      );
    });
  };

  const showPresetCreditPackages = async (ctx: BotContext): Promise<void> => {
    await runSafely(ctx, 'credit_packs', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      if (!(await guardBotFeatureAccess(ctx, auth, 'credit_packs'))) {
        return;
      }
      if (!entitlementService || !billingService) {
        await ctx.reply(UX_MESSAGES.TEMPORARY_ERROR, buildBackToMenuKeyboard());
        return;
      }
      const [snapshot, packs, rules] = await Promise.all([
        entitlementService.getAccountEntitlement(auth.user.id),
        billingService.getAvailableCreditPacks(),
        billingService.getCreditPurchaseRules(),
      ]);
      if (snapshot.accessState !== AccountAccessState.LIFETIME_ACTIVE) {
        await ctx.reply(
          buildBuyCreditsMessage(snapshot, packs, rules),
          buildAccountMenuKeyboard(snapshot),
        );
        return;
      }
      await ctx.reply(
        buildPresetCreditPackagesMessage(snapshot, packs, rules),
        buildPresetCreditPackagesKeyboard(packs),
      );
    });
  };

  const startCustomCreditPurchaseFlow = async (ctx: BotContext): Promise<void> => {
    await runSafely(ctx, 'buy_custom_credits', async (auth) => {
      if (!(await guardBotFeatureAccess(ctx, auth, 'buy_custom_credits'))) {
        return;
      }
      if (!entitlementService || !billingService) {
        await ctx.reply(UX_MESSAGES.TEMPORARY_ERROR, buildBackToMenuKeyboard());
        return;
      }
      const [snapshot, rules] = await Promise.all([
        entitlementService.getAccountEntitlement(auth.user.id),
        billingService.getCreditPurchaseRules(),
      ]);
      if (snapshot.accessState !== AccountAccessState.LIFETIME_ACTIVE) {
        await sessionStore.clear(auth.telegramUserId);
        await ctx.reply(
          buildBuyCreditsMessage(snapshot, [], rules),
          buildAccountMenuKeyboard(snapshot),
        );
        return;
      }

      const meta = buildSessionMetadata(auth.user.id, auth.telegramUserId);
      await sessionStore.set(auth.telegramUserId, {
        ...meta,
        step: 'custom_credit_purchase:awaiting_amount',
      });

      await ctx.reply(
        buildCustomCreditAmountPromptMessage(rules),
        buildCustomAmountPromptKeyboard(),
      );
    });
  };

  const startCreditPackPurchase = async (ctx: BotContext, packId: string): Promise<void> => {
    await runSafely(ctx, 'buy_credit_pack', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      if (!(await guardBotFeatureAccess(ctx, auth, 'buy_credit_pack'))) {
        return;
      }
      if (!billingService || !entitlementService) {
        await ctx.reply(UX_MESSAGES.TEMPORARY_ERROR, buildBackToMenuKeyboard());
        return;
      }

      const buttonFingerprint = extractCallbackButtonFingerprint(ctx);
      const acquired = invoiceCreationGuard.tryAcquire(auth.user.id, buttonFingerprint);
      if (!acquired.ok) {
        await ctx.reply(
          acquired.reason === 'IN_FLIGHT'
            ? UX_MESSAGES.INVOICE_CREATION_IN_PROGRESS
            : UX_MESSAGES.INVOICE_ALREADY_PROCESSED,
          buildBuyCreditsMenuKeyboard(),
        );
        return;
      }

      try {
        const result = await billingService.initiateCreditPackPurchase(auth.user.id, packId);
        if (!result.ok) {
          const snapshot = await entitlementService.getAccountEntitlement(auth.user.id);
          await ctx.reply(result.userMessage, buildAccountMenuKeyboard(snapshot));
          return;
        }
        if (buttonFingerprint) {
          invoiceCreationGuard.markButtonProcessed(auth.user.id, buttonFingerprint);
        }
        await ctx.reply(
          buildCreditPackInvoiceMessage(result),
          buildPaymentInvoiceKeyboard(result.paymentUrl, 'buy_credits', result.order.id),
        );
      } finally {
        acquired.release();
      }
    });
  };

  const showInvoices = async (ctx: BotContext, page = 1): Promise<void> => {
    await runSafely(ctx, 'invoices', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      const { accessState } = await resolveAccessStateForMenu(auth);
      if (!billingService) {
        const emptyPage = {
          items: [],
          page: 1,
          pageSize: 5,
          totalItems: 0,
          totalPages: 1,
          hasPreviousPage: false,
          hasNextPage: false,
        };
        await ctx.reply(
          buildUserInvoicesMessage(emptyPage),
          buildUserInvoicesKeyboard(emptyPage, accessState),
        );
        return;
      }
      const invoicesPage = await billingService.getUserInvoicesPage(auth.user.id, { page });
      await ctx.reply(
        buildUserInvoicesMessage(invoicesPage),
        buildUserInvoicesKeyboard(invoicesPage, accessState),
      );
    });
  };

  const showPaymentHistory = async (ctx: BotContext, page = 1): Promise<void> => {
    await runSafely(ctx, 'payments', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      const { accessState } = await resolveAccessStateForMenu(auth);
      if (!billingService) {
        await ctx.reply(
          buildPaymentHistoryMessage([]),
          accessState === AccountAccessState.PAYMENT_REQUIRED
            ? buildPaymentRequiredKeyboard()
            : buildPaymentHistoryKeyboard(),
        );
        return;
      }
      const historyPage = await billingService.getPaymentHistoryPage(auth.user.id, { page });
      await ctx.reply(
        buildPaginatedPaymentHistoryMessage(historyPage),
        buildPaginatedPaymentHistoryKeyboard(historyPage, accessState),
      );
    });
  };

  const showInvoiceDetails = async (ctx: BotContext, orderId: string): Promise<void> => {
    await runSafely(ctx, 'invoice_details', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      const { accessState } = await resolveAccessStateForMenu(auth);
      if (!billingService) {
        await ctx.reply(UX_MESSAGES.PAYMENT_ORDER_NOT_FOUND, buildBackToMenuKeyboard());
        return;
      }
      const order = await billingService.getOrderForUser(auth.user.id, orderId);
      if (
        !order ||
        order.userId !== auth.user.id ||
        (order.telegramUserId !== null && order.telegramUserId !== auth.telegramUserId)
      ) {
        await ctx.reply(
          UX_MESSAGES.PAYMENT_ORDER_NOT_FOUND,
          accessState === AccountAccessState.PAYMENT_REQUIRED
            ? buildPaymentRequiredKeyboard()
            : buildBackToMenuKeyboard(),
        );
        return;
      }
      const effectivelyExpired = isInvoiceEffectivelyExpired(order);
      const reopenUrl = canReopenInvoicePaymentLink(order) ? order.paymentUrl : null;
      await ctx.reply(
        buildPaymentOrderStatusMessage(order),
        buildPaymentOrderStatusKeyboard(order.id, {
          paymentUrl: reopenUrl,
          isExpired: effectivelyExpired,
          invoiceType: order.invoiceType,
          ...(accessState ? { accessState } : {}),
        }),
      );
    });
  };

  const showPaymentOrderStatus = showInvoiceDetails;

  const showDistributionSettings = async (ctx: BotContext): Promise<void> => {
    await runSafely(ctx, 'distribution_settings', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      if (!(await guardBotFeatureAccess(ctx, auth, 'distribution_settings'))) {
        return;
      }
      const summary = await dashboardService.getDistributionStatus(auth.user.id);
      await ctx.reply(
        buildDistributionSettingsMessage(summary),
        buildDistributionSettingsKeyboard(),
      );
    });
  };

  const showHelp = async (ctx: BotContext): Promise<void> => {
    await runSafely(ctx, 'help', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      auth.logger.info({ userId: auth.user.id }, 'Handled /help view');
      const { accessState, suspensionReason, snapshot } = await resolveAccessStateForMenu(auth);
      if (accessState === AccountAccessState.SUSPENDED) {
        await ctx.reply(
          buildSuspendedAccountNoticeMessage(suspensionReason),
          buildMainMenuKeyboard(AccountAccessState.SUSPENDED),
        );
        return;
      }
      if (accessState === AccountAccessState.PAYMENT_REQUIRED && snapshot) {
        await ctx.reply(buildPaymentRequiredHelpMessage(snapshot), buildPaymentRequiredKeyboard());
        return;
      }
      await ctx.reply(buildHelpInstructionsMessage(), buildBackToMenuKeyboard());
    });
  };

  const showSourceOverview = async (ctx: BotContext): Promise<void> => {
    await runSafely(ctx, 'source', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      if (!(await guardBotFeatureAccess(ctx, auth, 'source_overview'))) {
        return;
      }
      const activeSource = sourceService
        ? await sourceService.getCurrentSource(auth.user.id)
        : await dashboardService.getActiveSource(auth.user.id);
      await ctx.reply(
        buildSourceOverviewMessage(activeSource),
        buildSourceManagementKeyboard(Boolean(activeSource)),
      );
    });
  };

  const showDestinations = async (ctx: BotContext, page = 1): Promise<void> => {
    await runSafely(ctx, 'destinations', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      if (!(await guardBotFeatureAccess(ctx, auth, 'destinations_list'))) {
        return;
      }
      const destinationPage = destinationService?.listDestinationsPage
        ? await destinationService.listDestinationsPage(auth.user.id, { page })
        : destinationService
          ? paginateDestinationList(await destinationService.listDestinations(auth.user.id), {
              page,
            })
          : dashboardService.listDestinationsPage
            ? await dashboardService.listDestinationsPage(auth.user.id, { page })
            : paginateDestinationList(await dashboardService.listDestinations(auth.user.id), {
                page,
              });
      await ctx.reply(
        buildDestinationsOverviewMessage(destinationPage),
        buildDestinationsListKeyboard(destinationPage),
      );
    });
  };

  const showLanguageSettings = async (ctx: BotContext, page = 1): Promise<void> => {
    await runSafely(ctx, 'languages', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      if (!(await guardBotFeatureAccess(ctx, auth, 'language_settings'))) {
        return;
      }
      const overview = dashboardService.getLanguageSettingsPage
        ? await dashboardService.getLanguageSettingsPage(auth.user.id, { page })
        : await dashboardService.getLanguageSettings(auth.user.id).then((raw) => ({
            settings: raw.settings,
            destinations: paginateDestinationList(raw.destinations, { page }),
          }));
      await ctx.reply(
        buildLanguageSettingsMessage(overview),
        buildLanguageSettingsKeyboard(overview.destinations),
      );
    });
  };

  const showStatus = async (ctx: BotContext): Promise<void> => {
    await runSafely(ctx, 'status', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      if (!(await guardBotFeatureAccess(ctx, auth, 'distribution_status'))) {
        return;
      }
      const summary = await dashboardService.getDistributionStatus(auth.user.id);
      await ctx.reply(buildDistributionStatusMessage(summary), buildBackToMenuKeyboard());
    });
  };

  const showStats = async (ctx: BotContext): Promise<void> => {
    await runSafely(ctx, 'stats', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      if (!(await guardBotFeatureAccess(ctx, auth, 'distribution_stats'))) {
        return;
      }
      if (!reportingService) {
        const summary = await dashboardService.getDistributionStatus(auth.user.id);
        await ctx.reply(buildDistributionStatusMessage(summary), buildBackToMenuKeyboard());
        return;
      }
      const stats = await reportingService.getUserStatistics(auth.user.id);
      await ctx.reply(buildUserStatisticsMessage(stats), buildUserStatsKeyboard(stats));
    });
  };

  const showHistory = async (
    ctx: BotContext,
    filter: DeliveryHistoryFilter = 'all',
    page = 1,
  ): Promise<void> => {
    await runSafely(ctx, 'history', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      if (!(await guardBotFeatureAccess(ctx, auth, 'delivery_history'))) {
        return;
      }
      if (!reportingService) {
        const items = await dashboardService.getDeliveryHistory(auth.user.id, 10);
        await ctx.reply(buildDeliveryHistoryMessage(items), buildBackToMenuKeyboard());
        return;
      }
      const historyPage = await reportingService.getDeliveryHistoryPage(auth.user.id, {
        filter,
        page,
      });
      await ctx.reply(
        buildPaginatedDeliveryHistoryMessage(historyPage),
        buildDeliveryHistoryKeyboard(historyPage),
      );
    });
  };

  const showDeliveryDetails = async (
    ctx: BotContext,
    deliveryId: string,
    returnFilter: DeliveryHistoryFilter = 'all',
    returnPage = 1,
  ): Promise<void> => {
    await runSafely(ctx, 'delivery_details', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      if (!(await guardBotFeatureAccess(ctx, auth, 'delivery_details'))) {
        return;
      }
      if (!reportingService) {
        await ctx.reply(UX_MESSAGES.TEMPORARY_ERROR, buildBackToMenuKeyboard());
        return;
      }
      const detail = await reportingService.getDeliveryDetails(auth.user.id, deliveryId);
      if (!detail) {
        await ctx.reply(UX_MESSAGES.DELIVERY_NOT_FOUND, buildBackToMenuKeyboard());
        return;
      }
      await ctx.reply(
        buildDeliveryDetailMessage(detail),
        buildDeliveryDetailKeyboard(detail, returnFilter, returnPage),
      );
    });
  };

  const retryDelivery = async (
    ctx: BotContext,
    deliveryId: string,
    returnFilter: DeliveryHistoryFilter = 'failed',
    returnPage = 1,
  ): Promise<void> => {
    await runSafely(ctx, 'delivery_retry', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      if (!(await guardBotFeatureAccess(ctx, auth, 'delivery_retry'))) {
        return;
      }
      if (!reportingService) {
        await ctx.reply(UX_MESSAGES.TEMPORARY_ERROR, buildBackToMenuKeyboard());
        return;
      }
      const result = await reportingService.retryFailedDelivery(auth.user.id, deliveryId, {
        actorTelegramUserId: auth.telegramUserId,
      });
      if (!result.ok && result.reason === 'NOT_FOUND') {
        await ctx.reply(UX_MESSAGES.DELIVERY_NOT_FOUND, buildBackToMenuKeyboard());
        return;
      }
      await ctx.reply(
        buildManualRetryResultMessage(result),
        buildManualRetryResultKeyboard(
          deliveryId,
          returnFilter,
          returnPage,
          !result.ok && result.reason === 'INSUFFICIENT_CREDITS',
        ),
      );
    });
  };

  const startConnectSourceFlow = async (ctx: BotContext, replaceMode = false): Promise<void> => {
    await runSafely(ctx, 'connect_source_start', async (auth) => {
      if (!(await guardBotFeatureAccess(ctx, auth, 'connect_source'))) {
        return;
      }
      const existingSource = sourceService
        ? await sourceService.getCurrentSource(auth.user.id)
        : await dashboardService.getActiveSource(auth.user.id);
      const meta = buildSessionMetadata(auth.user.id, auth.telegramUserId);
      await sessionStore.set(auth.telegramUserId, {
        ...meta,
        step: 'connect_source:awaiting_channel',
        replaceExisting: replaceMode || Boolean(existingSource),
      });

      await ctx.reply(
        buildConnectSourcePromptMessage(existingSource, replaceMode),
        buildCancelFlowKeyboard(),
      );
    });
  };

  const startRemoveSourceFlow = async (ctx: BotContext): Promise<void> => {
    await runSafely(ctx, 'remove_source_start', async (auth) => {
      if (!(await guardBotFeatureAccess(ctx, auth, 'remove_source'))) {
        return;
      }
      const existingSource = sourceService
        ? await sourceService.getCurrentSource(auth.user.id)
        : await dashboardService.getActiveSource(auth.user.id);

      if (!existingSource) {
        await sessionStore.clear(auth.telegramUserId);
        await ctx.reply(buildSourceRemovedMessage(null), buildSourceManagementKeyboard(false));
        return;
      }

      const meta = buildSessionMetadata(auth.user.id, auth.telegramUserId);
      await sessionStore.set(auth.telegramUserId, {
        ...meta,
        step: 'remove_source:awaiting_confirmation',
        sourceId: existingSource.id,
        sourceTitle: existingSource.title,
      });

      await ctx.reply(
        buildRemoveSourceConfirmMessage(existingSource),
        buildConfirmationKeyboard(meta.flowId, 'Confirm Removal'),
      );
    });
  };

  const reverifySourceAccess = async (ctx: BotContext): Promise<void> => {
    await runSafely(ctx, 'reverify_source', async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      if (!(await guardBotFeatureAccess(ctx, auth, 'reverify_source'))) {
        return;
      }
      if (!sourceService) {
        await ctx.reply(UX_MESSAGES.TEMPORARY_ERROR, buildBackToMenuKeyboard());
        return;
      }

      try {
        const result = await sourceService.reverifyCurrentSource(auth.user.id);
        await ctx.reply(
          buildSourceReverifyResultMessage(result.source, result.verification),
          buildSourceManagementKeyboard(true),
        );
      } catch (error) {
        if (error instanceof NotFoundError) {
          await ctx.reply(buildSourceOverviewMessage(null), buildSourceManagementKeyboard(false));
          return;
        }
        throw error;
      }
    });
  };

  const startAddDestinationFlow = async (ctx: BotContext): Promise<void> => {
    await runSafely(ctx, 'add_destination_start', async (auth) => {
      if (!(await guardBotFeatureAccess(ctx, auth, 'add_destination'))) {
        return;
      }
      const meta = buildSessionMetadata(auth.user.id, auth.telegramUserId);
      await sessionStore.set(auth.telegramUserId, {
        ...meta,
        step: 'add_destination:awaiting_channel',
      });

      await ctx.reply(buildAddDestinationPromptMessage(), buildCancelFlowKeyboard());
    });
  };

  const handleDestinationAction = async (
    ctx: BotContext,
    action: DestinationCallbackAction,
    destinationId: string,
    returnPage = 1,
  ): Promise<void> => {
    const safeReturnPage =
      Number.isFinite(returnPage) && returnPage > 1 ? Math.floor(returnPage) : 1;
    await runSafely(ctx, `destination_${action}`, async (auth) => {
      await sessionStore.clear(auth.telegramUserId);
      if (!(await guardBotFeatureAccess(ctx, auth, `destination_${action}`))) {
        return;
      }
      if (!destinationService) {
        await ctx.reply(UX_MESSAGES.TEMPORARY_ERROR, buildBackToMenuKeyboard());
        return;
      }

      try {
        switch (action) {
          case 'view': {
            const destination = await destinationService.getDestinationForUser(
              destinationId,
              auth.user.id,
            );
            await ctx.reply(
              buildDestinationDetailsMessage(destination),
              buildDestinationDetailKeyboard(destination, safeReturnPage),
            );
            return;
          }

          case 'change_language': {
            const destination = await destinationService.getDestinationForUser(
              destinationId,
              auth.user.id,
            );
            const meta = buildSessionMetadata(auth.user.id, auth.telegramUserId);
            await sessionStore.set(auth.telegramUserId, {
              ...meta,
              step: 'change_destination_language:awaiting_language',
              destinationId: destination.id,
              destinationTitle: destination.title,
              ...(safeReturnPage > 1 ? { returnPage: safeReturnPage } : {}),
            });
            await ctx.reply(
              buildChangeDestinationLanguagePromptMessage(destination),
              buildLanguagePickerKeyboard(meta.flowId),
            );
            return;
          }

          case 'pause': {
            const paused = await destinationService.pauseDestination(destinationId, auth.user.id);
            await ctx.reply(
              `Destination "${paused.title}" has been paused.\n\n${buildDestinationDetailsMessage(paused)}`,
              buildDestinationDetailKeyboard(paused, safeReturnPage),
            );
            return;
          }

          case 'resume': {
            if (entitlementService) {
              const eligibility = await entitlementService.checkDistributionEligibility({
                userId: auth.user.id,
              });
              if (!eligibility.eligible) {
                if (eligibility.reason === 'INSUFFICIENT_CREDITS') {
                  await ctx.reply(eligibility.userMessage, buildZeroCreditsNotificationKeyboard());
                  return;
                }
                const snapshot = await entitlementService.getAccountEntitlement(auth.user.id);
                await ctx.reply(eligibility.userMessage, buildAccountMenuKeyboard(snapshot));
                return;
              }
            }
            const result = await destinationService.resumeDestination(
              destinationId,
              auth.user.id,
              auth.telegramUserId,
            );
            if (!result.ok) {
              await ctx.reply(
                `Unable to resume "${result.destination.title}":\n${result.userMessage}\n\n${buildDestinationDetailsMessage(result.destination)}`,
                buildDestinationDetailKeyboard(result.destination, safeReturnPage),
              );
              return;
            }
            await ctx.reply(
              `Destination "${result.destination.title}" has been resumed.\n\n${buildDestinationDetailsMessage(result.destination)}`,
              buildDestinationDetailKeyboard(result.destination, safeReturnPage),
            );
            return;
          }

          case 'recheck': {
            const result = await destinationService.recheckPermissions(destinationId, auth.user.id);
            await ctx.reply(
              buildDestinationRecheckResultMessage(result.destination, result.verification),
              buildDestinationDetailKeyboard(result.destination, safeReturnPage),
            );
            return;
          }

          case 'remove': {
            const destination = await destinationService.getDestinationForUser(
              destinationId,
              auth.user.id,
            );
            const meta = buildSessionMetadata(auth.user.id, auth.telegramUserId);
            await sessionStore.set(auth.telegramUserId, {
              ...meta,
              step: 'remove_destination:awaiting_confirmation',
              destinationId: destination.id,
              destinationTitle: destination.title,
              ...(safeReturnPage > 1 ? { returnPage: safeReturnPage } : {}),
            });
            await ctx.reply(
              buildRemoveDestinationConfirmMessage(destination),
              buildConfirmationKeyboard(meta.flowId, 'Confirm Removal'),
            );
            return;
          }
        }
      } catch (error) {
        if (error instanceof NotFoundError) {
          await ctx.reply(UX_MESSAGES.DESTINATION_NOT_FOUND, buildBackToMenuKeyboard());
          return;
        }
        throw error;
      }
    });
  };

  const startPauseFlow = async (ctx: BotContext): Promise<void> => {
    await runSafely(ctx, 'pause_start', async (auth) => {
      if (!(await guardBotFeatureAccess(ctx, auth, 'pause_distribution'))) {
        return;
      }
      const status = await dashboardService.getDistributionStatus(auth.user.id);
      if (status.totalDestinations === 0 || status.activeDestinations === 0) {
        await sessionStore.clear(auth.telegramUserId);
        await ctx.reply(
          buildPauseResultMessage({
            updatedCount: 0,
            totalDestinations: status.totalDestinations,
          }),
          buildBackToMenuKeyboard(),
        );
        return;
      }

      const meta = buildSessionMetadata(auth.user.id, auth.telegramUserId);
      await sessionStore.set(auth.telegramUserId, {
        ...meta,
        step: 'pause_distribution:awaiting_confirmation',
      });

      await ctx.reply(
        buildPauseConfirmationMessage(status.activeDestinations),
        buildConfirmationKeyboard(meta.flowId, 'Confirm Pause'),
      );
    });
  };

  const startResumeFlow = async (ctx: BotContext): Promise<void> => {
    await runSafely(ctx, 'resume_start', async (auth) => {
      if (!(await guardBotFeatureAccess(ctx, auth, 'resume_distribution'))) {
        return;
      }
      if (entitlementService) {
        const eligibility = await entitlementService.checkDistributionEligibility({
          userId: auth.user.id,
        });
        if (!eligibility.eligible) {
          await sessionStore.clear(auth.telegramUserId);
          if (eligibility.reason === 'INSUFFICIENT_CREDITS') {
            await ctx.reply(eligibility.userMessage, buildZeroCreditsNotificationKeyboard());
            return;
          }
          const snapshot = await entitlementService.getAccountEntitlement(auth.user.id);
          await ctx.reply(eligibility.userMessage, buildAccountMenuKeyboard(snapshot));
          return;
        }
      }

      const status = await dashboardService.getDistributionStatus(auth.user.id);
      if (status.totalDestinations === 0 || status.pausedDestinations === 0) {
        await sessionStore.clear(auth.telegramUserId);
        await ctx.reply(
          buildResumeResultMessage({
            updatedCount: 0,
            totalDestinations: status.totalDestinations,
          }),
          buildBackToMenuKeyboard(),
        );
        return;
      }

      const meta = buildSessionMetadata(auth.user.id, auth.telegramUserId);
      await sessionStore.set(auth.telegramUserId, {
        ...meta,
        step: 'resume_distribution:awaiting_confirmation',
      });

      await ctx.reply(
        buildResumeConfirmationMessage(status.pausedDestinations),
        buildConfirmationKeyboard(meta.flowId, 'Confirm Resume'),
      );
    });
  };

  const cancelActiveFlow = async (ctx: BotContext): Promise<void> => {
    await runSafely(ctx, 'cancel', async (auth) => {
      const existing = await sessionStore.get(auth.telegramUserId);
      await sessionStore.clear(auth.telegramUserId);

      const { accessState, suspensionReason, snapshot } = await resolveAccessStateForMenu(auth);
      if (accessState === AccountAccessState.SUSPENDED) {
        await ctx.reply(
          buildSuspendedAccountNoticeMessage(suspensionReason),
          buildMainMenuKeyboard(AccountAccessState.SUSPENDED),
        );
        return;
      }
      if (accessState === AccountAccessState.PAYMENT_REQUIRED && snapshot) {
        await replyPaymentRequiredScreen(ctx, auth, snapshot);
        return;
      }
      const message = existing ? UX_MESSAGES.CANCELLED_OPERATION : UX_MESSAGES.NOTHING_TO_CANCEL;
      await ctx.reply(message, buildMainMenuKeyboard(accessState));
    });
  };

  const handleMenuAction = async (ctx: BotContext, action: MenuAction): Promise<void> => {
    switch (action) {
      case 'main':
        await showMainMenu(ctx);
        return;
      case 'account':
        await showAccount(ctx);
        return;
      case 'access_status':
        await showAccessStatus(ctx);
        return;
      case 'lifetime_offer':
        await showLifetimeOffer(ctx);
        return;
      case 'buy_lifetime':
        await startLifetimePurchase(ctx);
        return;
      case 'credits':
        await showCreditBalance(ctx);
        return;
      case 'credit_history':
        await showCreditHistory(ctx);
        return;
      case 'buy_credits':
        await showBuyCredits(ctx);
        return;
      case 'credit_packs':
        await showPresetCreditPackages(ctx);
        return;
      case 'buy_custom_credits':
        await startCustomCreditPurchaseFlow(ctx);
        return;
      case 'invoices':
        await showInvoices(ctx);
        return;
      case 'payments':
        await showPaymentHistory(ctx);
        return;
      case 'dist_settings':
        await showDistributionSettings(ctx);
        return;
      case 'connect_src':
        await startConnectSourceFlow(ctx, false);
        return;
      case 'manage_src':
        await showSourceOverview(ctx);
        return;
      case 'src_replace':
        await startConnectSourceFlow(ctx, true);
        return;
      case 'src_remove':
        await startRemoveSourceFlow(ctx);
        return;
      case 'src_reverify':
        await reverifySourceAccess(ctx);
        return;
      case 'add_dst':
        await startAddDestinationFlow(ctx);
        return;
      case 'my_dsts':
        await showDestinations(ctx);
        return;
      case 'langs':
        await showLanguageSettings(ctx);
        return;
      case 'status':
        await showStatus(ctx);
        return;
      case 'stats':
        await showStats(ctx);
        return;
      case 'history':
        await showHistory(ctx, 'all', 1);
        return;
      case 'failed':
        await showHistory(ctx, 'failed', 1);
        return;
      case 'pause':
        await startPauseFlow(ctx);
        return;
      case 'resume':
        await startResumeFlow(ctx);
        return;
      case 'help':
        await showHelp(ctx);
        return;
    }
  };

  return {
    showWelcome,
    showMainMenu,
    showAccount,
    showAccessStatus,
    showLifetimeOffer,
    startLifetimePurchase,
    showCreditBalance,
    showCreditHistory,
    showBuyCredits,
    showPresetCreditPackages,
    startCustomCreditPurchaseFlow,
    startCreditPackPurchase,
    showInvoices,
    showInvoiceDetails,
    showPaymentHistory,
    showPaymentOrderStatus,
    showDistributionSettings,
    showHelp,
    showSourceOverview,
    showDestinations,
    showLanguageSettings,
    showStatus,
    showStats,
    showHistory,
    showDeliveryDetails,
    retryDelivery,
    startConnectSourceFlow,
    startRemoveSourceFlow,
    reverifySourceAccess,
    startAddDestinationFlow,
    handleDestinationAction,
    startPauseFlow,
    startResumeFlow,
    cancelActiveFlow,
    handleMenuAction,
  };
}
