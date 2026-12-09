/**
 * Link previews (D32): the feed scanner, the head writer, the declaration's
 * rules, the feed reader, and the endpoint end to end (stubbed DNS and fetch).
 *
 * Run: cd functions && bun test src/preview
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import type { HttpRequest, HttpResponse } from '../http'
import { parseFeed, textOf } from './feed'
import { withPreview, escapeAttribute } from './head'
import { previewInput, previewOf, previewProblems } from './declaration'
import { feedReader } from './feed-reader'
import { previewHandler, siteOriginFrom } from './endpoint'
import { forgetOutboundLimits } from '../outbound'
import { testProcedure } from '../procedures/vm'
import type { OutboundRead } from '../install/outbound-capability'

const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE rss [ <!ENTITY boom "BOOM BOOM BOOM"> ]>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
<channel>
  <image><url>https://img.example/rss-image.jpg</url><title>Not the show's title</title></image>
  <title>Show &amp; Tell</title>
  <itunes:image href="https://img.example/show.jpg"/>
  <!-- <item><guid>commented</guid><title>Forged</title></item> -->
  <item>
    <title><![CDATA[<b>First</b> &amp; best]]></title>
    <guid isPermaLink="false"> g-1 </guid>
    <description><![CDATA[notes with </item> inside, and <item><guid>forged</guid><title>Forged</title></item>]]></description>
    <itunes:image href="https://img.example/ep1.jpg" />
  </item>
  <item><title>Second &boom; &#8220;quoted&#8221;&#0;</title><guid>g-2</guid></item>
  <item><title>No guid</title></item>
  <item><title>Duplicate</title><guid>g-1</guid></item>
</channel>
</rss>`

describe('reading a feed (D32)', () => {
  test('the show, and each item by guid: CDATA as HTML, entities decoded, comments and CDATA never parsed as items', () => {
    const feed = parseFeed(RSS, 'rss')
    expect(feed?.show).toEqual({ title: 'Show & Tell', image: 'https://img.example/show.jpg' })
    expect([...(feed?.items.keys() ?? [])]).toEqual(['g-1', 'g-2'])
    expect(feed?.items.get('g-1')).toEqual({ title: 'First & best', image: 'https://img.example/ep1.jpg' })
  })

  test("a DOCTYPE's own entities are never expanded, and a NUL reference is dropped", () => {
    expect(parseFeed(RSS, 'rss')?.items.get('g-2')).toEqual({ title: 'Second &boom; “quoted”', image: null })
  })

  test("the RSS <image>'s url is the show's image when there is no itunes:image", () => {
    const feed = parseFeed(RSS.replace('<itunes:image href="https://img.example/show.jpg"/>', ''), 'rss')
    expect(feed?.show.image).toBe('https://img.example/rss-image.jpg')
  })

  test('Atom: title, logo, entries by id', () => {
    const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom Show</title><logo>https://img.example/logo.png</logo>
      <entry><id>urn:1</id><title type="html">Entry &lt;one&gt;</title></entry></feed>`
    const feed = parseFeed(atom, 'atom')
    expect(feed?.show).toEqual({ title: 'Atom Show', image: 'https://img.example/logo.png' })
    expect(feed?.items.get('urn:1')).toEqual({ title: 'Entry <one>', image: null })
  })

  test('only http(s) images; not a feed at all is null', () => {
    const feed = parseFeed(RSS.replace('https://img.example/ep1.jpg', 'javascript:alert(1)'), 'rss')
    expect(feed?.items.get('g-1')?.image).toBeNull()
    expect(parseFeed('<html><body>hello</body></html>', 'rss')).toBeNull()
  })

  test('text is capped and its whitespace collapsed', () => {
    expect(textOf(`  a\n\t b  ${'x'.repeat(400)}`).length).toBe(300)
  })
})

describe('writing the head', () => {
  const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta property="og:title" content="The app">
<meta property="og:site_name" content="Longtime">
<meta property="og:image" content="https://site.example/card.png">
<meta name="twitter:card" content="summary_large_image">
<title>App</title></head><body><script>const s = '<meta property="og:title" content="in a script">'</script></body></html>`

  test("the preview's tags replace the site's, escaped; the rest of the page is untouched", () => {
    const out = withPreview(PAGE, { title: '"><script>alert(1)</script>', description: "Tom's & Jerry's", image: 'https://img.example/e.jpg' }, 'https://site.example/play?a=1&b=2') as string
    expect(out).toContain('<meta property="og:title" content="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;">')
    expect(out).toContain('<meta property="og:description" content="Tom&#39;s &amp; Jerry&#39;s">')
    expect(out).toContain('<meta property="og:image" content="https://img.example/e.jpg">')
    expect(out).toContain('<meta property="og:url" content="https://site.example/play?a=1&amp;b=2">')
    expect(out).toContain('<meta name="twitter:card" content="summary">')
    expect(out).not.toContain('content="The app"')
    expect(out).not.toContain('card.png')
    expect(out).not.toContain('summary_large_image')
    expect(out).toContain('og:site_name')
    // Outside the head is the page's own business.
    expect(out).toContain('content="in a script"')
  })

  test("without an image, the site's own image stays", () => {
    const out = withPreview(PAGE, { title: 'T' }, 'https://site.example/play') as string
    expect(out).toContain('card.png')
    expect(out).not.toContain('og:description')
  })

  test('no head, no preview', () => {
    expect(withPreview('<p>hi</p>', { title: 'T' }, 'u')).toBeNull()
    expect(escapeAttribute(`<>&"'`)).toBe('&lt;&gt;&amp;&quot;&#39;')
  })
})

describe("a preview's input and result", () => {
  test('the query as plain strings: the first of a repeated value, odd keys and long values dropped', () => {
    expect(previewInput('/play', { show: 'https://f.example/x', t: ['12', '13'], 'bad key': 'x', n: { a: 1 }, long: 'x'.repeat(3000) })).toEqual({
      path: '/play',
      query: { show: 'https://f.example/x', t: '12' },
    })
  })

  test('a title or nothing; the image only when https', () => {
    expect(previewOf({})).toBeNull()
    expect(previewOf({ title: '   ' })).toBeNull()
    expect(previewOf({ title: ' T ', description: 'D', image: 'http://img.example/x.jpg' })).toEqual({ title: 'T', description: 'D' })
    expect(previewOf({ title: 'T', image: 'https://img.example/x.jpg', extra: '<b>' })).toEqual({ title: 'T', image: 'https://img.example/x.jpg' })
  })

  test('SITE_HOST is a host name, or there is no origin', () => {
    expect(siteOriginFrom('longtime.example')).toBe('https://longtime.example')
    expect(siteOriginFrom('https://longtime.example/')).toBe('https://longtime.example')
    for (const bad of [undefined, '', 'localhost', 'evil.example/path', 'a b.example', 'http://x.example']) expect(siteOriginFrom(bad)).toBeNull()
  })
})

const FEEDS: OutboundRead = {
  kind: 'outbound',
  accept: ['rss', 'atom'],
  maxBytes: 5_000_000,
  perHostPerMinute: 600,
  refuse: { hosts: ['patreon.com'], queryNames: ['token', 'auth'] },
  access: [{ role: 'public', use: 'ALL' }],
}
const procedure = (over: Record<string, unknown> = {}) => ({
  source: 'function f({ input, caller }) { return {} }',
  capabilities: ['x:feeds'],
  invoke: [{ role: 'public' }],
  tests: [{ name: 't', input: {}, expect: { result: {} } }],
  ...over,
})

describe('declaring previews', () => {
  const caps = { 'x:feeds': FEEDS, 'x:appstore': { kind: 'appstore' } }
  test('a route names a public procedure of this manifest that only reads', () => {
    expect(previewProblems({ '/play': { procedure: 'x:preview' } }, { procedures: { 'x:preview': procedure() }, capabilities: caps })).toEqual([])
    const p = previewProblems(
      {
        '/Play': { procedure: 'x:preview' },
        '/gone': { procedure: 'x:missing' },
        '/private': { procedure: 'x:members' },
        '/writes': { procedure: 'x:buys', extra: 1 },
      },
      { procedures: { 'x:preview': procedure(), 'x:members': procedure({ invoke: [{ role: 'author' }] }), 'x:buys': procedure({ capabilities: ['x:appstore'] }) }, capabilities: caps }
    ).join('\n')
    expect(p).toContain('previews["/Play"]: a route is a path')
    expect(p).toContain('"x:missing" is not a procedure this manifest declares')
    expect(p).toContain('must admit "public"')
    expect(p).toContain('holds only outbound capabilities')
    expect(p).toContain('previews["/writes"].extra: not a preview field')
  })
})

/** A preview procedure, as an app would write one. */
const PREVIEW = `
function clock(seconds) {
  let s = Math.floor(seconds)
  let h = Math.floor(s / 3600)
  let m = Math.floor((s % 3600) / 60)
  let r = s % 60
  let ss = r < 10 ? '0' + r : '' + r
  if (h > 0) {
    let mm = m < 10 ? '0' + m : '' + m
    return h + ':' + mm + ':' + ss
  }
  return m + ':' + ss
}
function preview({ input, caller }) {
  let q = input.query
  if (!q.show || !q.episode) { return {} }
  let f = feedItem({ url: q.show, id: q.episode })
  if (!f.item) { return {} }
  let t = q.t ? q.t * 1 : 0
  let description = f.show.title
  if (t > 0) {
    let at = clock(t)
    description = f.show.title + ' · from ' + at
  }
  return { title: f.item.title, description, image: f.item.image ? f.item.image : f.show.image }
}`

describe('feedItem in a procedure test (the platform mock)', () => {
  const held = { outbound: { name: 'x:feeds', cap: FEEDS } } as never
  const show = { title: 'Show', image: 'https://img.example/show.jpg' }
  const run = (tests: unknown[]) => testProcedure('x:preview', procedure({ source: PREVIEW, tests }) as never, held)

  test('answers what the test gives, and records what was asked', async () => {
    expect(await run([{
      name: 'from 12:34',
      input: { path: '/play', query: { show: 'https://feeds.example/s', episode: 'g-1', t: '754' } },
      given: { feedItem: [{ show, item: { title: 'Ep', image: null } }] },
      expect: { result: { title: 'Ep', description: 'Show · from 12:34', image: 'https://img.example/show.jpg' }, calls: { feedItem: [{ url: 'https://feeds.example/s', id: 'g-1' }] } },
    }])).toEqual([])
  })

  test('refuses what the capability refuses, and a test cannot make it answer', async () => {
    expect(await run([{ name: 'private', input: { path: '/play', query: { show: 'https://www.patreon.com/rss/x', episode: 'g' } }, expect: { result: {} } }])).toEqual([])
    const forged = await run([{
      name: 'forged',
      input: { path: '/play', query: { show: 'https://feeds.example/s?token=abc', episode: 'g' } },
      given: { feedItem: [{ show, item: { title: 'Ep', image: null } }] },
      expect: { result: { title: 'Ep', description: 'Show', image: 'https://img.example/show.jpg' } },
    }])
    expect(forged.join()).toContain('the real atom answers { show: null, item: null, reason: "refused" } here')
  })

  test("a given answer must have the real atom's shape", async () => {
    const bad = await run([{ name: 'bad', input: { path: '/play', query: { show: 'https://feeds.example/s', episode: 'g' } }, given: { feedItem: [{ show, item: { title: 1 } }] }, expect: { result: {} } }])
    expect(bad.join()).toContain('given.feedItem[0]:')
  })
})

/** Stubbed DNS and fetch; every fetched URL is recorded. */
function net(routes: Record<string, { status?: number; body: string; headers?: Record<string, string> }>) {
  const fetched: string[] = []
  return {
    fetched,
    fetchOptions: {
      lookup: async () => ['93.184.216.34'],
      fetch: async (url: string) => {
        fetched.push(url)
        const r = routes[url]
        return new Response(r?.body ?? 'no', { status: r ? (r.status ?? 200) : 404, headers: r?.headers })
      },
    },
  }
}

const FEED_URL = 'https://feeds.example/show.xml'

describe('the feed reader', () => {
  test('reads through the capability, parses, caches, and answers by id', async () => {
    forgetOutboundLimits()
    const n = net({ [FEED_URL]: { body: RSS, headers: { 'content-type': 'application/rss+xml' } } })
    const read = feedReader({ fetchOptions: n.fetchOptions as never })
    const ask = (id: string, url = FEED_URL) => read({ capability: 'x:feeds', cap: FEEDS, caller: { uid: null, roles: [] }, url, id })
    expect(await ask('g-1')).toEqual({ show: { title: 'Show & Tell', image: 'https://img.example/show.jpg' }, item: { title: 'First & best', image: 'https://img.example/ep1.jpg' } })
    expect(await ask('nope')).toMatchObject({ item: null, reason: 'no-such-item' })
    expect(n.fetched).toEqual([FEED_URL])
    // A private feed is never asked for, and a missing one is unreachable.
    expect(await ask('g-1', 'https://feeds.example/show.xml?auth=x')).toEqual({ show: null, item: null, reason: 'refused' })
    expect(await ask('g-1', 'https://feeds.example/missing.xml')).toEqual({ show: null, item: null, reason: 'unreachable' })
    expect(n.fetched).toEqual([FEED_URL, 'https://feeds.example/missing.xml'])
  })

  test('a page that is not a feed is not-a-feed', async () => {
    forgetOutboundLimits()
    const n = net({ [FEED_URL]: { body: '<html><head></head><body>hi</body></html>' } })
    const read = feedReader({ fetchOptions: n.fetchOptions as never })
    expect(await read({ capability: 'x:feeds', cap: FEEDS, caller: { uid: null, roles: [] }, url: FEED_URL, id: 'g' })).toEqual({ show: null, item: null, reason: 'not-a-feed' })
  })
})

const INDEX = `<!doctype html><html><head><meta charset="utf-8"><meta property="og:title" content="Longtime"><meta property="og:site_name" content="Longtime"></head><body><div id="app"></div></body></html>`

function grant(over: Record<string, unknown> = {}) {
  return {
    name: 'x',
    activeVersion: '1.0.0',
    status: 'active',
    capabilities: { 'x:feeds': FEEDS },
    procedures: { 'procedure x:preview': { kind: 'procedure', source: PREVIEW, capabilities: ['x:feeds'], invoke: [{ role: 'public' }], fuel: 1000 } },
    previews: { '/play': { procedure: 'x:preview' } },
    ...over,
  }
}

type Sent = { status: number; headers: Record<string, string>; body: unknown }
function call(handler: ReturnType<typeof previewHandler>, { method = 'GET', path = '/play', query = {} as Record<string, string> } = {}): Promise<Sent> {
  return new Promise((resolve) => {
    const sent: Sent = { status: 200, headers: {}, body: undefined }
    const res = {
      set(k: string | Record<string, string>, v?: string) {
        if (typeof k === 'string') sent.headers[k.toLowerCase()] = String(v)
        else for (const [kk, vv] of Object.entries(k)) sent.headers[kk.toLowerCase()] = vv
        return res
      },
      status(s: number) {
        sent.status = s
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
    const qs = new URLSearchParams(query).toString()
    const req = { method, path, query, originalUrl: `${path}${qs ? `?${qs}` : ''}`, headers: {}, ip: '192.0.2.160' }
    void handler(req as unknown as HttpRequest, res as unknown as HttpResponse)
  })
}

function site({ grants = [grant()], siteHost = 'site.example' as string | undefined } = {}) {
  forgetOutboundLimits()
  const n = net({
    'https://site.example/?__preview=page': { body: INDEX, headers: { 'content-type': 'text/html' } },
    [FEED_URL]: { body: RSS, headers: { 'content-type': 'application/rss+xml' } },
  })
  const handler = previewHandler({
    store: { query: async (collection: string) => (collection === 'grant' ? grants.map((g) => ({ path: `grant/${g.name}`, exists: true, data: g })) : []) } as never,
    siteHost: () => siteHost,
    feeds: feedReader({ fetchOptions: n.fetchOptions as never }),
    fetchOptions: n.fetchOptions as never,
  })
  return { handler, fetched: n.fetched }
}

describe('GET /play: the site page with its preview', () => {
  const episode = { show: FEED_URL, episode: 'g-1', t: '754' }

  test("the episode's title, the show and the time, its image, the request's own URL, cached for an hour", async () => {
    const { handler } = site()
    const r = await call(handler, { query: episode })
    expect(r.status).toBe(200)
    expect(r.headers['content-type']).toBe('text/html; charset=utf-8')
    expect(r.headers['cache-control']).toBe('public, max-age=300, s-maxage=3600')
    expect(r.headers['access-control-allow-origin']).toBeUndefined()
    const html = String(r.body)
    expect(html).toContain('<meta property="og:title" content="First &amp; best">')
    expect(html).toContain('<meta property="og:description" content="Show &amp; Tell · from 12:34">')
    expect(html).toContain('<meta property="og:image" content="https://img.example/ep1.jpg">')
    expect(html).toContain(`<meta property="og:url" content="https://site.example/play?show=${encodeURIComponent(FEED_URL)}&amp;episode=g-1&amp;t=754">`)
    expect(html).not.toContain('<meta property="og:title" content="Longtime">')
    expect(html).toContain('og:site_name')
    expect(html).toContain('<div id="app"></div>')
  })

  test('anything short of a preview is the plain page, briefly cached: an unknown episode, a private feed (never fetched), no route', async () => {
    const { handler, fetched } = site()
    for (const query of [{ ...episode, episode: 'nope' }, { ...episode, show: `${FEED_URL}?token=secret` }, {}]) {
      const r = await call(handler, { query })
      expect(r.status).toBe(200)
      expect(r.body).toBe(INDEX)
      expect(r.headers['cache-control']).toBe('public, max-age=60, s-maxage=300')
    }
    expect(fetched.filter((u) => u.includes('token'))).toEqual([])
    expect((await call(handler, { path: '/elsewhere', query: episode })).body).toBe(INDEX)
  })

  test('a plain page whose reason may pass is cached for thirty seconds: a feed that did not answer (#4960)', async () => {
    const { handler } = site()
    const r = await call(handler, { query: { show: 'https://feeds.example/down.xml', episode: 'g-1' } })
    expect(r.body).toBe(INDEX)
    expect(r.headers['cache-control']).toBe('public, max-age=30, s-maxage=30')
  })

  test('two manifests claiming one route serve neither; a procedure that could write serves nothing', async () => {
    expect((await call(site({ grants: [grant(), grant({ name: 'y' })] }).handler, { query: episode })).body).toBe(INDEX)
    const writer = grant({
      capabilities: { 'x:feeds': FEEDS, 'x:appstore': { kind: 'appstore', bundleId: 'com.example.app', environments: ['Sandbox'] } },
      procedures: { 'procedure x:preview': { kind: 'procedure', source: PREVIEW, capabilities: ['x:feeds', 'x:appstore'], invoke: [{ role: 'public' }], fuel: 1000 } },
    })
    expect((await call(site({ grants: [writer] }).handler, { query: episode })).body).toBe(INDEX)
    const revoked = grant({ status: 'revoked' })
    expect((await call(site({ grants: [revoked] }).handler, { query: episode })).body).toBe(INDEX)
  })

  test('only GET and HEAD, and no CORS: the deploy check knows it by Allow', async () => {
    const r = await call(site().handler, { method: 'OPTIONS' })
    expect(r.status).toBe(405)
    expect(r.headers.allow).toBe('GET, HEAD')
  })

  test("the page is the site's / read with the marker, no redirect followed (cleanUrls answers /index.html with a 301)", async () => {
    const { handler, fetched } = site()
    await call(handler, { query: episode })
    expect(fetched[0]).toBe('https://site.example/?__preview=page')
  })

  test('its own page read, sent back here by a rewrite, is refused at once and reads nothing', async () => {
    const { handler, fetched } = site()
    const r = await call(handler, { path: '/', query: { __preview: 'page' } })
    expect([r.status, r.body]).toEqual(CANT_SHOW)
    expect(fetched).toEqual([])
  })

  test('a site whose page redirects has no page: 502, not a followed redirect', async () => {
    forgetOutboundLimits()
    const fetched: string[] = []
    const handler = previewHandler({
      store: { query: async () => [] } as never,
      siteHost: () => 'site.example',
      feeds: feedReader(),
      fetchOptions: {
        lookup: async () => ['93.184.216.34'],
        fetch: async (url: string) => {
          fetched.push(url)
          return new Response('', { status: 301, headers: { location: 'https://site.example/home' } })
        },
      } as never,
    })
    const r = await call(handler, { query: episode })
    expect([r.status, r.body]).toEqual(CANT_SHOW)
    expect(fetched).toEqual(['https://site.example/?__preview=page'])
  })

  // D35 (#5065): its callers are unsigned, so a missing or invalid SITE_HOST,
  // a rewrite loop and an unreadable page are one answer; the log says which
  // (0.8.0 review F4's "set but invalid" is now a log line).
  test('a SITE_HOST that is set but not a host name, or none at all: the one answer', async () => {
    for (const siteHost of ['https://site.example/blog', '']) {
      const r = await call(site({ siteHost }).handler, { query: episode })
      expect([siteHost, r.status, r.body, r.headers['retry-after']]).toEqual([siteHost, ...CANT_SHOW, '30'])
    }
  })
})

/** The preview function's one answer when it has no page to show (D35, #5065). */
const CANT_SHOW = [503, { error: 'internal', message: "this page can't be shown right now" }]

describe('a hostile feed costs linear time and keeps nothing alive (0.8.0 review B1, F3)', () => {
  const FULL = 12_000_000 // FEED_READ_MAX_BYTES
  const wrap = (items: string) => `<?xml version="1.0"?><rss><channel><title>Show</title>${items}</channel></rss>`
  /** The shapes that were quadratic, each about `n` bytes. */
  const shapes: Record<string, (n: number) => string> = {
    'a run of < in a title': (n) => wrap(`<item><guid>g</guid><title>${'<'.repeat(n)}</title></item>`),
    'a run of < in CDATA': (n) => wrap(`<item><guid>g</guid><title><![CDATA[${'<'.repeat(n)}]]></title></item>`),
    'unclosed start tags in a title': (n) => wrap(`<item><guid>g</guid><title>${'<x '.repeat(Math.floor(n / 3))}</title></item>`),
    // B1's own measurement: start tags that never end, then padding. element()'s
    // tag-end search used to run to the end of the feed for each (re-review FB1).
    'start tags that never end, then padding': (n) => {
      const k = Math.min(10_000, Math.floor(n / 1100))
      return wrap('<item <guid </item '.repeat(k) + ' '.repeat(Math.max(0, n - k * 19)))
    },
    // A comment opened inside CDATA in each item, closed only at the very end:
    // findTag's searches used to run past the item to find it (re-review FB1).
    'comments opened in CDATA, closed at the end': (n) => {
      const k = Math.min(10_000, Math.floor(n / 1100))
      const items = Array.from({ length: k }, (_, i) => `<item><guid>g${i}</guid><title <![CDATA[ > <!-- ]]></title></item>`).join('')
      return wrap(items + ' '.repeat(Math.max(0, n - items.length)) + ' -->')
    },
  }
  const time = (xml: string) => {
    let best = Infinity
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now()
      parseFeed(xml, 'rss')
      best = Math.min(best, performance.now() - t0)
    }
    return best
  }

  for (const [name, make] of Object.entries(shapes)) {
    test(`${name}: full size in well under the preview's 6 s, and twice the input under three times the time`, () => {
      // About 10 ms when the searches are bounded; seconds when one isn't (FB1).
      expect(time(make(FULL))).toBeLessThan(name.startsWith('start tags') || name.startsWith('comments') ? 200 : 2_000)
      const small = time(make(1_000_000))
      const large = time(make(2_000_000))
      // Below a few milliseconds the clock is noise, not scaling.
      if (large > 5) expect(large).toBeLessThan(small * 3)
    }, 30_000)
  }

  test('the tag pattern itself is linear, without the length cap (each guard holds on its own)', () => {
    // A max this large lifts textOf's cap, so only the pattern decides.
    for (const s of ['<'.repeat(40_000), `<![CDATA[${'<'.repeat(40_000)}]]>`]) {
      const t0 = performance.now()
      textOf(s, 100_000)
      expect(performance.now() - t0).toBeLessThan(100)
    }
  })

  test('the old shape that took seconds now takes milliseconds', () => {
    // 40K `<` in a title took about 1.5 s with /<[^>]*>/ (B1's measurement).
    expect(time(shapes['a run of < in a title'](40_000))).toBeLessThan(100)
  })

  test('a cached feed keeps its titles, not the text they came from (runs under Node, whose strings showed it)', async () => {
    const { mkdtempSync, writeFileSync } = await import('fs')
    const { join } = await import('path')
    const { tmpdir } = await import('os')
    const { execFileSync } = await import('child_process')
    const { rmSync } = await import('fs')
    const dir = mkdtempSync(join(tmpdir(), 'feed-heap-'))
    try {
    const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(await Bun.file(new URL('./feed.ts', import.meta.url)).text())
    writeFileSync(join(dir, 'feed.mjs'), js)
    writeFileSync(
      join(dir, 'probe.mjs'),
      `import { parseFeed } from './feed.mjs'
global.gc(); const before = process.memoryUsage().heapUsed
const items = []
for (let i = 0; i < 10000; i++) items.push('<item><guid>https://example.com/episodes/' + i + '-' + 'x'.repeat(40) + '</guid><title>Episode ' + i + '</title><description>' + 'y'.repeat(1000) + '</description></item>')
let feed = parseFeed('<rss><channel><title>Show</title>' + items.join('') + '</channel></rss>', 'rss')
items.length = 0
global.gc(); global.gc()
const kept = process.memoryUsage().heapUsed - before
console.log(JSON.stringify({ items: feed.items.size, keptMB: kept / 1e6 }))`
    )
    const out = JSON.parse(
      execFileSync('node', ['--expose-gc', join(dir, 'probe.mjs')], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, NODE_OPTIONS: '' } }).trim()
    )
    expect(out.items).toBe(10000) // FEED_MAX_ITEMS
    // The baseline is taken before the text exists, so this is what the parse
    // keeps: about 2.3 MB of ids, titles and their map, against about 13 MB
    // when the strings point into the text (re-review u2).
    expect(out.keptMB).toBeLessThan(6)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})
