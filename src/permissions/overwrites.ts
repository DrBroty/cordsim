/**
 * Permission overwrite checks
 *
 * Decides which bits of a channel's overwrites the acting user may change.
 */

import { PermissionFlagsBits } from 'discord-api-types/v10'
import type { Database } from '../db'
import { getChannelOverwrites } from '../services/channels'
import {
  getEffectiveChannelPermissions,
  getEffectiveGuildPermissions,
} from '../services/guild-access'
import { readMemberRoleIds } from '../services/permissions'
import {
  isJsonObject,
  missingPermissions,
  parseBits,
  type ChannelAccess,
} from './context'

/** The parts of an overwrite that matter for the checks */
interface Overwrite {
  id: string
  allow: bigint
  deny: bigint
}

/**
 * Reads the overwrites of a request that is not validated yet.
 * @param value - The `permission_overwrites` field
 * @returns The overwrites
 */
function parseOverwrites(value: unknown): Overwrite[] {
  if (!Array.isArray(value)) return []
  return value.filter(isJsonObject).map(({ id, allow, deny }) => ({
    id: String(id),
    allow: parseBits(allow),
    deny: parseBits(deny),
  }))
}

/**
 * Collects the permission bits two sets of overwrites differ in.
 * @param before - Current overwrites
 * @param after - New overwrites
 * @returns Bitfield of everything that changes
 */
function changedBits(
  before: readonly Overwrite[],
  after: readonly Overwrite[]
): bigint {
  const none = { allow: 0n, deny: 0n }
  const ids = new Set([...before, ...after].map(({ id }) => id))
  let changed = 0n
  for (const id of ids) {
    const old = before.find((overwrite) => overwrite.id === id) ?? none
    const next = after.find((overwrite) => overwrite.id === id) ?? none
    changed |= (old.allow ^ next.allow) | (old.deny ^ next.deny)
  }
  return changed
}

/**
 * Checks whether an overwrite of the channel itself grants the user the
 * MANAGE_ROLES permission. Such users may change every bit.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - Acting user
 * @param overwrites - Overwrites of the channel
 * @returns true if one of the user's overwrites allows it
 */
function hasManageRolesOverwrite(
  db: Database,
  guildId: string,
  userId: string,
  overwrites: readonly Overwrite[]
): boolean {
  const ownIds = new Set([
    guildId,
    userId,
    ...readMemberRoleIds(db, guildId, userId),
  ])
  return overwrites.some(
    ({ id, allow }) =>
      ownIds.has(id) && (allow & PermissionFlagsBits.ManageRoles) !== 0n
  )
}

/**
 * Requires that the acting user may change overwrites of a channel: only
 * permissions held in the guild or in the parent category can be allowed or
 * denied, unless the channel itself lets the user manage permissions.
 * @param db - Database
 * @param userId - Acting user
 * @param channel - The channel
 * @param after - New overwrites; the ones left out are not touched when
 * `isPartial` is set and removed otherwise
 * @param isPartial - Whether `after` only holds the overwrites that change
 */
export function requireOverwriteChange(
  db: Database,
  userId: string,
  channel: ChannelAccess,
  after: unknown,
  isPartial = false
): void {
  channel.require('ManageRoles')
  if (channel.guildId === null || channel.isAdministrator) return
  const current = parseOverwrites(getChannelOverwrites(db, channel.id))
  if (hasManageRolesOverwrite(db, channel.guildId, userId, current)) return

  const next = parseOverwrites(after)
  const nextIds = new Set(next.map(({ id }) => id))
  const before = isPartial
    ? current.filter(({ id }) => nextIds.has(id))
    : current
  const held =
    getEffectiveGuildPermissions(db, channel.guildId, userId) |
    (channel.parentId === null
      ? 0n
      : getEffectiveChannelPermissions(
          db,
          channel.guildId,
          channel.parentId,
          userId
        ))
  if ((changedBits(before, next) & ~held) !== 0n) throw missingPermissions()
}

/**
 * Collects all permission bits a list of new overwrites allows or denies.
 * @param overwrites - The `permission_overwrites` field of a request
 * @returns Bitfield of everything that is set
 */
export function usedOverwriteBits(overwrites: unknown): bigint {
  return changedBits([], parseOverwrites(overwrites))
}
