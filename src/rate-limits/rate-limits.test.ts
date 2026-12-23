import type { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../app'
import { closeDatabase, initializeDatabase, type Database } from '../db'
import type { AppEnv } from '../middleware/auth'
import { seedBot, seedChannel, seedGuild } from '../test-helpers'

const NOW = 1_800_000_000_000

/** A response with its parsed body */
interface Answer {
  status: number
  headers: Headers
  body: Record<string, unknown>
}

describe('rate limits and faults', () => {
  let db: Database
  let app: Hono<AppEnv>
  let token: string
  let channelId: string
  let guildId: string

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
    db = initializeDatabase(':memory:')
    token = seedBot(db)
    guildId = seedGuild(db, token)
    channelId = seedChannel(db, guildId)
    app = buildApp(db, {
      baseUrl: 'http://localhost:3000',
      disableAuth: false,
      rateLimit: true,
    }).app
  })

  afterEach(() => {
    closeDatabase(db)
    vi.useRealTimers()
  })

  const send = async (
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>
  ): Promise<Answer> => {
    const response = await app.request(path, {
      method,
      headers: {
        Authorization: token,
        'Content-Type': 'application/json',
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    return {
      status: response.status,
      headers: response.headers,
      body: (text === '' ? {} : JSON.parse(text)) as Record<string, unknown>,
    }
  }

  /** Sends several requests one after another */
  const repeat = async (
    count: number,
    request: () => Promise<Answer>
  ): Promise<number[]> => {
    const statuses: number[] = []
    for (let index = 0; index < count; index++) {
      const { status } = await request()
      statuses.push(status)
    }
    return statuses
  }

  const write = (id = channelId): Promise<Answer> =>
    send('POST', `/channels/${id}/messages`, { content: 'hi' })

  /** The rate limit headers of a response */
  const limits = ({ headers }: Answer): Record<string, string> =>
    Object.fromEntries(
      headers
        .entries()
        .filter(
          ([name]) => name.startsWith('x-ratelimit') || name === 'retry-after'
        )
    )

  describe('per endpoint', () => {
    it('counts down and answers with 429', async () => {
      const first = limits(await write())
      expect(first).toEqual({
        'x-ratelimit-limit': '5',
        'x-ratelimit-remaining': '4',
        'x-ratelimit-reset': '1800000005.000',
        'x-ratelimit-reset-after': '5.000',
        'x-ratelimit-bucket': expect.stringMatching(/^[\da-f]{32}$/) as string,
      })
      expect(await repeat(4, write)).toEqual([200, 200, 200, 200])
      vi.setSystemTime(NOW + 1500)
      const limited = await write()
      expect(limited.status).toBe(429)
      expect(limited.body).toEqual({
        message: 'You are being rate limited.',
        retry_after: 3.5,
        global: false,
      })
      expect(limits(limited)).toEqual({
        ...first,
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset-after': '3.500',
        'x-ratelimit-scope': 'user',
        'retry-after': '4',
      })
      vi.setSystemTime(NOW + 5000)
      expect(await repeat(1, write)).toEqual([200])
    })

    it('counts every channel and prefix together where Discord does', async () => {
      const other = seedChannel(db, guildId, '910')
      await repeat(5, write)
      expect(await repeat(1, () => write(other))).toEqual([200])
      expect(
        await repeat(1, () =>
          send('POST', `/api/v10/channels/${channelId}/messages`, {
            content: 'hi',
          })
        )
      ).toEqual([429])
      expect(
        await repeat(1, () => send('GET', `/channels/${channelId}/messages`))
      ).toEqual([200])
    })

    it('limits bots and users on their own', async () => {
      db.prepare(
        "INSERT INTO users (id, username) VALUES ('77', 'alice')"
      ).run()
      db.prepare(
        'INSERT INTO guild_members (guild_id, user_id) VALUES (?, 77)'
      ).run(guildId)
      await repeat(5, write)
      const asAlice = await send(
        'POST',
        `/channels/${channelId}/messages`,
        { content: 'hi' },
        { 'X-Cordsim-User': '77' }
      )
      expect(asAlice.status).not.toBe(429)
    })

    it('counts rejected requests', async () => {
      const statuses = await repeat(6, () =>
        send('POST', `/channels/${channelId}/messages`, {})
      )
      expect(statuses).toEqual([400, 400, 400, 400, 400, 429])
    })

    it('allows two new names or topics in ten minutes', async () => {
      const change = (body: unknown): Promise<Answer> =>
        send('PATCH', `/channels/${channelId}`, body)
      const { status } = await change({ name: 'one' })
      expect(status).toBe(200)
      await change({ topic: 'two' })
      const limited = await change({ name: 'three' })
      expect(limited).toMatchObject({
        status: 429,
        body: { retry_after: 600, global: false },
      })
      // The endpoint itself is not exhausted, which its headers show.
      expect(limits(limited)).toMatchObject({
        'x-ratelimit-remaining': '7',
        'retry-after': '600',
      })
      const others = await change({ nsfw: true })
      expect(others.status).toBe(200)
      vi.setSystemTime(NOW + 600_000)
      const renamed = await change({ name: 'three' })
      expect(renamed.status).toBe(200)
    })
  })

  describe('in total', () => {
    it('allows 50 requests per second', async () => {
      let id = 1000
      const next = (): Promise<Answer> => send('GET', `/channels/${++id}`)
      const statuses = await repeat(50, next)
      expect(new Set(statuses)).toEqual(new Set([404]))
      const limited = await next()
      expect(limited).toMatchObject({
        status: 429,
        body: { global: true, retry_after: 1 },
      })
      expect(limits(limited)).toEqual({
        'retry-after': '1',
        'x-ratelimit-global': 'true',
        'x-ratelimit-scope': 'global',
      })
      const callback = await send('POST', '/interactions/1/token/callback', {
        type: 5,
      })
      expect(callback.status).toBe(404)
      vi.setSystemTime(NOW + 1000)
      expect(await repeat(1, next)).toEqual([404])
    })
  })

  describe('/_test/rate-limits', () => {
    it('turns the limits on and off', async () => {
      const set = (enabled: unknown): Promise<Answer> =>
        send('PUT', '/_test/rate-limits', { enabled })
      expect(await set(false)).toMatchObject({
        status: 200,
        body: { enabled: false },
      })
      const statuses = await repeat(6, write)
      expect(statuses).toEqual([200, 200, 200, 200, 200, 200])
      const { body } = await send('GET', '/_test/rate-limits')
      expect(body).toEqual({ enabled: false })
      await set(true)
      expect(await repeat(6, write)).toEqual([200, 200, 200, 200, 200, 429])
      const invalid = await set('yes')
      expect(invalid.status).toBe(400)
    })

    it('is reset along with the test data', async () => {
      await repeat(5, write)
      await send('POST', '/_test/reset', { token })
      expect(await repeat(1, write)).toEqual([200])
    })
  })

  describe('/_test/faults', () => {
    const add = (fault: unknown): Promise<Answer> =>
      send('POST', '/_test/faults', fault)

    it('answers the next requests with an error', async () => {
      const added = await add({
        method: 'post',
        path: '/api/v10/channels/*/messages',
        status: 503,
        times: 2,
      })
      expect(added.status).toBe(201)
      expect(added.body).toMatchObject({
        method: 'POST',
        path: '/channels/*/messages',
        times: 2,
      })
      const read = await send('GET', `/channels/${channelId}/messages`)
      expect(read.status).toBe(200)
      const failed = await write()
      expect(failed).toMatchObject({
        status: 503,
        body: { message: '503: Service Unavailable', code: 0 },
      })
      expect(await repeat(2, write)).toEqual([503, 200])
      const { body } = await send('GET', '/_test/faults')
      expect(body).toEqual({ faults: [] })
    })

    it.each([
      [{ code: 50_013 }, { message: 'Missing Permissions', code: 50_013 }],
      [
        { code: 1, message: 'Nope' },
        { message: 'Nope', code: 1 },
      ],
      [{}, { message: '403: Forbidden', code: 0 }],
    ])('answers %j with %j', async (fault, body) => {
      await add({ path: '/users/@me', status: 403, ...fault })
      expect(await send('GET', '/users/@me')).toMatchObject({
        status: 403,
        body,
      })
    })

    it('imitates rate limits', async () => {
      const limit = (scope?: string): Promise<Answer> =>
        add({ path: '/users/@me', status: 429, scope, retry_after: 2.5 })
      await limit()
      await limit('shared')
      await limit('global')
      const user = await send('GET', '/users/@me')
      expect(user.body).toEqual({
        message: 'You are being rate limited.',
        retry_after: 2.5,
        global: false,
      })
      expect(limits(user)).toMatchObject({
        'retry-after': '3',
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset-after': '2.500',
        'x-ratelimit-scope': 'user',
      })
      const shared = await send('GET', '/users/@me')
      expect(shared.body.message).toBe('The resource is being rate limited.')
      expect(limits(shared)).toMatchObject({
        'x-ratelimit-remaining': '9',
        'x-ratelimit-scope': 'shared',
      })
      const global = await send('GET', '/users/@me')
      expect(global.body.global).toBe(true)
      expect(limits(global)).toEqual({
        'retry-after': '3',
        'x-ratelimit-global': 'true',
        'x-ratelimit-scope': 'global',
      })
    })

    it('can be limited to a token and removed', async () => {
      const other = seedBot(db, 'Bot other', '222222222222222222')
      const get = (authorization: string): Promise<Answer> =>
        send('GET', '/users/@me', undefined, { Authorization: authorization })
      const fault = { path: '/users/@me', status: 500, token: other }
      const { body } = await add({ ...fault, times: 5 })
      expect(await repeat(1, () => get(token))).toEqual([200])
      expect(await repeat(1, () => get(other))).toEqual([500])
      const remove = (): Promise<Answer> =>
        send('DELETE', `/_test/faults/${String(body.id)}`)
      expect(await repeat(2, remove)).toEqual([204, 404])
      expect(await repeat(1, () => get(other))).toEqual([200])

      await add({ ...fault, times: 5 })
      await add({ path: '/gateway', status: 500 })
      await send('POST', '/_test/reset', { token: other })
      expect(await repeat(1, () => get(other))).toEqual([200])
      await send('DELETE', '/_test/faults')
      const gateway = await send('GET', '/gateway')
      expect(gateway.status).toBe(200)
    })

    it.each([
      {},
      { path: '/users/@me' },
      { path: 'users/@me', status: 500 },
      { path: '/users/@me', status: 200 },
      { path: '/users/@me', status: 500, times: 0 },
      { path: '/users/@me', status: 429, retry_after: -1 },
      { path: '/users/@me', status: 429, scope: 'everybody' },
      { path: '/users/@me', status: 500, method: 1 },
      { path: '/users/@me', status: 500, code: '1' },
    ])('rejects %j', async (fault) => {
      const { status } = await add(fault)
      expect(status).toBe(400)
    })
  })
})
