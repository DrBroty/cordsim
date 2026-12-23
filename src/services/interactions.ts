/**
 * Interaction operations service
 *
 * Persists interactions, converts them into Discord-shaped response
 * objects, dispatches INTERACTION_CREATE, resolves followup-message
 * targets, and handles the callback (initial response) endpoint.
 */

import type { Database } from '../db'
import type { AllowedMentions } from './mentions'
import { generateSnowflake } from '../snowflake'
import { gatewayBus } from '../gateway/bus'
import { getGuildMember } from './guild-members'
import {
  getChannelMemberPermissions,
  getGuildMemberPermissions,
} from './permissions'
import { getUser } from './users'
import {
  createMessage,
  getMessage,
  updateMessage,
  type MessageObject,
} from './messages'
import { getInteractionEndpoint } from './interaction-endpoints'

/** Message flag EPHEMERAL (1 << 6) */
const MESSAGE_FLAG_EPHEMERAL = 1 << 6
/** Message flag LOADING (1 << 7): the deferred "thinking..." placeholder */
export const MESSAGE_FLAG_LOADING = 1 << 7

/** Interaction object for API responses and Gateway dispatch */
export interface InteractionObject {
  id: string
  application_id: string
  type: number
  data?: Record<string, unknown>
  guild_id?: string
  channel_id?: string
  member?: Record<string, unknown>
  user?: Record<string, unknown>
  /** Message a component interaction was triggered from */
  message?: MessageObject
  token: string
  version: number
  /** Permissions of the bot in the channel (guild interactions) */
  app_permissions?: string
  /** Locale of the invoking user */
  locale: string
  /** Preferred locale of the guild (guild interactions) */
  guild_locale?: string
  /** Entitlements of the user and guild (always empty in the mock) */
  entitlements: unknown[]
  /** Installation contexts that authorized the interaction */
  authorizing_integration_owners: Record<string, string>
  /** 0 = guild, 1 = bot DM */
  context: number
}

/** Interaction record type retrieved from the DB */
interface InteractionRow {
  id: string
  application_id: string
  token: string
  type: number
  guild_id: string | null
  channel_id: string | null
  command_id: string | null
  data: string
  user_id: string
  member_json: string | null
  responded: number
  initial_response_message_id: string | null
  message_id: string | null
  created_at: string
}

/**
 * Converts a DB interaction record into the API response / Gateway payload
 * format. Re-fetches the command's name/type from `application_commands`
 * (when `command_id` is set) so `data` always reflects the current command
 * registration rather than a stale snapshot.
 * @param db - Database
 * @param row - DB record
 * @param baseUrl - Base URL, needed to embed the source message of a
 * component interaction (omitted: the message is not embedded)
 * @returns Interaction object
 */
function toInteractionObject(
  db: Database,
  row: InteractionRow,
  baseUrl?: string
): InteractionObject {
  const storedData = JSON.parse(row.data) as Record<string, unknown>
  let data: Record<string, unknown> | undefined

  if (row.command_id) {
    const cmd = db
      .prepare('SELECT name, type FROM application_commands WHERE id = ?')
      .get(row.command_id) as { name: string; type: number } | undefined
    data = {
      id: row.command_id,
      name: cmd?.name ?? '',
      type: cmd?.type ?? 1,
      ...storedData,
    }
  } else if (Object.keys(storedData).length > 0) {
    data = storedData
  }

  const member = row.guild_id
    ? getGuildMember(db, row.guild_id, row.user_id)
    : null
  const guildId = row.guild_id
  // Discord sends the member's and the bot's permissions in the channel
  const permissionsOf = (userId: string): string | undefined => {
    if (!guildId) return undefined
    const bits = row.channel_id
      ? getChannelMemberPermissions(db, guildId, row.channel_id, userId)
      : getGuildMemberPermissions(db, guildId, userId)
    return bits === null ? undefined : bits.toString()
  }
  const memberPermissions = permissionsOf(row.user_id)
  const appPermissions = permissionsOf(row.application_id)
  const guildLocale = guildId
    ? (
        db
          .prepare('SELECT preferred_locale FROM guilds WHERE id = ?')
          .get(guildId) as { preferred_locale: string } | undefined
      )?.preferred_locale
    : undefined
  const user = row.guild_id ? null : getUser(db, row.user_id)
  const message =
    baseUrl && row.message_id ? getMessage(db, row.message_id, baseUrl) : null

  const result: InteractionObject = {
    id: row.id,
    application_id: row.application_id,
    type: row.type,
    token: row.token,
    version: 1,
    ...(data && { data }),
    ...(row.channel_id && { channel_id: row.channel_id }),
    ...(row.guild_id && { guild_id: row.guild_id }),
    ...(member && {
      member: {
        ...(member as unknown as Record<string, unknown>),
        ...(memberPermissions !== undefined && {
          permissions: memberPermissions,
        }),
      },
    }),
    ...(user && { user: user as unknown as Record<string, unknown> }),
    ...(message && { message }),
    ...(appPermissions !== undefined && { app_permissions: appPermissions }),
    locale: 'en-US',
    ...(guildLocale && { guild_locale: guildLocale }),
    entitlements: [],
    authorizing_integration_owners: guildId
      ? { '0': guildId }
      : { '1': row.user_id },
    context: guildId ? 0 : 1,
  }

  return result
}

/** Parameters used to create a new interaction */
export interface CreateInteractionParams {
  interactionId: string
  applicationId: string
  token: string
  type: number
  guildId?: string
  channelId?: string
  commandId?: string
  data?: Record<string, unknown>
  userId: string
  /** Source message of a component interaction */
  messageId?: string
  /** Base URL, used to embed the source message */
  baseUrl?: string
}

/**
 * Inserts a new interaction row. When the application has no Interactions
 * Endpoint URL, `interaction.create` is emitted for Gateway dispatch; with
 * an endpoint URL the caller delivers it over HTTP instead (real Discord
 * never sends both).
 * @param db - Database
 * @param params - Interaction creation parameters
 * @returns The created interaction object
 */
export function createInteraction(
  db: Database,
  params: CreateInteractionParams
): InteractionObject {
  db.prepare(
    `INSERT INTO interactions
       (id, application_id, token, type, guild_id, channel_id, command_id, data, user_id, message_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    params.interactionId,
    params.applicationId,
    params.token,
    params.type,
    params.guildId ?? null,
    params.channelId ?? null,
    params.commandId ?? null,
    JSON.stringify(params.data ?? {}),
    params.userId,
    params.messageId ?? null
  )

  const row = db
    .prepare('SELECT * FROM interactions WHERE id = ?')
    .get(params.interactionId) as InteractionRow
  const interaction = toInteractionObject(db, row, params.baseUrl)

  if (!getInteractionEndpoint(db, params.applicationId)) {
    gatewayBus.emit('interaction.create', {
      applicationId: params.applicationId,
      interaction: interaction as unknown as Record<string, unknown>,
    })
  }

  return interaction
}

/**
 * Resolves the channel an interaction's followup messages should target,
 * treating `(application_id, token)` as `(webhook_id, webhook_token)` per
 * Discord's own followup-message convention.
 * @param db - Database
 * @param applicationId - Application ID (used as the pseudo-webhook ID)
 * @param token - Interaction token (used as the pseudo-webhook token)
 * @returns The target channel and the initial response's message ID, or
 * null when no interaction matches
 */
export function getInteractionFollowupTarget(
  db: Database,
  applicationId: string,
  token: string
): { channelId: string; initialResponseMessageId: string | null } | null {
  const row = db
    .prepare(
      'SELECT channel_id, initial_response_message_id FROM interactions WHERE application_id = ? AND token = ?'
    )
    .get(applicationId, token) as
    | { channel_id: string | null; initial_response_message_id: string | null }
    | undefined
  return row?.channel_id
    ? {
        channelId: row.channel_id,
        initialResponseMessageId: row.initial_response_message_id,
      }
    : null
}

/** Callback (initial response) payload for POST .../callback */
export interface InteractionCallbackPayload {
  type: number
  data?: {
    content?: string
    embeds?: unknown[]
    tts?: boolean
    flags?: number
    components?: unknown[]
    allowed_mentions?: AllowedMentions | null
  }
}

/** Result of an interaction callback attempt */
export interface InteractionCallbackResponse {
  interaction: {
    id: string
    type: number
    response_message_id?: string
    channel_id?: string
    guild_id?: string
  }
  resource?: {
    type: number
    message: MessageObject
  }
}

/** Result of an interaction callback attempt. */
export type InteractionCallbackResult =
  | { ok: true; response: InteractionCallbackResponse }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'already_responded' }

/**
 * Handles POST /interactions/:id/:token/callback. Type 4 (CHANNEL_MESSAGE_
 * WITH_SOURCE) creates a message in the interaction's channel and records
 * it as the initial response; type 7 (UPDATE_MESSAGE) edits the source
 * message of a component interaction; type 5 (DEFERRED_CHANNEL_MESSAGE_WITH_
 * SOURCE) creates a loading placeholder message like Discord's "thinking...";
 * types 6/7 make the source message the initial response, so
 * `.../messages/@original` resolves to it. Type 9 (modal) and types 5-7
 * without a channel or source message only mark the interaction as responded.
 * @param db - Database
 * @param interactionId - `:interactionId` route param
 * @param token - `:interactionToken` route param
 * @param payload - Callback request body
 * @param baseUrl - Base URL (for message attachment URLs)
 * @returns Result of the callback attempt
 */
export function handleInteractionCallback(
  db: Database,
  interactionId: string,
  token: string,
  payload: InteractionCallbackPayload,
  baseUrl: string
): InteractionCallbackResult {
  const row = db
    .prepare('SELECT * FROM interactions WHERE id = ? AND token = ?')
    .get(interactionId, token) as InteractionRow | undefined
  if (!row) return { ok: false, reason: 'not_found' }
  if (row.responded === 1) return { ok: false, reason: 'already_responded' }

  const interaction: InteractionCallbackResponse['interaction'] = {
    id: row.id,
    type: row.type,
    ...(row.channel_id && { channel_id: row.channel_id }),
    ...(row.guild_id && { guild_id: row.guild_id }),
  }

  let resource: InteractionCallbackResponse['resource']
  if (payload.type === 4 && row.channel_id) {
    const messageId = generateSnowflake()
    const message = createMessage(
      db,
      {
        messageId,
        channelId: row.channel_id,
        authorId: row.application_id,
        authorToken: 'interaction',
        content: payload.data?.content,
        tts: payload.data?.tts,
        embeds: payload.data?.embeds,
        flags: payload.data?.flags,
        components: payload.data?.components,
        allowedMentions: payload.data?.allowed_mentions,
      },
      baseUrl
    )
    db.prepare(
      'UPDATE interactions SET responded = 1, initial_response_message_id = ? WHERE id = ?'
    ).run(messageId, row.id)
    interaction.response_message_id = messageId
    resource = { type: 4, message }
  } else if (payload.type === 7 && row.message_id) {
    const message = updateMessage(
      db,
      row.message_id,
      {
        content: payload.data?.content,
        embeds: payload.data?.embeds,
        flags: payload.data?.flags,
        components: payload.data?.components,
        allowed_mentions: payload.data?.allowed_mentions,
      },
      baseUrl
    )
    db.prepare(
      'UPDATE interactions SET responded = 1, initial_response_message_id = ? WHERE id = ?'
    ).run(row.message_id, row.id)
    if (message) {
      interaction.response_message_id = message.id
      resource = { type: 7, message }
    }
  } else if (payload.type === 5 && row.channel_id) {
    // Discord shows a "thinking..." message right away; @original edits it
    const messageId = generateSnowflake()
    const message = createMessage(
      db,
      {
        messageId,
        channelId: row.channel_id,
        authorId: row.application_id,
        authorToken: 'interaction',
        flags:
          ((payload.data?.flags ?? 0) & MESSAGE_FLAG_EPHEMERAL) |
          MESSAGE_FLAG_LOADING,
      },
      baseUrl
    )
    db.prepare(
      'UPDATE interactions SET responded = 1, initial_response_message_id = ? WHERE id = ?'
    ).run(messageId, row.id)
    interaction.response_message_id = messageId
    resource = { type: 5, message }
  } else if (payload.type === 6 && row.message_id) {
    // Deferred update: @original is the message the component belongs to
    db.prepare(
      'UPDATE interactions SET responded = 1, initial_response_message_id = ? WHERE id = ?'
    ).run(row.message_id, row.id)
  } else {
    db.prepare('UPDATE interactions SET responded = 1 WHERE id = ?').run(row.id)
  }

  return {
    ok: true,
    response: resource ? { interaction, resource } : { interaction },
  }
}
