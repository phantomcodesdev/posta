# Database Schema & Neon PostgreSQL Architecture

This document explains the Neon PostgreSQL connection model, Prisma 7 configuration, relational data model, multi-user isolation constraints, indexes, and migration strategy for the Telegram Channel Distribution Bot.

---

## 1. Neon Connection Strategy: Pooled vs. Direct

Neon provides two distinct PostgreSQL endpoints for every database branch:

| Connection Type | Hostname Pattern | Environment Variable | Used By | Why |
| :--- | :--- | :--- | :--- | :--- |
| **Pooled (PgBouncer)** | `...-pooler.<region>.aws.neon.tech` | `DATABASE_URL` | Application runtime (`src/database/prisma.ts` via `@prisma/adapter-pg` + `pg.Pool`) | Multiplexes many concurrent bot handlers and BullMQ workers over a bounded set of backend PostgreSQL connections without exhausting connection limits. |
| **Direct (Unpooled)** | `...<region>.aws.neon.tech` (no `-pooler`) | `DIRECT_DATABASE_URL` | Prisma CLI migrations (`prisma7.config.ts`: `prisma migrate dev` / `prisma migrate deploy`) | Prisma migrations require PostgreSQL session-level advisory locks (`pg_advisory_lock`) and DDL/shadow-database operations that are most reliable over a direct non-pooled session. |

### Prisma 7 Configuration

The project runs **Prisma `7.10.1`** with exact-matched `@prisma/client@7.10.1` and `@prisma/adapter-pg@7.10.1`:

- **`prisma/schema.prisma`**: Uses `provider = "prisma-client"` outputting ESM TypeScript into `../src/generated/prisma` (so `tsc` compiles the generated client cleanly inside `rootDir: "./src"` into `dist/`).
- **`prisma7.config.ts`**: Configures the CLI datasource URL as `process.env['DIRECT_DATABASE_URL'] || process.env['DATABASE_URL']` so setting `DIRECT_DATABASE_URL` automatically routes migrations through Neon's direct endpoint while keeping runtime queries on pooled `DATABASE_URL`.
- **`src/database/prisma.ts`**: Creates a single reusable `pg.Pool` wrapped in `PrismaPg(pool, { disposeExternalPool: true, onPoolError, onConnectionError })` and passed to `new PrismaClient({ adapter })`.

---

## 2. Entity-Relationship Overview

All Telegram IDs (`telegram_user_id`, `telegram_channel_id`, `telegram_message_id`, `telegram_update_id`, `telegram_destination_message_id`) are stored as **`TEXT` (`String`)** to eliminate 32-bit integer overflows and IEEE-754 precision loss.

```mermaid
erDiagram
    User ||--o| UserSettings : "has preferences"
    User ||--o{ Source : "owns (max 1 ACTIVE)"
    User ||--o{ Destination : "owns many"
    User ||--o{ IncomingMessage : "owns isolated ingest"
    User ||--o{ Delivery : "owns isolated deliveries"
    Source ||--o{ IncomingMessage : "produces (source_id, user_id)"
    IncomingMessage ||--o{ Delivery : "fans out (incoming_message_id, user_id)"
    Destination ||--o{ Delivery : "receives (destination_id, user_id)"
    Translation ||--o{ Delivery : "reused by compatible profiles"
```

---

## 3. Models, Constraints, and Business Invariants

### `User` (`users`)
- Primary identity anchored on `telegram_user_id` (`UNIQUE`, string).
- Stores `username`, `first_name`, `status` (`ACTIVE | SUSPENDED | DEACTIVATED`), `created_at`, `updated_at`.

### `UserSettings` (`user_settings`)
- 1:1 with `User` (`user_id` `UNIQUE`, `ON DELETE CASCADE`).
- Stores `default_source_language`, `translation_tone`, `translation_instructions`, `preserve_formatting`, and `notify_on_delivery_failure`.
- Drives `Translation.config_fingerprint` so custom translation instructions never leak across tenants.

### `Source` (`sources`)
- Represents one user's registration of a Telegram source channel (`telegram_channel_id`, `title`, `username`, `status`, `verified_at`).
- **Exactly ONE active source per user (database-enforced):**
  - Uses nullable column `active_owner_user_id` (`UNIQUE`).
  - When `status = 'ACTIVE'`, `active_owner_user_id` is set to `user_id`.
  - When deactivated/removed (`INACTIVE | PERMISSION_ERROR | REMOVED`), `active_owner_user_id` is set to `NULL`.
  - PostgreSQL's `UNIQUE` constraint permits multiple `NULL` values (preserving historical removed sources for audit history) while atomically rejecting any second `ACTIVE` source for the same user (`P2002`), even under concurrent requests—with zero migration drift across future Prisma migrations.
- **How multiple users registering the same source are represented:**
  - `telegram_channel_id` is **not** globally unique; instead it is indexed via `(telegram_channel_id, status)`.
  - If User A and User B both connect Telegram channel `-1001234567890`, the table stores two independent `Source` rows:
    - Row 1: `(user_id = userA, active_owner_user_id = userA, telegram_channel_id = '-1001234567890', status = 'ACTIVE')`
    - Row 2: `(user_id = userB, active_owner_user_id = userB, telegram_channel_id = '-1001234567890', status = 'ACTIVE')`
  - Removing User A's source sets only Row 1 to `REMOVED` (`active_owner_user_id = NULL`); Row 2 remains completely untouched.
- Composite unique `(id, user_id)` enables tenant-locked foreign keys from `IncomingMessage`.

### `Destination` (`destinations`)
- Represents a user-owned destination Telegram channel with independent `target_language`, `status` (`ACTIVE | PAUSED | PERMISSION_ERROR | REMOVED`), `bot_can_post`, and `last_verified_at`.
- **Duplicate prevention:** `UNIQUE (user_id, telegram_channel_id)` prevents a user from registering the same Telegram destination channel twice while preserving full independence across users.
- Composite unique `(id, user_id)` enables tenant-locked foreign keys from `Delivery`.

### `IncomingMessage` (`incoming_messages`)
- Durably records an incoming source channel post within the owning user's `Source` registration context (`user_id`, `source_id`, `telegram_channel_id`, `telegram_message_id`, `telegram_update_id`, `media_group_id`, `message_type`, `text_content`, `caption_content`, `content_fingerprint`, `payload_json`, `status`, `received_at`, `processed_at`).
- **Tenant-locked FK:** `(source_id, user_id) REFERENCES sources(id, user_id) ON DELETE CASCADE`.
- **Idempotency constraint:** `UNIQUE (source_id, telegram_channel_id, telegram_message_id)` guarantees Telegram retries or duplicate updates never create duplicate incoming message rows for a user's source.
- Composite unique `(id, user_id)` enables tenant-locked foreign keys from `Delivery`.

### `Translation` (`translations`)
- Stores reusable translations keyed by:
  - `UNIQUE (content_fingerprint, config_fingerprint, target_language, provider)`
- `content_fingerprint`: SHA-256 digest of source text/caption.
- `config_fingerprint`: `"default"` for default user settings, or SHA-256 digest of `{ translationTone, translationInstructions, preserveFormatting }` when customized.
- **Safe reuse:** Two users with identical default settings translating the same shared-source post into `"fr"` safely reuse one `Translation` row, while a user with custom tone/instructions computes a distinct `config_fingerprint` and gets an isolated translation.

### `Delivery` (`deliveries`)
- Tracks every destination send independently (`user_id`, `incoming_message_id`, `destination_id`, `translation_id`, `telegram_destination_message_id`, `status`, `attempt_count`, `last_error`, per-stage timing metrics `queue_wait_ms`, `translation_duration_ms`, `delivery_duration_ms`, `total_latency_ms`, `created_at`, `delivered_at`).
- **Engine-level tenant ownership enforcement:**
  - `(incoming_message_id, user_id) REFERENCES incoming_messages(id, user_id) ON DELETE CASCADE`
  - `(destination_id, user_id) REFERENCES destinations(id, user_id) ON DELETE CASCADE`
  - Composite unique `(id, user_id)` on `deliveries` enables tenant-locked composite `(delivery_id, user_id)` foreign keys from `delivery_attempts`, `delivery_media_items`, and `message_sync_mappings` (enforced via migration `20261122113000_harden_tenant_composite_fks`).
  - PostgreSQL itself rejects any cross-tenant association linking User A's records with User B's destination or delivery (`P2003`).
- **Logical delivery idempotency:** `UNIQUE (user_id, incoming_message_id, destination_id)` plus atomic `claimAndStartExternalSendAttempt()` status transition (`PENDING | QUEUED | RETRYING` → `DELIVERING`) prevents duplicate deliveries.

### Additional Production Operational Tables (Phases 10–18)
- **`IncomingMediaGroup` (`incoming_media_groups`):** Groups Telegram album updates (`UNIQUE (source_id, telegram_channel_id, telegram_media_group_id)`) with sliding debounce `ready_at` sealing and composite `(source_id, user_id)` FK.
- **`DeliveryMediaItem` (`delivery_media_items`):** Tracks per-item album ordering, per-item caption translation, and destination message IDs (`UNIQUE (delivery_id, incoming_message_id)`) with composite `(delivery_id, user_id)` and `(incoming_message_id, user_id)` FKs.
- **`DeliveryAttempt` (`delivery_attempts`):** Immutable per-attempt audit log (`attempt_number`, `status`, `error_category`, `error_code`, `retry_after_ms`, `next_retry_at`, `duration_ms`) with composite `(delivery_id, user_id)` and `(destination_id, user_id)` FKs.
- **`MessageSyncMapping` (`message_sync_mappings`):** Maps `(user_id, incoming_message_id, destination_id)` to `destination_telegram_message_id` and album metadata for `edited_channel_post` synchronization, with composite `(source_id, user_id)`, `(incoming_message_id, user_id)`, `(delivery_id, user_id)`, and `(destination_id, user_id)` FKs.
- **`DeliveryEditSync` (`delivery_edit_syncs`):** Idempotent edit-synchronization records (`UNIQUE (user_id, incoming_message_id, destination_id, edit_fingerprint)`) tracking `PENDING | TRANSLATING | SYNCING | SYNCED | SKIPPED | FAILED` states.
- **`OutboxEvent` (`outbox_events`):** Transactional outbox guaranteeing durable handoff from PostgreSQL into BullMQ (`UNIQUE (dedupe_key)`, `SKIP LOCKED` leasing via `(status, next_attempt_at)` and `(status, locked_at)` indexes).
- **`DeadLetterJob` (`dead_letter_jobs`):** Terminal failure inspection & operator resolution table (`UNIQUE (queue, job_id)`).

---

## 4. Index Strategy

Only purposeful indexes directly serving production access paths are defined across all 14 tables (9 applied migrations):

| Table | Index | Access Pattern Served |
| :--- | :--- | :--- |
| `users` | `UNIQUE (telegram_user_id)` | Telegram user authentication on every bot interaction |
| `user_settings` | `UNIQUE (user_id)` | Per-user translation & notification preference lookup |
| `sources` | `UNIQUE (active_owner_user_id)` | O(1) lookup of a user's active source + 1-active-source guarantee |
| `sources` | `INDEX (telegram_channel_id, status)` | Shared-source fan-out query on incoming `channel_post` |
| `sources` | `INDEX (user_id, status)` | User source history / status checks |
| `destinations` | `UNIQUE (user_id, telegram_channel_id)` | Duplicate destination prevention |
| `destinations` | `INDEX (user_id, status)` | Loading a user's `ACTIVE` destinations during fan-out |
| `incoming_media_groups` | `UNIQUE (source_id, telegram_channel_id, telegram_media_group_id)`, `INDEX (status, ready_at)` | Album coalescing & debounce sealing |
| `incoming_messages` | `UNIQUE (source_id, telegram_channel_id, telegram_message_id)` | Update ingest idempotency |
| `incoming_messages` | `INDEX (telegram_channel_id, telegram_message_id)`, `INDEX (status, received_at)`, `INDEX (user_id, received_at DESC)` | Cross-reference lookup, orphan recovery, and user post history |
| `translations` | `UNIQUE (content_fingerprint, config_fingerprint, target_language, provider)` | Reusable translation cache hit lookup & dedup |
| `translations` | `INDEX (status, created_at)`, `INDEX (source_incoming_message_id)` | Stale/failed translation monitoring & history |
| `deliveries` | `UNIQUE (id, user_id)`, `UNIQUE (user_id, incoming_message_id, destination_id)` | Composite tenant FK target & logical delivery idempotency |
| `deliveries` | `INDEX (status, created_at)`, `INDEX (status, claimed_at)`, `INDEX (translation_id, status)` | Recovery sweeper, crash reclaim, and translation completion fan-out |
| `deliveries` | `INDEX (user_id, created_at DESC)`, `INDEX (user_id, status, created_at DESC)`, `INDEX (user_id, status, delivered_at DESC)` | Paginated `/history`, failed-only filter, and `/stats` aggregation |
| `delivery_attempts` | `INDEX (delivery_id, attempt_number)`, `INDEX (user_id, started_at DESC)`, `INDEX (status, started_at)` | Retry audit trail & delivery detail view |
| `delivery_media_items` | `UNIQUE (delivery_id, incoming_message_id)`, `INDEX (delivery_id, item_order)` | Ordered album delivery & caption mapping |
| `message_sync_mappings` | `UNIQUE (user_id, incoming_message_id, destination_id)`, `INDEX (user_id, source_telegram_channel_id, source_telegram_message_id)` | Fast edit-sync lookup by source channel/message ID |
| `delivery_edit_syncs` | `UNIQUE (user_id, incoming_message_id, destination_id, edit_fingerprint)`, `INDEX (translation_id, status)` | Edit idempotency & post-translation edit fan-out |
| `outbox_events` | `UNIQUE (dedupe_key)`, `INDEX (status, next_attempt_at)`, `INDEX (status, locked_at)` | Transactional outbox polling & lease reclaim |
| `dead_letter_jobs` | `UNIQUE (queue, job_id)`, `INDEX (queue, resolved_at)`, `INDEX (failed_at DESC)` | Unresolved backlog alerts & operator DLQ inspection |

---

## 5. Migration Strategy

Never use `prisma db push` in production. All schema evolution uses version-controlled SQL migrations under `prisma/migrations/` via `prisma7.config.ts`:

```bash
# Development: create and apply a named migration, then regenerate Prisma Client
npm run prisma:migrate:dev -- --name <descriptive_migration_name>
npm run prisma:generate

# Production / CI-CD release step: apply committed migrations cleanly without shadow DB or prompts
npm run prisma:migrate:deploy

# Check current migration status
npm run prisma:migrate:status
```

1. Always commit `prisma/migrations/` and `prisma/migrations/migration_lock.toml` to version control.
2. In production deployments, run `npm run prisma:migrate:deploy` with `DIRECT_DATABASE_URL` set (Neon direct endpoint) before rolling updated application/worker containers.
3. Run `npm run prisma:generate` during Docker/CI builds so `src/generated/prisma` stays synchronized with `prisma/schema.prisma`.
