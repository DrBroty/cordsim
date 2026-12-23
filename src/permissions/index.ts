/**
 * Permission checks of all endpoints
 *
 * Endpoints without a rule of their own only require access to the guild or
 * channel in their path.
 */

import { CHANNEL_RULES } from './channel-rules'
import { GUILD_RULES } from './guild-rules'
import { MEMBER_RULES } from './member-rules'
import { MESSAGE_RULES } from './message-rules'
import { OTHER_RULES } from './other-rules'
import type { PermissionCheck, PermissionRules } from './rule'
import { THREAD_RULES } from './thread-rules'

/** A rule that belongs to a request */
export interface MatchedRule {
  check: PermissionCheck
  /** Decoded path parameters */
  params: Record<string, string>
}

/** A rule prepared for matching */
interface CompiledRule {
  method: string
  segments: string[]
  check: PermissionCheck
}

/**
 * Splits rules into what they are matched by.
 * @param rules - Rules by endpoint
 * @returns The prepared rules in the same order
 */
function compileRules(rules: PermissionRules): CompiledRule[] {
  return Object.entries(rules).map(([endpoint, check]) => {
    const [method, path] = endpoint.split(' ', 2)
    return { method, segments: path.split('/').slice(1), check }
  })
}

const RULES = compileRules({
  ...MESSAGE_RULES,
  ...THREAD_RULES,
  ...CHANNEL_RULES,
  ...MEMBER_RULES,
  ...GUILD_RULES,
  ...OTHER_RULES,
})

/**
 * Matches the segments of a path.
 * @param pattern - Segments of the rule, parameters start with a colon
 * @param segments - Decoded segments of the request
 * @returns The path parameters, or null if the path does not match
 */
function matchSegments(
  pattern: readonly string[],
  segments: readonly string[]
): Record<string, string> | null {
  if (pattern.length !== segments.length) return null
  const params: Record<string, string> = {}
  for (const [index, part] of pattern.entries()) {
    const segment = segments[index]
    if (part.startsWith(':')) params[part.slice(1)] = segment
    else if (part !== segment) return null
  }
  return params
}

/**
 * Finds the check for endpoints without a rule of their own.
 * @param segments - Decoded segments of the request
 * @returns A check for access to the guild or channel, or null
 */
function findDefaultRule(segments: readonly string[]): MatchedRule | null {
  const [resource, id] = segments
  if (resource === 'guilds') {
    return { check: (context) => context.inGuild(), params: { guildId: id } }
  }
  return resource === 'channels'
    ? { check: (context) => context.inChannel(), params: { channelId: id } }
    : null
}

/**
 * Finds the permission rule of a request.
 * @param method - HTTP method
 * @param path - Path without the API prefix
 * @returns The rule, or null if the endpoint needs no permissions
 */
export function findRule(method: string, path: string): MatchedRule | null {
  let segments: string[]
  try {
    segments = path
      .split('/')
      .slice(1)
      .map((segment) => decodeURIComponent(segment))
  } catch {
    // Malformed encoding: the route rejects the path.
    return null
  }
  for (const rule of RULES) {
    if (rule.method !== method) continue
    const params = matchSegments(rule.segments, segments)
    if (params) return { check: rule.check, params }
  }
  return findDefaultRule(segments)
}
