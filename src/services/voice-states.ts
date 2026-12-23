/**
 * Voice state service
 *
 * Tracks who is connected to which voice channel and announces changes as
 * `VOICE_STATE_UPDATE`. No audio is transported.
 */

import { randomBytes } from 'node:crypto'
import type { Database } from '../db'
import { emitDispatch } from '../gateway/bus'
import { toDiscordTimestamp } from '../timestamp'
import { getGuildMember, type GuildMemberObject } from './guild-members'

const STAGE_CHANNEL = 13

/** Database row of a voice state */
interface VoiceStateRow {
  guild_id: string
  user_id: string
  channel_id: string | null
  session_id: string
  deaf: number
  mute: number
  self_deaf: number
  self_mute: number
  self_stream: number | null
  self_video: number
  suppress: number
  request_to_speak_timestamp: string | null
}

/** Voice state as returned by the API and sent over the Gateway */
export interface VoiceStateObject {
  guild_id: string
  channel_id: string | null
  user_id: string
  session_id: string
  deaf: boolean
  mute: boolean
  self_deaf: boolean
  self_mute: boolean
  self_stream: boolean
  self_video: boolean
  suppress: boolean
  request_to_speak_timestamp: string | null
}

/** Changes to a voice state; omitted properties stay as they are */
export interface VoiceStateChanges {
  /** Channel to join or move to, or null to disconnect */
  channel_id?: string | null
  self_deaf?: boolean
  self_mute?: boolean
  self_stream?: boolean
  self_video?: boolean
  suppress?: boolean
  request_to_speak_timestamp?: string | null
}

/**
 * Converts a database row into a voice state object.
 * @param row - Database row
 * @returns The voice state
 */
function toVoiceState(row: VoiceStateRow): VoiceStateObject {
  return {
    guild_id: row.guild_id,
    channel_id: row.channel_id,
    user_id: row.user_id,
    session_id: row.session_id,
    deaf: row.deaf === 1,
    mute: row.mute === 1,
    self_deaf: row.self_deaf === 1,
    self_mute: row.self_mute === 1,
    self_stream: row.self_stream === 1,
    self_video: row.self_video === 1,
    suppress: row.suppress === 1,
    request_to_speak_timestamp: row.request_to_speak_timestamp,
  }
}

/**
 * Gets a user's voice state.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @returns The voice state, or null when the user has none
 */
export function getGuildVoiceState(
  db: Database,
  guildId: string,
  userId: string
): VoiceStateObject | null {
  const row = db
    .prepare(
      'SELECT * FROM guild_voice_states WHERE guild_id = ? AND user_id = ?'
    )
    .get(guildId, userId) as VoiceStateRow | undefined
  return row ? toVoiceState(row) : null
}

/**
 * Lists the voice states of everybody connected to a voice channel.
 * @param db - Database
 * @param guildId - Guild ID
 * @returns The voice states
 */
export function listGuildVoiceStates(
  db: Database,
  guildId: string
): VoiceStateObject[] {
  const rows = db
    .prepare(
      'SELECT * FROM guild_voice_states WHERE guild_id = ? AND channel_id IS NOT NULL ORDER BY user_id'
    )
    .all(guildId) as VoiceStateRow[]
  return rows.map((row) => toVoiceState(row))
}

/**
 * Checks whether a user is connected to a voice channel.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @returns true if the user is connected
 */
export function isConnectedToVoice(
  db: Database,
  guildId: string,
  userId: string
): boolean {
  return getGuildVoiceState(db, guildId, userId)?.channel_id != null
}

/**
 * Announces a voice state together with the member it belongs to.
 * @param db - Database
 * @param state - The new voice state
 * @param member - Member object; looked up when omitted
 */
function emitVoiceState(
  db: Database,
  state: VoiceStateObject,
  member?: GuildMemberObject
): void {
  const current =
    member ?? getGuildMember(db, state.guild_id, state.user_id) ?? undefined
  emitDispatch({
    event: 'VOICE_STATE_UPDATE',
    guildId: state.guild_id,
    data: { ...state, ...(current && { member: current }) },
  })
}

/**
 * Updates when a channel's voice session started after somebody joined or
 * left, and clears the channel status once the channel is empty.
 * @param db - Database
 * @param guildId - Guild ID
 * @param channelId - Voice channel ID
 */
function refreshVoiceSession(
  db: Database,
  guildId: string,
  channelId: string
): void {
  const channel = db
    .prepare('SELECT voice_start_time, voice_status FROM channels WHERE id = ?')
    .get(channelId) as
    { voice_start_time: number | null; voice_status: string | null } | undefined
  if (!channel) return
  const occupied =
    db
      .prepare('SELECT 1 FROM guild_voice_states WHERE channel_id = ? LIMIT 1')
      .get(channelId) !== undefined
  if (occupied === (channel.voice_start_time !== null)) return

  const startTime = occupied ? Math.floor(Date.now() / 1000) : null
  db.prepare('UPDATE channels SET voice_start_time = ? WHERE id = ?').run(
    startTime,
    channelId
  )
  emitDispatch({
    event: 'VOICE_CHANNEL_START_TIME_UPDATE',
    guildId,
    channelId,
    data: { id: channelId, guild_id: guildId, voice_start_time: startTime },
  })
  if (occupied || channel.voice_status === null) {
    return
  }

  db.prepare('UPDATE channels SET voice_status = NULL WHERE id = ?').run(
    channelId
  )
  emitDispatch({
    event: 'VOICE_CHANNEL_STATUS_UPDATE',
    guildId,
    channelId,
    data: { id: channelId, guild_id: guildId, status: null },
  })
}

/**
 * Joins, moves, disconnects or changes a user in voice.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @param changes - What to change
 * @returns The new voice state
 */
export function updateVoiceState(
  db: Database,
  guildId: string,
  userId: string,
  changes: VoiceStateChanges
): VoiceStateObject {
  const before = getGuildVoiceState(db, guildId, userId)
  const channelId =
    changes.channel_id === undefined
      ? (before?.channel_id ?? null)
      : changes.channel_id
  const joined = channelId !== null && channelId !== before?.channel_id
  const member = getGuildMember(db, guildId, userId)
  const channelType = (
    db.prepare('SELECT type FROM channels WHERE id = ?').get(channelId) as
      { type: number } | undefined
  )?.type
  const state: VoiceStateObject = {
    guild_id: guildId,
    user_id: userId,
    channel_id: channelId,
    session_id:
      before?.channel_id == null
        ? randomBytes(16).toString('hex')
        : before.session_id,
    deaf: member?.deaf ?? before?.deaf ?? false,
    mute: member?.mute ?? before?.mute ?? false,
    self_deaf: changes.self_deaf ?? before?.self_deaf ?? false,
    self_mute: changes.self_mute ?? before?.self_mute ?? false,
    self_stream: changes.self_stream ?? before?.self_stream ?? false,
    self_video: changes.self_video ?? before?.self_video ?? false,
    // Everybody enters a stage as part of the audience.
    suppress:
      changes.suppress ??
      (joined ? channelType === STAGE_CHANNEL : (before?.suppress ?? false)),
    request_to_speak_timestamp:
      changes.request_to_speak_timestamp === undefined
        ? joined
          ? null
          : (before?.request_to_speak_timestamp ?? null)
        : changes.request_to_speak_timestamp,
  }
  db.prepare(
    `INSERT OR REPLACE INTO guild_voice_states
       (guild_id, user_id, channel_id, session_id, deaf, mute, self_deaf,
        self_mute, self_stream, self_video, suppress,
        request_to_speak_timestamp)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    guildId,
    userId,
    channelId,
    state.session_id,
    state.deaf ? 1 : 0,
    state.mute ? 1 : 0,
    state.self_deaf ? 1 : 0,
    state.self_mute ? 1 : 0,
    state.self_stream ? 1 : 0,
    state.self_video ? 1 : 0,
    state.suppress ? 1 : 0,
    state.request_to_speak_timestamp
  )
  emitVoiceState(db, state, member ?? undefined)
  if (joined && before?.channel_id) {
    refreshVoiceSession(db, guildId, before.channel_id)
  }
  const affected = channelId ?? before?.channel_id
  if (affected) refreshVoiceSession(db, guildId, affected)
  return state
}

/**
 * Applies a member's changed server mute or deafen to its voice state.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 */
export function syncServerMuteState(
  db: Database,
  guildId: string,
  userId: string
): void {
  if (isConnectedToVoice(db, guildId, userId)) {
    updateVoiceState(db, guildId, userId, {})
  }
}

/**
 * Disconnects a user from voice, e.g. because the member left the guild.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @param member - Member object to send when the member is already gone
 */
export function disconnectFromVoice(
  db: Database,
  guildId: string,
  userId: string,
  member?: GuildMemberObject
): void {
  const state = getGuildVoiceState(db, guildId, userId)
  if (state?.channel_id == null) return
  db.prepare(
    'DELETE FROM guild_voice_states WHERE guild_id = ? AND user_id = ?'
  ).run(guildId, userId)
  emitVoiceState(db, { ...state, channel_id: null }, member)
  refreshVoiceSession(db, guildId, state.channel_id)
}

/**
 * Disconnects everybody from a voice channel that is about to be deleted.
 * @param db - Database
 * @param guildId - Guild ID
 * @param channelId - Voice channel ID
 */
export function disconnectAllFromChannel(
  db: Database,
  guildId: string,
  channelId: string
): void {
  const rows = db
    .prepare('SELECT user_id FROM guild_voice_states WHERE channel_id = ?')
    .all(channelId) as { user_id: string }[]
  for (const { user_id: userId } of rows) {
    disconnectFromVoice(db, guildId, userId)
  }
}

/**
 * Formats a request-to-speak timestamp sent by a client.
 * @param value - ISO 8601 timestamp or null
 * @returns The timestamp in Discord's format, or null when unset or invalid
 */
export function normalizeRequestToSpeak(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : toDiscordTimestamp(date)
}
