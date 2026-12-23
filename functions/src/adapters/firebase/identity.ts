/**
 * The identity port (`identity.ts`) on Firebase Auth. Moved out of
 * utilities.ts and auth/authorize-endpoint.ts unchanged.
 */
import { randomBytes } from 'crypto'
import { mintClaims } from '../../auth/sign-in-level'
import { firebaseAdmin } from './app'
import type { IdentityProvider, VerifiedIdentity } from '../../identity'
import { log } from '../../log'

type Auth = ReturnType<ReturnType<typeof firebaseAdmin>['auth']>
/** The part of Firebase Auth that email sign-in uses (a stub in tests). */
export type EmailSignInAuth = Pick<Auth, 'getUserByEmail' | 'getUser' | 'createUser' | 'updateUser' | 'revokeRefreshTokens' | 'createCustomToken'>

type AuthUser = Awaited<ReturnType<Auth['getUser']>>

/** What a maker could have left on an account that signs in some other way. */
function leftovers(user: AuthUser) {
  const providers = user.providerData.map((p) => p.providerId)
  return {
    // The phone goes by `phoneNumber: null`; naming it in providersToUnlink as
    // well is refused by the Admin SDK.
    unlink: providers.filter((p) => p !== 'password' && p !== 'phone'),
    phone: Boolean(user.phoneNumber),
    factors: Boolean(user.multiFactor?.enrolledFactors?.length),
    password: providers.includes('password'),
  }
}

/**
 * Email sign-in (#4840): find or make the account for a proven address and
 * mint its token.
 *
 * An UNVERIFIED account with the address may have been made by someone else,
 * waiting for its owner to arrive (account pre-hijacking). The proven holder
 * takes it over, and its sign-in methods and profile are reset (0.7.0 review
 * M1):
 * - every other sign-in provider is unlinked (a Google account or phone the
 *   maker linked would otherwise land in the same uid, now with a verified
 *   email);
 * - its phone number and second factors are removed;
 * - its display name and photo are cleared;
 * - a password nobody knows replaces any set;
 * - every earlier session ends.
 *
 * **No window to re-link** (0.7.0 re-review m1, #4910): the account is
 * disabled and its sessions revoked BEFORE it is stripped, so a maker holding
 * a live session cannot link a provider in between; the strip reads the
 * account afresh, is checked once more, and the account is enabled last.
 * Records the platform keeps under the uid (its account token) stay with it.
 */
export async function signInByEmailWith(auth: EmailSignInAuth, email: string, { note = (line: string) => log.info(line) } = {}) {
  const existing = await auth.getUserByEmail(email).catch((e) => {
    if ((e as { code?: string }).code === 'auth/user-not-found') return null
    throw e
  })
  if (!existing) {
    const user = await auth.createUser({ email, emailVerified: true })
    return { uid: user.uid, customToken: await auth.createCustomToken(user.uid, mintClaims('email-code')), created: true, tookOver: false }
  }
  if (existing.disabled) throw Object.assign(new Error('this account is disabled'), { code: 'auth/user-disabled' })
  const tookOver = !existing.emailVerified
  if (tookOver) {
    const uid = existing.uid
    await auth.updateUser(uid, { disabled: true })
    await auth.revokeRefreshTokens(uid)
    const strip = (left: ReturnType<typeof leftovers>) =>
      auth.updateUser(uid, {
        ...(left.unlink.length ? { providersToUnlink: left.unlink } : {}),
        ...(left.phone ? { phoneNumber: null } : {}),
        ...(left.factors ? { multiFactor: { enrolledFactors: null } } : {}),
        ...(left.password ? { password: randomBytes(32).toString('base64url') } : {}),
      })
    const first = leftovers(await auth.getUser(uid))
    await strip(first)
    // Linked while the first strip ran? Strip once more; the account is still disabled.
    const second = leftovers(await auth.getUser(uid))
    if (second.unlink.length || second.phone || second.factors) await strip({ ...second, password: false })
    await auth.updateUser(uid, { emailVerified: true, displayName: null, photoURL: null, disabled: false })
    // One line per takeover, never the address (#4914).
    note(
      `signin: took over unverified account ${uid}: unlinked ${[...new Set([...first.unlink, ...second.unlink])].join(', ') || 'none'}` +
        `${first.phone || second.phone ? ', phone removed' : ''}${first.factors || second.factors ? ', second factors removed' : ''}` +
        `${first.password ? ', password replaced' : ''}, profile cleared, sessions revoked`
    )
  }
  // `tookOver`: its earlier sessions ended here, and the caller records that,
  // so nothing they left behind (a minted token, an approved pairing) opens it
  // again (0.8.0 re-review FB2).
  return { uid: existing.uid, customToken: await auth.createCustomToken(existing.uid, mintClaims('email-code')), created: false, tookOver }
}

/**
 * A paired device's own Firebase user (D33; D34, #5063). The approver is
 * looked up first, so a deleted or disabled account lets nobody in. The user
 * is made here, not by the token's exchange, so ending every session reaches
 * it from the start.
 */
export async function pairDeviceWith(auth: Pick<Auth, 'getUser' | 'createUser' | 'createCustomToken'>, approver: string): Promise<{ uid: string; customToken: string }> {
  if ((await auth.getUser(approver)).disabled) throw Object.assign(new Error('this account is disabled'), { code: 'auth/user-disabled' })
  const { uid } = await auth.createUser({})
  // Stamped, so a token minted before its sessions end is refused (sessions-ended.ts),
  // and so the sign-in it starts is `paired` (D34, #5030).
  return { uid, customToken: await auth.createCustomToken(uid, mintClaims('pairing')) }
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

  async describe(uid) {
    try {
      const user = await firebaseAdmin().auth().getUser(uid)
      return { ...(user.email ? { email: user.email } : {}), providers: user.providerData.map((p) => p.providerId) }
    } catch (e) {
      if ((e as { code?: string }).code === 'auth/user-not-found') return null
      throw e
    }
  },

  pairDevice: (approver) => pairDeviceWith(firebaseAdmin().auth(), approver),

  // Immediate, not within the hour: every request's verifyIdToken checks revocation.
  async endSessions(uid) {
    await firebaseAdmin()
      .auth()
      .revokeRefreshTokens(uid)
      .catch((e) => {
        // A person's other sign-in, deleted outside the platform, has none to end.
        if ((e as { code?: string }).code !== 'auth/user-not-found') throw e
      })
  },

  // #4982: the Admin SDK needs no recent sign-in (the page's own accounts:delete does).
  async deleteUser(uid) {
    await firebaseAdmin()
      .auth()
      .deleteUser(uid)
      .catch((e) => {
        if ((e as { code?: string }).code !== 'auth/user-not-found') throw e
      })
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
