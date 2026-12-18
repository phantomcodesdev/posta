import 'dotenv/config';
import { Telegraf } from 'telegraf';
import { ALLOWED_UPDATES } from '../src/bot/index.js';
import { loadEnv } from '../src/config/env.js';
import { redactSecrets, sanitizeErrorForLog } from '../src/utils/redact.js';

type WebhookCommand = 'info' | 'set' | 'delete';

function buildWebhookUrl(domain: string, webhookPath: string): string {
  const normalizedDomain = domain.replace(/\/+$/, '');
  const normalizedPath = webhookPath.startsWith('/') ? webhookPath : `/${webhookPath}`;
  return `${normalizedDomain}${normalizedPath}`;
}

function writeJson(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

async function main(): Promise<void> {
  const rawCommand = process.argv[2]?.trim().toLowerCase();
  if (rawCommand !== 'info' && rawCommand !== 'set' && rawCommand !== 'delete') {
    process.stderr.write(
      'Usage: tsx scripts/manage-webhook.ts <info|set|delete> [--drop-pending]\n',
    );
    process.exitCode = 2;
    return;
  }

  const command: WebhookCommand = rawCommand;
  const dropPending = process.argv.includes('--drop-pending');

  const env = loadEnv({ loadDotenv: false });
  const bot = new Telegraf(env.BOT_TOKEN);

  if (command === 'info') {
    const info = await bot.telegram.getWebhookInfo();
    writeJson({
      action: 'info',
      url: info.url || null,
      hasCustomCertificate: info.has_custom_certificate,
      pendingUpdateCount: info.pending_update_count,
      lastErrorDate: info.last_error_date ?? null,
      lastErrorMessage: info.last_error_message ?? null,
      maxConnections: info.max_connections ?? null,
      allowedUpdates: info.allowed_updates ?? [],
    });
    return;
  }

  if (command === 'delete') {
    await bot.telegram.deleteWebhook({ drop_pending_updates: dropPending });
    writeJson({
      action: 'delete',
      ok: true,
      dropPendingUpdates: dropPending,
    });
    return;
  }

  if (!env.WEBHOOK_DOMAIN || !env.WEBHOOK_SECRET) {
    process.stderr.write(
      'Error: WEBHOOK_DOMAIN and WEBHOOK_SECRET must be configured in the environment before running webhook:set.\n',
    );
    process.exitCode = 1;
    return;
  }

  const webhookUrl = buildWebhookUrl(env.WEBHOOK_DOMAIN, env.WEBHOOK_PATH);
  await bot.telegram.setWebhook(webhookUrl, {
    allowed_updates: ALLOWED_UPDATES,
    secret_token: env.WEBHOOK_SECRET,
    drop_pending_updates: dropPending,
  });

  writeJson({
    action: 'set',
    ok: true,
    webhookUrl,
    allowedUpdates: [...ALLOWED_UPDATES],
    dropPendingUpdates: dropPending,
  });
}

main().catch((error: unknown) => {
  process.stderr.write(
    `Webhook management command failed: ${redactSecrets(sanitizeErrorForLog(error).message)}\n`,
  );
  process.exitCode = 1;
});
