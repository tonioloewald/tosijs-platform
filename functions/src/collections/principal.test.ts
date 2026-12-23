/**
 * The principal resolver, by BEHAVIOUR (SOVEREIGN-PLAN.md Phase 1).
 *
 * These replace regexes over `utilities.ts` (endpoint-wiring.test.ts, the B1,
 * B2, M1 and #28 groups) that existed only because the code could not run
 * without Firebase. Each test names the defect it keeps fixed.
 */
import { describe, test, expect } from 'bun:test'

import { MemoryStore } from './store'
import { resolvePrincipal, type Credential, type PrincipalDeps } from './principal'
import { anonymousUser } from './roles'
import { hashToken } from '../auth/token'
import { NO_SIGN_IN, SIGNED_IN_BY } from '../auth/sign-in-level'
import { requirementsFrom } from '../auth/requirements'

const NOW = Date.parse('2026-10-22T12:00:00Z')
const SECRET = 'tsp_test-secret'

function setup(
  seed: Record<string, Record<string, unknown>>,
  credentials: Record<string, Credential> = {}
) {
  const store = new MemoryStore(seed)
  const logs: string[] = []
  const verified: string[] = []
  const synced: Array<[string, string[]]> = []
  const deps: PrincipalDeps = {
    store,
    verify: async (idToken) => {
      verified.push(idToken)
      return credentials[idToken] ?? null
    },
    log: { warn: (m) => logs.push(`warn ${m}`), error: (m) => logs.push(`error ${m}`) },
    onResolved: async (uid, roles) => {
      synced.push([uid, roles])
    },
    now: () => NOW,
  }
  return { store, deps, logs, verified, synced }
}

const role = (created: string, fields: Record<string, unknown>) => ({ _created: created, ...fields })
/** `u1` signs in as the person `p-1`. */
const U1 = { 'system:sign-in/u1': { person: 'p-1', _created: '2026-01-01' } }
/** A sign-in that proves something of its own (level `provider`), as an invitation needs. */
const GOOGLE = { firebase: { sign_in_provider: 'google.com' }, auth_time: 1_766_000_000 }
const inviting = (email: string) => [{ type: 'email', value: email }]

const token = (fields: Record<string, unknown> = {}) => ({
  _created: '2026-10-01T00:00:00Z',
  hash: hashToken(SECRET),
  principalUid: 'u1',
  principalName: 'Tonio',
  label: 'Tosi × tosijs-platform',
  caveats: { roles: ['author', 'owner'] },
  expiresAt: '2026-11-01T00:00:00Z',
  createdAt: '2026-10-01T00:00:00Z',
  createdBy: 'u1',
  ...fields,
})

describe('who is calling', () => {
  test('no header, or no Bearer, is anonymous and never reaches verify', async () => {
    const { deps, verified } = setup({})
    expect(await resolvePrincipal(undefined, deps)).toBe(anonymousUser)
    expect(await resolvePrincipal('Basic abc', deps)).toBe(anonymousUser)
    expect(verified).toEqual([])
  })

  test('an unverifiable sign-in token is anonymous (fails closed)', async () => {
    const { deps } = setup({ ...U1, 'role/r1': role('2026-01-01', { roles: ['admin'], persons: ['p-1'] }) })
    expect(await resolvePrincipal('Bearer forged', deps)).toBe(anonymousUser)
  })

  test("a verified user with no role document has anonymous authority, but is still who they are (#4449)", async () => {
    const { deps, synced } = setup({}, { t: { uid: 'nobody', name: 'Nobody' } })
    const got = await resolvePrincipal('Bearer t', deps)
    // No roles: only `public` grants apply, exactly as for anonymous…
    expect(got).toEqual({ ...anonymousUser, principal: { uid: 'nobody', name: 'Nobody' }, signIn: NO_SIGN_IN })
    expect(got.roles).toEqual([])
    expect(got.persons).toBeUndefined()
    // …but a public rule can now compare a row to their uid.
    expect(got.principal?.uid).toBe('nobody')
    // A fresh object: the shared anonymous identity is frozen and never carries a principal.
    expect(got).not.toBe(anonymousUser)
    expect(anonymousUser.principal).toBeUndefined()
    expect(synced).toEqual([])
  })

  test('all matching role documents are JOINED, not the first one (B1)', async () => {
    const { deps, logs } = setup(
      {
        ...U1,
        'role/a': role('2026-01-01', { name: 'A', roles: ['author'], persons: ['p-1'] }),
        'role/b': role('2026-02-01', { name: 'B', roles: ['admin'], persons: ['p-1'] }),
      },
      { t: { uid: 'u1', ...GOOGLE } }
    )
    const got = await resolvePrincipal('Bearer t', deps)
    expect([...got.roles].sort()).toEqual(['admin', 'author'])
    expect(logs.some((l) => l.includes('joining them'))).toBe(true)
  })

  test('a soft-deleted role document grants nothing', async () => {
    const { deps } = setup(
      { ...U1, 'role/r': role('2026-01-01', { roles: ['admin'], persons: ['p-1'], _deleted: true }) },
      { t: { uid: 'u1' } }
    )
    expect(await resolvePrincipal('Bearer t', deps)).toEqual({ ...anonymousUser, principal: { uid: 'u1' }, signIn: NO_SIGN_IN, person: 'p-1' })
  })

  test('the principal is WHO AUTHENTICATED, named by their credential, never their email (#28, B2)', async () => {
    const seed = { ...U1, 'role/r': role('2026-01-01', { name: 'Shared', roles: ['author'], persons: ['p-other', 'p-1'] }) }
    const { deps } = setup(seed, {
      named: { uid: 'u1', name: ' Tonio ', email: 'a@example.com' },
      unnamed: { uid: 'u1', email: 'a@example.com' },
    })
    expect((await resolvePrincipal('Bearer named', deps)).principal).toEqual({ uid: 'u1', name: 'Tonio' })
    expect((await resolvePrincipal('Bearer unnamed', deps)).principal).toEqual({ uid: 'u1' })
  })

  test('the request carries how strongly it signed in, from the same credential (D34, #5030)', async () => {
    const seed = { ...U1, 'role/r': role('2026-01-01', { roles: ['owner'], persons: ['p-1'] }) }
    const { deps } = setup(seed, {
      google: { uid: 'u1', auth_time: 1_766_000_000, firebase: { sign_in_provider: 'google.com', sign_in_second_factor: 'totp' } },
      paired: { uid: 'u1', auth_time: 1_766_000_000, firebase: { sign_in_provider: 'custom' }, [SIGNED_IN_BY]: 'pairing' },
      stranger: { uid: 'u9', auth_time: 1_766_000_000, firebase: { sign_in_provider: 'password' } },
    })
    const google = await resolvePrincipal('Bearer google', deps)
    expect([google.roles, google.signIn]).toEqual([['owner'], { level: 'two-factor', at: 1_766_000_000_000 }])
    // A paired sign-in carries what its person holds and no role: exactly what
    // the same person would be with no role document (D34, #5063).
    expect(await resolvePrincipal('Bearer paired', deps)).toEqual({
      ...anonymousUser, principal: { uid: 'u1' }, signIn: { level: 'paired', at: 1_766_000_000_000 }, person: 'p-1',
    })
    // Someone with no role document carries theirs too.
    expect((await resolvePrincipal('Bearer stranger', deps)).signIn).toEqual({ level: 'basic', at: 1_766_000_000_000 })
  })

  test('the request carries its person, once the sign-in has one (D34, #5031)', async () => {
    const seed = {
      'role/r': role('2026-01-01', { roles: ['author'], persons: ['p-1'] }),
      'system:sign-in/u1': { person: 'p-1', _created: '2026-12-01' },
      'system:sign-in/u2': { person: 'p-2', _created: '2026-12-01' },
    }
    const { deps } = setup(seed, { one: { uid: 'u1' }, two: { uid: 'u2' }, three: { uid: 'u3' } })
    expect((await resolvePrincipal('Bearer one', deps)).person).toBe('p-1')
    // No role document: still their person.
    expect((await resolvePrincipal('Bearer two', deps)).person).toBe('p-2')
    // No person yet: none, and no key at all.
    expect('person' in (await resolvePrincipal('Bearer three', deps))).toBe(false)
  })

  test('onResolved (the Firebase custom-claims sync) gets the joined roles', async () => {
    const { deps, synced } = setup(
      { ...U1, 'role/r': role('2026-01-01', { roles: ['author'], persons: ['p-1'] }) },
      { t: { uid: 'u1', ...GOOGLE } }
    )
    await resolvePrincipal('Bearer t', deps)
    expect(synced).toEqual([['u1', ['author']]])
  })

  test('hitting the role-document bound is logged as an error', async () => {
    const seed: Record<string, Record<string, unknown>> = { ...U1 }
    for (let i = 0; i < 12; i++) seed[`role/r${i}`] = role(`2026-01-${10 + i}`, { roles: ['author'], persons: ['p-1'] })
    const { deps, logs } = setup(seed, { t: { uid: 'u1', ...GOOGLE } })
    await resolvePrincipal('Bearer t', deps)
    expect(logs.some((l) => l.startsWith('error') && l.includes('bound'))).toBe(true)
  })
})

describe('invitations (D34, #5032): the first sign-in that proves the address accepts, once', () => {
  const invitation = (fields: Record<string, unknown> = {}) =>
    role('2026-01-01', { name: 'Ada', roles: ['author'], contacts: inviting('a@example.com'), persons: [], ...fields })
  const ada = { uid: 'u1', email: 'a@example.com', email_verified: true, ...GOOGLE }

  test("accepting binds the role to the sign-in's person, made then, and says when", async () => {
    const { deps, store, logs } = setup({ 'role/r': invitation() }, { t: ada })
    const got = await resolvePrincipal('Bearer t', deps)
    expect(got.roles).toEqual(['author'])
    expect(typeof got.person).toBe('string')
    const stored = (await store.get('role/r')).data
    expect(stored).toMatchObject({ name: 'Ada', roles: ['author'], persons: [got.person], contacts: inviting('a@example.com') })
    expect(typeof stored.accepted).toBe('string')
    expect((await store.get('system:sign-in/u1')).data.person).toBe(got.person)
    expect(logs.some((l) => l.includes('role/r: invitation accepted by sign-in u1'))).toBe(true)
    // The next request finds the role by person, and writes nothing.
    const before = JSON.stringify((await store.get('role/r')).data)
    expect((await resolvePrincipal('Bearer t', deps)).roles).toEqual(['author'])
    expect(JSON.stringify((await store.get('role/r')).data)).toBe(before)
  })

  test('a person made earlier accepts as that person', async () => {
    const { deps, store } = setup({ ...U1, 'role/r': invitation() }, { t: ada })
    expect((await resolvePrincipal('Bearer t', deps)).person).toBe('p-1')
    expect((await store.get('role/r')).data.persons).toEqual(['p-1'])
  })

  test('once accepted, the address alone grants nothing: whoever takes it over gets no role', async () => {
    const { deps, store } = setup({ 'role/r': invitation() }, { t: ada, taker: { ...ada, uid: 'u-taker' } })
    const holder = (await resolvePrincipal('Bearer t', deps)).person as string
    const taker = await resolvePrincipal('Bearer taker', deps)
    expect(taker.roles).toEqual([])
    expect(taker.person).toBeUndefined()
    expect((await store.get('role/r')).data.persons).toEqual([holder])
  })

  test('removing the person revokes, and the address does not take it back (#6, B1)', async () => {
    const { deps, store } = setup({ 'role/r': invitation() }, { t: ada })
    await resolvePrincipal('Bearer t', deps)
    await store.transaction(async (tx) => tx.set('role/r', { persons: [] }, { merge: true }))
    expect((await resolvePrincipal('Bearer t', deps)).roles).toEqual([])
    expect((await store.get('role/r')).data.persons).toEqual([])
  })

  test('two sign-ins that prove one address at once: one of them has it', async () => {
    const { deps, store } = setup({ 'role/r': invitation() }, { t: ada, other: { ...ada, uid: 'u2' } })
    const both = await Promise.all(['t', 'other'].map((t) => resolvePrincipal(`Bearer ${t}`, deps)))
    expect(both.map((r) => r.roles.length).sort()).toEqual([0, 1])
    const holder = both.find((r) => r.roles.length)
    expect((await store.get('role/r')).data.persons).toEqual([holder?.person])
  })

  test("a page's first requests, made at once, all have the role", async () => {
    const { deps, store } = setup({ 'role/r': invitation() }, { t: ada })
    const all = await Promise.all(Array.from({ length: 5 }, () => resolvePrincipal('Bearer t', deps)))
    expect(all.map((r) => r.roles)).toEqual(Array(5).fill(['author']))
    expect(new Set(all.map((r) => r.person)).size).toBe(1)
    expect(store.paths().filter((p) => p.startsWith('system:person/'))).toHaveLength(1)
  })

  test('only a VERIFIED email accepts (M1)', async () => {
    const { deps, store } = setup(
      { 'role/r': invitation({ contacts: [{ value: 'a@example.com', type: 'email' }] }) }, // key order differs
      {
        bad: { ...ada, uid: 'u2', email_verified: undefined },
        falsy: { ...ada, uid: 'u3', email_verified: 'yes' as unknown as boolean },
        ok: ada,
      }
    )
    for (const t of ['bad', 'falsy']) expect((await resolvePrincipal(`Bearer ${t}`, deps)).roles).toEqual([])
    expect((await store.get('role/r')).data.persons).toEqual([])
    expect((await resolvePrincipal('Bearer ok', deps)).roles).toEqual(['author'])
  })

  test('only a sign-in that proves something itself accepts: not a paired one, nor one this platform did not make', async () => {
    const { deps, store } = setup(
      { 'role/r': invitation() },
      {
        paired: { ...ada, firebase: { sign_in_provider: 'custom' }, [SIGNED_IN_BY]: 'pairing' },
        stranger: { ...ada, firebase: { sign_in_provider: 'custom' } },
      }
    )
    for (const t of ['paired', 'stranger']) expect((await resolvePrincipal(`Bearer ${t}`, deps)).roles).toEqual([])
    expect((await store.get('role/r')).data.persons).toEqual([])
  })

  test('an address stored in its original case still matches', async () => {
    const { deps } = setup(
      { 'role/r': invitation({ contacts: inviting('A@Example.com') }) },
      { t: { ...ada, email: 'A@Example.com' } }
    )
    expect((await resolvePrincipal('Bearer t', deps)).roles).toEqual(['author'])
  })

  test('someone who already holds a role accepts another, and has both', async () => {
    const { deps } = setup(
      { ...U1, 'role/held': role('2026-01-01', { roles: ['author'], persons: ['p-1'] }), 'role/r': invitation({ roles: ['admin'] }) },
      { t: ada }
    )
    expect([...(await resolvePrincipal('Bearer t', deps)).roles].sort()).toEqual(['admin', 'author'])
  })

  test('not an invitation: one that grants nothing, was deleted, or still lists sign-ins from before 0.9.0', async () => {
    for (const fields of [{ roles: [] }, { _deleted: true }, { userIds: ['u-before'] }]) {
      const { deps, store } = setup({ 'role/r': invitation(fields) }, { t: ada })
      const got = await resolvePrincipal('Bearer t', deps)
      expect([fields, got.roles, got.person]).toEqual([fields, [], undefined])
      expect((await store.get('role/r')).data.persons).toEqual([])
    }
  })

  test('failing to accept costs this request the role, not its sign-in, and leaves the invitation open', async () => {
    const { deps, store, logs } = setup({ 'role/r': invitation() }, { t: ada })
    const broken = Object.create(store, { transaction: { value: async () => Promise.reject(new Error('contention')) } })
    const got = await resolvePrincipal('Bearer t', { ...deps, store: broken })
    expect([got.roles, got.principal?.uid]).toEqual([[], 'u1'])
    expect(logs.some((l) => l.startsWith('error could not accept an invitation'))).toBe(true)
    expect((await resolvePrincipal('Bearer t', deps)).roles).toEqual(['author'])
  })
})

describe('a role the sign-in is too weak for is withheld (D34, #5037)', () => {
  const by = (provider: string, more: Record<string, unknown> = {}) => ({ uid: 'u1', firebase: { sign_in_provider: provider }, auth_time: 1_766_000_000, ...more })
  const holding = (roles: string[], fields: Record<string, unknown> = {}) => ({
    ...U1,
    'system:person/p-1': { signIns: ['u1'], _created: 'x' },
    'role/r': role('2026-01-01', { name: 'The Owner', roles, persons: ['p-1'], attributes: { org: ['acme'] }, ...fields }),
  })
  const credentials = { google: by('google.com'), email: by('password'), second: { ...by('google.com'), uid: 'u2' } }

  test('an owner by email link is, in every field, the same person holding no role', async () => {
    const holder = setup(holding(['owner', 'configurator', 'developer']), credentials)
    const nobody = setup({ ...U1, 'system:person/p-1': { signIns: ['u1'], _created: 'x' } }, credentials)
    expect(await resolvePrincipal('Bearer email', holder.deps)).toEqual(await resolvePrincipal('Bearer email', nobody.deps))
    // And the log says nothing a client could be shown.
    expect((await resolvePrincipal('Bearer google', holder.deps)).roles).toEqual(['owner', 'configurator', 'developer'])
  })

  test('who also writes keeps the writing', async () => {
    const { deps } = setup(holding(['owner', 'author', 'editor']), credentials)
    const got = await resolvePrincipal('Bearer email', deps)
    expect([got.roles, got.name, got.attributes]).toEqual([['author', 'editor'], 'The Owner', { org: ['acme'] }])
    expect((await resolvePrincipal('Bearer google', deps)).roles).toEqual(['owner', 'author', 'editor'])
  })

  test('a document is dropped whole only when every role on it is: another still counts', async () => {
    const seed = { ...holding(['owner']), 'role/w': role('2026-01-02', { name: 'Writer', roles: ['author'], persons: ['p-1'] }) }
    const got = await resolvePrincipal('Bearer email', setup(seed, credentials).deps)
    expect([got.roles, got.name, got.attributes]).toEqual([['author'], 'Writer', undefined])
  })

  test('a document that gives attributes and no role isn’t about authority: it stays', async () => {
    const got = await resolvePrincipal('Bearer email', setup(holding([]), credentials).deps)
    expect([got.roles, got.attributes]).toEqual([[], { org: ['acme'] }])
  })

  test('the only way in is authorised the first time a strong role is used, and it is recorded', async () => {
    const { deps, store } = setup(holding(['owner']), credentials)
    // Too weak to use it: nothing to authorise.
    await resolvePrincipal('Bearer email', deps)
    expect((await store.get('system:sign-in/u1')).data.authorised).toBeUndefined()
    expect((await resolvePrincipal('Bearer google', deps)).roles).toEqual(['owner'])
    expect(typeof (await store.get('system:sign-in/u1')).data.authorised).toBe('string')
  })

  test('a second sign-in, however strong, carries the weak roles only: a throwaway address must not reach the site', async () => {
    const seed = {
      ...holding(['owner', 'admin', 'author']),
      'system:sign-in/u1': { person: 'p-1', _created: 'x', authorised: 'x' },
      'system:sign-in/u2': { person: 'p-1', _created: 'x' },
      'system:person/p-1': { signIns: ['u1', 'u2'], _created: 'x' },
    }
    const { deps, store } = setup(seed, credentials)
    expect((await resolvePrincipal('Bearer second', deps)).roles).toEqual(['author'])
    expect((await resolvePrincipal('Bearer google', deps)).roles).toEqual(['owner', 'admin', 'author'])
    expect((await store.get('system:sign-in/u2')).data.authorised).toBeUndefined()
  })

  test('two ways in and neither authorised: neither is, until the person chooses', async () => {
    const seed = { ...holding(['owner']), 'system:sign-in/u2': { person: 'p-1', _created: 'x' }, 'system:person/p-1': { signIns: ['u1', 'u2'], _created: 'x' } }
    const { deps } = setup(seed, credentials)
    for (const t of ['google', 'second']) expect((await resolvePrincipal(`Bearer ${t}`, deps)).roles).toEqual([])
  })

  test('a paired device isn’t another way in, and is never authorised, even by a record that says so', async () => {
    const seed = {
      ...holding(['owner']),
      'system:sign-in/u2': { person: 'p-1', _created: 'x', by: 'pairing', approvedBy: 'u1', authorised: 'x' },
      'system:person/p-1': { signIns: ['u1', 'u2'], _created: 'x' },
    }
    const { deps } = setup(seed, credentials)
    expect((await resolvePrincipal('Bearer second', deps)).roles).toEqual([])
    expect((await resolvePrincipal('Bearer google', deps)).roles).toEqual(['owner'])
  })

  test('someone invited to a strong role has it from the start, by the sign-in that accepted', async () => {
    const seed = { 'role/r': role('2026-01-01', { roles: ['admin'], persons: [], contacts: inviting('a@example.com') }) }
    const { deps } = setup(seed, { t: by('password', { email: 'a@example.com', email_verified: true }) })
    expect((await resolvePrincipal('Bearer t', deps)).roles).toEqual(['admin'])
  })

  test('a host that asks for more is heard', async () => {
    const { deps } = setup(holding(['owner', 'author']), credentials)
    const requirements = requirementsFrom({ ROLE_LEVELS: 'owner:two-factor', STRONG_ROLES: 'author' })
    expect((await resolvePrincipal('Bearer google', { ...deps, requirements })).roles).toEqual(['author'])
    const totp = { ...by('google.com'), firebase: { sign_in_provider: 'google.com', sign_in_second_factor: 'totp' } }
    expect((await resolvePrincipal('Bearer t', { ...deps, requirements, verify: async () => totp })).roles).toEqual(['owner', 'author'])
  })

  test('the custom claim, which is the account’s, is written only by a session that sees every role', async () => {
    const { deps, synced } = setup(holding(['owner', 'author']), credentials)
    await resolvePrincipal('Bearer email', deps)
    expect(synced).toEqual([])
    await resolvePrincipal('Bearer google', deps)
    expect(synced).toEqual([['u1', ['owner', 'author']]])
  })
})

describe('capability tokens (B2, #6)', () => {
  const human = { ...U1, 'role/r': role('2026-01-01', { name: 'Ops', roles: ['author', 'admin', 'owner'], persons: ['p-1'] }) }

  test('a token bearer is routed by prefix and never reaches verify', async () => {
    const { deps, verified } = setup({ ...human, 'token/k': token() })
    await resolvePrincipal(`Bearer ${SECRET}`, deps)
    expect(verified).toEqual([])
  })

  test('it ATTENUATES: the agent gets the caveat roles the human holds, minus never-by-token', async () => {
    const { deps } = setup({ ...human, 'token/k': token() })
    const got = await resolvePrincipal(`Bearer ${SECRET}`, deps)
    expect(got.roles).toEqual(['author'])
    expect(got.token).toMatchObject({ id: 'k', label: 'Tosi × tosijs-platform' })
  })

  test('the principal is read LIVE: revoking the human revokes the agent', async () => {
    const { deps } = setup({ ...U1, 'role/r': role('2026-01-01', { roles: ['admin'], persons: ['p-1'] }), 'token/k': token() })
    expect(await resolvePrincipal(`Bearer ${SECRET}`, deps)).toBe(anonymousUser)
  })

  test('lookup is by HASH: an unknown secret is anonymous and logged', async () => {
    const { deps, logs } = setup({ ...human, 'token/k': token() })
    expect(await resolvePrincipal('Bearer tsp_other', deps)).toBe(anonymousUser)
    expect(logs).toContain('warn rejected an unknown capability token')
  })

  test('revoked and expired tokens are refused, with the reason logged', async () => {
    for (const [fields, reason] of [
      [{ revokedAt: '2026-10-10T00:00:00Z' }, 'revoked'],
      [{ expiresAt: '2026-10-21T00:00:00Z' }, 'expired'],
    ] as const) {
      const { deps, logs } = setup({ ...human, 'token/k': token(fields) })
      expect(await resolvePrincipal(`Bearer ${SECRET}`, deps)).toBe(anonymousUser)
      expect(logs).toContain(`warn token k refused: ${reason}`)
    }
  })

  test("a capability token carries its owner's person (#5031)", async () => {
    const { deps } = setup({ ...human, 'token/k': token() })
    expect((await resolvePrincipal(`Bearer ${SECRET}`, deps)).person).toBe('p-1')
  })

  test('a capability token is no sign-in: its principal carries none (#5030)', async () => {
    const { deps } = setup({ ...human, 'token/k': token() })
    expect((await resolvePrincipal(`Bearer ${SECRET}`, deps)).signIn).toEqual(NO_SIGN_IN)
  })

  test("the principal is the token's OWNER, named as at mint (#28)", async () => {
    const { deps } = setup({ ...human, 'token/k': token() })
    expect((await resolvePrincipal(`Bearer ${SECRET}`, deps)).principal).toEqual({ uid: 'u1', name: 'Tonio' })
  })

  test('a token never accepts an invitation for its human, nor resolves them by email', async () => {
    const { deps, store } = setup({
      'role/r': role('2026-01-01', { roles: ['author'], contacts: [{ type: 'email', value: 'u1' }] }),
      'token/k': token(),
    })
    expect(await resolvePrincipal(`Bearer ${SECRET}`, deps)).toBe(anonymousUser)
    expect((await store.get('role/r')).data.persons).toBeUndefined()
  })
})
