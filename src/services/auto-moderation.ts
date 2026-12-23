/**
 * Auto Moderation rule service
 *
 * Provides CRUD operations for a guild's Auto Moderation rules. The rules are
 * applied to user content in `auto-moderation-engine.ts`.
 * @see https://docs.discord.com/developers/resources/auto-moderation
 */

import {
  AuditLogEvent,
  // Used for compile-time type drift detection.
  type APIAutoModerationRule,
} from 'discord-api-types/v10'
import type { Database } from '../db'
import { emitDispatch } from '../gateway/bus'
import { generateSnowflake } from '../snowflake'
import { diffChanges, recordAuditLog } from './audit-log'

/** Data deciding what content triggers a rule */
export interface AutoModerationTriggerMetadata {
  keyword_filter?: string[]
  regex_patterns?: string[]
  presets?: number[]
  allow_list?: string[]
  mention_total_limit?: number
  mention_raid_protection_enabled?: boolean
}

/** What happens when a rule is triggered */
export interface AutoModerationAction {
  type: number
  metadata?: {
    channel_id?: string
    duration_seconds?: number
    custom_message?: string | null
  }
}

/** What a rule checks (`event_type`) */
export const AUTO_MODERATION_EVENT = {
  MESSAGE_SEND: 1,
  MEMBER_UPDATE: 2,
} as const

/** What a triggered rule does (`actions[].type`) */
export const AUTO_MODERATION_ACTION = {
  BLOCK_MESSAGE: 1,
  SEND_ALERT_MESSAGE: 2,
  TIMEOUT: 3,
  BLOCK_MEMBER_INTERACTION: 4,
} as const

/** Auto Moderation rule object for API responses */
export interface AutoModerationRuleObject {
  id: string
  guild_id: string
  creator_id: string
  name: string
  event_type: number
  trigger_type: number
  trigger_metadata: AutoModerationTriggerMetadata
  actions: AutoModerationAction[]
  enabled: boolean
  exempt_roles: string[]
  exempt_channels: string[]
}

/**
 * Compile-time guard: fails to compile when discord-api-types renames or
 * retypes the plain fields of an Auto Moderation rule.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _AutoModerationRuleCompatGuard =
  Pick<
    APIAutoModerationRule,
    | 'id'
    | 'guild_id'
    | 'creator_id'
    | 'name'
    | 'enabled'
    | 'exempt_roles'
    | 'exempt_channels'
  > extends Pick<
    AutoModerationRuleObject,
    | 'id'
    | 'guild_id'
    | 'creator_id'
    | 'name'
    | 'enabled'
    | 'exempt_roles'
    | 'exempt_channels'
  >
    ? true
    : never

/** Fields accepted when creating or changing a rule */
export interface AutoModerationRulePayload {
  name?: string
  event_type?: number
  trigger_type?: number
  trigger_metadata?: AutoModerationTriggerMetadata
  actions?: AutoModerationAction[]
  enabled?: boolean
  exempt_roles?: string[]
  exempt_channels?: string[]
}

/** Database row of a rule */
interface AutoModerationRow {
  id: string
  guild_id: string
  creator_id: string
  name: string
  event_type: number
  trigger_type: number
  trigger_metadata: string
  actions: string
  enabled: number
  exempt_roles: string
  exempt_channels: string
}

/** Rule properties reported in the audit log */
const AUDITED_RULE_KEYS = [
  'name',
  'event_type',
  'trigger_type',
  'trigger_metadata',
  'actions',
  'enabled',
  'exempt_roles',
  'exempt_channels',
]

/** Kinds of rules, by what triggers them */
export const AUTO_MODERATION_TRIGGER = {
  KEYWORD: 1,
  SPAM: 3,
  KEYWORD_PRESET: 4,
  MENTION_SPAM: 5,
  MEMBER_PROFILE: 6,
} as const

/**
 * Fills in the metadata fields Discord always returns for a kind of rule.
 * @param triggerType - Kind of rule
 * @param metadata - Metadata as given by the client
 * @returns The complete metadata
 */
function completeMetadata(
  triggerType: number,
  metadata: AutoModerationTriggerMetadata
): AutoModerationTriggerMetadata {
  switch (triggerType) {
    case AUTO_MODERATION_TRIGGER.KEYWORD:
    case AUTO_MODERATION_TRIGGER.MEMBER_PROFILE: {
      return {
        keyword_filter: metadata.keyword_filter ?? [],
        regex_patterns: metadata.regex_patterns ?? [],
        allow_list: metadata.allow_list ?? [],
      }
    }
    case AUTO_MODERATION_TRIGGER.KEYWORD_PRESET: {
      return {
        allow_list: metadata.allow_list ?? [],
        presets: metadata.presets ?? [],
      }
    }
    case AUTO_MODERATION_TRIGGER.MENTION_SPAM: {
      return {
        mention_total_limit: metadata.mention_total_limit ?? 0,
        mention_raid_protection_enabled:
          metadata.mention_raid_protection_enabled ?? false,
      }
    }
    default: {
      return {}
    }
  }
}

/**
 * Converts a database row into a rule object.
 * @param row - Database row
 * @returns The rule
 */
function toRuleObject(row: AutoModerationRow): AutoModerationRuleObject {
  return {
    id: row.id,
    guild_id: row.guild_id,
    creator_id: row.creator_id,
    name: row.name,
    event_type: row.event_type,
    trigger_type: row.trigger_type,
    trigger_metadata: completeMetadata(
      row.trigger_type,
      JSON.parse(row.trigger_metadata) as AutoModerationTriggerMetadata
    ),
    actions: JSON.parse(row.actions) as AutoModerationAction[],
    enabled: row.enabled === 1,
    exempt_roles: JSON.parse(row.exempt_roles) as string[],
    exempt_channels: JSON.parse(row.exempt_channels) as string[],
  }
}

/**
 * Announces a created, changed or deleted rule and logs it.
 * @param db - Database
 * @param before - Rule before the change, or null when it was created
 * @param after - Rule after the change, or null when it was deleted
 */
function announceRuleChange(
  db: Database,
  before: AutoModerationRuleObject | null,
  after: AutoModerationRuleObject | null
): void {
  const rule = after ?? before
  if (!rule) return
  const [event, actionType] = before
    ? after
      ? ([
          'AUTO_MODERATION_RULE_UPDATE',
          AuditLogEvent.AutoModerationRuleUpdate,
        ] as const)
      : ([
          'AUTO_MODERATION_RULE_DELETE',
          AuditLogEvent.AutoModerationRuleDelete,
        ] as const)
    : ([
        'AUTO_MODERATION_RULE_CREATE',
        AuditLogEvent.AutoModerationRuleCreate,
      ] as const)
  emitDispatch({ event, guildId: rule.guild_id, data: { ...rule } })
  recordAuditLog(db, {
    guildId: rule.guild_id,
    actionType,
    targetId: rule.id,
    changes: diffChanges(AUDITED_RULE_KEYS, before, after),
  })
}

/**
 * Gets a rule.
 * @param db - Database
 * @param guildId - Guild ID
 * @param ruleId - Rule ID
 * @returns The rule, or null if it does not exist
 */
export function getAutoModerationRule(
  db: Database,
  guildId: string,
  ruleId: string
): AutoModerationRuleObject | null {
  const row = db
    .prepare(
      'SELECT * FROM auto_moderation_rules WHERE guild_id = ? AND id = ?'
    )
    .get(guildId, ruleId) as AutoModerationRow | undefined
  return row ? toRuleObject(row) : null
}

/**
 * Creates a rule.
 * @param db - Database
 * @param guildId - Guild ID
 * @param creatorId - ID of the creating user
 * @param payload - Rule properties
 * @returns The created rule
 */
export function createAutoModerationRule(
  db: Database,
  guildId: string,
  creatorId: string,
  payload: AutoModerationRulePayload
): AutoModerationRuleObject {
  const id = generateSnowflake()
  db.prepare(
    `INSERT INTO auto_moderation_rules
       (id, guild_id, creator_id, name, event_type, trigger_type,
        trigger_metadata, actions, enabled, exempt_roles, exempt_channels)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    guildId,
    creatorId,
    payload.name ?? 'New rule',
    payload.event_type ?? 1,
    payload.trigger_type ?? 1,
    JSON.stringify(payload.trigger_metadata ?? {}),
    JSON.stringify(payload.actions ?? []),
    // Discord creates rules disabled unless told otherwise.
    payload.enabled === true ? 1 : 0,
    JSON.stringify(payload.exempt_roles ?? []),
    JSON.stringify(payload.exempt_channels ?? [])
  )
  const rule = getAutoModerationRule(db, guildId, id)
  if (!rule) throw new Error('created Auto Moderation rule is missing')
  announceRuleChange(db, null, rule)
  return rule
}

/**
 * Lists a guild's rules.
 * @param db - Database
 * @param guildId - Guild ID
 * @returns The rules, oldest first
 */
export function listAutoModerationRules(
  db: Database,
  guildId: string
): AutoModerationRuleObject[] {
  const rows = db
    .prepare(
      'SELECT * FROM auto_moderation_rules WHERE guild_id = ? ORDER BY id'
    )
    .all(guildId) as AutoModerationRow[]
  return rows.map((row) => toRuleObject(row))
}

/**
 * Changes a rule. Its trigger type is fixed.
 * @param db - Database
 * @param guildId - Guild ID
 * @param ruleId - Rule ID
 * @param payload - Properties to change
 * @returns The changed rule, or null if it does not exist
 */
export function updateAutoModerationRule(
  db: Database,
  guildId: string,
  ruleId: string,
  payload: AutoModerationRulePayload
): AutoModerationRuleObject | null {
  const before = getAutoModerationRule(db, guildId, ruleId)
  if (!before) return null
  db.prepare(
    `UPDATE auto_moderation_rules SET
       name = ?, event_type = ?, trigger_metadata = ?, actions = ?,
       enabled = ?, exempt_roles = ?, exempt_channels = ?,
       updated_at = datetime('now')
     WHERE guild_id = ? AND id = ?`
  ).run(
    payload.name ?? before.name,
    payload.event_type ?? before.event_type,
    JSON.stringify(payload.trigger_metadata ?? before.trigger_metadata),
    JSON.stringify(payload.actions ?? before.actions),
    (payload.enabled ?? before.enabled) ? 1 : 0,
    JSON.stringify(payload.exempt_roles ?? before.exempt_roles),
    JSON.stringify(payload.exempt_channels ?? before.exempt_channels),
    guildId,
    ruleId
  )
  const after = getAutoModerationRule(db, guildId, ruleId)
  announceRuleChange(db, before, after)
  return after
}

/**
 * Deletes a rule.
 * @param db - Database
 * @param guildId - Guild ID
 * @param ruleId - Rule ID
 * @returns true if the rule existed
 */
export function deleteAutoModerationRule(
  db: Database,
  guildId: string,
  ruleId: string
): boolean {
  const rule = getAutoModerationRule(db, guildId, ruleId)
  if (!rule) return false
  db.prepare(
    'DELETE FROM auto_moderation_rules WHERE guild_id = ? AND id = ?'
  ).run(guildId, ruleId)
  announceRuleChange(db, rule, null)
  return true
}
