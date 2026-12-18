# Telegram Update Delivery, Retention & Durability

This document describes how the bot detects `channel_post` and `edited_channel_post` updates, enforces durable database receipt before acknowledging updates, and accounts for Telegram Bot API delivery and retention constraints.

---

## 1. Configured Allowed Update Types

Both development (long polling) and production (webhook) explicitly subscribe to:

```text
message, callback_query, channel_post, edited_channel_post, my_chat_member
```

- **`channel_post`:** New posts published in channels where the bot is an Administrator.
- **`edited_channel_post`:** Edits made to previously published channel posts.
- **`message` & `callback_query`:** Private-chat user configuration interactions.
- **`my_chat_member`:** Bot channel membership/permission lifecycle updates.

---

## 2. Telegram Update Delivery & Retention Limitations

Telegram Bot API imposes several operational constraints that the ingestion layer is designed around:

1. **24-hour retention limit:** Telegram queues undelivered updates (`getUpdates` or failing webhooks) for **up to 24 hours**. If the bot or database is offline for longer than 24 hours, older updates are permanently dropped by Telegram and cannot be replayed via Bot API.
2. **Administrator requirement & no historical backfill:** Telegram only pushes `channel_post` and `edited_channel_post` updates for channels where the bot is added as a **Channel Administrator**. Posts published prior to promoting the bot are never retroactively sent.
3. **Album / Media Group fragmentation (`media_group_id`):** Telegram delivers multi-photo/video albums as separate `channel_post` updates sharing a `media_group_id`. Each item is durably persisted with its `media_group_id` and media metadata (`file_id`, `file_unique_id`, dimensions/mime type) so downstream phases can coordinate album processing cleanly.
4. **Edited post coalescing:** Rapid edits to the same channel post may be coalesced by Telegram, and edits on very old or deleted posts may not emit updates.
5. **Single active consumer per bot token:** Only one webhook endpoint OR one polling process may consume updates for a given `BOT_TOKEN`. Running two pollers concurrently causes Telegram HTTP `409 Conflict`, and setting a webhook disables `getUpdates` until `deleteWebhook` is called.
6. **Channel service events:** Updates such as channel title changes, photo changes, or pinned message events arrive as `channel_post` payloads without distributable post content and are safely ignored before database persistence.

---

## 3. Durable Receipt & Idempotency Guarantees

Incoming channel updates **never** trigger translation or destination delivery inside the Telegram update handler. Instead:

1. `parseChannelPostUpdate()` (`src/telegram/updates/channel-post.parser.ts`) validates that the chat is a Telegram `channel`, ignores non-distributable service messages, identifies message type (`TEXT`, `PHOTO`, `VIDEO`, `DOCUMENT`, `AUDIO`, `ANIMATION`, `VOICE`, `OTHER`), extracts text/caption, formatting entities, media metadata (`file_id`), `media_group_id`, and source timestamps.
2. `SourcePostIngestionService.handleChannelUpdate()` (`src/services/source/source-post-ingestion.service.ts`) queries all `ACTIVE` `Source` registrations for `telegramChannelId` in a single indexed lookup (`sources(telegram_channel_id, status)`).
   - Unregistered channels are ignored cleanly with zero database writes.
   - Multiple users registered to the same source each receive their own **independent** `IncomingMessage` record strictly bound via composite FK `(sourceId, userId) → Source(id, userId)`.
3. Idempotency is enforced in Neon PostgreSQL via `UNIQUE (source_id, telegram_channel_id, telegram_message_id)`:
   - Redelivered `channel_post` updates return `{ outcome: 'duplicate' }` without inserting duplicate rows.
   - `edited_channel_post` updates with the same `telegramUpdateId` return `{ outcome: 'duplicate' }`, while genuine new edits update the durable `IncomingMessage` payload cleanly without duplicating rows.
   - If a database error occurs partway through a multi-user fan-out (e.g. User A succeeded, Neon failed on User B), `DurableReceiptError` is thrown so Telegram redelivers the update; on retry, User A hits idempotent `'duplicate'` while User B is persisted cleanly.

---

## 4. Update Acknowledgement Semantics

### Production Webhook Mode (`src/bot/index.ts`)
- Validates the route and `X-Telegram-Bot-Api-Secret-Token` header using Telegraf's `webhookFilter` (rejecting unauthorized requests with HTTP `403`).
- Awaits `bot.handleUpdate(update)` **before** sending HTTP `200 OK`.
- If `DurableReceiptError` is thrown (e.g., transient Neon PostgreSQL outage), `bot.catch` rethrows it and the webhook server responds with **HTTP `500`**, instructing Telegram to retry delivery automatically with backoff until durable persistence succeeds.

### Development Long-Polling Mode (`src/telegram/updates/safe-poller.ts`)
- Telegram's `getUpdates` commits all updates strictly below the next requested `offset`.
- Telegraf's default `Polling` class increments `offset` *before* awaiting `handleUpdate`, which can lose updates if a database write fails.
- `createSafePoller()` processes updates in ascending `update_id` order and advances `committedOffset = update.update_id + 1` **only after `handleUpdate(update)` completes without throwing `DurableReceiptError`**.
- On `DurableReceiptError`, the poller halts the batch without advancing `committedOffset` and retries with bounded exponential backoff (`1s` → `15s`) so Telegram redelivers the exact unaccepted update once Neon recovers.
- On graceful shutdown (`SIGTERM` / `SIGINT`), `SafePoller` aborts idle `getUpdates` polling, waits for any active update to finish, and syncs strictly `committedOffset`.

---

## 5. Privacy-Safe Structured Logging

Every channel update logs structured Pino metadata (`updateId`, `updateKind`, `telegramChannelId`, `telegramMessageId`, `messageType`, `hasText`, `hasCaption`, `hasMedia`, `mediaGroupId`, `registeredUserCount`, `userId`, `sourceId`, `incomingMessageId`, `outcome`) without printing raw message text/captions, bot tokens, or database credentials.
