import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createGatewayScenario,
  SCENARIO,
  statusOf,
  type GatewayScenario,
  type RestResult,
} from '../test-gateway-scenario'
import type { PermissionName } from './context'

const { aliceId, bobId, botId, guildId, stageChannelId } = SCENARIO
const { textChannelId, voiceChannelId } = SCENARIO
const GUILD = `/guilds/${guildId}`
const TEXT = `/channels/${textChannelId}`
const VIEW_CHANNEL = (1n << 10n).toString()

const MISSING_ACCESS = {
  status: 403,
  body: { message: 'Missing Access', code: 50_001 },
}
const MISSING_PERMISSIONS = {
  status: 403,
  body: { message: 'Missing Permissions', code: 50_013 },
}

/** Answer of a request the acting user may make */
const allowed = { status: expect.toSatisfy((status) => status < 300) as number }

describe('permission checks', () => {
  let scenario: GatewayScenario

  beforeEach(async () => {
    scenario = await createGatewayScenario()
  })

  afterEach(async () => {
    await scenario.close()
  })

  /** Sends a request as bob, a member without special permissions */
  const asBob = (
    method: string,
    path: string,
    body?: unknown
  ): Promise<RestResult> => scenario.rest(method, path, body, { as: bobId })

  /** Creates something as the bot, which owns the guild */
  const create = async (
    path: string,
    body: unknown,
    as?: string
  ): Promise<string> => {
    const result = await scenario.rest('POST', path, body, { as })
    expect(result.status).toBeLessThan(300)
    return result.body.id as string
  }

  /** Sets a channel's overwrite for @everyone or for a member */
  const overwrite = (
    channelId: string,
    bits: { allow?: string; deny?: string },
    memberId?: string
  ): Promise<RestResult> =>
    scenario.rest(
      'PUT',
      `/channels/${channelId}/permissions/${memberId ?? guildId}`,
      { type: memberId === undefined ? 0 : 1, ...bits }
    )

  /** Takes permissions away from @everyone in the whole guild */
  const setEveryone = (permissions: bigint): Promise<RestResult> =>
    scenario.rest('PATCH', `${GUILD}/roles/${guildId}`, {
      permissions: permissions.toString(),
    })

  type Prepare = () => Promise<string> | string
  const cases: [
    string,
    PermissionName[],
    (id: string) => [string, string, unknown?],
    Prepare?,
  ][] = [
    [
      'guild settings',
      ['ManageGuild'],
      () => ['PATCH', GUILD, { name: 'New' }],
    ],
    ['audit log', ['ViewAuditLog'], () => ['GET', `${GUILD}/audit-logs`]],
    ['ban list', ['BanMembers'], () => ['GET', `${GUILD}/bans`]],
    ['ban list', ['ViewAuditLog'], () => ['GET', `${GUILD}/bans`]],
    ['ban', ['BanMembers'], () => ['PUT', `${GUILD}/bans/${aliceId}`]],
    ['kick', ['KickMembers'], () => ['DELETE', `${GUILD}/members/${aliceId}`]],
    [
      'bulk ban',
      ['BanMembers', 'ManageGuild'],
      () => ['POST', `${GUILD}/bulk-ban`, { user_ids: [aliceId] }],
    ],
    [
      'nickname',
      ['ManageNicknames'],
      () => ['PATCH', `${GUILD}/members/${aliceId}`, { nick: 'A' }],
    ],
    [
      'timeout',
      ['ModerateMembers'],
      () => [
        'PATCH',
        `${GUILD}/members/${aliceId}`,
        {
          communication_disabled_until: new Date(
            Date.now() + 60_000
          ).toISOString(),
        },
      ],
    ],
    ['new role', ['ManageRoles'], () => ['POST', `${GUILD}/roles`, {}]],
    [
      'new channel',
      ['ManageChannels'],
      () => ['POST', `${GUILD}/channels`, { name: 'new' }],
    ],
    [
      'channel change',
      ['ManageChannels'],
      () => ['PATCH', TEXT, { name: 'x' }],
    ],
    ['channel deletion', ['ManageChannels'], () => ['DELETE', TEXT]],
    [
      'overwrite',
      ['ManageRoles'],
      () => [
        'PUT',
        `${TEXT}/permissions/${aliceId}`,
        { type: 1, deny: VIEW_CHANNEL },
      ],
    ],
    ['webhooks', ['ManageWebhooks'], () => ['GET', `${GUILD}/webhooks`]],
    [
      'new webhook',
      ['ManageWebhooks'],
      () => ['POST', `${TEXT}/webhooks`, { name: 'Hook' }],
    ],
    [
      'webhook deletion',
      ['ManageWebhooks'],
      (id) => ['DELETE', `/webhooks/${id}`],
      () => create(`${TEXT}/webhooks`, { name: 'Hook' }),
    ],
    [
      'AutoMod rules',
      ['ManageGuild'],
      () => ['GET', `${GUILD}/auto-moderation/rules`],
    ],
    [
      'AutoMod rule with a timeout',
      ['ManageGuild', 'ModerateMembers'],
      () => [
        'POST',
        `${GUILD}/auto-moderation/rules`,
        {
          name: 'Rule',
          event_type: 1,
          trigger_type: 1,
          trigger_metadata: { keyword_filter: ['bad'] },
          actions: [{ type: 3, metadata: { duration_seconds: 60 } }],
        },
      ],
    ],
    [
      'message of somebody else',
      ['ManageMessages'],
      (id) => ['DELETE', `${TEXT}/messages/${id}`],
      () => create(`${TEXT}/messages`, { content: 'hi' }),
    ],
    [
      'flags of a message of somebody else',
      ['ManageMessages'],
      (id) => ['PATCH', `${TEXT}/messages/${id}`, { flags: 4 }],
      () => create(`${TEXT}/messages`, { content: 'hi' }),
    ],
    [
      'pin',
      ['PinMessages'],
      (id) => ['PUT', `${TEXT}/messages/pins/${id}`],
      () => create(`${TEXT}/messages`, { content: 'hi' }),
    ],
    [
      'text-to-speech',
      ['SendTTSMessages'],
      () => ['POST', `${TEXT}/messages`, { content: 'hi', tts: true }],
    ],
    [
      'thread of somebody else',
      ['ManageThreads'],
      (id) => ['PATCH', `/channels/${id}`, { name: 'renamed' }],
      () => create(`${TEXT}/threads`, { name: 'thread', type: 11 }),
    ],
    [
      'archived private threads',
      ['ManageThreads'],
      () => ['GET', `${TEXT}/threads/archived/private`],
    ],
    [
      'event',
      ['CreateEvents'],
      () => [
        'POST',
        `${GUILD}/scheduled-events`,
        {
          name: 'Event',
          entity_type: 3,
          entity_metadata: { location: 'Here' },
          privacy_level: 2,
          scheduled_start_time: '2099-01-01T00:00:00Z',
          scheduled_end_time: '2099-01-02T00:00:00Z',
        },
      ],
    ],
    [
      'stage',
      ['ManageChannels', 'MuteMembers', 'MoveMembers'],
      () => [
        'POST',
        '/stage-instances',
        { channel_id: stageChannelId, topic: 'Talk' },
      ],
    ],
    ['prune', ['ManageGuild', 'KickMembers'], () => ['GET', `${GUILD}/prune`]],
    ['channel invites', ['ManageChannels'], () => ['GET', `${TEXT}/invites`]],
    ['guild invites', ['ManageGuild'], () => ['GET', `${GUILD}/invites`]],
  ]

  it.each(cases)(
    '%s needs %j',
    async (_name, permissions, request, prepare) => {
      const id = (await prepare?.()) ?? ''
      const denied = await asBob(...request(id))
      expect(denied).toEqual(MISSING_PERMISSIONS)
      for (const permission of permissions) {
        await scenario.grant(bobId, permission)
      }
      expect(await asBob(...request(id))).toMatchObject(allowed)
    }
  )

  describe('access', () => {
    it('hides guilds the bot is not in', async () => {
      await scenario.rest('POST', '/_test/setup', { token: 'Bot foreign' })
      const options = { token: 'Bot foreign' }
      expect(
        await scenario.rest('GET', GUILD, undefined, options)
      ).toMatchObject({ status: 404, body: { code: 10_004 } })
      for (const path of [`${GUILD}/members`, `${GUILD}/roles`, TEXT]) {
        expect(await scenario.rest('GET', path, undefined, options)).toEqual(
          MISSING_ACCESS
        )
      }
    })

    it('reports channels that cannot be viewed as missing access', async () => {
      await overwrite(textChannelId, { deny: VIEW_CHANNEL })
      expect(await asBob('GET', TEXT)).toEqual(MISSING_ACCESS)
      expect(
        await asBob('POST', `${TEXT}/messages`, { content: 'hi' })
      ).toEqual(MISSING_ACCESS)
      await overwrite(textChannelId, { allow: VIEW_CHANNEL }, bobId)
      expect(await asBob('GET', TEXT)).toMatchObject(allowed)
    })

    it('needs CONNECT in voice channels', async () => {
      await scenario.grant(bobId, 'ManageChannels')
      await overwrite(voiceChannelId, { deny: (1n << 20n).toString() })
      const path = `/channels/${voiceChannelId}`
      expect(await asBob('PATCH', path, { name: 'x' })).toEqual(MISSING_ACCESS)
      expect(await asBob('GET', path)).toMatchObject(allowed)
    })

    it('hides private threads from other members', async () => {
      const id = await create(`${TEXT}/threads`, { name: 'p', type: 12 })
      expect(await asBob('GET', `/channels/${id}`)).toEqual(MISSING_ACCESS)
      await scenario.rest('PUT', `/channels/${id}/thread-members/${bobId}`)
      expect(await asBob('GET', `/channels/${id}`)).toMatchObject(allowed)
    })

    it('answers unknown resources with 404 before checking permissions', async () => {
      expect(await asBob('DELETE', '/channels/1')).toMatchObject({
        status: 404,
        body: { code: 10_003 },
      })
      expect(await asBob('PATCH', '/guilds/1', {})).toMatchObject({
        status: 404,
        body: { code: 10_004 },
      })
    })

    it('lets the bot use endpoints without a guild', async () => {
      expect(await statusOf(scenario.rest('GET', '/users/@me'))).toBe(200)
    })
  })

  describe('messages', () => {
    const EVERYTHING_BUT = (bit: bigint): bigint =>
      ((1n << 10n) | (1n << 11n) | (1n << 14n) | (1n << 15n) | (1n << 16n)) &
      ~(1n << bit)

    it.each([
      ['a message', 11n, { content: 'hi' }],
      ['an embed', 14n, { embeds: [{ title: 'hi' }] }],
      [
        'a poll',
        49n,
        {
          poll: {
            question: { text: 'Why?' },
            answers: [{ poll_media: { text: 'Because' } }],
          },
        },
      ],
    ])('needs permission for %s', async (_name, bit, body) => {
      await setEveryone(EVERYTHING_BUT(bit))
      expect(await asBob('POST', `${TEXT}/messages`, body)).toEqual(
        MISSING_PERMISSIONS
      )
      await setEveryone(EVERYTHING_BUT(bit) | (1n << bit))
      expect(await asBob('POST', `${TEXT}/messages`, body)).toMatchObject(
        allowed
      )
    })

    it('needs permission for files', async () => {
      const send = (): Promise<RestResult> => {
        const form = new FormData()
        form.set('payload_json', JSON.stringify({ content: 'hi' }))
        form.set('files[0]', new Blob(['hi']), 'hi.txt')
        return asBob('POST', `${TEXT}/messages`, form)
      }
      await setEveryone(EVERYTHING_BUT(15n))
      expect(await send()).toEqual(MISSING_PERMISSIONS)
      await setEveryone(EVERYTHING_BUT(0n))
      const { status, body } = await send()
      expect(status).toBe(200)
      expect(body.attachments).toHaveLength(1)
    })

    it('returns no history and rejects replies without READ_MESSAGE_HISTORY', async () => {
      const id = await create(`${TEXT}/messages`, { content: 'hi' })
      await scenario.rest('PUT', `${TEXT}/messages/pins/${id}`)
      await setEveryone(EVERYTHING_BUT(16n))
      expect(await asBob('GET', `${TEXT}/messages`)).toEqual({
        status: 200,
        body: [],
      })
      expect(await asBob('GET', `${TEXT}/messages/pins`)).toEqual({
        status: 200,
        body: { items: [], has_more: false },
      })
      expect(await asBob('GET', `${TEXT}/messages/${id}`)).toEqual(
        MISSING_PERMISSIONS
      )
      expect(
        await asBob('POST', `${TEXT}/messages`, {
          content: 're',
          message_reference: { message_id: id },
        })
      ).toMatchObject({ status: 400, body: { code: 160_002 } })
    })

    it('lets members add existing reactions, but no new ones', async () => {
      const id = await create(`${TEXT}/messages`, { content: 'hi' })
      const react = (emoji: string): string =>
        `${TEXT}/messages/${id}/reactions/${encodeURIComponent(emoji)}/@me`
      await scenario.rest('PUT', react('👍'))
      await setEveryone(EVERYTHING_BUT(6n))
      expect(await asBob('PUT', react('👍'))).toMatchObject(allowed)
      expect(await asBob('PUT', react('🎉'))).toEqual(MISSING_PERMISSIONS)
    })

    it('never lets anybody edit the text of others', async () => {
      const id = await create(`${TEXT}/messages`, { content: 'hi' }, aliceId)
      expect(
        await scenario.rest('PATCH', `${TEXT}/messages/${id}`, { content: 'x' })
      ).toMatchObject({ status: 403, body: { code: 50_005 } })
    })

    it('protects archived and locked threads', async () => {
      const id = await create(`${TEXT}/threads`, { name: 't', type: 11 })
      const messageId = await create(
        `/channels/${id}/messages`,
        { content: 'hi' },
        bobId
      )
      await scenario.rest('PATCH', `/channels/${id}`, {
        archived: true,
        locked: true,
      })
      expect(
        await asBob('PATCH', `/channels/${id}/messages/${messageId}`, {
          content: 'x',
        })
      ).toMatchObject({ status: 400, body: { code: 50_083 } })
      expect(
        await asBob('POST', `/channels/${id}/messages`, { content: 'x' })
      ).toMatchObject({ status: 403, body: { code: 160_005 } })
      expect(
        await asBob('PATCH', `/channels/${id}`, { archived: false })
      ).toEqual(MISSING_PERMISSIONS)
      const reopened = { archived: false, locked: false }
      await scenario.rest('PATCH', `/channels/${id}`, reopened)
      await scenario.rest('PATCH', `/channels/${id}`, { archived: true })
      expect(
        await asBob('PATCH', `/channels/${id}`, { archived: false })
      ).toMatchObject(allowed)
    })

    it('unarchives a thread somebody writes in', async () => {
      const id = await create(`${TEXT}/threads`, { name: 't', type: 11 })
      await scenario.rest('PATCH', `/channels/${id}`, { archived: true })
      await create(`/channels/${id}/messages`, { content: 'hi' }, bobId)
      const { body } = await scenario.rest('GET', `/channels/${id}`)
      expect(body.thread_metadata).toMatchObject({ archived: false })
    })

    it('lets the creator of a thread rename and archive it', async () => {
      const id = await create(
        `${TEXT}/threads`,
        { name: 'mine', type: 11 },
        bobId
      )
      const path = `/channels/${id}`
      expect(await asBob('PATCH', path, { locked: true })).toEqual(
        MISSING_PERMISSIONS
      )
      expect(
        await asBob('PATCH', path, { name: 'new', archived: true })
      ).toMatchObject(allowed)
      expect(await asBob('DELETE', path)).toEqual(MISSING_PERMISSIONS)
    })
  })

  describe('role hierarchy', () => {
    /** Moves a role */
    const move = (id: string, position: number): Promise<RestResult> =>
      scenario.rest('PATCH', `${GUILD}/roles`, [{ id, position }])

    it('creates roles at the bottom', async () => {
      const first = await scenario.rest('POST', `${GUILD}/roles`, {})
      const second = await scenario.rest('POST', `${GUILD}/roles`, {})
      expect([first.body.position, second.body.position]).toEqual([1, 1])
    })

    it('only lets members act on members below them', async () => {
      const bobRole = await scenario.grant(
        bobId,
        'KickMembers',
        'BanMembers',
        'ManageGuild',
        'ManageNicknames'
      )
      const aliceRole = await scenario.grant(aliceId, 'KickMembers')
      await move(aliceRole, 2)
      const path = `${GUILD}/members/${aliceId}`
      const ban = `${GUILD}/bans/${aliceId}`
      expect(await asBob('DELETE', path)).toEqual(MISSING_PERMISSIONS)
      expect(await asBob('PATCH', path, { nick: 'A' })).toEqual(
        MISSING_PERMISSIONS
      )
      expect(await asBob('PUT', ban)).toEqual(MISSING_PERMISSIONS)
      expect(
        await asBob('POST', `${GUILD}/bulk-ban`, { user_ids: [aliceId, '1'] })
      ).toMatchObject({ status: 400, body: { code: 500_000 } })

      await move(bobRole, 3)
      expect(await asBob('PATCH', path, { nick: 'A' })).toMatchObject(allowed)
      expect(await asBob('PUT', ban)).toMatchObject(allowed)
    })

    it('protects the owner from everybody', async () => {
      await scenario.grant(bobId, 'Administrator')
      const path = `${GUILD}/members/${botId}`
      expect(await asBob('DELETE', path)).toEqual(MISSING_PERMISSIONS)
      expect(await asBob('PUT', `${GUILD}/bans/${botId}`)).toEqual(
        MISSING_PERMISSIONS
      )
    })

    it('does not time out administrators', async () => {
      await scenario.grant(aliceId, 'Administrator')
      expect(
        await scenario.rest('PATCH', `${GUILD}/members/${aliceId}`, {
          communication_disabled_until: new Date(
            Date.now() + 60_000
          ).toISOString(),
        })
      ).toEqual(MISSING_PERMISSIONS)
    })

    it('only lets members manage roles below their own', async () => {
      const own = await scenario.grant(bobId, 'ManageRoles')
      await move(own, 5)
      const low = await create(`${GUILD}/roles`, { name: 'low' })
      const high = await create(`${GUILD}/roles`, { name: 'high' })
      await move(high, 6)
      const assign = (id: string): Promise<RestResult> =>
        asBob('PUT', `${GUILD}/members/${aliceId}/roles/${id}`)
      const rename = (id: string): Promise<RestResult> =>
        asBob('PATCH', `${GUILD}/roles/${id}`, { name: 'x' })
      const moveAsBob = (id: string, position: number): Promise<RestResult> =>
        asBob('PATCH', `${GUILD}/roles`, [{ id, position }])

      expect(await assign(high)).toEqual(MISSING_PERMISSIONS)
      expect(await assign(own)).toEqual(MISSING_PERMISSIONS)
      expect(await assign(low)).toMatchObject(allowed)
      expect(await rename(high)).toEqual(MISSING_PERMISSIONS)
      expect(await rename(own)).toEqual(MISSING_PERMISSIONS)
      expect(await rename(low)).toMatchObject(allowed)
      expect(await moveAsBob(low, 5)).toEqual(MISSING_PERMISSIONS)
      expect(await moveAsBob(high, 1)).toEqual(MISSING_PERMISSIONS)
      expect(await moveAsBob(low, 4)).toMatchObject(allowed)

      const member = `${GUILD}/members/${aliceId}`
      expect(await asBob('PATCH', member, { roles: [low, high] })).toEqual(
        MISSING_PERMISSIONS
      )
      expect(await asBob('PATCH', member, { roles: [] })).toMatchObject(allowed)
      expect(await asBob('DELETE', `${GUILD}/roles/${high}`)).toEqual(
        MISSING_PERMISSIONS
      )
    })

    it('only lets members hand out permissions they have', async () => {
      const own = await scenario.grant(bobId, 'ManageRoles')
      await move(own, 5)
      const low = await create(`${GUILD}/roles`, {
        name: 'low',
        permissions: '2',
      })
      const ban = (1n << 2n).toString()
      expect(
        await asBob('POST', `${GUILD}/roles`, { permissions: ban })
      ).toEqual(MISSING_PERMISSIONS)
      expect(
        await asBob('PATCH', `${GUILD}/roles/${low}`, { permissions: ban })
      ).toEqual(MISSING_PERMISSIONS)
      // Permissions the role already had are not granted by the request.
      expect(
        await asBob('PATCH', `${GUILD}/roles/${low}`, {
          permissions: (2n | (1n << 28n)).toString(),
        })
      ).toMatchObject(allowed)
      expect(
        await asBob('PUT', `${TEXT}/permissions/${aliceId}`, {
          type: 1,
          allow: ban,
        })
      ).toEqual(MISSING_PERMISSIONS)
    })

    it('lets a channel overwrite with MANAGE_ROLES change every bit', async () => {
      const manageRoles = (1n << 28n).toString()
      await overwrite(textChannelId, { allow: manageRoles }, bobId)
      expect(
        await asBob('PUT', `${TEXT}/permissions/${aliceId}`, {
          type: 1,
          deny: (1n << 13n).toString(),
        })
      ).toMatchObject(allowed)
    })
  })

  describe('voice', () => {
    it('needs a connected target', async () => {
      await scenario.grant(bobId, 'MuteMembers', 'MoveMembers')
      const path = `${GUILD}/members/${aliceId}`
      for (const body of [{ mute: true }, { channel_id: null }]) {
        expect(await asBob('PATCH', path, body)).toEqual({
          status: 400,
          body: {
            message: 'Target user is not connected to voice.',
            code: 40_032,
          },
        })
      }
      await scenario.rest('PUT', `/_test${GUILD}/voice-states/${aliceId}`, {
        channel_id: voiceChannelId,
      })
      expect(await asBob('PATCH', path, { mute: true })).toMatchObject(allowed)
      expect(await asBob('PATCH', path, { deaf: true })).toEqual(
        MISSING_PERMISSIONS
      )
      expect(await asBob('PATCH', path, { channel_id: null })).toMatchObject(
        allowed
      )
    })

    it('answers unknown voice states', async () => {
      expect(
        await asBob('GET', `${GUILD}/voice-states/${aliceId}`)
      ).toMatchObject({ status: 404, body: { code: 10_065 } })
    })
  })

  describe('timeouts', () => {
    const setTimeoutEnd = (until: Date | null): Promise<RestResult> =>
      scenario.rest('PATCH', `${GUILD}/members/${bobId}`, {
        communication_disabled_until: until?.toISOString() ?? null,
      })

    it('silences members until the timeout is over', async () => {
      const id = await create(`${TEXT}/messages`, { content: 'hi' })
      await setTimeoutEnd(new Date(Date.now() + 60_000))
      const send = (): Promise<RestResult> =>
        asBob('POST', `${TEXT}/messages`, { content: 'hi' })
      expect(await send()).toEqual(MISSING_PERMISSIONS)
      expect(await asBob('GET', `${TEXT}/messages/${id}`)).toMatchObject(
        allowed
      )
      await setTimeoutEnd(null)
      expect(await send()).toMatchObject(allowed)
      await setTimeoutEnd(new Date(Date.now() - 1000))
      expect(await send()).toMatchObject(allowed)
    })

    it('lasts at most 28 days', async () => {
      const tooLong = await setTimeoutEnd(
        new Date(Date.now() + 29 * 86_400_000)
      )
      expect(tooLong).toMatchObject({
        status: 400,
        body: { code: 50_035 },
      })
      expect(
        await setTimeoutEnd(new Date(Date.now() + 28 * 86_400_000))
      ).toMatchObject(allowed)
      expect(
        await scenario.rest('PATCH', `${GUILD}/members/${bobId}`, {
          communication_disabled_until: 'soon',
        })
      ).toMatchObject({ status: 400, body: { code: 50_035 } })
    })
  })

  describe('set up bots', () => {
    /** Sets up a bot with limited permissions in a guild of its own */
    const setUp = async (guild: Record<string, unknown>): Promise<string> => {
      const { body } = await scenario.rest('POST', '/_test/setup', {
        token: 'Bot limited',
        user: { id: '55', username: 'Limited' },
        guilds: [{ id: '50', name: 'Limited', ...guild }],
      })
      return (body.guilds as { owner_id: string }[])[0].owner_id
    }
    const limited = (
      method: string,
      path: string,
      body?: unknown
    ): Promise<RestResult> =>
      scenario.rest(method, path, body, { token: 'Bot limited' })

    it('owns the guild by default', async () => {
      expect(await setUp({})).toBe('55')
      expect(await limited('PATCH', '/guilds/50', {})).toMatchObject(allowed)
    })

    it('gets a managed role with the given permissions', async () => {
      const ownerId = await setUp({
        bot_permissions: (1n << 28n).toString(),
      })
      expect(ownerId).not.toBe('55')
      const { body } = await limited('GET', '/guilds/50/roles')
      const roles = body as unknown as Record<string, unknown>[]
      const managed = roles.find((role) => role.managed)
      expect(managed).toMatchObject({
        name: 'Limited',
        permissions: '268435456',
        tags: { bot_id: '55' },
      })
      expect(await limited('PATCH', '/guilds/50', {})).toEqual(
        MISSING_PERMISSIONS
      )

      // A role the bot creates is below its own, so it can assign it.
      const role = await limited('POST', '/guilds/50/roles', {
        name: 'new',
        permissions: '0',
      })
      const assign = (id: unknown): Promise<RestResult> =>
        limited('PUT', `/guilds/50/members/${ownerId}/roles/${String(id)}`)
      expect(await assign(role.body.id)).toMatchObject(allowed)
      expect(await assign(managed?.id)).toEqual(MISSING_PERMISSIONS)
    })

    it('uses the given owner', async () => {
      expect(await setUp({ owner_id: '56' })).toBe('56')
      expect(await statusOf(limited('GET', '/guilds/50/members/56'))).toBe(200)
      expect(await limited('PATCH', '/guilds/50', {})).toEqual(
        MISSING_PERMISSIONS
      )
    })
  })
})
