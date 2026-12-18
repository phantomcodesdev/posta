import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/config/env.js';
import { createDatabaseClient, type DatabaseClient } from '../../src/database/prisma.js';
import {
  AccountAccessState,
  AdminAuditAction,
  DeliveryStatus,
  DestinationStatus,
  IncomingMessageStatus,
  IncomingMessageType,
  InvoiceType,
  PaymentOrderKind,
  PaymentOrderStatus,
  PaymentProvider,
  SourceStatus,
  UserStatus,
} from '../../src/generated/prisma/client.js';
import {
  createAdminAuthService,
  createAdminService,
  type AdminActorInput,
  type AdminAuthService,
  type AdminService,
} from '../../src/services/admin/index.js';
import {
  createEntitlementService,
  type EntitlementService,
  type ResolvedBillingConfig,
} from '../../src/services/billing/index.js';
import { clearRuntimeSecrets } from '../../src/utils/redact.js';

const env = loadEnv();
const runId = randomUUID().slice(0, 8);
const ADMIN_TG_ID = `999400${Math.floor(1000 + Math.random() * 8999)}`;
const TEST_ADMIN_PASSWORD = `NeonAdminTest!_${runId}_StrongPass99`;
const WRONG_ADMIN_PASSWORD = `WrongNeonAttempt_${runId}_Secret00`;

describe.skipIf(!env.DATABASE_URL)(
  'Phase 4 Administration, User Management & Audit Log Integration (Live Neon PostgreSQL)',
  () => {
    let db: DatabaseClient;
    let entitlementService: EntitlementService;
    let adminAuthService: AdminAuthService;
    let adminService: AdminService;

    let originalBillingConfig: ResolvedBillingConfig | undefined;
    let originalPackageStates: Array<{
      readonly code: string;
      readonly isActive: boolean;
      readonly displayOrder: number;
    }> = [];

    const createdUserIds: string[] = [];
    let userByUsernameId = '';
    let userByUsernameTgId = '';
    let userByUsernameHandle = '';
    let userNumericOnlyId = '';
    let userNumericOnlyTgId = '';
    let userPaidHistoryId = '';
    let userPaidHistoryTgId = '';
    let paidOrderId = '';
    const paidOrderOriginalAmountCents = 50_000;

    let adminActor: AdminActorInput;

    beforeAll(async () => {
      const logger = pino({ level: 'silent' });
      db = createDatabaseClient(env.DATABASE_URL, logger);
      await db.ping();

      entitlementService = createEntitlementService({
        prisma: db.prisma,
        logger,
      });

      originalBillingConfig = await entitlementService.getBillingConfig();
      const pkgs = await entitlementService.listCreditPackages({ includeInactive: true });
      originalPackageStates = pkgs.map((p) => ({
        code: p.id,
        isActive: p.isActive,
        displayOrder: p.displayOrder,
      }));

      adminAuthService = createAdminAuthService({
        adminPassword: TEST_ADMIN_PASSWORD,
        prisma: db.prisma,
        logger,
        maxLoginAttempts: 5,
        lockoutSeconds: 600,
      });

      adminService = createAdminService({
        prisma: db.prisma,
        entitlementService,
        adminAuthService,
        logger,
      });

      // Seed 3 isolated test users in Neon
      userByUsernameTgId = `888410${Math.floor(1000 + Math.random() * 8999)}`;
      userByUsernameHandle = `phase4_user_${runId}`;
      const u1 = await db.prisma.user.create({
        data: {
          telegramUserId: userByUsernameTgId,
          username: userByUsernameHandle,
          firstName: 'Phase4Username',
          status: UserStatus.ACTIVE,
        },
      });
      userByUsernameId = u1.id;
      createdUserIds.push(u1.id);

      userNumericOnlyTgId = `888420${Math.floor(1000 + Math.random() * 8999)}`;
      const u2 = await db.prisma.user.create({
        data: {
          telegramUserId: userNumericOnlyTgId,
          username: null,
          firstName: 'Phase4NumericOnly',
          status: UserStatus.ACTIVE,
        },
      });
      userNumericOnlyId = u2.id;
      createdUserIds.push(u2.id);

      userPaidHistoryTgId = `888430${Math.floor(1000 + Math.random() * 8999)}`;
      const u3 = await db.prisma.user.create({
        data: {
          telegramUserId: userPaidHistoryTgId,
          username: `phase4_paid_${runId}`,
          firstName: 'Phase4PaidUser',
          status: UserStatus.ACTIVE,
        },
      });
      userPaidHistoryId = u3.id;
      createdUserIds.push(u3.id);

      // Seed paid lifetime order, purchased credits, source, destination, delivery, and payment review flag on u3
      const order = await db.prisma.paymentOrder.create({
        data: {
          orderNumber: `P4-LT-${runId}`,
          userId: u3.id,
          telegramUserId: u3.telegramUserId,
          kind: PaymentOrderKind.LIFETIME_ACCESS,
          invoiceType: InvoiceType.LIFETIME_PURCHASE,
          provider: PaymentProvider.HELEKET,
          amountCents: paidOrderOriginalAmountCents,
          currency: 'USD',
          creditsToGrant: 2_000,
          status: PaymentOrderStatus.PAID,
          verifiedAt: new Date(),
          paidAt: new Date(),
          settledAt: new Date(),
        },
      });
      paidOrderId = order.id;

      await db.prisma.userEntitlement.create({
        data: {
          userId: u3.id,
          accessState: AccountAccessState.LIFETIME_ACTIVE,
          lifetimeActive: true,
          lifetimePurchasedAt: new Date(),
          lifetimePaymentOrderId: order.id,
          lifetimePaymentAmountCents: paidOrderOriginalAmountCents,
          lifetimePaymentCurrency: 'USD',
          lifetimePaymentProvider: PaymentProvider.HELEKET,
          lifetimeBonusCreditsGranted: 2_000,
          creditBalance: 3_000,
          complimentaryCreditBalance: 2_000,
          adminComplimentaryCreditBalance: 0,
          purchasedCreditBalance: 1_000,
          flaggedForReview: true,
          reviewReason: 'Test dispute review flag',
          reviewFlaggedAt: new Date(),
        },
      });

      const src = await db.prisma.source.create({
        data: {
          userId: u3.id,
          activeOwnerUserId: u3.id,
          telegramChannelId: `-10044${Math.floor(10000000 + Math.random() * 89999999)}`,
          title: `Phase4 Source ${runId}`,
          status: SourceStatus.ACTIVE,
          verifiedAt: new Date(),
        },
      });
      const dst = await db.prisma.destination.create({
        data: {
          userId: u3.id,
          telegramChannelId: `-10055${Math.floor(10000000 + Math.random() * 89999999)}`,
          title: `Phase4 Dest ${runId}`,
          targetLanguage: 'es',
          status: DestinationStatus.ACTIVE,
          botCanPost: true,
          lastVerifiedAt: new Date(),
        },
      });
      const incoming = await db.prisma.incomingMessage.create({
        data: {
          userId: u3.id,
          sourceId: src.id,
          telegramChannelId: src.telegramChannelId,
          telegramMessageId: '101',
          messageType: IncomingMessageType.TEXT,
          textContent: 'Hello phase 4',
          status: IncomingMessageStatus.PROCESSED,
        },
      });
      await db.prisma.delivery.create({
        data: {
          userId: u3.id,
          incomingMessageId: incoming.id,
          destinationId: dst.id,
          status: DeliveryStatus.DELIVERED,
          deliveredAt: new Date(),
        },
      });

      // Authenticate test admin via real password
      const badLogin = await adminAuthService.authenticate({
        telegramUserId: ADMIN_TG_ID,
        chatType: 'private',
        password: WRONG_ADMIN_PASSWORD,
      });
      expect(badLogin.ok).toBe(false);

      const goodLogin = await adminAuthService.authenticate({
        telegramUserId: ADMIN_TG_ID,
        chatType: 'private',
        password: TEST_ADMIN_PASSWORD,
      });
      expect(goodLogin.ok).toBe(true);
      adminActor = {
        telegramUserId: ADMIN_TG_ID,
        chatType: 'private',
        sessionId: goodLogin.ok ? goodLogin.session.sessionId : '',
      };
    }, 60_000);

    afterAll(async () => {
      try {
        // Restore BillingConfig and CreditPackages to exact pre-test values
        if (originalBillingConfig) {
          await db.prisma.billingConfig.upsert({
            where: { id: 'default' },
            create: {
              id: 'default',
              lifetimePriceCents: originalBillingConfig.lifetimePriceCents,
              lifetimeCurrency: originalBillingConfig.lifetimeCurrency,
              lifetimeBonusCredits: originalBillingConfig.lifetimeBonusCredits,
              creditsPerDelivery: originalBillingConfig.creditsPerDelivery,
              creditsPerUsd: originalBillingConfig.creditsPerUsd,
              minCreditPurchaseCredits: originalBillingConfig.minCreditPurchaseCredits,
              minCreditPurchaseCents: originalBillingConfig.minCreditPurchaseCents,
            },
            update: {
              lifetimePriceCents: originalBillingConfig.lifetimePriceCents,
              lifetimeCurrency: originalBillingConfig.lifetimeCurrency,
              lifetimeBonusCredits: originalBillingConfig.lifetimeBonusCredits,
              creditsPerDelivery: originalBillingConfig.creditsPerDelivery,
              creditsPerUsd: originalBillingConfig.creditsPerUsd,
            },
          });
        }

        for (const pkg of originalPackageStates) {
          await db.prisma.creditPackage.updateMany({
            where: { code: pkg.code },
            data: { isActive: pkg.isActive, displayOrder: pkg.displayOrder },
          });
        }

        // Remove audit logs generated by this test run's isolated admin ID
        await db.prisma.adminAuditLog.deleteMany({
          where: { adminTelegramUserId: ADMIN_TG_ID },
        });

        if (createdUserIds.length > 0) {
          await db.prisma.user.deleteMany({
            where: { id: { in: createdUserIds } },
          });
        }
      } finally {
        clearRuntimeSecrets();
        await db.disconnect();
      }
    }, 60_000);

    it('resolves users by @username or numeric Telegram ID, falls back gracefully when unresolved, and manages exemptions while preserving history', async () => {
      // Resolve by @username (case-insensitive)
      const byUsername = await adminService.resolveTargetUser(
        adminActor,
        `@${userByUsernameHandle.toUpperCase()}`,
      );
      expect(byUsername.ok).toBe(true);
      if (byUsername.ok) {
        expect(byUsername.target.user.id).toBe(userByUsernameId);
        expect(byUsername.target.user.telegramUserId).toBe(userByUsernameTgId);
        expect(byUsername.target.resolvedBy).toBe('username');
      }

      // Unresolvable username asks for numeric Telegram ID or /start
      const unresolved = await adminService.resolveTargetUser(
        adminActor,
        `@nonexistent_handle_${runId}`,
      );
      expect(unresolved.ok).toBe(false);
      if (!unresolved.ok) {
        expect(unresolved.reason).toBe('USERNAME_NOT_FOUND');
        expect(unresolved.userMessage).toContain('numeric Telegram user ID');
      }

      // Resolve user with no username via numeric Telegram ID
      const byNumericId = await adminService.resolveTargetUser(adminActor, userNumericOnlyTgId);
      expect(byNumericId.ok).toBe(true);
      if (byNumericId.ok) {
        expect(byNumericId.target.user.id).toBe(userNumericOnlyId);
        expect(byNumericId.target.resolvedBy).toBe('telegram_user_id');
      }

      // Grant exemption to userPaidHistoryId and then remove it -> payments, credits, delivery history preserved!
      const added = await adminService.addExemption(adminActor, {
        targetUserId: userPaidHistoryId,
        reason: `VIP partner exemption ${runId}`,
      });
      expect(added.before.accessState).toBe(AccountAccessState.LIFETIME_ACTIVE);
      expect(added.after.accessState).toBe(AccountAccessState.EXEMPT);
      expect(added.after.isExempt).toBe(true);

      const exemptList = await adminService.listExemptUsers(adminActor, 50);
      expect(exemptList.some((u) => u.userId === userPaidHistoryId)).toBe(true);

      const removed = await adminService.removeExemption(adminActor, {
        targetUserId: userPaidHistoryId,
        reason: `Exemption ended ${runId}`,
      });
      expect(removed.after.isExempt).toBe(false);
      expect(removed.after.accessState).toBe(AccountAccessState.LIFETIME_ACTIVE);
      expect(removed.after.lifetimeActive).toBe(true);
      expect(removed.after.purchasedCreditBalance).toBe(1_000);
      expect(removed.after.complimentaryCreditBalance).toBe(2_000);

      // Verify full dossier still has payment order + delivery history intact
      const dossier = await adminService.getUserFullDetails(adminActor, userPaidHistoryId);
      expect(dossier.recentPayments.some((p) => p.id === paidOrderId)).toBe(true);
      expect(dossier.deliveryStats.delivered).toBe(1);
      expect(dossier.sources).toHaveLength(1);
      expect(dossier.destinations).toHaveLength(1);
    }, 60_000);

    it('grants and revokes administrative credits, inspects wallet, and suspends/restores accounts with suspension overriding exemption', async () => {
      // Grant 750 expiring admin credits to userByUsernameId
      const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000);
      const grantRes = await adminService.grantCredits(adminActor, {
        targetUserId: userByUsernameId,
        credits: 750,
        expiresAt,
        reason: `Support compensation ${runId}`,
      });
      expect(grantRes.snapshot.adminComplimentaryCreditBalance).toBe(750);
      expect(grantRes.snapshot.availableCreditBalance).toBe(750);

      // Revoke 250 admin credits
      const revokeRes = await adminService.revokeCredits(adminActor, {
        targetUserId: userByUsernameId,
        credits: 250,
        reason: `Partial adjustment ${runId}`,
      });
      expect(revokeRes.revokedCredits).toBe(250);
      expect(revokeRes.snapshot.adminComplimentaryCreditBalance).toBe(500);

      const wallet = await adminService.inspectUserWallet(adminActor, userByUsernameId, 1, 10);
      expect(wallet.entitlement.availableCreditBalance).toBe(500);
      expect(wallet.transactions.length).toBeGreaterThanOrEqual(2);

      // Make userByUsernameId EXEMPT, then SUSPEND -> suspension MUST override exemption!
      await adminService.addExemption(adminActor, {
        targetUserId: userByUsernameId,
        reason: `Pre-suspension exemption ${runId}`,
      });
      const suspended = await adminService.suspendUser(adminActor, {
        targetUserId: userByUsernameId,
        reason: `Abuse investigation ${runId}`,
      });
      expect(suspended.after.accessState).toBe(AccountAccessState.SUSPENDED);
      expect(suspended.after.isSuspended).toBe(true);

      const eligWhileSuspended = await entitlementService.checkDistributionEligibility({
        userId: userByUsernameId,
      });
      expect(eligWhileSuspended.eligible).toBe(false);
      if (!eligWhileSuspended.eligible) {
        expect(eligWhileSuspended.reason).toBe('ACCOUNT_SUSPENDED');
      }

      const suspendedList = await adminService.listSuspendedUsers(adminActor, 50);
      expect(suspendedList.some((u) => u.userId === userByUsernameId)).toBe(true);

      // Restore -> returns cleanly to EXEMPT
      const restored = await adminService.restoreUser(adminActor, {
        targetUserId: userByUsernameId,
        reason: `Investigation cleared ${runId}`,
      });
      expect(restored.after.isSuspended).toBe(false);
      expect(restored.after.accessState).toBe(AccountAccessState.EXEMPT);
    }, 60_000);

    it('updates lifetime price (requiring owner confirmation and preserving historical orders), manages packages, resolves payment review flags, and writes complete secret-free audit logs', async () => {
      // Price update without explicit owner confirmation fails
      await expect(
        adminService.updateLifetimePrice(adminActor, {
          lifetimePriceCents: 60_000,
          reason: 'Unconfirmed test',
          ownerConfirmed: false,
        }),
      ).rejects.toMatchObject({ code: 'OWNER_CONFIRMATION_REQUIRED' });

      // Confirmed owner price change updates BillingConfig while preserving completed PaymentOrder
      const priceUpdate = await adminService.updateLifetimePrice(adminActor, {
        lifetimePriceCents: 65_000,
        reason: `Business owner pricing test ${runId}`,
        ownerConfirmed: true,
      });
      expect(priceUpdate.after.lifetimePriceCents).toBe(65_000);

      const storedHistoricalOrder = await db.prisma.paymentOrder.findUnique({
        where: { id: paidOrderId },
      });
      expect(storedHistoricalOrder?.amountCents).toBe(paidOrderOriginalAmountCents);

      // Package activation/deactivation and display order update
      const deactivated = await adminService.setCreditPackageActive(adminActor, {
        code: 'pack_100000',
        isActive: false,
        reason: `Temporarily hide top tier ${runId}`,
      });
      expect(deactivated.after.isActive).toBe(false);

      const reordered = await adminService.setCreditPackageDisplayOrder(adminActor, {
        code: 'pack_100000',
        displayOrder: 99,
        reason: `Move to end ${runId}`,
      });
      expect(reordered.after.displayOrder).toBe(99);

      // Payment overview & clearing review flag
      const overviewBefore = await adminService.listPaymentsOverview(adminActor, { limit: 20 });
      expect(overviewBefore.flaggedAccounts.some((a) => a.userId === userPaidHistoryId)).toBe(true);

      const reviewCleared = await adminService.clearPaymentReviewFlag(adminActor, {
        targetUserId: userPaidHistoryId,
        resolutionNote: `Verified with Heleket support ${runId}`,
      });
      expect(reviewCleared.after.flaggedForReview).toBe(false);

      // Platform statistics
      const stats = await adminService.getPlatformStatistics(adminActor);
      expect(stats.users.total).toBeGreaterThanOrEqual(3);
      expect(stats.packages.total).toBeGreaterThanOrEqual(6);
      expect(stats.auditLogsTotal).toBeGreaterThan(0);

      // Logout + verify ALL audit actions were persisted in Neon without ANY password leakage!
      const logoutRes = await adminAuthService.logout({
        telegramUserId: ADMIN_TG_ID,
        chatType: 'private',
      });
      expect(logoutRes.loggedOut).toBe(true);

      const persistedLogs = await db.prisma.adminAuditLog.findMany({
        where: { adminTelegramUserId: ADMIN_TG_ID },
        orderBy: { createdAt: 'desc' },
      });

      const recordedActions = new Set(persistedLogs.map((l) => l.action));
      expect(recordedActions.has(AdminAuditAction.LOGIN_FAILED)).toBe(true);
      expect(recordedActions.has(AdminAuditAction.LOGIN_SUCCESS)).toBe(true);
      expect(recordedActions.has(AdminAuditAction.EXEMPTION_ADDED)).toBe(true);
      expect(recordedActions.has(AdminAuditAction.EXEMPTION_REMOVED)).toBe(true);
      expect(recordedActions.has(AdminAuditAction.CREDITS_GRANTED)).toBe(true);
      expect(recordedActions.has(AdminAuditAction.CREDITS_REVOKED)).toBe(true);
      expect(recordedActions.has(AdminAuditAction.USER_SUSPENDED)).toBe(true);
      expect(recordedActions.has(AdminAuditAction.USER_RESTORED)).toBe(true);
      expect(recordedActions.has(AdminAuditAction.LIFETIME_PRICE_CHANGED)).toBe(true);
      expect(recordedActions.has(AdminAuditAction.CREDIT_PACKAGE_UPDATED)).toBe(true);
      expect(recordedActions.has(AdminAuditAction.PAYMENT_REVIEWED)).toBe(true);
      expect(recordedActions.has(AdminAuditAction.LOGOUT)).toBe(true);

      // Verify zero password leakage in PostgreSQL audit logs
      const serializedAuditRows = JSON.stringify(persistedLogs);
      expect(serializedAuditRows).not.toContain(TEST_ADMIN_PASSWORD);
      expect(serializedAuditRows).not.toContain(WRONG_ADMIN_PASSWORD);
    }, 60_000);
  },
);
