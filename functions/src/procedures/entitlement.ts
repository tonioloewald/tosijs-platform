/**
 * Writing an entitlement record (#4842). Only the `entitlement` capability
 * writes these, and only from facts a store signed (atoms.ts `recordFor`).
 *
 * One row per person and entitlement (D34, #5033), at
 * `<collection>/<person>_<entitlement>`:
 *
 *   { person, entitlement, source, environment, productId, originalTransactionId,
 *     transactionId, expiresAt, revokedAt, asOf, _created, _modified, _by }
 *
 * - **Active** is `revokedAt === null && (expiresAt === null || expiresAt > now)`;
 *   the reader works it out, since it changes with the clock, not with a write.
 * - **Order:** stores repeat notifications and send them out of order. A row
 *   changes only for something signed at or after its `asOf`, so a repeat
 *   writes the same thing again and an old one is `stale`.
 * - **One purchase per row:** a row names the purchase that granted it
 *   (`originalTransactionId`). A revocation of a DIFFERENT purchase leaves it
 *   alone, and a grant from a different purchase doesn't replace it while it
 *   is active: both answer `held` (0.7.0 re-review m3: a family member's copy,
 *   claimed on the purchaser's own account, must not revoke the purchaser's own
 *   purchase when Apple revokes the copy).
 * - **Reading:** the collection's own rules, in its manifest. The usual one is
 *   the owner's rows only: `{ field: "person", op: "eq", principal: "person" }`.
 */
import type { DataStore } from '../datastore'
import { physicalPath } from '../collections/namespace'

export interface EntitlementRecord {
  person: string
  entitlement: string
  source: string
  environment: string
  productId: string | null
  originalTransactionId: string | null
  transactionId: string | null
  expiresAt: string | null
  revokedAt: string | null
  asOf: string
}

export type ApplyOutcome = { applied: true } | { applied: false; reason: 'stale' | 'held' }

const active = (row: Partial<EntitlementRecord>, nowIso: string): boolean =>
  !row.revokedAt && (!row.expiresAt || row.expiresAt > nowIso)

export type EntitlementWrite = (collection: string, record: EntitlementRecord, by: string, nowIso: string) => Promise<ApplyOutcome>

export const entitlementPath = (collection: string, person: string, entitlement: string): string =>
  physicalPath(`${collection}/${person}_${entitlement}`)

/** The write, in one transaction over `store`. */
export const entitlementWriter = (store: Pick<DataStore, 'transaction'>): EntitlementWrite =>
  (collection, record, by, nowIso) =>
    store.transaction(async (tx) => {
      const path = entitlementPath(collection, record.person, record.entitlement)
      const doc = await tx.get(path)
      const held = doc.exists ? (doc.data as Partial<EntitlementRecord> & { _created?: string }) : null
      const otherPurchase = held && held.originalTransactionId && held.originalTransactionId !== record.originalTransactionId
      if (otherPurchase) {
        if (record.revokedAt || active(held, nowIso)) return { applied: false, reason: 'held' } as const
      } else if (held && typeof held.asOf === 'string' && held.asOf > record.asOf) {
        return { applied: false, reason: 'stale' } as const
      }
      tx.set(path, { ...record, _created: held?._created ?? nowIso, _modified: nowIso, _by: by })
      return { applied: true } as const
    })
