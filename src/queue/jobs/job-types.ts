import { z } from 'zod';
import type { TelegramId } from '../../types/index.js';

export const QUEUE_NAMES = {
  INCOMING_POSTS: 'incoming-posts',
  USER_DISTRIBUTION: 'user-distributions',
  TRANSLATIONS: 'translations',
  DELIVERIES: 'deliveries',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

export const JOB_NAMES = {
  PROCESS_INCOMING_POST: 'process-incoming-post',
  PREPARE_USER_DISTRIBUTION: 'prepare-user-distribution',
  TRANSLATE_POST: 'translate-post',
  DELIVER_POST: 'deliver-post',
  SYNC_EDITED_POST: 'sync-edited-post',
} as const;

const nonEmptyIdSchema = z.string().trim().min(1, 'must not be empty');
const telegramIdSchema = z
  .string()
  .trim()
  .regex(/^-?\d+$/, 'must be a numeric Telegram ID stored as a string');
const languageCodeSchema = z
  .string()
  .trim()
  .min(2, 'language code must be at least 2 characters')
  .max(16, 'language code must be at most 16 characters')
  .regex(/^[A-Za-z0-9-]+$/, 'language code must contain only letters, digits, and hyphens');

/**
 * Lightweight, identifier-only payloads. Large text bodies and media payloads
 * stay in PostgreSQL (source of truth) and Telegram servers—never in Redis jobs.
 */
export const incomingPostJobDataSchema = z.object({
  incomingPostId: nonEmptyIdSchema,
  incomingMediaGroupId: nonEmptyIdSchema.optional(),
  mediaGroupId: nonEmptyIdSchema.optional(),
  userId: nonEmptyIdSchema.optional(),
  sourceId: nonEmptyIdSchema.optional(),
  telegramChatId: telegramIdSchema,
  telegramMessageId: telegramIdSchema,
  telegramUpdateId: telegramIdSchema.optional(),
  isEdited: z.boolean().default(false),
  editFingerprint: nonEmptyIdSchema.optional(),
  editVersion: z.number().int().nonnegative().optional(),
  receivedAt: z.iso.datetime(),
  enqueuedAt: z.number().int().positive(),
});

export interface IncomingPostJobData {
  readonly incomingPostId: string;
  readonly incomingMediaGroupId?: string | undefined;
  readonly mediaGroupId?: string | undefined;
  readonly userId?: string | undefined;
  readonly sourceId?: string | undefined;
  readonly telegramChatId: TelegramId;
  readonly telegramMessageId: TelegramId;
  readonly telegramUpdateId?: TelegramId | undefined;
  readonly isEdited?: boolean | undefined;
  readonly editFingerprint?: string | undefined;
  readonly editVersion?: number | undefined;
  readonly receivedAt: string;
  readonly enqueuedAt: number;
}

export const userDistributionJobDataSchema = z.object({
  incomingPostId: nonEmptyIdSchema,
  incomingMediaGroupId: nonEmptyIdSchema.optional(),
  mediaGroupId: nonEmptyIdSchema.optional(),
  userId: nonEmptyIdSchema,
  sourceId: nonEmptyIdSchema,
  telegramChatId: telegramIdSchema,
  telegramMessageId: telegramIdSchema,
  telegramUpdateId: telegramIdSchema.optional(),
  isEdited: z.boolean().default(false),
  editFingerprint: nonEmptyIdSchema.optional(),
  editVersion: z.number().int().nonnegative().optional(),
  enqueuedAt: z.number().int().positive(),
});

export interface UserDistributionJobData {
  readonly incomingPostId: string;
  readonly incomingMediaGroupId?: string | undefined;
  readonly mediaGroupId?: string | undefined;
  readonly userId: string;
  readonly sourceId: string;
  readonly telegramChatId: TelegramId;
  readonly telegramMessageId: TelegramId;
  readonly telegramUpdateId?: TelegramId | undefined;
  readonly isEdited?: boolean | undefined;
  readonly editFingerprint?: string | undefined;
  readonly editVersion?: number | undefined;
  readonly enqueuedAt: number;
}

export const translationJobDataSchema = z.object({
  translationId: nonEmptyIdSchema.optional(),
  incomingPostId: nonEmptyIdSchema,
  contentFingerprint: nonEmptyIdSchema.optional(),
  targetLanguage: languageCodeSchema,
  profileHash: nonEmptyIdSchema.default('default'),
  provider: nonEmptyIdSchema.default('orchestration-noop'),
  enqueuedAt: z.number().int().positive(),
});

export interface TranslationJobData {
  readonly translationId?: string | undefined;
  readonly incomingPostId: string;
  readonly contentFingerprint?: string | undefined;
  readonly targetLanguage: string;
  readonly profileHash?: string | undefined;
  readonly provider?: string | undefined;
  readonly enqueuedAt: number;
}

export const deliveryJobDataSchema = z.object({
  deliveryRecordId: nonEmptyIdSchema,
  editSyncRecordId: nonEmptyIdSchema.optional(),
  userId: nonEmptyIdSchema,
  incomingPostId: nonEmptyIdSchema,
  incomingMediaGroupId: nonEmptyIdSchema.optional(),
  destinationChannelId: nonEmptyIdSchema,
  translationId: nonEmptyIdSchema.nullable().optional(),
  targetLanguage: languageCodeSchema,
  enqueuedAt: z.number().int().positive(),
});

export interface DeliveryJobData {
  readonly deliveryRecordId: string;
  readonly editSyncRecordId?: string | undefined;
  readonly userId: string;
  readonly incomingPostId: string;
  readonly incomingMediaGroupId?: string | undefined;
  readonly destinationChannelId: string;
  readonly translationId?: string | null | undefined;
  readonly targetLanguage: string;
  readonly enqueuedAt: number;
}

export interface IncomingPostJobResult {
  readonly incomingPostId: string;
  readonly userId?: string;
  readonly status: 'dispatched' | 'skipped';
  readonly userDistributionsQueued: number;
}

export interface UserDistributionJobResult {
  readonly incomingPostId: string;
  readonly userId: string;
  readonly status: 'prepared' | 'skipped';
  readonly destinationsMatched: number;
  readonly uniqueLanguages: number;
  readonly translationsQueued: number;
  readonly deliveriesQueued: number;
}

export interface TranslationJobResult {
  readonly translationId?: string;
  readonly incomingPostId: string;
  readonly targetLanguage: string;
  readonly cached: boolean;
  readonly deliveriesQueued: number;
  readonly durationMs: number;
}

export interface DeliveryJobResult {
  readonly deliveryRecordId: string;
  readonly editSyncRecordId?: string;
  readonly status:
    | 'delivered'
    | 'reconciled'
    | 'synced'
    | 'unchanged'
    | 'fallback_applied'
    | 'skipped'
    | 'cancelled'
    | 'uncertain'
    | 'duplicate_ignored';
  readonly telegramDeliveredMessageId?: TelegramId;
  readonly durationMs: number;
}

function sanitizeJobIdSegment(segment: string): string {
  // BullMQ custom jobIds cannot contain colons (':') because Redis keys use ':' as delimiter.
  return segment.trim().replaceAll(':', '_');
}

export function buildIncomingPostJobId(incomingPostId: string, editRevision?: string): string {
  const base = `incoming-post__${sanitizeJobIdSegment(incomingPostId)}`;
  return editRevision ? `${base}__edit__${sanitizeJobIdSegment(editRevision)}` : base;
}

export function buildIncomingMediaGroupJobId(incomingMediaGroupId: string): string {
  return `incoming-media-group__${sanitizeJobIdSegment(incomingMediaGroupId)}`;
}

export function buildUserDistributionJobId(
  userId: string,
  incomingPostId: string,
  editRevision?: string,
): string {
  const base = [
    'user-dist',
    sanitizeJobIdSegment(userId),
    sanitizeJobIdSegment(incomingPostId),
  ].join('__');
  return editRevision ? `${base}__edit__${sanitizeJobIdSegment(editRevision)}` : base;
}

export function buildTranslationJobId(
  translationKey: string,
  targetLanguage: string,
  profileHash = 'default',
  provider?: string,
): string {
  const segments = [
    'translation',
    sanitizeJobIdSegment(translationKey),
    sanitizeJobIdSegment(targetLanguage.toLowerCase()),
    sanitizeJobIdSegment(profileHash),
  ];
  if (provider) {
    segments.push(sanitizeJobIdSegment(provider.toLowerCase()));
  }
  return segments.join('__');
}

export function buildDeliveryJobId(deliveryRecordId: string): string {
  return `delivery__${sanitizeJobIdSegment(deliveryRecordId)}`;
}

export function buildEditSyncJobId(editSyncRecordId: string): string {
  return `edit-sync__${sanitizeJobIdSegment(editSyncRecordId)}`;
}
