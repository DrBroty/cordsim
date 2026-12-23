/**
 * Guild access service
 *
 * Answers which guilds a bot is in and which channels it can view. Used for
 * delivering Gateway events and for the channel list.
 */

import type { Database } from '../db'
import {
  getChannelOverwritesForChannels,
  type ChannelOverwriteObject,
} from './channels'
import {
  ALL_PERMISSIONS,
  applyChannelOverwrites,
  getChannelMemberPermissions,
  getGuildMemberPermissions,
  readMemberRoleIds,
} from './permissions'

const VIEW_CHANNEL = 1n << 10n
const MANAGE_THREADS = 1n << 34n

/** The channel properties that decide who can view it */
export interface ViewableChannel {
  id: string
  type: number
  parent_id: string | null
  permission_overwrites: ChannelOverwriteObject[]
}

/**
 * Lists the guilds a bot is in: the ones registered under its token, unless
 * it left them, and the ones it is a regular member of.
 * @param db - Database
 * @param botToken - Bot token including the `Bot ` prefix
 * @param userId - Bot user ID
 * @returns Guild IDs
 */
export function getGuildIdsOfBot(
  db: Database,
  botToken: string,
  userId: string
): string[] {
  const rows = db
    .prepare(
      `SELECT id FROM guilds
       WHERE (bot_token = ? AND bot_left = 0)
          OR id IN (SELECT guild_id FROM guild_members WHERE user_id = ?)
       ORDER BY id`
    )
    .all(botToken, userId) as { id: string }[]
  return rows.map((row) => row.id)
}

/**
 * Checks whether a bot is in a guild.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - Bot user ID
 * @returns true if the bot is in the guild
 */
export function isBotInGuild(
  db: Database,
  guildId: string,
  userId: string
): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM guilds g
         WHERE g.id = @guildId AND (
           (g.bot_left = 0 AND g.bot_token IN
             (SELECT token FROM bots WHERE user_id = @userId))
           OR EXISTS (SELECT 1 FROM guild_members m
             WHERE m.guild_id = g.id AND m.user_id = @userId)
         )`
      )
      .get({ guildId, userId }) !== undefined
  )
}

/**
 * Checks whether an authenticated request may use a guild: the guild belongs
 * to its token, or the acting user is a member.
 * @param db - Database
 * @param guildId - Guild ID
 * @param bot - The authenticated bot
 * @returns true if the guild may be used
 */
export function hasGuildAccess(
  db: Database,
  guildId: string,
  bot: { token: string; user_id: string } | undefined
): boolean {
  if (!bot) return false
  const guild = db
    .prepare('SELECT bot_token FROM guilds WHERE id = ?')
    .get(guildId) as { bot_token: string } | undefined
  return (
    guild?.bot_token === bot.token || isBotInGuild(db, guildId, bot.user_id)
  )
}

/**
 * Computes a user's guild-level permissions. A bot whose guild was seeded
 * without a member row for it holds every permission, like the owner.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @returns The permission bitfield
 */
export function getEffectiveGuildPermissions(
  db: Database,
  guildId: string,
  userId: string
): bigint {
  return getGuildMemberPermissions(db, guildId, userId) ?? ALL_PERMISSIONS
}

/**
 * Computes a user's permissions in a channel or thread. See
 * {@link getEffectiveGuildPermissions} for users without a member row.
 * @param db - Database
 * @param guildId - Guild ID
 * @param channelId - Channel or thread ID
 * @param userId - User ID
 * @returns The permission bitfield
 */
export function getEffectiveChannelPermissions(
  db: Database,
  guildId: string,
  channelId: string,
  userId: string
): bigint {
  return (
    getChannelMemberPermissions(db, guildId, channelId, userId) ??
    ALL_PERMISSIONS
  )
}

/**
 * Gets the voice channel a user is connected to.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @returns The channel ID, or null when not connected
 */
function getConnectedVoiceChannelId(
  db: Database,
  guildId: string,
  userId: string
): string | null {
  const row = db
    .prepare(
      'SELECT channel_id FROM guild_voice_states WHERE guild_id = ? AND user_id = ?'
    )
    .get(guildId, userId) as { channel_id: string | null } | undefined
  return row?.channel_id ?? null
}

/**
 * Selects the channels a user can view: those with the VIEW_CHANNEL
 * permission, the voice channel the user is connected to, and the categories
 * of all these channels.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @param channels - Channels to check (without threads)
 * @returns IDs of the viewable channels
 */
export function selectViewableChannelIds(
  db: Database,
  guildId: string,
  userId: string,
  channels: readonly ViewableChannel[]
): Set<string> {
  const base = getEffectiveGuildPermissions(db, guildId, userId)
  if (base === ALL_PERMISSIONS) return new Set(channels.map(({ id }) => id))
  const roleIds = new Set(readMemberRoleIds(db, guildId, userId))
  const connectedTo = getConnectedVoiceChannelId(db, guildId, userId)
  const viewable = channels.filter(
    (channel) =>
      channel.id === connectedTo ||
      (applyChannelOverwrites(
        base,
        channel.permission_overwrites,
        guildId,
        roleIds,
        userId
      ) &
        VIEW_CHANNEL) !==
        0n
  )
  const ids = new Set(viewable.map(({ id }) => id))
  for (const { parent_id: parentId } of viewable) {
    if (parentId !== null) ids.add(parentId)
  }
  return ids
}

/**
 * Lists the channels of a guild a user can view.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @returns IDs of the viewable channels (without threads)
 */
export function getViewableChannelIds(
  db: Database,
  guildId: string,
  userId: string
): Set<string> {
  const rows = db
    .prepare(
      'SELECT id, type, parent_id FROM channels WHERE guild_id = ? AND type NOT IN (10, 11, 12)'
    )
    .all(guildId) as Omit<ViewableChannel, 'permission_overwrites'>[]
  const overwrites = getChannelOverwritesForChannels(
    db,
    rows.map(({ id }) => id)
  )
  return selectViewableChannelIds(
    db,
    guildId,
    userId,
    rows.map((row) => ({
      ...row,
      permission_overwrites: overwrites.get(row.id) ?? [],
    }))
  )
}

/**
 * Checks whether a user can view a single channel or thread. A private
 * thread is only visible to its members and to moderators of its parent.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @param channelId - Channel or thread ID
 * @returns true if the user can view the channel
 */
export function canViewChannel(
  db: Database,
  guildId: string,
  userId: string,
  channelId: string
): boolean {
  const permissions = getEffectiveChannelPermissions(
    db,
    guildId,
    channelId,
    userId
  )
  if (permissions === ALL_PERMISSIONS) return true
  const row = db
    .prepare('SELECT type FROM channels WHERE id = ?')
    .get(channelId) as { type: number } | undefined
  if (row?.type === 4) {
    return getViewableChannelIds(db, guildId, userId).has(channelId)
  }
  if ((permissions & VIEW_CHANNEL) === 0n) {
    return getConnectedVoiceChannelId(db, guildId, userId) === channelId
  }
  return (
    row?.type !== 12 ||
    (permissions & MANAGE_THREADS) !== 0n ||
    db
      .prepare(
        'SELECT 1 FROM thread_members WHERE thread_id = ? AND user_id = ?'
      )
      .get(channelId, userId) !== undefined
  )
}
