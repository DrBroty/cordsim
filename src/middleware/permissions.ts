/**
 * Permission middleware
 *
 * Rejects requests the acting user is not allowed to make, before the route
 * runs: `50001: Missing Access` for guilds and channels the user cannot see,
 * `50013: Missing Permissions` for everything else.
 */

import type { Context, Next } from 'hono'
import type { Database } from '../db'
import { DiscordApiError } from '../errors'
import { stripApiPrefix } from '../lib/route-helpers'
import { findRule } from '../permissions'
import { PermissionContext } from '../permissions/context'
import { EarlyAnswer } from '../permissions/rule'
import { DUMMY_BOT_ID, type AppEnv } from './auth'

/**
 * Checks whether the path contains an ID that is not a snowflake. Routes
 * reject those themselves.
 * @param params - Path parameters
 * @returns true if an ID is malformed
 */
function hasMalformedId(params: Readonly<Record<string, string>>): boolean {
  return Object.entries(params).some(
    ([name, value]) =>
      name.endsWith('Id') && value !== '@me' && !/^(?:0|[1-9]\d*)$/.test(value)
  )
}

/**
 * Creates the permission middleware.
 * @param db - Database
 * @returns Middleware function
 */
export const createPermissionMiddleware =
  (db: Database) =>
  async (c: Context<AppEnv>, next: Next): Promise<undefined | Response> => {
    const bot = c.get('bot')
    // Requests with an access token are limited by their scopes instead, and
    // unknown tokens may do everything when authentication is disabled.
    const rule =
      bot && bot.user_id !== DUMMY_BOT_ID
        ? findRule(c.req.method, stripApiPrefix(c.req.path))
        : null
    if (bot && rule && !hasMalformedId(rule.params)) {
      try {
        await rule.check(new PermissionContext(db, c, bot.user_id, rule.params))
      } catch (error) {
        if (error instanceof EarlyAnswer) {
          return c.json(error.body as Record<string, unknown>)
        }
        if (error instanceof DiscordApiError) {
          return c.json(
            { message: error.message, code: error.code },
            error.status
          )
        }
        throw error
      }
    }
    await next()
  }
