import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { Telegraf, Telegram } from 'telegraf';
import type { InlineKeyboardMarkup, Update, UserFromGetMe } from 'telegraf/types';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createBotService, type BotContext } from '../../src/bot/index.js';
import { createInMemorySessionStore } from '../../src/bot/session/session.store.js';
import {
  buildInvoiceDetailCallbackData,
  buildMenuCallbackData,
} from '../../src/bot/validation/input.schemas.js';
import { loadEnv, parseEnv } from '../../src/config/env.js';
import { createDatabaseClient, type DatabaseClient } from '../../src/database/prisma.js';
import { InvoiceType, PaymentOrderStatus } from '../../src/generated/prisma/client.js';
import { createRepositories } from '../../src/repositories/index.js';
import {
  OFFICIAL_HELEKET_WEBHOOK_IP,
  computeHeleketSignature,
  createAccessControlService,
  createBillingService,
  createCreditPurchaseCalculatorService,
  createEntitlementService,
  createHeleketClient,
  type BillingService,
  type EntitlementService,
} from '../../src/services/billing/index.js';
import { createUserService } from '../../src/services/user/user.service.js';
import { clearRuntimeSecrets } from '../../src/utils/redact.js';

const env = loadEnv();
const runId = randomUUID().slice(0, 8);
const TEST_MERCHANT_ID = '44444444-5555-4666-8777-888888888888';
const TEST_API_KEY = `phase4_neon_heleket_secret_${runId}`;

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 888_404,
  is_bot: true,
  first_name: 'PostaNeonBot',
  username: 'posta_phase4_neon_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

let seq = 800_000;

function resolveRequestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function makeCommandUpdate(telegramUserId: number, command: string): Update {
  seq += 1;
  const token = command.split(/\s+/)[0] ?? command;
  return {
    update_id: seq,
    message: {
      message_id: seq,
      date: Math.floor(Date.now() / 1000),
      chat: { id: telegramUserId, type: 'private', first_name: 'NeonUser' },
      from: { id: telegramUserId, is_bot: false, first_name: 'NeonUser' },
      text: command,
      entities: [{ offset: 0, length: token.length, type: 'bot_command' }],
    },
  };
}

function makeTextUpdate(telegramUserId: number, text: string): Update {
  seq += 1;
  return {
    update_id: seq,
    message: {
      message_id: seq,
      date: Math.floor(Date.now() / 1000),
      chat: { id: telegramUserId, type: 'private', first_name: 'NeonUser' },
      from: { id: telegramUserId, is_bot: false, first_name: 'NeonUser' },
      text,
    },
  };
}

function makeCallbackUpdate(
  telegramUserId: number,
  data: string,
  options?: { readonly messageId?: number },
): Update {
  seq += 1;
  return {
    update_id: seq,
    callback_query: {
      id: `cb_p4n_${seq}`,
      from: { id: telegramUserId, is_bot: false, first_name: 'NeonUser' },
      chat_instance: `ci_${telegramUserId}`,
      data,
      message: {
        message_id: options?.messageId ?? seq,
        date: Math.floor(Date.now() / 1000),
        chat: { id: telegramUserId, type: 'private', first_name: 'NeonUser' },
        text: 'menu',
      },
    },
  };
}

function extractButtons(
  markup?: InlineKeyboardMarkup,
): Array<{ text: string; data?: string; url?: string }> {
  if (!markup) return [];
  return markup.inline_keyboard.flat().map((btn) => {
    if ('url' in btn) return { text: btn.text, url: btn.url };
    if ('callback_data' in btn) return { text: btn.text, data: btn.callback_data };
    return { text: btn.text };
  });
}

describe.skipIf(!env.DATABASE_URL)(
  'Phase 4: Telegram Invoice & Custom Credit Purchase Flow (Live Neon PostgreSQL)',
  () => {
    let db: DatabaseClient;
    let entitlementService: EntitlementService;
    let billingService: BillingService;
    let repos: ReturnType<typeof createRepositories>;
    let accessControlService: ReturnType<typeof createAccessControlService>;
    const logger = pino({ level: 'silent' });
    const createdTgIds: string[] = [];
    let invoiceSeq = 1;

    const signWebhook = (payload: Record<string, unknown>): string => {
      const phpJson = JSON.stringify(payload).replaceAll('/', '\\/');
      const sign = computeHeleketSignature(phpJson, TEST_API_KEY);
      return `${phpJson.slice(0, -1)},"sign":"${sign}"}`;
    };

    beforeAll(async () => {
      db = createDatabaseClient(env.DATABASE_URL, logger);
      await db.ping();

      repos = createRepositories(db.prisma);
      entitlementService = createEntitlementService({ prisma: db.prisma, logger });
      await entitlementService.ensureDefaultCreditPackages();
      accessControlService = createAccessControlService({ entitlementService, logger });
      const calculator = createCreditPurchaseCalculatorService({ entitlementService });

      const heleketClient = createHeleketClient({
        merchantId: TEST_MERCHANT_ID,
        paymentApiKey: TEST_API_KEY,
        defaultCallbackUrl: 'https://bot.example.com/payments/heleket/webhook',
        allowedWebhookIps: [OFFICIAL_HELEKET_WEBHOOK_IP],
        logger,
        fetchImpl: async (input, init) => {
          const url = resolveRequestUrl(input);
          const rawBody = typeof init?.body === 'string' ? init.body : '{}';
          const body = JSON.parse(rawBody) as Record<string, unknown>;
          // Tiny delay so concurrent double-click tests overlap genuinely in-flight.
          await new Promise((resolve) => setTimeout(resolve, 40));
          if (url.endsWith('/v1/payment')) {
            const uuid = `hk_p4n_${runId}_${invoiceSeq++}`;
            return new Response(
              JSON.stringify({
                state: 0,
                result: {
                  uuid,
                  order_id: String(body['order_id']),
                  amount: String(body['amount']),
                  currency: String(body['currency']),
                  payment_status: 'check',
                  url: `https://pay.heleket.com/pay/${uuid}`,
                  expired_at: Math.floor(Date.now() / 1000) + 3600,
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(JSON.stringify({ state: 0, result: [] }), { status: 200 });
        },
      });

      billingService = createBillingService({
        prisma: db.prisma,
        entitlementService,
        heleketClient,
        creditPurchaseCalculatorService: calculator,
        logger,
      });
    }, 60_000);

    afterAll(async () => {
      try {
        if (createdTgIds.length > 0) {
          const users = await db.prisma.user.findMany({
            where: { telegramUserId: { in: createdTgIds } },
            select: { id: true },
          });
          const userIds = users.map((u) => u.id);
          if (userIds.length > 0) {
            const orders = await db.prisma.paymentOrder.findMany({
              where: { userId: { in: userIds } },
              select: { id: true },
            });
            if (orders.length > 0) {
              await db.prisma.paymentWebhookEvent.deleteMany({
                where: { paymentOrderId: { in: orders.map((o) => o.id) } },
              });
            }
            await db.prisma.user.deleteMany({ where: { id: { in: userIds } } });
          }
        }
      } finally {
        clearRuntimeSecrets();
        await db.disconnect();
      }
    }, 60_000);

    it('runs full Telegram lifetime -> custom credit ($25.50 -> 2,550 credits) -> My Invoices -> completed-only Payment History -> cross-user isolation on Neon PostgreSQL', async () => {
      const testEnv = parseEnv({
        NODE_ENV: 'test',
        DATABASE_URL: env.DATABASE_URL,
        REDIS_URL: 'redis://localhost:6379',
        BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
      });
      const sentMessages: Array<{
        readonly chatId: number;
        readonly text: string;
        readonly replyMarkup?: InlineKeyboardMarkup;
      }> = [];
      const bot = new Telegraf<BotContext>(testEnv.BOT_TOKEN);
      vi.spyOn(bot.telegram, 'getMe').mockResolvedValue(MOCK_BOT_INFO);
      vi.spyOn(bot.telegram, 'deleteWebhook').mockResolvedValue(true);
      vi.spyOn(Telegram.prototype, 'callApi').mockImplementation(((
        method: string,
        payload: Record<string, unknown>,
        extra?: { signal?: AbortSignal },
      ) => {
        if (method === 'getUpdates') {
          return new Promise<Update[]>((resolve) => {
            if (extra?.signal?.aborted) {
              resolve([]);
              return;
            }
            extra?.signal?.addEventListener(
              'abort',
              () => {
                resolve([]);
              },
              { once: true },
            );
          });
        }
        if (method === 'sendMessage') {
          const markup = payload['reply_markup'] as InlineKeyboardMarkup | undefined;
          sentMessages.push({
            chatId: Number(payload['chat_id']),
            text: String(payload['text']),
            ...(markup ? { replyMarkup: markup } : {}),
          });
          return Promise.resolve({
            message_id: sentMessages.length,
            date: Math.floor(Date.now() / 1000),
            chat: { id: Number(payload['chat_id']), type: 'private' },
            text: String(payload['text']),
          });
        }
        return Promise.resolve(true);
      }) as typeof Telegram.prototype.callApi);

      const botService = createBotService({
        env: testEnv,
        logger,
        userService: createUserService(repos.users),
        entitlementService,
        accessControlService,
        billingService,
        sessionStore: createInMemorySessionStore(),
        botInstance: bot,
      });
      await botService.start();

      try {
        const user1Tg = Number(`84${Math.floor(10_000_000 + Math.random() * 89_999_999)}`);
        const user2Tg = Number(`85${Math.floor(10_000_000 + Math.random() * 89_999_999)}`);
        createdTgIds.push(String(user1Tg), String(user2Tg));

        // 1. New user starts bot -> mandatory $500 payment gate; custom credits blocked
        await bot.handleUpdate(makeCommandUpdate(user1Tg, '/start'));
        expect(sentMessages.at(-1)?.text).toContain('you must purchase lifetime access for $500');

        await bot.handleUpdate(
          makeCallbackUpdate(user1Tg, buildMenuCallbackData('buy_custom_credits')),
        );
        expect(sentMessages.at(-1)?.text).toContain('you must purchase lifetime access for $500');

        // 2. User 1 initiates $500 lifetime invoice via Telegram
        await bot.handleUpdate(makeCallbackUpdate(user1Tg, buildMenuCallbackData('buy_lifetime')));
        expect(sentMessages.at(-1)?.text).toContain('https://pay.heleket.com/pay/hk_p4n_');

        const user1 = await db.prisma.user.findUniqueOrThrow({
          where: { telegramUserId: String(user1Tg) },
        });
        const ltOrder = await db.prisma.paymentOrder.findFirstOrThrow({
          where: { userId: user1.id, invoiceType: InvoiceType.LIFETIME_PURCHASE },
        });

        // While pending: visible in My Invoices with Pay with Heleket link, NOT in Payment History!
        await bot.handleUpdate(makeCommandUpdate(user1Tg, '/invoices'));
        expect(sentMessages.at(-1)?.text).toContain(ltOrder.orderNumber);
        expect(sentMessages.at(-1)?.text).toContain('Status: Pending');

        await bot.handleUpdate(makeCommandUpdate(user1Tg, '/payments'));
        expect(sentMessages.at(-1)?.text).toContain('no completed payments yet');
        expect(sentMessages.at(-1)?.text).not.toContain(ltOrder.orderNumber);

        // 3. Verified Heleket webhook settles lifetime -> +2,000 complimentary credits
        const ltSettlement = await billingService.processVerifiedHeleketWebhook(
          signWebhook({
            type: 'payment',
            uuid: ltOrder.providerInvoiceId,
            order_id: ltOrder.orderNumber,
            status: 'paid',
            amount: '500.00',
            currency: 'USD',
            payment_amount: '500.00',
            payment_amount_usd: '500.00',
            payer_currency: 'USDT',
            network: 'tron',
            txid: `tx_lt_p4_${runId}`,
            additional_data: JSON.stringify({
              userId: user1.id,
              telegramUserId: user1.telegramUserId,
              kind: 'LIFETIME_ACCESS',
              invoiceType: InvoiceType.LIFETIME_PURCHASE,
            }),
            is_final: true,
          }),
          { sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP },
        );
        expect(ltSettlement.status).toBe('settled');

        // 4. Custom credit purchase via Telegram: invalid amount rejected (0 new rows), valid "25.50" quoted (still 0 new rows)
        await bot.handleUpdate(
          makeCallbackUpdate(user1Tg, buildMenuCallbackData('buy_custom_credits')),
        );
        await bot.handleUpdate(makeTextUpdate(user1Tg, '5'));
        expect(sentMessages.at(-1)?.text).toContain('Invalid Purchase Amount');

        await bot.handleUpdate(makeTextUpdate(user1Tg, '25.50'));
        const confirmMsg = sentMessages.at(-1);
        expect(confirmMsg?.text).toContain('Amount: US$25.50');
        expect(confirmMsg?.text).toContain('Credits to Receive: 2,550');

        const ordersBeforeConfirm = await db.prisma.paymentOrder.count({
          where: { userId: user1.id },
        });
        expect(ordersBeforeConfirm).toBe(1);

        const confirmData = extractButtons(confirmMsg?.replyMarkup).find(
          (b) => b.text === 'Confirm Purchase',
        )?.data;
        expect(confirmData).toBeDefined();

        // 5. Concurrent double-tap on Confirm Purchase -> EXACTLY ONE new PaymentOrder in Neon!
        await Promise.all([
          bot.handleUpdate(makeCallbackUpdate(user1Tg, confirmData ?? '', { messageId: 1234 })),
          bot.handleUpdate(makeCallbackUpdate(user1Tg, confirmData ?? '', { messageId: 1234 })),
        ]);

        const customOrders = await db.prisma.paymentOrder.findMany({
          where: { userId: user1.id, invoiceType: InvoiceType.CREDIT_PURCHASE },
        });
        expect(customOrders).toHaveLength(1);
        const customOrder = customOrders[0];
        if (!customOrder) throw new Error('Expected custom order');
        expect(customOrder.amountCents).toBe(2_550);
        expect(customOrder.creditsToGrant).toBe(2_550);
        expect(customOrder.creditPackageId).toBeNull();

        // Verify the actual Telegram message contains the real DB orderNumber and payment URL
        const createdMsg = sentMessages.find((m) => m.text.includes(customOrder.orderNumber));
        expect(createdMsg?.text).toContain('Your invoice has been created successfully.');
        expect(createdMsg?.text).toContain(`Invoice ID: ${customOrder.orderNumber}`);
        expect(createdMsg?.text).toContain('Amount: US$25.50');
        expect(createdMsg?.text).toContain('Credits: 2,550');
        expect(createdMsg?.text).toContain('Status: Pending');
        expect(
          extractButtons(createdMsg?.replyMarkup).some(
            (b) => b.text === 'Pay with Heleket' && b.url === customOrder.paymentUrl,
          ),
        ).toBe(true);

        // 6. Settle custom order via verified Heleket webhook -> +2,550 credits (total 4,550)
        const crSettlement = await billingService.processVerifiedHeleketWebhook(
          signWebhook({
            type: 'payment',
            uuid: customOrder.providerInvoiceId,
            order_id: customOrder.orderNumber,
            status: 'paid',
            amount: '25.50',
            currency: 'USD',
            payment_amount: '25.50',
            payment_amount_usd: '25.50',
            payer_currency: 'USDC',
            network: 'polygon',
            txid: `tx_cr_p4_${runId}`,
            additional_data: JSON.stringify({
              userId: user1.id,
              telegramUserId: user1.telegramUserId,
              kind: 'CREDIT_PACK',
              invoiceType: InvoiceType.CREDIT_PURCHASE,
              mode: 'custom',
            }),
            is_final: true,
          }),
          { sourceIp: OFFICIAL_HELEKET_WEBHOOK_IP },
        );
        expect(crSettlement.status).toBe('settled');
        const finalSnap = await entitlementService.getAccountEntitlement(user1.id);
        expect(finalSnap.creditBalance).toBe(4_550);
        expect(finalSnap.purchasedCreditBalance).toBe(2_550);

        // 7. Create a second unpaid expired invoice in Neon -> appears in My Invoices (as Expired, NO pay link), excluded from Payment History!
        const expInit = await billingService.initiateCustomCreditPurchase(user1.id, {
          rawAmount: '10',
        });
        expect(expInit.ok).toBe(true);
        if (!expInit.ok) return;
        await db.prisma.paymentOrder.update({
          where: { id: expInit.order.id },
          data: { status: PaymentOrderStatus.EXPIRED, expiredAt: new Date() },
        });

        await bot.handleUpdate(makeCommandUpdate(user1Tg, '/payments'));
        const payHistoryMsg = sentMessages.at(-1);
        expect(payHistoryMsg?.text).toContain(ltOrder.orderNumber);
        expect(payHistoryMsg?.text).toContain(customOrder.orderNumber);
        expect(payHistoryMsg?.text).toContain('US$500.00');
        expect(payHistoryMsg?.text).toContain('US$25.50');
        expect(payHistoryMsg?.text).not.toContain(expInit.order.orderNumber);

        await bot.handleUpdate(
          makeCallbackUpdate(user1Tg, buildInvoiceDetailCallbackData(expInit.order.id)),
        );
        const expDetailMsg = sentMessages.at(-1);
        expect(expDetailMsg?.text).toContain('Status: Expired');
        expect(extractButtons(expDetailMsg?.replyMarkup).some((b) => b.url !== undefined)).toBe(
          false,
        );

        // 8. Cross-user isolation on Neon: User 2 cannot inspect User 1's invoice via forged callback!
        await bot.handleUpdate(makeCommandUpdate(user2Tg, '/start'));
        await bot.handleUpdate(
          makeCallbackUpdate(user2Tg, buildInvoiceDetailCallbackData(customOrder.id)),
        );
        expect(sentMessages.at(-1)?.text).toContain('was not found in your account');
        expect(sentMessages.at(-1)?.text).not.toContain(customOrder.orderNumber);
      } finally {
        await botService.stop();
      }
    }, 90_000);
  },
);
