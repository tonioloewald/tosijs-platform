/**
 * Who is calling: a bearer credential → the principal's authority.
 *
 * The decision `getUserRoles` made inline in `utilities.ts`, moved into the
 * portable kernel (SOVEREIGN-PLAN.md Phase 1, epic #2863). It reads `role` and
 * `token` documents through the store port and verifies sign-in tokens through
 * an injected function, so the same code serves a Firebase host (Firebase ID
 * tokens, Firestore), a single box (Google ID tokens, SQLite) and a realtime
 * node beside either. It is also, for the first time, testable without an
 * emulator — the assertions about it used to be regexes over `utilities.ts`.
 *
 * Every rule below was a fixed defect; the comments say which.
 */

import type { Store, StoredDoc } from './store'
import { anonymousUser, type UserRoles } from './roles'
import {
  credentialName,
  isInvitation,
  joinRoleDocs,
  lookupEmail,
  MAX_ROLE_DOCS,
  type RoleRecord,
} from './join-roles'
import { NO_SIGN_IN, atLeast, atMost, signInLevel, type SignIn } from '../auth/sign-in-level'
import { FLOORS, mayUse, type Requirements } from '../auth/requirements'
import { acceptInvitations, authoriseOnlySignIn, personOf, signInOnRecord } from '../persons'
import {
  TOKEN_PREFIX,
  hashToken,
  tokenAuthority,
  type TokenRecord,
} from '../auth/token'

/** A verified sign-in credential: what an identity provider vouches for. */
export interface Credential {
  uid: string
  email?: string
  email_verified?: boolean
  name?: unknown
  [claim: string]: unknown
}

export interface PrincipalDeps {
  /**
   * Reads `role`, `token` and the caller's sign-in record (its person). The
   * one write is accepting an invitation, once per document (`rolesFor`).
   * Pass the same object on every call: the person cache is kept per store
   * (persons.ts).
   */
  store: Pick<Store, 'query' | 'get' | 'transaction'>
  /**
   * Verify a sign-in token. `null` for anything that is not a valid, unrevoked
   * credential — including a transient provider outage: an unverifiable token
   * is anonymous, never trusted by default.
   */
  verify: (idToken: string) => Promise<Credential | null>
  log: { warn: (message: string) => void; error: (message: string) => void }
  /**
   * Called after a signed-in principal resolves with roles. Firebase uses it to
   * sync roles to custom claims for `storage.rules`; other hosts pass nothing.
   */
  onResolved?: (uid: string, roles: string[]) => Promise<void>
  /** What each role needs of a sign-in on this host (D34, #5037); the platform's floors when absent. */
  requirements?: Requirements
  now?: () => number
}

type Row<T> = T & { _id: string; _collection: string }

/**
 * Query a collection the way `getRecords` did: newest first, bounded, with
 * soft-deleted documents dropped AFTER the bound (as before, so a host's
 * behaviour does not change with the port).
 */
async function rows<T>(
  store: Pick<Store, 'query'>,
  collection: string,
  where: { equals?: { field: string; value: unknown }; arrayContains?: { field: string; value: unknown } },
  limit: number
): Promise<Array<Row<T>>> {
  const found: StoredDoc[] = await store.query(collection, {
    ...where,
    orderBy: '_created desc',
    limit,
  })
  return found.filter((d) => d.data._deleted !== true).map((d) => asRow<T>(d, collection))
}

const asRow = <T>(doc: StoredDoc, collection: string): Row<T> => ({
  ...(doc.data as T),
  _id: doc.path.split('/').pop() as string,
  _collection: collection,
})

/**
 * Role documents naming this email as a contact: an equality match on the
 * whole `{type, value}` object, which needs a store that compares objects by
 * content (Firestore does; `MemoryStore` was fixed to, 2026-10-22).
 */
const rolesNaming = (store: Pick<Store, 'query'>, email: string) =>
  rows<RoleRecord>(
    store,
    'role',
    { arrayContains: { field: 'contacts', value: { type: 'email', value: email } } },
    MAX_ROLE_DOCS
  )

/** Every role document naming this person (D34, #5032): the grants, read live. */
const rolesOfPerson = (store: Pick<Store, 'query'>, person: string): Promise<Array<Row<RoleRecord>>> =>
  rows<RoleRecord>(store, 'role', { arrayContains: { field: 'persons', value: person } }, MAX_ROLE_DOCS)

/**
 * What a sign-in's person holds right now, for the paths that act for a
 * person who isn't the caller (a token's owner, an approver). By person only:
 * an address accepts an invitation when its holder signs in, never here.
 */
export async function rolesOfSignIn(store: Pick<Store, 'query' | 'get'>, uid: string): Promise<{ person: string | null; held: UserRoles }> {
  const person = await personOf(store, uid)
  return { person, held: joinRoleDocs(person ? await rolesOfPerson(store, person) : []) }
}

/** Open invitations to this address, as found (`acceptInvitations` checks each again). */
async function invitationsTo(store: Pick<Store, 'query'>, email: string): Promise<Array<Row<RoleRecord>>> {
  const lower = email.toLowerCase()
  const found = await rolesNaming(store, lower)
  // Stored contacts predating any normalisation may carry the original case.
  const named = found.length || lower === email ? found : await rolesNaming(store, email)
  return named.filter(isInvitation)
}

/**
 * The role documents that name this sign-in's person, after accepting
 * any invitation to the address it has proven (D34, #5032).
 *
 * Roles belong to persons, so a role document that names one grants through
 * nothing else: an address it was offered to is spent. An invitation is
 * accepted on the first request that proves its address, which is the only
 * thing here that writes, and it writes once: the document then says it was
 * accepted, so a person removed from it stays removed. (The email path used to
 * append the uid to the document on EVERY read, which silently undid a
 * revocation: #6, B1.)
 *
 * A failure to accept leaves the invitation open for the next request, and
 * this one without the role.
 */
async function rolesFor(
  deps: PrincipalDeps,
  uid: string,
  person: string | null,
  email: string | undefined
): Promise<{ person: string | null; docs: Array<Row<RoleRecord>> }> {
  const [docs, open] = await Promise.all([person ? rolesOfPerson(deps.store, person) : [], email ? invitationsTo(deps.store, email) : []])
  if (!open.length || !email) return { person, docs }
  try {
    const outcome = await acceptInvitations(deps.store, uid, email, open.map((d) => `role/${d._id}`))
    if (!outcome) {
      // No longer open: most likely accepted by this same sign-in's other
      // first request (a page makes several at once). Read again, so each of
      // them has the role.
      const now = await personOf(deps.store, uid)
      return { person: now, docs: now ? await rolesOfPerson(deps.store, now) : [] }
    }
    for (const { path } of outcome.accepted) deps.log.warn(`${path}: invitation accepted by sign-in ${uid}`)
    return { person: outcome.person, docs: [...docs, ...outcome.accepted.map((d) => asRow<RoleRecord>(d, 'role'))] }
  } catch (e) {
    deps.log.error(`could not accept an invitation for sign-in ${uid}: ${e instanceof Error ? e.message : typeof e}`)
    return { person, docs }
  }
}

/**
 * What of these role documents this sign-in may use (D34, #5037). A role it
 * may not is taken out. A document whose every role is taken out goes whole,
 * its attributes and its name with it, so the caller's answers are those of
 * the same person holding no role (D35). So does every document below `basic`:
 * a paired device carries its person's holdings and nothing of the host
 * (#5063).
 */
async function usable(
  deps: PrincipalDeps,
  uid: string,
  signIn: SignIn,
  authorised: boolean,
  held: Array<Row<RoleRecord>>
): Promise<{ docs: Array<Row<RoleRecord>>; withheld: boolean }> {
  if (!held.length) return { docs: held, withheld: false }
  if (!atLeast(signIn.level, 'basic')) return { docs: [], withheld: true }
  const requirements = deps.requirements ?? FLOORS
  const allowed = (role: string, asAuthorised: boolean) => mayUse(role, signIn, asAuthorised, requirements)
  const roles = held.flatMap((doc) => doc.roles ?? [])
  // Asked only when being authorised is all that is missing.
  const may = authorised || (roles.some((r) => allowed(r, true) && !allowed(r, false)) && (await authoriseOnlySignIn(deps.store, uid, deps.now?.())))
  const docs = held.flatMap((doc) => {
    if (!doc.roles?.length) return [doc]
    const left = doc.roles.filter((role) => allowed(role, may))
    return left.length ? [{ ...doc, roles: left }] : []
  })
  return { docs, withheld: roles.some((role) => !allowed(role, may)) }
}

/**
 * A capability token → what it can do RIGHT NOW (B2, #6). The principal's roles
 * are read live on every request, never trusted from mint time, so revoking a
 * human revokes every agent they authorised. Lookup is by hash (the secret is
 * never stored), and the roles are its owner's person's.
 */
async function rolesForToken(
  secret: string,
  deps: PrincipalDeps
): Promise<UserRoles> {
  const [record] = await rows<TokenRecord>(
    deps.store,
    'token',
    { equals: { field: 'hash', value: hashToken(secret) } },
    2
  )
  if (!record) {
    deps.log.warn('rejected an unknown capability token')
    return anonymousUser
  }

  const { person, held } = await rolesOfSignIn(deps.store, record.principalUid)

  const now = deps.now ?? Date.now
  const authority = tokenAuthority(record, held.roles, now())
  if (authority.status === 'refused') {
    // Specific in the log, anonymous on the wire.
    deps.log.warn(`token ${record._id} refused: ${authority.reason}`)
    return anonymousUser
  }

  return {
    ...held,
    // The token acts for its owner's person (#5031), when they have one.
    ...(person ? { person } : {}),
    // The token's OWNER authenticated, named as they name themselves (#28).
    principal: {
      uid: record.principalUid,
      ...(record.principalName ? { name: record.principalName } : {}),
    },
    // ATTENUATED. Never the principal's roles: that would hand the agent the
    // human's full authority, which is what this design exists to prevent.
    roles: authority.roles,
    // A capability token is no sign-in: it records none of the person's
    // (#5030). What a token minted from a weak sign-in may carry is #5037's.
    signIn: NO_SIGN_IN,
    token: {
      id: authority.tokenId,
      label: authority.label,
      methods: authority.methods,
      ...(authority.collections ? { collections: authority.collections } : {}),
    },
  }
}

/**
 * The caller's authority, from an `Authorization` header value.
 *
 * A capability token is self-identifying by prefix, so the two credential kinds
 * are never told apart by trying one and falling back. No header, or no
 * `Bearer`, costs nothing: public and SSR traffic never reaches `verify`.
 */
export async function resolvePrincipal(
  authorization: string | undefined,
  deps: PrincipalDeps
): Promise<UserRoles> {
  const bearer = authorization?.split('Bearer ')[1]
  if (!bearer) return anonymousUser
  if (bearer.startsWith(TOKEN_PREFIX)) return rolesForToken(bearer, deps)

  const credential = await deps.verify(bearer)
  if (!credential) return anonymousUser

  // How strongly it signed in, from the same verified credential (D34, #5030),
  // and never more than what we know of how it came to be: a sign-in a pairing
  // made stays paired, whatever was added to it since (persons.ts).
  const record = await signInOnRecord(deps.store, credential.uid)
  const claimed = signInLevel(credential)
  const signIn = record?.paired ? atMost(claimed, 'paired') : claimed
  // Only a VERIFIED email may accept an invitation (M1): with email sign-in
  // enabled anyone can create an account under any address. And only a sign-in
  // that proves something itself, which a paired one or a stranger's doesn't.
  const email = atLeast(signIn.level, 'basic') ? lookupEmail(credential) : undefined
  const { person, docs: held } = await rolesFor(deps, credential.uid, record?.person ?? null, email)
  const { docs, withheld } = await usable(deps, credential.uid, signIn, record?.authorised ?? false, held)
  if (docs.length >= MAX_ROLE_DOCS) {
    deps.log.error(
      `role lookup for ${credential.uid} hit the ${MAX_ROLE_DOCS}-document bound — ` +
        `authority may be incomplete`
    )
  }
  const userRole = joinRoleDocs(docs, (m) => deps.log.warn(m))

  // Who AUTHENTICATED, from the verified credential — never whoever a role
  // document names first, which on a shared one is someone else (#28). Never
  // the email (0.2.1 review, B2).
  const name = credentialName(credential)
  const principal = { uid: credential.uid, ...(name ? { name } : {}) }
  // Its person, when it has one (D34, #5031).
  const found = person ? { person } : {}

  // No role document: no roles, so only `public` grants apply, exactly as for
  // anonymous. But still WHO they are, so a public rule can say "your own
  // rows" (#4449: `{field: 'owner', op: 'eq', principal: 'uid'}`). Until then
  // a signed-in caller without a role document was the shared anonymous
  // identity, and an app whose accounts never get one (a podcast player's
  // library) had no way to keep each account's rows to itself.
  if (userRole === anonymousUser) return { ...anonymousUser, principal, signIn, ...found }

  // Only what they hold, never what this request may use: the claim is the
  // account's, so a weak session would take it from a strong one.
  if (userRole.roles?.length > 0 && !withheld) {
    await deps.onResolved?.(credential.uid, userRole.roles)
  }

  return { ...userRole, principal, signIn, ...found }
}
