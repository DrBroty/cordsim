/**
 * Message pin operations service
 *
 * Provides pin/unpin/list operations for channel message pins.
 */

import { AuditLogEvent } from 'discord-api-types/v10'
import type { Database } from '../db'
import { emitDispatch } from '../gateway/bus'
import { currentActor } from '../lib/request-actor'
import { generateSnowflake } from '../snowflake'
import { toDiscordTimestamp } from '../timestamp'
import { recordAuditLog } from './audit-log'
import {
  createMessage,
  emitMessageUpdate,
  getGuildIdForChannel,
  getMessage,
  hydrateMessageRow,
  type MessageRow,
  type MessageObject,
} from './messages'

/** Type of the system message announcing a pin */
const PINNED_MESSAGE = 6

/** Pins a channel can have */
const MAX_PINS = 250

/**
 * Retrieves the list of pinned messages.
 * @param db - Database
 * @param channelId - Channel ID
 * @param baseUrl - Base URL
 * @returns Array of message objects
 */
export function getPinnedMessages(
  db: Database,
  channelId: string,
  baseUrl: string
): MessageObject[] {
  const rows = db
    .prepare(
      `SELECT m.* FROM messages m
       JOIN pins p ON p.message_id = m.id
       WHERE p.channel_id = ?
       ORDER BY p.pinned_at ASC`
    )
    .all(channelId) as MessageRow[]

  return rows
    .map((r) => hydrateMessageRow(db, r, baseUrl))
    .filter((m): m is MessageObject => m !== null)
}

/** A pinned message paired with the timestamp it was pinned at. */
export interface PinnedMessageEntry {
  /** The pinned message object */
  message: MessageObject
  /** ISO-8601 UTC timestamp of when the message was pinned */
  pinnedAt: string
}

/**
 * Converts SQLite's naive "YYYY-MM-DD HH:MM:SS" UTC timestamp into an ISO-8601
 * UTC string. The space separator is normalized to "T" and a "Z" suffix is
 * appended so the value is parsed as UTC rather than the host's local timezone.
 * @param value - Naive UTC timestamp string from SQLite
 * @returns ISO-8601 UTC timestamp string
 */
function sqliteUtcToIso(value: string): string {
  return toDiscordTimestamp(new Date(`${value.replace(' ', 'T')}Z`))
}

/**
 * Retrieves pinned messages together with their pin timestamps using a single
 * joined query (avoiding a separate lookup of the `pins` table).
 * @param db - Database
 * @param channelId - Channel ID
 * @param baseUrl - Base URL
 * @returns Array of pinned message entries ordered by pin time (ascending)
 */
export function getPinnedMessageEntries(
  db: Database,
  channelId: string,
  baseUrl: string
): PinnedMessageEntry[] {
  const rows = db
    .prepare(
      `SELECT m.*, p.pinned_at AS pinned_at FROM messages m
       JOIN pins p ON p.message_id = m.id
       WHERE p.channel_id = ?
       ORDER BY p.pinned_at ASC`
    )
    .all(channelId) as (MessageRow & { pinned_at: string })[]

  const entries: PinnedMessageEntry[] = []
  for (const row of rows) {
    const message = hydrateMessageRow(db, row, baseUrl)
    if (message === null) continue
    entries.push({ message, pinnedAt: sqliteUtcToIso(row.pinned_at) })
  }
  return entries
}

/**
 * Announces a pinned or unpinned message: the message itself changes, the
 * channel gets a new last pin timestamp and the action is logged.
 * @param db - Database
 * @param message - The message after the change
 */
function announcePinChange(db: Database, message: MessageObject): void {
  const channelId = message.channel_id
  const { last } = db
    .prepare('SELECT MAX(pinned_at) AS last FROM pins WHERE channel_id = ?')
    .get(channelId) as { last: string | null }
  const lastPinTimestamp = last === null ? null : sqliteUtcToIso(last)
  db.prepare('UPDATE channels SET last_pin_timestamp = ? WHERE id = ?').run(
    lastPinTimestamp,
    channelId
  )
  emitMessageUpdate(db, message)
  const guildId = getGuildIdForChannel(db, channelId)
  emitDispatch({
    event: 'CHANNEL_PINS_UPDATE',
    guildId,
    channelId,
    data: {
      ...(guildId !== undefined && { guild_id: guildId }),
      channel_id: channelId,
      last_pin_timestamp: lastPinTimestamp,
    },
  })
  if (guildId === undefined) return
  recordAuditLog(db, {
    guildId,
    actionType: message.pinned
      ? AuditLogEvent.MessagePin
      : AuditLogEvent.MessageUnpin,
    targetId: message.author.id,
    options: { channel_id: channelId, message_id: message.id },
  })
}

/**
 * Pins a message. Like on Discord, a system message in the channel tells who
 * pinned it.
 * @param db - Database
 * @param channelId - Channel ID
 * @param messageId - Message ID
 * @param baseUrl - Base URL (for attachment URLs)
 * @returns Error code (0 = success, 10008 = message not found, 30003 = limit reached, 50019 = different channel)
 */
export function pinMessage(
  db: Database,
  channelId: string,
  messageId: string,
  baseUrl = ''
): 0 | 10_008 | 30_003 | 50_019 {
  // Verify the message is in the same channel
  const msg = db
    .prepare('SELECT channel_id FROM messages WHERE id = ?')
    .get(messageId) as { channel_id: string } | undefined

  // Like real Discord, a nonexistent message returns 404 Unknown Message
  if (!msg) return 10_008
  if (msg.channel_id !== channelId) return 50_019

  // Pinning an already-pinned message is a no-op success, matching real
  // Discord's idempotent pin endpoint (relied on by discord.js/discord.py and
  // other client implementations). spec/openapi.json does not document this
  // case, but the spec's silence here is not evidence to the contrary.
  const existing = db
    .prepare('SELECT 1 FROM pins WHERE channel_id = ? AND message_id = ?')
    .get(channelId, messageId)
  if (existing) return 0

  // Limit check
  const count = (
    db
      .prepare('SELECT COUNT(*) as cnt FROM pins WHERE channel_id = ?')
      .get(channelId) as { cnt: number }
  ).cnt
  if (count >= MAX_PINS) return 30_003

  db.prepare('INSERT INTO pins (channel_id, message_id) VALUES (?, ?)').run(
    channelId,
    messageId
  )
  db.prepare('UPDATE messages SET pinned = 1 WHERE id = ?').run(messageId)
  const pinned = getMessage(db, messageId, baseUrl)
  if (pinned) announcePinChange(db, pinned)

  const actor = currentActor()
  if (
    actor &&
    db.prepare('SELECT 1 FROM users WHERE id = ?').get(actor.userId)
  ) {
    createMessage(
      db,
      {
        messageId: generateSnowflake(),
        channelId,
        authorId: actor.userId,
        authorToken: '',
        type: PINNED_MESSAGE,
        messageReference: { message_id: messageId },
      },
      baseUrl
    )
  }
  return 0
}

/**
 * Unpins a message. Does nothing if it is not pinned.
 * @param db - Database
 * @param channelId - Channel ID
 * @param messageId - Message ID
 * @param baseUrl - Base URL (for attachment URLs)
 */
export function unpinMessage(
  db: Database,
  channelId: string,
  messageId: string,
  baseUrl = ''
): void {
  const { changes } = db
    .prepare('DELETE FROM pins WHERE channel_id = ? AND message_id = ?')
    .run(channelId, messageId)
  if (changes === 0) return
  db.prepare('UPDATE messages SET pinned = 0 WHERE id = ?').run(messageId)
  const unpinned = getMessage(db, messageId, baseUrl)
  if (unpinned) announcePinChange(db, unpinned)
}
