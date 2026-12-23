/**
 * Deleting an account (#4982): what goes, what is released, what stays, and
 * who may ask.
 *
 * Run: cd functions && bun test src/account-delete.test.ts
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import type { HttpRequest, HttpResponse } from './http'
import type { IdentityProvider } from './identity'
import { MemoryStore } from './collections/store'
import { appsWithHoldings, deleteFromApp, deleteHoldings, holdsIn } from './account-delete'
import { SIGNIN_ONE_ANSWER, signinHandler } from './signin'
import { validateManifest } from './install/manifest'
import { unenforcedKeywords } from 'tosijs-schema'
import { ROLES } from './collections/roles'

const opts = { unenforced: (s: Record<string, unknown>) => unenforcedKeywords(s as never) as string[], knownRoles: Object.values(ROLES) }

const REVOKED = { pro: { revokedAt: '2026-12-01T00:00:00.000Z', asOf: '2026-12-01T00:00:00.000Z' } }

const TOK_A = '11111111-1111-4111-8111-111111111111'
const TOK_A_OLD = '11111111-1111-4111-8111-222222222222'
const TOK_A_NOTES = '11111111-1111-4111-8111-333333333333'
const TOK_B = '22222222-2222-4222-8222-222222222222'

async function host() {
  const store = new MemoryStore()
  const put = (path: string, data: Record<string, unknown>) => store.set(path, data)
  await put('grant/shop', { name: 'shop', activeVersion: '1.0.0', status: 'active', capabilities: { 'shop:entitlements': { kind: 'entitlement', collection: 'shop:entitlement', names: ['pro'] } } })
  await put('manifest/shop@1.0.0', { name: 'shop', version: '1.0.0', collections: { 'shop:library': { account: 'owner' }, 'shop:public': {} } })
  // A revoked grant's rows still exist, so they still go.
  await put('grant/old', { name: 'old', activeVersion: '2.0.0', status: 'revoked', capabilities: {} })
  await put('manifest/old@2.0.0', { name: 'old', version: '2.0.0', collections: { 'old:notes': { account: 'by' } } })
  // A second app, installed.
  await put('grant/notes', { name: 'notes', activeVersion: '1.0.0', status: 'active', capabilities: {} })
  await put('manifest/notes@1.0.0', { name: 'notes', version: '1.0.0', collections: { 'notes:note': { account: 'owner' } } })
  await put('notes:note/a1', { owner: 'person-a' })
  await put('shop:library/a1', { owner: 'person-a', title: 'x' })
  await put('shop:library/a2', { owner: 'person-a', title: 'y' })
  await put('shop:library/b1', { owner: 'person-b', title: 'z' })
  // Not declared: a field naming a uid is not enough.
  await put('shop:public/p1', { owner: 'person-a' })
  await put('shop:entitlement/person-a_pro', { person: 'person-a', entitlement: 'pro' })
  await put('shop:entitlement/person-b_pro', { person: 'person-b', entitlement: 'pro' })
  await put('old:notes/n1', { by: 'person-a' })
  // One account token per app.
  await put('system:account/person-a', { tokens: { shop: TOK_A, notes: TOK_A_NOTES, old: TOK_A_OLD } })
  await put(`system:account-token/${TOK_A}`, { person: 'person-a', app: 'shop' })
  await put(`system:account-token/${TOK_A_OLD}`, { person: 'person-a', app: 'old' })
  await put(`system:account-token/${TOK_A_NOTES}`, { person: 'person-a', app: 'notes' })
  await put('system:account/person-b', { tokens: { shop: TOK_B } })
  await put(`system:account-token/${TOK_B}`, { person: 'person-b', app: 'shop' })
  await put('system:purchase-claim/appstore-production-1', { person: 'person-a', app: 'shop', at: '2026-11-01T00:00:00.000Z', revoked: REVOKED })
  await put('system:purchase-claim/appstore-production-2', { person: 'person-b', app: 'shop', at: '2026-11-01T00:00:00.000Z' })
  await put('system:pairing/pp', { uid: 'uid-a', codeHash: 'ch', status: 'approved', expiresAt: '2099-01-01T00:00:00.000Z' })
  await put('system:pairing-code/ch', { pairing: 'system:pairing/pp' })
  return store
}

/** Person A, asking by one of their sign-ins. */
const A = { uid: 'uid-a', person: 'person-a' }

const exists = async (store: MemoryStore, path: string) => (await store.get(path)).exists

const inApp = async (store: MemoryStore, app: string) => {
  const found = (await appsWithHoldings(store)).find((a) => a.app === app)
  if (!found) throw new Error(`no app ${app}`)
  return found
}

describe('deleting an account’s data', () => {
  test('the apps that keep something for people: what they declare and their entitlements, nothing else', async () => {
    const store = await host()
    // An app that keeps nothing for anyone isn't one of them.
    await store.set('grant/plain', { name: 'plain', activeVersion: '1.0.0', status: 'active', capabilities: {} })
    await store.set('manifest/plain@1.0.0', { name: 'plain', version: '1.0.0', collections: { 'plain:page': {} } })
    const found = await appsWithHoldings(store)
    expect(found.map((a) => [a.app, a.live]).sort()).toEqual([['notes', true], ['old', false], ['shop', true]])
    expect(found.find((a) => a.app === 'shop')?.collections).toEqual([
      { collection: 'shop:library', field: 'owner' },
      { collection: 'shop:entitlement', field: 'person' },
    ])
  })

  test("one app: its rows, entitlement and token go; another app's, another person's and an undeclared field stay", async () => {
    const store = await host()
    expect(await deleteFromApp(store, 'person-a', await inApp(store, 'shop'))).toBe(3)
    for (const gone of ['shop:library/a1', 'shop:library/a2', 'shop:entitlement/person-a_pro', `system:account-token/${TOK_A}`]) {
      expect([gone, await exists(store, gone)]).toEqual([gone, false])
    }
    for (const kept of ['notes:note/a1', `system:account-token/${TOK_A_NOTES}`, 'old:notes/n1', 'shop:library/b1', 'shop:entitlement/person-b_pro', 'shop:public/p1', 'system:account/person-b', `system:account-token/${TOK_B}`]) {
      expect([kept, await exists(store, kept)]).toEqual([kept, true])
    }
    expect((await store.get('system:account/person-a')).data.tokens).toEqual({ notes: TOK_A_NOTES, old: TOK_A_OLD })
  })

  test('its purchases are released, keeping what they know of refunds; another app’s are not', async () => {
    const store = await host()
    await store.set('system:purchase-claim/appstore-production-3', { person: 'person-a', app: 'notes', at: '2026-11-01T00:00:00.000Z' })
    await deleteFromApp(store, 'person-a', await inApp(store, 'shop'))
    const claim = (await store.get('system:purchase-claim/appstore-production-1')).data
    expect([claim.person, claim.at, claim.revoked, typeof claim.releasedAt]).toEqual([undefined, undefined, REVOKED, 'string'])
    expect((await store.get('system:purchase-claim/appstore-production-2')).data.person).toBe('person-b')
    expect((await store.get('system:purchase-claim/appstore-production-3')).data.person).toBe('person-a')
  })

  test('a row, a token or a purchase alone is something held; what is gone is not', async () => {
    const store = await host()
    const notes = await inApp(store, 'notes')
    expect(await holdsIn(store, 'person-a', notes)).toBe(true)
    await store.delete('notes:note/a1')
    expect(await holdsIn(store, 'person-a', notes)).toBe(true) // the token
    await deleteFromApp(store, 'person-a', notes)
    expect(await holdsIn(store, 'person-a', notes)).toBe(false)
    await store.set('system:purchase-claim/appstore-production-3', { person: 'person-a', app: 'notes', at: 'x' })
    expect(await holdsIn(store, 'person-a', notes)).toBe(true)
  })

  test('everything: every app’s, a revoked one’s and what names no app here', async () => {
    const store = await host()
    await store.set('system:purchase-claim/appstore-production-9', { person: 'person-a', app: 'gone', at: 'x' })
    await deleteHoldings(store, 'person-a')
    for (const path of store.paths().filter((p) => p !== 'shop:public/p1')) {
      expect([path, JSON.stringify((await store.get(path)).data).includes('person-a')]).toEqual([path, false])
    }
    for (const gone of ['old:notes/n1', 'system:account/person-a', `system:account-token/${TOK_A_OLD}`]) expect([gone, await exists(store, gone)]).toEqual([gone, false])
    expect(await deleteHoldings(store, 'person-a')).toBe(0)
  })
})

describe('declaring it', () => {
  const m = (collection: Record<string, unknown>) => ({ manifest: 1, name: 'shop', version: '1.0.0', collections: { 'shop:library': { schema: { type: 'object' }, access: [], ...collection } } })
  test('a field name on a collection; not on a storage area yet', () => {
    expect(validateManifest(m({ account: 'owner' }), opts).map(String).join()).not.toContain('account')
    expect(validateManifest(m({ account: 'not a field' }), opts).map(String).join()).toContain('.account:')
    expect(validateManifest(m({ account: 'owner', blob: { maxBytes: 1000 } }), opts).map(String).join()).toContain('storage area')
  })
})

type Sent = { status: number; body: Record<string, unknown> }
type Caller = { uid?: string; roles?: string[]; token?: boolean; person?: string }

async function harness({ without = [] as Array<'endSessions' | 'deleteUser'>, onEnd = null as ((store: MemoryStore) => Promise<void>) | null } = {}) {
  const store = await host()
  const calls: string[] = []
  const provider = {
    verifyIdToken: async () => ({ uid: 'x' }),
    customClaims: async () => ({}),
    setCustomClaims: async () => undefined,
    webConfig: async () => ({}),
    endSessions: async (uid: string) => {
      calls.push(`end ${uid}`)
      await onEnd?.(store)
    },
    deleteUser: async (uid: string) => void calls.push(`delete ${uid}`),
  } as IdentityProvider
  for (const missing of without) delete (provider as Partial<IdentityProvider>)[missing]
  const handler = signinHandler({
    store,
    sender: () => null,
    identity: () => provider,
    roles: async (req) => {
      const c = (req as unknown as { caller: Caller }).caller
      // As resolution leaves it: a role document this request can use shows as `_id`.
      return { name: '', contacts: [], roles: c.roles ?? [], ...(c.roles?.length ? { _id: 'a' } : {}), ...(c.uid ? { principal: { uid: c.uid } } : {}), ...(c.token ? { token: {} } : {}), ...(c.person ? { person: c.person } : {}) } as never
    },
  })
  const call = (body: Record<string, unknown>, caller: Caller = {}): Promise<Sent> =>
    new Promise((resolve) => {
      const sent: Sent = { status: 200, body: {} }
      const res = {
        set: () => res,
        statusCode: 200,
        removeHeader(name: string) {
          delete (sent as { headers?: Record<string, string> }).headers?.[name.toLowerCase()]
        },
        status(code: number) {
          sent.status = code
          res.statusCode = code
          return res
        },
        json(b: Record<string, unknown>) {
          sent.body = b
          resolve(sent)
          return res
        },
        send(b: Record<string, unknown>) {
          sent.body = b
          resolve(sent)
          return res
        },
      }
      const req = { method: 'POST', body, query: {}, headers: {}, ip: '198.51.100.173', caller }
      void handler(req as unknown as HttpRequest, res as unknown as HttpResponse)
    })
  return { store, calls, call }
}

describe('off unless the identity provider can do it: the answer names no configuration (#5061, exact for #5070)', () => {
  test('delete-account without deleteUser or endSessions, end-all without endSessions', async () => {
    for (const without of [['deleteUser'], ['endSessions']] as const) {
      const r = await (await harness({ without: [...without] })).call({ action: 'delete-account', confirm: true }, { uid: 'uid-ada' })
      expect([without, r.status, r.body]).toEqual([without, 404, { error: 'not-found', message: 'deleting an account is not available on this host' }])
    }
    const h = await harness({ without: ['endSessions'] })
    const r = await h.call({ action: 'end-all' }, { uid: 'uid-ada' })
    expect([r.status, r.body]).toEqual([404, { error: 'not-found', message: 'ending sessions is not available on this host' }])
    expect(h.calls).toEqual([])
  })
})

describe('POST /signin { action: "delete-account" }', () => {
  type Harness = Awaited<ReturnType<typeof harness>>
  const ASK = { action: 'delete-account', confirm: true }
  const SHOP = { ...ASK, app: 'shop' }
  /** Person A as stored: signed in as uid-a, and by a device they paired; holding `roles`. */
  const withPersonA = async (h: Harness, roles: string[] = []) => {
    await h.store.set('system:person/person-a', { signIns: ['uid-a', 'uid-a-tablet'], _created: 'x' })
    await h.store.set('system:sign-in/uid-a', { person: 'person-a', _created: 'x', ...(roles.length ? { authorised: 'x' } : {}) })
    await h.store.set('system:sign-in/uid-a-tablet', { person: 'person-a', _created: 'x', by: 'pairing', approvedBy: 'uid-a' })
    if (roles.length) await h.store.set('role/a', { name: 'A', roles, persons: ['person-a'], contacts: [], _created: 'x' })
  }
  /** The same, holding nothing outside the shop. */
  const onlyInShop = async (h: Harness) => {
    await h.store.delete('notes:note/a1')
    await h.store.set('system:account/person-a', { tokens: { shop: TOK_A } })
  }
  const PERSON = ['system:sign-in/uid-a', 'system:sign-in/uid-a-tablet', 'system:person/person-a']
  const are = async (h: Harness, paths: string[], there: boolean) => {
    for (const path of paths) expect([path, await exists(h.store, path)]).toEqual([path, there])
  }

  test('someone who holds nothing else goes, with every way they sign in: each ended, deleted and forgotten, the one asking last', async () => {
    for (const asking of ['uid-a', 'uid-a-tablet']) {
      const other = asking === 'uid-a' ? 'uid-a-tablet' : 'uid-a'
      const h = await harness()
      await withPersonA(h)
      await onlyInShop(h)
      expect(await h.call(SHOP, { uid: asking, person: 'person-a' })).toEqual({ status: 200, body: { deleted: true } })
      expect(h.calls).toEqual([`end ${other}`, `end ${asking}`, `delete ${other}`, `delete ${asking}`])
      // A revoked app's rows don't keep a person here, and go with them.
      await are(h, ['shop:library/a1', 'old:notes/n1', 'system:pairing/pp', 'system:account/person-a', ...PERSON], false)
      // Kept after the account goes: a token for a deleted uid would make it again.
      await are(h, ['system:sessions-ended/uid-a', 'system:sessions-ended/uid-a-tablet', 'shop:library/b1'], true)
    }
  })

  test("someone who uses another app here loses this app's records and nothing else: no session, no sign-in, no record of the other's", async () => {
    const h = await harness()
    await withPersonA(h)
    expect(await h.call(SHOP, A)).toEqual({ status: 200, body: { deleted: true } })
    expect(h.calls).toEqual([])
    await are(h, ['shop:library/a1', 'shop:entitlement/person-a_pro', `system:account-token/${TOK_A}`], false)
    await are(h, ['notes:note/a1', `system:account-token/${TOK_A_NOTES}`, 'system:pairing/pp', ...PERSON], true)
    await are(h, ['system:sessions-ended/uid-a'], false)
    // Then the other app: now nothing is left, and they go.
    await h.call({ ...ASK, app: 'notes' }, A)
    await are(h, ['notes:note/a1', ...PERSON], false)
  })

  test("the owner's own case: the library goes, their roles and sessions are untouched (#4982, #5034)", async () => {
    const h = await harness()
    await withPersonA(h, ['owner'])
    await onlyInShop(h)
    expect(await h.call(SHOP, { ...A, roles: ['owner'] })).toEqual({ status: 200, body: { deleted: true } })
    expect(h.calls).toEqual([])
    await are(h, ['shop:library/a1'], false)
    await are(h, ['role/a', ...PERSON], true)
  })

  test('a sign-in too weak to see the role finds what anyone with nothing left finds: itself gone; the person, the role and the way in that carries it stay (D35)', async () => {
    const seen = async (roles: string[]) => {
      const h = await harness()
      await withPersonA(h, roles)
      await onlyInShop(h)
      const answer = await h.call(SHOP, { uid: 'uid-a-tablet', person: 'person-a' })
      return { h, tablet: { answer, ended: h.calls.includes('end uid-a-tablet'), deleted: h.calls.includes('delete uid-a-tablet'), record: await exists(h.store, 'system:sign-in/uid-a-tablet') } }
    }
    const holder = await seen(['owner'])
    expect(holder.tablet).toEqual((await seen([])).tablet)
    expect(holder.tablet).toEqual({ answer: { status: 200, body: { deleted: true } }, ended: true, deleted: true, record: false })
    // Nothing happened to the owner's own sign-in, which nobody asked by.
    expect(holder.h.calls.filter((c) => c.endsWith(' uid-a'))).toEqual([])
    await are(holder.h, ['role/a', 'system:sign-in/uid-a', 'system:person/person-a'], true)
    expect((await holder.h.store.get('system:person/person-a')).data.signIns).toEqual(['uid-a'])
  })

  test('the only way in is never removed from someone holding a role, however weakly they signed in this time', async () => {
    const h = await harness()
    await withPersonA(h, ['owner'])
    await onlyInShop(h)
    await h.call(SHOP, A) // by an email link, say: no role in the request
    expect(h.calls).toEqual(['end uid-a'])
    await are(h, ['shop:library/a1'], false)
    await are(h, ['role/a', ...PERSON], true)
  })

  test('no app named: the one that keeps accounts here, as the podcast app’s 1.0 asks; with two it must say', async () => {
    const two = await harness()
    await withPersonA(two)
    const r = await two.call(ASK, A)
    expect([r.status, r.body.message]).toEqual([400, 'app: which app to delete the account in'])
    await are(two, ['shop:library/a1', 'notes:note/a1', ...PERSON], true)

    const one = await harness()
    await one.store.set('grant/notes', { name: 'notes', activeVersion: '1.0.0', status: 'revoked', capabilities: {} })
    await withPersonA(one)
    expect(await one.call(ASK, A)).toEqual({ status: 200, body: { deleted: true } })
    await are(one, ['shop:library/a1', 'notes:note/a1', ...PERSON], false)
  })

  test('an app that isn’t here, or keeps nothing, is refused; on a host with no such app the account itself goes', async () => {
    const h = await harness()
    await withPersonA(h)
    for (const app of ['old', 'nobody', 7, '', null]) {
      const r = await h.call({ ...ASK, app }, A)
      expect([app, r.status, r.body.message]).toEqual([app, 400, 'app: no app by that name keeps accounts here'])
    }
    expect(h.calls).toEqual([])
    for (const grant of ['shop', 'notes']) await h.store.delete(`grant/${grant}`)
    expect((await h.call(ASK, A)).body).toEqual({ deleted: true })
    await are(h, PERSON, false)
  })

  test('someone given a role while it ran keeps their person', async () => {
    const h = await harness({ onEnd: (store) => store.set('role/a', { name: 'A', roles: ['author'], persons: ['person-a'], contacts: [], _created: 'x' }) })
    await withPersonA(h)
    await onlyInShop(h)
    await h.call(SHOP, A)
    expect(h.calls.filter((c) => c.startsWith('delete'))).toEqual([])
    await are(h, ['role/a', ...PERSON], true)
  })

  test('a person, signed in, who says confirm: true', async () => {
    const h = await harness()
    // Unsigned: the one answer (D35, #5065), whatever it asked for.
    for (const body of [SHOP, ASK, { ...ASK, app: 'nobody' }]) expect(await h.call(body)).toMatchObject({ status: SIGNIN_ONE_ANSWER.status, body: SIGNIN_ONE_ANSWER.body })
    expect((await h.call(SHOP, { ...A, token: true })).status).toBe(403)
    expect((await h.call({ action: 'delete-account', app: 'shop' }, A)).status).toBe(400)
    expect((await h.call({ ...SHOP, confirm: 'yes' }, A)).status).toBe(400)
    expect(h.calls).toEqual([])
    expect(await exists(h.store, 'shop:library/a1')).toBe(true)
  })
})
