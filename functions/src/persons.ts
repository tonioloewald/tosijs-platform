/**
 * Persons and their sign-ins (D34, board #5031).
 *
 * A person is the platform's record that some sign-ins and some holdings go
 * together, under an id the platform makes, never a sign-in's. It holds no
 * name, address or other personal detail: an id, its sign-ins and when it was
 * made. Whatever identifies someone stays in their sign-ins and apps' records.
 *
 * - `system:person/<id>`: `{ signIns: [uid…], _created }`;
 * - `system:sign-in/<uid>`: `{ person, _created }`, how a request finds its
 *   person. One a pairing made also says so, and who approved it:
 *   `{ by: 'pairing', approvedBy: <uid> }` (#5063). That is for good: such a
 *   sign-in is never stronger than `paired`, whatever its token says
 *   (`signInOnRecord`). `authorised` says when its person made it one that may
 *   use their strong roles (auth/requirements.ts; #5037).
 *
 * Neither has a collection config, so `/doc`, `/docs` and every other door
 * refuse them (deny by default); only the platform's own code here writes them.
 *
 * **Made when a person first holds something:** a write to a collection whose
 * manifest stamps or compares the caller's person (`derive: principal` with
 * `field: 'person'`, or a rule with `principal: 'person'`) makes one first
 * (`withPerson`). One transaction reads the sign-in and writes both records,
 * so two first writes that race make one person. A sign-in that proves nothing
 * (Firebase's anonymous sign-in, a custom token another program minted, a
 * guest) is not a way into a person, and gets none.
 *
 * An invitation to a role is a holding too: the first sign-in that proves the
 * address a role document invites accepts it (`acceptInvitations`, #5032), and
 * the document names its person from then on. So is claiming a host
 * (install/claim-ceremony.ts).
 *
 * **Found on every request** (`personOf`), through a per-instance cache of the
 * people found, 10 s, as session ends are. Only a found person is cached, so a
 * person made on another instance is seen on the next request here.
 *
 * **A sign-in deleted outside the platform** (Identity Toolkit's
 * `accounts:delete`) leaves its record pointing at a user that is gone. Nothing
 * here trusts the record to mean the user exists: verification does that.
 */
import { randomBytes } from 'crypto'
import type { Store, Tx, StoredDoc } from './collections/store'
import { isInvitation, namesEmail, type RoleRecord } from './collections/join-roles'
import { signInOf, type UserRoles } from './collections/roles'
import { atLeast } from './auth/sign-in-level'
import { SESSIONS_ENDED_COLLECTION } from './sessions-ended'
import { dataStore, onDataStoreChange } from './datastore'

export const PERSON_COLLECTION = 'system:person'
export const SIGN_IN_COLLECTION = 'system:sign-in'

export interface PersonRecord {
  signIns: string[]
  _created: string
}

export interface SignInRecord {
  person: string
  _created: string
  /** How it was added, when it isn't how the person began; and by which of their sign-ins. */
  by?: 'pairing' | 'link'
  approvedBy?: string
  /** A paired device's, as its approver was shown it ("Safari on macOS"). */
  device?: string
  authorised?: string | null
}

/** What the platform knows of a sign-in: whose it is, whether a pairing made it, and whether it may use strong roles. */
export interface OnRecord {
  person: string
  paired: boolean
  authorised: boolean
}

const CACHE_MS = 10_000
const CACHE_MAX = 10_000
type Found = Map<string, OnRecord & { until: number }>
// One cache per store, so a test's fresh store never sees another's persons.
// Pass the same store object every time (the host's `dataStore`), or nothing
// is ever found in it.
const caches = new WeakMap<object, Found>()
// The host's `dataStore` forwards to whichever store is installed, so its
// cache describes the old store once another replaces it (tests start host
// after host in one process).
onDataStoreChange(() => caches.delete(dataStore))

function cacheOf(store: object): Found {
  let found = caches.get(store)
  if (!found) caches.set(store, (found = new Map()))
  return found
}

function remember(store: object, uid: string, record: OnRecord, now: number): void {
  const found = cacheOf(store)
  if (found.size >= CACHE_MAX) found.clear()
  found.set(uid, { ...record, until: now + CACHE_MS })
}

/** A fresh person id: 120 random bits, URL-safe. */
export const newPersonId = (): string => randomBytes(15).toString('base64url')

/** A pairing's sign-in is never authorised, whatever its record says. */
const standing = (data: Record<string, unknown>): Omit<OnRecord, 'person'> => {
  const paired = data.by === 'pairing'
  return { paired, authorised: !paired && typeof data.authorised === 'string' && data.authorised !== '' }
}

const recordOn = (doc: { exists: boolean; data: Record<string, unknown> }): OnRecord | null => {
  const person = doc.exists ? doc.data.person : undefined
  return typeof person === 'string' && person !== '' ? { person, ...standing(doc.data) } : null
}

/**
 * What is on record about this sign-in, or null when it has no person yet:
 * whose it is, and whether a pairing made it.
 *
 * `paired` matters because a token can't be trusted to say so. Firebase lets
 * any session add an address or a password to its own user, with the public web
 * key and nothing of ours in between, and that user's next token is an
 * ordinary email sign-in's. A phished pairing could make itself strong enough
 * for the owner's roles that way, and an app changing an address does the same
 * innocently.
 */
export async function signInOnRecord(store: Pick<Store, 'get'>, uid: string, now = Date.now()): Promise<OnRecord | null> {
  const hit = cacheOf(store).get(uid)
  if (hit && hit.until > now) return { person: hit.person, paired: hit.paired, authorised: hit.authorised }
  const record = recordOn(await store.get(`${SIGN_IN_COLLECTION}/${uid}`))
  if (record) remember(store, uid, record, now)
  else cacheOf(store).delete(uid)
  return record
}

/** This sign-in's person, or null when it has none yet. */
export const personOf = async (store: Pick<Store, 'get'>, uid: string, now = Date.now()): Promise<string | null> =>
  (await signInOnRecord(store, uid, now))?.person ?? null

/** This sign-in's person, read inside a transaction (never from the cache), or null. */
export const personIn = async (tx: Pick<Tx, 'get'>, uid: string): Promise<string | null> => (await recordIn(tx, uid))?.person ?? null

/** `signInOnRecord`, read inside a transaction. */
export const recordIn = async (tx: Pick<Tx, 'get'>, uid: string): Promise<OnRecord | null> =>
  recordOn(await tx.get(`${SIGN_IN_COLLECTION}/${uid}`))

/**
 * Write a new person whose one sign-in is `uid`, inside a transaction whose
 * body has read (`personIn`) that it has none. After every read: a
 * transaction's reads come first.
 */
export function makePerson(tx: Pick<Tx, 'set'>, uid: string, id: string, at: string, more: { authorised?: string } = {}): void {
  tx.set(`${PERSON_COLLECTION}/${id}`, { signIns: [uid], _created: at })
  tx.set(`${SIGN_IN_COLLECTION}/${uid}`, { person: id, _created: at, ...more })
}

/**
 * This sign-in's person, made if it has none. One transaction: two first
 * writes that race both read "none", one commits, and the other re-runs (or,
 * on a store that runs transactions one at a time, runs after) and finds it.
 */
export async function ensurePerson(
  store: Pick<Store, 'transaction'>,
  uid: string,
  { now = () => new Date(), newId = newPersonId }: { now?: () => Date; newId?: () => string } = {}
): Promise<string> {
  const record = await store.transaction(async (tx) => {
    const existing = await recordIn(tx, uid)
    if (existing) return existing
    // Made inside the body: a transaction that re-runs makes a new id and
    // discards the old one's writes.
    const id = newId()
    makePerson(tx, uid, id, now().toJSON())
    return { person: id, paired: false, authorised: false }
  })
  remember(store, uid, record, Date.now())
  return record.person
}

/**
 * Accept the invitations at `paths` (role documents naming `email`, which this
 * sign-in has proven) for the sign-in's person, made if it has none (D34,
 * #5032). Each document then names the person and says when it was accepted.
 *
 * One transaction, which reads each document again: one accepted, removed or
 * re-addressed since it was found is left alone, so two sign-ins that prove
 * one address at once can't both have it. Returns the person and the
 * documents accepted; no person is made when there are none.
 */
export async function acceptInvitations(
  store: Pick<Store, 'transaction'>,
  uid: string,
  email: string,
  paths: string[],
  { now = () => new Date(), newId = newPersonId }: { now?: () => Date; newId?: () => string } = {}
): Promise<{ person: string; accepted: StoredDoc[] } | null> {
  const outcome = await store.transaction(async (tx) => {
    const record = await recordIn(tx, uid)
    // An address given to a paired sign-in proves nothing about its person.
    if (record?.paired) return null
    const held = record?.person
    const open: StoredDoc[] = []
    for (const path of paths) {
      const doc = await tx.get(path)
      const role = doc.data as RoleRecord & { _deleted?: unknown }
      if (doc.exists && role._deleted !== true && isInvitation(role) && namesEmail(role, email)) open.push(doc)
    }
    if (!open.length) return null
    const at = now().toJSON()
    const person = held ?? newId()
    if (!held) makePerson(tx, uid, person, at)
    const accepted = open.map((doc) => ({ ...doc, data: { ...doc.data, persons: [person], accepted: at } }))
    for (const { path } of accepted) tx.set(path, { persons: [person], accepted: at, _modified: at }, { merge: true })
    return { person, accepted }
  })
  // Read again next time: accepting may have made the person.
  if (outcome) cacheOf(store).delete(uid)
  return outcome
}

/**
 * The caller with their person, made now if they have none, for a write that
 * needs one. A caller who can't have one comes back as it was, and a rule or
 * derive about `person` then finds nothing: an anonymous caller, and a sign-in
 * that proves nothing. A capability token acts for its owner, who signed in to
 * mint it, so it gets its owner's person.
 */
export async function withPerson(store: Pick<Store, 'transaction'>, caller: UserRoles): Promise<UserRoles> {
  if (caller.person) return caller
  const uid = caller.principal?.uid
  if (!uid) return caller
  if (!caller.token && !atLeast(signInOf(caller).level, 'paired')) return caller
  return { ...caller, person: await ensurePerson(store, uid) }
}

/** Sign-ins that asked to be authorised and weren't, so each isn't asked about on every request. */
const declined = new WeakMap<object, Map<string, number>>()

/**
 * The first time a person needs a strong role, the sign-in they use is
 * authorised for it, if it is the only one they have (D34: "the first time,
 * the strongest sign-in the person has"). True when `uid` is authorised, now or
 * already.
 *
 * With one way in there is nothing to choose between: it is how they came by
 * the role, by a claim, an invitation or the owner naming them. With more than
 * one, choosing is theirs to do from a sign-in already authorised, and until
 * then none of the others may use a strong role. Paired devices don't count as
 * a way in here, and can't be authorised.
 */
export async function authoriseOnlySignIn(store: Pick<Store, 'transaction'>, uid: string, now = Date.now()): Promise<boolean> {
  const refused = declined.get(store) ?? new Map<string, number>()
  declined.set(store, refused)
  if ((refused.get(uid) ?? 0) > now) return false
  const authorised = await store.transaction(async (tx) => {
    const mine = await tx.get(`${SIGN_IN_COLLECTION}/${uid}`)
    const record = recordOn(mine)
    if (!record || record.paired) return false
    if (record.authorised) return true
    const others = signInsIn(await tx.get(`${PERSON_COLLECTION}/${record.person}`)).filter((s) => s !== uid)
    for (const other of others) {
      const theirs = await tx.get(`${SIGN_IN_COLLECTION}/${other}`)
      if (theirs.exists && !recordOn(theirs)?.paired) return false
    }
    tx.set(`${SIGN_IN_COLLECTION}/${uid}`, { authorised: new Date(now).toJSON() }, { merge: true })
    return true
  })
  cacheOf(store).delete(uid)
  if (authorised) refused.delete(uid)
  else {
    if (refused.size >= CACHE_MAX) refused.clear()
    refused.set(uid, now + CACHE_MS)
  }
  return authorised
}

/**
 * Could this sign-in go without shutting its person out of their roles? A
 * paired device's always could: it never carried one. Another's, only if it
 * isn't authorised for them and there is another way in that isn't a pairing.
 */
export async function isSpareSignIn(store: Pick<Store, 'get'>, uid: string): Promise<boolean> {
  const mine = recordOn(await store.get(`${SIGN_IN_COLLECTION}/${uid}`))
  if (!mine) return false
  if (mine.paired) return true
  if (mine.authorised) return false
  for (const other of await signInsOf(store, mine.person)) {
    const record = other === uid ? null : recordOn(await store.get(`${SIGN_IN_COLLECTION}/${other}`))
    if (record && !record.paired) return true
  }
  return false
}

/** Every sign-in of `person`, read fresh. */
export async function signInsOf(store: Pick<Store, 'get'>, person: string): Promise<string[]> {
  return signInsIn(await store.get(`${PERSON_COLLECTION}/${person}`))
}

const signInsIn = (doc: { exists: boolean; data: Record<string, unknown> }): string[] =>
  doc.exists && Array.isArray(doc.data.signIns) ? doc.data.signIns.filter((s): s is string => typeof s === 'string' && s !== '') : []

/**
 * A device the sign-in `approver` let in by pairing gets a sign-in of its own,
 * `uid`, on the approver's person (D34, #5063), made if they have none.
 * Returns the person, or null when the approver's sessions ended since
 * `approvedAt`, or `uid` already belongs to someone.
 *
 * The end is read in this transaction, against `end-all`, which records the
 * end and then reads the person's sign-ins again: whichever comes first, the
 * new sign-in is refused here or ended there, and none outlives the end.
 */
export async function addPairedSignIn(
  store: Pick<Store, 'transaction'>,
  { approver, approvedAt, uid, device }: { approver: string; approvedAt: number; uid: string; device?: string },
  options: { now?: () => Date; newId?: () => string } = {}
): Promise<string | null> {
  const made = await addSignIn(store, { from: approver, provenAt: approvedAt, uid, how: { by: 'pairing', approvedBy: approver, ...(device ? { device } : {}) } }, options)
  return made.status === 'added' ? made.person : null
}

/**
 * An address the caller `from` has just proven becomes another way into their
 * person (D34, #5035): `uid` is its Firebase user. Never a move: one that is
 * somebody's already is `taken`, whoever they are, and nothing changes.
 */
export const addLinkedSignIn = (
  store: Pick<Store, 'transaction'>,
  { from, provenAt, uid }: { from: string; provenAt: number; uid: string },
  options: { now?: () => Date; newId?: () => string } = {}
): Promise<Added> => addSignIn(store, { from, provenAt, uid, how: { by: 'link', approvedBy: from } }, options)

export type Added = { status: 'added' | 'already'; person: string } | { status: 'taken' | 'ended' }

/** One transaction; `provenAt` is judged against the end of `from`'s sessions, as above. */
async function addSignIn(
  store: Pick<Store, 'transaction'>,
  { from, provenAt, uid, how }: { from: string; provenAt: number; uid: string; how: Pick<SignInRecord, 'by' | 'approvedBy' | 'device'> },
  { now = () => new Date(), newId = newPersonId }: { now?: () => Date; newId?: () => string }
): Promise<Added> {
  return store.transaction(async (tx): Promise<Added> => {
    const ended = await tx.get(`${SESSIONS_ENDED_COLLECTION}/${from}`)
    if (ended.exists && typeof ended.data.at === 'number' && !(provenAt > ended.data.at)) return { status: 'ended' }
    const held = await personIn(tx, from)
    const theirs = await tx.get(`${SIGN_IN_COLLECTION}/${uid}`)
    if (theirs.exists) {
      const { person } = recordOn(theirs) ?? {}
      return person && person === held && how.by === 'link' ? { status: 'already', person } : { status: 'taken' }
    }
    const at = now().toJSON()
    const id = held ?? newId()
    if (held) {
      const others = signInsIn(await tx.get(`${PERSON_COLLECTION}/${held}`))
      tx.set(`${PERSON_COLLECTION}/${held}`, { signIns: [...new Set([...others, from, uid])] }, { merge: true })
    } else {
      tx.set(`${PERSON_COLLECTION}/${id}`, { signIns: [from, uid], _created: at })
      tx.set(`${SIGN_IN_COLLECTION}/${from}`, { person: id, _created: at })
    }
    tx.set(`${SIGN_IN_COLLECTION}/${uid}`, { person: id, _created: at, ...how } satisfies SignInRecord)
    return { status: 'added', person: id }
  })
}

/** Everything on record about each of `person`'s sign-ins, read fresh, oldest first. */
export async function signInRecords(store: Pick<Store, 'get'>, person: string): Promise<Array<{ uid: string; since: string; device?: string } & OnRecord>> {
  const found: Array<{ uid: string; since: string; device?: string } & OnRecord> = []
  for (const uid of await signInsOf(store, person)) {
    const doc = await store.get(`${SIGN_IN_COLLECTION}/${uid}`)
    const record = recordOn(doc)
    if (record?.person !== person) continue
    found.push({ uid, since: String(doc.data._created ?? ''), ...(typeof doc.data.device === 'string' ? { device: doc.data.device } : {}), ...record })
  }
  return found.sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : 0))
}

/**
 * Make `uid` one of the person's sign-ins that may use their strong roles, or
 * stop it being one. In one transaction, so the last one can't be withdrawn by
 * two requests at once. False when that would leave none, or `uid` is a paired
 * device or isn't `person`'s.
 */
export async function setAuthorised(store: Pick<Store, 'transaction'>, person: string, uid: string, on: boolean, now = Date.now()): Promise<boolean> {
  const done = await store.transaction(async (tx) => {
    const records = new Map<string, OnRecord | null>()
    for (const signIn of signInsIn(await tx.get(`${PERSON_COLLECTION}/${person}`))) records.set(signIn, await recordIn(tx, signIn))
    const mine = records.get(uid)
    if (!mine || mine.person !== person || mine.paired) return false
    if (mine.authorised === on) return true
    if (!on && ![...records].some(([other, record]) => other !== uid && record?.authorised)) return false
    tx.set(`${SIGN_IN_COLLECTION}/${uid}`, { authorised: on ? new Date(now).toJSON() : null }, { merge: true })
    return true
  })
  cacheOf(store).delete(uid)
  declined.get(store)?.delete(uid)
  return done
}

/**
 * A sign-in is gone (its account deleted through the platform): drop its
 * record, and its person when that was the person's last sign-in. The caller
 * has already removed the person's rows.
 */
export async function forgetSignIn(store: Pick<Store, 'transaction' | 'delete'>, uid: string): Promise<void> {
  const left = await store.transaction(async (tx) => {
    const person = await personIn(tx, uid)
    if (!person) return null
    const record = await tx.get(`${PERSON_COLLECTION}/${person}`)
    if (!record.exists) return { person, others: 0 }
    const signIns = Array.isArray(record.data.signIns) ? (record.data.signIns as unknown[]) : []
    const others = signIns.filter((s) => s !== uid)
    tx.set(`${PERSON_COLLECTION}/${person}`, { signIns: others }, { merge: true })
    return { person, others: others.length }
  })
  cacheOf(store).delete(uid)
  if (!left) return
  await store.delete(`${SIGN_IN_COLLECTION}/${uid}`)
  if (left.others === 0) await store.delete(`${PERSON_COLLECTION}/${left.person}`)
}
