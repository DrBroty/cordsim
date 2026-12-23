/**
 * Rate limit middleware
 *
 * Adds Discord's rate limit headers to all responses and, if the rate limiter
 * is enabled, rejects requests above a limit with 429.
 */

import type { Context, Next } from 'hono'
import type { Database } from '../db'
import { parseJsonBody, stripApiPrefix } from '../lib/route-helpers'
import type { RateLimiter } from '../rate-limits/limiter'
import { rateLimited, setRateLimitHeaders } from '../rate-limits/responses'
import {
  CHANNEL_RENAME_LIMIT,
  findRouteLimit,
  GLOBAL_LIMIT,
} from '../rate-limits/routes'
import { getInteractionFollowupTarget } from '../services/interactions'
import type { AppEnv } from './auth'

/** Owner of the limits of requests without an Authorization header */
const ANONYMOUS = 'anonymous'

/**
 * Checks whether a request answers an interaction. Those do not count towards
 * the bot's global limit.
 * @param db - Database
 * @param path - Path without the API prefix
 * @returns true for interaction callbacks, original responses and follow-ups
 */
function isInteractionRequest(db: Database, path: string): boolean {
  const [, resource, id = '', token = ''] = path.split('/', 4)
  return (
    resource === 'interactions' ||
    (resource === 'webhooks' &&
      getInteractionFollowupTarget(db, id, token) !== null)
  )
}

/**
 * Checks whether a request changes a channel's name or topic.
 * @param c - Request context
 * @param path - Path without the API prefix
 * @returns true for such a request
 */
async function isChannelRename(c: Context, path: string): Promise<boolean> {
  if (c.req.method !== 'PATCH' || !/^\/channels\/\d+$/.test(path)) return false
  const body = await parseJsonBody(c)
  return body.name !== undefined || body.topic !== undefined
}

/**
 * Creates the rate limit middleware.
 * @param db - Database
 * @param limiter - The server's rate limiter
 * @returns Middleware function
 */
export const createRateLimitMiddleware =
  (db: Database, limiter: RateLimiter) =>
  async (c: Context<AppEnv>, next: Next): Promise<undefined | Response> => {
    const path = stripApiPrefix(c.req.path)
    const { bucket, resource, ...limit } = findRouteLimit(c.req.method, path)
    if (!limiter.enabled) {
      await next()
      setRateLimitHeaders(c, bucket, {
        limit: 5,
        remaining: 4,
        resetAt: Date.now() + 1000,
        resetAfterMs: 1000,
      })
      return
    }

    const owner = c.req.header('Authorization') ?? ANONYMOUS
    const userId = c.get('bot')?.user_id ?? ''
    if (!isInteractionRequest(db, path)) {
      const global = limiter.take(owner, `global:${userId}`, GLOBAL_LIMIT)
      if (!global.isAllowed) {
        return rateLimited(c, 'global', global.resetAfterMs / 1000)
      }
    }

    const name = `${bucket}:${resource}:${userId}`
    const state = limiter.take(owner, name, limit)
    if (!state.isAllowed) {
      setRateLimitHeaders(c, bucket, state)
      return rateLimited(c, 'user', state.resetAfterMs / 1000)
    }
    if (await isChannelRename(c, path)) {
      // The headers describe the endpoint's own limit, so only the 429 tells
      // that this one is exhausted.
      const rename = limiter.take(
        owner,
        `rename:${resource}`,
        CHANNEL_RENAME_LIMIT
      )
      if (!rename.isAllowed) {
        setRateLimitHeaders(c, bucket, state)
        return rateLimited(c, 'user', rename.resetAfterMs / 1000)
      }
    }
    await next()
    setRateLimitHeaders(c, bucket, state)
  }
