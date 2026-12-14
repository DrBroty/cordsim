/**
 * Test-control simulation of user actions
 *
 * Lets tests act as a regular (non-bot) user: join or leave a guild and add
 * or remove reactions. Each action changes the stored state and emits the
 * same Gateway events real Discord sends (GUILD_MEMBER_ADD/REMOVE,
 * MESSAGE_REACTION_ADD/REMOVE).
 */

import type { Database } from '../db'
import { gatewayBus } from '../gateway/bus'
import {
  getGuildMember,
  removeGuildMember,
  type GuildMemberObject,
} from './guild-members'
import { addReaction, removeReaction } from './reactions'

/** Request body of POST /_test/guilds/:guildId/members */
export interface TestMemberJoinRequest {
  user_id?: unknown
  nick?: unknown
  roles?: unknown
  joined_at?: unknown
}

/** Result of a simulated member join */
export type TestMemberJoinResult =
  | { ok: true; member: GuildMemberObject }
  | {
      ok: false
      reason:
        | 'invalid_request'
        | 'unknown_guild'
        | 'unknown_user'
        | 'unknown_role'
        | 'already_member'
    }

/**
 * Checks the join request fields.
 * @param request - Request body
 * @returns true when every field has the right type
 */
function isValidJoinRequest(request: TestMemberJoinRequest): request is {
  user_id: string
  nick?: string | null
  roles?: string[]
  joined_at?: string
} {
  return (
    typeof request.user_id === 'string' &&
    request.user_id !== '' &&
    (request.nick === undefined ||
      request.nick === null ||
      typeof request.nick === 'string') &&
    (request.roles === undefined ||
      (Array.isArray(request.roles) &&
        request.roles.every((role) => typeof role === 'string'))) &&
    (request.joined_at === undefined ||
      (typeof request.joined_at === 'string' &&
        !Number.isNaN(Date.parse(request.joined_at))))
  )
}

/**
 * Simulates a user joining a guild (GUILD_MEMBER_ADD).
 * @param db - Database
 * @param guildId - Guild ID
 * @param request - Request body
 * @returns The new member, or the reason the join was rejected
 */
export function simulateMemberJoin(
  db: Database,
  guildId: string,
  request: TestMemberJoinRequest
): TestMemberJoinResult {
  if (!isValidJoinRequest(request)) {
    return { ok: false, reason: 'invalid_request' }
  }
  if (!db.prepare('SELECT 1 FROM guilds WHERE id = ?').get(guildId)) {
    return { ok: false, reason: 'unknown_guild' }
  }
  if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(request.user_id)) {
    return { ok: false, reason: 'unknown_user' }
  }
  const roles = (request.roles ?? []).filter((role) => role !== guildId)
  for (const role of roles) {
    if (
      !db
        .prepare('SELECT 1 FROM roles WHERE id = ? AND guild_id = ?')
        .get(role, guildId)
    ) {
      return { ok: false, reason: 'unknown_role' }
    }
  }
  if (getGuildMember(db, guildId, request.user_id)) {
    return { ok: false, reason: 'already_member' }
  }

  const joinedAt = request.joined_at
    ? new Date(request.joined_at)
        .toISOString()
        .replace('T', ' ')
        .replace(/\.\d+Z$/, '')
    : null
  db.transaction(() => {
    db.prepare(
      `INSERT INTO guild_members (guild_id, user_id, nick, joined_at)
       VALUES (?, ?, ?, COALESCE(?, datetime('now')))`
    ).run(guildId, request.user_id, request.nick ?? null, joinedAt)
    for (const role of roles) {
      db.prepare(
        'INSERT OR IGNORE INTO member_roles (guild_id, user_id, role_id) VALUES (?, ?, ?)'
      ).run(guildId, request.user_id, role)
    }
  })()

  const member = getGuildMember(db, guildId, request.user_id)
  if (!member) throw new Error('Failed to read the simulated member')
  gatewayBus.emit('guild.member.add', {
    guildId,
    member: member as unknown as Record<string, unknown>,
  })
  return { ok: true, member }
}

/**
 * Simulates a member leaving a guild (GUILD_MEMBER_REMOVE).
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @returns true when the member existed and was removed
 */
export function simulateMemberLeave(
  db: Database,
  guildId: string,
  userId: string
): boolean {
  return removeGuildMember(db, guildId, userId)
}

/** Result of a simulated reaction change */
export type TestReactionResult =
  | { ok: true }
  | { ok: false; reason: 'unknown_message' | 'unknown_user' | 'not_found' }

/**
 * Checks that the message belongs to the channel and the user exists.
 * @param db - Database
 * @param channelId - Channel ID
 * @param messageId - Message ID
 * @param userId - User ID
 * @returns null when both exist, otherwise the failure reason
 */
function checkReactionTarget(
  db: Database,
  channelId: string,
  messageId: string,
  userId: string
): 'unknown_message' | 'unknown_user' | null {
  if (
    !db
      .prepare('SELECT 1 FROM messages WHERE id = ? AND channel_id = ?')
      .get(messageId, channelId)
  ) {
    return 'unknown_message'
  }
  return db.prepare('SELECT 1 FROM users WHERE id = ?').get(userId)
    ? null
    : 'unknown_user'
}

/**
 * Simulates a user adding a reaction (MESSAGE_REACTION_ADD).
 * @param db - Database
 * @param channelId - Channel ID
 * @param messageId - Message ID
 * @param userId - Reacting user ID
 * @param emoji - Unicode emoji or `name:id` of a custom emoji
 * @returns Result of the simulation
 */
export function simulateReactionAdd(
  db: Database,
  channelId: string,
  messageId: string,
  userId: string,
  emoji: string
): TestReactionResult {
  const failure = checkReactionTarget(db, channelId, messageId, userId)
  if (failure) return { ok: false, reason: failure }
  addReaction(db, messageId, userId, emoji)
  return { ok: true }
}

/**
 * Simulates a user removing their reaction (MESSAGE_REACTION_REMOVE).
 * @param db - Database
 * @param channelId - Channel ID
 * @param messageId - Message ID
 * @param userId - Reacting user ID
 * @param emoji - Unicode emoji or `name:id` of a custom emoji
 * @returns Result of the simulation
 */
export function simulateReactionRemove(
  db: Database,
  channelId: string,
  messageId: string,
  userId: string,
  emoji: string
): TestReactionResult {
  const failure = checkReactionTarget(db, channelId, messageId, userId)
  if (failure) return { ok: false, reason: failure }
  const existed = db
    .prepare(
      'SELECT 1 FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?'
    )
    .get(messageId, userId, emoji)
  if (!existed) return { ok: false, reason: 'not_found' }
  removeReaction(db, messageId, userId, emoji)
  return { ok: true }
}
