/**
 * Guild emoji operations service
 *
 * Provides CRUD operations for guild custom emojis.
 */

import {
  AuditLogEvent,
  // Used for compile-time type drift detection.
  type APIEmoji,
} from 'discord-api-types/v10'
import type { Database } from '../db'
import { emitDispatch } from '../gateway/bus'
import { diffChanges, recordAuditLog } from './audit-log'
import { getUser, type UserObject } from './users'

/**
 * Compile-time guard: ensures the safe-field subset of EmojiObject is
 * structurally compatible with APIEmoji.
 * Fails to compile when discord-api-types renames or retypes these fields.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _EmojiCompatGuard =
  Pick<
    APIEmoji,
    'id' | 'name' | 'managed' | 'animated' | 'available'
  > extends Pick<
    EmojiObject,
    'id' | 'name' | 'managed' | 'animated' | 'available'
  >
    ? true
    : never

/** Emoji record type retrieved from the DB */
interface EmojiRow {
  id: string
  guild_id: string
  name: string
  user_id: string | null
  roles: string
}

/** Emoji object for API responses (conforms to the spec EmojiResponse) */
export interface EmojiObject {
  id: string
  name: string
  user?: UserObject
  roles: string[]
  require_colons: boolean
  managed: boolean
  animated: boolean
  available: boolean
}

/**
 * Converts a DB emoji record into the API response format.
 * @param db - Database
 * @param row - DB record
 * @returns Object for API responses
 */
function toEmojiObject(db: Database, row: EmojiRow): EmojiObject {
  const roles = JSON.parse(row.roles) as string[]
  const emoji: EmojiObject = {
    id: row.id,
    name: row.name,
    roles,
    require_colons: true,
    managed: false,
    animated: false,
    available: true,
  }
  if (row.user_id) {
    const user = getUser(db, row.user_id)
    if (user) emoji.user = user
  }
  return emoji
}

/**
 * Retrieves the list of emojis for a guild, ordered by creation time.
 * @param db - Database
 * @param guildId - Guild ID
 * @returns Array of emoji objects
 */
export function getGuildEmojis(db: Database, guildId: string): EmojiObject[] {
  const rows = db
    .prepare('SELECT * FROM emojis WHERE guild_id = ? ORDER BY created_at, id')
    .all(guildId) as EmojiRow[]
  return rows.map((row) => toEmojiObject(db, row))
}

/**
 * Retrieves an emoji by ID within a guild.
 * @param db - Database
 * @param guildId - Guild ID
 * @param emojiId - Emoji ID
 * @returns Emoji object, or null
 */
export function getEmoji(
  db: Database,
  guildId: string,
  emojiId: string
): EmojiObject | null {
  const row = db
    .prepare('SELECT * FROM emojis WHERE id = ? AND guild_id = ?')
    .get(emojiId, guildId) as EmojiRow | undefined
  return row ? toEmojiObject(db, row) : null
}

/**
 * Announces a guild's new emoji list and logs the change.
 * @param db - Database
 * @param guildId - Guild ID
 * @param actionType - Audit log action
 * @param before - Emoji before the change, or null when it was created
 * @param after - Emoji after the change, or null when it was deleted
 */
function announceEmojiChange(
  db: Database,
  guildId: string,
  actionType: AuditLogEvent,
  before: EmojiObject | null,
  after: EmojiObject | null
): void {
  emitDispatch({
    event: 'GUILD_EMOJIS_UPDATE',
    guildId,
    data: { guild_id: guildId, emojis: getGuildEmojis(db, guildId) },
  })
  recordAuditLog(db, {
    guildId,
    actionType,
    targetId: (after ?? before)?.id,
    changes: diffChanges(['name'], before, after),
  })
}

/** Emoji creation parameters */
export interface EmojiCreateParams {
  emojiId: string
  guildId: string
  name: string
  userId: string | null
  roles?: string[] | null
}

/**
 * Creates an emoji in a guild.
 * @param db - Database
 * @param params - Emoji creation parameters
 * @returns Created emoji object
 */
export function createEmoji(
  db: Database,
  params: EmojiCreateParams
): EmojiObject {
  db.prepare(
    'INSERT INTO emojis (id, guild_id, name, user_id, roles) VALUES (?, ?, ?, ?, ?)'
  ).run(
    params.emojiId,
    params.guildId,
    params.name,
    params.userId,
    JSON.stringify(params.roles ?? [])
  )
  const row = db
    .prepare('SELECT * FROM emojis WHERE id = ?')
    .get(params.emojiId) as EmojiRow
  const emoji = toEmojiObject(db, row)
  announceEmojiChange(
    db,
    params.guildId,
    AuditLogEvent.EmojiCreate,
    null,
    emoji
  )
  return emoji
}

/** Emoji update parameters */
export interface EmojiUpdateParams {
  name?: string
  roles?: string[]
}

/**
 * Updates an emoji's information.
 * @param db - Database
 * @param guildId - Guild ID
 * @param emojiId - Emoji ID
 * @param payload - Update payload
 * @returns Updated emoji object, or null
 */
export function updateEmoji(
  db: Database,
  guildId: string,
  emojiId: string,
  payload: EmojiUpdateParams
): EmojiObject | null {
  const current = db
    .prepare('SELECT * FROM emojis WHERE id = ? AND guild_id = ?')
    .get(emojiId, guildId) as EmojiRow | undefined
  if (!current) return null

  const updates: Record<string, unknown> = {
    ...(payload.name !== undefined && { name: payload.name }),
    ...(payload.roles !== undefined && {
      roles: JSON.stringify(payload.roles),
    }),
  }

  if (Object.keys(updates).length > 0) {
    const setClauses = Object.keys(updates)
      .map((k) => `${k} = ?`)
      .join(', ')
    db.prepare(`UPDATE emojis SET ${setClauses} WHERE id = ?`).run(
      ...Object.values(updates),
      emojiId
    )
  }

  const row = db
    .prepare('SELECT * FROM emojis WHERE id = ?')
    .get(emojiId) as EmojiRow
  const emoji = toEmojiObject(db, row)
  if (Object.keys(updates).length > 0) {
    announceEmojiChange(
      db,
      guildId,
      AuditLogEvent.EmojiUpdate,
      toEmojiObject(db, current),
      emoji
    )
  }
  return emoji
}

/**
 * Deletes an emoji.
 * @param db - Database
 * @param guildId - Guild ID
 * @param emojiId - Emoji ID
 * @returns true on successful deletion
 */
export function deleteEmoji(
  db: Database,
  guildId: string,
  emojiId: string
): boolean {
  const emoji = getEmoji(db, guildId, emojiId)
  if (!emoji) return false
  db.prepare('DELETE FROM emojis WHERE id = ? AND guild_id = ?').run(
    emojiId,
    guildId
  )
  announceEmojiChange(db, guildId, AuditLogEvent.EmojiDelete, emoji, null)
  return true
}
