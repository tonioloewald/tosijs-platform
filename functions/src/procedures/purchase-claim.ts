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
 * → `{ uid, at, revoked? }`.
 *
 * **A revocation is remembered before anyone claims.** A refund or REVOKE can
 * arrive while a purchase is still unclaimed, when there is no account to
 * record it on. It is kept here (`revoked`, per entitlement, the newest
 * winning), so a later claim with a transaction signed before it records the
 * entitlement revoked instead of granting it for good (0.7.0 re-review F1).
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

export interface Revocation {
  revokedAt: string
  asOf: string
}

export interface PurchaseClaims {
  /** Whose claim this is, or null. */
  owner(path: string): Promise<string | null>
  /** Claim `path` for `uid`, unless someone else already has. */
  claim(path: string, uid: string, nowIso: string): Promise<ClaimOutcome>
  /** Remember that `entitlement` was revoked as of `asOf`, unless something newer is known. */
  noteRevocation(path: string, entitlement: string, revocation: Revocation): Promise<void>
  /** The newest revocation known for `entitlement` on this purchase, or null. */
  revocation(path: string, entitlement: string): Promise<Revocation | null>
}

type ClaimDoc = { uid?: unknown; at?: unknown; revoked?: Record<string, Revocation> }

export const purchaseClaims = (store: Pick<DataStore, 'get' | 'transaction'>): PurchaseClaims => ({
  async owner(path) {
    const doc = await store.get(path)
    const uid = doc.exists ? (doc.data as { uid?: unknown }).uid : undefined
    return typeof uid === 'string' ? uid : null
  },
  claim(path, uid, nowIso) {
    return store.transaction(async (tx) => {
      const doc = await tx.get(path)
      const data = (doc.exists ? doc.data : {}) as ClaimDoc
      if (typeof data.uid === 'string') return data.uid === uid ? 'mine' : 'taken'
      // Keeps any revocation noted before the claim.
      tx.set(path, { ...data, uid, at: nowIso })
      return 'claimed'
    })
  },
  noteRevocation(path, entitlement, revocation) {
    return store.transaction(async (tx) => {
      const doc = await tx.get(path)
      const data = (doc.exists ? doc.data : {}) as ClaimDoc
      const known = data.revoked?.[entitlement]
      if (known && known.asOf >= revocation.asOf) return
      tx.set(path, { ...data, revoked: { ...(data.revoked ?? {}), [entitlement]: revocation } })
    })
  },
  async revocation(path, entitlement) {
    const doc = await store.get(path)
    const r = doc.exists ? (doc.data as ClaimDoc).revoked?.[entitlement] : undefined
    return r && typeof r.asOf === 'string' && typeof r.revokedAt === 'string' ? r : null
  },
})
