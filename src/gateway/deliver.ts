/**
 * Gateway event delivery
 *
 * Decides per session whether an event is sent and what it contains, the way
 * Discord does: intents, guild membership, sharding, permissions, hidden
 * channels and the message content restriction.
 */

import { GatewayIntentBits } from 'discord-api-types/v10'
import type { Database } from '../db'
import { getGuildChannels } from '../services/channels'
import {
  canViewChannel,
  getEffectiveChannelPermissions,
  getEffectiveGuildPermissions,
  getViewableChannelIds,
  isBotInGuild,
  selectViewableChannelIds,
  type ViewableChannel,
} from '../services/guild-access'
import { getActiveThreadsForUser } from '../services/threads'
import type { GatewayDispatch } from './bus'
import { sendDispatch } from './dispatch'
import { GATEWAY_EVENT_RULES, type GatewayEventRule } from './events'
import { hasIntent } from './intents'
import type { Session, SessionManager } from './session'

/** Bot ID of sessions accepted without a registered token (DISABLE_AUTH) */
export const MOCK_BOT_ID = '0'

const VIEW_CHANNEL = 1n << 10n

/** Channel flag marking obfuscated metadata */
const CHANNEL_OBFUSCATED = 1 << 17

/** Events whose data is a channel object that may have to be obfuscated */
const CHANNEL_EVENTS: ReadonlySet<string> = new Set([
  'CHANNEL_CREATE',
  'CHANNEL_UPDATE',
  'CHANNEL_DELETE',
])

/** Events whose data is a message object */
const MESSAGE_EVENTS: ReadonlySet<string> = new Set([
  'MESSAGE_CREATE',
  'MESSAGE_UPDATE',
])

type JsonObject = Record<string, unknown>

/**
 * Checks whether a guild's events belong to a session's shard.
 * @param shard - The session's `[shard_id, num_shards]`, if sharded
 * @param guildId - Guild ID; events without a guild only reach shard 0
 * @returns true if the session's shard handles the guild
 */
export function isOnShard(
  shard: [number, number] | undefined,
  guildId: string | undefined
): boolean {
  if (!shard) return true
  const [shardId, shardCount] = shard
  return guildId === undefined
    ? shardId === 0
    : Number((BigInt(guildId) >> 22n) % BigInt(shardCount)) === shardId
}

/**
 * Replaces a channel's metadata the way Discord does for bots that cannot
 * view it. ID, type, position and parent stay real.
 * @param channel - Full channel object
 * @returns The obfuscated channel object
 */
export function obfuscateChannel(channel: JsonObject): JsonObject {
  return {
    id: channel.id,
    type: channel.type,
    guild_id: channel.guild_id,
    position: channel.position,
    parent_id: channel.parent_id,
    name: '___hidden___',
    topic: null,
    nsfw: false,
    last_message_id: null,
    rate_limit_per_user: 0,
    flags: CHANNEL_OBFUSCATED,
    permission_overwrites: [
      {
        id: channel.guild_id,
        type: 0,
        allow: '0',
        deny: VIEW_CHANNEL.toString(),
      },
    ],
  }
}

/**
 * Obfuscates the channels of a guild that a session's bot cannot view and
 * remembers them, so a CHANNEL_UPDATE can follow once access is gained.
 * @param db - Database
 * @param session - Receiving session
 * @param guildId - Guild ID
 * @param channels - Channel objects (without threads)
 * @returns The channel objects as this session may see them
 */
export function presentChannels(
  db: Database,
  session: Session,
  guildId: string,
  channels: readonly JsonObject[]
): JsonObject[] {
  if (session.botId === MOCK_BOT_ID) return [...channels]
  const viewable = selectViewableChannelIds(
    db,
    guildId,
    session.botId,
    channels as unknown as ViewableChannel[]
  )
  return channels.map((channel) => {
    if (viewable.has(channel.id as string)) return channel
    session.obfuscatedChannels.add(channel.id as string)
    return obfuscateChannel(channel)
  })
}

/**
 * Presents a single channel of a channel event. A category cannot be judged
 * on its own, because it is viewable as soon as one of its channels is.
 * @param db - Database
 * @param session - Receiving session
 * @param guildId - Guild ID
 * @param channel - Channel object
 * @returns The channel object as this session may see it
 */
function presentChannel(
  db: Database,
  session: Session,
  guildId: string,
  channel: JsonObject
): JsonObject {
  return getViewableChannelIds(db, guildId, session.botId).has(
    channel.id as string
  )
    ? channel
    : (presentChannels(db, session, guildId, [channel])[0] ?? channel)
}

/**
 * Checks whether the message content restriction applies to a message.
 * Without the MESSAGE_CONTENT intent, a bot only sees the content of its own
 * messages, of DMs and of messages mentioning it.
 * @param session - Receiving session
 * @param message - Message object
 * @returns true if the content has to be removed
 */
function isContentWithheld(session: Session, message: JsonObject): boolean {
  if (hasIntent(session.intents, GatewayIntentBits.MessageContent)) return false
  const author = message.author as { id?: string } | undefined
  if (author?.id === session.botId) return false
  const mentions = (message.mentions ?? []) as { id: string }[]
  return mentions.every(({ id }) => id !== session.botId)
}

/**
 * Removes user-written content from a message (and the message it replies to)
 * when the session lacks the MESSAGE_CONTENT intent.
 * @param session - Receiving session
 * @param message - Message object
 * @returns The message as this session may see it
 */
function withholdContent(session: Session, message: JsonObject): JsonObject {
  const visible: JsonObject = { ...message }
  if (isContentWithheld(session, message)) {
    visible.content = ''
    visible.embeds = []
    visible.attachments = []
    visible.components = []
    delete visible.poll
  }
  if (message.referenced_message) {
    visible.referenced_message = withholdContent(
      session,
      message.referenced_message as JsonObject
    )
  }
  return visible
}

/**
 * Adapts an event's data to what a session may see.
 * @param db - Database, if delivery is permission-aware
 * @param session - Receiving session
 * @param dispatch - The event
 * @returns The data to send
 */
function presentData(
  db: Database | undefined,
  session: Session,
  dispatch: GatewayDispatch
): JsonObject {
  const { data, event, guildId } = dispatch
  if (guildId === undefined || !db || session.botId === MOCK_BOT_ID) return data
  if (CHANNEL_EVENTS.has(event)) {
    return presentChannel(db, session, guildId, data)
  }
  if (MESSAGE_EVENTS.has(event)) return withholdContent(session, data)
  return event === 'AUTO_MODERATION_ACTION_EXECUTION' &&
    !hasIntent(session.intents, GatewayIntentBits.MessageContent)
    ? { ...data, content: '', matched_content: '' }
    : data
}

/**
 * Checks whether a THREAD_MEMBERS_UPDATE adds or removes the session's bot.
 * @param session - Receiving session
 * @param data - Event data
 * @returns true if the bot was added to or removed from the thread
 */
function concernsOwnThreadMembership(
  session: Session,
  data: JsonObject
): boolean {
  const added = (data.added_members ?? []) as { user_id: string }[]
  const removed = (data.removed_member_ids ?? []) as string[]
  return (
    added.some(({ user_id: userId }) => userId === session.botId) ||
    removed.includes(session.botId)
  )
}

/**
 * Checks whether a session subscribed to an event through its intents.
 * @param session - Receiving session
 * @param rule - Delivery rule of the event
 * @param dispatch - The event
 * @returns true if the intents allow the event
 */
function isSubscribed(
  session: Session,
  rule: GatewayEventRule,
  dispatch: GatewayDispatch
): boolean {
  const { data, event, guildId } = dispatch
  const intent = guildId === undefined ? rule.dmIntent : rule.guildIntent
  const subscribed = intent === undefined || hasIntent(session.intents, intent)
  // Without the GUILD_MEMBERS intent, a bot still learns about changes to its
  // own member and thread memberships.
  if (event === 'GUILD_MEMBER_UPDATE') {
    return (
      subscribed ||
      (data.user as { id?: string } | undefined)?.id === session.botId
    )
  }
  if (event === 'THREAD_MEMBERS_UPDATE') {
    return (
      subscribed &&
      (hasIntent(session.intents, GatewayIntentBits.GuildMembers) ||
        concernsOwnThreadMembership(session, data))
    )
  }
  return subscribed
}

/**
 * Checks whether a session's bot takes part in the guild or DM an event
 * happened in and holds the permissions the event needs.
 * @param db - Database
 * @param session - Receiving session
 * @param rule - Delivery rule of the event
 * @param dispatch - The event
 * @returns true if the bot may receive the event
 */
function hasAccess(
  db: Database,
  session: Session,
  rule: GatewayEventRule,
  dispatch: GatewayDispatch
): boolean {
  const { channelId, guildId, recipients } = dispatch
  const { botId } = session
  if (recipients) return recipients.includes(botId)
  if (guildId === undefined) {
    return (
      channelId === undefined ||
      db
        .prepare(
          'SELECT 1 FROM channel_recipients WHERE channel_id = ? AND user_id = ?'
        )
        .get(channelId, botId) !== undefined
    )
  }
  if (!isBotInGuild(db, guildId, botId)) return false
  if (
    rule.anyPermission !== undefined &&
    (getEffectiveGuildPermissions(db, guildId, botId) & rule.anyPermission) ===
      0n
  ) {
    return false
  }
  if (channelId === undefined || rule.channelPermission === undefined) {
    return true
  }
  // A bot removed from a private thread can no longer view it, but is told.
  if (
    dispatch.event === 'THREAD_MEMBERS_UPDATE' &&
    concernsOwnThreadMembership(session, dispatch.data)
  ) {
    return true
  }
  return rule.channelPermission === VIEW_CHANNEL
    ? canViewChannel(db, guildId, botId, channelId)
    : (getEffectiveChannelPermissions(db, guildId, channelId, botId) &
        rule.channelPermission) !==
        0n
}

/**
 * Sends an event to every session that may receive it.
 * @param manager - Session manager
 * @param db - Database used for membership and permissions. Without one,
 * only intents, sharding and the application are considered.
 * @param dispatch - The event
 */
export function deliverDispatch(
  manager: SessionManager,
  db: Database | undefined,
  dispatch: GatewayDispatch
): void {
  const rule: GatewayEventRule = GATEWAY_EVENT_RULES[dispatch.event]
  const sessions =
    dispatch.applicationId === undefined
      ? manager.getAll()
      : manager.getByBotId(dispatch.applicationId)
  for (const session of sessions) {
    if (!isSubscribed(session, rule, dispatch)) continue
    if (!isOnShard(session.shard, dispatch.guildId)) continue
    if (
      db &&
      session.botId !== MOCK_BOT_ID &&
      !hasAccess(db, session, rule, dispatch)
    ) {
      continue
    }
    sendDispatch(
      manager,
      session,
      dispatch.event,
      presentData(db, session, dispatch)
    )
  }
}

/**
 * Sends CHANNEL_UPDATE with the full channel for every channel a bot can
 * view since the last change but previously received obfuscated, followed by
 * THREAD_LIST_SYNC with their active threads. Losing access is only
 * remembered: Discord documents no event for it.
 * @param manager - Session manager
 * @param db - Database
 * @param guildId - Guild whose permissions changed
 * @param announcedChannelId - Channel whose CHANNEL_UPDATE was already sent
 */
export function syncChannelVisibility(
  manager: SessionManager,
  db: Database,
  guildId: string,
  announcedChannelId?: string
): void {
  for (const session of manager.getAll()) {
    if (
      session.botId === MOCK_BOT_ID ||
      !hasIntent(session.intents, GatewayIntentBits.Guilds) ||
      !isOnShard(session.shard, guildId) ||
      !isBotInGuild(db, guildId, session.botId)
    ) {
      continue
    }
    const viewable = getViewableChannelIds(db, guildId, session.botId)
    const gained: string[] = []
    for (const channel of getGuildChannels(db, guildId)) {
      if (!viewable.has(channel.id)) {
        session.obfuscatedChannels.add(channel.id)
        continue
      }
      if (!session.obfuscatedChannels.delete(channel.id)) continue
      gained.push(channel.id)
      if (channel.id !== announcedChannelId) {
        sendDispatch(manager, session, 'CHANNEL_UPDATE', channel)
      }
    }
    if (gained.length > 0) {
      sendDispatch(manager, session, 'THREAD_LIST_SYNC', {
        guild_id: guildId,
        channel_ids: gained,
        ...getActiveThreadsForUser(db, guildId, session.botId, gained),
      })
    }
  }
}
