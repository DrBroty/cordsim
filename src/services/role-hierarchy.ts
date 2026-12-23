/**
 * Role hierarchy service
 *
 * Answers who is above whom in a guild. Members can only kick, ban, time out
 * and rename members below them, and only manage roles below their own.
 */

import type { Database } from '../db'

/** The role properties that decide the rank */
export interface RankedRole {
  id: string
  position: number
}

/**
 * Checks whether a role is ranked above another one. Of two roles with the
 * same position the older one is higher; @everyone is always the lowest.
 * @param guildId - Guild ID (also the ID of the @everyone role)
 * @param role - The role that may be higher
 * @param other - The role to compare with
 * @returns true if `role` is strictly higher
 */
export function isRoleAbove(
  guildId: string,
  role: RankedRole,
  other: RankedRole
): boolean {
  if (role.id === other.id || role.id === guildId) return false
  if (other.id === guildId || role.position !== other.position) {
    return other.id === guildId || role.position > other.position
  }
  return BigInt(role.id) < BigInt(other.id)
}

/**
 * Finds the highest role of a member.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - Member user ID
 * @returns The highest role; @everyone for members without roles
 */
export function getHighestRole(
  db: Database,
  guildId: string,
  userId: string
): RankedRole {
  const roles = db
    .prepare(
      `SELECT r.id, r.position FROM member_roles mr
       JOIN roles r ON r.id = mr.role_id AND r.guild_id = mr.guild_id
       WHERE mr.guild_id = ? AND mr.user_id = ?`
    )
    .all(guildId, userId) as RankedRole[]
  let highest: RankedRole = { id: guildId, position: 0 }
  for (const role of roles) {
    if (isRoleAbove(guildId, role, highest)) highest = role
  }
  return highest
}

/**
 * Checks whether a user owns a guild.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @returns true if the user is the owner
 */
export function isGuildOwner(
  db: Database,
  guildId: string,
  userId: string
): boolean {
  return (
    db
      .prepare('SELECT 1 FROM guilds WHERE id = ? AND owner_id = ?')
      .get(guildId, userId) !== undefined
  )
}

/**
 * Checks whether a user is a member of a guild.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @returns true if the user has a member row
 */
function isMember(db: Database, guildId: string, userId: string): boolean {
  return (
    db
      .prepare('SELECT 1 FROM guild_members WHERE guild_id = ? AND user_id = ?')
      .get(guildId, userId) !== undefined
  )
}

/**
 * Checks whether a user is not bound by the role hierarchy: the owner, and a
 * bot whose guild was seeded without a member row for it.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @returns true if the user stands above all roles
 */
export function isAboveAllRoles(
  db: Database,
  guildId: string,
  userId: string
): boolean {
  return isGuildOwner(db, guildId, userId) || !isMember(db, guildId, userId)
}

/**
 * Checks whether a user may manage a role: it has to be below the user's own
 * highest role.
 * @param db - Database
 * @param guildId - Guild ID
 * @param actorId - ID of the acting user
 * @param role - The role to manage
 * @returns true if the role is below the actor
 */
export function isRoleBelowMember(
  db: Database,
  guildId: string,
  actorId: string,
  role: RankedRole
): boolean {
  return (
    isAboveAllRoles(db, guildId, actorId) ||
    isRoleAbove(guildId, getHighestRole(db, guildId, actorId), role)
  )
}

/**
 * Checks whether a user is above a member and may kick, ban, time out or
 * rename them. Nobody is above the owner, and users who are not in the guild
 * are below everybody.
 * @param db - Database
 * @param guildId - Guild ID
 * @param actorId - ID of the acting user
 * @param targetId - ID of the targeted user
 * @returns true if the actor is above the target
 */
export function isAboveMember(
  db: Database,
  guildId: string,
  actorId: string,
  targetId: string
): boolean {
  if (isGuildOwner(db, guildId, targetId)) return false
  const isInGuild = isMember(db, guildId, targetId)
  return (
    !isInGuild ||
    isRoleBelowMember(
      db,
      guildId,
      actorId,
      getHighestRole(db, guildId, targetId)
    )
  )
}
