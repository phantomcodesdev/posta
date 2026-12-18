import {
  REGIONAL_LANGUAGE_VARIANTS,
  SUPPORTED_LANGUAGES,
  formatLanguageLabel,
} from '../config/languages.js';
import {
  AccountAccessState,
  CreditTransactionType,
  DestinationStatus,
  InvoiceType,
  PaymentOrderKind,
  PaymentOrderStatus,
  SourceStatus,
  type CreditTransaction,
  type Destination,
  type PaymentOrder,
  type Source,
  type User,
} from '../generated/prisma/client.js';
import type { DeliveryHistoryItem } from '../repositories/delivery.repository.js';
import {
  paginateDestinationList,
  type PaginatedDestinations,
} from '../repositories/destination.repository.js';
import {
  buildPaymentRequiredAccessMessage,
  centsToDecimalString,
  formatCurrencyCents,
  isOpenInvoiceStatus,
  isPaidInvoiceStatus,
  type AccountEntitlementSnapshot,
  type CreditNotificationEvent,
  type CreditPackDefinition,
  type CreditPackPurchaseInitResult,
  type CreditPurchaseRulesSnapshot,
  type CustomCreditPurchaseInitResult,
  type LifetimePurchaseInitResult,
  type PaginatedCreditHistory,
  type PaginatedPaymentHistory,
} from '../services/billing/index.js';
import type {
  DeliveryDetailView,
  ManualRetryResult,
  PaginatedDeliveryHistory,
  UserDistributionStatistics,
} from '../services/reporting/reporting.service.js';
import type {
  BulkDestinationStatusResult,
  DistributionStatusSummary,
  LanguageSettingsOverview,
  PaginatedLanguageSettingsOverview,
} from '../services/user/dashboard.service.js';
import type { ChannelVerificationResult } from '../telegram/permissions.js';
import { redactSecrets } from '../utils/redact.js';
import type { VerifiedChannelCandidate } from './session/session.types.js';

export const UX_MESSAGES = {
  TEMPORARY_ERROR: 'The service is temporarily unavailable. Please try again in a moment.',
  INACTIVE_ACCOUNT:
    'Your account is currently inactive. Please contact support if you believe this is a mistake.',
  CANCELLED_OPERATION: 'Operation cancelled. Returning to your main menu.',
  NOTHING_TO_CANCEL: 'There is no active operation to cancel.',
  STALE_ACTION:
    'This menu action has expired or is no longer active. Please use the latest menu below.',
  INVALID_CALLBACK: 'That button action is not recognized. Please use the menu below.',
  DESTINATION_NOT_FOUND: 'That destination channel was not found in your account.',
  DELIVERY_NOT_FOUND: 'That delivery record was not found in your account.',
  PAYMENT_ORDER_NOT_FOUND: 'That payment order was not found in your account.',
  INVOICE_CREATION_IN_PROGRESS:
    'Your invoice request is already being processed. Please wait a moment without tapping again.',
  INVOICE_ALREADY_PROCESSED:
    'That purchase button was already used. Open My Invoices to view your invoice or create a new one.',
  UNEXPECTED_MESSAGE_IDLE:
    'I did not expect a plain message right now. Use /menu to open the configuration dashboard or /help to see all commands.',
  UNEXPECTED_NON_TEXT_IN_FLOW:
    'Please send a text message with the requested information, or tap Cancel / send /cancel.',
  MISSING_PERMISSIONS_GUIDE: [
    'Required Telegram Chat Permissions:',
    '- Source channel: Add this bot as a Channel Administrator so Telegram delivers new channel_post updates (group privacy mode does not apply to channels).',
    '- Source group/supergroup: Add this bot as a Group Administrator, or add it as a member with Group Privacy Mode disabled in @BotFather (/setprivacy → Disable).',
    '- Destination channel: Add this bot as a Channel Administrator with the "Post Messages" permission enabled.',
    '- Destination group/supergroup: Add this bot to the group with permission to send messages (or as a Group Administrator).',
  ].join('\n'),
  SOURCE_ADMIN_SETUP_STEPS: [
    'How to prepare your source channel or group:',
    '1. Channels (public or private): Open Channel Settings → Administrators → Add Administrator, select this bot, and save ("Post Messages" is not required on a source channel).',
    '2. Groups & supergroups (public or private): Add this bot as a Group Administrator (recommended), or add it as a member with Group Privacy Mode disabled in @BotFather.',
  ].join('\n'),
  DESTINATION_ADMIN_SETUP_STEPS: [
    'How to prepare a destination channel or group:',
    '1. Channels (public or private): Open Channel Settings → Administrators → Add Administrator, select this bot, enable "Post Messages", and save.',
    '2. Groups & supergroups (public or private): Add this bot to the group and ensure it has permission to send messages (or promote it to Group Administrator).',
  ].join('\n'),
  DUPLICATE_REGISTRATION_NOTICE:
    'That channel is already registered under your account. Choose another channel or manage your existing configuration.',
  LIFETIME_ACCESS_OFFER_NOTICE:
    'Purchase lifetime access for $500 with a one-time payment. Your purchase includes 2,000 complimentary distribution credits. You can purchase additional credits whenever you need them.',
} as const;

export function buildWelcomeMenuMessage(firstName?: string | null, isNewUser = false): string {
  const greeting =
    firstName && firstName.trim().length > 0 ? `Welcome, ${firstName.trim()}!` : 'Welcome!';

  const accountLine = isNewUser
    ? 'Your isolated account has been created.'
    : 'Your configuration workspace is ready.';

  return [
    greeting,
    accountLine,
    '',
    'Use the menu below to manage your source channel, destination channels, target languages, and distribution status.',
    'All configurations are private and strictly isolated to your Telegram account.',
  ].join('\n');
}

export function buildMainMenuMessage(firstName?: string | null): string {
  const header =
    firstName && firstName.trim().length > 0 ? `Main Menu — ${firstName.trim()}` : 'Main Menu';

  return [
    header,
    '',
    'Select an action below or use commands directly (/source, /destinations, /status, /stats, /history, /pause, /resume, /help, /cancel).',
  ].join('\n');
}

export function buildHelpInstructionsMessage(): string {
  return [
    'Help and Support — Telegram Channel Distribution Bot',
    '',
    'Available Commands:',
    '/start - Initialize your account and open the main menu',
    '/menu - Open the interactive configuration menu',
    '/account - View My Account, access status, and lifetime access',
    '/credits - View your credit balance and credit transaction history',
    '/invoices - View your invoices and reopen active payment links',
    '/payments - View your completed payment history',
    '/source - View or manage your connected source channel',
    '/destinations - View and manage your destination channels',
    '/status - View your current distribution status and summary',
    '/stats - View your distribution statistics and report',
    '/history - View paginated delivery history, details, and retry failed deliveries',
    '/pause - Pause active destination deliveries',
    '/resume - Resume paused destination deliveries',
    '/cancel - Cancel the current step and return to the menu',
    '/help - Show this help and support reference',
    '',
    'Billing & Credits:',
    '- Lifetime access is a one-time $500 payment via Heleket and includes 2,000 complimentary distribution credits.',
    '- Additional credits are purchased separately at the fixed rate of $10 = 1,000 credits (1 credit per successful destination delivery).',
    '- Access and credits activate automatically after verified Heleket payment confirmation.',
    '',
    UX_MESSAGES.MISSING_PERMISSIONS_GUIDE,
    '',
    'Privacy & Security: Configuration commands only work in a private direct chat with this bot.',
  ].join('\n');
}

export function buildDistributionSettingsMessage(summary: DistributionStatusSummary): string {
  const sourceLabel = summary.activeSource
    ? `${summary.activeSource.title} (${summary.activeSource.status})`
    : 'Not connected';

  return [
    'Distribution Settings',
    '',
    `Source Channel: ${sourceLabel}`,
    `Active Destinations: ${summary.activeDestinations} of ${summary.totalDestinations}`,
    `Paused Destinations: ${summary.pausedDestinations}`,
    `Permission Error Destinations: ${summary.permissionErrorDestinations}`,
    '',
    'Choose a distribution setting or action below:',
  ].join('\n');
}

export function buildSourceOverviewMessage(activeSource: Source | null): string {
  if (!activeSource) {
    return [
      'Source Channel Management',
      '',
      'Status: No active source channel connected.',
      'Each user can connect 1 active source channel at a time (multiple users may independently subscribe to the same channel).',
      '',
      UX_MESSAGES.SOURCE_ADMIN_SETUP_STEPS,
    ].join('\n');
  }

  const handle = activeSource.username
    ? `@${activeSource.username}`
    : 'Private channel (no public @username)';
  const verifiedLabel = activeSource.verifiedAt
    ? `${activeSource.verifiedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`
    : 'Not yet verified';
  const statusWarning =
    activeSource.status === SourceStatus.PERMISSION_ERROR
      ? '\nAction needed: Bot permissions were lost or changed. Restore Administrator access in Telegram and tap "Verify Access Again".'
      : '';

  return [
    'Source Channel Management',
    '',
    `Title: ${activeSource.title}`,
    `Handle: ${handle}`,
    `Channel ID: ${activeSource.telegramChannelId}`,
    `Registration Status: ${activeSource.status}`,
    `Last Verified: ${verifiedLabel}`,
    statusWarning,
  ]
    .filter((line, idx, arr) => !(idx === arr.length - 1 && line === ''))
    .join('\n');
}

function isPaginatedDestinations(
  input: PaginatedDestinations | readonly Destination[],
): input is PaginatedDestinations {
  return !Array.isArray(input);
}

function truncateDisplayTitle(title: string, maxLen = 64): string {
  const cleaned = title.replace(/\s+/g, ' ').trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

export function buildDestinationsOverviewMessage(
  input: PaginatedDestinations | readonly Destination[],
): string {
  const page = isPaginatedDestinations(input) ? input : paginateDestinationList(input);

  if (page.totalCount === 0) {
    return [
      'My Destination Channels',
      '',
      'You have no destination channels registered yet.',
      'Tap "Add Destination Channel" below to connect and verify your first destination channel.',
    ].join('\n');
  }

  const startIndex = (page.page - 1) * page.pageSize;
  const lines = page.items.map((destination, index) => {
    const num = startIndex + index + 1;
    const title = truncateDisplayTitle(destination.title, 64);
    const lang = formatLanguageLabel(destination.targetLanguage);
    const handle = destination.username
      ? `@${destination.username}`
      : destination.telegramChannelId;
    return `${num}. ${title} (${handle}) — ${lang} [${destination.status}]`;
  });

  const heading =
    page.totalPages > 1
      ? `My Destination Channels — Page ${page.page} of ${page.totalPages} (${page.totalCount} total)`
      : `My Destination Channels (${page.totalCount})`;

  return [
    heading,
    '',
    ...lines,
    '',
    'Select a destination below to view details, change its language, pause/resume, recheck permissions, or remove it.',
  ].join('\n');
}

export function buildDestinationDetailsMessage(destination: Destination): string {
  const handle = destination.username
    ? `@${destination.username}`
    : 'Private channel (no public @username)';
  const verifiedLabel = destination.lastVerifiedAt
    ? `${destination.lastVerifiedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`
    : 'Not yet verified';
  const warningLine =
    destination.status === DestinationStatus.PERMISSION_ERROR
      ? '\nAction needed: Posting permissions could not be verified. Enable "Post Messages" for this bot in Telegram and tap "Recheck Permissions".'
      : '';

  return [
    'Destination Channel Details',
    '',
    `Title: ${destination.title}`,
    `Handle: ${handle}`,
    `Channel ID: ${destination.telegramChannelId}`,
    `Target Language: ${formatLanguageLabel(destination.targetLanguage)}`,
    `Status: ${destination.status}`,
    `Posting Permission Verified: ${destination.botCanPost ? 'Yes' : 'No'}`,
    `Last Verified: ${verifiedLabel}`,
    warningLine,
  ]
    .filter((line, idx, arr) => !(idx === arr.length - 1 && line === ''))
    .join('\n');
}

export function buildLanguageSettingsMessage(
  overview: LanguageSettingsOverview | PaginatedLanguageSettingsOverview,
): string {
  const defaultSource = overview.settings?.defaultSourceLanguage ?? 'Auto-detect';
  const tone = overview.settings?.translationTone ?? 'default';
  const primaryCodes = SUPPORTED_LANGUAGES.map((lang) => lang.displayCode).join(', ');
  const regionalCodes = REGIONAL_LANGUAGE_VARIANTS.map((lang) => lang.displayCode).join(', ');
  const page = isPaginatedDestinations(overview.destinations)
    ? overview.destinations
    : paginateDestinationList(overview.destinations);
  const startIndex = (page.page - 1) * page.pageSize;

  const sectionHeader =
    page.totalPages > 1
      ? `Per-destination target languages (Page ${page.page} of ${page.totalPages}, ${page.totalCount} total):`
      : 'Per-destination target languages:';

  const destLines =
    page.totalCount === 0
      ? ['No destination channels configured yet.']
      : page.items.map(
          (dest, index) =>
            `${startIndex + index + 1}. ${truncateDisplayTitle(dest.title, 64)} → ${formatLanguageLabel(dest.targetLanguage)} [${dest.status}]`,
        );

  return [
    'Language Settings',
    '',
    `Default source language: ${defaultSource}`,
    `Translation tone: ${tone}`,
    `Primary languages: ${primaryCodes}`,
    `Supported regional BCP-47 variants: ${regionalCodes}`,
    '(Exact provider support is validated when the translation service is configured.)',
    '',
    sectionHeader,
    ...destLines,
  ].join('\n');
}

export function buildDistributionStatusMessage(summary: DistributionStatusSummary): string {
  const sourceLabel = summary.activeSource
    ? `${summary.activeSource.title} (${summary.activeSource.status})`
    : 'Not connected';

  return [
    'Distribution Status',
    '',
    `Source Channel: ${sourceLabel}`,
    `Destinations: ${summary.totalDestinations} total (${summary.activeDestinations} active, ${summary.pausedDestinations} paused, ${summary.permissionErrorDestinations} permission error)`,
    `Recent Deliveries (last 20): ${summary.recentDeliveriesCount} total (${summary.recentDeliveredCount} delivered, ${summary.recentFailedCount} failed)`,
  ].join('\n');
}

export function buildDeliveryHistoryMessage(items: readonly DeliveryHistoryItem[]): string {
  if (items.length === 0) {
    return ['Delivery History', '', 'No deliveries have been recorded for your account yet.'].join(
      '\n',
    );
  }

  const lines = items.map((item, index) => {
    const timestamp = item.createdAt.toISOString().slice(0, 16).replace('T', ' ');
    const lang = item.destination.targetLanguage.toUpperCase();
    const errorSuffix = item.lastError ? ` — Error: ${item.lastError}` : '';
    return `${index + 1}. [${item.status}] ${item.destination.title} (${lang}) @ ${timestamp} UTC${errorSuffix}`;
  });

  return ['Recent Delivery History', '', ...lines].join('\n');
}

function formatUtcTimestamp(date: Date | null): string {
  if (!date) {
    return 'Not yet delivered';
  }
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function truncateSafeError(raw: string | null, maxLen = 140): string | null {
  if (!raw || raw.trim().length === 0) {
    return null;
  }
  const clean = redactSecrets(raw.replace(/\s+/g, ' ').trim());
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function formatChannelHandle(title: string, username: string | null, channelId: string): string {
  const handle = username ? `@${username}` : channelId;
  return `${title} (${handle})`;
}

export function buildPaginatedDeliveryHistoryMessage(history: PaginatedDeliveryHistory): string {
  const heading =
    history.filter === 'failed'
      ? `Failed Deliveries — Page ${history.page} of ${history.totalPages} (${history.totalCount} failed)`
      : `Delivery History — Page ${history.page} of ${history.totalPages} (${history.totalCount} total)`;

  if (history.items.length === 0) {
    const emptyNote =
      history.filter === 'failed'
        ? 'Great news! You currently have no failed deliveries.'
        : 'No deliveries have been recorded for your account yet.\nOnce you connect a source channel and add destinations, processed posts will appear here.';
    return [heading, '', emptyNote].join('\n');
  }

  const startIndex = (history.page - 1) * history.pageSize;
  const blocks = history.items.map((item, idx) => {
    const num = startIndex + idx + 1;
    const langLabel = formatLanguageLabel(item.destination.targetLanguage);
    const isAlbum = Boolean(item.incomingMediaGroupId || item.incomingMessage.mediaGroupId);
    const sourceTag = isAlbum
      ? `Post #${item.incomingMessage.telegramMessageId} (Album)`
      : `Post #${item.incomingMessage.telegramMessageId} (${item.incomingMessage.messageType})`;
    const tsLabel = item.deliveredAt
      ? `Delivered: ${formatUtcTimestamp(item.deliveredAt)}`
      : `Recorded: ${formatUtcTimestamp(item.createdAt)}`;
    const errorSnippet = truncateSafeError(item.lastError, 110);

    const lines = [
      `${num}. [${item.status}] ${sourceTag}`,
      `   Source: ${item.incomingMessage.source.title}`,
      `   Destination: ${item.destination.title} — ${langLabel}`,
      `   ${tsLabel} | Attempts: ${item.attemptCount}`,
    ];
    if (errorSnippet) {
      lines.push(`   Error: ${errorSnippet}`);
    }
    return lines.join('\n');
  });

  return [
    heading,
    '',
    ...blocks,
    '',
    'Select any delivery below to inspect full details or retry an eligible failed delivery.',
  ].join('\n');
}

export function buildDeliveryDetailMessage(detail: DeliveryDetailView): string {
  const sourceRef = detail.incomingMessage.source.username
    ? `https://t.me/${detail.incomingMessage.source.username}/${detail.incomingMessage.telegramMessageId}`
    : `Channel ${detail.incomingMessage.telegramChannelId} / Message #${detail.incomingMessage.telegramMessageId}`;
  const contentKind =
    detail.incomingMediaGroupId || detail.incomingMessage.mediaGroupId
      ? `${detail.incomingMessage.messageType} (Media Album)`
      : detail.incomingMessage.messageType;
  const langLabel = formatLanguageLabel(detail.destination.targetLanguage);
  const errorText = truncateSafeError(detail.lastError, 260);
  const noteText = truncateSafeError(detail.reconciliationNote, 200);

  const lines = [
    'Delivery Details',
    '',
    `Delivery ID: ${detail.id}`,
    `Source Channel: ${formatChannelHandle(detail.incomingMessage.source.title, detail.incomingMessage.source.username, detail.incomingMessage.source.telegramChannelId)}`,
    `Source Message Ref: #${detail.incomingMessage.telegramMessageId} (${sourceRef})`,
    `Content Type: ${contentKind}`,
    `Destination Channel: ${formatChannelHandle(detail.destination.title, detail.destination.username, detail.destination.telegramChannelId)}`,
    `Target Language: ${langLabel}`,
    `Processing Status: ${detail.status}`,
    `Destination Status: ${detail.destination.status}`,
    `Received: ${formatUtcTimestamp(detail.incomingMessage.receivedAt)}`,
    `Delivery Time: ${formatUtcTimestamp(detail.deliveredAt)}`,
    `Attempts: ${detail.attemptCount}`,
  ];

  if (detail.telegramDestinationMessageId) {
    lines.push(`Destination Message ID: #${detail.telegramDestinationMessageId}`);
  }

  if (detail.translation) {
    const trState = detail.translation.sameLanguageBypass
      ? `${detail.translation.status} (same-language bypass)`
      : detail.translation.status;
    lines.push(`Translation Status: ${trState}`);
  }

  if (errorText) {
    lines.push(`Error Description: ${errorText}`);
  }

  if (noteText && noteText !== errorText) {
    lines.push(`Note: ${noteText}`);
  }

  if (detail.attempts.length > 0) {
    const attemptLines = detail.attempts.slice(0, 3).map((attempt) => {
      const codePart = attempt.errorCode ? ` (${attempt.errorCode})` : '';
      return `  - Attempt #${attempt.attemptNumber}: ${attempt.status}${codePart} @ ${formatUtcTimestamp(attempt.startedAt)}`;
    });
    lines.push('', 'Recent Attempts:', ...attemptLines);
  }

  if (detail.retryEligibility.eligible) {
    lines.push('', 'Manual Retry: Eligible — tap "Retry Delivery" below to re-queue safely.');
  } else if (detail.retryEligibility.userMessage) {
    lines.push('', `Manual Retry: ${detail.retryEligibility.userMessage}`);
  }

  return lines.join('\n');
}

export function buildUserStatisticsMessage(stats: UserDistributionStatistics): string {
  const sourceLabel = stats.activeSource
    ? formatChannelHandle(
        stats.activeSource.title,
        stats.activeSource.username,
        stats.activeSource.telegramChannelId,
      )
    : 'Not connected';
  const successRateLabel =
    stats.successRate !== null ? `${(stats.successRate * 100).toFixed(1)}%` : 'N/A';

  const recentSuccessLine = stats.mostRecentSuccessfulDelivery
    ? `${formatUtcTimestamp(stats.mostRecentSuccessfulDelivery.deliveredAt)} — ${stats.mostRecentSuccessfulDelivery.destinationTitle} (${formatLanguageLabel(stats.mostRecentSuccessfulDelivery.targetLanguage)}) from ${stats.mostRecentSuccessfulDelivery.sourceTitle} #${stats.mostRecentSuccessfulDelivery.sourceMessageId}`
    : 'None recorded yet';

  const destBreakdownParts = [`${stats.activeDestinations} active`];
  if (stats.pausedDestinations > 0) {
    destBreakdownParts.push(`${stats.pausedDestinations} paused`);
  }
  if (stats.permissionErrorDestinations > 0) {
    destBreakdownParts.push(`${stats.permissionErrorDestinations} permission error`);
  }

  const lines = [
    'Distribution Statistics & Report',
    '',
    `Current Distribution Status: ${stats.distributionStatusLabel}`,
    `Connected Source Channel: ${sourceLabel}`,
    `Active Destinations: ${stats.activeDestinations} of ${stats.totalDestinations} (${destBreakdownParts.join(', ')})`,
    '',
    `Total Posts Processed: ${stats.totalPostsProcessed} (of ${stats.totalPostsReceived} received)`,
    `Successful Deliveries: ${stats.successfulDeliveries}`,
    `Failed Deliveries: ${stats.failedDeliveries}`,
    `Delivery Success Rate: ${successRateLabel}`,
    `Translations Performed: ${stats.translationsPerformed}`,
  ];

  if (stats.inProgressDeliveries > 0) {
    lines.push(`In-Progress Deliveries: ${stats.inProgressDeliveries}`);
  }
  if (stats.uncertainDeliveries > 0) {
    lines.push(`Uncertain Deliveries: ${stats.uncertainDeliveries}`);
  }
  if (stats.skippedOrCancelledDeliveries > 0) {
    lines.push(`Skipped / Cancelled Deliveries: ${stats.skippedOrCancelledDeliveries}`);
  }

  lines.push('', `Most Recent Successful Delivery: ${recentSuccessLine}`);
  return lines.join('\n');
}

export function buildManualRetryResultMessage(result: ManualRetryResult): string {
  if (result.ok) {
    const stageNote =
      result.queuedStage === 'translation'
        ? 'Translation and delivery have been re-queued.'
        : 'Delivery has been re-queued.';
    return [
      'Manual Retry Queued',
      '',
      `Delivery ID: ${result.deliveryId}`,
      `Destination: ${result.destinationTitle} (${formatLanguageLabel(result.targetLanguage)})`,
      stageNote,
      'You can check its updated status in Delivery History shortly.',
    ].join('\n');
  }

  return ['Manual Retry Unavailable', '', result.userMessage].join('\n');
}

export function buildConnectSourcePromptMessage(
  existingSource: Source | null,
  replaceMode = false,
): string {
  const heading = replaceMode
    ? 'Replace Source Channel — Step 1 of 2'
    : 'Connect Source Channel — Step 1 of 2';

  const existingNote = existingSource
    ? [
        `Existing Configuration Notice: "${existingSource.title}" (${existingSource.telegramChannelId}) is currently your active source channel.`,
        'Only one active source channel is allowed per user. Continuing will ask you to confirm replacing it.',
        '',
      ]
    : [];

  return [
    heading,
    '',
    ...existingNote,
    UX_MESSAGES.SOURCE_ADMIN_SETUP_STEPS,
    '',
    'Now send one of the following:',
    '- Public channel or supergroup username (e.g. @my_source_channel) or public https://t.me/my_source_channel link',
    '- Numeric chat ID for private channels/supergroups (e.g. -1001234567890) or basic groups (e.g. -123456789)',
    '',
    'Send /cancel or tap Cancel at any time to abort.',
  ].join('\n');
}

function formatVerifiedChatTypeLabel(channel: VerifiedChannelCandidate): string {
  if (channel.chatType === 'group') {
    return 'Private Group';
  }
  if (channel.chatType === 'supergroup') {
    return channel.isPrivate ? 'Private Supergroup' : 'Public Supergroup';
  }
  return channel.isPrivate ? 'Private Channel' : 'Public Channel';
}

function formatVerifiedChatHandle(channel: VerifiedChannelCandidate): string {
  if (channel.username) {
    return `@${channel.username}`;
  }
  return channel.chatType === 'group' || channel.chatType === 'supergroup'
    ? 'Private group (no public @username)'
    : 'Private channel (no public @username)';
}

export function buildConnectSourceConfirmMessage(
  channel: VerifiedChannelCandidate,
  previousSourceTitle: string | null,
): string {
  const handle = formatVerifiedChatHandle(channel);
  const typeLabel = formatVerifiedChatTypeLabel(channel);
  const isGroup = channel.chatType === 'group' || channel.chatType === 'supergroup';
  const replaceWarning = previousSourceTitle
    ? [
        '',
        `Replacement Warning: Confirming will disconnect your current source "${previousSourceTitle}" and set "${channel.title}" as your new active source. Other users registered to the same source will not be affected.`,
      ]
    : [];

  return [
    'Connect Source Channel — Step 2 of 2 (Confirm)',
    '',
    'Source access and permissions verified:',
    `Title: ${channel.title}`,
    `Type: ${typeLabel}`,
    `Handle: ${handle}`,
    `Chat ID: ${channel.telegramChannelId}`,
    isGroup
      ? 'Bot Access: Verified (ready to receive group message updates)'
      : 'Bot Role: Administrator (ready to receive channel_post updates)',
    ...replaceWarning,
    '',
    'Tap Confirm to save this source to your account, or Cancel to abort.',
  ].join('\n');
}

export function buildSourceConnectedSuccessMessage(
  source: Source,
  replacedSource: Source | null,
  alreadyConnected: boolean,
): string {
  if (alreadyConnected) {
    return [
      `Already Connected: "${source.title}" (${source.telegramChannelId}) is already your active source channel.`,
      'Access and permissions were re-verified and remain active.',
    ].join('\n');
  }

  if (replacedSource) {
    return [
      'Source Channel Replaced Successfully',
      '',
      `Previous Source: ${replacedSource.title} (disconnected)`,
      `New Active Source: ${source.title}`,
      `Channel ID: ${source.telegramChannelId}`,
      `Status: ${source.status}`,
    ].join('\n');
  }

  return [
    'Source Channel Connected Successfully',
    '',
    `Title: ${source.title}`,
    `Channel ID: ${source.telegramChannelId}`,
    `Status: ${source.status}`,
    '',
    'Your source channel is saved strictly under your account.',
  ].join('\n');
}

export function buildRemoveSourceConfirmMessage(source: Source): string {
  return [
    'Remove Source Channel — Confirm',
    '',
    `Title: ${source.title}`,
    `Channel ID: ${source.telegramChannelId}`,
    '',
    'Are you sure you want to remove this source channel from your account? Removing it only affects your account and does not impact any other user.',
  ].join('\n');
}

export function buildSourceRemovedMessage(source: Source | null): string {
  if (!source) {
    return 'You do not currently have an active source channel to remove.';
  }

  return [
    'Source Channel Removed',
    '',
    `"${source.title}" (${source.telegramChannelId}) has been disconnected from your account.`,
    'You can connect a new source channel at any time from the menu.',
  ].join('\n');
}

export function buildSourceReverifyResultMessage(
  source: Source,
  verification: ChannelVerificationResult,
): string {
  if (verification.ok) {
    const isGroup =
      verification.channel.chatType === 'group' || verification.channel.chatType === 'supergroup';
    return [
      'Source Access Verified Successfully',
      '',
      `Title: ${source.title}`,
      `Chat ID: ${source.telegramChannelId}`,
      `Status: ${source.status}`,
      isGroup
        ? 'Bot Access: Verified (ready to receive group message updates)'
        : 'Bot Role: Administrator (ready to receive channel posts)',
    ].join('\n');
  }

  return [
    'Source Access Verification Failed',
    '',
    `Title: ${source.title}`,
    `Chat ID: ${source.telegramChannelId}`,
    `Updated Status: ${source.status}`,
    `Reason: ${verification.userMessage}`,
  ].join('\n');
}

export function buildAddDestinationPromptMessage(): string {
  return [
    'Add Destination Channel — Step 1 of 3',
    '',
    UX_MESSAGES.DESTINATION_ADMIN_SETUP_STEPS,
    '',
    'Now send one of the following:',
    '- Public channel or supergroup username (e.g. @my_spanish_channel) or public https://t.me/my_spanish_channel link',
    '- Numeric chat ID for private channels/supergroups (e.g. -1001234567890) or basic groups (e.g. -123456789)',
    '',
    'Send /cancel or tap Cancel at any time to abort.',
  ].join('\n');
}

export function buildAddDestinationLanguagePromptMessage(
  channel: VerifiedChannelCandidate,
): string {
  const handle = formatVerifiedChatHandle(channel);
  const typeLabel = formatVerifiedChatTypeLabel(channel);
  return [
    'Add Destination Channel — Step 2 of 3 (Select Target Language)',
    '',
    'Destination access and posting permission verified:',
    `Title: ${channel.title}`,
    `Type: ${typeLabel}`,
    `Handle: ${handle}`,
    `Chat ID: ${channel.telegramChannelId}`,
    '',
    'Choose the target translation language below, or type a BCP-47 code (e.g. pt, pt-BR, es, de, zh-Hans).',
  ].join('\n');
}

export function buildAddDestinationConfirmMessage(
  channel: VerifiedChannelCandidate,
  languageCode: string,
): string {
  const handle = formatVerifiedChatHandle(channel);
  const typeLabel = formatVerifiedChatTypeLabel(channel);
  return [
    'Add Destination Channel — Step 3 of 3 (Confirm)',
    '',
    `Title: ${channel.title}`,
    `Type: ${typeLabel}`,
    `Handle: ${handle}`,
    `Chat ID: ${channel.telegramChannelId}`,
    `Target Language: ${formatLanguageLabel(languageCode)}`,
    'Posting Permission: Verified',
    '',
    'Tap Confirm Destination to save it to your account, or Cancel to abort.',
  ].join('\n');
}

export function buildDestinationAddedSuccessMessage(destination: Destination): string {
  return [
    'Destination Channel Added Successfully',
    '',
    `Title: ${destination.title}`,
    `Channel ID: ${destination.telegramChannelId}`,
    `Target Language: ${formatLanguageLabel(destination.targetLanguage)}`,
    `Status: ${destination.status}`,
    'Posting Permission: Verified',
  ].join('\n');
}

export function buildChangeDestinationLanguagePromptMessage(destination: Destination): string {
  return [
    'Change Destination Language',
    '',
    `Destination: ${destination.title} (${destination.telegramChannelId})`,
    `Current Language: ${formatLanguageLabel(destination.targetLanguage)}`,
    '',
    'Choose the new target language below, or type a supported language code (e.g. pt, pt-BR, es, de, fr, ja, hi).',
  ].join('\n');
}

export function buildDestinationLanguageUpdatedMessage(destination: Destination): string {
  return [
    'Destination Language Updated',
    '',
    `Destination: ${destination.title}`,
    `New Target Language: ${formatLanguageLabel(destination.targetLanguage)}`,
    `Status: ${destination.status}`,
  ].join('\n');
}

export function buildDestinationRecheckResultMessage(
  destination: Destination,
  verification: ChannelVerificationResult,
): string {
  if (verification.ok) {
    return [
      'Destination Permissions Verified Successfully',
      '',
      `Title: ${destination.title}`,
      `Channel ID: ${destination.telegramChannelId}`,
      `Status: ${destination.status}`,
      'Posting Permission: Verified (Post Messages enabled)',
    ].join('\n');
  }

  return [
    'Destination Permission Check Failed',
    '',
    `Title: ${destination.title}`,
    `Channel ID: ${destination.telegramChannelId}`,
    `Updated Status: ${destination.status}`,
    `Reason: ${verification.userMessage}`,
  ].join('\n');
}

export function buildRemoveDestinationConfirmMessage(destination: Destination): string {
  return [
    'Remove Destination Channel — Confirm',
    '',
    `Title: ${destination.title}`,
    `Channel ID: ${destination.telegramChannelId}`,
    `Target Language: ${formatLanguageLabel(destination.targetLanguage)}`,
    '',
    'Are you sure you want to remove this destination channel from your account?',
  ].join('\n');
}

export function buildDestinationRemovedMessage(destination: Destination): string {
  return [
    'Destination Channel Removed',
    '',
    `"${destination.title}" (${destination.telegramChannelId}) has been removed from your account.`,
  ].join('\n');
}

export function buildPauseConfirmationMessage(activeCount: number): string {
  return [
    'Pause Distribution — Confirm',
    '',
    `This will pause ${activeCount} active destination channel${activeCount === 1 ? '' : 's'} for your account.`,
    'You can resume distribution at any time using /resume or the main menu.',
  ].join('\n');
}

export function buildResumeConfirmationMessage(pausedCount: number): string {
  return [
    'Resume Distribution — Confirm',
    '',
    `This will resume ${pausedCount} paused destination channel${pausedCount === 1 ? '' : 's'} for your account.`,
  ].join('\n');
}

export function buildPauseResultMessage(result: BulkDestinationStatusResult): string {
  if (result.totalDestinations === 0) {
    return 'No destination channels are registered yet, so there is nothing to pause.';
  }
  if (result.updatedCount === 0) {
    return 'All of your destination channels are already paused or inactive.';
  }
  return `Distribution paused for ${result.updatedCount} destination channel${result.updatedCount === 1 ? '' : 's'}.`;
}

export function buildResumeResultMessage(result: BulkDestinationStatusResult): string {
  if (result.totalDestinations === 0) {
    return 'No destination channels are registered yet, so there is nothing to resume.';
  }
  if (result.updatedCount === 0) {
    return 'No paused destination channels found to resume.';
  }
  return `Distribution resumed for ${result.updatedCount} destination channel${result.updatedCount === 1 ? '' : 's'}.`;
}

export interface AccountOverviewContext {
  readonly user?: Pick<User, 'telegramUserId' | 'username' | 'firstName' | 'createdAt'>;
  readonly activeDestinationsCount?: number;
  readonly creditsUsed?: number;
  readonly pendingOrders?: readonly PaymentOrder[];
}

export function buildSuspendedAccountNoticeMessage(reason?: string | null): string {
  return [
    'Account Suspended',
    '',
    'Your account is currently suspended by an administrator.',
    ...(reason ? [`Reason: ${reason}`] : []),
    'Message distribution, credit purchases, lifetime access purchases, and channel changes are disabled until an authorized administrator restores your account.',
    'Suspended accounts are never restored automatically.',
  ].join('\n');
}

function formatUserIdentityLines(context: AccountOverviewContext | undefined): string[] {
  if (!context?.user) {
    return [];
  }
  const usernameDisplay = context.user.username ? `@${context.user.username}` : 'None';
  const lines = [
    `Telegram Username: ${usernameDisplay}`,
    `Telegram User ID: ${context.user.telegramUserId}`,
    `Account Registration Date: ${formatUtcTimestamp(context.user.createdAt)}`,
  ];
  if (typeof context.activeDestinationsCount === 'number') {
    lines.push(`Active Destinations: ${context.activeDestinationsCount}`);
  }
  lines.push('');
  return lines;
}

function formatAccessStatusLines(
  snapshot: AccountEntitlementSnapshot,
  context?: AccountOverviewContext,
): string[] {
  if (snapshot.accessState === AccountAccessState.SUSPENDED) {
    return [
      'Account Status: SUSPENDED',
      `Lifetime Access: ${snapshot.lifetimeActive ? 'Active (Suspended)' : 'Inactive (Suspended)'}`,
      ...(snapshot.lifetimePurchasedAt
        ? [`Lifetime Purchase Date: ${formatUtcTimestamp(snapshot.lifetimePurchasedAt)}`]
        : []),
      `Credit Balance: ${snapshot.availableCreditBalance.toLocaleString('en-US')} credits`,
      ...(snapshot.suspensionReason ? [`Suspension Reason: ${snapshot.suspensionReason}`] : []),
      'Notice: Your account is currently suspended. Distribution, purchases, and configuration changes are disabled until an authorized administrator restores your account.',
    ];
  }

  if (snapshot.accessState === AccountAccessState.EXEMPT) {
    return [
      'Account Status: Complimentary Access (EXEMPT)',
      'Lifetime Access: Complimentary Access (payment not required)',
      ...(snapshot.lifetimePurchasedAt
        ? [`Lifetime Purchase Date: ${formatUtcTimestamp(snapshot.lifetimePurchasedAt)}`]
        : []),
      'Credit Purchases: Not required',
      'Credit Deductions: Disabled (all deliveries are still recorded in your delivery history)',
      `Credit Balance: ${snapshot.availableCreditBalance.toLocaleString('en-US')} credits`,
    ];
  }

  if (snapshot.accessState === AccountAccessState.LIFETIME_ACTIVE) {
    const creditsUsed = context?.creditsUsed ?? 0;
    const lines = [
      'Account Status: LIFETIME_ACTIVE',
      'Lifetime Access: Active',
      `Purchase Date: ${formatUtcTimestamp(snapshot.lifetimePurchasedAt)}`,
      ...(snapshot.lifetimePaymentAmountCents !== null && snapshot.lifetimePaymentCurrency
        ? [
            `Payment Verified: ${formatCurrencyCents(snapshot.lifetimePaymentAmountCents, snapshot.lifetimePaymentCurrency)} (${snapshot.lifetimePaymentCurrency}) via ${snapshot.lifetimePaymentProvider ?? 'HELEKET'}`,
          ]
        : []),
      `Complimentary Credits Received: ${snapshot.lifetimeBonusCreditsGranted.toLocaleString('en-US')}`,
      `Current Credit Balance: ${snapshot.availableCreditBalance.toLocaleString('en-US')} credits${snapshot.reservedCreditBalance > 0 ? ` (${snapshot.reservedCreditBalance.toLocaleString('en-US')} reserved in-flight)` : ''}`,
      `Credits Used: ${creditsUsed.toLocaleString('en-US')}`,
      `  • Lifetime Complimentary: ${snapshot.complimentaryCreditBalance.toLocaleString('en-US')}`,
      ...(snapshot.adminComplimentaryCreditBalance > 0
        ? [
            `  • Admin Complimentary: ${snapshot.adminComplimentaryCreditBalance.toLocaleString('en-US')}`,
          ]
        : []),
      `  • Purchased Credits: ${snapshot.purchasedCreditBalance.toLocaleString('en-US')} (non-expiring)`,
      `Fixed Credit Rate: USD 10 = ${(snapshot.billingConfig.creditsPerUsd * 10).toLocaleString('en-US')} credits (${snapshot.billingConfig.creditsPerDelivery} credit per successful delivery)`,
      'Note: Lifetime access is permanent with no recurring payments. Additional distribution credits are purchased separately whenever you need them.',
    ];
    if (snapshot.activeExpiringAdminGrants.length > 0) {
      lines.push('', 'Expiring Administrative Credits:');
      for (const grant of snapshot.activeExpiringAdminGrants) {
        lines.push(
          `  • ${grant.remainingCredits.toLocaleString('en-US')} credits expire on ${formatUtcTimestamp(grant.expiresAt)}`,
        );
      }
    }
    if (snapshot.flaggedForReview) {
      lines.push(
        '',
        'Payment Review Notice: A recent payment on this account requires review. Existing credit history has been preserved.',
      );
    }
    return lines;
  }

  // PAYMENT_REQUIRED
  const configuredPrice = formatCurrencyCents(
    snapshot.billingConfig.lifetimePriceCents,
    snapshot.billingConfig.lifetimeCurrency,
  );
  const configuredBonus = snapshot.billingConfig.lifetimeBonusCredits.toLocaleString('en-US');
  const offerLine =
    snapshot.billingConfig.lifetimePriceCents === 50_000 &&
    snapshot.billingConfig.lifetimeCurrency === 'USD' &&
    snapshot.billingConfig.lifetimeBonusCredits === 2_000
      ? UX_MESSAGES.LIFETIME_ACCESS_OFFER_NOTICE
      : `Purchase lifetime access for ${configuredPrice} with a one-time payment. Your purchase includes ${configuredBonus} complimentary distribution credits. You can purchase additional credits whenever you need them.`;

  return [
    'Account Status: PAYMENT_REQUIRED (Distribution Inactive)',
    'Lifetime Access: Not Purchased',
    `Credit Balance: ${snapshot.availableCreditBalance.toLocaleString('en-US')} credits`,
    '',
    offerLine,
    '',
    'No recurring monthly or yearly subscriptions. Tap "Purchase Lifetime Access" below to generate a verified Heleket payment invoice.',
  ];
}

function formatPendingOrdersSection(
  pendingOrders: readonly PaymentOrder[] | undefined,
  nowMs = Date.now(),
): string[] {
  if (!pendingOrders || pendingOrders.length === 0) {
    return [];
  }
  const activeOrders = pendingOrders.filter((order) => !isInvoiceEffectivelyExpired(order, nowMs));
  if (activeOrders.length === 0) {
    return [];
  }
  const lines = ['', 'Pending Heleket Payment(s):'];
  for (const order of activeOrders) {
    const kindLabel =
      order.invoiceType === InvoiceType.LIFETIME_PURCHASE ||
      order.kind === PaymentOrderKind.LIFETIME_ACCESS
        ? 'Lifetime Access'
        : `Credit Purchase (${order.creditsToGrant.toLocaleString('en-US')} credits)`;
    const amountLabel = formatCurrencyCents(order.amountCents, order.currency);
    const reopenableUrl = canReopenInvoicePaymentLink(order, nowMs) ? order.paymentUrl : null;
    lines.push(
      `• ${order.orderNumber} — ${kindLabel} (${amountLabel} ${order.currency})`,
      `  Status: ${order.status}${order.expiresAt ? ` | Expires: ${formatUtcTimestamp(order.expiresAt)}` : ''}`,
      ...(reopenableUrl ? [`  Payment Link: ${reopenableUrl}`] : []),
    );
  }
  return lines;
}

function normalizeAccountContext(
  contextOrOrders?: AccountOverviewContext | readonly PaymentOrder[],
): AccountOverviewContext | undefined {
  if (!contextOrOrders) {
    return undefined;
  }
  if (Array.isArray(contextOrOrders)) {
    return { pendingOrders: contextOrOrders };
  }
  return contextOrOrders as AccountOverviewContext;
}

export function buildAccountOverviewMessage(
  snapshot: AccountEntitlementSnapshot,
  contextOrOrders?: AccountOverviewContext | readonly PaymentOrder[],
): string {
  const context = normalizeAccountContext(contextOrOrders);
  return [
    'My Account',
    '',
    ...formatUserIdentityLines(context),
    ...formatAccessStatusLines(snapshot, context),
    ...formatPendingOrdersSection(context?.pendingOrders),
  ].join('\n');
}

export function buildAccessStatusMessage(
  snapshot: AccountEntitlementSnapshot,
  contextOrOrders?: AccountOverviewContext | readonly PaymentOrder[],
): string {
  const context = normalizeAccountContext(contextOrOrders);
  return [
    'My Access Status',
    '',
    ...formatUserIdentityLines(context),
    ...formatAccessStatusLines(snapshot, context),
    ...formatPendingOrdersSection(context?.pendingOrders),
  ].join('\n');
}

export function buildPaymentRequiredScreenMessage(
  snapshot: AccountEntitlementSnapshot,
  pendingOrders?: readonly PaymentOrder[],
): string {
  const priceDisplay = formatCurrencyCents(
    snapshot.billingConfig.lifetimePriceCents,
    snapshot.billingConfig.lifetimeCurrency,
  );
  const bonusDisplay = snapshot.billingConfig.lifetimeBonusCredits.toLocaleString('en-US');

  return [
    buildPaymentRequiredAccessMessage(snapshot),
    '',
    `One-time payment: ${priceDisplay} (${snapshot.billingConfig.lifetimeCurrency}) via Heleket`,
    'Lifetime access: Permanent (no recurring subscriptions)',
    `Included complimentary credits: ${bonusDisplay}`,
    'Status: PAYMENT_REQUIRED (bot features unlock automatically after verified payment)',
    ...formatPendingOrdersSection(pendingOrders),
  ].join('\n');
}

export function buildPaymentRequiredHelpMessage(snapshot: AccountEntitlementSnapshot): string {
  const priceDisplay = formatCurrencyCents(
    snapshot.billingConfig.lifetimePriceCents,
    snapshot.billingConfig.lifetimeCurrency,
  );
  const bonusDisplay = snapshot.billingConfig.lifetimeBonusCredits.toLocaleString('en-US');

  return [
    'Help and Support — Account Activation',
    '',
    buildPaymentRequiredAccessMessage(snapshot),
    '',
    'How to activate your account:',
    `1. Tap "Purchase Lifetime Access" to create a ${priceDisplay} one-time Heleket invoice.`,
    '2. Complete payment using the generated Heleket payment link.',
    `3. Once Heleket verifies your payment, lifetime access and your ${bonusDisplay} complimentary credits activate automatically.`,
    '4. Use /invoices or /payments at any time to check your own invoice and payment status.',
    '',
    'Note: Access is activated only after verified Heleket confirmation. Screenshots or manual transaction hashes cannot activate access.',
  ].join('\n');
}

export function buildLifetimeAccessOfferMessage(
  snapshot: AccountEntitlementSnapshot,
  pendingOrders?: readonly PaymentOrder[],
): string {
  if (snapshot.accessState === AccountAccessState.SUSPENDED) {
    return buildSuspendedAccountNoticeMessage(snapshot.suspensionReason);
  }

  if (snapshot.accessState === AccountAccessState.EXEMPT) {
    return [
      'Purchase Lifetime Access',
      '',
      'Your account has complimentary access.',
      'Lifetime access payment is not required, credit purchases are not required, and distribution credit deductions are disabled.',
    ].join('\n');
  }

  if (snapshot.accessState === AccountAccessState.LIFETIME_ACTIVE) {
    return [
      'Lifetime Access — Already Active',
      '',
      'Lifetime Access: Active (Permanent)',
      `Purchase Date: ${formatUtcTimestamp(snapshot.lifetimePurchasedAt)}`,
      `Complimentary Credits Received: ${snapshot.lifetimeBonusCreditsGranted.toLocaleString('en-US')}`,
      `Current Credit Balance: ${snapshot.availableCreditBalance.toLocaleString('en-US')} credits`,
      '',
      'Lifetime access is permanent with no recurring payments and does not need to be purchased again.',
      'Use "Buy More Credits" below whenever you need additional distribution credits.',
    ].join('\n');
  }

  const configuredPrice = formatCurrencyCents(
    snapshot.billingConfig.lifetimePriceCents,
    snapshot.billingConfig.lifetimeCurrency,
  );
  const configuredBonus = snapshot.billingConfig.lifetimeBonusCredits.toLocaleString('en-US');
  const creditRate = (snapshot.billingConfig.creditsPerUsd * 10).toLocaleString('en-US');
  const offerSummary =
    snapshot.billingConfig.lifetimePriceCents === 50_000 &&
    snapshot.billingConfig.lifetimeCurrency === 'USD' &&
    snapshot.billingConfig.lifetimeBonusCredits === 2_000
      ? UX_MESSAGES.LIFETIME_ACCESS_OFFER_NOTICE
      : `Purchase lifetime access for ${configuredPrice} with a one-time payment. Your purchase includes ${configuredBonus} complimentary distribution credits. You can purchase additional credits whenever you need them.`;

  return [
    'Purchase Lifetime Access',
    '',
    offerSummary,
    '',
    `One-time payment: ${configuredPrice} (${snapshot.billingConfig.lifetimeCurrency})`,
    'Lifetime access: Permanent (no recurring monthly or yearly fees)',
    `Complimentary credits included: ${configuredBonus}`,
    `Additional credit purchases: Separate ($10 = ${creditRate} credits)`,
    'Payment provider: Heleket',
    '',
    'Tap "Purchase Lifetime Access" below to generate your Heleket payment link. Access and complimentary credits activate automatically after payment verification.',
    ...formatPendingOrdersSection(pendingOrders),
  ].join('\n');
}

function formatCreditTxTypeLabel(type: CreditTransactionType): string {
  switch (type) {
    case CreditTransactionType.LIFETIME_BONUS:
      return 'Lifetime Bonus (Complimentary)';
    case CreditTransactionType.PURCHASED_CREDITS:
      return 'Purchased Credits';
    case CreditTransactionType.ADMIN_GRANT:
      return 'Admin Complimentary Grant';
    case CreditTransactionType.ADMIN_REVOCATION:
      return 'Admin Credit Revocation';
    case CreditTransactionType.CREDIT_RESERVATION:
      return 'Credit Reserved (In-Flight Delivery)';
    case CreditTransactionType.CREDIT_RESERVATION_RELEASE:
      return 'Credit Reservation Released';
    case CreditTransactionType.DELIVERY_DEBIT:
      return 'Successful Delivery Deduction';
    case CreditTransactionType.REVERSAL_CORRECTION:
      return 'Reversal / Correction';
    case CreditTransactionType.ADMIN_ADJUSTMENT:
      return 'Admin Adjustment';
    case CreditTransactionType.REFUND_REVERSAL_FLAG:
      return 'Payment Review Audit';
  }
}

export function buildCreditBalanceMessage(
  snapshot: AccountEntitlementSnapshot,
  recentTransactions: readonly CreditTransaction[],
): string {
  if (snapshot.accessState === AccountAccessState.SUSPENDED) {
    return buildSuspendedAccountNoticeMessage(snapshot.suspensionReason);
  }

  const lines: string[] = ['Credit Balance', ''];

  if (snapshot.accessState === AccountAccessState.EXEMPT) {
    lines.push(
      'Access Status: Complimentary Access (EXEMPT)',
      'Credit Deductions: Disabled (exempt accounts distribute without credit deductions; deliveries are still recorded).',
      `Total Available Credits: ${snapshot.availableCreditBalance.toLocaleString('en-US')} credits`,
    );
  } else if (snapshot.accessState === AccountAccessState.LIFETIME_ACTIVE) {
    lines.push(
      'Lifetime access: Active',
      `Total Available Credits: ${snapshot.availableCreditBalance.toLocaleString('en-US')} credits${snapshot.reservedCreditBalance > 0 ? ` (${snapshot.reservedCreditBalance.toLocaleString('en-US')} reserved)` : ''}`,
      `  • Lifetime Complimentary: ${snapshot.complimentaryCreditBalance.toLocaleString('en-US')} (of ${snapshot.lifetimeBonusCreditsGranted.toLocaleString('en-US')} granted)`,
      ...(snapshot.adminComplimentaryCreditBalance > 0
        ? [
            `  • Admin Complimentary: ${snapshot.adminComplimentaryCreditBalance.toLocaleString('en-US')}`,
          ]
        : []),
      `  • Purchased Credits: ${snapshot.purchasedCreditBalance.toLocaleString('en-US')} (non-expiring)`,
      `Spending Priority: Lifetime Complimentary → Admin Complimentary → Purchased`,
      `Billing Rule: ${snapshot.billingConfig.creditsPerDelivery} credit per successful delivery to 1 destination`,
    );
    if (snapshot.activeExpiringAdminGrants.length > 0) {
      lines.push('', 'Expiring Administrative Grants:');
      for (const grant of snapshot.activeExpiringAdminGrants) {
        lines.push(
          `  • ${grant.remainingCredits.toLocaleString('en-US')} credits expire ${formatUtcTimestamp(grant.expiresAt)}`,
        );
      }
    }
  } else {
    lines.push(
      'Access Status: PAYMENT_REQUIRED',
      `Total Available Credits: ${snapshot.availableCreditBalance.toLocaleString('en-US')} credits`,
      '',
      UX_MESSAGES.LIFETIME_ACCESS_OFFER_NOTICE,
    );
  }

  if (recentTransactions.length > 0) {
    lines.push('', 'Recent Credit Transactions:');
    for (const tx of recentTransactions.slice(0, 8)) {
      const sign =
        tx.amount > 0 ? `+${tx.amount.toLocaleString('en-US')}` : tx.amount.toLocaleString('en-US');
      lines.push(
        `• [${formatUtcTimestamp(tx.createdAt)}] ${formatCreditTxTypeLabel(tx.type)}: ${sign} (bal: ${tx.balanceAfter.toLocaleString('en-US')})`,
        `  ${tx.description}`,
      );
    }
  }

  return lines.join('\n');
}

export function buildPaginatedCreditHistoryMessage(
  history: PaginatedCreditHistory,
  heading: 'Credit Balance' | 'Credit Transaction History' = 'Credit Transaction History',
): string {
  const { snapshot, summary, items } = history;
  if (snapshot.accessState === AccountAccessState.SUSPENDED) {
    return buildSuspendedAccountNoticeMessage(snapshot.suspensionReason);
  }

  const lines: string[] = [heading, ''];

  if (snapshot.accessState === AccountAccessState.EXEMPT) {
    lines.push(
      'Account Status: Complimentary Access (EXEMPT)',
      'Credit Purchases: Not required',
      'Credit Deductions: Disabled (exempt accounts distribute without credit deductions; all deliveries are still recorded).',
      `Current Credit Balance: ${summary.totalAvailableCredits.toLocaleString('en-US')} credits`,
    );
  } else if (snapshot.accessState === AccountAccessState.LIFETIME_ACTIVE) {
    lines.push(
      'Lifetime Access: Active',
      `Current Credit Balance: ${summary.totalAvailableCredits.toLocaleString('en-US')} credits${summary.reservedCredits > 0 ? ` (${summary.reservedCredits.toLocaleString('en-US')} reserved in-flight)` : ''}`,
      `  • Lifetime Complimentary Remaining: ${summary.complimentaryLifetimeCreditsRemaining.toLocaleString('en-US')}`,
      `  • Admin Complimentary Remaining: ${summary.adminComplimentaryCreditsRemaining.toLocaleString('en-US')}`,
      `  • Purchased Credits Remaining: ${summary.purchasedCreditsRemaining.toLocaleString('en-US')} (non-expiring)`,
      '',
      'Wallet Summary:',
      `  • Complimentary Lifetime Credits Received: ${summary.lifetimeComplimentaryCreditsReceived.toLocaleString('en-US')}`,
      `  • Purchased Credits Received: ${summary.purchasedCreditsReceived.toLocaleString('en-US')}`,
      `  • Administrative Complimentary Credits Received: ${summary.adminComplimentaryCreditsReceived.toLocaleString('en-US')}`,
      `  • Credits Consumed: ${summary.creditsConsumed.toLocaleString('en-US')}`,
      `  • Billing Rule: ${snapshot.billingConfig.creditsPerDelivery} credit = 1 successful delivery to 1 destination`,
    );
    if (snapshot.activeExpiringAdminGrants.length > 0) {
      lines.push('', 'Expiring Administrative Credits:');
      for (const grant of snapshot.activeExpiringAdminGrants) {
        lines.push(
          `  • ${grant.remainingCredits.toLocaleString('en-US')} credits expire ${formatUtcTimestamp(grant.expiresAt)}`,
        );
      }
    }
  } else {
    lines.push(
      'Account Status: PAYMENT_REQUIRED',
      `Current Credit Balance: ${summary.totalAvailableCredits.toLocaleString('en-US')} credits`,
      '',
      UX_MESSAGES.LIFETIME_ACCESS_OFFER_NOTICE,
    );
  }

  lines.push(
    '',
    `Recent Transactions (Page ${history.page} of ${history.totalPages} • ${history.totalItems} total):`,
  );

  if (items.length === 0) {
    lines.push('No credit ledger transactions recorded yet.');
  } else {
    for (const tx of items) {
      const sign =
        tx.amount > 0 ? `+${tx.amount.toLocaleString('en-US')}` : tx.amount.toLocaleString('en-US');
      lines.push(
        `• [${formatUtcTimestamp(tx.createdAt)}] ${formatCreditTxTypeLabel(tx.type)}: ${sign} (bal: ${tx.balanceAfter.toLocaleString('en-US')})`,
        `  ${tx.description}`,
      );
      if (tx.expiresAt) {
        lines.push(`  Expires: ${formatUtcTimestamp(tx.expiresAt)}`);
      }
    }
  }

  return lines.join('\n');
}

export function buildZeroCreditsNotificationMessage(snapshot: AccountEntitlementSnapshot): string {
  const minPrice = formatCurrencyCents(
    snapshot.billingConfig.minCreditPurchaseCents,
    snapshot.billingConfig.lifetimeCurrency,
  );
  const minCredits = snapshot.billingConfig.minCreditPurchaseCredits.toLocaleString('en-US');
  return [
    'Credit Balance Depleted — Distribution Paused',
    '',
    'You have insufficient distribution credits. Your messages cannot be delivered until you purchase additional credits.',
    '',
    `Current Available Balance: ${snapshot.availableCreditBalance.toLocaleString('en-US')} credits`,
    'Your source message history, delivery history and channel configuration are completely preserved.',
    `Fixed Credit Rate: ${minPrice} = ${minCredits} credits (1 credit per successful destination delivery).`,
    '',
    'Tap "Buy Credits" below to top up via Heleket. Distribution will resume automatically once your credit purchase is confirmed.',
  ].join('\n');
}

export function buildCreditNotificationMessage(event: CreditNotificationEvent): string {
  const { snapshot } = event;
  const minPrice = formatCurrencyCents(
    snapshot.billingConfig.minCreditPurchaseCents,
    snapshot.billingConfig.lifetimeCurrency,
  );
  const minCredits = snapshot.billingConfig.minCreditPurchaseCredits.toLocaleString('en-US');

  if (event.trigger === 'insufficient_credits_for_destinations') {
    const required = event.requiredCredits ?? event.activeDestinations ?? 1;
    const available = event.availableCredits ?? snapshot.availableCreditBalance;
    const destCount = event.activeDestinations ?? required;
    return [
      'Insufficient Credits for Active Destinations',
      '',
      `You have insufficient distribution credits. ${required.toLocaleString('en-US')} credits are required for your ${destCount.toLocaleString('en-US')} active destination${destCount === 1 ? '' : 's'}, but only ${available.toLocaleString('en-US')} credit${available === 1 ? '' : 's'} are available.`,
      'Your messages cannot be delivered until you purchase additional credits.',
      '',
      'No partial deliveries were started and no credits were deducted.',
      `Fixed Credit Rate: ${minPrice} = ${minCredits} credits (1 credit per successful destination delivery).`,
      '',
      'Tap "Buy Credits" below to top up via Heleket.',
    ].join('\n');
  }

  if (event.trigger === 'reservation_released') {
    const released = event.releasedCredits ?? 1;
    return [
      'Reserved Credit Released',
      '',
      `${released.toLocaleString('en-US')} reserved credit${released === 1 ? '' : 's'} ${released === 1 ? 'was' : 'were'} returned to your available balance because a destination delivery did not complete.`,
      `Current Available Balance: ${snapshot.availableCreditBalance.toLocaleString('en-US')} credits`,
      ...(event.reason ? [`Reason: ${event.reason}`] : []),
    ].join('\n');
  }

  return buildZeroCreditsNotificationMessage(snapshot);
}

export function formatExactUsdAmount(amountCents: number, currency = 'USD'): string {
  const normalizedCurrency = currency.trim().toUpperCase();
  const decimal = centsToDecimalString(amountCents);
  const [wholePart = '0', fracPart = '00'] = decimal.split('.');
  const formattedWhole = Number(wholePart).toLocaleString('en-US');
  if (normalizedCurrency === 'USD') {
    return `US$${formattedWhole}.${fracPart}`;
  }
  return `${formattedWhole}.${fracPart} ${normalizedCurrency}`;
}

export function isInvoiceEffectivelyExpired(
  order: Pick<PaymentOrder, 'status' | 'expiresAt'>,
  nowMs = Date.now(),
): boolean {
  if (order.status === PaymentOrderStatus.EXPIRED) {
    return true;
  }
  return (
    isOpenInvoiceStatus(order.status) &&
    order.expiresAt !== null &&
    order.expiresAt.getTime() <= nowMs
  );
}

export function canReopenInvoicePaymentLink(
  order: Pick<PaymentOrder, 'status' | 'expiresAt' | 'paymentUrl'>,
  nowMs = Date.now(),
): boolean {
  if (!order.paymentUrl || !order.paymentUrl.startsWith('https://')) {
    return false;
  }
  if (isInvoiceEffectivelyExpired(order, nowMs)) {
    return false;
  }
  return (
    order.status === PaymentOrderStatus.PENDING ||
    order.status === PaymentOrderStatus.AWAITING_PAYMENT
  );
}

function formatInvoiceTypeDisplay(
  order: Pick<PaymentOrder, 'kind' | 'invoiceType' | 'packageNameSnapshot' | 'creditPackageId'>,
): string {
  if (
    order.invoiceType === InvoiceType.LIFETIME_PURCHASE ||
    order.kind === PaymentOrderKind.LIFETIME_ACCESS
  ) {
    return 'Lifetime Access';
  }
  if (order.packageNameSnapshot) {
    return `Credit Purchase (${order.packageNameSnapshot})`;
  }
  return order.creditPackageId ? 'Credit Purchase (Preset Package)' : 'Credit Purchase (Custom)';
}

function formatInvoiceStatusDisplay(
  order: Pick<PaymentOrder, 'status' | 'expiresAt'>,
  nowMs = Date.now(),
): string {
  if (isInvoiceEffectivelyExpired(order, nowMs)) {
    return 'Expired';
  }
  switch (order.status) {
    case PaymentOrderStatus.PENDING:
    case PaymentOrderStatus.AWAITING_PAYMENT:
      return 'Pending';
    case PaymentOrderStatus.VERIFYING:
      return 'Pending Confirmation';
    case PaymentOrderStatus.PAID:
      return 'Paid';
    case PaymentOrderStatus.OVERPAID:
      return 'Paid (Overpaid)';
    case PaymentOrderStatus.EXPIRED:
      return 'Expired';
    case PaymentOrderStatus.FAILED:
      return 'Failed';
    case PaymentOrderStatus.CANCELLED:
      return 'Cancelled';
    case PaymentOrderStatus.UNDERPAID:
      return 'Underpaid (Review Required)';
    case PaymentOrderStatus.REVIEW_REQUIRED:
      return 'Under Review';
    case PaymentOrderStatus.DISPUTED:
      return 'Disputed';
    case PaymentOrderStatus.REVERSED:
      return 'Reversed';
  }
}

export function buildBuyCreditsMessage(
  snapshot: AccountEntitlementSnapshot,
  packs: readonly CreditPackDefinition[],
  rules?: CreditPurchaseRulesSnapshot,
): string {
  if (snapshot.accessState === AccountAccessState.SUSPENDED) {
    return buildSuspendedAccountNoticeMessage(snapshot.suspensionReason);
  }
  if (snapshot.accessState === AccountAccessState.EXEMPT) {
    return [
      'Buy Credits',
      '',
      'Your account has complimentary exempt access and does not require purchasing credits.',
    ].join('\n');
  }
  if (snapshot.accessState === AccountAccessState.PAYMENT_REQUIRED) {
    return [
      'Buy Credits',
      '',
      'Lifetime access must be purchased first before buying additional credit packs.',
      '',
      UX_MESSAGES.LIFETIME_ACCESS_OFFER_NOTICE,
    ].join('\n');
  }

  const creditsPerUsd = rules?.creditsPerUsd ?? snapshot.billingConfig.creditsPerUsd;
  const currency = rules?.currency ?? snapshot.billingConfig.lifetimeCurrency;
  const minAmountCents = rules?.minAmountCents ?? snapshot.billingConfig.minCreditPurchaseCents;
  const minCredits = rules?.minCredits ?? snapshot.billingConfig.minCreditPurchaseCredits;
  const maxAmountCents =
    rules?.maxAmountCents ?? snapshot.billingConfig.maxCreditPurchaseCents ?? null;

  const rateCreditsPerTenUsd = (creditsPerUsd * 10).toLocaleString('en-US');
  const minPrice = formatCurrencyCents(minAmountCents, currency);
  const minCreditsFormatted = minCredits.toLocaleString('en-US');

  const lines = [
    'Buy Additional Distribution Credits',
    '',
    `Total Available Credits: ${snapshot.availableCreditBalance.toLocaleString('en-US')} credits`,
    `Exchange Rate: US$10 = ${rateCreditsPerTenUsd} credits (US$1 = ${creditsPerUsd.toLocaleString('en-US')} credits)`,
    `Minimum Purchase: ${minPrice} (${minCreditsFormatted} credits)`,
    ...(maxAmountCents !== null
      ? [`Maximum Purchase: ${formatCurrencyCents(maxAmountCents, currency)}`]
      : []),
    'Payment Provider: Heleket',
    'Purchased credits do not expire and are tracked separately from complimentary credits.',
    '',
    'Choose how you would like to purchase credits below:',
    '• Preset Packages — pick from ready-made credit packages',
    `• Custom Amount — enter any amount from ${minPrice} upward`,
    '• My Invoices — check open, paid, or expired invoices',
    '• Payment History — review your completed transactions',
  ];
  if (packs.length > 0) {
    lines.push('', 'Available Preset Packages:');
    for (const pack of packs) {
      lines.push(`- ${pack.label}`);
    }
  }
  return lines.join('\n');
}

export function buildPresetCreditPackagesMessage(
  snapshot: AccountEntitlementSnapshot,
  packs: readonly CreditPackDefinition[],
  rules?: CreditPurchaseRulesSnapshot,
): string {
  const creditsPerUsd = rules?.creditsPerUsd ?? snapshot.billingConfig.creditsPerUsd;
  const currency = rules?.currency ?? snapshot.billingConfig.lifetimeCurrency;
  const minAmountCents = rules?.minAmountCents ?? snapshot.billingConfig.minCreditPurchaseCents;
  const maxAmountCents =
    rules?.maxAmountCents ?? snapshot.billingConfig.maxCreditPurchaseCents ?? null;
  const rateCreditsPerTenUsd = (creditsPerUsd * 10).toLocaleString('en-US');

  const lines = [
    'Preset Credit Packages',
    '',
    `Total Available Credits: ${snapshot.availableCreditBalance.toLocaleString('en-US')} credits`,
    `Exchange Rate: US$10 = ${rateCreditsPerTenUsd} credits`,
    `Minimum Purchase: ${formatCurrencyCents(minAmountCents, currency)}`,
    ...(maxAmountCents !== null
      ? [`Maximum Purchase: ${formatCurrencyCents(maxAmountCents, currency)}`]
      : []),
    'Payment Provider: Heleket',
    '',
  ];
  if (packs.length === 0) {
    lines.push(
      'No preset credit packages are currently active. You can still buy credits using Custom Amount below.',
    );
  } else {
    lines.push('Select a credit package below to create your Heleket invoice:');
    for (const pack of packs) {
      lines.push(`- ${pack.label}`);
    }
  }
  return lines.join('\n');
}

export function buildCustomCreditAmountPromptMessage(rules: CreditPurchaseRulesSnapshot): string {
  const rateCreditsPerTenUsd = (rules.creditsPerUsd * 10).toLocaleString('en-US');
  const minDisplay =
    rules.currency === 'USD'
      ? `US${rules.minAmountDisplay}`
      : `${rules.minAmountDisplay} (${rules.currency})`;
  const maxLine =
    rules.maxAmountDisplay !== null
      ? `Maximum purchase: ${rules.currency === 'USD' ? `US${rules.maxAmountDisplay}` : rules.maxAmountDisplay}`
      : null;

  return [
    'Buy Credits — Custom Amount',
    '',
    'How much would you like to spend in USD?',
    '',
    `Minimum purchase: ${minDisplay} (${rules.minCredits.toLocaleString('en-US')} credits)`,
    ...(maxLine ? [maxLine] : []),
    `Exchange Rate: US$10 = ${rateCreditsPerTenUsd} credits (US$1 = ${rules.creditsPerUsd.toLocaleString('en-US')} credits)`,
    'Payment Provider: Heleket',
    '',
    'Enter an amount using numbers only with up to 2 decimal places (for example: 10, 15.50, 25, or 100).',
    'You will review and confirm the calculated credits before any invoice is created.',
    '',
    'Tap Cancel or send /cancel at any time to abort.',
  ].join('\n');
}

export function buildCustomCreditValidationErrorMessage(
  reasonMessage: string,
  rules: CreditPurchaseRulesSnapshot,
): string {
  const minDisplay =
    rules.currency === 'USD'
      ? `US${rules.minAmountDisplay}`
      : `${rules.minAmountDisplay} (${rules.currency})`;
  const maxHint =
    rules.maxAmountDisplay !== null
      ? ` and at most ${rules.currency === 'USD' ? `US${rules.maxAmountDisplay}` : rules.maxAmountDisplay}`
      : '';

  return [
    'Invalid Purchase Amount',
    '',
    reasonMessage,
    '',
    `Please enter a valid amount of at least ${minDisplay}${maxHint} using numbers and up to 2 decimal places (for example: 10, 15.50, or 25), or tap Cancel.`,
  ].join('\n');
}

export function buildCustomCreditConfirmMessage(input: {
  readonly amountCents: number;
  readonly currency: string;
  readonly credits: number;
  readonly creditsPerUsd: number;
}): string {
  const amountDisplay = formatExactUsdAmount(input.amountCents, input.currency);
  const rateCreditsPerTenUsd = (input.creditsPerUsd * 10).toLocaleString('en-US');

  return [
    'Credit Purchase',
    '',
    `Amount: ${amountDisplay}`,
    '',
    `Exchange Rate: US$10 = ${rateCreditsPerTenUsd} credits`,
    '',
    `Credits to Receive: ${input.credits.toLocaleString('en-US')}`,
    '',
    'Payment Provider: Heleket',
    '',
    'Tap "Confirm Purchase" below to create your Heleket invoice, or tap "Cancel".',
  ].join('\n');
}

export function buildCustomCreditInvoiceMessage(
  result: Extract<CustomCreditPurchaseInitResult, { ok: true }>,
): string {
  const amountDisplay = formatExactUsdAmount(result.order.amountCents, result.order.currency);
  const creditsDisplay = result.order.creditsToGrant.toLocaleString('en-US');

  return [
    'Your invoice has been created successfully.',
    '',
    `Invoice ID: ${result.order.orderNumber}`,
    '',
    `Amount: ${amountDisplay}`,
    '',
    `Credits: ${creditsDisplay}`,
    '',
    'Status: Pending',
    ...(result.order.expiresAt ? [`Expires: ${formatUtcTimestamp(result.order.expiresAt)}`] : []),
    '',
    'Complete your payment using the button below.',
    '',
    'Credits will be added automatically once Heleket verifies your payment. If network confirmations take longer than usual, you can check status anytime in My Invoices.',
  ].join('\n');
}

export function buildLifetimeInvoiceMessage(
  result: Extract<LifetimePurchaseInitResult, { ok: true }>,
): string {
  return [
    'Purchase Lifetime Access — Heleket Invoice Created',
    '',
    `Invoice ID: ${result.order.orderNumber}`,
    `Product: One-Time Lifetime Bot Access (+ ${result.bonusCredits.toLocaleString('en-US')} complimentary credits)`,
    `Amount: ${result.amountDisplay} (${result.order.currency})`,
    `Order Reference: ${result.order.orderNumber}`,
    `Status: ${result.order.status} (Pending Heleket Verification)`,
    `Provider: Heleket`,
    `Payment Link: ${result.paymentUrl}`,
    ...(result.order.expiresAt ? [`Expires: ${formatUtcTimestamp(result.order.expiresAt)}`] : []),
    '',
    'Tap "Pay with Heleket" below to complete payment.',
    `Lifetime access and your ${result.bonusCredits.toLocaleString('en-US')} complimentary credits will activate automatically once Heleket payment verification completes.`,
    'Note: Access is only granted after verified Heleket confirmation — screenshots or manual transaction hashes cannot activate access.',
  ].join('\n');
}

export function buildCreditPackInvoiceMessage(
  result: Extract<CreditPackPurchaseInitResult, { ok: true }>,
): string {
  return [
    'Buy Credits — Heleket Invoice Created',
    '',
    `Invoice ID: ${result.order.orderNumber}`,
    `Pack: ${result.pack.credits.toLocaleString('en-US')} Purchased Distribution Credits`,
    `Amount: ${result.amountDisplay} (${result.order.currency})`,
    `Order Reference: ${result.order.orderNumber}`,
    `Status: ${result.order.status} (Pending Heleket Verification)`,
    `Provider: Heleket`,
    `Payment Link: ${result.paymentUrl}`,
    ...(result.order.expiresAt ? [`Expires: ${formatUtcTimestamp(result.order.expiresAt)}`] : []),
    '',
    'Tap "Pay with Heleket" below to complete payment. Credits will be added automatically once Heleket confirms payment.',
  ].join('\n');
}

export function buildPaymentOrderStatusMessage(order: PaymentOrder, nowMs = Date.now()): string {
  const effectivelyExpired = isInvoiceEffectivelyExpired(order, nowMs);
  const invoiceTypeLabel = formatInvoiceTypeDisplay(order);
  const statusDisplay = formatInvoiceStatusDisplay(order, nowMs);
  const canonicalStatus = effectivelyExpired ? PaymentOrderStatus.EXPIRED : order.status;
  const amountExact = formatExactUsdAmount(order.amountCents, order.currency);
  const creditsLabel =
    order.invoiceType === InvoiceType.LIFETIME_PURCHASE ||
    order.kind === PaymentOrderKind.LIFETIME_ACCESS
      ? `${order.creditsToGrant.toLocaleString('en-US')} complimentary credits`
      : `${order.creditsToGrant.toLocaleString('en-US')} credits`;
  const paidDate = isPaidInvoiceStatus(order.status) ? (order.paidAt ?? order.verifiedAt) : null;

  const lines = [
    'Invoice Details',
    '',
    `Invoice ID: ${order.orderNumber}`,
    `Order Reference: ${order.orderNumber}`,
    `Invoice Type: ${invoiceTypeLabel}`,
    `Amount: ${amountExact} (${order.currency})`,
    `Expected Credits: ${creditsLabel}`,
    `Payment Provider: Heleket (${order.provider})`,
    `Status: ${statusDisplay}`,
    `Payment Status: ${canonicalStatus}`,
    `Created: ${formatUtcTimestamp(order.createdAt)}`,
    ...(paidDate ? [`Payment Date: ${formatUtcTimestamp(paidDate)}`] : []),
    ...(order.expiresAt && !paidDate ? [`Expires: ${formatUtcTimestamp(order.expiresAt)}`] : []),
    ...(order.providerPaidAmount && order.providerPaidCurrency
      ? [
          `Paid Crypto: ${order.providerPaidAmount} ${order.providerPaidCurrency}${order.providerNetwork ? ` (${order.providerNetwork})` : ''}`,
        ]
      : []),
    ...(order.providerInvoiceId ? [`Provider Invoice Ref: ${order.providerInvoiceId}`] : []),
    ...(order.providerTxHash ? [`Transaction Ref: ${order.providerTxHash}`] : []),
  ];

  if (order.status === PaymentOrderStatus.PAID || order.status === PaymentOrderStatus.OVERPAID) {
    lines.push(
      '',
      'Payment confirmed! Your access / credits have been applied to your account automatically.',
    );
  } else if (effectivelyExpired) {
    lines.push(
      '',
      'This invoice has expired and can no longer be paid. Please create a new invoice to continue.',
    );
  } else if (
    order.status === PaymentOrderStatus.FAILED ||
    order.status === PaymentOrderStatus.CANCELLED
  ) {
    lines.push(
      '',
      'This invoice was not completed. No access or credits were granted. You can create a new invoice anytime.',
    );
  } else if (
    order.status === PaymentOrderStatus.REVIEW_REQUIRED ||
    order.status === PaymentOrderStatus.DISPUTED ||
    order.status === PaymentOrderStatus.REVERSED ||
    order.status === PaymentOrderStatus.UNDERPAID
  ) {
    lines.push(
      '',
      'This payment requires administrative review before any credits or access can be applied. Your existing account history is preserved.',
    );
  } else if (order.status === PaymentOrderStatus.VERIFYING) {
    lines.push(
      '',
      'Your payment has been detected and is awaiting blockchain / Heleket confirmation. Confirmations can occasionally be delayed — tap "Refresh Status" in a moment, and your account will update automatically once verified.',
    );
  } else {
    lines.push(
      '',
      'This invoice is unpaid and waiting for verified Heleket confirmation. Tap "Pay with Heleket" below to complete payment, or tap "Refresh Status" if you already paid and confirmation is still arriving.',
    );
  }

  return lines.join('\n');
}

export const buildInvoiceDetailsMessage = buildPaymentOrderStatusMessage;

export function buildUserInvoicesMessage(
  invoicesPage: PaginatedPaymentHistory,
  nowMs = Date.now(),
): string {
  if (invoicesPage.totalItems === 0) {
    return [
      'My Invoices',
      '',
      'You have no invoices yet.',
      'Use Buy Credits or Purchase Lifetime Access to create a Heleket payment invoice.',
    ].join('\n');
  }

  const lines: string[] = [
    `My Invoices (Page ${invoicesPage.page} of ${invoicesPage.totalPages} • ${invoicesPage.totalItems} invoice${invoicesPage.totalItems === 1 ? '' : 's'})`,
    '',
  ];

  const startIndex = (invoicesPage.page - 1) * invoicesPage.pageSize;
  invoicesPage.items.forEach((order, index) => {
    const num = startIndex + index + 1;
    const invoiceTypeLabel = formatInvoiceTypeDisplay(order);
    const amountExact = formatExactUsdAmount(order.amountCents, order.currency);
    const statusLabel = formatInvoiceStatusDisplay(order, nowMs);
    const expectedCredits =
      order.invoiceType === InvoiceType.LIFETIME_PURCHASE ||
      order.kind === PaymentOrderKind.LIFETIME_ACCESS
        ? `${order.creditsToGrant.toLocaleString('en-US')} complimentary credits`
        : `${order.creditsToGrant.toLocaleString('en-US')} credits`;
    const paidDate = isPaidInvoiceStatus(order.status) ? (order.paidAt ?? order.verifiedAt) : null;

    lines.push(
      `${num}. Invoice ID: ${order.orderNumber}`,
      `   Type: ${invoiceTypeLabel}`,
      `   Amount: ${amountExact} | Expected Credits: ${expectedCredits}`,
      `   Status: ${statusLabel}`,
      `   Created: ${formatUtcTimestamp(order.createdAt)}${paidDate ? ` | Paid: ${formatUtcTimestamp(paidDate)}` : ''}`,
    );
  });

  lines.push(
    '',
    'Select any invoice below to view full details, reopen an active unpaid payment link, or start a new invoice if expired.',
  );

  return lines.join('\n');
}

function formatCompletedPaymentLines(order: PaymentOrder): string[] {
  const invoiceTypeLabel = formatInvoiceTypeDisplay(order);
  const amountExact = formatExactUsdAmount(order.amountCents, order.currency);
  const creditsReceived =
    order.invoiceType === InvoiceType.LIFETIME_PURCHASE ||
    order.kind === PaymentOrderKind.LIFETIME_ACCESS
      ? `${order.creditsToGrant.toLocaleString('en-US')} complimentary credits`
      : `${order.creditsToGrant.toLocaleString('en-US')} credits`;
  const cryptoPart =
    order.providerPaidAmount && order.providerPaidCurrency
      ? ` (${order.providerPaidAmount} ${order.providerPaidCurrency}${order.providerNetwork ? ` on ${order.providerNetwork}` : ''})`
      : '';
  const paidDate = order.paidAt ?? order.verifiedAt ?? order.updatedAt;
  const refs: string[] = [order.orderNumber];
  if (order.providerInvoiceId) {
    refs.push(`Heleket: ${order.providerInvoiceId}`);
  }
  if (order.providerTxHash) {
    refs.push(`Tx: ${order.providerTxHash}`);
  }

  return [
    `• ${invoiceTypeLabel}`,
    `  Amount Paid: ${amountExact}${cryptoPart}`,
    `  Credits Received: ${creditsReceived}`,
    `  Payment Provider: Heleket (${order.provider})`,
    `  Transaction Reference: ${refs.join(' | ')}`,
    `  Payment Date: ${formatUtcTimestamp(paidDate)}`,
  ];
}

export function buildPaymentHistoryMessage(orders: readonly PaymentOrder[]): string {
  const completedOrders = orders.filter((order) => isPaidInvoiceStatus(order.status));
  if (completedOrders.length === 0) {
    return [
      'Payment History',
      '',
      'You have no completed payments yet.',
      'Pending, failed, or expired invoices are listed separately under My Invoices.',
    ].join('\n');
  }

  const lines: string[] = ['Payment History — Completed Transactions', ''];
  for (const order of completedOrders) {
    lines.push(...formatCompletedPaymentLines(order));
  }
  return lines.join('\n');
}

export function buildPaginatedPaymentHistoryMessage(history: PaginatedPaymentHistory): string {
  const completedItems = history.items.filter((order) => isPaidInvoiceStatus(order.status));
  if (history.totalItems === 0 || completedItems.length === 0) {
    return buildPaymentHistoryMessage([]);
  }

  const lines: string[] = [
    `Payment History (Page ${history.page} of ${history.totalPages} • ${history.totalItems} completed payment${history.totalItems === 1 ? '' : 's'})`,
    '',
  ];
  for (const order of completedItems) {
    lines.push(...formatCompletedPaymentLines(order));
  }
  return lines.join('\n');
}
