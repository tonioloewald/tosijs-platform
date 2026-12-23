/**
 * This host's sign-in requirements (auth/requirements.ts), read from its
 * environment, and the one refusal of a platform act they stop.
 */
import type { Response } from 'express'
import { actNeeds, requirementsFrom, type Act, type Requirements } from './auth/requirements'
import { signInOf, type UserRoles } from './collections/roles'
import { fail } from './errors'
import { log } from './log'

const SETTINGS = ['ROLE_LEVELS', 'STRONG_ROLES', 'WEAK_ROLES', 'ACT_LEVELS'] as const
let read: { from: string; requirements: Requirements } | null = null

/** What this host requires. Read once, and again only if the settings change (tests). */
export function hostRequirements(): Requirements {
  const from = JSON.stringify(SETTINGS.map((name) => process.env[name] ?? ''))
  if (read?.from !== from) {
    read = { from, requirements: requirementsFrom(process.env) }
    for (const problem of read.requirements.problems) log.error(`requirements: ${problem}`)
  }
  return read.requirements
}

const WHAT: Record<Act, string> = {
  'assign-roles': 'changing who holds a role',
  'approve-install': 'installing on this host',
  'change-sign-ins': 'changing how you sign in',
  'authorise-sign-in': 'choosing which sign-ins are authorised',
}

/**
 * Refuse `act` when this caller's sign-in isn't enough for it, and say what is.
 * Call it only once the caller's own roles are known to reach the act: before
 * that, naming a stronger sign-in would tell a stranger what one is good for
 * (D35). True when it answered.
 */
export function refusedAct(res: Response, act: Act, caller: UserRoles): boolean {
  const signIn = signInOf(caller)
  const requires = actNeeds(act, signIn, Date.now(), hostRequirements())
  if (!requires) return false
  const stale = requires.fresh && !actNeeds(act, { ...signIn, at: Date.now() }, Date.now(), hostRequirements())
  fail(
    res,
    403,
    'forbidden',
    stale
      ? `${WHAT[act]} needs a sign-in from the last few minutes: sign in again, then try`
      : `${WHAT[act]} needs a stronger sign-in (${requires.level})`,
    { requires }
  )
  return true
}
