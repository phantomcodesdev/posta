import type { Logger } from 'pino';
import { TelegramError as TelegrafApiError } from 'telegraf';
import type { Chat, ChatMember, UserFromGetMe } from 'telegraf/types';
import {
  isValidNumericTelegramChatId,
  parseChannelIdentifier,
} from '../bot/validation/input.schemas.js';
import type { TelegramId } from '../types/index.js';
import { sanitizeErrorForLog } from '../utils/redact.js';

export interface TelegramChannelApi {
  getMe(): Promise<UserFromGetMe>;
  getChat(chatId: number | string): Promise<Chat>;
  getChatMember(chatId: number | string, userId: number): Promise<ChatMember>;
}

export type VerifiedChatType = 'channel' | 'supergroup' | 'group';

export interface VerifiedChannelInfo {
  readonly telegramChannelId: TelegramId;
  readonly title: string;
  readonly username: string | null;
  readonly isPrivate: boolean;
  readonly chatType?: VerifiedChatType;
  readonly botStatus: 'administrator' | 'creator' | 'member' | 'restricted';
  readonly botCanPostMessages: boolean;
  readonly verifiedAt: Date;
}

export type ChannelVerificationFailureReason =
  | 'INVALID_CHAT_ID'
  | 'NOT_A_CHANNEL'
  | 'CHANNEL_NOT_FOUND'
  | 'PRIVATE_CHANNEL_INACCESSIBLE'
  | 'BOT_NOT_ADDED'
  | 'INSUFFICIENT_PERMISSIONS'
  | 'POST_PERMISSION_MISSING'
  | 'SOURCE_UPDATES_INACCESSIBLE'
  | 'USER_NOT_CHANNEL_ADMIN'
  | 'TELEGRAM_UNAVAILABLE';

export interface VerifyChannelAccessOptions {
  /**
   * Telegram numeric user ID of the configuring user.
   * When supplied, verifies that the calling user is a chat creator or administrator
   * (with `can_post_messages` for destination channels; always checked on destinations
   * and on private source channels/groups) to prevent cross-tenant chat hijacking and
   * unauthorized private chat exfiltration.
   */
  readonly actorTelegramUserId?: TelegramId;
}

export type ChannelVerificationResult =
  | { readonly ok: true; readonly channel: VerifiedChannelInfo }
  | {
      readonly ok: false;
      readonly reason: ChannelVerificationFailureReason;
      readonly userMessage: string;
      readonly technicalDetail: string;
    };

export interface TelegramPermissionVerifier {
  verifySourceChannelAccess(
    chatIdentifier: string,
    options?: VerifyChannelAccessOptions,
  ): Promise<ChannelVerificationResult>;
  verifyDestinationChannelAccess(
    chatIdentifier: string,
    options?: VerifyChannelAccessOptions,
  ): Promise<ChannelVerificationResult>;
}

function getTelegramErrorInfo(error: unknown): {
  readonly errorCode: number | undefined;
  readonly description: string;
} {
  if (error instanceof TelegrafApiError) {
    return {
      errorCode: error.response.error_code,
      description: error.response.description,
    };
  }

  if (error instanceof Error) {
    return {
      errorCode: undefined,
      description: error.message,
    };
  }

  return {
    errorCode: undefined,
    description: 'Unknown Telegram API error',
  };
}

function chatAllowsDefaultMemberMessages(chat: Chat): boolean {
  if (
    !('permissions' in chat) ||
    typeof chat.permissions !== 'object' ||
    chat.permissions === null
  ) {
    return true;
  }

  const permissions = chat.permissions as { readonly can_send_messages?: unknown };
  return permissions.can_send_messages !== false;
}

function describeChatLabel(chatType: VerifiedChatType): string {
  if (chatType === 'channel') {
    return 'channel';
  }
  return chatType === 'supergroup' ? 'supergroup' : 'group';
}

function classifyGetChatFailure(
  chatIdentifier: string,
  error: unknown,
  role: 'source' | 'destination',
): Extract<ChannelVerificationResult, { ok: false }> {
  const { errorCode, description } = getTelegramErrorInfo(error);
  const lower = description.toLowerCase();
  const requiredRoleText =
    role === 'destination'
      ? 'as an Administrator with "Post Messages" enabled (for channels) or as a member/Administrator allowed to send messages (for groups)'
      : 'as a Channel Administrator (for channels) or as a Group Administrator / member with Group Privacy Mode disabled (for groups)';

  if (
    errorCode === 403 ||
    lower.includes('kicked') ||
    lower.includes('not a member') ||
    lower.includes('forbidden')
  ) {
    return {
      ok: false,
      reason: 'BOT_NOT_ADDED',
      userMessage: `I do not have access to that chat. Add this bot ${requiredRoleText}, then try again.`,
      technicalDetail: description,
    };
  }

  if (
    errorCode === 400 &&
    (lower.includes('chat not found') ||
      lower.includes('username not occupied') ||
      lower.includes('channel_invalid') ||
      lower.includes('peer_id_invalid'))
  ) {
    if (isValidNumericTelegramChatId(chatIdentifier)) {
      return {
        ok: false,
        reason: 'PRIVATE_CHANNEL_INACCESSIBLE',
        userMessage: `I could not find or access that numeric chat ID. Double-check the ID (-100... for private channels/supergroups or -... for basic groups). For private channels and groups, you must add this bot ${requiredRoleText} first, then try again.`,
        technicalDetail: description,
      };
    }

    return {
      ok: false,
      reason: 'CHANNEL_NOT_FOUND',
      userMessage:
        'That channel or group could not be found on Telegram. Double-check the @username, public t.me link, or numeric chat ID and try again.',
      technicalDetail: description,
    };
  }

  return {
    ok: false,
    reason: 'TELEGRAM_UNAVAILABLE',
    userMessage:
      'Could not reach Telegram to verify that chat right now. Please try again in a moment.',
    technicalDetail: description,
  };
}

function classifyGetChatMemberFailure(
  error: unknown,
  role: 'source' | 'destination',
  chatType: VerifiedChatType,
): Extract<ChannelVerificationResult, { ok: false }> {
  const { errorCode, description } = getTelegramErrorInfo(error);
  const lower = description.toLowerCase();
  const chatLabel = describeChatLabel(chatType);

  if (
    (errorCode === 400 && lower.includes('chat not found')) ||
    lower.includes('kicked') ||
    lower.includes('not a member')
  ) {
    return {
      ok: false,
      reason: 'BOT_NOT_ADDED',
      userMessage:
        chatType === 'channel'
          ? 'I do not appear to be added to that channel. Add this bot as a Channel Administrator first, then try again.'
          : `I do not appear to be added to that ${chatLabel}. Add this bot to the ${chatLabel} first, then try again.`,
      technicalDetail: description,
    };
  }

  if (
    errorCode === 403 ||
    lower.includes('member list is inaccessible') ||
    lower.includes('chat_admin_required') ||
    lower.includes('not enough rights')
  ) {
    const message =
      chatType === 'channel'
        ? role === 'destination'
          ? 'I can see the channel, but I am not a Channel Administrator with "Post Messages" enabled. Add this bot as an Administrator and turn on "Post Messages", then try again.'
          : 'I can see the channel, but I am not a Channel Administrator there. Simply adding a bot is not enough—Telegram only sends channel_post updates to bots promoted to Administrator in the channel.'
        : role === 'destination'
          ? `I cannot verify my posting permissions in that ${chatLabel}. Ensure this bot is added to the ${chatLabel} with permission to send messages (or promoted to Administrator), then try again.`
          : `I cannot verify my access to receive updates from that ${chatLabel}. Add this bot as a Group Administrator (or ensure it is a member with Group Privacy Mode disabled in @BotFather), then try again.`;

    return {
      ok: false,
      reason: 'INSUFFICIENT_PERMISSIONS',
      userMessage: message,
      technicalDetail: description,
    };
  }

  return {
    ok: false,
    reason: 'TELEGRAM_UNAVAILABLE',
    userMessage:
      'Telegram returned a temporary error while checking my chat permissions. Please try again in a moment.',
    technicalDetail: description,
  };
}

export function createTelegramPermissionVerifier(
  api: TelegramChannelApi,
  logger: Logger,
  knownBotId?: () => number | undefined,
): TelegramPermissionVerifier {
  let cachedBotId: number | undefined;
  let cachedBotInfo: UserFromGetMe | undefined;

  const resolveBotInfo = async (): Promise<UserFromGetMe> => {
    if (cachedBotInfo !== undefined) {
      return cachedBotInfo;
    }

    const me = await api.getMe();
    cachedBotInfo = me;
    cachedBotId = me.id;
    return me;
  };

  const resolveBotId = async (): Promise<number> => {
    const provided = knownBotId?.();
    if (typeof provided === 'number' && Number.isSafeInteger(provided) && provided > 0) {
      cachedBotId = provided;
      return provided;
    }

    if (cachedBotId !== undefined) {
      return cachedBotId;
    }

    const me = await resolveBotInfo();
    return me.id;
  };

  const verifyChannel = async (
    chatIdentifier: string,
    role: 'source' | 'destination',
    options?: VerifyChannelAccessOptions,
  ): Promise<ChannelVerificationResult> => {
    const validatedInput = parseChannelIdentifier(chatIdentifier);
    if (!validatedInput.ok) {
      return {
        ok: false,
        reason: 'INVALID_CHAT_ID',
        userMessage: validatedInput.reason,
        technicalDetail: 'Invalid Telegram chat identifier format',
      };
    }

    const normalizedIdentifier = validatedInput.channel.normalizedValue;
    let chat: Chat;

    try {
      chat = await api.getChat(normalizedIdentifier);
    } catch (error) {
      const failure = classifyGetChatFailure(normalizedIdentifier, error, role);
      logger.info(
        {
          component: 'telegram-permissions',
          role,
          reason: failure.reason,
          err: sanitizeErrorForLog(error),
        },
        'Chat lookup failed during verification',
      );
      return failure;
    }

    if (chat.type !== 'channel' && chat.type !== 'supergroup' && chat.type !== 'group') {
      return {
        ok: false,
        reason: 'NOT_A_CHANNEL',
        userMessage: `Direct private user chats cannot be registered as a ${role} (detected chat type: "${chat.type}"). Please provide a Telegram channel, group, or supergroup @username, link, or numeric chat ID (-100... or -...).`,
        technicalDetail: `Expected chat.type in ['channel', 'supergroup', 'group'], received '${chat.type}'`,
      };
    }

    const chatType: VerifiedChatType = chat.type;
    const isChannel = chatType === 'channel';
    const chatLabel = describeChatLabel(chatType);
    const telegramChannelId = String(chat.id);
    let botId: number;

    try {
      botId = await resolveBotId();
    } catch (error) {
      logger.error(
        { component: 'telegram-permissions', role, err: sanitizeErrorForLog(error) },
        'Failed to resolve bot ID via getMe during chat verification',
      );
      return {
        ok: false,
        reason: 'TELEGRAM_UNAVAILABLE',
        userMessage:
          'Unable to verify bot identity with Telegram right now. Please try again in a moment.',
        technicalDetail: sanitizeErrorForLog(error).message,
      };
    }

    let membership: ChatMember;
    try {
      membership = await api.getChatMember(telegramChannelId, botId);
    } catch (error) {
      const failure = classifyGetChatMemberFailure(error, role, chatType);
      logger.info(
        {
          component: 'telegram-permissions',
          role,
          chatType,
          telegramChannelId,
          reason: failure.reason,
          err: sanitizeErrorForLog(error),
        },
        'Bot membership check failed for chat',
      );
      return failure;
    }

    if (
      membership.status === 'left' ||
      membership.status === 'kicked' ||
      (membership.status === 'restricted' && !membership.is_member)
    ) {
      const setupGuidance = isChannel
        ? role === 'destination'
          ? 'Open your channel settings → Administrators → Add Administrator, select this bot with the "Post Messages" permission enabled, and try again.'
          : 'Open your channel settings → Administrators → Add Administrator, select this bot so it can receive channel_post updates, and try again.'
        : role === 'destination'
          ? `Add this bot to your ${chatLabel} with permission to send messages (or as an Administrator), and try again.`
          : `Add this bot to your ${chatLabel} as an Administrator (or as a member with Group Privacy Mode disabled in @BotFather), and try again.`;
      return {
        ok: false,
        reason: 'BOT_NOT_ADDED',
        userMessage: `This bot is not currently in that ${chatLabel}. ${setupGuidance}`,
        technicalDetail: `Bot membership status is '${membership.status}'`,
      };
    }

    const botIsAdminOrCreator =
      membership.status === 'administrator' || membership.status === 'creator';
    let botCanPostMessages: boolean;

    if (isChannel) {
      // Channels strictly require Channel Administrator (or Creator) for BOTH source updates
      // (`channel_post` / `edited_channel_post`) and publishing. Group Privacy Mode does NOT apply to channels.
      if (membership.status !== 'administrator' && membership.status !== 'creator') {
        const message =
          role === 'destination'
            ? 'This bot must be promoted to Channel Administrator with "Post Messages" enabled before it can publish to a destination channel.'
            : 'This bot must be promoted to Channel Administrator—not just a regular member—so Telegram delivers new channel_post updates to it.';
        return {
          ok: false,
          reason: 'INSUFFICIENT_PERMISSIONS',
          userMessage: message,
          technicalDetail: `Bot membership status in channel is '${membership.status}', expected 'administrator' or 'creator'`,
        };
      }

      botCanPostMessages =
        membership.status === 'creator' ? true : Boolean(membership.can_post_messages);

      if (role === 'destination' && !botCanPostMessages) {
        return {
          ok: false,
          reason: 'POST_PERMISSION_MISSING',
          userMessage:
            'I am an Administrator in that channel, but the "Post Messages" permission is disabled. Open Channel Info → Administrators → this bot, enable "Post Messages", and try again.',
          technicalDetail: 'Bot is channel administrator but can_post_messages is false',
        };
      }
    } else {
      // Groups & Supergroups:
      // - Administrators and creators can always send messages (Telegram does not set channel-only `can_post_messages` on group admins).
      // - Regular members can send messages unless group default `permissions.can_send_messages === false`.
      // - Restricted members can send messages only if `membership.can_send_messages === true`.
      if (botIsAdminOrCreator) {
        botCanPostMessages = true;
      } else if (membership.status === 'restricted') {
        botCanPostMessages = membership.can_send_messages;
      } else {
        botCanPostMessages = chatAllowsDefaultMemberMessages(chat);
      }

      if (role === 'destination' && !botCanPostMessages) {
        return {
          ok: false,
          reason: 'POST_PERMISSION_MISSING',
          userMessage: `I am in that ${chatLabel}, but I do not have permission to send messages there. Enable "Send Messages" for this bot (or promote it to Administrator), then try again.`,
          technicalDetail: `Bot lacks send-message permission in ${chatType} (status='${membership.status}')`,
        };
      }

      // For source groups/supergroups, Telegram only delivers regular group `message` and `edited_message`
      // updates if the bot is a Group Administrator/Creator OR Group Privacy Mode is disabled (`can_read_all_group_messages === true`).
      if (role === 'source' && !botIsAdminOrCreator) {
        let botInfo: UserFromGetMe;
        try {
          botInfo = await resolveBotInfo();
        } catch (error) {
          logger.error(
            {
              component: 'telegram-permissions',
              role,
              chatType,
              telegramChannelId,
              err: sanitizeErrorForLog(error),
            },
            'Failed to inspect bot group privacy settings via getMe during source group verification',
          );
          return {
            ok: false,
            reason: 'TELEGRAM_UNAVAILABLE',
            userMessage:
              'Unable to verify bot group update access with Telegram right now. Please try again in a moment.',
            technicalDetail: sanitizeErrorForLog(error).message,
          };
        }

        if (!botInfo.can_read_all_group_messages) {
          return {
            ok: false,
            reason: 'SOURCE_UPDATES_INACCESSIBLE',
            userMessage: `I am a member of that ${chatLabel}, but Telegram Group Privacy Mode is enabled for this bot so Telegram will not deliver regular group messages to me. Promote this bot to Administrator in the ${chatLabel}, or disable Group Privacy Mode in @BotFather (/setprivacy → Disable), then try again.`,
            technicalDetail: `Bot status in ${chatType} is '${membership.status}' and getMe.can_read_all_group_messages is false`,
          };
        }
      }
    }

    const username =
      'username' in chat && typeof chat.username === 'string' && chat.username.length > 0
        ? chat.username
        : null;
    const isPrivate = username === null;

    // Cross-tenant chat hijacking & private-source exfiltration protection:
    // - For ALL destination channels/groups: calling user must be creator or administrator
    //   (and have `can_post_messages` when destination is a channel).
    // - For PRIVATE source channels/groups (`username === null`): calling user must be creator or administrator.
    const shouldVerifyActorAdmin =
      options?.actorTelegramUserId !== undefined && (role === 'destination' || isPrivate);

    if (shouldVerifyActorAdmin) {
      const actorIdNum = Number(options.actorTelegramUserId);
      if (!Number.isSafeInteger(actorIdNum) || actorIdNum <= 0) {
        return {
          ok: false,
          reason: 'USER_NOT_CHANNEL_ADMIN',
          userMessage: `Could not verify your administrator status in that ${chatLabel}. Only ${chatLabel} creators or administrators may connect it.`,
          technicalDetail: 'Invalid actorTelegramUserId supplied for chat admin check',
        };
      }

      let actorMembership: ChatMember;
      try {
        actorMembership = await api.getChatMember(telegramChannelId, actorIdNum);
      } catch (error) {
        const { errorCode, description } = getTelegramErrorInfo(error);
        const lower = description.toLowerCase();
        const isTransient =
          errorCode !== 400 &&
          errorCode !== 403 &&
          !lower.includes('user not found') &&
          !lower.includes('participant_id_invalid') &&
          !lower.includes('not a member');

        if (isTransient) {
          return {
            ok: false,
            reason: 'TELEGRAM_UNAVAILABLE',
            userMessage: `Telegram returned a temporary error while verifying your ${chatLabel} administrator permissions. Please try again in a moment.`,
            technicalDetail: description,
          };
        }

        logger.warn(
          {
            component: 'telegram-permissions',
            role,
            chatType,
            telegramChannelId,
            actorTelegramUserId: options.actorTelegramUserId,
            err: sanitizeErrorForLog(error),
          },
          'Blocked chat registration because caller membership check failed',
        );

        return {
          ok: false,
          reason: 'USER_NOT_CHANNEL_ADMIN',
          userMessage:
            role === 'destination'
              ? isChannel
                ? 'You must be the Owner or an Administrator (with "Post Messages" permission) of this destination channel to register or manage it.'
                : `You must be the Owner or an Administrator of this destination ${chatLabel} to register or manage it.`
              : `You must be the Owner or an Administrator of this private ${chatLabel} to connect it as a source.`,
          technicalDetail: `Caller membership lookup failed: ${description}`,
        };
      }

      const actorIsCreator = actorMembership.status === 'creator';
      const actorIsAdmin = actorMembership.status === 'administrator';
      const actorCanPost =
        actorMembership.status === 'creator' ||
        (actorMembership.status === 'administrator' &&
          (isChannel ? Boolean(actorMembership.can_post_messages) : true));

      if (!actorIsCreator && !actorIsAdmin) {
        logger.warn(
          {
            component: 'telegram-permissions',
            role,
            chatType,
            telegramChannelId,
            actorTelegramUserId: options.actorTelegramUserId,
            actorStatus: actorMembership.status,
          },
          'Blocked unauthorized chat registration by non-administrator user',
        );
        return {
          ok: false,
          reason: 'USER_NOT_CHANNEL_ADMIN',
          userMessage:
            role === 'destination'
              ? `Access denied: you must be the Owner or an Administrator of that ${chatLabel} to configure it as a destination.`
              : `Access denied: you must be the Owner or an Administrator of that private ${chatLabel} to connect it as a source.`,
          technicalDetail: `Caller status in ${chatType} is '${actorMembership.status}', expected 'creator' or 'administrator'`,
        };
      }

      if (role === 'destination' && isChannel && !actorCanPost) {
        logger.warn(
          {
            component: 'telegram-permissions',
            role,
            chatType,
            telegramChannelId,
            actorTelegramUserId: options.actorTelegramUserId,
            actorStatus: actorMembership.status,
          },
          'Blocked destination channel registration by admin without post permissions',
        );
        return {
          ok: false,
          reason: 'USER_NOT_CHANNEL_ADMIN',
          userMessage:
            'Access denied: your administrator account in that destination channel does not have "Post Messages" permission.',
          technicalDetail: 'Caller is channel administrator but can_post_messages is false',
        };
      }
    }

    return {
      ok: true,
      channel: {
        telegramChannelId,
        title: chat.title,
        username,
        isPrivate,
        chatType,
        botStatus: membership.status,
        botCanPostMessages,
        verifiedAt: new Date(),
      },
    };
  };

  return {
    verifySourceChannelAccess(
      chatIdentifier: string,
      options?: VerifyChannelAccessOptions,
    ): Promise<ChannelVerificationResult> {
      return verifyChannel(chatIdentifier, 'source', options);
    },

    verifyDestinationChannelAccess(
      chatIdentifier: string,
      options?: VerifyChannelAccessOptions,
    ): Promise<ChannelVerificationResult> {
      return verifyChannel(chatIdentifier, 'destination', options);
    },
  };
}
