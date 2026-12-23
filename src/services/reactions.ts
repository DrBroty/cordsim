/**
 * Reaction operations service
 *
 * Provides add/remove/list operations for message reactions.
 */

import type { Database } from '../db'
import { emitDispatch, gatewayBus } from '../gateway/bus'
import { getGuildMember } from './guild-members'
import { getGuildIdForChannel, toReactionEmoji, type UserRow } from './messages'

/** Where a reacted message is and who wrote it */
interface ReactionTarget {
  channelId: string
  guildId: string | undefined
  authorId: string
}

/**
 * Locates a message.
 * @param db - Database
 * @param messageId - Message ID
 * @returns Its channel, guild and author, or null if it does not exist
 */
function findReactionTarget(
  db: Database,
  messageId: string
): ReactionTarget | null {
  const row = db
    .prepare('SELECT channel_id, author_id FROM messages WHERE id = ?')
    .get(messageId) as { channel_id: string; author_id: string } | undefined
  return row
    ? {
        channelId: row.channel_id,
        guildId: getGuildIdForChannel(db, row.channel_id),
        authorId: row.author_id,
      }
    : null
}

/**
 * Finds the stored form of an emoji on a message. A custom emoji is
 * identified by its ID alone, whatever name the request used.
 * @param db - Database
 * @param messageId - Message ID
 * @param emoji - Unicode emoji or `name:id` of a custom emoji
 * @returns The emoji as stored, or as given if nobody reacted with it
 */
export function resolveStoredEmoji(
  db: Database,
  messageId: string,
  emoji: string
): string {
  const { id } = toReactionEmoji(db, emoji)
  if (id === null) return emoji
  const row = db
    .prepare(
      'SELECT emoji FROM reactions WHERE message_id = ? AND emoji LIKE ? LIMIT 1'
    )
    .get(messageId, `%:${id}`) as { emoji: string } | undefined
  return row?.emoji ?? emoji
}

/**
 * Adds a reaction.
 * @param db - Database
 * @param messageId - Message ID
 * @param userId - User ID
 * @param emoji - Emoji
 * @returns true on successful addition
 */
export function addReaction(
  db: Database,
  messageId: string,
  userId: string,
  emoji: string
): boolean {
  let inserted: boolean
  try {
    const result = db
      .prepare(
        'INSERT OR IGNORE INTO reactions (message_id, user_id, emoji) VALUES (?, ?, ?)'
      )
      .run(messageId, userId, resolveStoredEmoji(db, messageId, emoji))
    inserted = result.changes > 0
  } catch {
    return false
  }

  // Gateway emission happens outside the try/catch so a listener throwing
  // synchronously cannot make this function incorrectly report a DB failure.
  // Only emit when the row was actually inserted, so a duplicate reaction
  // (INSERT OR IGNORE with no state change) does not produce a spurious
  // MESSAGE_REACTION_ADD dispatch.
  const target = inserted ? findReactionTarget(db, messageId) : null
  if (target) {
    const member =
      target.guildId === undefined
        ? null
        : getGuildMember(db, target.guildId, userId)
    gatewayBus.emit('message.reaction.add', {
      guildId: target.guildId,
      channelId: target.channelId,
      messageId,
      userId,
      emoji: { ...toReactionEmoji(db, emoji) },
      ...(member && { member: { ...member } }),
      messageAuthorId: target.authorId,
    })
  }

  return true
}

/**
 * Removes a reaction (the user's own reaction).
 * @param db - Database
 * @param messageId - Message ID
 * @param userId - User ID
 * @param emoji - Emoji
 * @returns false if there was no such reaction
 */
export function removeReaction(
  db: Database,
  messageId: string,
  userId: string,
  emoji: string
): boolean {
  const result = db
    .prepare(
      'DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?'
    )
    .run(messageId, userId, resolveStoredEmoji(db, messageId, emoji))

  // Only emit when a reaction was actually deleted, so removing a
  // non-existent reaction does not produce a misleading
  // MESSAGE_REACTION_REMOVE dispatch.
  if (result.changes === 0) return false

  const target = findReactionTarget(db, messageId)
  if (target) {
    gatewayBus.emit('message.reaction.remove', {
      guildId: target.guildId,
      channelId: target.channelId,
      messageId,
      userId,
      emoji: { ...toReactionEmoji(db, emoji) },
    })
  }
  return true
}

/**
 * Removes all reactions for the specified emoji.
 * @param db - Database
 * @param messageId - Message ID
 * @param emoji - Emoji
 */
export function removeEmojiReactions(
  db: Database,
  messageId: string,
  emoji: string
): void {
  const { changes } = db
    .prepare('DELETE FROM reactions WHERE message_id = ? AND emoji = ?')
    .run(messageId, resolveStoredEmoji(db, messageId, emoji))
  const target = changes > 0 ? findReactionTarget(db, messageId) : null
  if (!target) return
  emitDispatch({
    event: 'MESSAGE_REACTION_REMOVE_EMOJI',
    guildId: target.guildId,
    channelId: target.channelId,
    data: {
      channel_id: target.channelId,
      ...(target.guildId !== undefined && { guild_id: target.guildId }),
      message_id: messageId,
      emoji: toReactionEmoji(db, emoji),
    },
  })
}

/**
 * Removes all reactions from a message.
 * @param db - Database
 * @param messageId - Message ID
 */
export function removeAllReactions(db: Database, messageId: string): void {
  const { changes } = db
    .prepare('DELETE FROM reactions WHERE message_id = ?')
    .run(messageId)
  const target = changes > 0 ? findReactionTarget(db, messageId) : null
  if (!target) return
  emitDispatch({
    event: 'MESSAGE_REACTION_REMOVE_ALL',
    guildId: target.guildId,
    channelId: target.channelId,
    data: {
      channel_id: target.channelId,
      message_id: messageId,
      ...(target.guildId !== undefined && { guild_id: target.guildId }),
    },
  })
}

/**
 * Retrieves the list of users who reacted.
 * @param db - Database
 * @param messageId - Message ID
 * @param emoji - Emoji
 * @param limit - Number of items to retrieve (clamped to 100, default 25)
 * @param after - Pagination cursor (user ID)
 * @returns Array of user records
 */
export function getReactionUsers(
  db: Database,
  messageId: string,
  emoji: string,
  limit = 25,
  after?: string
): UserRow[] {
  const clampedLimit = Math.min(limit, 100)
  const stored = resolveStoredEmoji(db, messageId, emoji)
  return after
    ? (db
        .prepare(
          `SELECT u.* FROM users u
         JOIN reactions r ON r.user_id = u.id
         WHERE r.message_id = ? AND r.emoji = ? AND u.id > ?
         ORDER BY u.id ASC LIMIT ?`
        )
        .all(messageId, stored, after, clampedLimit) as UserRow[])
    : (db
        .prepare(
          `SELECT u.* FROM users u
       JOIN reactions r ON r.user_id = u.id
       WHERE r.message_id = ? AND r.emoji = ?
       ORDER BY u.id ASC LIMIT ?`
        )
        .all(messageId, stored, clampedLimit) as UserRow[])
}
