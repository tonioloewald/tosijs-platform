/**
 * Which address a rate limit counts (#3795). Measured on the sandbox,
 * 2026-12-05: a direct call's X-Forwarded-For is `<whatever the caller
 * sent>, <real client>`; through a Hosting rewrite it is exactly
 * `<client>, <hosting edge>` with `Via: 1.1 Firebase Hosting`, and the edge is
 * one of Google's own addresses (hosting-edges.ts). On loewald.com every
 * hosted request came from such an edge, and no direct one did.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import { rateLimitKeys, optionsResponse } from './utilities'
import { setLogSink } from './log'
import { HOSTING_EDGES } from './hosting-edges.data'
import { edgesFrom, isHostingEdge, refreshHostingEdges, resetHostingEdges, GOOGLE_RANGES_URL } from './hosting-edges'
import { clientKey, contains, rangeSet } from './ip-ranges'

const HOSTED = '1.1 Firebase Hosting'
/** A real edge address: the first of the vendored ranges. */
const EDGE = HOSTING_EDGES[0].split('-')[0]
const EDGE_2 = HOSTING_EDGES[1].split('-')[0]

describe('rateLimitKeys', () => {
  test('a direct call counts the rightmost entry, the one Google appended', () => {
    expect(rateLimitKeys({ 'x-forwarded-for': '203.0.113.7, 198.51.100.1' }, undefined)).toEqual({
      claimed: '198.51.100.1',
      connecting: '198.51.100.1',
    })
    // A made-up address on the left changes nothing.
    expect(rateLimitKeys({ 'x-forwarded-for': '203.0.113.8,198.51.100.1' }, undefined).claimed).toBe('198.51.100.1')
  })

  test('through a real Hosting edge the client is the leftmost', () => {
    expect(isHostingEdge(EDGE)).toBe(true)
    expect(rateLimitKeys({ 'x-forwarded-for': `198.51.100.2, ${EDGE}`, via: HOSTED }, undefined)).toEqual({
      claimed: '198.51.100.2',
      connecting: EDGE,
    })
  })

  test('the hosted shape from anywhere but an edge is a direct call: the forged left entry is ignored', () => {
    for (const real of ['198.51.100.3', '192.0.2.10', '2001:db8::40']) {
      expect(isHostingEdge(real)).toBe(false)
      expect(rateLimitKeys({ 'x-forwarded-for': `203.0.113.9, ${real}`, via: HOSTED }, undefined).claimed).toBe(clientKey(real))
    }
    // Three entries cannot be Hosting's rewrite, even ending in an edge.
    expect(rateLimitKeys({ 'x-forwarded-for': `203.0.113.9, 198.51.100.3, ${EDGE}`, via: HOSTED }, undefined).claimed).toBe(EDGE)
    // An edge without Via is a direct call from Google, counted as itself.
    expect(rateLimitKeys({ 'x-forwarded-for': `203.0.113.9, ${EDGE}` }, undefined).claimed).toBe(EDGE)
  })

  test('an IPv6 client counts as its /64', () => {
    expect(clientKey('2001:db8:a:b:1:2:3:4')).toBe('2001:db8:a:b::/64')
    expect(clientKey('2001:db8:a:b::9')).toBe('2001:db8:a:b::/64')
    expect(clientKey('::ffff:198.51.100.7')).toBe('198.51.100.7')
    expect(rateLimitKeys({ 'x-forwarded-for': '2001:db8:a:b::1' }, undefined).claimed).toBe('2001:db8:a:b::/64')
  })

  test("through a real edge, a client entry that is not an address is not taken as the client", () => {
    for (const forged of ['bob', 'client:anything', '9'.repeat(70)]) {
      expect(rateLimitKeys({ 'x-forwarded-for': `${forged}, ${EDGE}`, via: HOSTED }, undefined).claimed).toBe(EDGE)
    }
  })

  test('hostile header text is refused quickly, before any parsing (0.5.0 re-review)', () => {
    const start = performance.now()
    for (const hostile of ['1'.repeat(64_000), `${'1:'.repeat(7000)}1.2.3.4`, '::'.repeat(5000)]) {
      expect(rateLimitKeys({ 'x-forwarded-for': `${hostile}, ${EDGE}`, via: HOSTED }, undefined).claimed).toBe(EDGE)
      expect(rateLimitKeys({ 'x-forwarded-for': hostile }, undefined).claimed).toBe(hostile)
    }
    expect(performance.now() - start).toBeLessThan(50)
  })

  test("Hosting's shape from a non-edge is logged, at most once a minute", () => {
    const warned: string[] = []
    const realNow = Date.now
    // Past any minute an earlier test in this process used up.
    Date.now = () => realNow() + 10 * 60_000
    setLogSink({ ...console, warn: (...args: unknown[]) => warned.push(String(args[0])) })
    try {
      rateLimitKeys({ 'x-forwarded-for': '203.0.113.1, 198.51.100.77', via: HOSTED }, undefined)
      rateLimitKeys({ 'x-forwarded-for': '203.0.113.2, 198.51.100.78', via: HOSTED }, undefined)
    } finally {
      setLogSink(console)
      Date.now = realNow
    }
    expect(warned.filter((w) => w.includes('not a Hosting edge'))).toHaveLength(1)
  })

  test('no header: the socket address, or unknown', () => {
    expect(rateLimitKeys({}, '127.0.0.1')).toEqual({ claimed: '127.0.0.1', connecting: '127.0.0.1' })
    expect(rateLimitKeys({}, undefined)).toEqual({ claimed: 'unknown', connecting: 'unknown' })
  })
})

describe('the edge set: Google’s own ranges less Google Cloud’s', () => {
  const doc = (...prefixes: string[]) => ({
    prefixes: prefixes.map((p) => (p.includes(':') ? { ipv6Prefix: p } : { ipv4Prefix: p })),
  })
  const filler = (n: number, base: string) => Array.from({ length: n }, (_, i) => `${base}.${i}.0/24`)

  test('a Cloud range inside a Google one is cut out of it', () => {
    const goog = doc('10.0.0.0/8', '2001:db8::/32', ...filler(20, '172.16'))
    const cloud = doc('10.1.0.0/16', '2001:db8:1::/48', ...filler(200, '192.168'))
    const edges = edgesFrom(goog, cloud)
    expect(contains(edges, '10.0.255.255')).toBe(true)
    expect(contains(edges, '10.1.2.3')).toBe(false)
    expect(contains(edges, '10.2.0.0')).toBe(true)
    expect(contains(edges, '2001:db8:1::5')).toBe(false)
    expect(contains(edges, '2001:db8:2::5')).toBe(true)
    expect(contains(edges, '192.168.0.1')).toBe(false)
  })

  test('a broken download is refused rather than used', () => {
    expect(() => edgesFrom(doc('10.0.0.0/8'), doc('10.1.0.0/16'))).toThrow(/implausible/)
  })

  test('ranges parse exactly, at the edges of each prefix', () => {
    const set = rangeSet(['198.51.100.0/24'])
    expect(contains(set, '198.51.100.0')).toBe(true)
    expect(contains(set, '198.51.100.255')).toBe(true)
    expect(contains(set, '198.51.101.0')).toBe(false)
    expect(contains(set, '198.51.99.255')).toBe(false)
    expect(contains(set, 'not an address')).toBe(false)
  })
})

describe('refreshing the edge list', () => {
  const doc = (prefixes: string[]) => ({ prefixes: prefixes.map((p) => ({ ipv4Prefix: p })) })
  const answering = (goog: unknown, cloud: unknown, status = 200) =>
    (async (url: string) =>
      new Response(JSON.stringify(url === GOOGLE_RANGES_URL ? goog : cloud), { status })) as unknown as typeof fetch

  test("a good answer replaces the list; a bad one keeps it", async () => {
    try {
      const goog = doc(['100.64.0.0/16', ...Array.from({ length: 20 }, (_, i) => `172.16.${i}.0/24`)])
      const cloud = doc(Array.from({ length: 200 }, (_, i) => `192.168.${i}.0/24`))
      expect(await refreshHostingEdges(answering(goog, cloud))).toBe(true)
      expect(isHostingEdge('100.64.1.1')).toBe(true)
      expect(isHostingEdge(EDGE)).toBe(false)
      // A failed or implausible download leaves the list as it was.
      expect(await refreshHostingEdges(answering(goog, cloud, 503))).toBe(false)
      expect(await refreshHostingEdges(answering(doc(['10.0.0.0/8']), doc([])))).toBe(false)
      expect(isHostingEdge('100.64.1.1')).toBe(true)
    } finally {
      resetHostingEdges()
    }
    expect(isHostingEdge(EDGE)).toBe(true)
  })
})

describe('the limiter', () => {
  // Addresses no other test uses (2001:db8:…, each client its own /64): the
  // limiter's map is process-wide, and other files use 198.51.100.x.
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

  test('imitating Hosting from a non-edge address does not escape it either', () => {
    const statuses = [1, 2, 3, 4].map((n) => ask({ 'x-forwarded-for': `2001:db8:e:${n}::1, 2001:db8:d::60`, via: HOSTED }))
    expect(statuses).toEqual([200, 200, 429, 429])
  })

  test('rotating addresses within one IPv6 /64 counts as one client', () => {
    const statuses = [1, 2, 3, 4].map((n) => ask({ 'x-forwarded-for': `2001:db8:64:1::${n}` }))
    expect(statuses).toEqual([200, 200, 429, 429])
  })

  test('visitors behind one Hosting edge are limited each on their own', () => {
    const statuses = [1, 2, 3, 4, 5].map((n) => ask({ 'x-forwarded-for': `2001:db8:b:${n}::1, ${EDGE_2}`, via: HOSTED }))
    expect(statuses).toEqual([200, 200, 200, 200, 200])
  })

  test('one visitor flooding through a Hosting edge does not get the others behind it refused (0.5.0 review B1)', () => {
    // Far past the per-client limit, and past the shared ceiling (30 times the
    // limit) that used to be counted per edge, refused requests included.
    const flood = Array.from({ length: 200 }, () => ask({ 'x-forwarded-for': `2001:db8:c:1::1, ${EDGE}`, via: HOSTED }))
    expect(flood.slice(0, LIMIT.maxRequests).every((s) => s === 200)).toBe(true)
    expect(flood.slice(LIMIT.maxRequests).every((s) => s === 429)).toBe(true)
    // Bystanders behind the same edge, each well under their own limit.
    const bystanders = [2, 3, 4].map((n) => ask({ 'x-forwarded-for': `2001:db8:c:${n}::1, ${EDGE}`, via: HOSTED }))
    expect(bystanders).toEqual([200, 200, 200])
  })
})
