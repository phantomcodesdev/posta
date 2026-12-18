import 'dotenv/config';
import { Telegraf } from 'telegraf';
import { getSafeEnvSummary, loadEnv } from '../src/config/env.js';
import { createLogger } from '../src/config/logger.js';
import { createDatabaseClient } from '../src/database/prisma.js';
import { createRedisConnectionManager } from '../src/queue/connection.js';
import { redactSecrets, sanitizeErrorForLog } from '../src/utils/redact.js';

interface PreflightCheckResult {
  readonly name: string;
  readonly ok: boolean;
  readonly severity: 'critical' | 'warning';
  readonly detail: string;
}

async function runPreflight(): Promise<void> {
  const results: PreflightCheckResult[] = [];
  const silentLogger = createLogger({ nodeEnv: 'test', level: 'silent' });

  let env;
  try {
    env = loadEnv({ loadDotenv: false });
    const summary = getSafeEnvSummary(env);
    results.push({
      name: 'env_validation',
      ok: true,
      severity: 'critical',
      detail: `Validated env (nodeEnv=${summary.nodeEnv}, role=${summary.processRole}, mode=${summary.telegramMode}, provider=${summary.translationProvider})`,
    });

    if (!summary.hasTranslationApiKey) {
      results.push({
        name: 'translation_api_key',
        ok: false,
        severity: env.NODE_ENV === 'production' ? 'critical' : 'warning',
        detail: `No API key configured for selected translation provider '${summary.translationProvider}'`,
      });
    } else {
      results.push({
        name: 'translation_api_key',
        ok: true,
        severity: 'critical',
        detail: `Translation API key present for provider '${summary.translationProvider}'`,
      });
    }

    results.push({
      name: 'heleket_payment_gateway',
      ok: summary.hasHeleketConfig,
      severity: env.NODE_ENV === 'production' ? 'critical' : 'warning',
      detail: summary.hasHeleketConfig
        ? `Heleket configured (baseUrl=${env.HELEKET_API_BASE_URL}, webhookPath=${summary.heleketWebhookPath}, ipAllowlistCount=${env.HELEKET_ALLOWED_WEBHOOK_IPS.length})`
        : 'HELEKET_MERCHANT_ID and HELEKET_PAYMENT_API_KEY are not configured; lifetime and credit purchases are unavailable',
    });

    if (env.NODE_ENV === 'production' && env.HELEKET_ALLOWED_WEBHOOK_IPS.length === 0) {
      results.push({
        name: 'heleket_webhook_ip_allowlist',
        ok: false,
        severity: 'warning',
        detail:
          'HELEKET_ALLOWED_WEBHOOK_IPS is empty; configure 31.133.220.8 in production for defense-in-depth alongside HMAC/MD5 signature verification',
      });
    }

    results.push({
      name: 'admin_password_security',
      ok: summary.hasAdminPassword,
      severity: env.NODE_ENV === 'production' ? 'critical' : 'warning',
      detail: summary.hasAdminPassword
        ? `ADMIN_PASSWORD configured (sessionTtl=${env.ADMIN_SESSION_TTL_SECONDS}s, inactivityTimeout=${env.ADMIN_INACTIVITY_TIMEOUT_SECONDS}s, maxAttempts=${env.ADMIN_MAX_LOGIN_ATTEMPTS})`
        : 'ADMIN_PASSWORD is missing, too short (<12 chars), or placeholder; /admin panel is fail-closed disabled',
    });
  } catch (error) {
    results.push({
      name: 'env_validation',
      ok: false,
      severity: 'critical',
      detail: redactSecrets(sanitizeErrorForLog(error).message),
    });
    printReportAndExit(results);
    return;
  }

  // 1. Neon PostgreSQL connectivity & Prisma migration integrity
  const db = createDatabaseClient(env.DATABASE_URL, silentLogger, {
    maxPoolSize: Math.min(4, env.DATABASE_POOL_MAX),
  });
  try {
    await db.ping();
    const rows = await db.prisma.$queryRaw<
      Array<{ total: bigint; unfinished: bigint }>
    >`SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE finished_at IS NULL AND rolled_back_at IS NULL) AS unfinished FROM "_prisma_migrations"`;
    const total = Number(rows[0]?.total ?? 0n);
    const unfinished = Number(rows[0]?.unfinished ?? 0n);
    results.push({
      name: 'database_neon',
      ok: unfinished === 0 && total > 0,
      severity: 'critical',
      detail:
        unfinished === 0
          ? `Neon PostgreSQL reachable (${total} applied migrations, 0 unfinished)`
          : `Neon PostgreSQL has ${unfinished} unfinished migration(s); resolve before starting production`,
    });
  } catch (error) {
    results.push({
      name: 'database_neon',
      ok: false,
      severity: 'critical',
      detail: `Database check failed: ${redactSecrets(sanitizeErrorForLog(error).message)}`,
    });
  } finally {
    await db.disconnect().catch(() => undefined);
  }

  // 2. Redis connectivity & eviction policy
  const redis = createRedisConnectionManager(env.REDIS_URL, silentLogger);
  try {
    const pong = await redis.ping(5_000);
    const policyCheck = await redis.checkEvictionPolicy();
    results.push({
      name: 'redis_connection',
      ok: pong === 'PONG',
      severity: 'critical',
      detail: `Redis reachable at ${redis.target.host}:${redis.target.port} (tls=${redis.target.tlsEnabled}, evictionPolicy=${policyCheck?.policy ?? 'unreadable'})`,
    });
    if (policyCheck && !policyCheck.isSafeForBullMQ) {
      results.push({
        name: 'redis_eviction_policy',
        ok: false,
        severity: 'warning',
        detail: `Redis maxmemory-policy is '${policyCheck.policy}'; configure 'noeviction' to prevent BullMQ job/lock eviction`,
      });
    }
  } catch (error) {
    results.push({
      name: 'redis_connection',
      ok: false,
      severity: 'critical',
      detail: `Redis check failed: ${redactSecrets(sanitizeErrorForLog(error).message)}`,
    });
  } finally {
    await redis.close().catch(() => undefined);
  }

  // 3. Telegram Bot API reachability & webhook inspection
  const bot = new Telegraf(env.BOT_TOKEN);
  try {
    const me = await bot.telegram.getMe();
    const webhookInfo = await bot.telegram.getWebhookInfo();
    results.push({
      name: 'telegram_bot_api',
      ok: true,
      severity: 'critical',
      detail: `Telegram Bot API reachable as @${me.username} (id=${me.id}, activeWebhook=${webhookInfo.url ? 'configured' : 'none'}, pendingUpdates=${webhookInfo.pending_update_count})`,
    });

    if (env.TELEGRAM_MODE === 'polling' && webhookInfo.url) {
      results.push({
        name: 'telegram_transport_conflict',
        ok: false,
        severity: 'warning',
        detail:
          'TELEGRAM_MODE is polling, but a Telegram webhook is currently registered; startup will deleteWebhook() automatically.',
      });
    }
  } catch (error) {
    results.push({
      name: 'telegram_bot_api',
      ok: false,
      severity: 'critical',
      detail: `Telegram Bot API check failed: ${redactSecrets(sanitizeErrorForLog(error).message)}`,
    });
  }

  printReportAndExit(results);
}

function printReportAndExit(results: readonly PreflightCheckResult[]): void {
  const hasCriticalFailure = results.some((item) => !item.ok && item.severity === 'critical');
  const payload = {
    ok: !hasCriticalFailure,
    checkedAt: new Date().toISOString(),
    checks: results,
  };
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exitCode = hasCriticalFailure ? 1 : 0;
}

void runPreflight();
