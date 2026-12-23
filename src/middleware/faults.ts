/**
 * Fault middleware
 *
 * Answers requests with the errors a test asked for via `/_test/faults`.
 */

import { STATUS_CODES } from 'node:http'
import type { Context, Next } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { ERROR_MESSAGES } from '../errors'
import { stripApiPrefix } from '../lib/route-helpers'
import type { Fault, FaultList } from '../rate-limits/faults'
import { rateLimited, setRateLimitHeaders } from '../rate-limits/responses'
import { findRouteLimit } from '../rate-limits/routes'

/** Paths of the mock's own API */
const OWN_API = /^\/_(?:test|mock)\//

/**
 * Builds the message of an error response.
 * @param fault - The fault
 * @returns The requested message or the one Discord uses for the error
 */
function toMessage({ message, code = 0, status }: Fault): string {
  const messages: Readonly<Record<number, string | undefined>> = ERROR_MESSAGES
  return (
    message ??
    messages[code] ??
    `${status}: ${STATUS_CODES[status] ?? 'Unknown Error'}`
  )
}

/**
 * Creates the fault middleware.
 * @param faults - The server's faults
 * @returns Middleware function
 */
export const createFaultMiddleware =
  (faults: FaultList) =>
  async (c: Context, next: Next): Promise<undefined | Response> => {
    const path = stripApiPrefix(c.req.path)
    const fault = OWN_API.test(path)
      ? undefined
      : faults.take(c.req.method, path, c.req.header('Authorization'))
    if (!fault) {
      await next()
      return
    }

    const {
      status,
      code = 0,
      scope = 'user',
      retry_after: retryAfter = 1,
    } = fault
    if (status !== 429) {
      return c.json(
        { message: toMessage(fault), code },
        status as ContentfulStatusCode
      )
    }
    if (scope !== 'global') {
      const { bucket, limit } = findRouteLimit(c.req.method, path)
      setRateLimitHeaders(c, bucket, {
        limit,
        // A shared limit is not the bot's own, so its quota is untouched.
        remaining: scope === 'shared' ? limit - 1 : 0,
        resetAt: Date.now() + retryAfter * 1000,
        resetAfterMs: retryAfter * 1000,
      })
    }
    return rateLimited(c, scope, retryAfter)
  }
