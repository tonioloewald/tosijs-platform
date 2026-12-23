/**
 * D35: a refusal a privilege causes looks like any other, and only a trusted
 * caller is told which rule refused, what the host lacks or what failed
 * inside (#5069).
 *
 * Until #5069 an admin, developer or owner got a 403 where everyone else got
 * 404, with the access rule's own words, so a client holding one of their
 * sessions learnt the account was privileged. `GET /user` returned the role
 * document's other holders and their addresses, and `/hello` the caller's
 * whole record and the request's headers. Trusted is a role holder signed in
 * with 2FA or better (#5030). The dev identities here sign in at `basic`, so
 * every caller, an owner included, gets the ordinary answer.
 *
 * Driven through the Bun host (real endpoints, SQLite, dev identities), so
 * the answers are the bytes a client receives. The pairing inspect and
 * `/room`'s 429 are in their own files (pairing.test.ts, rooms-host.test.ts).
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { serveLocal, type LocalHost } from './adapters/bun/serve'
import { dataStore } from './datastore'
import { grantRole } from './role-fixture.suite'
import { ensurePerson } from './persons'
import { devSignIn, devToken } from './adapters/local/identity'
import { installAsOperator } from './install/operator'
import type { Manifest } from './install/manifest'
import { GEN_SECRETS, GENERATION_FAILED } from './gen'

const MANIFEST = {
  manifest: 1,
  name: 'd69',
  version: '1.0.0',
  collections: {
    // Only an author may touch these: every caller below is refused.
    'd69:closed': {
      schema: { type: 'object', properties: { title: { type: 'string' } } },
      access: [{ role: 'author', read: 'ALL', list: 'ALL', write: 'ALL' }],
    },
    'd69:vault': {
      blob: { maxBytes: 1000, contentTypes: ['text/plain'] },
      access: [{ role: 'author', read: 'ALL', list: 'ALL', write: 'ALL' }],
    },
    // Anyone may upload here, so a delete of a file that isn't there reaches
    // the "no such file" branch.
    'd69:drop': {
      blob: { maxBytes: 1000, contentTypes: ['text/plain'] },
      access: [{ role: 'public', read: 'ALL', list: 'ALL', write: 'ALL' }],
    },
  },
} as unknown as Manifest

const NOT_FOUND = { status: 404, body: { error: 'not-found', message: 'not found' } }

describe('a refusal a privilege causes looks like any other (D35, #5069)', () => {
  let dir = ''
  let host: LocalHost
  const fn = (name: string) => `${host.url}/demo-local/us-central1/${name}`
  const token = (sub: string) => devToken({ sub, email: `${sub}@example.invalid`, email_verified: true })
  // Every privileged role, and the other half of a shared role document.
  const BOSS = 'd69-boss'
  const DEV = 'd69-dev'
  const CO_HOLDER = 'd69-co-holder'
  const callers = () => ({
    // Signed in, holding no role: the answer everyone else is compared with.
    reader: token('d69-reader'),
    boss: token(BOSS),
    dev: token(DEV),
  })
  const call = async (method: string, url: string, who: string, body?: unknown, type = 'application/json') => {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': type, Authorization: `Bearer ${who}` },
      ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
    })
    const text = await res.text()
    let parsed: unknown = text
    try {
      parsed = JSON.parse(text)
    } catch {
      // a text answer stays text
    }
    return { status: res.status, body: parsed }
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'privilege-shaped-'))
    host = await serveLocal({ dataDir: dir, port: 0 })
    await installAsOperator(dataStore, MANIFEST)
    // Not developer: a developer reads every module, and the module test
    // below needs a refusal.
    const coHolder = await ensurePerson(dataStore, CO_HOLDER)
    await grantRole(dataStore, 'd69-boss', BOSS, ['owner', 'admin', 'configurator', 'editor'], {
      name: 'Boss',
      persons: [await ensurePerson(dataStore, BOSS), coHolder],
      contacts: [
        { type: 'email', value: `${BOSS}@example.invalid` },
        { type: 'email', value: `${CO_HOLDER}@example.invalid` },
      ],
    })
    await grantRole(dataStore, 'd69-dev', DEV, ['developer'], { name: 'Dev' })
    await dataStore.set('d69:closed/secret', { title: 'hidden' })
    await dataStore.set('module/d69-private', { name: 'd69-private', source: 'export default 1', tags: [] })
  })
  afterAll(async () => {
    await host?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('/doc and /docs: an owner, admin or developer refused gets the 404 a reader gets, the same bytes', async () => {
    const { reader, boss, dev } = callers()
    const asks = [
      ['GET', `${fn('doc')}?p=d69:closed/secret`, undefined],
      ['GET', `${fn('doc')}?p=d69:closed/nobody`, undefined],
      ['PUT', fn('doc'), { p: 'd69:closed/secret', data: { title: 'mine' } }],
      ['DELETE', `${fn('doc')}?p=d69:closed/secret`, undefined],
      ['GET', `${fn('docs')}?p=d69:closed`, undefined],
      ['POST', fn('docs'), { writes: [{ p: 'd69:closed/new', data: { title: 'x' } }] }],
    ] as const
    for (const [method, url, body] of asks) {
      const everyone = await Promise.all([reader, boss, dev].map((who) => call(method, url, who, body)))
      expect([method, url, everyone]).toEqual([method, url, [NOT_FOUND, NOT_FOUND, NOT_FOUND]])
    }
    // And nothing was written.
    expect((await dataStore.get('d69:closed/secret')).data).toMatchObject({ title: 'hidden' })
  })

  test('the same owner signed in with an authenticator app is trusted, and told; a strong sign-in without a role is not (#5030)', async () => {
    const at = (sub: string, level: 'provider' | 'two-factor') =>
      devToken({ sub, email: `${sub}@example.invalid`, email_verified: true, ...devSignIn(level) })
    const url = `${fn('doc')}?p=d69:closed/secret`
    expect(await call('GET', url, at(BOSS, 'provider'))).toEqual(NOT_FOUND)
    expect(await call('GET', url, at('d69-reader', 'two-factor'))).toEqual(NOT_FOUND)
    const told = await call('GET', url, at(BOSS, 'two-factor'))
    expect(told).toEqual({ status: 403, body: { error: 'forbidden', message: 'forbidden' } })
  })

  test('/blob: a refused file, and a delete of one that isn\'t there, are the 404 for an owner too', async () => {
    const { reader, boss } = callers()
    const blob = (method: string, path: string, who: string, body?: string) =>
      call(method, `${fn('blob')}/${path}`, who, body, 'text/plain')
    for (const who of [reader, boss]) {
      expect(await blob('GET', 'd69:vault/x.txt', who)).toEqual(NOT_FOUND)
      expect(await blob('PUT', 'd69:vault/x.txt', who, 'hi')).toEqual(NOT_FOUND)
      expect(await blob('DELETE', 'd69:drop/nobody.txt', who)).toEqual(NOT_FOUND)
    }
  })

  test("/esm: a module the caller may not read is 'not found' for an owner, not the rule's own words", async () => {
    const { reader, boss } = callers()
    for (const who of [reader, boss]) {
      expect(await call('GET', `${fn('esm')}/esm/d69-private.js`, who)).toEqual({ status: 404, body: 'not found' })
    }
  })

  test('/gen: neither the missing key and its set-up command nor the provider\'s error reaches an owner', async () => {
    const { boss } = callers()
    const kept = GEN_SECRETS.map((name) => [name, process.env[name]] as const)
    const realFetch = globalThis.fetch
    try {
      for (const name of GEN_SECRETS) delete process.env[name]
      const unset = await call('POST', fn('gen'), boss, { prompt: 'hi', modelId: 'gemini-2.5-pro' })
      expect(unset).toEqual({ status: 500, body: GENERATION_FAILED })
      expect(JSON.stringify(unset)).not.toMatch(/secret|key|gemini/i)

      // A key set, and the provider failing: its words stay in the log.
      process.env['chatgpt-api-key'] = 'not-a-real-key'
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
        String(input).startsWith('https://api.openai.com/')
          ? new Response('quota exceeded for org-12345', { status: 429, statusText: 'quota exceeded for org-12345' })
          : realFetch(input, init)) as typeof fetch
      const failed = await call('POST', fn('gen'), boss, { prompt: 'hi', modelId: 'gpt-4o' })
      expect(failed).toEqual({ status: 500, body: GENERATION_FAILED })
    } finally {
      globalThis.fetch = realFetch
      for (const [name, value] of kept) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  })

  test('/hello says whether the caller signed in, and nothing about who it is or the request', async () => {
    const { boss } = callers()
    const signed = await call('GET', `${fn('hello')}?name=ada`, boss)
    expect(signed.status).toBe(200)
    const body = signed.body as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['result', 'signedIn', 'timestamp', 'version'])
    expect([body.result, body.signedIn, body.version]).toEqual(['hello ada too!', true, 3])
    expect(JSON.stringify(body)).not.toMatch(/owner|admin|Boss|example\.invalid|authorization|bearer/i)
    const nobody = (await (await fetch(fn('hello'))).json()) as Record<string, unknown>
    expect([nobody.result, nobody.signedIn]).toEqual(['hello to you too!', false])
  })

  test("GET /user: the caller's own roles, never its role document's other holders or their addresses", async () => {
    const { boss } = callers()
    const me = await call('GET', fn('user'), boss)
    expect(me.status).toBe(200)
    const body = me.body as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['accountToken', 'name', 'principal', 'roles'])
    expect(body.name).toBe('Boss')
    expect([...(body.roles as string[])].sort()).toEqual(['admin', 'configurator', 'editor', 'owner'])
    expect((body.principal as { uid: string }).uid).toBe(BOSS)
    expect(JSON.stringify(body)).not.toContain(CO_HOLDER)
    expect(JSON.stringify(body)).not.toContain('persons')
    expect(JSON.stringify(body)).not.toContain('contacts')
  })
})
