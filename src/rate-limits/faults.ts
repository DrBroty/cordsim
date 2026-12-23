/**
 * Faults: error responses tests ask for in advance
 *
 * They let a test see how a bot copes with errors that are hard to provoke,
 * such as an outage of Discord or a long rate limit.
 */

import { generateSnowflake } from '../snowflake'
import type { RateLimitScope } from './responses'

/** A fault as requested by a test */
export interface FaultRequest {
  /** HTTP method, every method if missing */
  method?: string
  /** Path without the API prefix, `*` stands for one segment */
  path: string
  /** HTTP status to answer with */
  status: number
  /** Discord error code of the answer */
  code?: number
  /** Message of the answer */
  message?: string
  /** Seconds until the request can be repeated (status 429) */
  retry_after?: number
  /** Kind of the rate limit (status 429) */
  scope?: RateLimitScope
  /** Number of requests to answer this way (default 1) */
  times?: number
  /** Only affect requests with this Authorization header */
  token?: string
}

/** A fault that waits for requests */
export interface Fault extends FaultRequest {
  id: string
  /** Number of requests that will still be answered this way */
  times: number
}

/**
 * Checks whether a fault applies to a path.
 * @param pattern - Path of the fault
 * @param path - Path without the API prefix
 * @returns true if the path matches
 */
function matchesPath(pattern: string, path: string): boolean {
  const expected = pattern.split('/')
  const actual = path.split('/')
  return (
    expected.length === actual.length &&
    expected.every((part, index) => part === '*' || part === actual[index])
  )
}

/** Faults of the whole server, kept in memory */
export class FaultList {
  private faults: Fault[] = []

  /**
   * Adds a fault. If several apply to a request, the oldest one is used.
   * @param request - The fault
   * @returns The added fault
   */
  add(request: FaultRequest): Fault {
    const fault = { times: 1, ...request, id: generateSnowflake() }
    this.faults.push(fault)
    return fault
  }

  /**
   * Lists the faults that still wait for requests.
   * @returns The faults, oldest first
   */
  list(): readonly Fault[] {
    return this.faults
  }

  /**
   * Finds the fault of a request and counts it as used.
   * @param method - HTTP method
   * @param path - Path without the API prefix
   * @param token - Authorization header
   * @returns The fault, or undefined if the request is not affected
   */
  take(
    method: string,
    path: string,
    token: string | undefined
  ): Fault | undefined {
    const fault = this.faults.find(
      (entry) =>
        (entry.method === undefined || entry.method === method) &&
        (entry.token === undefined || entry.token === token) &&
        matchesPath(entry.path, path)
    )
    if (!fault) return undefined
    fault.times -= 1
    if (fault.times <= 0) this.remove(fault.id)
    return fault
  }

  /**
   * Removes a fault.
   * @param id - Fault ID
   * @returns true if it existed
   */
  remove(id: string): boolean {
    const count = this.faults.length
    this.faults = this.faults.filter((fault) => fault.id !== id)
    return this.faults.length < count
  }

  /**
   * Removes all faults.
   * @param token - Only remove the faults of this token
   */
  clear(token?: string): void {
    this.faults =
      token === undefined
        ? []
        : this.faults.filter((fault) => fault.token !== token)
  }
}
