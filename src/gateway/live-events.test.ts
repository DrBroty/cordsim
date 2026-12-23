import { GatewayIntentBits } from 'discord-api-types/v10'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createGatewayScenario,
  SCENARIO,
  statusOf,
  type GatewayScenario,
  type ReceivedEvent,
  type RecordingClient,
  type RestResult,
} from '../test-gateway-scenario'

const {
  aliceId,
  bobId,
  botId,
  guildId,
  stageChannelId,
  textChannelId,
  voiceChannelId,
} = SCENARIO
const GUILD = `/guilds/${guildId}`
const AUDIT = 'GUILD_AUDIT_LOG_ENTRY_CREATE'
const VIEW_CHANNEL = 1n << 10n
const VIEW_AUDIT_LOG = 1n << 7n

/** Finds the first event with the given name */
function find(events: ReceivedEvent[], name: string): Record<string, unknown> {
  const event = events.find(({ t }) => t === name)
  if (!event) throw new Error(`${name} was not received`)
  return event.d
}

describe('live Gateway events', () => {
  let scenario: GatewayScenario
  let client: RecordingClient

  beforeEach(async () => {
    scenario = await createGatewayScenario()
    client = await scenario.connect()
  })

  afterEach(async () => {
    await scenario.close()
  })

  /** Creates an entity and drops the events this causes */
  const create = async (
    path: string,
    body: unknown,
    as?: string
  ): Promise<string> => {
    const { body: created } = await scenario.rest('POST', path, body, { as })
    await client.take()
    return created.id as string
  }

  describe('bans', () => {
    it('announces a ban, the removed member, deleted messages and the log entry', async () => {
      const messageId = await create(
        `/channels/${textChannelId}/messages`,
        { content: 'spam' },
        aliceId
      )
      await scenario.grant(bobId, 'BanMembers')
      await client.take()
      const { status } = await scenario.rest(
        'PUT',
        `${GUILD}/bans/${aliceId}`,
        { delete_message_seconds: 3600 },
        { reason: 'Werbung für Kekse 🍪', as: bobId }
      )
      expect(status).toBe(204)

      const events = await client.take()
      expect(events.map(({ t }) => t)).toEqual([
        'GUILD_BAN_ADD',
        'GUILD_MEMBER_REMOVE',
        'MESSAGE_DELETE_BULK',
        AUDIT,
      ])
      expect(find(events, 'GUILD_BAN_ADD')).toMatchObject({
        guild_id: guildId,
        user: { id: aliceId, username: 'alice' },
      })
      expect(find(events, 'MESSAGE_DELETE_BULK')).toEqual({
        ids: [messageId],
        channel_id: textChannelId,
        guild_id: guildId,
      })
      expect(find(events, AUDIT)).toMatchObject({
        guild_id: guildId,
        action_type: 22,
        user_id: bobId,
        target_id: aliceId,
        reason: 'Werbung für Kekse 🍪',
      })
    })

    it('announces a removed ban', async () => {
      await scenario.rest('PUT', `${GUILD}/bans/${aliceId}`)
      await client.take()
      await scenario.rest('DELETE', `${GUILD}/bans/${aliceId}`)
      const events = await client.take()
      expect(events.map(({ t }) => t)).toEqual(['GUILD_BAN_REMOVE', AUDIT])
      expect(find(events, AUDIT)).toMatchObject({ action_type: 23 })
    })

    it('bans several users at once and lists the ones it could not ban', async () => {
      const result = await scenario.rest('POST', `${GUILD}/bulk-ban`, {
        user_ids: [aliceId, botId, '99'],
      })
      expect(result.body).toEqual({
        banned_users: [aliceId],
        failed_users: [botId, '99'],
      })
      expect(await client.takeNames()).toEqual([
        'GUILD_BAN_ADD',
        'GUILD_MEMBER_REMOVE',
        AUDIT,
      ])
      const again = await scenario.rest('POST', `${GUILD}/bulk-ban`, {
        user_ids: [aliceId],
      })
      expect(again).toEqual({
        status: 400,
        body: { message: 'Failed to ban users', code: 500_000 },
      })
    })

    it('only tells bots that may ban members or view the audit log', async () => {
      await scenario.addBot('Bot plain', '71', VIEW_CHANNEL)
      await scenario.addBot('Bot auditor', '72', VIEW_AUDIT_LOG)
      const plain = await scenario.connect({ token: 'Bot plain' })
      const auditor = await scenario.connect({ token: 'Bot auditor' })
      await scenario.rest('PUT', `${GUILD}/bans/${aliceId}`)
      expect(await plain.takeNames()).toEqual(['GUILD_MEMBER_REMOVE'])
      expect(await auditor.takeNames()).toEqual([
        'GUILD_BAN_ADD',
        'GUILD_MEMBER_REMOVE',
        AUDIT,
      ])
    })
  })

  describe('voice', () => {
    const statePath = `/_test${GUILD}/voice-states/${bobId}`

    it('announces joining, moving and leaving', async () => {
      await scenario.rest('PUT', statePath, {
        channel_id: voiceChannelId,
        self_mute: true,
      })
      const joined = await client.take()
      expect(joined.map(({ t }) => t)).toEqual([
        'VOICE_STATE_UPDATE',
        'VOICE_CHANNEL_START_TIME_UPDATE',
      ])
      expect(joined[0].d).toMatchObject({
        guild_id: guildId,
        channel_id: voiceChannelId,
        user_id: bobId,
        self_mute: true,
        member: { user: { id: bobId } },
      })

      await scenario.rest('PATCH', `${GUILD}/members/${bobId}`, {
        channel_id: stageChannelId,
      })
      const moved = await client.take()
      expect(find(moved, 'VOICE_STATE_UPDATE')).toMatchObject({
        channel_id: stageChannelId,
        session_id: joined[0].d.session_id,
        suppress: true,
      })
      expect(find(moved, AUDIT)).toMatchObject({
        action_type: 26,
        options: { channel_id: stageChannelId, count: '1' },
      })
      expect(moved.map(({ t }) => t)).not.toContain('GUILD_MEMBER_UPDATE')

      expect(await statusOf(scenario.rest('DELETE', statePath))).toBe(204)
      const left = await client.take()
      expect(find(left, 'VOICE_STATE_UPDATE')).toMatchObject({
        channel_id: null,
        user_id: bobId,
      })
      expect(await statusOf(scenario.rest('DELETE', statePath))).toBe(404)
    })

    it('announces a server mute and disconnects everybody from a deleted channel', async () => {
      await scenario.rest('PUT', statePath, { channel_id: voiceChannelId })
      await client.take()
      await scenario.rest('PATCH', `${GUILD}/members/${bobId}`, { mute: true })
      const muted = await client.take()
      expect(muted.map(({ t }) => t)).toEqual([
        'GUILD_MEMBER_UPDATE',
        AUDIT,
        'VOICE_STATE_UPDATE',
      ])
      expect(muted[2].d).toMatchObject({ mute: true, self_mute: false })

      await scenario.rest('DELETE', `/channels/${voiceChannelId}`)
      const deleted = await client.take()
      expect(find(deleted, 'VOICE_STATE_UPDATE').channel_id).toBeNull()
      expect(find(deleted, 'CHANNEL_DELETE').id).toBe(voiceChannelId)
    })

    it('rejects unknown members and channels', async () => {
      const unknownMember = await scenario.rest(
        'PUT',
        `/_test${GUILD}/voice-states/5`,
        { channel_id: voiceChannelId }
      )
      expect(unknownMember.body.reason).toBe('unknown_member')
      const textChannel = await scenario.rest('PUT', statePath, {
        channel_id: textChannelId,
      })
      expect(textChannel.body.reason).toBe('unknown_channel')
      const notConnected = await scenario.rest('PUT', statePath, {
        self_mute: true,
      })
      expect(notConnected.status).toBe(404)
    })
  })

  describe('visibility', () => {
    const denyEveryone = { type: 0, allow: '0', deny: VIEW_CHANNEL.toString() }

    it('hides a channel from bots that cannot view it', async () => {
      await scenario.addBot('Bot plain', '71', 0n)
      const plain = await scenario.connect({ token: 'Bot plain' })
      const overwrite = `/channels/${textChannelId}/permissions/${guildId}`
      await scenario.rest('PUT', overwrite, denyEveryone)
      const [hidden] = await plain.take()
      expect(hidden).toMatchObject({
        t: 'CHANNEL_UPDATE',
        d: { id: textChannelId, name: '___hidden___', flags: 131_072 },
      })
      await scenario.rest('POST', `/channels/${textChannelId}/messages`, {
        content: 'secret',
      })
      expect(await plain.takeNames()).toEqual([])
      expect(await client.takeNames()).toContain('MESSAGE_CREATE')

      const list = await scenario.rest('GET', `${GUILD}/channels`, undefined, {
        token: 'Bot plain',
      })
      expect(
        (list.body as unknown as { id: string }[]).map(({ id }) => id)
      ).toEqual([voiceChannelId, stageChannelId])

      await scenario.rest('DELETE', overwrite)
      const regained = await plain.take()
      expect(regained.map(({ t }) => t)).toEqual([
        'CHANNEL_UPDATE',
        'THREAD_LIST_SYNC',
      ])
      expect(regained[0].d).toMatchObject({ name: 'general' })
    })

    it('withholds message content without the MESSAGE_CONTENT intent', async () => {
      const blind = await scenario.connect({
        intents: GatewayIntentBits.GuildMessages,
      })
      await create(
        `/channels/${textChannelId}/messages`,
        { content: 'hello' },
        aliceId
      )
      const [plain] = await blind.take()
      expect(plain.d).toMatchObject({ content: '', author: { id: aliceId } })
      await create(
        `/channels/${textChannelId}/messages`,
        { content: `hello <@${botId}>` },
        aliceId
      )
      const [mentioning] = await blind.take()
      expect(mentioning.d.content).toBe(`hello <@${botId}>`)
    })
  })

  describe('messages', () => {
    it('logs a message deleted by another user, but not by a bot', async () => {
      const path = `/channels/${textChannelId}/messages`
      const first = await create(path, { content: 'one' }, aliceId)
      const second = await create(path, { content: 'two' }, aliceId)
      const third = await create(path, { content: 'three' }, aliceId)
      await scenario.grant(bobId, 'ManageMessages')
      await client.take()
      await scenario.rest('DELETE', `${path}/${first}`)
      expect(await client.takeNames()).toEqual(['MESSAGE_DELETE'])
      await scenario.rest('DELETE', `${path}/${second}`, undefined, {
        as: aliceId,
      })
      expect(await client.takeNames()).toEqual(['MESSAGE_DELETE'])
      await scenario.rest('DELETE', `${path}/${third}`, undefined, {
        as: bobId,
      })
      const events = await client.take()
      expect(find(events, AUDIT)).toMatchObject({
        action_type: 72,
        user_id: bobId,
        target_id: aliceId,
        options: { channel_id: textChannelId, count: '1' },
      })
    })

    it('sends a partial member without the user', async () => {
      await scenario.rest(
        'POST',
        `/channels/${textChannelId}/messages`,
        { content: `hi <@${bobId}>` },
        { as: aliceId }
      )
      const [{ d }] = await client.take()
      expect(d.member).toMatchObject({ roles: [], mute: false })
      expect(d.member).not.toHaveProperty('user')
      const [mention] = d.mentions as Record<string, unknown>[]
      expect(mention).toMatchObject({ id: bobId, member: { nick: null } })
    })

    it('announces a pin with a system message', async () => {
      const id = await create(`/channels/${textChannelId}/messages`, {
        content: 'pin me',
      })
      await scenario.rest(
        'PUT',
        `/channels/${textChannelId}/messages/pins/${id}`
      )
      const events = await client.take()
      expect(events.map(({ t }) => t)).toEqual([
        'MESSAGE_UPDATE',
        'CHANNEL_PINS_UPDATE',
        AUDIT,
        'MESSAGE_CREATE',
      ])
      expect(events[0].d).toMatchObject({ id, pinned: true })
      expect(events[3].d).toMatchObject({
        type: 6,
        message_reference: { channel_id: textChannelId, message_id: id },
      })
    })
  })

  describe('everything else', () => {
    /** What a request has to cause: event names in order */
    const cases: [
      string,
      (rest: GatewayScenario['rest']) => Promise<RestResult>,
      string[],
    ][] = [
      [
        'typing',
        (rest) => rest('POST', `/channels/${textChannelId}/typing`),
        ['TYPING_START'],
      ],
      [
        'a kicked member',
        (rest) => rest('DELETE', `${GUILD}/members/${bobId}`),
        ['GUILD_MEMBER_REMOVE', AUDIT],
      ],
      [
        'a timeout',
        (rest) =>
          rest('PATCH', `${GUILD}/members/${bobId}`, {
            communication_disabled_until: new Date(
              Date.now() + 60_000
            ).toISOString(),
          }),
        ['GUILD_MEMBER_UPDATE', AUDIT],
      ],
      [
        'an unchanged member',
        (rest) => rest('PATCH', `${GUILD}/members/${bobId}`, { nick: null }),
        [],
      ],
      [
        'a new role',
        (rest) => rest('POST', `${GUILD}/roles`, { name: 'Mod' }),
        ['GUILD_ROLE_CREATE', AUDIT],
      ],
      [
        'a new channel',
        (rest) => rest('POST', `${GUILD}/channels`, { name: 'new', type: 0 }),
        ['CHANNEL_CREATE', AUDIT],
      ],
      [
        'moved channels',
        (rest) =>
          rest('PATCH', `${GUILD}/channels`, [
            { id: textChannelId, position: 7 },
          ]),
        ['CHANNEL_UPDATE', AUDIT],
      ],
      [
        'a changed guild',
        (rest) => rest('PATCH', GUILD, { name: 'Renamed' }),
        ['GUILD_UPDATE', AUDIT],
      ],
      [
        'a new webhook',
        (rest) =>
          rest('POST', `/channels/${textChannelId}/webhooks`, { name: 'Hook' }),
        ['WEBHOOKS_UPDATE', AUDIT],
      ],
      [
        'a new invite',
        (rest) => rest('POST', `/channels/${textChannelId}/invites`, {}),
        ['INVITE_CREATE', AUDIT],
      ],
      [
        'a new thread',
        (rest) =>
          rest('POST', `/channels/${textChannelId}/threads`, {
            name: 'Thread',
            type: 11,
          }),
        ['THREAD_CREATE', 'THREAD_MEMBERS_UPDATE', AUDIT],
      ],
      [
        'a started stage',
        (rest) =>
          rest('POST', '/stage-instances', {
            channel_id: stageChannelId,
            topic: 'Talk',
          }),
        ['STAGE_INSTANCE_CREATE', AUDIT],
      ],
      [
        'a voice channel status',
        (rest) =>
          rest('PUT', `/channels/${voiceChannelId}/voice-status`, {
            status: 'Playing',
          }),
        ['VOICE_CHANNEL_STATUS_UPDATE', AUDIT],
      ],
      [
        'a new Auto Moderation rule',
        (rest) =>
          rest('POST', `${GUILD}/auto-moderation/rules`, {
            name: 'Rule',
            event_type: 1,
            trigger_type: 1,
            trigger_metadata: { keyword_filter: ['bad'] },
            actions: [{ type: 1 }],
          }),
        ['AUTO_MODERATION_RULE_CREATE', AUDIT],
      ],
      [
        'the bot leaving',
        (rest) => rest('DELETE', `/users/@me/guilds/${guildId}`),
        ['GUILD_DELETE'],
      ],
    ]

    it.each(cases)('announces %s', async (_label, act, expected) => {
      const { status } = await act(scenario.rest)
      expect(status).toBeLessThan(300)
      expect(await client.takeNames()).toEqual(expected)
    })

    it('announces interest in a scheduled event', async () => {
      const eventId = await create(`${GUILD}/scheduled-events`, {
        name: 'Party',
        privacy_level: 2,
        entity_type: 3,
        entity_metadata: { location: 'here' },
        scheduled_start_time: '2099-01-01T00:00:00Z',
        scheduled_end_time: '2099-01-02T00:00:00Z',
      })
      const path = `/_test${GUILD}/scheduled-events/${eventId}/users/${bobId}`
      await scenario.rest('PUT', path)
      await scenario.rest('PUT', path)
      await scenario.rest('DELETE', path)
      expect(await client.takeNames()).toEqual([
        'GUILD_SCHEDULED_EVENT_USER_ADD',
        'GUILD_SCHEDULED_EVENT_USER_REMOVE',
      ])
      const unknown = await scenario.rest(
        'PUT',
        `/_test${GUILD}/scheduled-events/5/users/${bobId}`
      )
      expect(unknown.status).toBe(404)
    })

    it('announces a poll vote and its removal', async () => {
      const messageId = await create(`/channels/${textChannelId}/messages`, {
        poll: {
          question: { text: 'Tea?' },
          answers: [
            { poll_media: { text: 'Yes' } },
            { poll_media: { text: 'No' } },
          ],
        },
      })
      const votes = `/_test/polls/${messageId}/votes`
      await scenario.rest('POST', votes, { answer_id: 1, user_id: bobId })
      await scenario.rest('DELETE', `${votes}/1/${bobId}`)
      expect(await client.takeNames()).toEqual([
        'MESSAGE_POLL_VOTE_ADD',
        'MESSAGE_POLL_VOTE_REMOVE',
      ])
      const again = await scenario.rest('DELETE', `${votes}/1/${bobId}`)
      expect(again.status).toBe(404)
    })
  })

  describe('created, changed and deleted resources', () => {
    /** A 1x1 PNG as data URI */
    const image =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

    it.each([
      {
        path: `${GUILD}/roles`,
        body: { name: 'Mod' },
        change: { name: 'Admin' },
        names: ['GUILD_ROLE_CREATE', 'GUILD_ROLE_UPDATE', 'GUILD_ROLE_DELETE'],
        actions: [30, 31, 32],
      },
      {
        path: `${GUILD}/emojis`,
        body: { name: 'smile', image, roles: [] },
        change: { name: 'grin' },
        names: [
          'GUILD_EMOJIS_UPDATE',
          'GUILD_EMOJIS_UPDATE',
          'GUILD_EMOJIS_UPDATE',
        ],
        actions: [60, 61, 62],
      },
      {
        path: `${GUILD}/soundboard-sounds`,
        idField: 'sound_id',
        body: { name: 'quack', sound: 'data:audio/ogg;base64,AAAA' },
        change: { name: 'duck' },
        names: [
          'GUILD_SOUNDBOARD_SOUND_CREATE',
          'GUILD_SOUNDBOARD_SOUND_UPDATE',
          'GUILD_SOUNDBOARD_SOUND_DELETE',
        ],
        actions: [130, 131, 132],
      },
      {
        path: `${GUILD}/scheduled-events`,
        body: {
          name: 'Party',
          privacy_level: 2,
          entity_type: 3,
          entity_metadata: { location: 'here' },
          scheduled_start_time: '2099-01-01T00:00:00Z',
          scheduled_end_time: '2099-01-02T00:00:00Z',
        },
        change: { name: 'Meeting' },
        names: [
          'GUILD_SCHEDULED_EVENT_CREATE',
          'GUILD_SCHEDULED_EVENT_UPDATE',
          'GUILD_SCHEDULED_EVENT_DELETE',
        ],
        actions: [100, 101, 102],
      },
      {
        path: `${GUILD}/auto-moderation/rules`,
        body: {
          name: 'Rule',
          event_type: 1,
          trigger_type: 1,
          trigger_metadata: { keyword_filter: ['bad'] },
          actions: [{ type: 1 }],
        },
        change: { enabled: true },
        names: [
          'AUTO_MODERATION_RULE_CREATE',
          'AUTO_MODERATION_RULE_UPDATE',
          'AUTO_MODERATION_RULE_DELETE',
        ],
        actions: [140, 141, 142],
      },
      {
        path: `/channels/${textChannelId}/threads`,
        resource: '/channels',
        body: { name: 'Thread', type: 11 },
        change: { name: 'Topic' },
        names: ['THREAD_CREATE', 'THREAD_UPDATE', 'THREAD_DELETE'],
        actions: [110, 111, 112],
      },
      {
        path: '/stage-instances',
        idField: 'channel_id',
        body: { channel_id: stageChannelId, topic: 'Talk' },
        change: { topic: 'Music' },
        names: [
          'STAGE_INSTANCE_CREATE',
          'STAGE_INSTANCE_UPDATE',
          'STAGE_INSTANCE_DELETE',
        ],
        actions: [83, 84, 85],
      },
    ])(
      'announces $names',
      async ({
        path,
        resource = path,
        idField = 'id',
        body,
        change,
        names,
        actions,
      }) => {
        const created = await scenario.rest('POST', path, body)
        const id = created.body[idField] as string
        const steps = [
          await client.take(),
          await scenario
            .rest('PATCH', `${resource}/${id}`, change)
            .then(() => client.take()),
          await scenario
            .rest('DELETE', `${resource}/${id}`)
            .then(() => client.take()),
        ]
        for (const [index, events] of steps.entries()) {
          expect(events[0].t).toBe(names[index])
          expect(find(events, AUDIT)).toMatchObject({
            action_type: actions[index],
            user_id: botId,
          })
        }
      }
    )

    it('announces stickers', async () => {
      const form = new FormData()
      form.append('name', 'wave')
      form.append('description', '')
      form.append('tags', 'wave')
      form.append('file', new Blob(['png'], { type: 'image/png' }), 'wave.png')
      const { body } = await scenario.rest('POST', `${GUILD}/stickers`, form)
      await scenario.rest('DELETE', `${GUILD}/stickers/${body.id as string}`)
      expect(await client.takeNames()).toEqual([
        'GUILD_STICKERS_UPDATE',
        AUDIT,
        'GUILD_STICKERS_UPDATE',
        AUDIT,
      ])
    })

    it('announces a deleted invite', async () => {
      const { body } = await scenario.rest(
        'POST',
        `/channels/${textChannelId}/invites`,
        {}
      )
      await client.take()
      await scenario.rest('DELETE', `/invites/${body.code as string}`)
      const [event] = await client.take()
      expect(event).toEqual({
        t: 'INVITE_DELETE',
        d: { channel_id: textChannelId, guild_id: guildId, code: body.code },
      })
    })

    it('announces a removed integration', async () => {
      scenario.db
        .prepare(
          "INSERT INTO guild_integrations (id, guild_id, name) VALUES ('80', ?, 'Shop')"
        )
        .run(guildId)
      const path = `${GUILD}/integrations/80`
      expect(await statusOf(scenario.rest('DELETE', path))).toBe(204)
      expect(await client.takeNames()).toEqual([
        'GUILD_INTEGRATIONS_UPDATE',
        'INTEGRATION_DELETE',
        AUDIT,
      ])
      expect(await scenario.rest('DELETE', path)).toEqual({
        status: 404,
        body: { message: 'Unknown Integration', code: 10_005 },
      })
    })

    it('announces every way to remove reactions', async () => {
      const id = await create(`/channels/${textChannelId}/messages`, {
        content: 'vote',
      })
      const path = `/channels/${textChannelId}/messages/${id}/reactions`
      const emoji = encodeURIComponent('👍')
      const react = (): Promise<RestResult> =>
        scenario.rest('PUT', `/_test${path}/${emoji}/${aliceId}`)
      await react()
      await scenario.rest('DELETE', `${path}/${emoji}/${aliceId}`)
      await react()
      await scenario.rest('DELETE', `${path}/${emoji}`)
      await react()
      await scenario.rest('DELETE', path)
      const events = await client.take()
      expect(events.map(({ t }) => t)).toEqual([
        'MESSAGE_REACTION_ADD',
        'MESSAGE_REACTION_REMOVE',
        'MESSAGE_REACTION_ADD',
        'MESSAGE_REACTION_REMOVE_EMOJI',
        'MESSAGE_REACTION_ADD',
        'MESSAGE_REACTION_REMOVE_ALL',
      ])
      expect(events[0].d).toMatchObject({
        user_id: aliceId,
        message_id: id,
        guild_id: guildId,
        emoji: { id: null, name: '👍' },
        message_author_id: botId,
        burst: false,
        type: 0,
      })
    })

    it('tells connected bots about a played sound', async () => {
      const play = (): Promise<RestResult> =>
        scenario.rest(
          'POST',
          `/channels/${voiceChannelId}/send-soundboard-sound`,
          { sound_id: '1' },
          { as: bobId }
        )
      await play()
      expect(await client.takeNames()).toEqual([])
      await scenario.rest('PUT', `/_test${GUILD}/voice-states/${botId}`, {
        channel_id: voiceChannelId,
      })
      await client.take()
      await play()
      const [event] = await client.take()
      expect(event).toMatchObject({
        t: 'VOICE_CHANNEL_EFFECT_SEND',
        d: { channel_id: voiceChannelId, sound_id: '1', user_id: bobId },
      })
    })
  })

  describe('acting as a user', () => {
    it('writes a message as the user', async () => {
      const { body } = await scenario.rest(
        'POST',
        `/channels/${textChannelId}/messages`,
        { content: 'hi' },
        { as: aliceId }
      )
      expect(body.author).toMatchObject({ id: aliceId, bot: false })
    })

    it('rejects an unknown user', async () => {
      const result = await scenario.rest('GET', '/users/@me', undefined, {
        as: '5',
      })
      expect(result.status).toBe(400)
    })
  })
})
