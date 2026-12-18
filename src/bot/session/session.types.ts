import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { TelegramId } from '../../types/index.js';

export const DEFAULT_SESSION_TTL_SECONDS = 900; // 15 minutes

export const validatedChannelInputSchema = z.object({
  rawInput: z.string().min(1),
  kind: z.enum(['username', 'channel_id']),
  normalizedValue: z.string().min(1),
});

export type ValidatedChannelInput = z.infer<typeof validatedChannelInputSchema>;

export const verifiedChannelCandidateSchema = z.object({
  telegramChannelId: z.string().regex(/^-?\d+$/),
  title: z.string().min(1),
  username: z.string().nullable(),
  isPrivate: z.boolean(),
  chatType: z.enum(['channel', 'supergroup', 'group']).optional(),
});

export type VerifiedChannelCandidate = z.infer<typeof verifiedChannelCandidateSchema>;
export type VerifiedSourceCandidate = VerifiedChannelCandidate;

const baseSessionSchema = z.object({
  ownerUserId: z.string().min(1),
  ownerTelegramUserId: z.string().regex(/^\d+$/),
  flowId: z.string().regex(/^[a-f0-9]{8}$/),
  updatedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
});

const adminTargetSummarySchema = z.object({
  userId: z.string().min(1),
  telegramUserId: z.string().regex(/^\d+$/),
  username: z.string().nullable(),
  firstName: z.string().nullable(),
});

export type AdminTargetSummary = z.infer<typeof adminTargetSummarySchema>;

const adminSessionBaseSchema = baseSessionSchema.extend({
  adminSessionId: z.string().regex(/^[a-f0-9]{64}$/),
});

export const conversationSessionSchema = z.discriminatedUnion('step', [
  baseSessionSchema.extend({
    step: z.literal('connect_source:awaiting_channel'),
    replaceExisting: z.boolean().default(false),
  }),
  baseSessionSchema.extend({
    step: z.literal('connect_source:awaiting_confirmation'),
    verifiedChannel: verifiedChannelCandidateSchema,
    replaceExisting: z.boolean(),
    previousSourceTitle: z.string().nullable(),
  }),
  baseSessionSchema.extend({
    step: z.literal('remove_source:awaiting_confirmation'),
    sourceId: z.string().min(1),
    sourceTitle: z.string().min(1),
  }),
  baseSessionSchema.extend({
    step: z.literal('add_destination:awaiting_channel'),
  }),
  baseSessionSchema.extend({
    step: z.literal('add_destination:awaiting_language'),
    verifiedChannel: verifiedChannelCandidateSchema,
  }),
  baseSessionSchema.extend({
    step: z.literal('add_destination:awaiting_confirmation'),
    verifiedChannel: verifiedChannelCandidateSchema,
    targetLanguage: z.string().min(2).max(16),
  }),
  baseSessionSchema.extend({
    step: z.literal('change_destination_language:awaiting_language'),
    destinationId: z.string().min(1),
    destinationTitle: z.string().min(1),
    returnPage: z.number().int().min(1).max(9999).optional(),
  }),
  baseSessionSchema.extend({
    step: z.literal('remove_destination:awaiting_confirmation'),
    destinationId: z.string().min(1),
    destinationTitle: z.string().min(1),
    returnPage: z.number().int().min(1).max(9999).optional(),
  }),
  baseSessionSchema.extend({
    step: z.literal('pause_distribution:awaiting_confirmation'),
  }),
  baseSessionSchema.extend({
    step: z.literal('resume_distribution:awaiting_confirmation'),
  }),
  baseSessionSchema.extend({
    step: z.literal('custom_credit_purchase:awaiting_amount'),
  }),
  baseSessionSchema.extend({
    step: z.literal('custom_credit_purchase:awaiting_confirmation'),
    amountDecimal: z.string().regex(/^\d+\.\d{2}$/),
    amountCents: z.number().int().positive(),
    currency: z.string().min(3).max(8),
    credits: z.number().int().positive(),
    creditsPerUsd: z.number().int().positive(),
  }),
  // Password entry prompt state — NEVER stores any password or password fragment.
  baseSessionSchema.extend({
    step: z.literal('admin_login:awaiting_password'),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_user_lookup:awaiting_target'),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_wallet_lookup:awaiting_target'),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_exempt_add:awaiting_target'),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_exempt_add:awaiting_reason'),
    target: adminTargetSummarySchema,
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_exempt_add:awaiting_confirmation'),
    target: adminTargetSummarySchema,
    reason: z.string().min(1),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_exempt_remove:awaiting_target'),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_exempt_remove:awaiting_reason'),
    target: adminTargetSummarySchema,
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_exempt_remove:awaiting_confirmation'),
    target: adminTargetSummarySchema,
    reason: z.string().min(1),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_grant_credits:awaiting_target'),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_grant_credits:awaiting_amount'),
    target: adminTargetSummarySchema,
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_grant_credits:awaiting_expiry'),
    target: adminTargetSummarySchema,
    credits: z.number().int().positive(),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_grant_credits:awaiting_reason'),
    target: adminTargetSummarySchema,
    credits: z.number().int().positive(),
    expiresAtIso: z.string().nullable(),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_grant_credits:awaiting_confirmation'),
    target: adminTargetSummarySchema,
    credits: z.number().int().positive(),
    expiresAtIso: z.string().nullable(),
    reason: z.string().min(1),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_revoke_credits:awaiting_target'),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_revoke_credits:awaiting_amount'),
    target: adminTargetSummarySchema,
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_revoke_credits:awaiting_reason'),
    target: adminTargetSummarySchema,
    credits: z.number().int().positive(),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_revoke_credits:awaiting_confirmation'),
    target: adminTargetSummarySchema,
    credits: z.number().int().positive(),
    reason: z.string().min(1),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_suspend:awaiting_target'),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_suspend:awaiting_reason'),
    target: adminTargetSummarySchema,
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_suspend:awaiting_confirmation'),
    target: adminTargetSummarySchema,
    reason: z.string().min(1),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_restore:awaiting_target'),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_restore:awaiting_reason'),
    target: adminTargetSummarySchema,
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_restore:awaiting_confirmation'),
    target: adminTargetSummarySchema,
    reason: z.string().min(1),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_lifetime_price:awaiting_price'),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_lifetime_price:awaiting_reason'),
    newPriceCents: z.number().int().positive(),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_lifetime_price:awaiting_confirmation'),
    newPriceCents: z.number().int().positive(),
    reason: z.string().min(1),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_payment_review:awaiting_note'),
    target: adminTargetSummarySchema,
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_payment_review:awaiting_confirmation'),
    target: adminTargetSummarySchema,
    resolutionNote: z.string().min(1),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_payment_search:awaiting_target'),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_invoice_search_id:awaiting_query'),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_invoice_search_user:awaiting_target'),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_invoice_filter_date:awaiting_range'),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_invoice_reconcile:awaiting_reason'),
    invoiceId: z.string().min(1),
    orderNumber: z.string().min(1),
    providerInvoiceId: z.string().min(1),
  }),
  adminSessionBaseSchema.extend({
    step: z.literal('admin_invoice_reconcile:awaiting_confirmation'),
    invoiceId: z.string().min(1),
    orderNumber: z.string().min(1),
    providerInvoiceId: z.string().min(1),
    reason: z.string().min(1),
  }),
]);

export type ConversationSession = z.infer<typeof conversationSessionSchema>;

export function generateFlowId(): string {
  return randomBytes(4).toString('hex');
}

export function buildSessionMetadata(
  ownerUserId: string,
  ownerTelegramUserId: TelegramId,
  ttlSeconds = DEFAULT_SESSION_TTL_SECONDS,
  existingFlowId?: string,
): {
  readonly ownerUserId: string;
  readonly ownerTelegramUserId: TelegramId;
  readonly flowId: string;
  readonly updatedAt: number;
  readonly expiresAt: number;
} {
  const now = Date.now();
  return {
    ownerUserId,
    ownerTelegramUserId,
    flowId: existingFlowId ?? generateFlowId(),
    updatedAt: now,
    expiresAt: now + ttlSeconds * 1000,
  };
}
