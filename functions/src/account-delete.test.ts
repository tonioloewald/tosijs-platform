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
import { accountCollections, deleteAccountData } from './account-delete'
import { SIGNIN_ONE_ANSWER, signinHandler } from './signin'
import { validateManifest } from './install/manifest'
import { unenforcedKeywords } from 'tosijs-schema'
import { ROLES } from './collections/roles'

const opts = { unenforced: (s: Record<string, unknown>) => unenforcedKeywords(s as never) as string[], knownRoles: Object.values(ROLES) }

const REVOKED = { pro: { revokedAt: '2026-12-01T00:00:00.000Z', asOf: '2026-12-01T00:00:00.000Z' } }

const TOK_A = '11111111-1111-4111-8111-111111111111'
const TOK_A_OLD = '11111111-1111-4111-8111-222222222222'
const TOK_B = '22222222-2222-4222-8222-222222222222'

async function host() {
  const store = new MemoryStore()
  const put = (path: string, data: Record<string, unknown>) => store.set(path, data)
  await put('grant/shop', { name: 'shop', activeVersion: '1.0.0', status: 'active', capabilities: { 'shop:entitlements': { kind: 'entitlement', collection: 'shop:entitlement', names: ['pro'] } } })
  await put('manifest/shop@1.0.0', { name: 'shop', version: '1.0.0', collections: { 'shop:library': { account: 'owner' }, 'shop:public': {} } })
  // A revoked grant's rows still exist, so they still go.
  await put('grant/old', { name: 'old', activeVersion: '2.0.0', status: 'revoked', capabilities: {} })
  await put('manifest/old@2.0.0', { name: 'old', version: '2.0.0', collections: { 'old:notes': { account: 'by' } } })
  await put('shop:library/a1', { owner: 'person-a', title: 'x' })
  await put('shop:library/a2', { owner: 'person-a', title: 'y' })
  await put('shop:library/b1', { owner: 'person-b', title: 'z' })
  // Not declared: a field naming a uid is not enough.
  await put('shop:public/p1', { owner: 'person-a' })
  await put('shop:entitlement/person-a_pro', { person: 'person-a', entitlement: 'pro' })
  await put('shop:entitlement/person-b_pro', { person: 'person-b', entitlement: 'pro' })
  await put('old:notes/n1', { by: 'person-a' })
  // One account token per app.
  await put('system:account/person-a', { tokens: { shop: TOK_A, old: TOK_A_OLD } })
  await put(`system:account-token/${TOK_A}`, { person: 'person-a', app: 'shop' })
  await put(`system:account-token/${TOK_A_OLD}`, { person: 'person-a', app: 'old' })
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
const HELD_BY_A = { person: 'person-a', signIns: ['uid-a'] }

const exists = async (store: MemoryStore, path: string) => (await store.get(path)).exists

describe('deleting an account’s data', () => {
  test('the collections that hold accounts: declared ones and entitlement collections, nothing else', async () => {
    const found = await accountCollections(await host())
    expect(found).toEqual(
      expect.arrayContaining([
        { collection: 'shop:library', field: 'owner' },
        { collection: 'shop:entitlement', field: 'person' },
        { collection: 'old:notes', field: 'by' },
      ])
    )
    expect(found.map((f) => f.collection)).not.toContain('shop:public')
  })

  test("its rows go; another account's stay; an undeclared field is left alone", async () => {
    const store = await host()
    await deleteAccountData(store, HELD_BY_A)
    for (const gone of ['shop:library/a1', 'shop:library/a2', 'shop:entitlement/person-a_pro', 'old:notes/n1', 'system:account/person-a', `system:account-token/${TOK_A}`, `system:account-token/${TOK_A_OLD}`, 'system:pairing/pp', 'system:pairing-code/ch']) {
      expect(await exists(store, gone)).toBe(false)
    }
    for (const kept of ['shop:library/b1', 'shop:entitlement/person-b_pro', 'shop:public/p1', 'system:account/person-b', `system:account-token/${TOK_B}`, 'system:purchase-claim/appstore-production-2']) {
      expect(await exists(store, kept)).toBe(true)
    }
  })

  test('a purchase claim is released, keeping what it knows of refunds', async () => {
    const store = await host()
    await deleteAccountData(store, HELD_BY_A)
    const claim = (await store.get('system:purchase-claim/appstore-production-1')).data
    expect(claim.person).toBeUndefined()
    expect(claim.at).toBeUndefined()
    expect(claim.revoked).toEqual(REVOKED)
    expect(typeof claim.releasedAt).toBe('string')
    expect((await store.get('system:purchase-claim/appstore-production-2')).data.person).toBe('person-b')
  })

  test('it is the person whose rows go, whichever sign-in asked; a sign-in with no person holds only its pairings (D34)', async () => {
    const byAnother = await host()
    await deleteAccountData(byAnother, { person: 'person-a', signIns: ['uid-a-phone'] })
    expect(await exists(byAnother, 'shop:library/a1')).toBe(false)
    // The other sign-in's pairing is not this one's.
    expect(await exists(byAnother, 'system:pairing/pp')).toBe(true)

    const nobody = await host()
    // A row whose owner happens to be the uid is not theirs: rows belong to persons.
    await nobody.set('shop:library/odd', { owner: 'uid-a' })
    expect(await deleteAccountData(nobody, { signIns: ['uid-a'] })).toBe(1)
    expect([await exists(nobody, 'shop:library/a1'), await exists(nobody, 'shop:library/odd'), await exists(nobody, 'system:pairing/pp')]).toEqual([true, true, false])
  })

  test('safe to run again', async () => {
    const store = await host()
    await deleteAccountData(store, HELD_BY_A)
    expect(await deleteAccountData(store, HELD_BY_A)).toBe(0)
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

async function harness({ without = [] as Array<'endSessions' | 'deleteUser'> } = {}) {
  const store = await host()
  const calls: string[] = []
  const provider = {
    verifyIdToken: async () => ({ uid: 'x' }),
    customClaims: async () => ({}),
    setCustomClaims: async () => undefined,
    webConfig: async () => ({}),
    endSessions: async (uid: string) => void calls.push(`end ${uid}`),
    deleteUser: async (uid: string) => void calls.push(`delete ${uid}`),
  } as IdentityProvider
  for (const missing of without) delete (provider as Partial<IdentityProvider>)[missing]
  const handler = signinHandler({
    store,
    sender: () => null,
    identity: () => provider,
    roles: async (req) => {
      const c = (req as unknown as { caller: Caller }).caller
      return { name: '', contacts: [], roles: c.roles ?? [], ...(c.uid ? { principal: { uid: c.uid } } : {}), ...(c.token ? { token: {} } : {}), ...(c.person ? { person: c.person } : {}) } as never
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
  test('ends the sessions, deletes the data, then the account; answers deleted', async () => {
    const h = await harness()
    const r = await h.call({ action: 'delete-account', confirm: true }, A)
    expect(r).toEqual({ status: 200, body: { deleted: true } })
    expect(h.calls).toEqual(['end uid-a', 'delete uid-a'])
    // Kept after the account goes: a token for a deleted uid would make it again.
    expect(await exists(h.store, 'system:sessions-ended/uid-a')).toBe(true)
    expect(await exists(h.store, 'shop:library/a1')).toBe(false)
    expect(await exists(h.store, 'shop:library/b1')).toBe(true)
  })

  /** Person A as stored: signed in as uid-a, and by a device they paired. */
  const withPersonA = async (h: Awaited<ReturnType<typeof harness>>, roles: string[] = []) => {
    await h.store.set('system:person/person-a', { signIns: ['uid-a', 'uid-a-tablet'], _created: 'x' })
    await h.store.set('system:sign-in/uid-a', { person: 'person-a', _created: 'x' })
    await h.store.set('system:sign-in/uid-a-tablet', { person: 'person-a', _created: 'x', by: 'pairing', approvedBy: 'uid-a' })
    if (roles.length) await h.store.set('role/a', { name: 'A', roles, persons: ['person-a'], contacts: [], _created: 'x' })
  }

  test('the person goes, with every way they sign in: each one ended, deleted and forgotten, the one asking last (D34, #5063)', async () => {
    for (const asking of ['uid-a', 'uid-a-tablet']) {
      const other = asking === 'uid-a' ? 'uid-a-tablet' : 'uid-a'
      const h = await harness()
      await withPersonA(h)
      const r = await h.call({ action: 'delete-account', confirm: true }, { uid: asking, person: 'person-a' })
      expect(r).toEqual({ status: 200, body: { deleted: true } })
      expect(h.calls).toEqual([`end ${other}`, `end ${asking}`, `delete ${other}`, `delete ${asking}`])
      for (const gone of ['shop:library/a1', 'system:sign-in/uid-a', 'system:sign-in/uid-a-tablet', 'system:person/person-a', 'system:pairing/pp']) {
        expect([gone, await exists(h.store, gone)]).toEqual([gone, false])
      }
      for (const kept of ['system:sessions-ended/uid-a', 'system:sessions-ended/uid-a-tablet']) expect(await exists(h.store, kept)).toBe(true)
    }
  })

  test('someone holding a role loses their records and keeps what gives the role (the owner, #4982), whichever sign-in asks', async () => {
    // The paired one carries no role, so nothing in the request says they hold one.
    for (const caller of [{ ...A, roles: ['owner'] }, { uid: 'uid-a-tablet', person: 'person-a' }]) {
      const h = await harness()
      await withPersonA(h, ['owner'])
      const r = await h.call({ action: 'delete-account', confirm: true }, caller)
      expect(r).toEqual({ status: 200, body: { deleted: true } }) // never says a role was kept (#5061)
      // Sessions ended, records gone; the role, the person and the sign-ins kept.
      expect(h.calls.filter((c) => c.startsWith('delete'))).toEqual([])
      expect(h.calls.filter((c) => c.startsWith('end')).sort()).toEqual(['end uid-a', 'end uid-a-tablet'])
      expect(await exists(h.store, 'shop:library/a1')).toBe(false)
      expect(await exists(h.store, 'shop:entitlement/person-a_pro')).toBe(false)
      for (const kept of ['role/a', 'system:sign-in/uid-a', 'system:sign-in/uid-a-tablet', 'system:person/person-a']) {
        expect([kept, await exists(h.store, kept)]).toEqual([kept, true])
      }
    }
  })

  test('a person, signed in, who says confirm: true', async () => {
    const h = await harness()
    // Unsigned: the one answer (D35, #5065).
    expect(await h.call({ action: 'delete-account', confirm: true })).toMatchObject({ status: SIGNIN_ONE_ANSWER.status, body: SIGNIN_ONE_ANSWER.body })
    expect((await h.call({ action: 'delete-account', confirm: true }, { ...A, token: true })).status).toBe(403)
    expect((await h.call({ action: 'delete-account' }, A)).status).toBe(400)
    expect((await h.call({ action: 'delete-account', confirm: 'yes' }, A)).status).toBe(400)
    expect(h.calls).toEqual([])
    expect(await exists(h.store, 'shop:library/a1')).toBe(true)
  })
})
