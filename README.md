# Posta — Multi-User Telegram Channel Distribution Bot

Production-ready, multi-tenant Telegram channel distribution platform built with **Node.js 24**, **TypeScript**, **Telegraf**, **Prisma 7 + Neon PostgreSQL**, **Redis + BullMQ**, **Zod**, and **Pino**.

Each independent Telegram user configures **one active source channel** and **multiple destination channels** with independent target languages. Incoming source posts (text, photos, videos, documents, audio, voice, video notes, animations, stickers, albums, and edited posts) are persisted durably in PostgreSQL, translated once per unique `(content, translation profile, target language)` via OpenAI or Google Gemini, and delivered concurrently to every subscribing user's active destinations with strict tenant isolation, idempotency, rate-limit compliance, and crash recovery.

---

## Key Features

- **Multi-Tenant Self-Service Bot Interface:** Private-chat onboarding (`/start`, `/source`, `/destinations`, `/languages`, `/status`, `/pause`, `/resume`, `/history`, `/stats`, `/help`) with inline keyboards, Redis-backed expiring interactive sessions, and strict per-user ownership enforcement.
- **Verified Channel Ownership & Permissions:** Verifies live via Telegram Bot API that both the bot and the configuring Telegram user have administrator rights (`can_post_messages` for destinations; admin/creator for private sources).
- **Durable Transactional Outbox + 4-Queue BullMQ Pipeline:** Decouples Telegram update ingestion from translation and delivery across `incoming-posts`, `user-distributions`, `translations`, and `deliveries` queues. PostgreSQL is the durable source of truth; worker restarts and Redis outages recover automatically without message loss.
- **Real Translation Engine (OpenAI / Gemini):** Auto-detects source language, protects URLs/`@mentions`/`#hashtags`/code tokens, groups & deduplicates identical target-language requests per compatible translation profile, caches across Redis (Tier-1) and PostgreSQL (Tier-2), and supports same-language bypass.
- **Full Media, Albums & Edit Synchronization:** Preserves Telegram `file_id` reuse (with safe temp-file re-upload fallback when required), seals multi-item albums (`media_group_id`) atomically, and synchronizes `edited_channel_post` updates via `MessageSyncMapping` & `DeliveryEditSync`.
- **Production Operations & Security:** Split `receiver` / `worker` process roles (`PROCESS_ROLE`), `/healthz` + `/readyz` probes, constant-time webhook secret verification (`crypto.timingSafeEqual`), PostgreSQL composite `(id, user_id)` foreign keys, Redis-backed abuse rate limits & quotas, secret-redacted Pino JSON logging, multi-stage `Dockerfile`, and GitHub Actions CI.

---

## Quick Start (Local Development)

### Prerequisites

- **Node.js 24+** (`node -v`)
- **Docker Desktop** (for local Redis only — PostgreSQL runs on Neon)
- **Neon PostgreSQL** database connection string (`DATABASE_URL`)
- **Telegram Bot Token** from `@BotFather` (`BOT_TOKEN`)
- **OpenAI API key** (`OPENAI_API_KEY`) or **Google Gemini API key** (`GEMINI_API_KEY`)

### 1. Install Dependencies & Start Local Redis

```bash
npm ci
docker compose up -d --wait
docker compose exec redis redis-cli ping   # Expected: PONG
```

### 2. Configure Environment Variables

```bash
cp .env.example .env
# Edit .env with your Neon DATABASE_URL, BOT_TOKEN, REDIS_URL=redis://127.0.0.1:6379,
# and OPENAI_API_KEY (or GEMINI_API_KEY). Never commit .env.
```

### 3. Generate Prisma Client & Apply Migrations

```bash
npm run prisma:generate
npm run prisma:migrate:deploy
npm run prisma:migrate:status
```

### 4. Run in Development Mode

```bash
npm run dev
```

---

## Scripts & Operational Commands

| Command                                   | Purpose                                                                         |
| ----------------------------------------- | ------------------------------------------------------------------------------- |
| `npm run dev`                             | Run bot + workers locally with hot reload (`tsx watch`)                         |
| `npm run build`                           | Compile TypeScript into `dist/` (`server.js`, `receiver.js`, `worker.js`)       |
| `npm run start`                           | Run combined production process (`PROCESS_ROLE=all`)                            |
| `npm run start:receiver`                  | Run dedicated webhook/polling receiver process (`PROCESS_ROLE=receiver`)        |
| `npm run start:worker`                    | Run dedicated BullMQ worker + outbox + recovery process (`PROCESS_ROLE=worker`) |
| `npm run typecheck`                       | Run strict TypeScript typecheck across `src/`, `tests/`, `scripts/`             |
| `npm run lint`                            | Run ESLint (`strictTypeChecked`, zero warnings policy)                          |
| `npm run format` / `npm run format:check` | Format / check code style with Prettier                                         |
| `npm run test:unit`                       | Run fast hermetic unit & security test suite                                    |
| `npm run test:integration`                | Run live Neon PostgreSQL + Redis + BullMQ integration test suite                |
| `npm run test:e2e:live`                   | Run live E2E test against real private Telegram test channels                   |
| `npm run perf:benchmark`                  | Run multi-workload pipeline latency & throughput benchmark                      |
| `npm run prisma:validate`                 | Validate `prisma/schema.prisma` using `prisma7.config.ts`                       |
| `npm run prisma:generate`                 | Regenerate Prisma 7 client into `src/generated/prisma`                          |
| `npm run prisma:migrate:deploy`           | Apply committed SQL migrations safely in staging/production                     |
| `npm run prisma:migrate:status`           | Check database migration sync status                                            |
| `npm run preflight`                       | Run pre-deployment connectivity, migration, Redis policy, and Telegram checks   |
| `npm run webhook:info`                    | Inspect active Telegram webhook configuration and pending update count          |
| `npm run webhook:set`                     | Register/update Telegram webhook with secret token & allowed updates            |
| `npm run webhook:delete`                  | Remove Telegram webhook cleanly (`-- --drop-pending` optional)                  |

---

## Documentation Index

| Document                                                                   | Contents                                                                                               |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| [docs/SYSTEM_ARCHITECTURE.md](docs/SYSTEM_ARCHITECTURE.md)                 | End-to-end architecture, component boundaries, and concurrency design                                  |
| [docs/DATABASE_SCHEMA.md](docs/DATABASE_SCHEMA.md)                         | Neon PostgreSQL setup, 14 Prisma models, composite tenant FKs, indexes, and migrations                 |
| [docs/REDIS_SETUP.md](docs/REDIS_SETUP.md)                                 | Local Docker Redis & production managed Redis configuration, 4 BullMQ queues, and troubleshooting      |
| [docs/MESSAGE_PROCESSING_PIPELINE.md](docs/MESSAGE_PROCESSING_PIPELINE.md) | Transactional outbox, 4-stage pipeline orchestration, and crash-safe state transitions                 |
| [docs/TRANSLATION_ENGINE.md](docs/TRANSLATION_ENGINE.md)                   | OpenAI/Gemini provider abstraction, token protection, caching, and language validation                 |
| [docs/TELEGRAM_UPDATES.md](docs/TELEGRAM_UPDATES.md)                       | Telegram update ingestion, webhook vs. polling mechanics, and retention limits                         |
| [docs/TELEGRAM_DELIVERY.md](docs/TELEGRAM_DELIVERY.md)                     | Delivery state machine, formatting, rate limiting, and crash-after-send receipt reconciliation         |
| [docs/MEDIA_AND_ALBUMS.md](docs/MEDIA_AND_ALBUMS.md)                       | Supported media types, `file_id` reuse, temp-file safety, and atomic album sealing                     |
| [docs/EDIT_SYNCHRONIZATION.md](docs/EDIT_SYNCHRONIZATION.md)               | `edited_channel_post` detection, `MessageSyncMapping`, and edit fallback policies                      |
| [docs/RELIABILITY_AND_RECOVERY.md](docs/RELIABILITY_AND_RECOVERY.md)       | Error classification, retries with jitter, recovery sweeper, DLQ, and operational alerting             |
| [docs/PERFORMANCE_REPORT.md](docs/PERFORMANCE_REPORT.md)                   | Baseline profiling, single-RTT SQL CTE optimizations, and multi-user fairness benchmarks               |
| [docs/SECURITY_AUDIT.md](docs/SECURITY_AUDIT.md)                           | Phase 18 security audit findings, remediations, abuse limits, and secret rotation runbook              |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)                                   | Hosting options, Neon & Redis production setup, Docker, webhooks, CI/CD, troubleshooting, and rollback |
| [docs/PRODUCTION_READINESS_REPORT.md](docs/PRODUCTION_READINESS_REPORT.md) | Phase 20 independent production audit, acceptance test evidence, and launch recommendation             |

---

## Troubleshooting & Operations Quick Reference

- **Redis connection refused locally:** Run `docker compose up -d --wait` and verify `REDIS_URL=redis://127.0.0.1:6379`.
- **Database connection or migration errors:** Verify `DATABASE_URL` uses Neon's `-pooler` endpoint with `?sslmode=verify-full` and `DIRECT_DATABASE_URL` uses Neon's direct non-pooled endpoint for `npm run prisma:migrate:deploy`.
- **Webhook not receiving updates:** Run `npm run webhook:info`, check receiver `GET /readyz`, verify `WEBHOOK_DOMAIN` is valid HTTPS and `WEBHOOK_SECRET` matches, then run `npm run webhook:set`.
- **Never mix polling and webhook modes** on the same `BOT_TOKEN` simultaneously.
- See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for the complete operational troubleshooting runbook and rollback procedures.
