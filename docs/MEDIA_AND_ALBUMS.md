# Phase 13: Media, Photos, Videos, Documents and Album Distribution

This document covers the complete Telegram media and album distribution architecture implemented in Phase 13 across `src/telegram/updates/channel-post.parser.ts`, `src/repositories/`, `src/distribution/`, and `src/services/distribution/pipeline-stages.service.ts`.

---

## 1. Supported Media Matrix & Telegram Bot API Limitations

| Incoming Type | Telegram Send Method | Preserved Metadata | Caption Support | Album (`sendMediaGroup`) Support | Platform Limitations |
|---|---|---|---|---|---|
| `PHOTO` | `sendPhoto` | Highest-res `file_id`, `width`, `height`, `has_spoiler`, `show_caption_above_media` | Yes (≤ 1,024 chars; overflow chained via `sendMessage`) | Yes (mixable with `VIDEO`) | Up to 10 MB photo upload; `file_id` reuse avoids re-upload. |
| `VIDEO` | `sendVideo` | `file_id`, `width`, `height`, `duration`, `supports_streaming`, `has_spoiler`, `show_caption_above_media`, `fileName` | Yes (≤ 1,024 chars; overflow chained) | Yes (mixable with `PHOTO`) | Re-upload limited to 20 MB download / 50 MB upload on standard Bot API; `file_id` reuse works up to 2 GB. |
| `DOCUMENT` | `sendDocument` | `file_id`, `fileName`, `mimeType`, `fileSize` | Yes (≤ 1,024 chars; overflow chained) | Yes (`DOCUMENT`-only groups) | Telegram forbids mixing `DOCUMENT` with `PHOTO`/`VIDEO`/`AUDIO` in one `sendMediaGroup`. |
| `AUDIO` | `sendAudio` | `file_id`, `duration`, `title`, `performer`, `fileName`, `mimeType` | Yes (≤ 1,024 chars; overflow chained) | Yes (`AUDIO`-only groups) | Telegram forbids mixing `AUDIO` with `PHOTO`/`VIDEO`/`DOCUMENT` in one `sendMediaGroup`. |
| `VOICE` | `sendVoice` | `file_id`, `duration`, `mimeType` | Yes (≤ 1,024 chars; overflow chained) | No (standalone only) | Target chat may block voice messages (`VOICE_MESSAGES_FORBIDDEN`). |
| `VIDEO_NOTE` | `sendVideoNote` | `file_id`, `duration`, `length` | **No** (Telegram API forbids captions on round video notes) | No (standalone only) | If text is present, delivered separately as a reply `sendMessage`. |
| `ANIMATION` | `sendAnimation` | `file_id`, `width`, `height`, `duration`, `has_spoiler`, `show_caption_above_media`, `fileName` | Yes (≤ 1,024 chars; overflow chained) | No (standalone only) | Must be parsed before `document` because Telegram attaches both fields to GIFs. |
| `STICKER` | `sendSticker` | `file_id`, `emoji`, `setName`, `isAnimated`, `isVideo`, `width`, `height` | **No** (Telegram API forbids captions on stickers) | No (standalone only) | Static `.webp`, animated `.tgs`, and video `.webm` stickers supported by `file_id`. |
| `OTHER` | Rejected cleanly (`TelegramUnsupportedMediaError`) | — | — | No | Polls, locations, contacts, dice, games, paid media, and channel service messages are not blindly re-sent. |

### Key Telegram Bot API Constraints Documented & Handled
1. **Bot-Scoped `file_id`s**: Telegram `file_id`s are strictly tied to the bot token that received them and cannot be reused across different bots (`receivedByBotId !== currentBotId` guard).
2. **Standard Bot API File Transfer Caps**: Downloading via `getFile` is capped at **20 MB** and uploading is capped at **50 MB** on Telegram's hosted Bot API. By reusing `file_id` directly whenever valid for the bot and method, the bot transfers files up to 2 GB instantaneously with zero local disk or bandwidth overhead.
3. **Album Grouping Rules (`sendMediaGroup`)**:
   - Strictly requires **2–10 items** per call (a 1-item group falls back to the native single-media method; >10 items split cleanly without leaving a dangling 1-item tail, e.g. 11 → 9 + 2).
   - Compatible families only: `photo` + `video` can be combined (`visual` family); `document` groups only with `document`; `audio` groups only with `audio`. Mixed incompatible types are partitioned into consecutive ordered batches rather than failing Telegram validation.
4. **Caption Length Limit (1,024 UTF-16 chars)**: Translated captions exceeding 1,024 characters are **never silently truncated**; the media/album item is published cleanly and the full translated HTML caption is immediately sent as chained `sendMessage` reply(ies) anchored to the published item's `message_id`.
5. **Protected Content (`has_protected_content`)**: Recorded in `IncomingMessage.payloadJson` for visibility.

---

## 2. Safe Temporary File Handling (`media-temp-storage.ts`)

When direct `file_id` reuse is rejected by Telegram for a recoverable method/type mismatch and re-upload is necessary:
- [media-temp-storage.ts](file:///Users/Apple/Dev/posta/src/distribution/media-temp-storage.ts) creates an isolated `0o700` directory under `os.tmpdir()/posta-media-tmp`.
- Original filenames are sanitized (`sanitizeMediaFileName`) to strip path traversal (`..`, `/`, `\`) while preserving human-readable names and extensions for Telegram upload metadata.
- Size caps (`MEDIA_MAX_DOWNLOAD_BYTES=20MB`, `MEDIA_MAX_UPLOAD_BYTES=50MB`) are enforced **before** `getFile`, on `Content-Length`, and **during** streaming so oversized files fail fast with `TelegramMediaTooLargeError` without exhausting memory or disk.
- Every temporary file is unlinked unconditionally in `finally`, and `tempMediaLifecycleService` sweeps stale temporary files (`MEDIA_TEMP_TTL_MS=600000`) on startup and shutdown so no temporary media ever persists indefinitely.

---

## 3. Durable Album Grouping & Collection Strategy

Telegram delivers albums as multiple independent `channel_post` updates sharing `media_group_id`—potentially out of order, over several hundred milliseconds, and occasionally with duplicate updates.

```mermaid
flowchart LR
    U1["Update #1 (media_group_id=G)"] --> TX["PostgreSQL TX + FOR UPDATE on IncomingMediaGroup"]
    U2["Update #2 (media_group_id=G)"] --> TX
    U3["Duplicate Update #2"] -.->|Unique constraint skip| DUP["Ignored (Zero Duplication)"]
    TX -->|COLLECTING| OB["Single OutboxEvent<br/>next_attempt_at = sliding readyAt"]
    OB -->|After collection window| S1["Stage 1: Seal Album<br/>Sort by numeric telegramMessageId"]
    S1 --> S2["Stage 2: Per-User Distribution<br/>Create 1 Delivery + N DeliveryMediaItems"]
    S2 -->|Captioned items| S3["Stage 3: Translate Captions<br/>Multi-caption barrier"]
    S2 -->|No captions| S4["Stage 4: sendMediaGroup +<br/>Persist all destination message IDs"]
    S3 --> S4
    U4["Late Update #4 (after seal)"] --> TX
    TX -->|Already PROCESSED| FALLBACK["Standalone Fallback Job<br/>(Linked to Group, Never Dropped)"]
```

- **Crash-Durable Sliding Window**: Rather than volatile in-memory timers, `incoming_media_groups.ready_at` and the single `outbox_events.next_attempt_at` slide forward by `ALBUM_COLLECTION_WINDOW_MS` (default `1500ms`) on each arriving item, capped at `first_received_at + ALBUM_MAX_WAIT_MS` (default `6000ms`). If the process restarts mid-album, PostgreSQL retains the exact collection state.
- **Strict Ordering & Deduplication**: Album items are deduplicated by `@@unique([sourceId, telegramChannelId, telegramMessageId])` and sorted by numeric `BigInt(telegramMessageId)` ascending before distribution.
- **Late / Delayed Items**: If an album item arrives after the group has already sealed into `PROCESSING`/`PROCESSED`, it is still stored with its `incomingMediaGroupId` lineage and automatically enqueued for standalone fallback delivery so delayed items are never lost.
- **Multi-Caption Albums**: When an album contains captions on more than one item, each unique caption is translated per target language, and Stage 3 holds `DELIVERIES` enqueueing until every captioned item for that album and target language is `COMPLETED`.

---

## 4. Relational Delivery Tracking

Phase 13 migration [migration.sql](file:///Users/Apple/Dev/posta/prisma/migrations/20261121173000_add_media_types_and_album_tracking/migration.sql) adds full relational lineage:
- **`IncomingMediaGroup` (`incoming_media_groups`)**: Tracks source album status, item count, `firstReceivedAt`, `lastItemReceivedAt`, and `readyAt`.
- **`Delivery` (`deliveries`)**: Links `incomingMediaGroupId`, persists Telegram's returned `destinationMediaGroupId`, primary `telegramDestinationMessageId`, and ordered `telegramDestinationMessageIds` JSON array (including any overflow caption reply IDs).
- **`DeliveryMediaItem` (`delivery_media_items`)**: Stores the exact per-item mapping: `(deliveryId, itemOrder, incomingMessageId, sourceTelegramMessageId, mediaKind, translationId)` → `(destinationTelegramMessageId, destinationMediaGroupId)`.

---

## 5. Failure Handling & Partial Album Safety

- **Unsupported Media (`OTHER`)**: Classified as `TelegramUnsupportedMediaError` (`retryable: false`) → `FAILED` + `DeadLetterJob`, zero wasted retries.
- **Oversized Files (`413` / `file is too big` / pre-flight byte cap)**: Classified as `TelegramMediaTooLargeError` (`retryable: false`).
- **Chat Media Restrictions (`chat_send_photos_forbidden`, `voice_messages_forbidden`, etc.)**: Classified as `TelegramMediaRestrictionError` (`retryable: false`, does NOT revoke text-posting permission on the destination).
- **Partial Album Failures**: If batch 1 of a multi-batch album (or `sendMediaGroup` before an overflow caption reply) succeeds and a subsequent call fails, `TelegramDeliverySender` throws `TelegramPartialAlbumDeliveryError` containing every already-sent item receipt. The pipeline immediately persists all sent destination message IDs into `Delivery` and `DeliveryMediaItem`, marks the delivery `UNCERTAIN`, and writes a `DeadLetterJob` (`TELEGRAM_PARTIAL_ALBUM_DELIVERY`)—**never blindly retrying the entire album and double-posting already-published media**.

---

## 6. Live Integration Testing Against Real Telegram Channels

To run the real Telegram Bot API media & album smoke tests against your private test channel:

1. Add your bot as Administrator with **Post Messages** to a private test channel.
2. Configure `BOT_TOKEN` and `TEST_PRIVATE_DESTINATION_CHANNEL_ID=-100...` in `.env` (never commit `.env`).
3. Run:

```bash
npm run test:media:live
```

The live test publishes a real single photo, captioned photo, document with filename, multi-photo `sendMediaGroup` album, and long-caption (> 1,024 chars) overflow sequence to your private channel and verifies real Telegram message IDs and `media_group_id`.
