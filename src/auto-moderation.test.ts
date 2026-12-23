import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createGatewayScenario,
  SCENARIO,
  statusOf,
  type GatewayScenario,
  type RecordingClient,
  type RestResult,
} from './test-gateway-scenario'

const { aliceId, bobId, botId, guildId, textChannelId } = SCENARIO
const RULES = `/guilds/${guildId}/auto-moderation/rules`
const MESSAGES = `/channels/${textChannelId}/messages`
const EXECUTION = 'AUTO_MODERATION_ACTION_EXECUTION'
const BLOCKED = {
  status: 400,
  body: {
    message: 'Message was blocked by automatic moderation',
    code: 200_000,
  },
}
const BLOCK = { type: 1 }
const ALERT = { type: 2, metadata: { channel_id: textChannelId } }

let scenario: GatewayScenario
let client: RecordingClient

beforeEach(async () => {
  scenario = await createGatewayScenario()
  client = await scenario.connect()
})

afterEach(async () => {
  await scenario.close()
})

/** Creates an enabled keyword rule and drops the events this causes */
async function createRule(
  overrides: Record<string, unknown> = {}
): Promise<string> {
  const { status, body } = await scenario.rest('POST', RULES, {
    name: 'Words',
    event_type: 1,
    trigger_type: 1,
    trigger_metadata: { keyword_filter: ['bad*'] },
    actions: [BLOCK],
    enabled: true,
    ...overrides,
  })
  expect(status).toBe(200)
  await client.take()
  return body.id as string
}

/** Writes a message as a user */
async function write(
  content: string,
  as: string = aliceId
): Promise<RestResult> {
  return scenario.rest('POST', MESSAGES, { content }, { as })
}

describe('Auto Moderation of messages', () => {
  it('blocks a message and executes every action', async () => {
    const ruleId = await createRule({
      actions: [BLOCK, ALERT, { type: 3, metadata: { duration_seconds: 60 } }],
    })
    expect(await write('so badly')).toEqual(BLOCKED)

    const events = await client.take()
    expect(events.map(({ t }) => t)).toEqual([
      EXECUTION,
      'GUILD_AUDIT_LOG_ENTRY_CREATE',
      'MESSAGE_CREATE',
      EXECUTION,
      'GUILD_AUDIT_LOG_ENTRY_CREATE',
      'GUILD_MEMBER_UPDATE',
      EXECUTION,
      'GUILD_AUDIT_LOG_ENTRY_CREATE',
    ])
    expect(events[0].d).toEqual({
      guild_id: guildId,
      action: BLOCK,
      rule_id: ruleId,
      rule_trigger_type: 1,
      user_id: aliceId,
      channel_id: textChannelId,
      content: 'so badly',
      matched_keyword: 'bad*',
      matched_content: 'bad',
    })
    expect(events[2].d).toMatchObject({
      type: 24,
      author: { id: aliceId },
      embeds: [{ type: 'auto_moderation_message', description: 'so badly' }],
    })
    expect(events[3].d.alert_system_message_id).toBe(events[2].d.id)
    expect(
      Date.parse(events[5].d.communication_disabled_until as string)
    ).toBeGreaterThan(Date.now())
    expect(
      [events[1], events[4], events[7]].map(({ d }) => d.action_type)
    ).toEqual([143, 144, 145])
  })

  it('posts a message that is only flagged', async () => {
    await createRule({ actions: [ALERT] })
    const { status, body } = await write('bad')
    expect(status).toBe(200)
    const events = await client.take()
    expect(events[0]).toMatchObject({ t: 'MESSAGE_CREATE', d: { id: body.id } })
    expect(events.find(({ t }) => t === EXECUTION)?.d).toMatchObject({
      message_id: body.id,
    })
  })

  it('checks edited and injected messages', async () => {
    await createRule()
    const { body } = await write('fine')
    const edited = await scenario.rest(
      'PATCH',
      `${MESSAGES}/${body.id as string}`,
      { content: 'bad' },
      { as: aliceId }
    )
    expect(edited).toEqual(BLOCKED)
    const kept = await scenario.rest('GET', `${MESSAGES}/${body.id as string}`)
    expect(kept.body.content).toBe('fine')
    expect(
      await scenario.rest('POST', `/_test${MESSAGES}`, {
        content: 'bad',
        author: { id: bobId },
      })
    ).toEqual(BLOCKED)
  })

  it('ignores bots, members who manage the guild and exemptions', async () => {
    const role = await scenario.rest('POST', `/guilds/${guildId}/roles`, {
      name: 'Exempt',
      permissions: '0',
    })
    const roleId = role.body.id as string
    const ruleId = await createRule({ exempt_roles: [roleId] })
    expect(await statusOf(write('bad', botId))).toBe(200)

    await scenario.rest(
      'PUT',
      `/guilds/${guildId}/members/${aliceId}/roles/${roleId}`
    )
    expect(await statusOf(write('bad'))).toBe(200)
    await scenario.rest('PATCH', `${RULES}/${ruleId}`, { exempt_roles: [] })
    expect(await statusOf(write('bad'))).toBe(400)
    await scenario.rest('PATCH', `/guilds/${guildId}/roles/${roleId}`, {
      permissions: (1n << 5n).toString(),
    })
    expect(await statusOf(write('bad'))).toBe(200)

    expect(await statusOf(write('bad', bobId))).toBe(400)
    await scenario.rest('PATCH', `${RULES}/${ruleId}`, {
      exempt_channels: [textChannelId],
    })
    expect(await statusOf(write('bad', bobId))).toBe(200)
  })

  it('does not apply disabled rules', async () => {
    await createRule({ enabled: false })
    expect(await statusOf(write('bad'))).toBe(200)
  })

  it('limits the number of unique mentions', async () => {
    await createRule({
      trigger_type: 5,
      trigger_metadata: { mention_total_limit: 1 },
    })
    expect(await statusOf(write(`<@${bobId}> <@${bobId}>`))).toBe(200)
    expect(await statusOf(write(`<@${bobId}> <@${botId}>`))).toBe(400)
  })

  it('uses stand-ins for spam and preset wordsets', async () => {
    await createRule({ trigger_type: 3, trigger_metadata: {} })
    await createRule({ trigger_type: 4, trigger_metadata: { presets: [1] } })
    expect(await statusOf(write('cordsim-spam'))).toBe(400)
    expect(await statusOf(write('cordsim-profanity'))).toBe(400)
    expect(await statusOf(write('cordsim-slur'))).toBe(200)
  })

  it('checks the profile of members', async () => {
    await createRule({
      event_type: 2,
      trigger_type: 6,
      actions: [{ type: 4 }],
    })
    const user = await scenario.rest('POST', '/_test/users', {
      username: 'badger',
    })
    const userId = user.body.id as string
    await scenario.rest('POST', `/_test/guilds/${guildId}/members`, {
      user_id: userId,
    })
    const events = await client.take()
    expect(events.map(({ t }) => t)).toEqual([
      'GUILD_MEMBER_ADD',
      'GUILD_MEMBER_UPDATE',
      EXECUTION,
      'GUILD_AUDIT_LOG_ENTRY_CREATE',
    ])
    expect(events[1].d.flags).toBe(128)
    expect(events[2].d).toMatchObject({ user_id: userId, content: 'badger' })
    expect(events[2].d).not.toHaveProperty('channel_id')
  })

  it('withholds the content without the MESSAGE_CONTENT intent', async () => {
    await createRule()
    const blind = await scenario.connect({ intents: 1 << 21 })
    await write('bad')
    const [event] = await blind.take()
    expect(event).toMatchObject({
      t: EXECUTION,
      d: { content: '', matched_content: '', matched_keyword: 'bad*' },
    })
  })
})

describe('Auto Moderation rule validation', () => {
  const valid = {
    name: 'Rule',
    event_type: 1,
    trigger_type: 1,
    trigger_metadata: { keyword_filter: ['bad'] },
    actions: [BLOCK],
  }

  it.each([
    ['name', { name: undefined }],
    ['name', { name: 5 }],
    ['trigger_type', { trigger_type: 2 }],
    ['actions', { actions: [{ type: 9 }] }],
    [
      'actions',
      {
        trigger_type: 3,
        actions: [{ type: 3, metadata: { duration_seconds: 60 } }],
      },
    ],
    [
      'actions',
      { actions: [{ type: 3, metadata: { duration_seconds: 2_419_201 } }] },
    ],
    ['trigger_metadata', { trigger_metadata: { regex_patterns: ['('] } }],
    [
      'trigger_metadata',
      { trigger_metadata: { keyword_filter: ['x'.repeat(61)] } },
    ],
    [
      'trigger_metadata',
      {
        trigger_type: 5,
        trigger_metadata: { mention_total_limit: 51 },
      },
    ],
    ['exempt_roles', { exempt_roles: Array.from({ length: 21 }, String) }],
  ])('rejects an invalid %s: %j', async (field, change) => {
    const { status, body } = await scenario.rest('POST', RULES, {
      ...valid,
      ...change,
    })
    expect(status).toBe(400)
    expect(body.code).toBe(50_035)
    expect(Object.keys(body.errors as object)).toEqual([field])
  })

  it('limits the rules per trigger type', async () => {
    const statuses: number[] = []
    for (let count = 0; count < 7; count++) {
      statuses.push(await statusOf(scenario.rest('POST', RULES, valid)))
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200, 400])
    const spam = { ...valid, trigger_type: 3, trigger_metadata: {} }
    expect(await statusOf(scenario.rest('POST', RULES, spam))).toBe(200)
    expect(await statusOf(scenario.rest('POST', RULES, spam))).toBe(400)
  })

  it('returns 404 for unknown rules', async () => {
    for (const method of ['GET', 'PATCH', 'DELETE']) {
      const body = method === 'PATCH' ? { name: 'x' } : undefined
      const { status } = await scenario.rest(method, `${RULES}/5`, body)
      expect(status).toBe(404)
    }
  })
})
