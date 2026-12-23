/**
 * Headers and bodies Discord describes rate limits with
 *
 * @see https://docs.discord.com/developers/topics/rate-limits#header-format
 */

import type { Context } from 'hono'
import type { RateLimitState } from './limiter'

/** What a rejected request ran into */
export type RateLimitScope = 'user' | 'global' | 'shared'

/**
 * Sets the headers every response of a rate limited endpoint has.
 * @param c - Request context
 * @param bucket - ID of the limit
 * @param state - State of the limit
 */
export function setRateLimitHeaders(
  c: Context,
  bucket: string,
  { limit, remaining, resetAt, resetAfterMs }: Omit<RateLimitState, 'isAllowed'>
): void {
  c.header('X-RateLimit-Limit', limit.toString())
  c.header('X-RateLimit-Remaining', remaining.toString())
  c.header('X-RateLimit-Reset', (resetAt / 1000).toFixed(3))
  c.header('X-RateLimit-Reset-After', (resetAfterMs / 1000).toFixed(3))
  c.header('X-RateLimit-Bucket', bucket)
}

/**
 * Builds the response to a request that exceeds a limit.
 * @param c - Request context
 * @param scope - The kind of limit
 * @param retryAfter - Time (in seconds) until the request can be repeated
 * @returns The 429 response
 */
export function rateLimited(
  c: Context,
  scope: RateLimitScope,
  retryAfter: number
): Response {
  c.header('Retry-After', Math.ceil(retryAfter).toString())
  c.header('X-RateLimit-Scope', scope)
  if (scope === 'global') c.header('X-RateLimit-Global', 'true')
  return c.json(
    {
      message:
        scope === 'shared'
          ? 'The resource is being rate limited.'
          : 'You are being rate limited.',
      retry_after: retryAfter,
      global: scope === 'global',
    },
    429
  )
}
