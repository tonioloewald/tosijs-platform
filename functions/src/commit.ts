/**
 * The transactional write, bound to Firestore.
 *
 * What a commit decides lives in the kernel (`collections/commit.ts`); this
 * binds it to Firestore transactions and Cloud Logging, with the signature its
 * callers (`/doc`, `/docs`, `/blob`) already use.
 */
import { log } from './log'
import type { CollectionMap } from './collections/access'
import type { UserRoles } from './collections/roles'
import {
  commitWrites,
  type CommitOutcome,
  type TransactionalWrite,
} from './collections/commit'
import { dataStore } from './datastore'
import { withPerson } from './persons'
import { collectionPath } from './collections/access'

export type { CommitOutcome, Refusal, TransactionalWrite } from './collections/commit'

export async function commitTransactionally(
  writes: TransactionalWrite[],
  collections: CollectionMap,
  userRoles: UserRoles,
  /** `accessDecided`: see CommitDeps. Only a caller that decided ALL itself. */
  { accessDecided = false }: { accessDecided?: boolean } = {}
): Promise<CommitOutcome> {
  // A write to a collection that stamps or compares the caller's person makes
  // their person first (D34, #5031). A first write the rules then refuse
  // leaves a person with nothing, which holds nothing personal and is used
  // again on their next write.
  const caller = writes.some((w) => collections[collectionPath(w.p)]?.needsPerson)
    ? await withPerson(dataStore, userRoles)
    : userRoles
  return commitWrites(dataStore, writes, collections, caller, {
    warn: (message, error) => log.warn(message, error),
    accessDecided,
  })
}
