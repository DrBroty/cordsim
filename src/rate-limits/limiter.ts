/**
 * Counts requests in fixed time windows, the way Discord limits them: the
 * first request starts a window, and the quota is back once it ends.
 */

/** How many requests are allowed in a window */
export interface RateLimit {
  limit: number
  windowMs: number
}

/** State of a rate limit after a request */
export interface RateLimitState {
  /** false if the request exceeds the limit */
  isAllowed: boolean
  limit: number
  remaining: number
  /** Time (ms since the epoch) at which the quota is back */
  resetAt: number
  /** Time (ms) until the quota is back */
  resetAfterMs: number
}

/** A running window */
interface Window {
  used: number
  endsAt: number
}

/** Number of windows of one owner at which expired ones are removed */
const PRUNE_THRESHOLD = 1000

/** Rate limits of the whole server, kept in memory */
export class RateLimiter {
  /** Windows by owner (usually a token) and by name */
  private readonly windows = new Map<string, Map<string, Window>>()

  /**
   * Creates the rate limiter.
   * @param isEnabled - Whether requests above a limit are rejected
   */
  constructor(private isEnabled = false) {}

  /** Whether requests above a limit are rejected */
  get enabled(): boolean {
    return this.isEnabled
  }

  /**
   * Turns rate limiting on or off. Every window starts over.
   * @param isEnabled - Whether requests above a limit are rejected
   */
  setEnabled(isEnabled: boolean): void {
    this.isEnabled = isEnabled
    this.clear()
  }

  /**
   * Counts a request.
   * @param owner - Whose requests are counted, usually a token
   * @param name - What is counted
   * @param rateLimit - The limit
   * @returns The state after the request
   */
  take(
    owner: string,
    name: string,
    { limit, windowMs }: RateLimit
  ): RateLimitState {
    const now = Date.now()
    const windows = this.windows.get(owner) ?? new Map<string, Window>()
    this.windows.set(owner, windows)
    if (windows.size >= PRUNE_THRESHOLD) {
      for (const [key, { endsAt }] of windows) {
        if (endsAt <= now) windows.delete(key)
      }
    }

    let window = windows.get(name)
    if (!window || window.endsAt <= now) {
      window = { used: 0, endsAt: now + windowMs }
      windows.set(name, window)
    }
    const isAllowed = window.used < limit
    if (isAllowed) window.used += 1
    return {
      isAllowed,
      limit,
      remaining: limit - window.used,
      resetAt: window.endsAt,
      resetAfterMs: window.endsAt - now,
    }
  }

  /**
   * Forgets counted requests.
   * @param owner - Only forget the requests of this owner
   */
  clear(owner?: string): void {
    if (owner === undefined) this.windows.clear()
    else this.windows.delete(owner)
  }
}
