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

/** `reads` is what each getUser answers, in turn (the last repeats). */
function stubAuth(user: User | null, reads: User[] = user ? [user] : []) {
  const calls: Array<[string, ...unknown[]]> = []
  let read = 0
  const auth = {
    getUserByEmail: async (email: string) => {
      calls.push(['getUserByEmail', email])
      if (!user) throw Object.assign(new Error('no user'), { code: 'auth/user-not-found' })
      return user
    },
    getUser: async (uid: string) => {
      calls.push(['getUser', uid])
      return reads[Math.min(read++, reads.length - 1)]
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

const updates = (calls: Array<[string, ...unknown[]]>) =>
  calls.filter(([op]) => op === 'updateUser').map(([, , props]) => props as Record<string, unknown>)

describe('signInByEmailWith', () => {
  test('no account: one is made, verified', async () => {
    const { auth, calls } = stubAuth(null)
    expect(await signInByEmailWith(auth, 'ada@example.test')).toEqual({ uid: 'new-uid', customToken: 'token-new-uid', created: true, tookOver: false })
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

  test("an unverified account someone else made: disabled and revoked first, then stripped, then enabled (0.7.0 review M1, re-review m1)", async () => {
    const made: User = {
      uid: 'u1',
      email: 'ada@example.test',
      emailVerified: false,
      phoneNumber: '+15555550100',
      providerData: [{ providerId: 'password' }, { providerId: 'google.com' }, { providerId: 'phone' }],
      multiFactor: { enrolledFactors: [{ uid: 'f1' }] },
    }
    const clean: User = { ...made, phoneNumber: undefined, providerData: [{ providerId: 'password' }], multiFactor: { enrolledFactors: [] } }
    const notes: string[] = []
    const { auth, calls } = stubAuth(made, [made, clean])
    expect((await signInByEmailWith(auth, 'ada@example.test', { note: (l) => notes.push(l) })).uid).toBe('u1')
    const order = calls.map(([op]) => op)
    expect(order.slice(0, 3)).toEqual(['getUserByEmail', 'updateUser', 'revokeRefreshTokens'])
    const [disable, strip, enable] = updates(calls)
    expect(disable).toEqual({ disabled: true })
    expect(strip).toMatchObject({ providersToUnlink: ['google.com'], phoneNumber: null, multiFactor: { enrolledFactors: null } })
    expect(typeof strip.password).toBe('string')
    expect(enable).toEqual({ emailVerified: true, displayName: null, photoURL: null, disabled: false })
    expect(notes).toEqual(['signin: took over unverified account u1: unlinked google.com, phone removed, second factors removed, password replaced, profile cleared, sessions revoked'])
    expect(notes.join('')).not.toContain('@')
  })

  test('a provider linked while the first strip ran is stripped again, still disabled (#4910)', async () => {
    const made: User = { uid: 'u1', email: 'ada@example.test', emailVerified: false, providerData: [{ providerId: 'google.com' }] }
    const relinked: User = { ...made, providerData: [{ providerId: 'github.com' }] }
    const { auth, calls } = stubAuth(made, [made, relinked])
    await signInByEmailWith(auth, 'ada@example.test', { note: () => undefined })
    const all = updates(calls)
    expect(all.map((u) => u.providersToUnlink).filter(Boolean)).toEqual([['google.com'], ['github.com']])
    expect(all.at(-1)).toMatchObject({ disabled: false })
    // Enabled only after both strips.
    expect(all.findIndex((u) => u.disabled === false)).toBe(all.length - 1)
  })
})
