/**
 * The identity port (`identity.ts`) on Firebase Auth. Moved out of
 * utilities.ts and auth/authorize-endpoint.ts unchanged.
 */
import { randomBytes } from 'crypto'
import { firebaseAdmin } from './app'
import type { IdentityProvider, VerifiedIdentity } from '../../identity'

type Auth = ReturnType<ReturnType<typeof firebaseAdmin>['auth']>
/** The part of Firebase Auth that email sign-in uses (a stub in tests). */
export type EmailSignInAuth = Pick<Auth, 'getUserByEmail' | 'createUser' | 'updateUser' | 'revokeRefreshTokens' | 'createCustomToken'>

/**
 * Email sign-in (#4840): find or make the account for a proven address and
 * mint its token.
 *
 * An UNVERIFIED account with the address may have been made by someone else,
 * waiting for its owner to arrive (account pre-hijacking). The proven holder
 * takes it over, and nothing its maker set survives (0.7.0 review M1):
 * - every other sign-in provider is unlinked (a Google account or phone the
 *   maker linked would otherwise land in the same uid, now with a verified
 *   email);
 * - its phone number and second factors are removed;
 * - its display name and photo are cleared;
 * - a password nobody knows replaces any set;
 * - every earlier session ends.
 */
export async function signInByEmailWith(auth: EmailSignInAuth, email: string) {
  const existing = await auth.getUserByEmail(email).catch((e) => {
    if ((e as { code?: string }).code === 'auth/user-not-found') return null
    throw e
  })
  if (!existing) {
    const user = await auth.createUser({ email, emailVerified: true })
    return { uid: user.uid, customToken: await auth.createCustomToken(user.uid), created: true }
  }
  if (existing.disabled) throw Object.assign(new Error('this account is disabled'), { code: 'auth/user-disabled' })
  if (!existing.emailVerified) {
    const providers = existing.providerData.map((p) => p.providerId)
    // The phone goes by `phoneNumber: null`; naming it in providersToUnlink as
    // well is refused by the Admin SDK.
    const unlink = providers.filter((p) => p !== 'password' && p !== 'phone')
    await auth.updateUser(existing.uid, {
      emailVerified: true,
      displayName: null,
      photoURL: null,
      ...(unlink.length ? { providersToUnlink: unlink } : {}),
      ...(existing.phoneNumber ? { phoneNumber: null } : {}),
      ...(existing.multiFactor?.enrolledFactors?.length ? { multiFactor: { enrolledFactors: null } } : {}),
      ...(providers.includes('password') ? { password: randomBytes(32).toString('base64url') } : {}),
    })
    await auth.revokeRefreshTokens(existing.uid)
  }
  return { uid: existing.uid, customToken: await auth.createCustomToken(existing.uid), created: false }
}

let cachedConfig: Record<string, unknown> | null = null

export const firebaseIdentity: IdentityProvider = {
  // `checkRevoked` (the `true`) costs one extra Auth lookup, and buys the
  // difference between "signed out everywhere" meaning it and meaning it in an
  // hour (see verifyFirebaseIdToken in utilities.ts).
  verifyIdToken: async (idToken) => (await firebaseAdmin().auth().verifyIdToken(idToken, true)) as VerifiedIdentity,

  customClaims: async (uid) => (await firebaseAdmin().auth().getUser(uid)).customClaims ?? {},

  setCustomClaims: (uid, claims) => firebaseAdmin().auth().setCustomUserClaims(uid, claims),

  signInByEmail: (email) => signInByEmailWith(firebaseAdmin().auth(), email),

  /** The Firebase web config for this project, from the Firebase Management API. */
  async webConfig() {
    if (cachedConfig) return cachedConfig
    const projectId = process.env.GCLOUD_PROJECT ?? process.env.GOOGLE_CLOUD_PROJECT ?? ''
    const credential = firebaseAdmin().app().options.credential
    const accessToken = await credential?.getAccessToken()
    const res = await fetch(`https://firebase.googleapis.com/v1beta1/projects/${projectId}/webApps/-/config`, {
      headers: { Authorization: `Bearer ${accessToken?.access_token}` },
    })
    if (!res.ok) {
      throw new Error(`could not read the web config: ${res.status}`)
    }
    cachedConfig = (await res.json()) as Record<string, unknown>
    return cachedConfig
  },
}
