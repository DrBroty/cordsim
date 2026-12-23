/**
 * Test control routes for rate limits and faults
 *
 * Implements `/_test/rate-limits` and `/_test/faults`.
 */

import { Hono } from 'hono'
import { parseJsonBody, stripApiPrefix } from '../lib/route-helpers'
import type { FaultList, FaultRequest } from '../rate-limits/faults'
import type { RateLimiter } from '../rate-limits/limiter'

const BAD_REQUEST = { message: '400: Bad Request', code: 0 }
const SCOPES: ReadonlySet<unknown> = new Set(['user', 'global', 'shared'])

/**
 * Checks an optional field.
 * @param value - Field value
 * @param type - Expected type
 * @returns true if the field is missing or has the type
 */
function isOptional(value: unknown, type: 'string' | 'number'): boolean {
  return value === undefined || typeof value === type
}

/**
 * Checks the body of `POST /_test/faults`.
 * @param body - Request body
 * @returns true if it describes a fault
 */
function isFaultRequest(
  body: Record<string, unknown>
): body is Record<string, unknown> & FaultRequest {
  const { path, status, times = 1, retry_after: retryAfter = 1 } = body
  return (
    typeof path === 'string' &&
    path.startsWith('/') &&
    Number.isSafeInteger(status) &&
    Number(status) >= 400 &&
    Number(status) <= 599 &&
    Number.isSafeInteger(times) &&
    Number(times) >= 1 &&
    typeof retryAfter === 'number' &&
    retryAfter >= 0 &&
    (body.scope === undefined || SCOPES.has(body.scope)) &&
    isOptional(body.method, 'string') &&
    isOptional(body.message, 'string') &&
    isOptional(body.token, 'string') &&
    isOptional(body.code, 'number')
  )
}

/**
 * Creates the routes.
 * @param limiter - The server's rate limiter
 * @param faults - The server's faults
 * @returns Hono router instance
 */
export function createTestLimitRoutes(
  limiter: RateLimiter,
  faults: FaultList
): Hono {
  const app = new Hono()

  app.get('/_test/rate-limits', (c) => c.json({ enabled: limiter.enabled }))

  // PUT /_test/rate-limits — Turn rate limits on or off and forget all requests
  app.put('/_test/rate-limits', async (c) => {
    const { enabled } = await parseJsonBody(c)
    if (typeof enabled !== 'boolean') return c.json(BAD_REQUEST, 400)
    limiter.setEnabled(enabled)
    return c.json({ enabled })
  })

  app.get('/_test/faults', (c) => c.json({ faults: faults.list() }))

  // POST /_test/faults — Answer the next matching requests with an error
  app.post('/_test/faults', async (c) => {
    const body = await parseJsonBody(c)
    if (!isFaultRequest(body)) return c.json(BAD_REQUEST, 400)
    const { path, status, code, message, scope, times = 1, token } = body
    return c.json(
      faults.add({
        method: body.method?.toUpperCase(),
        path: stripApiPrefix(path),
        status,
        code,
        message,
        retry_after: body.retry_after,
        scope,
        times,
        token,
      }),
      201
    )
  })

  app.delete('/_test/faults', (c) => {
    faults.clear()
    return c.body(null, 204)
  })

  app.delete('/_test/faults/:faultId', (c) =>
    faults.remove(c.req.param('faultId'))
      ? c.body(null, 204)
      : c.json({ message: '404: Not Found', code: 0 }, 404)
  )

  return app
}
