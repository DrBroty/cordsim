/**
 * Permission rules for invites, webhooks, stages and guild commands
 */

import type { PermissionContext, PermissionName } from './context'
import { STAGE_MODERATOR } from './guild-rules'
import type { PermissionCheck, PermissionRules } from './rule'

const INVITE = '/invites/:code'
const TARGET_USERS = `${INVITE}/target-users`
const STAGE = '/stage-instances/:channelId'
const GUILD_COMMANDS = '/applications/:applicationId/guilds/:guildId/commands'

/** The invite properties rules look at */
interface InviteRow {
  channel_id: string
  guild_id: string | null
  inviter_id: string | null
}

/**
 * Finds the invite in the path.
 * @param context - The request
 * @returns The invite, or undefined if it does not exist
 */
function findInvite(context: PermissionContext): InviteRow | undefined {
  return context.db
    .prepare(
      'SELECT channel_id, guild_id, inviter_id FROM invites WHERE code = ?'
    )
    .get(context.params.code) as InviteRow | undefined
}

/**
 * Checks the deletion of an invite.
 * @param context - The request
 */
function checkInviteDelete(context: PermissionContext): void {
  const invite = findInvite(context)
  if (!invite?.guild_id) return
  if (context.inGuild(invite.guild_id).has('ManageGuild')) return
  context.inChannel(invite.channel_id).require('ManageChannels')
}

/**
 * Creates a check for the users an invite is limited to. The inviter always
 * has access to them.
 * @param permissions - Permissions that are sufficient for everybody else
 * @returns The check
 */
function targetUsers(...permissions: PermissionName[]): PermissionCheck {
  return (context) => {
    const invite = findInvite(context)
    if (!invite?.guild_id || invite.inviter_id === context.userId) return
    context.inGuild(invite.guild_id).requireAny(...permissions)
  }
}

/**
 * Checks a change or deletion of a webhook, and its new channel if it moves.
 * @param context - The request
 */
async function checkWebhookChange(context: PermissionContext): Promise<void> {
  const webhook = context.db
    .prepare('SELECT channel_id FROM webhooks WHERE id = ?')
    .get(context.params.webhookId) as { channel_id: string } | undefined
  if (!webhook) return
  context.inChannel(webhook.channel_id).require('ManageWebhooks')
  const { channel_id: channelId } = await context.body()
  if (typeof channelId === 'string') {
    context.inChannel(channelId).require('ManageWebhooks')
  }
}

/**
 * Requires the acting user to be a moderator of the stage in the path.
 * @param context - The request
 */
function requireStageModerator(context: PermissionContext): void {
  context.inChannel().require(...STAGE_MODERATOR)
}

/**
 * Checks the start of a stage. Notifying everybody takes an additional
 * permission.
 * @param context - The request
 */
async function checkStageCreate(context: PermissionContext): Promise<void> {
  const body = await context.body()
  if (typeof body.channel_id !== 'string') return
  const channel = context.inChannel(body.channel_id)
  channel.require(...STAGE_MODERATOR)
  if (body.send_start_notification === true) channel.require('MentionEveryone')
}

/**
 * Requires the application's bot to be in the guild of its commands.
 * @param context - The request
 */
function requireGuild(context: PermissionContext): void {
  context.inGuild()
}

const manageTargetUsers = targetUsers('ManageGuild')
const viewTargetUsers = targetUsers('ManageGuild', 'ViewAuditLog')

/** Rules for endpoints outside of guilds and channels */
export const OTHER_RULES: PermissionRules = {
  [`DELETE ${INVITE}`]: checkInviteDelete,
  [`GET ${TARGET_USERS}`]: viewTargetUsers,
  [`GET ${TARGET_USERS}/job-status`]: viewTargetUsers,
  [`PUT ${TARGET_USERS}`]: manageTargetUsers,
  [`POST ${TARGET_USERS}/bulk-add`]: manageTargetUsers,
  [`POST ${TARGET_USERS}/bulk-delete`]: manageTargetUsers,
  [`PUT ${TARGET_USERS}/:userId`]: manageTargetUsers,
  [`DELETE ${TARGET_USERS}/:userId`]: manageTargetUsers,

  // Reading a webhook is always allowed for the application that owns it. The
  // mock does not store owners, so that request is not checked.
  'PATCH /webhooks/:webhookId': checkWebhookChange,
  'DELETE /webhooks/:webhookId': checkWebhookChange,

  'POST /stage-instances': checkStageCreate,
  [`GET ${STAGE}`]: (context) => context.inChannel(undefined, false),
  [`PATCH ${STAGE}`]: requireStageModerator,
  [`DELETE ${STAGE}`]: requireStageModerator,

  [`GET ${GUILD_COMMANDS}`]: requireGuild,
  [`POST ${GUILD_COMMANDS}`]: requireGuild,
  [`PUT ${GUILD_COMMANDS}`]: requireGuild,
}
