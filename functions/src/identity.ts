/**
 * The identity port (SOVEREIGN-PLAN.md Phase 1, "Auth").
 *
 * Who a bearer ID token says the caller is, plus the two extras the platform
 * uses today: role claims mirrored onto the identity (for Storage rules) and
 * the web config the sign-in pages need. On Firebase the provider is Firebase
 * Auth (`adapters/firebase/identity.ts`, installed in index.ts); a sovereign
 * host plugs in its own (passkeys, an OIDC issuer).
 *
 * Until a provider is installed, every token fails verification, so callers
 * are anonymous: an unconfigured host fails CLOSED, never open.
 */

/** A verified token's claims. `uid` is the stable principal id. */
export interface VerifiedIdentity {
  uid: string
  email?: string
  email_verified?: boolean
  name?: string
  picture?: string
  [claim: string]: unknown
}

export interface IdentityProvider {
  /**
   * Verify an ID token, refusing revoked sessions. REJECTS on any failure; a
   * revocation rejects with `code: 'auth/id-token-revoked'`.
   */
  verifyIdToken(idToken: string): Promise<VerifiedIdentity>
  /** The custom claims stored on the identity (`{}` if none). */
  customClaims(uid: string): Promise<Record<string, unknown>>
  setCustomClaims(uid: string, claims: Record<string, unknown>): Promise<void>
  /** The client-side sign-in config the consent pages embed. */
  webConfig(): Promise<Record<string, unknown>>
  /**
   * Sign in someone who has just proved they hold this email address (#4840):
   * their account, created verified if there is none, and a custom token the
   * client exchanges for a session (`signInWithCustomToken`). Optional: a
   * provider without it has no email sign-in. Rejects for a disabled account.
   * The token MUST carry `mintClaims('email-code')` (auth/sign-in-level.ts):
   * `MINTED_AT`, or ending the account's sessions can't reach it
   * (sessions-ended.ts), and `SIGNED_IN_BY`, or its sign-in has no level.
   */
  signInByEmail?(email: string): Promise<{ uid: string; customToken: string; created: boolean; tookOver?: boolean }>
  /**
   * A NEW sign-in, for a device that `approver` let in by pairing (D33; D34,
   * #5063): an identity of its own with no address, and a custom token for it.
   * Never a token for the approver's own identity, which would carry whatever
   * that can do to a screen nobody has vouched for. Optional: without it, no
   * pairing. Rejects when the approver is disabled (`code:
   * 'auth/user-disabled'`) or doesn't exist. The token MUST carry
   * `mintClaims('pairing')`, as signInByEmail's carries its own.
   */
  pairDevice?(approver: string): Promise<{ uid: string; customToken: string }>
  /**
   * What an account signs in with, or null when there is none: its address, and
   * its providers as the provider names them (`google.com`, `password`).
   * Optional: without it nobody can list, link or remove a sign-in (#5035).
   */
  describe?(uid: string): Promise<{ email?: string; providers: string[] } | null>
  /** End every session of the account at once (D33 end-all). Optional. Resolves when it is already gone. */
  endSessions?(uid: string): Promise<void>
  /** Delete the account itself (#4982). Optional. Resolves when it is already gone. */
  deleteUser?(uid: string): Promise<void>
}

const unconfigured = (): Promise<never> => Promise.reject(new Error('no identity provider is installed'))

let provider: IdentityProvider = {
  verifyIdToken: unconfigured,
  customClaims: unconfigured,
  setCustomClaims: unconfigured,
  webConfig: unconfigured,
}

export const setIdentityProvider = (p: IdentityProvider): void => {
  provider = p
}

/** The installed provider, read at call time (it is installed after modules load). */
export const identity = (): IdentityProvider => provider
