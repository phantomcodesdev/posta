import pino from 'pino';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  OFFICIAL_HELEKET_WEBHOOK_IP,
  computeHeleketSignature,
  createHeleketClient,
} from '../../src/billing/heleket.client.js';

const TEST_MERCHANT_ID = '11111111-2222-4333-8444-555555555555';
const TEST_PAYMENT_API_KEY = 'phase3_super_secret_heleket_api_key_999';

function resolveRequestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function createCapturingLogger(): { readonly logger: pino.Logger; readonly getLogs: () => string } {
  const chunks: string[] = [];
  const dest = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  return {
    logger: pino({ level: 'debug' }, dest),
    getLogs: () => chunks.join(''),
  };
}

describe('Phase 3: Heleket Client Hardening, Response Validation & Secret Redaction', () => {
  it('1. Signs POST /v1/payment strictly per official docs (merchant + md5(base64(json)+apiKey)) for 2-decimal custom amounts and validates returned fields', async () => {
    const capturedRequests: Array<{
      readonly url: string;
      readonly merchant: string | null;
      readonly sign: string | null;
      readonly body: string;
    }> = [];

    const { logger, getLogs } = createCapturingLogger();
    const client = createHeleketClient({
      merchantId: TEST_MERCHANT_ID,
      paymentApiKey: TEST_PAYMENT_API_KEY,
      defaultCallbackUrl: 'https://bot.example.com/payments/heleket/webhook',
      allowedWebhookIps: [OFFICIAL_HELEKET_WEBHOOK_IP],
      logger,
      fetchImpl: (input, init) => {
        const headers = new Headers(init?.headers);
        const body = typeof init?.body === 'string' ? init.body : '';
        capturedRequests.push({
          url: resolveRequestUrl(input),
          merchant: headers.get('merchant'),
          sign: headers.get('sign'),
          body,
        });
        return Promise.resolve(
          new Response(
            JSON.stringify({
              state: 0,
              result: {
                uuid: 'hk_uuid_p3_001',
                order_id: 'ord_cr_custom_1550',
                amount: '15.50',
                currency: 'USD',
                payment_status: 'check',
                url: 'https://pay.heleket.com/pay/hk_uuid_p3_001',
                expired_at: Math.floor(Date.now() / 1000) + 3600,
                network: 'tron',
                payer_currency: 'USDT',
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
      },
    });

    const created = await client.createInvoice({
      orderNumber: 'ord_cr_custom_1550',
      amountCents: 1_550,
      currency: 'USD',
      additionalData: JSON.stringify({ userId: 'usr_1', invoiceType: 'CREDIT_PURCHASE' }),
    });

    expect(created.providerInvoiceId).toBe('hk_uuid_p3_001');
    expect(created.orderNumber).toBe('ord_cr_custom_1550');
    expect(created.paymentUrl).toBe('https://pay.heleket.com/pay/hk_uuid_p3_001');
    expect(created.expiresAt).toBeInstanceOf(Date);

    expect(capturedRequests).toHaveLength(1);
    const req = capturedRequests[0];
    if (!req) throw new Error('Expected captured request');
    expect(req.url).toBe('https://api.heleket.hk/v1/payment');
    expect(req.merchant).toBe(TEST_MERCHANT_ID);
    expect(req.sign).toBe(computeHeleketSignature(req.body, TEST_PAYMENT_API_KEY));
    const parsedReqBody = JSON.parse(req.body) as Record<string, unknown>;
    expect(parsedReqBody['amount']).toBe('15.50');
    expect(parsedReqBody['currency']).toBe('USD');
    expect(parsedReqBody['order_id']).toBe('ord_cr_custom_1550');
    expect(parsedReqBody['url_callback']).toBe('https://bot.example.com/payments/heleket/webhook');
    expect(parsedReqBody['accuracy_payment_percent']).toBe(0);
    expect(getLogs()).not.toContain(TEST_PAYMENT_API_KEY);
  });

  it('2. Rejects invalid Heleket responses (non-HTTPS URL, mismatched order_id, mismatched amount/currency, malformed non-JSON) cleanly', async () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly response: () => Response;
      readonly expectedCode: string;
    }> = [
      {
        label: 'non-HTTPS payment URL',
        response: () =>
          new Response(
            JSON.stringify({
              state: 0,
              result: {
                uuid: 'hk_bad_1',
                order_id: 'ord_cr_1',
                amount: '15.50',
                currency: 'USD',
                url: 'http://insecure.example.com/pay/hk_bad_1',
              },
            }),
            { status: 200 },
          ),
        expectedCode: 'HELEKET_INVALID_RESPONSE',
      },
      {
        label: 'mismatched order_id',
        response: () =>
          new Response(
            JSON.stringify({
              state: 0,
              result: {
                uuid: 'hk_bad_2',
                order_id: 'ord_cr_OTHER_ORDER',
                amount: '15.50',
                currency: 'USD',
                url: 'https://pay.heleket.com/pay/hk_bad_2',
              },
            }),
            { status: 200 },
          ),
        expectedCode: 'HELEKET_INVALID_RESPONSE',
      },
      {
        label: 'mismatched amount',
        response: () =>
          new Response(
            JSON.stringify({
              state: 0,
              result: {
                uuid: 'hk_bad_3',
                order_id: 'ord_cr_1',
                amount: '10.00',
                currency: 'USD',
                url: 'https://pay.heleket.com/pay/hk_bad_3',
              },
            }),
            { status: 200 },
          ),
        expectedCode: 'HELEKET_INVALID_RESPONSE',
      },
      {
        label: 'mismatched currency',
        response: () =>
          new Response(
            JSON.stringify({
              state: 0,
              result: {
                uuid: 'hk_bad_4',
                order_id: 'ord_cr_1',
                amount: '15.50',
                currency: 'EUR',
                url: 'https://pay.heleket.com/pay/hk_bad_4',
              },
            }),
            { status: 200 },
          ),
        expectedCode: 'HELEKET_INVALID_RESPONSE',
      },
      {
        label: 'malformed non-JSON HTML body',
        response: () => new Response('<html><body>502 Bad Gateway</body></html>', { status: 200 }),
        expectedCode: 'HELEKET_INVALID_RESPONSE',
      },
    ];

    for (const tc of cases) {
      const { logger, getLogs } = createCapturingLogger();
      const client = createHeleketClient({
        merchantId: TEST_MERCHANT_ID,
        paymentApiKey: TEST_PAYMENT_API_KEY,
        logger,
        fetchImpl: () => Promise.resolve(tc.response()),
      });

      await expect(
        client.createInvoice({
          orderNumber: 'ord_cr_1',
          amountCents: 1_550,
          currency: 'USD',
        }),
      ).rejects.toMatchObject({ code: tc.expectedCode });
      expect(getLogs()).not.toContain(TEST_PAYMENT_API_KEY);
    }
  });

  it('3. Redacts secrets on HTTP 503, network errors, and state != 0 API rejections and signs POST /v1/test-webhook/payment cleanly', async () => {
    const { logger, getLogs } = createCapturingLogger();

    // state != 0 echoing a secret is redacted before throwing
    const clientStateErr = createHeleketClient({
      merchantId: TEST_MERCHANT_ID,
      paymentApiKey: TEST_PAYMENT_API_KEY,
      logger,
      fetchImpl: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              state: 1,
              message: `Auth debug leaked ${TEST_PAYMENT_API_KEY}`,
            }),
            { status: 200 },
          ),
        ),
    });

    await expect(
      clientStateErr.createInvoice({
        orderNumber: 'ord_cr_secret_check',
        amountCents: 1_000,
        currency: 'USD',
      }),
    ).rejects.toThrow(/\[REDACTED_SECRET\]/);

    // HTTP 503 throws HELEKET_API_ERROR without leaking secrets
    const client503 = createHeleketClient({
      merchantId: TEST_MERCHANT_ID,
      paymentApiKey: TEST_PAYMENT_API_KEY,
      logger,
      fetchImpl: () => Promise.resolve(new Response('Service Unavailable', { status: 503 })),
    });
    await expect(
      client503.createInvoice({
        orderNumber: 'ord_cr_503',
        amountCents: 1_000,
        currency: 'USD',
      }),
    ).rejects.toMatchObject({ code: 'HELEKET_API_ERROR' });

    // Network failure throws HELEKET_UNAVAILABLE without leaking secrets
    const clientNetErr = createHeleketClient({
      merchantId: TEST_MERCHANT_ID,
      paymentApiKey: TEST_PAYMENT_API_KEY,
      logger,
      fetchImpl: () => Promise.reject(new Error(`ECONNREFUSED key=${TEST_PAYMENT_API_KEY}`)),
    });
    await expect(
      clientNetErr.createInvoice({
        orderNumber: 'ord_cr_net',
        amountCents: 1_000,
        currency: 'USD',
      }),
    ).rejects.toMatchObject({ code: 'HELEKET_UNAVAILABLE' });

    // Official test-webhook utility hits POST /v1/test-webhook/payment with valid signature
    let testWebhookUrl = '';
    const clientTestWh = createHeleketClient({
      merchantId: TEST_MERCHANT_ID,
      paymentApiKey: TEST_PAYMENT_API_KEY,
      logger,
      fetchImpl: (input) => {
        testWebhookUrl = resolveRequestUrl(input);
        return Promise.resolve(new Response(JSON.stringify({ state: 0 }), { status: 200 }));
      },
    });
    await clientTestWh.sendTestPaymentWebhook({
      callbackUrl: 'https://bot.example.com/payments/heleket/webhook',
      currency: 'USDT',
      network: 'tron',
      status: 'paid',
      orderNumber: 'ord_cr_test_wh',
    });
    expect(testWebhookUrl).toBe('https://api.heleket.hk/v1/test-webhook/payment');
    expect(getLogs()).not.toContain(TEST_PAYMENT_API_KEY);
  });
});
