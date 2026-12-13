import { Hono } from 'hono'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createTestRoutes } from './test'
import { createChannelMessageRoutes } from './channel-messages'
import { initializeDatabase } from '../db'
import type { Database } from '../db'
import { gatewayBus } from '../gateway/bus'
import { createAuthMiddleware, type AppEnv } from '../middleware/auth'
import { seedBot, seedChannel, seedGuild, seedMessage } from '../test-helpers'
import { createTestUser } from '../services/test-control'

const BASE_URL = 'http://localhost:3000'
const TOKEN = 'Bot testtoken'
const BOT_ID = '111111111111111111'
const GUILD = '222222222222222222'
const CHANNEL = '333333333333333333'
const USER = '444444444444444444'

/** Gateway bus events captured during a test */
interface Captured {
  name: string
  payload: Record<string, unknown>
}

describe('Test-control user simulation and message components', () => {
  let db: Database
  let app: Hono<AppEnv>
  let events: Captured[]
  let stop: () => void

  beforeEach(() => {
    db = initializeDatabase(':memory:')
    app = new Hono<AppEnv>()
    app.route('/', createTestRoutes(db, BASE_URL))
    app.use('/channels/*', createAuthMiddleware(db, false))
    app.route('/', createChannelMessageRoutes(db, BASE_URL, '/tmp'))
    seedBot(db, TOKEN, BOT_ID)
    seedGuild(db, TOKEN, GUILD)
    seedChannel(db, GUILD, CHANNEL)
    createTestUser(db, { id: USER, username: 'alice' })
    db.prepare(
      "INSERT INTO roles (id, guild_id, name, permissions, position) VALUES ('555555555555555555', ?, 'Member', '0', 1)"
    ).run(GUILD)

    events = []
    const names = [
      'guild.member.add',
      'guild.member.remove',
      'message.reaction.add',
      'message.reaction.remove',
    ] as const
    const listeners = names.map((name) => {
      const listener = (payload: unknown): void => {
        events.push({ name, payload: payload as Record<string, unknown> })
      }
      gatewayBus.on(name, listener)
      return () => {
        gatewayBus.off(name, listener)
      }
    })
    stop = () => {
      for (const off of listeners) off()
    }
  })

  afterEach(() => {
    stop()
  })

  /**
   * Sends a JSON request to the app.
   * @param method - HTTP method
   * @param path - Request path
   * @param body - JSON body
   * @returns Response
   */
  async function send(
    method: string,
    path: string,
    body?: unknown
  ): Promise<Response> {
    return app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: TOKEN },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    })
  }

  it('lets a user join with roles and nick, then leave', async () => {
    const joined = await send('POST', `/_test/guilds/${GUILD}/members`, {
      user_id: USER,
      nick: 'Neo',
      roles: ['555555555555555555'],
      joined_at: '2026-01-02T03:04:05.000Z',
    })
    expect(joined.status).toBe(201)
    expect(await joined.json()).toMatchObject({
      nick: 'Neo',
      roles: ['555555555555555555'],
      user: { id: USER },
    })
    expect(events.map((e) => e.name)).toEqual(['guild.member.add'])

    const again = await send('POST', `/_test/guilds/${GUILD}/members`, {
      user_id: USER,
    })
    expect(again.status).toBe(409)

    const left = await send('DELETE', `/_test/guilds/${GUILD}/members/${USER}`)
    expect(left.status).toBe(204)
    expect(events.map((e) => e.name)).toEqual([
      'guild.member.add',
      'guild.member.remove',
    ])
    const leftAgain = await send(
      'DELETE',
      `/_test/guilds/${GUILD}/members/${USER}`
    )
    expect(leftAgain.status).toBe(404)
  })

  it('validates member joins', async () => {
    const path = `/_test/guilds/${GUILD}/members`
    await expect(send('POST', path, {})).resolves.toHaveProperty('status', 400)
    await expect(
      send('POST', path, { user_id: USER, joined_at: 'x' })
    ).resolves.toHaveProperty('status', 400)
    const unknownUser = await send('POST', path, { user_id: '999' })
    expect(unknownUser.status).toBe(404)
    expect(await unknownUser.json()).toMatchObject({ reason: 'unknown_user' })
    const unknownRole = await send('POST', path, {
      user_id: USER,
      roles: ['999'],
    })
    expect(await unknownRole.json()).toMatchObject({ reason: 'unknown_role' })
    const unknownGuild = await send('POST', '/_test/guilds/999/members', {
      user_id: USER,
    })
    expect(await unknownGuild.json()).toMatchObject({
      reason: 'unknown_guild',
    })
  })

  it('lets a user add and remove a reaction', async () => {
    const message = seedMessage(db, CHANNEL, BOT_ID, TOKEN)
    const path = `/_test/channels/${CHANNEL}/messages/${message}/reactions/${encodeURIComponent('👍')}/${USER}`
    await expect(send('PUT', path)).resolves.toHaveProperty('status', 204)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      name: 'message.reaction.add',
      payload: { userId: USER, emoji: { name: '👍' } },
    })
    await expect(send('DELETE', path)).resolves.toHaveProperty('status', 204)
    expect(events[1]?.name).toBe('message.reaction.remove')
    const missing = await send('DELETE', path)
    expect(await missing.json()).toMatchObject({ reason: 'not_found' })
  })

  it('rejects reactions on unknown messages or by unknown users', async () => {
    const message = seedMessage(db, CHANNEL, BOT_ID, TOKEN)
    const base = `/_test/channels/${CHANNEL}/messages`
    const noMessage = await send('PUT', `${base}/1/reactions/x/${USER}`)
    expect(await noMessage.json()).toMatchObject({ reason: 'unknown_message' })
    const noUser = await send('PUT', `${base}/${message}/reactions/x/1`)
    expect(await noUser.json()).toMatchObject({ reason: 'unknown_user' })
  })

  it('stores and returns message components (Components V2)', async () => {
    const components = [
      {
        type: 17,
        components: [
          { type: 10, content: 'Hello' },
          {
            type: 1,
            components: [{ type: 2, style: 1, label: 'OK', custom_id: 'ok' }],
          },
        ],
      },
    ]
    const created = await send('POST', `/channels/${CHANNEL}/messages`, {
      flags: 1 << 15,
      components,
    })
    expect(created.status).toBe(200)
    const body = (await created.json()) as {
      id: string
      components: unknown[]
      flags: number
    }
    expect(body.components).toEqual(components)
    expect(body.flags).toBe(1 << 15)

    const fetched = await send(
      'GET',
      `/channels/${CHANNEL}/messages/${body.id}`
    )
    expect(await fetched.json()).toMatchObject({ components })

    const edited = await send(
      'PATCH',
      `/channels/${CHANNEL}/messages/${body.id}`,
      { components: [] }
    )
    expect(await edited.json()).toMatchObject({ components: [] })
  })

  it('still rejects a message without content, embeds or components', async () => {
    const res = await send('POST', `/channels/${CHANNEL}/messages`, {
      components: [],
    })
    expect(res.status).toBe(400)
  })
})
