/**
 * Test control API routing
 *
 * Implements the /_test/* test-only endpoints.
 */

import { Hono } from 'hono'
import type { Database } from '../db'
import { DiscordErrorCode, discordError } from '../errors'
import {
  setupTestEnvironment,
  deleteTestSetup,
  resetTestData,
  getTestMessages,
  createTestUser,
  injectTestMessage,
  createTestInteraction,
} from '../services/test-control'
import type { TestInteractionRequest } from '../services/test-control'
import { getChannelWebhooks } from '../services/webhooks'
import { injectPollVote, removePollVote } from '../services/polls'
import {
  deleteInteractionEndpoint,
  getInteractionEndpoint,
  isInteractionEndpointUrl,
  setInteractionEndpoint,
  toInteractionEndpointObject,
} from '../services/interaction-endpoints'
import {
  DEFAULT_INTERACTION_TIMEOUT_MS,
  deliverInteractionOverHttp,
  verifyInteractionEndpoint,
} from '../services/interaction-delivery'
import { isEd25519SeedHex } from '../lib/ed25519'
import {
  simulateEventInterest,
  simulateMemberJoin,
  simulateMemberLeave,
  simulateReactionAdd,
  simulateReactionRemove,
  simulateVoiceLeave,
  simulateVoiceState,
  type TestMemberJoinRequest,
  type TestVoiceStateRequest,
} from '../services/test-simulation'

/**
 * Decodes a percent-encoded path segment, keeping it as-is when it is not
 * valid percent-encoding.
 * @param value - Path segment
 * @returns Decoded value
 */
function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * Creates the test control API routes.
 * @param db - Database
 * @param baseUrl - Base URL (used for injected message attachment URL generation)
 * @param interactionTimeoutMs - Deadline for HTTP interaction responses
 * @param onReset - Called on `/_test/reset` with the token it is limited to
 * @returns Hono router instance
 */
export function createTestRoutes(
  db: Database,
  baseUrl: string,
  interactionTimeoutMs = DEFAULT_INTERACTION_TIMEOUT_MS,
  onReset?: (token?: string) => void
): Hono {
  const app = new Hono()

  // POST /_test/setup — Set up Bot, Guild, and Channel
  app.post('/_test/setup', async (c) => {
    const payload = await c.req.json<{
      token: string
      user?: {
        id?: string
        username?: string
        discriminator?: string
      }
      guilds?: {
        id?: string
        name: string
        owner_id?: string
        bot_permissions?: string | number
        channels?: { id?: string; name: string; type?: number }[]
      }[]
    }>()

    try {
      const result = setupTestEnvironment(db, payload)
      return c.json(result, 201)
    } catch (err) {
      if (err instanceof Error && err.message === 'CONFLICT') {
        return c.json({ message: '409: Conflict', code: 0 }, 409)
      }
      throw err
    }
  })

  // DELETE /_test/setup/:token (:token is in "Bot xxx" format)
  app.delete('/_test/setup/*', (c) => {
    // Decode the path parameter manually (Bot tokens may contain spaces)
    const token = decodeURIComponent(c.req.path.replace('/_test/setup/', ''))
    const deleted = deleteTestSetup(db, token)
    return deleted
      ? c.body(null, 204)
      : c.json({ message: '404: Not Found', code: 0 }, 404)
  })

  // POST /_test/users — Register a non-bot user for testing
  app.post('/_test/users', async (c) => {
    const payload = await c.req.json<{
      id?: string
      username?: string
      discriminator?: string
    }>()

    if (!payload.username) {
      return c.json({ message: '400: Bad Request', code: 0 }, 400)
    }

    try {
      const result = createTestUser(db, {
        id: payload.id,
        username: payload.username,
        discriminator: payload.discriminator,
      })
      return c.json(result, 201)
    } catch (err) {
      if (err instanceof Error && err.message === 'CONFLICT') {
        return c.json({ message: '409: Conflict', code: 0 }, 409)
      }
      throw err
    }
  })

  // POST /_test/reset — Reset test data (messages, etc.)
  app.post('/_test/reset', async (c) => {
    let token: string | undefined
    try {
      const body = await c.req.json<{ token?: string }>()
      token = body.token
    } catch {
      // Reset everything when no body is provided
    }

    resetTestData(db, token)
    onReset?.(token)
    return c.body(null, 204)
  })

  // GET /_test/messages/:channelId — List a channel's messages for testing
  app.get('/_test/messages/:channelId', (c) => {
    const { channelId } = c.req.param()
    const messages = getTestMessages(db, channelId)
    return c.json({ messages })
  })

  // GET /_test/webhooks/:channelId — List a channel's webhooks for testing
  app.get('/_test/webhooks/:channelId', (c) => {
    const { channelId } = c.req.param()
    const webhooks = getChannelWebhooks(db, channelId)
    return c.json({ webhooks })
  })

  // POST /_test/channels/:channelId/messages — Inject a message authored by
  // a pre-registered user (see POST /_test/users)
  app.post('/_test/channels/:channelId/messages', async (c) => {
    const { channelId } = c.req.param()
    const payload = await c.req.json<{
      content?: string
      author?: { id?: string }
    }>()

    if (!payload.content || !payload.author?.id) {
      return c.json({ message: '400: Bad Request', code: 0 }, 400)
    }

    const result = injectTestMessage(
      db,
      channelId,
      { content: payload.content, author: { id: payload.author.id } },
      baseUrl
    )

    if (result === 'UNKNOWN_CHANNEL' || result === 'UNKNOWN_USER') {
      return c.json({ message: '404: Not Found', code: 0 }, 404)
    }
    return result === 'BLOCKED'
      ? c.json(
          discordError(
            DiscordErrorCode.BLOCKED_BY_AUTO_MODERATION,
            'Message was blocked by automatic moderation',
            400
          ).body,
          400
        )
      : c.json(result, 201)
  })

  // POST /_test/interactions — Simulate an interaction against a registered
  // command, without a real Discord client.
  // When the application has an Interactions Endpoint URL, the interaction
  // is delivered over HTTP (signed) and this call waits for the endpoint's
  // answer; otherwise it is dispatched over the Gateway.
  app.post('/_test/interactions', async (c) => {
    const body = await c.req.json<TestInteractionRequest>()
    const result = createTestInteraction(db, body, baseUrl)
    if (!result.ok) {
      return result.reason === 'invalid_request'
        ? c.json({ message: '400: Bad Request', code: 0 }, 400)
        : c.json({ message: '404: Not Found', code: 0 }, 404)
    }

    const endpoint = getInteractionEndpoint(db, body.application_id)
    if (!endpoint) {
      c.header('X-Cordsim-Interaction-Delivery', 'gateway')
      return c.json(result.interaction, 201)
    }

    const delivery = await deliverInteractionOverHttp(
      db,
      endpoint,
      result.interaction,
      baseUrl,
      interactionTimeoutMs
    )
    c.header('X-Cordsim-Interaction-Delivery', 'http')
    if (!delivery.ok) {
      return c.json(
        {
          message: '502: Interaction delivery failed',
          code: 0,
          reason: delivery.reason,
          ...(delivery.status !== undefined && { status: delivery.status }),
          interaction: result.interaction,
        },
        502
      )
    }
    return c.json(result.interaction, 201)
  })

  // PUT /_test/applications/:applicationId/interactions-endpoint — Set the
  // Interactions Endpoint URL (and optionally the signing key)
  app.put(
    '/_test/applications/:applicationId/interactions-endpoint',
    async (c) => {
      const { applicationId } = c.req.param()
      const payload = await c.req.json<{
        url?: unknown
        private_key?: unknown
        verify?: unknown
      }>()
      if (
        !isInteractionEndpointUrl(payload.url) ||
        (payload.private_key !== undefined &&
          !isEd25519SeedHex(payload.private_key)) ||
        (payload.verify !== undefined && typeof payload.verify !== 'boolean')
      ) {
        return c.json({ message: '400: Bad Request', code: 0 }, 400)
      }
      const known = db
        .prepare('SELECT 1 FROM bots WHERE user_id = ?')
        .get(applicationId)
      if (!known) return c.json({ message: '404: Not Found', code: 0 }, 404)

      const previous = getInteractionEndpoint(db, applicationId)
      const endpoint = setInteractionEndpoint(
        db,
        applicationId,
        payload.url,
        payload.private_key
      )
      if (payload.verify === true) {
        const verification = await verifyInteractionEndpoint(
          endpoint,
          interactionTimeoutMs
        )
        if (!verification.ok) {
          // Discord keeps the old setting when validation fails.
          if (previous) {
            setInteractionEndpoint(
              db,
              applicationId,
              previous.url,
              previous.privateKeySeed
            )
          } else {
            deleteInteractionEndpoint(db, applicationId)
          }
          return c.json(
            {
              message: '400: Interactions endpoint URL could not be verified',
              code: 0,
              reason: verification.reason,
            },
            400
          )
        }
      }
      return c.json(toInteractionEndpointObject(endpoint))
    }
  )

  // GET /_test/applications/:applicationId/interactions-endpoint
  app.get('/_test/applications/:applicationId/interactions-endpoint', (c) => {
    const endpoint = getInteractionEndpoint(db, c.req.param('applicationId'))
    return endpoint
      ? c.json(toInteractionEndpointObject(endpoint))
      : c.json({ message: '404: Not Found', code: 0 }, 404)
  })

  // DELETE /_test/applications/:applicationId/interactions-endpoint — Go
  // back to Gateway INTERACTION_CREATE delivery
  app.delete('/_test/applications/:applicationId/interactions-endpoint', (c) =>
    deleteInteractionEndpoint(db, c.req.param('applicationId'))
      ? c.body(null, 204)
      : c.json({ message: '404: Not Found', code: 0 }, 404)
  )

  // POST /_test/polls/:messageId/votes — Inject a poll vote for testing
  app.post('/_test/polls/:messageId/votes', async (c) => {
    const { messageId } = c.req.param()
    const payload = await c.req.json<{
      answer_id?: number
      user_id?: string
    }>()

    if (payload.answer_id === undefined || !payload.user_id) {
      return c.json({ message: '400: Bad Request', code: 0 }, 400)
    }

    const result = injectPollVote(
      db,
      messageId,
      payload.answer_id,
      payload.user_id
    )
    return result === 'UNKNOWN_MESSAGE' || result === 'UNKNOWN_ANSWER'
      ? c.json({ message: '404: Not Found', code: 0 }, 404)
      : c.body(null, 204)
  })

  // DELETE /_test/polls/:messageId/votes/:answerId/:userId — A user takes a
  // poll vote back (MESSAGE_POLL_VOTE_REMOVE)
  app.delete('/_test/polls/:messageId/votes/:answerId/:userId', (c) => {
    const { messageId, answerId, userId } = c.req.param()
    return removePollVote(db, messageId, Number(answerId), userId)
      ? c.body(null, 204)
      : c.json({ message: '404: Not Found', code: 0 }, 404)
  })

  // PUT /_test/guilds/:guildId/voice-states/:userId — A member joins or moves
  // to a voice channel or changes their own voice settings
  // (VOICE_STATE_UPDATE)
  const voiceStatePath = '/_test/guilds/:guildId/voice-states/:userId'
  app.put(voiceStatePath, async (c) => {
    const { guildId, userId } = c.req.param()
    const body = await c.req.json<TestVoiceStateRequest>()
    const result = simulateVoiceState(db, guildId, userId, body)
    return result.ok
      ? c.json(result.state)
      : c.json(
          { message: '404: Not Found', code: 0, reason: result.reason },
          404
        )
  })

  // DELETE /_test/guilds/:guildId/voice-states/:userId — A member leaves
  // their voice channel (VOICE_STATE_UPDATE)
  app.delete(voiceStatePath, (c) => {
    const { guildId, userId } = c.req.param()
    return simulateVoiceLeave(db, guildId, userId)
      ? c.body(null, 204)
      : c.json({ message: '404: Not Found', code: 0 }, 404)
  })

  // PUT/DELETE /_test/guilds/:guildId/scheduled-events/:eventId/users/:userId
  // — A user (un)subscribes to a scheduled event
  // (GUILD_SCHEDULED_EVENT_USER_ADD / GUILD_SCHEDULED_EVENT_USER_REMOVE)
  app.on(
    ['PUT', 'DELETE'],
    '/_test/guilds/:guildId/scheduled-events/:eventId/users/:userId',
    (c) => {
      const { guildId, eventId, userId } = c.req.param()
      const isInterested = c.req.method === 'PUT'
      return simulateEventInterest(db, guildId, eventId, userId, isInterested)
        ? c.body(null, 204)
        : c.json({ message: '404: Not Found', code: 0 }, 404)
    }
  )

  // POST /_test/guilds/:guildId/members — A user joins the guild
  // (GUILD_MEMBER_ADD)
  app.post('/_test/guilds/:guildId/members', async (c) => {
    const body = await c.req.json<TestMemberJoinRequest>()
    const result = simulateMemberJoin(db, c.req.param('guildId'), body)
    if (result.ok) return c.json(result.member, 201)
    if (result.reason === 'invalid_request') {
      return c.json({ message: '400: Bad Request', code: 0 }, 400)
    }
    if (result.reason === 'already_member') {
      return c.json({ message: '409: Conflict', code: 0 }, 409)
    }
    return c.json(
      { message: '404: Not Found', code: 0, reason: result.reason },
      404
    )
  })

  // DELETE /_test/guilds/:guildId/members/:userId — A member leaves the
  // guild (GUILD_MEMBER_REMOVE)
  app.delete('/_test/guilds/:guildId/members/:userId', (c) => {
    const { guildId, userId } = c.req.param()
    return simulateMemberLeave(db, guildId, userId)
      ? c.body(null, 204)
      : c.json({ message: '404: Not Found', code: 0 }, 404)
  })

  // PUT/DELETE /_test/channels/:channelId/messages/:messageId/reactions/
  // :emoji/:userId — A user adds or removes a reaction
  // (MESSAGE_REACTION_ADD / MESSAGE_REACTION_REMOVE)
  const reactionPath =
    '/_test/channels/:channelId/messages/:messageId/reactions/:emoji/:userId'
  app.put(reactionPath, (c) => {
    const { channelId, messageId, emoji, userId } = c.req.param()
    const result = simulateReactionAdd(
      db,
      channelId,
      messageId,
      userId,
      safeDecode(emoji)
    )
    return result.ok
      ? c.body(null, 204)
      : c.json(
          { message: '404: Not Found', code: 0, reason: result.reason },
          404
        )
  })
  app.delete(reactionPath, (c) => {
    const { channelId, messageId, emoji, userId } = c.req.param()
    const result = simulateReactionRemove(
      db,
      channelId,
      messageId,
      userId,
      safeDecode(emoji)
    )
    return result.ok
      ? c.body(null, 204)
      : c.json(
          { message: '404: Not Found', code: 0, reason: result.reason },
          404
        )
  })

  return app
}
