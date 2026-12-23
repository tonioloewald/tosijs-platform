/**
 * Dev identities: the identity port (identity.ts) for `bun run serve:local`
 * ONLY. Anyone who can sign in at `/__dev/login` can be anyone. The Bun server
 * installs this only when it listens on a loopback address
 * (adapters/bun/server.ts refuses otherwise), and only this machine's pages
 * reach it (loopback-guard.ts).
 *
 * A token is `dev.` + base64url(JSON claims) + `.` + an HMAC of that, with at
 * least `sub` (or `uid`):
 *
 *   devToken({ sub: 'alice', email: 'alice@example.invalid' })
 *
 * The HMAC key is this process's own, made at start and never written down or
 * sent (0.4.0 review S7): a token is good only from the process that signed
 * it, which hands tokens out only through `/__dev/login` (and to tests running
 * the host in-process). So a token made up anywhere else, or kept from an
 * earlier start, is refused, and the caller is anonymous: after restarting
 * serve:local, sign in again at /__dev/login.
 *
 * Custom claims live in memory: they only mirror roles for Storage rules,
 * which a local host does not have.
 *
 * A sign-in level (D34, #5030) comes from the same Firebase-shaped claims a
 * real token carries, so `signInLevel` reads both the same way. A token made
 * without them signs in at `provider` (Google), now, as a host's owner does;
 * `devSignIn(level)` gives the claims for any level:
 *
 *   devToken({ sub: 'alice', ...devSignIn('two-factor') })
 */
import { createHmac, randomBytes, timingSafeEqual } from 'crypto'
import type { IdentityProvider, VerifiedIdentity } from '../../identity'
import { SIGNED_IN_BY, type SignInLevel } from '../../auth/sign-in-level'

export const DEV_TOKEN_PREFIX = 'dev.'

const DEV_KEY = randomBytes(32)
const sign = (payload: string) => createHmac('sha256', DEV_KEY).update(payload).digest('base64url')

/** The Firebase-shaped claims of a sign-in at each level, for dev tokens. */
const DEV_SIGN_INS: Record<SignInLevel, Record<string, unknown>> = {
  none: { firebase: { sign_in_provider: 'anonymous' } },
  paired: { firebase: { sign_in_provider: 'custom' }, [SIGNED_IN_BY]: 'pairing' },
  basic: { firebase: { sign_in_provider: 'password' } },
  provider: { firebase: { sign_in_provider: 'google.com' } },
  'two-factor': { firebase: { sign_in_provider: 'google.com', sign_in_second_factor: 'totp' } },
  passkey: { firebase: { sign_in_provider: 'custom' }, [SIGNED_IN_BY]: 'passkey' },
}

/** The claims a dev token needs to sign in at `level`, proven now. */
export const devSignIn = (level: SignInLevel, now = Date.now()): Record<string, unknown> => ({
  ...DEV_SIGN_INS[level],
  auth_time: Math.floor(now / 1000),
})

/** A dev token for these claims, signed by this process. Without sign-in claims it signs in at `provider`, now. */
export const devToken = (claims: { sub?: string; uid?: string; [claim: string]: unknown }): string => {
  const signedIn = 'firebase' in claims ? claims : { ...devSignIn('provider'), ...claims }
  const payload = Buffer.from(JSON.stringify(signedIn)).toString('base64url')
  return `${DEV_TOKEN_PREFIX}${payload}.${sign(payload)}`
}

export function devIdentities(): IdentityProvider {
  const customClaims = new Map<string, Record<string, unknown>>()
  return {
    async verifyIdToken(idToken) {
      if (!idToken.startsWith(DEV_TOKEN_PREFIX)) throw new Error('not a dev identity token')
      const parts = idToken.slice(DEV_TOKEN_PREFIX.length).split('.')
      if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error('malformed dev identity token')
      const [payload, mac] = parts
      const expected = Buffer.from(sign(payload))
      const given = Buffer.from(mac)
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        throw new Error('a dev identity token not signed by this host (sign in again at /__dev/login)')
      }
      let claims: Record<string, unknown>
      try {
        claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
      } catch {
        throw new Error('malformed dev identity token')
      }
      const uid = claims && typeof claims === 'object' ? claims.uid ?? claims.sub : undefined
      if (typeof uid !== 'string' || !uid) {
        throw new Error('a dev identity token needs a sub')
      }
      return { ...claims, ...customClaims.get(uid), uid } as VerifiedIdentity
    },
    customClaims: async (uid) => ({ ...customClaims.get(uid) }),
    setCustomClaims: async (uid, claims) => {
      customClaims.set(uid, { ...claims })
    },
    webConfig: async () => ({ projectId: 'local', devIdentities: true }),
  }
}
