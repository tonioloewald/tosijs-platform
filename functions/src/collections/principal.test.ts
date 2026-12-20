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
    const { deps } = setup({ 'role/r1': role('2026-01-01', { roles: ['admin'], userIds: ['u1'] }) })
    expect(await resolvePrincipal('Bearer forged', deps)).toBe(anonymousUser)
  })

  test("a verified user with no role document has anonymous authority, but is still who they are (#4449)", async () => {
    const { deps, synced } = setup({}, { t: { uid: 'nobody', name: 'Nobody' } })
    const got = await resolvePrincipal('Bearer t', deps)
    // No roles: only `public` grants apply, exactly as for anonymous…
    expect(got).toEqual({ ...anonymousUser, principal: { uid: 'nobody', name: 'Nobody' }, signIn: NO_SIGN_IN })
    expect(got.roles).toEqual([])
    expect(got.userIds).toEqual([])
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
        'role/a': role('2026-01-01', { name: 'A', roles: ['author'], userIds: ['u1'] }),
        'role/b': role('2026-02-01', { name: 'B', roles: ['admin'], userIds: ['u1'] }),
      },
      { t: { uid: 'u1' } }
    )
    const got = await resolvePrincipal('Bearer t', deps)
    expect([...got.roles].sort()).toEqual(['admin', 'author'])
    expect(logs.some((l) => l.includes('joining them'))).toBe(true)
  })

  test('resolution never WRITES: removing a uid is not undone by a read (B1)', async () => {
    const seed = {
      'role/r': role('2026-01-01', {
        roles: ['author'],
        userIds: [],
        contacts: [{ type: 'email', value: 'a@example.com' }],
      }),
    }
    const { deps, store } = setup(seed, {
      t: { uid: 'u1', email: 'a@example.com', email_verified: true },
    })
    await resolvePrincipal('Bearer t', deps)
    expect((await store.get('role/r')).data.userIds).toEqual([])
  })

  test('a VERIFIED email resolves a role by contact; an unverified one does not (M1)', async () => {
    const seed = {
      'role/r': role('2026-01-01', {
        roles: ['author'],
        contacts: [{ value: 'a@example.com', type: 'email' }], // key order differs
      }),
    }
    const { deps } = setup(seed, {
      ok: { uid: 'u1', email: 'a@example.com', email_verified: true },
      bad: { uid: 'u2', email: 'a@example.com' },
      falsy: { uid: 'u3', email: 'a@example.com', email_verified: 'yes' as unknown as boolean },
    })
    expect((await resolvePrincipal('Bearer ok', deps)).roles).toEqual(['author'])
    // No role: anonymous authority, under their own uid only.
    expect(await resolvePrincipal('Bearer bad', deps)).toEqual({ ...anonymousUser, principal: { uid: 'u2' }, signIn: NO_SIGN_IN })
    expect(await resolvePrincipal('Bearer falsy', deps)).toEqual({ ...anonymousUser, principal: { uid: 'u3' }, signIn: NO_SIGN_IN })
  })

  test('a contact stored with its original case still matches', async () => {
    const seed = {
      'role/r': role('2026-01-01', { roles: ['author'], contacts: [{ type: 'email', value: 'A@Example.com' }] }),
    }
    const { deps } = setup(seed, { t: { uid: 'u1', email: 'A@Example.com', email_verified: true } })
    expect((await resolvePrincipal('Bearer t', deps)).roles).toEqual(['author'])
  })

  test('a uid match wins; contacts are consulted only when it finds nothing', async () => {
    const seed = {
      'role/byUid': role('2026-01-01', { roles: ['author'], userIds: ['u1'] }),
      'role/byMail': role('2026-01-01', { roles: ['admin'], contacts: [{ type: 'email', value: 'a@example.com' }] }),
    }
    const { deps } = setup(seed, { t: { uid: 'u1', email: 'a@example.com', email_verified: true } })
    expect((await resolvePrincipal('Bearer t', deps)).roles).toEqual(['author'])
  })

  test('a soft-deleted role document grants nothing', async () => {
    const { deps } = setup(
      { 'role/r': role('2026-01-01', { roles: ['admin'], userIds: ['u1'], _deleted: true }) },
      { t: { uid: 'u1' } }
    )
    expect(await resolvePrincipal('Bearer t', deps)).toEqual({ ...anonymousUser, principal: { uid: 'u1' }, signIn: NO_SIGN_IN })
  })

  test('the principal is WHO AUTHENTICATED, named by their credential, never their email (#28, B2)', async () => {
    const seed = { 'role/r': role('2026-01-01', { name: 'Shared', roles: ['author'], userIds: ['someone-else', 'u1'] }) }
    const { deps } = setup(seed, {
      named: { uid: 'u1', name: ' Tonio ', email: 'a@example.com' },
      unnamed: { uid: 'u1', email: 'a@example.com' },
    })
    expect((await resolvePrincipal('Bearer named', deps)).principal).toEqual({ uid: 'u1', name: 'Tonio' })
    expect((await resolvePrincipal('Bearer unnamed', deps)).principal).toEqual({ uid: 'u1' })
  })

  test('the request carries how strongly it signed in, from the same credential (D34, #5030)', async () => {
    const seed = { 'role/r': role('2026-01-01', { roles: ['owner'], userIds: ['u1'] }) }
    const { deps } = setup(seed, {
      google: { uid: 'u1', auth_time: 1_766_000_000, firebase: { sign_in_provider: 'google.com', sign_in_second_factor: 'totp' } },
      paired: { uid: 'u1', auth_time: 1_766_000_000, firebase: { sign_in_provider: 'custom' }, [SIGNED_IN_BY]: 'pairing' },
      stranger: { uid: 'u9', auth_time: 1_766_000_000, firebase: { sign_in_provider: 'password' } },
    })
    // A role holder, whatever their level: nothing is withheld yet (#5037).
    const google = await resolvePrincipal('Bearer google', deps)
    expect([google.roles, google.signIn]).toEqual([['owner'], { level: 'two-factor', at: 1_766_000_000_000 }])
    const paired = await resolvePrincipal('Bearer paired', deps)
    expect([paired.roles, paired.signIn]).toEqual([['owner'], { level: 'paired', at: 1_766_000_000_000 }])
    // Someone with no role document carries theirs too.
    expect((await resolvePrincipal('Bearer stranger', deps)).signIn).toEqual({ level: 'basic', at: 1_766_000_000_000 })
  })

  test('the request carries its person, once the sign-in has one (D34, #5031)', async () => {
    const seed = {
      'role/r': role('2026-01-01', { roles: ['author'], userIds: ['u1'] }),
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
      { 'role/r': role('2026-01-01', { roles: ['author'], userIds: ['u1'] }) },
      { t: { uid: 'u1' } }
    )
    await resolvePrincipal('Bearer t', deps)
    expect(synced).toEqual([['u1', ['author']]])
  })

  test('hitting the role-document bound is logged as an error', async () => {
    const seed: Record<string, Record<string, unknown>> = {}
    for (let i = 0; i < 12; i++) seed[`role/r${i}`] = role(`2026-01-${10 + i}`, { roles: ['author'], userIds: ['u1'] })
    const { deps, logs } = setup(seed, { t: { uid: 'u1' } })
    await resolvePrincipal('Bearer t', deps)
    expect(logs.some((l) => l.startsWith('error') && l.includes('bound'))).toBe(true)
  })
})

describe('capability tokens (B2, #6)', () => {
  const human = { 'role/r': role('2026-01-01', { name: 'Ops', roles: ['author', 'admin', 'owner'], userIds: ['u1'] }) }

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
    const { deps } = setup({ 'role/r': role('2026-01-01', { roles: ['admin'], userIds: ['u1'] }), 'token/k': token() })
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
    const { deps } = setup({ ...human, 'token/k': token(), 'system:sign-in/u1': { person: 'p-1', _created: '2026-12-01' } })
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

  test('a token never resolves its human by email', async () => {
    const { deps } = setup({
      'role/r': role('2026-01-01', { roles: ['author'], contacts: [{ type: 'email', value: 'u1' }] }),
      'token/k': token(),
    })
    expect(await resolvePrincipal(`Bearer ${SECRET}`, deps)).toBe(anonymousUser)
  })
})
