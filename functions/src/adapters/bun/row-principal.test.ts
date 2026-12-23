/**
 * Row visibility relative to the caller (#4449), end to end on the Bun host:
 * real HTTP to `/doc` and `/docs`, rules from an installed manifest, dev tokens.
 *
 * Two consumers asked for it. Longtime Listener keeps each account's library
 * readable by that account alone (`owner` is the caller's person), and its
 * accounts never get a role document. virta needs a restricted class: some
 * tasks only the people named in `readers` may see.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { serveLocal, type LocalHost } from './serve'
import { dataStore } from '../../datastore'
import { grantRole } from '../../role-fixture.suite'
import { ensurePerson } from '../../persons'
import { devToken } from '../local/identity'
import { installAsOperator } from '../../install/operator'
import { installedRegistry } from '../../install/installed'
import type { Manifest } from '../../install/manifest'
import { getDoc } from '../../doc'

/** Each signed-in caller's person, made before the tests: rows name persons, never uids (D34, #5033). */
const P: Record<string, string> = {}
const own = { visible: { field: 'owner', op: 'eq', principal: 'person' } }
/** Yours, and at your person's id (#4790). In the spelling from before 0.9.0, which means the same. */
const mine = {
  visible: {
    all: [
      { field: 'owner', op: 'eq', principal: 'uid' },
      { field: '_id', op: 'eq', principal: 'uid' },
    ],
  },
}
const SHELF = {
  type: 'object',
  properties: { owner: { type: 'string' }, shows: { type: 'array', items: { type: 'string' } } },
  required: ['owner'],
  additionalProperties: false,
}
const MANIFEST = {
  manifest: 1,
  name: 'll',
  version: '1.0.0',
  collections: {
    'll:library': {
      schema: { type: 'object' },
      envelope: { seq: true },
      // Cached on purpose: the cache must hold the stored document and filter
      // it for each caller, never hand one caller's view to the next.
      cacheLatencySeconds: 60,
      access: [
        { role: 'public', read: own, list: own },
        { role: 'developer', read: 'ALL', write: 'ALL', list: 'ALL' },
      ],
    },
    'll:profile': {
      schema: { type: 'object' },
      envelope: { seq: true },
      access: [
        { role: 'public', list: { ...own, project: { type: 'object', properties: { owner: {}, name: {} } } } },
        { role: 'developer', write: 'ALL', list: 'ALL' },
      ],
    },
    // Per-account WRITES (#4449, write side): a restricted write grant.
    'll:shelf': {
      schema: { type: 'object' },
      access: [{ role: 'public', read: own, list: own, write: { ...own, accept: SHELF } }],
    },
    // The same, on the transactional path (a sequenced collection).
    'll:diary': {
      schema: { type: 'object' },
      envelope: { seq: true },
      access: [{ role: 'public', read: own, list: own, write: { ...own, accept: SHELF } }],
    },
    // One row per person, at their id (#4790): the id rule pins it.
    'll:home': {
      schema: { type: 'object' },
      access: [{ role: 'public', read: mine, list: mine, write: { ...mine, accept: SHELF } }],
    },
    // The same, sequenced: the transactional path, and deltas.
    'll:journal': {
      schema: { type: 'object' },
      envelope: { seq: true },
      access: [{ role: 'public', read: mine, list: mine, write: { ...mine, accept: SHELF } }],
    },
    // ALL for authors: what a token's method caveats must still narrow.
    'll:notes': {
      schema: { type: 'object' },
      access: [{ role: 'author', write: 'ALL', read: 'ALL' }],
    },
    'll:task': {
      schema: { type: 'object' },
      access: [
        {
          role: 'public',
          list: {
            visible: {
              any: [
                { field: 'restricted', op: 'absent' },
                { field: 'readers', op: 'includes', principal: 'uid' },
              ],
            },
          },
        },
        { role: 'developer', write: 'ALL', list: 'ALL' },
      ],
    },
  },
} as unknown as Manifest

describe('row visibility relative to the caller (#4449)', () => {
  let dir = ''
  let host: LocalHost
  // Its own address: rate limits are process-wide (see rooms-socket.test.ts).
  const CLIENT = '198.51.100.45'
  const ada = devToken({ sub: 'ada' })
  const bob = devToken({ sub: 'bob' })
  const dev = devToken({ sub: 'row-dev' })
  const call = (fn: string, method: string, token: string | null, query = '', body?: unknown, client = CLIENT) =>
    fetch(`${host.url}/demo-local/us-central1/${fn}${query}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': client,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
  const write = async (p: string, data: Record<string, unknown>) => {
    const res = await call('doc', 'POST', dev, '', { p, data })
    expect(res.status).toBe(200)
  }
  const read = (token: string | null, p: string) => call('doc', 'GET', token, `?p=${p}`)
  const list = async (token: string | null, query: string) => {
    const res = await call('docs', 'GET', token, query)
    expect(res.status).toBe(200)
    return res.json()
  }
  const owners = (rows: Array<{ owner?: string }>) => rows.map((r) => r.owner).sort()

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'row-principal-'))
    host = await serveLocal({ dataDir: dir, port: 0 })
    await installAsOperator(dataStore, MANIFEST)
    for (const uid of ['ada', 'bob', 'cy']) P[uid] = await ensurePerson(dataStore, uid)
    // Only the developer has a role document. ada and bob are signed in and
    // nothing more, like a podcast player's accounts.
    await grantRole(dataStore, 'row-hum', 'row-hum', ['author'])
    await grantRole(dataStore, 'row-dev', 'row-dev', ['developer'])
    await write('ll:library/ada', { owner: P.ada, shows: ['a'] })
    await write('ll:library/bob', { owner: P.bob, shows: ['b'] })
    await write('ll:task/open', { title: 'open' })
    await write('ll:task/secret', { title: 'secret', restricted: true, readers: [P.ada] })
  })
  afterAll(async () => {
    await host?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('a signed-in caller with no role document reads their own row, and only theirs', async () => {
    const mine = await read(ada, 'll:library/ada')
    expect(mine.status).toBe(200)
    expect((await mine.json()).shows).toEqual(['a'])
    // Opaque, like a missing document.
    expect((await read(bob, 'll:library/ada')).status).toBe(404)
    expect((await read(null, 'll:library/ada')).status).toBe(404)
  })

  test("getDoc's read cache never hands one caller's row to another", async () => {
    // getDoc (what SSR and the blog read through) caches a collection with
    // cacheLatencySeconds. It used to cache the FIRST caller's filtered result
    // by path and return it to anyone holding any grant for the TTL.
    const as = (token: string | null) =>
      ({ method: 'GET', headers: token ? { authorization: `Bearer ${token}` } : {} }) as never
    const cy = devToken({ sub: 'cy' })
    const path = 'll:library/cy'
    await write(path, { owner: P.cy, shows: ['cached'] })
    const cys = await getDoc(as(cy), {} as never, path)
    expect(cys).toMatchObject({ ok: true, data: { owner: P.cy, shows: ['cached'] } })
    // Cached now. ada and anonymous ask within the TTL.
    expect((await getDoc(as(ada), {} as never, path)).ok).toBe(false)
    expect((await getDoc(as(null), {} as never, path)).ok).toBe(false)
    // A grant of ALL still gets the whole stored document from the cache.
    expect(await getDoc(as(dev), {} as never, path)).toMatchObject({ ok: true, data: { owner: P.cy } })
  })

  test('a list holds only the caller’s rows; anonymous gets none', async () => {
    expect(owners(await list(ada, '?p=ll:library'))).toEqual([P.ada])
    expect(owners(await list(bob, '?p=ll:library'))).toEqual([P.bob])
    expect(await list(null, '?p=ll:library')).toEqual([])
    expect(owners(await list(dev, '?p=ll:library'))).toEqual([P.ada, P.bob, P.cy].sort())
  })

  test('a delta from since=0 is filtered the same way', async () => {
    const delta = async (token: string | null) => (await list(token, '?p=ll:library&since=0&c=50')).rows
    expect(owners(await delta(ada))).toEqual([P.ada])
    expect(owners(await delta(bob))).toEqual([P.bob])
    expect(await delta(null)).toEqual([])
  })

  test('a delta hides what the projection hides, and keeps _seq', async () => {
    await write('ll:profile/ada', { owner: P.ada, name: 'Ada', secret: 'only the developer' })
    const listed = (await list(ada, '?p=ll:profile')) as Array<Record<string, unknown>>
    expect(listed.map((r) => r.secret)).toEqual([undefined])
    const { rows } = await list(ada, '?p=ll:profile&since=0&c=50')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ owner: P.ada, name: 'Ada' })
    // A delta used to return the stored row, every field included.
    expect(rows[0].secret).toBeUndefined()
    expect(rows[0]._by).toBeUndefined()
    expect(typeof rows[0]._seq).toBe('number')
  })

  test('a restricted class: only the named readers see it, everyone sees the rest', async () => {
    const titles = async (token: string | null) =>
      ((await list(token, '?p=ll:task')) as Array<{ title: string }>).map((t) => t.title).sort()
    expect(await titles(ada)).toEqual(['open', 'secret'])
    expect(await titles(bob)).toEqual(['open'])
    expect(await titles(null)).toEqual(['open'])
  })

  describe('restricted writes: each account writes its own rows only', () => {
    const put = (token: string | null, method: string, p: string, data: Record<string, unknown>) =>
      call('doc', method, token, '', { p, data })
    const stored = async (p: string) => {
      const doc = await dataStore.get(p)
      return doc.exists ? doc.data : undefined
    }

    test('an account creates and edits its own row', async () => {
      expect((await put(ada, 'POST', 'll:shelf/ada', { owner: P.ada, shows: ['x'] })).status).toBe(200)
      expect((await put(ada, 'PATCH', 'll:shelf/ada', { shows: ['x', 'y'] })).status).toBe(200)
      expect((await stored('ll:shelf/ada'))?.shows).toEqual(['x', 'y'])
      // Attributed to who wrote it.
      expect((await stored('ll:shelf/ada'))?._by).toMatchObject({ uid: 'ada' })
    })

    test("a row naming someone else is refused, and nothing is stored", async () => {
      expect((await put(ada, 'POST', 'll:shelf/planted', { owner: P.bob })).status).toBe(404)
      expect(await stored('ll:shelf/planted')).toBeUndefined()
      expect((await put(null, 'POST', 'll:shelf/anon', { owner: 'x' })).status).toBe(404)
      expect(await stored('ll:shelf/anon')).toBeUndefined()
    })

    test("someone else's row is refused without saying it exists", async () => {
      // Each answer is the same opaque 404 a missing document gets: not
      // "exists" to a POST, not a no-op for an identical body.
      const theirs = await stored('ll:shelf/ada')
      expect((await put(bob, 'PUT', 'll:shelf/ada', { owner: P.bob })).status).toBe(404)
      expect((await put(bob, 'POST', 'll:shelf/ada', { owner: P.bob })).status).toBe(404)
      expect((await put(bob, 'PUT', 'll:shelf/ada', { owner: P.ada, shows: ['x', 'y'] })).status).toBe(404)
      expect((await put(bob, 'PATCH', 'll:shelf/ada', { shows: [] })).status).toBe(404)
      expect(await stored('ll:shelf/ada')).toEqual(theirs)
    })

    test("someone else's row and an id nobody holds get the same answer (0.5.0 review B3)", async () => {
      // Whatever the method, the endpoint, the caller or the path a write
      // takes: an answer that differed would say the row exists.
      const answer = async (res: Response) => ({ status: res.status, body: (await res.text()).replaceAll(/b3-ada|nobody-[\w-]+/g, '<id>') })
      for (const collection of ['ll:shelf', 'll:diary']) {
        expect((await put(ada, 'POST', `${collection}/b3-ada`, { owner: P.ada })).status).toBe(200)
        for (const caller of [null, bob]) {
          for (const method of ['PUT', 'PATCH']) {
            const body = { owner: P.bob, shows: ['x'] }
            const taken = await answer(await put(caller, method, `${collection}/b3-ada`, body))
            const free = await answer(await put(caller, method, `${collection}/nobody-${method}`, body))
            expect({ collection, caller: !!caller, method, ...free }).toEqual({ collection, caller: !!caller, method, ...taken })
            expect(taken.status).toBe(404)
            const batch = (p: string) => call('docs', 'POST', caller, '', { writes: [{ p, data: body, method }] })
            const takenBatch = await answer(await batch(`${collection}/b3-ada`))
            const freeBatch = await answer(await batch(`${collection}/nobody-batch-${method}`))
            expect({ collection, caller: !!caller, method, ...freeBatch }).toEqual({ collection, caller: !!caller, method, ...takenBatch })
          }
          const del = async (p: string) => answer(await call('doc', 'DELETE', caller, `?p=${p}`))
          expect(await del(`${collection}/nobody-delete`)).toEqual(await del(`${collection}/b3-ada`))
        }
        expect(await stored(`${collection}/b3-ada`)).toMatchObject({ owner: P.ada })
      }
    })

    test('an account cannot hand its row to someone else', async () => {
      expect((await put(ada, 'PATCH', 'll:shelf/ada', { owner: P.bob })).status).toBe(404)
      expect((await stored('ll:shelf/ada'))?.owner).toBe(P.ada)
    })

    test('the grant accepts only what its schema says', async () => {
      const res = await put(ada, 'PATCH', 'll:shelf/ada', { admin: true })
      expect(res.status).toBe(400)
      expect((await res.json()).error).toBe('schema')
      expect((await stored('ll:shelf/ada'))?.admin).toBeUndefined()
    })

    test('a delete needs the row to be yours', async () => {
      await put(bob, 'POST', 'll:shelf/bob', { owner: P.bob })
      expect((await call('doc', 'DELETE', ada, '?p=ll:shelf/bob')).status).toBe(404)
      expect(await stored('ll:shelf/bob')).toBeDefined()
      expect((await call('doc', 'DELETE', bob, '?p=ll:shelf/bob')).status).toBe(200)
      expect(await stored('ll:shelf/bob')).toBeUndefined()
    })

    test('a batch with one write that is not yours commits nothing', async () => {
      const res = await call('docs', 'POST', ada, '', {
        writes: [
          { p: 'll:shelf/ada-2', data: { owner: P.ada } },
          { p: 'll:shelf/not-ada', data: { owner: P.bob } },
        ],
      })
      expect(res.status).toBe(404)
      expect(await stored('ll:shelf/ada-2')).toBeUndefined()
      expect(await stored('ll:shelf/not-ada')).toBeUndefined()
    })

    test('racing creates of one id: exactly one lands, and it is the winner’s', async () => {
      const [a, b] = await Promise.all([
        put(ada, 'POST', 'll:shelf/race', { owner: P.ada }),
        put(bob, 'POST', 'll:shelf/race', { owner: P.bob }),
      ])
      expect([a.status, b.status].sort()).toEqual([200, 404])
      expect((await stored('ll:shelf/race'))?.owner).toBe(a.status === 200 ? P.ada : P.bob)
    })

    test('a token cannot reach past its method caveats or the guard through a batch upsert', async () => {
      // A batch write with no method is an upsert: a create is a POST, whatever
      // the gate outside asked. A token minted for PUT alone, by a human who
      // holds only the restricted grant here, planted someone else's row.
      const hum = devToken({ sub: 'row-hum' })
      const minted = await (await call('token', 'POST', hum, '', { label: 'agent', caveats: { roles: ['author'], methods: ['PUT'] } })).json()
      expect(typeof minted.secret).toBe('string')
      const planted = await call('docs', 'POST', minted.secret, '', { writes: [{ p: 'll:shelf/planted-by-token', data: { owner: 'victim', junk: 1 } }] })
      expect(planted.status).toBe(404)
      expect(await stored('ll:shelf/planted-by-token')).toBeUndefined()
      // Nor, where its human may write ALL, may it create what its caveats leave out.
      const created = await call('docs', 'POST', minted.secret, '', { writes: [{ p: 'll:notes/new', data: { n: 1 } }] })
      expect(created.status).toBe(404)
      expect(await stored('ll:notes/new')).toBeUndefined()
      // Its human creates there freely.
      expect((await call('docs', 'POST', hum, '', { writes: [{ p: 'll:notes/new', data: { n: 1 } }] })).status).toBe(200)
      // And the token may update what exists, which PUT covers.
      expect((await call('docs', 'POST', minted.secret, '', { writes: [{ p: 'll:notes/new', data: { n: 2 } }] })).status).toBe(200)
      expect((await stored('ll:notes/new'))?.n).toBe(2)
    })

    test('the transactional path (a sequenced collection) enforces the same', async () => {
      expect((await put(ada, 'POST', 'll:diary/ada', { owner: P.ada })).status).toBe(200)
      expect((await put(ada, 'POST', 'll:diary/planted', { owner: P.bob })).status).toBe(404)
      expect((await put(bob, 'PUT', 'll:diary/ada', { owner: P.bob })).status).toBe(404)
      expect(await stored('ll:diary/planted')).toBeUndefined()
      expect((await stored('ll:diary/ada'))?.owner).toBe(P.ada)
    })
  })

  describe('an id rule: one row per person, at their id (#4790)', () => {
    // An address of its own, so these calls don't spend the suite's rate limit.
    const ID_CLIENT = '198.51.100.46'
    const put = (token: string | null, method: string, p: string, data: Record<string, unknown>) =>
      call('doc', method, token, '', { p, data }, ID_CLIENT)
    const read = (token: string | null, p: string) => call('doc', 'GET', token, `?p=${p}`, undefined, ID_CLIENT)
    const list = async (token: string | null, query: string) => {
      const res = await call('docs', 'GET', token, query, undefined, ID_CLIENT)
      expect(res.status).toBe(200)
      return res.json()
    }
    const stored = async (p: string) => {
      const doc = await dataStore.get(p)
      return doc.exists ? doc.data : undefined
    }

    test("nobody can take someone else's id first, even naming themselves the owner", async () => {
      expect((await put(ada, 'POST', `ll:home/${P.bob}`, { owner: P.ada })).status).toBe(404)
      expect(await stored(`ll:home/${P.bob}`)).toBeUndefined()
      // So bob's own create at his id still works.
      expect((await put(bob, 'POST', 'll:home/bob', { owner: P.bob, shows: ['b'] })).status).toBe(200)
      expect((await put(ada, 'POST', 'll:home/ada', { owner: P.ada })).status).toBe(200)
      // An id that isn't the caller's own is refused whatever it is.
      expect((await put(ada, 'POST', 'll:home/ada-2', { owner: P.ada })).status).toBe(404)
      expect(await stored('ll:home/ada-2')).toBeUndefined()
    })

    test('a stored or posted _id does not stand in for the address', async () => {
      // The body's envelope fields are stripped, and the rule reads the address.
      expect((await put(ada, 'POST', 'll:home/carol', { owner: P.ada, _id: P.ada, _path: `ll:home/${P.ada}` })).status).toBe(404)
      expect(await stored('ll:home/carol')).toBeUndefined()
      // A row planted with someone's id inside it is still not theirs to read.
      await dataStore.set('ll:home/dave', { owner: P.ada, _id: P.ada })
      expect((await read(ada, 'll:home/dave')).status).toBe(404)
      expect(await list(ada, '?p=ll:home')).toEqual([expect.objectContaining({ owner: P.ada, _path: `ll:home/${P.ada}` })])
    })

    test('reads, lists and the owner’s updates go through the same rule', async () => {
      expect((await read(bob, 'll:home/bob')).status).toBe(200)
      expect((await read(ada, `ll:home/${P.bob}`)).status).toBe(404)
      expect((await put(bob, 'PATCH', 'll:home/bob', { shows: ['b', 'c'] })).status).toBe(200)
      expect((await put(ada, 'PATCH', `ll:home/${P.bob}`, { shows: [] })).status).toBe(404)
      expect((await stored(`ll:home/${P.bob}`))?.shows).toEqual(['b', 'c'])
    })

    test('a batch planting someone else’s id commits nothing', async () => {
      const res = await call('docs', 'POST', ada, '', {
        writes: [
          { p: 'll:home/ada', data: { owner: P.ada, shows: ['z'] } },
          { p: 'll:home/erin', data: { owner: P.ada } },
        ],
      }, ID_CLIENT)
      expect(res.status).toBe(404)
      expect(await stored('ll:home/erin')).toBeUndefined()
    })

    test('the transactional path and deltas apply it too', async () => {
      expect((await put(ada, 'POST', `ll:journal/${P.bob}`, { owner: P.ada })).status).toBe(404)
      expect((await put(bob, 'POST', 'll:journal/bob', { owner: P.bob })).status).toBe(200)
      expect((await put(ada, 'POST', 'll:journal/ada', { owner: P.ada })).status).toBe(200)
      const delta = await list(ada, '?p=ll:journal&since=0')
      const rows = (delta.rows ?? delta) as Array<Record<string, unknown>>
      expect(rows.map((r) => r.owner)).toEqual([P.ada])
      // The delta's rows keep their own shape: no _path added by the check.
      expect(rows[0]._path).toBeUndefined()
    })
  })

  test('a grant installed before the validator closed it (accept alone) writes and deletes nothing (0.5.0 review B2)', async () => {
    // Installed well formed, then the stored manifest rewritten to the shape
    // 0.4.0 accepted: a restricted write with no `visible`. It is compiled
    // from storage without the validator, so the compiler must refuse it.
    const legacy = {
      manifest: 1,
      name: 'lg',
      version: '1.0.0',
      collections: {
        'lg:book': {
          schema: { type: 'object' },
          access: [
            { role: 'public', read: 'ALL', write: { ...own, accept: { type: 'object' } } },
            { role: 'developer', write: 'ALL', read: 'ALL' },
          ],
        },
      },
    } as unknown as Manifest
    await installAsOperator(dataStore, legacy)
    installedRegistry.invalidate()
    await write('lg:book/b1', { title: 'kept', owner: 'row-dev' })
    const stored = await dataStore.get('manifest/lg@1.0.0')
    const data = structuredClone(stored.data) as { collections: Record<string, { access: Array<Record<string, unknown>> }> }
    data.collections['lg:book'].access[0].write = { accept: { type: 'object' } }
    await dataStore.set('manifest/lg@1.0.0', data)
    installedRegistry.invalidate()

    expect((await call('doc', 'DELETE', null, '?p=lg:book/b1')).status).toBe(404)
    expect((await call('doc', 'PUT', null, '', { p: 'lg:book/b1', data: { title: 'replaced' } })).status).toBe(404)
    expect((await call('doc', 'DELETE', bob, '?p=lg:book/b1')).status).toBe(404)
    expect((await dataStore.get('lg:book/b1')).data).toMatchObject({ title: 'kept' })
  })

  test('nobody without a write grant can write, uid or not', async () => {
    const res = await call('doc', 'POST', ada, '', { p: 'll:library/ada', data: { owner: P.ada, shows: [] } })
    expect(res.status).toBe(404)
    expect((await dataStore.get('ll:library/ada')).data?.shows).toEqual(['a'])
  })
})
