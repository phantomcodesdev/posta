import { describe, expect, it, vi } from 'vitest';
import type { Update } from 'telegraf/types';
import { createLogger } from '../../src/config/logger.js';
import {
  buildManualRetryResultKeyboard,
  buildZeroCreditsNotificationKeyboard,
} from '../../src/bot/keyboards/index.js';
import {
  buildCreditBalanceMessage,
  buildCreditNotificationMessage,
  buildPaginatedCreditHistoryMessage,
  buildZeroCreditsNotificationMessage,
} from '../../src/bot/messages.js';
import {
  AccountAccessState,
  CreditCategory,
  CreditTransactionType,
  DeliveryStatus,
  DestinationStatus,
  IncomingMessageType,
  type CreditTransaction,
} from '../../src/generated/prisma/client.js';
import {
  CREDIT_PACKS,
  type AccountEntitlementSnapshot,
  type CreditNotificationEvent,
  type EntitlementService,
  type PaginatedCreditHistory,
} from '../../src/services/billing/index.js';
import { createUserReportingService } from '../../src/services/reporting/reporting.service.js';
import { createSourcePostIngestionService } from '../../src/services/source/source-post-ingestion.service.js';
import type { DeliveryRepository } from '../../src/repositories/delivery.repository.js';
import type { DestinationRepository } from '../../src/repositories/destination.repository.js';
import type { IncomingMessageRepository } from '../../src/repositories/incoming-message.repository.js';
import type { SourceRepository } from '../../src/repositories/source.repository.js';

const EXACT_ZERO_CREDIT_MESSAGE =
  'You have insufficient distribution credits. Your messages cannot be delivered until you purchase additional credits.';

function makeSnapshot(
  overrides: Partial<AccountEntitlementSnapshot> = {},
): AccountEntitlementSnapshot {
  return {
    userId: 'usr_p9_unit',
    telegramUserId: '777001122',
    accessState: AccountAccessState.LIFETIME_ACTIVE,
    lifetimeActive: true,
    lifetimePurchasedAt: new Date('2026-11-20T00:00:00Z'),
    lifetimePaymentOrderId: 'ord_life_1',
    lifetimePaymentAmountCents: 50_000,
    lifetimePaymentCurrency: 'USD',
    lifetimePaymentProvider: 'HELEKET',
    lifetimeBonusGrantTxId: 'tx_bonus_1',
    lifetimeBonusCreditsGranted: 2_000,
    creditBalance: 0,
    availableCreditBalance: 0,
    reservedCreditBalance: 0,
    complimentaryCreditBalance: 0,
    adminComplimentaryCreditBalance: 0,
    purchasedCreditBalance: 0,
    activeExpiringAdminGrants: [],
    isExempt: false,
    exemptGrantedAt: null,
    exemptReason: null,
    isSuspended: false,
    suspendedAt: null,
    suspensionReason: null,
    flaggedForReview: false,
    reviewReason: null,
    reviewFlaggedAt: null,
    billingConfig: {
      lifetimePriceCents: 50_000,
      lifetimeCurrency: 'USD',
      lifetimeBonusCredits: 2_000,
      creditsPerDelivery: 1,
      creditsPerUsd: 100,
      minCreditPurchaseCredits: 1_000,
      minCreditPurchaseCents: 1_000,
    },
    ...overrides,
  };
}

function makeCreditTx(overrides: Partial<CreditTransaction> = {}): CreditTransaction {
  return {
    id: 'ctx_1',
    userId: 'usr_p9_unit',
    type: CreditTransactionType.CREDIT_RESERVATION,
    category: CreditCategory.SYSTEM,
    amount: -1,
    balanceAfter: 10,
    complimentaryBalanceAfter: 10,
    adminComplimentaryBalanceAfter: 0,
    purchasedBalanceAfter: 0,
    idempotencyKey: 'credit-reserve:dl_1:abc',
    paymentOrderId: null,
    deliveryId: 'dl_1',
    adminCreditGrantId: null,
    expiresAt: null,
    description: 'Reserved 1 credit for delivery (dl_1)',
    metadataJson: null,
    createdAt: new Date('2026-11-27T04:00:00Z'),
    ...overrides,
  };
}

function makeStubEntitlementService(
  overrides: Partial<EntitlementService> = {},
): EntitlementService {
  const snap = makeSnapshot();
  return {
    getBillingConfig: vi.fn(() => Promise.resolve(snap.billingConfig)),
    isAuthorizedAdmin: vi.fn(() => false),
    getAccountEntitlement: vi.fn(() => Promise.resolve(snap)),
    checkDistributionEligibility: vi.fn(() =>
      Promise.resolve({
        eligible: false as const,
        accessState: AccountAccessState.LIFETIME_ACTIVE,
        reason: 'INSUFFICIENT_CREDITS' as const,
        userMessage: EXACT_ZERO_CREDIT_MESSAGE,
        creditBalance: 0,
        availableCreditBalance: 0,
        requiredCredits: 1,
      }),
    ),
    reserveDeliveryCredit: vi.fn(() =>
      Promise.resolve({
        ok: false as const,
        reason: 'INSUFFICIENT_CREDITS' as const,
        userMessage: EXACT_ZERO_CREDIT_MESSAGE,
        remainingBalance: 0,
        availableBalance: 0,
      }),
    ),
    reserveBatchDeliveryCredits: vi.fn(() =>
      Promise.resolve({
        ok: false as const,
        reason: 'INSUFFICIENT_CREDITS' as const,
        userMessage: EXACT_ZERO_CREDIT_MESSAGE,
        requiredCredits: 5,
        remainingBalance: 3,
        availableBalance: 3,
      }),
    ),
    markDeliveryReservationUncertain: vi.fn(() => Promise.resolve(true)),
    releaseDeliveryCreditReservation: vi.fn(() =>
      Promise.resolve({
        released: true,
        releasedCredits: 1,
        remainingBalance: 5,
        availableBalance: 5,
      }),
    ),
    consumeDeliveryCredits: vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        exempted: false,
        alreadyDeducted: false,
        deductedCredits: 1,
        remainingBalance: 0,
        availableBalance: 0,
        complimentaryRemaining: 0,
        adminComplimentaryRemaining: 0,
        purchasedRemaining: 0,
        deductedFromComplimentary: 1,
        deductedFromAdminComplimentary: 0,
        deductedFromPurchased: 0,
        reachedZeroCredits: true,
        transactionId: 'ctx_debit_1',
      }),
    ),
    notifyZeroCreditsIfNeeded: vi.fn(() => Promise.resolve(true)),
    notifyCreditEventIfNeeded: vi.fn(() => Promise.resolve(true)),
    expireDueAdminGrantsForUser: vi.fn(() => Promise.resolve(0)),
    grantAdminCredits: vi.fn(() => Promise.reject(new Error('unused'))),
    revokeAdminCredits: vi.fn(() => Promise.reject(new Error('unused'))),
    recordCreditCorrection: vi.fn(() => Promise.reject(new Error('unused'))),
    ensureDefaultCreditPackages: vi.fn(() => Promise.resolve(CREDIT_PACKS)),
    listCreditPackages: vi.fn(() => Promise.resolve(CREDIT_PACKS)),
    upsertCreditPackage: vi.fn(() => Promise.reject(new Error('unused'))),
    setCreditPackageActive: vi.fn(() => Promise.reject(new Error('unused'))),
    setCreditPackageDisplayOrder: vi.fn(() => Promise.reject(new Error('unused'))),
    grantExemption: vi.fn(() => Promise.reject(new Error('unused'))),
    revokeExemption: vi.fn(() => Promise.reject(new Error('unused'))),
    suspendAccount: vi.fn(() => Promise.reject(new Error('unused'))),
    restoreSuspendedAccount: vi.fn(() => Promise.reject(new Error('unused'))),
    updateBillingConfig: vi.fn(() => Promise.reject(new Error('unused'))),
    ...overrides,
  };
}

describe('Phase 9: Credit balance enforcement, messages, keyboards & guards (unit)', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });

  it('formats exact Section 2 zero-credit message and Buy Credits button keyboard', () => {
    const snap = makeSnapshot({ creditBalance: 0, availableCreditBalance: 0 });
    const text = buildZeroCreditsNotificationMessage(snap);
    expect(text).toContain(EXACT_ZERO_CREDIT_MESSAGE);

    const kb = buildZeroCreditsNotificationKeyboard();
    const buttons = kb.reply_markup.inline_keyboard.flat();
    expect(buttons.some((btn) => 'text' in btn && btn.text === 'Buy Credits')).toBe(true);

    const retryKbWithBuy = buildManualRetryResultKeyboard('dl_1', 'failed', 1, true);
    const retryButtons = retryKbWithBuy.reply_markup.inline_keyboard.flat();
    expect(retryButtons.some((btn) => 'text' in btn && btn.text === 'Buy Credits')).toBe(true);
  });

  it('formats Section 3 insufficient-for-destinations (5 required vs 3 available) and Section 11 reservation-released alerts', () => {
    const insufficientEvent: CreditNotificationEvent = {
      userId: 'usr_p9_unit',
      telegramUserId: '777001122',
      snapshot: makeSnapshot({ creditBalance: 3, availableCreditBalance: 3 }),
      trigger: 'insufficient_credits_for_destinations',
      requiredCredits: 5,
      availableCredits: 3,
      activeDestinations: 5,
    };
    const insufficientText = buildCreditNotificationMessage(insufficientEvent);
    expect(insufficientText).toContain('5 credits are required');
    expect(insufficientText).toContain('5 active destinations');
    expect(insufficientText).toContain('only 3 credits are available');
    expect(insufficientText).toContain(
      'Your messages cannot be delivered until you purchase additional credits.',
    );
    expect(insufficientText).toContain('No partial deliveries were started');

    const releasedEvent: CreditNotificationEvent = {
      userId: 'usr_p9_unit',
      telegramUserId: '777001122',
      snapshot: makeSnapshot({ creditBalance: 4, availableCreditBalance: 4 }),
      trigger: 'reservation_released',
      releasedCredits: 1,
      deliveryId: 'dl_failed_1',
      reason: 'TELEGRAM_FORBIDDEN',
    };
    const releasedText = buildCreditNotificationMessage(releasedEvent);
    expect(releasedText).toContain('1 reserved credit was returned');
    expect(releasedText).toContain('Current Available Balance: 4 credits');
    expect(releasedText).toContain('TELEGRAM_FORBIDDEN');
  });

  it('renders CREDIT_RESERVATION and CREDIT_RESERVATION_RELEASE entries in balance & credit history views', () => {
    const snap = makeSnapshot({
      creditBalance: 10,
      availableCreditBalance: 9,
      reservedCreditBalance: 1,
      complimentaryCreditBalance: 10,
    });
    const txs: CreditTransaction[] = [
      makeCreditTx({
        id: 'ctx_res',
        type: CreditTransactionType.CREDIT_RESERVATION,
        amount: -1,
        description: 'Reserved 1 credit for delivery (dl_1)',
      }),
      makeCreditTx({
        id: 'ctx_rel',
        type: CreditTransactionType.CREDIT_RESERVATION_RELEASE,
        amount: 1,
        description: 'Released 1 reserved credit for delivery (dl_2): TELEGRAM_FORBIDDEN',
      }),
    ];

    const balanceMsg = buildCreditBalanceMessage(snap, txs);
    expect(balanceMsg).toContain('Credit Reserved (In-Flight Delivery)');
    expect(balanceMsg).toContain('Credit Reservation Released');

    const history: PaginatedCreditHistory = {
      snapshot: snap,
      summary: {
        totalAvailableCredits: 9,
        totalRecordedCredits: 10,
        reservedCredits: 1,
        complimentaryLifetimeCreditsRemaining: 10,
        adminComplimentaryCreditsRemaining: 0,
        purchasedCreditsRemaining: 0,
        lifetimeComplimentaryCreditsReceived: 2_000,
        adminComplimentaryCreditsReceived: 0,
        totalComplimentaryCreditsReceived: 2_000,
        purchasedCreditsReceived: 0,
        creditsConsumed: 1_990,
        adminCreditsRevoked: 0,
      },
      items: txs,
      page: 1,
      pageSize: 10,
      totalItems: 2,
      totalPages: 1,
      hasPreviousPage: false,
      hasNextPage: false,
    };
    const historyMsg = buildPaginatedCreditHistoryMessage(history);
    expect(historyMsg).toContain('Credit Reserved (In-Flight Delivery)');
    expect(historyMsg).toContain('Credit Reservation Released');
  });

  it('blocks source-post ingestion when available credits (3) < active destinations (5) and notifies once', async () => {
    const notifyCreditEventIfNeeded = vi.fn(() => Promise.resolve(true));
    const checkDistributionEligibility = vi.fn(() =>
      Promise.resolve({
        eligible: false as const,
        accessState: AccountAccessState.LIFETIME_ACTIVE,
        reason: 'INSUFFICIENT_CREDITS' as const,
        userMessage:
          'You have insufficient distribution credits. 5 credits are required for your 5 active destinations, but only 3 credits are available.',
        creditBalance: 3,
        availableCreditBalance: 3,
        requiredCredits: 5,
      }),
    );

    const sourceRepo = {
      findActiveIngestionBindingsByTelegramChannelId: vi.fn(() =>
        Promise.resolve([
          {
            id: 'src_1',
            userId: 'usr_p9_unit',
            telegramChannelId: '-1001122334455',
            telegramUserId: '777001122',
            activeDestinationCount: 5,
          },
        ]),
      ),
    } as unknown as SourceRepository;

    const recordBatchSpy = vi.fn();
    const incomingRepo = {
      recordBatchIdempotently: recordBatchSpy,
    } as unknown as IncomingMessageRepository;

    const entitlementService = makeStubEntitlementService({
      checkDistributionEligibility,
      notifyCreditEventIfNeeded,
    });

    const ingestion = createSourcePostIngestionService({
      sourceRepository: sourceRepo,
      incomingMessageRepository: incomingRepo,
      entitlementService,
      logger,
    });

    const update: Update = {
      update_id: 900_001,
      channel_post: {
        message_id: 501,
        date: Math.floor(Date.now() / 1000),
        chat: { id: -1001122334455, type: 'channel', title: 'Private Source' },
        text: 'Breaking update across 5 channels',
      },
    };

    const result = await ingestion.handleChannelUpdate(update);
    expect(result).toMatchObject({ status: 'ignored', reason: 'ENTITLEMENT_INELIGIBLE' });
    expect(checkDistributionEligibility).toHaveBeenCalledWith({
      userId: 'usr_p9_unit',
      requiredCredits: 5,
    });
    expect(notifyCreditEventIfNeeded).toHaveBeenCalledWith({
      userId: 'usr_p9_unit',
      trigger: 'insufficient_credits_for_destinations',
      requiredCredits: 5,
      availableCredits: 3,
      activeDestinations: 5,
    });
    expect(recordBatchSpy).not.toHaveBeenCalled();
  });

  it('blocks manual retry at 0 credits and releases newly acquired reservation if DB prepare rejects', async () => {
    const baseDetail = {
      id: 'dl_retry_1',
      userId: 'usr_p9_unit',
      status: DeliveryStatus.FAILED,
      attemptCount: 2,
      lastError: 'Temporary network error',
      reconciliationNote: null,
      telegramDestinationMessageId: null,
      telegramDestinationMessageIds: null,
      incomingMediaGroupId: null,
      queueWaitMs: null,
      translationDurationMs: null,
      deliveryDurationMs: null,
      totalLatencyMs: null,
      createdAt: new Date(),
      deliveredAt: null,
      updatedAt: new Date(),
      destination: {
        id: 'dest_1',
        title: 'Target EN',
        username: null,
        telegramChannelId: '-1009998887771',
        targetLanguage: 'en',
        status: DestinationStatus.ACTIVE,
        botCanPost: true,
      },
      incomingMessage: {
        id: 'inc_1',
        telegramChannelId: '-1001122334455',
        telegramMessageId: '100',
        messageType: IncomingMessageType.TEXT,
        mediaGroupId: null,
        receivedAt: new Date(),
        processedAt: new Date(),
        source: {
          id: 'src_1',
          title: 'Source',
          username: null,
          telegramChannelId: '-1001122334455',
        },
      },
      translation: null,
      attempts: [],
    };

    const prepareRetrySpy = vi.fn(() =>
      Promise.resolve({ ok: false as const, reason: 'ALREADY_DELIVERED' as const }),
    );
    const deliveriesRepo = {
      findDetailedDeliveryForUser: vi.fn(() => Promise.resolve(baseDetail)),
      prepareManualRetryForUser: prepareRetrySpy,
    } as unknown as DeliveryRepository;
    const destinationsRepo = {} as DestinationRepository;
    const sourcesRepo = {} as SourceRepository;

    // 1. Zero-credit user cannot bypass via manual retry.
    const zeroEnt = makeStubEntitlementService();
    const reportingZero = createUserReportingService({
      deliveries: deliveriesRepo,
      destinations: destinationsRepo,
      sources: sourcesRepo,
      entitlementService: zeroEnt,
      logger,
    });
    const zeroRetry = await reportingZero.retryFailedDelivery('usr_p9_unit', 'dl_retry_1');
    expect(zeroRetry).toEqual({
      ok: false,
      reason: 'INSUFFICIENT_CREDITS',
      userMessage: EXACT_ZERO_CREDIT_MESSAGE,
    });
    expect(prepareRetrySpy).not.toHaveBeenCalled();

    // 2. Funded user reserves 1 credit before prepareManualRetryForUser, and releases it silently if prepare fails.
    const releaseSpy = vi.fn(() =>
      Promise.resolve({
        released: true,
        releasedCredits: 1,
        remainingBalance: 5,
        availableBalance: 5,
      }),
    );
    const fundedEnt = makeStubEntitlementService({
      checkDistributionEligibility: vi.fn(() =>
        Promise.resolve({
          eligible: true as const,
          accessState: AccountAccessState.LIFETIME_ACTIVE,
          isExempt: false,
          creditBalance: 5,
          availableCreditBalance: 5,
          requiredCredits: 1,
        }),
      ),
      reserveDeliveryCredit: vi.fn(() =>
        Promise.resolve({
          ok: true as const,
          exempted: false,
          alreadyReserved: false,
          alreadyCaptured: false,
          reservedCredits: 1,
          remainingBalance: 5,
          availableBalance: 4,
        }),
      ),
      releaseDeliveryCreditReservation: releaseSpy,
    });
    const reportingFunded = createUserReportingService({
      deliveries: deliveriesRepo,
      destinations: destinationsRepo,
      sources: sourcesRepo,
      entitlementService: fundedEnt,
      logger,
    });
    const conflictRetry = await reportingFunded.retryFailedDelivery('usr_p9_unit', 'dl_retry_1');
    expect(conflictRetry.ok).toBe(false);
    expect(releaseSpy).toHaveBeenCalledWith({
      userId: 'usr_p9_unit',
      deliveryId: 'dl_retry_1',
      reason: 'MANUAL_RETRY_REJECTED_ALREADY_DELIVERED',
      notifyUser: false,
    });
  });
});
