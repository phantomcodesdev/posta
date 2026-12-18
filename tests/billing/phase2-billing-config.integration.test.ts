import 'dotenv/config';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/config/env.js';
import { createDatabaseClient, type DatabaseClient } from '../../src/database/prisma.js';
import { AdminAuditAction, InvoiceType } from '../../src/generated/prisma/client.js';
import {
  createAdminAuthService,
  createAdminService,
  type AdminActorInput,
  type AdminService,
} from '../../src/services/admin/index.js';
import {
  createCreditPurchaseCalculatorService,
  createEntitlementService,
  type CreditPurchaseCalculatorService,
  type EntitlementService,
  type ResolvedBillingConfig,
} from '../../src/services/billing/index.js';

const hasDatabaseUrl = Boolean(process.env['DATABASE_URL']);
const describeWithDb = hasDatabaseUrl ? describe : describe.skip;

const ADMIN_PASSWORD = 'Phase2!MaxLimit#StrongPassword2026';
const ADMIN_TG_ID = '992002200';

describeWithDb(
  'Phase 2: Optional Admin Max Credit Purchase Config & Live Calculation (Neon PostgreSQL)',
  () => {
    let db: DatabaseClient;
    let entitlementService: EntitlementService;
    let calculatorService: CreditPurchaseCalculatorService;
    let adminService: AdminService;
    let adminActor: AdminActorInput;
    let originalConfig: ResolvedBillingConfig;

    beforeAll(async () => {
      const env = loadEnv({ loadDotenv: true });
      const logger = pino({ level: 'silent' });
      db = createDatabaseClient(env.DATABASE_URL, logger, { maxPoolSize: 4 });
      await db.ping();

      entitlementService = createEntitlementService({
        prisma: db.prisma,
        logger,
        adminTelegramUserIds: [ADMIN_TG_ID],
      });
      await entitlementService.ensureDefaultCreditPackages();
      originalConfig = await entitlementService.getBillingConfig();

      calculatorService = createCreditPurchaseCalculatorService({ entitlementService });

      const adminAuthService = createAdminAuthService({
        adminPassword: ADMIN_PASSWORD,
        prisma: db.prisma,
        logger,
      });
      const auth = await adminAuthService.authenticate({
        telegramUserId: ADMIN_TG_ID,
        chatType: 'private',
        password: ADMIN_PASSWORD,
      });
      if (!auth.ok) {
        throw new Error(`Expected admin auth ok: ${auth.reason}`);
      }
      adminActor = {
        telegramUserId: ADMIN_TG_ID,
        chatType: 'private',
        sessionId: auth.session.sessionId,
      };
      adminService = createAdminService({
        prisma: db.prisma,
        entitlementService,
        adminAuthService,
        logger,
      });
    }, 60_000);

    afterAll(async () => {
      try {
        await entitlementService.updateBillingConfig({
          adminActorId: ADMIN_TG_ID,
          lifetimePriceCents: originalConfig.lifetimePriceCents,
          lifetimeBonusCredits: originalConfig.lifetimeBonusCredits,
          creditsPerUsd: originalConfig.creditsPerUsd,
          maxCreditPurchaseCents: originalConfig.maxCreditPurchaseCents ?? null,
        });
        await db.prisma.adminAuditLog.deleteMany({
          where: { adminTelegramUserId: ADMIN_TG_ID },
        });
      } finally {
        await db.disconnect();
      }
    }, 60_000);

    it('supports setting/clearing optional maxCreditPurchaseCents via admin config, enforces DB CHECK >= min, and quotes custom vs preset vs lifetime cleanly without creating invoices', async () => {
      // 1. Default has no maximum (null) -> $500 custom credit purchase = 50,000 credits, lifetime = $500 / 2,000 complimentary
      expect((await entitlementService.getBillingConfig()).maxCreditPurchaseCents).toBeNull();
      const credit500 = await calculatorService.quoteCustomCreditPurchase({ rawAmount: '500' });
      expect(credit500.ok).toBe(true);
      if (credit500.ok) {
        expect(credit500.credits).toBe(50_000);
        expect(credit500.activatesLifetimeAccess).toBe(false);
        expect(credit500.purchaseType).toBe(InvoiceType.CREDIT_PURCHASE);
      }

      const lifetime500 = await calculatorService.quoteLifetimePurchase();
      expect(lifetime500.amountCents).toBe(50_000);
      expect(lifetime500.complimentaryCredits).toBe(2_000);
      expect(lifetime500.activatesLifetimeAccess).toBe(true);
      expect(lifetime500.purchaseType).toBe(InvoiceType.LIFETIME_PURCHASE);

      // 2. Password-authenticated admin sets optional max to $150 (15,000 cents) -> audited via BILLING_CONFIG_UPDATED
      const setMax = await adminService.updateMaxCreditPurchaseAmount(adminActor, {
        maxCreditPurchaseCents: 15_000,
        reason: 'Phase 2 temporary anti-fraud cap verification',
      });
      expect(setMax.after.maxCreditPurchaseCents).toBe(15_000);

      const allowed150 = await calculatorService.quoteCustomCreditPurchase({ rawAmount: '150' });
      expect(allowed150.ok).toBe(true);
      if (allowed150.ok) {
        expect(allowed150.credits).toBe(15_000);
      }

      const blocked15001 = await calculatorService.quoteCustomCreditPurchase({
        rawAmount: '150.01',
      });
      expect(blocked15001.ok).toBe(false);
      if (!blocked15001.ok) {
        expect(blocked15001.code).toBe('EXCEEDS_MAXIMUM_AMOUNT');
      }

      // 3. Reject setting max below $10 minimum in BOTH service AND PostgreSQL CHECK constraint!
      await expect(
        adminService.updateMaxCreditPurchaseAmount(adminActor, {
          maxCreditPurchaseCents: 500,
          reason: 'Invalid sub-minimum cap',
        }),
      ).rejects.toThrow(/at least 1000 cents/);

      await expect(
        db.prisma.$executeRaw`
          UPDATE billing_config SET max_credit_purchase_cents = 500 WHERE id = 'default'
        `,
      ).rejects.toThrow(/billing_config_max_ge_min_credit_purchase/);

      // 4. Clearing optional max back to null restores no maximum
      const cleared = await adminService.updateMaxCreditPurchaseAmount(adminActor, {
        maxCreditPurchaseCents: null,
        reason: 'Restore unlimited custom credit purchases',
      });
      expect(cleared.after.maxCreditPurchaseCents).toBeNull();

      const allowed500Again = await calculatorService.quoteCustomCreditPurchase({
        rawAmount: '500',
      });
      expect(allowed500Again.ok).toBe(true);

      // Verify BILLING_CONFIG_UPDATED audit trail entries exist
      const audits = await db.prisma.adminAuditLog.findMany({
        where: {
          adminTelegramUserId: ADMIN_TG_ID,
          action: AdminAuditAction.BILLING_CONFIG_UPDATED,
        },
      });
      expect(audits).toHaveLength(2);
    }, 60_000);
  },
);
