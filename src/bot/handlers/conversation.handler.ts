import type { MiddlewareFn, Telegraf } from 'telegraf';
import { AccountAccessState, UserStatus } from '../../generated/prisma/client.js';
import { paginateDestinationList } from '../../repositories/destination.repository.js';
import { createAccessControlService } from '../../services/billing/index.js';
import { AccessDeniedError, AppError, ConflictError, NotFoundError } from '../../utils/errors.js';
import { sanitizeErrorForLog } from '../../utils/redact.js';
import {
  buildAccountMenuKeyboard,
  buildBackToMenuKeyboard,
  buildBuyCreditsMenuKeyboard,
  buildCancelFlowKeyboard,
  buildConfirmationKeyboard,
  buildCustomAmountPromptKeyboard,
  buildCustomPurchaseRetryKeyboard,
  buildDestinationDetailKeyboard,
  buildDestinationsListKeyboard,
  buildLanguagePickerKeyboard,
  buildMainMenuKeyboard,
  buildPaymentInvoiceKeyboard,
  buildPaymentRequiredKeyboard,
  buildSourceManagementKeyboard,
  buildZeroCreditsNotificationKeyboard,
} from '../keyboards/index.js';
import {
  UX_MESSAGES,
  buildAddDestinationConfirmMessage,
  buildAddDestinationLanguagePromptMessage,
  buildBuyCreditsMessage,
  buildConnectSourceConfirmMessage,
  buildCustomCreditConfirmMessage,
  buildCustomCreditInvoiceMessage,
  buildCustomCreditValidationErrorMessage,
  buildDestinationAddedSuccessMessage,
  buildDestinationLanguageUpdatedMessage,
  buildDestinationRemovedMessage,
  buildPauseResultMessage,
  buildPaymentRequiredScreenMessage,
  buildResumeResultMessage,
  buildSourceConnectedSuccessMessage,
  buildSourceRemovedMessage,
  buildSuspendedAccountNoticeMessage,
} from '../messages.js';
import { buildSessionMetadata, type ConversationSession } from '../session/session.types.js';
import type { BotContext } from '../types.js';
import {
  SUPPORTED_LANGUAGES,
  findSupportedLanguage,
  interactiveTextInputSchema,
  parseCallbackData,
  parseChannelIdentifier,
} from '../validation/input.schemas.js';
import { createInvoiceCreationGuard } from './invoice-click-guard.js';
import {
  extractAuthenticatedContext,
  extractCallbackButtonFingerprint,
  type AuthenticatedContext,
  type BotInterfaceDeps,
  type MenuHandlers,
} from './menu.handler.js';
import type { AdminHandlers } from './admin.handler.js';

async function acknowledgeCallback(ctx: BotContext, text?: string): Promise<void> {
  try {
    await ctx.answerCbQuery(text);
  } catch {
    // Callback queries expire after a short Telegram window; never crash on late ACK.
  }
}

function getCallbackDataString(ctx: BotContext): string | null {
  const query = ctx.callbackQuery;
  if (query && 'data' in query && typeof query.data === 'string') {
    return query.data;
  }
  return null;
}

function getMessageText(ctx: BotContext): string | null {
  const message = ctx.message;
  if (message && 'text' in message && typeof message.text === 'string') {
    return message.text;
  }
  return null;
}

function extractForwardedChannelId(ctx: BotContext): string | null {
  const message = ctx.message;
  if (!message || !('forward_origin' in message)) {
    return null;
  }

  const origin = message.forward_origin;
  if (origin.type === 'channel') {
    return String(origin.chat.id);
  }

  return null;
}

function isOwnedActiveFlow(
  session: ConversationSession | null,
  ownerUserId: string,
  expectedFlowId: string,
): session is ConversationSession {
  return (
    session !== null &&
    session.ownerUserId === ownerUserId &&
    session.flowId === expectedFlowId &&
    Date.now() < session.expiresAt
  );
}

export function registerInteractionHandlers(
  bot: Telegraf<BotContext>,
  deps: BotInterfaceDeps,
  menuHandlers: MenuHandlers,
  requirePrivateUser: MiddlewareFn<BotContext>,
  adminHandlers?: AdminHandlers,
): void {
  const {
    dashboardService,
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

  const replyPaymentRequiredInFlow = async (
    ctx: BotContext,
    userId: string,
    snapshot: Awaited<ReturnType<NonNullable<typeof entitlementService>['getAccountEntitlement']>>,
  ): Promise<void> => {
    const pendingOrders = billingService
      ? await billingService.getPendingOrdersForUser(userId, 2)
      : [];
    await ctx.reply(
      buildPaymentRequiredScreenMessage(snapshot, pendingOrders),
      buildPaymentRequiredKeyboard(),
    );
  };

  const replyDefaultMenuOrGate = async (
    ctx: BotContext,
    auth: AuthenticatedContext,
    fallbackMessage: string,
  ): Promise<void> => {
    if (effectiveAccessControl) {
      const decision = await effectiveAccessControl.evaluateBotAccess(auth.user.id);
      if (
        auth.user.status === UserStatus.SUSPENDED ||
        decision.accessState === AccountAccessState.SUSPENDED
      ) {
        await ctx.reply(
          buildSuspendedAccountNoticeMessage(decision.snapshot.suspensionReason),
          buildMainMenuKeyboard(AccountAccessState.SUSPENDED),
        );
        return;
      }
      if (decision.accessState === AccountAccessState.PAYMENT_REQUIRED) {
        await replyPaymentRequiredInFlow(ctx, auth.user.id, decision.snapshot);
        return;
      }
      await ctx.reply(fallbackMessage, buildMainMenuKeyboard(decision.accessState));
      return;
    }

    if (auth.user.status === UserStatus.SUSPENDED) {
      await ctx.reply(
        buildSuspendedAccountNoticeMessage(null),
        buildMainMenuKeyboard(AccountAccessState.SUSPENDED),
      );
      return;
    }

    await ctx.reply(fallbackMessage, buildMainMenuKeyboard());
  };

  const guardBotFeatureAccessInFlow = async (
    ctx: BotContext,
    auth: AuthenticatedContext,
    featureLabel: string,
  ): Promise<
    { readonly allowed: true } | { readonly allowed: false; readonly ackText: string }
  > => {
    if (effectiveAccessControl) {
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
          'Blocked restricted conversation flow step',
        );
        if (isSuspended) {
          await ctx.reply(
            buildSuspendedAccountNoticeMessage(decision.snapshot.suspensionReason),
            buildMainMenuKeyboard(AccountAccessState.SUSPENDED),
          );
          return { allowed: false, ackText: 'Account suspended' };
        }
        await replyPaymentRequiredInFlow(ctx, auth.user.id, decision.snapshot);
        return { allowed: false, ackText: 'Lifetime access required' };
      }
      return { allowed: true };
    }

    if (auth.user.status === UserStatus.SUSPENDED) {
      await sessionStore.clear(auth.telegramUserId);
      await ctx.reply(
        buildSuspendedAccountNoticeMessage(null),
        buildMainMenuKeyboard(AccountAccessState.SUSPENDED),
      );
      return { allowed: false, ackText: 'Account suspended' };
    }

    return { allowed: true };
  };

  const handleAccessDeniedErrorInFlow = async (
    ctx: BotContext,
    auth: AuthenticatedContext,
    error: AccessDeniedError,
  ): Promise<void> => {
    await sessionStore.clear(auth.telegramUserId);
    if (error.reason === 'ACCOUNT_SUSPENDED') {
      await ctx.reply(error.message, buildMainMenuKeyboard(AccountAccessState.SUSPENDED));
      return;
    }
    if (effectiveAccessControl) {
      const decision = await effectiveAccessControl.evaluateBotAccess(auth.user.id);
      if (decision.accessState === AccountAccessState.PAYMENT_REQUIRED) {
        await replyPaymentRequiredInFlow(ctx, auth.user.id, decision.snapshot);
        return;
      }
    }
    await ctx.reply(error.message, buildPaymentRequiredKeyboard());
  };

  bot.on('callback_query', requirePrivateUser, async (ctx) => {
    const auth = extractAuthenticatedContext(ctx, baseLogger);
    if (!auth) {
      await acknowledgeCallback(ctx);
      return;
    }

    const rawData = getCallbackDataString(ctx);
    const parsed = rawData ? parseCallbackData(rawData) : null;

    if (!parsed) {
      await acknowledgeCallback(ctx, 'Action not recognized');
      await replyDefaultMenuOrGate(ctx, auth, UX_MESSAGES.INVALID_CALLBACK);
      return;
    }

    try {
      if (parsed.type === 'menu') {
        await acknowledgeCallback(ctx);
        await menuHandlers.handleMenuAction(ctx, parsed.action);
        return;
      }

      if (parsed.type === 'credit_pack') {
        await acknowledgeCallback(ctx, 'Checking account access…');
        await menuHandlers.startCreditPackPurchase(ctx, parsed.packId);
        return;
      }

      if (parsed.type === 'credit_history_page') {
        await acknowledgeCallback(ctx);
        await menuHandlers.showCreditHistory(ctx, parsed.page);
        return;
      }

      if (parsed.type === 'invoices_page') {
        await acknowledgeCallback(ctx);
        await menuHandlers.showInvoices(ctx, parsed.page);
        return;
      }

      if (parsed.type === 'invoice_detail') {
        await acknowledgeCallback(ctx);
        await menuHandlers.showInvoiceDetails(ctx, parsed.orderId);
        return;
      }

      if (parsed.type === 'payment_history_page') {
        await acknowledgeCallback(ctx);
        await menuHandlers.showPaymentHistory(ctx, parsed.page);
        return;
      }

      if (parsed.type === 'payment_order_status') {
        await acknowledgeCallback(ctx);
        await menuHandlers.showInvoiceDetails(ctx, parsed.orderId);
        return;
      }

      if (parsed.type === 'destinations_page') {
        await acknowledgeCallback(ctx);
        await menuHandlers.showDestinations(ctx, parsed.page);
        return;
      }

      if (parsed.type === 'language_settings_page') {
        await acknowledgeCallback(ctx);
        await menuHandlers.showLanguageSettings(ctx, parsed.page);
        return;
      }

      if (parsed.type === 'destination') {
        await acknowledgeCallback(ctx);
        await menuHandlers.handleDestinationAction(
          ctx,
          parsed.action,
          parsed.destinationId,
          parsed.returnPage,
        );
        return;
      }

      if (parsed.type === 'history_page') {
        await acknowledgeCallback(ctx);
        await menuHandlers.showHistory(ctx, parsed.filter, parsed.page);
        return;
      }

      if (parsed.type === 'delivery_detail') {
        await acknowledgeCallback(ctx);
        await menuHandlers.showDeliveryDetails(ctx, parsed.deliveryId, parsed.filter, parsed.page);
        return;
      }

      if (parsed.type === 'delivery_retry') {
        await acknowledgeCallback(ctx, 'Checking delivery eligibility…');
        await menuHandlers.retryDelivery(ctx, parsed.deliveryId, parsed.filter, parsed.page);
        return;
      }

      if (parsed.type === 'flow_cancel') {
        await acknowledgeCallback(ctx, 'Cancelled');
        await menuHandlers.cancelActiveFlow(ctx);
        return;
      }

      // Password-protected administrator callbacks MUST remain independent of user payment state.
      if (
        parsed.type === 'admin_menu' ||
        parsed.type === 'admin_user' ||
        parsed.type === 'admin_wallet_page' ||
        parsed.type === 'admin_package' ||
        parsed.type === 'admin_audit_page' ||
        parsed.type === 'admin_payments' ||
        parsed.type === 'admin_invoices_list' ||
        parsed.type === 'admin_invoices_user' ||
        parsed.type === 'admin_invoices_date' ||
        parsed.type === 'admin_invoice_detail' ||
        parsed.type === 'admin_invoice_reverify' ||
        parsed.type === 'admin_invoice_reconcile' ||
        parsed.type === 'admin_invoice_audit' ||
        parsed.type === 'admin_confirm' ||
        parsed.type === 'admin_cancel'
      ) {
        await acknowledgeCallback(ctx);
        if (!adminHandlers) {
          await replyDefaultMenuOrGate(
            ctx,
            auth,
            'Administrator access is disabled because ADMIN_PASSWORD is not configured on the server.',
          );
          return;
        }
        await adminHandlers.handleAdminCallback(ctx, parsed);
        return;
      }

      if (
        parsed.type === 'flow_confirm' &&
        parsed.decision === 'yes' &&
        invoiceCreationGuard.isFlowConsumed(auth.user.id, parsed.flowId)
      ) {
        await acknowledgeCallback(ctx, 'Already processed');
        await ctx.reply(UX_MESSAGES.INVOICE_ALREADY_PROCESSED, buildBuyCreditsMenuKeyboard());
        return;
      }

      const session = await sessionStore.get(auth.telegramUserId);

      if (!isOwnedActiveFlow(session, auth.user.id, parsed.flowId)) {
        await acknowledgeCallback(ctx, 'Action expired');
        await replyDefaultMenuOrGate(ctx, auth, UX_MESSAGES.STALE_ACTION);
        return;
      }

      if (parsed.type === 'flow_language') {
        const access = await guardBotFeatureAccessInFlow(ctx, auth, 'flow_language');
        if (!access.allowed) {
          await acknowledgeCallback(ctx, access.ackText);
          return;
        }
        if (session.step === 'add_destination:awaiting_language') {
          const meta = buildSessionMetadata(
            auth.user.id,
            auth.telegramUserId,
            undefined,
            session.flowId,
          );
          await sessionStore.set(auth.telegramUserId, {
            ...meta,
            step: 'add_destination:awaiting_confirmation',
            verifiedChannel: session.verifiedChannel,
            targetLanguage: parsed.languageCode,
          });

          await acknowledgeCallback(ctx, `Selected ${parsed.languageCode.toUpperCase()}`);
          await ctx.reply(
            buildAddDestinationConfirmMessage(session.verifiedChannel, parsed.languageCode),
            buildConfirmationKeyboard(meta.flowId, 'Confirm Destination'),
          );
          return;
        }

        if (session.step === 'change_destination_language:awaiting_language') {
          if (!destinationService) {
            await acknowledgeCallback(ctx);
            await ctx.reply(UX_MESSAGES.TEMPORARY_ERROR, buildBackToMenuKeyboard());
            return;
          }

          await acknowledgeCallback(ctx, `Updated to ${parsed.languageCode.toUpperCase()}`);
          await sessionStore.clear(auth.telegramUserId);

          try {
            const updated = await destinationService.changeLanguage(
              session.destinationId,
              auth.user.id,
              parsed.languageCode,
            );
            await ctx.reply(
              buildDestinationLanguageUpdatedMessage(updated),
              buildDestinationDetailKeyboard(updated, session.returnPage),
            );
          } catch (error) {
            if (error instanceof NotFoundError) {
              await ctx.reply(UX_MESSAGES.DESTINATION_NOT_FOUND, buildBackToMenuKeyboard());
              return;
            }
            throw error;
          }
          return;
        }

        await acknowledgeCallback(ctx, 'Action expired');
        await replyDefaultMenuOrGate(ctx, auth, UX_MESSAGES.STALE_ACTION);
        return;
      }

      // flow_confirm
      if (parsed.decision === 'no') {
        await acknowledgeCallback(ctx, 'Cancelled');
        await sessionStore.clear(auth.telegramUserId);
        if (session.step === 'custom_credit_purchase:awaiting_confirmation') {
          const access = await guardBotFeatureAccessInFlow(
            ctx,
            auth,
            'custom_credit_purchase:cancel',
          );
          if (!access.allowed) {
            return;
          }
          await ctx.reply(
            'Credit purchase cancelled. No invoice was created.',
            buildBuyCreditsMenuKeyboard(),
          );
          return;
        }
        await replyDefaultMenuOrGate(ctx, auth, UX_MESSAGES.CANCELLED_OPERATION);
        return;
      }

      if (session.step === 'custom_credit_purchase:awaiting_confirmation') {
        const buttonFingerprint = extractCallbackButtonFingerprint(ctx);
        if (invoiceCreationGuard.isFlowConsumed(auth.user.id, session.flowId)) {
          await acknowledgeCallback(ctx, 'Already processed');
          await ctx.reply(UX_MESSAGES.INVOICE_ALREADY_PROCESSED, buildBuyCreditsMenuKeyboard());
          return;
        }
        const acquired = invoiceCreationGuard.tryAcquire(auth.user.id, buttonFingerprint);
        if (!acquired.ok) {
          await acknowledgeCallback(
            ctx,
            acquired.reason === 'IN_FLIGHT' ? 'Creating invoice…' : 'Already processed',
          );
          await ctx.reply(
            acquired.reason === 'IN_FLIGHT'
              ? UX_MESSAGES.INVOICE_CREATION_IN_PROGRESS
              : UX_MESSAGES.INVOICE_ALREADY_PROCESSED,
            buildBuyCreditsMenuKeyboard(),
          );
          return;
        }

        try {
          // Consume the confirmation token and clear session BEFORE contacting Heleket
          // so concurrent or repeated taps on "Confirm Purchase" can never create duplicates.
          invoiceCreationGuard.markFlowConsumed(auth.user.id, session.flowId);
          await sessionStore.clear(auth.telegramUserId);

          const access = await guardBotFeatureAccessInFlow(
            ctx,
            auth,
            'flow_confirm:custom_credit_purchase:awaiting_confirmation',
          );
          if (!access.allowed) {
            await acknowledgeCallback(ctx, access.ackText);
            return;
          }

          if (!billingService || !entitlementService) {
            await acknowledgeCallback(ctx);
            await ctx.reply(UX_MESSAGES.TEMPORARY_ERROR, buildBackToMenuKeyboard());
            return;
          }

          await acknowledgeCallback(ctx, 'Creating Heleket invoice…');

          const result = await billingService.initiateCustomCreditPurchase(auth.user.id, {
            rawAmount: session.amountDecimal,
            currency: session.currency,
          });
          if (!result.ok) {
            if (
              result.reason === 'ACCOUNT_SUSPENDED' ||
              result.reason === 'PAYMENT_REQUIRED' ||
              result.reason === 'ALREADY_EXEMPT'
            ) {
              const snapshot = await entitlementService.getAccountEntitlement(auth.user.id);
              await ctx.reply(result.userMessage, buildAccountMenuKeyboard(snapshot));
              return;
            }
            await ctx.reply(
              `Unable to create invoice:\n${result.userMessage}`,
              buildCustomPurchaseRetryKeyboard(),
            );
            return;
          }

          if (buttonFingerprint) {
            invoiceCreationGuard.markButtonProcessed(auth.user.id, buttonFingerprint);
          }

          await ctx.reply(
            buildCustomCreditInvoiceMessage(result),
            buildPaymentInvoiceKeyboard(result.paymentUrl, 'buy_credits', result.order.id),
          );
          return;
        } finally {
          acquired.release();
        }
      }

      const access = await guardBotFeatureAccessInFlow(ctx, auth, `flow_confirm:${session.step}`);
      if (!access.allowed) {
        await acknowledgeCallback(ctx, access.ackText);
        return;
      }

      await acknowledgeCallback(ctx, 'Confirmed');
      await sessionStore.clear(auth.telegramUserId);

      if (session.step === 'connect_source:awaiting_confirmation') {
        if (!sourceService) {
          await ctx.reply(UX_MESSAGES.TEMPORARY_ERROR, buildBackToMenuKeyboard());
          return;
        }

        try {
          const result = await sourceService.connectOrReplaceSource({
            userId: auth.user.id,
            actorTelegramUserId: auth.telegramUserId,
            telegramChannelId: session.verifiedChannel.telegramChannelId,
            allowReplace: session.replaceExisting,
          });

          await ctx.reply(
            buildSourceConnectedSuccessMessage(
              result.source,
              result.replacedSource,
              result.alreadyConnected,
            ),
            buildSourceManagementKeyboard(true),
          );
        } catch (error) {
          if (error instanceof ConflictError) {
            await ctx.reply(error.message, buildSourceManagementKeyboard(true));
            return;
          }
          throw error;
        }
        return;
      }

      if (session.step === 'remove_source:awaiting_confirmation') {
        if (!sourceService) {
          await ctx.reply(UX_MESSAGES.TEMPORARY_ERROR, buildBackToMenuKeyboard());
          return;
        }

        const removed = await sourceService.removeCurrentSource(auth.user.id);
        await ctx.reply(buildSourceRemovedMessage(removed), buildSourceManagementKeyboard(false));
        return;
      }

      if (session.step === 'add_destination:awaiting_confirmation') {
        if (!destinationService) {
          await ctx.reply(UX_MESSAGES.TEMPORARY_ERROR, buildBackToMenuKeyboard());
          return;
        }

        try {
          const created = await destinationService.addVerifiedDestination({
            userId: auth.user.id,
            actorTelegramUserId: auth.telegramUserId,
            telegramChannelId: session.verifiedChannel.telegramChannelId,
            targetLanguage: session.targetLanguage,
          });

          await ctx.reply(
            buildDestinationAddedSuccessMessage(created),
            buildDestinationDetailKeyboard(created),
          );
        } catch (error) {
          if (error instanceof ConflictError || error instanceof AppError) {
            await ctx.reply(error.message, buildBackToMenuKeyboard());
            return;
          }
          throw error;
        }
        return;
      }

      if (session.step === 'remove_destination:awaiting_confirmation') {
        if (!destinationService) {
          await ctx.reply(UX_MESSAGES.TEMPORARY_ERROR, buildBackToMenuKeyboard());
          return;
        }

        try {
          const removed = await destinationService.removeDestination(
            session.destinationId,
            auth.user.id,
          );
          const returnPage = session.returnPage ?? 1;
          const remainingPage = destinationService.listDestinationsPage
            ? await destinationService.listDestinationsPage(auth.user.id, { page: returnPage })
            : paginateDestinationList(await destinationService.listDestinations(auth.user.id), {
                page: returnPage,
              });
          await ctx.reply(
            buildDestinationRemovedMessage(removed),
            buildDestinationsListKeyboard(remainingPage),
          );
        } catch (error) {
          if (error instanceof NotFoundError) {
            await ctx.reply(UX_MESSAGES.DESTINATION_NOT_FOUND, buildBackToMenuKeyboard());
            return;
          }
          throw error;
        }
        return;
      }

      if (session.step === 'pause_distribution:awaiting_confirmation') {
        const result = await dashboardService.pauseDistribution(auth.user.id);
        await ctx.reply(buildPauseResultMessage(result), buildBackToMenuKeyboard());
        return;
      }

      if (session.step === 'resume_distribution:awaiting_confirmation') {
        if (entitlementService) {
          const eligibility = await entitlementService.checkDistributionEligibility({
            userId: auth.user.id,
          });
          if (!eligibility.eligible) {
            await ctx.reply(
              eligibility.userMessage,
              eligibility.reason === 'INSUFFICIENT_CREDITS'
                ? buildZeroCreditsNotificationKeyboard()
                : buildBackToMenuKeyboard(),
            );
            return;
          }
        }
        const result = await dashboardService.resumeDistribution(auth.user.id, auth.telegramUserId);
        await ctx.reply(buildResumeResultMessage(result), buildBackToMenuKeyboard());
        return;
      }

      await replyDefaultMenuOrGate(ctx, auth, UX_MESSAGES.STALE_ACTION);
    } catch (error) {
      if (error instanceof AccessDeniedError) {
        await acknowledgeCallback(ctx, 'Access restricted');
        await handleAccessDeniedErrorInFlow(ctx, auth, error);
        return;
      }
      auth.logger.error(
        { userId: auth.user.id, err: sanitizeErrorForLog(error) },
        'Error handling Telegram callback query',
      );
      await acknowledgeCallback(ctx);
      await ctx.reply(UX_MESSAGES.TEMPORARY_ERROR, buildBackToMenuKeyboard());
    }
  });

  bot.on('message', requirePrivateUser, async (ctx) => {
    const auth = extractAuthenticatedContext(ctx, baseLogger);
    if (!auth) {
      return;
    }

    try {
      const text = getMessageText(ctx);
      const forwardedChannelId = extractForwardedChannelId(ctx);
      const session = await sessionStore.get(auth.telegramUserId);

      // Handle administrator password entry BEFORE slash checks, payment gates, validation, or logging.
      if (session?.step === 'admin_login:awaiting_password') {
        if (!adminHandlers) {
          await sessionStore.clear(auth.telegramUserId);
          await replyDefaultMenuOrGate(
            ctx,
            auth,
            'Administrator access is disabled because ADMIN_PASSWORD is not configured on the server.',
          );
          return;
        }
        await adminHandlers.handlePasswordSubmission(ctx, text ?? '');
        return;
      }

      if (text?.trim().startsWith('/') && !forwardedChannelId) {
        await replyDefaultMenuOrGate(
          ctx,
          auth,
          'Unrecognized command. Use /menu to open the configuration dashboard or /help for all available commands.',
        );
        return;
      }

      if (!session) {
        await replyDefaultMenuOrGate(ctx, auth, UX_MESSAGES.UNEXPECTED_MESSAGE_IDLE);
        return;
      }

      if (session.step === 'connect_source:awaiting_channel') {
        const access = await guardBotFeatureAccessInFlow(ctx, auth, 'connect_source:channel');
        if (!access.allowed) {
          return;
        }
        let lookupIdentifier: string | null = forwardedChannelId;

        if (!lookupIdentifier) {
          if (text === null) {
            await ctx.reply(
              'Please send a channel @username, a public t.me link, or a numeric chat ID (e.g. -1001234567890 for private channels/supergroups or -123456789 for basic groups) — or tap Cancel.',
              buildCancelFlowKeyboard(),
            );
            return;
          }

          const validated = parseChannelIdentifier(text);
          if (!validated.ok) {
            await ctx.reply(
              `Invalid channel information: ${validated.reason}\n\nPlease try again or tap Cancel.`,
              buildCancelFlowKeyboard(),
            );
            return;
          }
          lookupIdentifier = validated.channel.normalizedValue;
        }

        if (!sourceService) {
          await ctx.reply(UX_MESSAGES.TEMPORARY_ERROR, buildBackToMenuKeyboard());
          return;
        }

        const verification = await sourceService.verifyCandidateSource(
          auth.user.id,
          lookupIdentifier,
          auth.telegramUserId,
        );
        if (!verification.ok) {
          if (verification.reason === 'ACCESS_DENIED') {
            await sessionStore.clear(auth.telegramUserId);
            await replyDefaultMenuOrGate(ctx, auth, verification.userMessage);
            return;
          }
          await ctx.reply(
            `Channel verification failed:\n${verification.userMessage}\n\nFix the issue and send the channel again, or tap Cancel.`,
            buildCancelFlowKeyboard(),
          );
          return;
        }

        if (verification.isSameAsCurrent && verification.existingSource) {
          await sessionStore.clear(auth.telegramUserId);
          await ctx.reply(
            buildSourceConnectedSuccessMessage(verification.existingSource, null, true),
            buildSourceManagementKeyboard(true),
          );
          return;
        }

        const verifiedCandidate = {
          telegramChannelId: verification.channel.telegramChannelId,
          title: verification.channel.title,
          username: verification.channel.username,
          isPrivate: verification.channel.isPrivate,
          ...(verification.channel.chatType ? { chatType: verification.channel.chatType } : {}),
        };
        const replaceExisting = Boolean(verification.existingSource);
        const previousSourceTitle = verification.existingSource?.title ?? null;

        const meta = buildSessionMetadata(
          auth.user.id,
          auth.telegramUserId,
          undefined,
          session.flowId,
        );
        await sessionStore.set(auth.telegramUserId, {
          ...meta,
          step: 'connect_source:awaiting_confirmation',
          verifiedChannel: verifiedCandidate,
          replaceExisting,
          previousSourceTitle,
        });

        await ctx.reply(
          buildConnectSourceConfirmMessage(verifiedCandidate, previousSourceTitle),
          buildConfirmationKeyboard(
            meta.flowId,
            replaceExisting ? 'Confirm Replacement' : 'Confirm Registration',
          ),
        );
        return;
      }

      if (session.step === 'add_destination:awaiting_channel') {
        const access = await guardBotFeatureAccessInFlow(ctx, auth, 'add_destination:channel');
        if (!access.allowed) {
          return;
        }
        let lookupIdentifier: string | null = forwardedChannelId;

        if (!lookupIdentifier) {
          if (text === null) {
            await ctx.reply(
              'Please send a channel @username, a public t.me link, or a numeric chat ID (e.g. -1001234567890 for private channels/supergroups or -123456789 for basic groups) — or tap Cancel.',
              buildCancelFlowKeyboard(),
            );
            return;
          }

          const validated = parseChannelIdentifier(text);
          if (!validated.ok) {
            await ctx.reply(
              `Invalid channel information: ${validated.reason}\n\nPlease try again or tap Cancel.`,
              buildCancelFlowKeyboard(),
            );
            return;
          }
          lookupIdentifier = validated.channel.normalizedValue;
        }

        if (!destinationService) {
          await ctx.reply(UX_MESSAGES.TEMPORARY_ERROR, buildBackToMenuKeyboard());
          return;
        }

        const verification = await destinationService.verifyCandidateDestination(
          auth.user.id,
          lookupIdentifier,
          auth.telegramUserId,
        );
        if (!verification.ok) {
          if (verification.reason === 'ACCESS_DENIED') {
            await sessionStore.clear(auth.telegramUserId);
            await replyDefaultMenuOrGate(ctx, auth, verification.userMessage);
            return;
          }
          await ctx.reply(
            `Destination verification failed:\n${verification.userMessage}\n\nFix the issue and send the channel again, or tap Cancel.`,
            buildCancelFlowKeyboard(),
          );
          return;
        }

        const verifiedCandidate = {
          telegramChannelId: verification.channel.telegramChannelId,
          title: verification.channel.title,
          username: verification.channel.username,
          isPrivate: verification.channel.isPrivate,
          ...(verification.channel.chatType ? { chatType: verification.channel.chatType } : {}),
        };

        const meta = buildSessionMetadata(
          auth.user.id,
          auth.telegramUserId,
          undefined,
          session.flowId,
        );
        await sessionStore.set(auth.telegramUserId, {
          ...meta,
          step: 'add_destination:awaiting_language',
          verifiedChannel: verifiedCandidate,
        });

        await ctx.reply(
          buildAddDestinationLanguagePromptMessage(verifiedCandidate),
          buildLanguagePickerKeyboard(meta.flowId),
        );
        return;
      }

      if (text === null) {
        await ctx.reply(UX_MESSAGES.UNEXPECTED_NON_TEXT_IN_FLOW, buildCancelFlowKeyboard());
        return;
      }

      const safeText = interactiveTextInputSchema.safeParse(text);
      if (!safeText.success) {
        await ctx.reply(
          `Invalid input: ${safeText.error.issues[0]?.message ?? 'Please enter valid text.'}\n\nPlease try again or tap Cancel.`,
          buildCancelFlowKeyboard(),
        );
        return;
      }

      // Password-protected administrator flows MUST remain independent of user payment state.
      if (session.step.startsWith('admin_')) {
        if (!adminHandlers) {
          await sessionStore.clear(auth.telegramUserId);
          await replyDefaultMenuOrGate(
            ctx,
            auth,
            'Administrator access is disabled because ADMIN_PASSWORD is not configured on the server.',
          );
          return;
        }
        await adminHandlers.handleAdminConversationMessage(ctx, session, safeText.data);
        return;
      }

      if (session.step === 'add_destination:awaiting_language') {
        const access = await guardBotFeatureAccessInFlow(ctx, auth, 'add_destination:language');
        if (!access.allowed) {
          return;
        }
        const language = findSupportedLanguage(safeText.data);
        if (!language) {
          const validCodes = SUPPORTED_LANGUAGES.map((item) => item.displayCode).join(', ');
          await ctx.reply(
            `Unsupported language code. Select one from the buttons below or enter one of: ${validCodes} (or a supported BCP-47 variant such as pt-BR).`,
            buildLanguagePickerKeyboard(session.flowId),
          );
          return;
        }

        const meta = buildSessionMetadata(
          auth.user.id,
          auth.telegramUserId,
          undefined,
          session.flowId,
        );
        await sessionStore.set(auth.telegramUserId, {
          ...meta,
          step: 'add_destination:awaiting_confirmation',
          verifiedChannel: session.verifiedChannel,
          targetLanguage: language.code,
        });

        await ctx.reply(
          buildAddDestinationConfirmMessage(session.verifiedChannel, language.code),
          buildConfirmationKeyboard(meta.flowId, 'Confirm Destination'),
        );
        return;
      }

      if (session.step === 'change_destination_language:awaiting_language') {
        const access = await guardBotFeatureAccessInFlow(
          ctx,
          auth,
          'change_destination_language:language',
        );
        if (!access.allowed) {
          return;
        }
        const language = findSupportedLanguage(safeText.data);
        if (!language) {
          const validCodes = SUPPORTED_LANGUAGES.map((item) => item.displayCode).join(', ');
          await ctx.reply(
            `Unsupported language code. Select one from the buttons below or enter one of: ${validCodes} (or a supported BCP-47 variant such as pt-BR).`,
            buildLanguagePickerKeyboard(session.flowId),
          );
          return;
        }

        if (!destinationService) {
          await ctx.reply(UX_MESSAGES.TEMPORARY_ERROR, buildBackToMenuKeyboard());
          return;
        }

        await sessionStore.clear(auth.telegramUserId);
        try {
          const updated = await destinationService.changeLanguage(
            session.destinationId,
            auth.user.id,
            language.code,
          );
          await ctx.reply(
            buildDestinationLanguageUpdatedMessage(updated),
            buildDestinationDetailKeyboard(updated, session.returnPage),
          );
        } catch (error) {
          if (error instanceof NotFoundError) {
            await ctx.reply(UX_MESSAGES.DESTINATION_NOT_FOUND, buildBackToMenuKeyboard());
            return;
          }
          throw error;
        }
        return;
      }

      if (session.step === 'custom_credit_purchase:awaiting_amount') {
        const access = await guardBotFeatureAccessInFlow(
          ctx,
          auth,
          'custom_credit_purchase:amount',
        );
        if (!access.allowed) {
          return;
        }
        if (!billingService || !entitlementService) {
          await sessionStore.clear(auth.telegramUserId);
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

        const quote = await billingService.quoteCustomCreditPurchase({
          rawAmount: safeText.data,
          currency: rules.currency,
        });
        if (!quote.ok) {
          const retryMeta = buildSessionMetadata(
            auth.user.id,
            auth.telegramUserId,
            undefined,
            session.flowId,
          );
          await sessionStore.set(auth.telegramUserId, {
            ...retryMeta,
            step: 'custom_credit_purchase:awaiting_amount',
          });
          await ctx.reply(
            buildCustomCreditValidationErrorMessage(quote.message, rules),
            buildCustomAmountPromptKeyboard(),
          );
          return;
        }

        const meta = buildSessionMetadata(
          auth.user.id,
          auth.telegramUserId,
          undefined,
          session.flowId,
        );
        await sessionStore.set(auth.telegramUserId, {
          ...meta,
          step: 'custom_credit_purchase:awaiting_confirmation',
          amountDecimal: quote.amountDecimal,
          amountCents: quote.amountCents,
          currency: quote.currency,
          credits: quote.credits,
          creditsPerUsd: quote.creditsPerUsd,
        });

        await ctx.reply(
          buildCustomCreditConfirmMessage({
            amountCents: quote.amountCents,
            currency: quote.currency,
            credits: quote.credits,
            creditsPerUsd: quote.creditsPerUsd,
          }),
          buildConfirmationKeyboard(meta.flowId, 'Confirm Purchase'),
        );
        return;
      }

      // Confirmation steps expect an inline button click or /cancel; still verify active access first.
      const access = await guardBotFeatureAccessInFlow(ctx, auth, `conversation:${session.step}`);
      if (!access.allowed) {
        return;
      }
      await ctx.reply(
        'Please use the Confirm or Cancel buttons above, or send /cancel to abort.',
        buildConfirmationKeyboard(
          session.flowId,
          session.step === 'custom_credit_purchase:awaiting_confirmation'
            ? 'Confirm Purchase'
            : 'Confirm',
        ),
      );
    } catch (error) {
      if (error instanceof AccessDeniedError) {
        await handleAccessDeniedErrorInFlow(ctx, auth, error);
        return;
      }
      auth.logger.error(
        { userId: auth.user.id, err: sanitizeErrorForLog(error) },
        'Error handling private conversation message',
      );
      await ctx.reply(UX_MESSAGES.TEMPORARY_ERROR, buildBackToMenuKeyboard());
    }
  });
}
