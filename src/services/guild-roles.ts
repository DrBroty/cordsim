/**
 * Guild role operations service
 *
 * Provides CRUD operations for guild roles.
 */

import type { Database } from '../db'
import {
  AuditLogEvent,
  // Used for compile-time type drift detection.
  type APIRole,
} from 'discord-api-types/v10'
import { gatewayBus } from '../gateway/bus'
import { diffChanges, recordAuditLog } from './audit-log'

/** Role properties whose changes appear in the audit log */
const AUDITED_ROLE_KEYS = [
  'name',
  'permissions',
  'color',
  'colors',
  'hoist',
  'mentionable',
]

/**
 * Compile-time guard: ensures the safe-field subset of RoleObject is
 * structurally compatible with APIRole.
 * Fails to compile when discord-api-types renames or retypes these fields.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _RoleCompatGuard =
  Pick<
    APIRole,
    | 'id'
    | 'name'
    | 'color'
    | 'hoist'
    | 'position'
    | 'permissions'
    | 'managed'
    | 'mentionable'
  > extends Pick<
    RoleObject,
    | 'id'
    | 'name'
    | 'color'
    | 'hoist'
    | 'position'
    | 'permissions'
    | 'managed'
    | 'mentionable'
  >
    ? true
    : never

/** Role record type retrieved from the DB */
interface RoleRow {
  id: string
  guild_id: string
  name: string
  color: number
  hoist: number
  position: number
  permissions: string
  managed: number
  mentionable: number
  bot_id: string | null
}

/** Role color fields (single/gradient) for API responses */
export interface RoleColors {
  primary_color: number
  secondary_color: number | null
  tertiary_color: number | null
}

/** Role object for API responses */
export interface RoleObject {
  id: string
  name: string
  color: number
  colors: RoleColors
  hoist: boolean
  icon: string | null
  unicode_emoji: string | null
  position: number
  permissions: string
  managed: boolean
  mentionable: boolean
  /** Names the bot of a managed bot role; empty for other roles */
  tags: { bot_id?: string }
  flags: number
}

/**
 * Converts a DB role record into the API response format.
 * @param row - DB record
 * @returns Object for API responses
 */
function toRoleObject(row: RoleRow): RoleObject {
  return {
    id: row.id,
    name: row.name,
    color: row.color,
    colors: {
      primary_color: row.color,
      secondary_color: null,
      tertiary_color: null,
    },
    hoist: row.hoist === 1,
    icon: null,
    unicode_emoji: null,
    position: row.position,
    permissions: row.permissions,
    managed: row.managed === 1,
    mentionable: row.mentionable === 1,
    tags: row.bot_id === null ? {} : { bot_id: row.bot_id },
    flags: 0,
  }
}

/**
 * Retrieves the list of roles for a guild, ordered by position.
 * @param db - Database
 * @param guildId - Guild ID
 * @returns Array of role objects
 */
export function getGuildRoles(db: Database, guildId: string): RoleObject[] {
  const rows = db
    .prepare('SELECT * FROM roles WHERE guild_id = ? ORDER BY position, id')
    .all(guildId) as RoleRow[]
  return rows.map((row) => toRoleObject(row))
}

/** Role creation parameters */
export interface RoleCreateParams {
  roleId: string
  guildId: string
  name?: string
  permissions?: string | number
  color?: number
  hoist?: boolean
  mentionable?: boolean
  /** Bot the role is managed by; it cannot be assigned to other members */
  botId?: string
}

/**
 * Normalizes permissions to a decimal integer string, as the Discord API expects.
 *
 * Clients send permissions as either a string or a number (hikari sends the
 * JSON number 0). Binding a number straight to a TEXT column makes
 * better-sqlite3 store it as REAL, so it round-trips as "0.0" and clients that
 * parse it with int() (e.g. hikari) fail to deserialize. String input keeps
 * its digits as-is so huge bitsets are not corrupted; only the fractional part
 * is dropped. Non-finite numbers, negatives, and malformed strings fall back to
 * "0" so the service layer never stores a broken value even if route-level
 * validation (`/^\d+$/`) is bypassed.
 * @param value - permissions as received from the client
 * @returns Decimal integer string ("0" when unset or invalid)
 */
function normalizePermissions(value: string | number | undefined): string {
  if (value === undefined) return '0'
  if (typeof value === 'number') {
    return !Number.isFinite(value) || value < 0
      ? '0'
      : Math.trunc(value).toString()
  }
  const dotIndex = value.indexOf('.')
  const intPart = dotIndex === -1 ? value : value.slice(0, dotIndex)
  return /^\d+$/.test(intPart) ? intPart : '0'
}

/**
 * Creates a role in a guild. New roles start at the bottom, right above
 * @everyone, and get the permissions of @everyone by default.
 * @param db - Database
 * @param params - Role creation parameters
 * @returns Created role object
 */
export function createRole(db: Database, params: RoleCreateParams): RoleObject {
  const everyone = db
    .prepare('SELECT permissions FROM roles WHERE id = ?')
    .get(params.guildId) as { permissions: string } | undefined

  db.prepare(
    `INSERT INTO roles
       (id, guild_id, name, color, hoist, position, permissions, managed,
        mentionable, bot_id)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`
  ).run(
    params.roleId,
    params.guildId,
    params.name ?? 'new role',
    params.color ?? 0,
    params.hoist ? 1 : 0,
    normalizePermissions(params.permissions ?? everyone?.permissions),
    params.botId === undefined ? 0 : 1,
    params.mentionable ? 1 : 0,
    params.botId ?? null
  )

  const row = db
    .prepare('SELECT * FROM roles WHERE id = ?')
    .get(params.roleId) as RoleRow
  const role = toRoleObject(row)

  gatewayBus.emit('guild.role.create', {
    guildId: params.guildId,
    role: role as unknown as Record<string, unknown>,
  })
  recordAuditLog(db, {
    guildId: params.guildId,
    actionType: AuditLogEvent.RoleCreate,
    targetId: role.id,
    changes: diffChanges(AUDITED_ROLE_KEYS, null, role),
  })

  return role
}

/**
 * Retrieves a role by ID within a guild.
 * @param db - Database
 * @param guildId - Guild ID
 * @param roleId - Role ID
 * @returns Role object, or null
 */
export function getRole(
  db: Database,
  guildId: string,
  roleId: string
): RoleObject | null {
  const row = db
    .prepare('SELECT * FROM roles WHERE id = ? AND guild_id = ?')
    .get(roleId, guildId) as RoleRow | undefined
  return row ? toRoleObject(row) : null
}

/** Role update parameters */
export interface RoleUpdateParams {
  name?: string
  permissions?: string
  color?: number
  hoist?: boolean
  mentionable?: boolean
}

/**
 * Updates a role's information.
 * @param db - Database
 * @param guildId - Guild ID
 * @param roleId - Role ID
 * @param payload - Update payload
 * @returns Updated role object, or null
 */
export function updateRole(
  db: Database,
  guildId: string,
  roleId: string,
  payload: RoleUpdateParams
): RoleObject | null {
  const current = db
    .prepare('SELECT * FROM roles WHERE id = ? AND guild_id = ?')
    .get(roleId, guildId) as RoleRow | undefined
  if (!current) return null

  const updates: Record<string, unknown> = {
    ...(payload.name !== undefined && { name: payload.name }),
    ...(payload.color !== undefined && { color: payload.color }),
    ...(payload.hoist !== undefined && { hoist: payload.hoist ? 1 : 0 }),
    ...(payload.permissions !== undefined && {
      permissions: normalizePermissions(payload.permissions),
    }),
    ...(payload.mentionable !== undefined && {
      mentionable: payload.mentionable ? 1 : 0,
    }),
  }

  if (Object.keys(updates).length > 0) {
    const setClauses = Object.keys(updates)
      .map((k) => `${k} = ?`)
      .join(', ')
    db.prepare(`UPDATE roles SET ${setClauses} WHERE id = ?`).run(
      ...Object.values(updates),
      roleId
    )
  }

  const row = db
    .prepare('SELECT * FROM roles WHERE id = ?')
    .get(roleId) as RoleRow
  const role = toRoleObject(row)

  gatewayBus.emit('guild.role.update', {
    guildId,
    role: role as unknown as Record<string, unknown>,
  })
  const changes = diffChanges(AUDITED_ROLE_KEYS, toRoleObject(current), role)
  if (changes.length > 0) {
    recordAuditLog(db, {
      guildId,
      actionType: AuditLogEvent.RoleUpdate,
      targetId: roleId,
      changes,
    })
  }

  return role
}

/**
 * Moves several roles of a guild at once.
 * @param db - Database
 * @param guildId - Guild ID
 * @param positions - New positions; unknown roles are ignored
 */
export function updateRolePositions(
  db: Database,
  guildId: string,
  positions: readonly { id: string; position: number }[]
): void {
  const moved: RoleObject[] = []
  for (const { id, position } of positions) {
    const { changes } = db
      .prepare(
        'UPDATE roles SET position = ? WHERE id = ? AND guild_id = ? AND position != ?'
      )
      .run(position, id, guildId, position)
    const role = getRole(db, guildId, id)
    if (role && changes > 0) moved.push(role)
  }
  if (moved.length === 0) return
  for (const role of moved) {
    gatewayBus.emit('guild.role.update', {
      guildId,
      role: role as unknown as Record<string, unknown>,
    })
  }
  recordAuditLog(db, {
    guildId,
    actionType: AuditLogEvent.RolePositionUpdate,
    options: { count: String(moved.length) },
  })
}

/**
 * Deletes a role and the channel overwrites that refer to it.
 * @param db - Database
 * @param guildId - Guild ID
 * @param roleId - Role ID
 * @returns true on successful deletion
 */
export function deleteRole(
  db: Database,
  guildId: string,
  roleId: string
): boolean {
  const role = getRole(db, guildId, roleId)
  if (!role) return false
  db.transaction(() => {
    db.prepare('DELETE FROM roles WHERE id = ?').run(roleId)
    db.prepare('DELETE FROM channel_overwrites WHERE id = ?').run(roleId)
  })()

  gatewayBus.emit('guild.role.delete', { guildId, roleId })
  recordAuditLog(db, {
    guildId,
    actionType: AuditLogEvent.RoleDelete,
    targetId: roleId,
    changes: diffChanges(AUDITED_ROLE_KEYS, role, null),
  })
  return true
}
