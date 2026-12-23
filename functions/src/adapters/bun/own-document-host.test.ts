/**
 * A person's own document, end to end on the Bun host (D34, #5033): a library
 * kept one per person, as the podcast app keeps it, over real HTTP.
 *
 * The manifest is written as that app's is, in the words from before 0.9.0
 * (`principal: 'uid'`, `field: 'uid'`), and `phone` below makes the requests
 * its first release makes: `<collection>/<its own uid>`, naming no owner. That
 * release is on people's phones, so both must go on working unchanged.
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
import { devSignIn, devToken } from '../local/identity'
import { MINTED_AT } from '../../auth/sign-in-level'
import { installAsOperator } from '../../install/operator'
import type { Manifest } from '../../install/manifest'
import { PERSON_COLLECTION, SIGN_IN_COLLECTION, ensurePerson } from '../../persons'

const mine = {
  visible: {
    all: [
      { field: 'owner', op: 'eq', principal: 'uid' },
      { field: '_id', op: 'eq', principal: 'uid' },
    ],
  },
}
const LIBRARY = {
  type: 'object',
  properties: { owner: { type: 'string' }, library: { type: 'string' } },
  required: ['owner', 'library'],
}
const MANIFEST = {
  manifest: 1,
  name: 'radio',
  version: '1.0.0',
  collections: {
    'radio:library': {
      schema: LIBRARY,
      account: 'owner',
      derive: [{ op: 'principal', to: 'owner', field: 'uid', required: true }],
      access: [
        { role: 'public', read: mine, write: { ...mine, accept: LIBRARY } },
        { role: 'developer', read: 'ALL', write: 'ALL', list: 'ALL' },
      ],
    },
    // Rows that belong to people without their ids saying so, sequenced: the transactional path.
    'radio:clip': {
      schema: { type: 'object', properties: { owner: { type: 'string' }, title: { type: 'string' } }, required: ['title'] },
      account: 'owner',
      envelope: { seq: true },
      access: [{ role: 'author', read: 'ALL', write: 'ALL', list: 'ALL' }],
    },
  },
  capabilities: {
    'radio:appstore': { kind: 'appstore', bundleId: 'com.example.radio', appAppleId: 123456789, environments: ['Production', 'Sandbox'] },
  },
} as unknown as Manifest

describe("a person's own document (D34, #5033)", () => {
  let dir = ''
  let host: LocalHost
  const CLIENT = '198.51.100.33'
  const call = async (fn: string, method: string, token: string | null, query = '', body?: unknown) => {
    const res = await fetch(`${host.url}/demo-local/us-central1/${fn}${query}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': CLIENT, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    const text = await res.text()
    let json: Record<string, unknown> = {}
    try {
      json = JSON.parse(text)
    } catch {
      // a text answer stays text
    }
    return { status: res.status, json, text }
  }
  const get = (token: string | null, id: string, collection = 'radio:library') => call('doc', 'GET', token, `?p=${encodeURIComponent(`${collection}/${id}`)}`)
  const send = (token: string | null, method: string, id: string, data: Record<string, unknown>, collection = 'radio:library') =>
    call('doc', method, token, '', { p: `${collection}/${id}`, data })
  /** What the app's first release asks as the sign-in `uid`. */
  const phone = (uid: string, claims: Record<string, unknown> = {}) => {
    const token = devToken({ sub: uid, ...claims })
    return {
      read: () => get(token, uid),
      create: (library: string) => send(token, 'POST', uid, { library }),
      update: (library: string) => send(token, 'PUT', uid, { library }),
    }
  }
  const personOfUid = async (uid: string) => (await dataStore.get(`${SIGN_IN_COLLECTION}/${uid}`)).data.person as string | undefined
  const stored = async (path: string) => {
    const doc = await dataStore.get(path)
    return doc.exists ? doc.data : undefined
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'own-document-'))
    host = await serveLocal({ dataDir: dir, port: 0 })
    await installAsOperator(dataStore, MANIFEST)
    await grantRole(dataStore, 'own-dev', 'own-dev', ['developer', 'author'])
    await grantRole(dataStore, 'own-writer', 'own-writer', ['author'])
  })
  afterAll(async () => {
    await host?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('the released app: nothing kept, then created, read and updated at its own uid; the row is its person’s', async () => {
    const ada = phone('own-ada')
    expect((await ada.read()).status).toBe(404)
    // Reading made nobody.
    expect(await personOfUid('own-ada')).toBeUndefined()
    expect((await ada.create('one')).status).toBe(200)
    expect((await ada.read()).json.library).toBe('one')
    expect((await ada.update('two')).status).toBe(200)
    expect((await ada.read()).json.library).toBe('two')

    const person = await personOfUid('own-ada')
    expect(await stored(`radio:library/${person}`)).toMatchObject({ owner: person, library: 'two' })
    expect(await stored('radio:library/own-ada')).toBeUndefined()
  })

  test('`@me` is the same document, and is never a document of its own', async () => {
    const token = devToken({ sub: 'own-ada' })
    expect((await get(token, '@me')).json.library).toBe('two')
    expect((await send(token, 'PUT', '@me', { library: 'three' })).status).toBe(200)
    expect((await phone('own-ada').read()).json.library).toBe('three')

    // A new account's first write, naming nobody and knowing no id.
    const cy = devToken({ sub: 'own-cy' })
    expect((await get(cy, '@me')).status).toBe(404)
    expect(await personOfUid('own-cy')).toBeUndefined()
    expect((await send(cy, 'POST', '@me', { library: 'cy' })).status).toBe(200)
    expect(await stored(`radio:library/${await personOfUid('own-cy')}`)).toMatchObject({ library: 'cy' })
    expect((await call('doc', 'DELETE', cy, '?p=radio:library/@me')).status).toBe(200)
    expect((await get(cy, '@me')).status).toBe(404)
    expect(await stored('radio:library/@me')).toBeUndefined()
  })

  test('another sign-in of the same person finds the same library, at its own uid', async () => {
    const person = (await personOfUid('own-ada')) as string
    // Adding a sign-in isn't built yet (#5035, #5063), so seed one.
    await dataStore.set(`${PERSON_COLLECTION}/${person}`, { signIns: ['own-ada', 'own-ada-tablet'], _created: 'x' })
    await dataStore.set(`${SIGN_IN_COLLECTION}/own-ada-tablet`, { person, _created: 'x' })
    const tablet = phone('own-ada-tablet', devSignIn('paired'))
    expect((await tablet.read()).json.library).toBe('three')
    expect((await tablet.update('from the tablet')).status).toBe(200)
    expect((await phone('own-ada').read()).json.library).toBe('from the tablet')
  })

  test('a session from before 0.9.0, whose token says when it was minted and not how, keeps its library', async () => {
    const old = { firebase: { sign_in_provider: 'custom' }, auth_time: 1_766_000_000, [MINTED_AT]: 1_766_000_000_000 }
    const eve = phone('own-eve', old)
    expect((await eve.create('kept')).status).toBe(200)
    expect((await eve.read()).json.library).toBe('kept')
  })

  test("nobody reaches another's by their uid, their person's id or `@me`", async () => {
    const person = (await personOfUid('own-ada')) as string
    const bob = devToken({ sub: 'own-bob' })
    const before = await stored(`radio:library/${person}`)
    for (const id of ['own-ada', person]) {
      expect((await get(bob, id)).status).toBe(404)
      expect((await send(bob, 'PUT', id, { library: 'taken' })).status).toBe(404)
      expect((await call('doc', 'DELETE', bob, `?p=radio:library/${id}`)).status).toBe(404)
      expect((await send(bob, 'POST', id, { library: 'planted' })).status).toBe(404)
    }
    expect(await stored(`radio:library/${person}`)).toEqual(before)
    expect(await stored('radio:library/own-ada')).toBeUndefined()
    for (const id of ['@me', 'own-ada']) {
      expect((await get(null, id)).status).toBe(404)
      expect((await send(null, 'POST', id, { library: 'anon' })).status).toBe(404)
    }
    // A sign-in that proves nothing can't have a person, so has no "mine".
    expect((await send(devToken({ sub: 'own-anon', ...devSignIn('none') }), 'POST', '@me', { library: 'x' })).status).toBe(404)
  })

  test("an agent's token means its owner's document", async () => {
    const writer = devToken({ sub: 'own-writer' })
    expect((await send(writer, 'POST', '@me', { library: "the writer's" })).status).toBe(200)
    const minted = await call('token', 'POST', writer, '', { label: 'agent', caveats: { roles: ['author'], methods: ['GET'] } })
    expect((await get(minted.json.secret as string, '@me')).json.library).toBe("the writer's")
  })

  describe('whose a row is: filled by the host, and fixed', () => {
    const writer = devToken({ sub: 'own-writer' })
    const dev = devToken({ sub: 'own-dev' })
    const clip = (token: string, method: string, id: string, data: Record<string, unknown>) => send(token, method, id, data, 'radio:clip')

    test('a write naming nobody is its writer’s; one naming anybody else is refused, whatever the grant', async () => {
      const [me, other] = [await personOfUid('own-writer'), await personOfUid('own-ada')]
      expect((await clip(writer, 'POST', 'c1', { title: 'mine' })).status).toBe(200)
      expect(await stored('radio:clip/c1')).toMatchObject({ owner: me, title: 'mine' })
      // Naming yourself is only saying so.
      expect((await clip(writer, 'POST', 'c2', { title: 'mine too', owner: me })).status).toBe(200)
      for (const owner of [other, 'own-writer', 'nobody']) {
        const r = await clip(writer, 'POST', 'planted', { title: 'planted', owner })
        expect([owner, r.status, r.json.error]).toEqual([owner, 400, 'validate'])
      }
      expect(await stored('radio:clip/planted')).toBeUndefined()
    })

    test('it never changes hands: not by an edit, nor by somebody else’s edit', async () => {
      const me = await personOfUid('own-writer')
      expect((await clip(writer, 'PATCH', 'c1', { owner: await personOfUid('own-ada') })).status).toBe(400)
      // Another author may edit it here, and it stays the writer's; a PUT that leaves the owner out too.
      expect((await clip(dev, 'PATCH', 'c1', { title: 'edited' })).status).toBe(200)
      expect((await clip(dev, 'PUT', 'c1', { title: 'replaced' })).status).toBe(200)
      expect((await clip(dev, 'PUT', 'c1', { title: 'taken', owner: await personOfUid('own-dev') })).status).toBe(400)
      expect(await stored('radio:clip/c1')).toMatchObject({ owner: me, title: 'replaced' })
    })

    test('a stored row that names nobody does not become its editor’s', async () => {
      await dataStore.set('radio:clip/ownerless', { title: 'from before' })
      expect((await clip(dev, 'PATCH', 'ownerless', { title: 'edited' })).status).toBe(200)
      expect('owner' in ((await stored('radio:clip/ownerless')) ?? {})).toBe(false)
    })
  })

  describe('in a batch', () => {
    const writer = devToken({ sub: 'own-writer' })
    const batch = (writes: unknown[]) => call('docs', 'POST', writer, '', { writes })

    test('`@me` works beside other writes, and the answer names each document as the caller did', async () => {
      const r = await batch([
        { p: 'radio:library/@me', data: { library: 'batched' } },
        { p: 'radio:clip/b1', data: { title: 'b1' } },
      ])
      expect(r.status).toBe(200)
      expect((r.json.results as Array<{ p: string }>).map((x) => x.p)).toEqual(['radio:library/@me', 'radio:clip/b1'])
      expect(await stored(`radio:library/${await personOfUid('own-writer')}`)).toMatchObject({ library: 'batched' })
      const again = await batch([{ p: 'radio:library/own-writer', data: { library: 'batched' } }])
      expect((again.json.unchanged as Array<{ p: string }>).map((x) => x.p)).toEqual(['radio:library/own-writer'])
    })

    test('two names for one document are refused, and nothing is written', async () => {
      const r = await batch([
        { p: 'radio:library/@me', data: { library: 'one' } },
        { p: 'radio:library/own-writer', data: { library: 'two' } },
      ])
      expect([r.status, r.json.error]).toEqual([400, 'refused'])
      expect(await stored(`radio:library/${await personOfUid('own-writer')}`)).toMatchObject({ library: 'batched' })
    })
  })

  test('GET /user: the account token is per app, asked for by name, and makes no record otherwise', async () => {
    const token = devToken({ sub: 'own-buyer' })
    const user = (query: string) => call('user', 'GET', token, query)
    for (const query of ['', '?app=nowhere', '?app=system', '?app=..%2Fgrant']) expect('accountToken' in (await user(query)).json).toBe(false)
    expect(await personOfUid('own-buyer')).toBeUndefined()
    const first = (await user('?app=radio')).json.accountToken
    expect(first).toMatch(/^[0-9a-f-]{36}$/)
    expect((await user('?app=radio')).json.accountToken).toBe(first as string)
    expect(await stored(`system:account-token/${first}`)).toEqual({ person: await ensurePerson(dataStore, 'own-buyer'), app: 'radio' })
    expect('accountToken' in (await call('user', 'GET', null, '?app=radio')).json).toBe(false)
  })
})
