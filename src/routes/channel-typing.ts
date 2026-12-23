/**
 * Channel typing indicator API routing
 *
 * Implements the trigger-typing-indicator endpoint, which announces the typing
 * user as TYPING_START. The latest indicator is also recorded.
 */

import { Hono } from 'hono'
import type { Database } from '../db'
import { DiscordErrorCode } from '../errors'
import { emitDispatch } from '../gateway/bus'
import { requireEntity } from '../lib/route-helpers'
import type { AppEnv } from '../middleware/auth'
import { getChannel, type ChannelObject } from '../services/channels'
import { getGuildMember } from '../services/guild-members'

/**
 * Announces that a user started typing.
 * @param db - Database
 * @param channel - Channel the user types in
 * @param userId - Typing user
 */
function startTyping(
  db: Database,
  channel: ChannelObject,
  userId: string
): void {
  const guildId = channel.guild_id ?? undefined
  const member = guildId ? getGuildMember(db, guildId, userId) : null
  emitDispatch({
    event: 'TYPING_START',
    guildId,
    channelId: channel.id,
    data: {
      channel_id: channel.id,
      ...(guildId && { guild_id: guildId }),
      user_id: userId,
      timestamp: Math.floor(Date.now() / 1000),
      ...(member && { member }),
    },
  })
}

/**
 * Creates the channel typing indicator API routes.
 * @param db - Database
 * @returns Hono router instance
 */
export function createChannelTypingRoutes(db: Database): Hono<AppEnv> {
  const app = new Hono<AppEnv>()

  // POST /channels/:channelId/typing — Trigger the typing indicator.
  app.post('/channels/:channelId/typing', (c) => {
    const { channelId } = c.req.param()
    const channel = requireEntity(
      c,
      getChannel(db, channelId),
      DiscordErrorCode.UNKNOWN_CHANNEL,
      'Unknown Channel'
    )
    if (channel instanceof Response) return channel
    db.prepare(
      "UPDATE channels SET typing_at = datetime('now') WHERE id = ?"
    ).run(channelId)
    const userId = c.get('bot')?.user_id
    if (userId !== undefined) startTyping(db, channel, userId)
    return channel.type === 3 ? c.json({}) : c.body(null, 204)
  })

  return app
}
