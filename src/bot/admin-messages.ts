import type { CreditPackDefinition } from '../billing/credit-packs.js';
import { InvoiceType, PaymentOrderKind, type AdminAuditLog } from '../generated/prisma/client.js';
import type {
  AdminAuthConfigSnapshot,
  AdminInvoiceDetails,
  AdminInvoiceManagementView,
  AdminInvoiceReconciliationResult,
  AdminPaginatedAuditLogs,
  AdminPaginatedWalletInspection,
  AdminPaymentsOverview,
  AdminPlatformStatistics,
  AdminUserFullDetails,
  AdminUserSummary,
  VerifiedAdminSession,
} from '../services/admin/index.js';
import type {
  AccountEntitlementSnapshot,
  ResolvedBillingConfig,
} from '../services/billing/index.js';
import type { AdminTargetSummary } from './session/session.types.js';

function formatUtc(date: Date | null | undefined): string {
  if (!date) {
    return 'N/A';
  }
  return date.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

function formatCents(cents: number, currency = 'USD'): string {
  const amount = cents / 100;
  const formatted = Number.isInteger(amount)
    ? amount.toLocaleString('en-US')
    : amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return currency.toUpperCase() === 'USD'
    ? `$${formatted}`
    : `${formatted} ${currency.toUpperCase()}`;
}

function formatExactCents(cents: number, currency = 'USD'): string {
  const amount = cents / 100;
  const formatted = amount.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return currency.toUpperCase() === 'USD'
    ? `$${formatted}`
    : `${formatted} ${currency.toUpperCase()}`;
}

export function formatAdminTargetIdentity(target: {
  readonly telegramUserId: string;
  readonly username: string | null;
  readonly firstName: string | null;
}): string {
  const parts: string[] = [];
  if (target.firstName) {
    parts.push(target.firstName);
  }
  if (target.username) {
    parts.push(`@${target.username}`);
  }
  parts.push(`ID: ${target.telegramUserId}`);
  return parts.join(' | ');
}

export function buildAdminPasswordPromptMessage(config: AdminAuthConfigSnapshot): string {
  return [
    'Administrator Authentication Required',
    '',
    'Please reply with the server administrator password in this private chat.',
    'Security rules:',
    '• Your password message will be deleted immediately after submission.',
    '• Never share or enter the administrator password in groups or channels.',
    `• Login locks temporarily after ${config.maxLoginAttempts} failed attempts.`,
    '',
    'Send /cancel to abort.',
  ].join('\n');
}

export function buildAdminMenuMessage(
  session: VerifiedAdminSession,
  config: AdminAuthConfigSnapshot,
): string {
  const remainingSec = Math.max(0, Math.floor((session.expiresAtMs - Date.now()) / 1_000));
  const remainingMin = Math.max(1, Math.ceil(remainingSec / 60));
  const inactivityMin = Math.max(1, Math.round(config.inactivityTimeoutSeconds / 60));

  return [
    'Administrator Panel (Authenticated)',
    '',
    `Admin Telegram ID: ${session.telegramUserId}`,
    `Session Remaining: ~${remainingMin} min (inactivity timeout: ${inactivityMin} min)`,
    '',
    'Select an administration section below or use /admin_logout when finished.',
    '',
    'Protected shortcuts: /user_lookup, /exempt_add, /exempt_remove, /exempt_list, /grant_credits, /revoke_credits, /suspend_user, /restore_user, /admin_logout',
  ].join('\n');
}

export function buildAdminUsersListMessage(users: readonly AdminUserSummary[]): string {
  const lines = [
    'User Management',
    '',
    `Showing ${users.length} most recently active account(s). Tap a user to view full details, or use "Lookup / Search User" (or /user_lookup).`,
  ];

  if (users.length === 0) {
    lines.push('', 'No registered users found yet.');
    return lines.join('\n');
  }

  lines.push('');
  for (const user of users.slice(0, 10)) {
    lines.push(
      `• ${formatAdminTargetIdentity(user)}`,
      `  State: ${user.accessState} | Credits: ${user.availableCreditBalance.toLocaleString('en-US')} avail (${user.creditBalance.toLocaleString('en-US')} total)${user.flaggedForReview ? ' | REVIEW FLAGGED' : ''}`,
    );
  }
  return lines.join('\n');
}

export function buildAdminUserFullDetailsMessage(details: AdminUserFullDetails): string {
  const { user, entitlement, sources, destinations, recentPayments, deliveryStats } = details;
  const activeSource = sources.find((s) => s.status === 'ACTIVE');

  const lines: string[] = [
    'User Account Details',
    '',
    `Account: ${formatAdminTargetIdentity(user)}`,
    `Internal ID: ${user.id}`,
    `User Status: ${user.status}`,
    `Effective Access State: ${entitlement.accessState}`,
    `Registered: ${formatUtc(user.createdAt)}`,
    '',
    'Access & Entitlements:',
    `• Lifetime Access: ${entitlement.lifetimeActive ? `ACTIVE (purchased ${formatUtc(entitlement.lifetimePurchasedAt)})` : 'Not Purchased'}`,
    `• Exempt: ${entitlement.isExempt ? `YES (${entitlement.exemptReason ?? 'Administrative exemption'}, since ${formatUtc(entitlement.exemptGrantedAt)})` : 'No'}`,
    `• Suspended: ${entitlement.isSuspended ? `YES (${entitlement.suspensionReason ?? 'Suspended'}, since ${formatUtc(entitlement.suspendedAt)})` : 'No'}`,
    `• Flagged for Payment Review: ${entitlement.flaggedForReview ? `YES (${entitlement.reviewReason ?? 'Review pending'})` : 'No'}`,
    '',
    'Credit Wallet:',
    `• Available Balance: ${entitlement.availableCreditBalance.toLocaleString('en-US')} credits (Total: ${entitlement.creditBalance.toLocaleString('en-US')}, Reserved: ${entitlement.reservedCreditBalance.toLocaleString('en-US')})`,
    `• Lifetime Complimentary: ${entitlement.complimentaryCreditBalance.toLocaleString('en-US')}`,
    `• Admin Complimentary: ${entitlement.adminComplimentaryCreditBalance.toLocaleString('en-US')}`,
    `• Purchased Credits: ${entitlement.purchasedCreditBalance.toLocaleString('en-US')}`,
    '',
    'Channels:',
    activeSource
      ? `• Active Source: ${activeSource.title} (${activeSource.telegramChannelId}${activeSource.username ? `, @${activeSource.username}` : ''})`
      : '• Active Source: None',
    `• Destinations (${destinations.length}):`,
  ];

  if (destinations.length === 0) {
    lines.push('  None configured');
  } else {
    for (const dst of destinations.slice(0, 8)) {
      lines.push(
        `  - ${dst.title} [${dst.targetLanguage.toUpperCase()}] (${dst.status}) ID: ${dst.telegramChannelId}`,
      );
    }
    if (destinations.length > 8) {
      lines.push(`  …and ${destinations.length - 8} more destination(s)`);
    }
  }

  lines.push(
    '',
    `Delivery History: ${deliveryStats.total} total (${deliveryStats.delivered} delivered, ${deliveryStats.failed} failed, ${deliveryStats.pending} pending)`,
  );
  if (details.recentDeliveries.length > 0) {
    for (const del of details.recentDeliveries.slice(0, 4)) {
      lines.push(
        `  - [${del.status}] ${del.destinationTitle} (${del.targetLanguage.toUpperCase()}) — ${formatUtc(del.deliveredAt ?? del.createdAt)}`,
      );
    }
  }

  lines.push('', `Recent Payments (${recentPayments.length}):`);
  if (recentPayments.length === 0) {
    lines.push('  No payment orders recorded.');
  } else {
    for (const order of recentPayments.slice(0, 4)) {
      const kindLabel =
        order.kind === PaymentOrderKind.LIFETIME_ACCESS ? 'Lifetime' : 'Credit Pack';
      lines.push(
        `  - ${order.orderNumber}: ${kindLabel} ${formatCents(order.amountCents, order.currency)} [${order.status}] (${formatUtc(order.createdAt)})`,
      );
    }
  }

  return lines.join('\n');
}

export function buildAdminWalletInspectionMessage(wallet: AdminPaginatedWalletInspection): string {
  const { user, entitlement, transactions } = wallet;
  const lines: string[] = [
    'Credit Wallet Inspection',
    '',
    `User: ${formatAdminTargetIdentity(user)}`,
    `Access State: ${entitlement.accessState}`,
    `Total Balance: ${entitlement.creditBalance.toLocaleString('en-US')} | Available: ${entitlement.availableCreditBalance.toLocaleString('en-US')} | Reserved: ${entitlement.reservedCreditBalance.toLocaleString('en-US')}`,
    `• Lifetime Complimentary: ${entitlement.complimentaryCreditBalance.toLocaleString('en-US')}`,
    `• Admin Complimentary: ${entitlement.adminComplimentaryCreditBalance.toLocaleString('en-US')}`,
    `• Purchased Credits: ${entitlement.purchasedCreditBalance.toLocaleString('en-US')}`,
  ];

  if (entitlement.activeExpiringAdminGrants.length > 0) {
    lines.push('', 'Active Expiring Admin Grants:');
    for (const grant of entitlement.activeExpiringAdminGrants) {
      lines.push(
        `• ${grant.remainingCredits.toLocaleString('en-US')}/${grant.initialCredits.toLocaleString('en-US')} credits — expires ${formatUtc(grant.expiresAt)} (${grant.reason})`,
      );
    }
  }

  lines.push(
    '',
    `Credit Transactions (Page ${wallet.page} of ${wallet.totalPages} • ${wallet.totalItems} total):`,
  );

  if (transactions.length === 0) {
    lines.push('No credit transactions recorded.');
  } else {
    for (const tx of transactions) {
      const sign =
        tx.amount > 0 ? `+${tx.amount.toLocaleString('en-US')}` : tx.amount.toLocaleString('en-US');
      lines.push(
        `• [${formatUtc(tx.createdAt)}] ${tx.type} (${tx.category}): ${sign} → bal ${tx.balanceAfter.toLocaleString('en-US')}`,
        `  ${tx.description}`,
      );
    }
  }

  return lines.join('\n');
}

export function buildAdminExemptListMessage(users: readonly AdminUserSummary[]): string {
  const lines: string[] = [
    'Exempt Users',
    '',
    'Exempt accounts receive complimentary full access without lifetime payment or credit deductions (all deliveries are still recorded). Suspension still overrides exemption.',
    '',
  ];

  if (users.length === 0) {
    lines.push('No exempt users are currently configured.');
    return lines.join('\n');
  }

  lines.push(`Total Exempt Users Shown: ${users.length}`);
  for (const user of users) {
    lines.push(
      `• ${formatAdminTargetIdentity(user)}`,
      `  Effective State: ${user.accessState} | Granted: ${formatUtc(user.exemptGrantedAt)} | Reason: ${user.exemptReason ?? 'N/A'}`,
    );
  }
  return lines.join('\n');
}

export function buildAdminCreditMenuMessage(): string {
  return [
    'Credit Management',
    '',
    'Choose an administrative credit action below:',
    '• Grant Credits — add administrative complimentary credits (optional expiration, audited).',
    '• Revoke Credits — revoke unreserved administrative complimentary credits (audited).',
    '• Inspect User Wallet — view category balances, expiring grants, and full ledger history.',
    '',
    'Fixed platform rate: USD 10 = 1,000 credits (1 credit per successful destination delivery).',
  ].join('\n');
}

export function buildAdminLifetimeSettingsMessage(config: ResolvedBillingConfig): string {
  return [
    'Lifetime Access & Pricing Settings',
    '',
    `Current Lifetime Access Price: ${formatCents(config.lifetimePriceCents, config.lifetimeCurrency)} (${config.lifetimeCurrency}, one-time)`,
    `Complimentary Bonus Credits Included: ${config.lifetimeBonusCredits.toLocaleString('en-US')} credits`,
    `Fixed Credit Exchange Rate: $10 = ${(config.creditsPerUsd * 10).toLocaleString('en-US')} credits ($1 = ${config.creditsPerUsd.toLocaleString('en-US')} credits)`,
    `Minimum Credit Purchase: ${formatCents(config.minCreditPurchaseCents, config.lifetimeCurrency)} (${config.minCreditPurchaseCredits.toLocaleString('en-US')} credits)`,
    `Billing Rule: ${config.creditsPerDelivery} credit per successful destination delivery`,
    '',
    'Policy Notes:',
    '• No recurring subscriptions and no free trials.',
    '• Updating the lifetime price requires explicit business-owner confirmation and preserves all completed historical payment records.',
  ].join('\n');
}

export function buildAdminPackagesMessage(
  config: ResolvedBillingConfig,
  packages: readonly CreditPackDefinition[],
): string {
  const lines: string[] = [
    'Credit Package Management',
    '',
    `Fixed Exchange Rate: $10 = ${(config.creditsPerUsd * 10).toLocaleString('en-US')} credits | Minimum Purchase: ${formatCents(config.minCreditPurchaseCents, config.lifetimeCurrency)} (${config.minCreditPurchaseCredits.toLocaleString('en-US')} credits)`,
    '',
    'Configured Credit Packages (in display order):',
  ];

  for (let i = 0; i < packages.length; i += 1) {
    const pkg = packages[i];
    if (!pkg) continue;
    lines.push(
      `${i + 1}. ${pkg.credits.toLocaleString('en-US')} credits — ${formatCents(pkg.amountCents, pkg.currency)} (${pkg.id}) [${pkg.isActive ? 'ACTIVE' : 'INACTIVE'}] (order: ${pkg.displayOrder})`,
    );
  }

  lines.push('', 'Use the buttons below to activate, deactivate, or reorder packages.');
  return lines.join('\n');
}

export function buildAdminPaymentsOverviewMessage(
  overview: AdminPaymentsOverview,
  targetUserLabel?: string,
): string {
  const filterTitle: Record<AdminPaymentsOverview['filter'], string> = {
    all: 'All Payments',
    pending: 'Pending Payments',
    paid: 'Successful Payments (Paid / Overpaid)',
    failed: 'Failed / Cancelled Payments',
    expired: 'Expired Payments',
    review: 'Payments Requiring Review',
  };

  const lines: string[] = [
    `Payment Management (Heleket) — ${filterTitle[overview.filter]}`,
    ...(targetUserLabel ? [`Filtered User: ${targetUserLabel}`] : []),
    `Counts: All ${overview.counts.all} | Pending ${overview.counts.pending} | Paid ${overview.counts.paid} | Failed ${overview.counts.failed} | Expired ${overview.counts.expired} | Review ${overview.counts.review}`,
    `Page ${overview.page} of ${overview.totalPages} (${overview.totalItems} matching order${overview.totalItems === 1 ? '' : 's'})`,
    '',
  ];

  if (overview.flaggedAccounts.length > 0) {
    lines.push(`Accounts Flagged for Payment Review (${overview.flaggedAccounts.length}):`);
    for (const item of overview.flaggedAccounts.slice(0, 5)) {
      lines.push(
        `• ${formatAdminTargetIdentity(item)} [${item.accessState}]`,
        `  Reason: ${item.reviewReason ?? 'Flagged'} (${formatUtc(item.reviewFlaggedAt)})`,
      );
    }
    lines.push('');
  }

  lines.push('Matching Payment Orders:');
  if (overview.recentOrders.length === 0) {
    lines.push('  No matching payment orders found.');
  } else {
    for (const entry of overview.recentOrders) {
      const { order } = entry;
      const userLabel = entry.userUsername
        ? `@${entry.userUsername} (${entry.userTelegramId})`
        : entry.userTelegramId;
      const kindLabel =
        order.kind === PaymentOrderKind.LIFETIME_ACCESS
          ? `Lifetime (+${order.creditsToGrant.toLocaleString('en-US')} bonus)`
          : `Pack ${entry.packageCode ?? `${order.creditsToGrant.toLocaleString('en-US')} cr`}`;
      const netPart = order.providerNetwork ? ` | Net: ${order.providerNetwork}` : '';
      const invPart = order.providerInvoiceId ? ` | Inv: ${order.providerInvoiceId}` : '';
      const paidPart = order.paidAt ? ` | Paid: ${formatUtc(order.paidAt)}` : '';
      lines.push(
        `• ${order.orderNumber} — ${userLabel}`,
        `  ${kindLabel} | ${formatCents(order.amountCents, order.currency)} | Status: ${order.status}${order.requiresReview ? ' [REVIEW]' : ''}${netPart}`,
        `  Created: ${formatUtc(order.createdAt)}${paidPart}${invPart}`,
      );
      if (order.reviewNote) {
        lines.push(`  Note: ${order.reviewNote.slice(0, 140)}`);
      }
    }
  }

  lines.push(
    '',
    'Security note: Payments can only become PAID via verified Heleket webhooks or verified Heleket API lookup. Any manual credit accounting adjustment requires authenticated admin confirmation and is audited.',
  );

  return lines.join('\n');
}

export function buildAdminSuspensionsMessage(users: readonly AdminUserSummary[]): string {
  const lines: string[] = [
    'Account Suspensions',
    '',
    'Suspension immediately blocks message distribution and overrides both lifetime access and administrative exemptions.',
    '',
  ];

  if (users.length === 0) {
    lines.push('No accounts are currently suspended.');
    return lines.join('\n');
  }

  lines.push(`Currently Suspended Accounts (${users.length}):`);
  for (const user of users) {
    lines.push(
      `• ${formatAdminTargetIdentity(user)}`,
      `  Suspended At: ${formatUtc(user.suspendedAt)} | Reason: ${user.suspensionReason ?? 'N/A'}`,
    );
  }
  return lines.join('\n');
}

export function buildAdminPlatformStatsMessage(stats: AdminPlatformStatistics): string {
  return [
    'Platform Statistics',
    '',
    'Users & Access States:',
    `• Total Users: ${stats.users.total.toLocaleString('en-US')} (${stats.users.active} active, ${stats.users.suspended} suspended)`,
    `• PAYMENT_REQUIRED: ${stats.users.paymentRequired.toLocaleString('en-US')}`,
    `• LIFETIME_ACTIVE: ${stats.users.lifetimeActive.toLocaleString('en-US')}`,
    `• EXEMPT: ${stats.users.exempt.toLocaleString('en-US')}`,
    `• Flagged for Payment Review: ${stats.users.flaggedForReview.toLocaleString('en-US')}`,
    '',
    'Channels:',
    `• Active Sources: ${stats.channels.activeSources.toLocaleString('en-US')}`,
    `• Destinations: ${stats.channels.totalDestinations.toLocaleString('en-US')} (${stats.channels.activeDestinations} active, ${stats.channels.pausedDestinations} paused)`,
    '',
    'Deliveries:',
    `• Total: ${stats.deliveries.total.toLocaleString('en-US')} | Delivered: ${stats.deliveries.delivered.toLocaleString('en-US')} | Failed: ${stats.deliveries.failed.toLocaleString('en-US')} | Pending: ${stats.deliveries.pending.toLocaleString('en-US')}`,
    '',
    'Payments (Heleket):',
    `• Paid Lifetime Orders: ${stats.payments.paidLifetimeCount.toLocaleString('en-US')}`,
    `• Paid Credit Pack Orders: ${stats.payments.paidCreditPackCount.toLocaleString('en-US')}`,
    `• Settled Revenue: ${formatCents(stats.payments.settledRevenueCents, 'USD')}`,
    `• Pending: ${stats.payments.pendingCount} | Disputed/Reversed: ${stats.payments.disputedOrReversedCount} | Failed/Expired: ${stats.payments.failedOrExpiredCount}`,
    '',
    'Credit Wallets Across Platform:',
    `• Total Balance: ${stats.credits.totalBalance.toLocaleString('en-US')} (Reserved: ${stats.credits.reservedBalance.toLocaleString('en-US')})`,
    `• Lifetime Complimentary: ${stats.credits.complimentaryBalance.toLocaleString('en-US')} | Admin Complimentary: ${stats.credits.adminComplimentaryBalance.toLocaleString('en-US')} | Purchased: ${stats.credits.purchasedBalance.toLocaleString('en-US')}`,
    '',
    `Credit Packages: ${stats.packages.active} active of ${stats.packages.total} total`,
    `Admin Audit Log Records: ${stats.auditLogsTotal.toLocaleString('en-US')}`,
  ].join('\n');
}

export function buildAdminAuditLogsMessage(logs: AdminPaginatedAuditLogs): string {
  const lines: string[] = [
    `Administrator Audit Logs (Page ${logs.page} of ${logs.totalPages} • ${logs.totalItems} total)`,
    '',
  ];

  if (logs.items.length === 0) {
    lines.push('No audit log entries recorded yet.');
    return lines.join('\n');
  }

  for (const entry of logs.items) {
    lines.push(formatAuditLogLine(entry));
  }
  return lines.join('\n');
}

function formatAuditLogLine(entry: AdminAuditLog): string {
  const targetPart = entry.targetTelegramUserId
    ? ` | Target TG: ${entry.targetTelegramUserId}`
    : '';
  const reasonPart = entry.reason ? `\n  Reason: ${entry.reason}` : '';
  return `• [${formatUtc(entry.createdAt)}] ${entry.action}\n  Admin TG: ${entry.adminTelegramUserId}${targetPart}${reasonPart}`;
}

export function buildAdminConfirmExemptionAddMessage(
  target: AdminTargetSummary,
  snapshot: AccountEntitlementSnapshot,
  reason: string,
): string {
  return [
    'Confirm Add Exemption',
    '',
    `Target Account: ${formatAdminTargetIdentity(target)}`,
    `Current Access State: ${snapshot.accessState}`,
    `Current Available Credits: ${snapshot.availableCreditBalance.toLocaleString('en-US')}`,
    `Reason: ${reason}`,
    '',
    'This grants complimentary full access without lifetime payment or credit deductions.',
    'Confirm to apply this exemption?',
  ].join('\n');
}

export function buildAdminConfirmExemptionRemoveMessage(
  target: AdminTargetSummary,
  snapshot: AccountEntitlementSnapshot,
  reason: string,
): string {
  const expectedNextState = snapshot.isSuspended
    ? 'SUSPENDED'
    : snapshot.lifetimeActive
      ? 'LIFETIME_ACTIVE'
      : 'PAYMENT_REQUIRED';
  return [
    'Confirm Remove Exemption',
    '',
    `Target Account: ${formatAdminTargetIdentity(target)}`,
    `Current Access State: ${snapshot.accessState}`,
    `Expected State After Removal: ${expectedNextState}`,
    `Reason: ${reason}`,
    '',
    'All payment records, purchased credits, complimentary credits, and delivery history will be preserved.',
    'Confirm to remove this exemption?',
  ].join('\n');
}

export function buildAdminConfirmGrantCreditsMessage(
  target: AdminTargetSummary,
  snapshot: AccountEntitlementSnapshot,
  credits: number,
  expiresAtIso: string | null,
  reason: string,
): string {
  return [
    'Confirm Grant Administrative Credits',
    '',
    `Target Account: ${formatAdminTargetIdentity(target)}`,
    `Current Available Credits: ${snapshot.availableCreditBalance.toLocaleString('en-US')}`,
    `Grant Amount: +${credits.toLocaleString('en-US')} credits (Admin Complimentary)`,
    `Expiration: ${expiresAtIso ? formatUtc(new Date(expiresAtIso)) : 'No expiration'}`,
    `Reason: ${reason}`,
    '',
    'Confirm to credit this user wallet and record an audit log?',
  ].join('\n');
}

export function buildAdminConfirmRevokeCreditsMessage(
  target: AdminTargetSummary,
  snapshot: AccountEntitlementSnapshot,
  credits: number,
  reason: string,
): string {
  return [
    'Confirm Revoke Administrative Credits',
    '',
    `Target Account: ${formatAdminTargetIdentity(target)}`,
    `Current Admin Complimentary Balance: ${snapshot.adminComplimentaryCreditBalance.toLocaleString('en-US')}`,
    `Requested Revocation: -${credits.toLocaleString('en-US')} credits`,
    `Reason: ${reason}`,
    '',
    'Only unreserved administrative complimentary credits will be revoked (purchased credits are untouched).',
    'Confirm to apply revocation?',
  ].join('\n');
}

export function buildAdminConfirmSuspendMessage(
  target: AdminTargetSummary,
  snapshot: AccountEntitlementSnapshot,
  reason: string,
): string {
  return [
    'Confirm Suspend Account',
    '',
    `Target Account: ${formatAdminTargetIdentity(target)}`,
    `Current Access State: ${snapshot.accessState}`,
    `Reason: ${reason}`,
    '',
    'WARNING: Suspending an account immediately disables distribution and overrides both lifetime access and exemptions.',
    'Confirm suspension?',
  ].join('\n');
}

export function buildAdminConfirmRestoreMessage(
  target: AdminTargetSummary,
  snapshot: AccountEntitlementSnapshot,
  reason: string,
): string {
  const restoredState = snapshot.isExempt
    ? 'EXEMPT'
    : snapshot.lifetimeActive
      ? 'LIFETIME_ACTIVE'
      : 'PAYMENT_REQUIRED';
  return [
    'Confirm Restore Suspended Account',
    '',
    `Target Account: ${formatAdminTargetIdentity(target)}`,
    `Current Access State: ${snapshot.accessState}`,
    `Restored Access State: ${restoredState}`,
    `Reason: ${reason}`,
    '',
    'Confirm restoration?',
  ].join('\n');
}

export function buildAdminConfirmLifetimePriceMessage(
  currentConfig: ResolvedBillingConfig,
  newPriceCents: number,
  reason: string,
): string {
  return [
    'Confirm Lifetime Access Price Change (Business Owner Confirmation Required)',
    '',
    `Current Lifetime Price: ${formatCents(currentConfig.lifetimePriceCents, currentConfig.lifetimeCurrency)} (${currentConfig.lifetimeCurrency})`,
    `New Lifetime Price: ${formatCents(newPriceCents, currentConfig.lifetimeCurrency)} (${currentConfig.lifetimeCurrency})`,
    `Included Bonus Credits: ${currentConfig.lifetimeBonusCredits.toLocaleString('en-US')} (unchanged)`,
    `Reason: ${reason}`,
    '',
    'Existing completed PaymentOrder records will NOT be altered.',
    'Confirm as authorized business owner?',
  ].join('\n');
}

export function buildAdminConfirmPaymentReviewMessage(
  target: AdminTargetSummary,
  snapshot: AccountEntitlementSnapshot,
  resolutionNote: string,
): string {
  return [
    'Confirm Clear Payment Review Flag',
    '',
    `Target Account: ${formatAdminTargetIdentity(target)}`,
    `Current Review Reason: ${snapshot.reviewReason ?? 'Flagged'}`,
    `Resolution Note: ${resolutionNote}`,
    '',
    'Confirm clearing the review flag and logging this audit record?',
  ].join('\n');
}

function formatInvoiceStatusFilterLabel(
  filter: AdminInvoiceManagementView['statusFilter'],
): string {
  const map: Record<AdminInvoiceManagementView['statusFilter'], string> = {
    all: 'All Statuses',
    paid: 'Paid (Exact)',
    settled: 'Paid & Overpaid (Settled)',
    pending: 'Pending / Awaiting Payment',
    expired: 'Expired',
    failed: 'Failed',
    cancelled: 'Cancelled',
    underpaid: 'Underpaid',
    overpaid: 'Overpaid',
    review: 'Review / Exceptions',
  };
  return map[filter];
}

function formatInvoiceTypeFilterLabel(filter: AdminInvoiceManagementView['invoiceType']): string {
  if (filter === InvoiceType.CREDIT_PURCHASE) {
    return 'Credit Purchase';
  }
  if (filter === InvoiceType.LIFETIME_PURCHASE) {
    return 'Lifetime Purchase';
  }
  return 'All Types';
}

function formatInvoiceDateFilterLabel(view: AdminInvoiceManagementView): string {
  if (view.datePreset === 'today') {
    return 'Today (UTC)';
  }
  if (view.datePreset === '7d') {
    return 'Last 7 Days';
  }
  if (view.datePreset === '30d') {
    return 'Last 30 Days';
  }
  if (view.createdFrom || view.createdTo) {
    const fromStr = view.createdFrom ? view.createdFrom.toISOString().slice(0, 10) : '…';
    const toStr = view.createdTo ? view.createdTo.toISOString().slice(0, 10) : '…';
    return fromStr === toStr ? `${fromStr} UTC` : `${fromStr} to ${toStr} UTC`;
  }
  return 'All Dates';
}

export function buildAdminInvoiceManagementMessage(view: AdminInvoiceManagementView): string {
  const { summary } = view;
  const rev = summary.verifiedRevenue;
  const nonRev = summary.nonRevenueAmounts;
  const currency = rev.currency;

  const activeFilters: string[] = [
    `Status: ${formatInvoiceStatusFilterLabel(view.statusFilter)}`,
    `Type: ${formatInvoiceTypeFilterLabel(view.invoiceType)}`,
    `Date: ${formatInvoiceDateFilterLabel(view)}`,
  ];
  if (view.invoiceQuery) {
    activeFilters.push(`Invoice Search: ${view.invoiceQuery}`);
  }
  if (view.telegramUserId) {
    activeFilters.push(`Telegram User ID: ${view.telegramUserId}`);
  }

  const lines: string[] = [
    'Invoice Management (Heleket)',
    `Filters: ${activeFilters.join(' | ')}`,
    '',
    'Invoice Overview:',
    `• Total Invoices: ${summary.totalInvoices.toLocaleString('en-US')}`,
    `• Paid Invoices: ${summary.paidInvoices.toLocaleString('en-US')}${summary.overpaidInvoices > 0 ? ` (${summary.verifiedPaidInvoices.toLocaleString('en-US')} total verified incl. overpaid)` : ''}`,
    `• Pending Invoices: ${summary.pendingInvoices.toLocaleString('en-US')}`,
    `• Expired Invoices: ${summary.expiredInvoices.toLocaleString('en-US')}`,
    `• Failed Invoices: ${summary.failedInvoices.toLocaleString('en-US')}${summary.cancelledInvoices > 0 ? ` | Cancelled: ${summary.cancelledInvoices.toLocaleString('en-US')}` : ''}`,
    `• Underpaid Invoices: ${summary.underpaidInvoices.toLocaleString('en-US')}`,
    `• Overpaid Invoices: ${summary.overpaidInvoices.toLocaleString('en-US')}`,
  ];

  if (summary.reviewRequiredInvoices > 0 || summary.disputedOrReversedInvoices > 0) {
    lines.push(
      `• Review Required: ${summary.reviewRequiredInvoices.toLocaleString('en-US')} | Disputed/Reversed: ${summary.disputedOrReversedInvoices.toLocaleString('en-US')}`,
    );
  }

  lines.push(
    '',
    'Verified Paid Revenue (Settled Only):',
    `• Credit Purchase Revenue: ${formatExactCents(rev.creditPurchaseRevenueCents, currency)} (${rev.creditPurchaseCount.toLocaleString('en-US')} paid)`,
    `• Lifetime Purchase Revenue: ${formatExactCents(rev.lifetimePurchaseRevenueCents, currency)} (${rev.lifetimePurchaseCount.toLocaleString('en-US')} paid)`,
    `• Total Verified Revenue: ${formatExactCents(rev.totalVerifiedRevenueCents, currency)} (${rev.totalVerifiedCount.toLocaleString('en-US')} paid)`,
    '',
    'Unpaid / Non-Revenue Invoice Amounts (Excluded from Revenue):',
    `• Pending Amount: ${formatExactCents(nonRev.pendingAmountCents, currency)} | Underpaid Expected: ${formatExactCents(nonRev.underpaidExpectedAmountCents, currency)}`,
    `• Expired Amount: ${formatExactCents(nonRev.expiredAmountCents, currency)} | Failed Amount: ${formatExactCents(nonRev.failedAmountCents, currency)}${nonRev.cancelledAmountCents > 0 ? ` | Cancelled: ${formatExactCents(nonRev.cancelledAmountCents, currency)}` : ''}`,
  );

  if (nonRev.reviewOrDisputedAmountCents > 0) {
    lines.push(
      `• Review / Disputed Amount: ${formatExactCents(nonRev.reviewOrDisputedAmountCents, currency)}`,
    );
  }

  lines.push(
    '',
    `Matching Invoices (Page ${view.page} of ${view.totalPages} • ${view.totalItems.toLocaleString('en-US')} matching):`,
  );

  if (view.items.length === 0) {
    lines.push('  No invoices match the current filter criteria.');
  } else {
    const startIndex = (view.page - 1) * view.pageSize;
    view.items.forEach((entry, idx) => {
      const { order } = entry;
      const num = startIndex + idx + 1;
      const typeLabel =
        order.invoiceType === InvoiceType.LIFETIME_PURCHASE
          ? 'LIFETIME_PURCHASE'
          : 'CREDIT_PURCHASE';
      const userLabel = entry.userUsername
        ? `${entry.userTelegramId} (@${entry.userUsername})`
        : entry.userTelegramId;
      const heleketRef = order.providerInvoiceId ?? 'Not assigned';
      const reviewTag = order.requiresReview ? ' [REVIEW]' : '';
      lines.push(
        `${num}. ${order.orderNumber} | ${typeLabel} | ${formatExactCents(order.amountCents, order.currency)} | [${order.status}]${reviewTag}`,
        `   TG User: ${userLabel} | Created: ${formatUtc(order.createdAt)}`,
        `   Heleket ID: ${heleketRef}`,
      );
    });
  }

  lines.push(
    '',
    'Financial protection: Paid invoice amounts, payment references, and awarded credits are immutable. Tap an invoice button below to inspect full details.',
  );

  return lines.join('\n');
}

export function buildAdminInvoiceDetailMessage(detail: AdminInvoiceDetails): string {
  const userLabel = detail.user.username
    ? `${detail.user.telegramUserId} (@${detail.user.username}${detail.user.firstName ? `, ${detail.user.firstName}` : ''})`
    : detail.user.firstName
      ? `${detail.user.telegramUserId} (${detail.user.firstName})`
      : detail.user.telegramUserId;

  const purchaseModeLabel =
    detail.purchaseMode === 'lifetime'
      ? 'Lifetime Access (One-Time)'
      : detail.purchaseMode === 'preset_package'
        ? `Preset Package (${detail.packageCode ?? detail.packageName ?? 'package'})`
        : 'Custom Credit Purchase';

  const vp = detail.actualVerifiedPayment;
  const lines: string[] = [
    'Invoice Details (Administrator Oversight)',
    '',
    `Internal Invoice ID: ${detail.orderNumber}`,
    `Database Record ID: ${detail.invoiceId}`,
    `Telegram User ID: ${userLabel}`,
    `Invoice Type: ${detail.invoiceType} (${purchaseModeLabel})`,
    `Expected Payment Amount: ${formatExactCents(detail.expectedAmountCents, detail.currency)} (${detail.currency})`,
    `Expected Credits: ${detail.expectedCredits.toLocaleString('en-US')} credits`,
    `Payment Provider: ${detail.provider}`,
    `Heleket Payment Reference: ${detail.heleketReference.providerInvoiceId ?? 'Not assigned'}`,
    `Current Status: ${detail.status}${detail.requiresReview ? ' [REQUIRES REVIEW]' : ''}`,
    `Creation Date: ${formatUtc(detail.createdAt)}`,
    `Payment Confirmation Date: ${vp.paidAt ? formatUtc(vp.paidAt) : 'Not confirmed'}`,
  ];

  if (detail.expiresAt) {
    lines.push(`Expiration Date: ${formatUtc(detail.expiresAt)}`);
  }
  if (detail.expiredAt) {
    lines.push(`Marked Expired At: ${formatUtc(detail.expiredAt)}`);
  }
  if (detail.failedAt) {
    lines.push(`Marked Failed At: ${formatUtc(detail.failedAt)}`);
  }
  if (detail.cancelledAt) {
    lines.push(`Marked Cancelled At: ${formatUtc(detail.cancelledAt)}`);
  }
  if (detail.heleketReference.lastWebhookEventRef) {
    lines.push(`Last Webhook Reference: ${detail.heleketReference.lastWebhookEventRef}`);
  }
  if (detail.heleketReference.lastReconciledAt) {
    lines.push(`Last Reconciled At: ${formatUtc(detail.heleketReference.lastReconciledAt)}`);
  }

  lines.push('', 'Actual Verified Payment Information:');
  if (vp.verified || vp.paidAmount || vp.txHash || vp.providerStatus) {
    lines.push(
      `• Verified Settled: ${vp.verified ? 'YES' : 'NO'}`,
      `• Provider Status: ${vp.providerStatus ?? 'N/A'}`,
      `• Paid Amount: ${vp.paidAmount ? `${vp.paidAmount}${vp.paidCurrency ? ` ${vp.paidCurrency}` : ''}` : 'N/A'}`,
      `• Paid USD Value: ${vp.paidAmountUsd ? `$${vp.paidAmountUsd} USD` : 'N/A'}`,
      `• Network: ${vp.network ?? 'N/A'}`,
      `• Transaction Hash: ${vp.txHash ?? 'N/A'}`,
      `• Verified At: ${formatUtc(vp.verifiedAt)} | Settled At: ${formatUtc(vp.settledAt)}`,
    );
    if (vp.payerAddress) {
      lines.push(`• Payer Address: ${vp.payerAddress}`);
    }
  } else {
    lines.push('• No verified payment received.');
  }

  if (detail.reviewNote) {
    lines.push('', `Review Note: ${detail.reviewNote}`);
  }
  if (detail.failureReason) {
    lines.push(`Failure / Closure Reason: ${detail.failureReason}`);
  }

  lines.push('', 'Associated Wallet Transaction(s):');
  if (detail.walletTransactions.length === 0) {
    lines.push('• None');
  } else {
    for (const tx of detail.walletTransactions) {
      const sign =
        tx.amount > 0 ? `+${tx.amount.toLocaleString('en-US')}` : tx.amount.toLocaleString('en-US');
      lines.push(
        `• Tx ID: ${tx.id} | ${tx.type} (${tx.category}) | ${sign} credits → bal ${tx.balanceAfter.toLocaleString('en-US')}`,
        `  Recorded: ${formatUtc(tx.createdAt)}`,
      );
    }
  }

  lines.push('', 'Associated Lifetime Access Transaction:');
  const lt = detail.lifetimeAccessTransaction;
  if (!lt.applicable) {
    lines.push('• Not applicable (CREDIT_PURCHASE invoice).');
  } else {
    lines.push(
      `• Activated by This Invoice: ${lt.activatedByThisInvoice ? 'YES' : 'NO'}`,
      `• Account Lifetime Status: ${lt.lifetimeActive ? 'ACTIVE' : 'NOT ACTIVE'}`,
      `• Lifetime Purchase Date: ${formatUtc(lt.lifetimePurchasedAt)}`,
      `• Linked Lifetime Order ID: ${lt.lifetimePaymentOrderId ?? 'None'}`,
      `• Bonus Credits Granted: ${lt.lifetimeBonusCreditsGranted.toLocaleString('en-US')}`,
      `• Lifetime Bonus Tx ID: ${lt.bonusCreditTransaction ? `${lt.bonusCreditTransaction.id} (+${lt.bonusCreditTransaction.amount.toLocaleString('en-US')} credits)` : 'None'}`,
    );
  }

  lines.push(
    '',
    `Audit & Verification Trail: ${detail.webhookEvents.length} webhook event(s) | ${detail.auditLogs.length} admin audit record(s)`,
  );

  if (detail.reconciliationEligibility.blockReason) {
    lines.push(`Protection Status: ${detail.reconciliationEligibility.blockReason}`);
  }

  return lines.join('\n');
}

export function buildAdminInvoiceAuditTrailMessage(detail: AdminInvoiceDetails): string {
  const lines: string[] = [
    `Invoice Verification & Audit Trail — ${detail.orderNumber}`,
    `Heleket Reference: ${detail.heleketReference.providerInvoiceId ?? 'Not assigned'}`,
    '',
    `Webhook Events (${detail.webhookEvents.length}):`,
  ];

  if (detail.webhookEvents.length === 0) {
    lines.push('• No Heleket webhook events recorded for this invoice.');
  } else {
    for (const evt of detail.webhookEvents.slice(-8)) {
      lines.push(
        `• [${formatUtc(evt.receivedAt)}] status=${evt.providerStatus} | outcome=${evt.outcome} | final=${evt.isFinal ? 'yes' : 'no'}`,
        `  Amount: ${evt.amount} ${evt.currency}${evt.paymentAmountUsd ? ` | Paid USD: $${evt.paymentAmountUsd}` : ''}${evt.providerTxHash ? ` | Tx: ${evt.providerTxHash}` : ''}`,
      );
    }
  }

  lines.push('', `Administrator Audit Records (${detail.auditLogs.length}):`);
  if (detail.auditLogs.length === 0) {
    lines.push('• No administrator audit entries linked to this invoice.');
  } else {
    for (const log of detail.auditLogs.slice(0, 8)) {
      lines.push(formatAuditLogLine(log));
    }
  }

  return lines.join('\n');
}

export function buildAdminConfirmInvoiceReconcileMessage(
  detail: AdminInvoiceDetails,
  reason: string,
): string {
  return [
    'Confirm Exceptional Manual Reconciliation (Heleket-Verified)',
    '',
    `Internal Invoice ID: ${detail.orderNumber}`,
    `Telegram User ID: ${detail.user.telegramUserId}`,
    `Invoice Type: ${detail.invoiceType}`,
    `Expected Amount: ${formatExactCents(detail.expectedAmountCents, detail.currency)} (${detail.currency})`,
    `Expected Credits: ${detail.expectedCredits.toLocaleString('en-US')}`,
    `Current Status: ${detail.status}`,
    `Original Heleket Reference: ${detail.heleketReference.providerInvoiceId ?? 'None'}`,
    `Documented Reason: ${reason}`,
    '',
    'Financial Safeguards:',
    '• This action does NOT blindly mark the invoice as paid.',
    '• It queries Heleket POST /v1/payment/info and settles ONLY if Heleket authoritatively confirms a final payment with matching amount, currency, invoice ID, and transaction hash.',
    '• Duplicate credit grants and re-processing of settled invoices are strictly blocked.',
    '• A permanent administrator audit log will be recorded.',
    '',
    'Confirm running Heleket-verified exceptional reconciliation?',
  ].join('\n');
}

export function buildAdminInvoiceReconciliationResultMessage(
  result: AdminInvoiceReconciliationResult,
  mode: 'reverify' | 'manual_reconcile',
): string {
  const title =
    mode === 'manual_reconcile'
      ? 'Exceptional Invoice Reconciliation Complete'
      : 'Heleket Invoice Verification Complete';

  const lines: string[] = [
    title,
    '',
    `Internal Invoice ID: ${result.after.orderNumber}`,
    `Heleket Reference: ${result.after.heleketReference.providerInvoiceId ?? 'N/A'}`,
    `Previous Status: ${result.before.status}`,
    `Current Status: ${result.after.status}`,
    `Verification Outcome: ${result.settlement.status}`,
  ];

  if (result.settlement.status === 'settled') {
    lines.push(
      `Credits Granted: +${result.settlement.creditsGranted.toLocaleString('en-US')}`,
      `Lifetime Activated: ${result.settlement.lifetimeActivated ? 'YES' : 'NO'}`,
      `Wallet Transaction ID: ${result.settlement.creditTransactionId ?? 'N/A'}`,
    );
  } else if (result.settlement.status === 'flagged_for_review') {
    lines.push(`Review Reason: ${result.settlement.reviewReason}`);
  } else if (result.settlement.status === 'rejected') {
    lines.push(`Rejection Reason: ${result.settlement.reason} (${result.settlement.detail})`);
  }

  lines.push('', 'An administrator audit record has been saved.');
  return lines.join('\n');
}
