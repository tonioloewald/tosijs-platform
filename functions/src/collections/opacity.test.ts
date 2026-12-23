/**
 * Denial opacity: emulator-free unit coverage for the shared decision.
 *
 * `/doc` answers 404 to a refused caller so a protected resource does not
 * confirm its own existence. `/docs` used to answer 403 for the same collection,
 * which handed back exactly the fact the other endpoint was hiding: GET
 * `role/owner-role` said "not found" while LIST `role` said "forbidden". So both
 * refuse through one helper, `denyOpaquely`, and one check, `isTrusted`.
 *
 * Until #5069 an admin, developer or owner got the real 403
 * (`hasPrivilegedRole`), so a client holding one of their sessions learnt the
 * account was privileged. D35: only a trusted caller is told, a role holder
 * signed in with 2FA or better (#5030 reads the level from the credential).
 *
 * Run: cd functions && bun test src/collections/opacity.test.ts
 */
import { describe, test, expect } from 'bun:test'
import type { Response } from 'express'

import { denyOpaquely } from '../errors'
import { isTrusted } from './trusted'
import { ROLES } from './roles'
import type { UserRoles } from './roles'
import { SIGN_IN_LEVELS, type SignInLevel } from '../auth/sign-in-level'

const withRoles = (roles: string[], more: Partial<UserRoles> = {}): UserRoles =>
  ({ name: 'u', contacts: [], roles, principal: { uid: 'u1' }, ...more } as unknown as UserRoles)

const sent = () => {
  const out: { status?: number; body?: unknown; headers: Record<string, string> } = { headers: {} }
  const res = {
    set(k: string, v: string) {
      out.headers[k.toLowerCase()] = v
      return res
    },
    status(c: number) {
      out.status = c
      return res
    },
    json(b: unknown) {
      out.body = b
      return res
    },
  }
  return { res: res as unknown as Response, out }
}

const at = (level: SignInLevel) => ({ principal: { uid: 'u1' }, signIn: { level, at: 1 } })

describe('who is trusted (D35)', () => {
  test('a role holder signed in at two-factor or passkey, and no weaker sign-in, an owner included', () => {
    const everyRole = (Object.values(ROLES) as string[]).filter((r) => r !== ROLES.public)
    for (const roles of [...everyRole.map((r) => [r]), everyRole]) {
      expect(SIGN_IN_LEVELS.map((level) => [level, isTrusted(withRoles(roles, at(level)))])).toEqual([
        ['none', false],
        ['paired', false],
        ['basic', false],
        ['provider', false],
        ['two-factor', true],
        ['passkey', true],
      ])
    }
  })

  test('a strong sign-in without a role is not: it proves who someone is, not that the host trusts them', () => {
    expect(isTrusted(withRoles([], at('passkey')))).toBe(false)
    expect(isTrusted(withRoles([ROLES.public], at('passkey')))).toBe(false)
  })

  test('a role holder whose sign-in is unknown (no signIn) is not', () => {
    expect(isTrusted(withRoles([ROLES.owner], { principal: { uid: 'u1' } }))).toBe(false)
  })

  test('an anonymous caller, or an agent token, is not, even one claiming a strong sign-in', () => {
    expect(isTrusted(withRoles([]))).toBe(false)
    const token = { id: 't', label: 'm × r', methods: ['GET'] }
    expect(isTrusted(withRoles([ROLES.owner], { principal: { uid: 'u1' }, token }))).toBe(false)
    expect(isTrusted(withRoles([ROLES.owner], { ...at('passkey'), token }))).toBe(false)
  })
})

describe('denyOpaquely', () => {
  test('a caller who is not trusted, an owner included, gets the 404 a missing document gets', () => {
    for (const roles of [[], [ROLES.public], [ROLES.author], [ROLES.admin], [ROLES.developer], [ROLES.owner]]) {
      const { res, out } = sent()
      denyOpaquely(res, withRoles(roles, { principal: { uid: 'u1' } }))
      expect([roles, out.status, out.body, out.headers['cache-control']]).toEqual([
        roles,
        404,
        { error: 'not-found', message: 'not found' },
        'no-store',
      ])
    }
  })

  test('what a trusted caller would be told never reaches anyone else', () => {
    const { res, out } = sent()
    denyOpaquely(res, withRoles([ROLES.owner], at('provider')), { status: 403, error: 'missing', message: 'no such document' })
    expect([out.status, out.body]).toEqual([404, { error: 'not-found', message: 'not found' }])
  })

  test('a trusted caller is told', () => {
    const { res, out } = sent()
    denyOpaquely(res, withRoles([ROLES.owner], at('two-factor')), { status: 403, error: 'missing', message: 'no such document' })
    expect([out.status, out.body]).toEqual([403, { error: 'missing', message: 'no such document' }])
  })
})
