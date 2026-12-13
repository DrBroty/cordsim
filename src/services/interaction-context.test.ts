import { describe, it, expect } from 'vitest'
import { initializeDatabase } from '../db'
import { createInteraction } from './interactions'
import {
  seedBot,
  seedChannel,
  seedGuild,
  seedMember,
  seedRole,
} from '../test-helpers'

const APP = '111111111111111111'
const ALL = ((1n << 64n) - 1n).toString()

/**
 * Seeds a guild owned by the bot, a channel and a member holding one role.
 * @param rolePermissions - Permission bitfield of the member's role
 * @returns The database and the IDs used
 */
function setup(rolePermissions: string): {
  db: ReturnType<typeof initializeDatabase>
  guild: string
  channel: string
  member: string
} {
  const db = initializeDatabase(':memory:')
  const guild = seedGuild(db, seedBot(db))
  db.prepare(
    "INSERT INTO roles (id, guild_id, name, permissions, position) VALUES (?, ?, '@everyone', '1024', 0)"
  ).run(guild, guild)
  const channel = seedChannel(db, guild)
  const member = seedMember(db, guild)
  db.prepare('INSERT INTO guild_members (guild_id, user_id) VALUES (?, ?)').run(
    guild,
    APP
  )
  const role = seedRole(db, guild)
  db.prepare('UPDATE roles SET permissions = ? WHERE id = ?').run(
    rolePermissions,
    role
  )
  db.prepare(
    'INSERT INTO member_roles (guild_id, user_id, role_id) VALUES (?, ?, ?)'
  ).run(guild, member, role)
  return { db, guild, channel, member }
}

describe('Interaction context fields', () => {
  it('sends member and bot permissions, locales and install context in a guild', () => {
    const { db, guild, channel, member } = setup('2048')
    db.prepare("UPDATE guilds SET preferred_locale = 'de' WHERE id = ?").run(
      guild
    )

    const interaction = createInteraction(db, {
      interactionId: 'int1',
      applicationId: APP,
      token: 'tok1',
      type: 2,
      guildId: guild,
      channelId: channel,
      userId: member,
    })

    expect(interaction.member).toMatchObject({ permissions: '3072' })
    expect(interaction.app_permissions).toBe(ALL)
    expect(interaction.locale).toBe('en-US')
    expect(interaction.guild_locale).toBe('de')
    expect(interaction.entitlements).toEqual([])
    expect(interaction.authorizing_integration_owners).toEqual({ '0': guild })
    expect(interaction.context).toBe(0)
  })

  it('applies channel overwrites to the member permissions', () => {
    const { db, guild, channel, member } = setup('2048')
    db.prepare(
      'INSERT INTO channel_overwrites (channel_id, id, type, allow, deny) VALUES (?, ?, 0, ?, ?)'
    ).run(channel, guild, '0', '1024')

    const interaction = createInteraction(db, {
      interactionId: 'int2',
      applicationId: APP,
      token: 'tok2',
      type: 2,
      guildId: guild,
      channelId: channel,
      userId: member,
    })

    expect(interaction.member).toMatchObject({ permissions: '2048' })
  })

  it('marks a DM interaction as bot DM context without guild fields', () => {
    const db = initializeDatabase(':memory:')
    seedBot(db)
    db.prepare(
      "INSERT INTO users (id, username, discriminator, bot) VALUES ('u1', 'User', '0', 0)"
    ).run()

    const interaction = createInteraction(db, {
      interactionId: 'int3',
      applicationId: APP,
      token: 'tok3',
      type: 2,
      userId: 'u1',
    })

    expect(interaction.context).toBe(1)
    expect(interaction.authorizing_integration_owners).toEqual({ '1': 'u1' })
    expect(interaction.app_permissions).toBeUndefined()
    expect(interaction.guild_locale).toBeUndefined()
  })
})
