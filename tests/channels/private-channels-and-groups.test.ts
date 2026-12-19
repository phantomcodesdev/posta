import { Telegraf, Telegram, TelegramError as TelegrafApiError } from 'telegraf';
import type {
  Chat,
  ChatFromGetChat,
  ChatMember,
  InlineKeyboardMarkup,
  Update,
  UserFromGetMe,
} from 'telegraf/types';
import { describe, expect, it, vi } from 'vitest';
import { ALLOWED_UPDATES, createBotService, type BotContext } from '../../src/bot/index.js';
import { createInMemorySessionStore } from '../../src/bot/session/session.store.js';
import {
  buildFlowConfirmCallbackData,
  buildFlowLanguageCallbackData,
  buildMenuCallbackData,
} from '../../src/bot/validation/input.schemas.js';
import { parseEnv } from '../../src/config/env.js';
import { createLogger } from '../../src/config/logger.js';
import {
  DestinationStatus,
  IncomingMessageStatus,
  SourceStatus,
  UserStatus,
  type Destination,
  type IncomingMessage,
  type Source,
  type User,
} from '../../src/generated/prisma/client.js';
import type {
  CreateDestinationInput,
  DestinationRepository,
} from '../../src/repositories/destination.repository.js';
import type {
  IncomingMessageRepository,
  RecordIncomingMessageInput,
} from '../../src/repositories/incoming-message.repository.js';
import type {
  RegisterSourceInput,
  SourceRepository,
  UpdateSourceVerificationInput,
} from '../../src/repositories/source.repository.js';
import type { UpsertUserInput, UserRepository } from '../../src/repositories/user.repository.js';
import { createDestinationService } from '../../src/services/destination/destination.service.js';
import { createSourcePostIngestionService } from '../../src/services/source/source-post-ingestion.service.js';
import { createSourceService } from '../../src/services/source/source.service.js';
import { createUserService } from '../../src/services/user/user.service.js';
import {
  createTelegramPermissionVerifier,
  type TelegramChannelApi,
} from '../../src/telegram/permissions.js';
import { ConflictError, NotFoundError } from '../../src/utils/errors.js';

const MOCK_BOT_INFO: UserFromGetMe = {
  id: 888_444_222,
  is_bot: true,
  first_name: 'Posta Private & Group Bot',
  username: 'posta_privgrp_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

const USER_A_TG_NUM = 601_100_001;
const USER_B_TG_NUM = 601_100_002;
const USER_A_TG_ID = String(USER_A_TG_NUM);
const USER_B_TG_ID = String(USER_B_TG_NUM);

const CHATS = {
  publicChannel: {
    id: -1001112223331,
    type: 'channel' as const,
    title: 'Public Tech Channel',
    username: 'public_tech_chan',
  },
  privateChannel: {
    id: -1001112223332,
    type: 'channel' as const,
    title: 'Shared Private Signals',
  },
  publicSupergroup: {
    id: -1001112223333,
    type: 'supergroup' as const,
    title: 'Public Builders Group',
    username: 'public_builders_grp',
  },
  privateBasicGroup: {
    id: -412345678,
    type: 'group' as const,
    title: 'Private Core Group',
  },
  privateDestChanPt: {
    id: -1001112223334,
    type: 'channel' as const,
    title: 'Alice Private PT Channel',
  },
  privateDestSupergroupEs: {
    id: -1001112223335,
    type: 'supergroup' as const,
    title: 'Alice Private ES Supergroup',
  },
  privateDestBasicGroupFr: {
    id: -412345679,
    type: 'group' as const,
    title: 'Alice Private FR Group',
  },
  privateDestUserBDe: {
    id: -1001112223336,
    type: 'channel' as const,
    title: 'Bob Private DE Channel',
  },
  noPostChannel: {
    id: -1001112223337,
    type: 'channel' as const,
    title: 'No Post Rights Channel',
  },
  mutedGroup: {
    id: -412345680,
    type: 'group' as const,
    title: 'Muted Destination Group',
  },
  privacyBlockedGroup: {
    id: -412345681,
    type: 'group' as const,
    title: 'Non-Admin Privacy Group',
  },
  botNotAddedChannel: {
    id: -1001112223338,
    type: 'channel' as const,
    title: 'Bot Not Added Private Channel',
  },
} as const;

let updateSeq = 10_000;

function makePrivateTextUpdate(userNum: number, text: string, firstName: string): Update {
  const id = updateSeq++;
  const isCommand = text.startsWith('/');
  return {
    update_id: id,
    message: {
      message_id: id,
      date: Math.floor(Date.now() / 1000),
      chat: { id: userNum, type: 'private', first_name: firstName },
      from: { id: userNum, is_bot: false, first_name: firstName },
      text,
      ...(isCommand ? { entities: [{ offset: 0, length: text.length, type: 'bot_command' }] } : {}),
    },
  };
}

function makeCallbackUpdate(userNum: number, data: string, firstName: string): Update {
  const id = updateSeq++;
  return {
    update_id: id,
    callback_query: {
      id: `cb_u_${id}`,
      from: { id: userNum, is_bot: false, first_name: firstName },
      chat_instance: `ci_${userNum}`,
      data,
      message: {
        message_id: id,
        date: Math.floor(Date.now() / 1000),
        chat: { id: userNum, type: 'private', first_name: firstName },
        text: 'Menu',
      },
    },
  };
}

function makeAdminMember(
  userId: number,
  options: { canPostMessages?: boolean; includeChannelFields?: boolean } = {},
): ChatMember {
  const { canPostMessages = true, includeChannelFields = true } = options;
  return {
    status: 'administrator',
    user: { id: userId, is_bot: userId === MOCK_BOT_INFO.id, first_name: 'Admin' },
    can_be_edited: false,
    is_anonymous: false,
    can_manage_chat: true,
    can_delete_messages: false,
    can_manage_video_chats: false,
    can_restrict_members: false,
    can_promote_members: false,
    can_change_info: false,
    can_invite_users: false,
    ...(includeChannelFields ? { can_post_messages: canPostMessages } : {}),
  };
}

function createFullHarness() {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
  const env = parseEnv({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/posta',
    REDIS_URL: 'redis://localhost:6379',
    BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
  });

  const usersByTelegramId = new Map<string, User>();
  const sources: Source[] = [];
  const destinations: Destination[] = [];
  const incomingMessages: IncomingMessage[] = [];
  let userSeq = 1;
  let sourceSeq = 1;
  let destSeq = 1;
  let incomingSeq = 1;

  const userRepository: UserRepository = {
    upsertByTelegramUserId: vi.fn((input: UpsertUserInput) => {
      const existing = usersByTelegramId.get(input.telegramUserId);
      const now = new Date();
      if (existing) {
        const updated: User = {
          ...existing,
          username: input.username !== undefined ? input.username : existing.username,
          firstName: input.firstName !== undefined ? input.firstName : existing.firstName,
          updatedAt: now,
        };
        usersByTelegramId.set(input.telegramUserId, updated);
        return Promise.resolve(updated);
      }
      const created: User = {
        id: `usr_${userSeq++}`,
        telegramUserId: input.telegramUserId,
        username: input.username ?? null,
        firstName: input.firstName ?? null,
        status: UserStatus.ACTIVE,
        createdAt: now,
        updatedAt: now,
      };
      usersByTelegramId.set(input.telegramUserId, created);
      return Promise.resolve(created);
    }),
    findById: vi.fn((userId: string) => {
      const found = [...usersByTelegramId.values()].find((u) => u.id === userId);
      return Promise.resolve(found ? { ...found, settings: null } : null);
    }),
    findByTelegramUserId: vi.fn((tgId: string) => {
      const found = usersByTelegramId.get(tgId);
      return Promise.resolve(found ? { ...found, settings: null } : null);
    }),
    updateStatus: vi.fn(() => Promise.reject(new Error('not used'))),
    upsertSettings: vi.fn(() => Promise.reject(new Error('not used'))),
    getSettings: vi.fn(() => Promise.resolve(null)),
  };

  const sourceRepository: SourceRepository = {
    registerActiveForUser: vi.fn((input: RegisterSourceInput) => {
      const existingActive = sources.find((s) => s.activeOwnerUserId === input.userId);
      if (existingActive) {
        return Promise.reject(
          new ConflictError('User already has an active source', 'ACTIVE_SOURCE_ALREADY_EXISTS'),
        );
      }
      const now = new Date();
      const created: Source = {
        id: `src_${sourceSeq++}`,
        userId: input.userId,
        activeOwnerUserId: input.userId,
        telegramChannelId: input.telegramChannelId,
        title: input.title,
        username: input.username ?? null,
        status: SourceStatus.ACTIVE,
        verifiedAt: input.verifiedAt ?? now,
        createdAt: now,
        updatedAt: now,
      };
      sources.push(created);
      return Promise.resolve(created);
    }),
    replaceActiveForUser: vi.fn((input: RegisterSourceInput) => {
      const existingIdx = sources.findIndex((s) => s.activeOwnerUserId === input.userId);
      let previousSource: Source | null = null;
      if (existingIdx >= 0) {
        const current = sources[existingIdx];
        if (current) {
          previousSource = {
            ...current,
            status: SourceStatus.REMOVED,
            activeOwnerUserId: null,
            updatedAt: new Date(),
          };
          sources[existingIdx] = previousSource;
        }
      }
      const now = new Date();
      const newSource: Source = {
        id: `src_${sourceSeq++}`,
        userId: input.userId,
        activeOwnerUserId: input.userId,
        telegramChannelId: input.telegramChannelId,
        title: input.title,
        username: input.username ?? null,
        status: SourceStatus.ACTIVE,
        verifiedAt: input.verifiedAt ?? now,
        createdAt: now,
        updatedAt: now,
      };
      sources.push(newSource);
      return Promise.resolve({ previousSource, newSource });
    }),
    findActiveByUserId: vi.fn((userId: string) =>
      Promise.resolve(sources.find((s) => s.activeOwnerUserId === userId) ?? null),
    ),
    findByIdForUser: vi.fn((sourceId: string, userId: string) =>
      Promise.resolve(sources.find((s) => s.id === sourceId && s.userId === userId) ?? null),
    ),
    findActiveByTelegramChannelId: vi.fn(() => Promise.resolve([])),
    findActiveIngestionBindingsByTelegramChannelId: vi.fn((telegramChannelId: string) => {
      const matched = sources
        .filter(
          (s) => s.telegramChannelId === telegramChannelId && s.status === SourceStatus.ACTIVE,
        )
        .map((s) => {
          const owner = [...usersByTelegramId.values()].find((u) => u.id === s.userId);
          return {
            id: s.id,
            userId: s.userId,
            telegramChannelId: s.telegramChannelId,
            telegramUserId: owner?.telegramUserId ?? '0',
            activeDestinationCount: destinations.filter(
              (d) => d.userId === s.userId && d.status === DestinationStatus.ACTIVE,
            ).length,
          };
        });
      return Promise.resolve(matched);
    }),
    updateVerificationForUser: vi.fn((input: UpdateSourceVerificationInput) => {
      const idx = sources.findIndex((s) => s.id === input.sourceId && s.userId === input.userId);
      const existing = idx >= 0 ? sources[idx] : undefined;
      if (!existing) {
        return Promise.reject(new NotFoundError('Source not found', 'SOURCE_NOT_FOUND'));
      }
      const updated: Source = {
        ...existing,
        status: input.status === 'ACTIVE' ? SourceStatus.ACTIVE : SourceStatus.PERMISSION_ERROR,
        title: input.title ?? existing.title,
        username: input.username !== undefined ? input.username : existing.username,
        verifiedAt: input.verifiedAt ?? existing.verifiedAt,
        updatedAt: new Date(),
      };
      sources[idx] = updated;
      return Promise.resolve(updated);
    }),
    updateStatusForUser: vi.fn(() => Promise.reject(new Error('not used'))),
    deactivateActiveForUser: vi.fn((userId: string) => {
      const idx = sources.findIndex((s) => s.activeOwnerUserId === userId);
      const existing = idx >= 0 ? sources[idx] : undefined;
      if (!existing) {
        return Promise.resolve(null);
      }
      const removed: Source = {
        ...existing,
        status: SourceStatus.REMOVED,
        activeOwnerUserId: null,
        updatedAt: new Date(),
      };
      sources[idx] = removed;
      return Promise.resolve(removed);
    }),
  };

  const destinationRepository: DestinationRepository = {
    createForUser: vi.fn((input: CreateDestinationInput) => {
      const dup = destinations.find(
        (d) => d.userId === input.userId && d.telegramChannelId === input.telegramChannelId,
      );
      if (dup) {
        return Promise.reject(new ConflictError('Duplicate destination', 'DUPLICATE_DESTINATION'));
      }
      const now = new Date();
      const created: Destination = {
        id: `dst_${destSeq++}`,
        userId: input.userId,
        telegramChannelId: input.telegramChannelId,
        title: input.title,
        username: input.username ?? null,
        targetLanguage: input.targetLanguage.toLowerCase(),
        status: DestinationStatus.ACTIVE,
        botCanPost: input.botCanPost ?? false,
        lastVerifiedAt: input.lastVerifiedAt ?? now,
        createdAt: now,
        updatedAt: now,
      };
      destinations.push(created);
      return Promise.resolve(created);
    }),
    listByUserId: vi.fn((userId: string) =>
      Promise.resolve(destinations.filter((d) => d.userId === userId)),
    ),
    listActiveByUserId: vi.fn((userId: string) =>
      Promise.resolve(
        destinations.filter((d) => d.userId === userId && d.status === DestinationStatus.ACTIVE),
      ),
    ),
    findByIdForUser: vi.fn((destinationId: string, userId: string) =>
      Promise.resolve(
        destinations.find((d) => d.id === destinationId && d.userId === userId) ?? null,
      ),
    ),
    findByTelegramChannelIdForUser: vi.fn((telegramChannelId: string, userId: string) =>
      Promise.resolve(
        destinations.find(
          (d) => d.telegramChannelId === telegramChannelId && d.userId === userId,
        ) ?? null,
      ),
    ),
    updateLanguageForUser: vi.fn(() => Promise.reject(new Error('not used'))),
    updateStatusForUser: vi.fn(() => Promise.reject(new Error('not used'))),
    updateVerificationForUser: vi.fn(() => Promise.reject(new Error('not used'))),
    deleteForUser: vi.fn(() => Promise.resolve(true)),
  };

  const makeIncomingRecord = (input: RecordIncomingMessageInput): IncomingMessage => {
    const now = new Date();
    return {
      id: `im_${incomingSeq++}`,
      userId: input.userId,
      sourceId: input.sourceId,
      incomingMediaGroupId: null,
      telegramChannelId: input.telegramChannelId,
      telegramMessageId: input.telegramMessageId,
      telegramUpdateId: input.telegramUpdateId ?? null,
      mediaGroupId: input.mediaGroupId ?? null,
      messageType: input.messageType,
      textContent: input.textContent ?? null,
      captionContent: input.captionContent ?? null,
      contentFingerprint: input.contentFingerprint ?? null,
      editFingerprint: input.editFingerprint ?? null,
      editVersion: 0,
      payloadJson: (input.payloadJson ?? null) as IncomingMessage['payloadJson'],
      status: IncomingMessageStatus.RECEIVED,
      sourcePublishedAt: input.sourcePublishedAt ?? now,
      sourceEditedAt: input.sourceEditedAt ?? null,
      receivedAt: now,
      processedAt: null,
      contentPurgedAt: null,
      createdAt: now,
      updatedAt: now,
    };
  };

  const incomingMessageRepository: IncomingMessageRepository = {
    recordIdempotently: vi.fn((input: RecordIncomingMessageInput) => {
      const existing = incomingMessages.find(
        (m) =>
          m.userId === input.userId &&
          m.telegramChannelId === input.telegramChannelId &&
          m.telegramMessageId === input.telegramMessageId,
      );
      if (existing) {
        return Promise.resolve({ created: false, message: existing });
      }
      const created = makeIncomingRecord(input);
      incomingMessages.push(created);
      return Promise.resolve({ created: true, message: created });
    }),
    recordBatchIdempotently: vi.fn((inputs: readonly RecordIncomingMessageInput[]) => {
      const results = inputs.map((input) => {
        const existing = incomingMessages.find(
          (m) =>
            m.userId === input.userId &&
            m.telegramChannelId === input.telegramChannelId &&
            m.telegramMessageId === input.telegramMessageId,
        );
        if (existing) {
          return {
            userId: input.userId,
            sourceId: input.sourceId,
            incomingMessageId: existing.id,
            created: false,
          };
        }
        const created = makeIncomingRecord(input);
        incomingMessages.push(created);
        return {
          userId: input.userId,
          sourceId: input.sourceId,
          incomingMessageId: created.id,
          created: true,
        };
      });
      return Promise.resolve(results);
    }),
    recordEditedIdempotently: vi.fn((input: RecordIncomingMessageInput) => {
      const idx = incomingMessages.findIndex(
        (m) =>
          m.userId === input.userId &&
          m.telegramChannelId === input.telegramChannelId &&
          m.telegramMessageId === input.telegramMessageId,
      );
      const existing = idx >= 0 ? incomingMessages[idx] : undefined;
      if (!existing) {
        const created = makeIncomingRecord(input);
        incomingMessages.push(created);
        return Promise.resolve({ outcome: 'created' as const, message: created });
      }
      const updated: IncomingMessage = {
        ...existing,
        textContent: input.textContent ?? null,
        captionContent: input.captionContent ?? null,
        sourceEditedAt: input.sourceEditedAt ?? new Date(),
        editFingerprint: input.editFingerprint ?? existing.editFingerprint,
        editVersion: existing.editVersion + 1,
        updatedAt: new Date(),
      };
      incomingMessages[idx] = updated;
      return Promise.resolve({ outcome: 'edited_updated' as const, message: updated });
    }),
    findById: vi.fn(() => Promise.resolve(null)),
    findByIdForUser: vi.fn(() => Promise.resolve(null)),
    listByMediaGroupForUser: vi.fn(() => Promise.resolve([])),
    markQueuedIfReceived: vi.fn(() => Promise.resolve(true)),
    markQueuedBatchIfReceived: vi.fn(() => Promise.resolve(0)),
    updateStatusForUser: vi.fn(() => Promise.reject(new Error('not used'))),
    findRecoverable: vi.fn(() => Promise.resolve([])),
  };

  const telegramApi: TelegramChannelApi = {
    getMe: vi.fn(() => Promise.resolve(MOCK_BOT_INFO)),
    getChat: vi.fn((chatId: number | string) => {
      const normalized = String(chatId);
      if (normalized === String(CHATS.botNotAddedChannel.id)) {
        return Promise.reject(
          new TelegrafApiError({ error_code: 400, description: 'Bad Request: chat not found' }),
        );
      }

      for (const entry of Object.values(CHATS)) {
        const entryUsername = 'username' in entry ? entry.username : undefined;
        if (
          normalized === String(entry.id) ||
          (entryUsername !== undefined && normalized === `@${entryUsername}`)
        ) {
          const chatObj: Record<string, unknown> = {
            id: entry.id,
            type: entry.type,
            title: entry.title,
          };
          if (entryUsername !== undefined) {
            chatObj['username'] = entryUsername;
          }
          if (entry.id === CHATS.mutedGroup.id) {
            chatObj['permissions'] = { can_send_messages: false };
          }
          return Promise.resolve(chatObj as unknown as ChatFromGetChat);
        }
      }

      return Promise.reject(
        new TelegrafApiError({ error_code: 400, description: 'Bad Request: chat not found' }),
      );
    }),
    getChatMember: vi.fn((chatId: number | string, userId: number) => {
      const normalized = String(chatId);
      if (
        userId === USER_B_TG_NUM &&
        (normalized === String(CHATS.privateBasicGroup.id) ||
          normalized === String(CHATS.privateDestChanPt.id))
      ) {
        return Promise.resolve({
          status: 'member',
          user: { id: userId, is_bot: false, first_name: 'Bob' },
        } as ChatMember);
      }
      if (userId === USER_A_TG_NUM && normalized === String(CHATS.privateDestUserBDe.id)) {
        return Promise.resolve({
          status: 'left',
          user: { id: userId, is_bot: false, first_name: 'Alice' },
        } as ChatMember);
      }
      if (userId === MOCK_BOT_INFO.id && normalized === String(CHATS.noPostChannel.id)) {
        return Promise.resolve(
          makeAdminMember(MOCK_BOT_INFO.id, {
            canPostMessages: false,
            includeChannelFields: true,
          }),
        );
      }
      if (
        userId === MOCK_BOT_INFO.id &&
        (normalized === String(CHATS.mutedGroup.id) ||
          normalized === String(CHATS.privacyBlockedGroup.id))
      ) {
        return Promise.resolve({ status: 'member', user: MOCK_BOT_INFO } as ChatMember);
      }

      const isGroup =
        normalized === String(CHATS.publicSupergroup.id) ||
        normalized === String(CHATS.privateBasicGroup.id) ||
        normalized === String(CHATS.privateDestSupergroupEs.id) ||
        normalized === String(CHATS.privateDestBasicGroupFr.id) ||
        normalized === String(CHATS.mutedGroup.id) ||
        normalized === String(CHATS.privacyBlockedGroup.id);

      return Promise.resolve(
        makeAdminMember(userId, {
          canPostMessages: !isGroup,
          includeChannelFields: !isGroup,
        }),
      );
    }),
  };

  const permissionVerifier = createTelegramPermissionVerifier(telegramApi, logger);
  const sourceService = createSourceService({
    sourceRepository,
    permissionVerifier,
    logger,
  });
  const destinationService = createDestinationService({
    destinationRepository,
    sourceRepository,
    permissionVerifier,
    logger,
  });
  const sourcePostIngestionService = createSourcePostIngestionService({
    sourceRepository,
    incomingMessageRepository,
    logger,
  });

  const sessionStore = createInMemorySessionStore();
  const bot = new Telegraf<BotContext>(env.BOT_TOKEN);
  const sentMessages: Array<{ chatId: string; text: string; replyMarkup?: InlineKeyboardMarkup }> =
    [];

  vi.spyOn(bot.telegram, 'getMe').mockResolvedValue(MOCK_BOT_INFO);
  vi.spyOn(bot.telegram, 'deleteWebhook').mockResolvedValue(true);
  vi.spyOn(Telegram.prototype, 'callApi').mockImplementation(((
    method: string,
    payload: Record<string, unknown>,
    extra?: { signal?: AbortSignal },
  ) => {
    if (method === 'getUpdates') {
      return new Promise<Update[]>((resolve) => {
        if (extra?.signal?.aborted) {
          resolve([]);
          return;
        }
        extra?.signal?.addEventListener(
          'abort',
          () => {
            resolve([]);
          },
          { once: true },
        );
      });
    }
    if (method === 'sendMessage') {
      const chatId =
        typeof payload['chat_id'] === 'string' || typeof payload['chat_id'] === 'number'
          ? String(payload['chat_id'])
          : '';
      const text = typeof payload['text'] === 'string' ? payload['text'] : '';
      const markup = payload['reply_markup'] as InlineKeyboardMarkup | undefined;
      sentMessages.push({ chatId, text, ...(markup ? { replyMarkup: markup } : {}) });
      return Promise.resolve({
        message_id: sentMessages.length,
        date: Math.floor(Date.now() / 1000),
        chat: { id: Number(chatId), type: 'private' } as Chat,
        text,
      });
    }
    return Promise.resolve(true);
  }) as typeof Telegram.prototype.callApi);

  const botService = createBotService({
    env,
    logger,
    userService: createUserService(userRepository),
    sourceService,
    destinationService,
    sourcePostIngestionService,
    sessionStore,
    botInstance: bot,
  });

  return {
    bot,
    botService,
    sessionStore,
    sentMessages,
    sourceService,
    destinationService,
    sources,
    destinations,
    incomingMessages,
    usersByTelegramId,
  };
}

describe('Private Telegram channels and groups end-to-end registration, verification, ingestion & isolation', () => {
  it('supports public channels, private channels, public/private groups, shared sources, multi-language private destinations, group updates, and strict tenant isolation', async () => {
    const {
      bot,
      botService,
      sessionStore,
      sentMessages,
      sourceService,
      destinationService,
      sources,
      destinations,
      incomingMessages,
      usersByTelegramId,
    } = createFullHarness();

    await botService.start();

    try {
      expect(ALLOWED_UPDATES).toEqual(
        expect.arrayContaining([
          'channel_post',
          'edited_channel_post',
          'message',
          'edited_message',
        ]),
      );

      // 1. User A registers PUBLIC channel via https://t.me/... link
      await bot.handleUpdate(makePrivateTextUpdate(USER_A_TG_NUM, '/start', 'Alice'));
      await bot.handleUpdate(
        makeCallbackUpdate(USER_A_TG_NUM, buildMenuCallbackData('connect_src'), 'Alice'),
      );
      await bot.handleUpdate(
        makePrivateTextUpdate(
          USER_A_TG_NUM,
          `https://t.me/${CHATS.publicChannel.username}`,
          'Alice',
        ),
      );
      const pubSession = await sessionStore.get(USER_A_TG_ID);
      expect(pubSession?.step).toBe('connect_source:awaiting_confirmation');
      await bot.handleUpdate(
        makeCallbackUpdate(
          USER_A_TG_NUM,
          buildFlowConfirmCallbackData(pubSession?.flowId ?? '', 'yes'),
          'Alice',
        ),
      );
      const userA = usersByTelegramId.get(USER_A_TG_ID);
      if (!userA) {
        throw new Error('Expected User A');
      }
      expect(sources.find((s) => s.activeOwnerUserId === userA.id)?.telegramChannelId).toBe(
        String(CHATS.publicChannel.id),
      );

      // 2. User A replaces source with PUBLIC SUPERGROUP (@public_builders_grp)
      await bot.handleUpdate(
        makeCallbackUpdate(USER_A_TG_NUM, buildMenuCallbackData('src_replace'), 'Alice'),
      );
      await bot.handleUpdate(
        makePrivateTextUpdate(USER_A_TG_NUM, `@${CHATS.publicSupergroup.username}`, 'Alice'),
      );
      const pubGrpSession = await sessionStore.get(USER_A_TG_ID);
      expect(pubGrpSession?.step).toBe('connect_source:awaiting_confirmation');
      expect(sentMessages.at(-1)?.text).toContain('Public Supergroup');
      await bot.handleUpdate(
        makeCallbackUpdate(
          USER_A_TG_NUM,
          buildFlowConfirmCallbackData(pubGrpSession?.flowId ?? '', 'yes'),
          'Alice',
        ),
      );
      expect(sources.filter((s) => s.activeOwnerUserId === userA.id)).toHaveLength(1);
      expect(sources.find((s) => s.activeOwnerUserId === userA.id)?.telegramChannelId).toBe(
        String(CHATS.publicSupergroup.id),
      );

      // 3. Error handling: invite links, invalid IDs, bot-not-added, group privacy mode blocked
      await bot.handleUpdate(
        makeCallbackUpdate(USER_A_TG_NUM, buildMenuCallbackData('src_replace'), 'Alice'),
      );
      await bot.handleUpdate(
        makePrivateTextUpdate(USER_A_TG_NUM, 'https://t.me/+PrivateInviteToken', 'Alice'),
      );
      expect(sentMessages.at(-1)?.text).toContain('Private invite links');

      await bot.handleUpdate(
        makePrivateTextUpdate(USER_A_TG_NUM, String(CHATS.botNotAddedChannel.id), 'Alice'),
      );
      expect(sentMessages.at(-1)?.text).toContain('Channel verification failed');

      await bot.handleUpdate(
        makePrivateTextUpdate(USER_A_TG_NUM, String(CHATS.privacyBlockedGroup.id), 'Alice'),
      );
      expect(sentMessages.at(-1)?.text).toContain('Privacy Mode');

      // 4. User A registers PRIVATE CHANNEL using numeric ID (-100..., username === null)
      await bot.handleUpdate(
        makePrivateTextUpdate(USER_A_TG_NUM, String(CHATS.privateChannel.id), 'Alice'),
      );
      const privChanSession = await sessionStore.get(USER_A_TG_ID);
      expect(privChanSession?.step).toBe('connect_source:awaiting_confirmation');
      await bot.handleUpdate(
        makeCallbackUpdate(
          USER_A_TG_NUM,
          buildFlowConfirmCallbackData(privChanSession?.flowId ?? '', 'yes'),
          'Alice',
        ),
      );
      const activeSourceA = sources.find((s) => s.activeOwnerUserId === userA.id);
      expect(activeSourceA?.telegramChannelId).toBe(String(CHATS.privateChannel.id));
      expect(activeSourceA?.username).toBeNull();

      // 5. User B independently registers the EXACT SAME PRIVATE CHANNEL as their active source
      await bot.handleUpdate(makePrivateTextUpdate(USER_B_TG_NUM, '/start', 'Bob'));
      await bot.handleUpdate(
        makeCallbackUpdate(USER_B_TG_NUM, buildMenuCallbackData('connect_src'), 'Bob'),
      );
      await bot.handleUpdate(
        makePrivateTextUpdate(USER_B_TG_NUM, String(CHATS.privateChannel.id), 'Bob'),
      );
      const userBSession = await sessionStore.get(USER_B_TG_ID);
      expect(userBSession?.step).toBe('connect_source:awaiting_confirmation');
      await bot.handleUpdate(
        makeCallbackUpdate(
          USER_B_TG_NUM,
          buildFlowConfirmCallbackData(userBSession?.flowId ?? '', 'yes'),
          'Bob',
        ),
      );
      const userB = usersByTelegramId.get(USER_B_TG_ID);
      if (!userB) {
        throw new Error('Expected User B');
      }
      const activeSourceB = sources.find((s) => s.activeOwnerUserId === userB.id);
      expect(activeSourceB?.telegramChannelId).toBe(String(CHATS.privateChannel.id));
      expect(activeSourceB?.username).toBeNull();
      expect(activeSourceB?.id).not.toBe(activeSourceA?.id);

      // 6. Non-admin User B blocked from registering User A's private basic group
      const nonAdminBlocked = await sourceService.verifyCandidateSource(
        userB.id,
        String(CHATS.privateBasicGroup.id),
        USER_B_TG_ID,
      );
      expect(nonAdminBlocked.ok).toBe(false);
      if (!nonAdminBlocked.ok) {
        expect(nonAdminBlocked.reason).toBe('USER_NOT_CHANNEL_ADMIN');
      }

      // 7. Missing posting permissions rejected for channels and groups
      const noPostChan = await destinationService.verifyCandidateDestination(
        userA.id,
        String(CHATS.noPostChannel.id),
        USER_A_TG_ID,
      );
      expect(noPostChan.ok).toBe(false);
      if (!noPostChan.ok) {
        expect(noPostChan.reason).toBe('POST_PERMISSION_MISSING');
      }

      const mutedGrp = await destinationService.verifyCandidateDestination(
        userA.id,
        String(CHATS.mutedGroup.id),
        USER_A_TG_ID,
      );
      expect(mutedGrp.ok).toBe(false);
      if (!mutedGrp.ok) {
        expect(mutedGrp.reason).toBe('POST_PERMISSION_MISSING');
      }

      // 8. Multiple private destinations (channel + supergroup + basic group) with distinct target languages
      const addDest = async (
        userNum: number,
        userTgId: string,
        firstName: string,
        chatIdStr: string,
        lang: string,
      ): Promise<void> => {
        await bot.handleUpdate(
          makeCallbackUpdate(userNum, buildMenuCallbackData('add_dst'), firstName),
        );
        await bot.handleUpdate(makePrivateTextUpdate(userNum, chatIdStr, firstName));
        const langSession = await sessionStore.get(userTgId);
        expect(langSession?.step).toBe('add_destination:awaiting_language');
        await bot.handleUpdate(
          makeCallbackUpdate(
            userNum,
            buildFlowLanguageCallbackData(langSession?.flowId ?? '', lang),
            firstName,
          ),
        );
        const confirmSession = await sessionStore.get(userTgId);
        expect(confirmSession?.step).toBe('add_destination:awaiting_confirmation');
        await bot.handleUpdate(
          makeCallbackUpdate(
            userNum,
            buildFlowConfirmCallbackData(confirmSession?.flowId ?? '', 'yes'),
            firstName,
          ),
        );
      };

      await addDest(USER_A_TG_NUM, USER_A_TG_ID, 'Alice', String(CHATS.privateDestChanPt.id), 'pt');
      await addDest(
        USER_A_TG_NUM,
        USER_A_TG_ID,
        'Alice',
        String(CHATS.privateDestSupergroupEs.id),
        'es',
      );
      await addDest(
        USER_A_TG_NUM,
        USER_A_TG_ID,
        'Alice',
        String(CHATS.privateDestBasicGroupFr.id),
        'fr',
      );
      await addDest(USER_B_TG_NUM, USER_B_TG_ID, 'Bob', String(CHATS.privateDestUserBDe.id), 'de');

      // Strict user isolation checks
      const userADests = destinations.filter((d) => d.userId === userA.id);
      const userBDests = destinations.filter((d) => d.userId === userB.id);
      expect(userADests.map((d) => `${d.telegramChannelId}:${d.targetLanguage}`).sort()).toEqual(
        [
          `${CHATS.privateDestChanPt.id}:pt`,
          `${CHATS.privateDestSupergroupEs.id}:es`,
          `${CHATS.privateDestBasicGroupFr.id}:fr`,
        ].sort(),
      );
      expect(userADests.every((d) => d.username === null)).toBe(true);
      expect(userBDests).toHaveLength(1);
      const bobDest = userBDests[0];
      if (!bobDest) {
        throw new Error('Expected Bob destination');
      }
      await expect(
        destinationService.getDestinationForUser(bobDest.id, userA.id),
      ).rejects.toThrow();

      // 9. Private channel post fans out durable receipts to BOTH User A and User B
      await bot.handleUpdate({
        update_id: updateSeq++,
        channel_post: {
          message_id: 501,
          date: Math.floor(Date.now() / 1000),
          chat: {
            id: CHATS.privateChannel.id,
            type: 'channel',
            title: CHATS.privateChannel.title,
          },
          text: 'Private shared channel post',
        },
      });
      const sharedChannelPosts = incomingMessages.filter(
        (m) =>
          m.telegramChannelId === String(CHATS.privateChannel.id) && m.telegramMessageId === '501',
      );
      expect(sharedChannelPosts.map((m) => m.userId).sort()).toEqual([userA.id, userB.id].sort());

      // 10. User A registers PRIVATE BASIC GROUP (-412345678) as source; User B's source remains untouched
      await sourceService.connectOrReplaceSource({
        userId: userA.id,
        actorTelegramUserId: USER_A_TG_ID,
        telegramChannelId: String(CHATS.privateBasicGroup.id),
        allowReplace: true,
      });
      expect(sources.find((s) => s.activeOwnerUserId === userB.id)?.telegramChannelId).toBe(
        String(CHATS.privateChannel.id),
      );

      // 11. Group `message` and `edited_message` route through Telegraf into durable ingestion ONLY for User A
      await bot.handleUpdate({
        update_id: updateSeq++,
        message: {
          message_id: 601,
          date: Math.floor(Date.now() / 1000),
          chat: {
            id: CHATS.privateBasicGroup.id,
            type: 'group',
            title: CHATS.privateBasicGroup.title,
          },
          from: { id: USER_A_TG_NUM, is_bot: false, first_name: 'Alice' },
          text: 'Private group update',
        },
      });
      const groupMsgs = incomingMessages.filter(
        (m) =>
          m.telegramChannelId === String(CHATS.privateBasicGroup.id) &&
          m.telegramMessageId === '601',
      );
      expect(groupMsgs).toHaveLength(1);
      expect(groupMsgs[0]?.userId).toBe(userA.id);
      expect(groupMsgs[0]?.textContent).toBe('Private group update');

      // Group `edited_message` updates durable record
      await bot.handleUpdate({
        update_id: updateSeq++,
        edited_message: {
          message_id: 601,
          date: Math.floor(Date.now() / 1000),
          edit_date: Math.floor(Date.now() / 1000) + 20,
          chat: {
            id: CHATS.privateBasicGroup.id,
            type: 'group',
            title: CHATS.privateBasicGroup.title,
          },
          from: { id: USER_A_TG_NUM, is_bot: false, first_name: 'Alice' },
          text: 'Private group update (edited)',
        },
      });
      expect(groupMsgs[0]?.textContent).toBe('Private group update');
      const latestGroupMsg = incomingMessages.find(
        (m) =>
          m.telegramChannelId === String(CHATS.privateBasicGroup.id) &&
          m.telegramMessageId === '601',
      );
      expect(latestGroupMsg?.textContent).toBe('Private group update (edited)');
      expect(latestGroupMsg?.sourceEditedAt).not.toBeNull();

      // Group bot command `/destinations` NEVER triggers private replies or leaks into posts
      const sentBeforeGroupCmd = sentMessages.length;
      const incomingBeforeGroupCmd = incomingMessages.length;
      await bot.handleUpdate({
        update_id: updateSeq++,
        message: {
          message_id: 602,
          date: Math.floor(Date.now() / 1000),
          chat: {
            id: CHATS.privateBasicGroup.id,
            type: 'group',
            title: CHATS.privateBasicGroup.title,
          },
          from: { id: USER_A_TG_NUM, is_bot: false, first_name: 'Alice' },
          text: '/destinations',
          entities: [{ offset: 0, length: 13, type: 'bot_command' }],
        },
      });
      expect(sentMessages.length).toBe(sentBeforeGroupCmd);
      expect(incomingMessages.length).toBe(incomingBeforeGroupCmd);

      // Private DM commands still work normally alongside group update handling
      await bot.handleUpdate(makePrivateTextUpdate(USER_A_TG_NUM, '/help', 'Alice'));
      expect(sentMessages.length).toBe(sentBeforeGroupCmd + 1);
      expect(sentMessages.at(-1)?.chatId).toBe(USER_A_TG_ID);
    } finally {
      await botService.stop();
    }
  });
});
