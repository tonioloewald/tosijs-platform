/**
 * Deleting an account's data (#4982; App Review 5.1.1(v): an app that creates
 * accounts must let them be deleted from inside it). `/signin`'s
 * `delete-account` calls this, then deletes the account itself.
 *
 * What goes:
 * - **Rows in installed collections that declare `account`** (the field that
 *   holds the row's account uid): every row whose field is this uid, in the
 *   version each grant serves (revoked grants too: their rows still exist).
 * - **Entitlement rows** in every installed entitlement capability's
 *   collection (`uid`).
 * - **The account token** (`system:account/<uid>` and its reverse index).
 * - **Approved pairings** and the account's count of wrong pairing codes.
 *
 * What is RELEASED, not deleted: a **purchase claim** loses its uid and keeps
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
import { ACCOUNT_COLLECTION, ACCOUNT_TOKEN_COLLECTION } from './account-token'
import { PURCHASE_CLAIM_COLLECTION } from './procedures/purchase-claim'
import { forgetAccountPairings } from './pairing'

const BATCH = 200
/** Rows one run deletes from one collection at most; a bigger account is finished by running again. */
const MAX_BATCHES = 50

export type AccountStore = Pick<DataStore, 'get' | 'query' | 'delete' | 'transaction'>

/** Delete every row of `collection` whose `field` is `uid`; how many. */
async function deleteWhere(store: AccountStore, collection: string, field: string, uid: string): Promise<number> {
  let count = 0
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const rows = await store.query(physicalCollection(collection), { equals: { field, value: uid }, orderBy: '~', limit: BATCH })
    for (const row of rows) await store.delete(row.path)
    count += rows.length
    if (rows.length < BATCH) return count
  }
  throw new Error(`more than ${BATCH * MAX_BATCHES} rows in ${collection}; delete again to finish`)
}

/** The installed collections and entitlement collections that hold an account's rows, with the field naming it. */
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
      if (e.kind === 'entitlement' && typeof e.collection === 'string') found.set(e.collection, 'uid')
    }
  }
  return [...found].map(([collection, field]) => ({ collection, field }))
}

/**
 * Delete (and release) everything the platform keeps for `uid`. How many rows
 * went. A row whose account field holds the sign-in's `person` (D34, #5031: a
 * manifest that stamps the person) goes too.
 */
export async function deleteAccountData(store: AccountStore, uid: string, person?: string): Promise<number> {
  let rows = 0
  const owners = person ? [uid, person] : [uid]
  for (const { collection, field } of await accountCollections(store)) {
    for (const owner of owners) rows += await deleteWhere(store, collection, field, owner)
  }

  // The account token, and the index a store notification finds it by.
  const account = await store.get(`${ACCOUNT_COLLECTION}/${uid}`)
  const token = account.exists ? (account.data as { token?: unknown }).token : undefined
  if (typeof token === 'string') await store.delete(`${ACCOUNT_TOKEN_COLLECTION}/${token}`)
  await store.delete(`${ACCOUNT_COLLECTION}/${uid}`)

  // Purchase claims: released, keeping what they remember of refunds.
  const claims = await store.query(PURCHASE_CLAIM_COLLECTION, { equals: { field: 'uid', value: uid }, orderBy: '~', limit: 500 })
  for (const claim of claims) {
    await store.transaction(async (tx) => {
      const doc = await tx.get(claim.path)
      if (!doc.exists || doc.data.uid !== uid) return
      const { uid: _gone, at: _when, ...kept } = doc.data as Record<string, unknown>
      void _gone
      void _when
      tx.set(physicalPath(claim.path), { ...kept, releasedAt: new Date().toJSON() })
    })
  }

  rows += await forgetAccountPairings(store, uid)
  return rows
}
