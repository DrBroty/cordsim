/**
 * Builds the GUILD_CREATE data for a session.
 */

import { GatewayIntentBits } from 'discord-api-types/v10'
import type { Database } from '../db'
import type { GuildMemberObject } from '../services/guild-members'
import { buildGuildCreatePayload } from '../services/guilds'
import { getActiveThreadsForUser } from '../services/threads'
import { MOCK_BOT_ID, presentChannels } from './deliver'
import { hasIntent } from './intents'
import type { Session } from './session'

type GuildCreatePayload = NonNullable<
  ReturnType<typeof buildGuildCreatePayload>
>

/**
 * Selects the members Discord includes in GUILD_CREATE. Without the
 * GUILD_PRESENCES intent these are only the bot itself and members in voice
 * channels; with it all members, unless the guild is large. The rest has to
 * be requested with Request Guild Members (op 8).
 * @param session - Receiving session
 * @param guild - Complete guild data
 * @returns The members to send
 */
function selectMembers(
  session: Session,
  guild: GuildCreatePayload
): GuildMemberObject[] {
  const inVoice = new Set(
    guild.voice_states.map(({ user_id: userId }) => userId)
  )
  const hasPresences = hasIntent(
    session.intents,
    GatewayIntentBits.GuildPresences
  )
  return hasPresences && guild.member_count <= session.largeThreshold
    ? guild.members
    : guild.members.filter(
        (member) =>
          member.user.id === session.botId ||
          inVoice.has(member.user.id) ||
          (hasPresences && (member.roles.length > 0 || member.nick !== null))
      )
}

/**
 * Builds the GUILD_CREATE data a session receives: channels it cannot view
 * are obfuscated and only the threads and members it may see are included.
 * @param db - Database
 * @param session - Receiving session
 * @param guildId - Guild ID
 * @returns The event data, or null if the guild does not exist
 */
export function buildGuildCreateFor(
  db: Database,
  session: Session,
  guildId: string
): Record<string, unknown> | null {
  const guild = buildGuildCreatePayload(db, guildId)
  if (!guild) return null
  if (session.botId === MOCK_BOT_ID) return { ...guild }

  for (const { id } of guild.channels) session.obfuscatedChannels.delete(id)
  const { threads, members } = getActiveThreadsForUser(
    db,
    guildId,
    session.botId
  )
  return {
    ...guild,
    joined_at:
      guild.members.find(({ user }) => user.id === session.botId)?.joined_at ??
      guild.joined_at,
    large: guild.member_count > session.largeThreshold,
    members: selectMembers(session, guild),
    channels: presentChannels(
      db,
      session,
      guildId,
      guild.channels as unknown as Record<string, unknown>[]
    ),
    threads: threads.map((thread) => {
      const own = members.find(({ id }) => id === thread.id)
      return own
        ? {
            ...thread,
            member: { join_timestamp: own.join_timestamp, flags: own.flags },
          }
        : thread
    }),
  }
}
