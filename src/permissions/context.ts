/**
 * Permission context
 *
 * Gives permission rules access to the current request, to the acting user and
 * to that user's permissions in the guild or channel of the request.
 */

import { PermissionFlagsBits } from 'discord-api-types/v10'
import type { Context } from 'hono'
import type { Database } from '../db'
import { DiscordApiError, DiscordErrorCode } from '../errors'
import {
  canViewChannel,
  getEffectiveChannelPermissions,
  getEffectiveGuildPermissions,
  isBotInGuild,
} from '../services/guild-access'
import { ALL_PERMISSIONS } from '../services/permissions'
import { getGuildVoiceState } from '../services/voice-states'

const VOICE_CHANNEL_TYPES: ReadonlySet<number> = new Set([2, 13])
const THREAD_CHANNEL_TYPES: ReadonlySet<number> = new Set([10, 11, 12])

/** Name of a permission flag */
export type PermissionName = keyof typeof PermissionFlagsBits

/** Request body with unknown fields */
export type JsonObject = Record<string, unknown>

/** The channel properties rules look at */
interface ChannelRow {
  id: string
  guild_id: string | null
  type: number
  parent_id: string | null
  owner_id: string | null
  archived: number
  locked: number
}

/**
 * Checks whether a parsed value is a JSON object.
 * @param value - Parsed value
 * @returns true for objects that are neither null nor an array
 */
export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Reads a permission bitfield of a request that is not validated yet.
 * @param value - Field value, a string or a number
 * @returns The bitfield; empty for values the route is going to reject
 */
export function parseBits(value: unknown): bigint {
  const text = typeof value === 'number' ? String(value) : value
  return typeof text === 'string' && /^\d+$/.test(text) ? BigInt(text) : 0n
}

/**
 * Parses JSON.
 * @param text - JSON text
 * @returns The parsed value, or undefined if the text is invalid
 */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // The route reports the invalid body.
    return undefined
  }
}

/**
 * Creates the error for guilds and channels the user has no access to.
 * @returns The error
 */
export function missingAccess(): DiscordApiError {
  return new DiscordApiError(403, DiscordErrorCode.MISSING_ACCESS)
}

/**
 * Creates the error for actions the user is not allowed to do.
 * @returns The error
 */
export function missingPermissions(): DiscordApiError {
  return new DiscordApiError(403, DiscordErrorCode.MISSING_PERMISSIONS)
}

/** Permissions of the acting user in a guild or channel */
export class Access {
  /**
   * Wraps computed permissions.
   * @param permissions - Permission bitfield
   */
  constructor(readonly permissions: bigint) {}

  /** Whether the acting user is an administrator or the owner */
  get isAdministrator(): boolean {
    return this.permissions === ALL_PERMISSIONS
  }

  /**
   * Checks permissions.
   * @param names - Required permissions
   * @returns true if the acting user holds all of them
   */
  has(...names: PermissionName[]): boolean {
    return names.every(
      (name) => (this.permissions & PermissionFlagsBits[name]) !== 0n
    )
  }

  /**
   * Ends the request with `Missing Permissions` unless the acting user holds
   * all given permissions.
   * @param names - Required permissions
   */
  require(...names: PermissionName[]): void {
    if (!this.has(...names)) throw missingPermissions()
  }

  /**
   * Ends the request with `Missing Permissions` unless the acting user holds
   * at least one of the given permissions.
   * @param names - Sufficient permissions
   */
  requireAny(...names: PermissionName[]): void {
    if (names.every((name) => !this.has(name))) throw missingPermissions()
  }
}

/** Permissions of the acting user in a guild */
export class GuildAccess extends Access {
  /**
   * Wraps computed guild-level permissions.
   * @param guildId - Guild ID
   * @param permissions - Permission bitfield
   */
  constructor(
    readonly guildId: string,
    permissions: bigint
  ) {
    super(permissions)
  }
}

/** Permissions of the acting user in a channel or thread */
export class ChannelAccess extends Access {
  readonly id: string
  /** Guild ID, or null for direct messages */
  readonly guildId: string | null
  readonly parentId: string | null
  /** The creator of a thread */
  readonly ownerId: string | null
  readonly type: number
  readonly isArchived: boolean
  readonly isLocked: boolean

  /**
   * Wraps computed channel-level permissions.
   * @param row - The channel
   * @param permissions - Permission bitfield
   */
  constructor(row: ChannelRow, permissions: bigint) {
    super(permissions)
    this.id = row.id
    this.guildId = row.guild_id
    this.parentId = row.parent_id
    this.ownerId = row.owner_id
    this.type = row.type
    this.isArchived = this.isThread && row.archived === 1
    this.isLocked = this.isThread && row.locked === 1
  }

  /** Whether this is a thread */
  get isThread(): boolean {
    return THREAD_CHANNEL_TYPES.has(this.type)
  }

  /** Whether this is a voice or stage channel */
  get isVoice(): boolean {
    return VOICE_CHANNEL_TYPES.has(this.type)
  }

  /** The permission that allows sending messages here */
  get sendPermission(): PermissionName {
    return this.isThread ? 'SendMessagesInThreads' : 'SendMessages'
  }

  /** Ends the request with an error if this is an archived thread. */
  requireNotArchived(): void {
    if (this.isArchived) {
      throw new DiscordApiError(400, DiscordErrorCode.THREAD_ARCHIVED)
    }
  }
}

/** A request whose permissions are checked */
export class PermissionContext {
  /**
   * Creates the context.
   * @param db - Database
   * @param request - The Hono context
   * @param userId - ID of the acting user
   * @param params - Path parameters
   */
  constructor(
    readonly db: Database,
    private readonly request: Context,
    readonly userId: string,
    readonly params: Readonly<Record<string, string>>
  ) {}

  /**
   * Requires the acting user to be in a guild.
   * @param guildId - Guild ID; defaults to the one in the path
   * @param hiddenError - Error for guilds the user is not in
   * @returns The user's guild-level permissions
   */
  inGuild(
    guildId: string = this.params.guildId,
    hiddenError: DiscordApiError = missingAccess()
  ): GuildAccess {
    if (!this.db.prepare('SELECT 1 FROM guilds WHERE id = ?').get(guildId)) {
      throw new DiscordApiError(404, DiscordErrorCode.UNKNOWN_GUILD)
    }
    if (!isBotInGuild(this.db, guildId, this.userId)) throw hiddenError
    return new GuildAccess(
      guildId,
      getEffectiveGuildPermissions(this.db, guildId, this.userId)
    )
  }

  /**
   * Requires the acting user to have access to a channel: it has to be
   * viewable, and voice and stage channels also need the CONNECT permission.
   * Direct messages have no permissions, so everything is allowed there.
   * @param channelId - Channel ID; defaults to the one in the path
   * @param needsConnect - Whether CONNECT is required in voice channels
   * @returns The user's permissions in the channel
   */
  inChannel(
    channelId: string = this.params.channelId,
    needsConnect = true
  ): ChannelAccess {
    const channel = this.db
      .prepare(
        `SELECT id, guild_id, type, parent_id, owner_id, archived, locked
         FROM channels WHERE id = ?`
      )
      .get(channelId) as ChannelRow | undefined
    if (!channel) {
      throw new DiscordApiError(404, DiscordErrorCode.UNKNOWN_CHANNEL)
    }
    if (channel.guild_id === null) {
      return new ChannelAccess(channel, ALL_PERMISSIONS)
    }
    const { guildId } = this.inGuild(channel.guild_id)
    if (!canViewChannel(this.db, guildId, this.userId, channelId)) {
      throw missingAccess()
    }
    const access = new ChannelAccess(
      channel,
      getEffectiveChannelPermissions(this.db, guildId, channelId, this.userId)
    )
    if (
      needsConnect &&
      access.isVoice &&
      !access.has('Connect') &&
      getGuildVoiceState(this.db, guildId, this.userId)?.channel_id !==
        channelId
    ) {
      throw missingAccess()
    }
    return access
  }

  /**
   * Reads the JSON request body. It stays readable for the route.
   * @returns The parsed body, or undefined if it is missing or invalid
   */
  async json(): Promise<unknown> {
    if (this.isMultipart) {
      const form = await this.request.req.formData().catch(() => null)
      const payload = form?.get('payload_json')
      return typeof payload === 'string' ? parseJson(payload) : undefined
    }
    return parseJson(await this.request.req.text())
  }

  /**
   * Reads the fields of the JSON request body.
   * @returns The fields; empty if the body is not an object
   */
  async body(): Promise<JsonObject> {
    const body = await this.json()
    return isJsonObject(body) ? body : {}
  }

  /**
   * Checks whether the request uploads files.
   * @returns true if at least one file is attached
   */
  async hasFiles(): Promise<boolean> {
    if (!this.isMultipart) return false
    const form = await this.request.req.formData().catch(() => null)
    return form?.values().some((value) => typeof value !== 'string') ?? false
  }

  /** Whether the body is sent as a form */
  private get isMultipart(): boolean {
    return (
      this.request.req
        .header('content-type')
        ?.includes('multipart/form-data') === true
    )
  }
}
