/**
 * Permission rules for threads and their members
 *
 * @see https://docs.discord.com/developers/resources/channel#start-thread-from-message
 */

import type { ChannelAccess, PermissionContext } from './context'
import type { PermissionRules } from './rule'

const CHANNEL = '/channels/:channelId'
const PRIVATE_THREAD = 12
/** Forum and media channels only consist of threads */
const FORUM_CHANNEL_TYPES: ReadonlySet<number> = new Set([15, 16])

/**
 * Checks whether a thread may be created without a message. In forums that is
 * how posts are written, so it takes the permission to send messages.
 * @param context - The request
 */
async function checkThreadCreate(context: PermissionContext): Promise<void> {
  const channel = context.inChannel()
  if (FORUM_CHANNEL_TYPES.has(channel.type)) {
    channel.require('SendMessages')
    return
  }
  const { type } = await context.body()
  channel.require(
    type === PRIVATE_THREAD ? 'CreatePrivateThreads' : 'CreatePublicThreads'
  )
}

/**
 * Requires a thread that accepts changes to its members.
 * @param context - The request
 * @returns The user's permissions in the thread
 */
function inOpenThread(context: PermissionContext): ChannelAccess {
  const thread = context.inChannel()
  thread.requireNotArchived()
  return thread
}

/** Rules for creating and listing threads and for their members */
export const THREAD_RULES: PermissionRules = {
  [`POST ${CHANNEL}/messages/:messageId/threads`]: (context) => {
    const channel = context.inChannel()
    channel.require('CreatePublicThreads', 'ReadMessageHistory')
  },
  [`POST ${CHANNEL}/threads`]: checkThreadCreate,
  [`GET ${CHANNEL}/threads/archived/public`]: (context) => {
    context.inChannel().require('ReadMessageHistory')
  },
  [`GET ${CHANNEL}/threads/archived/private`]: (context) => {
    context.inChannel().require('ReadMessageHistory', 'ManageThreads')
  },
  [`GET ${CHANNEL}/users/@me/threads/archived/private`]: (context) => {
    context.inChannel().require('ReadMessageHistory')
  },
  [`GET ${CHANNEL}/threads/search`]: (context) => {
    context.inChannel().require('ReadMessageHistory')
  },
  [`PUT ${CHANNEL}/thread-members/@me`]: inOpenThread,
  [`DELETE ${CHANNEL}/thread-members/@me`]: inOpenThread,
  [`PUT ${CHANNEL}/thread-members/:userId`]: (context) => {
    inOpenThread(context).require('SendMessagesInThreads')
  },
  [`DELETE ${CHANNEL}/thread-members/:userId`]: (context) => {
    const thread = inOpenThread(context)
    const isOwnPrivateThread =
      thread.type === PRIVATE_THREAD && thread.ownerId === context.userId
    if (!isOwnPrivateThread) thread.require('ManageThreads')
  },
}
