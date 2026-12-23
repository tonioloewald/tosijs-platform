/**
 * Sign-in levels from a verified credential (D34, #5030): every provider and
 * second-factor combination, the platform's own minted sign-ins, when each was
 * proven, and that a refreshed token keeps its level and can't gain one.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import { MINTED_AT } from '../sessions-ended'
import { NO_SIGN_IN, SIGNED_IN_BY, SIGN_IN_LEVELS, atLeast, mintClaims, signInLevel, type SignInLevel } from './sign-in-level'

const AUTH_TIME = 1_766_000_000 // seconds, as Firebase writes auth_time
const firebaseToken = (provider: unknown, factor?: unknown, more: Record<string, unknown> = {}) => ({
  uid: 'u1',
  auth_time: AUTH_TIME,
  iat: AUTH_TIME,
  exp: AUTH_TIME + 3600,
  firebase: { sign_in_provider: provider, ...(factor === undefined ? {} : { sign_in_second_factor: factor }) },
  ...more,
})
const level = (credential: Record<string, unknown>): SignInLevel => signInLevel(credential).level

describe('a Firebase sign-in: provider × second factor', () => {
  // No second factor, a text message, an authenticator app, a factor D34 doesn't name.
  const FACTORS = [undefined, 'phone', 'totp', 'webauthn'] as const
  const TABLE: Array<[unknown, SignInLevel[]]> = [
    ['password', ['basic', 'provider', 'two-factor', 'basic']],
    ['phone', ['basic', 'provider', 'two-factor', 'basic']],
    ['google.com', ['provider', 'provider', 'two-factor', 'provider']],
    ['apple.com', ['provider', 'provider', 'two-factor', 'provider']],
    ['microsoft.com', ['provider', 'provider', 'two-factor', 'provider']],
    ['github.com', ['provider', 'provider', 'two-factor', 'provider']],
    // Not D34's: no level, and a second factor doesn't make one.
    ['facebook.com', ['none', 'none', 'none', 'none']],
    ['anonymous', ['none', 'none', 'none', 'none']],
    ['oidc.someone', ['none', 'none', 'none', 'none']],
    ['saml.someone', ['none', 'none', 'none', 'none']],
    ['toString', ['none', 'none', 'none', 'none']],
    [undefined, ['none', 'none', 'none', 'none']],
  ]

  test.each(TABLE)('%p', (provider, expected) => {
    expect(FACTORS.map((factor) => level(firebaseToken(provider, factor)))).toEqual(expected)
  })

  test('a credential with no firebase claims at all (a guest, an old dev token) is none', () => {
    expect(signInLevel({ uid: 'g1' })).toEqual(NO_SIGN_IN)
  })
})

describe("the platform's own sign-ins (custom tokens)", () => {
  const custom = (by: unknown, factor?: unknown) =>
    firebaseToken('custom', factor, { [MINTED_AT]: AUTH_TIME * 1000, ...(by === undefined ? {} : { [SIGNED_IN_BY]: by }) })

  test('an emailed code is basic, a pairing paired, a passkey passkey', () => {
    expect([level(custom('email-code')), level(custom('pairing')), level(custom('passkey'))]).toEqual(['basic', 'paired', 'passkey'])
  })

  test('a custom token that does not say how (another program minted it), or names no method we have, is none', () => {
    expect(level(firebaseToken('custom'))).toBe('none')
    for (const by of ['', 'admin', 'Passkey', '__proto__', 'constructor', 42, { level: 'passkey' }]) {
      expect([by, level(custom(by))]).toEqual([by, 'none'])
    }
  })

  test('one this platform minted before 0.9.0 says when but not how, and is paired: its person keeps their holdings', () => {
    expect(level(custom(undefined))).toBe('paired')
    // No factor lifts it, as none lifts a pairing; and a time that isn't one is no mark of ours.
    expect(level(custom(undefined, 'totp'))).toBe('paired')
    expect(level(firebaseToken('custom', undefined, { [MINTED_AT]: 'yesterday' }))).toBe('none')
  })

  test('mintClaims stamps when and how', () => {
    expect(mintClaims('pairing', 1234)).toEqual({ [MINTED_AT]: 1234, [SIGNED_IN_BY]: 'pairing' })
    expect(typeof mintClaims('email-code')[MINTED_AT]).toBe('number')
  })
})

describe('when it was proven', () => {
  test("Firebase's auth_time, in ms", () => {
    expect(signInLevel(firebaseToken('google.com'))).toEqual({ level: 'provider', at: AUTH_TIME * 1000 })
  })

  test('a minted token: the earlier of minting and exchange, so a token exchanged late is not fresher', () => {
    const minted = AUTH_TIME * 1000 - 50 * 60_000
    const late = firebaseToken('custom', undefined, { [MINTED_AT]: minted, [SIGNED_IN_BY]: 'email-code' })
    expect(signInLevel(late)).toEqual({ level: 'basic', at: minted })
  })

  test('no time at all is 0, which no freshness check passes', () => {
    expect(signInLevel({ uid: 'u1', firebase: { sign_in_provider: 'password' } })).toEqual({ level: 'basic', at: 0 })
    expect(signInLevel({ uid: 'u1', auth_time: 'yesterday', firebase: { sign_in_provider: 'password' } }).at).toBe(0)
  })
})

describe('a refreshed token keeps its level and cannot gain one', () => {
  test('a refresh changes iat and exp, not the level or when it was proven', () => {
    for (const credential of [
      firebaseToken('password', 'totp'),
      firebaseToken('custom', undefined, { [MINTED_AT]: AUTH_TIME * 1000, [SIGNED_IN_BY]: 'pairing' }),
    ]) {
      const refreshed = { ...credential, iat: AUTH_TIME + 7200, exp: AUTH_TIME + 10800 }
      expect(signInLevel(refreshed)).toEqual(signInLevel(credential))
    }
  })

  test("the platform's claim lifts only a custom sign-in: set on the account later, it does nothing for Google or a password", () => {
    expect(level(firebaseToken('google.com', undefined, { [SIGNED_IN_BY]: 'passkey' }))).toBe('provider')
    expect(level(firebaseToken('password', undefined, { [SIGNED_IN_BY]: 'passkey' }))).toBe('basic')
  })

  test('a paired sign-in stays paired whatever factor it shows', () => {
    const paired = (factor: unknown) => firebaseToken('custom', factor, { [SIGNED_IN_BY]: 'pairing' })
    expect([level(paired('totp')), level(paired('phone'))]).toEqual(['paired', 'paired'])
  })
})

describe('ordering', () => {
  test('weakest first, each at least as strong as itself and those before it', () => {
    expect(SIGN_IN_LEVELS).toEqual(['none', 'paired', 'basic', 'provider', 'two-factor', 'passkey'])
    for (const [i, have] of SIGN_IN_LEVELS.entries()) {
      expect(SIGN_IN_LEVELS.map((need) => atLeast(have, need))).toEqual(SIGN_IN_LEVELS.map((_, j) => j <= i))
    }
  })
})
