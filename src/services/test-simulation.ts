/**
 * Test-control simulation of user actions
 *
 * Lets tests act as a regular (non-bot) user: join or leave a guild or voice
 * channel, add or remove reactions and take an interest in scheduled events.
 * Each action changes the stored state and emits the same Gateway events real
 * Discord sends.
 */

import type { Database } from '../db'
import {
  addGuildMember,
  getGuildMember,
  leaveGuild,
  type GuildMemberObject,
} from './guild-members'
import { moderateMemberProfile } from './auto-moderation-engine'
import {
  getGuildScheduledEvent,
  setScheduledEventInterest,
} from './guild-advanced'
import { addReaction, removeReaction } from './reactions'
import {
  disconnectFromVoice,
  isConnectedToVoice,
  updateVoiceState,
  type VoiceStateObject,
} from './voice-states'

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
  const member = addGuildMember(db, guildId, request.user_id, {
    nick: request.nick,
    roles,
    joinedAt,
  })
  moderateMemberProfile(db, guildId, request.user_id)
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
  return leaveGuild(db, guildId, userId)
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
  return removeReaction(db, messageId, userId, emoji)
    ? { ok: true }
    : { ok: false, reason: 'not_found' }
}

/** Request body of PUT /_test/guilds/:guildId/voice-states/:userId */
export interface TestVoiceStateRequest {
  channel_id?: unknown
  self_deaf?: unknown
  self_mute?: unknown
  self_stream?: unknown
  self_video?: unknown
}

/** Result of a simulated voice state change */
export type TestVoiceStateResult =
  | { ok: true; state: VoiceStateObject }
  | { ok: false; reason: 'unknown_member' | 'unknown_channel' }

/**
 * Simulates a member joining or moving to a voice channel, or changing their
 * own mute, deafen, camera or stream there (VOICE_STATE_UPDATE).
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @param request - Request body; without `channel_id` the user stays where
 * they are
 * @returns The new voice state, or the reason the change was rejected
 */
export function simulateVoiceState(
  db: Database,
  guildId: string,
  userId: string,
  request: TestVoiceStateRequest
): TestVoiceStateResult {
  if (!getGuildMember(db, guildId, userId)) {
    return { ok: false, reason: 'unknown_member' }
  }
  const { channel_id: channelId } = request
  const channel =
    typeof channelId === 'string'
      ? db
          .prepare(
            'SELECT 1 FROM channels WHERE id = ? AND guild_id = ? AND type IN (2, 13)'
          )
          .get(channelId, guildId)
      : isConnectedToVoice(db, guildId, userId)
  if (!channel) return { ok: false, reason: 'unknown_channel' }
  /**
   * Reads an optional boolean field.
   * @param value - Field value
   * @returns The value, or undefined unless it is a boolean
   */
  const readFlag = (value: unknown): boolean | undefined =>
    typeof value === 'boolean' ? value : undefined
  const state = updateVoiceState(db, guildId, userId, {
    channel_id: typeof channelId === 'string' ? channelId : undefined,
    self_deaf: readFlag(request.self_deaf),
    self_mute: readFlag(request.self_mute),
    self_stream: readFlag(request.self_stream),
    self_video: readFlag(request.self_video),
  })
  return { ok: true, state }
}

/**
 * Simulates a member leaving their voice channel (VOICE_STATE_UPDATE).
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @returns true if the user was connected
 */
export function simulateVoiceLeave(
  db: Database,
  guildId: string,
  userId: string
): boolean {
  if (!isConnectedToVoice(db, guildId, userId)) return false
  disconnectFromVoice(db, guildId, userId)
  return true
}

/**
 * Simulates a user (un)subscribing to a scheduled event
 * (GUILD_SCHEDULED_EVENT_USER_ADD/REMOVE).
 * @param db - Database
 * @param guildId - Guild ID
 * @param eventId - Scheduled event ID
 * @param userId - User ID
 * @param isInterested - true to subscribe, false to unsubscribe
 * @returns false if the event or the user does not exist
 */
export function simulateEventInterest(
  db: Database,
  guildId: string,
  eventId: string,
  userId: string,
  isInterested: boolean
): boolean {
  if (
    !getGuildScheduledEvent(db, guildId, eventId) ||
    !db.prepare('SELECT 1 FROM users WHERE id = ?').get(userId)
  ) {
    return false
  }
  setScheduledEventInterest(db, guildId, eventId, userId, isInterested)
  return true
}
