import type { Update } from 'telegraf/types';
import { describe, expect, it, vi } from 'vitest';
import { ALLOWED_UPDATES } from '../../src/bot/index.js';
import { createLogger } from '../../src/config/logger.js';
import { IncomingMessageType } from '../../src/generated/prisma/client.js';
import { parseChannelPostUpdate } from '../../src/telegram/updates/channel-post.parser.js';
import {
  createSafePoller,
  type PollingTelegramClient,
} from '../../src/telegram/updates/safe-poller.js';
import { DurableReceiptError } from '../../src/utils/errors.js';

const BASE_CHANNEL_CHAT = {
  id: -1001234567890,
  type: 'channel' as const,
  title: 'Breaking Tech',
  username: 'breaking_tech',
};

describe('parseChannelPostUpdate', () => {
  it('parses text, photo (with media_group_id), video, document, and edited channel posts', () => {
    const textResult = parseChannelPostUpdate({
      update_id: 1001,
      channel_post: {
        message_id: 50,
        date: 1_760_000_000,
        chat: BASE_CHANNEL_CHAT,
        text: 'Hello distributed channels',
        entities: [{ type: 'bold', offset: 0, length: 5 }],
      },
    });
    expect(textResult.ok).toBe(true);
    if (textResult.ok) {
      expect(textResult.post.updateKind).toBe('channel_post');
      expect(textResult.post.isEdited).toBe(false);
      expect(textResult.post.telegramChannelId).toBe('-1001234567890');
      expect(textResult.post.telegramMessageId).toBe('50');
      expect(textResult.post.telegramUpdateId).toBe('1001');
      expect(textResult.post.messageType).toBe(IncomingMessageType.TEXT);
      expect(textResult.post.textContent).toBe('Hello distributed channels');
      expect(textResult.post.contentFingerprint).toMatch(/^[a-f0-9]{64}$/);
    }

    const photoResult = parseChannelPostUpdate({
      update_id: 1002,
      channel_post: {
        message_id: 51,
        date: 1_760_000_010,
        chat: BASE_CHANNEL_CHAT,
        media_group_id: 'album_abc',
        caption: 'Photo caption',
        photo: [
          { file_id: 'small_id', file_unique_id: 'u_small', width: 90, height: 90 },
          {
            file_id: 'large_id',
            file_unique_id: 'u_large',
            width: 1280,
            height: 720,
            file_size: 45_000,
          },
        ],
      },
    });
    expect(photoResult.ok).toBe(true);
    if (photoResult.ok) {
      expect(photoResult.post.messageType).toBe(IncomingMessageType.PHOTO);
      expect(photoResult.post.media?.fileId).toBe('large_id');
      expect(photoResult.post.mediaGroupId).toBe('album_abc');
      expect(photoResult.post.captionContent).toBe('Photo caption');
    }

    const videoResult = parseChannelPostUpdate({
      update_id: 1003,
      channel_post: {
        message_id: 52,
        date: 1_760_000_020,
        chat: BASE_CHANNEL_CHAT,
        caption: 'Launch clip',
        video: {
          file_id: 'vid_1',
          file_unique_id: 'u_vid_1',
          width: 1920,
          height: 1080,
          duration: 32,
          mime_type: 'video/mp4',
        },
      },
    });
    expect(videoResult.ok).toBe(true);
    if (videoResult.ok) {
      expect(videoResult.post.messageType).toBe(IncomingMessageType.VIDEO);
      expect(videoResult.post.media?.fileId).toBe('vid_1');
      expect(videoResult.post.media?.duration).toBe(32);
    }

    const docResult = parseChannelPostUpdate({
      update_id: 1004,
      channel_post: {
        message_id: 53,
        date: 1_760_000_030,
        chat: BASE_CHANNEL_CHAT,
        caption: 'Release report',
        document: {
          file_id: 'doc_1',
          file_unique_id: 'u_doc_1',
          file_name: 'report.pdf',
          mime_type: 'application/pdf',
        },
      },
    });
    expect(docResult.ok).toBe(true);
    if (docResult.ok) {
      expect(docResult.post.messageType).toBe(IncomingMessageType.DOCUMENT);
      expect(docResult.post.media?.fileName).toBe('report.pdf');
    }

    const editedResult = parseChannelPostUpdate({
      update_id: 1005,
      edited_channel_post: {
        message_id: 50,
        date: 1_760_000_000,
        edit_date: 1_760_000_120,
        chat: BASE_CHANNEL_CHAT,
        text: 'Edited distributed channels text',
      },
    });
    expect(editedResult.ok).toBe(true);
    if (editedResult.ok) {
      expect(editedResult.post.updateKind).toBe('edited_channel_post');
      expect(editedResult.post.isEdited).toBe(true);
      expect(editedResult.post.sourceEditedAt).toEqual(new Date(1_760_000_120 * 1000));
    }
  });

  it('safely ignores channel service messages and non-channel updates', () => {
    const serviceResult = parseChannelPostUpdate({
      update_id: 2001,
      channel_post: {
        message_id: 99,
        date: 1_760_000_000,
        chat: BASE_CHANNEL_CHAT,
        new_chat_title: 'Renamed Channel',
      },
    });
    expect(serviceResult.ok).toBe(false);
    if (!serviceResult.ok) {
      expect(serviceResult.reason).toBe('SERVICE_MESSAGE_IGNORED');
    }

    const nonChannelResult = parseChannelPostUpdate({
      update_id: 2002,
      message: {
        message_id: 1,
        date: 1_760_000_000,
        chat: { id: 12345, type: 'private', first_name: 'Alice' },
        from: { id: 12345, is_bot: false, first_name: 'Alice' },
        text: 'hello',
      },
    });
    expect(nonChannelResult.ok).toBe(false);
    if (!nonChannelResult.ok) {
      expect(nonChannelResult.reason).toBe('NOT_A_CHANNEL_POST_UPDATE');
    }

    const privateEditedResult = parseChannelPostUpdate({
      update_id: 2003,
      edited_message: {
        message_id: 1,
        date: 1_760_000_000,
        edit_date: 1_760_000_050,
        chat: { id: 12345, type: 'private', first_name: 'Alice' },
        from: { id: 12345, is_bot: false, first_name: 'Alice' },
        text: 'edited private dm',
      },
    });
    expect(privateEditedResult.ok).toBe(false);
    if (!privateEditedResult.ok) {
      expect(privateEditedResult.reason).toBe('NOT_A_CHANNEL_POST_UPDATE');
    }
  });

  it('parses group and supergroup message and edited_message updates and ignores group service messages & commands', () => {
    const groupMsgResult = parseChannelPostUpdate({
      update_id: 3001,
      message: {
        message_id: 201,
        date: 1_760_000_100,
        chat: { id: -123456789, type: 'group', title: 'Private Ops Group' },
        from: { id: 42_001, is_bot: false, first_name: 'Alice' },
        text: 'Private group alert',
      },
    });
    expect(groupMsgResult.ok).toBe(true);
    if (groupMsgResult.ok) {
      expect(groupMsgResult.post.updateKind).toBe('message');
      expect(groupMsgResult.post.isEdited).toBe(false);
      expect(groupMsgResult.post.telegramChannelId).toBe('-123456789');
      expect(groupMsgResult.post.channelUsername).toBeNull();
      expect(groupMsgResult.post.textContent).toBe('Private group alert');
    }

    const editedSupergroupResult = parseChannelPostUpdate({
      update_id: 3002,
      edited_message: {
        message_id: 202,
        date: 1_760_000_100,
        edit_date: 1_760_000_190,
        chat: { id: -1004445556667, type: 'supergroup', title: 'Private Supergroup' },
        from: { id: 42_001, is_bot: false, first_name: 'Alice' },
        text: 'Edited supergroup announcement',
      },
    });
    expect(editedSupergroupResult.ok).toBe(true);
    if (editedSupergroupResult.ok) {
      expect(editedSupergroupResult.post.updateKind).toBe('edited_message');
      expect(editedSupergroupResult.post.isEdited).toBe(true);
      expect(editedSupergroupResult.post.telegramChannelId).toBe('-1004445556667');
      expect(editedSupergroupResult.post.sourceEditedAt).toEqual(new Date(1_760_000_190 * 1000));
    }

    const groupServiceResult = parseChannelPostUpdate({
      update_id: 3003,
      message: {
        message_id: 203,
        date: 1_760_000_200,
        chat: { id: -123456789, type: 'group', title: 'Private Ops Group' },
        from: { id: 42_001, is_bot: false, first_name: 'Alice' },
        new_chat_members: [{ id: 42_002, is_bot: false, first_name: 'Bob' }],
      },
    });
    expect(groupServiceResult.ok).toBe(false);
    if (!groupServiceResult.ok) {
      expect(groupServiceResult.reason).toBe('SERVICE_MESSAGE_IGNORED');
    }

    const groupCommandResult = parseChannelPostUpdate({
      update_id: 3004,
      message: {
        message_id: 204,
        date: 1_760_000_210,
        chat: { id: -1004445556667, type: 'supergroup', title: 'Private Supergroup' },
        from: { id: 42_001, is_bot: false, first_name: 'Alice' },
        text: '/destinations',
        entities: [{ offset: 0, length: 13, type: 'bot_command' }],
      },
    });
    expect(groupCommandResult.ok).toBe(false);
    if (!groupCommandResult.ok) {
      expect(groupCommandResult.reason).toBe('SERVICE_MESSAGE_IGNORED');
    }

    expect(ALLOWED_UPDATES).toEqual(
      expect.arrayContaining(['channel_post', 'edited_channel_post', 'message', 'edited_message']),
    );
  });
});

describe('createSafePoller offset durability', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });

  it('does not advance polling offset past an update that fails DurableReceiptError and redelivers it cleanly', async () => {
    const update101: Update = {
      update_id: 101,
      channel_post: {
        message_id: 1,
        date: 1_760_000_000,
        chat: BASE_CHANNEL_CHAT,
        text: 'first post',
      },
    };
    const update102: Update = {
      update_id: 102,
      channel_post: {
        message_id: 2,
        date: 1_760_000_005,
        chat: BASE_CHANNEL_CHAT,
        text: 'second post',
      },
    };

    const requestedOffsets: number[] = [];
    let pollCall = 0;
    let failedOnceOn102 = false;
    const acceptedIds: number[] = [];

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const telegram: PollingTelegramClient = {
      callApi: vi.fn<PollingTelegramClient['callApi']>((_method, payload, opts) => {
        if (payload.limit === 1 && payload.timeout === 0) {
          return Promise.resolve([]);
        }
        requestedOffsets.push(payload.offset ?? 0);
        pollCall += 1;

        if (pollCall === 1) {
          return Promise.resolve([update101, update102]);
        }
        if (pollCall === 2) {
          // Because update 102 failed durable receipt, offset MUST still be 102 so Telegram redelivers it!
          return Promise.resolve([update102]);
        }

        // Wait cleanly until stop() aborts polling.
        return new Promise<Update[]>((resolve) => {
          if (opts?.signal?.aborted) {
            resolve([]);
            return;
          }
          opts?.signal?.addEventListener(
            'abort',
            () => {
              resolve([]);
            },
            { once: true },
          );
        });
      }),
    };

    const poller = createSafePoller({
      telegram,
      allowedUpdates: ['channel_post', 'edited_channel_post'],
      logger,
      pollTimeoutSeconds: 1,
      baseRetryDelayMs: 20,
      maxRetryDelayMs: 50,
      handleUpdate: (update) => {
        if (update.update_id === 102 && !failedOnceOn102) {
          failedOnceOn102 = true;
          return Promise.reject(new DurableReceiptError('Simulated Neon DB blip'));
        }
        acceptedIds.push(update.update_id);
        if (update.update_id === 102) {
          resolveDone();
        }
        return Promise.resolve();
      },
    });

    poller.start();
    await donePromise;
    await poller.stop();

    expect(requestedOffsets.slice(0, 2)).toEqual([0, 102]);
    expect(acceptedIds).toEqual([101, 102]);
    expect(poller.getCommittedOffset()).toBe(103);
  });
});
