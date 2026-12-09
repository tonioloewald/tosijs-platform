/**
 * D35: an unsigned caller's failed request gets the endpoint's one answer,
 * whatever went wrong (#5064, #5065). The owner: an untrusted caller
 * "shouldn't be able to tell if they crashed something or were violating
 * access rules or the thing doesn't exist". A signed-in caller still gets
 * what it can act on.
 *
 * /doc, /docs and /blob are driven through the Bun host (real endpoints,
 * SQLite, dev identities), so the answers are the bytes a client receives,
 * headers included. /signin, /outbound, /run and /preview have the same test
 * in their own files, where their fakes are.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { createServer, type Server } from 'http'
import express, { type Response as ExpressResponse } from 'express'
import { tmpdir } from 'os'
import { join } from 'path'
import { serveLocal, type LocalHost } from './adapters/bun/serve'
import { dataStore, setDataStoreProvider, type DataStoreProvider } from './datastore'
import { devToken } from './adapters/local/identity'
import { installAsOperator } from './install/operator'
import type { Manifest } from './install/manifest'
import { oneAnswerIfUnsigned } from './errors'

/** A collection anyone may write, with a schema and a unique field; one nobody unsigned may touch. */
const MANIFEST = {
  manifest: 1,
  name: 'd35',
  version: '1.0.0',
  collections: {
    'd35:note': {
      schema: {
        type: 'object',
        properties: { title: { type: 'string' }, body: { type: 'string' } },
        required: ['title'],
      },
      unique: ['title'],
      access: [{ role: 'public', read: 'ALL', list: 'ALL', write: 'ALL' }],
    },
    'd35:closed': {
      schema: { type: 'object', properties: { title: { type: 'string' } } },
      access: [{ role: 'author', read: 'ALL', list: 'ALL', write: 'ALL' }],
    },
    // A storage area anyone may upload small text files to, and one nobody unsigned may.
    'd35:drop': {
      blob: { maxBytes: 1000, contentTypes: ['text/plain'] },
      access: [{ role: 'public', read: 'ALL', list: 'ALL', write: 'ALL' }],
    },
    'd35:vault': {
      blob: { maxBytes: 1000, contentTypes: ['text/plain'] },
      access: [{ role: 'author', read: 'ALL', list: 'ALL', write: 'ALL' }],
    },
  },
} as unknown as Manifest

/** What a client can tell answers apart by: status, body and the headers that vary by branch. */
async function seen(res: Response): Promise<string> {
  return JSON.stringify({
    status: res.status,
    body: await res.text(),
    type: res.headers.get('content-type'),
    cache: res.headers.get('cache-control'),
  })
}

const ONE_ANSWER = JSON.stringify({
  status: 404,
  body: '{"error":"not-found","message":"not found"}',
  type: 'application/json; charset=utf-8',
  cache: 'no-store',
})

describe('an unsigned caller gets one answer for every failure (D35, #5064, #5065)', () => {
  let dir = ''
  let host: LocalHost
  const fn = (name: string) => `${host.url}/demo-local/us-central1/${name}`
  // Signed in, with no role document: no roles, but who they are.
  const signedIn = devToken({ sub: 'd35-reader', email: 'reader@example.invalid', email_verified: true })
  const call = (endpoint: string, method: string, token: string | null, body?: unknown, query = '') =>
    fetch(`${fn(endpoint)}${query}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  const doc = (method: string, token: string | null, body?: unknown, query = '') => call('doc', method, token, body, query)
  const docs = (method: string, token: string | null, body?: unknown, query = '') => call('docs', method, token, body, query)

  /** Runs `during` with the request store's named methods failing, as a store outage would. */
  async function withStoreFailing<T>(methods: string[], during: () => Promise<T>): Promise<T> {
    const real = setDataStoreProvider(null)
    const broken = new Proxy(real, {
      get(target, key) {
        if (key !== 'storeFor') return Reflect.get(target, key)
        return (collections: Parameters<DataStoreProvider['storeFor']>[0]) => {
          const store = target.storeFor(collections)
          return new Proxy(store, {
            get(s, k) {
              if (typeof k === 'string' && methods.includes(k)) {
                return () => {
                  throw new Error('the disk is on fire')
                }
              }
              const v = Reflect.get(s, k)
              return typeof v === 'function' ? v.bind(s) : v
            },
          })
        }
      },
    })
    setDataStoreProvider(broken)
    try {
      return await during()
    } finally {
      setDataStoreProvider(real)
    }
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'one-answer-'))
    host = await serveLocal({ dataDir: dir, port: 0 })
    await installAsOperator(dataStore, MANIFEST)
  })
  afterAll(async () => {
    await host?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test("a legitimate request still gets its legitimate answer", async () => {
    expect((await doc('POST', null, { p: 'd35:note/first', data: { title: 'taken' } })).status).toBe(200)
    const read = await doc('GET', null, undefined, '?p=d35:note/first')
    expect(read.status).toBe(200)
    expect((await read.json()).title).toBe('taken')
    const list = await docs('GET', null, undefined, '?p=d35:note')
    expect(list.status).toBe(200)
    expect(Array.isArray(await list.json())).toBe(true)
    // A document that isn't there is the 404 it always was.
    expect(await seen(await doc('GET', null, undefined, '?p=d35:note/nobody'))).toBe(ONE_ANSWER)
  })

  test('/doc: invalid, conflicting, refused, oversized, malformed and crashed writes answer the same bytes', async () => {
    const answers = {
      invalid: await seen(await doc('POST', null, { p: 'd35:note/a', data: { body: 'no title' } })),
      conflict: await seen(await doc('POST', null, { p: 'd35:note/b', data: { title: 'taken' } })),
      refused: await seen(await doc('POST', null, { p: 'd35:closed/c', data: { title: 'x' } })),
      oversized: await seen(await doc('POST', null, { p: 'd35:note/d', data: { title: 'big', body: 'x'.repeat(1_100_000) } })),
      noPath: await seen(await doc('POST', null, { data: { title: 'x' } })),
      badPath: await seen(await doc('GET', null, undefined, '?p=d35:note')),
      forgedToken: await seen(await doc('POST', 'not-a-dev-token', { p: 'd35:note/e', data: { body: 'no title' } })),
      storeFailed: await withStoreFailing(['set'], async () =>
        seen(await doc('POST', null, { p: 'd35:note/f', data: { title: 'fine' } }))
      ),
    }
    for (const [what, answer] of Object.entries(answers)) expect(`${what}: ${answer}`).toBe(`${what}: ${ONE_ANSWER}`)
    // And nothing was written by any of them.
    for (const id of ['a', 'b', 'd', 'e', 'f']) expect((await dataStore.get(`d35:note/${id}`)).exists).toBe(false)
  })

  test('/docs: a refused, invalid or malformed commit, a bad query and a failed list answer the same bytes', async () => {
    const answers = {
      malformed: await seen(await docs('POST', null, { writes: 'nope' })),
      invalid: await seen(await docs('POST', null, { writes: [{ p: 'd35:note/g', method: 'POST', data: { body: 'no title' } }] })),
      refused: await seen(await docs('POST', null, { writes: [{ p: 'd35:closed/h', method: 'POST', data: { title: 'x' } }] })),
      notSequenced: await seen(await docs('GET', null, undefined, '?p=d35:note&since=0')),
      badModifiedAfter: await seen(await docs('GET', null, undefined, '?p=d35:note&modifiedAfter=whenever')),
      refusedList: await seen(await docs('GET', null, undefined, '?p=d35:closed')),
      listFailed: await withStoreFailing(['query', 'scan'], async () => seen(await docs('GET', null, undefined, '?p=d35:note'))),
    }
    for (const [what, answer] of Object.entries(answers)) expect(`${what}: ${answer}`).toBe(`${what}: ${ONE_ANSWER}`)
  })

  test('/blob: a bad path, a refused, oversized or wrong-typed upload and a bad move answer the same bytes (#5065)', async () => {
    const blob = (method: string, path: string, token: string | null, body?: string | object, type = 'text/plain') =>
      fetch(`${fn('blob')}/${path}`, {
        method,
        headers: { 'Content-Type': typeof body === 'object' ? 'application/json' : type, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        ...(body !== undefined ? { body: typeof body === 'object' ? JSON.stringify(body) : body } : {}),
      })
    // Legitimate: an upload anyone may make, read back.
    expect((await blob('PUT', 'd35:drop/hello.txt', null, 'hello')).status).toBe(200)
    expect(await (await blob('GET', 'd35:drop/hello.txt', null)).text()).toBe('hello')
    const answers = {
      missing: await seen(await blob('GET', 'd35:drop/nobody.txt', null)),
      noArea: await seen(await blob('GET', '', null)),
      notAnArea: await seen(await blob('GET', 'd35:note/x.txt', null)),
      refused: await seen(await blob('PUT', 'd35:vault/x.txt', null, 'secret')),
      oversized: await seen(await blob('PUT', 'd35:drop/big.txt', null, 'x'.repeat(2000))),
      wrongType: await seen(await blob('PUT', 'd35:drop/x.zip', null, 'PK', 'application/zip')),
      badMove: await seen(await blob('POST', '', null, { op: 'move' })),
    }
    for (const [what, answer] of Object.entries(answers)) expect(`${what}: ${answer}`).toBe(`${what}: ${ONE_ANSWER}`)
    // A signed-in caller hears what to fix in its own upload.
    expect((await blob('PUT', 'd35:drop/x.zip', signedIn, 'PK', 'application/zip')).status).toBe(415)
  })

  test('a signed-in caller still gets what it can act on', async () => {
    const invalid = await doc('POST', signedIn, { p: 'd35:note/i', data: { body: 'no title' } })
    expect(invalid.status).toBe(400)
    expect((await invalid.json()).error).toBe('schema')
    const conflict = await doc('POST', signedIn, { p: 'd35:note/j', data: { title: 'taken' } })
    expect(conflict.status).toBe(400)
    expect((await conflict.json()).error).toBe('unique')
    const oversized = await doc('POST', signedIn, { p: 'd35:note/k', data: { title: 'big', body: 'x'.repeat(1_100_000) } })
    expect(oversized.status).toBe(413)
    const notSequenced = await docs('GET', signedIn, undefined, '?p=d35:note&since=0')
    expect(notSequenced.status).toBe(400)
    expect((await notSequenced.json()).error).toBe('not-sequenced')
    // A failure of the platform's own is a bare 500 for anyone.
    const failed = await withStoreFailing(['set'], async () => doc('POST', signedIn, { p: 'd35:note/l', data: { title: 'fine' } }))
    expect(failed.status).toBe(500)
    expect(await failed.json()).toEqual({ error: 'internal', message: 'save failed' })
  })
})

describe('oneAnswerIfUnsigned, on an Express response', () => {
  let server: Server
  let base = ''
  const routes: Record<string, (res: ExpressResponse) => void> = {
    // A plain-text 500, as a host sends for a handler that throws.
    crash: (res) => {
      res.status(500).send('Internal Server Error')
    },
    // Set to text first: the one answer is still JSON.
    typed: (res) => {
      res.type('text/plain').status(400).send('bad thing')
    },
    limited: (res) => {
      res.set('Retry-After', '7')
      res.status(429).json({ error: 'rate-limited', message: 'too many requests' })
    },
    ok: (res) => {
      res.status(200).send('created x')
    },
  }

  beforeAll(async () => {
    const app = express()
    app.get('/:who/:route', (req, res) => {
      oneAnswerIfUnsigned(res, req.params.who === 'signed' ? { principal: { uid: 'u' } } : {})
      routes[req.params.route](res)
    })
    server = createServer(app)
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()))
    const address = server.address()
    base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
  })
  afterAll(() => new Promise<void>((done) => server.close(() => done())))

  test('a bare send and a text answer become the one answer', async () => {
    expect(await seen(await fetch(`${base}/anon/crash`))).toBe(ONE_ANSWER)
    expect(await seen(await fetch(`${base}/anon/typed`))).toBe(ONE_ANSWER)
  })

  test('a 429 passes with its Retry-After, and a success is untouched', async () => {
    const limited = await fetch(`${base}/anon/limited`)
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBe('7')
    const ok = await fetch(`${base}/anon/ok`)
    expect(ok.status).toBe(200)
    expect(await ok.text()).toBe('created x')
  })

  test("a signed-in caller's answers are untouched", async () => {
    const typed = await fetch(`${base}/signed/typed`)
    expect(typed.status).toBe(400)
    expect(await typed.text()).toBe('bad thing')
  })
})
