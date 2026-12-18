# Access Control Architecture & Enforcement Guide

This document describes the mandatory payment-based access control architecture enforced across the Telegram Distribution Bot.

## 1. Mandatory $500 One-Time Lifetime Access

Apart from users who hold an explicit, database-persisted administrator exemption, **no user may access or operate the bot's functional features without completing the mandatory one-time lifetime access purchase**:

- **Price:** USD 500 (one-time payment, stored as `50000` cents in `USD`).
- **Included Complimentary Credits:** Exactly `2,000` distribution credits granted automatically and atomically upon verified payment settlement (`CreditTransactionType.LIFETIME_BONUS`).
- **No Free Trials or Subscriptions:** There is no free trial, no 7-day trial, no temporary free access, no automatic trial activation, no default free access on `/start`, and no monthly or yearly recurring billing.
- **Payment Provider:** Heleket exclusively. Access is **never** granted upon opening `/start`, generating an invoice, pending/confirming payment states (`PENDING`, `AWAITING_PAYMENT`, `VERIFYING`), failed/expired states (`FAILED`, `EXPIRED`), underpaid/flagged states, or unsigned/forged webhooks.
- **Idempotency:** Lifetime activation (`lifetimeActive = true`, `accessState = LIFETIME_ACTIVE`) and the 2,000 complimentary credit bonus settle inside a single PostgreSQL transaction keyed by `PaymentOrder` and unique `idempotencyKey`. Duplicate Heleket webhooks never duplicate credits or notifications.
- **Additional Credits:** Lifetime access unlocks the bot permanently, but does not grant unlimited distribution credits. Once credits are consumed (`1` credit per successful destination delivery), additional credits are purchased at the fixed rate of `USD 10 = 1,000 credits` (minimum purchase USD 10 / 1,000 credits).

---

## 2. Strict Access Evaluation Priority

All functional bot access decisions are evaluated authoritatively from PostgreSQL by the centralized `AccessControlService` (`src/services/billing/access-control.service.ts`) backed by `EntitlementService` (`src/services/billing/entitlement.service.ts`), using strict priority order:

| Priority        | Account Access State | Result              | Rule                                                                                                                                              |
| :-------------- | :------------------- | :------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------ |
| **1 (Highest)** | `SUSPENDED`          | **DENY ALL**        | Overrides `LIFETIME_ACTIVE`, `EXEMPT`, and any remaining credit balance.                                                                          |
| **2**           | `EXEMPT`             | **ALLOW**           | Active explicit administrator exemption stored in `UserEntitlement`. No lifetime purchase or credit deductions required.                          |
| **3**           | `LIFETIME_ACTIVE`    | **ALLOW**           | Verified USD 500 one-time Heleket lifetime payment completed (`lifetimeActive = true`). Distribution remains subject to available credit balance. |
| **4 (Default)** | `PAYMENT_REQUIRED`   | **DENY RESTRICTED** | Default fail-closed state for every new Telegram user. Blocks all restricted bot features, services, and distribution workers.                    |

The bot **never** trusts Telegram UI state, `/start` history, inline button visibility, or stale conversation sessions for authorization.

---

## 3. `PAYMENT_REQUIRED` User Experience

When a new or non-paying Telegram user opens `/start`, `/menu`, or attempts to invoke any restricted command/callback/flow, the bot displays the mandatory activation message:

> Welcome! To activate your account and use this Telegram distribution bot, you must purchase lifetime access for $500.
>
> Your one-time payment includes 2,000 complimentary distribution credits.
>
> After activation, you can purchase additional credits whenever you need them.

### Allowed Actions in `PAYMENT_REQUIRED`

Users in `PAYMENT_REQUIRED` may only access payment-onboarding and self-status screens:

- `/start`, `/menu` (`m:main`) — View the mandatory lifetime payment activation screen and payment-only inline keyboard.
- `/account` (`m:account`, `m:access_status`) — View own account summary and access status (no restricted feature buttons).
- `m:lifetime_offer` — View lifetime access terms ($500 one-time, 2,000 complimentary credits, Heleket payment).
- `m:buy_lifetime` — Generate a verified Heleket payment invoice for USD 500 lifetime access.
- `/payments` (`m:payments`, `ph:*`, `ps:<orderId>`) — View **only their own** payment orders and status (strictly scoped by `userId`; `Credit Balance` shortcut omitted).
- `/help` (`m:help`) — View account activation and payment support guidance.
- `/cancel` (`f:cancel`) — Clear any active input state and return to the payment activation screen.

### Blocked Actions in `PAYMENT_REQUIRED`

All functional bot features are strictly blocked:

- Source channel registration, viewing, replacement, reverification, and removal.
- Destination channel registration, listing, inspection, language updates, pause/resume, permission rechecks, and removal.
- Distribution settings, language overview, distribution status, statistics, pause, and resume.
- Delivery history, delivery detail lookup, and manual retry of failed deliveries.
- Credit wallet inspection, credit transaction history, and additional credit pack purchases.
- All non-admin multi-step conversation inputs and confirmation callbacks.
- All message ingestion, translation, distribution, delivery, and edit-sync background jobs.

---

## 4. Administrator Exemptions & Independent Admin Authentication

### Explicit Administrator Exemptions

- Only an authenticated administrator (who has logged in with the server-configured `ADMIN_PASSWORD`) can grant or remove an exemption (`AdminService.grantExemption` / `AdminService.revokeExemption`).
- Exemptions require an explicit numeric Telegram user ID, are persisted in `UserEntitlement` (`isExempt`, `exemptGrantedAt`, `exemptReason`), and generate immutable `AdminAuditLog` records.
- Users can **never** self-exempt, and private `exemptReason` / `reviewNote` fields are never displayed to ordinary users.
- **Removing an exemption:**
  - If the user **has not purchased lifetime access**, their state immediately reverts to `PAYMENT_REQUIRED`, active conversation sessions are invalidated on next interaction, and all restricted features/workers immediately reject execution.
  - If the user **previously purchased lifetime access** (`lifetimeActive = true`), their state returns to `LIFETIME_ACTIVE` and all previously earned/purchased credits remain intact.
  - Historical payment orders, credit ledger entries, and delivery records are **never deleted** when an exemption is revoked.

### Password-Protected `/admin` Independence

- Administrative access (`/admin`, `/admin_logout`, `/exempt_add`, `/exempt_remove`, `/exempt_list`, `/grant_credits`, `/revoke_credits`, `/user_lookup`, `/suspend_user`, `/restore_user`, admin inline callbacks `am:*`, `au:*`, `aw:*`, `ap:*`, `al:*`, `ay:*`, `ac:*`, `ax:cancel`, and `admin_*` conversation flows) is governed **exclusively** by `AdminAuthService` and `ADMIN_PASSWORD` from server environment configuration.
- Administrator authentication is completely independent of whether the operator's personal Telegram account has purchased lifetime access: an operator whose personal Telegram account is in `PAYMENT_REQUIRED` can still log in via `/admin` with `ADMIN_PASSWORD` and perform all administrative operations.
- There is no hardcoded password, fallback password, or unprotected admin shortcut.

---

## 5. Protected Commands, Callbacks, Flows & Services Matrix

| Layer                                  | Protected Entry Points                                                                                                                                                                                                                                                                                                                                                      | Enforcement Point                                                                                                   |
| :------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------ |
| **Telegram Commands**                  | `/source`, `/destinations`, `/status`, `/stats`, `/history`, `/pause`, `/resume`, `/credits`                                                                                                                                                                                                                                                                                | `guardBotFeatureAccess` in `src/bot/handlers/menu.handler.ts` -> `AccessControlService.evaluateBotAccess`           |
| **Menu & Feature Callbacks**           | `m:manage_src`, `m:connect_src`, `m:src_replace`, `m:src_remove`, `m:src_reverify`, `m:my_dsts`, `m:add_dst`, `m:dist_settings`, `m:langs`, `m:status`, `m:stats`, `m:history`, `m:failed`, `m:pause`, `m:resume`, `m:credits`, `m:credit_history`, `m:buy_credits`, `cp:*`, `ch:*`, `ds:*`, `lg:*`, `dv:*`, `dl:*`, `dp:*`, `dr:*`, `dc:*`, `dx:*`, `hp:*`, `hd:*`, `hr:*` | `guardBotFeatureAccess` in `src/bot/handlers/menu.handler.ts`                                                       |
| **Conversation Flows & Confirmations** | `fl:*`, `fc:*`, `connect_source:*`, `add_destination:*`, `change_destination_language:*`, `remove_source:*`, `remove_destination:*`, `pause_distribution:*`, `resume_distribution:*`                                                                                                                                                                                        | `guardBotFeatureAccessInFlow` in `src/bot/handlers/conversation.handler.ts` (clears session immediately on denial)  |
| **Source Service**                     | `getCurrentSource`, `verifyCandidateSource`, `connectOrReplaceSource`, `removeCurrentSource`, `reverifyCurrentSource`                                                                                                                                                                                                                                                       | `AccessControlService` in `src/services/source/source.service.ts` (`ACCESS_DENIED` / `AccessDeniedError`)           |
| **Destination Service**                | `listDestinations`, `getDestinationForUser`, `verifyCandidateDestination`, `addVerifiedDestination`, `changeLanguage`, `pauseDestination`, `resumeDestination`, `removeDestination`, `recheckPermissions`                                                                                                                                                                   | `AccessControlService` in `src/services/destination/destination.service.ts` (`ACCESS_DENIED` / `AccessDeniedError`) |
| **Reporting & Dashboard Services**     | `getDeliveryHistoryPage`, `getUserStatistics`, `getDeliveryDetails`, `retryFailedDelivery`, `getActiveSource`, `listDestinations`, `getLanguageSettings`, `getDeliveryHistory`, `pauseDistribution`, `resumeDistribution`                                                                                                                                                   | `AccessControlService` in `src/services/reporting/reporting.service.ts` & `src/services/user/dashboard.service.ts`  |

Any direct service invocation or forged Telegram callback bypassing the menu layer fails closed with `AccessDeniedError` or an explicit `ACCESS_DENIED` / `PAYMENT_REQUIRED` / `ACCOUNT_SUSPENDED` result before touching Telegram channel verification APIs or database mutations.

---

## 6. Background Worker Authorization

Every stage of the asynchronous distribution pipeline re-validates authoritative database access before processing or sending messages:

1. **Source Post Ingestion (`src/services/source/source-post-ingestion.service.ts`):** Checks `entitlementService.checkDistributionEligibility` for each user subscribed to a source channel. Unauthorized users (`PAYMENT_REQUIRED`, `SUSPENDED`, or `0` credits) are skipped without affecting other eligible users subscribed to the same source channel.
2. **Stage 1 — Incoming Post Processing (`processIncomingPost` in `src/services/distribution/pipeline-stages.service.ts`):** Re-checks eligibility for standard posts, albums, **and edited posts** (`isEdited: true`). Unauthorized items are marked `IncomingMessageStatus.SKIPPED`.
3. **Stage 2 — User Distribution Planning (`prepareUserDistribution`):** Re-checks eligibility for albums, edits, and single posts prior to creating delivery jobs or enqueuing translations.
4. **Stage 4 — Delivery Execution (`executeDelivery`):** Re-checks `checkDistributionEligibility` immediately before acquiring rate limits, reserving credits (`reserveDeliveryCredit`), or calling Telegram `sendMessage`/media APIs. Even if a delivery job was queued **before** an exemption was revoked or an account was suspended, `executeDelivery` blocks the send (`DeliveryStatus.SKIPPED` for `PAYMENT_REQUIRED` / `INSUFFICIENT_CREDITS`; `DeliveryStatus.CANCELLED` for `ACCOUNT_SUSPENDED` / `DESTINATION_NOT_OWNED`) with zero Telegram sends and zero credit charges.
5. **Edit Synchronization (`executeEditSync`):** Re-checks `checkDistributionEligibility` before synchronizing edits to destination channels.
6. **History Preservation:** Rejected or cancelled deliveries are marked `CANCELLED` or `SKIPPED` with an explicit reason; historical `Delivery`, `PaymentOrder`, and `CreditTransaction` records are never deleted.

---

## 7. Account Suspension Behavior

- Suspending a user (`User.status = SUSPENDED` and `UserEntitlement.isSuspended = true` / `accessState = SUSPENDED`) immediately blocks:
  - All restricted bot commands, menus, callbacks, and multi-step conversation flows.
  - All new payment invoice creation (lifetime access and credit packs).
  - All direct `SourceService`, `DestinationService`, `UserReportingService`, and `UserDashboardService` operations.
  - All background ingestion, translation, delivery, and edit-sync workers.
- Suspension strictly overrides `LIFETIME_ACTIVE`, `EXEMPT`, and any remaining credit balance.
- Suspended accounts are **never** automatically restored by webhook events, `/start`, or user actions; only an authenticated administrator can restore a suspended account (`AdminService.restoreUser`).
- Suspension preserves all historical payment orders, credit ledger transactions, source/destination records, and delivery history.
