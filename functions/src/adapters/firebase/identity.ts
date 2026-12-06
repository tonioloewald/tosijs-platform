/**
 * The identity port (`identity.ts`) on Firebase Auth. Moved out of
 * utilities.ts and auth/authorize-endpoint.ts unchanged.
 */
import { randomBytes } from 'crypto'
import { firebaseAdmin } from './app'
import type { IdentityProvider, VerifiedIdentity } from '../../identity'

let cachedConfig: Record<string, unknown> | null = null

export const firebaseIdentity: IdentityProvider = {
  // `checkRevoked` (the `true`) costs one extra Auth lookup, and buys the
  // difference between "signed out everywhere" meaning it and meaning it in an
  // hour (see verifyFirebaseIdToken in utilities.ts).
  verifyIdToken: async (idToken) => (await firebaseAdmin().auth().verifyIdToken(idToken, true)) as VerifiedIdentity,

  customClaims: async (uid) => (await firebaseAdmin().auth().getUser(uid)).customClaims ?? {},

  setCustomClaims: (uid, claims) => firebaseAdmin().auth().setCustomUserClaims(uid, claims),

  async signInByEmail(email) {
    const auth = firebaseAdmin().auth()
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
      // An unverified account with this address may have been made by someone
      // else, waiting for its owner to arrive (account pre-hijacking). The
      // proven holder takes it over: a password nobody knows replaces any set,
      // and every earlier session ends.
      const hasPassword = existing.providerData.some((p) => p.providerId === 'password')
      await auth.updateUser(existing.uid, {
        emailVerified: true,
        ...(hasPassword ? { password: randomBytes(32).toString('base64url') } : {}),
      })
      await auth.revokeRefreshTokens(existing.uid)
    }
    return { uid: existing.uid, customToken: await auth.createCustomToken(existing.uid), created: false }
  },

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
