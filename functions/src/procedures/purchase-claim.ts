/**
 * Claiming a purchase made before sign-in (#4871).
 *
 * A purchase carries the buyer's account only when the app set
 * `appAccountToken`, and most people buy before they have an account. So when
 * the signed-in app later posts that transaction, `entitlementClaim` gives it
 * to the caller, once: the first claim on a purchase wins, so a signed
 * transaction passed to someone else can't be claimed again.
 *
 * A claim is keyed by store, environment and `originalTransactionId`, which
 * stays the same across renewals. So every later notification for the
 * purchase resolves to the claimed account too. A purchase that carries a
 * token is never claimed: the token decides.
 *
 * Records: `system:purchase-claim/<source>-<environment>-<originalTransactionId>`
 * → `{ uid, at }`.
 */
import type { DataStore } from '../datastore'

export const PURCHASE_CLAIM_COLLECTION = 'system:purchase-claim'

const ID_PART = /^[A-Za-z0-9._]{1,64}$/

/** The claim's document path, or null for an id that can't be one. */
export function claimPath(source: string, environment: string, originalTransactionId: string | null): string | null {
  if (!originalTransactionId || !ID_PART.test(originalTransactionId) || !ID_PART.test(source) || !ID_PART.test(environment)) return null
  return `${PURCHASE_CLAIM_COLLECTION}/${source}-${environment.toLowerCase()}-${originalTransactionId}`
}

export type ClaimOutcome = 'claimed' | 'mine' | 'taken'

export interface PurchaseClaims {
  /** Whose claim this is, or null. */
  owner(path: string): Promise<string | null>
  /** Claim `path` for `uid`, unless someone else already has. */
  claim(path: string, uid: string, nowIso: string): Promise<ClaimOutcome>
}

export const purchaseClaims = (store: Pick<DataStore, 'get' | 'transaction'>): PurchaseClaims => ({
  async owner(path) {
    const doc = await store.get(path)
    const uid = doc.exists ? (doc.data as { uid?: unknown }).uid : undefined
    return typeof uid === 'string' ? uid : null
  },
  claim(path, uid, nowIso) {
    return store.transaction(async (tx) => {
      const doc = await tx.get(path)
      const held = doc.exists ? (doc.data as { uid?: unknown }).uid : undefined
      if (typeof held === 'string') return held === uid ? 'mine' : 'taken'
      tx.set(path, { uid, at: nowIso })
      return 'claimed'
    })
  },
})
