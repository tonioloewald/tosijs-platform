/**
 * Email sign-in on Firebase Auth (#4840): what happens to an account the
 * address's proven holder signs in to. Against a stubbed Auth.
 */
import { describe, expect, test } from 'bun:test'
import { signInByEmailWith, type EmailSignInAuth } from './identity'

type User = {
  uid: string
  email: string
  emailVerified: boolean
  disabled?: boolean
  phoneNumber?: string
  providerData: Array<{ providerId: string }>
  multiFactor?: { enrolledFactors: unknown[] }
}

function stubAuth(user: User | null) {
  const calls: Array<[string, ...unknown[]]> = []
  const auth = {
    getUserByEmail: async (email: string) => {
      calls.push(['getUserByEmail', email])
      if (!user) throw Object.assign(new Error('no user'), { code: 'auth/user-not-found' })
      return user
    },
    createUser: async (props: unknown) => {
      calls.push(['createUser', props])
      return { uid: 'new-uid' }
    },
    updateUser: async (uid: string, props: unknown) => {
      calls.push(['updateUser', uid, props])
      return user
    },
    revokeRefreshTokens: async (uid: string) => {
      calls.push(['revokeRefreshTokens', uid])
    },
    createCustomToken: async (uid: string) => `token-${uid}`,
  } as unknown as EmailSignInAuth
  return { auth, calls }
}

describe('signInByEmailWith', () => {
  test('no account: one is made, verified', async () => {
    const { auth, calls } = stubAuth(null)
    expect(await signInByEmailWith(auth, 'ada@example.test')).toEqual({ uid: 'new-uid', customToken: 'token-new-uid', created: true })
    expect(calls.find(([op]) => op === 'createUser')).toEqual(['createUser', { email: 'ada@example.test', emailVerified: true }])
  })

  test('a verified account is signed in to, untouched', async () => {
    const { auth, calls } = stubAuth({ uid: 'u1', email: 'ada@example.test', emailVerified: true, providerData: [{ providerId: 'google.com' }] })
    expect((await signInByEmailWith(auth, 'ada@example.test')).uid).toBe('u1')
    expect(calls.map(([op]) => op)).toEqual(['getUserByEmail'])
  })

  test('a disabled account is refused', async () => {
    const { auth } = stubAuth({ uid: 'u1', email: 'ada@example.test', emailVerified: true, disabled: true, providerData: [] })
    await expect(signInByEmailWith(auth, 'ada@example.test')).rejects.toMatchObject({ code: 'auth/user-disabled' })
  })

  test("an unverified account someone else made keeps nothing they set: providers, phone, factors, profile, password, sessions (0.7.0 review M1)", async () => {
    const { auth, calls } = stubAuth({
      uid: 'u1',
      email: 'ada@example.test',
      emailVerified: false,
      phoneNumber: '+15555550100',
      providerData: [{ providerId: 'password' }, { providerId: 'google.com' }, { providerId: 'phone' }],
      multiFactor: { enrolledFactors: [{ uid: 'f1' }] },
    })
    expect((await signInByEmailWith(auth, 'ada@example.test')).uid).toBe('u1')
    const [, uid, props] = calls.find(([op]) => op === 'updateUser') as [string, string, Record<string, unknown>]
    expect(uid).toBe('u1')
    expect(props).toMatchObject({
      emailVerified: true,
      displayName: null,
      photoURL: null,
      providersToUnlink: ['google.com'],
      phoneNumber: null,
      multiFactor: { enrolledFactors: null },
    })
    expect(typeof props.password).toBe('string')
    const order = calls.map(([op]) => op)
    expect(order.indexOf('revokeRefreshTokens')).toBeGreaterThan(order.indexOf('updateUser'))
  })

  test('an unverified account with nothing linked is still verified and its sessions end', async () => {
    const { auth, calls } = stubAuth({ uid: 'u1', email: 'ada@example.test', emailVerified: false, providerData: [] })
    await signInByEmailWith(auth, 'ada@example.test')
    const [, , props] = calls.find(([op]) => op === 'updateUser') as [string, string, Record<string, unknown>]
    expect(props).toEqual({ emailVerified: true, displayName: null, photoURL: null })
    expect(calls.some(([op]) => op === 'revokeRefreshTokens')).toBe(true)
  })
})
