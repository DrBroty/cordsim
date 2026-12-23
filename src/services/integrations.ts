/**
 * Guild integrations service
 */

import { AuditLogEvent } from 'discord-api-types/v10'
import type { Database } from '../db'
import { emitDispatch } from '../gateway/bus'
import { recordAuditLog } from './audit-log'

/**
 * Deletes an integration of a guild.
 * @param db - Database
 * @param guildId - Guild ID
 * @param integrationId - Integration ID
 * @returns false if the guild has no such integration
 */
export function deleteGuildIntegration(
  db: Database,
  guildId: string,
  integrationId: string
): boolean {
  const deleted = db
    .prepare(
      `UPDATE guild_integrations SET deleted = 1
       WHERE guild_id = ? AND id = ? AND deleted = 0 RETURNING name`
    )
    .get(guildId, integrationId) as { name: string | null } | undefined
  if (!deleted) return false
  emitDispatch({
    event: 'GUILD_INTEGRATIONS_UPDATE',
    guildId,
    data: { guild_id: guildId },
  })
  emitDispatch({
    event: 'INTEGRATION_DELETE',
    guildId,
    data: { id: integrationId, guild_id: guildId },
  })
  recordAuditLog(db, {
    guildId,
    actionType: AuditLogEvent.IntegrationDelete,
    targetId: integrationId,
    changes: [{ key: 'name', old_value: deleted.name }],
  })
  return true
}
