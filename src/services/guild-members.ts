/**
 * Guild member operations service
 *
 * Provides retrieval, update, and role-assignment operations for guild
 * members.
 */

import type { Database } from '../db'
import {
  AuditLogEvent,
  // Used for compile-time type drift detection.
  type APIGuildMember,
  type APIUser,
} from 'discord-api-types/v10'
import { emitDispatch, gatewayBus } from '../gateway/bus'
import { toDiscordTimestamp } from '../timestamp'
import { diffChanges, recordAuditLog, type AuditLogChange } from './audit-log'
import {
  disconnectFromVoice,
  isConnectedToVoice,
  syncServerMuteState,
  updateVoiceState,
} from './voice-states'

/**
 * Compile-time guard: ensures the safe-field subset of GuildMemberObject is
 * structurally compatible with APIGuildMember.
 * Fails to compile when discord-api-types renames or retypes these fields.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _MemberCompatGuard =
  Pick<
    APIGuildMember,
    'nick' | 'roles' | 'joined_at' | 'deaf' | 'mute'
  > extends Pick<
    GuildMemberObject,
    'nick' | 'roles' | 'joined_at' | 'deaf' | 'mute'
  >
    ? true
    : never

/**
 * Compile-time guard: ensures the safe-field subset of MemberUserObject is
 * structurally compatible with APIUser.
 * Fails to compile when discord-api-types renames or retypes these fields.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _UserCompatGuard =
  Pick<
    APIUser,
    'id' | 'username' | 'discriminator' | 'avatar' | 'bot'
  > extends Pick<
    MemberUserObject,
    'id' | 'username' | 'discriminator' | 'avatar' | 'bot'
  >
    ? true
    : never

/** Guild member record type retrieved from the DB */
interface MemberRow {
  guild_id: string
  user_id: string
  nick: string | null
  joined_at: string
  deaf: number
  mute: number
  flags: number
  communication_disabled_until: string | null
}

/** Database columns of a user embedded in a member object */
interface MemberUserRow {
  id: string
  username: string
  discriminator: string
  avatar: string | null
  bot: number
}

/** User subset embedded in a guild member object */
export interface MemberUserObject {
  id: string
  username: string
  discriminator: string
  avatar: string | null
  bot: boolean
  /** User account flags (always 0 in the mock) */
  flags: number
  /** User public flags bitset (always 0 in the mock) */
  public_flags: number
  /** Display name (always null in the mock) */
  global_name: string | null
  /** Primary guild info (always null in the mock) */
  primary_guild: string | null
}

/** Guild member object for API responses */
export interface GuildMemberObject {
  /** Member's guild-specific avatar hash (always null in the mock) */
  avatar: string | null
  /** Member's guild-specific banner hash (always null in the mock) */
  banner: string | null
  /** When the member's timeout expires; null or in the past without one */
  communication_disabled_until: string | null
  flags: number
  joined_at: string
  nick: string | null
  /** Whether the member has not yet passed the guild's membership screening (always false in the mock) */
  pending: boolean
  /** Timestamp when the member started boosting the guild (always null in the mock) */
  premium_since: string | null
  roles: string[]
  user: MemberUserObject
  mute: boolean
  deaf: boolean
  permissions?: string
}

/**
 * Retrieves the list of role IDs assigned to a member.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @returns Array of role IDs
 */
function getMemberRoleIds(
  db: Database,
  guildId: string,
  userId: string
): string[] {
  const rows = db
    .prepare(
      `SELECT role_id FROM member_roles
       WHERE guild_id = ? AND user_id = ?
       ORDER BY role_id`
    )
    .all(guildId, userId) as { role_id: string }[]
  return rows.map((r) => r.role_id)
}

/**
 * Builds the API object of a guild member.
 * @param row - Member database row
 * @param user - Database row of the user
 * @param roles - IDs of the member's roles
 * @returns Guild member object
 */
function toMemberObject(
  row: MemberRow,
  user: MemberUserRow,
  roles: string[]
): GuildMemberObject {
  return {
    avatar: null,
    banner: null,
    communication_disabled_until: row.communication_disabled_until,
    flags: row.flags,
    joined_at: toDiscordTimestamp(new Date(row.joined_at)),
    nick: row.nick,
    pending: false,
    premium_since: null,
    roles,
    user: {
      id: user.id,
      username: user.username,
      discriminator: user.discriminator,
      avatar: user.avatar,
      bot: user.bot === 1,
      flags: 0,
      public_flags: 0,
      global_name: null,
      primary_guild: null,
    },
    mute: row.mute === 1,
    deaf: row.deaf === 1,
  }
}

/**
 * Retrieves a guild member.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @returns Guild member object, or null
 */
export function getGuildMember(
  db: Database,
  guildId: string,
  userId: string
): GuildMemberObject | null {
  const row = db
    .prepare('SELECT * FROM guild_members WHERE guild_id = ? AND user_id = ?')
    .get(guildId, userId) as MemberRow | undefined
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as
    MemberUserRow | undefined
  return row && user
    ? toMemberObject(row, user, getMemberRoleIds(db, guildId, userId))
    : null
}

/**
 * Retrieves the list of members for a guild.
 * @param db - Database
 * @param guildId - Guild ID
 * @param limit - Number of items to retrieve (clamped to 1000, default 1)
 * @param after - Pagination cursor (user ID, default '0')
 * @returns Array of guild member objects
 */
export function getGuildMembers(
  db: Database,
  guildId: string,
  limit = 1,
  after = '0'
): GuildMemberObject[] {
  const clampedLimit = Math.min(limit, 1000)
  const memberRows = db
    .prepare(
      `SELECT * FROM guild_members
       WHERE guild_id = ? AND user_id > ?
       ORDER BY user_id ASC LIMIT ?`
    )
    .all(guildId, after, clampedLimit) as MemberRow[]

  if (memberRows.length === 0) return []

  // Batch-load users and role assignments for the whole page to avoid an
  // N+1 query pattern (one users lookup + one member_roles lookup per member).
  const userIds = memberRows.map((m) => m.user_id)
  const placeholders = userIds.map(() => '?').join(', ')

  const userRows = db
    .prepare(`SELECT * FROM users WHERE id IN (${placeholders})`)
    .all(...userIds) as MemberUserRow[]
  const usersById = new Map(userRows.map((u) => [u.id, u]))

  const roleRows = db
    .prepare(
      `SELECT user_id, role_id FROM member_roles
       WHERE guild_id = ? AND user_id IN (${placeholders})
       ORDER BY role_id`
    )
    .all(guildId, ...userIds) as { user_id: string; role_id: string }[]
  const rolesByUser = new Map<string, string[]>()
  for (const { user_id: memberUserId, role_id: roleId } of roleRows) {
    const list = rolesByUser.get(memberUserId)
    if (list) {
      list.push(roleId)
    } else {
      rolesByUser.set(memberUserId, [roleId])
    }
  }

  return memberRows
    .map((row) => {
      const user = usersById.get(row.user_id)
      return user
        ? toMemberObject(row, user, rolesByUser.get(row.user_id) ?? [])
        : null
    })
    .filter((m): m is GuildMemberObject => m !== null)
}

/** Guild member creation parameters */
export interface GuildMemberCreateParams {
  nick?: string | null
  roles?: string[]
  mute?: boolean
  deaf?: boolean
  /** Join time as `YYYY-MM-DD HH:MM:SS` (UTC); defaults to now */
  joinedAt?: string | null
}

/**
 * Adds a user to a guild.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - ID of an existing user
 * @param params - Initial member properties
 * @returns The new member
 */
export function addGuildMember(
  db: Database,
  guildId: string,
  userId: string,
  params: GuildMemberCreateParams = {}
): GuildMemberObject {
  db.transaction(() => {
    db.prepare(
      `INSERT INTO guild_members (guild_id, user_id, nick, mute, deaf, joined_at)
       VALUES (?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`
    ).run(
      guildId,
      userId,
      params.nick ?? null,
      params.mute ? 1 : 0,
      params.deaf ? 1 : 0,
      params.joinedAt ?? null
    )
    const roles = params.roles ?? []
    for (const roleId of roles) {
      db.prepare(
        'INSERT OR IGNORE INTO member_roles (guild_id, user_id, role_id) VALUES (?, ?, ?)'
      ).run(guildId, userId, roleId)
    }
  })()

  const member = getGuildMember(db, guildId, userId)
  if (!member) throw new Error('Failed to read the added member')
  gatewayBus.emit('guild.member.add', {
    guildId,
    member: member as unknown as Record<string, unknown>,
  })
  return member
}

/** Guild member update parameters */
export interface GuildMemberUpdateParams {
  nick?: string | null
  roles?: string[] | null
  mute?: boolean | null
  deaf?: boolean | null
  /** Voice channel to move the member to, or null to disconnect them */
  channel_id?: string | null
  /** End of the timeout, or null to remove it */
  communication_disabled_until?: string | null
  /** Member flags */
  flags?: number | null
}

/**
 * Lists the audit log changes between two sets of roles.
 * @param db - Database
 * @param before - Role IDs before the change
 * @param after - Role IDs after the change
 * @returns `$add` and `$remove` changes
 */
function diffRoles(
  db: Database,
  before: readonly string[],
  after: readonly string[]
): AuditLogChange[] {
  /**
   * Resolves role IDs to the partial roles stored in the audit log.
   * @param ids - Role IDs
   * @returns Partial role objects
   */
  const toPartialRoles = (ids: readonly string[]): unknown[] =>
    ids.map((id) => {
      const role = db.prepare('SELECT name FROM roles WHERE id = ?').get(id) as
        { name: string } | undefined
      return { name: role?.name ?? '', id }
    })
  const added = after.filter((id) => !before.includes(id))
  const removed = before.filter((id) => !after.includes(id))
  return [
    ...(added.length > 0
      ? [{ key: '$add', new_value: toPartialRoles(added) }]
      : []),
    ...(removed.length > 0
      ? [{ key: '$remove', new_value: toPartialRoles(removed) }]
      : []),
  ]
}

/**
 * Writes the audit log entries of a changed member.
 * @param db - Database
 * @param guildId - Guild ID
 * @param before - Member before the change
 * @param after - Member after the change
 */
function auditMemberUpdate(
  db: Database,
  guildId: string,
  before: GuildMemberObject,
  after: GuildMemberObject
): void {
  const userId = after.user.id
  const changes = diffChanges(
    ['nick', 'mute', 'deaf', 'communication_disabled_until'],
    before,
    after
  )
  if (changes.length > 0) {
    recordAuditLog(db, {
      guildId,
      actionType: AuditLogEvent.MemberUpdate,
      targetId: userId,
      changes,
    })
  }
  const roleChanges = diffRoles(db, before.roles, after.roles)
  if (roleChanges.length > 0) {
    recordAuditLog(db, {
      guildId,
      actionType: AuditLogEvent.MemberRoleUpdate,
      targetId: userId,
      changes: roleChanges,
    })
  }
}

/**
 * Announces and logs a changed member.
 * @param db - Database
 * @param guildId - Guild ID
 * @param before - Member before the change
 * @param after - Member after the change
 * @param isAudited - false if the caller writes its own audit log entry
 */
function announceMemberUpdate(
  db: Database,
  guildId: string,
  before: GuildMemberObject,
  after: GuildMemberObject,
  isAudited = true
): void {
  gatewayBus.emit('guild.member.update', {
    guildId,
    member: after as unknown as Record<string, unknown>,
  })
  if (isAudited) auditMemberUpdate(db, guildId, before, after)
}

/**
 * Moves a member to another voice channel or disconnects them. Does nothing
 * for members who are not connected to voice.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @param channelId - Target channel, or null to disconnect
 */
function moveMemberInVoice(
  db: Database,
  guildId: string,
  userId: string,
  channelId: string | null
): void {
  if (!isConnectedToVoice(db, guildId, userId)) return
  if (channelId === null) {
    disconnectFromVoice(db, guildId, userId)
    recordAuditLog(db, {
      guildId,
      actionType: AuditLogEvent.MemberDisconnect,
      options: { count: '1' },
    })
    return
  }
  updateVoiceState(db, guildId, userId, { channel_id: channelId })
  recordAuditLog(db, {
    guildId,
    actionType: AuditLogEvent.MemberMove,
    options: { channel_id: channelId, count: '1' },
  })
}

/**
 * Updates a guild member's information.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @param payload - Update payload
 * @param isAudited - false if the caller writes its own audit log entry
 * @returns Updated guild member object, or null
 */
export function updateGuildMember(
  db: Database,
  guildId: string,
  userId: string,
  payload: GuildMemberUpdateParams,
  isAudited = true
): GuildMemberObject | null {
  const before = getGuildMember(db, guildId, userId)
  if (!before) return null

  const nick = payload.nick === undefined ? before.nick : payload.nick
  const timeout =
    payload.communication_disabled_until === undefined
      ? before.communication_disabled_until
      : payload.communication_disabled_until &&
        toDiscordTimestamp(new Date(payload.communication_disabled_until))
  db.transaction(() => {
    db.prepare(
      `UPDATE guild_members SET nick = ?, mute = ?, deaf = ?,
         communication_disabled_until = ?, flags = ?
       WHERE guild_id = ? AND user_id = ?`
    ).run(
      // An empty nickname resets it.
      nick === '' ? null : nick,
      (payload.mute ?? before.mute) ? 1 : 0,
      (payload.deaf ?? before.deaf) ? 1 : 0,
      timeout,
      payload.flags ?? before.flags,
      guildId,
      userId
    )
    if (payload.roles == null) return
    db.prepare(
      'DELETE FROM member_roles WHERE guild_id = ? AND user_id = ?'
    ).run(guildId, userId)
    for (const roleId of payload.roles) {
      db.prepare(
        'INSERT OR IGNORE INTO member_roles (guild_id, user_id, role_id) VALUES (?, ?, ?)'
      ).run(guildId, userId, roleId)
    }
  })()

  const updated = getGuildMember(db, guildId, userId)
  if (!updated) return null
  if (JSON.stringify(updated) !== JSON.stringify(before)) {
    announceMemberUpdate(db, guildId, before, updated, isAudited)
  }
  if (updated.mute !== before.mute || updated.deaf !== before.deaf) {
    syncServerMuteState(db, guildId, userId)
  }
  if (payload.channel_id !== undefined) {
    moveMemberInVoice(db, guildId, userId, payload.channel_id)
  }
  return updated
}

/**
 * Takes a user out of a guild, whatever the reason (leave, kick, ban or
 * prune). A bot learns with GUILD_DELETE that it was removed.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @returns true if the user was in the guild
 */
export function leaveGuild(
  db: Database,
  guildId: string,
  userId: string
): boolean {
  const member = getGuildMember(db, guildId, userId)
  const removedBot =
    db
      .prepare(
        `UPDATE guilds SET bot_left = 1
         WHERE id = ? AND bot_left = 0
           AND bot_token IN (SELECT token FROM bots WHERE user_id = ?)`
      )
      .run(guildId, userId).changes > 0
  if (!member && !removedBot) return false

  if (member) disconnectFromVoice(db, guildId, userId, member)
  db.transaction(() => {
    db.prepare(
      'DELETE FROM guild_members WHERE guild_id = ? AND user_id = ?'
    ).run(guildId, userId)
    // member_roles and thread_members have no FK to guild_members.
    db.prepare(
      'DELETE FROM member_roles WHERE guild_id = ? AND user_id = ?'
    ).run(guildId, userId)
    db.prepare(
      `DELETE FROM thread_members WHERE user_id = ?
         AND thread_id IN (SELECT id FROM channels WHERE guild_id = ?)`
    ).run(userId, guildId)
  })()

  if (member) {
    gatewayBus.emit('guild.member.remove', {
      guildId,
      userId,
      user: member.user as unknown as Record<string, unknown>,
    })
  }
  if (removedBot || member?.user.bot) {
    emitDispatch({
      event: 'GUILD_DELETE',
      guildId,
      recipients: [userId],
      data: { id: guildId },
    })
  }
  return true
}

/**
 * Kicks a member from a guild.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @returns true on successful removal
 */
export function removeGuildMember(
  db: Database,
  guildId: string,
  userId: string
): boolean {
  if (!leaveGuild(db, guildId, userId)) return false
  recordAuditLog(db, {
    guildId,
    actionType: AuditLogEvent.MemberKick,
    targetId: userId,
  })
  return true
}

/** Which members a prune removes */
export interface PruneParams {
  /** Days a member must have been inactive */
  days: number
  /** Roles a member may have and still be pruned */
  includeRoles?: readonly string[]
}

/**
 * Finds the members a prune would remove: those who joined more than `days`
 * ago, wrote nothing since then and have no roles besides `includeRoles`.
 * Bots and the owner are never pruned.
 * @param db - Database
 * @param guildId - Guild ID
 * @param params - Prune parameters
 * @returns IDs of the inactive members
 */
export function findPrunableMembers(
  db: Database,
  guildId: string,
  params: PruneParams
): string[] {
  const includeRoles = new Set(params.includeRoles)
  const cutoff = `-${params.days} days`
  const rows = db
    .prepare(
      `SELECT m.user_id FROM guild_members m
       JOIN users u ON u.id = m.user_id
       JOIN guilds g ON g.id = m.guild_id
       WHERE m.guild_id = ? AND u.bot = 0 AND g.owner_id != m.user_id
         AND datetime(m.joined_at) <= datetime('now', ?)
         AND NOT EXISTS (
           SELECT 1 FROM messages msg JOIN channels c ON c.id = msg.channel_id
           WHERE c.guild_id = m.guild_id AND msg.author_id = m.user_id
             AND datetime(msg.created_at) > datetime('now', ?))
       ORDER BY m.user_id`
    )
    .all(guildId, cutoff, cutoff) as { user_id: string }[]
  return rows
    .map((row) => row.user_id)
    .filter((userId) =>
      getMemberRoleIds(db, guildId, userId).every((id) => includeRoles.has(id))
    )
}

/**
 * Removes inactive members from a guild.
 * @param db - Database
 * @param guildId - Guild ID
 * @param params - Prune parameters
 * @returns Number of removed members
 */
export function pruneGuildMembers(
  db: Database,
  guildId: string,
  params: PruneParams
): number {
  const userIds = findPrunableMembers(db, guildId, params)
  for (const userId of userIds) leaveGuild(db, guildId, userId)
  recordAuditLog(db, {
    guildId,
    actionType: AuditLogEvent.MemberPrune,
    options: {
      delete_member_days: String(params.days),
      members_removed: String(userIds.length),
    },
  })
  return userIds.length
}

/**
 * Checks whether a user is a member of a guild.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @returns true if the membership exists
 */
function hasMemberRow(db: Database, guildId: string, userId: string): boolean {
  return (
    db
      .prepare('SELECT 1 FROM guild_members WHERE guild_id = ? AND user_id = ?')
      .get(guildId, userId) !== undefined
  )
}

/**
 * Adds a role to a member. Nothing is announced if the member already had it.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @param roleId - Role ID
 * @returns true on success; false if the member or role does not exist
 */
export function addMemberRole(
  db: Database,
  guildId: string,
  userId: string,
  roleId: string
): boolean {
  const before = getGuildMember(db, guildId, userId)
  const isMember = hasMemberRow(db, guildId, userId)
  // A foreign key constraint on member_roles.role_id requires the role to
  // exist, so check explicitly to avoid throwing on a missing role.
  const role = db
    .prepare('SELECT 1 FROM roles WHERE id = ? AND guild_id = ?')
    .get(roleId, guildId)
  if (!isMember || !role) return false

  const { changes } = db
    .prepare(
      'INSERT OR IGNORE INTO member_roles (guild_id, user_id, role_id) VALUES (?, ?, ?)'
    )
    .run(guildId, userId, roleId)
  const after = getGuildMember(db, guildId, userId)
  if (before && after && changes > 0) {
    announceMemberUpdate(db, guildId, before, after)
  }
  return true
}

/**
 * Removes a role from a member. Nothing is announced if the member did not
 * have it.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @param roleId - Role ID
 * @returns true on success; false if the member does not exist
 */
export function removeMemberRole(
  db: Database,
  guildId: string,
  userId: string,
  roleId: string
): boolean {
  if (!hasMemberRow(db, guildId, userId)) return false

  const before = getGuildMember(db, guildId, userId)
  const { changes } = db
    .prepare(
      'DELETE FROM member_roles WHERE guild_id = ? AND user_id = ? AND role_id = ?'
    )
    .run(guildId, userId, roleId)
  const after = getGuildMember(db, guildId, userId)
  if (before && after && changes > 0) {
    announceMemberUpdate(db, guildId, before, after)
  }
  return true
}
