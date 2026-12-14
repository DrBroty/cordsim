import { Hono } from 'hono'
import { describe, it, expect, beforeEach } from 'vitest'
import { createInteractionRoutes } from './interactions'
import { createWebhookRoutes } from './webhooks'
import { createInteraction } from '../services/interactions'
import { createMessage } from '../services/messages'
import { initializeDatabase } from '../db'
import type { Database } from '../db'

const BASE_URL = 'http://localhost:3000'
const LOADING = 1 << 7
const EPHEMERAL = 1 << 6

/** Shape of the message fields these tests read */
interface MessageBody {
  id: string
  content: string
  flags: number
}

describe('Deferred interaction responses and @original', () => {
  let db: Database
  let app: Hono

  /**
   * Sends an initial response to the seeded interaction.
   * @param body - Callback body
   * @returns Response status
   */
  async function callback(body: unknown): Promise<number> {
    const res = await app.request('/interactions/int1/tok1/callback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return res.status
  }

  /**
   * Calls the @original endpoint of the seeded interaction.
   * @param method - HTTP method
   * @param body - Optional JSON body
   * @returns The response
   */
  function original(method: string, body?: unknown): Promise<Response> {
    return Promise.resolve(
      app.request('/webhooks/app1/tok1/messages/@original', {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    )
  }

  /**
   * Reads a JSON message body.
   * @param res - Response
   * @returns The parsed message
   */
  async function messageOf(res: Response): Promise<MessageBody> {
    return (await res.json()) as MessageBody
  }

  beforeEach(() => {
    db = initializeDatabase(':memory:')
    app = new Hono()
    app.route('/', createInteractionRoutes(db, BASE_URL))
    app.route('/', createWebhookRoutes(db, BASE_URL))
    db.prepare(
      "INSERT INTO users (id, username, discriminator, bot) VALUES ('app1', 'App', '0', 1)"
    ).run()
    db.prepare(
      "INSERT INTO users (id, username, discriminator, bot) VALUES ('user1', 'Caller', '0', 0)"
    ).run()
    db.prepare(
      "INSERT INTO channels (id, guild_id, type, name) VALUES ('chan1', NULL, 0, 'general')"
    ).run()
  })

  it('creates a loading message for type 5 that PATCH @original fills in', async () => {
    createInteraction(db, {
      interactionId: 'int1',
      applicationId: 'app1',
      token: 'tok1',
      type: 2,
      channelId: 'chan1',
      userId: 'user1',
    })
    expect(await callback({ type: 5 })).toBe(204)

    const loading = await original('GET')
    expect(loading.status).toBe(200)
    const placeholder = await messageOf(loading)
    expect(placeholder.flags & LOADING).toBe(LOADING)

    const edited = await original('PATCH', { content: 'done' })
    expect(edited.status).toBe(200)
    const message = await messageOf(edited)
    expect(message.id).toBe(placeholder.id)
    expect(message.content).toBe('done')
    expect(message.flags & LOADING).toBe(0)
  })

  it('keeps the ephemeral flag of a deferred response', async () => {
    createInteraction(db, {
      interactionId: 'int1',
      applicationId: 'app1',
      token: 'tok1',
      type: 2,
      channelId: 'chan1',
      userId: 'user1',
    })
    expect(await callback({ type: 5, data: { flags: EPHEMERAL } })).toBe(204)

    const message = await messageOf(await original('PATCH', { content: 'x' }))
    expect(message.flags).toBe(EPHEMERAL)
  })

  it('points @original at the source message after type 6 and type 7', async () => {
    for (const type of [6, 7]) {
      db.prepare('DELETE FROM interactions').run()
      const source = createMessage(
        db,
        {
          messageId: `msg${type}`,
          channelId: 'chan1',
          authorId: 'app1',
          authorToken: 'interaction',
          content: 'menu',
        },
        BASE_URL
      )
      createInteraction(db, {
        interactionId: 'int1',
        applicationId: 'app1',
        token: 'tok1',
        type: 3,
        channelId: 'chan1',
        userId: 'user1',
        messageId: source.id,
        data: { custom_id: 'btn', component_type: 2 },
      })
      expect(await callback({ type })).toBe(204)

      const edited = await original('PATCH', { content: `edited ${type}` })
      expect(edited.status).toBe(200)
      const message = await messageOf(edited)
      expect(message.id).toBe(source.id)
      expect(message.content).toBe(`edited ${type}`)
    }
  })
})
