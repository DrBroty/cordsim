/**
 * Permission rules for messages, reactions and pins
 *
 * @see https://docs.discord.com/developers/resources/message
 */

import { DiscordApiError, DiscordErrorCode } from '../errors'
import { resolveStoredEmoji } from '../services/reactions'
import type { ChannelAccess, PermissionContext } from './context'
import { EarlyAnswer, type PermissionRules } from './rule'

const CHANNEL = '/channels/:channelId'
const MESSAGE = `${CHANNEL}/messages/:messageId`

/**
 * Finds the author of the message in the path.
 * @param context - The request
 * @returns The author's user ID, or undefined if there is no such message
 */
function findAuthorId(context: PermissionContext): string | undefined {
  const row = context.db
    .prepare('SELECT author_id FROM messages WHERE id = ?')
    .get(context.params.messageId) as { author_id: string } | undefined
  return row?.author_id
}

/**
 * Checks whether the message in the path was sent by somebody else.
 * @param context - The request
 * @returns true for existing messages of other authors
 */
function isFromSomebodyElse(context: PermissionContext): boolean {
  const authorId = findAuthorId(context)
  return authorId !== undefined && authorId !== context.userId
}

/**
 * Requires the permission to manage messages.
 * @param context - The request
 */
function requireManageMessages(context: PermissionContext): void {
  context.inChannel().require('ManageMessages')
}

/**
 * Requires the permission to pin messages.
 * @param context - The request
 */
function requirePinMessages(context: PermissionContext): void {
  context.inChannel().require('PinMessages')
}

/**
 * Checks whether the acting user may write in a channel or thread.
 * @param channel - The channel
 */
function requireSend(channel: ChannelAccess): void {
  channel.require(channel.sendPermission)
  if (channel.isLocked && !channel.has('ManageThreads')) {
    throw new DiscordApiError(403, DiscordErrorCode.THREAD_LOCKED)
  }
}

/**
 * Checks whether a message may be sent with its contents.
 * @param context - The request
 */
async function checkMessageCreate(context: PermissionContext): Promise<void> {
  const channel = context.inChannel()
  requireSend(channel)
  const body = await context.body()
  if (body.tts === true) channel.require('SendTTSMessages')
  if (Array.isArray(body.embeds) && body.embeds.length > 0) {
    channel.require('EmbedLinks')
  }
  if (await context.hasFiles()) channel.require('AttachFiles')
  if (body.poll != null) channel.require('SendPolls')
  if (body.message_reference != null && !channel.has('ReadMessageHistory')) {
    throw new DiscordApiError(
      400,
      DiscordErrorCode.CANNOT_REPLY_WITHOUT_HISTORY
    )
  }
}

/**
 * Checks whether a message may be edited. The route rejects changes to other
 * users' messages, except to their `flags`.
 * @param context - The request
 */
async function checkMessageUpdate(context: PermissionContext): Promise<void> {
  const channel = context.inChannel()
  channel.requireNotArchived()
  const { flags } = await context.body()
  if (flags !== undefined && isFromSomebodyElse(context)) {
    channel.require('ManageMessages')
  }
}

/**
 * Checks whether a reaction may be added. Reacting with an emoji nobody has
 * used on the message yet takes an additional permission.
 * @param context - The request
 */
function checkReactionCreate(context: PermissionContext): void {
  const channel = context.inChannel()
  channel.require('ReadMessageHistory')
  channel.requireNotArchived()
  const { db } = context
  const { messageId, emoji } = context.params
  const isUsed =
    db
      .prepare('SELECT 1 FROM reactions WHERE message_id = ? AND emoji = ?')
      .get(messageId, resolveStoredEmoji(db, messageId, emoji)) !== undefined
  if (!isUsed) channel.require('AddReactions')
}

/** Rules for the messages of a channel */
export const MESSAGE_RULES: PermissionRules = {
  [`GET ${CHANNEL}/messages`]: (context) => {
    if (!context.inChannel().has('ReadMessageHistory')) {
      throw new EarlyAnswer([])
    }
  },
  [`POST ${CHANNEL}/messages`]: checkMessageCreate,
  [`GET ${CHANNEL}/messages/pins`]: (context) => {
    if (!context.inChannel().has('ReadMessageHistory')) {
      throw new EarlyAnswer({ items: [], has_more: false })
    }
  },
  [`PUT ${CHANNEL}/messages/pins/:messageId`]: requirePinMessages,
  [`DELETE ${CHANNEL}/messages/pins/:messageId`]: requirePinMessages,
  [`GET ${CHANNEL}/pins`]: (context) => {
    if (!context.inChannel().has('ReadMessageHistory')) {
      throw new EarlyAnswer([])
    }
  },
  [`PUT ${CHANNEL}/pins/:messageId`]: requirePinMessages,
  [`DELETE ${CHANNEL}/pins/:messageId`]: requirePinMessages,
  [`POST ${CHANNEL}/messages/bulk-delete`]: requireManageMessages,
  [`GET ${MESSAGE}`]: (context) => {
    context.inChannel().require('ReadMessageHistory')
  },
  [`PATCH ${MESSAGE}`]: checkMessageUpdate,
  [`DELETE ${MESSAGE}`]: (context) => {
    const channel = context.inChannel()
    if (isFromSomebodyElse(context)) channel.require('ManageMessages')
  },
  [`POST ${MESSAGE}/crosspost`]: (context) => {
    const channel = context.inChannel()
    channel.require('SendMessages')
    if (isFromSomebodyElse(context)) channel.require('ManageMessages')
  },
  [`PUT ${MESSAGE}/reactions/:emoji/@me`]: checkReactionCreate,
  [`DELETE ${MESSAGE}/reactions/:emoji/@me`]: (context) => {
    context.inChannel()
  },
  [`DELETE ${MESSAGE}/reactions/:emoji/:userId`]: requireManageMessages,
  [`DELETE ${MESSAGE}/reactions/:emoji`]: requireManageMessages,
  [`DELETE ${MESSAGE}/reactions`]: requireManageMessages,
}
