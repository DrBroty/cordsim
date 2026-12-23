/**
 * Message mention service
 *
 * Finds out whom a message mentions, honoring `allowed_mentions`.
 * @see https://docs.discord.com/developers/resources/message#allowed-mentions-object
 */

import type { Database } from '../db'
import { getEffectiveChannelPermissions } from './guild-access'

const MENTION_EVERYONE = 1n << 17n
const TEXT_DISPLAY_COMPONENT = 10

type MentionType = 'users' | 'roles' | 'everyone'

/** The `allowed_mentions` field of a message request */
export interface AllowedMentions {
  parse?: MentionType[] | null
  users?: string[] | null
  roles?: string[] | null
}

/** Users and roles a message mentions */
export interface MessageMentions {
  /** IDs of the mentioned users */
  users: string[]
  /** IDs of the mentioned roles */
  roles: string[]
  /** Whether the message mentions `@everyone` or `@here` */
  everyone: boolean
}

/** The message whose mentions are to be resolved */
export interface MentionSource {
  /** Guild of the message; undefined in DMs */
  guildId: string | undefined
  channelId: string
  authorId: string
  content: string
  components: unknown[]
  allowedMentions?: AllowedMentions | null
  /**
   * True for webhook and interaction messages, which only mention users when
   * `allowed_mentions` is missing.
   */
  onlyUsersByDefault: boolean
}

/**
 * Collects the text of all text display components.
 * @param value - Component, list of components or nested value
 * @returns The texts, joined by line breaks
 */
function collectComponentText(value: unknown): string {
  if (Array.isArray(value)) {
    return value.map((item) => collectComponentText(item)).join('\n')
  }
  if (typeof value !== 'object' || value === null) return ''
  const component = value as Record<string, unknown>
  const own =
    component.type === TEXT_DISPLAY_COMPONENT &&
    typeof component.content === 'string'
      ? component.content
      : ''
  return [
    own,
    collectComponentText(component.components),
    collectComponentText(component.accessory),
  ].join('\n')
}

/**
 * Finds the IDs a pattern captures, without duplicates.
 * @param text - Text to search
 * @param pattern - Global pattern whose first group is the ID
 * @returns The IDs in order of appearance
 */
function findIds(text: string, pattern: RegExp): string[] {
  return [...new Set(text.matchAll(pattern).map((match) => match[1]))]
}

/**
 * Resolves whom a message mentions.
 * @param db - Database
 * @param source - The message
 * @returns The mentions
 */
export function resolveMentions(
  db: Database,
  source: MentionSource
): MessageMentions {
  const text = `${source.content}\n${collectComponentText(source.components)}`
  const allowed: AllowedMentions = source.allowedMentions ?? {
    parse: source.onlyUsersByDefault
      ? ['users']
      : ['users', 'roles', 'everyone'],
  }
  /**
   * Checks whether `allowed_mentions` permits a mention.
   * @param type - Kind of mention
   * @param id - Mentioned entity
   * @returns true if the mention is allowed
   */
  const isAllowed = (type: 'users' | 'roles', id: string): boolean =>
    allowed.parse?.includes(type) === true ||
    allowed[type]?.includes(id) === true

  const users = findIds(text, /<@!?(\d+)>/g).filter(
    (id) =>
      isAllowed('users', id) &&
      db.prepare('SELECT 1 FROM users WHERE id = ?').get(id) !== undefined
  )
  const { guildId } = source
  if (guildId === undefined) return { users, roles: [], everyone: false }

  const mayMentionEveryone =
    (getEffectiveChannelPermissions(
      db,
      guildId,
      source.channelId,
      source.authorId
    ) &
      MENTION_EVERYONE) !==
    0n
  const roles = findIds(text, /<@&(\d+)>/g).filter((id) => {
    const role = db
      .prepare('SELECT mentionable FROM roles WHERE id = ? AND guild_id = ?')
      .get(id, guildId) as { mentionable: number } | undefined
    return (
      role !== undefined &&
      isAllowed('roles', id) &&
      (role.mentionable === 1 || mayMentionEveryone)
    )
  })
  return {
    users,
    roles,
    everyone:
      mayMentionEveryone &&
      allowed.parse?.includes('everyone') === true &&
      /@(?:everyone|here)/.test(text),
  }
}
