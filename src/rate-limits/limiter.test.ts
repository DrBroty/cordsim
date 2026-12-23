import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RateLimiter } from './limiter'

const LIMIT = { limit: 2, windowMs: 1000 }

describe('RateLimiter', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('is disabled unless asked for', () => {
    expect(new RateLimiter().enabled).toBe(false)
    expect(new RateLimiter(true).enabled).toBe(true)
  })

  it('gives the quota back once the window ends', () => {
    const limiter = new RateLimiter(true)
    expect(limiter.take('bot', 'a', LIMIT)).toEqual({
      isAllowed: true,
      limit: 2,
      remaining: 1,
      resetAt: 1_001_000,
      resetAfterMs: 1000,
    })
    vi.advanceTimersByTime(400)
    expect(limiter.take('bot', 'a', LIMIT)).toMatchObject({
      isAllowed: true,
      remaining: 0,
      resetAfterMs: 600,
    })
    expect(limiter.take('bot', 'a', LIMIT)).toMatchObject({
      isAllowed: false,
      remaining: 0,
      resetAt: 1_001_000,
    })
    vi.advanceTimersByTime(600)
    expect(limiter.take('bot', 'a', LIMIT)).toMatchObject({
      isAllowed: true,
      remaining: 1,
    })
  })

  it('counts owners and names on their own', () => {
    const limiter = new RateLimiter(true)
    const once = { limit: 1, windowMs: 1000 }
    const isAllowed = (owner: string, name: string): boolean =>
      limiter.take(owner, name, once).isAllowed
    expect(isAllowed('bot', 'a')).toBe(true)
    expect(isAllowed('bot', 'b')).toBe(true)
    expect(isAllowed('other', 'a')).toBe(true)
    expect(isAllowed('bot', 'a')).toBe(false)
    limiter.clear('bot')
    expect(isAllowed('bot', 'a')).toBe(true)
    expect(isAllowed('other', 'a')).toBe(false)
    limiter.setEnabled(true)
    expect(isAllowed('other', 'a')).toBe(true)
  })

  it('keeps running windows while it removes expired ones', () => {
    const limiter = new RateLimiter(true)
    const once = { limit: 1, windowMs: 1000 }
    for (let index = 0; index < 1000; index++) {
      limiter.take('bot', `old-${index}`, once)
    }
    vi.advanceTimersByTime(1000)
    limiter.take('bot', 'running', once)
    limiter.take('bot', 'another', once)
    expect(limiter.take('bot', 'running', once).isAllowed).toBe(false)
  })
})
