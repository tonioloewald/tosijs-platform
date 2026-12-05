/**
 * Which address a rate limit counts (#3795). Measured on the sandbox,
 * 2026-12-05: a direct call's X-Forwarded-For is `<whatever the caller
 * sent>, <real client>`; through a Hosting rewrite it is exactly
 * `<client>, <hosting edge>` with `Via: 1.1 Firebase Hosting`.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import { rateLimitKeys, optionsResponse } from './utilities'

const HOSTED = '1.1 Firebase Hosting'

describe('rateLimitKeys', () => {
  test('a direct call counts the rightmost entry, the one Google appended', () => {
    expect(rateLimitKeys({ 'x-forwarded-for': '203.0.113.7, 198.51.100.1' }, undefined)).toEqual({
      claimed: '198.51.100.1',
      connecting: '198.51.100.1',
    })
    // A made-up address on the left changes nothing.
    expect(rateLimitKeys({ 'x-forwarded-for': '203.0.113.8,198.51.100.1' }, undefined).claimed).toBe('198.51.100.1')
  })

  test('through Hosting the client is the leftmost, and the edge is the connecting address', () => {
    expect(rateLimitKeys({ 'x-forwarded-for': '198.51.100.2, 192.0.2.10', via: HOSTED }, undefined)).toEqual({
      claimed: '198.51.100.2',
      connecting: '192.0.2.10',
    })
  })

  test('only the exact hosted shape is read as hosted', () => {
    // Three entries cannot be Hosting's rewrite, whatever Via says.
    expect(rateLimitKeys({ 'x-forwarded-for': '203.0.113.9, 198.51.100.3, 192.0.2.10', via: HOSTED }, undefined).claimed).toBe('192.0.2.10')
    // Two entries without Via are a direct call.
    expect(rateLimitKeys({ 'x-forwarded-for': '203.0.113.9, 198.51.100.3' }, undefined).claimed).toBe('198.51.100.3')
  })

  test('no header: the socket address, or unknown', () => {
    expect(rateLimitKeys({}, '127.0.0.1')).toEqual({ claimed: '127.0.0.1', connecting: '127.0.0.1' })
    expect(rateLimitKeys({}, undefined)).toEqual({ claimed: 'unknown', connecting: 'unknown' })
  })
})

describe('the limiter', () => {
  // Addresses no other test uses: the limiter's map is process-wide.
  const LIMIT = { windowMs: 60_000, maxRequests: 2 }
  const ask = (headers: Record<string, string>) => {
    let status = 200
    const res = {
      set: () => res,
      status: (s: number) => ((status = s), res),
      json: () => res,
      send: () => res,
    }
    optionsResponse({ method: 'GET', headers, ip: undefined } as never, res as never, ['GET'], LIMIT)
    return status
  }

  test('rotating a made-up address on a direct call no longer escapes the limit', () => {
    const statuses = [1, 2, 3, 4].map((n) => ask({ 'x-forwarded-for': `2001:db8:a::${n}, 2001:db8::20` }))
    expect(statuses).toEqual([200, 200, 429, 429])
  })

  test('visitors behind one Hosting edge are limited each on their own', () => {
    const statuses = [1, 2, 3, 4, 5].map((n) =>
      ask({ 'x-forwarded-for': `2001:db8:b::${n}, 2001:db8::e30`, via: HOSTED })
    )
    expect(statuses).toEqual([200, 200, 200, 200, 200])
  })

  test('one visitor flooding through a Hosting edge does not get the others behind it refused (0.5.0 review B1)', () => {
    // Far past the per-client limit, and past the shared ceiling (30 times the
    // limit) that used to be counted per edge, refused requests included.
    const flood = Array.from({ length: 200 }, () => ask({ 'x-forwarded-for': '2001:db8:c::1, 2001:db8::40', via: HOSTED }))
    expect(flood.slice(0, LIMIT.maxRequests).every((s) => s === 200)).toBe(true)
    expect(flood.slice(LIMIT.maxRequests).every((s) => s === 429)).toBe(true)
    // Bystanders behind the same edge, each well under their own limit.
    const bystanders = [2, 3, 4].map((n) => ask({ 'x-forwarded-for': `2001:db8:c::${n}, 2001:db8::40`, via: HOSTED }))
    expect(bystanders).toEqual([200, 200, 200])
  })
})
