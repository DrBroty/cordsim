/**
 * Permission rules for members, roles, bans and voice states
 *
 * @see https://docs.discord.com/developers/topics/permissions#permission-hierarchy
 */

import { DiscordApiError, DiscordErrorCode } from '../errors'
import { getGuildMember } from '../services/guild-members'
import { getRole } from '../services/guild-roles'
import { getEffectiveGuildPermissions } from '../services/guild-access'
import {
  getHighestRole,
  isAboveAllRoles,
  isAboveMember,
  isRoleBelowMember,
} from '../services/role-hierarchy'
import { ALL_PERMISSIONS, readMemberRoleIds } from '../services/permissions'
import { getGuildVoiceState } from '../services/voice-states'
import {
  isJsonObject,
  missingPermissions,
  parseBits,
  type GuildAccess,
  type JsonObject,
  type PermissionContext,
} from './context'
import { guildPermission } from './guild-rules'
import type { PermissionRules } from './rule'

const GUILD = '/guilds/:guildId'

/**
 * Requires that the acting user is above the member in the path.
 * @param context - The request
 */
function requireAboveTarget(context: PermissionContext): void {
  const { guildId, userId } = context.params
  if (!isAboveMember(context.db, guildId, context.userId, userId)) {
    throw missingPermissions()
  }
}

/**
 * Requires that the acting user may give a role to members or take it away:
 * the role has to be below the user's own and not managed by an integration.
 * @param context - The request
 * @param roleId - Role ID; unknown roles and @everyone are left to the route
 */
function requireAssignableRole(
  context: PermissionContext,
  roleId: string
): void {
  const { guildId } = context.params
  const role = getRole(context.db, guildId, roleId)
  if (!role || roleId === guildId) return
  if (
    role.managed ||
    !isRoleBelowMember(context.db, guildId, context.userId, role)
  ) {
    throw missingPermissions()
  }
}

/**
 * Requires that the target of a voice change is connected.
 * @param context - The request
 */
function requireConnectedTarget(context: PermissionContext): void {
  const { guildId, userId } = context.params
  if (!getGuildVoiceState(context.db, guildId, userId)?.channel_id) {
    throw new DiscordApiError(400, DiscordErrorCode.NOT_CONNECTED_TO_VOICE)
  }
}

/**
 * Checks the voice fields of a member update. Members can only be moved to
 * channels the acting user can connect to.
 * @param context - The request
 * @param guild - The user's guild-level permissions
 * @param body - Request body
 */
function checkVoiceFields(
  context: PermissionContext,
  guild: GuildAccess,
  body: JsonObject
): void {
  if (body.mute != null) guild.require('MuteMembers')
  if (body.deaf != null) guild.require('DeafenMembers')
  if (body.channel_id !== undefined) guild.require('MoveMembers')
  if (typeof body.channel_id === 'string') {
    context.inChannel(body.channel_id).require('Connect')
  }
  const isVoiceChange =
    body.mute != null || body.deaf != null || body.channel_id !== undefined
  if (isVoiceChange) requireConnectedTarget(context)
}

/**
 * Checks an update of a member. Every field needs its own permission.
 * @param context - The request
 */
async function checkMemberUpdate(context: PermissionContext): Promise<void> {
  const { db, params } = context
  const guild = context.inGuild()
  const body = await context.body()
  if (body.nick !== undefined) guild.require('ManageNicknames')
  if (body.roles != null) guild.require('ManageRoles')
  if (body.communication_disabled_until !== undefined) {
    guild.require('ModerateMembers')
  }
  if (
    body.flags != null &&
    !guild.has('ManageGuild') &&
    !guild.has('ManageRoles')
  ) {
    guild.require('ModerateMembers', 'KickMembers', 'BanMembers')
  }
  if (!getGuildMember(db, params.guildId, params.userId)) return

  const isRankRelevant =
    body.nick !== undefined || body.communication_disabled_until !== undefined
  if (isRankRelevant) requireAboveTarget(context)
  if (
    body.communication_disabled_until !== undefined &&
    getEffectiveGuildPermissions(db, params.guildId, params.userId) ===
      ALL_PERMISSIONS
  ) {
    throw missingPermissions()
  }
  if (Array.isArray(body.roles)) {
    const before = new Set(readMemberRoleIds(db, params.guildId, params.userId))
    const after = new Set(body.roles.map(String))
    for (const roleId of after) {
      if (!before.has(roleId)) requireAssignableRole(context, roleId)
    }
    for (const roleId of before) {
      if (!after.has(roleId)) requireAssignableRole(context, roleId)
    }
  }
  checkVoiceFields(context, guild, body)
}

/**
 * Checks adding a user to the guild with an OAuth2 token.
 * @param context - The request
 */
async function checkMemberAdd(context: PermissionContext): Promise<void> {
  const guild = context.inGuild()
  guild.require('CreateInstantInvite')
  const body = await context.body()
  if (body.nick != null) guild.require('ManageNicknames')
  if (body.mute != null) guild.require('MuteMembers')
  if (body.deaf != null) guild.require('DeafenMembers')
  if (!Array.isArray(body.roles)) return
  guild.require('ManageRoles')
  for (const roleId of body.roles) {
    requireAssignableRole(context, String(roleId))
  }
}

/**
 * Checks adding a role to a member or removing it.
 * @param context - The request
 */
function checkMemberRole(context: PermissionContext): void {
  context.inGuild().require('ManageRoles')
  requireAssignableRole(context, context.params.roleId)
}

/**
 * Checks the creation of a role: it can only get permissions the acting user
 * holds.
 * @param context - The request
 */
async function checkRoleCreate(context: PermissionContext): Promise<void> {
  const guild = context.inGuild()
  guild.require('ManageRoles')
  const { permissions } = await context.body()
  if ((parseBits(permissions) & ~guild.permissions) !== 0n) {
    throw missingPermissions()
  }
}

/**
 * Checks a change or deletion of a role. Permissions that are added have to be
 * held by the acting user.
 * @param context - The request
 */
async function checkRoleChange(context: PermissionContext): Promise<void> {
  const { db, params, userId } = context
  const guild = context.inGuild()
  guild.require('ManageRoles')
  const role = getRole(db, params.guildId, params.roleId)
  if (!role) return
  if (!isRoleBelowMember(db, params.guildId, userId, role)) {
    throw missingPermissions()
  }
  const { permissions } = await context.body()
  const added = parseBits(permissions) & ~BigInt(role.permissions)
  if ((added & ~guild.permissions) !== 0n) throw missingPermissions()
}

/**
 * Checks the deletion of a role. Managed roles belong to their integration.
 * @param context - The request
 */
async function checkRoleDelete(context: PermissionContext): Promise<void> {
  await checkRoleChange(context)
  const { guildId, roleId } = context.params
  if (getRole(context.db, guildId, roleId)?.managed) {
    throw new DiscordApiError(400, DiscordErrorCode.INVALID_ROLE)
  }
}

/**
 * Checks moving roles: both the current and the new position have to be below
 * the acting user's highest role.
 * @param context - The request
 */
async function checkRolePositions(context: PermissionContext): Promise<void> {
  const { db, params, userId } = context
  context.inGuild().require('ManageRoles')
  const entries = await context.json()
  if (!Array.isArray(entries) || isAboveAllRoles(db, params.guildId, userId)) {
    return
  }
  const highest = getHighestRole(db, params.guildId, userId)
  for (const entry of entries) {
    if (!isJsonObject(entry)) continue
    const { id, position } = entry
    const role = getRole(db, params.guildId, String(id))
    if (!role || position == null || position === role.position) continue
    if (
      !isRoleBelowMember(db, params.guildId, userId, role) ||
      Number(position) >= highest.position
    ) {
      throw missingPermissions()
    }
  }
}

/**
 * Checks a change of the acting user's own voice state.
 * @param context - The request
 */
async function checkOwnVoiceState(context: PermissionContext): Promise<void> {
  const guild = context.inGuild()
  const { db, userId } = context
  const channelId = getGuildVoiceState(db, guild.guildId, userId)?.channel_id
  const access = channelId ? context.inChannel(channelId) : guild
  const body = await context.body()
  if (body.suppress === false) access.require('MuteMembers')
  if (body.request_to_speak_timestamp != null) access.require('RequestToSpeak')
}

/**
 * Checks reading or changing somebody else's voice state.
 * @param context - The request
 * @param needsMute - Whether the state is changed
 */
function checkVoiceState(context: PermissionContext, needsMute: boolean): void {
  const guild = context.inGuild()
  const { db, params } = context
  const channelId = getGuildVoiceState(
    db,
    guild.guildId,
    params.userId
  )?.channel_id
  const access = channelId ? context.inChannel(channelId) : guild
  if (needsMute) access.require('MuteMembers')
}

/** Rules for the members, roles and bans of a guild */
export const MEMBER_RULES: PermissionRules = {
  [`PATCH ${GUILD}/members/@me`]: async (context) => {
    const guild = context.inGuild()
    const { nick } = await context.body()
    if (nick !== undefined) guild.require('ChangeNickname')
  },
  [`PUT ${GUILD}/members/:userId`]: checkMemberAdd,
  [`PATCH ${GUILD}/members/:userId`]: checkMemberUpdate,
  [`DELETE ${GUILD}/members/:userId`]: (context) => {
    context.inGuild().require('KickMembers')
    requireAboveTarget(context)
  },
  [`PUT ${GUILD}/members/:userId/roles/:roleId`]: checkMemberRole,
  [`DELETE ${GUILD}/members/:userId/roles/:roleId`]: checkMemberRole,

  [`POST ${GUILD}/roles`]: checkRoleCreate,
  [`PATCH ${GUILD}/roles`]: checkRolePositions,
  [`PATCH ${GUILD}/roles/:roleId`]: checkRoleChange,
  [`DELETE ${GUILD}/roles/:roleId`]: checkRoleDelete,

  [`GET ${GUILD}/bans`]: (context) => {
    context.inGuild().requireAny('BanMembers', 'ViewAuditLog')
  },
  [`GET ${GUILD}/bans/:userId`]: (context) => {
    context.inGuild().requireAny('BanMembers', 'ViewAuditLog')
  },
  [`PUT ${GUILD}/bans/:userId`]: (context) => {
    context.inGuild().require('BanMembers')
    requireAboveTarget(context)
  },
  [`DELETE ${GUILD}/bans/:userId`]: guildPermission('BanMembers'),
  // Members who are too high end up in the `failed_users` of the answer.
  [`POST ${GUILD}/bulk-ban`]: guildPermission('BanMembers', 'ManageGuild'),

  // The documentation names no permission for join requests; the client shows
  // them to members who may kick.
  [`GET ${GUILD}/requests`]: guildPermission('KickMembers'),
  [`PATCH ${GUILD}/requests/:requestId`]: guildPermission('KickMembers'),

  [`GET ${GUILD}/voice-states/@me`]: guildPermission(),
  [`PATCH ${GUILD}/voice-states/@me`]: checkOwnVoiceState,
  [`GET ${GUILD}/voice-states/:userId`]: (context) => {
    checkVoiceState(context, false)
  },
  [`PATCH ${GUILD}/voice-states/:userId`]: (context) => {
    checkVoiceState(context, true)
  },
}
