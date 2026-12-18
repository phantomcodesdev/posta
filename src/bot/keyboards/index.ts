import { Markup } from 'telegraf';
import type { InlineKeyboardButton } from 'telegraf/types';
import { formatLanguageLabel } from '../../config/languages.js';
import {
  AccountAccessState,
  DestinationStatus,
  InvoiceType,
  PaymentOrderStatus,
  type Destination,
} from '../../generated/prisma/client.js';
import type { DeliveryHistoryFilter } from '../../repositories/delivery.repository.js';
import {
  paginateDestinationList,
  type PaginatedDestinations,
} from '../../repositories/destination.repository.js';
import type {
  AdminInvoiceDetails,
  AdminInvoiceManagementView,
  AdminPaginatedAuditLogs,
  AdminPaginatedWalletInspection,
  AdminPaymentsOverview,
  AdminUserFullDetails,
  AdminUserSummary,
} from '../../services/admin/index.js';
import type {
  AccountEntitlementSnapshot,
  CreditPackDefinition,
  PaginatedCreditHistory,
  PaginatedPaymentHistory,
} from '../../services/billing/index.js';
import type {
  DeliveryDetailView,
  PaginatedDeliveryHistory,
  UserDistributionStatistics,
} from '../../services/reporting/reporting.service.js';
import {
  SUPPORTED_LANGUAGES,
  buildAdminAuditPageCallbackData,
  buildAdminCancelCallbackData,
  buildAdminConfirmCallbackData,
  buildAdminInvoiceAuditCallbackData,
  buildAdminInvoiceDetailCallbackData,
  buildAdminInvoiceReconcileCallbackData,
  buildAdminInvoiceReverifyCallbackData,
  buildAdminInvoicesDateCallbackData,
  buildAdminInvoicesListCallbackData,
  buildAdminInvoicesUserCallbackData,
  buildAdminMenuCallbackData,
  buildAdminPackageCallbackData,
  buildAdminPaymentsFilterCallbackData,
  buildAdminUserCallbackData,
  buildAdminWalletPageCallbackData,
  buildCreditHistoryPageCallbackData,
  buildCreditPackCallbackData,
  buildDeliveryDetailCallbackData,
  buildDeliveryRetryCallbackData,
  buildDestinationCallbackData,
  buildDestinationsPageCallbackData,
  buildFlowCancelCallbackData,
  buildFlowConfirmCallbackData,
  buildFlowLanguageCallbackData,
  buildHistoryPageCallbackData,
  buildInvoiceDetailCallbackData,
  buildInvoicesPageCallbackData,
  buildLanguageSettingsPageCallbackData,
  buildMenuCallbackData,
  buildPaymentHistoryPageCallbackData,
  buildPaymentOrderStatusCallbackData,
} from '../validation/input.schemas.js';
import { formatExactUsdAmount, isInvoiceEffectivelyExpired } from '../messages.js';

export function buildPaymentRequiredKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('Purchase Lifetime Access', buildMenuCallbackData('buy_lifetime'))],
    [
      Markup.button.callback('Lifetime Access Info', buildMenuCallbackData('lifetime_offer')),
      Markup.button.callback('My Payment Status', buildMenuCallbackData('invoices')),
    ],
    [
      Markup.button.callback('My Account', buildMenuCallbackData('account')),
      Markup.button.callback('Help and Support', buildMenuCallbackData('help')),
    ],
  ]);
}

export function buildMainMenuKeyboard(accessState?: AccountAccessState) {
  if (accessState === AccountAccessState.SUSPENDED) {
    return Markup.inlineKeyboard([
      [
        Markup.button.callback('My Account', buildMenuCallbackData('account')),
        Markup.button.callback('Payment History', buildMenuCallbackData('payments')),
      ],
      [Markup.button.callback('Help and Support', buildMenuCallbackData('help'))],
    ]);
  }

  if (accessState === AccountAccessState.PAYMENT_REQUIRED) {
    return buildPaymentRequiredKeyboard();
  }

  if (accessState === AccountAccessState.LIFETIME_ACTIVE) {
    return Markup.inlineKeyboard([
      [
        Markup.button.callback('My Account', buildMenuCallbackData('account')),
        Markup.button.callback('Credit Balance', buildMenuCallbackData('credits')),
      ],
      [
        Markup.button.callback('Buy Credits', buildMenuCallbackData('buy_credits')),
        Markup.button.callback(
          'Credit Transaction History',
          buildMenuCallbackData('credit_history'),
        ),
      ],
      [
        Markup.button.callback('Source Channel', buildMenuCallbackData('manage_src')),
        Markup.button.callback('Destination Channels', buildMenuCallbackData('my_dsts')),
      ],
      [
        Markup.button.callback('Distribution Settings', buildMenuCallbackData('dist_settings')),
        Markup.button.callback('Delivery History', buildMenuCallbackData('history')),
      ],
      [
        Markup.button.callback('My Invoices', buildMenuCallbackData('invoices')),
        Markup.button.callback('Payment History', buildMenuCallbackData('payments')),
      ],
      [Markup.button.callback('Help and Support', buildMenuCallbackData('help'))],
    ]);
  }

  if (accessState === AccountAccessState.EXEMPT) {
    return Markup.inlineKeyboard([
      [
        Markup.button.callback('My Account', buildMenuCallbackData('account')),
        Markup.button.callback('Credit Balance', buildMenuCallbackData('credits')),
      ],
      [
        Markup.button.callback('Source Channel', buildMenuCallbackData('manage_src')),
        Markup.button.callback('Destination Channels', buildMenuCallbackData('my_dsts')),
      ],
      [
        Markup.button.callback('Distribution Settings', buildMenuCallbackData('dist_settings')),
        Markup.button.callback('Delivery History', buildMenuCallbackData('history')),
      ],
      [
        Markup.button.callback('My Invoices', buildMenuCallbackData('invoices')),
        Markup.button.callback('Payment History', buildMenuCallbackData('payments')),
      ],
      [Markup.button.callback('Help and Support', buildMenuCallbackData('help'))],
    ]);
  }

  return Markup.inlineKeyboard([
    [
      Markup.button.callback('My Account', buildMenuCallbackData('account')),
      Markup.button.callback('Credit Balance', buildMenuCallbackData('credits')),
    ],
    [
      Markup.button.callback('Purchase Lifetime Access', buildMenuCallbackData('lifetime_offer')),
      Markup.button.callback('Buy Credits', buildMenuCallbackData('buy_credits')),
    ],
    [
      Markup.button.callback('Source Channel', buildMenuCallbackData('manage_src')),
      Markup.button.callback('Destination Channels', buildMenuCallbackData('my_dsts')),
    ],
    [
      Markup.button.callback('Distribution Settings', buildMenuCallbackData('dist_settings')),
      Markup.button.callback('Delivery History', buildMenuCallbackData('history')),
    ],
    [
      Markup.button.callback('Payment History', buildMenuCallbackData('payments')),
      Markup.button.callback('Credit Transaction History', buildMenuCallbackData('credit_history')),
    ],
    [Markup.button.callback('Help and Support', buildMenuCallbackData('help'))],
  ]);
}

export function buildDistributionSettingsKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('Connect Source Channel', buildMenuCallbackData('connect_src')),
      Markup.button.callback('Add Destination Channel', buildMenuCallbackData('add_dst')),
    ],
    [
      Markup.button.callback('Language Settings', buildMenuCallbackData('langs')),
      Markup.button.callback('Distribution Status', buildMenuCallbackData('status')),
    ],
    [
      Markup.button.callback('Statistics & Reports', buildMenuCallbackData('stats')),
      Markup.button.callback('Failed Deliveries', buildMenuCallbackData('failed')),
    ],
    [
      Markup.button.callback('Pause Distribution', buildMenuCallbackData('pause')),
      Markup.button.callback('Resume Distribution', buildMenuCallbackData('resume')),
    ],
    [Markup.button.callback('« Back to Main Menu', buildMenuCallbackData('main'))],
  ]);
}

export function buildLifetimeOfferKeyboard(snapshot: AccountEntitlementSnapshot) {
  const rows: InlineKeyboardButton.CallbackButton[][] = [];

  if (snapshot.accessState === AccountAccessState.PAYMENT_REQUIRED) {
    rows.push([
      Markup.button.callback('Purchase Lifetime Access', buildMenuCallbackData('buy_lifetime')),
    ]);
  } else if (snapshot.accessState === AccountAccessState.LIFETIME_ACTIVE) {
    rows.push([Markup.button.callback('Buy More Credits', buildMenuCallbackData('buy_credits'))]);
  }

  rows.push([
    Markup.button.callback('My Account', buildMenuCallbackData('account')),
    Markup.button.callback('« Main Menu', buildMenuCallbackData('main')),
  ]);

  return Markup.inlineKeyboard(rows);
}

export function buildBackToMenuKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('« Back to Main Menu', buildMenuCallbackData('main'))],
  ]);
}

export function buildSourceManagementKeyboard(hasCurrentSource: boolean) {
  if (!hasCurrentSource) {
    return Markup.inlineKeyboard([
      [Markup.button.callback('Connect Source Channel', buildMenuCallbackData('connect_src'))],
      [Markup.button.callback('« Back to Main Menu', buildMenuCallbackData('main'))],
    ]);
  }

  return Markup.inlineKeyboard([
    [
      Markup.button.callback('Verify Access Again', buildMenuCallbackData('src_reverify')),
      Markup.button.callback('Replace Source', buildMenuCallbackData('src_replace')),
    ],
    [
      Markup.button.callback('Remove Source', buildMenuCallbackData('src_remove')),
      Markup.button.callback('« Back to Main Menu', buildMenuCallbackData('main')),
    ],
  ]);
}

function isPaginatedDestinations(
  input: PaginatedDestinations | readonly Destination[],
): input is PaginatedDestinations {
  return !Array.isArray(input);
}

function appendDestinationPaginationRows(
  rows: InlineKeyboardButton.CallbackButton[][],
  page: PaginatedDestinations,
  buildPageCallback: (targetPage: number) => string,
): void {
  if (page.totalPages <= 1) {
    return;
  }

  const navButtons: InlineKeyboardButton.CallbackButton[] = [];
  if (page.hasPreviousPage) {
    navButtons.push(Markup.button.callback('« Previous', buildPageCallback(page.page - 1)));
  }
  if (page.hasNextPage) {
    navButtons.push(Markup.button.callback('Next »', buildPageCallback(page.page + 1)));
  }
  if (navButtons.length > 0) {
    rows.push(navButtons);
  }

  if (page.totalPages > 2) {
    const jumpButtons: InlineKeyboardButton.CallbackButton[] = [];
    if (page.page > 2) {
      jumpButtons.push(Markup.button.callback('« First (Page 1)', buildPageCallback(1)));
    }
    if (page.page < page.totalPages - 1) {
      jumpButtons.push(
        Markup.button.callback(
          `Last (Page ${page.totalPages}) »`,
          buildPageCallback(page.totalPages),
        ),
      );
    }
    if (jumpButtons.length > 0) {
      rows.push(jumpButtons);
    }
  }
}

export function buildDestinationsListKeyboard(
  input: PaginatedDestinations | readonly Destination[],
) {
  const page = isPaginatedDestinations(input) ? input : paginateDestinationList(input);
  const startIndex = (page.page - 1) * page.pageSize;

  const rows: InlineKeyboardButton.CallbackButton[][] = page.items.map((destination, index) => {
    const num = startIndex + index + 1;
    const shortTitle =
      destination.title.length > 22 ? `${destination.title.slice(0, 21)}…` : destination.title;
    const label = `${num}. ${shortTitle} [${destination.targetLanguage.toUpperCase()}] (${destination.status})`;
    return [
      Markup.button.callback(
        label,
        buildDestinationCallbackData('view', destination.id, page.page),
      ),
    ];
  });

  appendDestinationPaginationRows(rows, page, buildDestinationsPageCallbackData);

  rows.push([
    Markup.button.callback('Add Destination Channel', buildMenuCallbackData('add_dst')),
    Markup.button.callback('« Back to Main Menu', buildMenuCallbackData('main')),
  ]);

  return Markup.inlineKeyboard(rows);
}

export function buildDestinationDetailKeyboard(destination: Destination, returnPage = 1) {
  const safeReturnPage = Number.isFinite(returnPage) && returnPage > 1 ? Math.floor(returnPage) : 1;
  const toggleButton =
    destination.status === DestinationStatus.ACTIVE
      ? Markup.button.callback(
          'Pause Destination',
          buildDestinationCallbackData('pause', destination.id, safeReturnPage),
        )
      : Markup.button.callback(
          'Resume Destination',
          buildDestinationCallbackData('resume', destination.id, safeReturnPage),
        );

  const backToDestinationsCallback =
    safeReturnPage > 1
      ? buildDestinationsPageCallbackData(safeReturnPage)
      : buildMenuCallbackData('my_dsts');

  return Markup.inlineKeyboard([
    [
      Markup.button.callback(
        'Change Language',
        buildDestinationCallbackData('change_language', destination.id, safeReturnPage),
      ),
      toggleButton,
    ],
    [
      Markup.button.callback(
        'Recheck Permissions',
        buildDestinationCallbackData('recheck', destination.id, safeReturnPage),
      ),
      Markup.button.callback(
        'Remove Destination',
        buildDestinationCallbackData('remove', destination.id, safeReturnPage),
      ),
    ],
    [
      Markup.button.callback('« My Destinations', backToDestinationsCallback),
      Markup.button.callback('« Main Menu', buildMenuCallbackData('main')),
    ],
  ]);
}

export function buildLanguageSettingsKeyboard(
  input: PaginatedDestinations | readonly Destination[],
) {
  const page = isPaginatedDestinations(input) ? input : paginateDestinationList(input);
  const startIndex = (page.page - 1) * page.pageSize;

  const rows: InlineKeyboardButton.CallbackButton[][] = page.items.map((destination, index) => {
    const num = startIndex + index + 1;
    const shortTitle =
      destination.title.length > 20 ? `${destination.title.slice(0, 19)}…` : destination.title;
    const label =
      page.totalPages > 1
        ? `#${num} Change: ${shortTitle} (${formatLanguageLabel(destination.targetLanguage)})`
        : `Change: ${shortTitle} (${formatLanguageLabel(destination.targetLanguage)})`;
    return [
      Markup.button.callback(
        label,
        buildDestinationCallbackData('change_language', destination.id, page.page),
      ),
    ];
  });

  appendDestinationPaginationRows(rows, page, buildLanguageSettingsPageCallbackData);

  rows.push([
    Markup.button.callback('Add Destination Channel', buildMenuCallbackData('add_dst')),
    Markup.button.callback('« Back to Main Menu', buildMenuCallbackData('main')),
  ]);

  return Markup.inlineKeyboard(rows);
}

export function buildCancelFlowKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('Cancel', buildFlowCancelCallbackData()),
      Markup.button.callback('« Main Menu', buildMenuCallbackData('main')),
    ],
  ]);
}

export function buildLanguagePickerKeyboard(flowId: string) {
  const rows: InlineKeyboardButton.CallbackButton[][] = [];
  const columns = 3;

  for (let index = 0; index < SUPPORTED_LANGUAGES.length; index += columns) {
    const slice = SUPPORTED_LANGUAGES.slice(index, index + columns);
    rows.push(
      slice.map((language) =>
        Markup.button.callback(
          language.buttonLabel,
          buildFlowLanguageCallbackData(flowId, language.code),
        ),
      ),
    );
  }

  rows.push([Markup.button.callback('Cancel', buildFlowCancelCallbackData())]);
  return Markup.inlineKeyboard(rows);
}

export function buildConfirmationKeyboard(flowId: string, confirmLabel = 'Confirm') {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback(confirmLabel, buildFlowConfirmCallbackData(flowId, 'yes')),
      Markup.button.callback('Cancel', buildFlowConfirmCallbackData(flowId, 'no')),
    ],
  ]);
}

export function buildDeliveryHistoryKeyboard(history: PaginatedDeliveryHistory) {
  const rows: InlineKeyboardButton.CallbackButton[][] = [];

  // Filter toggle row: All vs Failed Only
  const allLabel =
    history.filter === 'all' ? `• All (${history.allCount})` : `All (${history.allCount})`;
  const failedLabel =
    history.filter === 'failed'
      ? `• Failed (${history.failedCount})`
      : `Failed (${history.failedCount})`;
  rows.push([
    Markup.button.callback(allLabel, buildHistoryPageCallbackData('all', 1)),
    Markup.button.callback(failedLabel, buildHistoryPageCallbackData('failed', 1)),
  ]);

  // Per-item View Details buttons (bounded by pageSize <= 10)
  const startIndex = (history.page - 1) * history.pageSize;
  for (let i = 0; i < history.items.length; i += 1) {
    const item = history.items[i];
    if (!item) continue;
    const itemNum = startIndex + i + 1;
    const destShort =
      item.destination.title.length > 18
        ? `${item.destination.title.slice(0, 17)}…`
        : item.destination.title;
    const lang = item.destination.targetLanguage.toUpperCase();
    const label = `#${itemNum} Details: ${destShort} (${lang}) [${item.status}]`;
    rows.push([
      Markup.button.callback(
        label,
        buildDeliveryDetailCallbackData(history.filter, history.page, item.id),
      ),
    ]);
  }

  // Pagination row (Previous / Next)
  const navButtons: InlineKeyboardButton.CallbackButton[] = [];
  if (history.hasPreviousPage) {
    navButtons.push(
      Markup.button.callback(
        '« Previous',
        buildHistoryPageCallbackData(history.filter, history.page - 1),
      ),
    );
  }
  if (history.hasNextPage) {
    navButtons.push(
      Markup.button.callback(
        'Next »',
        buildHistoryPageCallbackData(history.filter, history.page + 1),
      ),
    );
  }
  if (navButtons.length > 0) {
    rows.push(navButtons);
  }

  rows.push([
    Markup.button.callback('Statistics & Reports', buildMenuCallbackData('stats')),
    Markup.button.callback('« Main Menu', buildMenuCallbackData('main')),
  ]);

  return Markup.inlineKeyboard(rows);
}

export function buildDeliveryDetailKeyboard(
  detail: DeliveryDetailView,
  returnFilter: DeliveryHistoryFilter = 'all',
  returnPage = 1,
) {
  const rows: InlineKeyboardButton.CallbackButton[][] = [];

  if (detail.retryEligibility.eligible) {
    rows.push([
      Markup.button.callback(
        '↻ Retry Delivery',
        buildDeliveryRetryCallbackData(returnFilter, returnPage, detail.id),
      ),
    ]);
  }

  rows.push([
    Markup.button.callback(
      '« Back to History',
      buildHistoryPageCallbackData(returnFilter, returnPage),
    ),
    Markup.button.callback('« Main Menu', buildMenuCallbackData('main')),
  ]);

  return Markup.inlineKeyboard(rows);
}

export function buildManualRetryResultKeyboard(
  deliveryId: string,
  returnFilter: DeliveryHistoryFilter = 'failed',
  returnPage = 1,
  showBuyCredits = false,
) {
  const rows: InlineKeyboardButton.CallbackButton[][] = [];
  if (showBuyCredits) {
    rows.push([Markup.button.callback('Buy Credits', buildMenuCallbackData('buy_credits'))]);
  }
  rows.push(
    [
      Markup.button.callback(
        'View Delivery Details',
        buildDeliveryDetailCallbackData(returnFilter, returnPage, deliveryId),
      ),
    ],
    [
      Markup.button.callback(
        '« Back to History',
        buildHistoryPageCallbackData(returnFilter, returnPage),
      ),
      Markup.button.callback('« Main Menu', buildMenuCallbackData('main')),
    ],
  );
  return Markup.inlineKeyboard(rows);
}

export function buildUserStatsKeyboard(stats: UserDistributionStatistics) {
  const topRow: InlineKeyboardButton.CallbackButton[] = [
    Markup.button.callback('Delivery History', buildHistoryPageCallbackData('all', 1)),
  ];

  if (stats.failedDeliveries > 0) {
    topRow.push(
      Markup.button.callback(
        `Failed Deliveries (${stats.failedDeliveries})`,
        buildHistoryPageCallbackData('failed', 1),
      ),
    );
  } else {
    topRow.push(Markup.button.callback('Refresh Stats', buildMenuCallbackData('stats')));
  }

  return Markup.inlineKeyboard([
    topRow,
    [
      Markup.button.callback('Distribution Status', buildMenuCallbackData('status')),
      Markup.button.callback('« Main Menu', buildMenuCallbackData('main')),
    ],
  ]);
}

export function buildAccountMenuKeyboard(snapshot: AccountEntitlementSnapshot) {
  const rows: InlineKeyboardButton.CallbackButton[][] = [];

  if (snapshot.accessState === AccountAccessState.SUSPENDED) {
    rows.push([
      Markup.button.callback('Payment History', buildMenuCallbackData('payments')),
      Markup.button.callback('Help and Support', buildMenuCallbackData('help')),
    ]);
    rows.push([Markup.button.callback('« Main Menu', buildMenuCallbackData('main'))]);
    return Markup.inlineKeyboard(rows);
  }

  if (snapshot.accessState === AccountAccessState.PAYMENT_REQUIRED) {
    return buildPaymentRequiredKeyboard();
  }

  rows.push([
    Markup.button.callback('My Access Status', buildMenuCallbackData('access_status')),
    Markup.button.callback('Credit Balance', buildMenuCallbackData('credits')),
  ]);

  if (snapshot.accessState === AccountAccessState.LIFETIME_ACTIVE) {
    rows.push([
      Markup.button.callback('Buy More Credits', buildMenuCallbackData('buy_credits')),
      Markup.button.callback('Credit History', buildMenuCallbackData('credit_history')),
    ]);
  }

  rows.push([
    Markup.button.callback('Payment History', buildMenuCallbackData('payments')),
    Markup.button.callback('« Main Menu', buildMenuCallbackData('main')),
  ]);

  return Markup.inlineKeyboard(rows);
}

export function buildCreditBalanceKeyboard(snapshot: AccountEntitlementSnapshot) {
  const rows: InlineKeyboardButton.CallbackButton[][] = [];

  if (snapshot.accessState === AccountAccessState.PAYMENT_REQUIRED) {
    rows.push([
      Markup.button.callback('Purchase Lifetime Access', buildMenuCallbackData('buy_lifetime')),
    ]);
  } else if (snapshot.accessState === AccountAccessState.LIFETIME_ACTIVE) {
    rows.push([
      Markup.button.callback('Buy More Credits', buildMenuCallbackData('buy_credits')),
      Markup.button.callback('Credit History', buildMenuCallbackData('credit_history')),
    ]);
  }

  rows.push([
    Markup.button.callback('My Account', buildMenuCallbackData('account')),
    Markup.button.callback('Payment History', buildMenuCallbackData('payments')),
  ]);
  rows.push([Markup.button.callback('« Main Menu', buildMenuCallbackData('main'))]);

  return Markup.inlineKeyboard(rows);
}

export function buildCreditHistoryKeyboard(history: PaginatedCreditHistory) {
  const rows: InlineKeyboardButton.CallbackButton[][] = [];
  const navButtons: InlineKeyboardButton.CallbackButton[] = [];

  if (history.hasPreviousPage) {
    navButtons.push(
      Markup.button.callback('« Previous', buildCreditHistoryPageCallbackData(history.page - 1)),
    );
  }
  if (history.hasNextPage) {
    navButtons.push(
      Markup.button.callback('Next »', buildCreditHistoryPageCallbackData(history.page + 1)),
    );
  }
  if (navButtons.length > 0) {
    rows.push(navButtons);
  }

  if (history.snapshot.accessState === AccountAccessState.PAYMENT_REQUIRED) {
    rows.push([
      Markup.button.callback('Purchase Lifetime Access', buildMenuCallbackData('buy_lifetime')),
    ]);
  } else if (history.snapshot.accessState === AccountAccessState.LIFETIME_ACTIVE) {
    rows.push([Markup.button.callback('Buy More Credits', buildMenuCallbackData('buy_credits'))]);
  }

  rows.push([
    Markup.button.callback('My Account', buildMenuCallbackData('account')),
    Markup.button.callback('Payment History', buildMenuCallbackData('payments')),
  ]);
  rows.push([Markup.button.callback('« Main Menu', buildMenuCallbackData('main'))]);

  return Markup.inlineKeyboard(rows);
}

export function buildZeroCreditsNotificationKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('Buy Credits', buildMenuCallbackData('buy_credits'))],
    [
      Markup.button.callback('Credit Balance', buildMenuCallbackData('credits')),
      Markup.button.callback('« Main Menu', buildMenuCallbackData('main')),
    ],
  ]);
}

export function buildBuyCreditsMenuKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('Preset Packages', buildMenuCallbackData('credit_packs')),
      Markup.button.callback('Custom Amount', buildMenuCallbackData('buy_custom_credits')),
    ],
    [
      Markup.button.callback('My Invoices', buildMenuCallbackData('invoices')),
      Markup.button.callback('Payment History', buildMenuCallbackData('payments')),
    ],
    [Markup.button.callback('« Back to Main Menu', buildMenuCallbackData('main'))],
  ]);
}

export function buildPresetCreditPackagesKeyboard(packs: readonly CreditPackDefinition[]) {
  const rows: InlineKeyboardButton.CallbackButton[][] = packs.map((pack) => [
    Markup.button.callback(pack.label, buildCreditPackCallbackData(pack.id)),
  ]);

  rows.push([
    Markup.button.callback('Custom Amount', buildMenuCallbackData('buy_custom_credits')),
    Markup.button.callback('My Invoices', buildMenuCallbackData('invoices')),
  ]);
  rows.push([
    Markup.button.callback('« Back to Buy Credits', buildMenuCallbackData('buy_credits')),
    Markup.button.callback('« Main Menu', buildMenuCallbackData('main')),
  ]);

  return Markup.inlineKeyboard(rows);
}

export const buildBuyCreditsKeyboard = buildPresetCreditPackagesKeyboard;

export function buildCustomAmountPromptKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('Cancel', buildFlowCancelCallbackData()),
      Markup.button.callback('« Buy Credits', buildMenuCallbackData('buy_credits')),
    ],
  ]);
}

export function buildCustomPurchaseRetryKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback(
        'Try Custom Amount Again',
        buildMenuCallbackData('buy_custom_credits'),
      ),
      Markup.button.callback('« Buy Credits', buildMenuCallbackData('buy_credits')),
    ],
    [
      Markup.button.callback('My Invoices', buildMenuCallbackData('invoices')),
      Markup.button.callback('« Main Menu', buildMenuCallbackData('main')),
    ],
  ]);
}

export function buildPaymentInvoiceKeyboard(
  paymentUrl: string,
  returnMenu: 'account' | 'credits' | 'buy_credits' = 'account',
  orderId?: string,
) {
  const rows: InlineKeyboardButton[][] = [[Markup.button.url('Pay with Heleket', paymentUrl)]];
  if (orderId) {
    rows.push([
      Markup.button.callback('Check Payment Status', buildPaymentOrderStatusCallbackData(orderId)),
      Markup.button.callback('My Invoices', buildMenuCallbackData('invoices')),
    ]);
  } else {
    rows.push([
      Markup.button.callback('My Invoices', buildMenuCallbackData('invoices')),
      Markup.button.callback('Payment History', buildMenuCallbackData('payments')),
    ]);
  }
  const backLabel =
    returnMenu === 'buy_credits'
      ? '« Buy Credits'
      : returnMenu === 'credits'
        ? '« Credit Balance'
        : '« My Account';
  rows.push([
    Markup.button.callback(backLabel, buildMenuCallbackData(returnMenu)),
    Markup.button.callback('« Main Menu', buildMenuCallbackData('main')),
  ]);
  return Markup.inlineKeyboard(rows);
}

export interface InvoiceDetailKeyboardOptions {
  readonly paymentUrl?: string | null;
  readonly isExpired?: boolean;
  readonly invoiceType?: InvoiceType;
  readonly accessState?: AccountAccessState;
}

export function buildPaymentOrderStatusKeyboard(
  orderId: string,
  paymentUrlOrOptions?: string | null | InvoiceDetailKeyboardOptions,
) {
  const options: InvoiceDetailKeyboardOptions =
    typeof paymentUrlOrOptions === 'string' ||
    paymentUrlOrOptions === null ||
    paymentUrlOrOptions === undefined
      ? { paymentUrl: paymentUrlOrOptions ?? null }
      : paymentUrlOrOptions;

  const isSuspended = options.accessState === AccountAccessState.SUSPENDED;
  const rows: InlineKeyboardButton[][] = [];

  if (!isSuspended && !options.isExpired && options.paymentUrl) {
    rows.push([Markup.button.url('Pay with Heleket', options.paymentUrl)]);
  }

  if (!isSuspended && options.isExpired) {
    if (
      options.invoiceType === InvoiceType.LIFETIME_PURCHASE &&
      options.accessState === AccountAccessState.PAYMENT_REQUIRED
    ) {
      rows.push([
        Markup.button.callback('Create New Invoice', buildMenuCallbackData('buy_lifetime')),
      ]);
    } else if (options.accessState === AccountAccessState.LIFETIME_ACTIVE) {
      rows.push([
        Markup.button.callback('Create New Invoice', buildMenuCallbackData('buy_credits')),
      ]);
    }
  }

  rows.push([
    Markup.button.callback('Refresh Status', buildPaymentOrderStatusCallbackData(orderId)),
    Markup.button.callback('My Invoices', buildMenuCallbackData('invoices')),
  ]);

  if (options.accessState === AccountAccessState.PAYMENT_REQUIRED || isSuspended) {
    rows.push([
      Markup.button.callback('My Account', buildMenuCallbackData('account')),
      Markup.button.callback('Payment History', buildMenuCallbackData('payments')),
    ]);
    return Markup.inlineKeyboard(rows);
  }

  rows.push([
    Markup.button.callback('Payment History', buildMenuCallbackData('payments')),
    Markup.button.callback('« Main Menu', buildMenuCallbackData('main')),
  ]);
  return Markup.inlineKeyboard(rows);
}

export function buildUserInvoicesKeyboard(
  invoicesPage: PaginatedPaymentHistory,
  accessState?: AccountAccessState,
  nowMs = Date.now(),
) {
  const rows: InlineKeyboardButton.CallbackButton[][] = [];

  const startIndex = (invoicesPage.page - 1) * invoicesPage.pageSize;
  invoicesPage.items.forEach((order, index) => {
    const num = startIndex + index + 1;
    const amountExact = formatExactUsdAmount(order.amountCents, order.currency);
    const shortStatus = isInvoiceEffectivelyExpired(order, nowMs)
      ? 'Expired'
      : order.status === PaymentOrderStatus.PENDING ||
          order.status === PaymentOrderStatus.AWAITING_PAYMENT
        ? 'Pending'
        : order.status === PaymentOrderStatus.PAID || order.status === PaymentOrderStatus.OVERPAID
          ? 'Paid'
          : order.status;
    const shortId =
      order.orderNumber.length > 18 ? `${order.orderNumber.slice(0, 17)}…` : order.orderNumber;
    rows.push([
      Markup.button.callback(
        `#${num} ${shortId} • ${amountExact} [${shortStatus}]`,
        buildInvoiceDetailCallbackData(order.id),
      ),
    ]);
  });

  const navButtons: InlineKeyboardButton.CallbackButton[] = [];
  if (invoicesPage.hasPreviousPage) {
    navButtons.push(
      Markup.button.callback('« Previous', buildInvoicesPageCallbackData(invoicesPage.page - 1)),
    );
  }
  if (invoicesPage.hasNextPage) {
    navButtons.push(
      Markup.button.callback('Next »', buildInvoicesPageCallbackData(invoicesPage.page + 1)),
    );
  }
  if (navButtons.length > 0) {
    rows.push(navButtons);
  }

  if (accessState === AccountAccessState.PAYMENT_REQUIRED) {
    rows.push([
      Markup.button.callback('Purchase Lifetime Access', buildMenuCallbackData('buy_lifetime')),
    ]);
    rows.push([
      Markup.button.callback('Payment History', buildMenuCallbackData('payments')),
      Markup.button.callback('My Account', buildMenuCallbackData('account')),
    ]);
    return Markup.inlineKeyboard(rows);
  }

  if (accessState === AccountAccessState.SUSPENDED) {
    rows.push([
      Markup.button.callback('Payment History', buildMenuCallbackData('payments')),
      Markup.button.callback('My Account', buildMenuCallbackData('account')),
    ]);
    rows.push([Markup.button.callback('Help and Support', buildMenuCallbackData('help'))]);
    return Markup.inlineKeyboard(rows);
  }

  if (accessState === AccountAccessState.LIFETIME_ACTIVE) {
    rows.push([
      Markup.button.callback('Buy Credits', buildMenuCallbackData('buy_credits')),
      Markup.button.callback('Payment History', buildMenuCallbackData('payments')),
    ]);
  } else {
    rows.push([
      Markup.button.callback('Payment History', buildMenuCallbackData('payments')),
      Markup.button.callback('My Account', buildMenuCallbackData('account')),
    ]);
  }
  rows.push([Markup.button.callback('« Main Menu', buildMenuCallbackData('main'))]);

  return Markup.inlineKeyboard(rows);
}

export function buildPaymentHistoryKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('My Invoices', buildMenuCallbackData('invoices')),
      Markup.button.callback('My Account', buildMenuCallbackData('account')),
    ],
    [
      Markup.button.callback('Credit Balance', buildMenuCallbackData('credits')),
      Markup.button.callback('« Main Menu', buildMenuCallbackData('main')),
    ],
  ]);
}

export function buildPaginatedPaymentHistoryKeyboard(
  history: PaginatedPaymentHistory,
  accessState?: AccountAccessState,
) {
  const rows: InlineKeyboardButton.CallbackButton[][] = [];
  const navButtons: InlineKeyboardButton.CallbackButton[] = [];

  if (history.hasPreviousPage) {
    navButtons.push(
      Markup.button.callback('« Previous', buildPaymentHistoryPageCallbackData(history.page - 1)),
    );
  }
  if (history.hasNextPage) {
    navButtons.push(
      Markup.button.callback('Next »', buildPaymentHistoryPageCallbackData(history.page + 1)),
    );
  }
  if (navButtons.length > 0) {
    rows.push(navButtons);
  }

  if (accessState === AccountAccessState.PAYMENT_REQUIRED) {
    rows.push([
      Markup.button.callback('Purchase Lifetime Access', buildMenuCallbackData('buy_lifetime')),
    ]);
    rows.push([
      Markup.button.callback('My Invoices', buildMenuCallbackData('invoices')),
      Markup.button.callback('My Account', buildMenuCallbackData('account')),
    ]);
    rows.push([Markup.button.callback('Help and Support', buildMenuCallbackData('help'))]);
    return Markup.inlineKeyboard(rows);
  }

  if (accessState === AccountAccessState.SUSPENDED) {
    rows.push([
      Markup.button.callback('My Invoices', buildMenuCallbackData('invoices')),
      Markup.button.callback('My Account', buildMenuCallbackData('account')),
    ]);
    rows.push([Markup.button.callback('Help and Support', buildMenuCallbackData('help'))]);
    return Markup.inlineKeyboard(rows);
  }

  rows.push([
    Markup.button.callback('My Invoices', buildMenuCallbackData('invoices')),
    Markup.button.callback('Credit Balance', buildMenuCallbackData('credits')),
  ]);
  rows.push([
    Markup.button.callback('My Account', buildMenuCallbackData('account')),
    Markup.button.callback('« Main Menu', buildMenuCallbackData('main')),
  ]);
  return Markup.inlineKeyboard(rows);
}

export function buildAdminMenuKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('User Management', buildAdminMenuCallbackData('users')),
      Markup.button.callback('Exempt Users', buildAdminMenuCallbackData('exempt')),
    ],
    [
      Markup.button.callback('Credit Management', buildAdminMenuCallbackData('credits')),
      Markup.button.callback('Lifetime Access Settings', buildAdminMenuCallbackData('lifetime')),
    ],
    [
      Markup.button.callback('Credit Package Management', buildAdminMenuCallbackData('packages')),
      Markup.button.callback('Payment Management', buildAdminMenuCallbackData('payments')),
    ],
    [
      Markup.button.callback('Invoice Management', buildAdminMenuCallbackData('invoices')),
      Markup.button.callback('Account Suspensions', buildAdminMenuCallbackData('suspensions')),
    ],
    [
      Markup.button.callback('Platform Statistics', buildAdminMenuCallbackData('stats')),
      Markup.button.callback('Audit Logs', buildAdminMenuCallbackData('audit')),
    ],
    [Markup.button.callback('Admin Logout', buildAdminMenuCallbackData('logout'))],
  ]);
}

export function buildAdminBackKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('« Admin Menu', buildAdminMenuCallbackData('home'))],
  ]);
}

export function buildAdminCancelKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('Cancel', buildAdminCancelCallbackData()),
      Markup.button.callback('« Admin Menu', buildAdminMenuCallbackData('home')),
    ],
  ]);
}

export function buildAdminConfirmKeyboard(flowId: string, confirmLabel = 'Confirm Action') {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback(confirmLabel, buildAdminConfirmCallbackData(flowId, 'yes')),
      Markup.button.callback('Cancel', buildAdminConfirmCallbackData(flowId, 'no')),
    ],
  ]);
}

export function buildAdminUsersListKeyboard(users: readonly AdminUserSummary[]) {
  const rows: InlineKeyboardButton.CallbackButton[][] = [
    [Markup.button.callback('Lookup / Search User', buildAdminMenuCallbackData('user_lookup'))],
  ];

  for (const user of users.slice(0, 10)) {
    const labelName = user.username ? `@${user.username}` : (user.firstName ?? user.telegramUserId);
    const shortName = labelName.length > 20 ? `${labelName.slice(0, 19)}…` : labelName;
    rows.push([
      Markup.button.callback(
        `${shortName} (${user.telegramUserId}) [${user.accessState}]`,
        buildAdminUserCallbackData('view', user.userId),
      ),
    ]);
  }

  rows.push([Markup.button.callback('« Admin Menu', buildAdminMenuCallbackData('home'))]);
  return Markup.inlineKeyboard(rows);
}

export function buildAdminUserDetailKeyboard(details: AdminUserFullDetails) {
  const uid = details.user.id;
  const rows: InlineKeyboardButton.CallbackButton[][] = [
    [
      Markup.button.callback('Inspect Wallet', buildAdminUserCallbackData('wallet', uid)),
      Markup.button.callback('Grant Credits', buildAdminUserCallbackData('grant_credits', uid)),
      Markup.button.callback('Revoke Credits', buildAdminUserCallbackData('revoke_credits', uid)),
    ],
    [
      details.entitlement.isExempt
        ? Markup.button.callback(
            'Remove Exemption',
            buildAdminUserCallbackData('exempt_remove', uid),
          )
        : Markup.button.callback('Add Exemption', buildAdminUserCallbackData('exempt_add', uid)),
      details.entitlement.isSuspended
        ? Markup.button.callback('Restore User', buildAdminUserCallbackData('restore', uid))
        : Markup.button.callback('Suspend User', buildAdminUserCallbackData('suspend', uid)),
    ],
  ];

  if (details.entitlement.flaggedForReview) {
    rows.push([
      Markup.button.callback(
        'Resolve Payment Review Flag',
        buildAdminUserCallbackData('clear_review', uid),
      ),
    ]);
  }

  rows.push([
    Markup.button.callback(
      'User Invoices',
      buildAdminInvoicesUserCallbackData(details.user.telegramUserId, 1),
    ),
    Markup.button.callback('« User Management', buildAdminMenuCallbackData('users')),
    Markup.button.callback('« Admin Menu', buildAdminMenuCallbackData('home')),
  ]);

  return Markup.inlineKeyboard(rows);
}

export function buildAdminWalletKeyboard(wallet: AdminPaginatedWalletInspection) {
  const rows: InlineKeyboardButton.CallbackButton[][] = [];
  const nav: InlineKeyboardButton.CallbackButton[] = [];
  if (wallet.hasPreviousPage) {
    nav.push(
      Markup.button.callback(
        '« Previous',
        buildAdminWalletPageCallbackData(wallet.user.id, wallet.page - 1),
      ),
    );
  }
  if (wallet.hasNextPage) {
    nav.push(
      Markup.button.callback(
        'Next »',
        buildAdminWalletPageCallbackData(wallet.user.id, wallet.page + 1),
      ),
    );
  }
  if (nav.length > 0) {
    rows.push(nav);
  }

  rows.push([
    Markup.button.callback(
      'Grant Credits',
      buildAdminUserCallbackData('grant_credits', wallet.user.id),
    ),
    Markup.button.callback(
      'Revoke Credits',
      buildAdminUserCallbackData('revoke_credits', wallet.user.id),
    ),
  ]);
  rows.push([
    Markup.button.callback('« User Details', buildAdminUserCallbackData('view', wallet.user.id)),
    Markup.button.callback('« Admin Menu', buildAdminMenuCallbackData('home')),
  ]);
  return Markup.inlineKeyboard(rows);
}

export function buildAdminExemptMenuKeyboard(users: readonly AdminUserSummary[]) {
  const rows: InlineKeyboardButton.CallbackButton[][] = [
    [
      Markup.button.callback('Add Exemption', buildAdminMenuCallbackData('exempt_add')),
      Markup.button.callback('Remove Exemption', buildAdminMenuCallbackData('exempt_rem')),
    ],
  ];
  for (const user of users.slice(0, 8)) {
    const labelName = user.username ? `@${user.username}` : user.telegramUserId;
    rows.push([
      Markup.button.callback(
        `${labelName} (${user.telegramUserId})`,
        buildAdminUserCallbackData('view', user.userId),
      ),
    ]);
  }
  rows.push([Markup.button.callback('« Admin Menu', buildAdminMenuCallbackData('home'))]);
  return Markup.inlineKeyboard(rows);
}

export function buildAdminCreditMenuKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('Grant Credits', buildAdminMenuCallbackData('grant_cr')),
      Markup.button.callback('Revoke Credits', buildAdminMenuCallbackData('revoke_cr')),
    ],
    [Markup.button.callback('Inspect User Wallet', buildAdminMenuCallbackData('wallet_chk'))],
    [Markup.button.callback('« Admin Menu', buildAdminMenuCallbackData('home'))],
  ]);
}

export function buildAdminLifetimeSettingsKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('Update Lifetime Price', buildAdminMenuCallbackData('set_price'))],
    [
      Markup.button.callback('Credit Packages', buildAdminMenuCallbackData('packages')),
      Markup.button.callback('« Admin Menu', buildAdminMenuCallbackData('home')),
    ],
  ]);
}

export function buildAdminPackagesKeyboard(packages: readonly CreditPackDefinition[]) {
  const rows: InlineKeyboardButton.CallbackButton[][] = [];

  for (let i = 0; i < packages.length; i += 1) {
    const pkg = packages[i];
    if (!pkg) continue;
    const statusBtn = pkg.isActive
      ? Markup.button.callback(
          `Disable ${pkg.credits.toLocaleString('en-US')}`,
          buildAdminPackageCallbackData('deactivate', pkg.id),
        )
      : Markup.button.callback(
          `Enable ${pkg.credits.toLocaleString('en-US')}`,
          buildAdminPackageCallbackData('activate', pkg.id),
        );
    const row: InlineKeyboardButton.CallbackButton[] = [statusBtn];
    if (i > 0) {
      row.push(Markup.button.callback('↑ Up', buildAdminPackageCallbackData('move_up', pkg.id)));
    }
    if (i < packages.length - 1) {
      row.push(
        Markup.button.callback('↓ Down', buildAdminPackageCallbackData('move_down', pkg.id)),
      );
    }
    rows.push(row);
  }

  rows.push([
    Markup.button.callback('Lifetime Settings', buildAdminMenuCallbackData('lifetime')),
    Markup.button.callback('« Admin Menu', buildAdminMenuCallbackData('home')),
  ]);
  return Markup.inlineKeyboard(rows);
}

export function buildAdminPaymentsKeyboard(overview: AdminPaymentsOverview) {
  const f = overview.filter;
  const c = overview.counts;
  const mark = (key: AdminPaymentsOverview['filter'], label: string) =>
    f === key ? `• ${label}` : label;

  const rows: InlineKeyboardButton.CallbackButton[][] = [
    [
      Markup.button.callback(
        mark('all', `All (${c.all})`),
        buildAdminPaymentsFilterCallbackData('all', 1),
      ),
      Markup.button.callback(
        mark('pending', `Pending (${c.pending})`),
        buildAdminPaymentsFilterCallbackData('pending', 1),
      ),
      Markup.button.callback(
        mark('paid', `Paid (${c.paid})`),
        buildAdminPaymentsFilterCallbackData('paid', 1),
      ),
    ],
    [
      Markup.button.callback(
        mark('failed', `Failed (${c.failed})`),
        buildAdminPaymentsFilterCallbackData('failed', 1),
      ),
      Markup.button.callback(
        mark('expired', `Expired (${c.expired})`),
        buildAdminPaymentsFilterCallbackData('expired', 1),
      ),
      Markup.button.callback(
        mark('review', `Review (${c.review})`),
        buildAdminPaymentsFilterCallbackData('review', 1),
      ),
    ],
    [
      Markup.button.callback('Search Payments by User', buildAdminMenuCallbackData('pay_search')),
      Markup.button.callback('Invoice Management', buildAdminMenuCallbackData('invoices')),
    ],
  ];

  if (!overview.targetUserId) {
    const nav: InlineKeyboardButton.CallbackButton[] = [];
    if (overview.hasPreviousPage) {
      nav.push(
        Markup.button.callback(
          '« Previous',
          buildAdminPaymentsFilterCallbackData(overview.filter, overview.page - 1),
        ),
      );
    }
    if (overview.hasNextPage) {
      nav.push(
        Markup.button.callback(
          'Next »',
          buildAdminPaymentsFilterCallbackData(overview.filter, overview.page + 1),
        ),
      );
    }
    if (nav.length > 0) {
      rows.push(nav);
    }
  }

  for (const item of overview.flaggedAccounts.slice(0, 5)) {
    const label = item.username ? `@${item.username}` : item.telegramUserId;
    rows.push([
      Markup.button.callback(
        `Resolve Review: ${label}`,
        buildAdminUserCallbackData('clear_review', item.userId),
      ),
    ]);
  }

  rows.push([
    Markup.button.callback(
      'Refresh',
      buildAdminPaymentsFilterCallbackData(overview.filter, overview.page),
    ),
    Markup.button.callback('« Admin Menu', buildAdminMenuCallbackData('home')),
  ]);
  return Markup.inlineKeyboard(rows);
}

export function buildAdminSuspensionsKeyboard(users: readonly AdminUserSummary[]) {
  const rows: InlineKeyboardButton.CallbackButton[][] = [
    [
      Markup.button.callback('Suspend User', buildAdminMenuCallbackData('suspend')),
      Markup.button.callback('Restore User', buildAdminMenuCallbackData('restore')),
    ],
  ];
  for (const user of users.slice(0, 8)) {
    const label = user.username ? `@${user.username}` : user.telegramUserId;
    rows.push([
      Markup.button.callback(
        `Inspect Suspended: ${label} (${user.telegramUserId})`,
        buildAdminUserCallbackData('view', user.userId),
      ),
    ]);
  }
  rows.push([Markup.button.callback('« Admin Menu', buildAdminMenuCallbackData('home'))]);
  return Markup.inlineKeyboard(rows);
}

export function buildAdminAuditLogsKeyboard(logs: AdminPaginatedAuditLogs) {
  const rows: InlineKeyboardButton.CallbackButton[][] = [];
  const nav: InlineKeyboardButton.CallbackButton[] = [];
  if (logs.hasPreviousPage) {
    nav.push(Markup.button.callback('« Previous', buildAdminAuditPageCallbackData(logs.page - 1)));
  }
  if (logs.hasNextPage) {
    nav.push(Markup.button.callback('Next »', buildAdminAuditPageCallbackData(logs.page + 1)));
  }
  if (nav.length > 0) {
    rows.push(nav);
  }
  rows.push([
    Markup.button.callback('Refresh Logs', buildAdminAuditPageCallbackData(logs.page)),
    Markup.button.callback('« Admin Menu', buildAdminMenuCallbackData('home')),
  ]);
  return Markup.inlineKeyboard(rows);
}

function toCompactUtcRange(from: Date | null, to: Date | null): string | null {
  if (!from || !to) {
    return null;
  }
  const fmt = (d: Date) =>
    `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
  return `${fmt(from)}-${fmt(to)}`;
}

export function buildAdminInvoicesKeyboard(view: AdminInvoiceManagementView) {
  const s = view.summary;
  const activeStatus = view.statusFilter;
  const activeType = view.invoiceType;
  const activePreset = view.datePreset === 'custom' ? 'all' : view.datePreset;

  const markStatus = (key: AdminInvoiceManagementView['statusFilter'], label: string) =>
    activeStatus === key ? `• ${label}` : label;
  const markType = (key: AdminInvoiceManagementView['invoiceType'], label: string) =>
    activeType === key ? `• ${label}` : label;
  const markDate = (key: AdminInvoiceManagementView['datePreset'], label: string) =>
    view.datePreset === key ? `• ${label}` : label;

  const rows: InlineKeyboardButton.CallbackButton[][] = [
    [
      Markup.button.callback(
        markStatus('all', `All (${s.totalInvoices})`),
        buildAdminInvoicesListCallbackData('all', activeType, activePreset, 1),
      ),
      Markup.button.callback(
        markStatus('paid', `Paid (${s.paidInvoices})`),
        buildAdminInvoicesListCallbackData('paid', activeType, activePreset, 1),
      ),
      Markup.button.callback(
        markStatus('pending', `Pending (${s.pendingInvoices})`),
        buildAdminInvoicesListCallbackData('pending', activeType, activePreset, 1),
      ),
      Markup.button.callback(
        markStatus('expired', `Expired (${s.expiredInvoices})`),
        buildAdminInvoicesListCallbackData('expired', activeType, activePreset, 1),
      ),
    ],
    [
      Markup.button.callback(
        markStatus('failed', `Failed (${s.failedInvoices})`),
        buildAdminInvoicesListCallbackData('failed', activeType, activePreset, 1),
      ),
      Markup.button.callback(
        markStatus('underpaid', `Underpaid (${s.underpaidInvoices})`),
        buildAdminInvoicesListCallbackData('underpaid', activeType, activePreset, 1),
      ),
      Markup.button.callback(
        markStatus('overpaid', `Overpaid (${s.overpaidInvoices})`),
        buildAdminInvoicesListCallbackData('overpaid', activeType, activePreset, 1),
      ),
      Markup.button.callback(
        markStatus('review', `Review (${s.flaggedForReviewInvoices})`),
        buildAdminInvoicesListCallbackData('review', activeType, activePreset, 1),
      ),
    ],
    [
      Markup.button.callback(
        markType('all', 'All Types'),
        buildAdminInvoicesListCallbackData(activeStatus, 'all', activePreset, 1),
      ),
      Markup.button.callback(
        markType(InvoiceType.CREDIT_PURCHASE, 'Credit'),
        buildAdminInvoicesListCallbackData(
          activeStatus,
          InvoiceType.CREDIT_PURCHASE,
          activePreset,
          1,
        ),
      ),
      Markup.button.callback(
        markType(InvoiceType.LIFETIME_PURCHASE, 'Lifetime'),
        buildAdminInvoicesListCallbackData(
          activeStatus,
          InvoiceType.LIFETIME_PURCHASE,
          activePreset,
          1,
        ),
      ),
    ],
    [
      Markup.button.callback(
        markDate('all', 'All Dates'),
        buildAdminInvoicesListCallbackData(activeStatus, activeType, 'all', 1),
      ),
      Markup.button.callback(
        markDate('today', 'Today'),
        buildAdminInvoicesListCallbackData(activeStatus, activeType, 'today', 1),
      ),
      Markup.button.callback(
        markDate('7d', '7d'),
        buildAdminInvoicesListCallbackData(activeStatus, activeType, '7d', 1),
      ),
      Markup.button.callback(
        markDate('30d', '30d'),
        buildAdminInvoicesListCallbackData(activeStatus, activeType, '30d', 1),
      ),
      Markup.button.callback(
        markDate('custom', 'Date Range'),
        buildAdminMenuCallbackData('inv_search_date'),
      ),
    ],
    [
      Markup.button.callback('Search Invoice ID', buildAdminMenuCallbackData('inv_search_id')),
      Markup.button.callback('Search TG User ID', buildAdminMenuCallbackData('inv_search_user')),
    ],
  ];

  const startIndex = (view.page - 1) * view.pageSize;
  view.items.forEach((entry, index) => {
    const num = startIndex + index + 1;
    const shortOrd =
      entry.order.orderNumber.length > 18
        ? `${entry.order.orderNumber.slice(0, 17)}…`
        : entry.order.orderNumber;
    const amountLabel = formatExactUsdAmount(entry.order.amountCents, entry.order.currency);
    rows.push([
      Markup.button.callback(
        `#${num} ${shortOrd} • ${amountLabel} [${entry.order.status}]`,
        buildAdminInvoiceDetailCallbackData(entry.order.id),
      ),
    ]);
  });

  const compactRange =
    view.datePreset === 'custom' ? toCompactUtcRange(view.createdFrom, view.createdTo) : null;
  const pageCb = (targetPage: number): string => {
    if (view.telegramUserId) {
      return buildAdminInvoicesUserCallbackData(view.telegramUserId, targetPage);
    }
    if (compactRange) {
      return buildAdminInvoicesDateCallbackData(compactRange, targetPage);
    }
    return buildAdminInvoicesListCallbackData(activeStatus, activeType, activePreset, targetPage);
  };

  if (!view.invoiceQuery) {
    const nav: InlineKeyboardButton.CallbackButton[] = [];
    if (view.hasPreviousPage) {
      nav.push(Markup.button.callback('« Previous', pageCb(view.page - 1)));
    }
    if (view.hasNextPage) {
      nav.push(Markup.button.callback('Next »', pageCb(view.page + 1)));
    }
    if (nav.length > 0) {
      rows.push(nav);
    }
  }

  rows.push([
    Markup.button.callback(
      'Refresh',
      view.invoiceQuery ? buildAdminMenuCallbackData('invoices') : pageCb(view.page),
    ),
    Markup.button.callback('« Admin Menu', buildAdminMenuCallbackData('home')),
  ]);
  return Markup.inlineKeyboard(rows);
}

export function buildAdminInvoiceDetailKeyboard(detail: AdminInvoiceDetails) {
  const rows: InlineKeyboardButton.CallbackButton[][] = [];

  if (detail.reconciliationEligibility.canReverifyWithHeleket) {
    rows.push([
      Markup.button.callback(
        'Verify Status with Heleket API',
        buildAdminInvoiceReverifyCallbackData(detail.invoiceId),
      ),
    ]);
  }

  if (detail.reconciliationEligibility.canRunExceptionalManualReconciliation) {
    rows.push([
      Markup.button.callback(
        'Exceptional Reconciliation (Audited)',
        buildAdminInvoiceReconcileCallbackData(detail.invoiceId),
      ),
    ]);
  }

  rows.push([
    Markup.button.callback(
      'Webhook & Audit Trail',
      buildAdminInvoiceAuditCallbackData(detail.invoiceId),
    ),
    Markup.button.callback('Inspect User', buildAdminUserCallbackData('view', detail.user.userId)),
  ]);
  rows.push([
    Markup.button.callback(
      'User Invoices',
      buildAdminInvoicesUserCallbackData(detail.user.telegramUserId, 1),
    ),
    Markup.button.callback('« Invoice Management', buildAdminMenuCallbackData('invoices')),
  ]);
  rows.push([Markup.button.callback('« Admin Menu', buildAdminMenuCallbackData('home'))]);
  return Markup.inlineKeyboard(rows);
}
