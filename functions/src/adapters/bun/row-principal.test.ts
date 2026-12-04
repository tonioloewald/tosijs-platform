/**
 * Row visibility relative to the caller (#4449), end to end on the Bun host:
 * real HTTP to `/doc` and `/docs`, rules from an installed manifest, dev tokens.
 *
 * Two consumers asked for it. Longtime Listener keeps each account's library
 * readable by that account alone (`owner` equals the caller's uid), and its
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
import { devToken } from '../local/identity'
import { installAsOperator } from '../../install/operator'
import type { Manifest } from '../../install/manifest'
import { getDoc } from '../../doc'

const own = { visible: { field: 'owner', op: 'eq', principal: 'uid' } }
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
  const call = (fn: string, method: string, token: string | null, query = '', body?: unknown) =>
    fetch(`${host.url}/demo-local/us-central1/${fn}${query}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': CLIENT,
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
    // Only the developer has a role document. ada and bob are signed in and
    // nothing more, like a podcast player's accounts.
    await dataStore.set('role/row-dev', {
      name: 'row-dev',
      roles: ['developer'],
      userIds: ['row-dev'],
      contacts: [],
      _created: new Date().toJSON(),
    })
    await write('ll:library/ada', { owner: 'ada', shows: ['a'] })
    await write('ll:library/bob', { owner: 'bob', shows: ['b'] })
    await write('ll:task/open', { title: 'open' })
    await write('ll:task/secret', { title: 'secret', restricted: true, readers: ['ada'] })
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
    await write(path, { owner: 'cy', shows: ['cached'] })
    const cys = await getDoc(as(cy), {} as never, path)
    expect(cys).toMatchObject({ ok: true, data: { owner: 'cy', shows: ['cached'] } })
    // Cached now. ada and anonymous ask within the TTL.
    expect((await getDoc(as(ada), {} as never, path)).ok).toBe(false)
    expect((await getDoc(as(null), {} as never, path)).ok).toBe(false)
    // A grant of ALL still gets the whole stored document from the cache.
    expect(await getDoc(as(dev), {} as never, path)).toMatchObject({ ok: true, data: { owner: 'cy' } })
  })

  test('a list holds only the caller’s rows; anonymous gets none', async () => {
    expect(owners(await list(ada, '?p=ll:library'))).toEqual(['ada'])
    expect(owners(await list(bob, '?p=ll:library'))).toEqual(['bob'])
    expect(await list(null, '?p=ll:library')).toEqual([])
    expect(owners(await list(dev, '?p=ll:library'))).toEqual(['ada', 'bob', 'cy'])
  })

  test('a delta from since=0 is filtered the same way', async () => {
    const delta = async (token: string | null) => (await list(token, '?p=ll:library&since=0&c=50')).rows
    expect(owners(await delta(ada))).toEqual(['ada'])
    expect(owners(await delta(bob))).toEqual(['bob'])
    expect(await delta(null)).toEqual([])
  })

  test('a delta hides what the projection hides, and keeps _seq', async () => {
    await write('ll:profile/ada', { owner: 'ada', name: 'Ada', secret: 'only the developer' })
    const listed = (await list(ada, '?p=ll:profile')) as Array<Record<string, unknown>>
    expect(listed.map((r) => r.secret)).toEqual([undefined])
    const { rows } = await list(ada, '?p=ll:profile&since=0&c=50')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ owner: 'ada', name: 'Ada' })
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

  test('nobody without a write grant can write, uid or not', async () => {
    const res = await call('doc', 'POST', ada, '', { p: 'll:library/ada', data: { owner: 'ada', shows: [] } })
    expect(res.status).toBe(404)
    expect((await dataStore.get('ll:library/ada')).data?.shows).toEqual(['a'])
  })
})
