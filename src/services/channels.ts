/**
 * Channel operations service
 *
 * Provides CRUD operations for channels.
 */

import type { Database } from '../db'
// Used for compile-time type drift detection.
import type { APIGuildTextChannel, APIOverwrite } from 'discord-api-types/v10'
import type { ChannelType } from 'discord-api-types/v10'
import { AuditLogEvent } from 'discord-api-types/v10'
import { generateSnowflake } from '../snowflake'
import { emitDispatch, gatewayBus } from '../gateway/bus'
import { diffChanges, recordAuditLog } from './audit-log'
import { disconnectAllFromChannel } from './voice-states'

/** Channel types that carry voice settings (voice and stage) */
const VOICE_CHANNEL_TYPES = new Set([2, 13])

/** Bitrate of a voice channel created without one */
const DEFAULT_BITRATE = 64_000

/** Channel properties reported in audit log changes */
const AUDITED_CHANNEL_KEYS = [
  'name',
  'type',
  'topic',
  'nsfw',
  'rate_limit_per_user',
  'bitrate',
  'user_limit',
  'rtc_region',
  'video_quality_mode',
  'flags',
] as const

/**
 * Compile-time guard: ensures the safe-field subset of ChannelObject is
 * structurally compatible with APIGuildTextChannel.
 * Fails to compile when discord-api-types renames or retypes these fields.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _ChannelCompatGuard =
  Pick<
    APIGuildTextChannel<ChannelType.GuildText>,
    'id' | 'guild_id' | 'position' | 'name' | 'flags'
  > extends Pick<
    ChannelObject,
    'id' | 'guild_id' | 'position' | 'name' | 'flags'
  >
    ? true
    : never

/**
 * Compile-time guard: detects upstream drift in APIOverwrite (API ⟶ local
 * direction), failing to compile when discord-api-types renames or retypes
 * these fields. This is intentionally one-directional, matching
 * `_ChannelCompatGuard` above: `ChannelOverwriteObject.type` is deliberately
 * widened to `number` (the DB stores an integer) rather than the narrower
 * `OverwriteType` enum, so a bidirectional check would fail by design.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _OverwriteCompatGuard =
  Pick<APIOverwrite, 'id' | 'type' | 'allow' | 'deny'> extends Pick<
    ChannelOverwriteObject,
    'id' | 'type' | 'allow' | 'deny'
  >
    ? true
    : never

/** Channel record type retrieved from the DB */
interface ChannelRow {
  id: string
  guild_id: string | null
  type: number
  name: string | null
  topic: string | null
  nsfw: number
  position: number
  rate_limit_per_user: number
  parent_id: string | null
  last_message_id: string | null
  voice_status: string | null
  owner_id: string | null
  last_pin_timestamp: string | null
  bitrate: number | null
  user_limit: number | null
  rtc_region: string | null
  video_quality_mode: number | null
}

/** Channel permission overwrite object for API responses */
export interface ChannelOverwriteObject {
  /** Role or user ID (the overwrite_id) */
  id: string
  /** Overwrite target type: 0 = role, 1 = member */
  type: number
  /** Allowed permission bitfield, as a string */
  allow: string
  /** Denied permission bitfield, as a string */
  deny: string
}

/** Channel object for API responses */
export interface ChannelObject {
  id: string
  type: number
  /** Channel flags bitset (always 0 in the mock) */
  flags: number
  guild_id: string | null
  position: number
  name: string | null
  topic: string | null
  nsfw: boolean
  last_message_id: string | null
  rate_limit_per_user: number
  parent_id: string | null
  permission_overwrites: ChannelOverwriteObject[]
  /** Voice settings; only present on voice and stage channels */
  bitrate?: number
  user_limit?: number
  rtc_region?: string | null
  video_quality_mode?: number
  voice_status?: string | null
  /** Time of the most recent pin; only present once something was pinned */
  last_pin_timestamp?: string
  recipients?: ChannelRecipientUser[]
  icon?: string | null
  owner_id?: string
}

/** Recipient user object embedded in a DM/group-DM channel response */
export interface ChannelRecipientUser {
  id: string
  username: string
  discriminator: string
  avatar: string | null
  bot: boolean
  public_flags: number
  flags: number
  global_name: string | null
  primary_guild: null
}

/** DB record type for a channel recipient's joined user row */
interface ChannelRecipientRow {
  id: string
  username: string
  discriminator: string
  avatar: string | null
  bot: number
}

/**
 * Retrieves the recipient users of a DM or group-DM channel.
 * @param db - Database
 * @param channelId - Channel ID
 * @returns Array of recipient user objects
 */
export function getChannelRecipientUsers(
  db: Database,
  channelId: string
): ChannelRecipientUser[] {
  const rows = db
    .prepare(
      `SELECT u.id, u.username, u.discriminator, u.avatar, u.bot
       FROM channel_recipients cr
       JOIN users u ON u.id = cr.user_id
       WHERE cr.channel_id = ?`
    )
    .all(channelId) as ChannelRecipientRow[]
  return rows.map((row) => ({
    id: row.id,
    username: row.username,
    discriminator: row.discriminator,
    avatar: row.avatar,
    bot: row.bot === 1,
    public_flags: 0,
    flags: 0,
    global_name: null,
    primary_guild: null,
  }))
}

/**
 * Adds a user as a recipient of a group-DM channel (idempotent).
 * @param db - Database
 * @param channelId - Channel ID
 * @param userId - User ID to add
 */
export function addChannelRecipient(
  db: Database,
  channelId: string,
  userId: string
): void {
  db.prepare(
    'INSERT OR IGNORE INTO channel_recipients (channel_id, user_id) VALUES (?, ?)'
  ).run(channelId, userId)
}

/**
 * Removes a user from a group-DM channel's recipients (idempotent).
 * @param db - Database
 * @param channelId - Channel ID
 * @param userId - User ID to remove
 */
export function removeChannelRecipient(
  db: Database,
  channelId: string,
  userId: string
): void {
  db.prepare(
    'DELETE FROM channel_recipients WHERE channel_id = ? AND user_id = ?'
  ).run(channelId, userId)
}

/** DB record type for a channel permission overwrite */
interface ChannelOverwriteRow {
  id: string
  type: number
  allow: string
  deny: string
}

/**
 * Retrieves all permission overwrites for a channel.
 * @param db - Database
 * @param channelId - Channel ID
 * @returns Array of overwrite objects (empty if none)
 */
export function getChannelOverwrites(
  db: Database,
  channelId: string
): ChannelOverwriteObject[] {
  const rows = db
    .prepare(
      'SELECT id, type, allow, deny FROM channel_overwrites WHERE channel_id = ? ORDER BY id'
    )
    .all(channelId) as ChannelOverwriteRow[]
  return rows.map((row) => ({
    id: row.id,
    type: row.type,
    allow: row.allow,
    deny: row.deny,
  }))
}

/**
 * Retrieves permission overwrites for multiple channels in a single query,
 * grouped by channel ID. Used to avoid an N+1 query pattern when building a
 * channel list.
 * @param db - Database
 * @param channelIds - Channel IDs to load overwrites for
 * @returns Map from channel ID to its overwrite objects (channels with no
 * overwrites are absent from the map)
 */
export function getChannelOverwritesForChannels(
  db: Database,
  channelIds: string[]
): Map<string, ChannelOverwriteObject[]> {
  const result = new Map<string, ChannelOverwriteObject[]>()
  if (channelIds.length === 0) return result

  const placeholders = channelIds.map(() => '?').join(', ')
  const rows = db
    .prepare(
      `SELECT channel_id, id, type, allow, deny FROM channel_overwrites
       WHERE channel_id IN (${placeholders}) ORDER BY id`
    )
    .all(...channelIds) as (ChannelOverwriteRow & { channel_id: string })[]

  for (const row of rows) {
    const list = result.get(row.channel_id) ?? []
    list.push({ id: row.id, type: row.type, allow: row.allow, deny: row.deny })
    result.set(row.channel_id, list)
  }
  return result
}

/** Values of a permission overwrite, apart from its target ID */
export interface ChannelOverwriteParams {
  type: number
  allow: string
  deny: string
}

/**
 * Stores a permission overwrite.
 * @param db - Database
 * @param channelId - Channel ID
 * @param overwriteId - Role or user ID
 * @param params - Overwrite type and permission bitfields
 */
function storeOverwrite(
  db: Database,
  channelId: string,
  overwriteId: string,
  params: ChannelOverwriteParams
): void {
  db.prepare(
    `INSERT INTO channel_overwrites (channel_id, id, type, allow, deny)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(channel_id, id) DO UPDATE SET
       type = excluded.type,
       allow = excluded.allow,
       deny = excluded.deny`
  ).run(channelId, overwriteId, params.type, params.allow, params.deny)
}

/**
 * Writes the audit log entry of a created, changed or deleted overwrite.
 * @param db - Database
 * @param guildId - Guild ID
 * @param channelId - Channel ID
 * @param before - Previous overwrite, or null when it was created
 * @param after - New overwrite, or null when it was deleted
 */
function auditOverwrite(
  db: Database,
  guildId: string,
  channelId: string,
  before: ChannelOverwriteObject | null,
  after: ChannelOverwriteObject | null
): void {
  const overwrite = after ?? before
  if (!overwrite) return
  const isUpdate = before !== null && after !== null
  const changes = diffChanges(
    isUpdate ? ['allow', 'deny'] : ['id', 'type', 'allow', 'deny'],
    before,
    after
  )
  if (changes.length === 0) return
  const role = db
    .prepare('SELECT name FROM roles WHERE id = ?')
    .get(overwrite.id) as { name: string } | undefined
  recordAuditLog(db, {
    guildId,
    actionType: isUpdate
      ? AuditLogEvent.ChannelOverwriteUpdate
      : after
        ? AuditLogEvent.ChannelOverwriteCreate
        : AuditLogEvent.ChannelOverwriteDelete,
    targetId: channelId,
    changes,
    options: {
      id: overwrite.id,
      type: String(overwrite.type),
      role_name: overwrite.type === 0 ? role?.name : undefined,
    },
  })
}

/**
 * Converts a DB channel record into the API response format.
 * @param row - DB record
 * @param overwrites - The channel's permission overwrites (empty if none)
 * @returns Object for API responses
 */
function toChannelObject(
  row: ChannelRow,
  overwrites: ChannelOverwriteObject[],
  recipients: ChannelRecipientUser[] = []
): ChannelObject {
  const obj: ChannelObject = {
    id: row.id,
    type: row.type,
    flags: 0,
    guild_id: row.guild_id,
    position: row.position,
    name: row.name,
    topic: row.topic,
    nsfw: row.nsfw === 1,
    last_message_id: row.last_message_id,
    rate_limit_per_user: row.rate_limit_per_user,
    parent_id: row.parent_id,
    permission_overwrites: overwrites,
    ...(VOICE_CHANNEL_TYPES.has(row.type) && {
      bitrate: row.bitrate ?? DEFAULT_BITRATE,
      user_limit: row.user_limit ?? 0,
      rtc_region: row.rtc_region,
      ...(row.video_quality_mode !== null && {
        video_quality_mode: row.video_quality_mode,
      }),
    }),
    ...(row.voice_status !== null && { voice_status: row.voice_status }),
    ...(row.last_pin_timestamp !== null && {
      last_pin_timestamp: row.last_pin_timestamp,
    }),
    ...((row.type === 1 || row.type === 3) && { recipients }),
    ...(row.type === 3 && {
      icon: null,
      owner_id: row.owner_id ?? recipients.at(0)?.id ?? row.id,
    }),
  }

  return obj
}

/**
 * Retrieves a channel by ID.
 * @param db - Database
 * @param channelId - Channel ID
 * @returns Channel object, or null if it does not exist
 */
export function getChannel(
  db: Database,
  channelId: string
): ChannelObject | null {
  const row = db
    .prepare('SELECT * FROM channels WHERE id = ?')
    .get(channelId) as ChannelRow | undefined
  if (!row) return null
  const recipients =
    row.type === 1 || row.type === 3 ? getChannelRecipientUsers(db, row.id) : []
  return toChannelObject(row, getChannelOverwrites(db, row.id), recipients)
}

/**
 * Announces the current state of a guild channel.
 * @param db - Database
 * @param channelId - Channel ID
 */
function emitChannelUpdate(db: Database, channelId: string): void {
  const channel = getChannel(db, channelId)
  if (!channel) return
  gatewayBus.emit('channel.update', {
    channel: channel as unknown as Record<string, unknown>,
  })
}

/**
 * Creates or updates a permission overwrite for a channel (upsert).
 * @param db - Database
 * @param channelId - Channel ID
 * @param overwriteId - Role or user ID
 * @param params - Overwrite type and permission bitfields
 */
export function putChannelOverwrite(
  db: Database,
  channelId: string,
  overwriteId: string,
  params: ChannelOverwriteParams
): void {
  const before =
    getChannelOverwrites(db, channelId).find(({ id }) => id === overwriteId) ??
    null
  storeOverwrite(db, channelId, overwriteId, params)
  const guildId = getChannel(db, channelId)?.guild_id
  if (!guildId) return
  emitChannelUpdate(db, channelId)
  auditOverwrite(db, guildId, channelId, before, {
    id: overwriteId,
    ...params,
  })
}

/**
 * Deletes a permission overwrite from a channel. No-op if it does not exist.
 * @param db - Database
 * @param channelId - Channel ID
 * @param overwriteId - Role or user ID
 */
export function deleteChannelOverwrite(
  db: Database,
  channelId: string,
  overwriteId: string
): void {
  const before = getChannelOverwrites(db, channelId).find(
    ({ id }) => id === overwriteId
  )
  if (!before) return
  db.prepare(
    'DELETE FROM channel_overwrites WHERE channel_id = ? AND id = ?'
  ).run(channelId, overwriteId)
  const guildId = getChannel(db, channelId)?.guild_id
  if (!guildId) return
  emitChannelUpdate(db, channelId)
  auditOverwrite(db, guildId, channelId, before, null)
}

/**
 * Sets a voice/stage channel's status text.
 * @param db - Database
 * @param channelId - Channel ID
 * @param status - Status text, or null to clear it
 * @returns Updated channel object, or null if the channel does not exist
 */
export function setVoiceStatus(
  db: Database,
  channelId: string,
  status: string | null
): ChannelObject | null {
  const row = db
    .prepare('SELECT * FROM channels WHERE id = ?')
    .get(channelId) as ChannelRow | undefined
  if (!row) return null

  db.prepare('UPDATE channels SET voice_status = ? WHERE id = ?').run(
    status,
    channelId
  )
  if (row.guild_id !== null && row.voice_status !== status) {
    emitDispatch({
      event: 'VOICE_CHANNEL_STATUS_UPDATE',
      guildId: row.guild_id,
      channelId,
      data: { id: channelId, guild_id: row.guild_id, status },
    })
    recordAuditLog(db, {
      guildId: row.guild_id,
      actionType:
        status === null
          ? AuditLogEvent.VoiceChannelStatusDelete
          : AuditLogEvent.VoiceChannelStatusCreate,
      targetId: channelId,
      options: { channel_id: channelId, status: status ?? undefined },
    })
  }

  const updated = db
    .prepare('SELECT * FROM channels WHERE id = ?')
    .get(channelId) as ChannelRow
  return toChannelObject(updated, getChannelOverwrites(db, updated.id))
}

/** Channel update request type */
export interface ChannelUpdatePayload {
  name?: string | null
  topic?: string | null
  nsfw?: boolean | null
  rate_limit_per_user?: number | null
  position?: number | null
  parent_id?: string | null
  permission_overwrites?: ChannelOverwriteObject[] | null
  bitrate?: number | null
  user_limit?: number | null
  rtc_region?: string | null
  video_quality_mode?: number | null
}

/**
 * Replaces all permission overwrites of a channel.
 * @param db - Database
 * @param guildId - Guild ID
 * @param channelId - Channel ID
 * @param overwrites - The new overwrites
 */
function replaceOverwrites(
  db: Database,
  guildId: string,
  channelId: string,
  overwrites: ChannelOverwriteObject[]
): void {
  const before = getChannelOverwrites(db, channelId)
  db.prepare('DELETE FROM channel_overwrites WHERE channel_id = ?').run(
    channelId
  )
  for (const { id, ...params } of overwrites) {
    storeOverwrite(db, channelId, id, params)
  }
  const after = getChannelOverwrites(db, channelId)
  const ids = new Set([...before, ...after].map(({ id }) => id))
  for (const id of ids) {
    auditOverwrite(
      db,
      guildId,
      channelId,
      before.find((overwrite) => overwrite.id === id) ?? null,
      after.find((overwrite) => overwrite.id === id) ?? null
    )
  }
}

/**
 * Updates channel information.
 * @param db - Database
 * @param channelId - Channel ID
 * @param payload - Update payload
 * @returns Updated channel object, or null if it does not exist
 */
export function updateChannel(
  db: Database,
  channelId: string,
  payload: ChannelUpdatePayload
): ChannelObject | null {
  const before = getChannel(db, channelId)
  if (!before) return null

  const updates: Record<string, unknown> = {
    ...(payload.name != null && { name: payload.name }),
    ...(payload.topic !== undefined && { topic: payload.topic }),
    ...(payload.nsfw != null && { nsfw: payload.nsfw ? 1 : 0 }),
    ...(payload.rate_limit_per_user !== undefined && {
      rate_limit_per_user: payload.rate_limit_per_user ?? 0,
    }),
    ...(payload.position != null && { position: payload.position }),
    ...(payload.parent_id !== undefined && { parent_id: payload.parent_id }),
    ...(payload.bitrate !== undefined && { bitrate: payload.bitrate }),
    ...(payload.user_limit !== undefined && {
      user_limit: payload.user_limit,
    }),
    ...(payload.rtc_region !== undefined && {
      rtc_region: payload.rtc_region,
    }),
    ...(payload.video_quality_mode !== undefined && {
      video_quality_mode: payload.video_quality_mode,
    }),
  }

  if (Object.keys(updates).length > 0) {
    const setClauses = Object.keys(updates)
      .map((k) => `${k} = ?`)
      .join(', ')
    db.prepare(`UPDATE channels SET ${setClauses} WHERE id = ?`).run(
      ...Object.values(updates),
      channelId
    )
  }
  if (payload.permission_overwrites && before.guild_id !== null) {
    replaceOverwrites(
      db,
      before.guild_id,
      channelId,
      payload.permission_overwrites
    )
  }

  const result = getChannel(db, channelId)
  if (!result) return null
  emitChannelUpdate(db, channelId)
  if (before.guild_id !== null) {
    const changes = diffChanges(AUDITED_CHANNEL_KEYS, before, result)
    if (changes.length > 0) {
      recordAuditLog(db, {
        guildId: before.guild_id,
        actionType: AuditLogEvent.ChannelUpdate,
        targetId: channelId,
        changes,
      })
    }
  }
  return result
}

/** New position of a channel in `PATCH /guilds/{guild.id}/channels` */
export interface ChannelPositionParams {
  id: string
  position?: number | null
  parent_id?: string | null
  /** Take over the permission overwrites of the new parent */
  lock_permissions?: boolean | null
}

/**
 * Moves several channels of a guild at once.
 * @param db - Database
 * @param guildId - Guild ID
 * @param positions - New positions; unknown channels are ignored
 */
export function updateChannelPositions(
  db: Database,
  guildId: string,
  positions: ChannelPositionParams[]
): void {
  const moved: string[] = []
  for (const item of positions) {
    const before = getChannel(db, item.id)
    if (before?.guild_id !== guildId) continue
    db.prepare(
      'UPDATE channels SET position = ?, parent_id = ? WHERE id = ?'
    ).run(
      item.position ?? before.position,
      item.parent_id === undefined ? before.parent_id : item.parent_id,
      item.id
    )
    if (item.lock_permissions && item.parent_id) {
      replaceOverwrites(
        db,
        guildId,
        item.id,
        getChannelOverwrites(db, item.parent_id)
      )
    }
    if (
      JSON.stringify(before) !== JSON.stringify(getChannel(db, item.id) ?? null)
    ) {
      moved.push(item.id)
    }
  }
  if (moved.length === 0) return
  for (const channelId of moved) emitChannelUpdate(db, channelId)
  recordAuditLog(db, {
    guildId,
    actionType: AuditLogEvent.ChannelPositionUpdate,
    options: { count: String(moved.length) },
  })
}

/**
 * Deletes a channel. Threads of the channel are deleted with it, channels in
 * a deleted category move out of it, and everybody in a deleted voice
 * channel is disconnected.
 * @param db - Database
 * @param channelId - Channel ID
 * @returns Deleted channel object, or null if it does not exist
 */
export function deleteChannel(
  db: Database,
  channelId: string
): ChannelObject | null {
  const result = getChannel(db, channelId)
  if (!result) return null

  const guildId = result.guild_id
  if (guildId !== null) disconnectAllFromChannel(db, guildId, channelId)
  db.prepare(
    'DELETE FROM channels WHERE parent_id = ? AND type IN (10, 11, 12)'
  ).run(channelId)
  const children = db
    .prepare('SELECT id FROM channels WHERE parent_id = ?')
    .all(channelId) as { id: string }[]
  db.prepare('UPDATE channels SET parent_id = NULL WHERE parent_id = ?').run(
    channelId
  )
  db.prepare('DELETE FROM channels WHERE id = ?').run(channelId)

  gatewayBus.emit('channel.delete', {
    channel: result as unknown as Record<string, unknown>,
  })
  for (const { id } of children) emitChannelUpdate(db, id)
  if (guildId !== null) {
    recordAuditLog(db, {
      guildId,
      actionType: AuditLogEvent.ChannelDelete,
      targetId: channelId,
      changes: diffChanges(
        [...AUDITED_CHANNEL_KEYS, 'permission_overwrites'],
        result,
        null
      ),
    })
  }
  return result
}

/**
 * Retrieves the list of channels in a guild.
 * @param db - Database
 * @param guildId - Guild ID
 * @returns Array of channel objects
 */
export function getGuildChannels(
  db: Database,
  guildId: string
): ChannelObject[] {
  // Exclude thread types (10/11/12): like the real Discord API, threads are
  // not returned by GET /guilds/{guild_id}/channels.
  const rows = db
    .prepare(
      'SELECT * FROM channels WHERE guild_id = ? AND type NOT IN (10, 11, 12) ORDER BY position, id'
    )
    .all(guildId) as ChannelRow[]
  // Bulk-load overwrites for all channels in one query to avoid N+1.
  const overwritesByChannel = getChannelOverwritesForChannels(
    db,
    rows.map((row) => row.id)
  )
  return rows.map((row) =>
    toChannelObject(row, overwritesByChannel.get(row.id) ?? [])
  )
}

/** Guild channel creation parameters */
export interface GuildChannelCreateParams {
  guildId: string
  name: string
  type?: number
  topic?: string | null
  nsfw?: boolean
  parentId?: string | null
  position: number
  rateLimitPerUser?: number | null
  bitrate?: number | null
  userLimit?: number | null
  rtcRegion?: string | null
  videoQualityMode?: number | null
  permissionOverwrites?: ChannelOverwriteObject[] | null
}

/**
 * Creates a channel within a guild.
 * @param db - Database
 * @param params - Channel creation parameters
 * @returns Created channel object
 */
export function createGuildChannel(
  db: Database,
  params: GuildChannelCreateParams
): ChannelObject {
  const channelId = generateSnowflake()
  db.prepare(
    `INSERT INTO channels
       (id, guild_id, name, type, topic, nsfw, position, parent_id,
        rate_limit_per_user, bitrate, user_limit, rtc_region,
        video_quality_mode)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    channelId,
    params.guildId,
    params.name,
    params.type ?? 0,
    params.topic ?? null,
    params.nsfw ? 1 : 0,
    params.position,
    params.parentId ?? null,
    params.rateLimitPerUser ?? 0,
    params.bitrate ?? null,
    params.userLimit ?? null,
    params.rtcRegion ?? null,
    params.videoQualityMode ?? null
  )
  // Without own overwrites, a channel starts synced with its category.
  const overwrites =
    params.permissionOverwrites ??
    (params.parentId ? getChannelOverwrites(db, params.parentId) : [])
  for (const { id, ...overwrite } of overwrites) {
    storeOverwrite(db, channelId, id, overwrite)
  }

  const result = getChannel(db, channelId)
  if (!result) throw new Error('Failed to create channel')
  gatewayBus.emit('channel.create', {
    channel: result as unknown as Record<string, unknown>,
  })
  recordAuditLog(db, {
    guildId: params.guildId,
    actionType: AuditLogEvent.ChannelCreate,
    targetId: channelId,
    changes: diffChanges(
      [...AUDITED_CHANNEL_KEYS, 'permission_overwrites'],
      null,
      result
    ),
  })
  return result
}

/**
 * Finds or creates a 1:1 DM channel between the bot and a recipient user.
 * Reuses an existing DM channel with the same recipient (matching real
 * Discord's `POST /users/@me/channels` idempotency), scoping the lookup to
 * channels with exactly the bot and the recipient as recipients — both the
 * calling bot and the target recipient are required, so a DM previously
 * created between the same recipient and a *different* bot is never reused
 * across bots, and a stale group-DM containing the same user is also not
 * confused with a 1:1 DM.
 * @param db - Database
 * @param botUserId - Bot's own user ID (also stored as a recipient row so
 * `getChannelRecipientUsers` reflects both parties)
 * @param recipientId - Recipient user ID
 * @returns The existing or newly created DM channel object
 */
export function getOrCreateDmChannel(
  db: Database,
  botUserId: string,
  recipientId: string
): ChannelObject {
  const existing = db
    .prepare(
      `SELECT c.id FROM channels c
       WHERE c.type = 1
         AND c.guild_id IS NULL
         AND EXISTS (
           SELECT 1 FROM channel_recipients cr
           WHERE cr.channel_id = c.id AND cr.user_id = ?
         )
         AND EXISTS (
           SELECT 1 FROM channel_recipients cr3
           WHERE cr3.channel_id = c.id AND cr3.user_id = ?
         )
         AND (
           SELECT COUNT(*) FROM channel_recipients cr2
           WHERE cr2.channel_id = c.id
         ) = 2`
    )
    .get(recipientId, botUserId) as { id: string } | undefined

  if (existing) {
    const channel = getChannel(db, existing.id)
    if (channel) return channel
  }

  const channelId = generateSnowflake()
  db.prepare(
    'INSERT INTO channels (id, guild_id, type) VALUES (?, NULL, 1)'
  ).run(channelId)
  addChannelRecipient(db, channelId, botUserId)
  addChannelRecipient(db, channelId, recipientId)

  const channel = getChannel(db, channelId)
  if (!channel) throw new Error('Failed to create DM channel')
  return channel
}

/**
 * Creates a group-DM channel. `access_tokens` in the real API resolve to
 * distinct OAuth2 users; the mock does not perform token resolution, so
 * the created channel's only recipient is the calling bot itself (see
 * spec Issue #136 for this deliberate scope limitation).
 * @param db - Database
 * @param botUserId - Bot's own user ID, added as the sole recipient
 * @returns The newly created group-DM channel object
 */
export function createGroupDmChannel(
  db: Database,
  botUserId: string
): ChannelObject {
  const channelId = generateSnowflake()
  db.prepare(
    'INSERT INTO channels (id, guild_id, type) VALUES (?, NULL, 3)'
  ).run(channelId)
  addChannelRecipient(db, channelId, botUserId)

  const channel = getChannel(db, channelId)
  if (!channel) throw new Error('Failed to create group DM channel')
  return channel
}
