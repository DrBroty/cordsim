/**
 * Gateway commands
 *
 * Handles the opcodes a connected client sends to ask for data or to change
 * its own state: Update Presence (3), Update Voice State (4), Request Guild
 * Members (8), Request Soundboard Sounds (31) and Request Channel Info (43).
 * Like Discord, requests for guilds the bot is not in are ignored.
 * @see https://docs.discord.com/developers/events/gateway-events#send-events
 */

import { randomBytes } from 'node:crypto'
import { GatewayIntentBits } from 'discord-api-types/v10'
import type { Database } from '../db'
import type { RateLimit, RateLimiter } from '../rate-limits/limiter'
import {
  getEffectiveChannelPermissions,
  getGuildIdsOfBot,
  getViewableChannelIds,
  isBotInGuild,
} from '../services/guild-access'
import { listGuildSoundboardSounds } from '../services/guild-advanced'
import {
  getGuildMember,
  getGuildMembers,
  type GuildMemberObject,
} from '../services/guild-members'
import {
  disconnectFromVoice,
  getGuildVoiceState,
  updateVoiceState,
} from '../services/voice-states'
import { emitDispatch } from './bus'
import { isOnShard, MOCK_BOT_ID } from './deliver'
import { sendDispatch } from './dispatch'
import { hasIntent } from './intents'
import { GatewayOp } from './opcodes'
import type { Session, SessionManager, SessionPresence } from './session'

type JsonObject = Record<string, unknown>

/** What a command handler works with */
export interface CommandContext {
  db: Database
  manager: SessionManager
  session: Session
  rateLimiter: RateLimiter
}

/** Members sent in one GUILD_MEMBERS_CHUNK */
const MEMBERS_PER_CHUNK = 1000
/** Members a request for a name prefix or for user IDs returns at most */
const MAX_REQUESTED_MEMBERS = 100
/** Requests for all members of a guild a bot may make */
const ALL_MEMBERS_LIMIT: RateLimit = { limit: 1, windowMs: 30_000 }
/** Longest nonce (in bytes) that is sent back */
const MAX_NONCE_BYTES = 32

const CONNECT = 1n << 20n
const MOVE_MEMBERS = 1n << 24n

/** Channel types that can be joined: voice and stage */
const VOICE_CHANNEL_TYPES: ReadonlySet<number> = new Set([2, 13])

const STATUSES: ReadonlySet<string> = new Set([
  'online',
  'dnd',
  'idle',
  'invisible',
  'offline',
])

/**
 * Checks whether a session may send requests about a guild.
 * @param context - Command context
 * @param guildId - The `guild_id` a client sent
 * @returns true if the bot is in the guild and the shard handles it
 */
function canAccessGuild(
  { db, session }: CommandContext,
  guildId: unknown
): guildId is string {
  return (
    typeof guildId === 'string' &&
    isOnShard(session.shard, guildId) &&
    (session.botId === MOCK_BOT_ID
      ? db.prepare('SELECT 1 FROM guilds WHERE id = ?').get(guildId) !==
        undefined
      : isBotInGuild(db, guildId, session.botId))
  )
}

/**
 * Adds the prefix bot tokens have in the REST API and in the database.
 * @param token - Token a client identified with
 * @returns The token with its prefix
 */
function toBotToken(token: string): string {
  return token.startsWith('Bot ') ? token : `Bot ${token}`
}

/**
 * Checks whether a nonce is sent back. Longer ones are ignored.
 * @param nonce - The `nonce` a client sent
 * @returns true for a string that is short enough
 */
function isValidNonce(nonce: unknown): nonce is string {
  return (
    typeof nonce === 'string' && Buffer.byteLength(nonce) <= MAX_NONCE_BYTES
  )
}

/**
 * Reads the presence a client sent in IDENTIFY or Update Presence.
 * @param data - Presence data
 * @returns The presence, or null if it has no valid status
 */
export function parsePresence(data: unknown): SessionPresence | null {
  if (typeof data !== 'object' || data === null) return null
  const { status, activities } = data as JsonObject
  return typeof status === 'string' && STATUSES.has(status)
    ? { status, activities: Array.isArray(activities) ? activities : [] }
    : null
}

/**
 * Builds the presence object others see. An invisible user looks offline.
 * @param userId - User ID
 * @param guildId - Guild ID
 * @param presence - The presence the client set
 * @returns The presence object
 */
function toPresenceObject(
  userId: string,
  guildId: string,
  presence: SessionPresence
): JsonObject {
  const isOffline = ['invisible', 'offline'].includes(presence.status)
  return {
    user: { id: userId },
    guild_id: guildId,
    status: isOffline ? 'offline' : presence.status,
    activities: isOffline ? [] : presence.activities,
    client_status: isOffline ? {} : { web: presence.status },
  }
}

/**
 * Handles Update Presence (op 3) and tells the bot's guilds.
 * @param context - Command context
 * @param data - Command data
 */
function updatePresence(context: CommandContext, data: JsonObject): void {
  const { db, session } = context
  const presence = parsePresence(data)
  if (!presence) return
  session.presence = presence
  const token = toBotToken(session.token)
  for (const guildId of getGuildIdsOfBot(db, token, session.botId)) {
    if (!isOnShard(session.shard, guildId)) continue
    emitDispatch({
      event: 'PRESENCE_UPDATE',
      guildId,
      data: toPresenceObject(session.botId, guildId, presence),
    })
  }
}

/**
 * Checks whether a bot can join a voice channel.
 * @param db - Database
 * @param guildId - Guild ID
 * @param channelId - The `channel_id` a client sent
 * @param userId - Bot user ID
 * @returns true if the channel can be joined
 */
function canJoinVoice(
  db: Database,
  guildId: string,
  channelId: string,
  userId: string
): boolean {
  const channel = db
    .prepare(
      'SELECT type, user_limit FROM channels WHERE id = ? AND guild_id = ?'
    )
    .get(channelId, guildId) as
    { type: number; user_limit: number | null } | undefined
  if (!channel || !VOICE_CHANNEL_TYPES.has(channel.type)) return false
  const permissions = getEffectiveChannelPermissions(
    db,
    guildId,
    channelId,
    userId
  )
  if ((permissions & CONNECT) === 0n) return false
  const { connected } = db
    .prepare(
      'SELECT COUNT(*) AS connected FROM guild_voice_states WHERE channel_id = ? AND user_id != ?'
    )
    .get(channelId, userId) as { connected: number }
  return (
    !channel.user_limit ||
    connected < channel.user_limit ||
    (permissions & MOVE_MEMBERS) !== 0n
  )
}

/**
 * Handles Update Voice State (op 4): the bot joins, moves or disconnects.
 * There is no voice server behind the mock, so VOICE_SERVER_UPDATE has no
 * endpoint, which Discord uses for "no server allocated yet".
 * @param context - Command context
 * @param data - Command data
 */
function changeVoiceState(context: CommandContext, data: JsonObject): void {
  const { db, manager, session } = context
  const { guild_id: guildId, channel_id: channelId } = data
  if (session.botId === MOCK_BOT_ID || !canAccessGuild(context, guildId)) return
  if (typeof channelId !== 'string') {
    if (channelId === null) disconnectFromVoice(db, guildId, session.botId)
    return
  }
  if (!canJoinVoice(db, guildId, channelId, session.botId)) return

  const before = getGuildVoiceState(db, guildId, session.botId)
  updateVoiceState(db, guildId, session.botId, {
    channel_id: channelId,
    self_mute: data.self_mute === true,
    self_deaf: data.self_deaf === true,
  })
  if (before?.channel_id === channelId) return
  sendDispatch(manager, session, 'VOICE_SERVER_UPDATE', {
    token: randomBytes(8).toString('hex'),
    guild_id: guildId,
    endpoint: null,
  })
}

/** The members a request matched */
interface MemberSelection {
  members: GuildMemberObject[]
  /** Requested user IDs that are not in the guild */
  notFound: string[]
}

/**
 * Reads every member of a guild.
 * @param db - Database
 * @param guildId - Guild ID
 * @returns All members ordered by user ID
 */
function getAllMembers(db: Database, guildId: string): GuildMemberObject[] {
  const members: GuildMemberObject[] = []
  for (;;) {
    const page = getGuildMembers(
      db,
      guildId,
      MEMBERS_PER_CHUNK,
      members.at(-1)?.user.id
    )
    members.push(...page)
    if (page.length < MEMBERS_PER_CHUNK) return members
  }
}

/**
 * Selects the members a Request Guild Members command asks for.
 * @param context - Command context
 * @param guildId - Guild ID
 * @param data - Command data
 * @returns The members, or null if the request is not allowed
 */
function selectRequestedMembers(
  { db, session }: CommandContext,
  guildId: string,
  data: JsonObject
): MemberSelection | null {
  if (data.user_ids !== undefined) {
    const userIds = [data.user_ids].flat().map(String)
    const members = userIds
      .slice(0, MAX_REQUESTED_MEMBERS)
      .flatMap((userId) => getGuildMember(db, guildId, userId) ?? [])
    const found = new Set(members.map((member) => member.user.id))
    return {
      members,
      notFound: userIds
        .slice(0, MAX_REQUESTED_MEMBERS)
        .filter((userId) => !found.has(userId)),
    }
  }
  if (typeof data.query !== 'string') return null
  const limit = Number(data.limit ?? 0)
  if (data.query === '') {
    // The whole member list is only available with the GUILD_MEMBERS intent.
    if (!hasIntent(session.intents, GatewayIntentBits.GuildMembers)) return null
    const members = getAllMembers(db, guildId)
    return {
      members: limit > 0 ? members.slice(0, limit) : members,
      notFound: [],
    }
  }
  const prefix = data.query.toLowerCase()
  const members = getAllMembers(db, guildId).filter(
    ({ nick, user }) =>
      user.username.toLowerCase().startsWith(prefix) ||
      nick?.toLowerCase().startsWith(prefix)
  )
  return {
    members: members.slice(
      0,
      limit > 0 ? Math.min(limit, MAX_REQUESTED_MEMBERS) : MAX_REQUESTED_MEMBERS
    ),
    notFound: [],
  }
}

/**
 * Counts a request for all members of a guild and answers with RATE_LIMITED
 * if there are too many. Other requests for members are not limited.
 * @param context - Command context
 * @param guildId - Guild ID
 * @param data - Command data
 * @returns true if the request was rejected
 */
function rejectFrequentMemberRequest(
  { manager, rateLimiter, session }: CommandContext,
  guildId: string,
  { limit, nonce, query, user_ids: userIds }: JsonObject
): boolean {
  if (!rateLimiter.enabled) return false
  const isForAllMembers =
    userIds === undefined && query === '' && Number(limit ?? 0) === 0
  if (!isForAllMembers) return false
  const { isAllowed, resetAfterMs } = rateLimiter.take(
    toBotToken(session.token),
    `members:${guildId}`,
    ALL_MEMBERS_LIMIT
  )
  if (isAllowed) return false
  sendDispatch(manager, session, 'RATE_LIMITED', {
    opcode: GatewayOp.RequestGuildMembers,
    retry_after: resetAfterMs / 1000,
    meta: { guild_id: guildId, ...(isValidNonce(nonce) && { nonce }) },
  })
  return true
}

/**
 * Handles Request Guild Members (op 8).
 * @param context - Command context
 * @param data - Command data
 */
function requestGuildMembers(context: CommandContext, data: JsonObject): void {
  const { manager, session } = context
  const guildId: unknown = Array.isArray(data.guild_id)
    ? data.guild_id[0]
    : data.guild_id
  if (!canAccessGuild(context, guildId)) return
  const selection = selectRequestedMembers(context, guildId, data)
  if (!selection) return

  if (rejectFrequentMemberRequest(context, guildId, data)) return

  const { members, notFound } = selection
  const { nonce } = data
  const includePresences =
    data.presences === true &&
    hasIntent(session.intents, GatewayIntentBits.GuildPresences)
  const chunkCount = Math.max(1, Math.ceil(members.length / MEMBERS_PER_CHUNK))
  for (let index = 0; index < chunkCount; index++) {
    const chunk = members.slice(
      index * MEMBERS_PER_CHUNK,
      (index + 1) * MEMBERS_PER_CHUNK
    )
    sendDispatch(manager, session, 'GUILD_MEMBERS_CHUNK', {
      guild_id: guildId,
      members: chunk,
      chunk_index: index,
      chunk_count: chunkCount,
      ...(notFound.length > 0 && { not_found: notFound }),
      ...(includePresences && {
        presences: chunk.flatMap(({ user }) => {
          const online = manager.getByBotId(user.id).at(0)
          return online
            ? [toPresenceObject(user.id, guildId, online.presence)]
            : []
        }),
      }),
      ...(isValidNonce(nonce) && { nonce }),
    })
  }
}

/**
 * Handles Request Soundboard Sounds (op 31).
 * @param context - Command context
 * @param data - Command data
 */
function requestSoundboardSounds(
  context: CommandContext,
  data: JsonObject
): void {
  const { db, manager, session } = context
  if (!Array.isArray(data.guild_ids)) return
  for (const guildId of data.guild_ids) {
    if (!canAccessGuild(context, guildId)) continue
    sendDispatch(manager, session, 'SOUNDBOARD_SOUNDS', {
      guild_id: guildId,
      soundboard_sounds: listGuildSoundboardSounds(db, guildId),
    })
  }
}

/**
 * Handles Request Channel Info (op 43): voice channel statuses and when the
 * current voice sessions started.
 * @param context - Command context
 * @param data - Command data
 */
function requestChannelInfo(context: CommandContext, data: JsonObject): void {
  const { db, manager, session } = context
  const { guild_id: guildId, fields } = data
  if (!canAccessGuild(context, guildId) || !Array.isArray(fields)) return
  const rows = db
    .prepare(
      `SELECT id, voice_status, voice_start_time FROM channels
       WHERE guild_id = ?
         AND (voice_status IS NOT NULL OR voice_start_time IS NOT NULL)
       ORDER BY id`
    )
    .all(guildId) as {
    id: string
    voice_status: string | null
    voice_start_time: number | null
  }[]
  const viewable = getViewableChannelIds(db, guildId, session.botId)
  sendDispatch(manager, session, 'CHANNEL_INFO', {
    guild_id: guildId,
    channels: rows
      .filter(({ id }) => viewable.has(id))
      .map((row) => ({
        id: row.id,
        ...(fields.includes('status') && { status: row.voice_status }),
        ...(fields.includes('voice_start_time') && {
          voice_start_time: row.voice_start_time,
        }),
      })),
  })
}

/** Handler of every command by opcode */
const COMMANDS: Readonly<
  Record<number, (context: CommandContext, data: JsonObject) => void>
> = {
  [GatewayOp.PresenceUpdate]: updatePresence,
  [GatewayOp.VoiceStateUpdate]: changeVoiceState,
  [GatewayOp.RequestGuildMembers]: requestGuildMembers,
  [GatewayOp.RequestSoundboardSounds]: requestSoundboardSounds,
  [GatewayOp.RequestChannelInfo]: requestChannelInfo,
}

/**
 * Checks whether an opcode is a command this module handles.
 * @param op - Opcode
 * @returns true for a known command
 */
export function isGatewayCommand(op: number): boolean {
  return Object.hasOwn(COMMANDS, op)
}

/**
 * Runs a command an identified client sent.
 * @param context - Command context
 * @param op - Opcode
 * @param data - The payload's `d` field
 */
export function runGatewayCommand(
  context: CommandContext,
  op: number,
  data: unknown
): void {
  if (typeof data === 'object' && data !== null) {
    COMMANDS[op](context, data as JsonObject)
  }
}
