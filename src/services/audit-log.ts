/**
 * Guild audit log service
 *
 * Records administrative actions the way Discord does and announces them as
 * `GUILD_AUDIT_LOG_ENTRY_CREATE` events.
 * @see https://docs.discord.com/developers/resources/audit-log
 */

import {
  AuditLogEvent,
  type GatewayGuildAuditLogEntryCreateDispatchData,
} from 'discord-api-types/v10'
import type { Database } from '../db'
import { emitDispatch } from '../gateway/bus'
import { currentActor } from '../lib/request-actor'
import { generateSnowflake } from '../snowflake'

/** Time span in which repeated actions are merged into the first entry */
const MERGE_WINDOW_MS = 5 * 60 * 1000

/** Actions that are merged instead of producing one entry each */
const MERGED_ACTIONS: ReadonlySet<AuditLogEvent | number> = new Set([
  AuditLogEvent.MessageDelete,
  AuditLogEvent.MessageBulkDelete,
  AuditLogEvent.MemberDisconnect,
  AuditLogEvent.MemberMove,
  // CHANNEL_POSITION_UPDATE and ROLE_POSITION_UPDATE
  16,
  33,
])

/** A single changed property of an audit log entry */
export interface AuditLogChange {
  /** Name of the changed property */
  key: string
  /** Previous value; omitted when the property was unset */
  old_value?: unknown
  /** New value; omitted when the property was reset */
  new_value?: unknown
}

/** An audit log entry as returned by the API */
export interface AuditLogEntryObject {
  id: string
  user_id: string | null
  target_id: string | null
  action_type: number
  changes?: AuditLogChange[]
  options?: Record<string, string>
  reason?: string
}

/**
 * Compile-time guard: fails to compile when discord-api-types renames or
 * retypes the plain fields of an audit log entry.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _AuditLogEntryCompatGuard =
  Pick<
    GatewayGuildAuditLogEntryCreateDispatchData,
    'id' | 'user_id' | 'target_id'
  > extends Pick<AuditLogEntryObject, 'id' | 'user_id' | 'target_id'>
    ? true
    : never

/** Database row of an audit log entry */
interface AuditLogRow {
  id: string
  guild_id: string
  user_id: string | null
  target_id: string | null
  action_type: number
  changes: string | null
  options: string | null
  reason: string | null
  updated_at: number
}

/** Parameters of a new audit log entry */
export interface AuditLogEntryParams {
  /** Guild the action happened in */
  guildId: string
  /** Kind of action */
  actionType: AuditLogEvent | number
  /** ID of the affected entity */
  targetId?: string | null
  /** Changed properties */
  changes?: AuditLogChange[]
  /** Additional info for certain actions; `undefined` values are dropped */
  options?: Record<string, string | undefined>
  /** Acting user; defaults to the user performing the current request */
  userId?: string
}

/**
 * Converts a database row into an audit log entry.
 * @param row - Database row
 * @returns The entry
 */
function toEntry(row: AuditLogRow): AuditLogEntryObject {
  return {
    id: row.id,
    user_id: row.user_id,
    target_id: row.target_id,
    action_type: row.action_type,
    ...(row.changes !== null && {
      changes: JSON.parse(row.changes) as AuditLogChange[],
    }),
    ...(row.options !== null && {
      options: JSON.parse(row.options) as Record<string, string>,
    }),
    ...(row.reason !== null && { reason: row.reason }),
  }
}

/**
 * Checks whether two property values are equal.
 * @param a - First value
 * @param b - Second value
 * @returns true if both serialize to the same JSON
 */
function isSameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}

/**
 * Lists the differences between two states of an object. A created object has
 * no `before`, a deleted one no `after`. As documented, an unset value is
 * left out instead of being reported as null.
 * @param keys - Properties to compare
 * @param before - Previous state, or null when the object was created
 * @param after - New state, or null when the object was deleted
 * @returns The changed properties
 */
export function diffChanges(
  keys: readonly string[],
  before: object | null,
  after: object | null
): AuditLogChange[] {
  const oldValues = before as Record<string, unknown> | null
  const newValues = after as Record<string, unknown> | null
  return keys
    .map((key) => ({
      key,
      oldValue: oldValues?.[key],
      newValue: newValues?.[key],
    }))
    .filter(({ oldValue, newValue }) => !isSameValue(oldValue, newValue))
    .map(({ key, oldValue, newValue }) => ({
      key,
      ...(oldValue !== undefined &&
        oldValue !== null && { old_value: oldValue }),
      ...(newValue !== undefined &&
        newValue !== null && { new_value: newValue }),
    }))
}

/**
 * Adds a repeated action to an entry written shortly before by the same user.
 * @param db - Database
 * @param userId - Acting user
 * @param params - The repeated action
 * @returns true if the action was merged
 */
function mergeIntoRecentEntry(
  db: Database,
  userId: string,
  params: AuditLogEntryParams
): boolean {
  const recent = db
    .prepare(
      `SELECT * FROM audit_log_entries
       WHERE guild_id = ? AND user_id = ? AND action_type = ?
         AND target_id IS ? AND updated_at >= ?
       ORDER BY id DESC`
    )
    .all(
      params.guildId,
      userId,
      params.actionType,
      params.targetId ?? null,
      Date.now() - MERGE_WINDOW_MS
    ) as AuditLogRow[]
  for (const row of recent) {
    const options = JSON.parse(row.options ?? '{}') as {
      channel_id?: string
      count?: string
    }
    if (options.channel_id !== params.options?.channel_id) continue
    const count =
      Number(options.count ?? 1) + Number(params.options?.count ?? 1)
    db.prepare(
      'UPDATE audit_log_entries SET options = ?, updated_at = ? WHERE id = ?'
    ).run(
      JSON.stringify({ ...options, count: String(count) }),
      Date.now(),
      row.id
    )
    return true
  }
  return false
}

/**
 * Writes an audit log entry for the user performing the current request.
 * Does nothing outside of a request, because nobody performed the action
 * then (e.g. test fixtures).
 * @param db - Database
 * @param params - The action
 */
export function recordAuditLog(
  db: Database,
  params: AuditLogEntryParams
): void {
  const actor = currentActor()
  const userId = params.userId ?? actor?.userId
  if (userId === undefined) return
  if (
    MERGED_ACTIONS.has(params.actionType) &&
    mergeIntoRecentEntry(db, userId, params)
  ) {
    return
  }

  const options = Object.entries(params.options ?? {}).filter(
    ([, value]) => value !== undefined
  )
  const row: AuditLogRow = {
    id: generateSnowflake(),
    guild_id: params.guildId,
    user_id: userId,
    target_id: params.targetId ?? null,
    action_type: params.actionType,
    changes:
      params.changes === undefined ? null : JSON.stringify(params.changes),
    options:
      options.length === 0 ? null : JSON.stringify(Object.fromEntries(options)),
    // An automatic follow-up action (explicit userId) carries no request reason.
    reason: params.userId === undefined ? (actor?.reason ?? null) : null,
    updated_at: Date.now(),
  }
  db.prepare(
    `INSERT INTO audit_log_entries
       (id, guild_id, user_id, target_id, action_type, changes, options,
        reason, updated_at)
     VALUES (@id, @guild_id, @user_id, @target_id, @action_type, @changes,
             @options, @reason, @updated_at)`
  ).run(row)
  emitDispatch({
    event: 'GUILD_AUDIT_LOG_ENTRY_CREATE',
    guildId: params.guildId,
    data: { ...toEntry(row), guild_id: params.guildId },
  })
}

/** Filters accepted by `GET /guilds/{guild.id}/audit-logs` */
export interface AuditLogQuery {
  userId?: string
  targetId?: string
  actionType?: number
  before?: string
  after?: string
  limit: number
}

/**
 * Reads a guild's audit log entries.
 * @param db - Database
 * @param guildId - Guild ID
 * @param query - Filters and page size
 * @returns Entries, newest first (oldest first when `after` is given)
 */
export function getAuditLogEntries(
  db: Database,
  guildId: string,
  query: AuditLogQuery
): AuditLogEntryObject[] {
  const conditions = ['guild_id = ?']
  const values: (string | number)[] = [guildId]
  const filters: [string, string | number | undefined][] = [
    ['user_id = ?', query.userId],
    ['target_id = ?', query.targetId],
    ['action_type = ?', query.actionType],
    ['CAST(id AS INTEGER) < CAST(? AS INTEGER)', query.before],
    ['CAST(id AS INTEGER) > CAST(? AS INTEGER)', query.after],
  ]
  for (const [condition, value] of filters) {
    if (value === undefined) continue
    conditions.push(condition)
    values.push(value)
  }
  const ascending = query.after !== undefined && query.before === undefined
  const rows = db
    .prepare(
      `SELECT * FROM audit_log_entries WHERE ${conditions.join(' AND ')}
       ORDER BY CAST(id AS INTEGER) ${ascending ? 'ASC' : 'DESC'} LIMIT ?`
    )
    .all(...values, query.limit) as AuditLogRow[]
  return rows.map((row) => toEntry(row))
}
