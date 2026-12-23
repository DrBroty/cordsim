import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createGatewayScenario,
  SCENARIO,
  type GatewayScenario,
} from './test-gateway-scenario'

const { aliceId, bobId, botId, guildId, textChannelId } = SCENARIO
const GUILD = `/guilds/${guildId}`

/** The parts of an audit log entry the tests look at */
interface Entry {
  id: string
  action_type: number
  user_id: string
  target_id: string
  reason?: string
  changes?: { key: string; old_value?: unknown; new_value?: unknown }[]
  options?: Record<string, string>
}

describe('guild audit log', () => {
  let scenario: GatewayScenario

  beforeEach(async () => {
    scenario = await createGatewayScenario()
  })

  afterEach(async () => {
    await scenario.close()
  })

  /** Reads the audit log */
  const read = async (query = ''): Promise<Entry[]> => {
    const { status, body } = await scenario.rest(
      'GET',
      `${GUILD}/audit-logs${query}`
    )
    expect(status).toBe(200)
    return body.audit_log_entries as Entry[]
  }

  it('lists the newest entries first and filters them', async () => {
    await scenario.grant(aliceId, 'BanMembers')
    scenario.db.exec('DELETE FROM audit_log_entries')
    await scenario.rest('PATCH', GUILD, { name: 'One' })
    await scenario.rest('PUT', `${GUILD}/bans/${bobId}`, undefined, {
      as: aliceId,
      reason: 'Spam',
    })
    await scenario.rest('PATCH', GUILD, { name: 'Two' })

    const all = await read()
    expect(all.map((entry) => entry.action_type)).toEqual([1, 22, 1])
    expect(all[1]).toMatchObject({
      user_id: aliceId,
      target_id: bobId,
      reason: 'Spam',
    })
    expect(all[0].changes).toEqual([
      { key: 'name', old_value: 'One', new_value: 'Two' },
    ])
    const ids = async (query: string): Promise<string[]> => {
      const entries = await read(query)
      return entries.map(({ id }) => id)
    }
    const [newest, ban, oldest] = all.map(({ id }) => id)
    expect(await ids('?action_type=22')).toEqual([ban])
    expect(await ids(`?user_id=${botId}`)).toEqual([newest, oldest])
    expect(await ids(`?target_id=${bobId}`)).toEqual([ban])
    expect(await ids(`?before=${ban}`)).toEqual([oldest])
    expect(await ids('?limit=1')).toEqual([newest])
    // With `after`, Discord starts at the oldest entry.
    expect(await ids(`?after=${oldest}&limit=1`)).toEqual([ban])
  })

  it.each(['limit=0', 'limit=101', 'limit=x'])('rejects %s', async (query) => {
    const { status } = await scenario.rest(
      'GET',
      `${GUILD}/audit-logs?${query}`
    )
    expect(status).toBe(400)
  })

  it('includes the entities the entries refer to', async () => {
    const webhook = await scenario.rest(
      'POST',
      `/channels/${textChannelId}/webhooks`,
      { name: 'Hook' }
    )
    const thread = await scenario.rest(
      'POST',
      `/channels/${textChannelId}/threads`,
      { name: 'Thread', type: 11 }
    )
    const rule = await scenario.rest('POST', `${GUILD}/auto-moderation/rules`, {
      name: 'Rule',
      event_type: 1,
      trigger_type: 1,
      trigger_metadata: { keyword_filter: ['bad'] },
      actions: [{ type: 1 }],
    })
    await scenario.rest('DELETE', `${GUILD}/members/${bobId}`)
    const { body } = await scenario.rest('GET', `${GUILD}/audit-logs`)
    const ids = (key: string): string[] =>
      (body[key] as { id: string }[]).map(({ id }) => id)
    expect(ids('webhooks')).toEqual([webhook.body.id])
    expect(ids('threads')).toEqual([thread.body.id])
    expect(ids('auto_moderation_rules')).toEqual([rule.body.id])
    expect(new Set(ids('users'))).toEqual(new Set([botId, bobId]))
  })

  it('counts repeated deletions of the same author in one entry', async () => {
    await scenario.grant(bobId, 'ManageMessages')
    for (const content of ['one', 'two']) {
      const { body } = await scenario.rest(
        'POST',
        `/channels/${textChannelId}/messages`,
        { content },
        { as: aliceId }
      )
      await scenario.rest(
        'DELETE',
        `/channels/${textChannelId}/messages/${body.id as string}`,
        undefined,
        { as: bobId }
      )
    }
    const entries = await read('?action_type=72')
    expect(entries.map(({ options }) => options?.count)).toEqual(['2'])
  })

  it('logs role changes of members', async () => {
    const { body } = await scenario.rest('POST', `${GUILD}/roles`, {
      name: 'Mod',
    })
    const role = { id: body.id, name: 'Mod' }
    const path = `${GUILD}/members/${bobId}/roles/${body.id as string}`
    await scenario.rest('PUT', path)
    await scenario.rest('PUT', path)
    await scenario.rest('DELETE', path)
    const entries = await read('?action_type=25')
    expect(entries.map(({ changes }) => changes)).toEqual([
      [{ key: '$remove', new_value: [role] }],
      [{ key: '$add', new_value: [role] }],
    ])
  })

  it('logs a prune with its result', async () => {
    const { body } = await scenario.rest('POST', `${GUILD}/prune`, {
      days: 7,
      compute_prune_count: false,
    })
    expect(body).toEqual({ pruned: null })
    const [entry] = await read()
    expect(entry).toMatchObject({
      action_type: 21,
      options: { delete_member_days: '7', members_removed: '0' },
    })
    const invalid = await scenario.rest('POST', `${GUILD}/prune`, { days: 31 })
    expect(invalid.status).toBe(400)
  })
})
