/**
 * D35's trusted caller: the one check that decides how much an error says.
 *
 * The owner, 2026-12-10: "it's fine to give information to a trusted user who
 * is signed in. The problem was always telling random people stuff about our
 * internals and security." Trusted takes both:
 *
 * - **a role on the host.** A strong sign-in proves who someone is, not that
 *   the host trusts them;
 * - **a sign-in at D34's `two-factor` or `passkey`** ("2FA or better"). A text
 *   message as the second factor isn't enough, and nor is a Google sign-in
 *   alone.
 *
 * A trusted caller's error may say which rule refused, which role the request
 * needs, what the host's configuration lacks and what failed inside. Everyone
 * else gets the endpoint's ordinary answer, and the detail goes to the log.
 *
 * It decides only what an error says, never what a role may do: nothing that
 * grants or refuses a request may call it.
 *
 * It replaces `hasPrivilegedRole`, which let an admin, developer or owner see
 * the real 403 however they had signed in, so a client holding one of their
 * sessions learnt the account was privileged (#5069).
 */
import { ROLES, signInOf, type UserRoles } from './roles.js'
import { atLeast } from '../auth/sign-in-level.js'

export function isTrusted(caller: UserRoles): boolean {
  return holdsARole(caller) && !caller.token && signedInStrongly(caller)
}

const holdsARole = (caller: UserRoles): boolean =>
  caller.roles.some((role) => role !== ROLES.public)

/**
 * Whether the request signed in at `two-factor` or `passkey` (#5030 works the
 * level out from the credential; sign-in-level.ts). A capability token is no
 * sign-in (its principal carries `none`), and `isTrusted` refuses one outright
 * as well, so an agent is never trusted.
 */
const signedInStrongly = (caller: UserRoles): boolean => atLeast(signInOf(caller).level, 'two-factor')
