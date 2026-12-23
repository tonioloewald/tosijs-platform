/**
 * What a role and an act need of a sign-in (D34, #5037): the platform's
 * floors, and that a host can raise one and never lower it.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import { ACT_FLOORS, FLOORS, FRESH_MS, ROLE_FLOORS, actNeeds, mayUse, requirementsFrom } from './requirements'
import { SIGN_IN_LEVELS, atLeast, type SignInLevel } from './sign-in-level'
import { ROLES } from '../collections/roles'

const NOW = 1_800_000_000_000
const at = (level: SignInLevel, ago = 0) => ({ level, at: NOW - ago })
/** The levels, weakest first, at which `role` may be used. */
const usableAt = (role: string, authorised: boolean, requirements = FLOORS) => SIGN_IN_LEVELS.filter((level) => mayUse(role, at(level), authorised, requirements))

describe('roles', () => {
  test('every role the platform has is in the table', () => {
    expect(Object.keys(ROLE_FLOORS).sort()).toEqual(Object.values(ROLES).sort())
  })

  test('the floors, for an authorised sign-in and for any other', () => {
    const fromBasic = ['basic', 'provider', 'two-factor', 'passkey']
    const fromProvider = ['provider', 'two-factor', 'passkey']
    expect(Object.fromEntries(Object.keys(ROLE_FLOORS).map((r) => [r, [usableAt(r, true), usableAt(r, false)]]))).toEqual({
      public: [SIGN_IN_LEVELS, SIGN_IN_LEVELS],
      author: [fromBasic, fromBasic],
      editor: [fromBasic, fromBasic],
      admin: [fromBasic, []],
      developer: [fromProvider, []],
      configurator: [fromProvider, []],
      owner: [fromProvider, []],
    } as never)
  })

  test('a role we do not know is strong until something says otherwise', () => {
    for (const role of ['librarian', 'toString', '__proto__', '']) expect([role, usableAt(role, false)]).toEqual([role, []])
    expect(usableAt('librarian', true)).toEqual(['basic', 'provider', 'two-factor', 'passkey'])
  })
})

describe('acts', () => {
  test('assigning roles needs a provider sign-in proven in the last few minutes', () => {
    expect(actNeeds('assign-roles', at('provider'), NOW)).toBeNull()
    expect(actNeeds('assign-roles', at('passkey', FRESH_MS), NOW)).toBeNull()
    for (const signIn of [at('provider', FRESH_MS + 1), at('basic'), at('none'), { level: 'passkey' as const, at: 0 }]) {
      expect([signIn, actNeeds('assign-roles', signIn, NOW)]).toEqual([signIn, { level: 'provider', fresh: true }])
    }
  })

  test('installing needs what a configurator does, however long ago', () => {
    expect(actNeeds('approve-install', at('provider', 90 * 24 * 3_600_000), NOW)).toBeNull()
    expect(actNeeds('approve-install', at('basic'), NOW)).toEqual({ level: 'provider' })
  })
})

describe('a host asks for more, never for less', () => {
  test('raising a role, an act, and making a weak role strong', () => {
    const r = requirementsFrom({ ROLE_LEVELS: 'owner:two-factor, editor:provider', STRONG_ROLES: 'author', ACT_LEVELS: 'assign-roles:passkey' })
    expect(r.problems).toEqual([])
    expect([r.role('owner'), r.role('editor'), r.role('author')]).toEqual([
      { level: 'two-factor', weak: false },
      { level: 'provider', weak: true },
      { level: 'basic', weak: false },
    ])
    // Still fresh: raising the level doesn't drop that.
    expect(actNeeds('assign-roles', at('two-factor'), NOW, r)).toEqual({ level: 'passkey', fresh: true })
    // The platform's own table is untouched.
    expect(requirementsFrom().role('owner')).toEqual(ROLE_FLOORS.owner)
  })

  test('no setting lowers any floor: whatever is asked, every requirement is at least the platform’s', () => {
    const names = [...Object.keys(ROLE_FLOORS), 'nobody', '']
    const acts = Object.keys(ACT_FLOORS) as Array<keyof typeof ACT_FLOORS>
    for (const level of [...SIGN_IN_LEVELS, 'NONE', '']) {
      const r = requirementsFrom({
        ROLE_LEVELS: names.map((n) => `${n}:${level}`).join(),
        WEAK_ROLES: names.join(),
        ACT_LEVELS: acts.map((a) => `${a}:${level}`).join(),
      })
      for (const [name, floor] of Object.entries(ROLE_FLOORS)) {
        expect([name, level, atLeast(r.role(name).level, floor.level)]).toEqual([name, level, true])
        // Only admin can be opened to every sign-in.
        if (!floor.weak && name !== 'admin') expect([name, r.role(name).weak]).toEqual([name, false])
      }
      for (const act of acts) {
        expect([act, level, atLeast(r.act(act).level, ACT_FLOORS[act].level), r.act(act).fresh]).toEqual([act, level, true, ACT_FLOORS[act].fresh])
      }
    }
  })

  test('what it ignores, it says', () => {
    const r = requirementsFrom({ ROLE_LEVELS: 'owner:basic,king:passkey,editor', WEAK_ROLES: 'owner,admin,author', STRONG_ROLES: 'public', ACT_LEVELS: 'assign-roles:none' })
    expect(r.problems).toHaveLength(6)
    expect(r.problems.join('\n')).toContain('"owner:basic" is below the platform\'s floor (provider), which holds')
    expect(r.role('admin')).toEqual({ level: 'basic', weak: true })
    // Asking for both is strict.
    expect(requirementsFrom({ WEAK_ROLES: 'admin', STRONG_ROLES: 'admin' }).role('admin').weak).toBe(false)
  })
})
