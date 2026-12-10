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
 * signed in with 2FA or better, and nobody is until #5030.
 *
 * Run: cd functions && bun test src/collections/opacity.test.ts
 */
import { describe, test, expect } from 'bun:test'
import type { Response } from 'express'

import { denyOpaquely } from '../errors'
import { isTrusted } from './trusted'
import { ROLES } from './roles'
import type { UserRoles } from './roles'

const withRoles = (roles: string[], more: Partial<UserRoles> = {}): UserRoles =>
  ({ name: 'u', contacts: [], roles, userIds: ['u1'], ...more } as unknown as UserRoles)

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

describe('who is trusted (D35)', () => {
  test('nobody, until #5030 can see how a request signed in: not an owner, not every role at once', () => {
    const everyRole = Object.values(ROLES) as string[]
    for (const roles of [...everyRole.map((r) => [r]), everyRole, []]) {
      expect([roles, isTrusted(withRoles(roles, { principal: { uid: 'u1' } }))]).toEqual([roles, false])
    }
  })

  test('an anonymous caller, or an agent token, is not', () => {
    expect(isTrusted(withRoles([]))).toBe(false)
    expect(
      isTrusted(withRoles([ROLES.owner], { principal: { uid: 'u1' }, token: { id: 't', label: 'm × r', methods: ['GET'] } }))
    ).toBe(false)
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
    denyOpaquely(res, withRoles([ROLES.owner]), { status: 403, error: 'missing', message: 'no such document' })
    expect([out.status, out.body]).toEqual([404, { error: 'not-found', message: 'not found' }])
  })
})
