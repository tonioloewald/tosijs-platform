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
 *   person.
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
 * **Found on every request** (`personOf`), through a per-instance cache of the
 * people found, 10 s, as session ends are. Only a found person is cached, so a
 * person made on another instance is seen on the next request here.
 *
 * **A sign-in deleted outside the platform** (Identity Toolkit's
 * `accounts:delete`) leaves its record pointing at a user that is gone. Nothing
 * here trusts the record to mean the user exists: verification does that.
 */
import { randomBytes } from 'crypto'
import type { Store } from './collections/store'
import { signInOf, type UserRoles } from './collections/roles'
import { atLeast } from './auth/sign-in-level'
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
}

const CACHE_MS = 10_000
const CACHE_MAX = 10_000
type Found = Map<string, { person: string; until: number }>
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

function remember(store: object, uid: string, person: string, now: number): void {
  const found = cacheOf(store)
  if (found.size >= CACHE_MAX) found.clear()
  found.set(uid, { person, until: now + CACHE_MS })
}

/** A fresh person id: 120 random bits, URL-safe. */
export const newPersonId = (): string => randomBytes(15).toString('base64url')

const personIn = (doc: { exists: boolean; data: Record<string, unknown> }): string | null => {
  const person = doc.exists ? doc.data.person : undefined
  return typeof person === 'string' && person !== '' ? person : null
}

/** This sign-in's person, or null when it has none yet. */
export async function personOf(store: Pick<Store, 'get'>, uid: string, now = Date.now()): Promise<string | null> {
  const hit = cacheOf(store).get(uid)
  if (hit && hit.until > now) return hit.person
  const person = personIn(await store.get(`${SIGN_IN_COLLECTION}/${uid}`))
  if (person) remember(store, uid, person, now)
  else cacheOf(store).delete(uid)
  return person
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
  const person = await store.transaction(async (tx) => {
    const existing = personIn(await tx.get(`${SIGN_IN_COLLECTION}/${uid}`))
    if (existing) return existing
    // Made inside the body: a transaction that re-runs makes a new id and
    // discards the old one's writes.
    const id = newId()
    const at = now().toJSON()
    tx.set(`${PERSON_COLLECTION}/${id}`, { signIns: [uid], _created: at })
    tx.set(`${SIGN_IN_COLLECTION}/${uid}`, { person: id, _created: at })
    return id
  })
  remember(store, uid, person, Date.now())
  return person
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

/**
 * A sign-in is gone (its account deleted through the platform): drop its
 * record, and its person when that was the person's last sign-in. The caller
 * has already removed the person's rows.
 */
export async function forgetSignIn(store: Pick<Store, 'transaction' | 'delete'>, uid: string): Promise<void> {
  const left = await store.transaction(async (tx) => {
    const person = personIn(await tx.get(`${SIGN_IN_COLLECTION}/${uid}`))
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
