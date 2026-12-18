import type { IncomingMessage } from 'node:http';
import { Readable, Writable } from 'node:stream';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import {
  OFFICIAL_HELEKET_WEBHOOK_IP,
  computeHeleketSignature,
  createHeleketClient,
} from '../../src/billing/heleket.client.js';
import { createHealthRequestHandler } from '../../src/health/index.js';

const TEST_MERCHANT_ID = '55555555-6666-4777-8888-999999999999';
const TEST_API_KEY = 'phase5_ultra_secret_payment_api_key_do_not_log';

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

function signPayload(payload: Record<string, unknown>, apiKey = TEST_API_KEY): string {
  const phpJson = JSON.stringify(payload).replaceAll('/', '\\/');
  const sign = computeHeleketSignature(phpJson, apiKey);
  return `${phpJson.slice(0, -1)},"sign":"${sign}"}`;
}

describe('Phase 5: Heleket Webhook Verification Hardening & HTTP Transport Security', () => {
  it('1. Rejects empty, malformed, non-MD5, forged, wrong-IP, invalid-amount, invalid-status, and non-payment webhooks without leaking secrets', () => {
    const { logger, getLogs } = createCapturingLogger();
    const client = createHeleketClient({
      merchantId: TEST_MERCHANT_ID,
      paymentApiKey: TEST_API_KEY,
      allowedWebhookIps: [OFFICIAL_HELEKET_WEBHOOK_IP],
      logger,
    });

    const validBase = {
      type: 'payment',
      uuid: 'hk_p5_unit_001',
      order_id: 'ord_cr_p5_001',
      status: 'paid',
      amount: '25.00',
      currency: 'USD',
      payment_amount: '25.00',
      payment_amount_usd: '25.00',
      payer_currency: 'USDT',
      network: 'tron',
      txid: '0xtx_p5_001',
      is_final: true,
    };

    // Valid signed webhook succeeds and strips `sign` from rawPayload
    const okRes = client.verifyWebhook(signPayload(validBase), OFFICIAL_HELEKET_WEBHOOK_IP);
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.payload.providerInvoiceId).toBe('hk_p5_unit_001');
      expect(okRes.payload.orderNumber).toBe('ord_cr_p5_001');
      expect(okRes.payload.amount).toBe('25.00');
      expect(okRes.payload.currency).toBe('USD');
      expect('sign' in okRes.payload.rawPayload).toBe(false);
    }

    // Empty body -> INVALID_JSON
    expect(client.verifyWebhook('   ', OFFICIAL_HELEKET_WEBHOOK_IP)).toMatchObject({
      ok: false,
      reason: 'INVALID_JSON',
    });

    // Non-object JSON array -> INVALID_PAYLOAD
    expect(client.verifyWebhook('[]', OFFICIAL_HELEKET_WEBHOOK_IP)).toMatchObject({
      ok: false,
      reason: 'INVALID_PAYLOAD',
    });

    // Non-MD5 malformed signature -> INVALID_SIGNATURE
    expect(
      client.verifyWebhook(
        JSON.stringify({ ...validBase, sign: 'not-a-32-char-md5-hex' }),
        OFFICIAL_HELEKET_WEBHOOK_IP,
      ),
    ).toMatchObject({ ok: false, reason: 'INVALID_SIGNATURE' });

    // Wrong API key signature -> INVALID_SIGNATURE
    expect(
      client.verifyWebhook(signPayload(validBase, 'wrong_key_123'), OFFICIAL_HELEKET_WEBHOOK_IP),
    ).toMatchObject({ ok: false, reason: 'INVALID_SIGNATURE' });

    // Unauthorized sender IP -> IP_NOT_ALLOWED
    expect(client.verifyWebhook(signPayload(validBase), '203.0.113.9')).toMatchObject({
      ok: false,
      reason: 'IP_NOT_ALLOWED',
    });

    // Zero / negative / non-numeric `amount` even with valid signature -> INVALID_PAYLOAD
    for (const badAmount of ['0', '0.00', '-25.00', 'twenty']) {
      expect(
        client.verifyWebhook(
          signPayload({ ...validBase, amount: badAmount }),
          OFFICIAL_HELEKET_WEBHOOK_IP,
        ),
      ).toMatchObject({ ok: false, reason: 'INVALID_PAYLOAD' });
    }

    // Malformed `payment_amount_usd` -> INVALID_PAYLOAD
    expect(
      client.verifyWebhook(
        signPayload({ ...validBase, payment_amount_usd: 'not_a_number' }),
        OFFICIAL_HELEKET_WEBHOOK_IP,
      ),
    ).toMatchObject({ ok: false, reason: 'INVALID_PAYLOAD' });

    // Malformed status token -> INVALID_PAYLOAD
    expect(
      client.verifyWebhook(
        signPayload({ ...validBase, status: 'bad status!' }),
        OFFICIAL_HELEKET_WEBHOOK_IP,
      ),
    ).toMatchObject({ ok: false, reason: 'INVALID_PAYLOAD' });

    // Non-payment webhook type (`payout`) -> INVALID_PAYLOAD
    expect(
      client.verifyWebhook(
        signPayload({ ...validBase, type: 'payout' }),
        OFFICIAL_HELEKET_WEBHOOK_IP,
      ),
    ).toMatchObject({ ok: false, reason: 'INVALID_PAYLOAD' });

    expect(getLogs()).not.toContain(TEST_API_KEY);
  });

  it('2. Enforces HTTP 405, 415 (non-JSON Content-Type), 400 (empty body), and 500 (retryable processing interruption) on the Heleket webhook route', async () => {
    const { logger, getLogs } = createCapturingLogger();
    const handleWebhook = vi.fn((rawBody: string) => {
      if (rawBody.includes('simulate_db_crash')) {
        return Promise.reject(new Error(`DB lost connection key=${TEST_API_KEY}`));
      }
      return Promise.resolve({ statusCode: 200, body: { ok: true, status: 'settled' } });
    });

    const handler = createHealthRequestHandler({
      role: 'all',
      mode: 'polling',
      logger,
      checkReadiness: () =>
        Promise.resolve({
          status: 'ready',
          role: 'all',
          mode: 'polling',
          uptimeSeconds: 10,
          checks: { db: { ok: true } },
        }),
      paymentWebhook: {
        path: '/payments/heleket/webhook',
        handleWebhook,
      },
    });

    const invoke = async (options: {
      readonly method: string;
      readonly body: string;
      readonly contentType?: string;
    }) => {
      const req = Object.assign(Readable.from([Buffer.from(options.body, 'utf8')]), {
        method: options.method,
        url: '/payments/heleket/webhook',
        headers: options.contentType ? { 'content-type': options.contentType } : {},
        socket: { remoteAddress: OFFICIAL_HELEKET_WEBHOOK_IP },
      }) as unknown as IncomingMessage;
      let statusCode = 0;
      let responseBody = '';
      await handler(req, {
        writeHead(code) {
          statusCode = code;
        },
        end(chunk) {
          responseBody = chunk ?? '';
        },
      });
      return { statusCode, responseBody };
    };

    expect((await invoke({ method: 'GET', body: '' })).statusCode).toBe(405);
    expect(
      (await invoke({ method: 'POST', body: '{"a":1}', contentType: 'text/plain' })).statusCode,
    ).toBe(415);
    expect(
      (await invoke({ method: 'POST', body: '   ', contentType: 'application/json' })).statusCode,
    ).toBe(400);

    // Server interruption / DB outage -> HTTP 500 so Heleket retries; secrets redacted from logs!
    const crashRes = await invoke({
      method: 'POST',
      body: JSON.stringify({ order_id: 'simulate_db_crash' }),
      contentType: 'application/json',
    });
    expect(crashRes.statusCode).toBe(500);
    expect(crashRes.responseBody).not.toContain(TEST_API_KEY);
    expect(getLogs()).not.toContain(TEST_API_KEY);
  });
});
