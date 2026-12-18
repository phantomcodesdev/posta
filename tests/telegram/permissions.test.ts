import { TelegramError as TelegrafApiError } from 'telegraf';
import type { Chat, ChatFromGetChat, ChatMember, UserFromGetMe } from 'telegraf/types';
import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../src/config/logger.js';
import {
  createTelegramPermissionVerifier,
  type TelegramChannelApi,
} from '../../src/telegram/permissions.js';

const BOT_USER_PRIVACY_ON: UserFromGetMe = {
  id: 999_000_111,
  is_bot: true,
  first_name: 'Posta Bot',
  username: 'posta_test_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

const BOT_USER_PRIVACY_OFF: UserFromGetMe = {
  ...BOT_USER_PRIVACY_ON,
  can_read_all_group_messages: true,
};

function makeAdminMember(
  userId: number,
  options: { canPostMessages?: boolean; includeChannelFields?: boolean } = {},
): ChatMember {
  const { canPostMessages = false, includeChannelFields = true } = options;
  return {
    status: 'administrator',
    user: { id: userId, is_bot: userId === BOT_USER_PRIVACY_ON.id, first_name: 'Admin' },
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

function makeApi(overrides: Partial<TelegramChannelApi> = {}): TelegramChannelApi {
  return {
    getMe: vi.fn(() => Promise.resolve(BOT_USER_PRIVACY_ON)),
    getChat: vi.fn(() =>
      Promise.resolve({
        id: -1001234567890,
        type: 'channel',
        title: 'Public News',
        username: 'public_news',
      } as Chat),
    ),
    getChatMember: vi.fn(() =>
      Promise.resolve(makeAdminMember(BOT_USER_PRIVACY_ON.id, { canPostMessages: false })),
    ),
    ...overrides,
  };
}

describe('createTelegramPermissionVerifier', () => {
  const logger = createLogger({ nodeEnv: 'test', level: 'silent' });

  it('verifies a public source channel via @username and public t.me link when bot is an administrator', async () => {
    const getChat = vi.fn(() =>
      Promise.resolve({
        id: -1001234567890,
        type: 'channel',
        title: 'Public News',
        username: 'public_news',
      } as Chat),
    );
    const api = makeApi({ getChat });
    const verifier = createTelegramPermissionVerifier(api, logger);

    const byUsername = await verifier.verifySourceChannelAccess('@public_news');
    expect(byUsername.ok).toBe(true);
    if (byUsername.ok) {
      expect(byUsername.channel.telegramChannelId).toBe('-1001234567890');
      expect(byUsername.channel.title).toBe('Public News');
      expect(byUsername.channel.username).toBe('public_news');
      expect(byUsername.channel.isPrivate).toBe(false);
      expect(byUsername.channel.chatType).toBe('channel');
      expect(byUsername.channel.botStatus).toBe('administrator');
    }

    const byLink = await verifier.verifySourceChannelAccess('https://t.me/public_news');
    expect(byLink.ok).toBe(true);
    expect(getChat).toHaveBeenLastCalledWith('@public_news');
  });

  it('verifies a private channel (username null) using numeric channel ID for source and destination', async () => {
    const ownerId = 55_001;
    const api = makeApi({
      getChat: vi.fn(() =>
        Promise.resolve({
          id: -1009876543210,
          type: 'channel',
          title: 'Private Insider Feed',
        } as Chat),
      ),
      getChatMember: vi.fn((_chatId, userId) => {
        if (userId === ownerId) {
          return Promise.resolve({
            status: 'creator',
            user: { id: ownerId, is_bot: false, first_name: 'Owner' },
            is_anonymous: false,
          } as ChatMember);
        }
        return Promise.resolve(makeAdminMember(BOT_USER_PRIVACY_ON.id, { canPostMessages: true }));
      }),
    });
    const verifier = createTelegramPermissionVerifier(api, logger);

    const srcRes = await verifier.verifySourceChannelAccess('-1009876543210', {
      actorTelegramUserId: String(ownerId),
    });
    expect(srcRes.ok).toBe(true);
    if (srcRes.ok) {
      expect(srcRes.channel.telegramChannelId).toBe('-1009876543210');
      expect(srcRes.channel.username).toBeNull();
      expect(srcRes.channel.isPrivate).toBe(true);
      expect(srcRes.channel.chatType).toBe('channel');
    }

    const dstRes = await verifier.verifyDestinationChannelAccess('-1009876543210', {
      actorTelegramUserId: String(ownerId),
    });
    expect(dstRes.ok).toBe(true);
    if (dstRes.ok) {
      expect(dstRes.channel.telegramChannelId).toBe('-1009876543210');
      expect(dstRes.channel.username).toBeNull();
      expect(dstRes.channel.botCanPostMessages).toBe(true);
    }
  });

  it('supports public supergroups and private basic groups / supergroups via numeric chat IDs', async () => {
    const adminUserId = 66_001;
    const api = makeApi({
      getChat: vi.fn((chatId) => {
        if (String(chatId) === '@public_devs_group') {
          return Promise.resolve({
            id: -1005555555555,
            type: 'supergroup',
            title: 'Public Devs Supergroup',
            username: 'public_devs_group',
          } as Chat);
        }
        if (String(chatId) === '-123456789') {
          return Promise.resolve({
            id: -123456789,
            type: 'group',
            title: 'Private Ops Basic Group',
          } as Chat);
        }
        return Promise.resolve({
          id: -1007777777777,
          type: 'supergroup',
          title: 'Private Signals Supergroup',
        } as Chat);
      }),
      getChatMember: vi.fn((_chatId: number | string, userId: number) => {
        // Group administrators on Telegram do NOT have channel-only `can_post_messages` populated.
        return Promise.resolve(makeAdminMember(userId, { includeChannelFields: false }));
      }),
    });
    const verifier = createTelegramPermissionVerifier(api, logger);

    const publicGroupSource = await verifier.verifySourceChannelAccess('@public_devs_group');
    expect(publicGroupSource.ok).toBe(true);
    if (publicGroupSource.ok) {
      expect(publicGroupSource.channel.telegramChannelId).toBe('-1005555555555');
      expect(publicGroupSource.channel.username).toBe('public_devs_group');
      expect(publicGroupSource.channel.isPrivate).toBe(false);
      expect(publicGroupSource.channel.chatType).toBe('supergroup');
    }

    const basicGroupSource = await verifier.verifySourceChannelAccess('-123456789', {
      actorTelegramUserId: String(adminUserId),
    });
    expect(basicGroupSource.ok).toBe(true);
    if (basicGroupSource.ok) {
      expect(basicGroupSource.channel.telegramChannelId).toBe('-123456789');
      expect(basicGroupSource.channel.username).toBeNull();
      expect(basicGroupSource.channel.isPrivate).toBe(true);
      expect(basicGroupSource.channel.chatType).toBe('group');
    }

    const privateSupergroupDest = await verifier.verifyDestinationChannelAccess('-1007777777777', {
      actorTelegramUserId: String(adminUserId),
    });
    expect(privateSupergroupDest.ok).toBe(true);
    if (privateSupergroupDest.ok) {
      expect(privateSupergroupDest.channel.telegramChannelId).toBe('-1007777777777');
      expect(privateSupergroupDest.channel.username).toBeNull();
      expect(privateSupergroupDest.channel.chatType).toBe('supergroup');
      expect(privateSupergroupDest.channel.botCanPostMessages).toBe(true);
    }
  });

  it('enforces group privacy mode for non-admin source groups without confusing it with channel admin requirements', async () => {
    const memberBotApi = (botInfo: UserFromGetMe, chat: Chat): TelegramChannelApi =>
      makeApi({
        getMe: vi.fn(() => Promise.resolve(botInfo)),
        getChat: vi.fn(() => Promise.resolve(chat)),
        getChatMember: vi.fn(() =>
          Promise.resolve({
            status: 'member',
            user: botInfo,
          } as ChatMember),
        ),
      });

    // 1. Source group + bot is regular member + privacy mode ENABLED -> SOURCE_UPDATES_INACCESSIBLE
    const groupChat: Chat = {
      id: -412345678,
      type: 'group',
      title: 'Team Updates Group',
    };
    const privacyBlocked = await createTelegramPermissionVerifier(
      memberBotApi(BOT_USER_PRIVACY_ON, groupChat),
      logger,
    ).verifySourceChannelAccess('-412345678');
    expect(privacyBlocked.ok).toBe(false);
    if (!privacyBlocked.ok) {
      expect(privacyBlocked.reason).toBe('SOURCE_UPDATES_INACCESSIBLE');
      expect(privacyBlocked.userMessage).toContain('Privacy Mode');
    }

    // 2. Source group + bot is regular member + privacy mode DISABLED -> SUCCEEDS
    const privacyDisabledOk = await createTelegramPermissionVerifier(
      memberBotApi(BOT_USER_PRIVACY_OFF, groupChat),
      logger,
    ).verifySourceChannelAccess('-412345678');
    expect(privacyDisabledOk.ok).toBe(true);
    if (privacyDisabledOk.ok) {
      expect(privacyDisabledOk.channel.botStatus).toBe('member');
      expect(privacyDisabledOk.channel.chatType).toBe('group');
    }

    // 3. Source CHANNEL + bot is regular member + privacy mode DISABLED -> STILL FAILS (channels require Administrator!)
    const channelChat: Chat = {
      id: -1001234567890,
      type: 'channel',
      title: 'Public News',
      username: 'public_news',
    };
    const channelStillRequiresAdmin = await createTelegramPermissionVerifier(
      memberBotApi(BOT_USER_PRIVACY_OFF, channelChat),
      logger,
    ).verifySourceChannelAccess('@public_news');
    expect(channelStillRequiresAdmin.ok).toBe(false);
    if (!channelStillRequiresAdmin.ok) {
      expect(channelStillRequiresAdmin.reason).toBe('INSUFFICIENT_PERMISSIONS');
    }
  });

  it('verifies send-message permissions for destination groups (member, muted default permissions, and restricted)', async () => {
    const allowedMemberDest = await createTelegramPermissionVerifier(
      makeApi({
        getChat: vi.fn(() =>
          Promise.resolve({
            id: -456789012,
            type: 'group',
            title: 'Open Destination Group',
            permissions: { can_send_messages: true },
          } as ChatFromGetChat),
        ),
        getChatMember: vi.fn(() =>
          Promise.resolve({ status: 'member', user: BOT_USER_PRIVACY_ON } as ChatMember),
        ),
      }),
      logger,
    ).verifyDestinationChannelAccess('-456789012');
    expect(allowedMemberDest.ok).toBe(true);
    if (allowedMemberDest.ok) {
      expect(allowedMemberDest.channel.botCanPostMessages).toBe(true);
    }

    const mutedGroupDest = await createTelegramPermissionVerifier(
      makeApi({
        getChat: vi.fn(() =>
          Promise.resolve({
            id: -456789013,
            type: 'supergroup',
            title: 'Read-Only Announcements Group',
            permissions: { can_send_messages: false },
          } as ChatFromGetChat),
        ),
        getChatMember: vi.fn(() =>
          Promise.resolve({ status: 'member', user: BOT_USER_PRIVACY_ON } as ChatMember),
        ),
      }),
      logger,
    ).verifyDestinationChannelAccess('-456789013');
    expect(mutedGroupDest.ok).toBe(false);
    if (!mutedGroupDest.ok) {
      expect(mutedGroupDest.reason).toBe('POST_PERMISSION_MISSING');
    }

    const restrictedBotDest = await createTelegramPermissionVerifier(
      makeApi({
        getChat: vi.fn(() =>
          Promise.resolve({
            id: -456789014,
            type: 'supergroup',
            title: 'Restricted Bot Group',
          } as Chat),
        ),
        getChatMember: vi.fn(() =>
          Promise.resolve({
            status: 'restricted',
            user: BOT_USER_PRIVACY_ON,
            is_member: true,
            can_send_messages: false,
          } as unknown as ChatMember),
        ),
      }),
      logger,
    ).verifyDestinationChannelAccess('-456789014');
    expect(restrictedBotDest.ok).toBe(false);
    if (!restrictedBotDest.ok) {
      expect(restrictedBotDest.reason).toBe('POST_PERMISSION_MISSING');
    }
  });

  it('rejects private DM chats with NOT_A_CHANNEL and invalid identifiers/invite links with INVALID_CHAT_ID', async () => {
    const dmApi = makeApi({
      getChat: vi.fn(() =>
        Promise.resolve({
          id: 555_123,
          type: 'private',
          first_name: 'Alice',
        } as Chat),
      ),
    });
    const dmVerifier = createTelegramPermissionVerifier(dmApi, logger);

    const dmRes = await dmVerifier.verifySourceChannelAccess('@alice_dm_handle');
    expect(dmRes.ok).toBe(false);
    if (!dmRes.ok) {
      expect(dmRes.reason).toBe('NOT_A_CHANNEL');
    }

    for (const invalidInput of [
      '',
      '123456789',
      '-100',
      '-10012',
      'not_a_valid_id',
      'https://t.me/+PrivateInviteHash',
      'https://t.me/c/1234567890/10',
    ]) {
      const invalidRes = await dmVerifier.verifySourceChannelAccess(invalidInput);
      expect(invalidRes.ok).toBe(false);
      if (!invalidRes.ok) {
        expect(invalidRes.reason).toBe('INVALID_CHAT_ID');
      }
    }
  });

  it('distinguishes private numeric chat ID access failure vs unknown public username and API failures', async () => {
    const notFoundApi = makeApi({
      getChat: vi.fn(() =>
        Promise.reject(
          new TelegrafApiError({ error_code: 400, description: 'Bad Request: chat not found' }),
        ),
      ),
    });
    const verifier = createTelegramPermissionVerifier(notFoundApi, logger);

    const privateChanRes = await verifier.verifySourceChannelAccess('-1009999999999');
    expect(privateChanRes.ok).toBe(false);
    if (!privateChanRes.ok) {
      expect(privateChanRes.reason).toBe('PRIVATE_CHANNEL_INACCESSIBLE');
      expect(privateChanRes.userMessage).toContain('private channels');
    }

    const privateGroupRes = await verifier.verifySourceChannelAccess('-123456789');
    expect(privateGroupRes.ok).toBe(false);
    if (!privateGroupRes.ok) {
      expect(privateGroupRes.reason).toBe('PRIVATE_CHANNEL_INACCESSIBLE');
    }

    const publicRes = await verifier.verifySourceChannelAccess('@does_not_exist_chan');
    expect(publicRes.ok).toBe(false);
    if (!publicRes.ok) {
      expect(publicRes.reason).toBe('CHANNEL_NOT_FOUND');
    }

    const apiOutageVerifier = createTelegramPermissionVerifier(
      makeApi({
        getChat: vi.fn(() => Promise.reject(new Error('ETIMEDOUT'))),
      }),
      logger,
    );
    const outageRes = await apiOutageVerifier.verifySourceChannelAccess('-1001234567890');
    expect(outageRes.ok).toBe(false);
    if (!outageRes.ok) {
      expect(outageRes.reason).toBe('TELEGRAM_UNAVAILABLE');
    }
  });

  it('rejects channels where bot is left/kicked or lacks administrator privileges', async () => {
    const kickedVerifier = createTelegramPermissionVerifier(
      makeApi({
        getChatMember: vi.fn(() =>
          Promise.resolve({
            status: 'kicked',
            user: BOT_USER_PRIVACY_ON,
            until_date: 0,
          } as ChatMember),
        ),
      }),
      logger,
    );
    const kickedRes = await kickedVerifier.verifySourceChannelAccess('@public_news');
    expect(kickedRes.ok).toBe(false);
    if (!kickedRes.ok) {
      expect(kickedRes.reason).toBe('BOT_NOT_ADDED');
    }

    const memberVerifier = createTelegramPermissionVerifier(
      makeApi({
        getChatMember: vi.fn(() =>
          Promise.resolve({
            status: 'member',
            user: BOT_USER_PRIVACY_ON,
          } as ChatMember),
        ),
      }),
      logger,
    );
    const memberRes = await memberVerifier.verifySourceChannelAccess('@public_news');
    expect(memberRes.ok).toBe(false);
    if (!memberRes.ok) {
      expect(memberRes.reason).toBe('INSUFFICIENT_PERMISSIONS');
      expect(memberRes.userMessage).toContain('Administrator');
    }

    const inaccessibleMembersVerifier = createTelegramPermissionVerifier(
      makeApi({
        getChatMember: vi.fn(() =>
          Promise.reject(
            new TelegrafApiError({
              error_code: 400,
              description: 'Bad Request: member list is inaccessible',
            }),
          ),
        ),
      }),
      logger,
    );
    const inaccessibleRes =
      await inaccessibleMembersVerifier.verifySourceChannelAccess('@public_news');
    expect(inaccessibleRes.ok).toBe(false);
    if (!inaccessibleRes.ok) {
      expect(inaccessibleRes.reason).toBe('INSUFFICIENT_PERMISSIONS');
    }
  });

  it('requires can_post_messages for destination channels and blocks non-admin callers on private chats', async () => {
    const noPostVerifier = createTelegramPermissionVerifier(makeApi(), logger);
    const noPostRes = await noPostVerifier.verifyDestinationChannelAccess('@public_news');
    expect(noPostRes.ok).toBe(false);
    if (!noPostRes.ok) {
      expect(noPostRes.reason).toBe('POST_PERMISSION_MISSING');
      expect(noPostRes.userMessage).toContain('Post Messages');
    }

    const nonAdminCallerId = 77_001;
    const canPostVerifier = createTelegramPermissionVerifier(
      makeApi({
        getChat: vi.fn(() =>
          Promise.resolve({
            id: -1001234567890,
            type: 'channel',
            title: 'Private Destination Channel',
          } as Chat),
        ),
        getChatMember: vi.fn((_chatId, userId) => {
          if (userId === nonAdminCallerId) {
            return Promise.resolve({
              status: 'member',
              user: { id: nonAdminCallerId, is_bot: false, first_name: 'Member' },
            } as ChatMember);
          }
          return Promise.resolve(
            makeAdminMember(BOT_USER_PRIVACY_ON.id, { canPostMessages: true }),
          );
        }),
      }),
      logger,
    );

    const blockedCallerRes = await canPostVerifier.verifyDestinationChannelAccess(
      '-1001234567890',
      {
        actorTelegramUserId: String(nonAdminCallerId),
      },
    );
    expect(blockedCallerRes.ok).toBe(false);
    if (!blockedCallerRes.ok) {
      expect(blockedCallerRes.reason).toBe('USER_NOT_CHANNEL_ADMIN');
    }

    const okRes = await canPostVerifier.verifyDestinationChannelAccess('-1001234567890');
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.channel.botCanPostMessages).toBe(true);
      expect(okRes.channel.telegramChannelId).toBe('-1001234567890');
    }
  });
});
