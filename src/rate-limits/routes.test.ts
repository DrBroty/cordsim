import { describe, expect, it } from 'vitest'
import { findRouteLimit } from './routes'

/** Bucket and resource of a request */
const keys = (method: string, path: string): [string, string] => {
  const { bucket, resource } = findRouteLimit(method, path)
  return [bucket, resource]
}

describe('findRouteLimit', () => {
  it('shares buckets between resources, but not their quota', () => {
    const [bucket, resource] = keys('GET', '/channels/1/messages/2')
    expect(bucket).toMatch(/^[\da-f]{32}$/)
    expect(resource).toBe('1')
    expect(keys('GET', '/channels/3/messages/4')).toEqual([bucket, '3'])
    expect(keys('GET', '/channels/1/messages')[0]).not.toBe(bucket)
    expect(keys('PATCH', '/channels/1/messages/2')[0]).not.toBe(bucket)
  })

  it('treats all changes of reactions alike', () => {
    const base = '/channels/1/messages/2/reactions'
    const [bucket] = keys('PUT', `${base}/%F0%9F%91%8D/@me`)
    expect(keys('DELETE', `${base}/a:3/4`)[0]).toBe(bucket)
    expect(keys('DELETE', base)[0]).toBe(bucket)
    expect(keys('GET', `${base}/a:3`)[0]).not.toBe(bucket)
    expect(findRouteLimit('PUT', `${base}/a:3/@me`)).toMatchObject({
      limit: 1,
      windowMs: 250,
    })
  })

  it('limits webhooks by their token', () => {
    const [bucket, resource] = keys('POST', '/webhooks/1/secret')
    expect(resource).toBe('1/secret')
    expect(keys('POST', '/webhooks/1/other')).toEqual([bucket, '1/other'])
    expect(findRouteLimit('POST', '/webhooks/1/secret')).toMatchObject({
      limit: 5,
      windowMs: 2000,
    })
  })

  it('has no resource outside of guilds, channels and webhooks', () => {
    expect(keys('GET', '/users/1')[1]).toBe('')
    expect(keys('GET', '/')[1]).toBe('')
  })
})
