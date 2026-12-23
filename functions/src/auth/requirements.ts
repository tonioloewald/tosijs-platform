/**
 * How strongly someone must have signed in to use a role, or to do one of the
 * platform's own acts (D34, #5037). The owner: "I might not be allowed to
 * assign new privileges if I sign in via phone sms loop but only full 2FA
 * passkey", and "if your authentication strength is weak it won't include
 * roles that require strong authentication".
 *
 * **A role** needs two things of the sign-in using it:
 *
 * - a **level** (sign-in-level.ts). Owner, configurator and developer can
 *   change rules, roles or the code a host serves, so they need `provider`: an
 *   emailed link alone never administers a host. Every other role needs
 *   `basic`, which a paired device isn't;
 * - unless the role is **weak**, a sign-in its person has **authorised** for
 *   authority (persons.ts). Author and editor are weak, so signing in by email
 *   link is still useful for writing. The rest are strong, admin included,
 *   since it reaches all the data: a forgotten throwaway address attached for
 *   listening, then taken over, must not reach the site.
 *
 * A role a request can't use is WITHHELD, not lost, and nothing in the answer
 * says so (D35): the caller is, to every rule and every answer, somebody who
 * doesn't hold it.
 *
 * **An act** is refused by name, since the request's own roles already reach
 * it: the refusal says what sign-in it needs (`requires`), never that one would
 * bring a role.
 *
 * ## A host may ask for more, never for less
 *
 * In `functions/.env.<alias>`, comma-separated:
 *
 *   ROLE_LEVELS=owner:two-factor,editor:provider    raise a role's level
 *   STRONG_ROLES=author,editor                      only from an authorised sign-in
 *   WEAK_ROLES=admin                                from any: admin alone may be loosened
 *   ACT_LEVELS=assign-roles:passkey                 raise an act's level
 *
 * An entry that would lower a floor, or that names nothing we know, is ignored
 * and reported (`problems`), and the floor holds.
 */
import { SIGN_IN_LEVELS, atLeast, type SignIn, type SignInLevel } from './sign-in-level'

export interface RoleRequirement {
  level: SignInLevel
  /** May a sign-in its person hasn't authorised for authority use it? */
  weak: boolean
}

export const ROLE_FLOORS: Readonly<Record<string, RoleRequirement>> = {
  public: { level: 'none', weak: true },
  author: { level: 'basic', weak: true },
  editor: { level: 'basic', weak: true },
  admin: { level: 'basic', weak: false },
  developer: { level: 'provider', weak: false },
  configurator: { level: 'provider', weak: false },
  owner: { level: 'provider', weak: false },
}
/** A role we don't know is strong until something says otherwise. */
const UNKNOWN_ROLE: RoleRequirement = { level: 'basic', weak: false }
/** The one role a host may open to any of a person's sign-ins. */
const MAY_BE_WEAK = 'admin'

export interface ActRequirement {
  level: SignInLevel
  /** Proven within the last `FRESH_MS`. */
  fresh: boolean
}

/**
 * The acts with a requirement of their own. D34 has assigning roles need a
 * passkey; until the platform has them (#5039) it is a provider sign-in, fresh,
 * and #5039 raises it here.
 */
export const ACT_FLOORS = {
  /** Any write to a role document. */
  'assign-roles': { level: 'provider', fresh: true },
  /** Adding or removing a way in, for someone who holds a role (#5035). */
  'change-sign-ins': { level: 'basic', fresh: true },
  /** Saying which of one's sign-ins may use one's strong roles (#5035). A passkey in time, as assigning roles (#5039). */
  'authorise-sign-in': { level: 'provider', fresh: true },
  /** Installing, upgrading or removing a library. */
  'approve-install': { level: 'provider', fresh: false },
} as const satisfies Record<string, ActRequirement>
export type Act = keyof typeof ACT_FLOORS

/** "Within the last few minutes" (D34). */
export const FRESH_MS = 5 * 60_000

export interface Requirements {
  role(name: string): RoleRequirement
  act(name: Act): ActRequirement
  /** Settings that were ignored, and why. */
  problems: string[]
}

const own = <T>(table: Readonly<Record<string, T>>, key: string): T | undefined =>
  Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined

/** What this host requires: the floors, raised by its settings. */
export function requirementsFrom(env: Record<string, string | undefined> = {}): Requirements {
  const problems: string[] = []
  const entries = (name: string) => (env[name] ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  const roles: Record<string, RoleRequirement> = Object.fromEntries(Object.entries(ROLE_FLOORS).map(([k, v]) => [k, { ...v }]))
  const acts: Record<string, ActRequirement> = Object.fromEntries(Object.entries(ACT_FLOORS).map(([k, v]) => [k, { ...v }]))

  const raise = (setting: string, table: Record<string, { level: SignInLevel }>, floors: Readonly<Record<string, { level: SignInLevel }>>) => {
    for (const entry of entries(setting)) {
      const [name, level, ...rest] = entry.split(':')
      if (!own(floors, name) || name === 'public' || rest.length || !(SIGN_IN_LEVELS as readonly string[]).includes(level)) {
        problems.push(`${setting}: "${entry}" is not a <name>:<level> this host knows`)
      } else if (!atLeast(level as SignInLevel, floors[name].level)) {
        problems.push(`${setting}: "${entry}" is below the platform's floor (${floors[name].level}), which holds`)
      } else table[name].level = level as SignInLevel
    }
  }
  raise('ROLE_LEVELS', roles, ROLE_FLOORS)
  raise('ACT_LEVELS', acts, ACT_FLOORS)
  for (const name of entries('WEAK_ROLES')) {
    if (name === MAY_BE_WEAK) roles[name].weak = true
    else if (!own(ROLE_FLOORS, name)?.weak) problems.push(`WEAK_ROLES: "${name}" can't be opened to every sign-in; only ${MAY_BE_WEAK} can`)
  }
  // Last, so asking for both is strict.
  for (const name of entries('STRONG_ROLES')) {
    if (own(ROLE_FLOORS, name) && name !== 'public') roles[name].weak = false
    else problems.push(`STRONG_ROLES: "${name}" is not a role this host knows`)
  }
  return { role: (name) => own(roles, name) ?? UNKNOWN_ROLE, act: (name) => acts[name], problems }
}

/** The platform's floors, with nothing raised. */
export const FLOORS: Requirements = requirementsFrom()

/** May this sign-in use `role`, authorised or not as `authorised` says? */
export const mayUse = (role: string, signIn: SignIn, authorised: boolean, { role: requirement }: Requirements = FLOORS): boolean => {
  const { level, weak } = requirement(role)
  return atLeast(signIn.level, level) && (weak || authorised)
}

/** What `act` needs that this sign-in lacks, or null when it may go ahead. */
export function actNeeds(act: Act, signIn: SignIn, now: number = Date.now(), { act: requirement }: Requirements = FLOORS): { level: SignInLevel; fresh?: true } | null {
  const { level, fresh } = requirement(act)
  const enough = atLeast(signIn.level, level) && (!fresh || (signIn.at > 0 && now - signIn.at <= FRESH_MS))
  return enough ? null : { level, ...(fresh ? { fresh: true as const } : {}) }
}
