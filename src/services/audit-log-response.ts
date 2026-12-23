/**
 * Guild audit log response service
 *
 * Builds the answer of `GET /guilds/{guild.id}/audit-logs`: the entries and
 * the entities they refer to.
 * @see https://docs.discord.com/developers/resources/audit-log#get-guild-audit-log
 */

import type { Database } from '../db'
import {
  getCommand,
  type ApplicationCommandObject,
} from './application-commands'
import {
  getAuditLogEntries,
  type AuditLogEntryObject,
  type AuditLogQuery,
} from './audit-log'
import {
  getAutoModerationRule,
  type AutoModerationRuleObject,
} from './auto-moderation'
import { getGuildScheduledEvent } from './guild-advanced'
import { getThread, type ThreadObject } from './threads'
import { getUser, type UserObject } from './users'
import { getWebhook, type WebhookObject } from './webhooks'

/** Audit log of a guild as returned by the API */
export interface AuditLogObject {
  application_commands: ApplicationCommandObject[]
  audit_log_entries: AuditLogEntryObject[]
  auto_moderation_rules: AutoModerationRuleObject[]
  guild_scheduled_events: Record<string, unknown>[]
  integrations: never[]
  threads: ThreadObject[]
  users: UserObject[]
  webhooks: WebhookObject[]
}

/**
 * Reads a guild's audit log including the entities its entries refer to.
 * @param db - Database
 * @param guildId - Guild ID
 * @param query - Filters and page size
 * @returns The audit log
 */
export function getAuditLog(
  db: Database,
  guildId: string,
  query: AuditLogQuery
): AuditLogObject {
  const entries = getAuditLogEntries(db, guildId, query)
  const targetIds = [...new Set(entries.map((entry) => entry.target_id))]
  /**
   * Looks up the entries' targets among one kind of entity.
   * @param ids - IDs to look up
   * @param lookup - Lookup function, returning null for other entities
   * @returns The entities found
   */
  const findAll = <T>(
    ids: readonly (string | null)[],
    lookup: (id: string) => T | null
  ): T[] => ids.flatMap((id) => (id === null ? [] : (lookup(id) ?? [])))

  return {
    application_commands: entries.flatMap(({ options, target_id: id }) => {
      const applicationId = options?.application_id
      return applicationId === undefined || id === null
        ? []
        : (getCommand(db, applicationId, guildId, id) ??
            getCommand(db, applicationId, null, id) ??
            [])
    }),
    audit_log_entries: entries,
    auto_moderation_rules: findAll(targetIds, (id) =>
      getAutoModerationRule(db, guildId, id)
    ),
    guild_scheduled_events: findAll(targetIds, (id) =>
      getGuildScheduledEvent(db, guildId, id)
    ),
    integrations: [],
    threads: findAll(targetIds, (id) => getThread(db, id)),
    users: findAll(
      [...new Set([...entries.map((entry) => entry.user_id), ...targetIds])],
      (id) => getUser(db, id)
    ),
    webhooks: findAll(targetIds, (id) => getWebhook(db, id)),
  }
}
