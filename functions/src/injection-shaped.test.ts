/**
 * A string shaped like SQL injection is a string (D35, #5071; the owner's
 * example, 2026-12-09): if anyone may list songs, asking for one that isn't
 * there says so, and asking for `' OR 1=1 --` says exactly the same. No answer
 * remarks on it, since that would tell a prober what is being looked for.
 *
 * On both stores, through the list itself; then over HTTP on the Bun host
 * (SQLite, where the strings would matter), comparing the bytes a client gets.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { CollectionMap } from './collections/access'
import { listRecords } from './collections/list'
import { MemoryStore, type Store } from './collections/store'
import { SqliteStore } from './adapters/sqlite/store'
import { serveLocal, type LocalHost } from './adapters/bun/serve'
import { devToken } from './adapters/local/identity'
import { dataStore } from './datastore'
import { installAsOperator } from './install/operator'
import { grantRole } from './role-fixture.suite'
import type { Manifest } from './install/manifest'

/** Documents, in id order. The last names are the ones a careless split or quote would confuse. */
const SONGS: Record<string, { name: string; tags: string[] }> = {
  a: { name: 'Yesterday', tags: ['slow'] },
  b: { name: "o'brien", tags: ["rock'n'roll"] },
  c: { name: 'E=mc2', tags: ['a=b'] },
}

/** Values to look for. None is any song's name or tag. */
const SHAPED = [
  "' OR 1=1 --",
  '" OR 1=1 --',
  "' OR '1'='1",
  "x'); DROP TABLE documents; --",
  "Yesterday' --",
  "Yesterday=1' OR '1'='1",
  "Yesterday' UNION SELECT data FROM documents --",
  '$.name',
  '%',
]
const ORDERS = ["name' OR 1=1--", "x'); DROP TABLE documents; -- asc", 'name desc; DROP TABLE documents', "name')) --(desc)"]
/** An order nobody would call an attack, and no field either: what any unusable one gets. */
const NOT_AN_ORDER = 'by the name'

const KEYS = { unique: { song: ['name'] }, tagFields: { song: ['tags'] } }
const collections = { song: { unique: ['name'], tagFields: ['tags'] } } as unknown as CollectionMap

const stores: Array<[string, () => Store]> = [
  ['MemoryStore', () => new MemoryStore({}, { song: ['name', 'tags'] })],
  ['SqliteStore', () => new SqliteStore(':memory:', KEYS)],
]

describe.each(stores)('injection-shaped lists: %s (#5071)', (_name, make) => {
  const filled = async () => {
    const store = make()
    for (const [id, song] of Object.entries(SONGS)) await store.set(`song/${id}`, song)
    return store
  }
  const list = async (store: Store, path: string, order = '') =>
    (await listRecords(store, path, { limit: 10, order, collections })).map((r) => r._path)

  test('a value finds what is called that, and nothing otherwise', async () => {
    const store = await filled()
    expect(await list(store, 'song/name=No Such Song')).toEqual([])
    for (const value of SHAPED) {
      for (const field of ['name', 'tags']) expect([field, value, await list(store, `song/${field}=${value}`)]).toEqual([field, value, []])
      expect([value, await store.resolve(`song/name=${value}`)]).toEqual([value, new Error(`record not found song/name=${value}`)])
    }
    expect(await list(store, "song/name=o'brien")).toEqual(['song/b'])
    expect(await list(store, "song/tags=rock'n'roll")).toEqual(['song/b'])
  })

  test('the value is all of what follows the first "="', async () => {
    const store = await filled()
    expect(await list(store, 'song/name=E=mc2')).toEqual(['song/c'])
    expect(await list(store, 'song/tags=a=b')).toEqual(['song/c'])
    expect(await store.resolve('song/name=E=mc2')).toBe('song/c')
    // It isn't "Yesterday", and a write naming it must not land there.
    expect(await list(store, 'song/name=Yesterday=1')).toEqual([])
    expect(await store.resolve('song/name=Yesterday=1')).toBeInstanceOf(Error)
  })

  test('a field that can’t be asked about, or a collection that isn’t one, lists nothing', async () => {
    const store = await filled()
    for (const path of ["song/_id=' OR 1=1", "song/name' OR '1'='1", 'song; DROP TABLE documents', "song' --"]) expect([path, await list(store, path)]).toEqual([path, []])
  })

  test('an order that isn’t one is no order, and every song is still there', async () => {
    const store = await filled()
    const plain = await list(store, 'song', NOT_AN_ORDER)
    expect(plain).toEqual(['song/a', 'song/b', 'song/c'])
    for (const order of ORDERS) expect([order, await list(store, 'song', order)]).toEqual([order, plain])
    expect(await list(store, 'song', 'name(desc)')).toEqual(['song/b', 'song/a', 'song/c'])
  })
})

const MANIFEST = {
  manifest: 1,
  name: 'd71',
  version: '1.0.0',
  collections: {
    'd71:song': {
      schema: { type: 'object', properties: { name: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } } },
      unique: ['name'],
      tagFields: ['tags'],
      access: [
        { role: 'public', read: 'ALL', list: 'ALL' },
        { role: 'author', write: 'ALL' },
      ],
    },
  },
} as unknown as Manifest

describe('injection-shaped requests over HTTP: the same bytes as a real miss (#5071)', () => {
  let dir = ''
  let host: LocalHost
  /** Every answer any test here got. */
  const answers: string[] = []
  /** A client address per request: a rate limit answers everything alike, and would pass for a miss. */
  let clients = 0
  const ask = async (path: string, who: string | null, method = 'GET', body?: unknown) => {
    const res = await fetch(`${host.url}/demo-local/us-central1/${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': `198.51.${100 + Math.floor(++clients / 250)}.${clients % 250}`,
        ...(who ? { Authorization: `Bearer ${devToken({ sub: who })}` } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    const answer = { status: res.status, body: await res.text() }
    expect(answer.status).not.toBe(429)
    answers.push(answer.body)
    return answer
  }
  const q = encodeURIComponent

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'injection-shaped-'))
    host = await serveLocal({ dataDir: dir, port: 0 })
    await installAsOperator(dataStore, MANIFEST)
    await grantRole(dataStore, 'd71-author', 'd71-author', ['author'])
    for (const [id, song] of Object.entries(SONGS)) await dataStore.set(`d71:song/${id}`, song)
  })
  afterAll(async () => {
    await host?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // The author may write and delete songs, so only the name keeps theirs from landing on one.
  test.each([['signed out', null], ['signed in', 'd71-reader'], ['an author', 'd71-author']] as const)('%s', async (_who, who) => {
    const same = async (missing: string, shaped: string[], method = 'GET', body?: (p: string) => unknown) => {
      const url = (p: string) => (method === 'GET' || method === 'DELETE' ? p : p.split('?')[0])
      const miss = await ask(url(missing), who, method, body?.(missing))
      for (const path of shaped) expect([path, await ask(url(path), who, method, body?.(path))]).toEqual([path, miss])
      return miss
    }
    // Lists: nothing found, said as nothing found.
    const NOTHING = { status: 200, body: '[]' }
    const NOT_THERE = 404
    expect(await same(`docs?p=${q('d71:song/name=No Such Song')}`, SHAPED.flatMap((v) => [`docs?p=${q(`d71:song/name=${v}`)}`, `docs?p=${q(`d71:song/tags=${v}`)}`]))).toEqual(NOTHING)
    expect(await same(`docs?p=${q('d71:song/colour=blue')}`, [`docs?p=${q("d71:song/_id=' OR 1=1")}`])).toEqual(NOTHING)
    expect((await same('docs?p=nosuch', [`docs?p=${q('d71:song; DROP TABLE documents')}`, `docs?p=${q("d71:song' OR '1'='1")}`])).status).toBe(NOT_THERE)
    const all = await same(`docs?p=d71:song&o=${q(NOT_AN_ORDER)}`, ORDERS.map((o) => `docs?p=d71:song&o=${q(o)}`))
    expect(JSON.parse(all.body)).toHaveLength(3)
    await same('docs?p=d71:song&f=nosuch', [`docs?p=d71:song&f=${q("name') FROM documents --")}`])
    await same('docs?p=d71:song&c=some', [`docs?p=d71:song&c=${q('1 OR 1=1')}`])
    // One document, to read or to write.
    const byName = (v: string) => `doc?p=${q(`d71:song/name=${v}`)}`
    const byId = (v: string) => `doc?p=${q(`d71:song/${v}`)}`
    expect((await same(byName('No Such Song'), SHAPED.map(byName))).status).toBe(NOT_THERE)
    expect((await same(byId('nosuch'), ["' OR '1", "a' --", "a'; DROP TABLE documents; --"].map(byId))).status).toBe(NOT_THERE)
    expect((await same(byName('No Such Song'), SHAPED.map(byName), 'DELETE')).status).toBe(NOT_THERE)
    const patched = await same(byName('No Such Song'), SHAPED.map(byName), 'PATCH', (p) => ({ p: decodeURIComponent(p.split('p=')[1]), data: { name: 'gone' } }))
    expect(patched.status).toBe(NOT_THERE)

    // What is really called that is found.
    expect(JSON.parse((await ask(`docs?p=${q("d71:song/name=o'brien")}`, who)).body).map((r: { name: string }) => r.name)).toEqual(["o'brien"])
    expect(JSON.parse((await ask(byName('E=mc2'), who)).body).name).toBe('E=mc2')
  })

  test('afterwards every song is as it was, and no answer remarked on any of it', async () => {
    for (const [id, song] of Object.entries(SONGS)) expect((await dataStore.get(`d71:song/${id}`)).data).toMatchObject(song)
    expect(answers.length).toBeGreaterThan(100)
    for (const answer of answers) expect(answer).not.toMatch(/injection|illegal|malicious|suspicious|attack|sql/i)
  })
})
