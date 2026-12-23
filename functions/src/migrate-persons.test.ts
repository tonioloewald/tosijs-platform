/**
 * The migration to persons (D34, #5036), end to end: a host as 0.8 left it,
 * migrated by the script's own planner, then read by this code. Two real
 * shapes: an app's host (libraries at a uid, entitlements, claims, account
 * tokens, a configurator) and a site's (one owner, and account tokens minted
 * for visitors on a host that sells nothing).
 *
 * Runs over a stand-in for Firestore's REST commits (preconditions included),
 * and over the Firestore emulator when there is one.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - an operator script, in plain JavaScript
import { DEPLOYED, deployRefusal, loadHost, planPersons, writesIn } from '../../scripts/persons-lib.js'
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - an operator script, in plain JavaScript
import { decode, firestoreRest } from '../../scripts/firestore-rest.js'
import { MemoryStore } from './collections/store'
import { resolvePrincipal } from './collections/principal'
import { getMethodAccess } from './collections/access'
import { compileManifest } from './install/compile'
import type { Manifest } from './install/manifest'
import { ownPath } from './own-path'
import { deleteAccountData } from './account-delete'
import { forgetSignIn, signInsOf } from './persons'
import { personForAccountToken } from './account-token'
import { purchaseClaims } from './procedures/purchase-claim'
import type { UserRoles } from './collections/roles'

type Json = Record<string, unknown>
type Fields = Record<string, unknown>
type Write = {
  update?: { name: string; fields: Fields }
  delete?: string
  updateMask?: { fieldPaths: string[] }
  currentDocument?: { exists?: boolean; updateTime?: string }
}
interface Client {
  root: string
  listAll(collection: string): Promise<Map<string, { fields: Fields; updateTime: string }>>
  commit(writes: Write[]): Promise<void>
}

const encode = (v: unknown): unknown => {
  if (v === null) return { nullValue: null }
  if (typeof v === 'boolean') return { booleanValue: v }
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v }
  if (typeof v === 'string') return { stringValue: v }
  if (Array.isArray(v)) return { arrayValue: { values: v.map(encode) } }
  return { mapValue: { fields: fieldsOf(v as Json) } }
}
const fieldsOf = (o: Json): Fields => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, encode(v)]))

/** Firestore's documents and commits, in memory: atomic, with preconditions and update masks. */
class FakeFirestore implements Client {
  root = 'projects/p/databases/(default)/documents'
  docs = new Map<string, { fields: Fields; updateTime: string }>()
  /** Commits to let through before one fails. */
  failAfter = Infinity
  private clock = Date.now() - 3_600_000
  private stamp = () => new Date((this.clock += 1)).toJSON()
  /** Later commits land after now: the old code goes on writing. */
  catchUp = () => (this.clock = Date.now() + 1_000)
  async listAll(collection: string) {
    const out = new Map<string, { fields: Fields; updateTime: string }>()
    for (const [path, doc] of this.docs) {
      const [c, id] = path.split('/')
      if (c === collection) out.set(id, doc)
    }
    return out
  }
  async commit(writes: Write[]) {
    if (this.failAfter-- <= 0) throw new Error('commit: 503 try again')
    const path = (name: string) => name.slice(this.root.length + 1)
    for (const w of writes) {
      const doc = this.docs.get(path(w.update?.name ?? (w.delete as string)))
      const want = w.currentDocument
      if (want?.exists === false && doc) throw new Error('commit: 409 already exists')
      if (want?.updateTime && doc?.updateTime !== want.updateTime) throw new Error('commit: 400 changed since')
    }
    for (const w of writes) {
      if (w.delete) {
        this.docs.delete(path(w.delete))
        continue
      }
      const at = path((w.update as { name: string }).name)
      const next = w.updateMask ? { ...this.docs.get(at)?.fields } : { ...w.update?.fields }
      for (const f of w.updateMask?.fieldPaths ?? []) {
        if (w.update?.fields[f] === undefined) delete next[f]
        else next[f] = w.update.fields[f]
      }
      this.docs.set(at, { fields: next, updateTime: this.stamp() })
    }
  }
}

const put = (client: Client, docs: Record<string, Json>) =>
  client.commit(Object.entries(docs).map(([path, data]) => ({ update: { name: `${client.root}/${path}`, fields: fieldsOf(data) } })))
const dump = async (client: Client, collections: string[]): Promise<Record<string, Json>> => {
  const out: Record<string, Json> = {}
  for (const c of collections) for (const [id, { fields }] of await client.listAll(c)) out[`${c}/${id}`] = decode(fields) as Json
  return out
}
let ids = 0
const plan = async (client: Client) =>
  planPersons(await loadHost(client), { root: client.root, startedAt: new Date().toJSON(), newId: () => `person${String(++ids).padStart(14, '0')}` })
const run = async (client: Client, step: 'migrate' | 'finish' = 'migrate') => {
  const p = await plan(client)
  expect(p.problems).toEqual([])
  for (const commit of p[step]) await client.commit(commit)
  return p
}

// Firebase's own uids: 28 letters and digits.
const uid = (name: string) => name.padEnd(28, 'x')
const [ADA, BOB, CONF] = [uid('ada'), uid('bob'), uid('conf')]
const TOKEN = { ada: '11111111-1111-4111-8111-111111111111', bob: '22222222-2222-4222-8222-222222222222' }

const mine = { visible: { all: [{ field: 'owner', op: 'eq', principal: 'uid' }, { field: '_id', op: 'eq', principal: 'uid' }] } }
/** An app's manifest as installed before 0.9.0, in the words of then. */
const RADIO = {
  manifest: 1,
  name: 'radio',
  version: '1.0.0',
  collections: {
    'radio:library': {
      schema: { type: 'object' },
      account: 'owner',
      derive: [{ op: 'principal', to: 'owner', field: 'uid', required: true }],
      access: [{ role: 'public', read: mine, write: { ...mine, accept: { type: 'object' } } }],
    },
    'radio:list': {
      schema: { type: 'object' },
      access: [{ role: 'public', read: { visible: { field: 'readers', op: 'includes', principal: 'uid' } } }],
    },
    'radio:entitlement': { schema: { type: 'object' }, access: [{ role: 'public', read: { visible: { field: 'uid', op: 'eq', principal: 'uid' } } }] },
    'radio:show': { schema: { type: 'object' }, access: [{ role: 'public', read: 'ALL' }] },
  },
  capabilities: {
    'radio:appstore': { kind: 'appstore', bundleId: 'x', appAppleId: 1, environments: ['Production'] },
    'radio:entitlements': { kind: 'entitlement', collection: 'radio:entitlement', names: ['cloud'] },
  },
}

const appHost = (): Record<string, Json> => ({
  'grant/radio': { name: 'radio', activeVersion: '1.0.0', status: 'active', capabilities: RADIO.capabilities },
  'manifest/radio@1.0.0': RADIO as unknown as Json,
  'role/conf': { name: 'Host owner', roles: ['configurator', 'owner'], userIds: [CONF], contacts: [{ type: 'email', value: 'conf@example.invalid' }], _created: '2026-12-01' },
  'role/invited': { name: 'Someone', roles: ['editor'], userIds: [], contacts: [{ type: 'email', value: 'new@example.invalid' }], _created: '2026-12-01' },
  [`radio:library/${ADA}`]: { owner: ADA, library: 'ada 1', plays: 3, _created: '2026-12-01', _modified: '2026-12-10' },
  [`radio:library/${BOB}`]: { owner: BOB, library: 'bob 1', _created: '2026-12-01', _modified: '2026-12-10' },
  'radio:list/l1': { title: 'shared', readers: [ADA, 'everyone'] },
  'radio:show/s1': { title: ADA },
  [`radio:entitlement/${ADA}_cloud`]: { uid: ADA, entitlement: 'cloud', revokedAt: null, asOf: 'x', _created: '2026-12-01', _modified: '2026-12-02' },
  [`system:account/${ADA}`]: { token: TOKEN.ada },
  [`system:account-token/${TOKEN.ada}`]: { uid: ADA },
  'system:purchase-claim/appstore-production-1': { uid: ADA, at: '2026-12-01' },
  'system:purchase-claim/appstore-production-2': { revoked: { cloud: { revokedAt: 'r', asOf: 'r' } }, releasedAt: '2026-12-02' },
})
const COLLECTIONS = ['role', 'radio:library', 'radio:list', 'radio:show', 'radio:entitlement', 'system:account', 'system:account-token', 'system:purchase-claim', 'system:person', 'system:sign-in', 'system:host']

/** This code, on what the migration left. */
const asNow = async (client: Client) => {
  const store = new MemoryStore((await dump(client, [...COLLECTIONS, 'grant', 'manifest'])) as never)
  const collections = compileManifest(RADIO as unknown as Manifest)
  const signIn = (who: string, more: Json = {}): Promise<UserRoles> =>
    resolvePrincipal('Bearer t', {
      store,
      verify: async () => ({ uid: who, firebase: { sign_in_provider: 'google.com' }, auth_time: 1, ...more }),
      log: { warn: () => undefined, error: () => undefined },
    })
  /** What the released app asks: its library at its own uid. */
  const library = async (who: string): Promise<unknown> => {
    const caller = await signIn(who)
    const own = await ownPath(store, `radio:library/${who}`, collections['radio:library'], caller, { write: false })
    if (!own) return null
    const read = getMethodAccess(collections, 'radio:library', 'GET', caller) as (row: unknown, who: UserRoles) => Promise<Json | Error>
    const doc = await store.get(own.path)
    const seen = doc.exists ? await read({ ...doc.data, _path: own.path }, caller) : null
    return seen === null || seen instanceof Error ? null : seen.library
  }
  return { store, signIn, library }
}

function suite(name: string, make: () => Promise<Client & { catchUp?: () => unknown }>, timeout = 5000) {
  describe(`migrating to persons: ${name}`, () => {
    test(
      'an app’s host: before the deploy the old code finds everything as it was; after it, this code finds it by person',
      async () => {
        const client = await make()
        const before = appHost()
        await put(client, before)
        expect(deployRefusal(await plan(client))).toContain('role document')
        const first = await run(client)
        expect(first.counts).toMatchObject({ newPersons: 3, roles: 1, invitations: 1, copies: 3, inPlace: 1, claims: 1, tokens: 1, deleted: 0 })
        expect(first.notes.join('\n')).toContain('radio:list')
        // The entitlement's rule reads `uid`, which its rows no longer have.
        expect(first.notes.join('\n')).toContain('a manifest version compares `person`')

        // Every field the old code reads is what it was, but for the row changed in place.
        const between = await dump(client, COLLECTIONS)
        for (const [path, data] of Object.entries(before)) {
          if (/^(grant|manifest|radio:list)\//.test(path)) continue
          expect([path, between[path]]).toEqual([path, expect.objectContaining(data)])
        }
        // And nothing else was touched: a title that happens to be a uid is a title.
        expect(between['radio:show/s1']).toEqual({ title: ADA })

        const now = await asNow(client)
        expect(await now.library(ADA)).toBe('ada 1')
        expect(await now.library(BOB)).toBe('bob 1')
        expect(await now.library(uid('nobody'))).toBeNull()
        const ada = await now.signIn(ADA)
        const person = ada.person as string
        expect(person).not.toBe(ADA)
        // Copied as stored, types and all.
        expect((await now.store.get(`radio:library/${person}`)).data).toEqual({ owner: person, library: 'ada 1', plays: 3, _created: '2026-12-01', _modified: '2026-12-10' })
        expect((await now.store.get(`radio:entitlement/${person}_cloud`)).data).toEqual({ person, entitlement: 'cloud', revokedAt: null, asOf: 'x', _created: '2026-12-01', _modified: '2026-12-02' })
        expect((await now.store.get('radio:list/l1')).data.readers).toEqual([person, 'everyone'])
        expect(await personForAccountToken(TOKEN.ada, 'radio', now.store)).toBe(person)
        expect(await purchaseClaims(now.store, 'radio').owner('system:purchase-claim/appstore-production-1')).toBe(person)
        // Roles: the holder's by person, and the address invites nobody else.
        expect([...(await now.signIn(CONF)).roles].sort()).toEqual(['configurator', 'owner'])
        const address = { email: 'conf@example.invalid', email_verified: true }
        expect((await now.signIn(uid('taker'), address)).roles).toEqual([])
        // The invitation is still one.
        expect((await now.signIn(uid('newcomer'), { email: 'new@example.invalid', email_verified: true })).roles).toEqual(['editor'])

        // A second run finds nothing to do, and the host may be deployed to.
        const second = await plan(client)
        expect([writesIn(second.migrate), deployRefusal(second)]).toEqual([0, null])
      },
      timeout
    )

    test(
      'what the old code writes in between is carried over; what is written since on the copy is kept',
      async () => {
        const client = await make()
        await put(client, appHost())
        await run(client)
        client.catchUp?.()
        const person = (decode((await client.listAll('system:sign-in')).get(BOB)?.fields) as Json).person as string
        const cy = uid('cy')
        await put(client, {
          // Ada's phone syncs to the old document, and someone new signs up.
          [`radio:library/${ADA}`]: { owner: ADA, library: 'ada 2', plays: 4, _created: '2026-12-01', _modified: '2026-12-23T10:00' },
          [`radio:library/${cy}`]: { owner: cy, library: 'cy 1', _created: '2026-12-23', _modified: '2026-12-23T10:00' },
          // Bob's has already been written by the new code.
          [`radio:library/${person}`]: { owner: person, library: 'bob 2', _created: '2026-12-01', _modified: '2026-12-23T11:00' },
        })
        const again = await run(client)
        expect(again.counts).toMatchObject({ newPersons: 1, copies: 1, recopies: 1, roles: 0, deleted: 0 })
        const now = await asNow(client)
        expect([await now.library(ADA), await now.library(BOB), await now.library(cy)]).toEqual(['ada 2', 'bob 2', 'cy 1'])
        expect(writesIn((await plan(client)).migrate)).toBe(0)
      },
      timeout
    )

    test(
      'finishing removes only what the old code read, and only once this code is deployed',
      async () => {
        const client = await make()
        await put(client, appHost())
        await run(client)
        expect((await plan(client)).deployed).toBe(false)
        await put(client, { [`${DEPLOYED.collection}/${DEPLOYED.doc}`]: { data: DEPLOYED.data } })
        const done = await run(client, 'finish')
        expect(done.deployed).toBe(true)
        const after = await dump(client, COLLECTIONS)
        // Nothing names a sign-in now, but the records that are about sign-ins.
        const { 'radio:show/s1': title, ...rest } = after
        expect(title).toEqual({ title: ADA })
        for (const [path, data] of Object.entries(rest)) {
          if (/^system:(person|sign-in)\//.test(path)) continue
          expect([path, /xxxxxxxx/.test(path + JSON.stringify(data))]).toEqual([path, false])
          expect([path, 'uid' in data, 'userIds' in data]).toEqual([path, false, false])
        }
        const now = await asNow(client)
        expect([await now.library(ADA), await now.library(BOB)]).toEqual(['ada 1', 'bob 1'])
        expect((await now.signIn(CONF)).roles).toContain('owner')
        // Nothing is left, to migrate or to finish.
        const last = await plan(client)
        expect([writesIn(last.migrate), writesIn(last.finish)]).toEqual([0, 0])
      },
      timeout
    )
  })
}

suite('a stand-in for Firestore', async () => new FakeFirestore())

describe('migrating to persons: what must not come back or go wrong', () => {
  test('an account deleted since the first run is not carried over again, and finishing removes what is left of it', async () => {
    const client = new FakeFirestore()
    await put(client, appHost())
    await run(client)
    // The new code deletes Ada's account: her person's holdings and sign-in go, the old copies stay.
    const { store, signIn } = await asNow(client)
    const { person } = await signIn(ADA)
    await deleteAccountData(store, { person, signIns: await signInsOf(store, person as string) })
    await forgetSignIn(store, ADA)
    client.docs.clear()
    client.catchUp()
    // Back as it was, with each old document's own age. The claim is new: deleting released it.
    for (const path of store.paths()) {
      const { data } = await store.get(path)
      const old = path in appHost() && !path.startsWith('system:purchase-claim/')
      client.docs.set(path, { fields: fieldsOf(data), updateTime: new Date(Date.now() - (old ? 3_600_000 : 0)).toJSON() })
    }
    const again = await plan(client)
    expect(again.counts).toMatchObject({ newPersons: 0, copies: 0, claims: 0, deleted: 1 })
    expect(writesIn(again.migrate)).toBe(0)
    for (const commit of again.finish) await client.commit(commit)
    const left = await dump(client, COLLECTIONS)
    expect(JSON.stringify({ ...left, 'radio:show/s1': null })).not.toContain(ADA)
    // Her refund memory is kept, with nobody's name on it.
    expect(Object.keys(left['system:purchase-claim/appstore-production-1'])).toEqual(['app', 'releasedAt'])
  })

  test('a first run that stops partway loses nobody: running it again finishes it', async () => {
    for (const failAfter of [0, 1, 2]) {
      const client = new FakeFirestore()
      await put(client, appHost())
      client.failAfter = failAfter
      const p = await plan(client)
      expect(p.migrate.length).toBe(3)
      await expect((async () => {
        for (const commit of p.migrate) await client.commit(commit)
      })()).rejects.toThrow('503')
      client.failAfter = Infinity
      const again = await run(client)
      expect([failAfter, again.counts.deleted]).toEqual([failAfter, 0])
      const now = await asNow(client)
      expect([await now.library(ADA), await now.library(BOB)]).toEqual(['ada 1', 'bob 1'])
      // One person each, however many runs it took.
      expect((await client.listAll('system:person')).size).toBe(3)
    }
  })

  test('a role the owner took away from a person is not given back by another run', async () => {
    const client = new FakeFirestore()
    await put(client, appHost())
    await run(client)
    const role = client.docs.get('role/conf') as { fields: Fields }
    role.fields = { ...role.fields, persons: encode([]) }
    expect(writesIn((await plan(client)).migrate)).toBe(0)
    expect((await (await asNow(client)).signIn(CONF)).roles).toEqual([])
  })

  test('a document that changed while it ran stops the commit, and nothing is lost', async () => {
    const client = new FakeFirestore()
    await put(client, appHost())
    const p = await plan(client)
    await put(client, { 'radio:list/l1': { title: 'renamed', readers: [ADA, BOB] } })
    await expect((async () => {
      for (const commit of p.migrate) await client.commit(commit)
    })()).rejects.toThrow('changed since')
    await run(client)
    const now = await asNow(client)
    expect((await now.store.get('radio:list/l1')).data).toEqual({ title: 'renamed', readers: [(await now.signIn(ADA)).person, (await now.signIn(BOB)).person] })
  })

  test('an account the old code deleted after the copy is reported as a count; whose it is only when asked', async () => {
    const client = new FakeFirestore()
    await put(client, appHost())
    await run(client)
    client.catchUp()
    const { person } = await (await asNow(client)).signIn(BOB)
    // What 0.8's delete-account does: the old document goes, and the end is recorded.
    await client.commit([{ delete: `${client.root}/radio:library/${BOB}` }])
    await put(client, { [`system:sessions-ended/${BOB}`]: { at: Date.now() } })
    const again = await plan(client)
    expect(again.endedSince).toEqual([person])
    expect(again.notes.join('\n')).toContain('1 person(s) ended every session since the first run')
    // Nothing the script prints by itself says who (the owner, 2026-12-23).
    for (const name of [person as string, BOB, ADA, CONF]) expect(JSON.stringify([again.notes, again.problems, again.counts])).not.toContain(name)
  })

  test('a site that sells nothing: its owner becomes a person, its visitors’ account tokens make nobody, and finishing removes them', async () => {
    const client = new FakeFirestore()
    await put(client, {
      'role/owner': { name: 'Owner', roles: ['owner', 'author'], userIds: [CONF], contacts: [], _created: '2026-01-01' },
      [`system:account/${CONF}`]: { token: TOKEN.ada },
      [`system:account-token/${TOKEN.ada}`]: { uid: CONF },
      [`system:account/${BOB}`]: { token: TOKEN.bob },
      [`system:account-token/${TOKEN.bob}`]: { uid: BOB },
    })
    const first = await run(client)
    expect(first.counts).toMatchObject({ newPersons: 1, roles: 1, tokens: 0 })
    expect((await client.listAll('system:person')).size).toBe(1)
    await run(client, 'finish')
    expect((await client.listAll('system:account')).size + (await client.listAll('system:account-token')).size).toBe(0)
  })

  test('claims that could be for either of two apps are the operator’s to settle, and nothing is written', async () => {
    const client = new FakeFirestore()
    await put(client, { ...appHost(), 'grant/other': { name: 'other', activeVersion: '1.0.0', status: 'active', capabilities: { 'other:appstore': { kind: 'appstore' } } }, 'manifest/other@1.0.0': { name: 'other', version: '1.0.0', collections: {} } })
    expect((await plan(client)).problems.join()).toContain("don't say which app")
  })

  test('a new host, and one already on persons, need nothing', async () => {
    const client = new FakeFirestore()
    const p = await plan(client)
    expect([writesIn(p.migrate), writesIn(p.finish), deployRefusal(p)]).toEqual([0, 0, null])
    await put(client, {
      'system:person/p-1': { signIns: [ADA], _created: 'x' },
      [`system:sign-in/${ADA}`]: { person: 'p-1', _created: 'x' },
      'role/r': { name: 'R', roles: ['owner'], persons: ['p-1'], accepted: 'x', contacts: [], _created: 'x' },
    })
    const q = await plan(client)
    expect([writesIn(q.migrate), writesIn(q.finish), deployRefusal(q)]).toEqual([0, 0, null])
  })
})

// --- the emulator -------------------------------------------------------------
const HOST = process.env.FIRESTORE_EMULATOR_HOST ?? ''
const PROJECT = process.env.GCLOUD_PROJECT ?? ''
let running = false
try {
  const res = await fetch(`http://${HOST}/v1/projects/${PROJECT}/databases/(default)/documents/probe/probe`, { signal: AbortSignal.timeout(2000) })
  running = /^127\.0\.0\.1:\d+$/.test(HOST) && PROJECT.startsWith('demo-') && (res.headers.get('content-type') ?? '').includes('application/json')
} catch {
  running = false
}
if (running) {
  let run = 0
  suite(
    'the Firestore emulator',
    async () => {
      // A project of its own each time: this suite owns whole collections.
      const projectId = `${PROJECT}-persons-${process.pid}-${++run}`
      return firestoreRest({ projectId, emulator: HOST }) as Client
    },
    30_000
  )
} else {
  test('the migration on Firestore', () => {
    console.log(`   [SKIPPED] Firestore emulator not running at ${HOST}: the migration NOT verified on Firestore`)
  })
}
