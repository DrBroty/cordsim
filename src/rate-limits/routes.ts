/**
 * Rate limits of the REST endpoints
 *
 * Discord does not publish its limits and may change them at any time. The
 * numbers below are the ones bot developers commonly observe, so they are
 * realistic but not authoritative.
 *
 * @see https://docs.discord.com/developers/topics/rate-limits
 */

import { createHash } from 'node:crypto'
import type { RateLimit } from './limiter'

/** What a request is counted as */
export interface RouteRateLimit extends RateLimit {
  /** ID of the limit, sent as `X-RateLimit-Bucket` */
  bucket: string
  /** Guild, channel or webhook that is limited on its own */
  resource: string
}

/** Requests a bot can make in total */
export const GLOBAL_LIMIT: RateLimit = { limit: 50, windowMs: 1000 }

/** Changes of a channel's name or topic, on top of the endpoint's own limit */
export const CHANNEL_RENAME_LIMIT: RateLimit = {
  limit: 2,
  windowMs: 10 * 60_000,
}

/** Limit of endpoints that are not listed */
const DEFAULT_LIMIT: RateLimit = { limit: 10, windowMs: 10_000 }

const REACTIONS = 'reactions'
/** Adding and removing reactions counts towards the same limit */
const REACTION_ENDPOINT = `PUT /channels/:id/messages/:id/${REACTIONS}`

const LIMITS: Readonly<Record<string, RateLimit>> = {
  'POST /channels/:id/messages': { limit: 5, windowMs: 5000 },
  'PATCH /channels/:id/messages/:id': { limit: 5, windowMs: 5000 },
  'DELETE /channels/:id/messages/:id': { limit: 5, windowMs: 1000 },
  'POST /channels/:id/messages/bulk-delete': { limit: 1, windowMs: 1000 },
  [REACTION_ENDPOINT]: { limit: 1, windowMs: 250 },
  'POST /webhooks/:id/:token': { limit: 5, windowMs: 2000 },
  'GET /gateway/bot': { limit: 2, windowMs: 5000 },
}

/** Resources whose ID selects a limit of its own */
const TOP_LEVEL_RESOURCES = new Set(['channels', 'guilds', 'webhooks'])
/** Resources whose ID is followed by a token */
const RESOURCES_WITH_TOKEN = new Set(['webhooks', 'interactions'])

/**
 * Names the endpoint of a request, e.g. `PATCH /channels/:id`.
 * @param method - HTTP method
 * @param segments - Path segments
 * @returns The endpoint
 */
function toEndpoint(method: string, segments: readonly string[]): string {
  const [resource] = segments
  const isReaction = segments[4] === REACTIONS
  if (isReaction && method !== 'GET') return REACTION_ENDPOINT
  const path = segments.map((segment, index) => {
    if (index === 2 && RESOURCES_WITH_TOKEN.has(resource)) return ':token'
    if (isReaction && index === 5) return ':emoji'
    return /^\d+$/.test(segment) ? ':id' : segment
  })
  return `${method} /${path.join('/')}`
}

/**
 * Finds the rate limit of a request.
 * @param method - HTTP method
 * @param path - Path without the API prefix
 * @returns The rate limit
 */
export function findRouteLimit(method: string, path: string): RouteRateLimit {
  const segments = path.split('/').filter((segment) => segment !== '')
  const [resource = '', id = '', token = ''] = segments
  const endpoint = toEndpoint(method, segments)
  const resourceId = RESOURCES_WITH_TOKEN.has(resource) ? `${id}/${token}` : id
  return {
    ...(LIMITS[endpoint] ?? DEFAULT_LIMIT),
    bucket: createHash('md5').update(endpoint).digest('hex'),
    resource: TOP_LEVEL_RESOURCES.has(resource) ? resourceId : '',
  }
}
