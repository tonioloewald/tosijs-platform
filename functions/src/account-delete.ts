/**
 * Deleting an account's data (#4982, #5034; D34; App Review 5.1.1(v): an app
 * that creates accounts must let them be deleted from inside it). `/signin`'s
 * `delete-account` decides what goes; this does it.
 *
 * **An app removes its own holdings; it never deletes a person** (D34). What
 * one app (one installed manifest) keeps for a person:
 *
 * - rows in its collections that declare `account` (the field that says whose a
 *   row is);
 * - entitlement rows in its entitlement capability's collection (`person`);
 * - the account token, `system:account/<person>` by app and the reverse index;
 * - purchases, which are RELEASED, not deleted: a claim loses its person and
 *   keeps the revocations it remembers (0.7.0 re-review F1), so a refunded
 *   purchase claimed again by a new account is not granted, and the store's
 *   later notifications for it find nobody.
 *
 * When a person holds nothing else, they go too, and then everything does,
 * whatever a revoked app left behind included (`deleteHoldings`).
 *
 * Nothing here names an address, and it is safe to run again: what is gone
 * stays gone, and what a failed run left, the next one takes.
 */
import type { DataStore } from './datastore'
import type { Grant } from './install/apply'
import { physicalCollection, physicalPath } from './collections/namespace'
import { ACCOUNT_COLLECTION, ACCOUNT_TOKEN_COLLECTION, tokensIn } from './account-token'
import { PURCHASE_CLAIM_COLLECTION } from './procedures/purchase-claim'

const BATCH = 200
/** Rows one run deletes from one collection at most; a bigger account is finished by running again. */
const MAX_BATCHES = 50

export type AccountStore = Pick<DataStore, 'get' | 'query' | 'delete' | 'transaction'>

/** Delete every row of `collection` whose `field` is `person`; how many. */
async function deleteWhere(store: AccountStore, collection: string, field: string, person: string): Promise<number> {
  let count = 0
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const rows = await store.query(physicalCollection(collection), { equals: { field, value: person }, orderBy: '~', limit: BATCH })
    for (const row of rows) await store.delete(row.path)
    count += rows.length
    if (rows.length < BATCH) return count
  }
  throw new Error(`more than ${BATCH * MAX_BATCHES} rows in ${collection}; delete again to finish`)
}

/** An app that keeps something for people: one installed manifest (D34). */
export interface AppHoldings {
  app: string
  /** Installed now. A revoked app's rows still exist, but nobody can ask that app to delete them. */
  live: boolean
  /** Its collections that hold people's rows, with the field that says whose each is. */
  collections: Array<{ collection: string; field: string }>
}

/** Every app here that keeps something for people, installed or revoked. */
export async function appsWithHoldings(store: Pick<DataStore, 'get' | 'query'>): Promise<AppHoldings[]> {
  const grants = (await store.query('grant', { orderBy: '~', limit: 500 })).map((d) => d.data as unknown as Grant)
  const apps: AppHoldings[] = []
  for (const grant of grants) {
    if (!grant?.name || !grant.activeVersion) continue
    const manifest = await store.get(`manifest/${grant.name}@${grant.activeVersion}`)
    const declared = (manifest.exists ? (manifest.data as { collections?: Record<string, { account?: unknown; blob?: unknown }> }).collections : undefined) ?? {}
    const found = new Map<string, string>()
    let sells = false
    for (const [name, c] of Object.entries(declared)) {
      if (typeof c?.account === 'string' && c.blob === undefined) found.set(name, c.account)
    }
    for (const cap of Object.values(grant.capabilities ?? {})) {
      const e = cap as { kind?: unknown; collection?: unknown }
      if (e.kind === 'entitlement' && typeof e.collection === 'string') found.set(e.collection, 'person')
      if (e.kind === 'appstore') sells = true
    }
    if (!found.size && !sells) continue
    apps.push({
      app: grant.name,
      live: grant.status === 'active' || grant.status === 'pending',
      collections: [...found].map(([collection, field]) => ({ collection, field })),
    })
  }
  return apps
}

/** Does `person` hold anything in this app: a row, an entitlement, an account token or a purchase? */
export async function holdsIn(store: Pick<DataStore, 'get' | 'query'>, person: string, { app, collections }: AppHoldings): Promise<boolean> {
  for (const { collection, field } of collections) {
    if ((await store.query(physicalCollection(collection), { equals: { field, value: person }, orderBy: '~', limit: 1 })).length) return true
  }
  if (tokensIn(await store.get(`${ACCOUNT_COLLECTION}/${person}`))[app]) return true
  return (await claimsOf(store, person)).some((claim) => claim.data.app === app)
}

const claimsOf = (store: Pick<DataStore, 'query'>, person: string) =>
  store.query(PURCHASE_CLAIM_COLLECTION, { equals: { field: 'person', value: person }, orderBy: '~', limit: 500 })

/** Release a purchase claim: nobody's now, keeping what it remembers of refunds. */
const release = (store: AccountStore, path: string, person: string): Promise<void> =>
  store.transaction(async (tx) => {
    const doc = await tx.get(path)
    if (!doc.exists || doc.data.person !== person) return
    const { person: _gone, at: _when, ...kept } = doc.data as Record<string, unknown>
    void _gone
    void _when
    tx.set(physicalPath(path), { ...kept, releasedAt: new Date().toJSON() })
  })

/**
 * Delete what `person` holds in one app: its rows, entitlements and account
 * token go, and its purchases are released. How many rows went. Nothing of any
 * other app's is touched.
 */
export async function deleteFromApp(store: AccountStore, person: string, { app, collections }: AppHoldings): Promise<number> {
  let rows = 0
  for (const { collection, field } of collections) rows += await deleteWhere(store, collection, field, person)
  const token = await store.transaction(async (tx) => {
    const { [app]: mine, ...others } = tokensIn(await tx.get(`${ACCOUNT_COLLECTION}/${person}`))
    if (mine) tx.set(`${ACCOUNT_COLLECTION}/${person}`, { tokens: others })
    return mine
  })
  if (token) await store.delete(`${ACCOUNT_TOKEN_COLLECTION}/${token}`)
  for (const claim of await claimsOf(store, person)) if (claim.data.app === app) await release(store, claim.path, person)
  return rows
}

/**
 * Delete everything `person` holds, in every app, revoked ones included: the
 * person is going, and nothing about them stays. How many rows went.
 */
export async function deleteHoldings(store: AccountStore, person: string): Promise<number> {
  let rows = 0
  for (const app of await appsWithHoldings(store)) rows += await deleteFromApp(store, person, app)
  // What names no app here: a token or a purchase of one whose manifest is gone.
  for (const token of Object.values(tokensIn(await store.get(`${ACCOUNT_COLLECTION}/${person}`)))) await store.delete(`${ACCOUNT_TOKEN_COLLECTION}/${token}`)
  await store.delete(`${ACCOUNT_COLLECTION}/${person}`)
  for (const claim of await claimsOf(store, person)) await release(store, claim.path, person)
  return rows
}
