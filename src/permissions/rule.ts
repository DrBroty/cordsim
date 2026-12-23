/**
 * Permission rules
 *
 * A rule belongs to an endpoint, written as `METHOD /path/:parameter`, and
 * ends the request with an error when the acting user may not perform it.
 */

import type { PermissionContext } from './context'

/**
 * Checks a request. Returns normally (or a promise that resolves) when it is
 * allowed and throws otherwise.
 */
export type PermissionCheck = (context: PermissionContext) => unknown

/** Checks by endpoint; literal paths come before parameterized ones */
export type PermissionRules = Readonly<Record<string, PermissionCheck>>

/**
 * Thrown to answer a request successfully without running its route, e.g. with
 * an empty list when the user may not read the message history.
 */
export class EarlyAnswer extends Error {
  /**
   * Creates the answer.
   * @param body - Response body
   */
  constructor(readonly body: unknown) {
    super('Request answered by a permission rule')
    this.name = 'EarlyAnswer'
  }
}
