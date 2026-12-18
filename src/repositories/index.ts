import type { PrismaClient } from '../generated/prisma/client.js';
import {
  createDeadLetterRepository,
  type DeadLetterRepository,
  type RecordDeadLetterJobInput,
} from './dead-letter.repository.js';
import {
  buildDeliveryIdempotencyKey,
  createDeliveryRepository,
  type ClaimAndStartAttemptInput,
  type ClaimAndStartAttemptResult,
  type CompleteDeliveryAttemptInput,
  type DeliveryDetailAttemptSummary,
  type DeliveryDetailRecord,
  type DeliveryExecutionContext,
  type DeliveryHistoryFilter,
  type DeliveryHistoryItem,
  type DeliveryReportItem,
  type DeliveryRepository,
  type ManualRetryRejectionReason,
  type MostRecentSuccessfulDelivery,
  type PaginatedDeliveryHistoryQuery,
  type PaginatedDeliveryHistoryResult,
  type PrepareManualRetryDbResult,
  type PrepareManualRetryInput,
  type RecentDeliveryOutcomeCounts,
  type RecordDeliveryAttemptStartInput,
  type UserDeliveryStatisticsRaw,
} from './delivery.repository.js';
import {
  DEFAULT_DESTINATIONS_PAGE_SIZE,
  MAX_DESTINATIONS_PAGE_SIZE,
  createDestinationRepository,
  paginateDestinationList,
  type DestinationListPageQuery,
  type DestinationRepository,
  type PaginatedDestinations,
} from './destination.repository.js';
import {
  createIncomingMessageRepository,
  sortIncomingMessagesByTelegramOrder,
  type CreateIncomingMessageRepositoryOptions,
  type IncomingMessageRepository,
  type RecordIncomingBatchItemResult,
} from './incoming-message.repository.js';
import {
  createInvoiceRepository,
  type AdminInvoiceDetailLookup,
  type AdminInvoiceDetailRecord,
  type AdminInvoiceEntitlementWithBonusTx,
  type AdminInvoiceListItem,
  type AdminInvoiceOverviewMetrics,
  type AdminInvoiceOverviewScope,
  type AdminInvoiceSearchQuery,
  type AdminInvoiceSearchResult,
  type AdminInvoiceStatusFilter,
  type AdminInvoiceTypeFilter,
  type AttachProviderInvoiceReferenceInput,
  type CreateInvoiceInput,
  type InvoiceRepository,
  type InvoiceWithFinancialLinks,
  type TransitionInvoiceStatusInput,
} from './invoice.repository.js';
import {
  createMessageSyncRepository,
  type CreateDeliveryEditSyncInput,
  type DeliveryEditSyncWithDetails,
  type MarkEditSyncResultInput,
  type MarkMappingSyncedInput,
  type MessageSyncMappingWithDestination,
  type MessageSyncRepository,
  type PendingEditSyncWithDestination,
  type UpsertMessageSyncMappingInput,
} from './message-sync.repository.js';
import {
  createOutboxRepository,
  type EnqueueOutboxEventInput,
  type OutboxMetricsSnapshot,
  type OutboxRepository,
} from './outbox.repository.js';
import {
  createSourceRepository,
  type ActiveSourceFanoutBinding,
  type ActiveSourceIngestionBinding,
  type SourceRepository,
} from './source.repository.js';
import {
  computeContentFingerprint,
  computeTranslationConfigFingerprint,
  createTranslationRepository,
  type TranslationConfigProfile,
  type TranslationRepository,
} from './translation.repository.js';
import {
  createUserRepository,
  type UserRepository,
  type UserWithSettings,
} from './user.repository.js';

export interface Repositories {
  readonly users: UserRepository;
  readonly sources: SourceRepository;
  readonly destinations: DestinationRepository;
  readonly incomingMessages: IncomingMessageRepository;
  readonly translations: TranslationRepository;
  readonly deliveries: DeliveryRepository;
  readonly messageSyncs: MessageSyncRepository;
  readonly outbox: OutboxRepository;
  readonly deadLetters: DeadLetterRepository;
  readonly invoices: InvoiceRepository;
}

export type CreateRepositoriesOptions = CreateIncomingMessageRepositoryOptions;

export function createRepositories(
  prisma: PrismaClient,
  options: CreateRepositoriesOptions = {},
): Repositories {
  return {
    users: createUserRepository(prisma),
    sources: createSourceRepository(prisma),
    destinations: createDestinationRepository(prisma),
    incomingMessages: createIncomingMessageRepository(prisma, options),
    translations: createTranslationRepository(prisma),
    deliveries: createDeliveryRepository(prisma),
    messageSyncs: createMessageSyncRepository(prisma),
    outbox: createOutboxRepository(prisma),
    deadLetters: createDeadLetterRepository(prisma),
    invoices: createInvoiceRepository(prisma),
  };
}

export {
  buildDeliveryIdempotencyKey,
  computeContentFingerprint,
  computeTranslationConfigFingerprint,
  createDeadLetterRepository,
  createDeliveryRepository,
  createDestinationRepository,
  createIncomingMessageRepository,
  createInvoiceRepository,
  createMessageSyncRepository,
  createOutboxRepository,
  createSourceRepository,
  DEFAULT_DESTINATIONS_PAGE_SIZE,
  MAX_DESTINATIONS_PAGE_SIZE,
  createTranslationRepository,
  createUserRepository,
  paginateDestinationList,
  sortIncomingMessagesByTelegramOrder,
  type ActiveSourceFanoutBinding,
  type ActiveSourceIngestionBinding,
  type AdminInvoiceDetailLookup,
  type AdminInvoiceDetailRecord,
  type AdminInvoiceEntitlementWithBonusTx,
  type AdminInvoiceListItem,
  type AdminInvoiceOverviewMetrics,
  type AdminInvoiceOverviewScope,
  type AdminInvoiceSearchQuery,
  type AdminInvoiceSearchResult,
  type AdminInvoiceStatusFilter,
  type AdminInvoiceTypeFilter,
  type AttachProviderInvoiceReferenceInput,
  type ClaimAndStartAttemptInput,
  type ClaimAndStartAttemptResult,
  type CompleteDeliveryAttemptInput,
  type CreateDeliveryEditSyncInput,
  type CreateIncomingMessageRepositoryOptions,
  type CreateInvoiceInput,
  type DeadLetterRepository,
  type DeliveryDetailAttemptSummary,
  type DeliveryDetailRecord,
  type DeliveryEditSyncWithDetails,
  type DeliveryExecutionContext,
  type DeliveryHistoryFilter,
  type DeliveryHistoryItem,
  type DeliveryReportItem,
  type DeliveryRepository,
  type DestinationListPageQuery,
  type DestinationRepository,
  type EnqueueOutboxEventInput,
  type IncomingMessageRepository,
  type InvoiceRepository,
  type InvoiceWithFinancialLinks,
  type ManualRetryRejectionReason,
  type MarkEditSyncResultInput,
  type MarkMappingSyncedInput,
  type MessageSyncMappingWithDestination,
  type MessageSyncRepository,
  type MostRecentSuccessfulDelivery,
  type OutboxMetricsSnapshot,
  type OutboxRepository,
  type PaginatedDeliveryHistoryQuery,
  type PaginatedDeliveryHistoryResult,
  type PaginatedDestinations,
  type PendingEditSyncWithDestination,
  type PrepareManualRetryDbResult,
  type PrepareManualRetryInput,
  type RecentDeliveryOutcomeCounts,
  type RecordDeliveryAttemptStartInput,
  type RecordDeadLetterJobInput,
  type RecordIncomingBatchItemResult,
  type SourceRepository,
  type TransitionInvoiceStatusInput,
  type TranslationConfigProfile,
  type TranslationRepository,
  type UpsertMessageSyncMappingInput,
  type UserDeliveryStatisticsRaw,
  type UserRepository,
  type UserWithSettings,
};
