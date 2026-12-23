/**
 * Joining role documents into one authority.
 *
 * Lives in `collections/` — the portable decision kernel — rather than in
 * `utilities.ts`, because "who is this principal" is the single most
 * consequential question the system answers and it should be answerable without
 * Firebase, a network, or an emulator.
 *
 * ## Roles are UNIONED
 *
 * The code this replaces fetched two role documents (`limit 2`) and used
 * `roles[0]`. A principal granted `author` in one document and `admin` in
 * another therefore got whichever `_created desc` happened to put first: a
 * nondeterministic answer to the one question that must not have one, and one
 * that changes silently when an unrelated document is edited.
 *
 * Union is also what the access lattice already says (D5): independently
 * granted authority JOINS. Two grants from an owner are two grants, not a
 * contest between them.
 */

import type { UserRoles } from './roles'
import { anonymousUser } from './roles'

/** A role document, as far as this decision is concerned. */
export interface RoleRecord {
  _id?: string
  name?: string
  roles?: string[]
  /** The persons who hold it (D34, #5032): person ids, never sign-ins. */
  persons?: string[]
  /** When its invitation was accepted. Set, its contacts grant nothing, whoever `persons` names since. */
  accepted?: string
  contacts?: Array<{ type: string; value: string }>
  /** Principal attributes (#4868): a few named values rules compare rows to. */
  attributes?: Record<string, unknown>
}

/** An attribute's name: what a rule's `principal: 'attr.<name>'` may name. */
export const ATTRIBUTE_NAME = /^[a-z][a-zA-Z0-9_]{0,31}$/
/** How many attributes one principal may hold, across every role document. */
export const MAX_ATTRIBUTES = 8

/**
 * The attributes of every document, joined as roles are: each name's values
 * UNIONED. A name that isn't one (`ATTRIBUTE_NAME`), a value that isn't a
 * string, and names past `MAX_ATTRIBUTES` are dropped, with a warning: the
 * schema bounds what an owner writes, and this bounds what a rule can read.
 */
function joinAttributes(docs: RoleRecord[], warn: (message: string) => void): Record<string, string[]> | undefined {
  const joined = new Map<string, Set<string>>()
  for (const doc of docs) {
    const attributes = doc.attributes
    if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) continue
    for (const [name, values] of Object.entries(attributes)) {
      if (!ATTRIBUTE_NAME.test(name)) {
        warn(`role document ${doc._id ?? '?'}: attribute "${name}" is not a name a rule can use; ignored`)
        continue
      }
      if (!joined.has(name) && joined.size >= MAX_ATTRIBUTES) {
        warn(`role document ${doc._id ?? '?'}: more than ${MAX_ATTRIBUTES} attributes; "${name}" ignored`)
        continue
      }
      const set = joined.get(name) ?? new Set<string>()
      for (const value of Array.isArray(values) ? values : []) if (typeof value === 'string') set.add(value)
      joined.set(name, set)
    }
  }
  if (!joined.size) return undefined
  return Object.fromEntries([...joined].map(([name, values]) => [name, [...values]]))
}

/**
 * How many role documents one principal may accumulate authority through.
 *
 * A BOUND, not a page size: every matching document is joined, so this caps how
 * much authority one principal can collect rather than truncating a list
 * somebody is paging through. Hitting it means a misconfiguration — or an
 * attempt to assemble authority out of many small grants — and is worth seeing.
 */
export const MAX_ROLE_DOCS = 10

export function joinRoleDocs(
  docs: RoleRecord[],
  warn: (message: string) => void = () => undefined
): UserRoles {
  if (!docs.length) return anonymousUser
  if (docs.length > 1) {
    warn(
      `principal matches ${docs.length} role documents ` +
        `(${docs.map((d) => d._id ?? '?').join(', ')}); joining them`
    )
  }
  const roles = new Set<string>()
  const persons = new Set<string>()
  const contacts: UserRoles['contacts'] = []
  const seenContacts = new Set<string>()
  for (const doc of docs) {
    for (const role of doc.roles ?? []) roles.add(role)
    for (const id of doc.persons ?? []) persons.add(id)
    for (const contact of doc.contacts ?? []) {
      // Deduped: the same email listed on two documents is one contact, and a
      // caller counting contacts should not see the join.
      const key = `${contact.type}\u0000${contact.value}`
      if (seenContacts.has(key)) continue
      seenContacts.add(key)
      contacts.push({
        type: contact.type as 'email' | 'phone' | 'address',
        value: contact.value,
      })
    }
  }
  const attributes = joinAttributes(docs, warn)
  return {
    _id: docs[0]._id,
    name: docs[0].name || 'unknown',
    contacts,
    roles: [...roles] as UserRoles['roles'],
    persons: [...persons],
    ...(attributes ? { attributes } : {}),
  }
}

/**
 * Is this role document an open invitation (D34, #5032): one that names an
 * address and, so far, nobody? The first sign-in that proves the address binds
 * it to its person, and from then on the role goes with the person: the
 * address alone grants nothing.
 *
 * Not an invitation:
 * - one that names a person, or has been `accepted`. Emptying `persons` on an
 *   accepted document therefore revokes it, and the address can't take it
 *   back on the next request (#6, B1, the defect this replaces);
 * - one that grants nothing (no role, no attribute): there is nothing to accept;
 * - one that still lists sign-ins (`userIds`, before 0.9.0): somebody already
 *   holds it, and the migration (#5036) says who.
 */
export function isInvitation(doc: RoleRecord): boolean {
  if (doc.persons?.length || doc.accepted) return false
  if ((doc as { userIds?: unknown[] }).userIds?.length) return false
  return Boolean(doc.roles?.length || Object.keys(doc.attributes ?? {}).length)
}

/** Does this document name the email address as a contact, whatever its case? */
export const namesEmail = (doc: RoleRecord, email: string): boolean =>
  (doc.contacts ?? []).some((c) => c?.type === 'email' && String(c.value).toLowerCase() === email.toLowerCase())

/**
 * The email a principal may accept an invitation by, or nothing.
 *
 * A role document can invite somebody by `contacts` email — that is how a
 * role is pre-assigned to somebody who has not signed in yet. So the email in
 * the ID token is AUTHORITY, and it is only authority if Auth has verified it.
 * With email/password sign-in enabled (every provisioned host, #17) and a
 * public API key, anyone can create an account under any address; unverified,
 * it would inherit whatever roles were waiting for the real owner of that
 * address. `=== true`, not truthiness: absent means unverified.
 */
export function lookupEmail(principal: {
  email?: string
  email_verified?: boolean
}): string | undefined {
  return principal.email_verified === true ? principal.email : undefined
}

/**
 * The display name a credential carries — the name provenance records for
 * WHO authenticated (#28). Pure, so every path that stamps or stores it
 * (role resolution, /token mint, /authorize approval) picks the same one.
 */
export function credentialName(credential: {
  name?: unknown
  [claim: string]: unknown
}): string | undefined {
  // NEVER the email address (0.2.1 review, B2): `_by` is published with
  // publicly readable documents (a post), so an email fallback published
  // every writer's address. No display name → no credential name, and
  // attribution falls back to the role document's operator-curated name.
  if (typeof credential.name === 'string' && credential.name.trim()) {
    return credential.name.trim()
  }
  return undefined
}
