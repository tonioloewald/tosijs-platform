/**
 * `/outbound` (#4841): an installed capability's reads of public resources,
 * against stub grants, a stub resolver and a stub fetch. Nothing here leaves
 * the machine.
 */
import { beforeEach, describe, expect, test } from 'bun:test'
import {
  admits,
  charsetOf,
  forgetOutboundCapabilities,
  forgetOutboundLimits,
  hostOverLimit,
  installedOutbound,
  outboundHandler,
  sniffFeed,
} from './outbound'
import type { OutboundRead } from './install/outbound-capability'
import type { UserRoles } from './collections/roles'
import type { HttpRequest, HttpResponse } from './http'

const RSS = '<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel><title>A show</title></channel></rss>'
const ATOM = '<?xml version="1.0"?>\n<feed xmlns="http://www.w3.org/2005/Atom"><title>A show</title></feed>'
const FEEDS: OutboundRead = {
  kind: 'outbound',
  accept: ['rss', 'atom'],
  maxBytes: 15_000_000,
  perHostPerMinute: 120,
  access: [{ role: 'public', use: 'ALL' }],
}

beforeEach(() => {
  forgetOutboundCapabilities()
  forgetOutboundLimits()
})

describe('sniffFeed: the root element decides, not the Content-Type', () => {
  test('RSS 2.0, RSS 1.0 and Atom', () => {
    expect(sniffFeed(Buffer.from(RSS))).toBe('rss')
    expect(sniffFeed(Buffer.from('<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"></rdf:RDF>'))).toBe('rss')
    expect(sniffFeed(Buffer.from(ATOM))).toBe('atom')
    expect(sniffFeed(Buffer.from('<atom:feed xmlns:atom="http://www.w3.org/2005/Atom"/>'))).toBe('atom')
  })

  test('declarations, stylesheets, comments, a DOCTYPE with a subset, and byte-order marks may come first', () => {
    const preamble =
      '﻿<?xml version="1.0"?>\n<?xml-stylesheet href="x.xsl"?>\n<!-- generated -->\n<!DOCTYPE rss [ <!ENTITY a "b"> ]>\n'
    expect(sniffFeed(Buffer.from(preamble + '<rss version="2.0"/>'))).toBe('rss')
    expect(sniffFeed(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<rss/>', 'utf16le')]))).toBe('rss')
    expect(sniffFeed(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from('<feed>', 'utf16le').swap16()]))).toBe('atom')
  })

  test('anything else is not a feed, wherever the word appears', () => {
    expect(sniffFeed(Buffer.from('<!DOCTYPE html><html><body><rss></rss></body></html>'))).toBeNull()
    expect(sniffFeed(Buffer.from('{"rss": true}'))).toBeNull()
    expect(sniffFeed(Buffer.from('<rssx/>'))).toBeNull()
    expect(sniffFeed(Buffer.from('<x:rss/>'))).toBeNull()
    expect(sniffFeed(Buffer.from('<!-- never closed'))).toBeNull()
    expect(sniffFeed(Buffer.from(`<!-- ${'x'.repeat(5000)} --><rss/>`))).toBeNull()
  })
})

describe('charsetOf: a byte-order mark, then the header, then the declaration (RFC 7303)', () => {
  test('in that order', () => {
    expect(charsetOf('application/rss+xml; charset=ISO-8859-1', Buffer.from('﻿<rss/>'))).toBe('utf-8')
    expect(charsetOf('text/xml; charset="ISO-8859-1"', Buffer.from('<?xml version="1.0" encoding="UTF-8"?><rss/>'))).toBe('iso-8859-1')
    expect(charsetOf('text/xml', Buffer.from('<?xml version="1.0" encoding="windows-1252"?><rss/>'))).toBe('windows-1252')
    expect(charsetOf(null, Buffer.from('<rss/>'))).toBeNull()
  })

  test('a value that is not a charset name is dropped, not passed on', () => {
    expect(charsetOf('text/xml; charset=utf-8\r\nX-Evil: 1', Buffer.from('<rss/>'))).toBe('utf-8')
    expect(charsetOf('text/xml; charset=a<b', Buffer.from('<rss/>'))).toBeNull()
  })
})

describe('hostOverLimit: per capability and target host, per minute', () => {
  test('the limit, then a fresh minute', () => {
    for (let i = 0; i < 3; i++) expect(hostOverLimit('a:feeds', 'feeds.example', 3, 1000)).toBe(false)
    expect(hostOverLimit('a:feeds', 'feeds.example', 3, 1000)).toBe(true)
    expect(hostOverLimit('a:feeds', 'other.example', 3, 1000)).toBe(false)
    expect(hostOverLimit('b:feeds', 'feeds.example', 3, 1000)).toBe(false)
    expect(hostOverLimit('a:feeds', 'feeds.example', 3, 61_000)).toBe(false)
  })
})

describe('admits: the capability decides who', () => {
  const who = (roles: string[], uid = 'ada') => ({ roles, principal: { uid } }) as unknown as UserRoles
  const args = { url: 'https://feeds.example/show', host: 'feeds.example' }

  test('public is everyone; another role needs holding', () => {
    expect(admits(FEEDS, null, args)).toBe(true)
    const authors = { ...FEEDS, access: [{ role: 'author', use: 'ALL' as const }] }
    expect(admits(authors, null, args)).toBe(false)
    expect(admits(authors, who(['author']), args)).toBe(true)
  })

  test('a visible condition on the arguments; projection or nothing admits no one', () => {
    const onlyExample = { ...FEEDS, access: [{ role: 'public', use: { visible: { field: 'host', op: 'eq' as const, value: 'feeds.example' } } }] }
    expect(admits(onlyExample, null, args)).toBe(true)
    expect(admits(onlyExample, null, { ...args, host: 'other.example' })).toBe(false)
    expect(admits({ ...FEEDS, access: [{ role: 'public', use: { project: { type: 'object' } } }] }, null, args)).toBe(false)
    expect(admits({ ...FEEDS, access: [] }, null, args)).toBe(false)
    expect(admits({ ...FEEDS, access: undefined }, null, args)).toBe(false)
  })
})

/** A grant store: `grant/<namespace>` documents. */
const storeOf = (grants: Record<string, unknown>) => {
  let reads = 0
  return {
    get reads() {
      return reads
    },
    get: async (path: string) => {
      reads++
      const data = grants[path.replace(/^grant\//, '')]
      return { exists: data !== undefined, data, path } as never
    },
  }
}
const grant = (capabilities: Record<string, unknown>, status = 'active') => ({ name: 'longtime', activeVersion: '1.0.0', status, capabilities })

describe('installedOutbound: the grant, as approved', () => {
  test('an active or pending grant serves its read-form declaration', async () => {
    expect(await installedOutbound('longtime:feeds', storeOf({ longtime: grant({ 'longtime:feeds': FEEDS }) }))).toEqual(FEEDS)
    forgetOutboundCapabilities()
    expect(await installedOutbound('longtime:feeds', storeOf({ longtime: grant({ 'longtime:feeds': FEEDS }, 'pending') }))).toEqual(FEEDS)
  })

  test('revoked, inert, malformed or not namespaced grants nothing', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['longtime:feeds', { longtime: grant({ 'longtime:feeds': FEEDS }, 'revoked') }],
      ['longtime:feeds', { longtime: grant({ 'longtime:feeds': { kind: 'outbound', host: 'api.github.com' } }) }],
      ['longtime:feeds', { longtime: grant({ 'longtime:feeds': { ...FEEDS, maxBytes: 99_000_000 } }) }],
      ['longtime:feeds', { longtime: grant({ 'longtime:feeds': { ...FEEDS, kind: 'email' } }) }],
      ['longtime:other', { longtime: grant({ 'longtime:feeds': FEEDS }) }],
      ['feeds', { longtime: grant({ feeds: FEEDS }) }],
      ['other:feeds', { longtime: grant({ 'other:feeds': FEEDS }) }],
    ]
    for (const [name, grants] of cases) {
      forgetOutboundCapabilities()
      expect(await installedOutbound(name, storeOf(grants))).toBeNull()
    }
  })

  test('read once per 30 s per instance', async () => {
    const store = storeOf({ longtime: grant({ 'longtime:feeds': FEEDS }) })
    await installedOutbound('longtime:feeds', store, 0)
    await installedOutbound('longtime:feeds', store, 29_000)
    expect(store.reads).toBe(1)
    await installedOutbound('longtime:feeds', store, 31_000)
    expect(store.reads).toBe(2)
  })
})

// --- the endpoint, end to end with stubs ----------------------------------

interface Sent {
  status: number
  headers: Record<string, string>
  body: unknown
}

function call(
  handler: ReturnType<typeof outboundHandler>,
  query: Record<string, unknown>,
  method = 'GET'
): Promise<Sent> {
  const sent: Sent = { status: 200, headers: {}, body: undefined }
  return new Promise((resolve) => {
    const res = {
      set(name: string | Record<string, string>, value?: string) {
        if (typeof name === 'string') sent.headers[name.toLowerCase()] = String(value)
        else for (const [k, v] of Object.entries(name)) sent.headers[k.toLowerCase()] = v
        return res
      },
      status(code: number) {
        sent.status = code
        return res
      },
      json(body: unknown) {
        sent.body = body
        resolve(sent)
        return res
      },
      send(body: unknown) {
        sent.body = body
        resolve(sent)
        return res
      },
    }
    const req = { method, query, headers: {}, ip: OUTBOUND_TEST_CLIENT }
    void handler(req as unknown as HttpRequest, res as unknown as HttpResponse)
  })
}

type Route = { status?: number; body?: string; headers?: Record<string, string> }

function harness(routes: Record<string, Route>, { capabilities = { 'longtime:feeds': FEEDS }, addresses = {} as Record<string, string[]> } = {}) {
  // A new host: the instance's cached grants and counts were another's.
  forgetOutboundCapabilities()
  forgetOutboundLimits()
  const fetched: string[] = []
  const handler = outboundHandler({
    store: storeOf({ longtime: grant(capabilities) }),
    fetchOptions: {
      lookup: async (host) => addresses[host] ?? ['93.184.216.34'],
      fetch: async (url) => {
        fetched.push(url)
        const route = routes[url] ?? { status: 404, body: 'no' }
        return new Response(route.body ?? '', { status: route.status ?? 200, headers: route.headers })
      },
    },
  })
  return { handler, fetched }
}

const FEED_URL = 'https://feeds.example/show.xml'
// One address no other test uses: rate limits are counted process-wide.
const OUTBOUND_TEST_CLIENT = '192.0.2.141'

describe('GET /outbound', () => {
  test('a feed comes back inert: text/plain with its charset, no CORS, nosniff, sandboxed, an attachment, cacheable', async () => {
    const { handler } = harness({ [FEED_URL]: { body: RSS, headers: { 'content-type': 'application/rss+xml; charset=UTF-8' } } })
    const r = await call(handler, { capability: 'longtime:feeds', url: FEED_URL })
    expect(r.status).toBe(200)
    expect(Buffer.isBuffer(r.body) && (r.body as Buffer).toString()).toBe(RSS)
    expect(r.headers['content-type']).toBe('text/plain; charset=utf-8')
    expect(r.headers['x-content-type-options']).toBe('nosniff')
    expect(r.headers['content-security-policy']).toBe("default-src 'none'; sandbox")
    expect(r.headers['content-disposition']).toBe('attachment')
    expect(r.headers['referrer-policy']).toBe('no-referrer')
    expect(r.headers['cache-control']).toBe('public, max-age=300, s-maxage=900')
    expect(r.headers['access-control-allow-origin']).toBeUndefined()
  })

  test('a condition on the arguments that anyone can meet still makes a public answer', async () => {
    // The CDN keys on the URL, which carries the arguments, so a condition on
    // them is the same for every caller. Only a role makes an answer private.
    const conditional = { ...FEEDS, access: [{ role: 'public', use: { visible: { field: 'host', op: 'eq' as const, value: 'feeds.example' } } }] }
    const { handler } = harness({ [FEED_URL]: { body: RSS } }, { capabilities: { 'longtime:feeds': conditional } })
    const r = await call(handler, { capability: 'longtime:feeds', url: FEED_URL })
    expect(r.status).toBe(200)
    expect(r.headers['cache-control']).toBe('public, max-age=300, s-maxage=900')
  })

  test('only GET, answered by our code with Allow: GET (what the deploy check looks for)', async () => {
    const { handler } = harness({})
    const r = await call(handler, {}, 'OPTIONS')
    expect(r.status).toBe(405)
    expect(r.headers.allow).toBe('GET')
    expect(r.headers['access-control-allow-origin']).toBeUndefined()
  })

  test('an unknown capability and one not for this caller look the same', async () => {
    const { handler } = harness({ [FEED_URL]: { body: RSS } }, { capabilities: { 'longtime:feeds': { ...FEEDS, access: [{ role: 'admin', use: 'ALL' }] } } })
    const notForYou = await call(handler, { capability: 'longtime:feeds', url: FEED_URL })
    const missing = await call(handler, { capability: 'longtime:nothing', url: FEED_URL })
    expect([notForYou.status, missing.status]).toEqual([404, 404])
    expect(notForYou.body).toEqual(missing.body)
  })

  test('a body that is not what the capability accepts is refused, whatever its Content-Type', async () => {
    const { handler } = harness({ [FEED_URL]: { body: '<html><body>hi</body></html>', headers: { 'content-type': 'application/rss+xml' } } })
    expect((await call(handler, { capability: 'longtime:feeds', url: FEED_URL })).status).toBe(415)
    const rssOnly = harness({ [FEED_URL]: { body: ATOM } }, { capabilities: { 'longtime:feeds': { ...FEEDS, accept: ['rss'] } } })
    expect((await call(rssOnly.handler, { capability: 'longtime:feeds', url: FEED_URL })).status).toBe(415)
  })

  test('private addresses, other ports, credentials and too many redirects are refused', async () => {
    const internal = harness({}, { addresses: { 'feeds.example': ['10.0.0.7'] } })
    expect((await call(internal.handler, { capability: 'longtime:feeds', url: FEED_URL })).status).toBe(403)
    expect(internal.fetched).toEqual([])
    const { handler, fetched } = harness({})
    expect((await call(handler, { capability: 'longtime:feeds', url: 'https://feeds.example:8443/show.xml' })).status).toBe(403)
    expect((await call(handler, { capability: 'longtime:feeds', url: 'https://user:pw@feeds.example/show.xml' })).status).toBe(403)
    expect((await call(handler, { capability: 'longtime:feeds', url: 'file:///etc/passwd' })).status).toBe(403)
    expect(fetched).toEqual([])

    const hops: Record<string, Route> = {}
    for (let i = 0; i < 7; i++) hops[`https://feeds.example/${i}`] = { status: 302, headers: { location: `https://feeds.example/${i + 1}` } }
    const loop = harness(hops)
    expect((await call(loop.handler, { capability: 'longtime:feeds', url: 'https://feeds.example/0' })).status).toBe(403)
    expect(loop.fetched).toHaveLength(6)

    const toPrivate = harness(
      { [FEED_URL]: { status: 301, headers: { location: 'http://metadata.internal/' } } },
      { addresses: { 'metadata.internal': ['169.254.169.254'] } }
    )
    expect((await call(toPrivate.handler, { capability: 'longtime:feeds', url: FEED_URL })).status).toBe(403)
    expect(toPrivate.fetched).toEqual([FEED_URL])
  })

  test("what the declaration refuses is never fetched, directly or by a redirect (#4872)", async () => {
    const refuse = { hosts: ['patreon.com'], queryNames: ['auth', 'key', 'token'], pathSegments: ['private'] }
    const caps = { capabilities: { 'longtime:feeds': { ...FEEDS, refuse } } }
    const { handler, fetched } = harness({ 'https://feeds.example/ok.xml': { body: RSS } }, caps)
    for (const url of [
      'https://www.patreon.com/rss/x',
      'https://patreon.com/rss/x',
      'https://feeds.example/show.xml?auth=abc',
      'https://feeds.example/show.xml?ApiKey=abc',
      'https://feeds.example/show.xml?access_TOKEN=abc',
      'https://feeds.example/Private/show.xml',
      'https://feeds.example/a/private',
      'https://feeds.example/private;v=1/feed.xml',
      'https://feeds.example/a%2Fprivate/feed.xml',
    ]) {
      const r = await call(handler, { capability: 'longtime:feeds', url })
      expect([url, r.status]).toEqual([url, 403])
    }
    expect(fetched).toEqual([])
    // Near misses are fetched: another host ending in the name, a word in a value, a segment containing it.
    for (const url of ['https://notpatreon.com/ok.xml', 'https://feeds.example/ok.xml?q=token', 'https://feeds.example/privateer/ok.xml']) {
      await call(handler, { capability: 'longtime:feeds', url })
    }
    expect(fetched).toEqual(['https://notpatreon.com/ok.xml', 'https://feeds.example/ok.xml?q=token', 'https://feeds.example/privateer/ok.xml'])

    const redirected = harness({ [FEED_URL]: { status: 302, headers: { location: 'https://feeds.example/x.xml?token=abc' } } }, caps)
    const r = await call(redirected.handler, { capability: 'longtime:feeds', url: FEED_URL })
    expect(r.status).toBe(403)
    expect(redirected.fetched).toEqual([FEED_URL])
  })

  test('a redirect answers to the host pin, the access rules and the per-host limit, as the first URL does (0.7.0 review M2)', async () => {
    const VICTIM = 'https://victim.example/feed.xml'
    const off = harness(
      { [FEED_URL]: { status: 302, headers: { location: VICTIM } }, [VICTIM]: { body: RSS } },
      { capabilities: { 'longtime:feeds': { ...FEEDS, host: 'feeds.example' } } }
    )
    expect((await call(off.handler, { capability: 'longtime:feeds', url: FEED_URL })).status).toBe(403)
    expect(off.fetched).toEqual([FEED_URL])

    const conditioned = harness(
      { [FEED_URL]: { status: 302, headers: { location: VICTIM } }, [VICTIM]: { body: RSS } },
      { capabilities: { 'longtime:feeds': { ...FEEDS, access: [{ role: 'public', use: { visible: { field: 'host', op: 'eq', value: 'feeds.example' } } }] } } }
    )
    expect((await call(conditioned.handler, { capability: 'longtime:feeds', url: FEED_URL })).status).toBe(403)
    expect(conditioned.fetched).toEqual([FEED_URL])

    // Distinct redirectors all pointing at one victim: it is fetched at most perHostPerMinute times.
    const routes: Record<string, Route> = { [VICTIM]: { body: RSS } }
    for (let i = 0; i < 5; i++) routes[`https://r${i}.example/feed.xml`] = { status: 302, headers: { location: VICTIM } }
    const flood = harness(routes, { capabilities: { 'longtime:feeds': { ...FEEDS, perHostPerMinute: 2 } } })
    for (let i = 0; i < 5; i++) await call(flood.handler, { capability: 'longtime:feeds', url: `https://r${i}.example/feed.xml` })
    expect(flood.fetched.filter((u) => u === VICTIM)).toHaveLength(2)
  })

  test('the first URL is judged as it will be fetched, not as typed (0.7.0 re-review m4)', async () => {
    const MEMBERS = 'https://feeds.example/members.xml'
    const rule = { 'longtime:feeds': { ...FEEDS, access: [{ role: 'public', use: { visible: { field: 'url', op: 'neq', value: MEMBERS } } }] } }
    const { handler, fetched } = harness({ [MEMBERS]: { body: RSS } }, { capabilities: rule })
    expect((await call(handler, { capability: 'longtime:feeds', url: 'https://FEEDS.example/./members.xml' })).status).toBe(404)
    expect(fetched).toEqual([])
  })

  test('the size cap, the upstream status, and the capability host', async () => {
    const small = harness({ [FEED_URL]: { body: RSS + ' '.repeat(100) } }, { capabilities: { 'longtime:feeds': { ...FEEDS, maxBytes: 50 } } })
    expect((await call(small.handler, { capability: 'longtime:feeds', url: FEED_URL })).status).toBe(413)
    const gone = harness({ [FEED_URL]: { status: 410, body: 'gone' } })
    expect((await call(gone.handler, { capability: 'longtime:feeds', url: FEED_URL })).status).toBe(502)
    const pinned = harness({ [FEED_URL]: { body: RSS } }, { capabilities: { 'longtime:feeds': { ...FEEDS, host: 'other.example' } } })
    expect((await call(pinned.handler, { capability: 'longtime:feeds', url: FEED_URL })).status).toBe(403)
    expect(pinned.fetched).toEqual([])
  })

  test('each target host is asked at most perHostPerMinute times', async () => {
    const { handler, fetched } = harness({ [FEED_URL]: { body: RSS } }, { capabilities: { 'longtime:feeds': { ...FEEDS, perHostPerMinute: 2 } } })
    const statuses = []
    for (let i = 0; i < 3; i++) statuses.push((await call(handler, { capability: 'longtime:feeds', url: FEED_URL })).status)
    expect(statuses).toEqual([200, 200, 429])
    expect(fetched).toHaveLength(2)
  })

  test('one capability and one url, as strings', async () => {
    const { handler } = harness({})
    expect((await call(handler, { url: FEED_URL })).status).toBe(400)
    expect((await call(handler, { capability: 'longtime:feeds', url: [FEED_URL, FEED_URL] })).status).toBe(400)
    expect((await call(handler, { capability: 'longtime:feeds', url: 'not a url' })).status).toBe(400)
  })
})

describe('no record of what was read', () => {
  test('outbound.ts logs no address: its only log line names an error kind', async () => {
    const source = await Bun.file(new URL('./outbound.ts', import.meta.url)).text()
    const logs = [...source.matchAll(/log\.(?:info|warn|error|debug)\(([^\n]*)/g)].map((m) => m[1])
    expect(logs).toEqual(['`outbound: fetch failed (${e instanceof Error ? e.name : typeof e})`)'])
  })
})
