/**
 * Permission rules for guild settings, channels, emojis and events
 *
 * @see https://docs.discord.com/developers/resources/guild
 */

import { PermissionFlagsBits } from 'discord-api-types/v10'
import { DiscordApiError, DiscordErrorCode } from '../errors'
import { isGuildOwner } from '../services/role-hierarchy'
import {
  isJsonObject,
  missingAccess,
  missingPermissions,
  type Access,
  type PermissionContext,
  type PermissionName,
} from './context'
import { usedOverwriteBits } from './overwrites'
import type { PermissionCheck, PermissionRules } from './rule'

const GUILD = '/guilds/:guildId'
const EVENT = `${GUILD}/scheduled-events/:eventId`
const TIMEOUT_ACTION = 3

/** Entity types of scheduled events */
const EventEntity = { STAGE: 1, VOICE: 2 } as const

/** Permissions a stage moderator needs */
export const STAGE_MODERATOR: readonly PermissionName[] = [
  'ManageChannels',
  'MuteMembers',
  'MoveMembers',
]

/**
 * Creates a check for guild-level permissions.
 * @param names - Required permissions
 * @returns The check
 */
export function guildPermission(...names: PermissionName[]): PermissionCheck {
  return (context) => {
    context.inGuild().require(...names)
  }
}

/**
 * Requires the acting user to own the guild.
 * @param context - The request
 */
function requireOwner(context: PermissionContext): void {
  const { guildId } = context.inGuild()
  if (!isGuildOwner(context.db, guildId, context.userId)) {
    throw missingPermissions()
  }
}

/**
 * Checks an update of the guild settings. Only the owner can transfer the
 * ownership.
 * @param context - The request
 */
async function checkGuildUpdate(context: PermissionContext): Promise<void> {
  context.inGuild().require('ManageGuild')
  const body = await context.body()
  if (body.owner_id !== undefined) requireOwner(context)
}

/**
 * Checks the creation of a channel. Overwrites can only contain permissions
 * the user holds, and MANAGE_ROLES is reserved for administrators.
 * @param context - The request
 */
async function checkChannelCreate(context: PermissionContext): Promise<void> {
  const guild = context.inGuild()
  const body = await context.body()
  const access: Access =
    typeof body.parent_id === 'string'
      ? context.inChannel(body.parent_id)
      : guild
  access.require('ManageChannels')
  if (guild.isAdministrator) return
  const bits = usedOverwriteBits(body.permission_overwrites)
  if (
    (bits & ~guild.permissions) !== 0n ||
    (bits & PermissionFlagsBits.ManageRoles) !== 0n
  ) {
    throw missingPermissions()
  }
}

/**
 * Checks moving channels. Every entry is checked by what it changes.
 * @param context - The request
 */
async function checkChannelPositions(
  context: PermissionContext
): Promise<void> {
  const guild = context.inGuild()
  const entries = await context.json()
  if (!Array.isArray(entries)) return
  for (const entry of entries) {
    if (!isJsonObject(entry)) continue
    const row = context.db
      .prepare('SELECT parent_id FROM channels WHERE id = ? AND guild_id = ?')
      .get(String(entry.id), guild.guildId) as
      { parent_id: string | null } | undefined
    if (!row) continue
    const parentId = entry.parent_id
    if (parentId === undefined || parentId === row.parent_id) {
      if (guild.has('ManageChannels')) continue
      const isAllowed =
        row.parent_id !== null &&
        context.inChannel(row.parent_id).has('ManageChannels')
      if (!isAllowed) throw missingPermissions()
      continue
    }
    const target =
      typeof parentId === 'string' ? context.inChannel(parentId) : guild
    const channel = context.inChannel(String(entry.id))
    if (!channel.has('ManageChannels') || !target.has('ManageChannels')) {
      throw missingAccess()
    }
    if (entry.lock_permissions === true) channel.require('ManageRoles')
  }
}

/**
 * Checks a change of AutoMod rules. Rules that time out members take an
 * additional permission.
 * @param context - The request
 */
async function checkAutoModRule(context: PermissionContext): Promise<void> {
  const guild = context.inGuild()
  guild.require('ManageGuild')
  const { actions } = await context.body()
  const hasTimeout =
    Array.isArray(actions) &&
    actions.some(
      (action) => isJsonObject(action) && action.type === TIMEOUT_ACTION
    )
  if (hasTimeout) guild.require('ModerateMembers')
}

/**
 * Creates a check for changing an emoji, sticker or sound: whoever created it
 * may change it with either permission.
 * @param table - Table of the expression
 * @param parameter - Path parameter with its ID
 * @returns The check
 */
function changeExpression(
  table: 'emojis' | 'stickers' | 'soundboard_sounds',
  parameter: string
): PermissionCheck {
  return (context) => {
    const guild = context.inGuild()
    const row = context.db
      .prepare(`SELECT user_id FROM ${table} WHERE id = ?`)
      .get(context.params[parameter]) as { user_id: string | null } | undefined
    if (row?.user_id === context.userId) {
      guild.requireAny('CreateGuildExpressions', 'ManageGuildExpressions')
    } else {
      guild.require('ManageGuildExpressions')
    }
  }
}

/**
 * Requires what an event of the given kind takes in its channel, besides the
 * permission to manage events.
 * @param context - The request
 * @param entityType - Where the event takes place
 * @param channelId - Channel of stage and voice events
 * @returns Where the event permissions are checked
 */
function inEventLocation(
  context: PermissionContext,
  entityType: unknown,
  channelId: unknown
): Access {
  const guild = context.inGuild()
  if (typeof channelId !== 'string') return guild
  if (entityType === EventEntity.STAGE) {
    const channel = context.inChannel(channelId)
    channel.require(...STAGE_MODERATOR)
    return channel
  }
  return entityType === EventEntity.VOICE ? context.inChannel(channelId) : guild
}

/**
 * Checks a change or deletion of a scheduled event.
 * @param context - The request
 */
async function checkEventChange(context: PermissionContext): Promise<void> {
  context.inGuild()
  const event = context.db
    .prepare(
      'SELECT channel_id, creator_id, entity_type FROM scheduled_events WHERE id = ?'
    )
    .get(context.params.eventId) as
    | {
        channel_id: string | null
        creator_id: string | null
        entity_type: number
      }
    | undefined
  if (!event) return
  const body = await context.body()
  const locations = [
    inEventLocation(context, event.entity_type, event.channel_id),
    inEventLocation(
      context,
      body.entity_type ?? event.entity_type,
      body.channel_id === undefined ? event.channel_id : body.channel_id
    ),
  ]
  for (const location of locations) {
    if (event.creator_id === context.userId) {
      location.requireAny('CreateEvents', 'ManageEvents')
    } else {
      location.require('ManageEvents')
    }
  }
}

/**
 * Requires that a single scheduled event is visible.
 * @param context - The request
 */
function checkEventView(context: PermissionContext): void {
  context.inGuild()
  const event = context.db
    .prepare('SELECT channel_id FROM scheduled_events WHERE id = ?')
    .get(context.params.eventId) as { channel_id: string | null } | undefined
  if (event?.channel_id != null) context.inChannel(event.channel_id, false)
}

const manageGuild = guildPermission('ManageGuild')
const createExpression = guildPermission('CreateGuildExpressions')
const prune = guildPermission('ManageGuild', 'KickMembers')
const changeEmoji = changeExpression('emojis', 'emojiId')
const changeSticker = changeExpression('stickers', 'stickerId')
const changeSound = changeExpression('soundboard_sounds', 'soundId')

/** Rules for everything in a guild except members, roles and bans */
export const GUILD_RULES: PermissionRules = {
  // Guilds the bot is not in look like they do not exist.
  [`GET ${GUILD}`]: (context) => {
    context.inGuild(
      undefined,
      new DiscordApiError(404, DiscordErrorCode.UNKNOWN_GUILD)
    )
  },
  [`PATCH ${GUILD}`]: checkGuildUpdate,
  [`DELETE ${GUILD}`]: requireOwner,
  // Previews of discoverable guilds are public; the route decides.
  [`GET ${GUILD}/preview`]: () => undefined,
  [`GET ${GUILD}/audit-logs`]: guildPermission('ViewAuditLog'),
  [`GET ${GUILD}/auto-moderation/rules`]: manageGuild,
  [`POST ${GUILD}/auto-moderation/rules`]: checkAutoModRule,
  [`GET ${GUILD}/auto-moderation/rules/:ruleId`]: manageGuild,
  [`PATCH ${GUILD}/auto-moderation/rules/:ruleId`]: checkAutoModRule,
  [`DELETE ${GUILD}/auto-moderation/rules/:ruleId`]: manageGuild,
  [`POST ${GUILD}/channels`]: checkChannelCreate,
  [`PATCH ${GUILD}/channels`]: checkChannelPositions,
  [`PUT ${GUILD}/incident-actions`]: manageGuild,
  [`GET ${GUILD}/integrations`]: manageGuild,
  [`DELETE ${GUILD}/integrations/:integrationId`]: manageGuild,
  [`GET ${GUILD}/invites`]: (context) => {
    context.inGuild().requireAny('ManageGuild', 'ViewAuditLog')
  },
  [`GET ${GUILD}/messages/search`]: guildPermission('ReadMessageHistory'),
  [`PUT ${GUILD}/onboarding`]: guildPermission('ManageGuild', 'ManageRoles'),
  [`GET ${GUILD}/prune`]: prune,
  [`POST ${GUILD}/prune`]: prune,
  [`GET ${GUILD}/templates`]: manageGuild,
  [`POST ${GUILD}/templates`]: manageGuild,
  [`PUT ${GUILD}/templates/:code`]: manageGuild,
  [`PATCH ${GUILD}/templates/:code`]: manageGuild,
  [`DELETE ${GUILD}/templates/:code`]: manageGuild,
  [`GET ${GUILD}/vanity-url`]: manageGuild,
  [`GET ${GUILD}/webhooks`]: guildPermission('ManageWebhooks'),
  [`PATCH ${GUILD}/welcome-screen`]: manageGuild,
  [`GET ${GUILD}/widget`]: manageGuild,
  [`PATCH ${GUILD}/widget`]: manageGuild,

  [`POST ${GUILD}/emojis`]: createExpression,
  [`PATCH ${GUILD}/emojis/:emojiId`]: changeEmoji,
  [`DELETE ${GUILD}/emojis/:emojiId`]: changeEmoji,
  [`POST ${GUILD}/stickers`]: createExpression,
  [`PATCH ${GUILD}/stickers/:stickerId`]: changeSticker,
  [`DELETE ${GUILD}/stickers/:stickerId`]: changeSticker,
  [`POST ${GUILD}/soundboard-sounds`]: createExpression,
  [`PATCH ${GUILD}/soundboard-sounds/:soundId`]: changeSound,
  [`DELETE ${GUILD}/soundboard-sounds/:soundId`]: changeSound,

  [`POST ${GUILD}/scheduled-events`]: async (context) => {
    const body = await context.body()
    inEventLocation(context, body.entity_type, body.channel_id).require(
      'CreateEvents'
    )
  },
  [`GET ${EVENT}`]: checkEventView,
  [`PATCH ${EVENT}`]: checkEventChange,
  [`DELETE ${EVENT}`]: checkEventChange,
  [`POST ${EVENT}/exceptions`]: checkEventChange,
  [`PATCH ${EVENT}/exceptions/:exceptionId`]: checkEventChange,
  [`DELETE ${EVENT}/exceptions/:exceptionId`]: checkEventChange,
}
