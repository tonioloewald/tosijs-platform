/**
 * The whole platform on the Bun host (serve.ts): real endpoints, SQLite, a
 * directory and dev identities, with no Firebase and no emulators.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { request as httpRequest } from 'http'
import { WebSocket as WsClient } from 'ws'
import { serveLocal, type LocalHost } from './serve'
import { dataStore } from '../../datastore'
import { devToken } from '../local/identity'
import { installAsOperator } from '../../install/operator'

const FIREBASE_JSON = join(__dirname, '../../../../firebase.json')
const BLOG_MANIFEST = JSON.parse(readFileSync(join(__dirname, '../../../../manifests/blog.json'), 'utf-8'))

test('dev identities are refused on anything but loopback', async () => {
  await expect(serveLocal({ dataDir: tmpdir(), host: '0.0.0.0', port: 0 })).rejects.toThrow('anyone sign in as anyone')
})

test('a port in use: refuses, and leaves nothing installed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'serve-busy-'))
  const first = await serveLocal({ dataDir: join(dir, 'a'), port: 0 })
  try {
    const port = Number(new URL(first.url).port)
    await expect(serveLocal({ dataDir: join(dir, 'b'), port })).rejects.toThrow()
    // The failed start uninstalled ITS datastore, so this one is gone too: nothing half-installed.
    await expect(dataStore.get('post/x')).rejects.toThrow('no datastore')
  } finally {
    await first.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('serving the platform from a data directory', () => {
  let dir = ''
  let host: LocalHost
  const fn = (name: string) => `${host.url}/demo-local/us-central1/${name}`
  const owner = devToken({ sub: 'local-owner', email: 'owner@example.invalid', email_verified: true })
  const start = async () => {
    host = await serveLocal({ dataDir: dir, port: 0, firebaseJson: FIREBASE_JSON })
  }
  const doc = (method: string, token: string | null, body?: unknown, query = '') =>
    fetch(`${fn('doc')}${query}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'serve-local-'))
    await start()
    // Posts are the blog manifest's collection (D28): a bare host has none.
    await installAsOperator(dataStore, BLOG_MANIFEST)
    await dataStore.set('role/local-owner', {
      name: 'local-owner',
      roles: ['owner', 'developer', 'admin', 'editor', 'author'],
      userIds: ['local-owner'],
      contacts: [],
      // Role lookups order by `_created`, which (as on Firestore) skips documents without it.
      _created: new Date().toJSON(),
    })
  })
  afterAll(async () => {
    await host?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('an endpoint answers', async () => {
    expect((await fetch(fn('hello'))).status).toBe(200)
  })

  test('an anonymous write is refused, and writes nothing', async () => {
    const res = await doc('POST', null, { p: 'blog:post/anon', data: { title: 'x', content: 'x', path: 'anon' } })
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect((await dataStore.get('blog:post/anon')).exists).toBe(false)
  })

  test('a forged (non-dev) token is anonymous', async () => {
    const res = await doc('POST', 'not-a-dev-token', { p: 'blog:post/forged', data: { title: 'x', content: 'x', path: 'f' } })
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect((await dataStore.get('blog:post/forged')).exists).toBe(false)
  })

  test('a dev identity with a role writes through the write path, stamped', async () => {
    const res = await doc('POST', owner, { p: 'blog:post/local-1', data: { title: 'Local', content: 'hi', path: 'local-1' } })
    expect(res.status).toBe(200)
    const read = await doc('GET', owner, undefined, '?p=blog:post/local-1')
    expect(read.status).toBe(200)
    const body = await read.json()
    expect(body.title).toBe('Local')
    expect(typeof body._created).toBe('string')
  })

  test('saving a post clears the blog cache: blog:post keeps its side effect (D28)', async () => {
    // Its rules are the blog manifest's data, so the cache clear is attached by
    // name; without it the site would serve the old post for up to a day.
    await dataStore.set('config/blog-cache', { timestamp: new Date().toJSON(), latestPosts: [{ path: 'stale' }], recentPosts: [] })
    const res = await doc('POST', owner, { p: 'blog:post/local-2', data: { title: 'Local 2', content: 'hi', path: 'local-2' } })
    expect(res.status).toBe(200)
    const cache = (await dataStore.get('config/blog-cache')).data
    expect(cache.latestPosts).toBeUndefined()
    expect(typeof cache.cleared).toBe('string')
  })

  test('/stored streams a legacy file from the directory, sandboxed by Hosting’s rule', async () => {
    mkdirSync(join(dir, 'files', 'blog'), { recursive: true })
    writeFileSync(join(dir, 'files', 'blog', 'note.svg'), '<svg/>')
    const res = await fetch(`${host.url}/stored/blog/note.svg`)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('<svg/>')
    expect(res.headers.get('content-security-policy')).toContain('sandbox')
    expect((await fetch(`${host.url}/stored/private/x.txt`)).status).toBe(404)
  })

  test('/docs?modifiedAfter lists what was edited since, and refuses what Firestore could not answer (#4050)', async () => {
    const before = new Date(Date.now() - 1000).toISOString()
    expect((await doc('POST', owner, { p: 'blog:post/edited', data: { title: 'Edited', content: 'x', path: 'edited' } })).status).toBe(200)
    const docs = (query: string) =>
      fetch(`${fn('docs')}?${query}`, { headers: { Authorization: `Bearer ${owner}` } })
    const found = await docs(`p=blog:post&f=title,_modified&modifiedAfter=${encodeURIComponent(before)}`)
    expect(found.status).toBe(200)
    expect((await found.json()).map((r: { title: string }) => r.title)).toContain('Edited')
    const later = await docs(`p=blog:post&modifiedAfter=${encodeURIComponent(new Date(Date.now() + 60000).toISOString())}`)
    expect(await later.json()).toEqual([])
    expect((await docs('p=blog:post&modifiedAfter=yesterday')).status).toBe(400)
    expect((await docs(`p=blog:post&o=date(desc)&modifiedAfter=${encodeURIComponent(before)}`)).status).toBe(400)
    expect((await docs(`p=blog:post/tags=x&modifiedAfter=${encodeURIComponent(before)}`)).status).toBe(400)
  })

  test('documents survive a restart', async () => {
    await host.close()
    await start()
    const read = await doc('GET', owner, undefined, '?p=blog:post/local-1')
    expect(read.status).toBe(200)
    expect((await read.json()).title).toBe('Local')
  })

  test('/__dev/login lists role documents and signs the browser in as one', async () => {
    const list = await fetch(`${host.url}/__dev/login`)
    expect(list.status).toBe(200)
    expect(list.headers.get('x-dev-login')).toBe('1')
    const html = await list.text()
    expect(html).toContain('local-owner')
    const as = await (await fetch(`${host.url}/__dev/login?uid=local-owner&email=owner@example.invalid`)).text()
    const token = /localStorage\.setItem\("dev-identity-token", "([^"]+)"\)/.exec(as)?.[1]
    expect(token).toBeTruthy()
    // The token it hands out is one the host honours, with the role it shows.
    const me = await fetch(`${host.url}/demo-local/us-central1/user`, { headers: { Authorization: `Bearer ${token}` } })
    expect((await me.json()).roles).toContain('owner')
    expect(await (await fetch(`${host.url}/__dev/login?signout`)).text()).toContain('localStorage.removeItem')
  })

  test('the page escapes what it shows', async () => {
    await dataStore.set('role/xss', { name: '<script>alert(1)</script>', roles: [], userIds: ['u"x'], contacts: [] })
    const html = await (await fetch(`${host.url}/__dev/login`)).text()
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).toContain('&#60;script&#62;')
  })

  describe('only this machine’s pages reach the dev identities (0.4.0 review M3)', () => {
    // Node's client, so the Host header can be what a rebound name sends.
    const raw = (path: string, headers: Record<string, string>, method = 'GET', body?: string) =>
      new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((done, failed) => {
        const u = new URL(host.url)
        const req = httpRequest({ hostname: u.hostname, port: u.port, path, method, headers }, (res) => {
          let text = ''
          res.on('data', (c) => (text += c))
          res.on('end', () => done({ status: res.statusCode ?? 0, headers: res.headers, body: text }))
        })
        req.on('error', failed)
        if (body) req.write(body)
        req.end()
      })
    const functionPath = (name: string) => `/demo-local/us-central1/${name}`
    const port = () => new URL(host.url).port

    test('another site’s preflight is refused, and never told CORS: *', async () => {
      const res = await fetch(fn('doc'), {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
      })
      expect(res.status).toBe(403)
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
    })

    test('a forged owner token sent from another site writes nothing', async () => {
      const res = await fetch(`${fn('doc')}?p=role/evil`, {
        method: 'POST',
        headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json', Authorization: `Bearer ${owner}` },
        body: JSON.stringify({ name: 'evil', roles: ['owner'], userIds: ['attacker'], contacts: [] }),
      })
      expect(res.status).toBe(403)
      expect((await dataStore.get('role/evil')).exists).toBe(false)
    })

    test('a rebound name is refused, the dev login page included', async () => {
      const rebound = { Host: `rebind.attacker.example:${port()}` }
      const login = await raw('/__dev/login', rebound)
      expect(login.status).toBe(403)
      expect(login.body).not.toContain('local-owner')
      expect((await raw(functionPath('doc') + '?p=role/local-owner', { ...rebound, Authorization: `Bearer ${owner}` })).status).toBe(403)
    })

    test('the dev site on localhost is answered, by its own origin rather than *', async () => {
      // Its own client address: rate limits count per address, process-wide, across test files.
      const res = await fetch(fn('hello'), { headers: { Origin: 'https://localhost:8020', 'X-Forwarded-For': '198.51.100.40' } })
      expect(res.status).toBe(200)
      expect(res.headers.get('access-control-allow-origin')).toBe('https://localhost:8020')
      expect(res.headers.get('vary')).toContain('Origin')
      expect((await raw(functionPath('hello'), { Host: `localhost:${port()}`, 'X-Forwarded-For': '198.51.100.41' })).status).toBe(200)
    })

    test('a room socket opened by another site is refused; one from this machine opens', async () => {
      const handshake = (origin: string) =>
        new Promise<string>((done) => {
          // `headers`, not `origin`: under Bun, `ws` is Bun's own client, which ignores `origin`.
          const ws = new WsClient(`${host.url.replace('http', 'ws')}/rooms`, { headers: { Origin: origin } })
          ws.on('open', () => {
            ws.close()
            done('open')
          })
          ws.on('unexpected-response', (_req, res) => done(`refused ${res.statusCode}`))
          ws.on('error', () => done('error'))
        })
      expect(await handshake('https://evil.example')).toBe('refused 403')
      expect(await handshake('https://localhost:8020')).toBe('open')
    })
  })

  test('/cachedQuery answers nobody without a role, before it fetches or reads its cache (0.4.0 review S6)', async () => {
    let asked = 0
    const target = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => (asked++, Response.json({ ok: true })) })
    try {
      const url = `http://127.0.0.1:${target.port}/anything`
      const res = await fetch(`${fn('cachedQuery')}?url=${encodeURIComponent(url)}`, {
        headers: { 'X-Forwarded-For': '198.51.100.43' }, // its own address: rate limits are process-wide
      })
      expect(res.status).toBe(403)
      // Exact (#5070): no role named, as 0.8.2 reworded it.
      expect(await res.json()).toEqual({ error: 'forbidden', message: "this sign-in can't use cachedQuery" })
      expect(asked).toBe(0)
    } finally {
      target.stop(true)
    }
  })

  test('/cachedQuery fetches no loopback address, directly or by redirect (0.4.0 review M2)', async () => {
    // A service only this machine should reach, answering something worth stealing.
    const inside = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) =>
        new URL(req.url).pathname === '/redir'
          ? new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${inside.port}/secret` } })
          : Response.json({ access_token: 'from-inside' }),
    })
    try {
      for (const url of [`http://127.0.0.1:${inside.port}/secret`, `http://localhost:${inside.port}/redir`]) {
        // No Origin: from another site, the M3 guard would refuse it before cachedQuery ran.
        const res = await fetch(`${fn('cachedQuery')}?url=${encodeURIComponent(url)}`, {
          headers: { 'X-Forwarded-For': '198.51.100.42', Authorization: `Bearer ${owner}` }, // its own address, as above
        })
        // Exact (#5070): the egress rule that refused it goes to the log only.
        expect([url, res.status, await res.json()]).toEqual([url, 400, { error: 'bad-request', message: "that URL can't be fetched" }])
      }
    } finally {
      inside.stop(true)
    }
  })
})

test('without dev identities there is no dev sign-in', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'serve-nodev-'))
  const host = await serveLocal({ dataDir: dir, port: 0, devIdentities: false, firebaseJson: FIREBASE_JSON })
  try {
    const res = await fetch(`${host.url}/__dev/login`)
    expect(res.headers.get('x-dev-login')).toBeNull()
    expect(await res.text()).not.toContain('dev-identity-token')
  } finally {
    await host.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
