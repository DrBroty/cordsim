/**
 * Stage instance service
 *
 * Starts, changes and ends live stages.
 */

import {
  AuditLogEvent,
  // Used for compile-time type drift detection.
  type APIStageInstance,
} from 'discord-api-types/v10'
import type { Database } from '../db'
import { emitDispatch } from '../gateway/bus'
import { generateSnowflake } from '../snowflake'
import { diffChanges, recordAuditLog } from './audit-log'

/** Stage instance object for API responses */
export interface StageInstanceObject {
  guild_id: string
  channel_id: string
  topic: string
  privacy_level: number
  id: string
  discoverable_disabled: boolean
  guild_scheduled_event_id: string | null
}

/**
 * Compile-time guard: fails to compile when discord-api-types renames or
 * retypes the plain fields of a stage instance.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _StageInstanceCompatGuard =
  Pick<
    APIStageInstance,
    'id' | 'guild_id' | 'channel_id' | 'topic'
  > extends Pick<
    StageInstanceObject,
    'id' | 'guild_id' | 'channel_id' | 'topic'
  >
    ? true
    : never

/** Database row of a stage instance */
interface StageInstanceRow {
  id: string
  guild_id: string
  channel_id: string
  topic: string
  privacy_level: number
  discoverable_disabled: number
  guild_scheduled_event_id: string | null
}

/**
 * Converts a database row into a stage instance object.
 * @param row - Database row
 * @returns The stage instance
 */
function toObject(row: StageInstanceRow): StageInstanceObject {
  return {
    guild_id: row.guild_id,
    channel_id: row.channel_id,
    topic: row.topic,
    privacy_level: row.privacy_level,
    id: row.id,
    discoverable_disabled: row.discoverable_disabled === 1,
    guild_scheduled_event_id: row.guild_scheduled_event_id,
  }
}

/**
 * Gets the live stage of a channel.
 * @param db - Database
 * @param channelId - Stage channel ID
 * @returns The stage instance, or null when the channel is not live
 */
export function getStageInstance(
  db: Database,
  channelId: string
): StageInstanceObject | null {
  const row = db
    .prepare('SELECT * FROM stage_instances WHERE channel_id = ?')
    .get(channelId) as StageInstanceRow | undefined
  return row ? toObject(row) : null
}

/**
 * Lists the live stages of a guild.
 * @param db - Database
 * @param guildId - Guild ID
 * @returns The stage instances
 */
export function listStageInstances(
  db: Database,
  guildId: string
): StageInstanceObject[] {
  const rows = db
    .prepare('SELECT * FROM stage_instances WHERE guild_id = ? ORDER BY id')
    .all(guildId) as StageInstanceRow[]
  return rows.map((row) => toObject(row))
}

/**
 * Announces a started, changed or ended stage and logs it.
 * @param db - Database
 * @param before - Stage before the change, or null when it was started
 * @param after - Stage after the change, or null when it was ended
 */
function announceStageChange(
  db: Database,
  before: StageInstanceObject | null,
  after: StageInstanceObject | null
): void {
  const stage = after ?? before
  if (!stage) return
  const [event, actionType] = before
    ? after
      ? (['STAGE_INSTANCE_UPDATE', AuditLogEvent.StageInstanceUpdate] as const)
      : (['STAGE_INSTANCE_DELETE', AuditLogEvent.StageInstanceDelete] as const)
    : (['STAGE_INSTANCE_CREATE', AuditLogEvent.StageInstanceCreate] as const)
  emitDispatch({ event, guildId: stage.guild_id, data: { ...stage } })
  recordAuditLog(db, {
    guildId: stage.guild_id,
    actionType,
    targetId: stage.id,
    changes: diffChanges(['topic', 'privacy_level'], before, after),
    options: { channel_id: stage.channel_id },
  })
}

/** Parameters of a new stage instance */
export interface StageInstanceCreateParams {
  guildId: string
  channelId: string
  topic: string
  privacyLevel?: number
  guildScheduledEventId?: string | null
}

/**
 * Starts a stage in a channel.
 * @param db - Database
 * @param params - Stage parameters
 * @returns The created stage instance
 */
export function createStageInstance(
  db: Database,
  params: StageInstanceCreateParams
): StageInstanceObject {
  db.prepare(
    `INSERT INTO stage_instances
       (id, guild_id, channel_id, topic, privacy_level, guild_scheduled_event_id)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    generateSnowflake(),
    params.guildId,
    params.channelId,
    params.topic,
    params.privacyLevel ?? 2,
    params.guildScheduledEventId ?? null
  )
  const stage = getStageInstance(db, params.channelId)
  if (!stage) throw new Error('created stage instance is missing')
  announceStageChange(db, null, stage)
  return stage
}

/**
 * Changes the live stage of a channel.
 * @param db - Database
 * @param channelId - Stage channel ID
 * @param changes - Properties to change
 * @returns The changed stage instance, or null when the channel is not live
 */
export function updateStageInstance(
  db: Database,
  channelId: string,
  changes: { topic?: string; privacyLevel?: number }
): StageInstanceObject | null {
  const before = getStageInstance(db, channelId)
  if (!before) return null
  db.prepare(
    "UPDATE stage_instances SET topic = ?, privacy_level = ?, updated_at = datetime('now') WHERE channel_id = ?"
  ).run(
    changes.topic ?? before.topic,
    changes.privacyLevel ?? before.privacy_level,
    channelId
  )
  const after = getStageInstance(db, channelId)
  announceStageChange(db, before, after)
  return after
}

/**
 * Ends the live stage of a channel.
 * @param db - Database
 * @param channelId - Stage channel ID
 * @returns true if the channel was live
 */
export function deleteStageInstance(db: Database, channelId: string): boolean {
  const stage = getStageInstance(db, channelId)
  if (!stage) return false
  db.prepare('DELETE FROM stage_instances WHERE channel_id = ?').run(channelId)
  announceStageChange(db, stage, null)
  return true
}
