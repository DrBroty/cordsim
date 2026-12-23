/**
 * Permission rules for channels
 *
 * @see https://docs.discord.com/developers/resources/channel
 */

import { DiscordApiError, DiscordErrorCode } from '../errors'
import { getGuildVoiceState } from '../services/voice-states'
import {
  missingPermissions,
  type ChannelAccess,
  type JsonObject,
  type PermissionContext,
} from './context'
import { requireOverwriteChange } from './overwrites'
import type { PermissionRules } from './rule'

/** Thread settings its creator may change without MANAGE_THREADS */
const CREATOR_THREAD_FIELDS = new Set([
  'name',
  'archived',
  'auto_archive_duration',
  'applied_tags',
])

/**
 * Checks an update of a thread. Unarchiving an unlocked thread only takes the
 * permission to write in it.
 * @param context - The request
 * @param thread - The thread
 * @param body - Request body
 */
function checkThreadUpdate(
  context: PermissionContext,
  thread: ChannelAccess,
  body: JsonObject
): void {
  if (body.archived !== false) thread.requireNotArchived()
  if (thread.has('ManageThreads')) return

  const fields = Object.keys(body)
  const isOnlyUnarchived =
    body.archived === false && fields.length === 1 && !thread.isLocked
  const isOwnThread =
    thread.ownerId === context.userId &&
    !thread.isLocked &&
    fields.every((field) => CREATOR_THREAD_FIELDS.has(field))
  if (!isOwnThread && !isOnlyUnarchived) throw missingPermissions()
  if (isOnlyUnarchived) thread.require('SendMessagesInThreads')
}

/**
 * Checks an update of a channel or thread.
 * @param context - The request
 */
async function checkChannelUpdate(context: PermissionContext): Promise<void> {
  const channel = context.inChannel()
  const body = await context.body()
  if (channel.isThread) {
    checkThreadUpdate(context, channel, body)
    return
  }
  channel.require('ManageChannels')
  if (Array.isArray(body.permission_overwrites)) {
    requireOverwriteChange(
      context.db,
      context.userId,
      channel,
      body.permission_overwrites
    )
  }
  if (typeof body.parent_id === 'string' && body.parent_id !== channel.parentId)
    context.inChannel(body.parent_id).require('ManageChannels')
}

/**
 * Checks the creation or change of a single overwrite.
 * @param context - The request
 */
async function checkOverwriteUpdate(context: PermissionContext): Promise<void> {
  const { allow, deny } = await context.body()
  requireOverwriteChange(
    context.db,
    context.userId,
    context.inChannel(),
    [{ id: context.params.overwriteId, allow, deny }],
    true
  )
}

/**
 * Checks a change of a voice channel's status. Users who are not connected to
 * the channel also need MANAGE_CHANNELS.
 * @param context - The request
 */
function checkVoiceStatus(context: PermissionContext): void {
  const channel = context.inChannel()
  channel.require('SetVoiceChannelStatus')
  if (channel.guildId === null) return
  const state = getGuildVoiceState(context.db, channel.guildId, context.userId)
  if (state?.channel_id !== channel.id) channel.require('ManageChannels')
}

/**
 * Checks whether a soundboard sound may be played.
 * @param context - The request
 */
async function checkSoundboardSound(context: PermissionContext): Promise<void> {
  const channel = context.inChannel()
  channel.require('Speak', 'UseSoundboard')
  if (channel.guildId === null) return
  const { source_guild_id: sourceGuildId } = await context.body()
  if (typeof sourceGuildId === 'string' && sourceGuildId !== channel.guildId) {
    channel.require('UseExternalSounds')
  }
  const state = getGuildVoiceState(context.db, channel.guildId, context.userId)
  if (state && (state.mute || state.deaf || state.suppress)) {
    throw new DiscordApiError(400, DiscordErrorCode.CANNOT_SEND_VOICE_EFFECT)
  }
}

/** Rules for the endpoints of a channel itself */
export const CHANNEL_RULES: PermissionRules = {
  'GET /channels/:channelId': (context) => context.inChannel(undefined, false),
  'PATCH /channels/:channelId': checkChannelUpdate,
  'DELETE /channels/:channelId': (context) => {
    const channel = context.inChannel()
    channel.require(channel.isThread ? 'ManageThreads' : 'ManageChannels')
  },
  'POST /channels/:channelId/followers': async (context) => {
    context.inChannel()
    const { webhook_channel_id: targetId } = await context.body()
    if (typeof targetId !== 'string') return
    context.inChannel(targetId).require('ManageWebhooks')
  },
  'GET /channels/:channelId/invites': (context) => {
    context.inChannel().require('ManageChannels')
  },
  'POST /channels/:channelId/invites': (context) => {
    context.inChannel().require('CreateInstantInvite')
  },
  'PUT /channels/:channelId/permissions/:overwriteId': checkOverwriteUpdate,
  'DELETE /channels/:channelId/permissions/:overwriteId': (context) => {
    context.inChannel().require('ManageRoles')
  },
  'POST /channels/:channelId/typing': (context) => {
    const channel = context.inChannel()
    channel.require(channel.sendPermission)
  },
  'PUT /channels/:channelId/voice-status': checkVoiceStatus,
  'GET /channels/:channelId/webhooks': (context) => {
    context.inChannel().require('ManageWebhooks')
  },
  'POST /channels/:channelId/webhooks': (context) => {
    context.inChannel().require('ManageWebhooks')
  },
  'POST /channels/:channelId/send-soundboard-sound': checkSoundboardSound,
}
