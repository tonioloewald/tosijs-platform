/**
 * Rules about the caller's principal attributes (#4868): `principal:
 * 'attr.<name>'` holds when the row's field is one of the caller's values
 * (`eq`) or the row's list holds one of them (`includes`).
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import { compileVisibility } from './compile'
import { anonymousUser, type UserRoles } from '../collections/roles'

const who = (attributes?: Record<string, string[]>): UserRoles => ({
  ...anonymousUser,
  roles: ['author'],
  principal: { uid: 'u1' },
  ...(attributes ? { attributes } : {}),
})

describe('principal: attr.<name>', () => {
  const sameOrg = compileVisibility({ field: 'org', op: 'eq', principal: 'attr.org' } as never)
  const shared = compileVisibility({ field: 'orgs', op: 'includes', principal: 'attr.org' } as never)

  test('eq: the row is one of the caller\'s values', () => {
    expect(sameOrg({ org: 'acme' }, who({ org: ['acme'] }))).toBe(true)
    expect(sameOrg({ org: 'globex' }, who({ org: ['acme', 'globex'] }))).toBe(true)
    expect(sameOrg({ org: 'initech' }, who({ org: ['acme'] }))).toBe(false)
    expect(sameOrg({ org: ['acme'] }, who({ org: ['acme'] }))).toBe(false)
  })

  test("includes: the row's list holds one of the caller's values", () => {
    expect(shared({ orgs: ['initech', 'acme'] }, who({ org: ['acme'] }))).toBe(true)
    expect(shared({ orgs: ['initech'] }, who({ org: ['acme'] }))).toBe(false)
    expect(shared({ orgs: 'acme' }, who({ org: ['acme'] }))).toBe(false)
  })

  test('a caller without the attribute, or anonymous, matches nothing, even a row without the field', () => {
    expect(sameOrg({ org: 'acme' }, who())).toBe(false)
    expect(sameOrg({ org: 'acme' }, who({ team: ['acme'] }))).toBe(false)
    expect(sameOrg({}, who({ org: [] }))).toBe(false)
    expect(sameOrg({ org: 'acme' }, anonymousUser)).toBe(false)
    expect(sameOrg({ org: '' }, who({ org: [''] }))).toBe(false)
  })

  test("an attribute named like an object's own property is no attribute", () => {
    const proto = compileVisibility({ field: 'org', op: 'eq', principal: 'attr.constructor' } as never)
    expect(proto({ org: 'x' }, who({ org: ['x'] }))).toBe(false)
  })
})
