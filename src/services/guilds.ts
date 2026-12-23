/**
 * Guild core operations service
 *
 * Provides CRUD operations for the guild entity itself. Role and member
 * operations live in `guild-roles.ts` and `guild-members.ts`.
 */

import {
  AuditLogEvent,
  // Used for compile-time type drift detection.
  type GatewayGuildCreateDispatchData,
} from 'discord-api-types/v10'
import type { Database } from '../db'
import { emitDispatch } from '../gateway/bus'
import { toDiscordTimestamp } from '../timestamp'
import { diffChanges, recordAuditLog } from './audit-log'
import { getGuildChannels, type ChannelObject } from './channels'
import { getEffectiveGuildPermissions, getGuildIdsOfBot } from './guild-access'
import {
  listGuildScheduledEvents,
  listGuildSoundboardSounds,
  listGuildStickers,
} from './guild-advanced'
import { getGuildEmojis, type EmojiObject } from './guild-emojis'
import { getGuildMembers, type GuildMemberObject } from './guild-members'
import { getGuildRoles, type RoleObject } from './guild-roles'
import { listStageInstances, type StageInstanceObject } from './stage-instances'
import { listGuildVoiceStates, type VoiceStateObject } from './voice-states'

/** Guild record type retrieved from the DB */
interface GuildRow {
  id: string
  name: string
  icon: string | null
  owner_id: string
  bot_token: string
  verification_level: number
  default_message_notifications: number
  explicit_content_filter: number
  premium_tier: number
  preferred_locale: string
}

/** Guild object for API responses */
export interface GuildObject {
  id: string
  name: string
  icon: string | null
  description: string | null
  home_header: string | null
  splash: string | null
  discovery_splash: string | null
  banner: string | null
  owner_id: string
  application_id: string | null
  region: string
  afk_channel_id: string | null
  afk_timeout: number
  system_channel_id: string | null
  system_channel_flags: number
  widget_enabled: boolean
  widget_channel_id: string | null
  verification_level: number
  roles: RoleObject[]
  default_message_notifications: number
  mfa_level: number
  explicit_content_filter: number
  max_presences: number | null
  max_members: number
  max_stage_video_channel_users: number
  max_video_channel_users: number
  vanity_url_code: string | null
  premium_tier: number
  premium_subscription_count: number
  preferred_locale: string
  rules_channel_id: string | null
  safety_alerts_channel_id: string | null
  public_updates_channel_id: string | null
  premium_progress_bar_enabled: boolean
  nsfw: boolean
  nsfw_level: number
  emojis: EmojiObject[]
  features: never[]
  stickers: Record<string, unknown>[]
  incidents_data: null
  channels?: unknown[]
  approximate_member_count?: number
}

/**
 * Converts a DB guild record into the API response format.
 * @param db - Database
 * @param row - DB record
 * @returns Object for API responses
 */
function toGuildObject(db: Database, row: GuildRow): GuildObject {
  return {
    id: row.id,
    name: row.name,
    icon: row.icon,
    description: null,
    home_header: null,
    splash: null,
    discovery_splash: null,
    banner: null,
    owner_id: row.owner_id,
    application_id: null,
    region: 'deprecated',
    afk_channel_id: null,
    afk_timeout: 300,
    system_channel_id: null,
    system_channel_flags: 0,
    widget_enabled: false,
    widget_channel_id: null,
    verification_level: row.verification_level,
    roles: getGuildRoles(db, row.id),
    default_message_notifications: row.default_message_notifications,
    mfa_level: 0,
    explicit_content_filter: row.explicit_content_filter,
    max_presences: null,
    max_members: 500_000,
    max_stage_video_channel_users: 50,
    max_video_channel_users: 25,
    vanity_url_code: null,
    premium_tier: row.premium_tier,
    premium_subscription_count: 0,
    preferred_locale: row.preferred_locale,
    rules_channel_id: null,
    safety_alerts_channel_id: null,
    public_updates_channel_id: null,
    premium_progress_bar_enabled: false,
    nsfw: false,
    nsfw_level: 0,
    emojis: getGuildEmojis(db, row.id),
    features: [],
    stickers: listGuildStickers(db, row.id),
    incidents_data: null,
  }
}

/**
 * Retrieves a guild by ID.
 * @param db - Database
 * @param guildId - Guild ID
 * @param withCounts - Whether to include approximate_member_count
 * @returns Guild object, or null
 */
export function getGuild(
  db: Database,
  guildId: string,
  withCounts = false
): GuildObject | null {
  const row = db.prepare('SELECT * FROM guilds WHERE id = ?').get(guildId) as
    GuildRow | undefined
  if (!row) return null

  const guild = toGuildObject(db, row)

  if (withCounts) {
    const memberCount = (
      db
        .prepare('SELECT COUNT(*) as cnt FROM guild_members WHERE guild_id = ?')
        .get(guildId) as { cnt: number }
    ).cnt
    guild.approximate_member_count = memberCount
  }

  return guild
}

/** Guild settings that can be changed; also the ones the audit log reports */
const UPDATABLE_GUILD_KEYS = [
  'name',
  'verification_level',
  'default_message_notifications',
  'explicit_content_filter',
  'preferred_locale',
] as const

/** Guild update parameters */
export interface GuildUpdateParams {
  name?: string
  verification_level?: number | null
  default_message_notifications?: number | null
  explicit_content_filter?: number | null
  preferred_locale?: string | null
}

/**
 * Updates a guild's information.
 * @param db - Database
 * @param guildId - Guild ID
 * @param payload - Update payload
 * @returns Updated guild object, or null
 */
export function updateGuild(
  db: Database,
  guildId: string,
  payload: GuildUpdateParams
): GuildObject | null {
  const before = getGuild(db, guildId)
  if (!before) return null

  // null resets a setting to its default.
  const next = {
    name: payload.name ?? before.name,
    verification_level:
      payload.verification_level === undefined
        ? before.verification_level
        : (payload.verification_level ?? 0),
    default_message_notifications:
      payload.default_message_notifications === undefined
        ? before.default_message_notifications
        : (payload.default_message_notifications ?? 0),
    explicit_content_filter:
      payload.explicit_content_filter === undefined
        ? before.explicit_content_filter
        : (payload.explicit_content_filter ?? 0),
    preferred_locale:
      payload.preferred_locale === undefined
        ? before.preferred_locale
        : (payload.preferred_locale ?? 'en-US'),
  }
  const changes = diffChanges(UPDATABLE_GUILD_KEYS, before, next)
  if (changes.length === 0) return before

  db.prepare(
    `UPDATE guilds SET name = @name, verification_level = @verification_level,
       default_message_notifications = @default_message_notifications,
       explicit_content_filter = @explicit_content_filter,
       preferred_locale = @preferred_locale
     WHERE id = @id`
  ).run({ ...next, id: guildId })
  const updated = getGuild(db, guildId)
  if (!updated) return null
  emitDispatch({ event: 'GUILD_UPDATE', guildId, data: { ...updated } })
  recordAuditLog(db, {
    guildId,
    actionType: AuditLogEvent.GuildUpdate,
    targetId: guildId,
    changes,
  })
  return updated
}

/**
 * Deletes a guild. Its bots are told with GUILD_DELETE.
 * @param db - Database
 * @param guildId - Guild ID
 * @returns true on successful deletion
 */
export function deleteGuild(db: Database, guildId: string): boolean {
  const bots = db.prepare('SELECT user_id, token FROM bots').all() as {
    user_id: string
    token: string
  }[]
  const recipients = bots
    .filter((bot) =>
      getGuildIdsOfBot(db, bot.token, bot.user_id).includes(guildId)
    )
    .map((bot) => bot.user_id)
  const result = db.prepare('DELETE FROM guilds WHERE id = ?').run(guildId)
  if (result.changes === 0) return false
  emitDispatch({
    event: 'GUILD_DELETE',
    guildId,
    recipients,
    data: { id: guildId },
  })
  return true
}

/** Guild summary as returned by `GET /users/@me/guilds` */
export interface PartialGuildObject {
  id: string
  name: string
  icon: string | null
  /** Guild banner hash (always null in the mock) */
  banner: string | null
  owner: boolean
  /** The bot's permissions in the guild, without channel overwrites */
  permissions: string
  features: string[]
}

/**
 * Lists the guilds a bot is in.
 * @param db - Database
 * @param botToken - Bot token
 * @param userId - Bot user ID
 * @returns Array of simplified guild objects
 */
export function getBotGuilds(
  db: Database,
  botToken: string,
  userId: string
): PartialGuildObject[] {
  return getGuildIdsOfBot(db, botToken, userId).map((guildId) => {
    const row = db
      .prepare('SELECT * FROM guilds WHERE id = ?')
      .get(guildId) as GuildRow
    return {
      id: row.id,
      name: row.name,
      icon: row.icon,
      banner: null,
      owner: row.owner_id === userId,
      permissions: getEffectiveGuildPermissions(db, guildId, userId).toString(),
      features: [],
    }
  })
}

/**
 * Compile-time guard: ensures the Gateway-only "extra fields" this function
 * adds on top of GuildObject stay structurally compatible with
 * GatewayGuildCreateDispatchData. Fails to compile when discord-api-types
 * renames or retypes these fields (deliberately not listing every field
 * added below by name, to avoid the enumeration itself going stale).
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _GuildCreateExtraFieldsCompatGuard =
  Pick<
    GatewayGuildCreateDispatchData,
    | 'joined_at'
    | 'large'
    | 'unavailable'
    | 'member_count'
    | 'voice_states'
    | 'members'
    | 'channels'
    | 'threads'
    | 'presences'
    | 'stage_instances'
    | 'guild_scheduled_events'
  > extends Pick<
    GuildCreateExtraFields,
    | 'joined_at'
    | 'large'
    | 'unavailable'
    | 'member_count'
    | 'voice_states'
    | 'members'
    | 'channels'
    | 'threads'
    | 'presences'
    | 'stage_instances'
    | 'guild_scheduled_events'
  >
    ? true
    : never

/** Members GUILD_CREATE contains at most (`large_threshold` ends at 250) */
const MAX_GUILD_CREATE_MEMBERS = 1000

/** Shape of the Gateway-only "extra fields" added by `buildGuildCreatePayload`. */
interface GuildCreateExtraFields {
  joined_at: string
  large: boolean
  unavailable: boolean
  member_count: number
  /** Voice states without `guild_id` */
  voice_states: Omit<VoiceStateObject, 'guild_id'>[]
  members: GuildMemberObject[]
  channels: ChannelObject[]
  threads: never[]
  presences: never[]
  stage_instances: StageInstanceObject[]
  guild_scheduled_events: Record<string, unknown>[]
  soundboard_sounds: Record<string, unknown>[]
}

/**
 * Builds the payload for a Gateway `GUILD_CREATE` Dispatch event.
 *
 * `GUILD_CREATE` sends everything the plain `GuildObject` (the REST shape)
 * has, plus a set of Gateway-only "extra fields" that some client libraries
 * (e.g. JDA) require to be present -- and correctly typed -- to parse the
 * event at all. See `GuildCreateExtraFields` above for the exact field list,
 * and https://discord.com/developers/docs/topics/gateway-events#guild-create-guild-create-extra-fields
 * for their spec definitions.
 * @param db - Database
 * @param guildId - Guild ID
 * @returns The GUILD_CREATE payload, or null if the guild does not exist
 */
export function buildGuildCreatePayload(
  db: Database,
  guildId: string
): (GuildObject & GuildCreateExtraFields) | null {
  const guild = getGuild(db, guildId)
  if (!guild) return null

  const memberCount = (
    db
      .prepare('SELECT COUNT(*) as cnt FROM guild_members WHERE guild_id = ?')
      .get(guildId) as { cnt: number }
  ).cnt

  return {
    ...guild,
    // `joined_at` is meant to record when the bot joined this guild; the
    // mock has no such history, so "now" is used as a plausible stand-in.
    // Uses `toDiscordTimestamp` (matching every other timestamp field in the
    // mock) rather than `Date#toISOString()`: real Discord always emits
    // ISO 8601 with microsecond precision and an explicit "+00:00" offset
    // (e.g. "2021-01-01T01:01:01.010000+00:00"), never the "Z"-suffixed,
    // millisecond-precision form `toISOString()` produces. Some strict
    // clients (e.g. twilight-model's `Timestamp` parser) reject the "Z" form
    // outright for being too short.
    joined_at: toDiscordTimestamp(new Date()),
    // Real Discord marks a guild "large" once its member count exceeds the
    // client's IDENTIFY `large_threshold` (default 50); the mock doesn't
    // track per-session thresholds, so Discord's own default is used here.
    large: memberCount > 50,
    unavailable: false,
    member_count: memberCount,
    voice_states: listGuildVoiceStates(db, guildId).map((state) => ({
      ...state,
      guild_id: undefined,
    })),
    members: getGuildMembers(db, guildId, MAX_GUILD_CREATE_MEMBERS),
    channels: getGuildChannels(db, guildId),
    threads: [],
    presences: [],
    stage_instances: listStageInstances(db, guildId),
    guild_scheduled_events: listGuildScheduledEvents(db, guildId),
    soundboard_sounds: listGuildSoundboardSounds(db, guildId),
  }
}
