import { z } from 'zod';
import {
  SUPPORTED_LANGUAGES,
  findSupportedLanguage,
  type LanguageDefinition,
} from '../../config/languages.js';
import { InvoiceType } from '../../generated/prisma/client.js';
import type {
  AdminInvoiceStatusFilter,
  AdminInvoiceTypeFilter,
} from '../../repositories/invoice.repository.js';
import type { ValidatedChannelInput } from '../session/session.types.js';

export { SUPPORTED_LANGUAGES, findSupportedLanguage, type LanguageDefinition };

export const MAX_INTERACTIVE_TEXT_INPUT_CHARS = 256;

function hasUnsafeControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      (code >= 0x00 && code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f
    ) {
      return true;
    }
  }
  return false;
}

const CHANNEL_USERNAME_PATTERN = /^@([A-Za-z][A-Za-z0-9_]{4,31})$/;
const CHANNEL_LINK_PATTERN =
  /^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/([A-Za-z][A-Za-z0-9_]{4,31})\/?$/i;
const PRIVATE_OR_INTERNAL_LINK_PATTERN =
  /^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(?:\+|joinchat\/|c\/)/i;
/**
 * Valid numeric Telegram chat IDs for channels, supergroups, and basic groups:
 * - Channels and supergroups: `-100` followed by 5..18 digits (e.g. `-1001234567890`)
 * - Basic Telegram groups: negative integer without leading zeros (e.g. `-123456789`, `-4012345678`)
 * Positive user IDs and malformed short IDs are rejected.
 */
const TELEGRAM_CHAT_ID_PATTERN = /^(?:-100\d{5,18}|-(?!100)[1-9]\d{4,15})$/;

export function isValidNumericTelegramChatId(value: string): boolean {
  return TELEGRAM_CHAT_ID_PATTERN.test(value.trim());
}

export const interactiveTextInputSchema = z
  .string()
  .trim()
  .min(1, 'Input cannot be empty.')
  .max(
    MAX_INTERACTIVE_TEXT_INPUT_CHARS,
    `Input is too long (maximum ${MAX_INTERACTIVE_TEXT_INPUT_CHARS} characters).`,
  )
  .refine((val) => !hasUnsafeControlChars(val), 'Input contains invalid control characters.');

export const channelUsernameSchema = z.string().regex(CHANNEL_USERNAME_PATTERN);
export const channelIdSchema = z.string().regex(TELEGRAM_CHAT_ID_PATTERN);
export const channelLinkSchema = z.string().regex(CHANNEL_LINK_PATTERN);

export const telegramUpdatePayloadSchema = z
  .looseObject({
    update_id: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    message: z.record(z.string(), z.unknown()).optional(),
    edited_message: z.record(z.string(), z.unknown()).optional(),
    channel_post: z.record(z.string(), z.unknown()).optional(),
    edited_channel_post: z.record(z.string(), z.unknown()).optional(),
    callback_query: z.record(z.string(), z.unknown()).optional(),
    my_chat_member: z.record(z.string(), z.unknown()).optional(),
  })
  .refine(
    (payload) =>
      Object.entries(payload).some(
        ([key, val]) =>
          key !== 'update_id' && typeof val === 'object' && val !== null && !Array.isArray(val),
      ),
    'Telegram update must include at least one update payload object.',
  );

export type ChannelValidationResult =
  | { readonly ok: true; readonly channel: ValidatedChannelInput }
  | { readonly ok: false; readonly reason: string };

export function parseChannelIdentifier(rawInput: string): ChannelValidationResult {
  const safeText = interactiveTextInputSchema.safeParse(rawInput);
  if (!safeText.success) {
    const trimmed = rawInput.trim();
    if (trimmed.length === 0) {
      return { ok: false, reason: 'Chat identifier cannot be empty.' };
    }
    return {
      ok: false,
      reason:
        safeText.error.issues[0]?.message ??
        'Enter a valid Telegram @username, public t.me link, or numeric chat ID (e.g. -1001234567890 or -123456789).',
    };
  }

  const trimmed = safeText.data;

  if (channelIdSchema.safeParse(trimmed).success) {
    return {
      ok: true,
      channel: {
        rawInput: trimmed,
        kind: 'channel_id',
        normalizedValue: trimmed,
      },
    };
  }

  if (PRIVATE_OR_INTERNAL_LINK_PATTERN.test(trimmed)) {
    return {
      ok: false,
      reason:
        'Private invite links and t.me/c/ links are not supported. Add this bot to the private channel or group first, then enter its numeric Telegram chat ID (e.g. -1001234567890 for private channels/supergroups or -123456789 for basic groups).',
    };
  }

  const usernameMatch = CHANNEL_USERNAME_PATTERN.exec(trimmed);
  if (usernameMatch?.[1] && channelUsernameSchema.safeParse(trimmed).success) {
    return {
      ok: true,
      channel: {
        rawInput: trimmed,
        kind: 'username',
        normalizedValue: `@${usernameMatch[1]}`,
      },
    };
  }

  const linkMatch = CHANNEL_LINK_PATTERN.exec(trimmed);
  if (linkMatch?.[1] && channelLinkSchema.safeParse(trimmed).success) {
    return {
      ok: true,
      channel: {
        rawInput: trimmed,
        kind: 'username',
        normalizedValue: `@${linkMatch[1]}`,
      },
    };
  }

  return {
    ok: false,
    reason:
      'Enter a valid public @username (e.g. @my_channel), a public https://t.me/my_channel link, or a numeric Telegram chat ID (e.g. -1001234567890 for private channels/supergroups or -123456789 for basic groups).',
  };
}

export const MENU_ACTIONS = [
  'main',
  'account',
  'access_status',
  'lifetime_offer',
  'buy_lifetime',
  'credits',
  'credit_history',
  'buy_credits',
  'credit_packs',
  'buy_custom_credits',
  'invoices',
  'payments',
  'dist_settings',
  'connect_src',
  'manage_src',
  'src_replace',
  'src_remove',
  'src_reverify',
  'add_dst',
  'my_dsts',
  'langs',
  'status',
  'stats',
  'history',
  'failed',
  'pause',
  'resume',
  'help',
] as const;

export type MenuAction = (typeof MENU_ACTIONS)[number];

export const ADMIN_MENU_ACTIONS = [
  'home',
  'users',
  'user_lookup',
  'exempt',
  'exempt_add',
  'exempt_rem',
  'credits',
  'grant_cr',
  'revoke_cr',
  'wallet_chk',
  'lifetime',
  'set_price',
  'packages',
  'payments',
  'pay_search',
  'invoices',
  'inv_search_id',
  'inv_search_user',
  'inv_search_date',
  'suspensions',
  'suspend',
  'restore',
  'stats',
  'audit',
  'logout',
] as const;

export type AdminMenuAction = (typeof ADMIN_MENU_ACTIONS)[number];

export type AdminUserCallbackAction =
  | 'view'
  | 'wallet'
  | 'exempt_add'
  | 'exempt_remove'
  | 'grant_credits'
  | 'revoke_credits'
  | 'suspend'
  | 'restore'
  | 'clear_review';

const ADMIN_USER_CODE_TO_ACTION: Readonly<Record<string, AdminUserCallbackAction>> = {
  v: 'view',
  w: 'wallet',
  ea: 'exempt_add',
  er: 'exempt_remove',
  ga: 'grant_credits',
  gr: 'revoke_credits',
  su: 'suspend',
  re: 'restore',
  pr: 'clear_review',
};

const ADMIN_USER_ACTION_TO_CODE: Readonly<Record<AdminUserCallbackAction, string>> = {
  view: 'v',
  wallet: 'w',
  exempt_add: 'ea',
  exempt_remove: 'er',
  grant_credits: 'ga',
  revoke_credits: 'gr',
  suspend: 'su',
  restore: 're',
  clear_review: 'pr',
};

export type AdminPackageCallbackAction = 'activate' | 'deactivate' | 'move_up' | 'move_down';

export type AdminPaymentFilterCallback =
  'all' | 'pending' | 'paid' | 'failed' | 'expired' | 'review';

const ADMIN_PAY_CODE_TO_FILTER: Readonly<Record<string, AdminPaymentFilterCallback>> = {
  a: 'all',
  p: 'pending',
  s: 'paid',
  f: 'failed',
  e: 'expired',
  r: 'review',
};

const ADMIN_PAY_FILTER_TO_CODE: Readonly<Record<AdminPaymentFilterCallback, string>> = {
  all: 'a',
  pending: 'p',
  paid: 's',
  failed: 'f',
  expired: 'e',
  review: 'r',
};

const ADMIN_PKG_CODE_TO_ACTION: Readonly<Record<string, AdminPackageCallbackAction>> = {
  on: 'activate',
  off: 'deactivate',
  up: 'move_up',
  dn: 'move_down',
};

const ADMIN_PKG_ACTION_TO_CODE: Readonly<Record<AdminPackageCallbackAction, string>> = {
  activate: 'on',
  deactivate: 'off',
  move_up: 'up',
  move_down: 'dn',
};

export type AdminInvoiceDatePresetCallback = 'all' | 'today' | '7d' | '30d';

const ADMIN_INV_STATUS_CODE_TO_FILTER: Readonly<Record<string, AdminInvoiceStatusFilter>> = {
  a: 'all',
  p: 'paid',
  s: 'settled',
  n: 'pending',
  e: 'expired',
  f: 'failed',
  c: 'cancelled',
  u: 'underpaid',
  o: 'overpaid',
  r: 'review',
};

const ADMIN_INV_STATUS_FILTER_TO_CODE: Readonly<Record<AdminInvoiceStatusFilter, string>> = {
  all: 'a',
  paid: 'p',
  settled: 's',
  pending: 'n',
  expired: 'e',
  failed: 'f',
  cancelled: 'c',
  underpaid: 'u',
  overpaid: 'o',
  review: 'r',
};

const ADMIN_INV_TYPE_CODE_TO_FILTER: Readonly<Record<string, AdminInvoiceTypeFilter>> = {
  a: 'all',
  c: InvoiceType.CREDIT_PURCHASE,
  l: InvoiceType.LIFETIME_PURCHASE,
};

const ADMIN_INV_TYPE_FILTER_TO_CODE: Readonly<Record<AdminInvoiceTypeFilter, string>> = {
  all: 'a',
  [InvoiceType.CREDIT_PURCHASE]: 'c',
  [InvoiceType.LIFETIME_PURCHASE]: 'l',
};

const ADMIN_INV_DATE_CODE_TO_PRESET: Readonly<Record<string, AdminInvoiceDatePresetCallback>> = {
  a: 'all',
  t: 'today',
  '7': '7d',
  '3': '30d',
};

const ADMIN_INV_DATE_PRESET_TO_CODE: Readonly<Record<AdminInvoiceDatePresetCallback, string>> = {
  all: 'a',
  today: 't',
  '7d': '7',
  '30d': '3',
};

const numericTelegramIdSchema = z.string().regex(/^\d{1,20}$/);
const compactDateRangeSchema = z.string().regex(/^\d{8}-\d{8}$/);

export type HistoryCallbackFilter = 'all' | 'failed';

export type DestinationCallbackAction =
  'view' | 'change_language' | 'pause' | 'resume' | 'recheck' | 'remove';

const DESTINATION_PREFIX_TO_ACTION: Readonly<Record<string, DestinationCallbackAction>> = {
  dv: 'view',
  dl: 'change_language',
  dp: 'pause',
  dr: 'resume',
  dc: 'recheck',
  dx: 'remove',
};

const DESTINATION_ACTION_TO_PREFIX: Readonly<Record<DestinationCallbackAction, string>> = {
  view: 'dv',
  change_language: 'dl',
  pause: 'dp',
  resume: 'dr',
  recheck: 'dc',
  remove: 'dx',
};

const menuActionSchema = z.enum(MENU_ACTIONS);
const adminMenuActionSchema = z.enum(ADMIN_MENU_ACTIONS);
const flowIdSchema = z.string().regex(/^[a-f0-9]{8}$/);
const entityIdSchema = z.string().regex(/^[A-Za-z0-9_-]{4,40}$/);
const confirmDecisionSchema = z.enum(['yes', 'no']);
const historyPageNumberSchema = z
  .string()
  .regex(/^[1-9]\d{0,3}$/)
  .transform((val) => Number.parseInt(val, 10));

function encodeHistoryFilter(filter: HistoryCallbackFilter): 'a' | 'f' {
  return filter === 'failed' ? 'f' : 'a';
}

function decodeHistoryFilter(token: string | undefined): HistoryCallbackFilter | null {
  if (token === 'a') return 'all';
  if (token === 'f') return 'failed';
  return null;
}

export type ParsedCallbackAction =
  | { readonly type: 'menu'; readonly action: MenuAction }
  | { readonly type: 'credit_pack'; readonly packId: string }
  | { readonly type: 'credit_history_page'; readonly page: number }
  | { readonly type: 'invoices_page'; readonly page: number }
  | { readonly type: 'invoice_detail'; readonly orderId: string }
  | { readonly type: 'payment_history_page'; readonly page: number }
  | { readonly type: 'payment_order_status'; readonly orderId: string }
  | { readonly type: 'destinations_page'; readonly page: number }
  | { readonly type: 'language_settings_page'; readonly page: number }
  | {
      readonly type: 'destination';
      readonly action: DestinationCallbackAction;
      readonly destinationId: string;
      readonly returnPage?: number;
    }
  | {
      readonly type: 'history_page';
      readonly filter: HistoryCallbackFilter;
      readonly page: number;
    }
  | {
      readonly type: 'delivery_detail';
      readonly filter: HistoryCallbackFilter;
      readonly page: number;
      readonly deliveryId: string;
    }
  | {
      readonly type: 'delivery_retry';
      readonly filter: HistoryCallbackFilter;
      readonly page: number;
      readonly deliveryId: string;
    }
  | { readonly type: 'flow_cancel' }
  | { readonly type: 'flow_language'; readonly flowId: string; readonly languageCode: string }
  | { readonly type: 'flow_confirm'; readonly flowId: string; readonly decision: 'yes' | 'no' }
  | { readonly type: 'admin_menu'; readonly action: AdminMenuAction }
  | {
      readonly type: 'admin_user';
      readonly action: AdminUserCallbackAction;
      readonly targetUserId: string;
    }
  | {
      readonly type: 'admin_wallet_page';
      readonly page: number;
      readonly targetUserId: string;
    }
  | {
      readonly type: 'admin_package';
      readonly action: AdminPackageCallbackAction;
      readonly packCode: string;
    }
  | { readonly type: 'admin_audit_page'; readonly page: number }
  | {
      readonly type: 'admin_payments';
      readonly filter: AdminPaymentFilterCallback;
      readonly page: number;
    }
  | {
      readonly type: 'admin_invoices_list';
      readonly statusFilter: AdminInvoiceStatusFilter;
      readonly invoiceType: AdminInvoiceTypeFilter;
      readonly datePreset: AdminInvoiceDatePresetCallback;
      readonly page: number;
    }
  | {
      readonly type: 'admin_invoices_user';
      readonly telegramUserId: string;
      readonly page: number;
    }
  | {
      readonly type: 'admin_invoices_date';
      readonly compactRange: string;
      readonly page: number;
    }
  | { readonly type: 'admin_invoice_detail'; readonly invoiceId: string }
  | { readonly type: 'admin_invoice_reverify'; readonly invoiceId: string }
  | { readonly type: 'admin_invoice_reconcile'; readonly invoiceId: string }
  | { readonly type: 'admin_invoice_audit'; readonly invoiceId: string }
  | { readonly type: 'admin_confirm'; readonly flowId: string; readonly decision: 'yes' | 'no' }
  | { readonly type: 'admin_cancel' };

export function buildMenuCallbackData(action: MenuAction): string {
  return `m:${action}`;
}

export function buildCreditPackCallbackData(packId: string): string {
  return `cp:${packId.trim().toLowerCase()}`;
}

export function buildCreditHistoryPageCallbackData(page: number): string {
  const safePage = Math.min(9999, Math.max(1, Math.floor(page)));
  return `ch:${safePage}`;
}

export function buildInvoicesPageCallbackData(page: number): string {
  const safePage = Math.min(9999, Math.max(1, Math.floor(page)));
  return `iv:${safePage}`;
}

export function buildInvoiceDetailCallbackData(orderId: string): string {
  return `id:${orderId}`;
}

export function buildPaymentHistoryPageCallbackData(page: number): string {
  const safePage = Math.min(9999, Math.max(1, Math.floor(page)));
  return `ph:${safePage}`;
}

export function buildPaymentOrderStatusCallbackData(orderId: string): string {
  return `ps:${orderId}`;
}

export function buildDestinationsPageCallbackData(page: number): string {
  const safePage = Math.min(9999, Math.max(1, Math.floor(page)));
  return `ds:${safePage}`;
}

export function buildLanguageSettingsPageCallbackData(page: number): string {
  const safePage = Math.min(9999, Math.max(1, Math.floor(page)));
  return `lg:${safePage}`;
}

export function buildDestinationCallbackData(
  action: DestinationCallbackAction,
  destinationId: string,
  returnPage?: number,
): string {
  if (typeof returnPage === 'number' && Number.isFinite(returnPage)) {
    const safePage = Math.min(9999, Math.max(1, Math.floor(returnPage)));
    if (safePage > 1) {
      return `${DESTINATION_ACTION_TO_PREFIX[action]}:${destinationId}:${safePage}`;
    }
  }
  return `${DESTINATION_ACTION_TO_PREFIX[action]}:${destinationId}`;
}

export function buildHistoryPageCallbackData(filter: HistoryCallbackFilter, page: number): string {
  const safePage = Math.min(9999, Math.max(1, Math.floor(page)));
  return `hp:${encodeHistoryFilter(filter)}:${safePage}`;
}

export function buildDeliveryDetailCallbackData(
  filter: HistoryCallbackFilter,
  page: number,
  deliveryId: string,
): string {
  const safePage = Math.min(9999, Math.max(1, Math.floor(page)));
  return `hd:${encodeHistoryFilter(filter)}:${safePage}:${deliveryId}`;
}

export function buildDeliveryRetryCallbackData(
  filter: HistoryCallbackFilter,
  page: number,
  deliveryId: string,
): string {
  const safePage = Math.min(9999, Math.max(1, Math.floor(page)));
  return `hr:${encodeHistoryFilter(filter)}:${safePage}:${deliveryId}`;
}

export function buildFlowCancelCallbackData(): string {
  return 'f:cancel';
}

export function buildFlowLanguageCallbackData(flowId: string, languageCode: string): string {
  return `fl:${flowId}:${languageCode.toLowerCase()}`;
}

export function buildFlowConfirmCallbackData(flowId: string, decision: 'yes' | 'no'): string {
  return `fc:${flowId}:${decision}`;
}

export function buildAdminMenuCallbackData(action: AdminMenuAction): string {
  return `am:${action}`;
}

export function buildAdminUserCallbackData(
  action: AdminUserCallbackAction,
  targetUserId: string,
): string {
  return `au:${ADMIN_USER_ACTION_TO_CODE[action]}:${targetUserId}`;
}

export function buildAdminWalletPageCallbackData(targetUserId: string, page: number): string {
  const safePage = Math.min(9999, Math.max(1, Math.floor(page)));
  return `aw:${safePage}:${targetUserId}`;
}

export function buildAdminPackageCallbackData(
  action: AdminPackageCallbackAction,
  packCode: string,
): string {
  return `ap:${ADMIN_PKG_ACTION_TO_CODE[action]}:${packCode.trim().toLowerCase()}`;
}

export function buildAdminAuditPageCallbackData(page: number): string {
  const safePage = Math.min(9999, Math.max(1, Math.floor(page)));
  return `al:${safePage}`;
}

export function buildAdminPaymentsFilterCallbackData(
  filter: AdminPaymentFilterCallback,
  page = 1,
): string {
  const safePage = Math.min(9999, Math.max(1, Math.floor(page)));
  return `ay:${ADMIN_PAY_FILTER_TO_CODE[filter]}:${safePage}`;
}

export function buildAdminInvoicesListCallbackData(
  statusFilter: AdminInvoiceStatusFilter = 'all',
  invoiceType: AdminInvoiceTypeFilter = 'all',
  datePreset: AdminInvoiceDatePresetCallback = 'all',
  page = 1,
): string {
  const safePage = Math.min(9999, Math.max(1, Math.floor(page)));
  return `ai:l:${ADMIN_INV_STATUS_FILTER_TO_CODE[statusFilter]}:${ADMIN_INV_TYPE_FILTER_TO_CODE[invoiceType]}:${ADMIN_INV_DATE_PRESET_TO_CODE[datePreset]}:${safePage}`;
}

export function buildAdminInvoicesUserCallbackData(telegramUserId: string, page = 1): string {
  const safePage = Math.min(9999, Math.max(1, Math.floor(page)));
  return `ai:u:${telegramUserId.trim()}:${safePage}`;
}

export function buildAdminInvoicesDateCallbackData(compactRange: string, page = 1): string {
  const safePage = Math.min(9999, Math.max(1, Math.floor(page)));
  return `ai:d:${compactRange.trim()}:${safePage}`;
}

export function buildAdminInvoiceDetailCallbackData(invoiceId: string): string {
  return `ai:v:${invoiceId}`;
}

export function buildAdminInvoiceReverifyCallbackData(invoiceId: string): string {
  return `ai:c:${invoiceId}`;
}

export function buildAdminInvoiceReconcileCallbackData(invoiceId: string): string {
  return `ai:m:${invoiceId}`;
}

export function buildAdminInvoiceAuditCallbackData(invoiceId: string): string {
  return `ai:w:${invoiceId}`;
}

export function buildAdminConfirmCallbackData(flowId: string, decision: 'yes' | 'no'): string {
  return `ac:${flowId}:${decision}`;
}

export function buildAdminCancelCallbackData(): string {
  return 'ax:cancel';
}

export function parseCallbackData(data: string): ParsedCallbackAction | null {
  if (data.length === 0 || data.length > 64) {
    return null;
  }

  if (data === 'f:cancel') {
    return { type: 'flow_cancel' };
  }

  if (data === 'ax:cancel') {
    return { type: 'admin_cancel' };
  }

  const parts = data.split(':');
  const prefix = parts[0];

  if (prefix === 'am' && parts.length === 2) {
    const parsed = adminMenuActionSchema.safeParse(parts[1]);
    if (!parsed.success) {
      return null;
    }
    return { type: 'admin_menu', action: parsed.data };
  }

  if (prefix === 'au' && parts.length === 3) {
    const action = parts[1] ? ADMIN_USER_CODE_TO_ACTION[parts[1]] : undefined;
    const parsedId = entityIdSchema.safeParse(parts[2]);
    if (!action || !parsedId.success) {
      return null;
    }
    return { type: 'admin_user', action, targetUserId: parsedId.data };
  }

  if (prefix === 'aw' && parts.length === 3) {
    const parsedPage = historyPageNumberSchema.safeParse(parts[1]);
    const parsedId = entityIdSchema.safeParse(parts[2]);
    if (!parsedPage.success || !parsedId.success) {
      return null;
    }
    return { type: 'admin_wallet_page', page: parsedPage.data, targetUserId: parsedId.data };
  }

  if (prefix === 'ap' && parts.length === 3) {
    const action = parts[1] ? ADMIN_PKG_CODE_TO_ACTION[parts[1]] : undefined;
    const parsedPack = entityIdSchema.safeParse(parts[2]);
    if (!action || !parsedPack.success) {
      return null;
    }
    return { type: 'admin_package', action, packCode: parsedPack.data.toLowerCase() };
  }

  if (prefix === 'al' && parts.length === 2) {
    const parsedPage = historyPageNumberSchema.safeParse(parts[1]);
    if (!parsedPage.success) {
      return null;
    }
    return { type: 'admin_audit_page', page: parsedPage.data };
  }

  if (prefix === 'ay' && parts.length === 3) {
    const filter = parts[1] ? ADMIN_PAY_CODE_TO_FILTER[parts[1]] : undefined;
    const parsedPage = historyPageNumberSchema.safeParse(parts[2]);
    if (!filter || !parsedPage.success) {
      return null;
    }
    return { type: 'admin_payments', filter, page: parsedPage.data };
  }

  if (prefix === 'ai') {
    const sub = parts[1];
    if (sub === 'l' && parts.length === 6) {
      const statusFilter = parts[2] ? ADMIN_INV_STATUS_CODE_TO_FILTER[parts[2]] : undefined;
      const invoiceType = parts[3] ? ADMIN_INV_TYPE_CODE_TO_FILTER[parts[3]] : undefined;
      const datePreset = parts[4] ? ADMIN_INV_DATE_CODE_TO_PRESET[parts[4]] : undefined;
      const parsedPage = historyPageNumberSchema.safeParse(parts[5]);
      if (!statusFilter || !invoiceType || !datePreset || !parsedPage.success) {
        return null;
      }
      return {
        type: 'admin_invoices_list',
        statusFilter,
        invoiceType,
        datePreset,
        page: parsedPage.data,
      };
    }

    if (sub === 'u' && parts.length === 4) {
      const parsedTg = numericTelegramIdSchema.safeParse(parts[2]);
      const parsedPage = historyPageNumberSchema.safeParse(parts[3]);
      if (!parsedTg.success || !parsedPage.success) {
        return null;
      }
      return {
        type: 'admin_invoices_user',
        telegramUserId: parsedTg.data,
        page: parsedPage.data,
      };
    }

    if (sub === 'd' && parts.length === 4) {
      const parsedRange = compactDateRangeSchema.safeParse(parts[2]);
      const parsedPage = historyPageNumberSchema.safeParse(parts[3]);
      if (!parsedRange.success || !parsedPage.success) {
        return null;
      }
      return {
        type: 'admin_invoices_date',
        compactRange: parsedRange.data,
        page: parsedPage.data,
      };
    }

    if ((sub === 'v' || sub === 'c' || sub === 'm' || sub === 'w') && parts.length === 3) {
      const parsedId = entityIdSchema.safeParse(parts[2]);
      if (!parsedId.success) {
        return null;
      }
      if (sub === 'v') return { type: 'admin_invoice_detail', invoiceId: parsedId.data };
      if (sub === 'c') return { type: 'admin_invoice_reverify', invoiceId: parsedId.data };
      if (sub === 'm') return { type: 'admin_invoice_reconcile', invoiceId: parsedId.data };
      return { type: 'admin_invoice_audit', invoiceId: parsedId.data };
    }

    return null;
  }

  if (prefix === 'ac' && parts.length === 3) {
    const parsedFlow = flowIdSchema.safeParse(parts[1]);
    const parsedDecision = confirmDecisionSchema.safeParse(parts[2]);
    if (!parsedFlow.success || !parsedDecision.success) {
      return null;
    }
    return { type: 'admin_confirm', flowId: parsedFlow.data, decision: parsedDecision.data };
  }

  if (prefix === 'm' && parts.length === 2) {
    const parsed = menuActionSchema.safeParse(parts[1]);
    if (!parsed.success) {
      return null;
    }
    return { type: 'menu', action: parsed.data };
  }

  if (prefix === 'cp' && parts.length === 2) {
    const parsedPack = entityIdSchema.safeParse(parts[1]);
    if (!parsedPack.success) {
      return null;
    }
    return { type: 'credit_pack', packId: parsedPack.data.toLowerCase() };
  }

  if (prefix === 'ch' && parts.length === 2) {
    const parsedPage = historyPageNumberSchema.safeParse(parts[1]);
    if (!parsedPage.success) {
      return null;
    }
    return { type: 'credit_history_page', page: parsedPage.data };
  }

  if (prefix === 'iv' && parts.length === 2) {
    const parsedPage = historyPageNumberSchema.safeParse(parts[1]);
    if (!parsedPage.success) {
      return null;
    }
    return { type: 'invoices_page', page: parsedPage.data };
  }

  if (prefix === 'id' && parts.length === 2) {
    const parsedId = entityIdSchema.safeParse(parts[1]);
    if (!parsedId.success) {
      return null;
    }
    return { type: 'invoice_detail', orderId: parsedId.data };
  }

  if (prefix === 'ph' && parts.length === 2) {
    const parsedPage = historyPageNumberSchema.safeParse(parts[1]);
    if (!parsedPage.success) {
      return null;
    }
    return { type: 'payment_history_page', page: parsedPage.data };
  }

  if (prefix === 'ps' && parts.length === 2) {
    const parsedId = entityIdSchema.safeParse(parts[1]);
    if (!parsedId.success) {
      return null;
    }
    return { type: 'payment_order_status', orderId: parsedId.data };
  }

  if (prefix === 'ds' && parts.length === 2) {
    const parsedPage = historyPageNumberSchema.safeParse(parts[1]);
    if (!parsedPage.success) {
      return null;
    }
    return { type: 'destinations_page', page: parsedPage.data };
  }

  if (prefix === 'lg' && parts.length === 2) {
    const parsedPage = historyPageNumberSchema.safeParse(parts[1]);
    if (!parsedPage.success) {
      return null;
    }
    return { type: 'language_settings_page', page: parsedPage.data };
  }

  if (prefix && (parts.length === 2 || parts.length === 3)) {
    const destinationAction = DESTINATION_PREFIX_TO_ACTION[prefix];
    if (destinationAction) {
      const parsedId = entityIdSchema.safeParse(parts[1]);
      if (!parsedId.success) {
        return null;
      }
      if (parts.length === 3) {
        const parsedPage = historyPageNumberSchema.safeParse(parts[2]);
        if (!parsedPage.success) {
          return null;
        }
        return {
          type: 'destination',
          action: destinationAction,
          destinationId: parsedId.data,
          returnPage: parsedPage.data,
        };
      }
      return {
        type: 'destination',
        action: destinationAction,
        destinationId: parsedId.data,
      };
    }
  }

  if (prefix === 'hp' && parts.length === 3) {
    const filter = decodeHistoryFilter(parts[1]);
    const parsedPage = historyPageNumberSchema.safeParse(parts[2]);
    if (!filter || !parsedPage.success) {
      return null;
    }
    return { type: 'history_page', filter, page: parsedPage.data };
  }

  if ((prefix === 'hd' || prefix === 'hr') && parts.length === 4) {
    const filter = decodeHistoryFilter(parts[1]);
    const parsedPage = historyPageNumberSchema.safeParse(parts[2]);
    const parsedId = entityIdSchema.safeParse(parts[3]);
    if (!filter || !parsedPage.success || !parsedId.success) {
      return null;
    }
    return {
      type: prefix === 'hd' ? 'delivery_detail' : 'delivery_retry',
      filter,
      page: parsedPage.data,
      deliveryId: parsedId.data,
    };
  }

  if (prefix === 'fl' && parts.length === 3) {
    const parsedFlow = flowIdSchema.safeParse(parts[1]);
    const language = parts[2] ? findSupportedLanguage(parts[2]) : undefined;
    if (!parsedFlow.success || !language) {
      return null;
    }
    return { type: 'flow_language', flowId: parsedFlow.data, languageCode: language.code };
  }

  if (prefix === 'fc' && parts.length === 3) {
    const parsedFlow = flowIdSchema.safeParse(parts[1]);
    const parsedDecision = confirmDecisionSchema.safeParse(parts[2]);
    if (!parsedFlow.success || !parsedDecision.success) {
      return null;
    }
    return { type: 'flow_confirm', flowId: parsedFlow.data, decision: parsedDecision.data };
  }

  return null;
}
