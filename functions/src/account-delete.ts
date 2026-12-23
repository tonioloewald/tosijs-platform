/**
 * Deleting an account's data (#4982; App Review 5.1.1(v): an app that creates
 * accounts must let them be deleted from inside it). `/signin`'s
 * `delete-account` calls this, then deletes the account itself.
 *
 * What goes is the PERSON's (D34, #5033), whichever of their sign-ins asks:
 * - **Rows in installed collections that declare `account`** (the field that
 *   says whose a row is): every row whose field is this person, in the version
 *   each grant serves (revoked grants too: their rows still exist).
 * - **Entitlement rows** in every installed entitlement capability's
 *   collection (`person`).
 * - **Their account tokens** (`system:account/<person>` and the reverse index).
 *
 * And each sign-in's own: **approved pairings** and its count of wrong pairing
 * codes.
 *
 * What is RELEASED, not deleted: a **purchase claim** loses its person and keeps
 * the revocations it remembers (0.7.0 re-review F1), so a refunded purchase
 * claimed again by a new account is not granted, and the store's later
 * notifications for it find no account.
 *
 * Nothing here names an address, and it is safe to run again: what is gone
 * stays gone, and what a failed run left, the next one takes.
 */
import type { DataStore } from './datastore'
import type { Grant } from './install/apply'
import { physicalCollection, physicalPath } from './collections/namespace'
import { ACCOUNT_COLLECTION, ACCOUNT_TOKEN_COLLECTION, tokensIn } from './account-token'
import { PURCHASE_CLAIM_COLLECTION } from './procedures/purchase-claim'
import { forgetAccountPairings } from './pairing'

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

/** The installed collections and entitlement collections that hold people's rows, with the field that says whose each is. */
export async function accountCollections(store: Pick<DataStore, 'get' | 'query'>): Promise<Array<{ collection: string; field: string }>> {
  const grants = (await store.query('grant', { orderBy: '~', limit: 500 })).map((d) => d.data as unknown as Grant)
  const found = new Map<string, string>()
  for (const grant of grants) {
    if (!grant?.name || !grant.activeVersion) continue
    const manifest = await store.get(`manifest/${grant.name}@${grant.activeVersion}`)
    const collections = (manifest.exists ? (manifest.data as { collections?: Record<string, { account?: unknown; blob?: unknown }> }).collections : undefined) ?? {}
    for (const [name, c] of Object.entries(collections)) {
      if (typeof c?.account === 'string' && c.blob === undefined) found.set(name, c.account)
    }
    for (const cap of Object.values(grant.capabilities ?? {})) {
      const e = cap as { kind?: unknown; collection?: unknown }
      if (e.kind === 'entitlement' && typeof e.collection === 'string') found.set(e.collection, 'person')
    }
  }
  return [...found].map(([collection, field]) => ({ collection, field }))
}

/**
 * Delete (and release) everything the platform keeps for `person` and their
 * `signIns`. How many rows went. A sign-in with no person holds nothing but
 * its own pairings.
 */
export async function deleteAccountData(store: AccountStore, { person, signIns }: { person?: string; signIns: string[] }): Promise<number> {
  let rows = person ? await deleteHoldings(store, person) : 0
  for (const uid of signIns) rows += await forgetAccountPairings(store, uid)
  return rows
}

async function deleteHoldings(store: AccountStore, person: string): Promise<number> {
  let rows = 0
  for (const { collection, field } of await accountCollections(store)) rows += await deleteWhere(store, collection, field, person)

  // The account tokens, and the index a store notification finds each by.
  for (const token of Object.values(tokensIn(await store.get(`${ACCOUNT_COLLECTION}/${person}`)))) {
    await store.delete(`${ACCOUNT_TOKEN_COLLECTION}/${token}`)
  }
  await store.delete(`${ACCOUNT_COLLECTION}/${person}`)

  // Purchase claims: released, keeping what they remember of refunds.
  const claims = await store.query(PURCHASE_CLAIM_COLLECTION, { equals: { field: 'person', value: person }, orderBy: '~', limit: 500 })
  for (const claim of claims) {
    await store.transaction(async (tx) => {
      const doc = await tx.get(claim.path)
      if (!doc.exists || doc.data.person !== person) return
      const { person: _gone, at: _when, ...kept } = doc.data as Record<string, unknown>
      void _gone
      void _when
      tx.set(physicalPath(claim.path), { ...kept, releasedAt: new Date().toJSON() })
    })
  }
  return rows
}
