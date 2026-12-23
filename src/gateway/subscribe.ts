import type { Database } from '../db'
import { gatewayBus, type GatewayBusEvents, type GatewayDispatch } from './bus'
import {
  deliverDispatch,
  isOnShard,
  MOCK_BOT_ID,
  syncChannelVisibility,
} from './deliver'
import { sendDispatch } from './dispatch'
import { buildGuildCreateFor } from './guild-create'
import { hasIntent } from './intents'
import { GATEWAY_EVENT_RULES } from './events'
import { isBotInGuild } from '../services/guild-access'
import type { SessionManager } from './session'

/**
 * Gets the guild a channel belongs to.
 * @param channel - Channel object
 * @returns The guild ID, or undefined for DM channels
 */
function guildIdOf(channel: Record<string, unknown>): string | undefined {
  return typeof channel.guild_id === 'string' ? channel.guild_id : undefined
}

/**
 * Adds what message events carry on top of the message object. Libraries
 * (e.g. JDA) rely on `guild_id` and the author's `member` object to route
 * the event and to build the author's member.
 * @param payload - Message event from the bus
 * @returns The event data
 */
function toMessageEventData(
  payload: GatewayBusEvents['message.create' | 'message.update']
): Record<string, unknown> {
  return {
    ...payload.message,
    ...(payload.guildId && { guild_id: payload.guildId }),
    ...(payload.member && { member: payload.member }),
  }
}

/**
 * Subscribes to resource-change events on gatewayBus and registers listeners
 * that forward them as Dispatch events to connected Gateway sessions.
 * @param manager - Session manager
 * @param db - Database used to check guild membership and permissions.
 * Without one, sessions are only filtered by their intents.
 * @returns A function that unregisters all registered listeners (mainly for
 * tests)
 */
export function registerGatewaySubscriptions(
  manager: SessionManager,
  db?: Database
): () => void {
  /**
   * Delivers an event to the sessions that may receive it.
   * @param dispatch - The event
   */
  const deliver = (dispatch: GatewayDispatch): void => {
    deliverDispatch(manager, db, dispatch)
  }
  /**
   * Announces channels that became viewable through a permission change.
   * @param guildId - Guild whose permissions changed
   * @param announcedChannelId - Channel whose update was already sent
   */
  const syncVisibility = (
    guildId: string | undefined,
    announcedChannelId?: string
  ): void => {
    if (db && guildId !== undefined) {
      syncChannelVisibility(manager, db, guildId, announcedChannelId)
    }
  }

  const listeners: {
    [K in keyof GatewayBusEvents]: (payload: GatewayBusEvents[K]) => void
  } = {
    'message.create': (payload) => {
      deliver({
        event: 'MESSAGE_CREATE',
        guildId: payload.guildId,
        channelId: payload.channelId,
        data: toMessageEventData(payload),
      })
    },
    'message.update': (payload) => {
      deliver({
        event: 'MESSAGE_UPDATE',
        guildId: payload.guildId,
        channelId: payload.channelId,
        data: toMessageEventData(payload),
      })
    },
    'message.delete': ({ guildId, channelId, messageId }) => {
      deliver({
        event: 'MESSAGE_DELETE',
        guildId,
        channelId,
        data: { id: messageId, channel_id: channelId, guild_id: guildId },
      })
    },
    'message.reaction.add': (payload) => {
      deliver({
        event: 'MESSAGE_REACTION_ADD',
        guildId: payload.guildId,
        channelId: payload.channelId,
        data: {
          user_id: payload.userId,
          channel_id: payload.channelId,
          message_id: payload.messageId,
          guild_id: payload.guildId,
          ...(payload.member && { member: payload.member }),
          emoji: payload.emoji,
          ...(payload.messageAuthorId && {
            message_author_id: payload.messageAuthorId,
          }),
          burst: false,
          type: 0,
        },
      })
    },
    'message.reaction.remove': (payload) => {
      deliver({
        event: 'MESSAGE_REACTION_REMOVE',
        guildId: payload.guildId,
        channelId: payload.channelId,
        data: {
          user_id: payload.userId,
          channel_id: payload.channelId,
          message_id: payload.messageId,
          guild_id: payload.guildId,
          emoji: payload.emoji,
          burst: false,
          type: 0,
        },
      })
    },
    'guild.create': ({ guild }) => {
      const guildId = guild.id as string
      if (!db) {
        deliver({ event: 'GUILD_CREATE', guildId, data: guild })
        return
      }
      // Every bot sees its own version of the guild, so the shared snapshot
      // is replaced per session.
      for (const session of manager.getAll()) {
        if (
          !hasIntent(
            session.intents,
            GATEWAY_EVENT_RULES.GUILD_CREATE.guildIntent ?? 0
          ) ||
          !isOnShard(session.shard, guildId) ||
          (session.botId !== MOCK_BOT_ID &&
            !isBotInGuild(db, guildId, session.botId))
        ) {
          continue
        }
        const data = buildGuildCreateFor(db, session, guildId)
        if (data) sendDispatch(manager, session, 'GUILD_CREATE', data)
      }
    },
    'channel.create': ({ channel }) => {
      deliver({
        event: 'CHANNEL_CREATE',
        guildId: guildIdOf(channel),
        channelId: channel.id as string,
        data: channel,
      })
    },
    'channel.update': ({ channel }) => {
      const guildId = guildIdOf(channel)
      deliver({
        event: 'CHANNEL_UPDATE',
        guildId,
        channelId: channel.id as string,
        data: channel,
      })
      syncVisibility(guildId, channel.id as string)
    },
    'channel.delete': ({ channel }) => {
      deliver({
        event: 'CHANNEL_DELETE',
        guildId: guildIdOf(channel),
        channelId: channel.id as string,
        data: channel,
      })
      for (const session of manager.getAll()) {
        session.obfuscatedChannels.delete(channel.id as string)
      }
    },
    'guild.member.add': ({ guildId, member }) => {
      deliver({
        event: 'GUILD_MEMBER_ADD',
        guildId,
        data: { ...member, guild_id: guildId },
      })
    },
    'guild.member.update': ({ guildId, member }) => {
      deliver({
        event: 'GUILD_MEMBER_UPDATE',
        guildId,
        data: { ...member, guild_id: guildId },
      })
      // Only a change to a bot's own roles can affect what it sees.
      const userId = (member.user as { id?: string } | undefined)?.id
      if (userId !== undefined && manager.getByBotId(userId).length > 0) {
        syncVisibility(guildId)
      }
    },
    'guild.member.remove': ({ guildId, user }) => {
      deliver({
        event: 'GUILD_MEMBER_REMOVE',
        guildId,
        data: { guild_id: guildId, user },
      })
    },
    'guild.role.create': ({ guildId, role }) => {
      deliver({
        event: 'GUILD_ROLE_CREATE',
        guildId,
        data: { guild_id: guildId, role },
      })
    },
    'guild.role.update': ({ guildId, role }) => {
      deliver({
        event: 'GUILD_ROLE_UPDATE',
        guildId,
        data: { guild_id: guildId, role },
      })
      syncVisibility(guildId)
    },
    'guild.role.delete': ({ guildId, roleId }) => {
      deliver({
        event: 'GUILD_ROLE_DELETE',
        guildId,
        data: { guild_id: guildId, role_id: roleId },
      })
      syncVisibility(guildId)
    },
    'interaction.create': ({ applicationId, interaction }) => {
      // Not gated by any Gateway intent (Discord spec). The interaction
      // reaches its application even where the bot is not a guild member.
      deliver({
        event: 'INTERACTION_CREATE',
        guildId: guildIdOf(interaction),
        applicationId,
        recipients: [applicationId],
        data: interaction,
      })
    },
    dispatch: (dispatch) => {
      deliver(dispatch)
      if (
        dispatch.event === 'VOICE_STATE_UPDATE' &&
        manager.getByBotId(dispatch.data.user_id as string).length > 0
      ) {
        syncVisibility(dispatch.guildId)
      }
    },
  }

  const names = Object.keys(listeners) as (keyof GatewayBusEvents)[]
  for (const name of names) gatewayBus.on(name, listeners[name] as never)
  return () => {
    for (const name of names) gatewayBus.off(name, listeners[name] as never)
  }
}
