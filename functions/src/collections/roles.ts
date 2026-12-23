import { NO_SIGN_IN, type SignIn } from '../auth/sign-in-level.js'

/** Who holds which role. Writing it is assigning roles, which needs a sign-in of its own (auth/requirements.ts). */
export const ROLE_COLLECTION = 'role'

export const ROLES = {
  owner: 'owner',
  /**
   * May INSTALL libraries. Added 2026-09-18 for tosijs-platform#5.
   *
   * On a different axis from the others, which grade authority over DOCUMENTS.
   * `configurator` has no inherent document rights at all — it is authority over
   * what the system *is*: which collections exist, what their schemas say, who
   * may touch them.
   *
   * Deliberately separate from `owner` rather than folded into it. `owner` is
   * the in-system reflection of datastore ownership (D3) and can already do
   * anything; making install a distinct role means a host can delegate "may
   * install libraries" WITHOUT handing over the data, and means an install shows
   * up in the ledger as its own act rather than as generic owner activity.
   *
   * It is minted by the claim ceremony (proof of substrate ownership) or granted
   * by an `owner` through `role` — which is owner-only (D4), so a configurator
   * cannot appoint another configurator.
   */
  configurator: 'configurator',
  developer: 'developer',
  admin: 'admin',
  editor: 'editor',
  author: 'author',
  public: 'public',
} as const

export type RoleName = (typeof ROLES)[keyof typeof ROLES]

// Legacy alias for backwards compatibility
export type Role = keyof typeof ROLES

export interface UserContact {
  type: 'email' | 'phone' | 'address'
  value: string
}

/**
 * The caveats of the token a request arrived on, if it arrived on one.
 *
 * Carried on `UserRoles` so the restriction reaches the ONE place that already
 * decides authorization (`getMethodAccess`). The alternative — checking it in
 * each endpoint — is a list that has to stay complete forever, and the failure
 * mode of forgetting one is a token reaching somewhere it was scoped out of.
 */
export interface TokenContext {
  id: string
  /** Agent context: machine x repo. This is the provenance (#6). */
  label: string
  methods: readonly string[]
  /** Absent means every collection. */
  collections?: string[]
}

export interface UserRoles {
  _id?: string
  _collection?: string
  name: string
  contacts: UserContact[]
  roles: RoleName[]
  /**
   * The persons on the role document(s) that granted authority (D34, #5032).
   * Set by role resolution; `person`, below, is who this request acts as.
   */
  persons?: string[]
  /** Present only when the caller authenticated with a capability token. */
  token?: TokenContext
  /**
   * WHO AUTHENTICATED — the credential's own identity, not the role
   * document's.
   *
   * A role document may name several persons, so nothing on it says who is
   * calling: reading its first holder stamped writes as someone else (#28,
   * found by tosijs-virta: every board write read as the host's service
   * principal). Provenance uses this; `_by.role` still records which document
   * granted the authority, so both facts are kept.
   *
   * Set by the host's role resolution from the verified credential. A kernel
   * consumer that sets none makes writes attributed to no sign-in.
   */
  principal?: { uid: string; name?: string }
  /**
   * How strongly this request signed in, and when (D34, #5030): set by role
   * resolution from the verified credential. Absent means no sign-in
   * (`signInOf` reads it as `none`). Role resolution has already withheld the
   * roles it is too weak for (#5037); the platform's acts (requirements.ts) and
   * D35's trusted caller read it.
   */
  signIn?: SignIn
  /**
   * The person this request acts as (D34, #5031): found from the sign-in by
   * role resolution, absent until the person holds something. A write that
   * needs one makes it first (persons.ts `withPerson`). A capability token
   * carries its owner's.
   */
  person?: string
  /**
   * Principal attributes (#4868): each name's values, joined from the role
   * documents that granted authority (join-roles.ts). A capability token
   * inherits its owner's. Rules compare a row field to them with
   * `principal: 'attr.<name>'`.
   */
  attributes?: Record<string, string[]>
}

/** The request's sign-in, `none` when it has none (anonymous, or a kernel consumer that sets none). */
export const signInOf = (caller: Pick<UserRoles, 'signIn'> | null | undefined): SignIn => caller?.signIn ?? NO_SIGN_IN

export const anonymousUser: UserRoles = Object.freeze({
  name: 'unknown',
  contacts: [],
  roles: [],
})

/**
 * The identity a write is attributed to — ONE rule for every path that
 * attributes (provenance, a manifest's `derive: principal`, /token), so none
 * can drift back to the role document's first uid (#28; 0.2.1 review, B1).
 *
 * `uid`: who AUTHENTICATED, or nothing when the host supplied nobody.
 *
 * `name` (owner's decision, 2026-09-26, "curated when owned"):
 *   - the caller's person is the role document's SOLE holder → the document's
 *     name, which an operator curated (the credential's name only if it has
 *     none);
 *   - a shared document → the credential's display name, or nothing.
 *     Never the document's name: it names someone else (#28's visible
 *     symptom). A display name is self-asserted, so spoofing is confined to
 *     the case where no curated name exists for this person;
 *   - no principal (a kernel consumer) → the document's name, as before.
 * Never an email address, nor a contact value: `_by` is published with
 * public documents. Enforced here, for every candidate.
 */
export function principalIdentity(userRoles: UserRoles | null | undefined): {
  uid?: string
  name?: string
} {
  if (!userRoles) return {}
  // Enforced HERE, where `_by` is produced, not only where names are
  // written: a name that is an email address, or equals one of the
  // principal's contacts, is never published (0.2.1 re-review). /claim named
  // every host's first owner's role document after their email, so "curated
  // when owned" published it — and role documents and tokens already stored
  // on live hosts carry such names. Filtering at read covers them all
  // without a migration.
  const contacts = new Set(
    (userRoles.contacts ?? []).map((c) => String((c as { value?: unknown }).value ?? '').toLowerCase())
  )
  const publishable = (n: string | undefined): string | undefined =>
    n && n !== 'unknown' && !n.includes('@') && !contacts.has(n.toLowerCase())
      ? n
      : undefined
  const docName = publishable(userRoles.name)
  const principal = userRoles.principal
  if (!principal) return docName ? { name: docName } : {}
  const credential = publishable(principal.name)
  const { person, persons } = userRoles
  const soleHolder = person !== undefined && persons?.length === 1 && persons[0] === person
  const name = soleHolder ? (docName ?? credential) : credential
  return { uid: principal.uid, ...(name ? { name } : {}) }
}
