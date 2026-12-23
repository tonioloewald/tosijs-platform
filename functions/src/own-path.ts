/**
 * `<collection>/@me`: the document whose id is the caller's person's (D34,
 * #5033).
 *
 * A collection that keeps one document per person (a library, a profile) pins
 * its ids to the caller with an `_id` rule. The id is the person's, which the
 * platform makes, so a client can't work it out, and before a person's first
 * write there isn't one. `@me` says "mine" without naming it, and always means
 * this: it is never a document's literal id.
 *
 * - **A write** makes the caller's person first when they have none, so
 *   `POST <collection>/@me` is all a new account needs. It is asked only once
 *   the caller is known to have write access to the collection.
 * - **A read or a delete** makes nothing: no person, no document, the usual 404.
 * - **An anonymous caller** has no person, and gets the 404 any document they
 *   can't reach gets.
 *
 * **The caller's own uid** means the same, in a collection whose rules pin its
 * ids to the caller, and only there. Until 0.9.0 the uid WAS the id, and apps
 * already on people's phones ask for `<collection>/<my uid>`. It reaches the
 * caller's own document and nobody else's, so it grants nothing `@me` doesn't.
 * It can go when no app built before 0.9.0 is in use.
 */
import type { Store } from './collections/store'
import type { CollectionConfig } from './collections/access'
import type { UserRoles } from './collections/roles'
import { withPerson } from './persons'

export const ME = '@me'

/** Does this path mean "the caller's own", in this collection? */
export function isOwnPath(path: string, config: Pick<CollectionConfig, 'idIsPerson'> | undefined, caller: UserRoles): boolean {
  const id = path.split('/').pop()
  return id === ME || (config?.idIsPerson === true && id !== undefined && id !== '' && id === caller.principal?.uid)
}

/**
 * The path as stored, and the caller (with their person, when a write made
 * it). Null when it is the caller's own and they have no person: there is no
 * such document. Any other path comes back as it was.
 */
export async function ownPath(
  store: Pick<Store, 'transaction'>,
  path: string,
  config: Pick<CollectionConfig, 'idIsPerson'> | undefined,
  caller: UserRoles,
  { write }: { write: boolean }
): Promise<{ path: string; caller: UserRoles } | null> {
  if (!isOwnPath(path, config, caller)) return { path, caller }
  const known = write ? await withPerson(store, caller) : caller
  if (!known.person) return null
  return { path: [...path.split('/').slice(0, -1), known.person].join('/'), caller: known }
}
