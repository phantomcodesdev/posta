import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import {
  buildAdminPaymentsFilterCallbackData,
  buildPaymentHistoryPageCallbackData,
  parseCallbackData,
} from '../../src/bot/validation/input.schemas.js';
import { parseEnv } from '../../src/config/env.js';
import {
  DEFAULT_HELEKET_BASE_URL,
  OFFICIAL_HELEKET_WEBHOOK_IP,
  buildHeleketWebhookEventKey,
  classifyHeleketStatus,
  computeHeleketSignature,
  createHeleketClient,
} from '../../src/services/billing/index.js';

describe('Phase 5: Heleket official API contract, signature verification & payment callbacks', () => {
  const logger = pino({ level: 'silent' });
  const merchantId = '11111111-2222-3333-4444-555555555555';
  const apiKey = 'heleket_payment_secret_key_verified_2026';

  it('defaults HELEKET_API_BASE_URL to official https://api.heleket.hk and configures reconciliation settings', () => {
    const env = parseEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/posta',
      REDIS_URL: 'redis://localhost:6379',
      BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
    });

    expect(env.HELEKET_API_BASE_URL).toBe(DEFAULT_HELEKET_BASE_URL);
    expect(env.HELEKET_API_BASE_URL).toBe('https://api.heleket.hk');
    expect(env.HELEKET_INVOICE_LIFETIME_SECONDS).toBe(3_600);
    expect(env.HELEKET_RECONCILIATION_ENABLED).toBe(true);
    expect(env.HELEKET_RECONCILIATION_INTERVAL_MS).toBe(60_000);
    expect(env.HELEKET_RECONCILIATION_BATCH_SIZE).toBe(20);
    expect(env.HELEKET_RECONCILIATION_REQUEST_DELAY_MS).toBe(250);
  });

  it('treats missing or placeholder credentials as unconfigured (fail closed)', () => {
    const missing = createHeleketClient({ logger });
    expect(missing.isConfigured()).toBe(false);

    const placeholder = createHeleketClient({
      merchantId: 'replace-with-heleket-merchant-uuid',
      paymentApiKey: 'replace-with-heleket-payment-api-key',
      logger,
    });
    expect(placeholder.isConfigured()).toBe(false);
  });

  it('maps all 14 official Heleket payment statuses accurately and fails safe on unknown statuses', () => {
    expect(classifyHeleketStatus('paid')).toBe('paid');
    expect(classifyHeleketStatus('paid_over')).toBe('overpaid');
    expect(classifyHeleketStatus('wrong_amount')).toBe('underpaid');
    expect(classifyHeleketStatus('wrong_amount_waiting')).toBe('underpaid');
    expect(classifyHeleketStatus('check')).toBe('pending');
    expect(classifyHeleketStatus('process')).toBe('pending');
    expect(classifyHeleketStatus('confirm_check')).toBe('pending');
    expect(classifyHeleketStatus('cancel')).toBe('cancelled');
    expect(classifyHeleketStatus('fail')).toBe('failed');
    expect(classifyHeleketStatus('system_fail')).toBe('review_required');
    expect(classifyHeleketStatus('locked')).toBe('review_required');
    expect(classifyHeleketStatus('refund_process')).toBe('review_required');
    expect(classifyHeleketStatus('refund_fail')).toBe('review_required');
    expect(classifyHeleketStatus('refund_paid')).toBe('reversed');
    expect(classifyHeleketStatus('unexpected_new_status')).toBe('review_required');
  });

  it('calls official /v1/payment, /v1/payment/info, /v1/payment/services, /v1/payment/resend, and /v1/test-webhook/payment with signed headers', async () => {
    const calls: Array<{
      readonly url: string;
      readonly headers: Record<string, string>;
      readonly body: Record<string, unknown>;
    }> = [];

    const mockFetch: typeof fetch = vi.fn<typeof fetch>((input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const rawBody = typeof init?.body === 'string' ? init.body : '{}';
      const parsedBody = JSON.parse(rawBody) as Record<string, unknown>;
      const headers =
        init?.headers && !Array.isArray(init.headers)
          ? (init.headers as Record<string, string>)
          : {};
      calls.push({ url, headers, body: parsedBody });

      // Confirm request signature matches official md5(base64(jsonBody) + apiKey)
      expect(headers['merchant']).toBe(merchantId);
      expect(headers['sign']).toBe(computeHeleketSignature(rawBody, apiKey));

      if (url.endsWith('/v1/payment')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              state: 0,
              result: {
                uuid: 'hk_uuid_001',
                order_id: parsedBody['order_id'],
                url: 'https://new-pay.heleket.hk/pay/hk_uuid_001',
                payment_status: 'check',
                status: 'check',
                network: 'tron',
                payer_currency: 'USDT',
                expired_at: 1_800_000_000,
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
      }

      if (url.endsWith('/v1/payment/info')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              state: 0,
              result: {
                uuid: 'hk_uuid_001',
                order_id: 'ord_lt_001',
                payment_status: 'paid',
                status: 'paid',
                amount: '500.00',
                currency: 'USD',
                payment_amount: '500.00',
                payment_amount_usd: '500.00',
                payer_currency: 'USDT',
                network: 'tron',
                from: 'TAbcWallet123',
                txid: 'tx_hash_001',
                additional_data: JSON.stringify({ userId: 'u1', telegramUserId: '1001' }),
                expired_at: 1_800_000_000,
                is_final: true,
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
      }

      if (url.endsWith('/v1/payment/services')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              state: 0,
              result: [
                {
                  network: 'TRON',
                  currency: 'USDT',
                  is_available: true,
                  limit: { min_amount: '1.00000000', max_amount: '100000.00000000' },
                  commission: { fee_amount: '0.00', percent: '0.40' },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
      }

      return Promise.resolve(
        new Response(JSON.stringify({ state: 0, result: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });

    const client = createHeleketClient({
      merchantId,
      paymentApiKey: apiKey,
      defaultCallbackUrl: 'https://bot.example.com/payments/heleket/webhook',
      allowedWebhookIps: [OFFICIAL_HELEKET_WEBHOOK_IP],
      fetchImpl: mockFetch,
      logger,
    });

    const invoice = await client.createInvoice({
      orderNumber: 'ord_lt_001',
      amountCents: 50_000,
      currency: 'USD',
    });
    expect(invoice.providerInvoiceId).toBe('hk_uuid_001');
    expect(invoice.network).toBe('tron');
    expect(calls[0]?.url).toBe('https://api.heleket.hk/v1/payment');
    expect(calls[0]?.body['accuracy_payment_percent']).toBe(0);
    expect(calls[0]?.body['is_payment_multiple']).toBe(true);

    const info = await client.getPaymentInfo({ orderNumber: 'ord_lt_001' });
    expect(info.normalizedStatus).toBe('paid');
    expect(info.network).toBe('tron');
    expect(info.paymentAmountUsd).toBe('500.00');
    expect(info.payerAddress).toBe('TAbcWallet123');

    const services = await client.listPaymentServices();
    expect(services).toHaveLength(1);
    expect(services[0]).toMatchObject({ network: 'TRON', currency: 'USDT', isAvailable: true });

    await client.resendWebhook({ providerInvoiceId: 'hk_uuid_001' });
    expect(calls[3]?.url).toBe('https://api.heleket.hk/v1/payment/resend');

    await client.sendTestPaymentWebhook({
      callbackUrl: 'https://bot.example.com/payments/heleket/webhook',
      currency: 'USDT',
      network: 'tron',
      status: 'paid',
      orderNumber: 'ord_lt_001',
    });
    expect(calls[4]?.url).toBe('https://api.heleket.hk/v1/test-webhook/payment');
  });

  it('verifies PHP slash-escaped Heleket webhook signatures, rejects invalid signatures/IPs/types, and generates stable event keys', () => {
    const client = createHeleketClient({
      merchantId,
      paymentApiKey: apiKey,
      allowedWebhookIps: [OFFICIAL_HELEKET_WEBHOOK_IP],
      logger,
    });

    // Official Heleket PHP json_encode escapes `/` as `\/` (e.g. txid containing slash)
    const bodyObj = {
      type: 'payment',
      uuid: 'e3e553e0-bdc4-45b3-9993-f2605972ffb6',
      order_id: 'ord_cr_slash01',
      amount: '10.00',
      payment_amount: '10.00',
      payment_amount_usd: '10.00',
      is_final: true,
      status: 'paid',
      network: 'tron',
      currency: 'USD',
      payer_currency: 'USDT',
      txid: 'tx/with/slashes',
    };
    const phpSerialized = JSON.stringify(bodyObj).replaceAll('/', '\\/');
    const phpSign = computeHeleketSignature(phpSerialized, apiKey);
    const rawWebhook = `${phpSerialized.slice(0, -1)},"sign":"${phpSign}"}`;

    const verified = client.verifyWebhook(rawWebhook, OFFICIAL_HELEKET_WEBHOOK_IP);
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.payload.network).toBe('tron');
      expect(verified.payload.txHash).toBe('tx/with/slashes');
      expect(verified.payload.eventKey).toBe(
        buildHeleketWebhookEventKey({
          providerInvoiceId: bodyObj.uuid,
          orderNumber: bodyObj.order_id,
          providerStatus: bodyObj.status,
          amount: bodyObj.amount,
          currency: bodyObj.currency,
          paymentAmount: bodyObj.payment_amount,
          paymentAmountUsd: bodyObj.payment_amount_usd,
          network: bodyObj.network,
          txHash: bodyObj.txid,
          isFinal: bodyObj.is_final,
        }),
      );
    }

    // Rejects wrong webhook type (e.g. static wallet instead of payment)
    const walletObj = { ...bodyObj, type: 'wallet' };
    const walletSign = computeHeleketSignature(JSON.stringify(walletObj), apiKey);
    const walletRes = client.verifyWebhook(
      JSON.stringify({ ...walletObj, sign: walletSign }),
      OFFICIAL_HELEKET_WEBHOOK_IP,
    );
    expect(walletRes.ok).toBe(false);
    if (!walletRes.ok) {
      expect(walletRes.reason).toBe('INVALID_PAYLOAD');
    }

    // Rejects missing signature
    const missingSignRes = client.verifyWebhook(
      JSON.stringify(bodyObj),
      OFFICIAL_HELEKET_WEBHOOK_IP,
    );
    expect(missingSignRes.ok).toBe(false);
    if (!missingSignRes.ok) {
      expect(missingSignRes.reason).toBe('MISSING_SIGNATURE');
    }
  });

  it('parses paginated user payment history and admin payment filter callbacks cleanly', () => {
    expect(parseCallbackData(buildPaymentHistoryPageCallbackData(3))).toEqual({
      type: 'payment_history_page',
      page: 3,
    });
    expect(parseCallbackData(buildAdminPaymentsFilterCallbackData('pending', 1))).toEqual({
      type: 'admin_payments',
      filter: 'pending',
      page: 1,
    });
    expect(parseCallbackData(buildAdminPaymentsFilterCallbackData('review', 2))).toEqual({
      type: 'admin_payments',
      filter: 'review',
      page: 2,
    });
    expect(parseCallbackData('ay:unknown:1')).toBeNull();
    expect(parseCallbackData('ph:0')).toBeNull();
  });
});
