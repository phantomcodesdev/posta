# Phase 14: Edited Posts and Message Synchronization

This document specifies how Posta detects edited posts in registered source channels, maintains durable source-to-destination message mappings, synchronizes edits safely via the Telegram Bot API, prevents duplicate edits through fingerprinting, and honestly handles Telegram Bot API edit limitations.

---

## 1. Architecture Overview

When an administrator edits a post in a registered Telegram source channel, Telegram delivers an `edited_channel_post` update. Posta never edits destination channels synchronously inside the Telegram update handler—instead, edits travel through the same durable PostgreSQL + Transactional Outbox + BullMQ pipeline as initial posts:

```mermaid
flowchart TD
    A["Telegram edited_channel_post Update"] --> B["channel-post.parser.ts<br/>Extract text, caption, media, edit_date,<br/>compute SHA-256 editFingerprint"]
    B --> C["SourcePostIngestionService<br/>Tenant fan-out per registered User + Source"]
    C --> D{"IncomingMessageRepository<br/>.recordEditedIdempotently"}
    D -- "Same telegramUpdateId OR<br/>same editFingerprint" --> E["Ignore Duplicate<br/>(0 extra jobs/edits)"]
    D -- "New edit revision" --> F["Atomic TX: Update IncomingMessage<br/>(editVersion++, editFingerprint, sourceEditedAt)<br/>+ Write OutboxEvent (INCOMING_POSTS)"]
    F --> G["Stage 1: processIncomingPost<br/>Verify User + Source active,<br/>dispatch USER_DISTRIBUTION"]
    G --> H["Stage 2: prepareUserDistribution (isEdited=true)<br/>Load user's MessageSyncMappings + eligible FAILED deliveries<br/>Skip destinations already at editFingerprint<br/>Reuse or enqueue canonical Translation<br/>Create DeliveryEditSync rows"]
    H -- "New text/caption needs translation" --> I["Stage 3: executeTranslation<br/>Translate once per language & profile,<br/>fan-out to waiting DeliveryEditSync rows"]
    H -- "Translation cached or media-only" --> J["Stage 4b: executeEditSync<br/>Per-chat rate limit + claim SYNCING"]
    I --> J
    J --> K{"Mapped Destination?"}
    K -- "Yes (MessageSyncMapping)" --> L["TelegramEditSynchronizer<br/>editMessageText / editMessageCaption / editMessageMedia"]
    K -- "No + prior Delivery=FAILED<br/>& EDIT_RESEND_AFTER_FAILURE_ENABLED=true" --> M["DeliverySender.deliver<br/>Publish latest edited post &<br/>create MessageSyncMapping"]
    L -- "Success / message is not modified" --> N["Update MessageSyncMapping<br/>(lastSyncedEditFingerprint, editVersion,<br/>lastSyncedMediaFileUniqueId)<br/>Mark DeliveryEditSync SYNCED / UNCHANGED"]
    L -- "400 uneditable / unsupported" --> O{"EDIT_FAILURE_FALLBACK_POLICY"}
    O -- "record_only (default)" --> P["Record SKIPPED / FAILED<br/>(Never delete/repost automatically)"]
    O -- "send_correction_reply" --> Q["Send reply to original destination message<br/>Mark FALLBACK_APPLIED"]
    O -- "delete_and_resend<br/>(non-album, age <= 48h,<br/>delete succeeds first)" --> R["Delete old message(s) first,<br/>resend updated post, update mapping<br/>Mark FALLBACK_APPLIED"]
```

---

## 2. Durable Message Mapping & Audit Tables

Posta **never** assumes that a destination channel's `message_id` equals the source channel's `message_id`. Every delivered post (and every individual item inside a delivered media album) writes an explicit, tenant-scoped `MessageSyncMapping` row in PostgreSQL (`prisma/schema.prisma`):

### `message_sync_mappings` (`MessageSyncMapping`)

| Column | Purpose |
| :--- | :--- |
| `userId` | Owner user ID (strict tenant isolation on all lookups and updates). |
| `sourceId`, `incomingMessageId`, `deliveryId`, `destinationId` | Complete lineage connecting the source post, delivery record, and destination channel. |
| `sourceTelegramChannelId`, `sourceTelegramMessageId`, `sourceMediaGroupId` | Source Telegram identifiers (including media group membership for album items). |
| `destinationTelegramChannelId`, `destinationTelegramMessageId` | Exact destination channel ID and Telegram `message_id` returned at delivery time. |
| `destinationOverflowMessageIds` | Ordered JSON array of continuation or overflow-caption reply message IDs (for messages > 4,096 chars or captions > 1,024 chars). |
| `destinationMediaGroupId` | Destination `media_group_id` if the message belongs to a published album. |
| `originalMessageType` | The `IncomingMessageType` currently published in the destination channel. |
| `lastSyncedMediaFileUniqueId` | Telegram `file_unique_id` currently published in the destination, used to distinguish caption-only edits (`editMessageCaption`) from actual media replacements (`editMessageMedia`). |
| `lastSyncedEditFingerprint`, `lastSyncedEditVersion` | Idempotency markers recording the exact source content/media revision currently live in that destination. |
| `deliveredAt`, `lastEditedAt` | Timestamps used for auditing and enforcing Telegram's 48-hour deletion safeguard window. |

Unique constraint: `@@unique([userId, incomingMessageId, destinationId])`.

### `delivery_edit_syncs` (`DeliveryEditSync`)

Tracks every individual edit synchronization attempt per `(userId, incomingMessageId, destinationId, editFingerprint)` with full status lifecycle (`PENDING`, `QUEUED`, `SYNCING`, `SYNCED`, `UNCHANGED`, `SKIPPED`, `FALLBACK_APPLIED`, `RETRYING`, `FAILED`, `UNCERTAIN`), recorded `editOperation`, `fallbackPolicy`, `resultingDestinationMessageId`, `attemptCount`, `errorCode`, `lastError`, and `syncedAt`.

---

## 3. Idempotency & Duplicate Edit Protection

Telegram can re-deliver identical `edited_channel_post` updates (or emit updates with no meaningful content/media change, such as reaction/view changes). Posta enforces multi-layer idempotency:

1. **Semantic `editFingerprint` (SHA-256)** computed in `src/telegram/updates/channel-post.parser.ts` over:
   - `messageType`, `textContent`, `captionContent`, serialized `entities` & `captionEntities`, `media.kind`, `media.fileUniqueId`, `media.fileId`, `hasMediaSpoiler`, and `showCaptionAboveMedia`.
2. **Ingestion deduplication (`IncomingMessageRepository.recordEditedIdempotently`):**
   - Rejects identical `telegramUpdateId` OR identical `editFingerprint` immediately with `outcome: 'duplicate'`—creating zero outbox events, zero translation jobs, and zero Telegram API calls.
3. **Per-destination deduplication (`Stage 2`):**
   - Skips any destination whose `MessageSyncMapping.lastSyncedEditFingerprint === editFingerprint`.
   - Deduplicates `DeliveryEditSync` rows via `@@unique([userId, incomingMessageId, destinationId, editFingerprint])`.
4. **Superseded-edit protection (`Stage 2`, `Stage 3`, `Stage 4b`):**
   - If a newer edit increments `IncomingMessage.editVersion` (or updates `contentFingerprint`) before an older edit finishes translating or syncing, the older edit is cleanly marked `SKIPPED` (`SUPERSEDED_BY_NEWER_EDIT`) so stale content never overwrites a newer edit and never poisons the translation cache.
5. **Telegram `400 Bad Request: message is not modified`:**
   - Classified as `TelegramMessageNotModifiedError` and recorded cleanly as `EditSyncStatus.UNCHANGED` (updating `lastSyncedEditFingerprint`), never retried or marked failed.

---

## 4. Telegram Bot API Support Matrix & Documented Limitations

Posta strictly respects Telegram Bot API rules and never claims in-place editing where Telegram forbids it:

| Source Edit Scenario | Telegram Bot API Method | Behavior in Posta |
| :--- | :--- | :--- |
| Text post (`TEXT` → `TEXT`) | `editMessageText` | Edits primary message in HTML mode. Updates existing >4,096-char continuation parts in place and appends reply parts if edited text grows longer. |
| Media caption edit (`PHOTO`, `VIDEO`, `DOCUMENT`, `AUDIO`, `ANIMATION`, `VOICE`) with unchanged `file_unique_id` | `editMessageCaption` | Edits caption in place (supports clearing caption to empty string and `show_caption_above_media`). For >1,024-char translated captions, clears inline caption and updates/creates overflow reply message(s) without silent truncation. |
| Standalone media replacement (`PHOTO`, `VIDEO`, `DOCUMENT`, `AUDIO`, `ANIMATION`) | `editMessageMedia` | Replaces media via same-bot `file_id` reuse with translated caption & spoiler/metadata flags. |
| Album item caption edit | `editMessageCaption` | Uses the individual album item's `MessageSyncMapping` (`destinationTelegramMessageId`) to edit only that album item's caption. |
| Album item media replacement (same compatible family: `PHOTO`/`VIDEO`, `DOCUMENT`, or `AUDIO`) | `editMessageMedia` | Permitted by Telegram Bot API within compatible album families; verified before calling Telegram. |
| Album item media replacement across incompatible families (e.g., `PHOTO` → `DOCUMENT` or `ANIMATION`) | **Unsupported by Telegram Bot API** | Rejected immediately with `TelegramEditUnsupportedError` (`EditSyncStatus.SKIPPED` under `record_only`). |
| Adding or removing items in an already-published media album | **Unsupported by Telegram Bot API** | Telegram Bot API provides no method to add/remove items from a sent `media_group_id`. |
| `TEXT` ↔ Media conversion (adding media to a text post or stripping media into text) | **Unsupported by Telegram Bot API** | Rejected immediately with `TelegramEditUnsupportedError`. |
| `STICKER` or `VIDEO_NOTE` edits | **Unsupported by Telegram Bot API** | Stickers and round video notes have no editable text/caption and cannot be edited via `editMessageMedia`. Rejected with `TelegramEditUnsupportedError`. |
| `VOICE` audio file replacement | **Unsupported by Telegram Bot API** | Voice captions can be edited via `editMessageCaption`, but `InputMedia` has no `voice` type for `editMessageMedia`. Rejected with `TelegramEditUnsupportedError`. |
| Destination message deleted manually or edited outside Telegram's allowed window (`message can't be edited`, `MESSAGE_EDIT_TIME_EXPIRED`, `message to edit not found`) | **Rejected by Telegram (`400 Bad Request`)** | Classified as `TelegramEditNotAllowedError`. Never revokes channel posting permissions; applies configured fallback policy (`record_only` by default). |
| Bot removed / demoted in destination channel (`403 Forbidden`, `not enough rights`) | **Rejected by Telegram** | Classified as permanent access/permission error; marks ONLY that user's destination as `PERMISSION_ERROR` (`botCanPost = false`) without affecting other users or destinations. |
| Post edited before source channel had a prior delivery (edit after previous `DeliveryStatus.FAILED`) | `sendMessage` / media send | When `EDIT_RESEND_AFTER_FAILURE_ENABLED=true` (default) and the prior standalone `Delivery` is `FAILED` (never `UNCERTAIN` or `DELIVERED`) while the destination is `ACTIVE` + `botCanPost`, Posta publishes the latest edited post and creates its `MessageSyncMapping` so future edits synchronize in place. |

---

## 5. Fallback Policies & Safeguards

Controlled via environment configuration (`.env`):

- `EDIT_FAILURE_FALLBACK_POLICY` (default: **`record_only`**):
  1. **`record_only` (safe default):** Records `EditSyncStatus.SKIPPED` (for unsupported Bot API edit transitions) or `EditSyncStatus.FAILED` + `DeadLetterJob` (for `TelegramEditNotAllowedError`). Never deletes or re-posts channel messages automatically.
  2. **`send_correction_reply`:** When an edit fails with `TelegramEditNotAllowedError` (and the original message still exists) or `TelegramEditUnsupportedError`, posts a formatted reply referencing the original destination `message_id` (`reply_parameters`) and marks `EditSyncStatus.FALLBACK_APPLIED`.
  3. **`delete_and_resend` (opt-in with strict safeguards):**
     - **Refused for media group items** (`destinationMediaGroupId !== null`) so a single-item edit never breaks an album layout.
     - **Age-guarded** by `EDIT_DELETE_RESEND_MAX_AGE_HOURS` (default `48`, strictly capped at Telegram's 48-hour `deleteMessage` limit).
     - **Delete-before-send invariant:** Deletes the original destination message (and any overflow reply messages) FIRST. If `deleteMessage` fails for any reason other than the message already being deleted, the resend is **aborted** so duplicate channel broadcasts are never created.
     - On success, updates `MessageSyncMapping.destinationTelegramMessageId` and `destinationOverflowMessageIds` to the newly published message IDs so subsequent edits continue updating in place.
- `EDIT_RESEND_AFTER_FAILURE_ENABLED` (default: **`true`**): Allows editing a previously `FAILED` standalone post to publish the edited version to active, posting-verified destinations and initialize a `MessageSyncMapping`. Never resends `UNCERTAIN` deliveries.
- `EDIT_DELETE_RESEND_MAX_AGE_HOURS` (default: **`48`**, range `1..48`): Upper age bound for the safeguarded `delete_and_resend` fallback.

---

## 6. Verification

- **Unit tests:** [`tests/distribution/edit-synchronization.test.ts`](../tests/distribution/edit-synchronization.test.ts) — covers semantic edit fingerprinting, `editMessageText` (+ >4,096 continuation edits), `editMessageCaption` (+ >1,024 overflow edits), `editMessageMedia` (+ album compatibility guards), `message is not modified` idempotency, unsupported message types/conversions, and all 3 fallback policies with safety guards.
- **Live PostgreSQL + Redis + BullMQ integration tests:** [`tests/distribution/edit-synchronization.integration.test.ts`](../tests/distribution/edit-synchronization.integration.test.ts) — verifies end-to-end text edits, caption edits, media edits, multiple destination edits (reusing translations per language), multi-user shared-source strict tenant isolation, failed destination edit (`record_only` and safeguarded `delete_and_resend`), repeated edit update idempotency, and edit recovery after a prior delivery failure.
