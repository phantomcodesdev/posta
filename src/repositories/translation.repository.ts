import { createHash } from 'node:crypto';
import {
  TranslationStatus,
  type PrismaClient,
  type Translation,
} from '../generated/prisma/client.js';

export interface TranslationConfigProfile {
  readonly translationTone?: string | null;
  readonly translationInstructions?: string | null;
  readonly preserveFormatting?: boolean;
}

export interface UpsertTranslationInput {
  readonly sourceIncomingMessageId?: string | null;
  readonly contentFingerprint: string;
  readonly configFingerprint: string;
  readonly sourceLanguage?: string | null;
  readonly targetLanguage: string;
  readonly translatedContent?: string | null;
  readonly provider: string;
  readonly status: TranslationStatus;
  readonly sameLanguageBypass?: boolean;
  readonly errorCode?: string | null;
  readonly errorMessage?: string | null;
  readonly durationMs?: number | null;
}

export interface FindReusableTranslationInput {
  readonly contentFingerprint: string;
  readonly configFingerprint: string;
  readonly targetLanguage: string;
  readonly provider: string;
}

export interface TranslationRepository {
  findById(translationId: string): Promise<Translation | null>;
  findReusable(input: FindReusableTranslationInput): Promise<Translation | null>;
  listHistoryBySourceMessage(incomingMessageId: string): Promise<Translation[]>;
  upsert(input: UpsertTranslationInput): Promise<Translation>;
}

export function computeContentFingerprint(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * Computes a deterministic fingerprint of user translation preferences.
 * Users with default settings share the canonical "default" fingerprint, while users
 * with custom tone/instructions produce distinct hashes so translations never cross-contaminate.
 */
export function computeTranslationConfigFingerprint(
  profile?: TranslationConfigProfile | null,
): string {
  const tone = (profile?.translationTone ?? 'default').trim().toLowerCase() || 'default';
  const instructions = (profile?.translationInstructions ?? '').trim();
  const preserveFormatting = profile?.preserveFormatting ?? true;

  if (tone === 'default' && instructions === '' && preserveFormatting) {
    return 'default';
  }

  return createHash('sha256')
    .update(JSON.stringify({ tone, instructions, preserveFormatting }), 'utf8')
    .digest('hex');
}

export function createTranslationRepository(prisma: PrismaClient): TranslationRepository {
  return {
    findById(translationId: string): Promise<Translation | null> {
      return prisma.translation.findUnique({
        where: { id: translationId },
      });
    },

    findReusable(input: FindReusableTranslationInput): Promise<Translation | null> {
      return prisma.translation.findFirst({
        where: {
          contentFingerprint: input.contentFingerprint,
          configFingerprint: input.configFingerprint,
          targetLanguage: input.targetLanguage.trim().toLowerCase(),
          provider: input.provider.trim().toLowerCase(),
          status: TranslationStatus.COMPLETED,
        },
      });
    },

    listHistoryBySourceMessage(incomingMessageId: string): Promise<Translation[]> {
      return prisma.translation.findMany({
        where: { sourceIncomingMessageId: incomingMessageId },
        orderBy: { createdAt: 'desc' },
      });
    },

    upsert(input: UpsertTranslationInput): Promise<Translation> {
      const targetLanguage = input.targetLanguage.trim().toLowerCase();
      const provider = input.provider.trim().toLowerCase();

      return prisma.translation.upsert({
        where: {
          contentFingerprint_configFingerprint_targetLanguage_provider: {
            contentFingerprint: input.contentFingerprint,
            configFingerprint: input.configFingerprint,
            targetLanguage,
            provider,
          },
        },
        create: {
          sourceIncomingMessageId: input.sourceIncomingMessageId ?? null,
          contentFingerprint: input.contentFingerprint,
          configFingerprint: input.configFingerprint,
          sourceLanguage: input.sourceLanguage ?? null,
          targetLanguage,
          translatedContent: input.translatedContent ?? null,
          provider,
          status: input.status,
          sameLanguageBypass: input.sameLanguageBypass ?? false,
          errorCode: input.errorCode ?? null,
          errorMessage: input.errorMessage ?? null,
          durationMs: input.durationMs ?? null,
        },
        update: {
          ...(input.sourceIncomingMessageId !== undefined
            ? { sourceIncomingMessageId: input.sourceIncomingMessageId }
            : {}),
          ...(input.sourceLanguage !== undefined ? { sourceLanguage: input.sourceLanguage } : {}),
          ...(input.translatedContent !== undefined
            ? { translatedContent: input.translatedContent }
            : {}),
          status: input.status,
          ...(input.sameLanguageBypass !== undefined
            ? { sameLanguageBypass: input.sameLanguageBypass }
            : {}),
          ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
          ...(input.errorMessage !== undefined ? { errorMessage: input.errorMessage } : {}),
          ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
        },
      });
    },
  };
}
