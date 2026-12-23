/**
 * How strongly a request signed in, and when (D34; board #5030).
 *
 * Everything that will require a level (a role, a platform act, a manifest
 * rule) asks this one function. It reads only the verified credential:
 *
 * - `firebase.sign_in_provider`: Google, Apple, Microsoft and GitHub are
 *   `provider`; a password or Firebase's email link (its token doesn't tell
 *   them apart) and a phone are `basic`;
 * - `firebase.sign_in_second_factor`: an authenticator app (`totp`) makes a
 *   basic or provider sign-in `two-factor`; a text message makes a basic one
 *   `provider` and adds nothing to a provider;
 * - a token the platform minted is `custom` to Firebase whatever earned it,
 *   so the platform says how in a claim of its own (`SIGNED_IN_BY`), set by
 *   `mintClaims` at every mint site: an emailed code is `basic`, a pairing
 *   `paired`, and a passkey the platform verified `passkey`. One minted before
 *   0.9.0 carries only `MINTED_AT` and counts as `paired`;
 * - `auth_time`, and the platform's `MINTED_AT` when present, for when. The
 *   earlier of the two, so a custom token exchanged late isn't fresher than
 *   the proof behind it.
 *
 * Anything it doesn't recognise is `none`: an anonymous Firebase user, a
 * provider D34 doesn't list, a custom token another program minted, a guest
 * or dev token without these claims, and an unknown second factor adds
 * nothing. Adding a provider or a factor is a D34 decision, not a table edit.
 *
 * A refreshed ID token keeps its provider, second factor, `auth_time` and the
 * custom token's claims, so it keeps the level it was minted with. It can't
 * gain one: `SIGNED_IN_BY` counts only on a `custom` sign-in, so a claim set
 * on the account later doesn't lift a Google or password sign-in, and a paired
 * sign-in stays paired whatever factor it shows.
 *
 * **The credential is not the whole answer.** A user made by a pairing can be
 * given an address or a password later, straight through Firebase, and its next
 * token says `password`. So role resolution holds a sign-in on record as
 * paired to `paired` (principal.ts, persons.ts `signInOnRecord`), and anything
 * that decides on a level asks the principal, or the record, never this alone.
 */

/** Weakest first. `none` is no sign-in at all, below D34's five. */
export const SIGN_IN_LEVELS = ['none', 'paired', 'basic', 'provider', 'two-factor', 'passkey'] as const
export type SignInLevel = (typeof SIGN_IN_LEVELS)[number]

/** A request's level, and when it was proven (ms since the epoch; 0 when unknown). */
export interface SignIn {
  level: SignInLevel
  at: number
}

export const NO_SIGN_IN: SignIn = Object.freeze({ level: 'none', at: 0 })

/**
 * When a token the platform minted was minted, in ms; ending an account's
 * sessions refuses one minted before (sessions-ended.ts). Namespaced: a
 * project's user pool is shared with its apps, and an app minting its own
 * `mintedAt` (in seconds, say) must not make its accounts anonymous here
 * (0.8.0 re-review n7). This module imports nothing, so the published
 * library's roles.ts can import it.
 */
export const MINTED_AT = 'tosijs_minted_at'

/** How a token the platform minted was earned. Namespaced like `MINTED_AT`. */
export const SIGNED_IN_BY = 'tosijs_signed_in_by'

const PLATFORM_SIGN_INS = {
  'email-code': 'basic',
  pairing: 'paired',
  // A test identity on a sandbox, signed in by its operator, who can sign
  // tokens for the project anyway (scripts/sandbox-token.js). Nothing deployed
  // mints one.
  operator: 'provider',
  // No mint site yet: the passkey step-up lands with passkeys (D34).
  passkey: 'passkey',
} as const satisfies Record<string, SignInLevel>
export type PlatformSignIn = keyof typeof PLATFORM_SIGN_INS

const PROVIDERS: Record<string, SignInLevel> = {
  password: 'basic',
  phone: 'basic',
  'google.com': 'provider',
  'apple.com': 'provider',
  'microsoft.com': 'provider',
  'github.com': 'provider',
}

/** The strongest level an account with these providers and address can sign in at, by them alone. */
export const levelOfAccount = ({ email, providers }: { email?: string; providers: string[] }): SignInLevel =>
  providers.map((p) => lookup(PROVIDERS, p) ?? ('none' as const)).reduce<SignInLevel>(stronger, email ? 'basic' : 'none')

/** The claims every token the platform mints carries: when, and how it was earned. */
export const mintClaims = (by: PlatformSignIn, now = Date.now()): Record<string, unknown> => ({
  [MINTED_AT]: now,
  [SIGNED_IN_BY]: by,
})

const rank = (level: SignInLevel): number => SIGN_IN_LEVELS.indexOf(level)

/** Is `have` at least as strong as `need`? */
export const atLeast = (have: SignInLevel, need: SignInLevel): boolean => rank(have) >= rank(need)

/** The same sign-in, no stronger than `most`: what the platform knows of it that its token doesn't say. */
export const atMost = (signIn: SignIn, most: SignInLevel): SignIn => (rank(signIn.level) > rank(most) ? { ...signIn, level: most } : signIn)

const stronger = (a: SignInLevel, b: SignInLevel): SignInLevel => (rank(a) >= rank(b) ? a : b)

const lookup = <T>(table: Record<string, T>, key: unknown): T | undefined =>
  typeof key === 'string' && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined

function firstFactor(credential: Record<string, unknown>, provider: unknown): SignInLevel {
  if (provider === 'custom') {
    const by = credential[SIGNED_IN_BY]
    // A token this platform minted before 0.9.0 says when, not how (an emailed
    // code or a pairing), and its session goes on for months. It proves what
    // the weaker of the two does, so its person keeps what they hold.
    if (by === undefined && typeof credential[MINTED_AT] === 'number') return 'paired'
    return lookup<SignInLevel>(PLATFORM_SIGN_INS, by) ?? 'none'
  }
  return lookup(PROVIDERS, provider) ?? 'none'
}

function withSecondFactor(first: SignInLevel, factor: unknown): SignInLevel {
  if (first !== 'basic' && first !== 'provider') return first
  if (factor === 'totp') return 'two-factor'
  if (factor === 'phone') return stronger(first, 'provider')
  return first
}

function provenAt(credential: Record<string, unknown>): number {
  const times = [
    typeof credential.auth_time === 'number' ? credential.auth_time * 1000 : NaN,
    typeof credential[MINTED_AT] === 'number' ? (credential[MINTED_AT] as number) : NaN,
  ].filter((t) => Number.isFinite(t) && t > 0)
  return times.length ? Math.min(...times) : 0
}

/** A verified credential's level and when it was proven. */
export function signInLevel(credential: Record<string, unknown>): SignIn {
  const firebase = (credential.firebase ?? {}) as { sign_in_provider?: unknown; sign_in_second_factor?: unknown }
  const level = withSecondFactor(firstFactor(credential, firebase.sign_in_provider), firebase.sign_in_second_factor)
  return level === 'none' ? NO_SIGN_IN : { level, at: provenAt(credential) }
}
