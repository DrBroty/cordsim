/**
 * Guild ban operations service
 *
 * Provides listing, retrieval, creation, and removal of guild bans.
 */

import { AuditLogEvent } from 'discord-api-types/v10'
import type { Database } from '../db'
import { emitDispatch } from '../gateway/bus'
import { recordAuditLog } from './audit-log'
import { leaveGuild } from './guild-members'
import { deleteMessages } from './messages'
import { getUserOrUnknown, type UserObject } from './users'

/** Guild ban object for API responses (GuildBanResponse) */
export interface GuildBanObject {
  user: UserObject
  reason: string | null
}

/** Guild ban record type retrieved from the DB */
interface BanRow {
  guild_id: string
  user_id: string
  reason: string | null
}

/**
 * Retrieves a single guild ban.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - Banned user ID
 * @returns Guild ban object, or null when no ban exists
 */
export function getGuildBan(
  db: Database,
  guildId: string,
  userId: string
): GuildBanObject | null {
  const row = db
    .prepare('SELECT * FROM guild_bans WHERE guild_id = ? AND user_id = ?')
    .get(guildId, userId) as BanRow | undefined
  return row ? { user: getUserOrUnknown(db, userId), reason: row.reason } : null
}

/**
 * Retrieves the list of bans for a guild.
 * @param db - Database
 * @param guildId - Guild ID
 * @param limit - Number of items to retrieve (clamped to 1000, default 1000)
 * @param before - Pagination cursor; only bans with user_id lower than this
 * @param after - Pagination cursor; only bans with user_id greater than this
 * @returns Array of guild ban objects ordered by user_id ascending
 */
export function getGuildBans(
  db: Database,
  guildId: string,
  limit = 1000,
  before?: string,
  after?: string
): GuildBanObject[] {
  const clampedLimit = Math.min(limit, 1000)
  const conditions = ['guild_id = ?']
  const params: (string | number)[] = [guildId]
  if (after !== undefined) {
    conditions.push('user_id > ?')
    params.push(after)
  }
  if (before !== undefined) {
    conditions.push('user_id < ?')
    params.push(before)
  }
  params.push(clampedLimit)

  const rows = db
    .prepare(
      `SELECT * FROM guild_bans WHERE ${conditions.join(' AND ')}
       ORDER BY user_id ASC LIMIT ?`
    )
    .all(...params) as BanRow[]

  return rows.map((row) => ({
    user: getUserOrUnknown(db, row.user_id),
    reason: row.reason,
  }))
}

/**
 * Deletes the recent messages of a banned user in all channels of a guild.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - Banned user ID
 * @param seconds - Age up to which messages are deleted
 */
function deleteRecentMessages(
  db: Database,
  guildId: string,
  userId: string,
  seconds: number
): void {
  const rows = db
    .prepare(
      `SELECT id, channel_id FROM messages
       WHERE author_id = ?
         AND channel_id IN (SELECT id FROM channels WHERE guild_id = ?)
         AND datetime(created_at) >= datetime('now', ?)
       ORDER BY id`
    )
    .all(userId, guildId, `-${seconds} seconds`) as {
    id: string
    channel_id: string
  }[]
  const channelIds = new Set(rows.map((row) => row.channel_id))
  for (const channelId of channelIds) {
    deleteMessages(
      db,
      channelId,
      rows.filter((row) => row.channel_id === channelId).map(({ id }) => id)
    )
  }
}

/**
 * Bans a user, which also removes them from the guild. When
 * `deleteMessageSeconds` is greater than 0, their messages of that time span
 * are deleted as well. Banning a banned user again only updates the reason.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID to ban
 * @param reason - Ban reason (from the X-Audit-Log-Reason header), or null
 * @param deleteMessageSeconds - Age window (seconds) of the user's messages to delete
 * @returns false if the user was already banned
 */
export function createGuildBan(
  db: Database,
  guildId: string,
  userId: string,
  reason: string | null,
  deleteMessageSeconds = 0
): boolean {
  const isNew = getGuildBan(db, guildId, userId) === null
  db.prepare(
    `INSERT INTO guild_bans (guild_id, user_id, reason) VALUES (?, ?, ?)
     ON CONFLICT(guild_id, user_id) DO UPDATE SET reason = excluded.reason`
  ).run(guildId, userId, reason)

  if (isNew) {
    emitDispatch({
      event: 'GUILD_BAN_ADD',
      guildId,
      data: { guild_id: guildId, user: getUserOrUnknown(db, userId) },
    })
  }
  leaveGuild(db, guildId, userId)
  if (deleteMessageSeconds > 0) {
    deleteRecentMessages(db, guildId, userId, deleteMessageSeconds)
  }
  if (isNew) {
    recordAuditLog(db, {
      guildId,
      actionType: AuditLogEvent.MemberBanAdd,
      targetId: userId,
    })
  }
  return isNew
}

/**
 * Removes a guild ban (unban).
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - Banned user ID
 * @returns true on successful removal; false when no ban existed
 */
export function removeGuildBan(
  db: Database,
  guildId: string,
  userId: string
): boolean {
  const result = db
    .prepare('DELETE FROM guild_bans WHERE guild_id = ? AND user_id = ?')
    .run(guildId, userId)
  if (result.changes === 0) return false
  emitDispatch({
    event: 'GUILD_BAN_REMOVE',
    guildId,
    data: { guild_id: guildId, user: getUserOrUnknown(db, userId) },
  })
  recordAuditLog(db, {
    guildId,
    actionType: AuditLogEvent.MemberBanRemove,
    targetId: userId,
  })
  return true
}
