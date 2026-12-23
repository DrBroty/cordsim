/**
 * Request actor context
 *
 * Remembers which user performs the current REST request and which audit log
 * reason was given, so services can write audit log entries without every
 * function having to take the acting user as a parameter.
 */

import { AsyncLocalStorage } from 'node:async_hooks'

/** The longest audit log reason Discord stores */
const MAX_REASON_LENGTH = 512

/** The user performing the current request */
export interface RequestActor {
  /** ID of the acting user */
  userId: string
  /** Decoded `X-Audit-Log-Reason`, or null when none was sent */
  reason: string | null
}

const storage = new AsyncLocalStorage<RequestActor>()

/**
 * Runs a callback with the given user as the acting user.
 * @param actor - The acting user and the audit log reason
 * @param callback - Code to run (may be async)
 * @returns The callback's result
 */
export function runAsActor<T>(actor: RequestActor, callback: () => T): T {
  return storage.run(actor, callback)
}

/**
 * Gets the user performing the current request.
 * @returns The actor, or undefined outside of an authenticated request
 */
export function currentActor(): RequestActor | undefined {
  return storage.getStore()
}

/**
 * Decodes an `X-Audit-Log-Reason` header value. Clients send it URL-encoded
 * because HTTP headers cannot carry arbitrary UTF-8 text.
 * @param header - Raw header value
 * @returns The decoded reason (at most 512 characters), or null when empty
 */
export function parseAuditLogReason(header: string | undefined): string | null {
  if (!header) return null
  let reason = header
  try {
    reason = decodeURIComponent(header)
  } catch {
    // Not valid percent-encoding: use the raw value, as Discord does.
  }
  const trimmed = reason.trim().slice(0, MAX_REASON_LENGTH)
  return trimmed === '' ? null : trimmed
}
