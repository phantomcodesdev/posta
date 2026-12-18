# Administrator Security Guide

This document describes the security architecture, operational setup, password rotation procedure, protected commands, session lifecycle, and immutable audit logging for the Telegram Distribution Bot administrator panel.

---

## 1. Configuring `ADMIN_PASSWORD` Safely in `.env`

The administrator panel is strictly **fail-closed** and reads its password exclusively from the server environment variable `ADMIN_PASSWORD`.

- **No hardcoded password, default password, fallback password, emergency password, or unprotected admin command exists anywhere in the codebase.**
- If `ADMIN_PASSWORD` is missing, empty, whitespace-only, shorter than 12 characters, or left as the `.env.example` placeholder (`replace_with_a_long_random_password`), the administrator panel automatically disables itself and rejects every login and administrative request.

### Recommended Setup

1. Generate a high-entropy random password (at least 24–32 random bytes):

   ```bash
   openssl rand -base64 32
   ```

2. Set `ADMIN_PASSWORD` in your server's private `.env` file (never commit `.env` to Git):

   ```env
   ADMIN_PASSWORD=<paste-generated-secret-here>
   ```

3. Optional defense-in-depth restriction — you may also restrict which Telegram user IDs are permitted to attempt administrator login via `ADMIN_TELEGRAM_USER_IDS`:

   ```env
   ADMIN_TELEGRAM_USER_IDS=123456789
   ```

   > **Important:** `ADMIN_TELEGRAM_USER_IDS` is strictly an additional allowlist layer. Being listed in `ADMIN_TELEGRAM_USER_IDS` **never** bypasses `ADMIN_PASSWORD` authentication.

4. Optional tuning parameters (with secure defaults):

   | Variable                                | Default         | Description                                                          |
   | --------------------------------------- | --------------- | -------------------------------------------------------------------- |
   | `ADMIN_SESSION_TTL_SECONDS`             | `1800` (30 min) | Maximum absolute lifetime of an authenticated admin session          |
   | `ADMIN_INACTIVITY_TIMEOUT_SECONDS`      | `600` (10 min)  | Sliding idle timeout before automatic session invalidation           |
   | `ADMIN_MAX_LOGIN_ATTEMPTS`              | `5`             | Consecutive failed login attempts before temporary lockout           |
   | `ADMIN_LOCKOUT_SECONDS`                 | `900` (15 min)  | Temporary lockout duration after exceeding failed attempts           |
   | `ADMIN_LOGIN_RATE_LIMIT_MAX`            | `10`            | Maximum login attempts per user inside the sliding rate-limit window |
   | `ADMIN_LOGIN_RATE_LIMIT_WINDOW_SECONDS` | `60`            | Sliding rate-limit window length in seconds                          |

### Secret Handling Guarantees

- Upon startup, `AdminAuthService` computes an HMAC-SHA256 digest of `ADMIN_PASSWORD` using a per-process 256-bit cryptographically random key and discards the plaintext reference.
- Password verification runs in constant time using `crypto.timingSafeEqual` over fixed-length 32-byte HMAC digests (preventing timing and length-oracle attacks).
- `ADMIN_PASSWORD` is registered with the runtime secret redactor (`src/utils/redact.ts`) and explicitly excluded from safe environment summaries (`getSafeEnvSummary`), Pino log serialization (`REDACTED_LOG_PATHS`), error objects, Telegram replies, Redis conversation state, and PostgreSQL tables.

---

## 2. How Administrator Login Works

1. Open a **private direct message chat** with the bot.
   - Administrator login, commands, and callbacks are strictly rejected in groups, supergroups, and channels.
2. Send `/admin` **by itself** (with no arguments).
   - Passing arguments such as `/admin mypassword` is rejected immediately, triggers automatic deletion of the message, and never authenticates.
3. When prompted for the administrator password, reply with the configured password.
   - The bot immediately attempts to delete your password message from chat history via `deleteMessage`.
   - The entered password is never echoed, logged, stored in conversation sessions, or saved in audit logs.
4. On valid authentication, the bot issues a 256-bit cryptographically random `sessionId` bound strictly to your numeric Telegram user ID and renders the 10-section **Administrator Panel**:
   1. **User Management** — browse recent users, search/lookup accounts, view full account dossiers (entitlements, credit wallet, sources, destinations, payment history, delivery history).
   2. **Exempt Users** — list exempt accounts, grant or remove full administrative exemptions (with target verification and confirmation).
   3. **Credit Management** — grant administrative complimentary credits (with optional expiration), revoke unreserved admin credits, and inspect paginated credit wallets.
   4. **Lifetime Access Settings** — inspect current one-time lifetime pricing ($500 default, 2,000 bonus credits, $10 = 1,000 credits) and update lifetime price with explicit business-owner confirmation (preserving all completed historical `PaymentOrder` records).
   5. **Credit Package Management** — view all packages, activate/deactivate packages, and adjust package display order.
   6. **Payment Management** — inspect recent Heleket payment orders and resolve accounts flagged for payment/dispute review.
   7. **Account Suspensions** — list suspended accounts, suspend accounts (overrides both lifetime access and exemptions), and restore accounts.
   8. **Platform Statistics** — live PostgreSQL metrics across users, channels, deliveries, settled revenue, credit wallets, packages, and audit logs.
   9. **Audit Logs** — paginated viewer of immutable administrative audit entries.
   10. **Admin Logout** — immediately terminate the active administrator session.
5. Send `/admin_logout` (or tap **Admin Logout**) when finished.

---

## 3. Session Expiration, Lockout, and Authorization Guarantees

- **Centralized Guard Everywhere:** Every protected command handler, callback handler, multi-step confirmation flow, and `AdminService` method enforces `adminAuthService.assertAuthorized(actor)` before accessing or mutating any data. Direct handler invocation, guessed callback payloads, or cross-user session reuse cannot bypass authentication.
- **Process-Bound In-Memory Sessions:** Active admin sessions are stored exclusively in process memory (never in PostgreSQL or Redis). **Restarting or redeploying the application immediately invalidates every active administrator session.**
- **Strict Ownership & Flow Binding:** Every active session is bound to a single numeric `telegramUserId` and 256-bit `sessionId`. Multi-step confirmation flows also carry the originating `adminSessionId`, so logging out, timing out, or restarting invalidates any pending confirmation button immediately.
- **Absolute TTL & Inactivity Timeout:**
  - Sessions expire automatically after `ADMIN_SESSION_TTL_SECONDS` (default 30 minutes) regardless of activity.
  - Sessions also expire automatically after `ADMIN_INACTIVITY_TIMEOUT_SECONDS` (default 10 minutes) of inactivity.
  - Both expiration events emit a `SESSION_EXPIRED` record in `admin_audit_logs`.
- **Brute-Force Lockout & Rate Limiting:**
  - After `ADMIN_MAX_LOGIN_ATTEMPTS` consecutive failed or empty password submissions (default 5), login for that Telegram user ID is temporarily locked for `ADMIN_LOCKOUT_SECONDS` (default 15 minutes) and logged as `LOGIN_LOCKED_OUT`.
  - During an active lockout, even the correct password is rejected until the lockout window elapses.
  - A per-user sliding-window rate limit (`ADMIN_LOGIN_RATE_LIMIT_MAX` per `ADMIN_LOGIN_RATE_LIMIT_WINDOW_SECONDS`) further throttles rapid attempts.

---

## 4. Rotating the Administrator Password Safely

By design, there is **no** password-change or password-reset command inside the Telegram bot.

To rotate `ADMIN_PASSWORD`:

1. Generate a new high-entropy secret on your server:
   ```bash
   openssl rand -base64 32
   ```
2. Update `ADMIN_PASSWORD` in the server's `.env` file (or secret manager).
3. Restart the bot process (e.g. `systemctl restart posta`, Docker container restart, or platform redeploy).
   - Restarting immediately wipes all prior in-memory administrator sessions and loads the new password digest.
4. Open a private chat with the bot, send `/admin`, authenticate with the new password, and verify that the old password is rejected.

---

## 5. Protected Administrator Commands

All commands below require private chat and an active password-authenticated administrator session (except `/admin` which initiates login and `/admin_logout` which destroys an active session):

| Command                    | Description                                                                              | Confirmation Required                                    |
| -------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `/admin`                   | Authenticate with `ADMIN_PASSWORD` (no args allowed) or open the Admin Menu              | Password entry                                           |
| `/admin_logout`            | Destroy the active administrator session immediately                                     | Immediate                                                |
| `/user_lookup [target]`    | Search or inspect full user account details by numeric Telegram ID or `@username`        | Read-only                                                |
| `/exempt_list`             | List all accounts with active administrative exemptions                                  | Read-only                                                |
| `/exempt_add [target]`     | Grant full complimentary exemption (no payment or credit deductions)                     | Displays resolved user + explicit Confirm button         |
| `/exempt_remove [target]`  | Remove administrative exemption while preserving payments, credits, and delivery history | Displays resolved user + explicit Confirm button         |
| `/grant_credits [target]`  | Grant administrative complimentary credits with optional expiration and reason           | Displays target, amount, expiry, reason + Confirm button |
| `/revoke_credits [target]` | Revoke unreserved administrative complimentary credits (purchased credits untouched)     | Displays target, amount, reason + Confirm button         |
| `/suspend_user [target]`   | Suspend a user account (overrides both lifetime access and exemptions)                   | Displays target, reason + Confirm button                 |
| `/restore_user [target]`   | Restore a suspended account back to its underlying access state                          | Displays target, restored state, reason + Confirm button |

**Permanent Target Identifier Policy:** All administrative user mutations resolve and store the user's permanent numeric `telegramUserId`. If a `@username` cannot be reliably resolved (or matches multiple stale records), the bot refuses to guess and prompts the administrator for the numeric Telegram user ID (or instructs the user to send `/start` first).

**Lifetime Price Changes:** Changing the lifetime access price from the Admin Menu (`Lifetime Access Settings -> Update Lifetime Price`) requires an explicit business-owner confirmation (`ownerConfirmed: true`), records a mandatory reason, and preserves all completed historical `PaymentOrder` rows unchanged.

---

## 6. Audit Logging (`admin_audit_logs`)

Every security-relevant authentication event and administrative mutation is recorded in PostgreSQL in the `admin_audit_logs` table (`model AdminAuditLog`).

### Recorded Event Types (`AdminAuditAction`)

- **Authentication & Sessions:** `LOGIN_SUCCESS`, `LOGIN_FAILED`, `LOGIN_LOCKED_OUT`, `LOGOUT`, `SESSION_EXPIRED`
- **Exemptions:** `EXEMPTION_ADDED`, `EXEMPTION_REMOVED`
- **Credits:** `CREDITS_GRANTED`, `CREDITS_REVOKED`, `CREDIT_CORRECTION`
- **Account Suspensions:** `USER_SUSPENDED`, `USER_RESTORED`
- **Pricing & Packages:** `LIFETIME_PRICE_CHANGED`, `CREDIT_PACKAGE_UPDATED`
- **Payments:** `PAYMENT_REVIEWED`

### Stored Audit Fields

Each audit record stores:

- `admin_telegram_user_id` — numeric Telegram ID of the acting administrator
- `action` — canonical `AdminAuditAction` enum value
- `target_user_id` & `target_telegram_user_id` — affected user identifiers (when applicable)
- `previous_value_json` & `new_value_json` — sanitized before/after JSON snapshots
- `reason` — administrator-supplied reason or event explanation
- `metadata_json` — structured action metadata (grant IDs, transaction IDs, lockout parameters, etc.)
- `created_at` — UTC timestamp

All audit fields pass through recursive key/value redaction (`sanitizeJsonForAudit` + `redactSecrets`) before insertion, ensuring neither `ADMIN_PASSWORD` nor any password attempt is ever stored in PostgreSQL.
