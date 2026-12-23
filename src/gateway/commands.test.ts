import { GatewayIntentBits } from 'discord-api-types/v10'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ALL_INTENTS,
  createGatewayScenario,
  SCENARIO,
  type GatewayScenario,
} from '../test-gateway-scenario'
import { GatewayCloseCode, GatewayOp } from './opcodes'

const { aliceId, bobId, botId, guildId, textChannelId, voiceChannelId } =
  SCENARIO

describe('Gateway commands', () => {
  let scenario: GatewayScenario

  beforeEach(async () => {
    scenario = await createGatewayScenario()
  })

  afterEach(async () => {
    await scenario.close()
  })

  describe('Request Guild Members (op 8)', () => {
    /** Sends the command and returns the resulting chunks */
    const request = async (
      data: Record<string, unknown>,
      intents: number = ALL_INTENTS
    ): Promise<Record<string, unknown>[]> => {
      const client = await scenario.connect({ intents })
      client.send(GatewayOp.RequestGuildMembers, { guild_id: guildId, ...data })
      const events = await client.take()
      return events.map(({ t, d }) => {
        expect(t).toBe('GUILD_MEMBERS_CHUNK')
        return d
      })
    }
    /** Reads the user IDs of a chunk */
    const userIds = (chunk: Record<string, unknown>): string[] =>
      (chunk.members as { user: { id: string } }[]).map(({ user }) => user.id)

    it('returns every member', async () => {
      const [chunk] = await request({ query: '', limit: 0, nonce: 'n1' })
      expect(chunk).toMatchObject({
        guild_id: guildId,
        chunk_index: 0,
        chunk_count: 1,
        nonce: 'n1',
      })
      expect(userIds(chunk)).toEqual([botId, aliceId, bobId])
      expect(chunk).not.toHaveProperty('presences')
    })

    it('needs the GUILD_MEMBERS intent for the whole list', async () => {
      const intents = GatewayIntentBits.Guilds
      expect(await request({ query: '', limit: 0 }, intents)).toEqual([])
      const [chunk] = await request({ query: 'AL', limit: 5 }, intents)
      expect(userIds(chunk)).toEqual([aliceId])
    })

    it('returns members by ID and lists unknown ones', async () => {
      const [chunk] = await request({
        user_ids: [bobId, '5'],
        nonce: 'x'.repeat(33),
      })
      expect(userIds(chunk)).toEqual([bobId])
      expect(chunk.not_found).toEqual(['5'])
      expect(chunk).not.toHaveProperty('nonce')
    })

    it('splits large guilds into chunks', async () => {
      const addUser = scenario.db.prepare(
        "INSERT INTO users (id, username, bot) VALUES (?, 'user', 0)"
      )
      const addMember = scenario.db.prepare(
        'INSERT INTO guild_members (guild_id, user_id) VALUES (?, ?)'
      )
      scenario.db.transaction(() => {
        for (let index = 0; index < 1000; index++) {
          const id = String(2_000_000_000_000_000 + index)
          addUser.run(id)
          addMember.run(guildId, id)
        }
      })()
      const chunks = await request({ query: '', limit: 0 })
      expect(chunks.map((chunk) => userIds(chunk).length)).toEqual([1000, 3])
      expect(chunks[1]).toMatchObject({ chunk_index: 1, chunk_count: 2 })
    })

    it('includes presences on request', async () => {
      const [chunk] = await request({ query: '', limit: 0, presences: true })
      expect(chunk.presences).toEqual([
        {
          user: { id: botId },
          guild_id: guildId,
          status: 'online',
          activities: [],
          client_status: { web: 'online' },
        },
      ])
    })

    it('ignores guilds the bot is not in', async () => {
      expect(await request({ guild_id: '5', query: '', limit: 0 })).toEqual([])
    })
  })

  describe('Update Voice State (op 4)', () => {
    it('joins and leaves a voice channel', async () => {
      const client = await scenario.connect()
      client.send(GatewayOp.VoiceStateUpdate, {
        guild_id: guildId,
        channel_id: voiceChannelId,
        self_mute: false,
        self_deaf: true,
      })
      const joined = await client.take()
      expect(joined.map(({ t }) => t)).toEqual([
        'VOICE_STATE_UPDATE',
        'VOICE_CHANNEL_START_TIME_UPDATE',
        'VOICE_SERVER_UPDATE',
      ])
      expect(joined[0].d).toMatchObject({ user_id: botId, self_deaf: true })
      expect(joined[2].d).toMatchObject({ guild_id: guildId, endpoint: null })

      client.send(GatewayOp.VoiceStateUpdate, {
        guild_id: guildId,
        channel_id: null,
        self_mute: false,
        self_deaf: false,
      })
      const [left] = await client.take()
      expect(left.d).toMatchObject({ user_id: botId, channel_id: null })
    })

    it('ignores text channels and channels the bot may not connect to', async () => {
      await scenario.addBot('Bot plain', '71', 0n)
      const client = await scenario.connect({ token: 'Bot plain' })
      const join = (channelId: string): void => {
        client.send(GatewayOp.VoiceStateUpdate, {
          guild_id: guildId,
          channel_id: channelId,
        })
      }
      join(textChannelId)
      expect(await client.takeNames()).toEqual([])
      await scenario.rest(
        'PUT',
        `/channels/${voiceChannelId}/permissions/${guildId}`,
        { type: 0, allow: '0', deny: (1n << 20n).toString() }
      )
      await client.take()
      join(voiceChannelId)
      expect(await client.takeNames()).toEqual([])
    })
  })

  it('announces a changed presence (op 3)', async () => {
    const client = await scenario.connect()
    client.send(GatewayOp.PresenceUpdate, {
      since: null,
      activities: [{ name: 'Chess', type: 0 }],
      status: 'dnd',
      afk: false,
    })
    client.send(GatewayOp.PresenceUpdate, { status: 'invisible' })
    client.send(GatewayOp.PresenceUpdate, { status: 'nonsense' })
    const events = await client.take()
    expect(events.map(({ d }) => d)).toMatchObject([
      { status: 'dnd', activities: [{ name: 'Chess' }], guild_id: guildId },
      { status: 'offline', activities: [] },
    ])
  })

  it('returns the soundboard sounds of a guild (op 31)', async () => {
    const client = await scenario.connect()
    client.send(GatewayOp.RequestSoundboardSounds, {
      guild_ids: [guildId, '5'],
    })
    expect(await client.take()).toEqual([
      {
        t: 'SOUNDBOARD_SOUNDS',
        d: { guild_id: guildId, soundboard_sounds: [] },
      },
    ])
  })

  it('returns voice channel statuses (op 43)', async () => {
    const client = await scenario.connect()
    await scenario.rest('PUT', `/channels/${voiceChannelId}/voice-status`, {
      status: 'Playing',
    })
    await client.take()
    client.send(GatewayOp.RequestChannelInfo, {
      guild_id: guildId,
      fields: ['status'],
    })
    expect(await client.take()).toEqual([
      {
        t: 'CHANNEL_INFO',
        d: {
          guild_id: guildId,
          channels: [{ id: voiceChannelId, status: 'Playing' }],
        },
      },
    ])
  })
})

describe('Gateway sharding', () => {
  let scenario: GatewayScenario

  beforeEach(async () => {
    scenario = await createGatewayScenario()
  })

  afterEach(async () => {
    await scenario.close()
  })

  it('gives every shard only its own guilds and events', async () => {
    const owner = Number((BigInt(guildId) >> 22n) % 2n)
    const own = await scenario.open()
    const other = await scenario.open()
    for (const [client, shard] of [
      [own, owner],
      [other, 1 - owner],
    ] as const) {
      client.send(GatewayOp.Identify, {
        token: SCENARIO.token,
        intents: ALL_INTENTS,
        shard: [shard, 2],
      })
    }
    const [ready, guild] = await own.take()
    expect(ready.d).toMatchObject({
      shard: [owner, 2],
      guilds: [{ id: guildId, unavailable: true }],
    })
    expect(guild).toMatchObject({ t: 'GUILD_CREATE', d: { id: guildId } })
    const otherEvents = await other.take()
    expect(otherEvents.map(({ t }) => t)).toEqual(['READY'])
    expect(otherEvents[0].d.guilds).toEqual([])

    await scenario.rest('POST', `/channels/${textChannelId}/typing`)
    expect(await own.takeNames()).toEqual(['TYPING_START'])
    expect(await other.takeNames()).toEqual([])
  })
})

describe('Gateway close codes', () => {
  let scenario: GatewayScenario

  beforeEach(async () => {
    scenario = await createGatewayScenario()
  })

  afterEach(async () => {
    await scenario.close()
  })

  const identify = { token: SCENARIO.token, intents: 0 }

  it('closes unauthenticated connections that send commands', async () => {
    const client = await scenario.open()
    client.send(GatewayOp.RequestGuildMembers, { guild_id: guildId })
    expect(await client.closed).toBe(GatewayCloseCode.NotAuthenticated)
  })

  it('closes a connection that identifies twice', async () => {
    const client = await scenario.connect()
    client.send(GatewayOp.Identify, identify)
    expect(await client.closed).toBe(GatewayCloseCode.AlreadyAuthenticated)
  })

  it.each([[[2, 2]], [[-1, 2]], [['0', 1]], [[0]], ['0,1']])(
    'rejects the shard %j',
    async (shard) => {
      const client = await scenario.open()
      client.send(GatewayOp.Identify, { ...identify, shard })
      expect(await client.closed).toBe(GatewayCloseCode.InvalidShard)
    }
  )

  it('closes on an unknown opcode', async () => {
    const client = await scenario.connect()
    client.send(99, {})
    expect(await client.closed).toBe(GatewayCloseCode.UnknownOpcode)
  })

  it('closes on a payload that is not JSON', async () => {
    const client = await scenario.connect()
    client.sendRaw('{')
    expect(await client.closed).toBe(GatewayCloseCode.DecodeError)
  })

  it('closes when resuming with a sequence number that was never sent', async () => {
    const first = await scenario.open()
    first.send(GatewayOp.Identify, identify)
    const [ready] = await first.take()
    const second = await scenario.open()
    second.send(GatewayOp.Resume, {
      token: SCENARIO.token,
      session_id: ready.d.session_id,
      seq: 999,
    })
    expect(await second.closed).toBe(GatewayCloseCode.InvalidSeq)
  })
})

describe('Gateway rate limits', () => {
  let scenario: GatewayScenario

  beforeEach(async () => {
    scenario = await createGatewayScenario()
  })

  afterEach(async () => {
    await scenario.close()
  })

  const setEnabled = (enabled: boolean): Promise<unknown> =>
    scenario.rest('PUT', '/_test/rate-limits', { enabled })

  it('closes connections that send more than 120 events a minute', async () => {
    const client = await scenario.connect()
    await setEnabled(true)
    for (let count = 0; count < 119; count++) {
      client.send(GatewayOp.PresenceUpdate, { status: 'idle' })
    }
    await client.take()
    client.send(GatewayOp.PresenceUpdate, { status: 'idle' })
    expect(await client.closed).toBe(GatewayCloseCode.RateLimited)
  })

  it('allows one IDENTIFY in five seconds', async () => {
    await setEnabled(true)
    const identify = { token: SCENARIO.token, intents: 0 }
    const first = await scenario.open()
    first.send(GatewayOp.Identify, identify)
    expect(await first.takeNames()).toEqual(['READY'])
    const second = await scenario.open()
    second.send(GatewayOp.Identify, identify)
    expect(await second.takeNames()).toEqual([])
    expect(second.opcodes).toContain(GatewayOp.InvalidSession)
  })

  it('allows one request for all members of a guild in 30 seconds', async () => {
    const client = await scenario.connect()
    const request = (data: Record<string, unknown>): Promise<unknown[]> => {
      client.send(GatewayOp.RequestGuildMembers, { guild_id: guildId, ...data })
      return client.take()
    }
    const all = { query: '', limit: 0, nonce: 'n1' }
    const chunk = expect.objectContaining({
      t: 'GUILD_MEMBERS_CHUNK',
    }) as unknown
    expect(await request(all)).toEqual([chunk])
    expect(await request(all)).toEqual([chunk])

    await setEnabled(true)
    expect(await request(all)).toEqual([chunk])
    expect(await request(all)).toEqual([
      {
        t: 'RATE_LIMITED',
        d: {
          opcode: 8,
          retry_after: expect.toSatisfy(
            (seconds: number) => seconds > 25 && seconds <= 30
          ) as number,
          meta: { guild_id: guildId, nonce: 'n1' },
        },
      },
    ])
    expect(await request({ query: 'al', limit: 0 })).toEqual([chunk])
    expect(await request({ user_ids: [bobId] })).toEqual([chunk])
  })
})
